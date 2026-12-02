import { getCurrentSeq } from './db';
import { WIPE_PHRASE } from '$lib/confirm';

export interface SyncEnvelope {
  type: string;
  id: string;
  v?: number;
  uid?: string;
  hlc: string;
  ts?: number;
  deleted?: boolean;
  data: Record<string, unknown> | null;
  seq?: number;
}

export interface PushOptions {
  spaceId: string;
  deviceId: string;
  deviceName?: string;
  platform?: string;
  tokenId?: string;
  userId?: string;
  records: SyncEnvelope[];
}

export interface PushResult {
  accepted: string[];
  rejected: string[];
  conflicts: SyncEnvelope[];
  cursor: number;
}

interface StoredRecord {
  type: string;
  id: string;
  v: number;
  uid: string;
  hlc: string;
  ts: number;
  deleted: number;
  data: string | null;
  seq: number;
}

function envelope(row: Partial<StoredRecord> | undefined): SyncEnvelope {
  if (!row || typeof row.type !== 'string' || typeof row.id !== 'string'
    || typeof row.hlc !== 'string' || typeof row.seq !== 'number') {
    throw new Error('Missing stored conflict record');
  }
  return {
    type: row.type, id: row.id, v: row.v ?? 1, uid: row.uid || 'usr_default',
    hlc: row.hlc, ts: row.ts, deleted: row.deleted === 1,
    data: row.data ? JSON.parse(row.data) : null, seq: row.seq
  };
}

/** Version comparison, sequence allocation and writes share one D1 transaction. */
export async function pushBatch(db: D1Database, opts: PushOptions): Promise<PushResult> {
  const startTime = Date.now();
  const { spaceId, deviceId, deviceName, platform, tokenId, records } = opts;
  if (!records || records.length === 0) {
    return { accepted: [], rejected: [], conflicts: [], cursor: await getCurrentSeq(db) };
  }

  // 所有 setting / user_setting 不参与自动同步：直接确认以兼容未升级客户端的 outbox 清理，不落库
  const ignoredSettingIds: string[] = [];
  const activeRecords: SyncEnvelope[] = [];
  for (const rec of records) {
    if (rec.type === 'setting' || rec.type === 'user_setting') {
      ignoredSettingIds.push(rec.id);
    } else {
      activeRecords.push(rec);
    }
  }

  if (activeRecords.length === 0) {
    return {
      accepted: ignoredSettingIds,
      rejected: [],
      conflicts: [],
      cursor: await getCurrentSeq(db)
    };
  }

  const callerUid = opts.userId?.trim() ? opts.userId.trim() : null;
  const statements: D1PreparedStatement[] = [];
  const now = Date.now();
  for (const rec of activeRecords) {
    const incomingDeleted = rec.deleted ? 1 : 0;
    const insertUid = callerUid || rec.uid || 'usr_default';
    // Decide against the version present at commit time, not a previous SELECT.
    statements.push(db.prepare(
      `UPDATE meta SET value = CAST(value AS INTEGER) + 1
       WHERE key = 'seq' AND NOT EXISTS (
         SELECT 1 FROM records
         WHERE space_id = ?1 AND type = ?2 AND id = ?3
           AND (
             hlc >= ?4
             OR NOT (
               ?5 IS NULL
               OR uid = ?5
               OR uid = 'usr_default'
               OR uid = ''
               OR uid IS NULL
               OR type IN ('session', 'tag', 'diary')
               OR (type = 'todo' AND ?6 = 0)
             )
           )
       )`
    ).bind(spaceId, rec.type, rec.id, rec.hlc, callerUid, incomingDeleted));
    statements.push(db.prepare(
      `INSERT INTO records (space_id, type, id, v, data, deleted, hlc, ts, device_id, uid, seq, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
         (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq'), ?11)
       ON CONFLICT(space_id, type, id) DO UPDATE SET
         v = excluded.v, data = excluded.data, deleted = excluded.deleted,
         hlc = excluded.hlc, ts = excluded.ts, device_id = excluded.device_id,
         uid = CASE
           WHEN records.uid IS NULL OR records.uid = '' OR records.uid = 'usr_default' THEN excluded.uid
           ELSE records.uid
         END,
         seq = excluded.seq, updated_at = excluded.updated_at
       WHERE excluded.hlc > records.hlc AND (
         ?12 IS NULL
         OR records.uid = ?12
         OR records.uid = 'usr_default'
         OR records.uid = ''
         OR records.uid IS NULL
         OR records.type IN ('session', 'tag', 'diary')
         OR (records.type = 'todo' AND excluded.deleted = 0)
       )
       RETURNING id`
    ).bind(
      spaceId,
      rec.type,
      rec.id,
      rec.v ?? 1,
      rec.deleted ? null : JSON.stringify(rec.data ?? {}),
      incomingDeleted,
      rec.hlc,
      rec.ts ?? now,
      deviceId,
      insertUid,
      now,
      callerUid
    ));
    // Return conflicts from the same transaction, including the actual winner.
    statements.push(db.prepare(
      'SELECT type, id, v, uid, hlc, ts, deleted, data, seq FROM records WHERE space_id = ?1 AND type = ?2 AND id = ?3'
    ).bind(spaceId, rec.type, rec.id));
  }
  statements.push(db.prepare("SELECT CAST(value AS INTEGER) AS seq FROM meta WHERE key = 'seq'"));
  const results = await db.batch<Partial<StoredRecord>>(statements);
  const accepted: string[] = [...ignoredSettingIds];
  const rejected: string[] = [];
  const conflicts: SyncEnvelope[] = [];
  activeRecords.forEach((rec, i) => {
    if (results[i * 3 + 1].results.length > 0) {
      accepted.push(rec.id);
    } else {
      const winner = results[i * 3 + 2].results[0];
      if (callerUid && winner && typeof winner.hlc === 'string' && rec.hlc > winner.hlc) {
        rejected.push(rec.id);
      }
      conflicts.push(envelope(winner));
    }
  });
  const finalSeq = Number(results[results.length - 1].results[0]?.seq);
  if (!Number.isSafeInteger(finalSeq)) throw new Error('Invalid committed sync sequence');

  // 2. 更新设备活跃状态
  await db
    .prepare(
      `INSERT INTO devices (space_id, id, name, platform, token_id, first_seen, last_seen, last_push)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6)
       ON CONFLICT(space_id, id) DO UPDATE SET
         name = COALESCE(?3, name),
         platform = COALESCE(?4, platform),
         token_id = COALESCE(?5, token_id),
         last_seen = ?6,
         last_push = ?6`
    )
    .bind(spaceId, deviceId, deviceName ?? null, platform ?? null, tokenId ?? null, Date.now())
    .run()
    .catch(() => {});

  // 3. 记录同步统计日志
  const elapsed = Date.now() - startTime;
  await db
    .prepare(
      'INSERT INTO sync_log (at, device_id, kind, count, conflicts, ms, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)'
    )
    .bind(Date.now(), deviceId, 'push', accepted.length, conflicts.length, elapsed)
    .run()
    .catch(() => {});

  // 清理多余的旧日志，保持在 1000 条以内
  db.prepare('DELETE FROM sync_log WHERE id NOT IN (SELECT id FROM sync_log ORDER BY id DESC LIMIT 1000)')
    .run()
    .catch(() => {});

  return {
    accepted,
    rejected,
    conflicts,
    cursor: finalSeq
  };
}

/**
 * 增量拉取自上次游标以来的记录
 */
export async function pullSince(
  db: D1Database,
  spaceId: string,
  since: number,
  limit: number = 500,
  deviceId?: string,
  viewerUid?: string
): Promise<{ records: SyncEnvelope[]; next: number; hasMore: boolean }> {
  const safeLimit = Math.min(Math.max(1, limit), 1000);
  const uidFilter = viewerUid?.trim() ? viewerUid.trim() : null;
  const pullSql = `SELECT type, id, v, data, deleted, hlc, ts, seq, uid
       FROM records
       WHERE space_id = ?1
         AND seq > ?2
         AND type NOT IN ('setting', 'user_setting')
         AND (
           ?3 IS NULL
           OR NOT (
             type = 'message'
             AND deleted = 0
             AND (
               COALESCE(json_extract(data, '$.isInspire'), 0) = 1
               OR COALESCE(json_extract(data, '$.sessionKey'), '') = 'inspire_session'
             )
             AND COALESCE(uid, '') != ?3
           )
         )
       ORDER BY seq ASC
       LIMIT ?4`;

  const [rows, maxSeqRes] = await db.batch<any>([
    db.prepare(pullSql).bind(spaceId, since, uidFilter, safeLimit + 1),
    db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM records WHERE space_id = ?1').bind(spaceId)
  ]);

  const results = (rows.results || []) as Array<{
    type: string;
    id: string;
    v: number;
    data: string | null;
    deleted: number;
    hlc: string;
    ts: number;
    seq: number;
    uid: string;
  }>;
  const hasMore = results.length > safeLimit;
  const sliced = hasMore ? results.slice(0, safeLimit) : results;

  const records: SyncEnvelope[] = sliced.map((r) => {
    let parsedData: Record<string, unknown> | null = null;
    if (r.data) {
      try {
        parsedData = JSON.parse(r.data);
      } catch {
        parsedData = null;
      }
    }
    return {
      type: r.type,
      id: r.id,
      v: r.v ?? 1,
      uid: r.uid || 'usr_default',
      hlc: r.hlc,
      ts: r.ts ?? Date.now(),
      deleted: r.deleted === 1,
      data: parsedData,
      seq: r.seq
    };
  });

  const lastRecordSeq = records.length > 0 ? (records[records.length - 1].seq ?? since) : since;
  const snapshotMaxSeq = Number((maxSeqRes.results?.[0] as { max_seq?: number } | undefined)?.max_seq ?? 0);
  const nextCursor = hasMore ? lastRecordSeq : Math.max(since, lastRecordSeq, snapshotMaxSeq);

  if (deviceId) {
    // Only `since` acknowledges a cursor already saved by this device.
    // The response's `next` is not acknowledged until a subsequent request.
    await db.prepare('UPDATE devices SET last_seen = ?1, last_pull_seq = ?2 WHERE space_id = ?3 AND id = ?4')
      .bind(Date.now(), since, spaceId, deviceId)
      .run()
      .catch(() => {});
  }

  return {
    records,
    next: nextCursor,
    hasMore
  };
}

async function tombstoneRecords(
  db: D1Database, spaceId: string, target?: { type: string; id: string }
): Promise<number> {
  const now = Date.now();
  const wipeHlc = `${String(now).padStart(13, '0')}-0000-server_delete`;
  const type = target?.type ?? null;
  const id = target?.id ?? null;
  const results = await db.batch<{ seq: number }>([
    // Count and allocate inside the same transaction as the tombstone writes.
    db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) +
      (SELECT COUNT(*) FROM records WHERE space_id = ?1 AND deleted = 0 AND (?2 IS NULL OR (type = ?2 AND id = ?3)))
      WHERE key = 'seq'`).bind(spaceId, type, id),
    db.prepare(`WITH active AS MATERIALIZED (
        SELECT type, id, ROW_NUMBER() OVER (ORDER BY type, id) AS ordinal
        FROM records WHERE space_id = ?1 AND deleted = 0 AND (?4 IS NULL OR (type = ?4 AND id = ?5))
      )
      UPDATE records SET deleted = 1, data = NULL,
        hlc = CASE WHEN hlc < ?2 THEN ?2 ELSE
          printf('%013d-%04d-server_delete',
            CAST(substr(hlc, 1, 13) AS INTEGER) + CASE WHEN CAST(substr(hlc, 15, 4) AS INTEGER) >= 9999 THEN 1 ELSE 0 END,
            CASE WHEN CAST(substr(hlc, 15, 4) AS INTEGER) >= 9999 THEN 0 ELSE CAST(substr(hlc, 15, 4) AS INTEGER) + 1 END)
          END,
        seq = (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq')
          - (SELECT COUNT(*) FROM active)
          + (SELECT ordinal FROM active WHERE active.type = records.type AND active.id = records.id),
        updated_at = ?3
      WHERE space_id = ?1 AND deleted = 0 AND (?4 IS NULL OR (type = ?4 AND id = ?5))`).bind(spaceId, wipeHlc, now, type, id),
    db.prepare("SELECT CAST(value AS INTEGER) AS seq FROM meta WHERE key = 'seq'")
  ]);
  const cursor = Number(results[2].results[0]?.seq);
  if (!Number.isSafeInteger(cursor)) throw new Error('Invalid committed deletion sequence');

  return cursor;
}

/** Admin single-record deletions use the same committed cursor rules as wipe. */
export async function deleteRecord(db: D1Database, spaceId: string, type: string, id: string): Promise<void> {
  await tombstoneRecords(db, spaceId, { type, id });
}

/**
 * 清空远端数据（必须输入精确短语）
 */
export async function wipeSpace(
  db: D1Database,
  blobs: R2Bucket | undefined,
  spaceId: string,
  phrase: string
): Promise<{ ok: boolean; error?: string; cursor?: number }> {
  if (phrase !== WIPE_PHRASE) {
    return { ok: false, error: '确认短语不匹配，无法执行清空操作' };
  }

  const cursor = await tombstoneRecords(db, spaceId);

  // 2. 清理 R2 中的媒体并清空 blobs 表
  if (blobs) {
    try {
      const blobRows = await db.prepare('SELECT hash FROM blobs WHERE space_id = ?1').bind(spaceId).all<{ hash: string }>();
      const hashes = (blobRows.results || []).map((b) => b.hash);
      for (const h of hashes) {
        await blobs.delete(h).catch(() => {});
      }
    } catch {
      // 忽略单个文件清理异常
    }
  }
  await db.prepare('DELETE FROM blobs WHERE space_id = ?1').bind(spaceId).run().catch(() => {});

  return { ok: true, cursor };
}

const PRESET_PROVIDER_URLS = [
  'https://generativelanguage.googleapis.com/v1beta',
  'https://api.openai.com/v1',
  'https://api.deepseek.com',
  'https://api.anthropic.com',
  'https://openrouter.ai/api/v1'
];

export interface UserAiSettingsPayload {
  models: {
    providers: Record<string, any>;
    assignments: Record<string, any>;
  };
  ai?: {
    thinkingEffort?: string;
    timeoutSecs?: number;
    contextMessageCount?: number;
    aiPreferences?: Record<string, any> | null;
  };
}

/**
 * 校验模型配置是否包含至少一个真正可用的供应商（非空占位符）
 */
export function hasUsableProviderConfig(providers: unknown): boolean {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) {
    return false;
  }
  for (const val of Object.values(providers as Record<string, any>)) {
    if (!val || typeof val !== 'object') continue;
    const key = typeof val.apiKey === 'string' ? val.apiKey.trim() : '';
    const url = typeof val.baseUrl === 'string' ? val.baseUrl.trim() : '';
    const hasModels = Array.isArray(val.models) && val.models.length > 0;
    const isPresetWithoutKey =
      PRESET_PROVIDER_URLS.some((preset) => preset.toLowerCase() === url.toLowerCase()) && !key;
    if (key.length > 0 || (url.length > 0 && !isPresetWithoutKey) || hasModels) {
      return true;
    }
  }
  return false;
}

/**
 * 按 uid 手动上传当前成员的 AI 配置（独立于自动同步流）
 */
export async function saveUserAiSettings(
  db: D1Database,
  spaceId: string,
  userId: string,
  deviceId: string,
  payload: UserAiSettingsPayload
): Promise<{ ok: true; updatedAt: number } | { ok: false; code: 'missing_uid' | 'empty_ai_config'; error: string }> {
  const uid = userId?.trim();
  if (!uid) {
    return { ok: false, code: 'missing_uid', error: 'Token is not bound to a family member' };
  }
  if (!payload?.models || !hasUsableProviderConfig(payload.models.providers)) {
    return { ok: false, code: 'empty_ai_config', error: 'Cannot upload empty AI model configuration' };
  }

  const now = Date.now();
  const hlc = `${String(now).padStart(13, '0')}-0000-${deviceId || 'manual_settings'}`;
  const serialized = JSON.stringify({
    models: {
      providers: payload.models.providers,
      assignments: payload.models.assignments ?? {}
    },
    ai: payload.ai ?? {}
  });

  await db.batch([
    db.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq'"),
    db
      .prepare(
        `INSERT INTO records (space_id, type, id, v, data, deleted, hlc, ts, device_id, uid, seq, updated_at)
         VALUES (?1, 'user_setting', ?2, 1, ?3, 0, ?4, ?5, ?6, ?2,
           (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq'), ?5)
         ON CONFLICT(space_id, type, id) DO UPDATE SET
           v = excluded.v,
           data = excluded.data,
           deleted = 0,
           hlc = excluded.hlc,
           ts = excluded.ts,
           device_id = excluded.device_id,
           uid = excluded.uid,
           seq = excluded.seq,
           updated_at = excluded.updated_at`
      )
      .bind(spaceId, uid, serialized, hlc, now, deviceId || 'manual_settings')
  ]);

  return { ok: true, updatedAt: now };
}

/**
 * 按 uid 手动获取当前成员的 AI 配置（仅返回当前成员自己的配置）
 */
export async function getUserAiSettings(
  db: D1Database,
  spaceId: string,
  userId: string
): Promise<{ exists: boolean; updatedAt: number | null; settings: UserAiSettingsPayload | null }> {
  const uid = userId?.trim();
  if (!uid) {
    return { exists: false, updatedAt: null, settings: null };
  }
  const row = await db
    .prepare(
      `SELECT data, updated_at FROM records
       WHERE space_id = ?1 AND type = 'user_setting' AND id = ?2 AND deleted = 0`
    )
    .bind(spaceId, uid)
    .first<{ data: string | null; updated_at: number | null }>();

  if (!row || !row.data) {
    return { exists: false, updatedAt: null, settings: null };
  }
  try {
    const parsed = JSON.parse(row.data) as UserAiSettingsPayload;
    return { exists: true, updatedAt: row.updated_at ?? null, settings: parsed };
  } catch {
    return { exists: false, updatedAt: null, settings: null };
  }
}
