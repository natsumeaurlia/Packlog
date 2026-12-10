import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import * as logoutRoute from '../../routes/api/auth/logout.ts';
import * as shareLinkRoute from '../../routes/api/auth/share-link.ts';
import * as sharesRoute from '../../routes/api/projects/[key]/shares/index.ts';
import { parseTopLevelBlocks } from '../helpers/css-rules.ts';
import { createMemoryBucket, seededApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp, loadApiRoutes } from '../helpers/route-app.ts';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const entryModulePath = '../../src/views/public-project-share.ts';
const apiModulePath = '../../src/api.ts';
const viewsPath = '../../src/views';
const ORIGIN = 'http://localhost:8787';

// Every control that calls a route a view link may not call, by what a link needs to see it. The first rows of each
// are the selectors the stylesheet listed before the controls carried the attribute.
const NEEDS = {
  member: [
    '#watch-issue-btn',
    '#mute-issue-btn',
    '#share-issue-btn',
    '#save-filter-btn',
    '#files-uploader-me',
    '.ball-pass-btn',
    '.star-btn',
    '#quick-add-ms',
    '#quick-add-cat',
    "[data-issues-action='toggle-bulk']",
    "[data-issues-action='batch-create']",
    "[data-issues-action='more']",
    '#ai-summarize-issue-btn',
    "a[href*='/settings?tab=']",
  ],
  edit: [
    "a.btn-pill[href*='/edit/']",
    "a[href*='/add?parentId=']",
    '#sticky-comment-dock',
    '#inline-edit-desc-btn',
    '#quote-desc-btn',
    '#issue-more-btn',
    '#slide-status-sel',
    '#slide-comment-form',
    '#wiki-edit-btn',
    '#wiki-more-btn',
    '#wiki-new-btn',
    '#doc-edit-btn',
    '#doc-add-sub-btn',
    '#doc-del-btn',
    '#doc-empty-create',
    '#doc-new-root',
    '#file-new-folder',
    '#file-upload-input',
    '[data-cm-quote]',
    '[data-cm-del]',
    '#inline-status-btn',
    '[data-del-rel]',
    '#detail-upload-input',
    '[data-del-att]',
    "a.btn-circle[href*='/edit/']",
    '[data-quick-add-st]',
    "a[href$='/add']",
    '#wiki-attach-input',
    '.file-act-rename',
    '.file-act-delete',
    '.doc-tree-add-btn',
  ],
};
// Calls that write, per view. A change here means a control to check for `data-needs`.
const WRITES = { issues: 6, 'issue-detail': 15, 'issue-form': 6, board: 2, gantt: 1, wiki: 4, files: 4, documents: 3, 'project-home': 0 };

describe('the project share entry', () => {
  it('tells a signed-in visitor outside the project why it cannot open, and opens the link after signing them out', async () => {
    const { env, sqlite } = await seededEnv({ APP_URL: ORIGIN });
    const app = createRouteApp(env, {
      '/api/auth/logout': logoutRoute,
      '/api/auth/share-link': shareLinkRoute,
      '/api/projects/:key/shares': sharesRoute,
    });
    const made = await app.request('/api/projects/TASK/shares', {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') },
      body: {},
    });
    sqlite.prepare('DELETE FROM project_members WHERE user_id = ?').run(userIdOf(sqlite, 'suzuki'));
    // The browser's cookie jar, holding only the session cookie the logout answer clears.
    let cookie = sessionCookieFor(sqlite, userIdOf(sqlite, 'suzuki'));
    const calls: string[] = [];
    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    Object.assign(globalThis, { window, document: window.document });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const res = await app.request(url, { method: init.method, headers: { Cookie: cookie, Origin: ORIGIN }, body });
      if (res.headers.getSetCookie().some((c) => c.startsWith('tasklog_session=;'))) cookie = '';
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    try {
      const { renderProjectShareEntry } = await import(entryModulePath);
      const main = window.document.querySelector('main')!;
      const { promise: opened, resolve } = Promise.withResolvers<string>();
      await renderProjectShareEntry(main, made.data.token, async (key: string) => resolve(key));
      assert.match(main.textContent, /ログイン中のアカウントはこのプロジェクトに参加していません/);
      main.querySelector('button')!.click();
      assert.equal(await opened, 'TASK');
      assert.deepEqual(calls, ['POST /api/auth/share-link', 'POST /api/auth/logout', 'POST /api/auth/share-link']);
    } finally {
      globalThis.fetch = fetch;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
    }
  });

  it('marks every write control with what a link needs to see it, and lets a view link drag nothing', async () => {
    const { env, sqlite } = await seededEnv({ STORAGE: createMemoryBucket(), APP_URL: ORIGIN });
    const app = createRouteApp(env, await loadApiRoutes());
    const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    const call = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: admin, body });
    const issueId = (await call('GET', '/api/issues/TASK-1')).data.issue.id;
    await call('POST', '/api/issues/TASK-1/comments', { content: 'a comment' });
    await call('POST', '/api/issues/TASK-1/relations', { related_issue_key: 'TASK-2' });
    await call('POST', '/api/projects/TASK/files/upload', { filename: 'a.txt', content_base64: 'eA==', issue_id: issueId });
    await call('POST', '/api/projects/TASK/wikis', { name: 'Home', content: 'home' });
    const doc = (await call('POST', '/api/projects/TASK/documents', { title: 'a page' })).data.document.id;

    const { window } = new JSDOM('<div id="subheader-left"></div><div id="subheader-right"></div><main></main>', { url: ORIGIN });
    const globals = {
      window,
      document: window.document,
      location: window.location,
      history: window.history,
      localStorage: window.localStorage,
    };
    const shims = { MutationObserver: window.MutationObserver, CSS: { escape: (v: string) => v }, fetch: globalThis.fetch };
    const saved = Object.keys({ ...globals, ...shims }).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    Object.assign(globalThis, globals, shims);
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const res = await call(init.method ?? 'GET', url, typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    const { state, api } = await import(apiModulePath);
    const savedState = { ...state };
    try {
      state.user = (await api('/api/bootstrap')).user;
      const main = window.document.querySelector('main')!;
      const seen = new Set<string>();
      const wrong: string[] = [];
      const check = (view: string) => {
        for (const [need, selectors] of Object.entries(NEEDS)) {
          for (const selector of selectors) {
            for (const el of window.document.querySelectorAll(selector)) {
              seen.add(selector);
              if (el.closest('[data-needs]')?.getAttribute('data-needs') !== need) wrong.push(`${view} ${selector}`);
            }
          }
        }
      };
      const render = async (view: string, fn: string, key: string, url: string) => {
        window.history.replaceState(null, '', url);
        state.projectMeta = await api(`/api/projects/${key.split('-')[0]}`);
        await (await import(`${viewsPath}/${view}.ts`))[fn](main, key);
        check(view);
      };
      await render('issue-detail', 'renderIssueDetail', 'TASK-1', '/view/TASK-1');
      Object.defineProperty(window, 'scrollY', { value: 200, configurable: true });
      window.dispatchEvent(new window.Event('scroll'));
      check('issue-detail scrolled');
      await render('issues', 'renderIssuesList', 'TASK', '/projects/TASK/issues');
      main.querySelector('tr[data-row-key]')!.click();
      for (let i = 0; i < 100 && !main.querySelector('#slide-status-sel'); i++) await Bun.sleep(5);
      check('issues slide');
      await render('board', 'renderBoard', 'TASK', '/projects/TASK/board');
      await render('gantt', 'renderGantt', 'TASK', '/projects/TASK/gantt');
      await render('wiki', 'renderWiki', 'TASK', '/projects/TASK/wiki?page=Home');
      await render('files', 'renderFiles', 'TASK', '/projects/TASK/files');
      await render('documents', 'renderDocuments', 'TASK', `/projects/TASK/docs?doc=${doc}`);
      await render('documents', 'renderDocuments', 'WEB', '/projects/WEB/docs');
      await render('project-home', 'renderProjectHome', 'TASK', '/projects/TASK');
      await render('issue-form', 'renderIssueForm', 'TASK', '/projects/TASK/add');
      assert.deepEqual(wrong, []);
      assert.deepEqual(
        Object.values(NEEDS)
          .flat()
          .filter((selector) => !seen.has(selector)),
        [],
        'every listed control was drawn'
      );

      state.user = { ...state.user, link: { id: 1, project_id: 1, project_key: 'TASK', can_edit: false } };
      await (await import(`${viewsPath}/board.ts`)).renderBoard(main, 'TASK');
      assert.deepEqual(
        [...new Set([...main.querySelectorAll('.board-card[data-issue-key]')].map((c) => c.getAttribute('draggable')))],
        ['false']
      );
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }

    const rules = parseTopLevelBlocks(readFileSync(`${import.meta.dirname}/../../src/css/tasklog.css`, 'utf8'));
    const hidden = rules.find((r) => r.body.includes('display: none !important') && r.header.includes('[data-needs='))!;
    const selectors = hidden.header.split(',').map((s) => s.trim());
    assert.ok(selectors.includes("body[data-share-link] [data-needs='member']"));
    assert.ok(selectors.includes("body[data-share-link='view'] [data-needs='edit']"));
    for (const [view, count] of Object.entries(WRITES)) {
      const source = readFileSync(`${import.meta.dirname}/../../src/views/${view}.ts`, 'utf8');
      assert.equal(
        source.match(/method: '(POST|PATCH|PUT|DELETE)'/g)?.length ?? 0,
        count,
        `${view}: mark any new write control with data-needs`
      );
    }
  });

  it('tells the person when deleting a link or reloading the list afterwards fails', async () => {
    const { env, sqlite } = await seededEnv({ APP_URL: ORIGIN });
    const app = createRouteApp(env, await loadApiRoutes());
    const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    for (let i = 0; i < 2; i++) await app.request('/api/projects/TASK/shares', { method: 'POST', headers: admin, body: {} });
    const { window } = new JSDOM('<main></main><div id="toast-root"></div>', { url: ORIGIN });
    const failing = new Set<string>();
    const globals = { window, document: window.document, location: window.location, confirm: () => true, fetch: globalThis.fetch };
    const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    Object.assign(globalThis, globals);
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (failing.has(method)) return Response.json({ error: { message: `${method} failed` } }, { status: 500 });
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      const res = await app.request(url, { method, headers: admin, body });
      return Response.json(res.data, { status: res.status });
    }) as typeof fetch;
    const { state } = await import(apiModulePath);
    const savedState = { ...state };
    try {
      const { renderProjectSettings } = await import(`${viewsPath}/settings.ts`);
      const main = window.document.querySelector('main')!;
      await renderProjectSettings(main, 'TASK', null, 'share');
      const toasts = () => [...window.document.querySelectorAll('#toast-root .error')].map((t) => t.textContent);
      for (const method of ['DELETE', 'GET']) {
        failing.clear();
        failing.add(method);
        main.querySelector('[data-unshare]')!.click();
        const deadline = Date.now() + 1000;
        while (!toasts().includes(`${method} failed`) && Date.now() < deadline) await Bun.sleep(5);
      }
      assert.deepEqual(toasts(), ['DELETE failed', 'GET failed']);
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
});
