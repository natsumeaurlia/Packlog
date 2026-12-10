import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as categoryRoute from '../../routes/api/projects/[key]/categories/[id].ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as categoryOrderRoute from '../../routes/api/projects/[key]/categories/order.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as issueTypesRoute from '../../routes/api/projects/[key]/issue-types/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as statusRoute from '../../routes/api/projects/[key]/statuses/[id].ts';
import * as statusesRoute from '../../routes/api/projects/[key]/statuses/index.ts';
import * as statusOrderRoute from '../../routes/api/projects/[key]/statuses/order.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env,
    {
      '/api/projects/:key': projectRoute,
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/export/json': exportRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/projects/:key/statuses': statusesRoute,
      '/api/projects/:key/statuses/order': statusOrderRoute,
      '/api/projects/:key/statuses/:id': statusRoute,
      '/api/projects/:key/categories': categoriesRoute,
      '/api/projects/:key/categories/order': categoryOrderRoute,
      '/api/projects/:key/categories/:id': categoryRoute,
      '/api/projects/:key/issue-types': issueTypesRoute,
    },
    { origin: 'https://tasklog.example.net' }
  );
  const call = (method: string, path: string, body?: unknown, handle = 'admin') =>
    app.request(path, { method, headers: { 'X-API-Key': seededApiKey(sqlite, handle) }, ...(body === undefined ? {} : { body }) });
  const list = (table: 'statuses' | 'categories', key = 'TASK') => {
    const sql = `SELECT x.id, x.name FROM ${table} x JOIN projects p ON p.id = x.project_id WHERE p.project_key = ? ORDER BY x.display_order, x.id`;
    return sqlite.prepare(sql).all(key) as { id: number; name: string }[];
  };
  const ids = (table: 'statuses' | 'categories', key = 'TASK') => list(table, key).map((r) => r.id);
  const idOf = (table: 'statuses' | 'categories', name: string, key = 'TASK') => list(table, key).find((r) => r.name === name)!.id;
  return { call, ids, idOf };
}

describe('project status and category editing', () => {
  it('lets project admins edit statuses and hide them on board while rejecting invalid or member requests', async () => {
    const { call, idOf } = await workspace();
    const id = idOf('statuses', '処理中');

    const res = await call('PATCH', `/api/projects/TASK/statuses/${id}`, {
      name: '作業中',
      color: '#00836B',
      is_closed: false,
      hidden_on_board: true,
    });
    assert.deepEqual(
      [res.status, res.data.status.name, res.data.status.color, res.data.status.is_closed, res.data.status.hidden_on_board],
      [200, '作業中', '#00836B', 0, 1]
    );
    const renamed = await call('PATCH', `/api/projects/TASK/statuses/${id}`, { name: '対応中' });
    assert.deepEqual([renamed.data.status.color, renamed.data.status.hidden_on_board], ['#00836B', 1]);
    const created = await call('POST', '/api/projects/TASK/statuses', {
      name: 'アーカイブ',
      color: '#9E9E9E',
      is_closed: true,
      hidden_on_board: true,
    });
    assert.deepEqual([created.status, created.data.status.hidden_on_board], [201, 1]);

    for (const bad of [{ name: ' ' }, { color: 'red' }, { color: '' }, {}]) {
      assert.equal((await call('PATCH', `/api/projects/TASK/statuses/${id}`, bad)).status, 400);
    }
    assert.equal((await call('PATCH', `/api/projects/TASK/statuses/${idOf('statuses', '処理中', 'WEB')}`, { name: 'x' })).status, 404);
    assert.equal((await call('PATCH', `/api/projects/TASK/statuses/${id}`, { name: 'x' }, 'suzuki')).status, 403);
  });

  it('supports optional category colours, admin-only edits, and category_color on issues', async () => {
    const { call, idOf } = await workspace();
    const plain = await call('POST', '/api/projects/TASK/categories', { name: '運用' }, 'suzuki');
    const colored = await call('POST', '/api/projects/TASK/categories', { name: '設計', color: '#3E63DD' }, 'suzuki');
    assert.deepEqual([plain.status, plain.data.category.color, colored.status, colored.data.category.color], [201, '', 201, '#3E63DD']);
    assert.equal((await call('POST', '/api/projects/TASK/statuses', { name: '保留', color: ' ' })).status, 400);
    assert.equal((await call('POST', '/api/projects/TASK/issue-types', { name: '調査', color: 'red' })).status, 400);

    const catPath = `/api/projects/TASK/categories/${idOf('categories', 'フロントエンド')}`;
    assert.equal((await call('PATCH', catPath, { color: '#E5484D' }, 'suzuki')).status, 403);
    assert.equal((await call('PATCH', catPath, { color: '#E5484D' })).data.category.color, '#E5484D');
    const issues = await call('GET', '/api/projects/TASK/issues');
    assert.equal(
      issues.data.issues.find((i: { category_name: string }) => i.category_name === 'フロントエンド')?.category_color,
      '#E5484D'
    );
    assert.equal((await call('PATCH', catPath, { color: '', name: 'UI' })).data.category.color, '');
  });

  it('reorders atomically for project admins and returns 409 on incomplete or cross-project lists', async () => {
    const { call, ids } = await workspace();
    const reversed = ids('statuses').reverse();
    assert.equal((await call('PUT', '/api/projects/TASK/statuses/order', { ids: reversed }, 'sato')).status, 403);
    assert.equal((await call('PUT', '/api/projects/TASK/statuses/order', { ids: reversed })).status, 200);
    assert.deepEqual(ids('statuses'), reversed);

    for (const mismatch of [reversed.slice(1), [...reversed.slice(1), ids('statuses', 'WEB')[0]]]) {
      const conflict = await call('PUT', '/api/projects/TASK/statuses/order', { ids: mismatch });
      assert.deepEqual([conflict.status, conflict.data.error?.code], [409, 'CONFLICT']);
    }
    for (const bad of [[reversed[0], reversed[0]], [], ['1']]) {
      assert.equal((await call('PUT', '/api/projects/TASK/statuses/order', { ids: bad })).status, 400);
    }
    assert.deepEqual(ids('statuses'), reversed);

    const taskCats = ids('categories').reverse();
    assert.equal((await call('PUT', '/api/projects/TASK/categories/order', { ids: taskCats }, 'sato')).status, 403);
    assert.equal((await call('PUT', '/api/projects/TASK/categories/order', { ids: taskCats })).status, 200);

    for (const name of ['ゆ', 'あ', 'さ']) await call('POST', '/api/projects/MKT/categories', { name });
    const mkt = (await call('GET', '/api/projects/MKT')).data.categories as { id: number; name: string }[];
    assert.deepEqual(
      mkt.map((c) => c.name),
      ['あ', 'さ', 'ゆ']
    );
    await call('PUT', '/api/projects/MKT/categories/order', { ids: [mkt[2].id, mkt[0].id, mkt[1].id] });
    await call('POST', '/api/projects/MKT/categories', { name: 'か' });
    const mktAfter = (await call('GET', '/api/projects/MKT')).data.categories as { name: string }[];
    assert.deepEqual(
      mktAfter.map((c) => c.name),
      ['ゆ', 'あ', 'さ', 'か']
    );
  });

  it('round-trips hidden_on_board and category colour and order in JSON export/import', async () => {
    const { call, ids, idOf } = await workspace();
    await call('PATCH', `/api/projects/TASK/statuses/${idOf('statuses', '完了')}`, { hidden_on_board: true });
    await call('PATCH', `/api/projects/TASK/categories/${idOf('categories', 'Workers API')}`, { color: '#00836B' });
    await call('PUT', '/api/projects/TASK/categories/order', { ids: ids('categories').reverse() });

    const exported = await call('GET', '/api/projects/TASK/export/json');
    const imported = await call('POST', '/api/migration/json/import', exported.data);
    assert.equal(imported.status, 201);
    const copy = await call('GET', `/api/projects/${imported.data.project.project_key}`);
    assert.equal(copy.data.statuses.find((s: { name: string }) => s.name === '完了')?.hidden_on_board, 1);
    const pick = (list: { name: string; color: string; display_order: number }[]) => list.map((c) => [c.name, c.color, c.display_order]);
    assert.deepEqual(pick(copy.data.categories), pick(exported.data.categories));
  });
});
