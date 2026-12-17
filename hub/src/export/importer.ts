import { useConvex } from 'convex/react';
import { useAttachLimits } from '@/attachments/useUploads';
import { activeHomeClient, activeHomeId, fetchOn, pageApiUrl } from '@/homes/active';

/*
 * Importing a workspace export: the ZIP that Export workspace made goes to the core in one request, and the core
 * makes a new workspace from it (krnl/crates/krnl-api/src/functions/workspace_import.rs). A server without that
 * route (the legacy hosted app before the move) is not offered the import (useCanImport).
 */

export const IMPORT_PATH = '/api/workspace-import';
export const IMPORT_MAX_BYTES = 512 * 1024 * 1024;

export type ImportReport = {
  workspaceId: string;
  name: string;
  /** Rows that came in, by table. */
  imported: Record<string, number>;
  /** Attached files stored again. */
  files: number;
  /** People and agents who came in as former members. */
  formerMembers: number;
  /** Links and mentions in text to things that did not come in. Older cores leave it out. */
  unlinked?: number;
  /** What stayed out, and why. */
  leftOut: { table: string; rows: number; why: string }[];
};

/** The welcome screen held by an import: the home it was started in (the hold means nothing in another), which
 *  import holds it, and that import's report once it lands. */
let held: { home: string; ticket: number; report: ImportReport | null } | null = null;
let tickets = 0;
const holders = new Set<() => void>();
const tell = () => holders.forEach((l) => l());
/** Held in the open home: a home switched to while another home's import runs is not held by it. */
const heldHere = () => (held && held.home === activeHomeId() ? held : null);
/** Keeps the welcome screen open while an import started there runs and its report is read. */
export const welcomeHold = {
  get: () => !!heldHere(),
  /** Holds the screen in the open home for a new import; the ticket names that import to `land` and `release`. */
  start: (): number => {
    held = { home: activeHomeId(), ticket: ++tickets, report: null };
    tell();
    return held.ticket;
  },
  releasePending: (ticket: number) => {
    if (held?.ticket === ticket && !held.report) welcomeHold.release(ticket);
  },
  /** Letting go of the screen forgets what landed too. With a ticket, only that import's hold is let go: an import
   *  given up on (Stop waiting) that fails later does not let go of a newer one. */
  release: (ticket?: number) => {
    if (!held || (ticket !== undefined && held.ticket !== ticket)) return;
    held = null;
    tell();
  },
  /** The report of the import that landed while held: kept here, not in the screen, so a screen that mounts again
   *  (Home shows its skeleton for a moment while the new workspace loads) still shows it instead of the question. */
  report: () => heldHere()?.report ?? null,
  /** An import's report, kept only while that import still holds the screen: one given up on has let go of it. */
  land: (ticket: number, report: ImportReport) => {
    if (held?.ticket !== ticket) return;
    held = { ...held, report };
    tell();
  },
  subscribe: (listener: () => void) => {
    holders.add(listener);
    return () => void holders.delete(listener);
  },
};

export const NOT_HERE = 'This server cannot import a workspace export. Import it in the KRNL OS desktop app.';

/**
 * Whether this home can take an import, asked the way the composer asks whether it can attach files: the core
 * answers `attachments:limits` and has the import route, while the legacy hosted backend has neither (and its
 * platform refuses a large upload with 413 before it is read). The answer comes over /api/rpc, so a backend
 * without the function leaves no failed request in the console. A remote home in the desktop app is never offered
 * it: the app sends it only the routes it lists, so an import cannot reach it from here. False while asking.
 */
export function useCanImport(): boolean {
  const client = useConvex();
  const core = useAttachLimits();
  return !client.transport?.remote && !!core;
}

/** The desktop app's native side sends only a fixed list of routes to a remote home (remote_homes.rs `Route`). */
export const NOT_REMOTE =
  'A remote home cannot take an import from the desktop app yet. Import it in the Local home, or open the home in a browser.';

export const NO_REPORT =
  'The server answered without a report, so KRNL OS cannot tell whether the import came in. Check your workspaces before you import again.';

function isReport(body: unknown): body is ImportReport {
  const b = body as Partial<ImportReport> | null;
  return (
    !!b &&
    typeof b === 'object' &&
    typeof b.workspaceId === 'string' &&
    !!b.workspaceId &&
    typeof b.imported === 'object' &&
    b.imported !== null &&
    Array.isArray(b.leftOut)
  );
}

export const NO_ANSWER =
  'The connection dropped before the server answered, so the import may still have finished. Check your workspaces before trying again.';

/** How far the ZIP has gone up: bytes sent, of the whole. */
export type Sent = (sent: number, total: number) => void;

/**
 * POST `file` to the page's own API with XMLHttpRequest, which reports how much of the body has gone up: fetch
 * cannot, short of a streamed body that HTTP/1.1 and the desktop app's web view refuse. Only for the Local home,
 * whose requests are plain requests to the page's own API (homes/transport.ts localTransport).
 */
function postWithProgress(path: string, headers: Record<string, string>, file: File, onSent: Sent): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', pageApiUrl(path));
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onSent(e.loaded, e.total);
    };
    xhr.onload = () => {
      const empty = [204, 205, 304].includes(xhr.status) || !xhr.responseText;
      resolve(new Response(empty ? null : xhr.responseText, { status: xhr.status }));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error(NO_ANSWER));
    xhr.onabort = () => reject(new Error('The upload stopped. Check your workspaces before trying again.'));
    xhr.send(file);
  });
}

export async function importWorkspaceExport(
  file: File,
  getAccessToken: () => Promise<string | null>,
  onSent?: Sent,
): Promise<ImportReport> {
  if (file.size > IMPORT_MAX_BYTES) throw new Error('A workspace export can be up to 512 MB to import here.');
  const client = activeHomeClient();
  if (client?.transport.remote) throw new Error(NOT_REMOTE);
  const token = await getAccessToken();
  if (!token) throw new Error('Sign in again to import.');
  const headers = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/zip' };
  const response =
    onSent && typeof XMLHttpRequest !== 'undefined'
      ? await postWithProgress(IMPORT_PATH, headers, file, onSent)
      : await fetchOn(client, IMPORT_PATH, { method: 'POST', headers, body: file }).catch(() => {
          throw new Error(NO_ANSWER);
        });
  if (response.status === 404 || response.status === 405) throw new Error(NOT_HERE);
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    /* The status says enough. */
  }
  if (!response.ok) {
    const message = (body as { message?: unknown } | null)?.message;
    throw new Error(typeof message === 'string' && message ? message : `The import failed (${response.status}).`);
  }
  // A proxy or an old server can answer 200 with no report. Without this the card showed nothing, and on the
  // welcome screen it stayed held, so say what is known instead.
  if (!isReport(body)) throw new Error(NO_REPORT);
  return body;
}

/** Table names as a person reads them. */
const LABELS: Record<string, [string, string]> = {
  projects: ['project', 'projects'],
  issues: ['issue', 'issues'],
  issueActivity: ['issue comment or event', 'issue comments and events'],
  docs: ['page', 'pages'],
  databases: ['database', 'databases'],
  databaseRows: ['database row', 'database rows'],
  boards: ['board', 'boards'],
  messages: ['message', 'messages'],
  channels: ['channel', 'channels'],
  folders: ['folder', 'folders'],
};

/** The main things that came in, as a sentence: "2 projects, 14 issues and 3 pages". */
export function summary(report: ImportReport) {
  const parts = Object.entries(LABELS)
    .map(([table, [one, many]]) => {
      const n = report.imported[table] ?? 0;
      return n ? `${n.toLocaleString()} ${n === 1 ? one : many}` : null;
    })
    .filter((p): p is string => !!p);
  if (report.files) parts.push(`${report.files.toLocaleString()} ${report.files === 1 ? 'file' : 'files'}`);
  if (!parts.length) return 'The workspace came in empty.';
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `${list} came in.`;
}

/** What a left-out table holds, in plain words. A table this list does not know keeps its own name. */
const LEFT_OUT_LABELS: Record<string, string> = {
  apiKeys: 'Device and agent keys',
  roomCodes: 'Invite codes',
  grants: 'Permissions',
  githubInstallations: 'GitHub connections',
  githubRepos: 'GitHub repositories',
  githubLinks: 'GitHub links',
  releaseFeeds: 'Release feeds',
  whatsTrueLinks: 'Product docs links',
  databaseForms: 'Public forms',
  runs: 'Agent runs',
  issueMoves: 'Issue moves',
  members: 'People and agents',
  projects: 'Projects',
  folders: 'Folders',
  channels: 'Channels',
  issues: 'Issues',
  issueActivity: 'Issue comments and events',
  issueMedia: 'Issue attachments',
  docs: 'Pages',
  docMedia: 'Page attachments',
  databases: 'Databases',
  databaseRows: 'Database rows',
  boards: 'Boards',
  boardMedia: 'Board attachments',
  messages: 'Messages',
  // Older cores reported missing chat files under the claims table.
  messageMedia: 'Chat attachments',
  messageFiles: 'Chat attachments',
};

export function leftOutLabel(table: string) {
  return LEFT_OUT_LABELS[table] ?? table;
}
