import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { parseBody } from '#server/http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';
import { handlePublicShareComment } from '#server/share.ts';

// POST /api/share/:token/comments
export const POST = defineHandler(async (c) => {
  const { request, env, ctx, url } = apiContext(c);
  const rl = await consumeRateLimit(env.DB, { key: `share:write:${clientRateKey(request)}`, limit: 30, windowSec: 900 });
  if (!rl.allowed) return rateLimitError(rl.retryAfterSec);
  const body = await parseBody(request);
  return handlePublicShareComment(env, ctx, url.origin, rawParam(c, 'token'), body);
});
