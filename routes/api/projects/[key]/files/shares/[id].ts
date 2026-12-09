import { defineHandler } from 'void';
import { apiContext, digitsParam } from '#server/context.ts';
import { shareManagersOnly } from '#server/file-share.ts';
import { error, json } from '#server/http.ts';
import { requireProject } from '#server/projects.ts';

export const DELETE = defineHandler(async (c) => {
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  const res = await apiContext(c)
    .env.DB.prepare('DELETE FROM file_share_links WHERE id = ? AND project_id = ?')
    .bind(Number(digitsParam(c, 'id')), project.id)
    .run();
  return res.meta.changes ? json({ ok: true }) : error('共有リンクが見つかりません', 404);
});
