import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';

// Computed paths keep the root type check out of client modules, which have their own tsconfig with DOM types.
const draftsModulePath = '../../src/drafts.ts';
const conflictModulePath = '../../src/conflict-modal.ts';

interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface FakeIdbRequest<T = unknown> {
  result: T;
  error: unknown;
  onsuccess: ((ev: unknown) => unknown) | null;
  onerror: ((ev: unknown) => unknown) | null;
}

function createMemoryStorage(opts: { failSet?: boolean; failGet?: boolean } = {}): StorageLike & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    get length() {
      return raw.size;
    },
    key(index: number) {
      return [...raw.keys()][index] ?? null;
    },
    getItem(key: string) {
      if (opts.failGet) throw new Error('Storage read blocked');
      return raw.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (opts.failSet) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      raw.set(key, value);
    },
    removeItem(key: string) {
      raw.delete(key);
    },
  };
}

function createFakeIndexedDB(opts: { failOpen?: boolean; failPut?: boolean; abortTx?: () => boolean; onGet?: (key: string) => void } = {}) {
  const records = new Map<string, unknown>();
  let txQueue = Promise.resolve();

  function makeTx() {
    let pending = 0;
    let hadError = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let release!: () => void;
    const prev = txQueue;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    txQueue = prev.then(() => gate);
    const snapshot = new Map(records);
    const tx = {
      oncomplete: null as ((ev: unknown) => unknown) | null,
      onabort: null as ((ev: unknown) => unknown) | null,
      onerror: null as ((ev: unknown) => unknown) | null,
      objectStore: () => store,
    };
    const settle = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (pending > 0) return;
        if (hadError || opts.abortTx?.()) {
          records.clear();
          for (const [k, v] of snapshot) records.set(k, v);
          tx.onabort?.({});
        } else {
          tx.oncomplete?.({});
        }
        release();
      }, 0);
    };
    function makeRequest<T>(executor: () => T): FakeIdbRequest<T> {
      pending++;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      const req: FakeIdbRequest<T> = {
        result: undefined as T,
        error: null,
        onsuccess: null,
        onerror: null,
      };
      void prev.then(() => {
        queueMicrotask(() => {
          try {
            req.result = executor();
            req.onsuccess?.({});
          } catch (err) {
            hadError = true;
            req.error = err;
            req.onerror?.({});
          } finally {
            pending--;
            settle();
          }
        });
      });
      return req;
    }
    const store = {
      put(value: unknown) {
        return makeRequest(() => {
          if (opts.failPut) {
            const err = new Error('QuotaExceededError');
            err.name = 'QuotaExceededError';
            throw err;
          }
          const entry = value as { key: string };
          records.set(entry.key, structuredClone(value));
          return entry.key;
        });
      },
      get(key: string) {
        return makeRequest(() => {
          opts.onGet?.(key);
          const found = records.get(key);
          return found === undefined ? undefined : structuredClone(found);
        });
      },
      delete(key: string) {
        return makeRequest(() => {
          records.delete(key);
          return undefined;
        });
      },
      getAll() {
        return makeRequest(() => [...records.values()].map((item) => structuredClone(item)));
      },
    };
    return tx;
  }

  const fakeDb = {
    objectStoreNames: {
      contains: () => true,
    },
    createObjectStore: () => makeTx().objectStore(),
    transaction: () => makeTx(),
    close: () => {},
    onversionchange: null,
  };

  const factory = {
    open() {
      const req = {
        result: fakeDb,
        error: null as unknown,
        onupgradeneeded: null as ((ev: unknown) => unknown) | null,
        onsuccess: null as ((ev: unknown) => unknown) | null,
        onerror: null as ((ev: unknown) => unknown) | null,
        onblocked: null as ((ev: unknown) => unknown) | null,
      };
      queueMicrotask(() => {
        if (opts.failOpen) {
          req.error = new Error('IndexedDB unavailable');
          req.onerror?.({});
          return;
        }
        req.onupgradeneeded?.({});
        req.onsuccess?.({});
      });
      return req;
    },
  };

  return { factory, records };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, listener: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      for (const listener of listeners.get(type) ?? []) {
        listener();
      }
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe('draft store persistence', () => {
  it('saves, loads, isolates by userId and scope, and clears drafts in IndexedDB', async () => {
    const { buildDraftKey, createDraftStore } = await import(draftsModulePath);
    const idb = createFakeIndexedDB();
    const local = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const errors: string[] = [];

    const store = createDraftStore({
      indexedDB: idb.factory,
      localStorage: local,
      now: () => clock,
      onError: (ctx: string) => errors.push(ctx),
    });

    const saved = await store.save(
      1,
      'issue-edit:TASK-1',
      { summary: '下書き件名', description: '本文テキスト' },
      { baseUpdatedAt: '2026-12-08 08:00:00' }
    );
    assert.ok(saved);
    assert.equal(saved.key, buildDraftKey(1, 'issue-edit:TASK-1'));
    assert.equal(idb.records.size, 1);
    assert.equal(local.raw.size, 0);

    const loaded = await store.load(1, 'issue-edit:TASK-1');
    assert.ok(loaded);
    assert.deepEqual(loaded.data, { summary: '下書き件名', description: '本文テキスト' });
    assert.equal(loaded.baseUpdatedAt, '2026-12-08 08:00:00');

    // Different user or scope cannot read user 1's draft.
    assert.equal(await store.load(2, 'issue-edit:TASK-1'), null);
    assert.equal(await store.load(1, 'issue-comment:TASK-1'), null);

    // Sync fallback writes a newer draft to localStorage, and load() returns the fresher one.
    clock += 500;
    store.saveSyncFallback(1, 'issue-edit:TASK-1', { summary: '終了直前の編集', description: '最新本文' });
    const latest = await store.load(1, 'issue-edit:TASK-1');
    assert.equal(latest.data.summary, '終了直前の編集');

    await store.clear(1, 'issue-edit:TASK-1');
    assert.equal(await store.load(1, 'issue-edit:TASK-1'), null);
    assert.equal(idb.records.size, 0);
    assert.equal(local.raw.size, 0);
    assert.deepEqual(errors, []);
  });

  it('falls back to localStorage automatically when IndexedDB is unavailable or fails', async () => {
    const { createDraftStore } = await import(draftsModulePath);
    const failingIdb = createFakeIndexedDB({ failOpen: true });
    const local = createMemoryStorage();
    const errors: string[] = [];

    const store = createDraftStore({
      indexedDB: failingIdb.factory,
      localStorage: local,
      onError: (ctx: string) => errors.push(ctx),
    });

    const saved = await store.save('u1', 'wiki-edit:42', { name: '設計', content: '# 見出し' }, { baseVersion: 3 });
    assert.ok(saved);
    assert.equal(local.raw.size, 1);
    assert.ok(errors.includes('idb-open'));

    const loaded = await store.load('u1', 'wiki-edit:42');
    assert.ok(loaded);
    assert.deepEqual(loaded.data, { name: '設計', content: '# 見出し' });
    assert.equal(loaded.baseVersion, 3);

    // Also test write-time fallback when IDB opens fine but put fails (e.g. quota exceeded).
    const quotaIdb = createFakeIndexedDB({ failPut: true });
    const local2 = createMemoryStorage();
    const errors2: string[] = [];
    const store2 = createDraftStore({
      indexedDB: quotaIdb.factory,
      localStorage: local2,
      onError: (ctx: string) => errors2.push(ctx),
    });

    const saved2 = await store2.save('u2', 'doc-edit:7', { title: '仕様書', content: 'メモ' });
    assert.ok(saved2);
    assert.ok(errors2.includes('idb-write'));
    assert.equal((await store2.load('u2', 'doc-edit:7')).data.title, '仕様書');
  });

  it('degrades to safe no-op and logs errors when storage is unavailable or quota is exceeded', async () => {
    const { createDraftStore } = await import(draftsModulePath);
    const quotaStorage = createMemoryStorage({ failSet: true });
    const errors: string[] = [];
    const store = createDraftStore({
      indexedDB: null,
      localStorage: quotaStorage,
      onError: (ctx: string) => errors.push(ctx),
    });

    const saved = await store.save(1, 'issue-new:TASK', { summary: '保存不可テスト' });
    assert.equal(saved, null);
    assert.ok(errors.includes('localstorage-write'));
    assert.equal(await store.load(1, 'issue-new:TASK'), null);
    await store.clear(1, 'issue-new:TASK');

    // Completely unavailable storage (both null) works as no-op without throwing.
    const noopStore = createDraftStore({ indexedDB: null, localStorage: null });
    assert.equal(await noopStore.save(1, 'issue-new:TASK', { summary: 'x' }), null);
    assert.equal(await noopStore.load(1, 'issue-new:TASK'), null);
    assert.equal(await noopStore.pruneExpired(), 0);
  });

  it('recovers cleanly from corrupt JSON or malformed records in storage', async () => {
    const { buildDraftKey, createDraftStore } = await import(draftsModulePath);
    const local = createMemoryStorage();
    const idb = createFakeIndexedDB();
    const errors: string[] = [];
    const store = createDraftStore({
      indexedDB: idb.factory,
      localStorage: local,
      onError: (ctx: string) => errors.push(ctx),
    });

    const badJsonKey = buildDraftKey(1, 'issue-comment:TASK-9');
    local.raw.set(badJsonKey, '{not valid json!!!');
    assert.equal(await store.load(1, 'issue-comment:TASK-9'), null);
    assert.equal(local.raw.has(badJsonKey), false);
    assert.ok(errors.includes('localstorage-corrupt-json'));

    const badShapeKey = buildDraftKey(1, 'wiki-new:TASK');
    local.raw.set(badShapeKey, JSON.stringify({ key: badShapeKey, savedAt: 'not-a-number', data: null }));
    assert.equal(await store.load(1, 'wiki-new:TASK'), null);
    assert.equal(local.raw.has(badShapeKey), false);
    assert.ok(errors.includes('localstorage-invalid-record'));

    const badIdbKey = buildDraftKey(1, 'doc-edit:99');
    idb.records.set(badIdbKey, { key: badIdbKey, data: 'not-an-object', savedAt: NaN });
    assert.equal(await store.load(1, 'doc-edit:99'), null);
    assert.equal(idb.records.has(badIdbKey), false);
    assert.ok(errors.includes('idb-invalid-record'));
  });

  it('expires stale drafts after 14 days on load and via pruneExpired', async () => {
    const { buildDraftKey, createDraftStore, DRAFT_TTL_MS } = await import(draftsModulePath);
    const idb = createFakeIndexedDB();
    const local = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const store = createDraftStore({
      indexedDB: idb.factory,
      localStorage: local,
      now: () => clock,
      ttlMs: DRAFT_TTL_MS,
    });

    await store.save(1, 'issue-new:TASK', { summary: '古い下書き' });
    local.raw.set(
      buildDraftKey(1, 'doc-edit:3'),
      JSON.stringify({
        key: buildDraftKey(1, 'doc-edit:3'),
        userId: '1',
        scope: 'doc-edit:3',
        data: { title: '古いドキュメント' },
        savedAt: clock,
      })
    );
    local.raw.set('unrelated_key', 'keep-me');

    // Just before 14 days: still valid.
    clock += DRAFT_TTL_MS - 1000;
    assert.equal((await store.load(1, 'issue-new:TASK')).data.summary, '古い下書き');

    // Save a fresh draft before advancing past 14 days for the old ones.
    await store.save(1, 'wiki-new:TASK', { name: '新しい下書き' });

    // Cross the 14-day TTL boundary for the first two drafts.
    clock += 2000;
    assert.equal(await store.load(1, 'issue-new:TASK'), null);
    assert.equal(idb.records.has(buildDraftKey(1, 'issue-new:TASK')), false);

    const pruned = await store.pruneExpired();
    assert.equal(pruned, 1);
    assert.equal(local.raw.has(buildDraftKey(1, 'doc-edit:3')), false);
    assert.equal(local.raw.get('unrelated_key'), 'keep-me');
    assert.equal((await store.load(1, 'wiki-new:TASK')).data.name, '新しい下書き');
  });
});

describe('draft auto-save session', () => {
  it('debounces saves, flushes on beforeunload and hidden visibilitychange, clears when clean, and disposes listeners', async () => {
    const { createDraftSession, createDraftStore } = await import(draftsModulePath);
    const local = createMemoryStorage();
    const store = createDraftStore({ indexedDB: null, localStorage: local });
    const win = createFakeEventTarget();
    const doc = Object.assign(createFakeEventTarget(), { visibilityState: 'visible' });

    let value = '';
    let savedCalls = 0;
    let clearedCalls = 0;

    const session = createDraftSession({
      userId: 5,
      scope: 'issue-comment:TASK-2',
      store,
      debounceMs: 25,
      getData: () => ({ content: value }),
      isDirty: (d: { content: string }) => d.content.trim().length > 0,
      onSaved: () => {
        savedCalls++;
      },
      onCleared: () => {
        clearedCalls++;
      },
      windowTarget: win,
      documentTarget: doc,
    });

    assert.equal(win.count('beforeunload'), 1);
    assert.equal(doc.count('visibilitychange'), 1);

    // Rapid typing coalesces into one debounced save.
    value = '一文字';
    session.schedule();
    value = '下書きのテスト';
    session.schedule();
    assert.equal(savedCalls, 0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(savedCalls, 1);
    assert.equal((await store.load(5, 'issue-comment:TASK-2')).data.content, '下書きのテスト');

    // visibilitychange to visible does not flush, hidden flushes immediately.
    value = 'タブ切替前のテキスト';
    doc.visibilityState = 'visible';
    doc.dispatch('visibilitychange');
    assert.equal(savedCalls, 1);

    doc.visibilityState = 'hidden';
    doc.dispatch('visibilitychange');
    assert.equal(savedCalls, 2);
    assert.equal((await store.load(5, 'issue-comment:TASK-2')).data.content, 'タブ切替前のテキスト');

    // beforeunload flushes synchronously.
    value = '閉じる直前のテキスト';
    win.dispatch('beforeunload');
    assert.equal(savedCalls, 3);
    assert.equal((await store.load(5, 'issue-comment:TASK-2')).data.content, '閉じる直前のテキスト');

    // Clearing text removes draft on flush.
    value = '   ';
    await session.flush();
    assert.equal(clearedCalls, 1);
    assert.equal(await store.load(5, 'issue-comment:TASK-2'), null);

    session.dispose();
    assert.equal(win.count('beforeunload'), 0);
    assert.equal(doc.count('visibilitychange'), 0);
  });

  it('serializes localStorage updates and merges unload description patches without dropping newer or unpersisted edits', async () => {
    const { createDraftStore, loadIssueEditDraft } = await import(draftsModulePath);
    const sharedMem = createMemoryStorage();
    const tabA = createDraftStore({ indexedDB: null, localStorage: sharedMem });
    const tabB = createDraftStore({ indexedDB: null, localStorage: sharedMem });
    await Promise.all([
      tabA.update(1, 'issue-edit:TASK-1', (cur: { data?: Record<string, unknown> } | null) => ({
        action: 'save',
        data: { ...cur?.data, summary: '並行A' },
      })),
      tabB.update(1, 'issue-edit:TASK-1', (cur: { data?: Record<string, unknown> } | null) => ({
        action: 'save',
        data: { ...cur?.data, due_time: '18:00' },
      })),
    ]);
    const localMerged = await tabA.load(1, 'issue-edit:TASK-1');
    assert.deepEqual([localMerged?.data.summary, localMerged?.data.due_time], ['並行A', '18:00']);

    let tick = 1000;
    let injectOnGet = true;
    const midReadStorage = createMemoryStorage();
    const idbWithHook = createFakeIndexedDB({
      onGet(key) {
        if (injectOnGet && key.endsWith(':issue-edit-desc:TASK-1')) {
          injectOnGet = false;
          tick = 2000;
          baseStore.saveSyncFallback(1, 'issue-edit-desc:TASK-1', { description: 'patch-B' });
        }
      },
    });
    const baseStore = createDraftStore({ indexedDB: idbWithHook.factory, localStorage: midReadStorage, now: () => tick });
    await baseStore.save(1, 'issue-edit-desc:TASK-1', { description: 'patch-A' });
    const folded = await loadIssueEditDraft(1, 'TASK-1', baseStore);
    assert.equal(folded?.data.description, 'patch-B');
    // Allow queued opportunistic IDB sync from saveSyncFallback to drain and verify it did not resurrect the consumed patch.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await baseStore.load(1, 'issue-edit-desc:TASK-1'), null);

    // Same-millisecond saveSyncFallback A then B before async sync drains must persist B, never overwrite with A.
    const sameMsIdb = createFakeIndexedDB();
    const sameMsMem = createMemoryStorage();
    const sameMsStore = createDraftStore({
      indexedDB: sameMsIdb.factory,
      localStorage: sameMsMem,
      now: () => 1000,
    });
    sameMsStore.saveSyncFallback(1, 'issue-edit-desc:TASK-1', { description: 'patch-A' });
    sameMsStore.saveSyncFallback(1, 'issue-edit-desc:TASK-1', { description: 'patch-B' });
    await new Promise((r) => setTimeout(r, 20));
    const finalPatch = await sameMsStore.load(1, 'issue-edit-desc:TASK-1');
    assert.equal(finalPatch?.data.description, 'patch-B');
    assert.equal(sameMsMem.raw.size, 0);

    // On a fixed clock, two parallel restores with an intervening patch still preserve the latest edit.
    const fixedStore = createDraftStore({
      indexedDB: createFakeIndexedDB().factory,
      localStorage: createMemoryStorage(),
      now: () => 1000,
    });
    await fixedStore.save(1, 'issue-edit-desc:TASK-1', { description: 'patch-1' });
    await Promise.all([
      loadIssueEditDraft(1, 'TASK-1', fixedStore),
      fixedStore.save(1, 'issue-edit-desc:TASK-1', { description: 'patch-2' }),
      loadIssueEditDraft(1, 'TASK-1', fixedStore),
    ]);
    assert.equal((await loadIssueEditDraft(1, 'TASK-1', fixedStore))?.data.description, 'patch-2');

    // Transaction abort or dual quota failure keeps both the localStorage draft and the unload patch intact.
    let shouldAbort = false;
    const abortIdb = createFakeIndexedDB({ abortTx: () => shouldAbort });
    const abortStorage = createMemoryStorage();
    const abortStore = createDraftStore({
      indexedDB: abortIdb.factory,
      localStorage: abortStorage,
      now: () => tick,
      onError: () => {},
    });
    tick = 1000;
    await createDraftStore({ indexedDB: null, localStorage: abortStorage, now: () => tick }).save(1, 'issue-edit:TASK-1', {
      summary: 'ローカル件名',
      due_time: '17:30',
    });
    tick = 2000;
    abortStore.saveSyncFallback(1, 'issue-edit-desc:TASK-1', { description: 'keep-me' });
    shouldAbort = true;
    assert.equal(await loadIssueEditDraft(1, 'TASK-1', abortStore), null);
    shouldAbort = false;
    const recovered = await loadIssueEditDraft(1, 'TASK-1', abortStore);
    assert.deepEqual(
      [recovered?.data.summary, recovered?.data.due_time, recovered?.data.description],
      ['ローカル件名', '17:30', 'keep-me']
    );

    const failMem = createMemoryStorage();
    const failIdb = createFakeIndexedDB({ failPut: true });
    let quotaFail = false;
    const quotaStorage = {
      ...failMem,
      setItem: (k: string, v: string) => {
        if (quotaFail) throw new Error('QuotaExceededError');
        failMem.setItem(k, v);
      },
    };
    const quotaStore = createDraftStore({ indexedDB: failIdb.factory, localStorage: quotaStorage, onError: () => {} });
    quotaStore.saveSyncFallback(1, 'issue-edit-desc:TASK-1', { description: 'keep-me' });
    await new Promise((r) => setTimeout(r, 20));
    quotaFail = true;
    let unhandled = 0;
    const trackUnhandled = () => {
      unhandled++;
    };
    process.on('unhandledRejection', trackUnhandled);
    try {
      assert.equal(await loadIssueEditDraft(1, 'TASK-1', quotaStore), null);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', trackUnhandled);
    }
    assert.equal(unhandled, 0);
    quotaFail = false;
    assert.equal((await quotaStore.load(1, 'issue-edit-desc:TASK-1'))?.data.description, 'keep-me');
  });
});

describe('conflict detection and diff helpers', () => {
  it('identifies structured 409 CONFLICT errors distinctly from other errors', async () => {
    const { isConflictError } = await import(conflictModulePath);
    const conflictErr = Object.assign(new Error('conflict'), {
      status: 409,
      code: 'CONFLICT',
      current: { id: 1, updated_at: '2026-12-08 08:10:00' },
    });
    assert.equal(isConflictError(conflictErr), true);

    const dupNameErr = Object.assign(new Error('duplicate name'), {
      status: 409,
      code: 'ERROR',
    });
    assert.equal(isConflictError(dupNameErr), false);

    const badReqErr = Object.assign(new Error('bad request'), {
      status: 400,
      code: 'CONFLICT',
      current: { id: 1 },
    });
    assert.equal(isConflictError(badReqErr), false);
    assert.equal(isConflictError('not an error'), false);
  });

  it('aligns identical and changed lines side-by-side', async () => {
    const { diffLines } = await import(conflictModulePath);
    const rows = diffLines('line 1\nlocal line\nline 3', 'line 1\nserver line\nserver extra\nline 3');
    assert.deepEqual(rows[0], { localText: 'line 1', serverText: 'line 1', localKind: 'same', serverKind: 'same' });
    assert.deepEqual(rows[1], { localText: 'local line', serverText: 'server line', localKind: 'changed', serverKind: 'changed' });
    assert.deepEqual(rows[2], { localText: null, serverText: 'server extra', localKind: 'empty', serverKind: 'changed' });
    assert.deepEqual(rows[3], { localText: 'line 3', serverText: 'line 3', localKind: 'same', serverKind: 'same' });
  });
});
