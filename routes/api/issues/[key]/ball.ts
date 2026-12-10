import { defineHandler } from 'void';
import { passIssueBall } from '#server/assignees.ts';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';

// PATCH /api/issues/:key/ball
export const PATCH = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, issue } = await requireIssue(c);
  if (denied) return denied;

  const result = await passIssueBall(env, ctx, user, issue, await parseBody(request), new URL(request.url).origin);
  if (result.error !== null) return error(result.error, result.status ?? 400, result.code ?? 'ERROR');
  return json({
    issue: result.issue,
    ball_holder_id: result.issue.ball_holder_id,
    ball_holder_name: result.issue.ball_holder_name,
    ball_holder_color: result.issue.ball_holder_color,
    changeLog: result.changeLog,
    commentId: result.commentId,
  });
});
