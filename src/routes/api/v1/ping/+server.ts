import { json, type RequestHandler } from '@sveltejs/kit';
import { verifySyncToken, listSpaceMembers } from '$lib/server/auth';
import { SERVER_VERSION } from '$lib/server/version';

export const GET: RequestHandler = async ({ request, platform }) => {
  const db = platform?.env?.DB;
  if (!db) {
    return json({ ok: false, error: 'Database unavailable' }, { status: 503 });
  }

  const authHeader = request.headers.get('Authorization') || '';
  const auth = await verifySyncToken(db, authHeader);
  if (!auth.ok) {
    return json({ ok: false, error: 'Invalid or revoked token' }, { status: 401 });
  }

  const spaceId = auth.spaceId || 'default';
  const members = await listSpaceMembers(db, spaceId);

  return json({
    ok: true,
    protocol: 1,
    server: SERVER_VERSION,
    time: Date.now(),
    user: {
      id: auth.userId,
      name: auth.userName
    },
    members
  });
};
