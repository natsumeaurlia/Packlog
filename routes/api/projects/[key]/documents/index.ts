import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody, nowSql } from '#server/http.ts';
import { upsertSearchIndex } from '#server/jp-search.ts';
import { requireProject } from '#server/projects.ts';
import type { DocumentRow } from '#server/types.ts';

// Hierarchical Documents API
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, project } = await requireProject(c);
  if (denied) return denied;

  const { results } = await env.DB.prepare(
    `SELECT d.*, u.name as updated_by_name
         FROM documents d LEFT JOIN users u ON u.id = d.updated_by
         WHERE d.project_id = ?
         ORDER BY d.id ASC`
  )
    .bind(project.id)
    .all<DocumentRow & { updated_by_name: string | null }>();
  return json({ documents: results });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const parentId = body.parent_id ? Number(body.parent_id) : null;
  if (parentId && !(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ? AND project_id = ?').bind(parentId, project.id).first())) {
    return error('親ドキュメントが見つかりません', 400, 'INVALID_INPUT');
  }
  const title = String(body.title || '').trim() || '無題のドキュメント';
  const now = nowSql();
  const res = await env.DB.prepare(
    `INSERT INTO documents (project_id, parent_id, title, content, icon, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(project.id, parentId, title, String(body.content || ''), String(body.icon || 'file'), user.id, user.id, now, now)
    .run();
  const created = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(res.meta.last_row_id).first<DocumentRow>();
  if (created) {
    await upsertSearchIndex(env.DB, {
      entityType: 'document',
      entityId: created.id,
      projectId: project.id,
      title: created.title,
      body: created.content || '',
      updatedAt: created.updated_at,
    });
  }
  return json({ document: created }, 201);
});
