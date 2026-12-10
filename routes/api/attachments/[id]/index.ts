import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { deleteStorageKeys, joinFolder, normalizeFolder, requireAttachment } from '#server/files.ts';
import { json, error, parseBody } from '#server/http.ts';
import type { AttachmentRow } from '#server/types.ts';

/** SQL for the shared files of a project inside folder `path`, at any depth; bind the project id, `path` and `path + '/'` twice. */
const IN_FOLDER = `project_id = ? AND is_shared_file = 1 AND (folder_path = ? OR substr(folder_path, 1, length(?)) = ?)`;

// Update / Rename / Move attachment; a folder takes its contents along.
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const body = await parseBody(request);
  if (body.filename !== undefined && typeof body.filename !== 'string') {
    return error('ファイル名は文字列で指定してください', 400);
  }
  if (body.folder_path !== undefined && body.folder_path !== null && typeof body.folder_path !== 'string') {
    return error('フォルダパスは文字列で指定してください', 400);
  }
  const nextName = body.filename !== undefined ? body.filename.trim().replace(/[\\/]/g, '') || att.filename : att.filename;
  const nextFolder = body.folder_path !== undefined ? normalizeFolder(body.folder_path) : normalizeFolder(att.folder_path);

  if (att.is_folder) {
    const oldPath = joinFolder(att.folder_path, att.filename);
    const newPath = joinFolder(nextFolder, nextName);
    if (nextFolder === oldPath || nextFolder.startsWith(`${oldPath}/`)) return error('フォルダを自分自身の中には移動できません', 400);
    if (newPath !== oldPath) {
      const taken = await env.DB.prepare(
        'SELECT 1 FROM attachments WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 1 AND folder_path = ? AND filename = ? AND id != ?'
      )
        .bind(att.project_id, nextFolder, nextName, att.id)
        .first();
      if (taken) return error('同じ名前のフォルダが既にあります', 409);
      await env.DB.prepare(`UPDATE attachments SET folder_path = ? || substr(folder_path, length(?) + 1) WHERE ${IN_FOLDER}`)
        .bind(newPath, oldPath, att.project_id, oldPath, `${oldPath}/`, `${oldPath}/`)
        .run();
    }
  }
  await env.DB.prepare('UPDATE attachments SET filename = ?, folder_path = ? WHERE id = ?').bind(nextName, nextFolder, att.id).run();
  const updated = await env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(att.id).first<AttachmentRow>();
  return json({ attachment: updated });
});

// Delete attachment; a folder goes with everything in it.
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const removed = [att];
  const folderPath = att.is_folder ? joinFolder(att.folder_path, att.filename) : null;
  if (folderPath) {
    const { results } = await env.DB.prepare(`SELECT * FROM attachments WHERE ${IN_FOLDER}`)
      .bind(att.project_id, folderPath, `${folderPath}/`, `${folderPath}/`)
      .all<AttachmentRow>();
    removed.push(...results);
  }
  await deleteStorageKeys(
    env,
    removed.map((a) => a.r2_key).filter((key): key is string => !!key)
  );
  if (folderPath) {
    await env.DB.prepare(`DELETE FROM attachments WHERE ${IN_FOLDER}`)
      .bind(att.project_id, folderPath, `${folderPath}/`, `${folderPath}/`)
      .run();
  }
  await env.DB.prepare('DELETE FROM attachments WHERE id = ?').bind(att.id).run();
  return json({ ok: true, deleted: removed.length });
});
