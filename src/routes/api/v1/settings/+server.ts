import { json, type RequestHandler } from '@sveltejs/kit';
import { verifySyncToken } from '$lib/server/auth';
import { getUserAiSettings, saveUserAiSettings, type UserAiSettingsPayload } from '$lib/server/records';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Device-Id'
};

export const OPTIONS: RequestHandler = async () => {
  return new Response(null, { headers: corsHeaders });
};

export const GET: RequestHandler = async ({ request, platform }) => {
  const db = platform?.env?.DB;
  if (!db) {
    return json({ ok: false, error: 'Database unavailable' }, { status: 503, headers: corsHeaders });
  }

  const authHeader = request.headers.get('Authorization') || '';
  const auth = await verifySyncToken(db, authHeader);
  if (!auth.ok || !auth.spaceId) {
    return json({ ok: false, error: 'Invalid or revoked token' }, { status: 401, headers: corsHeaders });
  }
  if (!auth.userId) {
    return json({ ok: false, error: 'Token is not bound to a family member' }, { status: 400, headers: corsHeaders });
  }

  try {
    const result = await getUserAiSettings(db, auth.spaceId, auth.userId);
    return json(
      {
        ok: true,
        userId: auth.userId,
        exists: result.exists,
        updatedAt: result.updatedAt,
        settings: result.settings
      },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return json({ ok: false, error: err?.message || 'Failed to load settings' }, { status: 500, headers: corsHeaders });
  }
};

export const PUT: RequestHandler = async ({ request, platform }) => {
  const db = platform?.env?.DB;
  if (!db) {
    return json({ ok: false, error: 'Database unavailable' }, { status: 503, headers: corsHeaders });
  }

  const authHeader = request.headers.get('Authorization') || '';
  const auth = await verifySyncToken(db, authHeader);
  if (!auth.ok || !auth.spaceId) {
    return json({ ok: false, error: 'Invalid or revoked token' }, { status: 401, headers: corsHeaders });
  }
  if (!auth.userId) {
    return json({ ok: false, error: 'Token is not bound to a family member' }, { status: 400, headers: corsHeaders });
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Invalid JSON payload' }, { status: 400, headers: corsHeaders });
  }

  const payload: UserAiSettingsPayload = (body?.settings ?? body) as UserAiSettingsPayload;
  const deviceId = request.headers.get('X-Device-Id') || 'unknown_device';

  try {
    const result = await saveUserAiSettings(db, auth.spaceId, auth.userId, deviceId, payload);
    if (!result.ok) {
      return json(
        { ok: false, code: result.code, error: result.error },
        { status: 400, headers: corsHeaders }
      );
    }
    return json(
      {
        ok: true,
        userId: auth.userId,
        updatedAt: result.updatedAt
      },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return json({ ok: false, error: err?.message || 'Failed to save settings' }, { status: 500, headers: corsHeaders });
  }
};
