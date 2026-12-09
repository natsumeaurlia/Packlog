import * as v from 'valibot';
import { parseBoolFlag } from './projects.ts';
import type { IssueChecklistItemRow, IssueChecklistRow, RequestBody } from './types.ts';

export type ChecklistItem = Pick<
  IssueChecklistItemRow,
  'id' | 'content' | 'checked' | 'assignee_id' | 'start_date' | 'due_date' | 'start_time' | 'due_time' | 'position'
> & {
  assignee_name: string | null;
  assignee_color: string | null;
};
export type Checklist = Pick<IssueChecklistRow, 'id' | 'title' | 'position'> & { items: ChecklistItem[] };

type ChecklistJoinRow = {
  checklist_id: number;
  title: string;
  checklist_position: number;
  item_id: number | null;
  content: string | null;
  checked: number | null;
  assignee_id: number | null;
  assignee_name: string | null;
  assignee_color: string | null;
  start_date: string | null;
  due_date: string | null;
  start_time: string | null;
  due_time: string | null;
  item_position: number | null;
};

/** How many checklist items each issue of a list page has, and how many are done, for a query whose `page` holds the issue ids. */
export const CHECKLIST_COUNTS_JOIN = `LEFT JOIN (
  SELECT cl.issue_id, COUNT(*) AS checklist_total, SUM(ci.checked) AS checklist_done
    FROM issue_checklists cl
    JOIN issue_checklist_items ci ON ci.checklist_id = cl.id
    WHERE cl.issue_id IN (SELECT id FROM page)
    GROUP BY cl.issue_id
) clc ON clc.issue_id = i.id`;

/** The columns `CHECKLIST_COUNTS_JOIN` adds, 0 for an issue without checklist items. */
export const CHECKLIST_COUNT_COLUMNS =
  'COALESCE(clc.checklist_total, 0) AS checklist_total, COALESCE(clc.checklist_done, 0) AS checklist_done';

const TITLE_MAX = 255;
const CONTENT_MAX = 1000;
const DATE_OR_BLANK_RE = /^(\d{4}-\d{2}-\d{2})?$/;

/** One statement that reads every checklist of an issue with its items, so the issue detail batch can carry it. */
export function checklistsStatement(db: D1Database, issueId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT cl.id AS checklist_id, cl.title, cl.position AS checklist_position,
              it.id AS item_id, it.content, it.checked, it.assignee_id, u.name AS assignee_name,
              u.avatar_color AS assignee_color, it.start_date, it.due_date, it.start_time, it.due_time, it.position AS item_position
       FROM issue_checklists cl
       LEFT JOIN issue_checklist_items it ON it.checklist_id = cl.id
       LEFT JOIN users u ON u.id = it.assignee_id
       WHERE cl.issue_id = ?
       ORDER BY cl.position, cl.id, it.position, it.id`
    )
    .bind(issueId);
}

/** Folds the rows of `checklistsStatement` into checklists, each holding its items in order. */
export function groupChecklists(rows: readonly ChecklistJoinRow[]): Checklist[] {
  const lists = new Map<number, Checklist>();
  for (const row of rows) {
    let list = lists.get(row.checklist_id);
    if (!list) {
      list = { id: row.checklist_id, title: row.title, position: row.checklist_position, items: [] };
      lists.set(row.checklist_id, list);
    }
    if (row.item_id === null) continue;
    list.items.push({
      id: row.item_id,
      content: row.content ?? '',
      checked: row.checked ?? 0,
      assignee_id: row.assignee_id,
      assignee_name: row.assignee_name,
      assignee_color: row.assignee_color,
      start_date: row.start_date ?? '',
      due_date: row.due_date ?? '',
      start_time: row.start_time ?? '',
      due_time: row.due_time ?? '',
      position: row.item_position ?? 0,
    });
  }
  return [...lists.values()];
}

/** Folds the rows of a `checklistsStatement` D1 result into checklists, each holding its items in order. */
export function checklistsFromResult(res: D1Result): Checklist[] {
  return groupChecklists(res.results as ChecklistJoinRow[]);
}

export async function readChecklists(db: D1Database, issueId: number): Promise<Checklist[]> {
  const { results } = await checklistsStatement(db, issueId).all<ChecklistJoinRow>();
  return groupChecklists(results);
}

type Parsed<T> = { error: string; value?: undefined } | { error: null; value: T };

/** `input` is one field, or a body spread into an object: a body that is not an object carries no fields. */
function parsed<S extends v.GenericSchema>(schema: S, input: unknown): Parsed<v.InferOutput<S>> {
  const result = v.safeParse(schema, input);
  return result.success ? { error: null, value: result.output } : { error: result.issues[0].message };
}

/** Any value as trimmed text, a missing one as empty. */
const Text = v.pipe(
  v.unknown(),
  v.transform((value) => String(value ?? '').trim())
);
const Title = v.pipe(
  Text,
  v.nonEmpty('チェックリスト名を入力してください'),
  v.maxLength(TITLE_MAX, `チェックリスト名は${TITLE_MAX}文字以内で入力してください`)
);
const Content = v.pipe(
  Text,
  v.nonEmpty('項目の内容を入力してください'),
  v.maxLength(CONTENT_MAX, `項目の内容は${CONTENT_MAX}文字以内で入力してください`)
);
const dateOf = (label: string) => v.pipe(Text, v.regex(DATE_OR_BLANK_RE, `${label}には YYYY-MM-DD 形式の日付を入力してください`));
const Position = v.message(
  v.pipe(v.unknown(), v.transform(Number), v.integer(), v.minValue(0)),
  '並び順には 0 以上の整数を指定してください'
);
/** Null, an empty string and 0 all clear the assignee. */
const Assignee = v.pipe(
  v.unknown(),
  v.transform((raw) => (raw === null || raw === '' || raw === 0 ? null : Number(raw))),
  v.nullable(v.message(v.pipe(v.number(), v.integer(), v.minValue(1)), '担当者のIDが正しくありません'))
);

const ChecklistPatch = v.partial(v.object({ title: Title, position: Position }));
const ItemPatch = v.partial(
  v.object({
    content: Content,
    checked: v.pipe(
      v.unknown(),
      v.transform((value) => (parseBoolFlag(value) ? 1 : 0))
    ),
    start_date: dateOf('開始日'),
    due_date: dateOf('期限日'),
    position: Position,
    assignee_id: Assignee,
  })
);
/** A new item needs its content: a missing one is read as empty, and refused as empty. */
const NewItem = v.object({ ...ItemPatch.entries, content: v.optional(Content, '') });

export const parseChecklistTitle = (body: RequestBody) => parsed(Title, body.title);

/** The columns a checklist PATCH sets, from the fields the body carries. */
export const parseChecklistPatch = (body: RequestBody) => parsed(ChecklistPatch, { ...body });

/**
 * The columns a checklist item create or PATCH sets, from the fields the body carries. `requireContent` makes
 * `content` mandatory, as it is on create. The assignee is returned apart so the caller can check membership.
 */
export function parseChecklistItemFields(body: RequestBody, requireContent: boolean) {
  const set = parsed(requireContent ? NewItem : ItemPatch, { ...body });
  return set.error === null ? { error: null, value: { set: set.value, assigneeId: set.value.assignee_id } } : set;
}

/** Statement checking whether `userId` may be named on an item of the project: a member of it, or a space admin. */
export function isAssignableUserStatement(db: D1Database, projectId: number, userId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT 1 AS ok FROM users u
       WHERE u.id = ? AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = u.id))`
    )
    .bind(userId, projectId);
}

/** Whether `userId` may be named on an item of the project: a member of it, or a space admin, as for issue assignees. */
export async function isAssignableUser(db: D1Database, projectId: number, userId: number): Promise<boolean> {
  const row = await isAssignableUserStatement(db, projectId, userId).first<{ ok: number }>();
  return row !== null;
}

/** `col = ?` pairs and their values for an UPDATE, in the order of `set`. */
export function assignments(
  set: Record<string, string | number | null>,
  /** A SET clause with one `?` for a column whose value is not written as it is. */
  clauses: Partial<Record<string, string>> = {}
): { sql: string; values: (string | number | null)[] } {
  const cols = Object.keys(set);
  return { sql: cols.map((col) => clauses[col] ?? `${col} = ?`).join(', '), values: cols.map((col) => set[col]) };
}
