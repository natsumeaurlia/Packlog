import { and, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { projectMembers } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;
  const db = orm(env.DB);
  const existing = await db
    .select({ pinned: projectMembers.pinned })
    .from(projectMembers)
    .where(and(eq(projectMembers.project_id, project.id), eq(projectMembers.user_id, user.id)))
    .get();
  const nextPin = existing?.pinned ? 0 : 1;
  await db
    .insert(projectMembers)
    .values({ project_id: project.id, user_id: user.id, role: 'member', pinned: nextPin })
    .onConflictDoUpdate({ target: [projectMembers.project_id, projectMembers.user_id], set: { pinned: sql`excluded.pinned` } });
  return json({ pinned: nextPin });
});
