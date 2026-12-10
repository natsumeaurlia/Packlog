import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import * as v from 'valibot';
import { requireAuth } from './auth.ts';
import { apiContext, apiNotFound, digitsParam, rawParam } from './context.ts';
import { getProjectByKeyOrId } from './db.ts';
import { error, isValidHexColor, json, parseBody, safeJsonParse } from './http.ts';
import type { AuthUser, ProjectRow, RequestBody, UserRole } from './types.ts';

/**
 * What a user may do in one project: a space admin acts as a project admin everywhere,
 * everyone else holds the role of their `project_members` row, and null means no access.
 */
export async function projectRole(db: D1Database, user: AuthUser, projectId: number): Promise<UserRole | null> {
  if (user.role === 'admin') return 'admin';
  const row = await db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
    .bind(projectId, user.id)
    .first<{ role: UserRole }>();
  if (!row) return null;
  // A stored `admin` can outlive the user's demotion to guest, or arrive with an import.
  return user.role === 'guest' ? 'member' : row.role;
}

/** Parses a boolean flag from JSON or form payloads (`true`, `1`, `'1'`, `'true'`, `'on'`). */
export function parseBoolFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'on';
  }
  return false;
}

/** Whether the user is treated as a guest, either at the space level or within the project. */
export function isGuestRole(user: AuthUser, role?: UserRole | null): boolean {
  return user.role === 'guest' || role === 'guest';
}

/** Whether the user is a guest for `projectId`. Space admins are never guests. */
export async function isProjectGuest(db: D1Database, user: AuthUser, projectId: number): Promise<boolean> {
  if (user.role === 'admin') return false;
  if (user.role === 'guest') return true;
  return (await projectRole(db, user, projectId)) === 'guest';
}

/**
 * The SQL condition that hides internal-only rows (`is_internal = 1`) from guests in cross-project queries.
 * `projectCol` names the project id column and `internalCol` names the integer flag column.
 */
export function visibleInternalSql(user: AuthUser, projectCol: string, internalCol: string): { sql: string; params: number[] } {
  if (user.role === 'admin') return { sql: '1 = 1', params: [] };
  if (user.role === 'guest') return { sql: `${internalCol} = 0`, params: [] };
  return {
    sql: `(${internalCol} = 0 OR EXISTS (SELECT 1 FROM project_members pm_int WHERE pm_int.project_id = ${projectCol} AND pm_int.user_id = ? AND pm_int.role != 'guest'))`,
    params: [user.id],
  };
}

/**
 * The SQL condition that keeps cross-project queries to the projects `user` belongs to.
 * `column` names the project id column of the query, such as `p.id` or `i.project_id`.
 */
export function visibleProjects(user: AuthUser, column: string): { sql: string; params: number[] } {
  if (user.role === 'admin') return { sql: '1 = 1', params: [] };
  return { sql: `${column} IN (SELECT project_id FROM project_members WHERE user_id = ?)`, params: [user.id] };
}

/**
 * Either a response to return as-is, or the signed-in user, the project named by `:key` and the user's role in it.
 * Destructure it so that returning `denied` narrows `user` and `project` to non-null.
 */
export type ProjectGuard =
  { denied: Response; user: null; project: null; role: null } | { denied: null; user: AuthUser; project: ProjectRow; role: UserRole };

/**
 * The checks every `/api/projects/:key(/...)` request passes first: sign-in, the project lookup, then membership.
 * A project the user does not belong to answers the same 404 as a missing one, so its key does not leak.
 * `notFoundCode` is the error code of that 404, for the routes that name one.
 */
export async function requireProject(c: CloudContext, notFoundCode?: string): Promise<ProjectGuard> {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return { denied, user: null, project: null, role: null };

  const projectKey = decodeURIComponent(rawParam(c, 'key'));
  const project = await getProjectByKeyOrId(env.DB, projectKey);
  const role = project ? await projectRole(env.DB, user, project.id) : null;
  if (!project || !role) return { denied: error('プロジェクトが見つかりません', 404, notFoundCode), user: null, project: null, role: null };
  return { denied: null, user, project, role };
}

/** `requireProject`, then the project admin role that project settings, members and integrations need. */
export async function requireProjectAdmin(c: CloudContext, notFoundCode?: string): Promise<ProjectGuard> {
  const guard = await requireProject(c, notFoundCode);
  if (guard.denied || guard.role === 'admin') return guard;
  return { denied: error('変更にはプロジェクト管理者の権限が必要です。', 403, 'FORBIDDEN'), user: null, project: null, role: null };
}

/**
 * Any request under `/api/projects/:key` that no route serves: these answer 401, then the project 404,
 * and only then the generic API 404.
 */
export const projectFallback = defineHandler(async (c) => {
  const { denied } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;
  return apiNotFound(c);
});

export type ProjectFeature = 'chart' | 'wiki' | 'files' | 'git';

const FEATURE_LABELS: Record<ProjectFeature, string> = { chart: 'チャート', wiki: 'Wiki', files: 'ファイル共有', git: 'Git' };

/** A 403 when the project turned `feature` off in its settings, otherwise null. */
export function featureDisabled(project: ProjectRow, feature: ProjectFeature): Response | null {
  if (project[`${feature}_enabled`]) return null;
  return error(`このプロジェクトでは${FEATURE_LABELS[feature]}を使用しない設定になっています`, 403, 'FEATURE_DISABLED');
}

export async function withProjectBody(
  c: CloudContext,
  guard: ProjectGuard,
  fn: (ctx: { env: CloudContext['env']; project: ProjectRow; user: AuthUser; body: RequestBody }) => Promise<Response>
): Promise<Response> {
  if (guard.denied) return guard.denied;
  return fn({ env: c.env, project: guard.project, user: guard.user, body: await parseBody(c.req.raw) });
}

const COLOR_ERROR = '色は #RRGGBB 形式で指定してください';
const ORDER_ERROR = 'ids に並べる順の ID を重複なく指定してください';

const trimmedNameSchema = (emptyError: string) => v.pipe(v.string(emptyError), v.trim(), v.minLength(1, emptyError));

const hexColorSchema = (allowEmpty: boolean, emptyDefault?: string) =>
  v.pipe(
    v.string(COLOR_ERROR),
    v.transform((s) => (emptyDefault !== undefined && s === '' ? emptyDefault : s.trim())),
    v.check((s) => (allowEmpty && s === '') || isValidHexColor(s), COLOR_ERROR)
  );

const boolFlagSchema = v.pipe(
  v.union(
    [
      v.boolean(),
      v.picklist([0, 1]),
      v.pipe(
        v.string(),
        v.transform((s) => s.trim().toLowerCase()),
        v.picklist(['0', '1', 'true', 'false', 'on', 'off'])
      ),
    ],
    '真偽値が正しくありません'
  ),
  v.transform((val) => (parseBoolFlag(val) ? 1 : 0))
);

const patchSchemas = {
  statuses: (emptyNameError: string) =>
    v.pipe(
      v.object({
        name: v.optional(trimmedNameSchema(emptyNameError)),
        color: v.optional(hexColorSchema(false)),
        is_closed: v.optional(boolFlagSchema),
        hidden_on_board: v.optional(boolFlagSchema),
      }),
      v.check((o) => Object.keys(o).length > 0, '変更する項目を指定してください')
    ),
  categories: (emptyNameError: string) =>
    v.pipe(
      v.object({
        name: v.optional(trimmedNameSchema(emptyNameError)),
        color: v.optional(hexColorSchema(true)),
      }),
      v.check((o) => Object.keys(o).length > 0, '変更する項目を指定してください')
    ),
} as const;

const StatusCreateFlagsSchema = v.object({
  is_closed: v.nullish(boolFlagSchema, 0),
  hidden_on_board: v.nullish(boolFlagSchema, 0),
});

const OrderIdsSchema = v.object(
  {
    ids: v.pipe(
      v.array(v.pipe(v.number(ORDER_ERROR), v.safeInteger(ORDER_ERROR), v.minValue(1, ORDER_ERROR)), ORDER_ERROR),
      v.minLength(1, ORDER_ERROR),
      v.check((ids) => new Set(ids).size === ids.length, ORDER_ERROR)
    ),
  },
  ORDER_ERROR
);

export async function createColorOrderedResource(
  c: CloudContext,
  guard: ProjectGuard,
  {
    table,
    key,
    emptyNameError,
    defaultColor,
    withClosed = false,
  }: { table: 'issue_types' | 'statuses' | 'categories'; key: string; emptyNameError: string; defaultColor: string; withClosed?: boolean }
): Promise<Response> {
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    const parsed = v.safeParse(
      v.object(
        {
          name: trimmedNameSchema(emptyNameError),
          color: v.optional(hexColorSchema(table === 'categories', defaultColor), defaultColor),
        },
        emptyNameError
      ),
      body,
      { abortEarly: true }
    );
    if (!parsed.success) return error(parsed.issues[0].message, 400);
    const flags = withClosed ? v.safeParse(StatusCreateFlagsSchema, body, { abortEarly: true }) : null;
    if (flags && !flags.success) return error(flags.issues[0].message, 400);

    // Categories list by name until someone orders them by hand, so a new one joins the end only of a hand-made order.
    const orderSubquery =
      table === 'categories'
        ? `(SELECT CASE WHEN MAX(display_order) > 0 THEN MAX(display_order) + 1 ELSE 0 END FROM ${table} WHERE project_id = ?)`
        : `(SELECT COALESCE(MAX(display_order), 0) + 1 FROM ${table} WHERE project_id = ?)`;
    const { name, color } = parsed.output;
    const isClosed = flags ? flags.output.is_closed : 0;
    const hiddenOnBoard = flags ? flags.output.hidden_on_board : 0;
    const sql = withClosed
      ? `INSERT INTO ${table} (project_id, name, color, display_order, is_closed, hidden_on_board) VALUES (?, ?, ?, ${orderSubquery}, ?, ?)`
      : `INSERT INTO ${table} (project_id, name, color, display_order) VALUES (?, ?, ?, ${orderSubquery})`;
    const binds: (string | number)[] = [project.id, name, color, project.id];
    if (withClosed) binds.push(isClosed, hiddenOnBoard);
    const res = await env.DB.prepare(sql)
      .bind(...binds)
      .run();
    const item: Record<string, unknown> = { id: res.meta.last_row_id, project_id: project.id, name, color };
    if (withClosed) Object.assign(item, { is_closed: isClosed, hidden_on_board: hiddenOnBoard });
    return json({ [key]: item }, 201);
  });
}

async function stampStatusRenameHistory(
  db: D1Database,
  projectId: number,
  statusId: number,
  oldName: string
): Promise<D1PreparedStatement[]> {
  const { results } = await db
    .prepare(
      `SELECT cm.id, cm.change_log_json
         FROM issue_comments cm
         JOIN issues i ON i.id = cm.issue_id
        WHERE i.project_id = ? AND cm.change_log_json LIKE '%"status_id"%'`
    )
    .bind(projectId)
    .all<{ id: number; change_log_json: string }>();

  const updates: D1PreparedStatement[] = [];
  for (const row of results) {
    const entries = safeJsonParse(row.change_log_json, null);
    if (!Array.isArray(entries)) continue;
    let changed = false;
    const nextEntries: unknown[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || (entry as Record<string, unknown>).field !== 'status_id') {
        nextEntries.push(entry);
        continue;
      }
      const next = { ...(entry as Record<string, unknown>) };
      if (next.old_id === undefined && next.old === oldName) {
        next.old_id = statusId;
        changed = true;
      }
      if (next.new_id === undefined && next.new === oldName) {
        next.new_id = statusId;
        changed = true;
      }
      nextEntries.push(next);
    }
    if (changed) {
      updates.push(db.prepare('UPDATE issue_comments SET change_log_json = ? WHERE id = ?').bind(JSON.stringify(nextEntries), row.id));
    }
  }
  return updates;
}

export async function updateProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  { table, key, emptyNameError }: { table: 'statuses' | 'categories'; key: string; emptyNameError: string }
): Promise<Response> {
  if (guard.denied) return guard.denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    const defined = Object.fromEntries(Object.entries(body).filter(([, val]) => val !== undefined));
    const parsed = v.safeParse(patchSchemas[table](emptyNameError), defined, { abortEarly: true });
    if (!parsed.success) return error(parsed.issues[0].message, 400);

    const statusId = Number(id);
    const existing = await env.DB.prepare(`SELECT id, name FROM ${table} WHERE id = ? AND project_id = ?`)
      .bind(statusId, project.id)
      .first<{ id: number; name: string }>();
    if (!existing) return apiNotFound(c);

    const renameHistory =
      table === 'statuses' && parsed.output.name !== undefined && parsed.output.name !== existing.name
        ? await stampStatusRenameHistory(env.DB, project.id, statusId, existing.name)
        : [];

    const entries = Object.entries(parsed.output);
    const cols = entries.map(([col]) => col);
    const vals = entries.map(([, val]) => val);
    const [, read] = await env.DB.batch([
      env.DB.prepare(`UPDATE ${table} SET ${cols.map((col) => `${col} = ?`).join(', ')} WHERE id = ? AND project_id = ?`).bind(
        ...vals,
        statusId,
        project.id
      ),
      env.DB.prepare(`SELECT * FROM ${table} WHERE id = ? AND project_id = ?`).bind(statusId, project.id),
      ...renameHistory.slice(0, 48),
    ]);
    for (let i = 48; i < renameHistory.length; i += 50) {
      await env.DB.batch(renameHistory.slice(i, i + 50));
    }
    return json({ [key]: read.results[0] });
  });
}

/**
 * Sets the order of a project's statuses or categories in one statement: `ids` names every one of them, first to last.
 * A list that leaves one out or names another project's changes nothing and answers 409, as the list changed meanwhile.
 */
export async function reorderProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  { table, key }: { table: 'statuses' | 'categories'; key: string }
): Promise<Response> {
  return withProjectBody(c, guard, async ({ env, project, body }) => {
    const parsed = v.safeParse(OrderIdsSchema, body, { abortEarly: true });
    if (!parsed.success) return error(parsed.issues[0].message, 400);

    const { ids } = parsed.output;
    const orderBy = table === 'categories' ? 'display_order ASC, name ASC, id ASC' : 'display_order ASC, id ASC';
    const [updated, read] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE ${table} SET display_order = (SELECT j.key + 1 FROM json_each(?1) j WHERE j.value = ${table}.id)
          WHERE project_id = ?2
            AND (SELECT COUNT(*) FROM ${table} WHERE project_id = ?2) = ?3
            AND (SELECT COUNT(*) FROM ${table} WHERE project_id = ?2 AND id IN (SELECT value FROM json_each(?1))) = ?3`
      ).bind(JSON.stringify(ids), project.id, ids.length),
      env.DB.prepare(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY ${orderBy}`).bind(project.id),
    ]);
    if (updated.meta.changes !== ids.length) return error('一覧が変わっています。読み込み直してから並べ替えてください', 409, 'CONFLICT');
    return json({ [key]: read.results });
  });
}

export async function deleteProjectResource(
  c: CloudContext,
  guard: ProjectGuard,
  table: string,
  { idCol = 'id', checkZeroId = false }: { idCol?: string; checkZeroId?: boolean } = {}
): Promise<Response> {
  if (guard.denied) return guard.denied;
  const id = digitsParam(c, 'id');
  if (id === null || (checkZeroId && !Number(id))) return apiNotFound(c);
  await c.env.DB.prepare(`DELETE FROM ${table} WHERE ${idCol} = ? AND project_id = ?`).bind(Number(id), guard.project.id).run();
  return json({ ok: true });
}
