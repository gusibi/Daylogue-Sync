import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import {
  pushBatch,
  pullSince,
  wipeSpace,
  deleteRecord,
  saveUserAiSettings,
  getUserAiSettings,
  type SyncEnvelope
} from './records';
import { listSpaceMembers, sha256 } from './auth';
import { getCurrentSeq } from './db';
import { WIPE_PHRASE } from '$lib/confirm';
import { POST as wipeApiPost } from '../../routes/api/v1/wipe/+server';
import { GET as settingsApiGet, PUT as settingsApiPut } from '../../routes/api/v1/settings/+server';

let runtime: Miniflare;
let db: D1Database;

beforeAll(async () => {
  runtime = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("local sync test"); } }',
    compatibilityDate: '2024-11-01',
    d1Databases: ['DB']
  });
  db = await runtime.getD1Database('DB');
  for (const file of ['0001_init.sql', '0002_add_users.sql', '0003_family_group.sql']) {
    const sql = readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), 'utf8');
    const statements = sql.replace(/--[^\n]*/g, '').split(';').map((s) => s.trim()).filter(Boolean);
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}, 20_000);

afterAll(async () => { await runtime?.dispose(); });
beforeEach(async () => {
  await db.batch([
    db.prepare('DROP TRIGGER IF EXISTS reject_test_record'),
    ...['records', 'devices', 'sync_log', 'blobs', 'users', 'tokens'].map((table) => db.prepare(`DELETE FROM ${table}`)),
    db.prepare("UPDATE meta SET value='0' WHERE key='seq'")
  ]);
});

function message(id: string, counter = 1): SyncEnvelope {
  return {
    type: 'message', id, hlc: `1763184000100-${String(counter).padStart(4, '0')}-test`,
    data: { content: `${id}-${counter}` }, uid: 'test-user', ts: 1763184000100
  };
}
function push(database: D1Database, records: SyncEnvelope[]) {
  return pushBatch(database, { spaceId: 'test-space', deviceId: 'test-device', records });
}

/** Pause the real D1 transaction before it commits, without replacing its SQL. */
function pauseFirstBatch(database: D1Database) {
  let resume!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  let first = true;
  const paused = new Proxy(database, {
    get(target, property) {
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (first) { first = false; entered(); await gate; }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { db: paused, ready, resume };
}

describe('D1 committed sync cursors', () => {
  it('a delayed writer remains visible after another device advances its cursor', async () => {
    const delayed = pauseFirstBatch(db);
    const writing = push(delayed.db, [message('delayed')]);
    try {
      await delayed.ready;
      await push(db, [message('fast')]);
      const before = await pullSince(db, 'test-space', 0);
      expect(before.records.map((r) => r.id)).toEqual(['fast']);
      delayed.resume();
      await writing;
      const after = await pullSince(db, 'test-space', before.next);
      expect(after.records.map((r) => r.id)).toEqual(['delayed']);
      expect(after.next).toBeGreaterThan(before.next);
    } finally { delayed.resume(); await writing; }
  });

  it('an older write delayed behind a newer write cannot overwrite it', async () => {
    const delayed = pauseFirstBatch(db);
    const writing = push(delayed.db, [message('same', 1)]);
    try {
      await delayed.ready;
      await push(db, [message('same', 2)]);
      delayed.resume();
      const result = await writing;
      expect(result.accepted).toEqual([]);
      expect(result.conflicts[0]?.hlc).toBe(message('same', 2).hlc);
      const pulled = await pullSince(db, 'test-space', 0);
      expect(pulled.records[0]?.data?.content).toBe('same-2');
      expect(await getCurrentSeq(db)).toBe(1);
    } finally { delayed.resume(); await writing; }
  });

  it('a failed batch rolls back both records and allocated sequence numbers', async () => {
    await db.prepare(`CREATE TRIGGER reject_test_record BEFORE INSERT ON records
      WHEN NEW.id = 'reject' BEGIN SELECT RAISE(ABORT, 'intentional test failure'); END`).run();
    await expect(push(db, [message('good'), message('reject')])).rejects.toThrow();
    expect(await getCurrentSeq(db)).toBe(0);
    expect((await pullSince(db, 'test-space', 0)).records).toEqual([]);
  });

  it('wipe tombstones cannot arrive behind an already observed cursor', async () => {
    await push(db, [message('remove-me')]);
    const delayed = pauseFirstBatch(db);
    const wiping = wipeSpace(delayed.db, undefined, 'test-space', WIPE_PHRASE);
    try {
      await delayed.ready;
      await push(db, [message('fast')]);
      const before = await pullSince(db, 'test-space', 1);
      delayed.resume();
      await wiping;
      const after = await pullSince(db, 'test-space', before.next);
      expect(after.records.find((r) => r.id === 'remove-me')?.deleted).toBe(true);
    } finally { delayed.resume(); await wiping; }
  });

  it('serving a page does not claim the device has already saved it', async () => {
    await push(db, [message('page')]);
    const page = await pullSince(db, 'test-space', 0, 500, 'test-device');
    const before = await db.prepare('SELECT last_pull_seq FROM devices WHERE id=?1')
      .bind('test-device').first<{ last_pull_seq: number }>();
    expect(before?.last_pull_seq).toBe(0);
    await pullSince(db, 'test-space', page.next, 500, 'test-device');
    const after = await db.prepare('SELECT last_pull_seq FROM devices WHERE id=?1')
      .bind('test-device').first<{ last_pull_seq: number }>();
    expect(after?.last_pull_seq).toBe(page.next);
  });
  it('a full 200-record batch and its retry keep stable, unique sequences', async () => {
    const records = Array.from({ length: 200 }, (_, i) => message(`bulk-${i}`));
    const result = await push(db, records);
    expect(result.accepted).toHaveLength(200);
    expect(result.cursor).toBe(200);
    const retry = await push(db, records);
    expect(retry.accepted).toEqual([]);
    expect(retry.conflicts).toHaveLength(200);
    expect(retry.cursor).toBe(200);
    let cursor = 0;
    const seen: string[] = [];
    do {
      const page = await pullSince(db, 'test-space', cursor, 50);
      seen.push(...page.records.map((r) => r.id));
      expect(page.next).toBeGreaterThan(cursor);
      cursor = page.next;
      if (!page.hasMore) break;
    } while (true);
    expect(new Set(seen).size).toBe(200);
    expect(cursor).toBe(200);
  });

  it('concurrent commits produce distinct sequences visible through pagination', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => push(db, [message(`parallel-${i}`)])));
    const page = await pullSince(db, 'test-space', 0);
    expect(page.records).toHaveLength(12);
    expect(page.records.map((r) => r.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(await getCurrentSeq(db)).toBe(12);
  });

  it('wipe advances a future HLC and leaves other spaces untouched', async () => {
    const future = { ...message('future'), hlc: '9000000000000-9999-clock-ahead' };
    await push(db, [future]);
    await pushBatch(db, { spaceId: 'other-space', deviceId: 'other-device', records: [message('other')] });
    const wiped = await wipeSpace(db, undefined, 'test-space', WIPE_PHRASE);
    expect(wiped).toMatchObject({ ok: true, cursor: 3 });
    const removed = (await pullSince(db, 'test-space', 1)).records[0];
    expect(removed.deleted).toBe(true);
    expect(removed.data).toBeNull();
    expect(removed.hlc > future.hlc).toBe(true);
    const other = (await pullSince(db, 'other-space', 0)).records[0];
    expect(other.deleted).toBe(false);
    expect(other.seq).toBe(2);
  });

  it('a failed wipe rolls back tombstones and the sequence counter together', async () => {
    await push(db, [message('good'), message('reject')]);
    await db.prepare(`CREATE TRIGGER reject_test_record BEFORE UPDATE ON records
      WHEN NEW.id = 'reject' AND NEW.deleted = 1
      BEGIN SELECT RAISE(ABORT, 'intentional wipe failure'); END`).run();
    await expect(wipeSpace(db, undefined, 'test-space', WIPE_PHRASE)).rejects.toThrow();
    expect(await getCurrentSeq(db)).toBe(2);
    const page = await pullSince(db, 'test-space', 0);
    expect(page.records).toHaveLength(2);
    expect(page.records.every((r) => !r.deleted)).toBe(true);
  });

  it('wipe requires the exact phrase and an empty wipe does not reset the counter', async () => {
    await push(db, [message('keep')]);
    expect((await wipeSpace(db, undefined, 'test-space', 'wrong')).ok).toBe(false);
    expect((await pullSince(db, 'test-space', 0)).records[0].deleted).toBe(false);
    expect((await wipeSpace(db, undefined, 'empty-space', WIPE_PHRASE)).cursor).toBe(1);
    expect(await getCurrentSeq(db)).toBe(1);
  });

  it('admin deletion commits after concurrent writes without deleting unrelated records', async () => {
    await push(db, [message('admin-target')]);
    const delayed = pauseFirstBatch(db);
    const deleting = deleteRecord(delayed.db, 'test-space', 'message', 'admin-target');
    try {
      await delayed.ready;
      await push(db, [message('unrelated')]);
      const before = await pullSince(db, 'test-space', 1);
      delayed.resume();
      await deleting;
      const after = await pullSince(db, 'test-space', before.next);
      expect(after.records.map((r) => [r.id, r.deleted])).toEqual([['admin-target', true]]);
      expect((await pullSince(db, 'test-space', 0)).records.find((r) => r.id === 'unrelated')?.deleted).toBe(false);
      const cursor = await getCurrentSeq(db);
      await deleteRecord(db, 'test-space', 'message', 'missing');
      expect(await getCurrentSeq(db)).toBe(cursor);
    } finally { delayed.resume(); await deleting; }
  });

  it('family group: preserves original uid on todo toggle and rejects unauthorized edits/deletes', async () => {
    await pushBatch(db, {
      spaceId: 'default',
      deviceId: 'dev_a',
      userId: 'usr_a',
      records: [
        { type: 'message', id: 'msg_a', hlc: '1763184000100-0001-dev_a', data: { content: 'A 的日记' }, ts: 1000 },
        { type: 'bill', id: 'bill_a', hlc: '1763184000100-0002-dev_a', data: { amount: 25, category: '餐饮' }, ts: 1000 },
        { type: 'todo', id: 'todo_a', hlc: '1763184000100-0003-dev_a', data: { content: '买菜', isCompleted: false }, ts: 1000 }
      ]
    });

    // B 尝试共同勾选 todo（允许，且保留原作者 usr_a），同时尝试删 A 的消息、改 A 的账单、删 A 的待办（全部应拒绝）
    const resB = await pushBatch(db, {
      spaceId: 'default',
      deviceId: 'dev_b',
      userId: 'usr_b',
      records: [
        { type: 'todo', id: 'todo_a', hlc: '1763184000200-0001-dev_b', data: { content: '买菜', isCompleted: true }, ts: 2000 },
        { type: 'message', id: 'msg_a', hlc: '1763184000200-0002-dev_b', deleted: true, data: null, ts: 2000 },
        { type: 'bill', id: 'bill_a', hlc: '1763184000200-0003-dev_b', data: { amount: 999 }, ts: 2000 },
        { type: 'todo', id: 'todo_b', hlc: '1763184000200-0004-dev_b', data: { content: 'B 的待办', isCompleted: false }, ts: 2000 }
      ]
    });
    expect(resB.accepted).toEqual(['todo_a', 'todo_b']);
    expect(resB.rejected).toEqual(['msg_a', 'bill_a']);
    expect(resB.conflicts.map((c) => c.id)).toEqual(['msg_a', 'bill_a']);

    // B 试图删除 A 的 todo 同样应被拒绝
    const delTodoRes = await pushBatch(db, {
      spaceId: 'default',
      deviceId: 'dev_b',
      userId: 'usr_b',
      records: [
        { type: 'todo', id: 'todo_a', hlc: '1763184000300-0001-dev_b', deleted: true, data: null, ts: 3000 }
      ]
    });
    expect(delTodoRes.accepted).toEqual([]);
    expect(delTodoRes.rejected).toEqual(['todo_a']);

    const pulled = await pullSince(db, 'default', 0);
    const todoA = pulled.records.find((r) => r.id === 'todo_a');
    expect(todoA?.uid).toBe('usr_a');
    expect(todoA?.data?.isCompleted).toBe(true);
    expect(todoA?.deleted).toBe(false);
    expect(pulled.records.find((r) => r.id === 'msg_a')?.deleted).toBe(false);
    expect(pulled.records.find((r) => r.id === 'bill_a')?.data?.amount).toBe(25);
  });

  it('family group: isolates inspire messages by uid and excludes all settings from auto push/pull', async () => {
    const pushRes = await pushBatch(db, {
      spaceId: 'default',
      deviceId: 'dev_a',
      userId: 'usr_a',
      records: [
        { type: 'setting', id: 'language', hlc: '1763184000100-0001-dev_a', data: { language: 'en' }, ts: 1000 },
        { type: 'setting', id: 'models', hlc: '1763184000100-0002-dev_a', data: { providers: {}, assignments: {} }, ts: 1000 },
        { type: 'setting', id: 'ai', hlc: '1763184000100-0003-dev_a', data: { thinkingEffort: 'high' }, ts: 1000 },
        { type: 'message', id: 'pub_msg', hlc: '1763184000100-0004-dev_a', data: { sessionKey: '2026-11-19', content: '共享日记' }, ts: 1000 },
        { type: 'message', id: 'insp_a', hlc: '1763184000100-0005-dev_a', data: { sessionKey: 'inspire_session', isInspire: true, content: 'A 的灵感秘密' }, ts: 1001 }
      ]
    });
    expect(pushRes.accepted).toEqual(['language', 'models', 'ai', 'pub_msg', 'insp_a']);

    const pullA = await pullSince(db, 'default', 0, 500, 'dev_a', 'usr_a');
    expect(pullA.records.map((r) => r.id)).toEqual(['pub_msg', 'insp_a']);

    const pullB = await pullSince(db, 'default', 0, 500, 'dev_b', 'usr_b');
    expect(pullB.records.map((r) => r.id)).toEqual(['pub_msg']);
    expect(pullB.next).toBe(2);

    const pullBNext = await pullSince(db, 'default', pullB.next, 500, 'dev_b', 'usr_b');
    expect(pullBNext.records).toEqual([]);
    expect(pullBNext.next).toBe(2);
  });

  it('manual AI settings API: isolates by uid, rejects empty config, and never leaks into pullSince', async () => {
    const now = Date.now();
    await db.batch([
      db.prepare("INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at) VALUES ('usr_a', 'default', '爸爸', 'blue', 'tok_a', ?1, ?1)").bind(now),
      db.prepare("INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at) VALUES ('usr_b', 'default', '妈妈', 'rose', 'tok_b', ?1, ?1)").bind(now + 1),
      db.prepare("INSERT INTO tokens (id, space_id, name, hash, prefix, user_id, created_at) VALUES ('tok_a', 'default', '爸爸', ?1, 'sync_tok_a', 'usr_a', ?2)").bind(await sha256('sync_token_a'), now),
      db.prepare("INSERT INTO tokens (id, space_id, name, hash, prefix, user_id, created_at) VALUES ('tok_b', 'default', '妈妈', ?1, 'sync_tok_b', 'usr_b', ?2)").bind(await sha256('sync_token_b'), now)
    ]);

    // 空配置禁止上传
    const emptyRes = await settingsApiPut({
      request: new Request('http://localhost/api/v1/settings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer sync_token_a', 'Content-Type': 'application/json', 'X-Device-Id': 'dev_a' },
        body: JSON.stringify({
          models: {
            providers: { custom: { id: 'custom', apiKey: '', baseUrl: '', models: [] } },
            assignments: {}
          },
          ai: { thinkingEffort: 'auto' }
        })
      }),
      platform: { env: { DB: db } }
    } as any);
    expect(emptyRes.status).toBe(400);

    // 成员 A 上传有效配置
    const uploadA = await settingsApiPut({
      request: new Request('http://localhost/api/v1/settings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer sync_token_a', 'Content-Type': 'application/json', 'X-Device-Id': 'dev_a' },
        body: JSON.stringify({
          models: {
            providers: { openai: { id: 'openai', apiKey: 'sk-a-123', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o'] } },
            assignments: { text: { providerId: 'openai', modelId: 'gpt-4o' } }
          },
          ai: { thinkingEffort: 'high', timeoutSecs: 90, contextMessageCount: 8 }
        })
      }),
      platform: { env: { DB: db } }
    } as any);
    expect(uploadA.status).toBe(200);

    // 成员 B 拉取自己的配置 -> 不存在，绝不串读到 A 的配置
    const getB = await settingsApiGet({
      request: new Request('http://localhost/api/v1/settings', {
        method: 'GET',
        headers: { Authorization: 'Bearer sync_token_b' }
      }),
      platform: { env: { DB: db } }
    } as any);
    expect(getB.status).toBe(200);
    const bodyB = await getB.json();
    expect(bodyB.exists).toBe(false);
    expect(bodyB.settings).toBeNull();

    // 成员 A 拉取自己的配置 -> 完整返回
    const getA = await settingsApiGet({
      request: new Request('http://localhost/api/v1/settings', {
        method: 'GET',
        headers: { Authorization: 'Bearer sync_token_a' }
      }),
      platform: { env: { DB: db } }
    } as any);
    expect(getA.status).toBe(200);
    const bodyA = await getA.json();
    expect(bodyA.exists).toBe(true);
    expect(bodyA.settings.models.providers.openai.apiKey).toBe('sk-a-123');
    expect(bodyA.settings.ai.thinkingEffort).toBe('high');

    // 自动 pullSince 绝不返回 user_setting
    const pullA = await pullSince(db, 'default', 0, 500, 'dev_a', 'usr_a');
    expect(pullA.records).toEqual([]);
  });

  it('family group: lists space members with default colors and disables client /api/v1/wipe', async () => {
    const now = Date.now();
    await db.batch([
      db.prepare("INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at) VALUES ('usr_1', 'default', '爸爸', '', 'tok_1', ?1, ?1)").bind(now),
      db.prepare("INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at) VALUES ('usr_2', 'default', '妈妈', 'rose', 'tok_2', ?1, ?1)").bind(now + 1),
      db.prepare("INSERT INTO tokens (id, space_id, name, hash, prefix, user_id, created_at) VALUES ('tok_1', 'default', '爸爸', ?1, 'sync_test1', 'usr_1', ?2)").bind(await sha256('sync_test_token_1'), now)
    ]);

    const members = await listSpaceMembers(db, 'default');
    expect(members).toEqual([
      { id: 'usr_1', name: '爸爸', color: 'blue', updatedAt: now },
      { id: 'usr_2', name: '妈妈', color: 'rose', updatedAt: now + 1 }
    ]);

    const req = new Request('http://localhost/api/v1/wipe', {
      method: 'POST',
      headers: { Authorization: 'Bearer sync_test_token_1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: WIPE_PHRASE })
    });
    const resp = await wipeApiPost({ request: req, platform: { env: { DB: db } } } as any);
    expect(resp.status).toBe(403);
  });

});
