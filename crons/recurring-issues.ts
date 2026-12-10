import { defineScheduled } from 'void';
import { cleanupStaleImports } from '#server/import-export.ts';
import { pruneExpiredRateLimits } from '#server/rate-limit.ts';
import { runDueRecurringIssues } from '#server/recurring.ts';

export const cron = '0 * * * *';

export default defineScheduled(async (controller, env, ctx) => {
  const scheduledAt = controller.scheduledTime ? new Date(controller.scheduledTime) : new Date();
  const result = await runDueRecurringIssues(env.DB, scheduledAt, {
    env,
    ctx,
    origin: env.APP_URL || '',
  });
  await pruneExpiredRateLimits(env.DB, scheduledAt.getTime());
  await cleanupStaleImports(env.DB);
  if (result.failed > 0) {
    console.error(`Recurring issues cron completed with ${result.failed} failure(s), created ${result.created}`);
  }
});
