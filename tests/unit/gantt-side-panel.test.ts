import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed paths keep the root type check out of the client code, which has its own tsconfig with the DOM types.
const apiModulePath = '../../src/api.ts';
const ganttModulePath = '../../src/views/gantt.ts';

/** The chart data of one dated issue with one dated checklist item, from the real route. */
async function ganttData() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/projects/:key/issues': issuesRoute,
    '/api/issues/:key/checklists': checklistsRoute,
    '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
    '/api/gantt': ganttRoute,
  });
  const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const day = new Date().toISOString().slice(0, 10);
  const body = { summary: '横の欄で開く課題', start_date: day, due_date: day };
  const issue = (await app.request('/api/projects/TASK/issues', { method: 'POST', headers, body })).data.issue;
  const list = await app.request(`/api/issues/${issue.issue_key}/checklists`, { method: 'POST', headers, body: { title: '準備' } });
  await app.request(`/api/issues/${issue.issue_key}/checklists/${list.data.checklist.id}/items`, {
    method: 'POST',
    headers,
    body: { content: '資料', start_date: day, due_date: day },
  });
  const data = (await app.request('/api/gantt?projects=TASK&checklistItems=true&includeClosed=true', { headers })).data;
  return { issue, data };
}

describe('the gantt side panel', () => {
  it('shows the issue that was loading when its checklist items were folded', async () => {
    const { issue, data } = await ganttData();
    // DOMPurify loads before any window here, as the other tests expect, so it has no sanitize until this test lends one.
    const purify = DOMPurify as unknown as { sanitize?: (dirty: string) => string };
    const sanitize = purify.sanitize;
    purify.sanitize ??= (dirty) => dirty;
    const { window } = new JSDOM('');
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document, fetch: g.fetch };
    let served = () => {};
    const issueAsked = new Promise<void>((resolve) => (served = resolve));
    Object.assign(globalThis, {
      window,
      document: window.document,
      fetch: async (path: string) => (path.startsWith('/api/gantt') ? Response.json(data) : (await issueAsked, Response.json({ issue }))),
    });
    const { state } = await import(apiModulePath);
    const projects = state.projects;
    try {
      const { renderGantt } = await import(ganttModulePath);
      state.projects = [{ project_key: 'TASK', name: 'タスク' }];
      const container = window.document.createElement('div');
      window.document.body.append(container);
      await renderGantt(container, null);

      container
        .querySelector(`.gantt-row[data-row-key="${issue.issue_key}"]`)!
        .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      container.querySelector('[data-fold-items]')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      served();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(container.querySelector('#gantt-sidepanel-host')!.textContent, /横の欄で開く課題/);
    } finally {
      Object.assign(globalThis, saved);
      state.projects = projects;
      if (!sanitize) delete purify.sanitize;
    }
  });
});
