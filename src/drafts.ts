import { esc, formatRelativeTimeJa, ICONS } from './api.ts';

export const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_DEBOUNCE_MS = 400;
export const DRAFT_KEY_PREFIX = 'tasklog:draft:v1:';
const DEFAULT_DB_NAME = 'tasklog_drafts';
const DEFAULT_STORE_NAME = 'drafts';
const DB_VERSION = 1;

export interface DraftMeta {
  baseUpdatedAt?: string;
  baseVersion?: number;
}

export interface DraftRecord<T = Record<string, unknown>> {
  key: string;
  userId: string;
  scope: string;
  data: T;
  savedAt: number;
  baseUpdatedAt?: string;
  baseVersion?: number;
}

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface IndexedDbRequestLike<T = unknown> {
  readonly result: T;
  readonly error: unknown;
  onsuccess: ((ev: unknown) => unknown) | null;
  onerror: ((ev: unknown) => unknown) | null;
}

export interface IndexedDbOpenRequestLike extends IndexedDbRequestLike<IndexedDbDatabaseLike> {
  onupgradeneeded: ((ev: unknown) => unknown) | null;
  onblocked: ((ev: unknown) => unknown) | null;
}

export interface IndexedDbObjectStoreLike {
  put(value: unknown): IndexedDbRequestLike<unknown>;
  get(key: string): IndexedDbRequestLike<unknown>;
  delete(key: string): IndexedDbRequestLike<unknown>;
  getAll(): IndexedDbRequestLike<unknown[]>;
}

export interface IndexedDbTransactionLike {
  objectStore(name: string): IndexedDbObjectStoreLike;
  oncomplete?: ((ev: unknown) => unknown) | null;
  onabort?: ((ev: unknown) => unknown) | null;
  onerror?: ((ev: unknown) => unknown) | null;
}

export interface IndexedDbDatabaseLike {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options?: { keyPath?: string }): unknown;
  transaction(storeName: string, mode: 'readonly' | 'readwrite'): IndexedDbTransactionLike;
  close(): void;
  onversionchange: ((ev: unknown) => unknown) | null;
}

export interface IndexedDbFactoryLike {
  open(name: string, version?: number): IndexedDbOpenRequestLike;
}

export interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface VisibilityDocumentLike extends EventTargetLike {
  readonly visibilityState: string;
}

export interface DraftStatusTarget {
  innerHTML: string;
  readonly classList: { add(token: string): void; remove(token: string): void };
}

export interface DraftStoreOptions {
  indexedDB?: IndexedDbFactoryLike | null;
  localStorage?: StorageLike | null;
  now?: () => number;
  ttlMs?: number;
  dbName?: string;
  storeName?: string;
  onError?: (context: string, err: unknown) => void;
}

export type DraftUpdateResult<T> =
  { action: 'noop' } | { action: 'clear' } | { action: 'save'; data: T; meta?: DraftMeta; savedAt?: number };

export interface IssueEditDraft {
  summary?: string;
  description?: string;
  issue_type_id?: string;
  status_id?: string;
  priority_id?: string;
  assignee_id?: string;
  assignee_ids?: number[];
  reviewer_ids?: number[];
  ball_holder_id?: string;
  category_id?: string;
  milestone_id?: string;
  start_date?: string;
  due_date?: string;
  start_time?: string;
  due_time?: string;
  estimated_hours?: string;
  actual_hours?: string;
  parent_issue_id?: string;
  parent_label?: string;
  related_issue_keys?: string[];
  notify_user_ids?: number[];
  custom_fields?: Record<string, string>;
}

export interface DraftStore {
  save<T>(userId: string | number | null | undefined, scope: string, data: T, meta?: DraftMeta): Promise<DraftRecord<T> | null>;
  saveSyncFallback<T>(userId: string | number | null | undefined, scope: string, data: T, meta?: DraftMeta): DraftRecord<T> | null;
  load<T>(userId: string | number | null | undefined, scope: string): Promise<DraftRecord<T> | null>;
  update<T>(
    userId: string | number | null | undefined,
    scope: string,
    mutate: (current: DraftRecord<T> | null) => DraftUpdateResult<T>
  ): Promise<DraftRecord<T> | null>;
  updatePair<A, B>(
    userId: string | number | null | undefined,
    scopeA: string,
    scopeB: string,
    mutate: (currentA: DraftRecord<A> | null, currentB: DraftRecord<B> | null) => [DraftUpdateResult<A>, DraftUpdateResult<B>]
  ): Promise<[DraftRecord<A> | null, DraftRecord<B> | null]>;
  clear(userId: string | number | null | undefined, scope: string): Promise<void>;
  pruneExpired(): Promise<number>;
}

function normalizeUserId(userId: string | number | null | undefined): string {
  if (userId === null || userId === undefined) return 'anon';
  const trimmed = String(userId).trim();
  return trimmed.length > 0 ? trimmed : 'anon';
}

export function buildDraftKey(userId: string | number | null | undefined, scope: string): string {
  return `${DRAFT_KEY_PREFIX}${normalizeUserId(userId)}:${scope}`;
}

function isValidDraftRecord(value: unknown): value is DraftRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.key === 'string' &&
    typeof rec.userId === 'string' &&
    typeof rec.scope === 'string' &&
    typeof rec.savedAt === 'number' &&
    Number.isFinite(rec.savedAt) &&
    rec.data !== null &&
    typeof rec.data === 'object'
  );
}

function defaultOnError(context: string, err: unknown): void {
  console.warn(`[tasklog:drafts] ${context}:`, err);
}

function resolveBrowserIndexedDB(onError: (context: string, err: unknown) => void): IndexedDbFactoryLike | null {
  try {
    const g = globalThis as { indexedDB?: IndexedDbFactoryLike };
    return g.indexedDB ?? null;
  } catch (err) {
    onError('indexeddb-access', err);
    return null;
  }
}

function resolveBrowserLocalStorage(onError: (context: string, err: unknown) => void): StorageLike | null {
  try {
    const g = globalThis as { localStorage?: StorageLike };
    return g.localStorage ?? null;
  } catch (err) {
    onError('localstorage-access', err);
    return null;
  }
}

function idbRequest<T>(req: IndexedDbRequestLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function makeRecord<T>(
  userId: string | number | null | undefined,
  scope: string,
  data: T,
  nowMs: number,
  meta?: DraftMeta
): DraftRecord<T> {
  const uid = normalizeUserId(userId);
  const record: DraftRecord<T> = {
    key: buildDraftKey(uid, scope),
    userId: uid,
    scope,
    data,
    savedAt: nowMs,
  };
  if (meta?.baseUpdatedAt) record.baseUpdatedAt = meta.baseUpdatedAt;
  if (meta?.baseVersion !== undefined) record.baseVersion = meta.baseVersion;
  return record;
}

interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

const sharedStorageLocks = new WeakMap<object, Map<string, Promise<void>>>();
const fallbackLocks = new Map<string, Promise<void>>();

function lockMapFor(storage: StorageLike | null): Map<string, Promise<void>> {
  if (!storage) return fallbackLocks;
  let map = sharedStorageLocks.get(storage);
  if (!map) {
    map = new Map<string, Promise<void>>();
    sharedStorageLocks.set(storage, map);
  }
  return map;
}

function waitForIdbTx(tx: IndexedDbTransactionLike): Promise<void> {
  if (!('oncomplete' in tx)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const prevComplete = tx.oncomplete;
    const prevAbort = tx.onabort;
    const prevError = tx.onerror;
    tx.oncomplete = (ev) => {
      prevComplete?.(ev);
      resolve();
    };
    tx.onabort = (ev) => {
      prevAbort?.(ev);
      reject(new Error('IndexedDB transaction aborted'));
    };
    tx.onerror = (ev) => {
      prevError?.(ev);
      reject(new Error('IndexedDB transaction failed'));
    };
  });
}

export function createDraftStore(options: DraftStoreOptions = {}): DraftStore {
  const onError = options.onError ?? defaultOnError;
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? DRAFT_TTL_MS;
  const dbName = options.dbName ?? DEFAULT_DB_NAME;
  const storeName = options.storeName ?? DEFAULT_STORE_NAME;
  const idbFactory = options.indexedDB !== undefined ? options.indexedDB : resolveBrowserIndexedDB(onError);
  const storage = options.localStorage !== undefined ? options.localStorage : resolveBrowserLocalStorage(onError);
  const updateLocks = lockMapFor(storage);

  let dbPromise: Promise<IndexedDbDatabaseLike | null> | null = null;
  let idbUnavailable = !idbFactory;

  function openDb(): Promise<IndexedDbDatabaseLike | null> {
    if (idbUnavailable || !idbFactory) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IndexedDbDatabaseLike | null>((resolve) => {
      try {
        const req = idbFactory.open(dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          onError('idb-open', req.error ?? new Error('Failed to open IndexedDB'));
          idbUnavailable = true;
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          onError('idb-blocked', new Error('IndexedDB open blocked'));
          dbPromise = null;
          resolve(null);
        };
      } catch (err) {
        onError('idb-open-throw', err);
        idbUnavailable = true;
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function writeLocal<T>(record: DraftRecord<T>): boolean {
    if (!storage) return false;
    try {
      storage.setItem(record.key, JSON.stringify(record));
      return true;
    } catch (err) {
      onError('localstorage-write', err);
      return false;
    }
  }

  function removeLocal(key: string): void {
    if (!storage) return;
    try {
      storage.removeItem(key);
    } catch (err) {
      onError('localstorage-remove', err);
    }
  }

  function readLocal(key: string): DraftRecord | null {
    if (!storage) return null;
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch (err) {
      onError('localstorage-read', err);
      return null;
    }
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      onError('localstorage-corrupt-json', err);
      removeLocal(key);
      return null;
    }
    if (!isValidDraftRecord(parsed)) {
      onError('localstorage-invalid-record', new Error(`Invalid draft record at ${key}`));
      removeLocal(key);
      return null;
    }
    return parsed;
  }

  async function writeIdb<T>(record: DraftRecord<T>): Promise<boolean> {
    const db = await openDb();
    if (!db) return false;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const txDone = waitForIdbTx(tx);
      void txDone.catch(() => undefined);
      const store = tx.objectStore(storeName);
      await idbRequest(store.put(record));
      await txDone;
      return true;
    } catch (err) {
      onError('idb-write', err);
      return false;
    }
  }

  async function readIdb(key: string): Promise<DraftRecord | null> {
    const db = await openDb();
    if (!db) return null;
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const result: unknown = await idbRequest(store.get(key));
      if (result === undefined || result === null) return null;
      if (!isValidDraftRecord(result)) {
        onError('idb-invalid-record', new Error(`Invalid draft record in IndexedDB at ${key}`));
        await deleteIdb(key);
        return null;
      }
      return result;
    } catch (err) {
      onError('idb-read', err);
      return null;
    }
  }

  async function deleteIdb(key: string): Promise<void> {
    const db = await openDb();
    if (!db) return;
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const txDone = waitForIdbTx(tx);
      void txDone.catch(() => undefined);
      const store = tx.objectStore(storeName);
      await idbRequest(store.delete(key));
      await txDone;
    } catch (err) {
      onError('idb-delete', err);
    }
  }

  function isExpired(record: DraftRecord, currentMs: number): boolean {
    return currentMs - record.savedAt > ttlMs;
  }

  async function save<T>(
    userId: string | number | null | undefined,
    scope: string,
    data: T,
    meta?: DraftMeta
  ): Promise<DraftRecord<T> | null> {
    const record = makeRecord(userId, scope, data, now(), meta);
    return serializeKeysUpdate([record.key], async () => {
      const savedToIdb = await writeIdb(record);
      if (savedToIdb) {
        const liveLocal = readLocal(record.key);
        if (liveLocal && liveLocal.savedAt <= record.savedAt) removeLocal(record.key);
        return record;
      }
      const savedToLocal = writeLocal(record);
      return savedToLocal ? record : null;
    });
  }

  let syncSeq = 0;
  const syncTokens = new Map<string, number>();

  function saveSyncFallback<T>(
    userId: string | number | null | undefined,
    scope: string,
    data: T,
    meta?: DraftMeta
  ): DraftRecord<T> | null {
    const record = makeRecord(userId, scope, data, now(), meta);
    const saved = writeLocal(record);
    const snapshot = saved && storage ? storage.getItem(record.key) : null;
    const token = ++syncSeq;
    syncTokens.set(record.key, token);
    // Flush opportunistically only while this exact unload snapshot remains unconsumed and unreplaced.
    void serializeKeysUpdate([record.key], async () => {
      if (syncTokens.get(record.key) !== token) return;
      if (snapshot === null || storage?.getItem(record.key) !== snapshot) return;
      const savedToIdb = await writeIdb(record);
      if (savedToIdb && storage.getItem(record.key) === snapshot) removeLocal(record.key);
    });
    return saved ? record : null;
  }

  async function load<T>(userId: string | number | null | undefined, scope: string): Promise<DraftRecord<T> | null> {
    const key = buildDraftKey(userId, scope);
    const currentMs = now();
    const [idbRec, localRec] = await Promise.all([readIdb(key), Promise.resolve(readLocal(key))]);

    const validIdb = idbRec && !isExpired(idbRec, currentMs) ? idbRec : null;
    const validLocal = localRec && !isExpired(localRec, currentMs) ? localRec : null;

    if (idbRec && !validIdb) await deleteIdb(key);
    if (localRec && !validLocal) removeLocal(key);

    if (!validIdb && !validLocal) return null;
    const chosen = validIdb && validLocal ? (validLocal.savedAt >= validIdb.savedAt ? validLocal : validIdb) : (validIdb ?? validLocal)!;
    return chosen as DraftRecord<T>;
  }

  function serializeKeysUpdate<R>(keys: readonly string[], run: () => Promise<R>): Promise<R> {
    const ordered = [...new Set(keys)].sort();
    const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
    const step = (idx: number): Promise<R> => {
      if (idx >= ordered.length) return run();
      const k = ordered[idx];
      const enter = (): Promise<R> => (locks ? locks.request(k, () => step(idx + 1)) : step(idx + 1));
      const prev = updateLocks.get(k) ?? Promise.resolve();
      const res = prev.then(enter, enter);
      const tail = res.then(
        () => undefined,
        () => undefined
      );
      updateLocks.set(k, tail);
      void tail.finally(() => {
        if (updateLocks.get(k) === tail) updateLocks.delete(k);
      });
      return res;
    };
    return step(0);
  }

  function readValidLocal(key: string, currentMs: number): DraftRecord | null {
    const localRec = readLocal(key);
    if (!localRec) return null;
    if (isExpired(localRec, currentMs)) {
      removeLocal(key);
      return null;
    }
    return localRec;
  }

  function applyLocalActions(
    userId: string | number | null | undefined,
    entries: { key: string; scope: string; chosen: DraftRecord<unknown> | null; action: DraftUpdateResult<unknown> }[],
    allowPartialFallback: boolean
  ): (DraftRecord<unknown> | null)[] {
    const built = entries.map((e) =>
      e.action.action === 'save' ? makeRecord(userId, e.scope, e.action.data, e.action.savedAt ?? now(), e.action.meta) : null
    );
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].action.action === 'save' && !writeLocal(built[i]!)) {
        if (!allowPartialFallback) return entries.map(() => null);
        built[i] = null;
      }
    }
    return entries.map((e, i) => {
      if (e.action.action === 'noop') return e.chosen;
      if (e.action.action === 'clear') {
        removeLocal(e.key);
        return null;
      }
      return built[i];
    });
  }

  async function mutateScopes(
    userId: string | number | null | undefined,
    targetScopes: readonly string[],
    mutate: (currents: (DraftRecord<unknown> | null)[]) => DraftUpdateResult<unknown>[],
    opts: { fallbackToLocalOnIdbError: boolean }
  ): Promise<(DraftRecord<unknown> | null)[]> {
    const keys = targetScopes.map((s) => buildDraftKey(userId, s));
    return serializeKeysUpdate(keys, async () => {
      const db = await openDb();
      const currentMs = now();
      if (db) {
        try {
          const tx = db.transaction(storeName, 'readwrite');
          const txDone = waitForIdbTx(tx);
          void txDone.catch(() => undefined);
          const store = tx.objectStore(storeName);
          const raws = await Promise.all(keys.map((k) => idbRequest(store.get(k))));
          const validLocals = keys.map((k) => readValidLocal(k, currentMs));
          const idbEntries = raws.map((raw, idx) => {
            const idbRec = raw !== undefined && raw !== null && isValidDraftRecord(raw) ? raw : null;
            if (raw !== undefined && raw !== null && !idbRec) {
              onError('idb-invalid-record', new Error(`Invalid draft record in IndexedDB at ${keys[idx]}`));
            }
            const validIdb = idbRec && !isExpired(idbRec, currentMs) ? idbRec : null;
            const localRec = validLocals[idx];
            const chosen = validIdb && localRec ? (localRec.savedAt >= validIdb.savedAt ? localRec : validIdb) : (validIdb ?? localRec);
            return { raw, validIdb, chosen };
          });
          const actions = mutate(idbEntries.map((e) => e.chosen));
          const ops: Promise<unknown>[] = [];
          const records: (DraftRecord<unknown> | null)[] = [];
          let mutated = false;
          for (let i = 0; i < keys.length; i++) {
            const act = actions[i];
            if (act.action === 'noop') {
              if (idbEntries[i].raw !== undefined && idbEntries[i].raw !== null && !idbEntries[i].validIdb) {
                mutated = true;
                ops.push(idbRequest(store.delete(keys[i])));
              }
              records.push(idbEntries[i].chosen);
            } else if (act.action === 'clear') {
              mutated = true;
              records.push(null);
              ops.push(idbRequest(store.delete(keys[i])));
            } else {
              mutated = true;
              const rec = makeRecord(userId, targetScopes[i], act.data, act.savedAt ?? now(), act.meta);
              records.push(rec);
              ops.push(idbRequest(store.put(rec)));
            }
          }
          await Promise.all(ops);
          if (mutated) await txDone;
          // Clear localStorage mirrors only after IDB commits, and keep any newer concurrent local write.
          for (let i = 0; i < keys.length; i++) {
            const act = actions[i];
            if (act.action === 'noop') continue;
            const cutoff = act.action === 'save' ? records[i]!.savedAt : (idbEntries[i].chosen?.savedAt ?? 0);
            const liveLocal = readLocal(keys[i]);
            if (liveLocal && liveLocal.savedAt <= cutoff) removeLocal(keys[i]);
          }
          return records;
        } catch (err) {
          onError('idb-update', err);
          if (!opts.fallbackToLocalOnIdbError) return keys.map(() => null);
        }
      }

      const freshLocals = keys.map((k) => readValidLocal(k, currentMs));
      const actions = mutate(freshLocals);
      return applyLocalActions(
        userId,
        targetScopes.map((scope, i) => ({ key: keys[i], scope, chosen: freshLocals[i], action: actions[i] })),
        opts.fallbackToLocalOnIdbError
      );
    });
  }

  async function update<T>(
    userId: string | number | null | undefined,
    scope: string,
    mutate: (current: DraftRecord<T> | null) => DraftUpdateResult<T>
  ): Promise<DraftRecord<T> | null> {
    const [res] = await mutateScopes(userId, [scope], ([cur]) => [mutate((cur as DraftRecord<T> | null) ?? null)], {
      fallbackToLocalOnIdbError: true,
    });
    return (res as DraftRecord<T> | null) ?? null;
  }

  async function updatePair<A, B>(
    userId: string | number | null | undefined,
    scopeA: string,
    scopeB: string,
    mutate: (currentA: DraftRecord<A> | null, currentB: DraftRecord<B> | null) => [DraftUpdateResult<A>, DraftUpdateResult<B>]
  ): Promise<[DraftRecord<A> | null, DraftRecord<B> | null]> {
    const [resA, resB] = await mutateScopes(
      userId,
      [scopeA, scopeB],
      ([curA, curB]) => mutate((curA as DraftRecord<A> | null) ?? null, (curB as DraftRecord<B> | null) ?? null),
      { fallbackToLocalOnIdbError: false }
    );
    return [(resA as DraftRecord<A> | null) ?? null, (resB as DraftRecord<B> | null) ?? null];
  }

  async function clear(userId: string | number | null | undefined, scope: string): Promise<void> {
    const key = buildDraftKey(userId, scope);
    await serializeKeysUpdate([key], async () => {
      removeLocal(key);
      await deleteIdb(key);
    });
  }

  async function pruneExpired(): Promise<number> {
    const currentMs = now();
    let pruned = 0;

    if (storage) {
      try {
        const keys: string[] = [];
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          if (k && k.startsWith(DRAFT_KEY_PREFIX)) keys.push(k);
        }
        for (const k of keys) {
          const rec = readLocal(k);
          if (!rec) {
            pruned++;
          } else if (isExpired(rec, currentMs)) {
            removeLocal(k);
            pruned++;
          }
        }
      } catch (err) {
        onError('localstorage-prune', err);
      }
    }

    const db = await openDb();
    if (db) {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const all: unknown[] = await idbRequest(store.getAll());
        for (const item of all) {
          if (!isValidDraftRecord(item)) continue;
          if (isExpired(item, currentMs)) {
            await idbRequest(store.delete(item.key));
            pruned++;
          }
        }
      } catch (err) {
        onError('idb-prune', err);
      }
    }

    return pruned;
  }

  return { save, saveSyncFallback, load, update, updatePair, clear, pruneExpired };
}

export const draftStore = createDraftStore();

export const issueEditDraftScope = (issueKey: string): string => `issue-edit:${issueKey}`;
export const issueEditDescPatchScope = (issueKey: string): string => `issue-edit-desc:${issueKey}`;

export function mergeIssueDescIntoDraft(
  existing: DraftRecord<IssueEditDraft> | null,
  description: string,
  fallbackMeta?: DraftMeta
): { data: IssueEditDraft; meta: DraftMeta } {
  const metaSource = existing ?? fallbackMeta;
  return {
    data: { ...existing?.data, description },
    meta: {
      ...(metaSource?.baseUpdatedAt ? { baseUpdatedAt: metaSource.baseUpdatedAt } : {}),
      ...(metaSource?.baseVersion !== undefined ? { baseVersion: metaSource.baseVersion } : {}),
    },
  };
}

/** Loads `issue-edit:<key>` and folds in any newer unload description patch atomically. */
export async function loadIssueEditDraft(
  userId: string | number | null | undefined,
  issueKey: string,
  store: DraftStore = draftStore
): Promise<DraftRecord<IssueEditDraft> | null> {
  const [merged] = await store.updatePair<IssueEditDraft, { description?: unknown }>(
    userId,
    issueEditDraftScope(issueKey),
    issueEditDescPatchScope(issueKey),
    (current, patch) => {
      if (!patch || typeof patch.data.description !== 'string') {
        return [{ action: 'noop' }, { action: 'noop' }];
      }
      if (current && current.savedAt > patch.savedAt) {
        return [{ action: 'noop' }, { action: 'clear' }];
      }
      const { data, meta } = mergeIssueDescIntoDraft(current, patch.data.description, {
        baseUpdatedAt: patch.baseUpdatedAt,
        baseVersion: patch.baseVersion,
      });
      // Preserve the patch timestamp so a concurrently written newer patch stays strictly newer.
      return [{ action: 'save', data, meta, savedAt: patch.savedAt }, { action: 'clear' }];
    }
  );
  return merged;
}

let pruneScheduled = false;
function scheduleInitialPrune(store: Pick<DraftStore, 'pruneExpired'>): void {
  if (pruneScheduled || store !== draftStore) return;
  pruneScheduled = true;
  void store.pruneExpired();
}

export type DraftSessionStore<T> = Pick<DraftStore, 'clear' | 'pruneExpired'> & {
  save(userId: string | number | null | undefined, scope: string, data: T, meta?: DraftMeta): Promise<DraftRecord<T> | null>;
  saveSyncFallback(userId: string | number | null | undefined, scope: string, data: T, meta?: DraftMeta): DraftRecord<T> | null;
};

export interface DraftSessionOptions<T> {
  userId: string | number | null | undefined;
  scope: string;
  getData: () => T;
  isDirty: (data: T) => boolean;
  getMeta?: () => DraftMeta;
  store?: DraftSessionStore<T>;
  debounceMs?: number;
  onSaved?: (record: DraftRecord<T>) => void;
  onCleared?: () => void;
  windowTarget?: EventTargetLike | null;
  documentTarget?: VisibilityDocumentLike | null;
}

export interface DraftSession {
  schedule(): void;
  flush(syncOnly?: boolean): Promise<void>;
  clear(): Promise<void>;
  dispose(): void;
}

export function createDraftSession<T>(options: DraftSessionOptions<T>): DraftSession {
  const store = options.store ?? draftStore;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const g = globalThis as { window?: EventTargetLike; document?: VisibilityDocumentLike };
  const win = options.windowTarget !== undefined ? options.windowTarget : (g.window ?? null);
  const doc = options.documentTarget !== undefined ? options.documentTarget : (g.document ?? null);

  scheduleInitialPrune(store);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const isDisposed = () => disposed;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  async function flush(syncOnly = false): Promise<void> {
    if (isDisposed()) return;
    cancelTimer();
    const data = options.getData();
    if (!options.isDirty(data)) {
      await store.clear(options.userId, options.scope);
      if (!isDisposed()) options.onCleared?.();
      return;
    }
    const meta = options.getMeta?.();
    if (syncOnly) {
      const rec = store.saveSyncFallback(options.userId, options.scope, data, meta);
      if (rec) options.onSaved?.(rec);
      return;
    }
    const rec = await store.save(options.userId, options.scope, data, meta);
    if (rec && !isDisposed()) options.onSaved?.(rec);
  }

  function schedule(): void {
    if (disposed) return;
    cancelTimer();
    timer = setTimeout(() => {
      timer = null;
      void flush(false);
    }, debounceMs);
  }

  async function clear(): Promise<void> {
    cancelTimer();
    await store.clear(options.userId, options.scope);
    options.onCleared?.();
  }

  const onBeforeUnload = () => {
    void flush(true);
  };
  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'hidden') {
      void flush(true);
    }
  };
  const onNavigate = () => {
    void flush(true);
    dispose();
  };

  if (win) {
    win.addEventListener('beforeunload', onBeforeUnload);
    win.addEventListener('tasklog:navigate', onNavigate);
    win.addEventListener('popstate', onNavigate);
  }
  if (doc) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    cancelTimer();
    if (win) {
      win.removeEventListener('beforeunload', onBeforeUnload);
      win.removeEventListener('tasklog:navigate', onNavigate);
      win.removeEventListener('popstate', onNavigate);
    }
    if (doc) {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  }

  return { schedule, flush, clear, dispose };
}

export function draftBannerHtml(opts: { savedAt?: number; serverChanged?: boolean; discardBtnId: string }): string {
  const timeText = opts.savedAt ? ` (${esc(formatRelativeTimeJa(new Date(opts.savedAt).toISOString()))})` : '';
  const staleNote = opts.serverChanged ? ' サーバー上で新しい更新があります。' : '';
  return `
    <div class="draft-restored-banner" role="status">
      <div class="draft-restored-text">
        <span class="draft-restored-icon">${ICONS.clock}</span>
        <span>下書きを復元しました${timeText}${esc(staleNote)}</span>
      </div>
      <button type="button" class="btn btn-xs" id="${esc(opts.discardBtnId)}">破棄して最新に戻す</button>
    </div>
  `;
}

export function draftStatusHtml(id: string): string {
  return `<span class="draft-status-indicator" id="${esc(id)}" role="status" aria-live="polite"></span>`;
}

export function setDraftStatus(el: DraftStatusTarget | null, status: 'idle' | 'saved'): void {
  if (!el) return;
  if (status === 'saved') {
    el.innerHTML = `${ICONS.check} <span>下書き保存済み</span>`;
    el.classList.add('is-visible');
  } else {
    el.innerHTML = '';
    el.classList.remove('is-visible');
  }
}
