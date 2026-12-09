import { hashPassword, randomHex, sha256Hex, sqlTime } from './auth.ts';
import { joinFolder } from './files.ts';
import { error, json, nowSql, parseIsoInstant } from './http.ts';
import { featureDisabled, isGuestRole, parseBoolFlag } from './projects.ts';
import type { ProjectGuard } from './projects.ts';
import type { AttachmentRow, AuthUser, FileShareLinkRow, RequestBody } from './types.ts';

const MAX_SELECTED = 50;
const MAX_FILES = 200;
const LABEL_MAX = 100;
const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
const DEFAULT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

export type FileShareStatus = 'active' | 'disabled' | 'expired';

/** A share link as the management API shows it. Neither the token nor the password hash ever leaves the server. */
export interface FileShareLink {
  id: number;
  label: string;
  token_prefix: string;
  status: FileShareStatus;
  enabled: boolean;
  expires_at: string | null;
  has_password: boolean;
  allow_download: boolean;
  file_count: number;
  access_count: number;
  last_accessed_at: string | null;
  created_by: number | null;
  created_by_name: string;
  created_at: string;
  updated_at: string;
}

/** A link row with what the management list adds to it. */
export type FileShareLinkRecord = FileShareLinkRow & { created_by_name: string | null; file_count: number };

const LINK_SELECT = `SELECT l.*, u.name AS created_by_name,
        (SELECT COUNT(*) FROM file_share_link_items it WHERE it.link_id = l.id) AS file_count
   FROM file_share_links l
   LEFT JOIN users u ON u.id = l.created_by`;

/** A request the caller has to correct. The handler answers it with 400. */
class InvalidInput extends Error {}

/** Whether a parsed JSON body is one object. `parseBody` passes on whatever JSON came, `null` and arrays too. */
export function isBodyObject(body: unknown): body is RequestBody {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

function bodyObject(body: unknown): RequestBody {
  if (!isBodyObject(body)) throw new InvalidInput('リクエスト本文は JSON オブジェクトで送ってください');
  return body;
}

function present(row: FileShareLinkRecord, now: string): FileShareLink {
  const expired = row.expires_at !== null && row.expires_at <= now;
  return {
    id: row.id,
    label: row.label,
    token_prefix: row.token_prefix,
    status: row.enabled !== 1 ? 'disabled' : expired ? 'expired' : 'active',
    enabled: row.enabled === 1,
    expires_at: row.expires_at,
    has_password: row.password_hash !== null,
    allow_download: row.allow_download === 1,
    file_count: row.file_count,
    access_count: row.access_count,
    last_accessed_at: row.last_accessed_at,
    created_by: row.created_by,
    created_by_name: row.created_by_name ?? '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** `requireProject`, narrowed to those who manage file share links: the project shares files and the caller is not a guest. */
export function shareManagersOnly(guard: ProjectGuard): ProjectGuard {
  if (guard.denied) return guard;
  const refused =
    featureDisabled(guard.project, 'files') ??
    (isGuestRole(guard.user, guard.role) ? error('ゲストユーザーはファイルの共有リンクを管理できません', 403, 'FORBIDDEN') : null);
  return refused ? { denied: refused, user: null, project: null, role: null } : guard;
}

function parseLabel(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new InvalidInput('ラベルは文字列で入力してください');
  const label = raw.trim();
  if (label.length > LABEL_MAX) throw new InvalidInput(`ラベルは${LABEL_MAX}文字以内で入力してください`);
  return label;
}

/** An expiry as stored: null for none, otherwise a future instant in UTC. */
function parseExpiry(raw: unknown): string | null {
  if (raw === null) return null;
  const ms = typeof raw === 'string' ? parseIsoInstant(raw) : null;
  if (ms === null) {
    throw new InvalidInput('有効期限はタイムゾーン付きのISO 8601形式の日時で指定してください（例: 2027-03-31T23:59:59+09:00）');
  }
  // Stored to the second, and in force while that second is after the current one, as the public routes compare it.
  if (Math.floor(ms / 1000) <= Math.floor(Date.now() / 1000)) throw new InvalidInput('有効期限には現在より後の日時を指定してください');
  return sqlTime(ms);
}

async function hashLinkPassword(raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || raw.length < PASSWORD_MIN || raw.length > PASSWORD_MAX) {
    throw new InvalidInput(`パスワードは${PASSWORD_MIN}〜${PASSWORD_MAX}文字で入力してください`);
  }
  return hashPassword(raw);
}

/** The selected IDs without repeats, in the order given. */
function parseAttachmentIds(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new InvalidInput('共有するファイルを選択してください');
  if (raw.length > MAX_SELECTED) throw new InvalidInput(`一度に選択できるのは${MAX_SELECTED}件までです`);
  if (!raw.every((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) {
    throw new InvalidInput('attachment_ids にはファイルの ID を整数で指定してください');
  }
  return [...new Set(raw)];
}

interface ShareItem {
  attachment_id: number;
  filename: string;
  display_dir: string;
}

type PickedRow = Pick<AttachmentRow, 'id' | 'filename' | 'folder_path' | 'is_folder'>;
/** A file below the folder path at index `slot` of the paths asked for. */
type FolderFileRow = Pick<AttachmentRow, 'id' | 'filename'> & { slot: number; folder_path: string };

const READ_PICKED = `SELECT id, filename, folder_path, is_folder FROM attachments
  WHERE project_id = ? AND is_shared_file = 1 AND id IN (SELECT value FROM json_each(?))`;

/**
 * The files in and below each folder path of a JSON array, `slot` being the path's index. Each path reads at most
 * `?` files from the folder itself and as many from below it, both straight off `idx_attachments_shared_files`,
 * so a large folder, or one holding many folders, costs no more than the limit. The read names the index and states
 * its `folder_path IS NOT NULL`. No other query of attachments states all three of its terms, so no other plan
 * picks the index up.
 * `CROSS JOIN` keeps SQLite from reading every attachment against each path. Only the rows the limits let through
 * are sorted, in the database's byte order, as the link's list sorts them.
 */
const READ_FOLDER_FILES = `SELECT j.key AS slot, c.id, c.filename, c.folder_path
  FROM json_each(?) j
  CROSS JOIN attachments c ON c.id IN (
    SELECT id FROM (SELECT id FROM attachments INDEXED BY idx_attachments_shared_files
                     WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 0 AND folder_path IS NOT NULL
                       AND folder_path = j.value LIMIT ?)
    UNION ALL
    SELECT id FROM (SELECT id FROM attachments INDEXED BY idx_attachments_shared_files
                     WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 0 AND folder_path IS NOT NULL
                       AND folder_path >= j.value || '/' AND folder_path < j.value || '0' LIMIT ?))
  ORDER BY slot, c.folder_path, c.filename, c.id`;

const EXPAND_ATTEMPTS = 3;

/** Whether the selection read again holds the same folders, each where it was. A selected file may have changed. */
function sameFolders(folders: PickedRow[], now: PickedRow[]): boolean {
  const byId = new Map(now.map((row) => [row.id, row]));
  return (
    now.filter((row) => row.is_folder).length === folders.length &&
    folders.every((row) => {
      const again = byId.get(row.id);
      return again?.is_folder === row.is_folder && again.filename === row.filename && again.folder_path === row.folder_path;
    })
  );
}

/**
 * The files the selection shares. A folder brings every file below it as it is now, each with its path
 * below the folder's parent, so the public page never shows where the folder itself lives.
 * A file selected twice keeps the first place it appears.
 *
 * A folder's path is worked out with `joinFolder`, as the file screen does, so a parent saved as `/親/` or no path
 * at all still finds the files shown in it. The files are read in one batch with the selected rows read again, and
 * a selected folder renamed or moved since the first read starts the reading over, so a folder can never bring the
 * files of another that took its place. A selected file is taken as read again. Null when the folders keep changing.
 */
async function expandSelection(db: D1Database, projectId: number, ids: number[]): Promise<ShareItem[] | null> {
  const selection = JSON.stringify(ids);
  const readPicked = () => db.prepare(READ_PICKED).bind(projectId, selection);
  let picked = (await readPicked().all<PickedRow>()).results;
  if (picked.length !== ids.length) throw new InvalidInput('共有できないファイルが含まれています');

  for (let attempt = 0; attempt < EXPAND_ATTEMPTS; attempt++) {
    const folders = picked.filter((row) => row.is_folder);
    if (folders.length === 0) return shareItems(ids, picked, new Map());
    const paths = folders.map((row) => joinFolder(row.folder_path, row.filename));
    const [again, contents] = await db.batch([
      readPicked(),
      db.prepare(READ_FOLDER_FILES).bind(JSON.stringify(paths), projectId, MAX_FILES + 1, projectId, MAX_FILES + 1),
    ]);
    const now = again.results as PickedRow[];
    if (now.length !== ids.length) throw new InvalidInput('共有できないファイルが含まれています');
    if (!sameFolders(folders, now)) {
      picked = now;
      continue;
    }
    const files = new Map(folders.map((row, slot) => [row.id, { path: paths[slot], files: [] as FolderFileRow[] }]));
    const slots = [...files.values()];
    for (const file of contents.results as FolderFileRow[]) slots[file.slot].files.push(file);
    return shareItems(ids, now, files);
  }
  return null;
}

function shareItems(ids: number[], picked: PickedRow[], folders: Map<number, { path: string; files: FolderFileRow[] }>): ShareItem[] {
  const byId = new Map(picked.map((row) => [row.id, row]));
  const items = new Map<number, ShareItem>();
  const addItem = (item: ShareItem) => {
    if (items.has(item.attachment_id)) return;
    if (items.size >= MAX_FILES) throw new InvalidInput(`共有できるファイルは${MAX_FILES}件までです`);
    items.set(item.attachment_id, item);
  };
  for (const id of ids) {
    const row = byId.get(id)!;
    const folder = folders.get(id);
    if (!folder) {
      addItem({ attachment_id: row.id, filename: row.filename, display_dir: '' });
      continue;
    }
    for (const file of folder.files) {
      addItem({
        attachment_id: file.id,
        filename: file.filename,
        display_dir: `${row.filename}${file.folder_path.slice(folder.path.length)}`,
      });
    }
  }
  return [...items.values()];
}

function defaultLabel(items: ShareItem[]): string {
  const first = items[0].filename;
  return (items.length > 1 ? `${first} ほか ${items.length - 1} 件` : first).slice(0, LABEL_MAX);
}

function shareLocation(origin: string, token: string) {
  const sharePath = `#/share/files/${token}`;
  return { token, share_path: sharePath, share_url: `${origin}/${sharePath}` };
}

async function newToken(): Promise<{ token: string; tokenHash: string; tokenPrefix: string }> {
  const token = randomHex(24);
  return { token, tokenHash: await sha256Hex(token), tokenPrefix: token.slice(0, 6) };
}

/** Runs `work`, answering 400 with the message of an `InvalidInput` it throws. */
async function answeringInvalidInput(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof InvalidInput) return error(err.message, 400, 'INVALID_INPUT');
    throw err;
  }
}

const LINK_NOT_FOUND_MESSAGE = '共有リンクが見つかりません';

function linkNotFound(): Response {
  return error(LINK_NOT_FOUND_MESSAGE, 404, 'NOT_FOUND');
}

/** The project's share links, newest first. */
export async function listFileShareLinks(db: D1Database, projectId: number): Promise<Response> {
  const { results } = await db
    .prepare(`${LINK_SELECT} WHERE l.project_id = ? ORDER BY l.created_at DESC, l.id DESC`)
    .bind(projectId)
    .all<FileShareLinkRecord>();
  const now = nowSql();
  return json({ links: results.map((row) => present(row, now)) });
}

/** Issues a link to the selected files and folders, with the folders expanded to the files they hold now. */
export function createFileShareLink(
  db: D1Database,
  projectId: number,
  user: Pick<AuthUser, 'id' | 'name'>,
  rawBody: unknown,
  origin: string
): Promise<Response> {
  return answeringInvalidInput(async () => {
    const body = bodyObject(rawBody);
    const ids = parseAttachmentIds(body.attachment_ids);
    const label = parseLabel(body.label);
    const expiresAt = body.expires_at === undefined ? sqlTime(Date.now() + DEFAULT_LIFETIME_MS) : parseExpiry(body.expires_at);
    const passwordHash =
      body.password === undefined || body.password === null || body.password === '' ? null : await hashLinkPassword(body.password);
    const allowDownload = body.allow_download === undefined || parseBoolFlag(body.allow_download) ? 1 : 0;

    const items = await expandSelection(db, projectId, ids);
    if (!items)
      return error(
        '選択したフォルダの移動や名前の変更が続いているため、共有リンクを作成できませんでした。もう一度お試しください。',
        409,
        'CONFLICT'
      );
    if (items.length === 0) throw new InvalidInput('共有できるファイルがありません');

    const { token, tokenHash, tokenPrefix } = await newToken();
    const resolvedLabel = label || defaultLabel(items);
    const now = nowSql();
    const [inserted] = await db.batch<{ id: number }>([
      db
        .prepare(
          `INSERT INTO file_share_links
             (project_id, token_hash, token_prefix, label, password_hash, allow_download, enabled, expires_at, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
           RETURNING id`
        )
        .bind(projectId, tokenHash, tokenPrefix, resolvedLabel, passwordHash, allowDownload, expiresAt, user.id, now, now),
      db
        .prepare(
          `INSERT INTO file_share_link_items (link_id, attachment_id, display_dir)
           SELECT (SELECT id FROM file_share_links WHERE token_hash = ?), json_extract(value, '$.attachment_id'), json_extract(value, '$.display_dir')
             FROM json_each(?)`
        )
        .bind(tokenHash, JSON.stringify(items.map(({ attachment_id, display_dir }) => ({ attachment_id, display_dir })))),
    ]);
    const record: FileShareLinkRecord = {
      id: inserted.results[0].id,
      project_id: projectId,
      token_hash: tokenHash,
      token_prefix: tokenPrefix,
      label: resolvedLabel,
      password_hash: passwordHash,
      allow_download: allowDownload,
      enabled: 1,
      expires_at: expiresAt,
      access_count: 0,
      last_accessed_at: null,
      created_by: user.id,
      created_by_name: user.name,
      file_count: items.length,
      created_at: now,
      updated_at: now,
    };
    return json({ link: present(record, now), ...shareLocation(origin, token) }, 201);
  });
}

type LinkWithCreator = FileShareLinkRow & { created_by_name: string | null };

/** One link with the files it shares, those deleted since it was issued left out. */
export async function getFileShareLinkDetail(db: D1Database, projectId: number, id: number): Promise<Response> {
  const [linkRes, filesRes] = await db.batch([
    db
      .prepare(
        `SELECT l.*, u.name AS created_by_name
           FROM file_share_links l
           LEFT JOIN users u ON u.id = l.created_by
          WHERE l.id = ? AND l.project_id = ?`
      )
      .bind(id, projectId),
    db
      .prepare(
        `SELECT a.id, a.filename, a.size_bytes, a.content_type, it.display_dir
           FROM file_share_link_items it
           JOIN attachments a ON a.id = it.attachment_id
          WHERE it.link_id = ? AND a.project_id = ?
          ORDER BY it.display_dir, a.filename, a.id`
      )
      .bind(id, projectId),
  ]);
  const link = linkRes.results[0] as LinkWithCreator | undefined;
  if (!link) return linkNotFound();
  const files = filesRes.results;
  return json({ link: present({ ...link, file_count: files.length }, nowSql()), files });
}

/** The columns a PATCH may change, each with the value it stores. */
type LinkChange =
  | ['label', string]
  | ['expires_at', string | null]
  | ['password_hash', string | null]
  | ['allow_download' | 'enabled', 0 | 1]
  | ['token_hash' | 'token_prefix' | 'updated_at', string];

/** Changes a link. A change the caller has to correct is answered 400 only for a link that is there, 404 otherwise. */
export async function updateFileShareLink(
  db: D1Database,
  projectId: number,
  id: number,
  rawBody: unknown,
  origin: string
): Promise<Response> {
  const answer = await changeLink(db, projectId, id, rawBody, origin);
  if (answer.status !== 400) return answer;
  const there = await db.prepare('SELECT 1 FROM file_share_links WHERE id = ? AND project_id = ?').bind(id, projectId).first();
  return there ? answer : linkNotFound();
}

/**
 * Changes the settings given in the body and nothing else, so concurrent changes to other settings all stay.
 * A new password, or none, signs out every browser that unlocked the link; `regenerate` replaces the token,
 * so the old URL stops working. The set of files stays as it was issued.
 */
function changeLink(db: D1Database, projectId: number, id: number, rawBody: unknown, origin: string): Promise<Response> {
  return answeringInvalidInput(async () => {
    const body = bodyObject(rawBody);
    const changes: LinkChange[] = [];
    if (body.label !== undefined) changes.push(['label', parseLabel(body.label)]);
    if (body.expires_at !== undefined) changes.push(['expires_at', parseExpiry(body.expires_at)]);
    if (body.password !== undefined) {
      changes.push(['password_hash', body.password === null ? null : await hashLinkPassword(body.password)]);
    }
    if (body.allow_download !== undefined) changes.push(['allow_download', parseBoolFlag(body.allow_download) ? 1 : 0]);
    if (body.enabled !== undefined) changes.push(['enabled', parseBoolFlag(body.enabled) ? 1 : 0]);
    const fresh = parseBoolFlag(body.regenerate) ? await newToken() : null;
    if (fresh) changes.push(['token_hash', fresh.tokenHash], ['token_prefix', fresh.tokenPrefix]);
    const now = nowSql();
    changes.push(['updated_at', now]);

    const [, read] = await db.batch<FileShareLinkRecord>([
      db
        .prepare(`UPDATE file_share_links SET ${changes.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ? AND project_id = ?`)
        .bind(...changes.map(([, value]) => value), id, projectId),
      db.prepare(`${LINK_SELECT} WHERE l.id = ? AND l.project_id = ?`).bind(id, projectId),
    ]);
    const link = read.results[0] as FileShareLinkRecord | undefined;
    if (!link) return linkNotFound();
    return json({ link: present(link, now), ...(fresh ? shareLocation(origin, fresh.token) : {}) });
  });
}

export async function deleteFileShareLink(db: D1Database, projectId: number, id: number): Promise<Response> {
  const res = await db.prepare('DELETE FROM file_share_links WHERE id = ? AND project_id = ?').bind(id, projectId).run();
  if (res.meta.changes === 0) return linkNotFound();
  return json({ ok: true });
}

export const PASSWORD_WINDOW_MS = 900_000;

export function prepareAttemptPrune(db: D1Database, nowMs: number): D1PreparedStatement {
  return db.prepare('DELETE FROM file_share_unlock_attempts WHERE created_ms <= ?').bind(nowMs - PASSWORD_WINDOW_MS);
}

/** Removes the password attempts that no longer count. Called from the hourly cron, so they go when no one unlocks too. */
export async function pruneExpiredUnlockAttempts(db: D1Database, nowMs = Date.now()): Promise<number> {
  return (await prepareAttemptPrune(db, nowMs).run()).meta.changes;
}
