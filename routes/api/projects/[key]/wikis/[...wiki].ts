import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, apiNotFound, rawParam } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { claimInlineAttachments, deleteStoredFiles } from '#server/files.ts';
import { conflict, error, json, nextUpdatedAt, nowSql, parseBody, safeJsonParse } from '#server/http.ts';
import { deleteSearchIndex, upsertSearchIndex } from '#server/jp-search.ts';
import { featureDisabled, isGuestRole, parseBoolFlag, requireProject } from '#server/projects.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';
import type { AttachmentRow, AuthUser, ProjectRow, UserRole, UserRow, WikiRevisionRow, WikiRow } from '#server/types.ts';

type WikiGuard =
  | { denied: Response; user: null; project: null; role: null; wiki: null }
  | { denied: null; user: AuthUser; project: ProjectRow; role: UserRole; wiki: WikiRow };

/** The checks every request for one wiki page passes first: sign-in, the project, then the page by id or name. */
async function requireWiki(c: CloudContext): Promise<WikiGuard> {
  const { env } = apiContext(c);
  const guard = await requireProject(c);
  if (guard.denied) return { ...guard, wiki: null };
  const off = featureDisabled(guard.project, 'wiki');
  if (off) return { denied: off, user: null, project: null, role: null, wiki: null };

  let wikiParam: string;
  try {
    wikiParam = decodeURIComponent(rawParam(c, 'wiki'));
  } catch {
    return { denied: error('Wikiページが見つかりません', 404), user: null, project: null, role: null, wiki: null };
  }
  // A page is named first; a number that names no page is taken as a page id.
  const byName = await env.DB.prepare('SELECT * FROM wikis WHERE project_id = ? AND name = ?')
    .bind(guard.project.id, wikiParam)
    .first<WikiRow>();
  const wiki =
    byName ??
    (/^\d+$/.test(wikiParam)
      ? await env.DB.prepare('SELECT * FROM wikis WHERE project_id = ? AND id = ?')
          .bind(guard.project.id, Number(wikiParam))
          .first<WikiRow>()
      : null);
  if (!wiki || (wiki.is_internal === 1 && isGuestRole(guard.user, guard.role))) {
    return { denied: error('Wikiページが見つかりません', 404), user: null, project: null, role: null, wiki: null };
  }
  return { ...guard, wiki };
}

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project, role, wiki } = await requireWiki(c);
  if (denied) return denied;
  const guest = Number(isGuestRole(user, role));

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `SELECT r.*, u.name as updated_by_name
         FROM wiki_revisions r LEFT JOIN users u ON u.id = r.updated_by
         WHERE r.wiki_id = ?1 AND (?2 = 0 OR r.version NOT IN (SELECT COALESCE(json_extract(content_json, '$.version'), 1) FROM activities
           WHERE project_id = ?3 AND wiki_id = ?1 AND type IN (5, 6) AND CASE WHEN json_valid(content_json) THEN json_extract(content_json, '$.is_internal') END = 1))
         ORDER BY r.version DESC LIMIT 30`
    ).bind(wiki.id, guest, project.id),
    env.DB.prepare(
      'SELECT * FROM attachments WHERE wiki_id = ?1 AND (?2 = 0 OR is_internal = 0 OR uploaded_by = ?3) ORDER BY created_at DESC'
    ).bind(wiki.id, guest, user.id),
    env.DB.prepare("SELECT COUNT(*) as c FROM stars WHERE target_type = 'wiki' AND target_id = ?").bind(wiki.id),
  ];
  if (wiki.created_by) stmts.push(env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(wiki.created_by));
  if (wiki.updated_by) stmts.push(env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(wiki.updated_by));
  if (!user.link) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO recently_viewed (user_id, target_type, target_id, viewed_at)
         VALUES (?, 'wiki', ?, ?)
         ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET viewed_at = excluded.viewed_at`
      ).bind(user.id, wiki.id, nowSql())
    );
  }
  const batchRes = await env.DB.batch(stmts);
  const revs = batchRes[0].results as (WikiRevisionRow & { updated_by_name: string | null })[];
  const attachments = batchRes[1].results as AttachmentRow[];
  const starRow = batchRes[2].results[0] as { c: number } | undefined;
  let idx = 3;
  const creator = wiki.created_by ? (batchRes[idx++].results[0] as Pick<UserRow, 'name'> | undefined) : null;
  const updater = wiki.updated_by ? (batchRes[idx].results[0] as Pick<UserRow, 'name'> | undefined) : null;
  return json({
    wiki: {
      ...wiki,
      tags: safeJsonParse(wiki.tags_json, []),
      star_count: starRow?.c || 0,
      created_by_name: creator?.name || '',
      updated_by_name: updater?.name || '',
    },
    // A version saved without its internal flag (an older install, a save cut short) reads as public, so a link gets no history.
    revisions: user.link ? [] : revs,
    attachments,
  });
});

async function loadWikiConflictSnapshot(db: D1Database, wikiId: number, fallback: WikiRow) {
  const row = await db
    .prepare(
      `SELECT w.*, u.name as updated_by_name
       FROM wikis w LEFT JOIN users u ON u.id = w.updated_by
       WHERE w.id = ?`
    )
    .bind(wikiId)
    .first<WikiRow & { updated_by_name: string | null }>();
  const base = row ?? { ...fallback, updated_by_name: null };
  return {
    ...base,
    tags: safeJsonParse(base.tags_json, []),
  };
}

export const PATCH = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project, role, wiki } = await requireWiki(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const nextIsInternal = body.is_internal !== undefined ? (parseBoolFlag(body.is_internal) ? 1 : 0) : wiki.is_internal;
  if (nextIsInternal === 1 && isGuestRole(user, role)) {
    return error('ゲストユーザーは社内限定Wikiを設定できません', 403, 'FORBIDDEN');
  }
  const hasExpectedVersion = body.expected_version !== undefined && body.expected_version !== null && body.expected_version !== '';
  const expectedVersion = hasExpectedVersion ? Number(body.expected_version) : null;
  const expectedUpdatedAt =
    typeof body.expected_updated_at === 'string' && body.expected_updated_at.length > 0 ? body.expected_updated_at : null;
  const versionMismatch = expectedVersion !== null && (!Number.isFinite(expectedVersion) || expectedVersion !== wiki.version);
  const updatedAtMismatch = expectedUpdatedAt !== null && wiki.updated_at !== expectedUpdatedAt;
  if (versionMismatch || updatedAtMismatch) {
    return conflict(await loadWikiConflictSnapshot(env.DB, wiki.id, wiki));
  }
  const nextName = body.name !== undefined ? String(body.name).trim() || wiki.name : wiki.name;
  if (nextName !== wiki.name) {
    const dup = await env.DB.prepare('SELECT 1 FROM wikis WHERE project_id = ? AND name = ? AND id != ?')
      .bind(project.id, nextName, wiki.id)
      .first();
    if (dup) return error('同じ名前のWikiページが既にあります', 409);
  }
  const nextContent = body.content !== undefined ? String(body.content) : wiki.content;
  const nextTags: string[] =
    body.tags !== undefined
      ? Array.isArray(body.tags)
        ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
        : String(body.tags || '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
      : safeJsonParse(wiki.tags_json, []);
  const nextVersion = (wiki.version || 1) + 1;
  const now = nextUpdatedAt(wiki.updated_at);

  const conditions = ['id = ?'];
  const updateBinds: unknown[] = [nextName, nextContent, JSON.stringify(nextTags), nextVersion, nextIsInternal, user.id, now, wiki.id];
  if (expectedVersion !== null) {
    conditions.push('version = ?');
    updateBinds.push(expectedVersion);
  }
  if (expectedUpdatedAt !== null) {
    conditions.push('updated_at = ?');
    updateBinds.push(expectedUpdatedAt);
  }

  const updated = await env.DB.prepare(
    `UPDATE wikis SET name = ?, content = ?, tags_json = ?, version = ?, is_internal = ?, updated_by = ?, updated_at = ? WHERE ${conditions.join(' AND ')} RETURNING *`
  )
    .bind(...updateBinds)
    .first<WikiRow>();
  if (!updated) {
    return conflict(await loadWikiConflictSnapshot(env.DB, wiki.id, wiki));
  }

  await env.DB.prepare('INSERT INTO wiki_revisions (wiki_id, version, name, content, updated_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(wiki.id, nextVersion, nextName, nextContent, user.id, now)
    .run();
  if (body.content !== undefined) {
    await claimInlineAttachments(env.DB, { projectId: project.id, userId: user.id, text: String(body.content), wikiId: wiki.id });
  }

  await recordActivity(env.DB, {
    projectId: project.id,
    type: 6,
    wikiId: wiki.id,
    content: nextIsInternal === 1 ? { name: nextName, version: nextVersion, is_internal: 1 } : { name: nextName, version: nextVersion },
    userId: user.id,
  });
  if (nextIsInternal === 0) {
    dispatchProjectWebhooks(env, ctx, {
      projectId: project.id,
      event: 'wiki.updated',
      actor: user,
      payload: { wiki_id: wiki.id, wiki_name: nextName, version: nextVersion },
    });
  }

  await upsertSearchIndex(env.DB, {
    entityType: 'wiki',
    entityId: wiki.id,
    projectId: project.id,
    entityKey: nextName,
    title: nextName,
    body: nextContent ?? '',
    updatedAt: now,
    isInternal: updated.is_internal ? 1 : 0,
  });
  return json({ wiki: { ...updated, tags: nextTags } });
});

export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, wiki } = await requireWiki(c);
  if (denied) return denied;

  await deleteStoredFiles(env, 'wiki_id = ?', [wiki.id]);
  await deleteSearchIndex(env.DB, 'wiki', wiki.id);
  await env.DB.prepare('DELETE FROM wikis WHERE id = ?').bind(wiki.id).run();
  return json({ ok: true });
});

// Other methods answer the wiki 404 for a missing page and the generic API 404 for an existing one.
const otherMethod = defineHandler(async (c) => {
  const { denied } = await requireWiki(c);
  if (denied) return denied;
  return apiNotFound(c);
});

export const POST = otherMethod;
export const PUT = otherMethod;
