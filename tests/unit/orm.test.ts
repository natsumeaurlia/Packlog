import { expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { orm } from '../../server/orm.ts';
import { aiPrompts } from '../../server/schema.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';

test('a failed query throws the database error, without the SQL or the bound values', async () => {
  const db = orm(createMemoryDb().DB);
  const failures = [
    db.insert(aiPrompts).values({ user_id: 999, title: 'secret title', prompt: 'secret prompt' }).returning(),
    db.run(sql`SELECT * FROM missing WHERE name = ${'secret name'}`),
    db.batch([db.insert(aiPrompts).values({ user_id: 999, title: 'secret title', prompt: 'secret prompt' })]),
  ];
  for (const failure of failures) {
    const err = (await failure.catch((e: unknown) => e)) as Error;
    expect(err.message).not.toMatch(/Failed query|secret/);
    expect(err.message).toMatch(/FOREIGN KEY|no such table/);
  }
});
