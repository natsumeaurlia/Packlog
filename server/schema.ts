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
