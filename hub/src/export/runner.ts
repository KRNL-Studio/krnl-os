import { ConvexError } from 'convex/values';
import { Zip, ZipDeflate, ZipPassThrough, strToU8 } from 'fflate';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import {
  attachmentPath,
  messageBlock,
  messageThreadKey,
  readme,
  slug,
  type ExportPlan,
} from '../../shared/exportFormat';
import type { Chunk, Run, StagedMessage, Staging, ThreadRef } from './staging';
import { activeHomeId } from '@/homes/active';
import { homeScopedKey } from '@/homes/scope';

/*
 * Taking an export, in the browser. The server answers one page of one table at a time (convex/exports.ts);
 * this asks for them in turn, keeps each in staging with the cursor it ended at, fetches the files through
 * short-lived links, and only then writes the ZIP. There is no job on the server and no ZIP stored anywhere:
 * if the tab goes away the staged pages stay, and the next run carries on from the saved cursor.
 */

type Page = {
  rows: unknown[];
  files: { path: string; text: string }[];
  attachments: { storageId: string; name: string }[];
  warnings: string[];
  cursor: string | null;
  messageStaging?: ThreadRef[];
};
type Link = { storageId: string; url: string | null };

export type Deps = {
  /** Asks the server: the signed-in browser's own client, so every page is read as the person exporting. */
  query: (ref: any, args: Record<string, unknown>) => Promise<any>;
  /** Fetches a file from one of the links the server made. */
  fetchFile: (url: string, signal: AbortSignal) => Promise<Blob>;
  staging: Staging;
  /** Waits; ends early with an abort. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** A pause after every page, so a big export stays well under the rate limit. */
  paceMs?: number;
};

export type Progress = {
  phase: 'starting' | Run['phase'] | 'done';
  tables: number;
  tableIndex: number;
  table: string | null;
  rows: number;
  files: number;
  filesDone: number;
  /** Waiting to try again after the server asked for a pause, or the connection dropped. */
  waiting: boolean;
};

export type Finished = { zipId: string; blob: Blob; name: string; counts: Record<string, number>; warnings: string[] };

export type Target = { scope: 'workspace'; workspaceId: Id<'workspaces'> } | { scope: 'personal'; userId: string };
/** An export's key in staging and on the page: one home's export is never resumed in another (src/homes/scope.ts). */
export const keyOf = (t: Target, homeId: string = activeHomeId()) =>
  homeScopedKey(t.scope === 'workspace' ? `workspace:${t.workspaceId}` : `me:${t.userId}`, homeId);

/** Warnings kept in full; the rest are counted. */
const WARNINGS_KEPT = 200;
/** Files whose links are asked for at once: the server's limit. */
const LINKS_AT_ONCE = 25;
/** Files fetched at the same time. */
const FILES_AT_ONCE = 3;
const RETRIES = 6;
/** A run older than this is dropped rather than resumed. */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** Bytes pushed into the ZIP at a time. */
const SLICE = 512 * 1024;

const aborted = () => new DOMException('The export was cancelled', 'AbortError');
export const isCancel = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** An error that will not go away by waiting: the server said no, or the person is signed out. */
function final(e: unknown) {
  if (isCancel(e) || e instanceof ConvexError) return true;
  const message = e instanceof Error ? e.message : '';
  return message === 'Unauthenticated' || /^HTTP (400|401|403|404|410)\b/.test(message);
}

/** What to tell the person when an export stops. */
export function describeError(e: unknown) {
  if (e instanceof ConvexError) {
    const d = e.data as { message?: string } | string;
    return typeof d === 'string' ? d : (d?.message ?? 'The server turned the export away.');
  }
  if (e instanceof Error && /Too many requests/i.test(e.message))
    return 'The server asked the export to slow down and it could not finish. Resume it in a minute.';
  if (e instanceof Error && /quota/i.test(`${e.name} ${e.message}`))
    return 'This browser has no more room to keep the export. Free some space and try again.';
  return 'The export stopped. Check your connection and resume it.';
}

const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
const missingPath = (storageId: string) => `missing/${storageId}`;
const tableOf = (table: string) => `tables/${table}.json`;

/** The tables whose rows bring files into an export: the media tables, and messages with files on them. */
const FILE_TABLES = ['boardMedia', 'docMedia', 'issueMedia', 'messages'];
type FileRow = { storageId?: string; files?: { storageId: string }[] | null };
const filesOfRow = (row: FileRow) => [
  ...(row.storageId ? [row.storageId] : []),
  ...(Array.isArray(row.files) ? row.files.map((f) => f.storageId) : []),
];

/** Rewind only the active table. Its first row chunk precedes every other chunk the table wrote. */
async function restartTable(run: Run, staging: Staging, table: string) {
  let first = run.seq;
  for await (const chunk of staging.read(run, tableOf(table))) {
    first = chunk.seq;
    break;
  }
  const texts: string[] = [];
  for (const path of run.texts) {
    for await (const chunk of staging.read(run, path)) {
      if (chunk.seq < first) texts.push(path);
      break;
    }
  }
  if (FILE_TABLES.includes(table)) {
    // Keep the files of the tables already done: a media row names one, and a message names those it carries.
    const retained = new Set<string>();
    for (const earlier of run.plan.tables.slice(0, run.table)) {
      if (!FILE_TABLES.includes(earlier)) continue;
      for await (const chunk of staging.read(run, tableOf(earlier))) {
        const rows =
          chunk.kind === 'text'
            ? (JSON.parse(`[${chunk.text}]`) as FileRow[])
            : chunk.kind === 'messages'
              ? chunk.messages.map((m) => m.row as FileRow)
              : [];
        for (const row of rows) for (const id of filesOfRow(row)) retained.add(id);
      }
    }
    run.attachments = run.attachments.filter((a) => retained.has(a.storageId));
  }
  run.texts = texts;
  run.warnings = run.warnings.filter((w) => !w.startsWith(`${table} `));
  run.counts[table] = 0;
  run.cursor = null;
  run.seq = first;
  await staging.rewind(run, first);
}

/**
 * Takes an export from the first page, or from where a saved run stopped, and returns the ZIP. Resolves once
 * the ZIP is built, and leaves the staged run in place: the caller clears it when the file has been saved.
 */
export async function runExport(
  target: Target,
  deps: Deps,
  signal: AbortSignal,
  onProgress: (p: Progress) => void = () => {},
): Promise<Finished> {
  const { staging } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const paceMs = deps.paceMs ?? 100;
  const key = keyOf(target);
  const workspaceId = target.scope === 'workspace' ? target.workspaceId : undefined;
  let waiting = false;
  let run: Run | null = null;
  let filesDone = 0;

  const report = (phase?: Progress['phase']) =>
    onProgress({
      phase: phase ?? run?.phase ?? 'starting',
      tables: run?.plan.tables.length ?? 0,
      tableIndex: run ? Math.min(run.table, run.plan.tables.length) : 0,
      table: run?.plan.tables[run.table] ?? null,
      rows: run ? sum(run.counts) : 0,
      files: run?.attachments.length ?? 0,
      filesDone,
      waiting,
    });

  /** Runs a call again, with longer waits, when it failed for a reason that may pass. */
  const retrying = async <T>(work: () => Promise<T>, on: AbortSignal = signal): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      if (on.aborted) throw aborted();
      try {
        const out = await work();
        if (waiting) {
          waiting = false;
          report();
        }
        return out;
      } catch (e) {
        if (final(e) || attempt >= RETRIES) throw e;
        waiting = true;
        report();
        await sleep(Math.min(30_000, 1000 * 2 ** attempt), on);
      }
    }
  };

  run = await staging.load(key);
  if (run && now() - run.startedAt > STALE_MS) {
    await staging.clear(key);
    run = null;
  }
  if (!run) {
    report();
    const plan: ExportPlan = await retrying(() =>
      workspaceId ? deps.query(api.exports.plan, { workspaceId }) : deps.query(api.exports.personalPlan, {}),
    );
    run = {
      key,
      scope: target.scope,
      workspaceId,
      startedAt: now(),
      plan,
      phase: 'tables',
      table: 0,
      cursor: null,
      counts: Object.fromEntries(plan.tables.map((t) => [t, 0])),
      warnings: [],
      moreWarnings: 0,
      texts: [],
      attachments: [],
      seq: 0,
    };
    await staging.save(run);
  }
  const current: Run = run;
  const warn = (w: string) => {
    if (current.warnings.length < WARNINGS_KEPT) current.warnings.push(w);
    else current.moreWarnings++;
  };
  report();

  /* ---- the tables, a page at a time */
  while (current.phase === 'tables') {
    const table = current.plan.tables[current.table];
    if (table === undefined) {
      current.phase = workspaceId ? 'files' : 'building';
      break;
    }
    const stageMessages = table === 'messages';
    let page: Page;
    try {
      page = await retrying(() =>
        workspaceId
          ? deps.query(api.exports.page, {
              workspaceId,
              table,
              cursor: current.cursor,
              ...(stageMessages ? { stageMessages } : {}),
            })
          : deps.query(api.exports.personalPage, {
              table,
              cursor: current.cursor,
              ...(stageMessages ? { stageMessages } : {}),
            }),
      );
    } catch (error) {
      if (!current.cursor || !(error instanceof ConvexError) || error.data?.code !== 'export_cursor_expired')
        throw error;
      await restartTable(current, staging, table);
      report();
      continue;
    }
    const chunks: Chunk[] = [];
    if (page.messageStaging) {
      current.stagedMessages = true;
      const messages = page.rows.map((row, index) => ({
        row: row as StagedMessage['row'],
        thread: page.messageStaging![index],
      }));
      if (messages.length) chunks.push({ kind: 'messages', path: tableOf(table), seq: current.seq++, messages });
      const byPath = new Map<string, StagedMessage[]>();
      for (const message of messages) {
        const { author, channelDir } = message.thread;
        if (author === undefined || channelDir === undefined) continue;
        const path = messageBlock(message.row, { author, channelDir }).path;
        const group = byPath.get(path) ?? [];
        group.push(message);
        byPath.set(path, group);
      }
      for (const [path, grouped] of byPath) {
        chunks.push({ kind: 'messages', path, seq: current.seq++, messages: grouped });
        if (!current.texts.includes(path)) current.texts.push(path);
      }
    } else if (page.rows.length) {
      chunks.push({
        kind: 'text',
        path: tableOf(table),
        seq: current.seq++,
        text: page.rows.map((r) => JSON.stringify(r, null, 2)).join(',\n'),
      });
    }
    if (page.rows.length) current.counts[table] = (current.counts[table] ?? 0) + page.rows.length;
    for (const f of page.files) {
      chunks.push({ kind: 'text', path: f.path, seq: current.seq++, text: f.text });
      if (!current.texts.includes(f.path)) current.texts.push(f.path);
    }
    for (const a of page.attachments)
      if (!current.attachments.some((x) => x.storageId === a.storageId)) current.attachments.push(a);
    page.warnings.forEach(warn);
    current.cursor = page.cursor;
    if (!page.cursor) current.table++;
    // The cursor moves on only together with the data it led to.
    await staging.save(current, chunks);
    report();
    if (paceMs) await sleep(paceMs, signal);
  }

  /* ---- the files, through links asked for just before they are used */
  if (current.phase === 'files') {
    const pending: Run['attachments'] = [];
    for (const a of current.attachments) {
      if (
        (await staging.has(current, attachmentPath(a.storageId, a.name))) ||
        (await staging.has(current, missingPath(a.storageId)))
      )
        filesDone++;
      else pending.push(a);
    }
    report();
    const linksFor = async (ids: string[]) => {
      const links: Link[] = await retrying(() => deps.query(api.exports.fileLinks, { workspaceId, storageIds: ids }));
      return new Map(links.map((l) => [l.storageId, l.url]));
    };
    const fetchOne = async (a: Run['attachments'][number], urls: Map<string, string | null>, within: AbortSignal) => {
      let url = urls.get(a.storageId) ?? null;
      for (let fresh = 0; url; fresh++) {
        try {
          return await retrying(() => deps.fetchFile(url!, within), within);
        } catch (e) {
          // A file the server no longer has will not come back on a resume: it goes in the README as not
          // exported, like a file with no link, instead of stopping the export for good.
          if (!isCancel(e) && e instanceof Error && /^HTTP 404\b/.test(e.message)) return null;
          // A link that has run out is replaced once; anything else is the end of the export.
          if (fresh >= 1 || isCancel(e) || !(e instanceof Error && /^HTTP (401|403|410)\b/.test(e.message))) throw e;
          url = (await linksFor([a.storageId])).get(a.storageId) ?? null;
        }
      }
      return null;
    };
    for (let from = 0; from < pending.length; from += LINKS_AT_ONCE) {
      const group = pending.slice(from, from + LINKS_AT_ONCE);
      const urls = await linksFor(group.map((a) => a.storageId));
      const queue = [...group];
      // One file failing stops the whole group: the other workers would otherwise go on fetching and saving
      // after the export says it stopped, and write over a run that a Resume has since picked up.
      const groupStop = new AbortController();
      const stop = () => groupStop.abort();
      signal.addEventListener('abort', stop, { once: true });
      // A Cancel while the links were read has already fired: the listener above will not hear it.
      if (signal.aborted) stop();
      let failure: { error: unknown } | null = null;
      const worker = async () => {
        try {
          for (let a = queue.shift(); a && !groupStop.signal.aborted; a = queue.shift()) await fetchAndKeep(a);
        } catch (e) {
          failure ??= { error: e };
          groupStop.abort();
        }
      };
      const fetchAndKeep = async (a: Run['attachments'][number]) => {
        const blob = await fetchOne(a, urls, groupStop.signal);
        if (groupStop.signal.aborted) return;
        if (blob)
          await staging.save(current, [
            { kind: 'file', path: attachmentPath(a.storageId, a.name), seq: current.seq++, blob },
          ]);
        else {
          warn(`${attachmentPath(a.storageId, a.name)}: not exported, because it could not be opened`);
          await staging.save(current, [{ kind: 'text', path: missingPath(a.storageId), seq: current.seq++, text: '' }]);
        }
        filesDone++;
        report();
      };
      await Promise.all(Array.from({ length: Math.min(FILES_AT_ONCE, group.length) }, worker));
      signal.removeEventListener('abort', stop);
      if (failure) throw (failure as { error: unknown }).error;
      if (signal.aborted) throw aborted();
    }
    current.phase = 'building';
  }

  /* ---- the ZIP */
  current.phase = 'building';
  // A reload can build a new ZIP from the same pages. Only its save may now clear them.
  current.zipId = crypto.randomUUID();
  await staging.save(current);
  report();
  const blob = await build(current, staging, signal, current.startedAt);
  report('done');
  const date = new Date(current.startedAt).toISOString().slice(0, 10);
  return {
    zipId: current.zipId,
    blob,
    name:
      target.scope === 'workspace'
        ? `krnl-os-${slug(current.plan.name, 'workspace')}-${date}.zip`
        : `krnl-os-my-data-${date}.zip`,
    counts: current.counts,
    warnings: warningsOf(current),
  };
}

const warningsOf = (run: Run) =>
  run.moreWarnings ? [...run.warnings, `${run.moreWarnings} more were left out for the same reasons`] : run.warnings;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Writes the ZIP from what is staged. Tables and pages are streams of chunks, so no file is held whole twice. */
async function build(run: Run, staging: Staging, signal: AbortSignal, at: number): Promise<Blob> {
  const parts: BlobPart[] = [];
  const failures: Error[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) failures.push(error);
    else parts.push(chunk);
  });
  const text = (path: string) => {
    const file = new ZipDeflate(path, { level: 6 });
    file.mtime = at;
    zip.add(file);
    return file;
  };
  const push = (file: ZipDeflate, value: string, last = false) => {
    const bytes = strToU8(value);
    for (let i = 0; i < bytes.length; i += SLICE)
      file.push(bytes.subarray(i, i + SLICE), last && i + SLICE >= bytes.length);
    if (!bytes.length && last) file.push(new Uint8Array(0), true);
  };

  push(text('README.md'), readme(run.plan, { exportedAt: at, counts: run.counts, warnings: warningsOf(run) }), true);

  // Index only roots that survived staging. Use the same match for JSON and Markdown.
  const roots = new Map<string, { id: string; author?: string; at: number }>();
  if (run.stagedMessages) {
    let memberNames: Map<string, string> | undefined;
    for await (const chunk of staging.read(run, tableOf('messages'))) {
      if (signal.aborted) throw aborted();
      if (chunk.kind === 'messages') {
        for (const { row, thread } of chunk.messages) {
          if (!thread.parent)
            roots.set(thread.key, { id: row._id, author: thread.author, at: row.createdAt ?? row._creationTime });
        }
      } else if (chunk.kind === 'text') {
        // A browser can resume a run with roots staged before message references were added.
        if (!memberNames) {
          memberNames = new Map();
          for await (const part of staging.read(run, tableOf('members'))) {
            if (part.kind !== 'text') continue;
            const rows = JSON.parse(`[${part.text}]`) as { _id: string; name: string }[];
            for (const row of rows) memberNames.set(row._id, row.name);
          }
        }
        type Legacy = StagedMessage['row'] & {
          workspaceId: string;
          channelId: string;
          authorId: string;
          parentId?: string;
        };
        for (const row of JSON.parse(`[${chunk.text}]`) as Legacy[]) {
          if (row.parentId) continue;
          const key = await messageThreadKey(row.workspaceId, row.channelId, row._id);
          roots.set(key, {
            id: row._id,
            author: memberNames.get(row.authorId) ?? 'Someone',
            at: row.createdAt ?? row._creationTime,
          });
        }
      }
    }
  }
  const rootOf = (thread: ThreadRef) => (thread.parent ? roots.get(thread.parent) : undefined);

  for (const table of run.plan.tables) {
    if (signal.aborted) throw aborted();
    const path = tableOf(table);
    const file = text(path);
    let first = true;
    push(file, '[');
    for await (const chunk of staging.read(run, path)) {
      if (chunk.kind === 'file') continue;
      const data =
        chunk.kind === 'text'
          ? chunk.text
          : chunk.messages
              .map(({ row, thread }) => {
                const root = rootOf(thread);
                return JSON.stringify(root ? { ...row, parentId: root.id } : row, null, 2);
              })
              .join(',\n');
      push(file, `${first ? '\n' : ',\n'}${data}`);
      first = false;
    }
    push(file, first ? ']\n' : '\n]\n', true);
    await tick();
  }

  for (const path of [...run.texts].sort()) {
    if (signal.aborted) throw aborted();
    const file = text(path);
    for await (const chunk of staging.read(run, path)) {
      if (chunk.kind === 'text') push(file, chunk.text);
      if (chunk.kind === 'messages')
        for (const { row, thread } of chunk.messages) {
          const root = rootOf(thread);
          push(
            file,
            messageBlock(row, {
              author: thread.author ?? 'Someone',
              channelDir: thread.channelDir ?? '',
              replyTo: root?.author !== undefined ? { author: root.author, at: root.at } : undefined,
            }).text,
          );
        }
    }
    push(file, '', true);
    await tick();
  }

  for (const a of run.attachments) {
    if (signal.aborted) throw aborted();
    const path = attachmentPath(a.storageId, a.name);
    if (!(await staging.has(run, path))) continue;
    // Attachments are mostly images and PDFs, which are compressed already, so they are stored as they are.
    const file = new ZipPassThrough(path);
    file.mtime = at;
    zip.add(file);
    for await (const chunk of staging.read(run, path)) {
      if (chunk.kind !== 'file') continue;
      const reader = chunk.blob.stream?.().getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          file.push(value, false);
        }
      } else file.push(new Uint8Array(await chunk.blob.arrayBuffer()), false);
    }
    file.push(new Uint8Array(0), true);
    await tick();
  }

  zip.end();
  if (failures.length) throw failures[0];
  return new Blob(parts, { type: 'application/zip' });
}
