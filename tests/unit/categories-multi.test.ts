import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as categoryRoute from '../../routes/api/projects/[key]/categories/[id].ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as bulkRoute from '../../routes/api/projects/[key]/issues/bulk.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchIssuesRoute from '../../routes/api/search/issues.ts';
import { parseCategoryIds } from '../../server/categories.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, holdNextWrite, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

type Row = Record<string, unknown>;

const ORIGIN = 'https://tasklog.example.net';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/issues/bulk': bulkRoute,
      '/api/projects/:key/categories': categoriesRoute,
      '/api/projects/:key/categories/:id': categoryRoute,
      '/api/projects/:key/home': homeRoute,
      '/api/issues/:key': issueRoute,
      '/api/search/issues': searchIssuesRoute,
    },
    { origin: ORIGIN }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const addCategory = async (name: string, color?: string) => {
    const res = await app.request('/api/projects/TASK/categories', { method: 'POST', headers: admin, body: { name, color } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.category.id as number;
  };
  return { DB, sqlite, app, admin, addCategory };
}

describe('multiple categories per issue', () => {
  it('stores the list with the first id as the primary category and keeps the single-id form working', async () => {
    const { sqlite, app, admin, addCategory } = await workspace();
    const design = await addCategory('設計', '#3E63DD');
    const review = await addCategory('レビュー');

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: 'カテゴリー2つの課題', category_ids: [review, design, review] },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const issue = created.data.issue;
    assert.equal(issue.category_id, review);
    assert.deepEqual(issue.category_ids, [review, design]);
    assert.deepEqual(
      issue.categories.map((c: { name: string; color: string }) => [c.name, c.color]),
      [
        ['レビュー', ''],
        ['設計', '#3E63DD'],
      ]
    );
    const rows = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ? ORDER BY category_id').all(issue.id);
    assert.deepEqual(
      rows.map((r) => (r as { category_id: number }).category_id),
      [design, review].sort((a, b) => a - b)
    );

    const legacy = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '単一カテゴリーの課題', category_id: design },
    });
    assert.equal(legacy.status, 201);
    assert.deepEqual(legacy.data.issue.category_ids, [design]);

    const webCategory = (
      sqlite.prepare("SELECT c.id FROM categories c JOIN projects p ON p.id = c.project_id WHERE p.project_key <> 'TASK' LIMIT 1").get() as
        { id: number } | undefined
    )?.id;
    const foreignId = webCategory ?? 999999;
    const rejected = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '別プロジェクトのカテゴリー', category_ids: [design, foreignId] },
    });
    assert.equal(rejected.status, 400);
  });

  it('logs a change only when the primary or the set changes, and clears with an empty list', async () => {
    const { app, admin, addCategory } = await workspace();
    const a = await addCategory('A分類');
    const b = await addCategory('B分類');
    const c = await addCategory('C分類');
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '変更履歴の確認', category_ids: [a, b] },
    });
    const key = created.data.issue.issue_key as string;

    const same = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [a, b] } });
    assert.equal(same.status, 200);
    assert.deepEqual(same.data.changeLog, []);

    const changed = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [c, a] } });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.issue.category_id, c);
    assert.deepEqual(changed.data.issue.category_ids, [c, a]);
    const entry = changed.data.changeLog.find((e: { field: string }) => e.field === 'category_id');
    assert.deepEqual(
      { label: entry.label, old: entry.old, new: entry.new },
      { label: 'カテゴリー', old: 'A分類、B分類', new: 'C分類、A分類' }
    );

    const cleared = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [] } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.issue.category_id, null);
    assert.deepEqual(cleared.data.issue.category_ids, []);
    const bad = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: ['bad'] } });
    assert.equal(bad.status, 400);
  });

  it('logs a single category change in the place and wording it always had', async () => {
    const { sqlite, app, admin, addCategory } = await workspace();
    const a = await addCategory('順序A');
    const created = await app.request('/api/projects/TASK/issues', { method: 'POST', headers: admin, body: { summary: '順序の確認' } });
    const ids = (sql: string) => (sqlite.prepare(sql).get() as { id: number }).id;
    const statusId = ids(
      "SELECT s.id FROM statuses s JOIN projects p ON p.id = s.project_id WHERE p.project_key = 'TASK' AND s.name = '処理中'"
    );
    const milestoneId = ids("SELECT m.id FROM milestones m JOIN projects p ON p.id = m.project_id WHERE p.project_key = 'TASK' LIMIT 1");
    const res = await app.request(`/api/issues/${created.data.issue.issue_key}`, {
      method: 'PATCH',
      headers: admin,
      body: { summary: '順序の確認（改）', status_id: statusId, category_id: a, milestone_id: milestoneId, priority_id: 2 },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(
      res.data.changeLog.map((e: { field: string }) => e.field),
      ['summary', 'status_id', 'category_id', 'milestone_id', 'priority_id']
    );
    const entry = res.data.changeLog.find((e: { field: string }) => e.field === 'category_id');
    assert.deepEqual([entry.label, entry.old, entry.new], ['カテゴリー', '未設定', '順序A']);
  });

  it('finds an issue by any of its categories and keeps 未設定 for issues without one', async () => {
    const { app, admin, addCategory } = await workspace();
    const a = await addCategory('検索A');
    const b = await addCategory('検索B');
    const both = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '両方のカテゴリー', category_ids: [a, b] },
    });
    const none = await app.request('/api/projects/TASK/issues', { method: 'POST', headers: admin, body: { summary: 'カテゴリーなし' } });

    const bySecondary = await app.request(`/api/projects/TASK/issues?categoryId=${b}`, { headers: admin });
    assert.equal(bySecondary.status, 200);
    const keys = bySecondary.data.issues.map((i: { issue_key: string }) => i.issue_key);
    assert.deepEqual(keys, [both.data.issue.issue_key]);

    const unset = await app.request('/api/projects/TASK/issues?categoryId=none', { headers: admin });
    const unsetKeys = unset.data.issues.map((i: { issue_key: string }) => i.issue_key);
    assert.ok(unsetKeys.includes(none.data.issue.issue_key));
    assert.ok(!unsetKeys.includes(both.data.issue.issue_key));

    const search = await app.request(`/api/search/issues?categoryId=${b}`, { headers: admin });
    assert.equal(search.status, 200);
    assert.ok(search.data.issues.some((i: { issue_key: string }) => i.issue_key === both.data.issue.issue_key));
  });

  it('shows a category set only in issues.category_id, as issues written before the list existed are', async () => {
    const { sqlite, app, admin, addCategory } = await workspace();
    const a = await addCategory('既存分類');
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '主カテゴリーだけ' },
    });
    const id = created.data.issue.id as number;
    sqlite.prepare('UPDATE issues SET category_id = ? WHERE id = ?').run(a, id);

    const read = await app.request(`/api/issues/${created.data.issue.issue_key}`, { headers: admin });
    assert.deepEqual(read.data.issue.category_ids, [a]);
    const listed = await app.request(`/api/projects/TASK/issues?categoryId=${a}`, { headers: admin });
    assert.deepEqual(
      listed.data.issues.map((i: { id: number }) => i.id),
      [id]
    );
  });

  it('promotes the next category when the primary one is deleted', async () => {
    const { sqlite, app, admin, addCategory } = await workspace();
    const a = await addCategory('削除する分類');
    const b = await addCategory('残る分類');
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '主カテゴリーの削除', category_ids: [a, b] },
    });
    const id = created.data.issue.id as number;

    const deleted = await app.request(`/api/projects/TASK/categories/${a}`, { method: 'DELETE', headers: admin });
    assert.equal(deleted.status, 200);
    const row = sqlite.prepare('SELECT category_id FROM issues WHERE id = ?').get(id) as { category_id: number | null };
    assert.equal(row.category_id, b);
    const remaining = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?').all(id) as { category_id: number }[];
    assert.deepEqual(
      remaining.map((r) => r.category_id),
      [b]
    );

    const deletedLast = await app.request(`/api/projects/TASK/categories/${b}`, { method: 'DELETE', headers: admin });
    assert.equal(deletedLast.status, 200);
    const cleared = sqlite.prepare('SELECT category_id FROM issues WHERE id = ?').get(id) as { category_id: number | null };
    assert.equal(cleared.category_id, null);
  });

  it('reads as many category ids as a request body holds in well under a second', () => {
    const ids = Array.from({ length: 290_000 }, (_, i) => i + 1);
    const started = performance.now();
    assert.equal(parseCategoryIds({ category_ids: [...ids, 1] }).ids?.length, ids.length);
    assert.ok(performance.now() - started < 1000);
  });

  it('takes the no-category values older callers send as no category, on create, edit and bulk edit', async () => {
    const { sqlite, app, admin, addCategory } = await workspace();
    const a = await addCategory('外す分類');
    const categories = (id: number) => {
      const issue = sqlite.prepare('SELECT category_id FROM issues WHERE id = ?').get(id) as { category_id: number | null };
      const rows = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?').all(id) as { category_id: number }[];
      return [issue.category_id, rows.map((r) => r.category_id)];
    };
    for (const none of [0, '0', '', null, false, 'abc']) {
      const label = JSON.stringify(none);
      const created = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary: `カテゴリーなし ${label}`, category_id: none },
      });
      assert.equal(created.status, 201, `${label}: ${JSON.stringify(created.data)}`);
      const { id, issue_key } = created.data.issue as { id: number; issue_key: string };
      assert.deepEqual(categories(id), [null, []], label);

      const set = await app.request(`/api/issues/${issue_key}`, { method: 'PATCH', headers: admin, body: { category_id: a } });
      assert.equal(set.status, 200, JSON.stringify(set.data));
      const cleared = await app.request(`/api/issues/${issue_key}`, { method: 'PATCH', headers: admin, body: { category_id: none } });
      assert.equal(cleared.status, 200, `${label}: ${JSON.stringify(cleared.data)}`);
      assert.deepEqual(categories(id), [null, []], label);

      await app.request(`/api/issues/${issue_key}`, { method: 'PATCH', headers: admin, body: { category_id: a } });
      const bulk = await app.request('/api/projects/TASK/issues/bulk', {
        method: 'POST',
        headers: admin,
        body: { issueIds: [id], category_id: none },
      });
      assert.equal(bulk.status, 200, `${label}: ${JSON.stringify(bulk.data)}`);
      assert.deepEqual(categories(id), [null, []], label);
    }

    for (const bad of [-1, 1.5]) {
      const res = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary: 'x', category_id: bad },
      });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const other = sqlite
      .prepare("SELECT c.id FROM categories c JOIN projects p ON p.id = c.project_id WHERE p.project_key <> 'TASK'")
      .get() as { id: number } | undefined;
    if (other) {
      const res = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary: 'x', category_id: other.id },
      });
      assert.equal(res.status, 400);
    }
    const strict = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: 'x', category_ids: [0] },
    });
    assert.equal(strict.status, 400);
  });

  it('keeps the issue, its categories and its assignees as they were when saving the edit fails or meets a newer edit', async () => {
    const { sqlite, app, admin, addCategory } = await workspace();
    const a = await addCategory('前の分類');
    const b = await addCategory('次の分類');
    const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '保存の失敗', category_ids: [a], assignee_ids: [userId('sato')] },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const { id, issue_key: key } = created.data.issue as { id: number; issue_key: string };
    const state = () => ({
      issue: { ...(sqlite.prepare('SELECT category_id, assignee_id, summary, updated_at FROM issues WHERE id = ?').get(id) as Row) },
      categories: (sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ? ORDER BY category_id').all(id) as Row[]).map(
        (r) => r.category_id
      ),
      assignees: (
        sqlite.prepare("SELECT user_id FROM issue_assignees WHERE issue_id = ? AND role = 'assignee' ORDER BY user_id").all(id) as Row[]
      ).map((r) => r.user_id),
    });
    const before = state();
    const edit = { summary: '書き換え', category_ids: [b], assignee_ids: [userId('tanaka')] };

    sqlite.exec("CREATE TRIGGER fail_category_list BEFORE INSERT ON issue_categories BEGIN SELECT RAISE(ABORT, 'injected'); END");
    const failed = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: edit });
    assert.equal(failed.status, 500);
    assert.deepEqual(state(), before);
    sqlite.exec('DROP TRIGGER fail_category_list');

    const stale = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { ...edit, expected_updated_at: '2000-01-01 00:00:00' },
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.data));
    assert.deepEqual(state(), before);

    const saved = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { ...edit, expected_updated_at: before.issue.updated_at },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual([state().issue.category_id, state().categories, state().assignees], [b, [b], [userId('tanaka')]]);
  });
  it('shows every category of the issue in the snapshot a stale edit gets back', async () => {
    const { app, admin, addCategory } = await workspace();
    const [a, b] = [await addCategory('競合A'), await addCategory('競合B')];
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '競合', category_ids: [b, a] },
    });
    const stale = await app.request(`/api/issues/${created.data.issue.issue_key}`, {
      method: 'PATCH',
      headers: admin,
      body: { summary: '古い編集', expected_updated_at: '2000-01-01 00:00:00' },
    });
    assert.equal(stale.status, 409, JSON.stringify(stale.data));
    assert.deepEqual(stale.data.current.category_ids, [b, a]);
  });
  it('counts an issue on the project home under each of its categories', async () => {
    const { app, admin, addCategory } = await workspace();
    const [a, b] = [await addCategory('集計A'), await addCategory('集計B')];
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '2つに数える課題', category_ids: [b, a] },
    });
    assert.equal(created.status, 201);
    const home = await app.request('/api/projects/TASK/home', { headers: admin });
    const count = (id: number) => home.data.categoryStats.find((c: { id: number }) => c.id === id).total_count;
    assert.deepEqual([count(a), count(b)], [1, 1]);
  });
  it('keeps the list in step with the primary column when a category is deleted while an issue is being added', async () => {
    const { DB, sqlite, app, admin, addCategory } = await workspace();
    for (const deletePrimary of [false, true]) {
      const [a, b] = [await addCategory(`主${deletePrimary}`), await addCategory(`副${deletePrimary}`)];
      const hold = holdNextWrite(DB, /INTO issue_categories/);
      const pending = app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary: '分類の削除と重なる課題', category_ids: [a, b] },
      });
      await hold.parked;
      const removed = await app.request(`/api/projects/TASK/categories/${deletePrimary ? a : b}`, { method: 'DELETE', headers: admin });
      assert.equal(removed.status, 200);
      hold.release();
      const created = await pending;
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const kept = deletePrimary ? [] : [a];
      const listed = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?').all(created.data.issue.id);
      assert.deepEqual([created.data.issue.category_ids, listed.map((r) => (r as { category_id: number }).category_id)], [kept, kept]);
    }
  });
  it('refuses an edit whose new categories lose one to a deletion before the write, and writes and logs none of it', async () => {
    const { DB, sqlite, app, admin, addCategory } = await workspace();
    for (const deletePrimary of [false, true]) {
      const [old, kept, gone] = [
        await addCategory(`元${deletePrimary}`),
        await addCategory(`残る${deletePrimary}`),
        await addCategory(`消える${deletePrimary}`),
      ];
      const created = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary: '削除と重なる編集', category_ids: [old] },
      });
      const { id, issue_key: key, updated_at } = created.data.issue as { id: number; issue_key: string; updated_at: string };
      const stored = () => ({
        primary: (sqlite.prepare('SELECT category_id FROM issues WHERE id = ?').get(id) as Row).category_id,
        list: sqlite
          .prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?')
          .all(id)
          .map((r) => (r as Row).category_id),
        comments: (sqlite.prepare('SELECT COUNT(*) AS n FROM issue_comments WHERE issue_id = ?').get(id) as Row).n,
      });
      const before = stored();
      const hold = holdNextWrite(DB, /UPDATE issues SET/);
      const pending = app.request(`/api/issues/${key}`, {
        method: 'PATCH',
        headers: admin,
        body: { category_ids: deletePrimary ? [gone, kept] : [kept, gone], expected_updated_at: updated_at },
      });
      await hold.parked;
      assert.equal((await app.request(`/api/projects/TASK/categories/${gone}`, { method: 'DELETE', headers: admin })).status, 200);
      hold.release();
      const res = await pending;
      assert.equal(res.status, 409, JSON.stringify(res.data));
      assert.deepEqual(stored(), before);
    }
  });
  it('compares a new list with the primary category read alongside the stored list', async () => {
    const { DB, sqlite, app, admin, addCategory } = await workspace();
    const [a, b, c] = [await addCategory('分類A'), await addCategory('分類B'), await addCategory('分類C')];
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '主分類を入れ替える課題', category_ids: [a] },
    });
    const key = created.data.issue.issue_key as string;
    const hold = holdNextWrite(DB, /JOIN categories c ON c.id = ic.category_id/);
    const slow = app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [b, c] } });
    await hold.parked;
    const fast = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [c, b] } });
    assert.equal(fast.status, 200);
    hold.release();
    assert.equal((await slow).status, 200);
    assert.equal((sqlite.prepare('SELECT category_id FROM issues WHERE issue_key = ?').get(key) as { category_id: number }).category_id, b);
  });
  it('leads the stored list with the primary column when another edit of the categories lands between read and write', async () => {
    const { DB, sqlite, app, admin, addCategory } = await workspace();
    const [a, b, c] = [await addCategory('分類A'), await addCategory('分類B'), await addCategory('分類C')];
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '同時に分類を変える課題', category_ids: [a] },
    });
    const key = created.data.issue.issue_key as string;
    const hold = holdNextWrite(DB, /UPDATE issues SET/);
    const slow = app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [a, b] } });
    await hold.parked;
    const fast = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { category_ids: [c] } });
    assert.equal(fast.status, 200);
    hold.release();
    const last = await slow;
    assert.equal(last.status, 200);

    const stored = sqlite.prepare('SELECT id, category_id FROM issues WHERE issue_key = ?').get(key) as { id: number; category_id: number };
    const listed = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ? ORDER BY category_id').all(stored.id);
    assert.equal(stored.category_id, a);
    assert.deepEqual(
      listed.map((r) => (r as { category_id: number }).category_id),
      [a, b]
    );
    const detail = await app.request(`/api/issues/${key}`, { headers: admin });
    assert.deepEqual(detail.data.issue.category_ids, [a, b]);
  });
});
