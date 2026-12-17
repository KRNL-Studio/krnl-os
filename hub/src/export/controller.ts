import { describeError, isCancel, keyOf, runExport, type Progress, type Target } from './runner';
import { indexedDbStaging, memoryStaging, type Run, type Staging } from './staging';
import type { ConvexReactClient } from '../backend/client';
import { activeHomeClient } from '@/homes/active';
import { homeRemoved } from '@/homes/scope';
import { pathOn } from '@/homes/transport';

/*
 * The exports this tab is taking, kept outside any screen so that one carries on when the person moves round
 * Settings or the app. A reload ends the tab's copy; what was staged stays in the browser (staging.ts) and the
 * next visit offers to resume it.
 */

/** What an export in this browser looks like to a screen. */
export type View =
  | { kind: 'idle'; saved: Saved | null }
  | { kind: 'running'; progress: Progress }
  | { kind: 'error'; message: string; saved: Saved | null }
  | { kind: 'done'; name: string; size: number; rows: number; warnings: string[]; blob: Blob };

/** An export that was stopped part way, found in staging. */
export type Saved = { startedAt: number; tables: number; tableIndex: number; files: number };

const IDLE: View = { kind: 'idle', saved: null };
const views = new Map<string, View>();
const controllers = new Map<string, AbortController>();
const listeners = new Map<string, Set<() => void>>();
let staging: Promise<{ staging: Staging; keeps: boolean }> | null = null;

/** Staging in IndexedDB when this browser lets a page use it, otherwise in memory, which cannot be resumed. */
export function stagingOf() {
  return (staging ??= (async () => {
    try {
      if (typeof indexedDB === 'undefined') throw new Error('no IndexedDB');
      const found = indexedDbStaging();
      await found.load('probe');
      return { staging: found, keeps: true };
    } catch {
      return { staging: memoryStaging(), keeps: false };
    }
  })());
}

const set = (key: string, view: View) => {
  views.set(key, view);
  listeners.get(key)?.forEach((f) => f());
};

export const viewOf = (key: string): View => views.get(key) ?? IDLE;

export function subscribe(key: string, listener: () => void) {
  if (!listeners.has(key)) listeners.set(key, new Set());
  listeners.get(key)!.add(listener);
  return () => {
    listeners.get(key)?.delete(listener);
    // The finished ZIP is kept for "Download again" only while its row is on screen. Once nothing shows it (Settings
    // was left), it is let go, so a large export does not sit in memory until the tab closes. Checked a moment later,
    // so a screen that subscribes again straight away (a re-render, React's strict mode) keeps it.
    queueMicrotask(() => {
      if (!listeners.get(key)?.size && viewOf(key).kind === 'done') views.delete(key);
    });
  };
}

const savedOf = (run: Run | null): Saved | null =>
  run
    ? {
        startedAt: run.startedAt,
        tables: run.plan.tables.length,
        tableIndex: Math.min(run.table, run.plan.tables.length),
        files: run.attachments.length,
      }
    : null;

/** Looks in staging for an export that was stopped, and shows it. Does nothing while one is running. */
export async function look(key: string) {
  const current = viewOf(key);
  if (current.kind === 'running' || current.kind === 'done') return;
  if (homeRemoved(key)) {
    set(key, IDLE);
    return;
  }
  const { staging } = await stagingOf();
  const run = await staging.load(key).catch(() => null);
  if (viewOf(key).kind === 'running') return;
  set(key, current.kind === 'error' ? { ...current, saved: savedOf(run) } : { kind: 'idle', saved: savedOf(run) });
}

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // The browser needs the address a moment longer than the click.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

type Query = (ref: never, args: Record<string, unknown>) => Promise<unknown>;

/** How an export fetches its files: a remote home's through that home's own transport, signed for it alone
 *  and stopped if it closes; the Local home's from the page's own address, as always. */
export function fileFetcher(client: ConvexReactClient | null) {
  return async (url: string, signal: AbortSignal): Promise<Blob> => {
    let response: Response;
    if (client?.transport.remote) {
      response = await client.fetch(pathOn(client.transport.origin, url), { signal });
    } else {
      // The link names the server's public address. The page's own address reaches the same server.
      const link = new URL(url, location.origin);
      response = await fetch(`${location.origin}${link.pathname}${link.search}`, { signal });
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  };
}

/**
 * Starts an export, or with `fresh` false carries on from the staged one. The ZIP downloads when it is
 * built, and the staged pages are then dropped.
 */
export async function start(target: Target, query: Query, { fresh }: { fresh: boolean }) {
  // The home this export is from, taken before anything is awaited: a home switched mid-way stops it.
  const client = activeHomeClient();
  const key = keyOf(target, client?.homeId);
  if (viewOf(key).kind === 'running' || client?.isClosed || homeRemoved(key)) return;
  const controller = new AbortController();
  controllers.set(key, controller);
  const stopWithHome = client?.onClose(() => controller.abort());
  set(key, {
    kind: 'running',
    progress: {
      phase: 'starting',
      tables: 0,
      tableIndex: 0,
      table: null,
      rows: 0,
      files: 0,
      filesDone: 0,
      waiting: false,
    },
  });
  const { staging } = await stagingOf();
  try {
    if (fresh) await staging.clear(key);
    const done = await runExport(
      target,
      {
        query: query as never,
        staging,
        fetchFile: fileFetcher(client),
      },
      controller.signal,
      (progress) => {
        if (viewOf(key).kind === 'running') set(key, { kind: 'running', progress });
      },
    );
    if (controller.signal.aborted || client?.isClosed || homeRemoved(key)) {
      await staging.clear(key).catch(() => {});
      set(key, IDLE);
      return;
    }
    saveBlob(done.blob, done.name);
    await staging.clear(key).catch(() => {});
    set(key, {
      kind: 'done',
      name: done.name,
      size: done.blob.size,
      rows: Object.values(done.counts).reduce((a, b) => a + b, 0),
      warnings: done.warnings,
      blob: done.blob,
    });
    // Finished while Settings was not open: it has downloaded, and nothing will unsubscribe to let the ZIP go.
    if (!listeners.get(key)?.size) views.delete(key);
  } catch (e) {
    if (isCancel(e) || controller.signal.aborted || client?.isClosed || homeRemoved(key)) {
      await staging.clear(key).catch(() => {});
      set(key, IDLE);
    } else {
      const run = await staging.load(key).catch(() => null);
      set(key, { kind: 'error', message: describeError(e), saved: savedOf(run) });
    }
  } finally {
    stopWithHome?.();
    controllers.delete(key);
  }
}

/** Stops an export that is running, and forgets what it had fetched. */
export function cancel(key: string) {
  controllers.get(key)?.abort();
}

/** Forgets a stopped export. */
export async function discard(key: string) {
  const { staging } = await stagingOf();
  await staging.clear(key).catch(() => {});
  set(key, IDLE);
}

export function reset(key: string) {
  set(key, IDLE);
}
