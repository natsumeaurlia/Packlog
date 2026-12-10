import { defineHandler } from 'void';
import { requireAuth, requireNonGuest } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { initProjectDefaults } from '#server/db.ts';
import { json, error, isValidHexColor, parseBody, sanitizeProjectKey } from '#server/http.ts';
import { DEFAULT_THEME, isThemeId } from '#server/themes.ts';
import type { ProjectRow, UserRole } from '#server/types.ts';

type ProjectListItem = ProjectRow & { pinned: number | null; my_role: UserRole; open_issues: number; total_issues: number };

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const sql =
    user.role === 'admin'
      ? `SELECT p.*, COALESCE(pm.pinned, 0) as pinned, 'admin' as my_role,
                COALESCE(ic.open_issues, 0) as open_issues,
                COALESCE(ic.total_issues, 0) as total_issues
         FROM projects p
         LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
         LEFT JOIN (
           SELECT i.project_id,
                  COUNT(*) AS total_issues,
                  SUM(CASE WHEN COALESCE(s.is_closed, 0) = 0 THEN 1 ELSE 0 END) AS open_issues
           FROM issues i
           LEFT JOIN statuses s ON s.id = i.status_id
           GROUP BY i.project_id
         ) ic ON ic.project_id = p.id
         WHERE p.archived = 0 AND p.importing = 0
         ORDER BY pinned DESC, p.created_at ASC`
      : `SELECT p.*, pm.pinned, ${user.role === 'guest' ? "'member'" : 'pm.role'} as my_role,
                COALESCE(ic.open_issues, 0) as open_issues,
                COALESCE(ic.total_issues, 0) as total_issues
         FROM projects p
         JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
         LEFT JOIN (
           SELECT i.project_id,
                  COUNT(*) AS total_issues,
                  SUM(CASE WHEN COALESCE(s.is_closed, 0) = 0 THEN 1 ELSE 0 END) AS open_issues
           FROM issues i
           LEFT JOIN statuses s ON s.id = i.status_id
           WHERE i.project_id IN (SELECT project_id FROM project_members WHERE user_id = ?)
           GROUP BY i.project_id
         ) ic ON ic.project_id = p.id
         WHERE p.archived = 0 AND p.importing = 0
         ORDER BY pm.pinned DESC, p.created_at ASC`;

  const stmt = user.role === 'admin' ? env.DB.prepare(sql).bind(user.id) : env.DB.prepare(sql).bind(user.id, user.id);
  const { results } = await stmt.all<ProjectListItem>();
  return json({ projects: results });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireNonGuest(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const name = String(body.name || '').trim();
  const projectKey = sanitizeProjectKey(body.project_key || body.projectKey);
  if (!name || !projectKey || projectKey.length < 2) {
    return error('プロジェクト名と2文字以上の英大文字プロジェクトキーを入力してください', 400);
  }

  const exists = await env.DB.prepare('SELECT id FROM projects WHERE project_key = UPPER(?)').bind(projectKey).first();
  if (exists) return error(`プロジェクトキー ${projectKey} は既に使用されています`, 409);

  const colors = ['#4263EB', '#1C7ED6', '#7048E8', '#AE3EC9', '#D6336C', '#E03131', '#E8590C', '#495057'];
  const iconColor =
    body.icon_color === undefined || body.icon_color === ''
      ? colors[Math.floor(Math.random() * colors.length)]
      : String(body.icon_color).trim();
  if (!isValidHexColor(iconColor)) return error('アイコン色は #RRGGBB 形式で指定してください', 400);

  const theme = isThemeId(body.theme) ? body.theme : DEFAULT_THEME;

  const res = await env.DB.prepare(
    `INSERT INTO projects (project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled, wiki_enabled, files_enabled, git_enabled, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      projectKey,
      name,
      String(body.description || ''),
      iconColor,
      theme,
      body.chart_enabled === false ? 0 : 1,
      body.subtasking_enabled === false ? 0 : 1,
      body.wiki_enabled === false ? 0 : 1,
      body.files_enabled === false ? 0 : 1,
      body.git_enabled === false ? 0 : 1,
      user.id
    )
    .run();

  const projectId = res.meta.last_row_id;
  await initProjectDefaults(env.DB, projectId, user.id, name);

  const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first<ProjectRow>();
  return json({ project }, 201);
});
