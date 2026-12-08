import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from '#server/rate-limit.ts';
import { handlePublicShareGet } from '#server/share.ts';

// GET /api/share/:token
export const GET = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const ip = clientRateKey(request);
  const missCheck = await isRateLimited(env.DB, `share:miss:${ip}`, 30);
  if (!missCheck.allowed) return rateLimitError(missCheck.retryAfterSec);
  const readCheck = await consumeRateLimit(env.DB, { key: `share:read:${ip}`, limit: 120, windowSec: 60 });
  if (!readCheck.allowed) return rateLimitError(readCheck.retryAfterSec);
  const res = await handlePublicShareGet(env.DB, rawParam(c, 'token'));
  if (res.status === 404) {
    await consumeRateLimit(env.DB, { key: `share:miss:${ip}`, limit: 30, windowSec: 900 });
  }
  return res;
});
