import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { projectFallback, requireProject } from '#server/projects.ts';
import { checkRecurringReferences, computeNextRunAt, formatSqlUtc, getRecurringRuleById, parseRecurringInput } from '#server/recurring.ts';
import type { AuthUser, ProjectRow, RecurringIssueRow } from '#server/types.ts';

type MutationGuard =
  { denied: Response; user: null; project: null; ruleId: 0 } | { denied: null; user: AuthUser; project: ProjectRow; ruleId: number };

const deny = (denied: Response): MutationGuard => ({ denied, user: null, project: null, ruleId: 0 });

async function requireRuleMutation(c: CloudContext, id: string): Promise<MutationGuard> {
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return deny(denied);
  if (user.role === 'guest' || role === 'guest') return deny(error('ゲストユーザーは繰り返しタスクを変更できません。', 403, 'FORBIDDEN'));
  const ruleId = Number(id);
  if (!ruleId) return deny(apiNotFound(c));
  return { denied: null, user, project, ruleId };
}

export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { request, env } = apiContext(c);
  const { denied, user, project, ruleId } = await requireRuleMutation(c, id);
  if (denied) return denied;

  const existing = await env.DB.prepare('SELECT * FROM recurring_issues WHERE id = ? AND project_id = ?')
    .bind(ruleId, project.id)
    .first<RecurringIssueRow>();
  if (!existing) return error('繰り返しタスクが見つかりません', 404, 'NOT_FOUND');

  const body = await parseBody(request);
  const parsed = parseRecurringInput(body, existing);
  if (parsed.error !== null) return error(parsed.error, 400);

  const refError = await checkRecurringReferences(env.DB, project.id, parsed.input, existing);
  if (refError) return error(refError, 400);

  const v = parsed.input;
  const now = new Date();
  const nowStr = formatSqlUtc(now);
  const scheduleChanged =
    v.frequency !== existing.frequency ||
    v.interval_value !== existing.interval_value ||
    v.day_of_week !== existing.day_of_week ||
    v.day_of_month !== existing.day_of_month ||
    v.run_hour !== existing.run_hour ||
    v.timezone !== existing.timezone;
  const reactivated = existing.active === 0 && v.active === 1;
  const nextRunAt = scheduleChanged || reactivated ? computeNextRunAt(v, now) : existing.next_run_at;

  await env.DB.prepare(
    `UPDATE recurring_issues
        SET name = ?, summary_template = ?, description_template = ?,
            issue_type_id = ?, priority_id = ?, assignee_id = ?, category_id = ?, milestone_id = ?,
            frequency = ?, interval_value = ?, day_of_week = ?, day_of_month = ?, run_hour = ?, timezone = ?,
            due_offset_days = ?, active = ?, next_run_at = ?, updated_at = ?, updated_by = ?
      WHERE id = ? AND project_id = ?`
  )
    .bind(
      v.name,
      v.summary_template,
      v.description_template,
      v.issue_type_id,
      v.priority_id,
      v.assignee_id,
      v.category_id,
      v.milestone_id,
      v.frequency,
      v.interval_value,
      v.day_of_week,
      v.day_of_month,
      v.run_hour,
      v.timezone,
      v.due_offset_days,
      v.active,
      nextRunAt,
      nowStr,
      user.id,
      ruleId,
      project.id
    )
    .run();

  const rule = await getRecurringRuleById(env.DB, project.id, ruleId);
  return json({ rule });
});

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { env } = apiContext(c);
  const { denied, project, ruleId } = await requireRuleMutation(c, id);
  if (denied) return denied;

  const res = await env.DB.prepare('DELETE FROM recurring_issues WHERE id = ? AND project_id = ?').bind(ruleId, project.id).run();
  if (!res.meta.changes) return error('繰り返しタスクが見つかりません', 404, 'NOT_FOUND');
  return json({ ok: true });
});
