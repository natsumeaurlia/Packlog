import type { CloudContext } from 'void';
import { sha256Hex } from './auth.ts';
import { error, parseCookies } from './http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from './rate-limit.ts';
import { hasAuthHeaderWithoutSession } from './security.ts';
import { SHARE_COOKIE_MAX_AGE_SEC, decodeShareToken, issueShareProof, verifyShareProof } from './share.ts';
import type { AuthUser, ProjectShareLinkRow } from './types.ts';

const COOKIE = 'tasklog_pshare';

// Unlisted routes treat a link cookie as anonymous; project-share.test.ts sweeps every route to enforce this.
export const LINK_ROUTES: Readonly<Partial<Record<string, 'view' | 'edit'>>> = {
  'GET /api/bootstrap': 'view',
  'GET /api/projects/:key': 'view',
  'GET /api/projects/:key/home': 'view',
  'GET /api/projects/:key/issues': 'view',
  'GET /api/issues/:key': 'view',
  'GET /api/gantt': 'view',
  'GET /api/projects/:key/wikis': 'view',
  'GET /api/projects/:key/wikis/:wiki{.+}': 'view',
  'GET /api/projects/:key/documents': 'view',
  'GET /api/projects/:key/documents/:id': 'view',
  'GET /api/projects/:key/files': 'view',
  'GET /api/attachments/:id/download': 'view',
  'POST /api/projects/:key/issues': 'edit',
  'PATCH /api/issues/:key': 'edit',
  'DELETE /api/issues/:key': 'edit',
  'POST /api/issues/:key/comments': 'edit',
  'PATCH /api/issues/:key/comments/:id': 'edit',
  'DELETE /api/issues/:key/comments/:id': 'edit',
  'POST /api/issues/:key/relations': 'edit',
  'DELETE /api/issues/:key/relations/:id': 'edit',
  'POST /api/projects/:key/wikis': 'edit',
  'PATCH /api/projects/:key/wikis/:wiki{.+}': 'edit',
  'DELETE /api/projects/:key/wikis/:wiki{.+}': 'edit',
  'POST /api/projects/:key/documents': 'edit',
  'PATCH /api/projects/:key/documents/:id': 'edit',
  'DELETE /api/projects/:key/documents/:id': 'edit',
  'POST /api/projects/:key/files/upload': 'edit',
  'POST /api/projects/:key/files/folder': 'edit',
  'PATCH /api/attachments/:id': 'edit',
  'DELETE /api/attachments/:id': 'edit',
};

export const CLEAR_LINK_COOKIE = `${COOKIE}=; Path=/api; Max-Age=0`;

export async function linkCookie(token: string, passwordHash: string | null): Promise<string> {
  return `${COOKIE}=${token}.${await issueShareProof(token, passwordHash)}; HttpOnly; SameSite=Lax; Path=/api; Max-Age=${SHARE_COOKIE_MAX_AGE_SEC}`;
}

type LinkRow = Omit<AuthUser, 'role' | 'link'> &
  Pick<ProjectShareLinkRow, 'project_id' | 'password_hash' | 'can_edit'> & { link_id: number; project_key: string };

export async function linkGuest(c: CloudContext): Promise<AuthUser | Response | null> {
  const request = c.req.raw;
  const route = c.req.matchedRoutes.find((r) => r.method === request.method);
  const need = LINK_ROUTES[`${request.method} ${route?.path}`];
  // Such a request skips the CSRF check, and a key that signs no one in would leave the link cookie to answer it.
  if (!need || hasAuthHeaderWithoutSession(request)) return null;
  const [rawToken = '', issuedSec = '', hash = ''] = (parseCookies(request)[COOKIE] ?? '').split('.');
  const token = decodeShareToken(rawToken);
  if (!token) return null;
  const row = await c.env.DB.prepare(
    `SELECT u.id, u.user_id, u.email, u.name, u.avatar_color, u.avatar_url, u.created_at,
            l.id AS link_id, l.project_id, l.password_hash, l.can_edit, p.project_key
       FROM project_share_links l JOIN projects p ON p.id = l.project_id JOIN users u ON u.id = l.actor_id
      WHERE l.token_hash = ?`
  )
    .bind(await sha256Hex(token))
    .first<LinkRow>();
  if (!row || !(await verifyShareProof(token, row.password_hash, issuedSec, hash))) return null;
  if (need === 'edit' && !row.can_edit) return error('この共有リンクは閲覧専用です', 403, 'SHARE_READ_ONLY');

  const ip = clientRateKey(request);
  const budgets =
    need === 'view'
      ? [{ key: `pshare:read:${ip}`, limit: 600, windowSec: 60 }]
      : [
          { key: `pshare:write:${row.link_id}:${ip}`, limit: 60, windowSec: 900 },
          { key: `pshare:write:${row.link_id}`, limit: 300, windowSec: 900 },
          // A delete cannot be undone, so a leaked link removes only so much before someone notices.
          ...(request.method === 'DELETE' ? [{ key: `pshare:delete:${row.link_id}`, limit: 30, windowSec: 900 }] : []),
        ];
  for (const budget of budgets) {
    const used = await consumeRateLimit(c.env.DB, budget);
    if (!used.allowed) return rateLimitError(used.retryAfterSec);
  }
  const { link_id: id, project_id, project_key, can_edit, password_hash: _, ...actor } = row;
  return { ...actor, role: 'guest', link: { id, project_id, project_key, can_edit: can_edit === 1 } };
}
