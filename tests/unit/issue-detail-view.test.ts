import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const issueDetailModulePath = '../../src/views/issue-detail.ts';
const { renderIssueDetail } = await import(issueDetailModulePath);
const draftsModulePath = '../../src/drafts.ts';
const { draftStore } = await import(draftsModulePath);

type Sqlite = ReturnType<typeof createMemoryDb>['sqlite'];
type Main = JSDOM['window']['document']['body'];

/** Draws TASK-1's page over a `fetch` that answers with `issue`, which a test may change before the next load. */
async function onDetailPage(prepare: (sqlite: Sqlite) => void, run: (main: Main, issue: { summary: string }) => Promise<void>) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  prepare(sqlite);
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
  const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });

  const { window } = new JSDOM('<main></main>');
  const fetch = globalThis.fetch;
  const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
  Object.assign(globalThis, { window, document: window.document });
  Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
  globalThis.fetch = (async (url: string) =>
    Response.json(url === '/api/issues/TASK-1' ? { ...data, issue: { ...data.issue } } : { share: null })) as typeof fetch;
  try {
    const main = window.document.querySelector('main')!;
    await renderIssueDetail(main, 'TASK-1');
    await run(main, data.issue);
  } finally {
    globalThis.fetch = fetch;
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
    else Reflect.deleteProperty(DOMPurify, 'sanitize');
  }
}

describe('the issue detail view', () => {
  it('shows hours stored as text as text', async () => {
    await onDetailPage(
      (sqlite) =>
        sqlite
          .prepare("UPDATE issues SET estimated_hours = ?, actual_hours = ? WHERE issue_key = 'TASK-1'")
          .run('<b class="estimated">8</b>', '<b class="actual">2</b>'),
      async (main) => {
        assert.ok(main.textContent!.includes('<b class="estimated">8</b> h'));
        assert.ok(main.textContent!.includes('<b class="actual">2</b> h'));
        assert.equal(main.querySelectorAll('b.estimated, b.actual').length, 0);
      }
    );
  });

  it('draws nothing from a load that a later one overtook while it read its drafts', async () => {
    const loadDraft = draftStore.load;
    try {
      await onDetailPage(
        () => {},
        async (main, issue) => {
          // The first draft read from here on waits, so the load it belongs to is still reading when the next one draws.
          let release!: () => void;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          let holdNext = true;
          draftStore.load = async (...args: unknown[]) => {
            if (holdNext) {
              holdNext = false;
              await held;
            }
            return loadDraft(...args);
          };
          const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
          const reload = (summary: string) => {
            issue.summary = summary;
            main.querySelector('#watch-issue-btn')!.click();
            return settle();
          };
          await reload('追い越される版');
          await reload('新しい版');
          assert.ok(main.textContent!.includes('新しい版'));
          release();
          await settle();
          assert.deepEqual([main.textContent!.includes('新しい版'), main.textContent!.includes('追い越される版')], [true, false]);
        }
      );
    } finally {
      draftStore.load = loadDraft;
    }
  });
});
