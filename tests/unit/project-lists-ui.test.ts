import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as issueTypesRoute from '../../routes/api/projects/[key]/issue-types/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as statusRoute from '../../routes/api/projects/[key]/statuses/[id].ts';
import * as statusesRoute from '../../routes/api/projects/[key]/statuses/index.ts';
import * as statusOrderRoute from '../../routes/api/projects/[key]/statuses/order.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed paths keep the root type check out of client modules, which have their own tsconfig with DOM types.
const apiModulePath = '../../src/api.ts';
const boardModulePath = '../../src/views/board.ts';
const listsModulePath = '../../src/views/settings-lists.ts';

async function withDom(html: string, fn: (win: JSDOM['window'], calls: { url: string; method: string; body: unknown }[]) => Promise<void>) {
  const { window } = new JSDOM(html);
  const calls: { url: string; method: string; body: unknown }[] = [];
  const prev = {
    fetch: globalThis.fetch,
    window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    FormData: Object.getOwnPropertyDescriptor(globalThis, 'FormData'),
    confirm: Object.getOwnPropertyDescriptor(globalThis, 'confirm'),
    sanitize: Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize'),
  };
  Object.assign(globalThis, { window, document: window.document, FormData: window.FormData, confirm: () => true });
  Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
  try {
    await fn(window, calls);
  } finally {
    globalThis.fetch = prev.fetch;
    for (const key of ['window', 'document', 'FormData', 'confirm'] as const) {
      const desc = prev[key];
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    if (prev.sanitize) Object.defineProperty(DOMPurify, 'sanitize', prev.sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
  }
}

describe('board filtering and category pills', () => {
  it('omits hidden columns and their issues, routes unassigned issues to the first visible column, and renders category pills', async () => {
    await withDom('<main></main><div id="toast-root"></div>', async (win, calls) => {
      const { state } = await import(apiModulePath);
      const { renderBoard } = await import(boardModulePath);
      const prevMeta = state.projectMeta;
      state.projectMeta = {
        issueTypes: [{ id: 1, name: 'タスク' }],
        categories: [{ id: 1, name: 'UI', color: '#00836B' }],
        milestones: [],
        members: [],
        statuses: [
          { id: 10, name: '下書き', color: '#999999', is_closed: 0, hidden_on_board: 1 },
          { id: 11, name: '対応中', color: '#3E63DD', is_closed: 0, hidden_on_board: 0 },
          { id: 12, name: '完了', color: '#30A46C', is_closed: 1, hidden_on_board: 1 },
        ],
      };
      const issues = [
        { issue_key: 'TASK-1', summary: '非表示列の課題', status_id: 10, category_name: 'UI', category_color: '#00836B' },
        { issue_key: 'TASK-2', summary: '表示課題', status_id: 11, category_name: 'UI', category_color: '#00836B' },
        { issue_key: 'TASK-3', summary: '状態欠損', status_id: 999, category_name: null, category_color: null },
      ];
      globalThis.fetch = (async (url: string) => {
        calls.push({ url, method: 'GET', body: null });
        return Response.json({ issues, total: issues.length });
      }) as typeof fetch;

      try {
        const main = win.document.querySelector('main');
        await renderBoard(main, 'TASK');
        const cols = [...main.querySelectorAll('.board-col')].map((el: { getAttribute: (n: string) => string | null }) =>
          el.getAttribute('data-status-id')
        );
        assert.deepEqual(cols, ['11']);
        assert.equal(main.querySelector('[data-issue-key="TASK-1"]'), null);
        assert.ok(main.querySelector('[data-issue-key="TASK-2"]'));
        assert.ok(main.querySelector('[data-issue-key="TASK-3"]'));
        const pill = main.querySelector('.pill-cat-board');
        assert.equal(pill?.textContent, 'UI');
        assert.ok(pill?.getAttribute('style')?.includes('--pill:#00836B'));

        state.projectMeta.statuses = state.projectMeta.statuses.map((s: { hidden_on_board: number }) => ({ ...s, hidden_on_board: 1 }));
        await renderBoard(main, 'TASK');
        assert.equal(main.querySelectorAll('.board-col').length, 0);
        assert.ok(main.textContent.includes('ボードに表示する状態がありません'));
      } finally {
        state.projectMeta = prevMeta;
      }
    });
  });
});

describe('settings list interactions', () => {
  it('sends only changed fields on edit, expands 3-digit colours, and serializes visibility toggles with accurate rollback', async () => {
    await withDom('<div id="host"></div><div id="toast-root"></div>', async (win, calls) => {
      const { bindSettingsLists, statusTableHtml } = await import(listsModulePath);
      const host = win.document.querySelector('#host');
      const meta = {
        statuses: [{ id: 5, name: 'レビュー', color: '#3a9', is_closed: 0, hidden_on_board: 0 }],
        categories: [],
      };
      let resolveFirst!: (res: Response) => void;
      let toggleAttempt = 0;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, method: init?.method ?? 'GET', body });
        if (String(init?.method) === 'PATCH' && String(url).includes('/statuses/5') && body?.hidden_on_board !== undefined) {
          toggleAttempt++;
          if (toggleAttempt === 1) return new Promise<Response>((r) => (resolveFirst = r));
          if (toggleAttempt === 2) return Response.json({ error: { message: '失敗' } }, { status: 500 });
        }
        return Response.json({ status: meta.statuses[0] });
      }) as typeof fetch;

      let refreshes = 0;
      const render = () => {
        host.innerHTML = statusTableHtml(meta.statuses);
        bindSettingsLists(host, 'TASK', meta, async () => {
          refreshes++;
        });
      };

      render();
      host.querySelector('[data-edit="status:5"]').click();
      const form = host.querySelector('[data-edit-form]');
      assert.equal(form.querySelector('input[name="color"]').value, '#33aa99');
      form.querySelector('input[name="name"]').value = '確認中';
      form.onsubmit(new win.Event('submit', { cancelable: true }));
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(calls[0].body, { name: '確認中' });

      toggleAttempt = 0;
      calls.length = 0;
      render();
      const box = host.querySelector('[data-status-hidden="5"]');
      box.checked = true;
      box.onchange(new win.Event('change'));
      assert.equal(box.disabled, true);
      box.checked = false;
      box.onchange(new win.Event('change'));
      await Promise.resolve();
      assert.equal(calls.length, 1);
      resolveFirst(Response.json({ status: { ...meta.statuses[0], hidden_on_board: 1 } }));
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(
        calls.map((c) => c.body),
        [{ hidden_on_board: true }, { hidden_on_board: false }]
      );
      assert.equal(box.checked, true);
      assert.equal(box.disabled, false);
      assert.ok(refreshes >= 1);
    });
  });
});

describe('status rename burndown, POST compat, and colliding-name round-trip', () => {
  it('preserves POST compatibility, burndown across status renames, and colliding-name export associations', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp(
      { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env,
      {
        '/api/projects/:key': projectRoute,
        '/api/projects/:key/home': homeRoute,
        '/api/projects/:key/issues': issuesRoute,
        '/api/issues/:key': issueRoute,
        '/api/projects/:key/export/json': exportRoute,
        '/api/migration/json/import': jsonImportRoute,
        '/api/projects/:key/statuses': statusesRoute,
        '/api/projects/:key/statuses/order': statusOrderRoute,
        '/api/projects/:key/statuses/:id': statusRoute,
        '/api/projects/:key/categories': categoriesRoute,
        '/api/projects/:key/issue-types': issueTypesRoute,
      },
      { origin: 'https://tasklog.example.net' }
    );
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') }, ...(body === undefined ? {} : { body }) });

    // POST compatibility & Japanese validation messages.
    const emptyPost = await call('POST', '/api/projects/TASK/statuses', {});
    assert.deepEqual([emptyPost.status, emptyPost.data.error?.message], [400, '状態名を入力してください']);
    const emptyOrder = await call('PUT', '/api/projects/TASK/statuses/order', {});
    assert.deepEqual([emptyOrder.status, emptyOrder.data.error?.message], [400, 'ids に並べる順の ID を重複なく指定してください']);
    assert.equal((await call('POST', '/api/projects/TASK/statuses', { name: 'ヌル', is_closed: null })).data.status.is_closed, 0);
    assert.equal((await call('POST', '/api/projects/TASK/issue-types', { name: '調査', is_closed: 'on' })).status, 201);

    // Burndown stays accurate after renaming a closed status.
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const ms = sqlite
      .prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (3, 'S1', ?, ?) RETURNING id")
      .get(yesterday, today) as { id: number };
    const iss = await call('POST', '/api/projects/MKT/issues', { summary: 'A', milestone_id: ms.id });
    sqlite.prepare('UPDATE issues SET created_at = ? WHERE id = ?').run(`${yesterday} 09:00:00`, iss.data.issue.id);
    const closedId = (sqlite.prepare("SELECT id FROM statuses WHERE project_id = 3 AND name = '完了'").get() as { id: number }).id;
    await call('PATCH', `/api/issues/${iss.data.issue.issue_key}`, { status_id: closedId });
    await call('PATCH', `/api/projects/MKT/statuses/${closedId}`, { name: 'Done' });
    assert.deepEqual(
      ((await call('GET', '/api/projects/MKT/home')).data.burndown.series as { remaining: number }[]).map((p) => p.remaining),
      [1, 0]
    );

    // Colliding status and category names keep their exact issue associations via refs on export/import.
    const stOpen = await call('POST', '/api/projects/TASK/statuses', {
      name: '重複',
      color: '#3E63DD',
      is_closed: false,
      hidden_on_board: false,
    });
    const stHide = await call('POST', '/api/projects/TASK/statuses', {
      name: '重複',
      color: '#9E9E9E',
      is_closed: true,
      hidden_on_board: true,
    });
    const catA = await call('POST', '/api/projects/TASK/categories', { name: '同名', color: '#00836B' });
    const catB = await call('POST', '/api/projects/TASK/categories', { name: '同名', color: '#E5484D' });
    const i1 = await call('POST', '/api/projects/TASK/issues', {
      summary: 'A',
      status_id: stOpen.data.status.id,
      category_id: catA.data.category.id,
    });
    const i2 = await call('POST', '/api/projects/TASK/issues', {
      summary: 'B',
      status_id: stHide.data.status.id,
      category_id: catB.data.category.id,
    });

    const imported = await call('POST', '/api/migration/json/import', (await call('GET', '/api/projects/TASK/export/json')).data);
    assert.equal(imported.status, 201);
    const copyIssues = (await call('GET', `/api/projects/${imported.data.project.project_key}/issues`)).data.issues as {
      key_id: number;
      is_closed: number;
      category_color: string;
    }[];
    const [a, b] = [i1.data.issue.key_id, i2.data.issue.key_id].map((k) => copyIssues.find((i) => i.key_id === k)!);
    assert.deepEqual([a.is_closed, a.category_color, b.is_closed, b.category_color], [0, '#00836B', 1, '#E5484D']);
  });
});
