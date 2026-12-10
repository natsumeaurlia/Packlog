import type { CloudContext } from 'void';
import { sha256Hex } from './auth.ts';
import { parseCookies } from './http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from './rate-limit.ts';
import { hasAuthHeaderWithoutSession } from './security.ts';
import { SHARE_COOKIE_MAX_AGE_SEC, decodeShareToken, issueShareProof, verifyShareProof } from './share.ts';
import type { AuthUser, ProjectShareLinkRow } from './types.ts';

const COOKIE = 'tasklog_pshare';

// Unlisted routes treat a link cookie as anonymous; project-share.test.ts sweeps every route to enforce this.
export const LINK_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/bootstrap',
  'GET /api/projects/:key',
  'GET /api/projects/:key/home',
  'GET /api/projects/:key/issues',
  'GET /api/issues/:key',
  'GET /api/gantt',
  'GET /api/projects/:key/wikis',
  'GET /api/projects/:key/wikis/:wiki{.+}',
  'GET /api/projects/:key/documents',
  'GET /api/projects/:key/documents/:id',
  'GET /api/projects/:key/files',
  'GET /api/attachments/:id/download',
]);

export const CLEAR_LINK_COOKIE = `${COOKIE}=; Path=/api; Max-Age=0`;

export async function linkCookie(token: string, passwordHash: string | null): Promise<string> {
  return `${COOKIE}=${token}.${await issueShareProof(token, passwordHash)}; HttpOnly; SameSite=Lax; Path=/api; Max-Age=${SHARE_COOKIE_MAX_AGE_SEC}`;
}

export async function linkGuest(c: CloudContext): Promise<AuthUser | Response | null> {
  const request = c.req.raw;
  const route = c.req.matchedRoutes.find((r) => r.method === request.method);
  if (!LINK_ROUTES.has(`${request.method} ${route?.path}`)) return null;
  // A request that names a key is answered by that key or by nobody, not by a link cookie sent with it.
  if (hasAuthHeaderWithoutSession(request) || c.req.query('apiKey')) return null;
  const [rawToken = '', issuedSec = '', hash = ''] = (parseCookies(request)[COOKIE] ?? '').split('.');
  const token = decodeShareToken(rawToken);
  if (!token) return null;
  const row = await c.env.DB.prepare(
    `SELECT l.id, l.project_id, l.password_hash, l.created_at, p.project_key
       FROM project_share_links l JOIN projects p ON p.id = l.project_id WHERE l.token_hash = ?`
  )
    .bind(await sha256Hex(token))
    .first<Omit<ProjectShareLinkRow, 'token_hash' | 'created_by'> & { project_key: string }>();
  if (!row || !(await verifyShareProof(token, row.password_hash, issuedSec, hash))) return null;
  const used = await consumeRateLimit(c.env.DB, { key: `pshare:read:${clientRateKey(request)}`, limit: 600, windowSec: 60 });
  if (!used.allowed) return rateLimitError(used.retryAfterSec);
  const { id, project_id, project_key, created_at } = row;
  // Id 0 is no user, so whatever is looked up by the reader's id finds nothing.
  const reader = { id: 0, user_id: '', email: '', name: '共有リンク', avatar_color: '#495057', avatar_url: null, created_at };
  return { ...reader, role: 'guest', link: { id, project_id, project_key } };
}
