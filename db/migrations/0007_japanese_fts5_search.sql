-- Japanese full-text search index (Cloudflare D1 FTS5 + metadata table)

CREATE TABLE IF NOT EXISTS search_index_meta (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('issue', 'wiki', 'document')),
  entity_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  snippet_source TEXT NOT NULL DEFAULT '',
  is_internal INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_search_index_meta_project_type ON search_index_meta(project_id, entity_type);
CREATE INDEX IF NOT EXISTS idx_search_index_meta_type_updated ON search_index_meta(entity_type, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS search_index_fts USING fts5(
  title_tokens,
  body_tokens,
  tokenize='unicode61'
);
