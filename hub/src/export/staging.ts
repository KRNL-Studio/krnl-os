import { homeRemoved } from '@/homes/scope';
import type { ExportPlan } from '../../shared/exportFormat';

/*
 * Where an export waits while it is taken. The server keeps no job and no ZIP, so the pages already fetched
 * are kept here, in the browser, together with the cursor each stopped at. A tab that is reloaded or closed
 * picks up from that cursor instead of starting again. Nothing here leaves the browser.
 */

export type Phase = 'tables' | 'files' | 'building';

/** One export in progress: where it has got to, and what it has fetched so far. */
export type Run = {
  /** What it is an export of: `workspace:<id>` or `me:<user id>`. There is one run for each. */
  key: string;
  scope: 'workspace' | 'personal';
  workspaceId?: string;
  startedAt: number;
  /** Set when building the ZIP, so a late save cannot clear another window's pages. */
  zipId?: string;
  plan: ExportPlan;
  phase: Phase;
  /** The table being read, as an index into `plan.tables`, and the cursor its next page starts at. */
  table: number;
  cursor: string | null;
  counts: Record<string, number>;
  warnings: string[];
  /** Warnings beyond the first few hundred, which are counted and not kept. */
  moreWarnings: number;
  /** Markdown files made so far, by path. */
  texts: string[];
  attachments: { storageId: string; name: string }[];
  /** Chunks written so far; the next one is numbered with it. */
  seq: number;
  stagedMessages?: boolean;
};

export type ThreadRef = { key: string; parent?: string; author?: string; channelDir?: string };
export type StagedMessage = {
  row: { _id: string; _creationTime: number; createdAt?: number; body: string; kind: string };
  thread: ThreadRef;
};

/** A piece of the export. A message is kept with enough information to render it at the end. */
export type Chunk = { path: string; seq: number } & (
  { kind: 'text'; text: string } | { kind: 'file'; blob: Blob } | { kind: 'messages'; messages: StagedMessage[] }
);

// Older exports staged Blob objects directly. Keep reading them so an export can still resume.
type StoredChunk = Chunk | { kind: 'file'; path: string; seq: number; bytes: ArrayBuffer; contentType: string };

export interface Staging {
  load(key: string): Promise<Run | null>;
  /** Saves the run and its new chunks together, so a reload never finds the cursor ahead of the data. */
  save(run: Run, chunks?: Chunk[]): Promise<void>;
  /** Saves a rewound run and discards chunks from its restarted table together. */
  rewind(run: Run, first: number): Promise<void>;
  /** The chunks of one path, in the order they were written. */
  read(run: Run, path: string): AsyncIterable<Chunk>;
  /** Whether anything is staged under a path. */
  has(run: Run, path: string): Promise<boolean>;
  /** Forgets a run and its pages. After a save, only if they still belong to that ZIP. */
  clear(key: string, zipId?: string): Promise<void>;
  /** Forgets every run whose key starts with `prefix` (a removed home's, src/homes/scope.ts), and what they fetched. */
  clearPrefix(prefix: string): Promise<void>;
}

/** Staging in memory, for tests and for a browser that has no IndexedDB. */
export function memoryStaging(): Staging & { runs: Map<string, Run>; chunks: Map<string, Chunk[]> } {
  const runs = new Map<string, Run>();
  const chunks = new Map<string, Chunk[]>();
  const at = (key: string, path: string) => `${key}\n${path}`;
  return {
    runs,
    chunks,
    async load(key) {
      if (homeRemoved(key)) return null;
      const run = runs.get(key);
      return run ? structuredClone(run) : null;
    },
    async save(run, add = []) {
      checkHome(run.key);
      runs.set(run.key, structuredClone(run));
      for (const c of add) {
        const k = at(run.key, c.path);
        chunks.set(k, [...(chunks.get(k) ?? []), c]);
      }
    },
    async rewind(run, first) {
      checkHome(run.key);
      for (const [key, parts] of chunks) {
        if (!key.startsWith(`${run.key}\n`)) continue;
        const kept = parts.filter((c) => c.seq < first);
        if (kept.length) chunks.set(key, kept);
        else chunks.delete(key);
      }
      runs.set(run.key, structuredClone(run));
    },
    async *read(run, path) {
      for (const c of chunks.get(at(run.key, path)) ?? []) yield c;
    },
    async has(run, path) {
      return (chunks.get(at(run.key, path))?.length ?? 0) > 0;
    },
    async clear(key, zipId) {
      if (zipId !== undefined && runs.get(key)?.zipId !== zipId) return;
      runs.delete(key);
      for (const k of [...chunks.keys()]) if (k.startsWith(`${key}\n`)) chunks.delete(k);
    },
    async clearPrefix(prefix) {
      for (const k of [...runs.keys()]) if (k.startsWith(prefix)) runs.delete(k);
      for (const k of [...chunks.keys()]) if (k.startsWith(prefix)) chunks.delete(k);
    },
  };
}

const DB = 'krnl-os-export';
const RUNS = 'runs';
const CHUNKS = 'chunks';

const failed = (e: DOMException | null) => e ?? new Error('The browser could not save the export');
const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(failed(request.error));
  });
const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(failed(tx.error));
    tx.onabort = () => reject(failed(tx.error));
  });

/** Whether this browser can keep an export between visits. */
export const canStage = () => typeof indexedDB !== 'undefined';

/** Deletes every export this browser kept, finished or not. Signing out calls it, so a stopped export does not
 *  leave a workspace's rows behind on a shared computer. It waits a moment at most: the page is about to go. */
export function forgetExports(): Promise<void> {
  if (!canStage()) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, 1500);
    try {
      const request = indexedDB.deleteDatabase(DB);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Staging in IndexedDB. A chunk is keyed by its run, its path and its number, so a path reads back in order. */
export function indexedDbStaging(): Staging {
  let opened: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(RUNS, { keyPath: 'key' });
        request.result.createObjectStore(CHUNKS, { keyPath: ['key', 'path', 'seq'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Let go when something wants the database deleted or upgraded: signing out deletes it (forgetExports), and
        // an open connection here, in this tab or another, would block that and leave a workspace's rows behind.
        // The next call opens it again.
        db.onversionchange = () => {
          db.close();
          opened = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(failed(request.error));
      request.onblocked = () => reject(new Error('Close the other KRNL OS tabs and try again'));
    }).catch((e) => {
      opened = null;
      throw e;
    }));
  return {
    async load(key) {
      if (homeRemoved(key)) return null;
      const db = await open();
      return ((await done(db.transaction(RUNS).objectStore(RUNS).get(key))) as Run | undefined) ?? null;
    },
    async save(run, add = []) {
      checkHome(run.key);
      // WebKit can reject a Blob in IndexedDB. Read its bytes before opening the write transaction.
      const stored = await Promise.all(
        add.map(async (chunk): Promise<StoredChunk> => {
          if (chunk.kind !== 'file') return chunk;
          const { blob, ...file } = chunk;
          return { ...file, bytes: await blob.arrayBuffer(), contentType: blob.type };
        }),
      );
      const db = await open();
      const tx = db.transaction([RUNS, CHUNKS], 'readwrite');
      const complete = finished(tx);
      const runs = tx.objectStore(RUNS);
      let removed = false;
      // Check removal once this write transaction holds the lock on both stores, so a concurrent
      // clearPrefix either finishes first (and this aborts) or waits and deletes what we write.
      const probe = runs.get(run.key);
      probe.onsuccess = () => {
        if (homeRemoved(run.key)) {
          removed = true;
          tx.abort();
          return;
        }
        const chunks = tx.objectStore(CHUNKS);
        for (const c of stored) chunks.put({ ...c, key: run.key });
        runs.put(run);
      };
      probe.onerror = () => tx.abort();
      try {
        await complete;
      } catch (e) {
        if (removed) throw new Error('This home has been removed.');
        throw e;
      }
    },
    async rewind(run, first) {
      checkHome(run.key);
      const db = await open();
      const tx = db.transaction([RUNS, CHUNKS], 'readwrite');
      const complete = finished(tx);
      const chunks = tx.objectStore(CHUNKS);
      const range = IDBKeyRange.bound([run.key, '', 0], [run.key, '￿', Number.MAX_SAFE_INTEGER]);
      const keysReq = chunks.getAllKeys(range);
      let removed = false;
      keysReq.onsuccess = () => {
        if (homeRemoved(run.key)) {
          removed = true;
          tx.abort();
          return;
        }
        for (const key of keysReq.result) {
          if (Array.isArray(key) && Number(key[2]) >= first) chunks.delete(key);
        }
        tx.objectStore(RUNS).put(run);
      };
      keysReq.onerror = () => tx.abort();
      try {
        await complete;
      } catch (e) {
        if (removed) throw new Error('This home has been removed.');
        throw e;
      }
    },
    async *read(run, path) {
      const db = await open();
      // One at a time, in key order, so a long file is never all in memory at once.
      const range = IDBKeyRange.bound([run.key, path, 0], [run.key, path, Number.MAX_SAFE_INTEGER]);
      let from: IDBKeyRange = range;
      for (;;) {
        const next = await new Promise<StoredChunk | null>((resolve, reject) => {
          const request = db.transaction(CHUNKS).objectStore(CHUNKS).openCursor(from);
          request.onsuccess = () => resolve(request.result ? (request.result.value as StoredChunk) : null);
          request.onerror = () => reject(failed(request.error));
        });
        if (!next) return;
        if ('bytes' in next) {
          const { bytes, contentType, ...file } = next;
          yield { ...file, blob: new Blob([bytes], { type: contentType }) };
        } else yield next;
        from = IDBKeyRange.bound([run.key, path, next.seq], [run.key, path, Number.MAX_SAFE_INTEGER], true, false);
      }
    },
    async has(run, path) {
      const db = await open();
      const range = IDBKeyRange.bound([run.key, path, 0], [run.key, path, Number.MAX_SAFE_INTEGER]);
      return (await done(db.transaction(CHUNKS).objectStore(CHUNKS).count(range))) > 0;
    },
    async clear(key, zipId) {
      const db = await open();
      const tx = db.transaction([RUNS, CHUNKS], 'readwrite');
      const runs = tx.objectStore(RUNS);
      const remove = () => {
        runs.delete(key);
        tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([key, '', 0], [key, '￿', Number.MAX_SAFE_INTEGER]));
      };
      if (zipId === undefined) remove();
      else {
        // Hold both stores while checking ownership and deleting the pages.
        const probe = runs.get(key);
        probe.onsuccess = () => {
          if (probe.result?.zipId === zipId) remove();
        };
      }
      await finished(tx);
    },
    async clearPrefix(prefix) {
      if (!prefix) throw new Error('A prefix names whose exports to forget.');
      const db = await open();
      const tx = db.transaction([RUNS, CHUNKS], 'readwrite');
      // Every key that starts with the prefix sorts between it and the prefix followed by the last character.
      tx.objectStore(RUNS).delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      tx.objectStore(CHUNKS).delete(IDBKeyRange.bound([prefix], [`${prefix}\uffff`]));
      await finished(tx);
    },
  };
}

/** Forget the exports a removed home left staged in this browser. */
export async function forgetStagedExports(prefix: string, staging: Staging | null = canStage() ? indexedDbStaging() : null) {
  try {
    await staging?.clearPrefix(prefix);
  } catch {
    throw new Error('Could not delete unfinished exports. Close other KRNL OS windows and try again.');
  }
}

function checkHome(key: string) {
  if (homeRemoved(key)) throw new Error('This home has been removed.');
}
