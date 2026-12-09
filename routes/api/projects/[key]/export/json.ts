import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { groupBy, safeJsonParse } from '#server/http.ts';
import { isGuestRole, requireProject } from '#server/projects.ts';
import type { BundleUser } from '#server/import-export.ts';
import type { CustomFieldRow, IssueChecklistItemRow, IssueCommentRow, IssueRow, UserRole, UserRow, WikiRow } from '#server/types.ts';

type ExportedIssue = Pick<
  IssueRow,
  | 'key_id'
  | 'issue_key'
  | 'summary'
  | 'description'
  | 'priority_id'
  | 'start_date'
  | 'due_date'
  | 'start_time'
  | 'due_time'
  | 'estimated_hours'
  | 'actual_hours'
  | 'assignee_id'
  | 'category_id'
  | 'created_by'
  | 'created_at'
  | 'updated_at'
  | 'resolution_id'
  | 'custom_fields_json'
> & {
  issue_type_name: string | null;
  status_name: string | null;
  category_name: string | null;
  milestone_name: string | null;
  parent_issue_key: string | null;
};

type ExportedComment = Pick<IssueCommentRow, 'content' | 'change_log_json' | 'created_by' | 'created_at'> & {
  issue_key: string;
  author_name: string | null;
};

type ExportedPerson = { issue_key: string; user_id: number };
type ExportedItem = Omit<IssueChecklistItemRow, 'id' | 'position' | 'created_at' | 'updated_at'>;

/** Every category, assignee and watcher of each issue, the primary category and assignee first, then the checklists and their items. */
const ISSUE_LISTS = [
  `SELECT i.issue_key, c.id FROM issue_categories ic JOIN issues i ON i.id = ic.issue_id JOIN categories c ON c.id = ic.category_id
     WHERE i.project_id = ? ORDER BY i.key_id, c.id = i.category_id DESC, c.display_order, c.name, c.id`,
  `SELECT i.issue_key, ia.user_id FROM issue_assignees ia JOIN issues i ON i.id = ia.issue_id
     WHERE i.project_id = ? AND ia.role = 'assignee' ORDER BY i.key_id, ia.user_id = i.assignee_id DESC, ia.rowid`,
  'SELECT i.issue_key, w.user_id FROM issue_watchers w JOIN issues i ON i.id = w.issue_id WHERE i.project_id = ? ORDER BY i.key_id, w.created_at, w.user_id',
  `SELECT i.issue_key, cl.id, cl.title FROM issue_checklists cl JOIN issues i ON i.id = cl.issue_id
     WHERE i.project_id = ? ORDER BY i.key_id, cl.position, cl.id`,
  `SELECT it.checklist_id, it.content, it.checked, it.assignee_id, it.start_date, it.due_date, it.start_time, it.due_time
     FROM issue_checklist_items it
     JOIN issue_checklists cl ON cl.id = it.checklist_id JOIN issues i ON i.id = cl.issue_id
     WHERE i.project_id = ? ORDER BY it.position, it.id`,
];

/** A list of ids led by the issue's own column, which an issue saved before the lists existed holds without a list row. */
function primaryFirst(primary: number | null, rest: number[] = []): number[] {
  return primary === null ? rest : [primary, ...rest.filter((v) => v !== primary)];
}

/**
 * Splits an issue into the fields the export always had and those the lists of `ISSUE_LISTS` add, which follow them.
 * The import makes every user of a bundle a member, so the lists name only the users the export always listed:
 * someone taken off the project who still watches or holds an item is left out rather than let back in.
 */
function withIssueLists(results: D1Result[], categories: { id: number; name: string }[], listed: ReadonlySet<number>) {
  const [issueCategories, assignees, watchers, checklists, items] = results;
  const people = (res: D1Result) => (res.results as ExportedPerson[]).filter((r) => listed.has(r.user_id));
  const categoryName = new Map(categories.map((cat) => [cat.id, cat.name]));
  const categoryIds = groupBy(issueCategories.results as { issue_key: string; id: number }[], 'issue_key', (r) => r.id);
  const assigneeIds = groupBy(people(assignees), 'issue_key', (r) => r.user_id);
  const watcherRefs = groupBy(people(watchers), 'issue_key', (r) => String(r.user_id));
  const itemsOf = groupBy(items.results as ExportedItem[], 'checklist_id', (it) => ({
    content: it.content,
    checked: it.checked,
    assignee_ref: it.assignee_id !== null && listed.has(it.assignee_id) ? String(it.assignee_id) : null,
    start_date: it.start_date,
    due_date: it.due_date,
    start_time: it.start_time,
    due_time: it.due_time,
  }));
  const checklistsOf = groupBy(checklists.results as { issue_key: string; id: number; title: string }[], 'issue_key', (cl) => ({
    title: cl.title,
    items: itemsOf.get(cl.id) ?? [],
  }));
  return ({ category_id, updated_at, start_time, due_time, ...issue }: ExportedIssue) => {
    const ids = primaryFirst(issue.category_name === null ? null : category_id, categoryIds.get(issue.issue_key));
    const lists = {
      category_names: ids.map((id) => categoryName.get(id) ?? ''),
      assignee_refs: primaryFirst(issue.assignee_id, assigneeIds.get(issue.issue_key)).map(String),
      watcher_refs: watcherRefs.get(issue.issue_key) ?? [],
      updated_at,
      checklists: checklistsOf.get(issue.issue_key) ?? [],
      // After the fields a bundle had before, like every field added since.
      start_time,
      due_time,
      category_refs: ids.map(String),
    };
    return [issue, lists] as const;
  };
}

// Export full Tasklog project as JSON
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const guest = isGuestRole(user, role);
  const cmInternalFilter = guest ? 'AND cm.is_internal = 0' : '';
  const wikiInternalFilter = guest ? 'AND is_internal = 0' : '';

  const results = await env.DB.batch([
    env.DB.prepare('SELECT name, color, display_order FROM issue_types WHERE project_id = ? ORDER BY display_order').bind(project.id),
    env.DB.prepare(
      'SELECT name, color, display_order, is_closed, hidden_on_board FROM statuses WHERE project_id = ? ORDER BY display_order'
    ).bind(project.id),
    env.DB.prepare('SELECT id, name, color, display_order FROM categories WHERE project_id = ?').bind(project.id),
    env.DB.prepare('SELECT name, description, start_date, release_due_date FROM milestones WHERE project_id = ?').bind(project.id),
    env.DB.prepare(
      `SELECT i.key_id, i.issue_key, i.summary, i.description, i.priority_id, i.start_date, i.due_date, i.start_time, i.due_time,
                i.estimated_hours, i.actual_hours, i.assignee_id, i.category_id, i.created_by, i.created_at, i.updated_at, i.resolution_id, i.custom_fields_json,
                it.name as issue_type_name, st.name as status_name, c.name as category_name, m.name as milestone_name,
                pi.issue_key as parent_issue_key
         FROM issues i
         LEFT JOIN issue_types it ON it.id = i.issue_type_id
         LEFT JOIN statuses st ON st.id = i.status_id
         LEFT JOIN categories c ON c.id = i.category_id
         LEFT JOIN milestones m ON m.id = i.milestone_id
         LEFT JOIN issues pi ON pi.id = i.parent_issue_id
         WHERE i.project_id = ? ORDER BY i.key_id ASC`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT i.issue_key, cm.content, cm.change_log_json, cm.created_by, cm.created_at,
              COALESCE(NULLIF(cm.guest_author_name, ''), u.name) as author_name
         FROM issue_comments cm
         JOIN issues i ON i.id = cm.issue_id
         LEFT JOIN users u ON u.id = cm.created_by
         WHERE i.project_id = ? ${cmInternalFilter} ORDER BY cm.created_at ASC`
    ).bind(project.id),
    env.DB.prepare(`SELECT name, content, tags_json, created_at, updated_at FROM wikis WHERE project_id = ? ${wikiInternalFilter}`).bind(
      project.id
    ),
    env.DB.prepare('SELECT user_id FROM project_members WHERE project_id = ?').bind(project.id),
    env.DB.prepare('SELECT * FROM custom_fields WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare(
      `SELECT a.issue_key AS issue_key, b.issue_key AS related_issue_key FROM issue_relations r
         JOIN issues a ON a.id = r.issue_id JOIN issues b ON b.id = r.related_issue_id
         WHERE a.project_id = ?1 AND b.project_id = ?1`
    ).bind(project.id),
    ...ISSUE_LISTS.map((sql) => env.DB.prepare(sql).bind(project.id)),
  ]);
  const [issueTypes, statuses, categories, milestones, issues, comments, wikis, memberIds, customFields, relations] = results;

  const userIdSet = new Set<number>();
  for (const row of memberIds.results as { user_id: number }[]) userIdSet.add(row.user_id);
  for (const iss of issues.results as ExportedIssue[]) {
    if (iss.assignee_id !== null) userIdSet.add(iss.assignee_id);
    if (iss.created_by !== null) userIdSet.add(iss.created_by);
  }
  for (const cm of comments.results as ExportedComment[]) {
    if (cm.created_by !== null) userIdSet.add(cm.created_by);
  }
  const users =
    userIdSet.size === 0
      ? { results: [] as (Pick<UserRow, 'id' | 'name' | 'email' | 'role'> & { project_role: UserRole })[] }
      : await env.DB.prepare(
          `SELECT u.id, u.name, u.email, u.role, COALESCE(pm.role, 'member') AS project_role FROM users u
             LEFT JOIN project_members pm ON pm.user_id = u.id AND pm.project_id = ?
             WHERE u.id IN (SELECT value FROM json_each(?))`
        )
          .bind(project.id, JSON.stringify([...userIdSet]))
          .all<Pick<UserRow, 'id' | 'name' | 'email' | 'role'> & { project_role: UserRole }>();

  const fieldNames = new Map((customFields.results as CustomFieldRow[]).map((f) => [String(f.id), f.name]));

  const ref = (id: number | null) => (id === null ? null : String(id));
  const commentsByIssue = groupBy(comments.results as ExportedComment[], 'issue_key', (c) => ({
    content: c.content,
    change_log: c.change_log_json === '[]' ? [] : safeJsonParse(c.change_log_json, []),
    author: c.author_name,
    author_ref: ref(c.created_by),
    created_at: c.created_at,
  }));
  const categoryRows = categories.results as { id: number; name: string; color: string; display_order: number }[];
  const withLists = withIssueLists(results.slice(-ISSUE_LISTS.length), categoryRows, userIdSet);
  const bundleUsers: BundleUser[] = users.results.map((u) => ({
    ref: String(u.id),
    name: u.name,
    email: u.email,
    role: u.role === 'guest' ? 'guest' : 'member',
    project_role: u.project_role,
  }));

  const bundle = {
    format: 'tasklog-export-v1',
    exported_at: new Date().toISOString(),
    project: {
      project_key: project.project_key,
      name: project.name,
      description: project.description,
      icon_color: project.icon_color,
      theme: project.theme,
      chart_enabled: project.chart_enabled,
      subtasking_enabled: project.subtasking_enabled,
      wiki_enabled: project.wiki_enabled,
      files_enabled: project.files_enabled,
      git_enabled: project.git_enabled,
      archived: project.archived,
    },
    customFields: (customFields.results as CustomFieldRow[]).map((f) => ({
      name: f.name,
      field_type: f.field_type,
      options: safeJsonParse(f.options_json, []),
      required: f.required,
    })),
    relations: relations.results,
    issueTypes: issueTypes.results,
    statuses: statuses.results,
    // Names can repeat, so the issues name their categories by `ref` too.
    categories: categoryRows.map(({ id, ...cat }) => ({ ...cat, ref: String(id) })),
    milestones: milestones.results,
    users: bundleUsers,
    issues: (issues.results as ExportedIssue[]).map(withLists).map(([{ assignee_id, created_by, custom_fields_json, ...i }, lists]) => ({
      ...i,
      // Keyed by field name, since the field ids of the importing space differ.
      custom_fields:
        fieldNames.size === 0
          ? {}
          : Object.fromEntries(
              Object.entries(safeJsonParse(custom_fields_json, {}) as Record<string, unknown>)
                .filter(([id]) => fieldNames.has(id))
                .map(([id, value]) => [fieldNames.get(id), value])
            ),
      assignee_ref: ref(assignee_id),
      created_by_ref: ref(created_by),
      comments: commentsByIssue.get(i.issue_key) ?? [],
      ...lists,
    })),
    wikis: (wikis.results as Pick<WikiRow, 'name' | 'content' | 'tags_json' | 'created_at' | 'updated_at'>[]).map((w) => ({
      name: w.name,
      content: w.content,
      tags: safeJsonParse(w.tags_json, []),
      created_at: w.created_at,
      updated_at: w.updated_at,
    })),
  };

  return new Response(JSON.stringify(bundle, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${project.project_key}-tasklog-export.json"`,
    },
  });
});
