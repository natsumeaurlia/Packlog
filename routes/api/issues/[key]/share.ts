import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { requireIssue } from '#server/issues.ts';
import { isGuestRole } from '#server/projects.ts';
import { getShareMetadata, revokeShareLink, upsertShareLink } from '#server/share.ts';

function guestShareForbidden(): Response {
  return error('ゲストユーザーは外部共有リンクを管理できません', 403, 'FORBIDDEN');
}

// GET /api/issues/:key/share
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  if (isGuestRole(user, role)) return guestShareForbidden();

  const share = await getShareMetadata(env.DB, issue.id);
  return json({ share });
});

// POST /api/issues/:key/share
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  if (isGuestRole(user, role)) return guestShareForbidden();

  const body = await parseBody(request);
  const result = await upsertShareLink(env.DB, issue.id, user.id, body);
  return json(
    {
      share: result.share,
      ...(result.token ? { token: result.token, share_path: result.share_path } : {}),
    },
    result.status
  );
});

// DELETE /api/issues/:key/share
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, issue, role } = await requireIssue(c);
  if (denied) return denied;
  if (isGuestRole(user, role)) return guestShareForbidden();

  await revokeShareLink(env.DB, issue.id);
  return json({ ok: true });
});
