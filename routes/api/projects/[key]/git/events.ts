import { desc, eq, getTableColumns } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { json, safeJsonParse } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, requireProject } from '#server/projects.ts';
import { githubEvents, githubRepos } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, project } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'git');
  if (off) return off;

  const events = await orm(env.DB)
    .select({ ...getTableColumns(githubEvents), owner: githubRepos.owner, repo: githubRepos.repo })
    .from(githubEvents)
    .leftJoin(githubRepos, eq(githubRepos.id, githubEvents.repo_id))
    .where(eq(githubEvents.project_id, project.id))
    .orderBy(desc(githubEvents.created_at))
    .limit(60);
  return json({
    events: events.map((e) => ({
      ...e,
      linked_issue_keys: safeJsonParse(e.linked_issue_keys_json, []),
    })),
  });
});
