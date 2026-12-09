import { defineHandler } from 'void';
import { apiContext, digitsParam, rawParam } from '#server/context.ts';
import { isUnlocked, LINK_FILES, openFileShare } from '#server/file-share.ts';
import { serveAttachment } from '#server/files.ts';
import { error } from '#server/http.ts';
import type { AttachmentRow } from '#server/types.ts';

export const GET = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { refused, open } = await openFileShare(env.DB, request, rawParam(c, 'token'));
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return error('パスワードを入力してください', 401, 'PASSWORD_REQUIRED');
  const att = await env.DB.prepare(`SELECT a.* ${LINK_FILES} AND a.id = ?`)
    .bind(open.link.id, open.link.project_id, Number(digitsParam(c, 'id')))
    .first<AttachmentRow>();
  if (!att) return error('ファイルが見つかりません', 404);
  return serveAttachment(env, att, request, url.searchParams.get('download') === '1');
});
