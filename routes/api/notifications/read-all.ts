import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json } from '#server/http.ts';

export const POST = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  await env.DB.prepare(
    `UPDATE notifications
     SET is_read = 1
     WHERE user_id = ?
       AND is_read = 0
       AND NOT EXISTS (
         SELECT 1 FROM notification_snoozes ns
         WHERE ns.notification_id = notifications.id
           AND ns.user_id = notifications.user_id
           AND ns.snoozed_until > datetime('now')
       )`
  )
    .bind(user.id)
    .run();
  return json({ ok: true });
});
