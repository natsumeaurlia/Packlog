import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { type SqliteHandle, sqliteAsD1 } from '../../scripts/lib/sqlite-d1.ts';

// `void db seed` hands the wrapper a better-sqlite3 handle; tests use node:sqlite.
const BetterSqlite3 = createRequire(import.meta.url)('better-sqlite3') as new (path: string) => SqliteHandle & { exec(sql: string): void };

describe.each([
  ['node:sqlite', () => new DatabaseSync(':memory:')],
  ['better-sqlite3', () => new BetterSqlite3(':memory:')],
])('raw() over %s', (_, open) => {
  test('keeps same-named columns of a JOIN apart', async () => {
    const sqlite = open();
    sqlite.exec(
      "CREATE TABLE a (id INTEGER, name TEXT); CREATE TABLE b (id INTEGER, name TEXT); INSERT INTO a VALUES (1, 'x'); INSERT INTO b VALUES (2, 'y');"
    );
    expect(await sqliteAsD1(sqlite).prepare('SELECT a.id, a.name, b.id, b.name FROM a, b').raw()).toEqual([[1, 'x', 2, 'y']]);
  });

  test('runs a statement that returns no rows', async () => {
    const sqlite = open();
    sqlite.exec('CREATE TABLE a (id INTEGER); INSERT INTO a VALUES (1);');
    expect(await sqliteAsD1(sqlite).prepare('DELETE FROM a').raw()).toEqual([]);
    expect(sqlite.prepare('SELECT count(*) AS n FROM a').get()).toEqual({ n: 0 });
  });
});

test('transaction statements are refused, as D1 refuses them', () => {
  expect(() => sqliteAsD1(new DatabaseSync(':memory:')).prepare('BEGIN')).toThrow('D1_ERROR');
});
