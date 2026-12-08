import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { getUserNotificationMode, parseNotificationMode, setUserNotificationMode } from '#server/notification-prefs.ts';

// GET /api/notifications/preferences
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const mode = await getUserNotificationMode(env.DB, user.id);
  return json({ mode });
});

// PATCH /api/notifications/preferences
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const mode = parseNotificationMode(body.mode);
  if (!mode) {
    return error("mode は 'all' または 'mentions_only' を指定してください", 400, 'INVALID_BODY');
  }
  await setUserNotificationMode(env.DB, user.id, mode);
  return json({ mode });
});
