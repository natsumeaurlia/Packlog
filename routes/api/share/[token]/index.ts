import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { handlePublicShareGet } from '#server/share.ts';

// GET /api/share/:token
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  return handlePublicShareGet(env.DB, rawParam(c, 'token'));
});
