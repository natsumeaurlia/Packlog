import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { conflict, error, json, nextUpdatedAt, parseBody } from '#server/http.ts';
import { pruneProjectDocumentSearchIndex, upsertSearchIndex } from '#server/jp-search.ts';
import { isGuestRole, projectFallback, requireProject } from '#server/projects.ts';
import type { DocumentRow } from '#server/types.ts';

// One document with its content. Sign-in and the project are checked before the document id.
export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);

  const document = await apiContext(c)
    .env.DB.prepare('SELECT * FROM documents WHERE id = ? AND project_id = ?')
    .bind(Number(id), project.id)
    .first<DocumentRow>();
  if (!document) return error('ドキュメントが見つかりません', 404, 'NOT_FOUND');
  return json({ document });
});

async function loadDocumentConflictSnapshot(db: D1Database, docId: number, fallback: DocumentRow) {
  const row = await db
    .prepare(
      `SELECT d.*, u.name as updated_by_name
       FROM documents d LEFT JOIN users u ON u.id = d.updated_by
       WHERE d.id = ?`
    )
    .bind(docId)
    .first<DocumentRow & { updated_by_name: string | null }>();
  return row ?? { ...fallback, updated_by_name: null };
}

// Id 0 is not a document: PATCH and DELETE answer it with the generic API 404.
export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { request, env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;
  const docId = Number(id);
  if (!docId) return apiNotFound(c);

  const body = await parseBody(request);
  const existing = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND project_id = ?')
    .bind(docId, project.id)
    .first<DocumentRow>();
  if (!existing) return error('ドキュメントが見つかりません', 404);
  const parentId = body.parent_id ? Number(body.parent_id) : null;
  if (parentId && !(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ? AND project_id = ?').bind(parentId, project.id).first())) {
    return error('親ドキュメントが見つかりません', 400, 'INVALID_INPUT');
  }
  const expectedUpdatedAt =
    typeof body.expected_updated_at === 'string' && body.expected_updated_at.length > 0 ? body.expected_updated_at : null;
  if (expectedUpdatedAt !== null && existing.updated_at !== expectedUpdatedAt) {
    return conflict(await loadDocumentConflictSnapshot(env.DB, docId, existing));
  }

  const now = nextUpdatedAt(existing.updated_at);
  const whereClause = expectedUpdatedAt !== null ? 'WHERE id = ? AND updated_at = ?' : 'WHERE id = ?';
  const binds: unknown[] = [
    body.title !== undefined ? String(body.title).trim() || existing.title : existing.title,
    body.content !== undefined ? String(body.content) : existing.content,
    body.icon !== undefined ? String(body.icon) : existing.icon,
    body.parent_id !== undefined ? parentId : existing.parent_id,
    user.id,
    now,
    docId,
  ];
  if (expectedUpdatedAt !== null) binds.push(expectedUpdatedAt);

  const updated = await env.DB.prepare(
    `UPDATE documents SET title = ?, content = ?, icon = ?, parent_id = ?, updated_by = ?, updated_at = ? ${whereClause} RETURNING *`
  )
    .bind(...binds)
    .first<DocumentRow>();
  if (!updated) {
    return conflict(await loadDocumentConflictSnapshot(env.DB, docId, existing));
  }
  await upsertSearchIndex(env.DB, {
    entityType: 'document',
    entityId: updated.id,
    projectId: project.id,
    title: updated.title,
    body: updated.content || '',
    updatedAt: updated.updated_at,
  });
  return json({ document: updated });
});

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { env } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const docId = Number(id);
  if (!docId) return apiNotFound(c);

  const existing = await env.DB.prepare('SELECT 1 FROM documents WHERE id = ? AND project_id = ?').bind(docId, project.id).first();
  if (!existing) return error('ドキュメントが見つかりません', 404);
  // Child pages go with their parent (ON DELETE CASCADE), so a guest may delete only when every page below is its own.
  // The check is part of the DELETE, so a page moved below in the meantime cannot slip through.
  const guest = isGuestRole(user, role);
  const onlyOwnPages = `AND NOT EXISTS (
    WITH RECURSIVE tree(id) AS (SELECT ? UNION SELECT d.id FROM documents d JOIN tree t ON d.parent_id = t.id)
    SELECT 1 FROM documents WHERE id IN (SELECT id FROM tree) AND created_by IS NOT ?)`;
  const { meta } = await env.DB.prepare(`DELETE FROM documents WHERE id = ? AND project_id = ? ${guest ? onlyOwnPages : ''}`)
    .bind(docId, project.id, ...(guest ? [docId, user.id] : []))
    .run();
  if (guest && !meta.changes) return error('ゲストは他のメンバーが作成したドキュメントを削除できません', 403);

  await pruneProjectDocumentSearchIndex(env.DB, project.id);
  return json({ ok: true });
});
