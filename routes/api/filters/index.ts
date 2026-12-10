import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody, safeJsonParse } from '#server/http.ts';
import { projectRole } from '#server/projects.ts';
import type { SavedFilterRow } from '#server/types.ts';

type SavedFilterListItem = SavedFilterRow & { project_key: string | null; project_name: string | null };

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const { results } = await env.DB.prepare(
    `SELECT f.*, p.project_key, p.name as project_name
       FROM saved_filters f
       LEFT JOIN projects p ON p.id = f.project_id
       WHERE f.user_id = ?
       ORDER BY f.created_at DESC`
  )
    .bind(user.id)
    .all<SavedFilterListItem>();
  return json({
    filters: results.map((f) => ({ ...f, query: safeJsonParse(f.query_json, {}) })),
  });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  if (!body.name) return error('フィルタ名を入力してください', 400);
  const projectId = body.project_id ? Number(body.project_id) : null;
  // projectRole gives an admin a role in any project id, existing or not.
  if (
    projectId !== null &&
    user.role === 'admin' &&
    !(await env.DB.prepare('SELECT 1 FROM projects WHERE id = ?').bind(projectId).first())
  ) {
    return error('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  }
  if (projectId !== null && !(await projectRole(env.DB, user, projectId))) return error('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  const res = await env.DB.prepare('INSERT INTO saved_filters (user_id, project_id, name, query_json) VALUES (?, ?, ?, ?)')
    .bind(user.id, projectId, String(body.name).trim(), JSON.stringify(body.query || {}))
    .run();
  return json({ id: res.meta.last_row_id, name: body.name, query: body.query || {} }, 201);
});
