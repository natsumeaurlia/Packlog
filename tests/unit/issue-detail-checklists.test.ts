import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as shareRoute from '../../routes/api/issues/[key]/share.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const viewModulePath = '../../src/views/issue-detail.ts';

type Dom = JSDOM['window'];
type Input = InstanceType<Dom['HTMLInputElement']>;
type Form = InstanceType<Dom['HTMLFormElement']>;

interface Page {
  window: Dom;
  container: InstanceType<Dom['HTMLElement']>;
  posts: () => number;
  release: () => void;
  /** Sends a request below the issue past the page, as another screen would. */
  server: (path: string, method: string, body?: unknown) => Promise<unknown>;
}

/**
 * Opens the detail of an issue with one checklist item in a jsdom page, over the real routes. A request that `held`
 * matches waits for `release`.
 */
async function withIssueDetail(run: (page: Page) => Promise<void>, held: (method: string, path: string) => boolean = () => false) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/projects/:key/issues': issuesRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/share': shareRoute,
    '/api/issues/:key/checklists': checklistsRoute,
    '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
    '/api/issues/:key/checklist-items/:id': checklistItemRoute,
  });
  const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const issue = (await app.request('/api/projects/TASK/issues', { method: 'POST', headers, body: { summary: '再描画される課題' } })).data
    .issue;
  const list = (await app.request(`/api/issues/${issue.issue_key}/checklists`, { method: 'POST', headers, body: { title: '準備' } })).data;
  await app.request(`/api/issues/${issue.issue_key}/checklists/${list.checklist.id}/items`, {
    method: 'POST',
    headers,
    body: { content: '資料' },
  });

  // DOMPurify loads before any window here, as the other tests expect, so it has no sanitize until this test lends one.
  const purify = DOMPurify as unknown as { sanitize?: (dirty: string) => string };
  const sanitize = purify.sanitize;
  purify.sanitize ??= (dirty) => dirty;
  const { window } = new JSDOM('');
  const g = globalThis as Record<string, unknown>;
  const saved = { window: g.window, document: g.document, fetch: g.fetch, FormData: g.FormData };
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let posts = 0;
  Object.assign(globalThis, {
    window,
    document: window.document,
    FormData: window.FormData,
    fetch: async (path: string, init: { method: string; body?: string }) => {
      if (init.method === 'POST') posts++;
      if (held(init.method, path)) await gate;
      const res = await app.request(path, { method: init.method, headers, body: init.body ? JSON.parse(init.body) : undefined });
      return Response.json(res.data, { status: res.status });
    },
  });
  try {
    const { renderIssueDetail } = await import(viewModulePath);
    const container = window.document.createElement('div');
    window.document.body.append(container);
    await renderIssueDetail(container, issue.issue_key);
    const server = (path: string, method: string, body?: unknown) =>
      app.request(`/api/issues/${issue.issue_key}${path}`, { method, headers, body });
    await run({ window, container, posts: () => posts, release, server });
  } finally {
    Object.assign(globalThis, saved);
    if (!sanitize) delete purify.sanitize;
  }
  return sqlite.prepare("SELECT COUNT(*) AS n FROM issue_checklist_items WHERE content = '二度押し'").get() as { n: number };
}

/** Clicks `selector` and waits until the detail is drawn again. */
async function redraw(page: Page, selector: string) {
  const before = page.container.querySelector('#cm-sort-toggle');
  page.container.querySelector<InstanceType<Dom['HTMLElement']>>(selector)!.click();
  for (let n = 0; n < 100 && page.container.querySelector('#cm-sort-toggle') === before; n++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.notEqual(page.container.querySelector('#cm-sort-toggle'), before);
}

describe('the checklist section of an issue detail drawn again', () => {
  it('keeps an item edit and what is typed in it through a change of the comment order', async () => {
    await withIssueDetail(async (page) => {
      page.container.querySelector<InstanceType<Dom['HTMLElement']>>('[data-cl-item-edit]')!.click();
      page.container.querySelector<Input>('[data-cl-item-edit-form] input[name="content"]')!.value = '書きかけ';
      await redraw(page, '#cm-sort-toggle');
      assert.equal(page.container.querySelector<Input>('[data-cl-item-edit-form] input[name="content"]')?.value, '書きかけ');
    });
  });

  it('keeps an item being added as sent through a change of the comment filter, so sending it again adds it once', async () => {
    let page!: Page;
    const saved = await withIssueDetail(
      async (opened) => {
        page = opened;
        const form = () => page.container.querySelector<Form>('[data-cl-item-form]')!;
        form().querySelector('input')!.value = '二度押し';
        form().dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        await redraw(page, '[data-cm-f="comments_only"]');
        form().querySelector('input')!.value ||= '二度押し';
        form().dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
        page.release();
        await new Promise((resolve) => setTimeout(resolve, 100));
      },
      (method, path) => method === 'POST' && path.endsWith('/items')
    );
    assert.deepEqual([page.posts(), saved.n], [1, 1]);
  });

  it('shows an item saved on another screen once the issue is fetched again', async () => {
    await withIssueDetail(async (page) => {
      const list = page.container.querySelector<Form>('[data-cl-item-form]')!.dataset.clItemForm;
      await page.server(`/checklists/${list}/items`, 'POST', { content: '別の画面' });
      await redraw(page, '#cm-sort-toggle');
      assert.match(page.container.querySelector('#issue-checklists-host')!.textContent, /別の画面/);
      assert.equal(page.container.querySelector('.board-count-pill')?.textContent, '0/2');
    });
  });

  it('keeps a box checked while the check is sending, though the issue fetched again shows it unchecked', async () => {
    await withIssueDetail(
      async (page) => {
        const box = () => page.container.querySelector<Input>('[data-cl-check]')!;
        box().click();
        await redraw(page, '#cm-sort-toggle');
        assert.equal(box().checked, true);
        page.release();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual([box().checked, page.container.querySelector('.board-count-pill')?.textContent], [true, '1/1']);
      },
      (method) => method === 'PATCH'
    );
  });
});
