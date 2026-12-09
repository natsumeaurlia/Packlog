import type { ProjectLists } from './import-project.ts';
import { importedTime } from './time-of-day.ts';
import type { AuthUser, RequestBody } from './types.ts';

/**
 * What the JSON import writes for a bundle's issues: rows that a handful of `INSERT ... SELECT ... FROM json_each(?)`
 * statements write, one per table. The project comes from `import-project.ts`.
 * The bundle is untrusted input; every field is read defensively.
 */

/** A bound value stays under this many bytes; D1 refuses one over 2MB. */
const MAX_JSON_BYTES = 900_000;

/** UTF-8 byte length of `text` without allocating a `Uint8Array`, matching `TextEncoder.encode(text).byteLength`. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** A UTF-16 half with no other half: SQLite reads it from JSON otherwise than from a bound string. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * An integer past 2^53, such as a key id of 1000000000000000100: JSON writes it in the shortest digits that read back
 * as the same double, and SQLite reads those digits as another integer than the one binding the double stores.
 */
const unsafeInteger = (value: number) => Number.isInteger(value) && !Number.isSafeInteger(value);

/**
 * Whether `json_extract` gives back what binding the row's values stores, as the import did before the chunks: it
 * does for null, a string and a number, but not for a string with a lone surrogate, an integer past 2^53, a number or
 * boolean in a column of text the bundle filled as it was (`text`), an array (bound as bytes) or an object (refused).
 * A row that names an issue by such a key id is bound as the issue is, so the two find each other.
 */
function sameThroughJson(row: object, text: ReadonlySet<string>): boolean {
  for (const [field, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && !LONE_SURROGATE.test(value)) continue;
    if (typeof value === 'number' && !text.has(field) && !unsafeInteger(value)) continue;
    return false;
  }
  return true;
}

/**
 * `rows` in order as JSON arrays of at most `MAX_JSON_BYTES` each. A row over that on its own is left as the row: its
 * escaped JSON can pass D1's limit on one value even when each of its values is within it. So is a row whose values
 * JSON would store otherwise (`sameThroughJson`).
 */
export function jsonChunks(rows: readonly object[], text: ReadonlySet<string> = new Set()): (string | object)[] {
  const out: (string | object)[] = [];
  let part: string[] = [];
  let size = 2;
  const flush = () => {
    if (part.length > 0) out.push(`[${part.join(',')}]`);
    part = [];
    size = 2;
  };
  for (const row of rows) {
    if (!sameThroughJson(row, text)) {
      flush();
      out.push(row);
      continue;
    }
    const json = JSON.stringify(row);
    const bytes = utf8Length(json) + 1;
    if (size + bytes > MAX_JSON_BYTES) flush();
    if (2 + bytes > MAX_JSON_BYTES) {
      out.push(row);
      continue;
    }
    part.push(json);
    size += bytes;
  }
  flush();
  return out;
}

/** SQL that reads each field of a row through `value`, which gives the SQL expression of a field. */
type RowSql = (value: (field: string) => string) => string;

/**
 * One statement per JSON chunk of `rows`, bound as `?1` = project id, `?2` = the rows, then `extra`. A row left out of
 * the chunks binds each field as a value of its own after those, with a one-row array as `?2`, as the import did
 * before the chunks. `text` names the fields of text columns that hold a bundle's value as it was.
 */
function rowStatements(
  db: D1Database,
  sql: RowSql,
  projectId: number,
  rows: readonly object[],
  extra: readonly unknown[] = [],
  text: ReadonlySet<string> = new Set()
): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  let chunked: D1PreparedStatement | undefined;
  return jsonChunks(rows, text).map((part) => {
    if (typeof part === 'string') {
      chunked ??= db.prepare(sql(VALUE));
      return chunked.bind(projectId, part, ...extra);
    }
    const fields = Object.keys(part);
    const at = new Map(fields.map((field, i) => [field, `?${3 + extra.length + i}`]));
    const values = Object.values(part).map((value: unknown) => (value === undefined ? null : value));
    return db.prepare(sql((field) => at.get(field) ?? 'NULL')).bind(projectId, '[0]', ...extra, ...values);
  });
}

export const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const truthy = (value: unknown) => value === true || value === 1 || value === '1' || value === 'true';

/** Who the people a bundle names are in Tasklog. */
export interface People {
  importerId: number;
  /** The user a ref is linked to: for assignees, watchers and checklist items. */
  linked(ref: unknown): number | undefined;
  /** The user a record says wrote it. Only a space admin's import may name someone other than the importer. */
  author(ref: unknown): number | undefined;
  /** Users by display name, for comments that name their author without a ref. */
  byName: Map<string, number>;
}

export function peopleOf(importer: AuthUser, byRef: Map<string, number>, byName = new Map<string, number>()): People {
  const linked = (ref: unknown) => (ref === null || ref === undefined ? undefined : byRef.get(String(ref)));
  return {
    importerId: importer.id,
    linked,
    author(ref) {
      const id = linked(ref);
      return importer.role === 'admin' || id === importer.id ? id : undefined;
    },
    byName,
  };
}

/** An issue of a bundle with the number it is imported under. */
export interface KeyedIssue {
  item: RequestBody;
  keyId: number;
  issueKey: string;
}

export interface CommentRow {
  /** The key id of the issue. */
  k: number;
  c: string;
  l: string;
  a: number;
  /** The bundle's `created_at` as it is, else the time of the import. */
  at: unknown;
}

export interface IssueRows {
  issues: Record<string, unknown>[];
  assignees: { k: number; u: number }[];
  categories: { k: number; c: number }[];
  watchers: { k: number; u: number }[];
  checklists: { k: number; p: number; t: string }[];
  items: Record<string, unknown>[];
}

/** `ids` in order, without `undefined` and repeats. */
const uniqueIds = (ids: (number | undefined)[]) => [...new Set(ids)].filter((id): id is number => id !== undefined);

/** The custom field values of an issue as JSON by field id, without the fields the project does not have. */
function customFieldValues(raw: unknown, fields: ReadonlyMap<string, number>): string {
  if (fields.size === 0 || !raw || typeof raw !== 'object') return '{}';
  const mapped = Object.entries(raw).flatMap(([name, value]) => {
    const id = fields.get(name);
    return id === undefined ? [] : [[String(id), value]];
  });
  return mapped.length === 0 ? '{}' : JSON.stringify(Object.fromEntries(mapped));
}

/** The rows of an issue's checklists and of their items, by the positions the bundle gives them. */
function appendChecklistRows(rows: IssueRows, k: number, checklists: unknown, people: People): void {
  for (const [p, checklist] of (list(checklists) as (RequestBody | null)[]).entries()) {
    if (!checklist || typeof checklist !== 'object') continue;
    rows.checklists.push({ k, p, t: text(checklist.title) });
    for (const [position, it] of (list(checklist.items) as (RequestBody | null)[]).entries()) {
      if (!it || typeof it !== 'object') continue;
      rows.items.push({
        k,
        cp: p,
        c: text(it.content),
        x: truthy(it.checked) ? 1 : 0,
        a: people.linked(it.assignee_ref) ?? null,
        sd: text(it.start_date),
        dd: text(it.due_date),
        sh: importedTime(it.start_time, it.start_date),
        dh: importedTime(it.due_time, it.due_date),
        p: position,
      });
    }
  }
}

/** The rows of the issues themselves and of what hangs off them, comments aside. */
export function buildIssueRows(keyed: readonly KeyedIssue[], lists: ProjectLists, people: People, now: string): IssueRows {
  const rows: IssueRows = { issues: [], assignees: [], categories: [], watchers: [], checklists: [], items: [] };
  const linked = (refs: unknown[]) => uniqueIds(refs.map((ref) => people.linked(ref)));
  for (const { item, keyId: k, issueKey } of keyed) {
    // The single field leads: a bundle exported before the lists carried it can hold it with an empty list.
    const categoryIds = uniqueIds(
      Array.isArray(item.category_refs) && lists.categoryRefs.size > 0
        ? item.category_refs.map((ref: unknown) => lists.categoryRefs.get(String(ref)))
        : [item.category_name, ...list(item.category_names)].filter(Boolean).map((name) => lists.categories.get(String(name)))
    );
    const assigneeIds = linked([item.assignee_ref, ...list(item.assignee_refs)]);
    const startDate = String(item.start_date || '');
    const dueDate = String(item.due_date || '');
    rows.issues.push({
      k,
      ik: issueKey,
      t: (item.issue_type_name && lists.types.get(String(item.issue_type_name))) || lists.defaultTypeId,
      s: String(item.summary || '(件名なし)'),
      d: String(item.description || ''),
      st: (item.status_name && lists.statuses.get(String(item.status_name))) || lists.defaultStatusId,
      p: Number(item.priority_id) || 3,
      c: categoryIds[0] ?? null,
      m: (item.milestone_name && lists.milestones.get(String(item.milestone_name))) || null,
      a: assigneeIds[0] ?? null,
      sd: startDate,
      dd: dueDate,
      sh: importedTime(item.start_time, startDate),
      dh: importedTime(item.due_time, dueDate),
      eh: item.estimated_hours ?? null,
      ah: item.actual_hours ?? null,
      r: [0, 1, 2, 3, 4].includes(item.resolution_id) ? item.resolution_id : null,
      cf: customFieldValues(item.custom_fields, lists.customFields),
      by: people.author(item.created_by_ref) ?? people.importerId,
      ca: item.created_at || now,
      ua: item.updated_at ? String(item.updated_at) : now,
    });
    rows.assignees.push(...assigneeIds.map((u) => ({ k, u })));
    rows.categories.push(...categoryIds.map((c) => ({ k, c })));
    rows.watchers.push(...linked(list(item.watcher_refs)).map((u) => ({ k, u })));
    appendChecklistRows(rows, k, item.checklists, people);
  }
  return rows;
}

/** Whether a comment carries a non-empty `author_ref` (which takes precedence over `author` name lookup). */
export function hasAuthorRef(cm: RequestBody): boolean {
  return cm.author_ref !== null && cm.author_ref !== undefined && String(cm.author_ref).trim() !== '';
}

/** A comment with an author ref is by that user or the importer; only one without a ref is matched by the author's name. */
function commentAuthor(cm: RequestBody, people: People): number {
  const id = hasAuthorRef(cm) ? people.author(cm.author_ref) : cm.author ? people.byName.get(String(cm.author)) : undefined;
  return id ?? people.importerId;
}

/** Appends the comments of `item` worth keeping onto `out`. */
export function appendCommentRows(out: CommentRow[], k: number, item: RequestBody, people: People, now: string): void {
  if (!Array.isArray(item.comments)) return;
  for (const cm of item.comments as (RequestBody | null)[]) {
    if (!cm || typeof cm !== 'object') continue;
    const changeLog = list(cm.change_log);
    if (!cm.content && changeLog.length === 0) continue;
    const at: unknown = cm.created_at || now;
    out.push({
      k,
      c: String(cm.content || ''),
      l: changeLog.length === 0 ? '[]' : JSON.stringify(changeLog),
      a: commentAuthor(cm, people),
      at,
    });
  }
}

function VALUE(field: string): string {
  return `json_extract(j.value, '$.${field}')`;
}
// CROSS JOIN keeps the rows as the outer loop. Without it, the SQLite of D1 may scan the whole chunk once per issue of
// the project, which grows with the square of the issues. Because `json_each` walks a JSON array in index order and
// every join is a 1-to-1 lookup pinned behind it, rows emit in array order without an extra `ORDER BY j.key` temp B-tree.
const issueOfRow = (v: (field: string) => string) => `CROSS JOIN issues i ON i.project_id = ?1 AND i.key_id = ${v('k')}`;

const INSERT_ISSUES: RowSql = (v) => `INSERT INTO issues (
    project_id, key_id, issue_key, issue_type_id, summary, description,
    status_id, priority_id, category_id, milestone_id, assignee_id, start_date, due_date,
    estimated_hours, actual_hours, resolution_id, custom_fields_json, created_by, updated_by, created_at, updated_at, start_time, due_time
  )
  SELECT ?1, ${['k', 'ik', 't', 's', 'd', 'st', 'p', 'c', 'm', 'a', 'sd', 'dd', 'eh', 'ah', 'r', 'cf', 'by', 'by', 'ca', 'ua', 'sh', 'dh'].map(v).join(', ')}
  FROM json_each(?2) j`;

/** The text columns of an issue and of a comment that take the bundle's `created_at` as it is. */
const ISSUE_TEXT: ReadonlySet<string> = new Set(['ca']);
const COMMENT_TEXT: ReadonlySet<string> = new Set(['at']);

/** The statements that write `rows`: the issues first, then what hangs off them, found by the issue's key id. */
export function issueRowStatements(db: D1Database, projectId: number, rows: IssueRows, now: string): D1PreparedStatement[] {
  return [
    ...rowStatements(db, INSERT_ISSUES, projectId, rows.issues, [], ISSUE_TEXT),
    ...rowStatements(
      db,
      (v) => `INSERT OR IGNORE INTO issue_assignees (issue_id, user_id, role, created_at)
       SELECT i.id, ${v('u')}, 'assignee', ?3 FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.assignees,
      [now]
    ),
    ...rowStatements(
      db,
      (v) => `INSERT OR IGNORE INTO issue_categories (issue_id, category_id) SELECT i.id, ${v('c')} FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.categories
    ),
    ...rowStatements(
      db,
      (v) =>
        `INSERT OR IGNORE INTO issue_watchers (issue_id, user_id, created_at) SELECT i.id, ${v('u')}, ?3 FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.watchers,
      [now]
    ),
    ...rowStatements(
      db,
      (v) => `INSERT INTO issue_checklists (issue_id, title, position, created_at)
       SELECT i.id, ${v('t')}, ${v('p')}, ?3 FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.checklists,
      [now]
    ),
    ...rowStatements(
      db,
      (
        v
      ) => `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position, created_at, updated_at)
       SELECT cl.id, ${['c', 'x', 'a', 'sd', 'dd', 'sh', 'dh', 'p'].map(v).join(', ')}, ?3, ?3
       FROM json_each(?2) j ${issueOfRow(v)}
       CROSS JOIN issue_checklists cl ON cl.issue_id = i.id AND cl.position = ${v('cp')}`,
      projectId,
      rows.items,
      [now]
    ),
  ];
}

/** Writes comments of issues found by key id in a few statements, for imports that keep no record of each comment. */
export function commentRowStatements(db: D1Database, projectId: number, comments: readonly CommentRow[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    (v) => `INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at)
     SELECT i.id, ${['c', 'l', 'a', 'at', 'at'].map(v).join(', ')} FROM json_each(?2) j ${issueOfRow(v)}`,
    projectId,
    comments,
    [],
    COMMENT_TEXT
  );
}

/** Sets parents, child key id to parent key id, within the project. */
export function parentStatements(db: D1Database, projectId: number, links: readonly { c: number; p: number }[]): D1PreparedStatement[] {
  if (links.length === 0) return [];
  // One statement per link: an UPDATE cannot keep JSON rows as its outer loop, so a chunked one reads the chunk per issue.
  const stmt = db.prepare(
    `UPDATE issues SET parent_issue_id = (SELECT p.id FROM issues p WHERE p.project_id = ?1 AND p.key_id = ?3)
     WHERE project_id = ?1 AND key_id = ?2`
  );
  return links.map(({ c, p }) => stmt.bind(projectId, c, p));
}

/** Relates issues by key id within the project. */
export function relationStatements(db: D1Database, projectId: number, pairs: readonly { a: number; b: number }[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    (v) => `INSERT OR IGNORE INTO issue_relations (issue_id, related_issue_id)
     SELECT a.id, b.id FROM json_each(?2) j
     CROSS JOIN issues a ON a.project_id = ?1 AND a.key_id = ${v('a')}
     CROSS JOIN issues b ON b.project_id = ?1 AND b.key_id = ${v('b')}
     WHERE a.id <> b.id`,
    projectId,
    pairs
  );
}
