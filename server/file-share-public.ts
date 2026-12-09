import { sha256Hex, sqlTime, verifyPassword } from './auth.ts';
import { isBodyObject, PASSWORD_MAX, PASSWORD_WINDOW_MS, prepareAttemptPrune } from './file-share.ts';
import { attachmentContentType, isShownInline, serveAttachment } from './files.ts';
import { error, json, parseCookies } from './http.ts';
import {
  clientRateKey,
  consumeRateLimit,
  evaluateRateLimitCheck,
  evaluateRateLimitConsume,
  prepareRateLimitCheck,
  prepareRateLimitConsume,
  rateLimitError,
} from './rate-limit.ts';
import type { RateLimitRow, RateLimitRule } from './rate-limit.ts';
import { decodeShareToken } from './share.ts';
import { constantTimeEqual } from './totp.ts';
import type { Env, FileShareLinkRow } from './types.ts';

const UNLOCK_COOKIE = 'tasklog_fshare';
const UNLOCK_MAX_AGE_SEC = 12 * 60 * 60;
const MISS_LIMIT = 30;
const MISS_WINDOW_SEC = 900;
const PASSWORD_IP_LIMIT = 10;
const PASSWORD_LINK_LIMIT = 100;

type OpenLinkRow = Pick<FileShareLinkRow, 'id' | 'project_id' | 'label' | 'password_hash' | 'allow_download' | 'expires_at'>;

/** A usable link and the token it was opened with. */
interface OpenLink {
  token: string;
  link: OpenLinkRow;
}

interface PublicFileRow {
  id: number;
  filename: string;
  size_bytes: number;
  content_type: string | null;
  display_dir: string;
  created_at: string;
}

const missKey = (ip: string) => `fshare:miss:${ip}`;

function shareNotFound(): Response {
  return error('共有リンクが見つからないか、無効・期限切れになっています', 404, 'SHARE_NOT_FOUND');
}

type OpenLinkWithItemRow = OpenLinkRow & {
  att_id: number | null;
  filename: string | null;
  content_type: string | null;
  size_bytes: number | null;
  r2_key: string | null;
};

const ACTIVE_LINK_WHERE = 'WHERE l.token_hash = ? AND l.enabled = 1 AND (l.expires_at IS NULL OR l.expires_at > ?) AND p.files_enabled = 1';

/** The usable link of a token hash, bound as `(tokenHash, now)`. */
const OPEN_LINK_SQL = `SELECT l.id, l.project_id, l.label, l.password_hash, l.allow_download, l.expires_at
     FROM file_share_links l
     JOIN projects p ON p.id = l.project_id
    ${ACTIVE_LINK_WHERE}`;

/**
 * Checks the per-IP miss guard, optional route rate limit and link lookup in one D1 `batch()`.
 * Refuses with 429 once a limit is exhausted, or 404 (recorded as a miss) when no usable link matches the token.
 */
async function openLinkWith<Row extends OpenLinkRow = OpenLinkRow>(
  db: D1Database,
  ip: string,
  rawToken: string,
  {
    bucket,
    buildLookup = (tokenHash, nowStr) => db.prepare(OPEN_LINK_SQL).bind(tokenHash, nowStr),
    nowMs,
  }: {
    bucket: RateLimitRule | null;
    buildLookup?: (tokenHash: string, nowStr: string) => D1PreparedStatement;
    nowMs: number;
  }
): Promise<{ refused: Response; open: null } | { refused: null; open: { token: string; link: Row } }> {
  const missBucketKey = missKey(ip);
  const nowStr = sqlTime(nowMs);
  const token = decodeShareToken(rawToken);
  const tokenHash = token ? await sha256Hex(token) : null;

  const stmts: D1PreparedStatement[] = [prepareRateLimitCheck(db, missBucketKey, nowMs)];
  const bucketIdx = bucket ? stmts.push(prepareRateLimitConsume(db, bucket, nowMs, { key: missBucketKey, limit: MISS_LIMIT })) - 1 : -1;
  const linkIdx = tokenHash ? stmts.push(buildLookup(tokenHash, nowStr)) - 1 : -1;

  const results = await db.batch(stmts);
  const missed = evaluateRateLimitCheck(results[0].results[0] as RateLimitRow | undefined, MISS_LIMIT, nowMs);
  if (!missed.allowed) return { refused: rateLimitError(missed.retryAfterSec), open: null };
  if (bucket && bucketIdx !== -1) {
    const used = evaluateRateLimitConsume(results[bucketIdx].results[0] as RateLimitRow | undefined, bucket, nowMs);
    if (!used.allowed) return { refused: rateLimitError(used.retryAfterSec), open: null };
  }
  const link = linkIdx !== -1 ? (results[linkIdx].results[0] as Row | undefined) : undefined;
  if (!token || !link) {
    await consumeRateLimit(db, { key: missBucketKey, limit: MISS_LIMIT, windowSec: MISS_WINDOW_SEC }, nowMs);
    return { refused: shareNotFound(), open: null };
  }
  return { refused: null, open: { token, link } };
}

/**
 * The value of the cookie that unlocks a link with a password. Only the server knows the salted password hash,
 * so no one else can compute it, and a new password, a removed one or a new token makes every issued cookie stale.
 */
function unlockValue({ token, link }: OpenLink): Promise<string> {
  return sha256Hex(`${token}:${link.password_hash}`);
}

async function isUnlocked(request: Request, open: OpenLink): Promise<boolean> {
  if (open.link.password_hash === null) return true;
  const presented = parseCookies(request)[UNLOCK_COOKIE] ?? '';
  return constantTimeEqual(presented, await unlockValue(open));
}

/** GET /api/share/files/:token: the shared files, or only `{ locked: true }` until the password is given. */
export async function handlePublicFileShareGet(
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  request: Request,
  rawToken: string
): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const { refused, open } = await openLinkWith(env.DB, ip, rawToken, {
    bucket: { key: `fshare:read:${ip}`, limit: 120, windowSec: 60 },
    nowMs,
  });
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return json({ locked: true });

  const { results } = await env.DB.prepare(
    `SELECT a.id, a.filename, a.size_bytes, a.content_type, a.created_at, it.display_dir
         FROM file_share_link_items it
         JOIN attachments a ON a.id = it.attachment_id
        WHERE it.link_id = ? AND a.project_id = ? AND a.is_shared_file = 1 AND a.is_folder = 0
        ORDER BY it.display_dir, a.filename, a.id`
  )
    .bind(open.link.id, open.link.project_id)
    .all<PublicFileRow>();
  const files = results.map((file) => {
    const contentType = attachmentContentType(file.content_type, file.filename);
    return {
      id: file.id,
      filename: file.filename,
      size_bytes: file.size_bytes,
      content_type: contentType,
      display_dir: file.display_dir,
      previewable: isShownInline(contentType),
      created_at: file.created_at,
    };
  });
  ctx.waitUntil(
    env.DB.prepare('UPDATE file_share_links SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?')
      .bind(sqlTime(nowMs), open.link.id)
      .run()
      .catch((err: unknown) => console.error('File share access count update failed:', err))
  );
  return json({
    share: {
      label: open.link.label,
      allow_download: open.link.allow_download === 1,
      expires_at: open.link.expires_at,
      file_count: files.length,
      total_bytes: files.reduce((sum, file) => sum + file.size_bytes, 0),
    },
    files,
  });
}

/** 429 for an attempt the limits refused, to retry once the oldest attempt that fills a full count is 15 minutes old. */
async function refuseUnlock(db: D1Database, ip: string, linkId: number, nowMs: number): Promise<Response> {
  const counts = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE ip = ? AND ip_forgiven = 0) AS ip_count,
              (SELECT MIN(created_ms) FROM file_share_unlock_attempts WHERE ip = ? AND ip_forgiven = 0) AS ip_oldest,
              (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE link_id = ?) AS link_count,
              (SELECT MIN(created_ms) FROM file_share_unlock_attempts WHERE link_id = ?) AS link_oldest`
    )
    .bind(ip, ip, linkId, linkId)
    .first<{ ip_count: number; ip_oldest: number | null; link_count: number; link_oldest: number | null }>();
  const waitFor = (count: number, limit: number, oldest: number | null) =>
    count >= limit && oldest !== null ? oldest + PASSWORD_WINDOW_MS - nowMs : 0;
  const waitMs = counts
    ? Math.max(
        waitFor(counts.ip_count, PASSWORD_IP_LIMIT, counts.ip_oldest),
        waitFor(counts.link_count, PASSWORD_LINK_LIMIT, counts.link_oldest)
      )
    : 0;
  return rateLimitError(Math.ceil(waitMs / 1000), 'パスワードの試行が多すぎます。しばらく待ってから再試行してください。');
}

/**
 * POST /api/share/files/:token/unlock: checks `{ password }` and sets the cookie that opens the link for 12 hours.
 * Failures are counted per address and per link over the last 15 minutes, as for sign-in. An attempt is recorded
 * before the password is checked, only while both counts have room, so attempts arriving at once cannot all pass
 * the last place. A wrong password keeps its record. A right one deletes its own and forgives, for the address
 * only, every attempt of the address recorded before it, so a success never forgives a later attempt.
 */
export async function handlePublicFileShareUnlock(env: Env, request: Request, rawToken: string, body: unknown): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const { refused, open } = await openLinkWith(env.DB, ip, rawToken, { bucket: null, nowMs });
  if (refused) return refused;
  if (open.link.password_hash === null) return json({ ok: true });

  // Recorded only for a link still open with this token: one deleted or disabled meanwhile is answered 404.
  const tokenHash = await sha256Hex(open.token);
  const nowStr = sqlTime(nowMs);
  const [, recorded, live] = await env.DB.batch([
    prepareAttemptPrune(env.DB, nowMs),
    env.DB.prepare(
      `INSERT INTO file_share_unlock_attempts (link_id, ip, created_ms)
       SELECT l.id, ?, ?
         FROM file_share_links l
         JOIN projects p ON p.id = l.project_id
        ${ACTIVE_LINK_WHERE}
          AND (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE ip = ? AND ip_forgiven = 0) < ?
          AND (SELECT COUNT(*) FROM file_share_unlock_attempts WHERE link_id = l.id) < ?
       RETURNING id`
    ).bind(ip, nowMs, tokenHash, nowStr, ip, PASSWORD_IP_LIMIT, PASSWORD_LINK_LIMIT),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM file_share_links l JOIN projects p ON p.id = l.project_id ${ACTIVE_LINK_WHERE}`).bind(
      tokenHash,
      nowStr
    ),
  ]);
  const attempt = recorded.results[0] as { id: number } | undefined;
  if (!attempt) return (live.results[0] as { n: number }).n === 0 ? shareNotFound() : refuseUnlock(env.DB, ip, open.link.id, nowMs);

  const candidate = isBodyObject(body) && typeof body.password === 'string' ? body.password : '';
  const matched = candidate.length > 0 && candidate.length <= PASSWORD_MAX && (await verifyPassword(candidate, open.link.password_hash));
  if (!matched) return error('パスワードが正しくありません', 401, 'INVALID_PASSWORD');
  await env.DB.batch([
    env.DB.prepare('UPDATE file_share_unlock_attempts SET ip_forgiven = 1 WHERE ip = ? AND id < ?').bind(ip, attempt.id),
    env.DB.prepare('DELETE FROM file_share_unlock_attempts WHERE id = ?').bind(attempt.id),
  ]);
  const cookie = `${UNLOCK_COOKIE}=${await unlockValue(open)}; Path=/api/share/files/${open.token}; HttpOnly; SameSite=Strict; Max-Age=${UNLOCK_MAX_AGE_SEC}`;
  return json({ ok: true }, 200, { 'Set-Cookie': cookie });
}

/**
 * GET /api/share/files/:token/items/:id: one file of the link, with `Range` answered by 206.
 * A link without downloads serves only what a browser shows inline, and always inline.
 */
export async function handlePublicFileShareItem(env: Env, request: Request, url: URL, rawToken: string, rawId: string): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const attachmentId = /^\d+$/.test(rawId) ? Number(rawId) : null;
  const { refused, open } = await openLinkWith<OpenLinkWithItemRow>(env.DB, ip, rawToken, {
    bucket: { key: `fshare:item:${ip}`, limit: 600, windowSec: 60 },
    buildLookup: (tokenHash, nowStr) =>
      env.DB.prepare(
        `SELECT l.id, l.project_id, l.label, l.password_hash, l.allow_download, l.expires_at,
                  a.id AS att_id, a.filename, a.content_type, a.size_bytes, a.r2_key
             FROM file_share_links l
             JOIN projects p ON p.id = l.project_id
             LEFT JOIN file_share_link_items it ON it.link_id = l.id AND it.attachment_id = ?
             LEFT JOIN attachments a
               ON a.id = it.attachment_id AND a.project_id = l.project_id AND a.is_shared_file = 1 AND a.is_folder = 0
            ${ACTIVE_LINK_WHERE}`
      ).bind(attachmentId, tokenHash, nowStr),
    nowMs,
  });
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return error('パスワードを入力してください', 401, 'PASSWORD_REQUIRED');

  if (open.link.att_id === null || open.link.filename === null || open.link.size_bytes === null) return shareNotFound();
  const download = url.searchParams.get('download') === '1';
  const previewOnly = open.link.allow_download !== 1;
  if (download && previewOnly) return error('この共有リンクではダウンロードが許可されていません', 403, 'DOWNLOAD_DISABLED');
  return serveAttachment(
    env,
    {
      filename: open.link.filename,
      content_type: open.link.content_type,
      size_bytes: open.link.size_bytes,
      r2_key: open.link.r2_key,
    },
    request,
    { forceDownload: download, inlineOnly: previewOnly }
  );
}
