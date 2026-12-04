import { activeHomeClient, fetchOn } from '@/homes/active';
import { HOME_BEARER } from '@/homes/transport';

/*
 * Importing a workspace export: the ZIP that Export workspace made goes to the core in one request, and the core
 * makes a new workspace from it (krnl/crates/krnl-api/src/functions/workspace_import.rs). A server without that
 * route (the hosted app before the move) answers 404, and the person is told so.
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
  /** What stayed out, and why. */
  leftOut: { table: string; rows: number; why: string }[];
};

let holding = false;
const holders = new Set<() => void>();
/** Keeps the welcome screen open while an import started there runs and its report is read. */
export const welcomeHold = {
  get: () => holding,
  set: (value: boolean) => {
    holding = value;
    holders.forEach((l) => l());
  },
  subscribe: (listener: () => void) => {
    holders.add(listener);
    return () => void holders.delete(listener);
  },
};

export const NOT_HERE = 'This server cannot import a workspace export. Import it in the KRNL OS desktop app.';

export async function importWorkspaceExport(
  file: File,
  getAccessToken: () => Promise<string | null>,
): Promise<ImportReport> {
  if (file.size > IMPORT_MAX_BYTES) throw new Error('A workspace export can be up to 512 MB to import here.');
  const client = activeHomeClient();
  // A remote home's transport signs the request itself: this page's own token never goes there.
  const token = client?.transport.remote ? HOME_BEARER : await getAccessToken();
  if (!token) throw new Error('Sign in again to import.');
  const response = await fetchOn(client, IMPORT_PATH, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/zip' },
    body: file,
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
  return body as ImportReport;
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
