import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES } from './db.ts';
import { isValidHexColor, sanitizeProjectKey } from './http.ts';
import { list, truthy } from './import-bundle.ts';
import type { BundleUser, UserLinks } from './import-export.ts';
import { DEFAULT_THEME, isThemeId } from './themes.ts';
import type { AuthUser, RequestBody } from './types.ts';

/**
 * The project the JSON import makes from a bundle's header: its key, its row, its members and its lists.
 * The bundle is untrusted input; every field is read defensively.
 */

/** The ids of a project's lists by name, as bundle issues name them. */
export interface ProjectLists {
  types: Map<string, number>;
  statuses: Map<string, number>;
  categories: Map<string, number>;
  /** By the `ref` a bundle gives each category, which tells apart categories of the same name. */
  categoryRefs: Map<string, number>;
  milestones: Map<string, number>;
  customFields: Map<string, number>;
  defaultTypeId: number | null;
  defaultStatusId: number | null;
}

export interface ImportedProjectRef {
  id: number;
  project_key: string;
  name: string;
}

/** The key a new project from `requested` gets: sanitised, at least two characters, and `_2`, `_3`... while taken. */
async function uniqueProjectKey(db: D1Database, requested: unknown): Promise<string> {
  let projectKey = sanitizeProjectKey(requested || 'IMPORT');
  if (projectKey.length < 2) projectKey = 'IMPORT';
  const { results } = await db
    .prepare(
      "SELECT UPPER(project_key) AS k FROM projects WHERE UPPER(project_key) = UPPER(?) OR UPPER(project_key) LIKE UPPER(?) ESCAPE '\\'"
    )
    .bind(projectKey, `${projectKey.replace(/[\\%_]/g, '\\$&')}\\_%`)
    .all<{ k: string }>();
  const taken = new Set(results.map((r) => r.k));
  let candidate = projectKey;
  for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${projectKey}_${suffix}`;
  return candidate;
}

const flag = (v: unknown) => (v === 0 || v === false ? 0 : 1);

/**
 * Whether D1 binds `value` as the import binds a bundle's value as it is: it refuses an object and `undefined`, and
 * decides on an array itself (bytes), as it did for the import before.
 */
const bindable = (value: unknown) =>
  value === null || Array.isArray(value) || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * Why a bundle cannot be imported, or null. These are what the import has always failed on, checked before anyone is
 * invited or any project is made: no bundle, a type or status without a name, and categories or milestones given as
 * something other than a list, with an empty entry, or with a value D1 does not bind.
 */
export function bundleListsError(bundle: unknown): string | null {
  if (bundle === null || bundle === undefined) return 'プロジェクトの内容がありません';
  const lists = bundle as RequestBody;
  for (const key of ['issueTypes', 'statuses'] as const) {
    const items: unknown = lists[key];
    if (!Array.isArray(items)) continue;
    if (items.some((it: RequestBody | null) => !it || typeof it !== 'object' || it.name === null || !bindable(it.name))) {
      return `${key} の項目には name が必要です`;
    }
  }
  for (const key of ['categories', 'milestones'] as const) {
    const items: unknown = lists[key];
    if (!items) continue;
    if (!Array.isArray(items)) return `${key} は配列で指定してください`;
    const fields = key === 'milestones' ? ['name', 'description', 'start_date', 'release_due_date'] : ['name'];
    for (const it of items as (RequestBody | null | undefined)[]) {
      if (it === null || it === undefined) return `${key} に空の項目があります`;
      if (!it.name) continue;
      if (fields.some((field) => it[field] && !bindable(it[field]))) return `${key} の項目に使えない値があります`;
    }
  }
  return categoryRefsError(lists);
}

/** A bundle's category ref as the import reads it, or null for none. */
const refOf = (value: unknown): string | null => (value === null || value === undefined || value === '' ? null : String(value));

/** The entries of a header list that have a name. */
const named = (items: unknown) => (list(items) as (RequestBody | null)[]).filter((it): it is RequestBody => Boolean(it?.name));

/**
 * When the categories carry refs, issues name their categories by ref: each ref names one category, and every ref an
 * issue gives is one of them. A bundle without refs names categories by name, as before. A category without a name
 * is not imported, and a ref to it is dropped like one to a name the project lacks.
 */
function categoryRefsError(bundle: RequestBody): string | null {
  const refs = new Set<string>();
  for (const category of list(bundle.categories) as RequestBody[]) {
    const ref = refOf(category.ref);
    if (ref === null) continue;
    if (refs.has(ref)) return `categories の ref が重複しています: ${ref}`;
    refs.add(ref);
  }
  if (refs.size === 0) return null;
  for (const issue of list(bundle.issues) as (RequestBody | null)[]) {
    if (!issue || typeof issue !== 'object' || !Array.isArray(issue.category_refs)) continue;
    const missing = issue.category_refs.find((ref: unknown) => !refs.has(String(ref)));
    if (missing !== undefined) return `課題の category_refs にカテゴリーに無い ref があります: ${String(missing)}`;
  }
  return null;
}

type ListGroup = 'types' | 'statuses' | 'categories' | 'milestones' | 'customFields';

/** A list of a bundle header: the table it goes to, its entries, and the row (after `project_id`) of an entry. */
interface ListTable {
  table: string;
  entries(header: RequestBody): RequestBody[];
  row(entry: RequestBody, index: number): Record<string, unknown>;
}

const orDefaults = (items: unknown, defaults: readonly object[]) => (list(items).length === 0 ? defaults : list(items)) as RequestBody[];

/** The lists of a bundle header, in the order the import adds them. */
const LIST_TABLES: Record<ListGroup, ListTable> = {
  types: {
    table: 'issue_types',
    entries: (header) => orDefaults(header.issueTypes, DEFAULT_ISSUE_TYPES),
    row: (t, i) => ({ name: t.name, color: isValidHexColor(t.color) ? t.color : '#1C7ED6', display_order: i + 1 }),
  },
  statuses: {
    table: 'statuses',
    entries: (header) => orDefaults(header.statuses, DEFAULT_STATUSES),
    row: (st, i) => ({
      name: st.name,
      color: isValidHexColor(st.color) ? st.color : '#3E63DD',
      display_order: i + 1,
      is_closed: st.is_closed ? 1 : 0,
      hidden_on_board: truthy(st.hidden_on_board) ? 1 : 0,
    }),
  },
  // Without a display order the categories list by name, as they did before ordering existed.
  categories: {
    table: 'categories',
    entries: (header) => named(header.categories),
    row: (c) => ({
      name: c.name,
      color: isValidHexColor(c.color) ? c.color : '',
      display_order: Number.isInteger(c.display_order) && c.display_order > 0 ? c.display_order : 0,
    }),
  },
  milestones: {
    table: 'milestones',
    entries: (header) => named(header.milestones),
    row: (m) => ({
      name: m.name,
      description: m.description || '',
      start_date: m.start_date || '',
      release_due_date: m.release_due_date || '',
    }),
  },
  customFields: {
    table: 'custom_fields',
    entries: (header) => {
      const seen = new Set<string>();
      return named(header.customFields).filter((f) => {
        const name = String(f.name);
        if (seen.has(name)) return false;
        seen.add(name);
        return true;
      });
    },
    row: (f, i) => ({
      name: String(f.name),
      field_type: ['text', 'textarea', 'number', 'date', 'select'].includes(f.field_type) ? f.field_type : 'text',
      options_json: JSON.stringify(Array.isArray(f.options) ? f.options.map(String) : []),
      required: f.required ? 1 : 0,
      display_order: i + 1,
    }),
  },
};

/** Adds the row of the project a bundle header describes, under a key no project has yet. */
async function insertProject(db: D1Database, importer: AuthUser, header: RequestBody): Promise<ImportedProjectRef> {
  const projectKey = await uniqueProjectKey(db, header.project?.project_key);
  const p: RequestBody = header.project || {};
  const name = String(p.name || projectKey);
  const res = await db
    .prepare(
      `INSERT INTO projects (project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled, wiki_enabled, files_enabled, git_enabled, archived, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      projectKey,
      name,
      String(p.description || ''),
      /^#[0-9a-fA-F]{6}$/.test(String(p.icon_color)) ? p.icon_color : '#4655C4',
      isThemeId(p.theme) ? p.theme : DEFAULT_THEME,
      flag(p.chart_enabled),
      flag(p.subtasking_enabled),
      flag(p.wiki_enabled),
      flag(p.files_enabled),
      flag(p.git_enabled),
      truthy(p.archived) ? 1 : 0,
      importer.id
    )
    .run();
  return { id: res.meta.last_row_id, project_key: projectKey, name };
}

/** An entry of a header list with the id of the row the import added for it. */
interface AddedEntry {
  group: ListGroup;
  entry: RequestBody;
  id: number;
}

/** The ids of the added lists by name, as the issues of the bundle name them. */
function listIds(added: readonly AddedEntry[]): ProjectLists {
  const ids = (group: ListGroup, nameOf = (entry: RequestBody): string | null => String(entry.name)) => {
    const byName = new Map<string, number>();
    for (const { entry, id } of added.filter((a) => a.group === group)) {
      const key = nameOf(entry);
      if (key !== null) byName.set(key, id);
    }
    return byName;
  };
  const types = ids('types');
  const statuses = ids('statuses');
  // An issue without a type or status takes the first of an object keyed by name, as the import always has: an
  // object lists integer-like names first, so a type named "2" comes before "A" whatever the order of the bundle.
  const first = (byName: Map<string, number>) => Object.values(Object.fromEntries(byName))[0] ?? null;
  return {
    types,
    statuses,
    categories: ids('categories'),
    categoryRefs: ids('categories', (c) => refOf(c.ref)),
    milestones: ids('milestones'),
    customFields: ids('customFields'),
    defaultTypeId: first(types),
    defaultStatusId: first(statuses),
  };
}

/**
 * Creates the project a bundle header describes, with its members, lists and settings, and returns their ids by name.
 * When that batch fails, the bare project row is removed again so a retry does not take the next key.
 */
export async function createImportedProject(
  db: D1Database,
  importer: AuthUser,
  header: RequestBody,
  links: UserLinks,
  users: BundleUser[]
): Promise<{ project: ImportedProjectRef; lists: ProjectLists }> {
  const project = await insertProject(db, importer, header);
  // Everything after the project row is undone with it, building the statements included.
  let added: AddedEntry[];
  try {
    const groups = Object.keys(LIST_TABLES) as ListGroup[];
    const entries = groups.flatMap((group) => LIST_TABLES[group].entries(header).map((entry, i) => ({ group, entry, i })));
    const members = [
      db
        .prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned) VALUES (?, ?, ?, 0)')
        .bind(project.id, importer.id, 'admin'),
      ...memberStatements(db, project.id, importer, links, users),
    ];
    const lists = entries.map(({ group, entry, i }) => {
      const row = { project_id: project.id, ...LIST_TABLES[group].row(entry, i) };
      const cols = Object.keys(row);
      return db
        .prepare(`INSERT INTO ${LIST_TABLES[group].table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .bind(...Object.values(row));
    });
    const results = await db.batch([...members, ...lists]);
    added = entries.map(({ group, entry }, n) => ({ group, entry, id: results[members.length + n].meta.last_row_id }));
  } catch (err) {
    await db.prepare('DELETE FROM projects WHERE id = ?').bind(project.id).run();
    throw err;
  }
  return { project, lists: listIds(added) };
}

/**
 * Makes each linked bundle user a member of the project: an admin in the bundle stays admin, everyone else becomes a
 * member.
 */
function memberStatements(
  db: D1Database,
  projectId: number,
  importer: AuthUser,
  links: UserLinks,
  users: BundleUser[]
): D1PreparedStatement[] {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned)
       SELECT ?, id, CASE WHEN role = 'guest' THEN 'member' ELSE ? END, 0 FROM users WHERE id = ?`
  );
  const out: D1PreparedStatement[] = [];
  for (const u of users) {
    const memberId = links.byRef.get(u.ref);
    if (memberId === undefined || memberId === importer.id) continue;
    out.push(stmt.bind(projectId, u.project_role === 'admin' ? 'admin' : 'member', memberId));
  }
  return out;
}
