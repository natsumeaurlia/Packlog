import type { CloudContext } from 'void';
import { sha256Hex } from './auth.ts';
import { parseCookies } from './http.ts';
import { visibleCommentsSql } from './issues.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from './rate-limit.ts';
import { hasAuthHeaderWithoutSession } from './security.ts';
import { SHARE_COOKIE_MAX_AGE_SEC, decodeShareToken, issueShareProof, verifyShareProof } from './share.ts';
import type { AttachmentRow, AuthUser, ProjectShareLinkRow } from './types.ts';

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

// After a host or inside a query string, the same path names a file of another site.
const CITED = /(?<![^\s("'<])\/api\/attachments\/(\d+)\/download(?![\w/%.-])/g;

/** Ids of the files `texts` point at by their download address on this site. */
export function citedFiles(...texts: (string | null | undefined)[]): Set<number> {
  return new Set(texts.flatMap((text) => [...(text ?? '').matchAll(CITED)].map((m) => Number(m[1]))));
}

/**
 * The files of a page as the reader is listed them. Nothing stored tells a file added with an internal note
 * from the rest, so a link is listed those that `texts`, the text it is shown on the page, point at.
 */
export function listedFiles<T extends { id: number }>(user: AuthUser, files: T[], ...texts: (string | null | undefined)[]): T[] {
  const cited = user.link && citedFiles(...texts);
  return cited ? files.filter((file) => cited.has(file.id)) : files;
}

/** Whether a link reads the file: a shared file, or one its own issue, wiki page or, belonging to neither, a document shows the link. */
export async function linkReads(db: D1Database, user: AuthUser, att: AttachmentRow): Promise<boolean> {
  if (att.is_shared_file) return true;
  const shown = att.issue_id
    ? db
        .prepare(
          `SELECT description AS text FROM issues WHERE id = ?1
           UNION ALL SELECT cm.content FROM issue_comments cm WHERE cm.issue_id = ?1 ${visibleCommentsSql(user, 'guest')}`
        )
        .bind(att.issue_id)
    : att.wiki_id
      ? db
          .prepare(
            `SELECT w.content AS text FROM wikis w JOIN projects p ON p.id = w.project_id
              WHERE w.id = ? AND w.is_internal = 0 AND p.wiki_enabled = 1`
          )
          .bind(att.wiki_id)
      : db
          .prepare('SELECT content AS text FROM documents WHERE project_id = ? AND content LIKE ?')
          .bind(att.project_id, `%/api/attachments/${att.id}/download%`);
  const { results } = await shown.all<{ text: string | null }>();
  return citedFiles(...results.map((row) => row.text)).has(att.id);
}
