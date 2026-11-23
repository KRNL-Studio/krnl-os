import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { Id } from '../../convex/_generated/dataModel';
import { nameOf } from '@/backend/client';
import type { GetSyncToken } from '@/sync/controls';
import { backupControl, backupError, type CopyInfo, type SnapshotRead } from './controls';

const sections = {
  docs: 'Pages',
  issues: 'Issues',
  messages: 'Chat',
  databases: 'Databases',
  databaseRows: 'Database rows',
  files: 'Attachments',
} as const;
type Section = keyof typeof sections;
type File = { storageId: string; name: string; size: number };
type Page = { rows: Record<string, unknown>[]; files: { path: string; text: string }[]; cursor: string | null };
type Loaded = { page: Page } | { files: File[] };

async function readCopy(getToken: GetSyncToken, read: SnapshotRead, signal: AbortSignal) {
  const { recoveredValue } = await backupControl(getToken, { action: 'read_recovered_copy', read }, signal);
  return recoveredValue;
}

async function loadAttachment(getToken: GetSyncToken, id: string, signal: AbortSignal) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (;;) {
    const part = await readCopy(getToken, { kind: 'part', storageId: id, offset }, signal) as { data: string; done: boolean };
    const bytes = Uint8Array.from(atob(part.data), (character) => character.charCodeAt(0));
    chunks.push(bytes);
    offset += bytes.byteLength;
    if (part.done) return new Blob(chunks, { type: 'application/octet-stream' });
    if (bytes.byteLength === 0) throw new Error('The attachment ended early.');
  }
}

function rowTitle(row: Record<string, unknown>) {
  const title = row.title ?? row.name ?? row.identifier;
  return typeof title === 'string' ? title : 'Recovered row';
}

function labelFor(field: string) {
  return field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (first) => first.toUpperCase());
}

function RecoveredValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-muted-foreground">Empty</span>;
  if (typeof value === 'boolean') return <span>{value ? 'Yes' : 'No'}</span>;
  if (typeof value === 'string' || typeof value === 'number') return <span className="whitespace-pre-wrap break-words">{value}</span>;
  if (Array.isArray(value)) {
    return <ul className="space-y-1">{value.map((item, index) => <li key={index}><RecoveredValue value={item} /></li>)}</ul>;
  }
  return typeof value === 'object' ? <RecoveredFields fields={value as Record<string, unknown>} /> : null;
}

function RecoveredFields({ fields }: { fields: Record<string, unknown> }) {
  return (
    <dl className="space-y-2">
      {Object.entries(fields).filter(([key]) => !key.startsWith('_')).map(([key, value]) => (
        <div key={key}>
          <dt className="break-words font-medium">{labelFor(key)}</dt>
          <dd><RecoveredValue value={value} /></dd>
        </div>
      ))}
    </dl>
  );
}

export function RecoveredCopy({ copy, getToken, onClose }: {
  copy: CopyInfo;
  getToken: GetSyncToken;
  onClose: () => void;
}) {
  const [section, setSection] = useState<Section>('docs');
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const download = useRef<AbortController | null>(null);
  const checkpointAt = new Date(copy.checkpointAt);
  const workspaceId = copy.workspaceId;

  useEffect(() => {
    const abort = new AbortController();
    const read: SnapshotRead = section === 'files'
      ? { kind: 'files' }
      : { kind: 'query', path: 'exports:page', args: { workspaceId, table: section, cursor } };
    void readCopy(getToken, read, abort.signal).then((value) => {
      if (abort.signal.aborted) return;
      setLoaded(section === 'files' ? { files: value as File[] } : { page: value as Page });
    }, (cause) => {
      if (!abort.signal.aborted) setError(backupError(cause));
    });
    return () => abort.abort();
  }, [getToken, section, cursor, workspaceId]);

  useEffect(() => () => download.current?.abort(), []);

  const move = (next: Section, nextCursor: string | null) => {
    setLoaded(undefined);
    setError('');
    setSection(next);
    setCursor(nextCursor);
  };

  const save = async (file?: File) => {
    if (download.current) return;
    const abort = new AbortController();
    download.current = abort;
    setBusy(true);
    setError('');
    try {
      const { saveBlob } = await import('@/export/controller');
      if (file) {
        const blob = await loadAttachment(getToken, file.storageId, abort.signal);
        if (!abort.signal.aborted) saveBlob(blob, file.name);
        return;
      }
      const [{ runExport }, { memoryStaging }] = await Promise.all([
        import('@/export/runner'),
        import('@/export/staging'),
      ]);
      const archive = await runExport({ scope: 'workspace', workspaceId: workspaceId as Id<'workspaces'> }, {
        staging: memoryStaging(),
        paceMs: 0,
        query: async (ref, args) => {
          const path = nameOf(ref);
          if (path === 'exports:fileLinks') {
            const files = await readCopy(getToken, { kind: 'files' }, abort.signal) as File[];
            const present = new Set(files.map((entry) => entry.storageId));
            return (args.storageIds as string[]).map((storageId) => ({ storageId, url: present.has(storageId) ? storageId : null }));
          }
          return readCopy(getToken, { kind: 'query', path, args }, abort.signal);
        },
        fetchFile: (storageId, signal) => loadAttachment(getToken, storageId, signal),
      }, abort.signal);
      if (!abort.signal.aborted) saveBlob(archive.blob, `recovered-${checkpointAt.toISOString().slice(0, 10)}-${archive.name}`);
    } catch (cause) {
      if (!abort.signal.aborted) setError(backupError(cause));
    } finally {
      download.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  };

  return (
    <section className="min-w-0 space-y-4" aria-label="Read-only recovered copy">
      <div className="space-y-1">
        <h3 className="text-md font-semibold">Read-only recovered copy</h3>
        <p>Checkpoint saved <time dateTime={checkpointAt.toISOString()}>{checkpointAt.toLocaleString()}</time>. This copy may be behind the workspace.</p>
      </div>
      <nav className="flex flex-wrap gap-2" aria-label="Recovered content">
        {(Object.entries(sections) as [Section, string][]).map(([key, label]) => (
          <Button key={key} aria-pressed={key === section} variant={key === section ? 'secondary' : 'outline'}
            onClick={() => { if (key !== section) move(key, null); }}>{label}</Button>
        ))}
      </nav>
      <div className="space-y-3">
        {!loaded && !error && <p role="status">Reading checkpoint…</p>}
        {loaded && ('files' in loaded ? (
          loaded.files.length === 0 ? <p>No attachments in this checkpoint.</p> : (
            <ul className="space-y-2">
              {loaded.files.map((file) => (
                <li key={file.storageId} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
                  <span className="min-w-0 break-words">{file.name}</span>
                  <Button variant="outline" disabled={busy} onClick={() => void save(file)}>Download</Button>
                </li>
              ))}
            </ul>
          )
        ) : (
          <>
            {loaded.page.files.map((file) => (
              <pre key={file.path} className="min-w-0 whitespace-pre-wrap break-words rounded-md border p-3 text-sm">{file.text}</pre>
            ))}
            {!loaded.page.files.length && loaded.page.rows.map((row, index) => (
              <details key={typeof row._id === 'string' ? row._id : index} className="rounded-md border p-3">
                <summary className="break-words">{rowTitle(row)}</summary>
                <div className="min-w-0 pt-2 text-sm"><RecoveredFields fields={row} /></div>
              </details>
            ))}
            {!loaded.page.rows.length && !loaded.page.files.length && <p>No entries in this part of the checkpoint.</p>}
            {loaded.page.cursor && <Button variant="outline" onClick={() => move(section, loaded.page.cursor)}>Next page</Button>}
          </>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void save()}>{busy ? 'Preparing download…' : 'Export recovered copy'}</Button>
        <Button variant="outline" disabled={busy} onClick={onClose}>Close copy</Button>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
  );
}
