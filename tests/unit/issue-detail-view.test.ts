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

describe('the issue detail view', () => {
  it('shows hours stored as text as text', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    sqlite
      .prepare("UPDATE issues SET estimated_hours = ?, actual_hours = ? WHERE issue_key = 'TASK-1'")
      .run('<b class="estimated">8</b>', '<b class="actual">2</b>');
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const { data } = await app.request('/api/issues/TASK-1', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } });

    const { window } = new JSDOM('<main></main>');
    const fetch = globalThis.fetch;
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    const g = globalThis as Record<string, unknown>;
    const prevMutationObserver = g.MutationObserver;
    Object.assign(globalThis, { window, document: window.document, MutationObserver: window.MutationObserver });
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    globalThis.fetch = (async (url: string) => Response.json(url === '/api/issues/TASK-1' ? data : { share: null })) as typeof fetch;
    try {
      const { renderIssueDetail } = await import(issueDetailModulePath);
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');
      assert.ok(main.textContent!.includes('<b class="estimated">8</b> h'));
      assert.ok(main.textContent!.includes('<b class="actual">2</b> h'));
      assert.equal(main.querySelectorAll('b.estimated, b.actual').length, 0);
    } finally {
      globalThis.fetch = fetch;
      g.MutationObserver = prevMutationObserver;
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }
  });

  it('omits unedited due_date on comment submit and keeps form time drafts when opening inline description', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/issues/:key': issueRoute });
    const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
    const { data } = await app.request('/api/issues/TASK-1', { headers });

    const { window } = new JSDOM('<main></main>');
    const fetchOrig = globalThis.fetch;
    const sanitize = Object.getOwnPropertyDescriptor(DOMPurify, 'sanitize');
    const g = globalThis as Record<string, unknown>;
    const prev = { FormData: g.FormData, localStorage: g.localStorage, location: g.location, MutationObserver: g.MutationObserver };
    const mem = new Map<string, string>();
    const localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
      key: (n: number) => [...mem.keys()][n] ?? null,
      get length() {
        return mem.size;
      },
    };
    const idbRecords = new Map<string, unknown>();
    let idbQueue = Promise.resolve();
    const indexedDB = {
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          close: () => undefined,
          onversionchange: null,
          transaction: (_store: string, mode: string) => {
            // Queue readwrite transactions sequentially like IndexedDB so single-tx read-modify-write is atomic.
            let releaseTx!: () => void;
            const prevLock = idbQueue;
            const myGate = new Promise<void>((r) => {
              releaseTx = r;
            });
            if (mode === 'readwrite') idbQueue = prevLock.then(() => myGate);
            let pending = 0;
            const makeReq = <T>(work: () => T) => {
              pending++;
              const req = {
                result: undefined as T,
                error: null as unknown,
                onsuccess: null as null | (() => void),
                onerror: null as null | (() => void),
              };
              void (mode === 'readwrite' ? prevLock : Promise.resolve()).then(() => {
                queueMicrotask(() => {
                  try {
                    req.result = work();
                    req.onsuccess?.();
                  } catch (err) {
                    req.error = err;
                    req.onerror?.();
                  } finally {
                    pending--;
                    queueMicrotask(() => {
                      if (pending === 0) releaseTx();
                    });
                  }
                });
              });
              return req;
            };
            return {
              objectStore: () => ({
                get: (k: string) => makeReq(() => structuredClone(idbRecords.get(k))),
                put: (v: unknown) => {
                  const rec = v as { key: string };
                  return makeReq(() => {
                    idbRecords.set(rec.key, structuredClone(v));
                    return rec.key;
                  });
                },
                delete: (k: string) => makeReq(() => void idbRecords.delete(k)),
                getAll: () => makeReq(() => [...idbRecords.values()].map((r) => structuredClone(r))),
              }),
            };
          },
        };
        const req = {
          result: db,
          error: null,
          onupgradeneeded: null,
          onsuccess: null as null | (() => void),
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    Object.assign(globalThis, {
      window,
      document: window.document,
      FormData: window.FormData,
      location: window.location,
      localStorage,
      MutationObserver: window.MutationObserver,
    });
    Object.defineProperty(DOMPurify, 'sanitize', Object.getOwnPropertyDescriptor(DOMPurify(window), 'sanitize')!);
    const postedBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url === '/api/issues/TASK-1/comments') {
        postedBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return Response.json({ commentId: 1 });
      }
      if (url === '/api/issues/TASK-1' && init?.method === 'PATCH') {
        const patchBody = JSON.parse(String(init.body || '{}')) as { description?: string };
        if (typeof patchBody.description === 'string') data.issue.description = patchBody.description;
        return Response.json({ issue: data.issue });
      }
      return Response.json(url === '/api/issues/TASK-1' ? data : { share: null });
    }) as typeof fetch;
    const apiPath = '../../src/api.ts';
    const draftsPath = '../../src/drafts.ts';
    const { state } = (await import(apiPath)) as { state: { user: unknown; projectMeta: unknown } };
    const { createDraftStore, draftStore, loadIssueEditDraft } = (await import(draftsPath)) as {
      createDraftStore: (opts?: unknown) => Record<string, unknown>;
      loadIssueEditDraft: (
        u: number,
        k: string
      ) => Promise<{ data: Record<string, unknown>; baseUpdatedAt?: string; baseVersion?: number } | null>;
      draftStore: {
        save(u: number, s: string, d: Record<string, unknown>, m?: Record<string, unknown>): Promise<unknown>;
        load(u: number, s: string): Promise<{ data: Record<string, unknown>; baseUpdatedAt?: string; baseVersion?: number } | null>;
      };
    };
    const prevState = { user: state.user, projectMeta: state.projectMeta };
    const origDraftStore = { ...draftStore };
    Object.assign(draftStore, createDraftStore({ indexedDB, localStorage }));
    try {
      state.user = { id: 1, role: 'admin' };
      state.projectMeta = { project: { subtasking_enabled: true }, statuses: [], members: [], resolutions: [], milestones: [] };
      const initialVersion = data.issue.updated_at;
      await draftStore.save(
        1,
        'issue-edit:TASK-1',
        {
          summary: data.issue.summary,
          description: data.issue.description || '',
          due_time: '18:00',
        },
        { baseUpdatedAt: initialVersion, baseVersion: 7 }
      );
      // A saved comment draft without due_date_edited must not assert due_date.
      data.issue.due_date = '2026-12-20';
      data.issue.due_time = '18:00';
      data.issue.updated_at = '2026-12-10 09:00:00.000';
      await draftStore.save(1, 'issue-comment:TASK-1', { content: 'メモ', due_date: '' });

      const { renderIssueDetail } = await import(issueDetailModulePath);
      const main = window.document.querySelector('main')!;
      await renderIssueDetail(main, 'TASK-1');

      const cmForm = main.querySelector('#detail-comment-form') as unknown as { dispatchEvent(e: Event): void };
      cmForm.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(postedBodies.length, 1);
      assert.equal(postedBodies[0].content, 'メモ');
      assert.equal('due_date' in postedBodies[0], false);

      await draftStore.save(1, 'issue-comment:TASK-1', { content: '期限変更', due_date: '2026-12-25', due_date_edited: true });
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#detail-comment-form') as unknown as { dispatchEvent(e: Event): void }).dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true })
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(postedBodies[1]?.due_date, '2026-12-25');

      // Tab B saves to IndexedDB (removing localStorage), then Tab A edits inline description and navigates away.
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      await draftStore.save(1, 'issue-edit:TASK-1', { summary: 'Tab B件名', due_time: '19:00' }, { baseVersion: 7 });
      const descTa = main.querySelector('#inline-desc-ta') as unknown as { value: string; dispatchEvent(e: Event): void };
      descTa.value = `${String(data.issue.description || '')} 更新`;
      descTa.dispatchEvent(new window.Event('input', { bubbles: true }));
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      const beforeMerge = await draftStore.load(1, 'issue-edit:TASK-1');
      if (!beforeMerge) throw new Error('expected untouched IDB edit draft');
      assert.deepEqual(
        [beforeMerge.data.summary, beforeMerge.data.due_time, beforeMerge.baseVersion, beforeMerge.baseUpdatedAt],
        ['Tab B件名', '19:00', 7, undefined]
      );
      const merged = await loadIssueEditDraft(1, 'TASK-1');
      if (!merged) throw new Error('expected merged edit draft');
      assert.deepEqual(
        [merged.data.summary, merged.data.due_time, merged.data.description, merged.baseVersion, merged.baseUpdatedAt],
        ['Tab B件名', '19:00', descTa.value, 7, undefined]
      );

      // Untouched restored description must neither overwrite a newer concurrent draft nor clear it on navigation.
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      await draftStore.save(
        1,
        'issue-edit:TASK-1',
        { summary: 'Tab B件名', description: 'Tab B最新', due_time: '20:00' },
        { baseVersion: 8 }
      );
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      const untouched = await loadIssueEditDraft(1, 'TASK-1');
      if (!untouched) throw new Error('expected concurrent draft intact');
      assert.deepEqual([untouched.data.description, untouched.data.due_time, untouched.baseVersion], ['Tab B最新', '20:00', 8]);

      // Explicit discard executes atomically in IndexedDB and preserves concurrent form time drafts.
      await draftStore.save(1, 'issue-edit:TASK-1', { description: '破棄対象' }, { baseUpdatedAt: initialVersion });
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      await Promise.all([
        draftStore.save(1, 'issue-edit:TASK-1', { summary: '並行更新', due_time: '21:15' }, { baseVersion: 9 }),
        (async () => (main.querySelector('#inline-desc-discard-btn') as unknown as { click(): void }).click())(),
      ]);
      await new Promise((r) => setTimeout(r, 30));
      const afterDiscard = await draftStore.load(1, 'issue-edit:TASK-1');
      if (!afterDiscard) throw new Error('expected concurrent draft preserved across discard');
      assert.deepEqual([afterDiscard.data.summary, afterDiscard.data.due_time, afterDiscard.baseVersion], ['並行更新', '21:15', 9]);

      // Backspacing to server text leaves another tab's newer description untouched, and saving inline desc keeps form drafts.
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      const ta2 = main.querySelector('#inline-desc-ta') as unknown as { value: string; dispatchEvent(e: Event): void };
      ta2.value = `${String(data.issue.description || '')} 下書き`;
      ta2.dispatchEvent(new window.Event('input', { bubbles: true }));
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      const ta3 = main.querySelector('#inline-desc-ta') as unknown as { value: string; dispatchEvent(e: Event): void };
      await draftStore.save(
        1,
        'issue-edit:TASK-1',
        { summary: '並行更新', description: '別タブ説明', due_time: '22:00' },
        { baseVersion: 10 }
      );
      ta3.value = String(data.issue.description || '');
      ta3.dispatchEvent(new window.Event('input', { bubbles: true }));
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      const ownCheck = await draftStore.load(1, 'issue-edit:TASK-1');
      if (!ownCheck) throw new Error('expected other tab description preserved');
      assert.deepEqual([ownCheck.data.description, ownCheck.data.due_time], ['別タブ説明', '22:00']);

      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      (main.querySelector('#inline-desc-ta') as unknown as { value: string }).value = '保存本文';
      (main.querySelector('#inline-desc-form') as unknown as { dispatchEvent(e: Event): void }).dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true })
      );
      await new Promise((r) => setTimeout(r, 30));
      const afterSave = await draftStore.load(1, 'issue-edit:TASK-1');
      if (!afterSave) throw new Error('expected form time draft preserved on inline save');
      if (afterSave.data.description !== '保存本文' || afterSave.data.due_time !== '22:00' || afterSave.baseVersion !== 10)
        throw new Error('expected saved inline desc');
      assert.deepEqual([afterSave.data.description, afterSave.data.due_time, afterSave.baseVersion], ['保存本文', '22:00', 10]);

      // After autosave commits in tab A, leaving without editing again must not write an older unload patch over tab B.
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      const ta4 = main.querySelector('#inline-desc-ta') as unknown as { value: string; dispatchEvent(e: Event): void };
      ta4.value = '自動保存済み本文';
      ta4.dispatchEvent(new window.Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 460));
      await draftStore.save(1, 'issue-edit:TASK-1', { description: '別タブ新規', due_time: '23:15' }, { baseVersion: 11 });
      (main.querySelector('#toggle-meta-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      const noStalePatch = await loadIssueEditDraft(1, 'TASK-1');
      if (!noStalePatch) throw new Error('expected newer tab B draft untouched after autosave and flush');
      assert.deepEqual([noStalePatch.data.description, noStalePatch.data.due_time, noStalePatch.baseVersion], ['別タブ新規', '23:15', 11]);

      // Typing while an in-flight clear awaits storage keeps the new edit dirty and flushable on navigation.
      await draftStore.save(1, 'issue-edit:TASK-1', { description: '変更前' }, { baseVersion: 11 });
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      const ta5 = main.querySelector('#inline-desc-ta') as unknown as { value: string; dispatchEvent(e: Event): void };
      ta5.value = String(data.issue.description || '');
      ta5.dispatchEvent(new window.Event('input', { bubbles: true }));
      window.dispatchEvent(new window.Event('beforeunload'));
      ta5.value = '追いかけ編集';
      ta5.dispatchEvent(new window.Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await loadIssueEditDraft(1, 'TASK-1'))?.data.description, '追いかけ編集');

      // An older autosave in flight when another tab writes a newer unload patch must not outrank that patch.
      await renderIssueDetail(main, 'TASK-1');
      (main.querySelector('#inline-edit-desc-btn') as unknown as { click(): void }).click();
      await new Promise((r) => setTimeout(r, 20));
      const ta6 = main.querySelector('#inline-desc-ta') as unknown as { value: string; dispatchEvent(e: Event): void };
      const origUpdatePair = (draftStore as unknown as { updatePair: (...a: unknown[]) => Promise<unknown> }).updatePair;
      let wroteNewerPatch = false;
      (draftStore as unknown as { updatePair: (...a: unknown[]) => Promise<unknown> }).updatePair = async (...args: unknown[]) => {
        if (!wroteNewerPatch) {
          wroteNewerPatch = true;
          await new Promise((r) => setTimeout(r, 10));
          (draftStore as unknown as { saveSyncFallback(u: number, s: string, d: Record<string, unknown>): unknown }).saveSyncFallback(
            1,
            'issue-edit-desc:TASK-1',
            { description: '別タブ後発パッチ' }
          );
        }
        return origUpdatePair(...args);
      };
      ta6.value = '先行自動保存';
      ta6.dispatchEvent(new window.Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 480));
      (draftStore as unknown as { updatePair: (...a: unknown[]) => Promise<unknown> }).updatePair = origUpdatePair;
      window.dispatchEvent(new window.Event('tasklog:navigate'));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await loadIssueEditDraft(1, 'TASK-1'))?.data.description, '別タブ後発パッチ');

      // Edit form trims padded stored dates so <input type="date"> renders a valid value.
      const issueFormModulePath = '../../src/views/issue-form.ts';
      const { renderIssueForm } = (await import(issueFormModulePath)) as {
        renderIssueForm: (c: typeof main, p: string, k?: string) => Promise<void>;
      };
      data.issue.due_date = ' 2031-05-05 ';
      data.issue.due_time = '';
      state.projectMeta = {
        project: { subtasking_enabled: true },
        statuses: [{ id: 1, name: '未対応', color: '#E5484D' }],
        issueTypes: [{ id: 1, name: 'タスク', color: '#1C7ED6' }],
        members: [],
        categories: [],
        milestones: [],
        templates: [],
        customFields: [],
      };
      await renderIssueForm(main, 'TASK', 'TASK-1');
      assert.equal((main.querySelector('input[name="due_date"]') as unknown as { value: string }).value, '2031-05-05');
    } finally {
      Object.assign(draftStore, origDraftStore);
      state.user = prevState.user;
      state.projectMeta = prevState.projectMeta;
      globalThis.fetch = fetchOrig;
      Object.assign(globalThis, prev);
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');
      if (sanitize) Object.defineProperty(DOMPurify, 'sanitize', sanitize);
      else Reflect.deleteProperty(DOMPurify, 'sanitize');
    }
  });
});
