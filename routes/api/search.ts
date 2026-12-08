import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json } from '#server/http.ts';
import { buildFtsQuery, containsLikePattern, ensureSearchIndexBackfilled, matchesNormalizedQuery } from '#server/jp-search.ts';
import { visibleInternalSql, visibleProjects } from '#server/projects.ts';
import type { ProjectRow } from '#server/types.ts';

interface WikiHit {
  id: number;
  name: string;
  updated_at: string;
  project_key: string;
  project_name: string;
}

type ProjectHit = Pick<ProjectRow, 'id' | 'project_key' | 'name' | 'description' | 'icon_color'>;

/** The Wiki pages and projects a keyword matches, shown under the issue search results. Issues have `/api/search/issues`. */
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const q = String(url.searchParams.get('q') || '').trim();
  if (!q) return json({ wikis: [], projects: [] });

  await ensureSearchIndexBackfilled(env.DB);
  const ftsQuery = buildFtsQuery(q, { prefix: true });

  const visibleMeta = visibleProjects(user, 'm.project_id');
  const visibleProj = visibleProjects(user, 'p.id');
  const visibleMetaInternal = visibleInternalSql(user, 'm.project_id', 'm.is_internal');
  const visibleWikiInternal = visibleInternalSql(user, 'w.project_id', 'w.is_internal');

  const wikiStmt =
    ftsQuery !== null
      ? env.DB.prepare(
          `SELECT m.entity_id AS id, m.title AS name, m.updated_at, p.project_key, p.name AS project_name
             FROM search_index_fts
             JOIN search_index_meta m ON m.id = search_index_fts.rowid
             JOIN projects p ON p.id = m.project_id
            WHERE search_index_fts MATCH ?
              AND m.entity_type = 'wiki'
              AND p.archived = 0
              AND ${visibleMeta.sql}
              AND ${visibleMetaInternal.sql}
            ORDER BY bm25(search_index_fts, 5.0, 1.0) ASC, m.updated_at DESC
            LIMIT 20`
        ).bind(ftsQuery, ...visibleMeta.params, ...visibleMetaInternal.params)
      : env.DB.prepare(
          `SELECT w.id, w.name, w.updated_at, p.project_key, p.name AS project_name
             FROM wikis w JOIN projects p ON p.id = w.project_id
            WHERE (w.name LIKE ? ESCAPE '\\' OR w.content LIKE ? ESCAPE '\\')
              AND p.archived = 0
              AND ${visibleProj.sql}
              AND ${visibleWikiInternal.sql}
            ORDER BY w.updated_at DESC
            LIMIT 20`
        ).bind(containsLikePattern(q), containsLikePattern(q), ...visibleProj.params, ...visibleWikiInternal.params);

  const projectsStmt = env.DB.prepare(
    `SELECT p.id, p.project_key, p.name, p.description, p.icon_color
       FROM projects p
      WHERE p.archived = 0 AND ${visibleProj.sql}
      ORDER BY p.updated_at DESC
      LIMIT 200`
  ).bind(...visibleProj.params);

  const [wikisRes, projectsRes] = await env.DB.batch([wikiStmt, projectsStmt]);
  const projects = (projectsRes.results as ProjectHit[])
    .filter((p) => matchesNormalizedQuery(q, `${p.project_key} ${p.name}`))
    .slice(0, 10);

  return json({ wikis: wikisRes.results as WikiHit[], projects });
});
