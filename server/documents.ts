// Deleting a document deletes everything below it (ON DELETE CASCADE). The check is part of the DELETE, so nothing
// can move under the document in between. False when something below is someone else's.
export async function deleteAsGuest(db: D1Database, docId: number, userId: number): Promise<boolean> {
  const { meta } = await db
    .prepare(
      `DELETE FROM documents WHERE id = ?1 AND NOT EXISTS (
         WITH RECURSIVE below(id, created_by) AS (SELECT id, created_by FROM documents WHERE parent_id = ?1
           UNION SELECT d.id, d.created_by FROM documents d JOIN below b ON d.parent_id = b.id)
         SELECT 1 FROM below WHERE created_by IS NOT ?2)`
    )
    .bind(docId, userId)
    .run();
  return meta.changes > 0;
}

// A parent must be in the project, and not the document or one below it, which would cut the branch off the tree.
export async function parentProblem(db: D1Database, projectId: number, parentId: number, docId = 0): Promise<string | null> {
  const row = await db
    .prepare(
      `WITH RECURSIVE above(id, parent_id) AS (SELECT id, parent_id FROM documents WHERE id = ?1 AND project_id = ?2
         UNION SELECT d.id, d.parent_id FROM documents d JOIN above a ON d.id = a.parent_id)
       SELECT COUNT(*) AS found, SUM(id = ?3) AS loop FROM above`
    )
    .bind(parentId, projectId, docId)
    .first<{ found: number; loop: number | null }>();
  if (!row?.found) return '親ドキュメントが見つかりません';
  if (row.loop) return 'ドキュメントを自分自身やその配下の下には移動できません';
  return null;
}
