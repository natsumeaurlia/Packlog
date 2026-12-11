import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { requireAttachment, serveAttachment } from '#server/files.ts';
import { error } from '#server/http.ts';
import { linkReads } from '#server/project-share.ts';

// Download attachment. A `Range` header is answered with 206 so video players can seek.
export const GET = defineHandler(async (c) => {
  const { env, request, url } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const user = c.get('currentUser');
  if (att.is_folder || (user?.link && !(await linkReads(env.DB, user, att)))) return error('ファイルが見つかりません', 404);
  return serveAttachment(env, att, request, url.searchParams.get('download') === '1');
});
