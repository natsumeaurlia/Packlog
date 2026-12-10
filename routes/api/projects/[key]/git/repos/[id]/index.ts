import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { featureDisabled, requireProjectAdmin } from '#server/projects.ts';
import type { AuthUser, Env, GithubRepoRow, ProjectRow } from '#server/types.ts';

type GitRepoGuard =
  { denied: Response; user: null; project: null; id: null } | { denied: null; user: AuthUser; project: ProjectRow; id: number; env: Env };

async function requireGitRepoTarget(c: CloudContext): Promise<GitRepoGuard> {
  const { env } = apiContext(c);
  const { denied, user, project } = await requireProjectAdmin(c);
  if (denied) return { denied, user: null, project: null, id: null };
  const off = featureDisabled(project, 'git');
  if (off) return { denied: off, user: null, project: null, id: null };
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), user: null, project: null, id: null };
  return { denied: null, user, project, id: Number(id), env };
}

// Change the settings of a linked repo. A field that is not sent keeps its value, and an empty
// token or secret clears it. Neither is ever sent back.
export const PATCH = defineHandler(async (c) => {
  const guard = await requireGitRepoTarget(c);
  if (guard.denied) return guard.denied;
  const { env, user, project, id } = guard;

  const existing = await env.DB.prepare('SELECT * FROM github_repos WHERE id = ? AND project_id = ?')
    .bind(id, project.id)
    .first<GithubRepoRow>();
  if (!existing) return error('リポジトリが見つかりません', 404, 'NOT_FOUND');

  const body = await parseBody(apiContext(c).request);
  const textFields = ['display_name', 'default_branch', 'access_token', 'webhook_secret'] as const;
  for (const field of textFields) {
    const value = body[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return error(`${field} は文字列で指定してください`, 400);
    }
  }
  const text = (value: unknown, current: string | null): string =>
    value === undefined ? (current ?? '') : typeof value === 'string' ? value.trim() : '';
  const nextWebhookSecret = text(body.webhook_secret, existing.webhook_secret);
  if (!nextWebhookSecret && !(user.role === 'admin' && env.GITHUB_WEBHOOK_SECRET && existing.space_credentials)) {
    return error('Webhook Secret を空にすることはできません（省略できるのはスペース管理者のスペース共通設定リンクだけです）', 400);
  }
  const [, selRes] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE github_repos SET display_name = ?, default_branch = ?, access_token = ?, webhook_secret = ?, auto_close_issues = ?
         WHERE id = ?`
    ).bind(
      text(body.display_name, existing.display_name) || `${existing.owner}/${existing.repo}`,
      text(body.default_branch, existing.default_branch) || existing.default_branch,
      text(body.access_token, existing.access_token),
      nextWebhookSecret,
      body.auto_close_issues === undefined ? existing.auto_close_issues : body.auto_close_issues ? 1 : 0,
      existing.id
    ),
    env.DB.prepare(
      `SELECT id, project_id, owner, repo, display_name, default_branch, auto_close_issues,
                CASE WHEN access_token != '' THEN 1 ELSE 0 END as has_token,
                CASE WHEN webhook_secret != '' THEN 1 ELSE 0 END as has_webhook_secret,
                created_at
         FROM github_repos WHERE id = ?`
    ).bind(existing.id),
  ]);
  return json({ repo: selRes.results[0] });
});

// Delete repo. Sign-in and the project are checked before the repo id.
export const DELETE = defineHandler(async (c) => {
  const guard = await requireGitRepoTarget(c);
  if (guard.denied) return guard.denied;

  await guard.env.DB.prepare('DELETE FROM github_repos WHERE id = ? AND project_id = ?').bind(guard.id, guard.project.id).run();
  return json({ ok: true });
});
