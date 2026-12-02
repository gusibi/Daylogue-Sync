import type { PageServerLoad, Actions } from './$types';
import { fail } from '@sveltejs/kit';
import { sha256, MEMBER_COLORS } from '$lib/server/auth';

export const load: PageServerLoad = async ({ platform }) => {
  const db = platform?.env?.DB;
  if (!db) {
    return { tokens: [], memberColors: [...MEMBER_COLORS] };
  }

  let rows: Array<{
    id: string;
    name: string;
    prefix: string;
    created_at: number;
    last_used: number | null;
    revoked_at: number | null;
    user_id: string | null;
    user_name: string;
    uid: string;
    color: string;
    device_count: number;
  }> = [];

  try {
    const res = await db
      .prepare(`
        SELECT 
          t.id, 
          t.name, 
          t.prefix, 
          t.created_at, 
          t.last_used, 
          t.revoked_at,
          t.user_id,
          COALESCE(u.name, t.name) as user_name,
          COALESCE(u.id, t.user_id, 'usr_' || substr(t.id, 5)) as uid,
          COALESCE(u.color, '') as color,
          (SELECT COUNT(*) FROM devices d WHERE d.token_id = t.id) as device_count
        FROM tokens t
        LEFT JOIN users u ON u.id = t.user_id
        WHERE t.space_id = 'default'
        ORDER BY t.created_at ASC
      `)
      .all<any>();
    rows = res.results || [];
  } catch {
    const res = await db
      .prepare(`
        SELECT 
          t.id, 
          t.name, 
          t.prefix, 
          t.created_at, 
          t.last_used, 
          t.revoked_at,
          t.user_id,
          COALESCE(u.name, t.name) as user_name,
          COALESCE(u.id, t.user_id, 'usr_' || substr(t.id, 5)) as uid,
          '' as color,
          (SELECT COUNT(*) FROM devices d WHERE d.token_id = t.id) as device_count
        FROM tokens t
        LEFT JOIN users u ON u.id = t.user_id
        WHERE t.space_id = 'default'
        ORDER BY t.created_at ASC
      `)
      .all<any>();
    rows = res.results || [];
  }

  const tokens = rows.map((row, idx) => ({
    ...row,
    color: row.color && row.color.trim() ? row.color.trim() : MEMBER_COLORS[idx % MEMBER_COLORS.length]
  }));

  return {
    tokens,
    memberColors: [...MEMBER_COLORS]
  };
};

export const actions: Actions = {
  createToken: async ({ request, platform }) => {
    const db = platform?.env?.DB;
    if (!db) return fail(500, { error: 'Database unavailable' });

    const form = await request.formData();
    const name = form.get('name')?.toString()?.trim();
    const rawColor = form.get('color')?.toString()?.trim() || '';
    if (!name) {
      return fail(400, { error: '请提供用户名称' });
    }

    const countRow = await db
      .prepare("SELECT COUNT(*) as cnt FROM users WHERE space_id = 'default'")
      .first<{ cnt: number }>();
    const existingCount = countRow?.cnt || 0;
    const color = MEMBER_COLORS.includes(rawColor as (typeof MEMBER_COLORS)[number])
      ? rawColor
      : MEMBER_COLORS[existingCount % MEMBER_COLORS.length];

    // 生成随机 24 字节 Token 与唯一 UID
    const rand = crypto.getRandomValues(new Uint8Array(24));
    const rawToken = 'sync_' + Array.from(rand).map((b) => b.toString(16).padStart(2, '0')).join('');
    const tokenHash = await sha256(rawToken);
    const prefix = rawToken.slice(0, 10);
    const tokenId = 'tok_' + crypto.randomUUID().slice(0, 8);
    const userId = 'usr_' + crypto.randomUUID().slice(0, 8);
    const now = Date.now();

    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          'INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)'
        )
        .bind(userId, 'default', name, color, tokenId, now),
      db
        .prepare(
          'INSERT INTO tokens (id, space_id, name, hash, prefix, user_id, created_at, last_used, revoked_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL)'
        )
        .bind(tokenId, 'default', name, tokenHash, prefix, userId, now)
    ];

    // 首位成员创建时，将单用户历史遗留数据自动归属于该成员
    if (existingCount === 0) {
      stmts.push(
        db
          .prepare(
            "UPDATE records SET uid = ?1 WHERE space_id = 'default' AND (uid = 'usr_default' OR uid = '' OR uid IS NULL)"
          )
          .bind(userId)
      );
    }

    await db.batch(stmts);

    return {
      created: true,
      rawToken,
      name,
      userId
    };
  },

  updateUser: async ({ request, platform }) => {
    const db = platform?.env?.DB;
    if (!db) return fail(500, { error: 'Database unavailable' });

    const form = await request.formData();
    const tokenId = form.get('tokenId')?.toString()?.trim();
    const userId = form.get('userId')?.toString()?.trim();
    const name = form.get('name')?.toString()?.trim();
    const rawColor = form.get('color')?.toString()?.trim() || '';

    if (!tokenId || !userId || !name) {
      return fail(400, { error: '请填写完整的用户信息与昵称' });
    }
    const color = MEMBER_COLORS.includes(rawColor as (typeof MEMBER_COLORS)[number])
      ? rawColor
      : MEMBER_COLORS[0];
    const now = Date.now();

    await db.batch([
      db
        .prepare(
          `INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at)
           VALUES (?1, 'default', ?2, ?3, ?4, ?5, ?5)
           ON CONFLICT(id) DO UPDATE SET name = ?2, color = ?3, updated_at = ?5`
        )
        .bind(userId, name, color, tokenId, now),
      db.prepare('UPDATE tokens SET name = ?1, user_id = ?2 WHERE id = ?3').bind(name, userId, tokenId)
    ]);

    return { updated: true };
  },

  rotateToken: async ({ request, platform }) => {
    const db = platform?.env?.DB;
    if (!db) return fail(500, { error: 'Database unavailable' });

    const form = await request.formData();
    const id = form.get('id')?.toString()?.trim();
    if (!id) return fail(400, { error: 'Missing token ID' });

    const existing = await db
      .prepare(
        `SELECT t.id, t.name, t.user_id, u.name as user_name
         FROM tokens t
         LEFT JOIN users u ON u.id = t.user_id
         WHERE t.id = ?1`
      )
      .bind(id)
      .first<{ id: string; name: string; user_id: string | null; user_name: string | null }>();

    if (!existing) {
      return fail(404, { error: 'Token 不存在' });
    }

    const userId = existing.user_id || `usr_${existing.id.replace(/^tok_/, '')}`;
    const userName = existing.user_name || existing.name;

    const rand = crypto.getRandomValues(new Uint8Array(24));
    const rawToken = 'sync_' + Array.from(rand).map((b) => b.toString(16).padStart(2, '0')).join('');
    const tokenHash = await sha256(rawToken);
    const prefix = rawToken.slice(0, 10);
    const now = Date.now();

    await db.batch([
      db
        .prepare(
          'UPDATE tokens SET hash = ?1, prefix = ?2, revoked_at = NULL, created_at = ?3, user_id = ?4 WHERE id = ?5'
        )
        .bind(tokenHash, prefix, now, userId, id),
      db
        .prepare(
          `INSERT INTO users (id, space_id, name, color, token_id, created_at, updated_at)
           VALUES (?1, 'default', ?2, ?3, ?4, ?5, ?5)
           ON CONFLICT(id) DO UPDATE SET token_id = ?4, updated_at = ?5`
        )
        .bind(userId, userName, MEMBER_COLORS[0], id, now)
    ]);

    return {
      rotated: true,
      rawToken,
      name: userName,
      userId
    };
  },

  revokeToken: async ({ request, platform }) => {
    const db = platform?.env?.DB;
    if (!db) return fail(500, { error: 'Database unavailable' });

    const form = await request.formData();
    const id = form.get('id')?.toString();
    if (!id) return fail(400, { error: 'Missing token ID' });

    await db.prepare('UPDATE tokens SET revoked_at = ?1 WHERE id = ?2').bind(Date.now(), id).run();

    return { revoked: true };
  }
};
