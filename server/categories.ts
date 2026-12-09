import { UNGUARDED, type WriteGuard } from './db.ts';
import { groupBy } from './http.ts';
import type { ChangeLogEntry } from './issues.ts';
import type { RequestBody } from './types.ts';

/** One category of an issue, as the issue payloads carry it. `color` is empty for a category without one. */
export interface IssueCategory {
  id: number;
  name: string;
  color: string;
}

export interface IssueCategoryHydration {
  /** The primary category (`issues.category_id`) first, then the others in the project's category order. */
  categories: IssueCategory[];
  category_ids: number[];
}

export type CategoryHydrationRow = IssueCategory & { issue_id: number };

/**
 * The category ids a request body sets, or undefined when it names none. `category_ids` wins over `category_id`;
 * an older caller that sends only `category_id` sets a list of that one category, or of none for any value that is
 * not a number other than 0 (null, '', 0, '0'), as `category_id` has always read them.
 */
export function parseCategoryIds(body: RequestBody): { ids: number[] | undefined; error: null } | { ids: null; error: string } {
  const raw: unknown =
    body.category_ids !== undefined
      ? body.category_ids
      : body.category_id === undefined
        ? undefined
        : Number(body.category_id)
          ? [body.category_id]
          : [];
  if (raw === undefined) return { ids: undefined, error: null };
  if (!Array.isArray(raw)) return { ids: null, error: 'カテゴリーはカテゴリーIDの配列で指定してください' };
  const ids = raw.map(Number);
  if (raw.some((item, i) => item === null || item === '' || !Number.isInteger(ids[i]) || ids[i] <= 0)) {
    return { ids: null, error: 'カテゴリーには正しいカテゴリーIDを指定してください' };
  }
  return { ids: [...new Set(ids)], error: null };
}

/**
 * The condition "issue `i` has one of the categories in a JSON list of ids", with that list bound twice.
 * `issues.category_id` is read as well, so an issue added without an `issue_categories` row still matches its primary category.
 */
export const ANY_CATEGORY_SQL =
  '(i.category_id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM issue_categories ic WHERE ic.issue_id = i.id AND ic.category_id IN (SELECT value FROM json_each(?))))';

/**
 * Statements that replace the category list of an issue with those of `ids` that still exist, applied only under `guard`.
 * The caller writes `ids[0]` to `issues.category_id`.
 */
export function buildCategorySyncStatements(
  db: D1Database,
  issueId: number,
  ids: readonly number[],
  guard: WriteGuard = UNGUARDED
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM issue_categories WHERE issue_id = ? AND ${guard.sql}`).bind(issueId, ...guard.binds),
  ];
  if (ids.length > 0) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO issue_categories (issue_id, category_id)
           SELECT ?, id FROM categories WHERE id IN (SELECT value FROM json_each(?)) AND ${guard.sql}`
        )
        .bind(issueId, JSON.stringify(ids), ...guard.binds)
    );
  }
  return stmts;
}

/** For code that inserts issues with one `category_id` directly: adds that category to the list of each issue in `issueIds`. */
export function mirrorPrimaryCategoryStatement(db: D1Database, issueIds: readonly number[]): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO issue_categories (issue_id, category_id)
       SELECT id, category_id FROM issues WHERE id IN (SELECT value FROM json_each(?)) AND category_id IS NOT NULL`
    )
    .bind(JSON.stringify(issueIds));
}

/**
 * The categories of the issues in `idsJson` (a JSON array of issue ids), each issue's rows in the project's category order.
 * `issues.category_id` is read as well, so an issue whose primary category has no `issue_categories` row still shows it.
 */
export function categoryHydrationStatement(db: D1Database, idsJson: string): D1PreparedStatement {
  return db
    .prepare(
      `SELECT ic.issue_id, c.id, c.name, c.color, c.display_order
         FROM issue_categories ic JOIN categories c ON c.id = ic.category_id
        WHERE ic.issue_id IN (SELECT value FROM json_each(?1))
       UNION
       SELECT i.id AS issue_id, c.id, c.name, c.color, c.display_order
         FROM issues i JOIN categories c ON c.id = i.category_id
        WHERE i.id IN (SELECT value FROM json_each(?1))
       ORDER BY 1, 5, 3, 2`
    )
    .bind(idsJson);
}

/** Adds `categories` and `category_ids` to each issue from the rows of `categoryHydrationStatement`. */
export function attachCategories<T extends { id: number; category_id?: number | null }>(
  issues: T[],
  rows: readonly CategoryHydrationRow[]
): (T & IssueCategoryHydration)[] {
  // The statement's UNION already gives each category of an issue once.
  const byIssue = groupBy(rows, 'issue_id', ({ id, name, color }): IssueCategory => ({ id, name, color }));
  return issues.map((issue) => {
    const list = byIssue.get(issue.id) ?? [];
    const primary = list.findIndex((c) => c.id === issue.category_id);
    const categories = primary > 0 ? [list[primary], ...list.slice(0, primary), ...list.slice(primary + 1)] : list;
    return { ...issue, categories, category_ids: categories.map((c) => c.id) };
  });
}

/** Whether two category lists set the same primary category and the same categories. */
function sameCategories(a: readonly number[], b: readonly number[]): boolean {
  return a[0] === b[0] && a.length === b.length && a.every((id) => b.includes(id));
}

/** What a PATCH does to the categories of an issue: those it has, those it gets, and those of these it did not have. */
export interface CategoryChange {
  current: number[];
  next: number[];
  added: number[];
}

/**
 * Runs `stmts` in one batch with the read of the categories of `issue` when `body` names some, and returns their
 * results with the change. The change is null when the body names no categories or the ones the issue has.
 */
export async function readCategoryChange(
  db: D1Database,
  issue: { id: number },
  body: RequestBody,
  stmts: D1PreparedStatement[]
): Promise<{ error: string; results: null; change: null } | { error: null; results: D1Result[]; change: CategoryChange | null }> {
  const parsed = parseCategoryIds(body);
  if (parsed.error !== null) return { error: parsed.error, results: null, change: null };
  const next = parsed.ids;
  if (next === undefined) return { error: null, results: await db.batch(stmts), change: null };
  const results = await db.batch([
    ...stmts,
    db.prepare('SELECT id, category_id FROM issues WHERE id = ?').bind(issue.id),
    categoryHydrationStatement(db, JSON.stringify([issue.id])),
  ]);
  const [stored, rows] = results.splice(-2);
  const current = attachCategories(stored.results as { id: number }[], rows.results as CategoryHydrationRow[])[0]?.category_ids ?? [];
  const change = sameCategories(current, next) ? null : { current, next, added: next.filter((id) => !current.includes(id)) };
  return { error: null, results, change };
}

/** The change log entry of a category change, each category named by `nameOf`. */
export function categoryChangeLog({ current, next }: CategoryChange, nameOf: (table: 'categories', id: number) => string): ChangeLogEntry {
  const names = (ids: readonly number[]) => (ids.length ? ids.map((id) => nameOf('categories', id)).join('、') : '未設定');
  return { field: 'category_id', label: 'カテゴリー', old: names(current), new: names(next) };
}

/**
 * When a category is deleted, the issues whose primary category it was take their next category as the primary one,
 * so `issues.category_id` stays the first entry of the list. Runs before the delete in the same batch.
 */
export function promoteNextCategoryStatement(db: D1Database, projectId: number, categoryId: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE issues SET category_id = (
         SELECT c.id FROM issue_categories ic JOIN categories c ON c.id = ic.category_id
          WHERE ic.issue_id = issues.id AND ic.category_id != ?1
          ORDER BY c.display_order, c.name, c.id LIMIT 1)
       WHERE project_id = ?2 AND category_id = ?1`
    )
    .bind(categoryId, projectId);
}
