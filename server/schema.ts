// The tables as db/migrations leaves them, for typed queries. Migrations stay hand-written SQL: a schema under db/
// would make `void deploy` generate and check Drizzle migrations, and stop every existing deployment.
// Drizzle writes a declared DEFAULT itself, so a column whose DEFAULT differs in older databases is declared without
// one (see DEFAULT_DEPENDS_ON_DB_AGE in tests/unit/schema-parity.test.ts).
import { sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const now = sql`(datetime('now'))`;

export const aiPrompts = sqliteTable('ai_prompts', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  title: text().notNull(),
  prompt: text().notNull(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
});

export const savedFilters = sqliteTable('saved_filters', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  project_id: integer(),
  name: text().notNull(),
  query_json: text().notNull().default('{}'),
  created_at: text().notNull().default(now),
});

export const projects = sqliteTable('projects', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_key: text().notNull(),
  name: text().notNull(),
  description: text().default(''),
  icon_color: text().notNull(),
  chart_enabled: integer().notNull().default(1),
  subtasking_enabled: integer().notNull().default(1),
  wiki_enabled: integer().notNull().default(1),
  files_enabled: integer().notNull().default(1),
  git_enabled: integer().notNull().default(1),
  issue_seq: integer().notNull().default(0),
  archived: integer().notNull().default(0),
  created_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  theme: text().notNull(),
});
