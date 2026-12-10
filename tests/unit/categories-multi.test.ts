import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as ballRoute from '../../routes/api/issues/[key]/ball.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as categoryRoute from '../../routes/api/projects/[key]/categories/[id].ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as recurringRunRoute from '../../routes/api/projects/[key]/recurring-issues/[id]/run.ts';
import * as recurringListRoute from '../../routes/api/projects/[key]/recurring-issues/index.ts';
import * as searchIssuesRoute from '../../routes/api/search/issues.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

type Row = Record<string, unknown>;
const ORIGIN = 'https://tasklog.example.net';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/gantt': ganttRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/ball': ballRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/projects/:key/categories': categoriesRoute,
      '/api/projects/:key/categories/:id': categoryRoute,
      '/api/projects/:key/export/json': exportRoute,
      '/api/projects/:key/home': homeRoute,
      '/api/projects/:key/import/csv': csvImportRoute,
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/recurring-issues': recurringListRoute,
      '/api/projects/:key/recurring-issues/:id/run': recurringRunRoute,
      '/api/search/issues': searchIssuesRoute,
    },
    { origin: ORIGIN }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
    app.request(path, { method, headers: admin, body });
  const addCategory = async (name: string) => {
    const res = await call('POST', '/api/projects/TASK/categories', { name });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.category.id as number;
  };
  return { sqlite, call, addCategory };
}

describe('multiple categories per issue', () => {
  it('supports multi-category create/update, validation, change logs, and single category_id compatibility', async () => {
    const { sqlite, call, addCategory } = await workspace();
    const [design, review, ops] = [await addCategory('設計'), await addCategory('レビュー'), await addCategory('運用')];

    const created = await call('POST', '/api/projects/TASK/issues', {
      summary: '複数カテゴリー',
      category_id: design,
      category_ids: [review, design, review],
    });
    assert.equal(created.status, 201);
    const issue = created.data.issue;
    assert.equal(issue.category_id, review);
    assert.deepEqual(issue.category_ids, [review, design]);
    assert.deepEqual(issue.categories, [
      { id: review, name: 'レビュー' },
      { id: design, name: '設計' },
    ]);

    const key = issue.issue_key as string;
    assert.equal((await call('PATCH', `/api/issues/${key}`, { category_ids: [review, design] })).data.commentId, null);

    const reordered = await call('PATCH', `/api/issues/${key}`, { category_ids: [ops, review] });
    assert.equal(reordered.data.issue.category_id, ops);
    assert.deepEqual(reordered.data.issue.category_ids, [ops, review]);
    assert.deepEqual(reordered.data.changeLog[0], {
      field: 'category_id',
      label: 'カテゴリー',
      old: 'レビュー、設計',
      new: '運用、レビュー',
    });

    const ballPassed = await call('PATCH', `/api/issues/${key}/ball`, { ball_holder_id: created.data.issue.created_by });
    assert.equal(ballPassed.status, 200);
    assert.ok(ballPassed.data.issue.updated_at > reordered.data.issue.updated_at);
    assert.deepEqual(ballPassed.data.issue.category_ids, [ops, review]);

    const stale = await call('PATCH', `/api/issues/${key}`, { category_ids: [], expected_updated_at: issue.updated_at });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.data.current.category_ids, [ops, review]);

    const staleCommentSameCats = await call('PATCH', `/api/issues/${key}`, {
      category_ids: [ops, review],
      comment: '遅れたコメント',
      expected_updated_at: reordered.data.issue.updated_at,
    });
    assert.equal(staleCommentSameCats.status, 409);

    const cleared = await call('PATCH', `/api/issues/${key}`, { category_ids: [] });
    assert.deepEqual([cleared.data.issue.category_id, cleared.data.issue.category_ids], [null, []]);

    const single = await call('POST', '/api/projects/TASK/issues', { summary: '単一', category_id: design });
    assert.deepEqual(single.data.issue.category_ids, [design]);
    await call('PATCH', `/api/issues/${single.data.issue.issue_key}`, { category_id: '' });
    assert.deepEqual((await call('GET', `/api/issues/${single.data.issue.issue_key}`)).data.issue.category_ids, []);

    const foreign = sqlite
      .prepare("SELECT c.id FROM categories c JOIN projects p ON p.id = c.project_id WHERE p.project_key <> 'TASK' LIMIT 1")
      .get() as { id: number } | undefined;
    for (const bad of [{ category_ids: 'bad' }, { category_ids: [0] }, { category_ids: [design, foreign?.id ?? 999999] }]) {
      assert.equal((await call('POST', '/api/projects/TASK/issues', { summary: 'x', ...bad })).status, 400);
    }
  });

  it('promotes the next category when the primary category is deleted', async () => {
    const { call, addCategory } = await workspace();
    const [a, b, c] = [await addCategory('A主分類'), await addCategory('B副分類'), await addCategory('C副分類')];
    const both = await call('POST', '/api/projects/TASK/issues', { summary: '両方', category_ids: [a, b, c] });
    const onlyA = await call('POST', '/api/projects/TASK/issues', { summary: 'Aのみ', category_ids: [a] });

    assert.equal((await call('DELETE', `/api/projects/TASK/categories/${c}`)).status, 200);
    const staleAfterSecondaryDelete = await call('PATCH', `/api/issues/${both.data.issue.issue_key}`, {
      summary: '古い版',
      category_ids: [a, b, c],
      expected_updated_at: both.data.issue.updated_at,
    });
    assert.equal(staleAfterSecondaryDelete.status, 409);
    assert.deepEqual(staleAfterSecondaryDelete.data.current.category_ids, [a, b]);
    assert.equal((await call('DELETE', `/api/projects/TASK/categories/${a}`)).status, 200);

    const bothAfter = (await call('GET', `/api/issues/${both.data.issue.issue_key}`)).data.issue;
    const onlyAAfter = (await call('GET', `/api/issues/${onlyA.data.issue.issue_key}`)).data.issue;
    assert.deepEqual([bothAfter.category_id, bothAfter.category_ids], [b, [b]]);
    assert.deepEqual([onlyAAfter.category_id, onlyAAfter.category_ids], [null, []]);
  });

  it('filters across project issues, search, gantt, and counts every category on project home', async () => {
    const { call, addCategory } = await workspace();
    const [alpha, beta] = [await addCategory('Alpha分類'), await addCategory('Beta分類')];
    const created = await call('POST', '/api/projects/TASK/issues', {
      summary: '横断確認課題',
      category_ids: [alpha, beta],
      start_date: '2026-12-01',
      due_date: '2026-12-05',
    });
    const key = created.data.issue.issue_key as string;
    const keys = (items: Row[]) => items.map((i) => i.issue_key);

    assert.deepEqual(keys((await call('GET', `/api/projects/TASK/issues?categoryId=${beta}`)).data.issues), [key]);
    assert.deepEqual(keys((await call('GET', `/api/search/issues?categoryId=${beta}`)).data.issues), [key]);
    assert.deepEqual(keys((await call('GET', `/api/gantt?projects=TASK&categoryId=${beta}`)).data.issues), [key]);
    const home = await call('GET', '/api/projects/TASK/home');
    assert.deepEqual(
      [
        home.data.categoryStats.find((c: Row) => c.id === alpha).total_count,
        home.data.categoryStats.find((c: Row) => c.id === beta).total_count,
      ],
      [1, 1]
    );
  });

  it('syncs issue_categories on recurring runs, CSV import, and JSON export/import round-trips', async () => {
    const { sqlite, call, addCategory } = await workspace();
    const [cat1, cat2, dup1, dup2] = [
      await addCategory('定例分類'),
      await addCategory('副分類'),
      await addCategory('Review'),
      await addCategory('Review'),
    ];

    const ruleRes = await call('POST', '/api/projects/TASK/recurring-issues', {
      name: '定期',
      summary_template: '定期 {{date}}',
      frequency: 'daily',
      interval_value: 1,
      run_hour: 9,
      priority_id: 3,
      category_id: cat1,
    });
    const runRes = await call('POST', `/api/projects/TASK/recurring-issues/${ruleRes.data.rule.id}/run`);
    assert.deepEqual((await call('GET', `/api/issues/${runRes.data.issue.issue_key}`)).data.issue.category_ids, [cat1]);

    assert.equal((await call('POST', '/api/projects/TASK/import/csv', { csv: '件名,カテゴリー\nCSV課題,定例分類\n' })).status, 201);
    const csvRow = sqlite.prepare("SELECT id FROM issues WHERE summary = 'CSV課題'").get() as { id: number };
    assert.equal(sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?').all(csvRow.id).length, 1);

    const multi = await call('POST', '/api/projects/TASK/issues', { summary: 'JSON往復', category_ids: [cat2, cat1, dup1, dup2] });
    const exp = await call('GET', '/api/projects/TASK/export/json');
    assert.deepEqual(exp.data.issues.find((i: Row) => i.issue_key === multi.data.issue.issue_key).category_names, [
      '副分類',
      'Review',
      'Review',
      '定例分類',
    ]);

    const imp = await call('POST', '/api/migration/json/import', exp.data);
    assert.equal(imp.status, 201, JSON.stringify(imp.data));
    const restored = (await call('GET', `/api/projects/${imp.data.project.project_key}/issues`)).data.issues.find(
      (i: Row) => i.summary === 'JSON往復'
    );
    assert.equal(restored.category_name, '副分類');
    assert.deepEqual(
      restored.categories.map((c: { name: string }) => c.name),
      ['副分類', 'Review', 'Review', '定例分類']
    );
  });
});
