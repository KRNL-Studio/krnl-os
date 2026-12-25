import { describeError, isCancel, keyOf, runExport, type Progress, type Target } from './runner';
import { indexedDbStaging, memoryStaging, type Run, type Staging } from './staging';
import type { ConvexReactClient } from '../backend/client';
import { activeHomeClient } from '@/homes/active';
import { homeRemoved } from '@/homes/scope';
import { pathOn } from '@/homes/transport';
import { holder } from '@/lib/awake';
import { errorText } from '@/lib/errors';
import { saveDownload, savedText, saveProblem, toastSaved, type Saved as SavedFile } from '@/lib/saveDownload';
import { toast } from 'sonner';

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
  | {
      kind: 'done';
      zipId: string;
      name: string;
      size: number;
      rows: number;
      warnings: string[];
      blob: Blob;
      /** How the last save went; null until the first one has answered. */
      download: Download | null;
      /** A save is under way: the app can take a while to write a large ZIP. */
      saving: boolean;
    };

/** Whether the ZIP was saved, and what to say about it: where it went, or why it was not saved. */
export type Download = { ok: true; text: string; file: SavedFile } | { ok: false; text: string };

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

/** The staged pages and the ZIP that is not saved yet are this page's own. */
const stay = holder();
const held = () => stay([...views.values()].some((v) => v.kind === 'running' || v.kind === 'done'));
const forget = (key: string) => {
  views.delete(key);
  held();
};
const set = (key: string, view: View) => {
  views.set(key, view);
  held();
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
    // so a screen that subscribes again straight away (a re-render, React's strict mode) keeps it. One that is still
    // saving, or that was not saved, is kept: the person may be off making room for it.
    queueMicrotask(() => {
      const view = viewOf(key);
      if (!listeners.get(key)?.size && view.kind === 'done' && !view.saving && view.download?.ok) forget(key);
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

/** Save the ZIP (src/lib/saveDownload.ts), and say how it went. */
export async function saveBlob(blob: Blob, name: string): Promise<Download> {
  try {
    const file = await saveDownload(blob, name);
    return { ok: true, text: savedText(file), file };
  } catch (error) {
    return { ok: false, text: saveProblem(error, (other) => `${name} was not saved. ${errorText(other)}`) };
  }
}

/** Save a finished export's ZIP, once at a time, and show how it went on its row, or in a toast when no row shows
 *  it any more. The staged pages go once it is saved. */
async function saveDone(key: string) {
  const view = viewOf(key);
  if (view.kind !== 'done' || view.saving) return;
  // Another window may have removed the home before Download again.
  if (homeRemoved(key)) {
    set(key, IDLE);
    return;
  }
  set(key, { ...view, saving: true });
  const download = await saveBlob(view.blob, view.name);
  const now = viewOf(key);
  if (now.kind !== 'done' || now.blob !== view.blob) return;
  // Said at once: a browser has already started the download, and the staged pages can go after.
  const told: View = { ...now, download, saving: false };
  set(key, told);
  if (download.ok && !view.download?.ok) {
    const { staging } = await stagingOf();
    await staging.clear(key, view.zipId).catch(() => {});
  }
  // Anything since (Done, or Download again while the pages were cleared) is the newer word on this export.
  if (viewOf(key) !== told || listeners.get(key)?.size) return;
  // Nothing shows it: say how it went here. A saved one is let go; one that was not is kept to save again. A browser
  // shows its own download, as it always did, so only the app says it saved one.
  if (download.ok) {
    forget(key);
    if (download.file.where === 'desktop') toastSaved(download.file);
  } else {
    toast.error(download.text);
  }
}

/** "Download again": save a finished export's ZIP once more. */
export const saveAgain = (key: string) => saveDone(key);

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
    set(key, {
      kind: 'done',
      zipId: done.zipId,
      name: done.name,
      size: done.blob.size,
      rows: Object.values(done.counts).reduce((a, b) => a + b, 0),
      warnings: done.warnings,
      blob: done.blob,
      download: null,
      saving: false,
    });
    // Its staged pages stay until it is saved, so one the app could not save can be built again after a reload.
    await saveDone(key);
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
