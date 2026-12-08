import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json } from '#server/http.ts';
import { buildFtsQuery, ensureSearchIndexBackfilled, matchesNormalizedQuery, type SearchEntityType } from '#server/jp-search.ts';
import { visibleInternalSql, visibleProjects } from '#server/projects.ts';
import type { ProjectRow } from '#server/types.ts';

interface FtsQuickRow {
  entity_type: SearchEntityType;
  entity_id: number;
  project_id: number;
  entity_key: string;
  title: string;
  snippet_source: string;
  updated_at: string;
  project_key: string;
  project_name: string;
  project_color: string;
  status_name: string | null;
  status_color: string | null;
}

interface QuickIssueHit {
  id: number;
  issue_key: string;
  summary: string;
  snippet: string;
  project_key: string;
  project_name: string;
  project_color: string;
  status_name: string | null;
  status_color: string | null;
  updated_at: string;
}

interface QuickWikiHit {
  id: number;
  name: string;
  snippet: string;
  project_key: string;
  project_name: string;
  project_color: string;
  updated_at: string;
}

interface QuickDocumentHit {
  id: number;
  title: string;
  snippet: string;
  project_key: string;
  project_name: string;
  project_color: string;
  updated_at: string;
}

type QuickProjectHit = Pick<ProjectRow, 'id' | 'project_key' | 'name' | 'description' | 'icon_color'>;

/**
 * Unified FTS5 quick search for the Cmd+K Command Palette.
 * Returns ranked issues, wikis, documents, and visible matching projects in a single batched round-trip.
 */
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const q = String(url.searchParams.get('q') || '').trim();
  if (!q) return json({ issues: [], wikis: [], documents: [], projects: [] });

  const rawLimit = Number(url.searchParams.get('limit') || '20');
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 50) : 20;

  await ensureSearchIndexBackfilled(env.DB);
  const ftsQuery = buildFtsQuery(q, { prefix: true, prefixPhrase: true });

  const visibleMeta = visibleProjects(user, 'm.project_id');
  const visibleMetaInternal = visibleInternalSql(user, 'm.project_id', 'm.is_internal');
  const visibleProj = visibleProjects(user, 'p.id');

  const projectsStmt = env.DB.prepare(
    `SELECT p.id, p.project_key, p.name, p.description, p.icon_color
       FROM projects p
      WHERE p.archived = 0 AND ${visibleProj.sql}
      ORDER BY p.updated_at DESC
      LIMIT 200`
  ).bind(...visibleProj.params);

  let ftsRows: FtsQuickRow[] = [];
  let allVisibleProjects: QuickProjectHit[] = [];

  if (ftsQuery !== null) {
    const ftsStmt = env.DB.prepare(
      `SELECT
         m.entity_type,
         m.entity_id,
         m.project_id,
         m.entity_key,
         m.title,
         m.snippet_source,
         m.updated_at,
         p.project_key,
         p.name AS project_name,
         p.icon_color AS project_color,
         st.name AS status_name,
         st.color AS status_color
       FROM search_index_fts
       JOIN search_index_meta m ON m.id = search_index_fts.rowid
       JOIN projects p ON p.id = m.project_id
       LEFT JOIN issues i ON m.entity_type = 'issue' AND i.id = m.entity_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE search_index_fts MATCH ?
         AND p.archived = 0
         AND ${visibleMeta.sql}
         AND ${visibleMetaInternal.sql}
       ORDER BY bm25(search_index_fts, 5.0, 1.0) ASC, m.updated_at DESC
       LIMIT ?`
    ).bind(ftsQuery, ...visibleMeta.params, ...visibleMetaInternal.params, limit);

    const [ftsRes, projRes] = await env.DB.batch([ftsStmt, projectsStmt]);
    ftsRows = ftsRes.results as FtsQuickRow[];
    allVisibleProjects = projRes.results as QuickProjectHit[];
  } else {
    const projRes = await projectsStmt.all<QuickProjectHit>();
    allVisibleProjects = projRes.results;
  }

  const issues: QuickIssueHit[] = [];
  const wikis: QuickWikiHit[] = [];
  const documents: QuickDocumentHit[] = [];

  for (const row of ftsRows) {
    if (row.entity_type === 'issue') {
      issues.push({
        id: row.entity_id,
        issue_key: row.entity_key,
        summary: row.title,
        snippet: row.snippet_source,
        project_key: row.project_key,
        project_name: row.project_name,
        project_color: row.project_color,
        status_name: row.status_name,
        status_color: row.status_color,
        updated_at: row.updated_at,
      });
    } else if (row.entity_type === 'wiki') {
      wikis.push({
        id: row.entity_id,
        name: row.title,
        snippet: row.snippet_source,
        project_key: row.project_key,
        project_name: row.project_name,
        project_color: row.project_color,
        updated_at: row.updated_at,
      });
    } else {
      documents.push({
        id: row.entity_id,
        title: row.title,
        snippet: row.snippet_source,
        project_key: row.project_key,
        project_name: row.project_name,
        project_color: row.project_color,
        updated_at: row.updated_at,
      });
    }
  }

  const projectCap = Math.min(limit, 10);
  const projects = allVisibleProjects
    .filter((p) => matchesNormalizedQuery(q, `${p.project_key} ${p.name} ${p.description || ''}`))
    .slice(0, projectCap);

  return json({ issues, wikis, documents, projects });
});
