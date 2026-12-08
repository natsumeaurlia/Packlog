import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { projectFallback, requireProject } from '#server/projects.ts';
import { executeRecurringRule } from '#server/recurring.ts';

export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { env, url, ctx } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  if (user.role === 'guest' || role === 'guest') {
    return error('ゲストユーザーは繰り返しタスクを実行できません。', 403, 'FORBIDDEN');
  }

  const ruleId = Number(id);
  if (!ruleId) return apiNotFound(c);

  const existing = await env.DB.prepare('SELECT id FROM recurring_issues WHERE id = ? AND project_id = ?')
    .bind(ruleId, project.id)
    .first<{ id: number }>();
  if (!existing) return error('繰り返しタスクが見つかりません', 404, 'NOT_FOUND');

  const executed = await executeRecurringRule(env.DB, ruleId, new Date(), {
    env,
    ctx,
    origin: url.origin,
    actor: user,
    advanceSchedule: false,
  });
  if (!executed) return error('繰り返しタスクが見つかりません', 404, 'NOT_FOUND');

  return json({ issue: executed.issue, rule: executed.rule }, 201);
});
