import { defineHandler } from 'void';
import { apiContext, apiNotFound } from '#server/context.ts';
import { parseBody } from '#server/http.ts';
import { requireIssue, updateIssue } from '#server/issues.ts';

// POST /api/issues/:keyOrId/comments (a comment can update fields too)
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;

  const body = await parseBody(request);
  // Delegate to PATCH logic if field updates are included alongside comment
  const patchReq = new Request(request.url.replace(/\/comments$/, ''), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      comment: body.content ?? body.comment ?? '',
      is_internal: body.is_internal,
      status_id: body.status_id,
      assignee_id: body.assignee_id,
      assignee_ids: body.assignee_ids,
      reviewer_ids: body.reviewer_ids,
      ball_holder_id: body.ball_holder_id,
      resolution_id: body.resolution_id,
      milestone_id: body.milestone_id,
      due_date: body.due_date,
      actual_hours: body.actual_hours,
      notify_user_ids: body.notify_user_ids,
    }),
  });
  // With a query string the URL does not end in `/comments`, so it names no issue to update.
  if (patchReq.url === request.url) return apiNotFound(c);
  return updateIssue(patchReq, env, ctx, user, issue, role);
});
