import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { isGuestRole, projectRole } from '#server/projects.ts';

/** The project a star target belongs to: `undefined` when the target does not exist, null for a space-wide activity. */
const TARGET_PROJECT_SQL: Record<string, string> = {
  issue: 'SELECT project_id, 0 AS is_internal FROM issues WHERE id = ?',
  comment: 'SELECT i.project_id, c.is_internal FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE c.id = ?',
  wiki: 'SELECT project_id, is_internal FROM wikis WHERE id = ?',
  activity:
    'SELECT a.project_id, CASE WHEN COALESCE(cm.is_internal, 0) = 1 OR COALESCE(w.is_internal, 0) = 1 THEN 1 ELSE 0 END AS is_internal FROM activities a LEFT JOIN issue_comments cm ON cm.id = a.comment_id LEFT JOIN wikis w ON w.id = a.wiki_id WHERE a.id = ?',
};

// Stars (multi-star)
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const targetType = body.target_type;
  const targetId = Number(body.target_id);
  if (!['issue', 'comment', 'wiki', 'activity'].includes(targetType) || !targetId) {
    return error('不正なスター対象です', 400);
  }
  // Only what the user can see can be starred, so a star count reveals nothing about other projects or internal items.
  const target = await env.DB.prepare(TARGET_PROJECT_SQL[targetType])
    .bind(targetId)
    .first<{ project_id: number | null; is_internal: number }>();
  const role = target && target.project_id !== null ? await projectRole(env.DB, user, target.project_id) : null;
  if (!target || (target.project_id !== null && !role) || (target.is_internal === 1 && isGuestRole(user, role))) {
    return error('スターを付ける対象が見つかりません', 404);
  }
  const [, cntRes] = await env.DB.batch([
    env.DB.prepare('INSERT INTO stars (target_type, target_id, user_id) VALUES (?, ?, ?)').bind(targetType, targetId, user.id),
    env.DB.prepare('SELECT COUNT(*) as c FROM stars WHERE target_type = ? AND target_id = ?').bind(targetType, targetId),
  ]);
  const cnt = cntRes.results[0] as { c: number } | undefined;
  return json({ count: cnt?.c || 0 }, 201);
});
