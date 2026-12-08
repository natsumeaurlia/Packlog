import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { parseBody } from '#server/http.ts';
import { handlePublicShareApprove } from '#server/share.ts';

// POST /api/share/:token/approve
export const POST = defineHandler(async (c) => {
  const { request, env, ctx, url } = apiContext(c);
  const body = await parseBody(request);
  return handlePublicShareApprove(env, ctx, url.origin, rawParam(c, 'token'), body);
});
