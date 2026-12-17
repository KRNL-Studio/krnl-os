import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { useSearchParams } from 'react-router';
import Papa from 'papaparse';
import { toast } from 'sonner';
import { Upload } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Checkbox } from '@/components/ui/checkbox';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { downloadFile } from '@/knowledge/templates';
import { errorText } from '@/lib/errors';
import { saveProblem } from '@/lib/saveDownload';
import { plural } from '@/lib/selection';
import { cn } from '@/lib/utils';
import { automatic, localDay, viewerZone, type Property, type ViewRequest } from '../../shared/databases';
import { csvCell, csvOptions, inferredProperty, readCsv } from '../../shared/databaseCsv';
import { importHeaderLabels, importMapping } from '../../shared/databaseImport';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { OptionSelect } from '@/components/OptionSelect';
import { typeLabel } from './propertyTypes';

type Parsed = ReturnType<typeof readCsv>;
type ImportJob = Doc<'databaseImports'>;

/** Rows go to the server in chunks of at most this many rows and characters. */
const CHUNK_ROWS = 500;
const CHUNK_CHARS = 1_500_000;
/** The wait for an import that has made no progress, before the dialog stops watching it. */
const STALL_MS = 120_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A problem the dialog words itself: a column left unmapped, or an import it stopped watching. */
class ImportProblem extends Error {}
/** A problem this sheet found itself says what to do; anything else is the server's message or a retry. */
const problemText = (error: unknown) => (error instanceof ImportProblem ? error.message : errorText(error));

function importChunks(records: string[][]): [number, string[][]][] {
  const chunks: [number, string[][]][] = [];
  let from = 0;
  let chars = 0;
  for (const [i, record] of records.entries()) {
    const size = record.reduce((sum, cell) => sum + cell.length, 0);
    if (i > from && (i - from >= CHUNK_ROWS || chars + size > CHUNK_CHARS)) {
      chunks.push([from, records.slice(from, i)]);
      from = i;
      chars = 0;
    }
    chars += size;
  }
  if (records.length) chunks.push([from, records.slice(from)]);
  return chunks;
}

/** Follows an import until the server says how it ended. It stops watching, not the import, if it stalls. */
async function watchImport(
  backend: ReturnType<typeof useConvex>,
  importId: Id<'databaseImports'>,
  show: (job: ImportJob) => void,
): Promise<ImportJob> {
  let mark = '';
  let since = Date.now();
  let failures = 0;
  for (;;) {
    let job: ImportJob;
    try {
      job = await backend.query(api.databaseImports.get, { importId });
      failures = 0;
    } catch (error) {
      // A dropped connection is not the end of the import: ask again a few times.
      if (++failures > 5) throw error;
      await wait(1000);
      continue;
    }
    show(job);
    if (job.status === 'done' || job.status === 'failed' || job.sourceNeeded !== undefined) return job;
    const now = `${job.status}:${job.received}:${job.done}`;
    if (now !== mark) {
      mark = now;
      since = Date.now();
    } else if (Date.now() - since > STALL_MS)
      throw new ImportProblem(
        'The import is taking longer than expected. It carries on in the background; open this window again later to see how it ended.',
      );
    await wait(700);
  }
}

function statusBody({
  job,
  sending,
  earlier,
}: {
  job?: ImportJob;
  sending?: { sent: number; total: number };
  earlier?: boolean;
}) {
  const progress = (label: string, done: number, total: number) => (
    <div role="status">
      <progress className="db-progress" value={done} max={total} />
      <p className="mt-1.5 text-xs text-muted-foreground">
        {label} {done.toLocaleString('en-IN')} of {total.toLocaleString('en-IN')}
      </p>
    </div>
  );
  if (sending) return progress('Sending rows:', sending.sent, sending.total);
  if (!job) return null;
  if (job.sourceNeeded !== undefined)
    return (
      <p role="status">
        Choose the original source to resume this import from row {(job.done + 2).toLocaleString('en-IN')}.
      </p>
    );
  if (job.status === 'uploading') return progress('Sending rows:', job.received, job.total);
  if (job.status === 'checking') return progress('Checking rows:', job.done, job.total);
  if (job.status === 'writing') return progress('Adding rows:', job.done, job.total);
  if (job.status === 'done')
    return (
      <p className="text-sm" role="status">
        {earlier ? 'Last import: ' : ''}
        {plural(job.added + job.updated, 'row')} imported
        {job.updated
          ? ` (${job.updated.toLocaleString('en-IN')} updated, ${job.added.toLocaleString('en-IN')} new)`
          : ''}
        .
      </p>
    );
  return (
    <div className="space-y-2" role="alert">
      <p className="text-sm text-destructive">
        {earlier ? 'Last import failed. ' : ''}
        {job.message}
      </p>
      {job.errors.length > 0 && (
        <Card variant="padded" render={<ul />} className="max-h-48 space-y-1 overflow-y-auto p-3 text-xs">
          {job.errors.map((e) => (
            <li key={`${e.row}-${e.message}`}>
              Row {e.row.toLocaleString('en-IN')}: {e.message}
            </li>
          ))}
          {job.errorCount > job.errors.length && (
            <li className="text-muted-foreground">
              and {(job.errorCount - job.errors.length).toLocaleString('en-IN')} more rows
            </li>
          )}
        </Card>
      )}
    </div>
  );
}
/** The status sits under a long column list, so when an import ends it is scrolled into view. */
function ImportStatus(props: Parameters<typeof statusBody>[0] & { undoImport?: (batchId: string) => Promise<void> }) {
  const end = useRef<HTMLDivElement>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoneBatch, setUndoneBatch] = useState<string>();
  const ended = !props.sending && !props.earlier && (props.job?.status === 'done' || props.job?.status === 'failed');
  useEffect(() => {
    if (ended) end.current?.scrollIntoView?.({ block: 'nearest' });
  }, [ended]);
  const body = statusBody(props);
  if (!body) return null;
  const { job, undoImport } = props;
  const partial = !props.sending && job?.status === 'failed' && job.added + job.updated > 0 ? job : undefined;
  return (
    <div ref={end}>
      {body}
      {partial && undoImport && partial.batchId !== undoneBatch && (
        <Button
          className="mt-2"
          variant="secondary"
          disabled={undoing}
          onClick={async () => {
            setUndoing(true);
            try {
              await undoImport(partial.batchId);
              setUndoneBatch(partial.batchId);
            } catch (error) {
              toast.error(errorText(error));
            } finally {
              setUndoing(false);
            }
          }}
        >
          {undoing ? 'Undoing…' : 'Undo import'}
        </Button>
      )}
    </div>
  );
}
export function ImportExport({
  database,
  request,
  visible,
  editable,
  imported,
  undoImport,
  members,
  mode,
  onClose,
  returnFocus,
}: {
  mode?: 'import' | 'sheet' | 'export' | null;
  onClose?: () => void;
  returnFocus?: () => HTMLElement | null;
  database: Doc<'databases'>;
  request: ViewRequest;
  visible: Property[];
  editable: boolean;
  imported: (batchId: string) => void;
  undoImport: (batchId: string) => Promise<void>;
  members: { id: string; name: string }[];
}) {
  const relatedDatabases = useQuery(api.databaseRelations.targets, { databaseId: database._id });
  const [includeRelated, setIncludeRelated] = useState(true);
  const backend = useConvex();
  const begin = useMutation(api.databaseImports.start);
  const send = useMutation(api.databaseImports.addChunk);
  const run = useMutation(api.databaseImports.run);
  const cancel = useMutation(api.databaseImports.cancel);
  const lastImport = useQuery(api.databaseImports.latest, { databaseId: database._id });
  const [openedAt] = useState(() => Date.now());
  const [params, setParams] = useSearchParams();
  // Knowledge → New opens the Sheets import with ?import=sheet; the ⋯ menu opens either source.
  const [linkedSheet, setLinkedSheet] = useState(() => editable && params.get('import') === 'sheet');
  const [localOpen, setLocalOpen] = useState(false);
  const open = linkedSheet || (mode === undefined ? localOpen : mode === 'import' || mode === 'sheet');
  const source: 'csv' | 'sheet' = linkedSheet || mode === 'sheet' ? 'sheet' : 'csv';
  const csvReadId = useRef(0);
  // Invalidate pending reads when the panel closes, without waiting for its animation.
  useLayoutEffect(() => {
    return () => {
      csvReadId.current += 1;
    };
  }, [open, source]);
  const setOpen = (next: boolean) => {
    if (next) {
      if (mode === undefined) setLocalOpen(true);
      return;
    }
    setLinkedSheet(false);
    setLocalOpen(false);
    if (mode) onClose?.();
  };
  const loadSheet = useAction(api.databaseSheets.load);
  const [sheetLink, setSheetLink] = useState('');
  const [tabs, setTabs] = useState<{ gid: string; name: string }[]>([]);
  const [tab, setTab] = useState('');
  const [sheetNote, setSheetNote] = useState('');
  const [fetching, setFetching] = useState(false);
  const [parsed, setParsed] = useState<Parsed>();
  const [fileName, setFileName] = useState('');
  const [mapping, setMapping] = useState<(Property | null)[]>([]);
  const [keyProperty, setKeyProperty] = useState('');
  // A key is matched on, so it has to be one of the imported columns, of a type that can be matched. Skipping
  // its column or changing its type drops it, instead of keeping a key the list no longer offers.
  const keyChoices = mapping.filter((p): p is Property => !!p && !['person', 'multi_select', 'files'].includes(p.type));
  const importKey = keyChoices.some((p) => p.id === keyProperty) ? keyProperty : '';
  const [busy, setBusy] = useState(false);
  // The import this dialog started: how far it is, and how it ended.
  const [job, setJob] = useState<Doc<'databaseImports'>>();
  const [sent, setSent] = useState(0);
  const [notice, setNotice] = useState('');
  const [exporting, setExporting] = useState<string>();
  const prepare = (text: string) => {
    const csv = readCsv(text);
    const mapped = importMapping(csv, database.properties, () => `p_${crypto.randomUUID().replace(/-/g, '')}`);
    setParsed(csv);
    setMapping(mapped);
    setKeyProperty('');
  };
  const reset = () => {
    setNotice('');
    setParsed(undefined);
    setFileName('');
    setJob(undefined);
    setSent(0);
  };
  const load = async (file: File) => {
    if (!open) return;
    const readId = ++csvReadId.current;
    reset();
    setFileName(file.name);
    try {
      if (file.size > 100 * 1024 * 1024) throw new ImportProblem('CSV files must be 100 MB or smaller.');
      const text = await file.text();
      if (readId === csvReadId.current) prepare(text);
    } catch (error) {
      if (readId === csvReadId.current) setNotice(problemText(error));
    }
  };
  const fetchSheet = async (tabsOnly: boolean) => {
    reset();
    setFetching(true);
    try {
      if (tabsOnly) {
        const result = await loadSheet({ databaseId: database._id, link: sheetLink, tabsOnly: true });
        setTabs(result.tabs ?? []);
        setTab(result.gid);
        setSheetNote(result.note ?? '');
      } else {
        const result = await loadSheet({ databaseId: database._id, link: sheetLink, tab: tab || undefined });
        if (result.csv === undefined) throw new ImportProblem('Google returned no CSV. Try again.');
        prepare(result.csv);
      }
    } catch (error) {
      setNotice(problemText(error));
    } finally {
      setFetching(false);
    }
  };
  // How the last import ended, for a person who closed the window or reloaded while it ran.
  const recent = (last: ImportJob | null | undefined) =>
    last && (last.finishedAt === undefined || openedAt - last.finishedAt < 24 * 60 * 60_000) ? last : undefined;
  const shown = job ?? recent(lastImport);
  const paused = shown?.sourceNeeded !== undefined ? shown : undefined;
  const resume = async () => {
    if (!parsed || !paused) return;
    setBusy(true);
    setNotice('');
    setJob(paused);
    try {
      if (parsed.records.length !== paused.total)
        throw new ImportProblem('Choose the original source with the same number of rows.');
      let step = paused;
      while (step.sourceNeeded !== undefined) {
        const { _id: importId, done: offset, sourceNeeded } = step;
        await send({ importId, offset, records: parsed.records.slice(offset, offset + sourceNeeded) });
        step = await watchImport(backend, importId, setJob);
      }
      if (step.status === 'done') {
        imported(step.batchId);
        toast.success(`${plural(step.added + step.updated, 'row')} imported`);
      }
    } catch (error) {
      setNotice(problemText(error));
    } finally {
      setBusy(false);
    }
  };
  const cancelPaused = async () => {
    if (!paused) return;
    setBusy(true);
    setNotice('');
    try {
      await cancel({ importId: paused._id });
      setJob(await backend.query(api.databaseImports.get, { importId: paused._id }));
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const start = async () => {
    if (!parsed) return;
    setBusy(true);
    setNotice('');
    setJob(undefined);
    setSent(0);
    // Set while rows are still being sent: an import that never got all its rows is cancelled.
    let sending: Id<'databaseImports'> | undefined;
    try {
      if (!mapping.some((p) => p?.type === 'title')) throw new ImportProblem('Map a column to the title property.');
      if (new Set(mapping.filter((p) => !!p).map((p) => p.id)).size !== mapping.filter(Boolean).length)
        throw new ImportProblem('Map each property once.');
      const fresh = mapping.flatMap((p) => (p && !database.properties.some((old) => old.id === p.id) ? [p] : []));
      const batchId = crypto.randomUUID();
      const columns = mapping.map((p) => p?.id ?? null);
      // The server checks every row, adds them as one batch, and ends the import as done or failed.
      const importId = await begin({
        databaseId: database._id,
        batchId,
        total: parsed.records.length,
        columns,
        headers: importHeaderLabels(parsed.headers, columns),
        newProperties: fresh,
        ...(importKey ? { keyProperty: importKey } : {}),
      });
      sending = importId;
      for (const [offset, records] of importChunks(parsed.records)) {
        await send({ importId, offset, records });
        setSent(offset + records.length);
      }
      await run({ importId });
      sending = undefined;
      const ended = await watchImport(backend, importId, setJob);
      if (ended.status === 'done') {
        imported(batchId);
        toast.success(`${plural(ended.added + ended.updated, 'row')} imported`);
      }
    } catch (error) {
      setNotice(problemText(error));
      // Rows that never all arrived are of no use, and would hold up the next import.
      if (sending) void cancel({ importId: sending }).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const exportCsv = async () => {
    setExporting('CSV');
    try {
      const rows: string[][] = [];
      // Ancestors that only give context to a matching child are not part of the export, and a row
      // repeated across pages is written once.
      const exported = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = await backend.query(api.databases.view, {
          databaseId: database._id,
          // Flat: nested pages repeat the ancestors they keep for context, which are not matching rows.
          request: { ...request, today: localDay(), timeZone: viewerZone(), nested: false, cursor, limit: 500 },
        });
        for (const row of page.rows.filter(
          (r: { _id: string; contextOnly?: boolean }) => !r.contextOnly && !exported.has(r._id),
        )) {
          exported.add(row._id);
          rows.push(
            visible.map((p) =>
              p.type === 'relation'
                ? [
                    ...(row.relations?.[p.id]?.rows.map((r: { title: string }) => r.title) ?? []),
                    ...(row.relations?.[p.id]?.hidden ? [`${row.relations[p.id].hidden} restricted`] : []),
                  ].join(', ')
                : csvCell(row.values[p.id], p, members),
            ),
          );
        }
        cursor = page.cursor;
      } while (cursor);
      await downloadFile(
        `${database.name} view`,
        Papa.unparse({ fields: visible.map((p) => p.name), data: rows }, { escapeFormulae: true }),
        'csv',
      );
    } catch (error) {
      toast.error(saveProblem(error));
    } finally {
      setExporting(undefined);
    }
  };
  const exportJson = async () => {
    setExporting('JSON');
    try {
      const selected = [database._id];
      if (includeRelated)
        for (let i = 0; i < selected.length; i++) {
          const db = relatedDatabases?.find((d: { id: string }) => d.id === selected[i]);
          for (const property of db?.properties ?? []) {
            const id = property.settings?.relation?.databaseId;
            if (
              id &&
              relatedDatabases?.some((d: { id: string }) => d.id === id) &&
              !selected.includes(id as typeof database._id)
            )
              selected.push(id as typeof database._id);
          }
          if (selected.length > 50) throw new ImportProblem('Export at most 50 related databases together.');
        }
      const archives: unknown[] = [];
      for (const exportDatabaseId of selected) {
        const rows: unknown[] = [];
        let cursor: string | undefined;
        let meta: unknown;
        let views: unknown;
        do {
          const page = await backend.query(api.databaseExport.archivePage, { databaseId: exportDatabaseId, cursor });
          if (!cursor) {
            meta = page.database;
            views = page.views;
          }
          for (const row of page.rows) {
            let commentItems: unknown[] = row.comments;
            let attachmentItems: unknown[] = row.page?.attachments ?? [];
            for (const resource of ['comments', 'attachments'] as const) {
              if (resource === 'comments' ? row.commentsComplete : row.page?.attachmentsComplete !== false) continue;
              const items: unknown[] = [];
              let detailCursor: string | undefined;
              do {
                const details = await backend.query(api.databaseExport.archiveDetails, {
                  databaseId: exportDatabaseId,
                  rowId: row._id,
                  resource,
                  cursor: detailCursor,
                });
                items.push(...details.page);
                detailCursor = details.isDone ? undefined : details.continueCursor;
              } while (detailCursor);
              if (resource === 'comments') commentItems = items;
              else attachmentItems = items;
            }
            rows.push({
              ...row,
              comments: commentItems,
              commentsComplete: true,
              page: row.page ? { ...row.page, attachments: attachmentItems, attachmentsComplete: true } : null,
            });
          }
          cursor = page.cursor ?? undefined;
        } while (cursor);
        archives.push({ database: meta, views, rows });
      }
      await downloadFile(
        database.name,
        JSON.stringify(
          archives.length === 1
            ? { format: 'atlas-database', version: 1, exportedAt: new Date().toISOString(), ...(archives[0] as object) }
            : { format: 'atlas-databases', version: 2, exportedAt: new Date().toISOString(), databases: archives },
          null,
          2,
        ),
        'json',
      );
    } catch (error) {
      toast.error(saveProblem(error, problemText));
    } finally {
      setExporting(undefined);
    }
  };
  return (
    <>
      {mode === undefined && editable && (
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          Import CSV
        </Button>
      )}
      <Sheet
        open={mode === 'export'}
        onOpenChange={(open) => {
          if (!open) onClose?.();
        }}
      >
        <SheetContent finalFocus={returnFocus} className="overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Export</SheetTitle>
            <SheetDescription>Download this view or the full database.</SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4 db-controls">
            <Card variant="list" render={<ul />}>
              <li className="flex items-center gap-3 p-3">
                <p className="min-w-0 flex-1 text-sm text-muted-foreground">Visible properties and matching rows.</p>
                <Button variant="secondary" disabled={!!exporting} onClick={() => void exportCsv()}>
                  Export CSV
                </Button>
              </li>
              <li className="space-y-2 p-3">
                <div className="flex items-center gap-3">
                  <p className="min-w-0 flex-1 text-sm text-muted-foreground">All rows, views and page content.</p>
                  <Button
                    variant="secondary"
                    disabled={!!exporting || (includeRelated && !relatedDatabases)}
                    onClick={() => void exportJson()}
                  >
                    Export JSON
                  </Button>
                </div>
                {database.properties.some((p) => p.type === 'relation') && (
                  <label className="flex min-h-8 items-center gap-2 text-sm">
                    <Checkbox checked={includeRelated} onCheckedChange={(checked) => setIncludeRelated(checked)} />
                    Include related databases
                  </label>
                )}
              </li>
            </Card>
            {exporting && (
              <p className="text-sm text-muted-foreground" role="status">
                Exporting {exporting}…
              </p>
            )}
          </div>
        </SheetContent>
      </Sheet>
      <Sheet
        open={open}
        onOpenChange={(next) => {
          if (!busy && !fetching) {
            setOpen(next);
            if (!next && params.get('import') === 'sheet') {
              const remaining = new URLSearchParams(params);
              remaining.delete('import');
              setParams(remaining, { replace: true });
            }
          }
        }}
        // A closed import starts again from nothing, so the next file is not shown beside the last one's preview.
        onOpenChangeComplete={(next) => {
          if (next) return;
          reset();
          setMapping([]);
          setKeyProperty('');
        }}
      >
        <SheetContent finalFocus={returnFocus} className="w-full! max-w-3xl!">
          <SheetHeader className="shrink-0">
            <SheetTitle>{source === 'sheet' ? 'Import from Google Sheets' : 'Import CSV'}</SheetTitle>
            <SheetDescription>Match columns and choose a key to update existing rows.</SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-5 db-controls">
            {source === 'sheet' ? (
              <fieldset disabled={busy || fetching} className="space-y-3">
                <label className="block space-y-2 text-sm font-medium">
                  Google Sheets link
                  <Input
                    aria-label="Google Sheets link"
                    type="url"
                    className="font-normal"
                    value={sheetLink}
                    placeholder="https://docs.google.com/spreadsheets/d/…"
                    onChange={(e) => {
                      setSheetLink(e.target.value);
                      setTabs([]);
                      setTab('');
                      setSheetNote('');
                      reset();
                    }}
                  />
                </label>
                <p className="text-xs text-muted-foreground">Share the sheet with Anyone with the link → Viewer.</p>
                <Button
                  variant={tabs.length ? 'secondary' : 'primary'}
                  disabled={!sheetLink.trim() || fetching}
                  onClick={() => void fetchSheet(true)}
                >
                  Find tabs
                </Button>
                {tabs.length > 0 && (
                  <>
                    <div className="flex items-center gap-2 text-sm font-medium">
                      Tab
                      <OptionSelect
                        aria-label="Sheet tab"
                        className="w-56 min-w-0"
                        size="default"
                        value={tab}
                        onChange={(value) => {
                          setTab(value);
                          reset();
                        }}
                        options={[
                          ...(tabs.some((t) => t.gid === tab) ? [] : [{ value: tab, label: 'Linked tab' }]),
                          ...tabs.map((t) => ({ value: t.gid, label: t.name })),
                        ]}
                      />
                    </div>
                    {sheetNote && (
                      <p className="text-xs text-muted-foreground" role="status">
                        {sheetNote}
                      </p>
                    )}
                    <Button variant={parsed ? 'secondary' : 'primary'} onClick={() => void fetchSheet(false)}>
                      Load tab
                    </Button>
                  </>
                )}
              </fieldset>
            ) : (
              // The same drop area as the history import's, in place of the browser's own file control.
              <label
                className="flex cursor-pointer flex-col items-center gap-3 rounded-lg border border-dashed border-input p-6 text-center text-sm text-muted-foreground has-[:focus-visible]:border-ring has-[:disabled]:cursor-default"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!busy && e.dataTransfer.files[0]) void load(e.dataTransfer.files[0]);
                }}
              >
                <Upload className="size-5" aria-hidden />
                <span>
                  {fileName ? (
                    <span className="font-medium text-foreground">{fileName}</span>
                  ) : (
                    'Choose or drop a CSV file'
                  )}
                </span>
                <span
                  className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'text-foreground')}
                  aria-hidden
                >
                  {fileName ? 'Choose another file' : 'Choose file'}
                </span>
                <Input
                  disabled={busy}
                  type="file"
                  accept=".csv,text/csv"
                  aria-label="CSV file"
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    // Cleared, so choosing the same file again reads it again.
                    e.currentTarget.value = '';
                    if (file) void load(file);
                  }}
                />
              </label>
            )}
            {parsed && (
              <>
                <p className="text-sm text-muted-foreground">
                  {plural(parsed.records.length, 'row')} · {plural(parsed.headers.length, 'column')}
                </p>
                <fieldset disabled={busy} className="space-y-3">
                  <Card variant="list" className="divide-y divide-border">
                    {parsed.headers.map((name, i) => {
                      const property = mapping[i];
                      const isNew = property && !database.properties.some((p) => p.id === property.id);
                      return (
                        <div className="grid grid-cols-1 items-center gap-2 p-3 text-sm sm:grid-cols-3" key={i}>
                          <span className="min-w-0 truncate font-medium" title={name}>
                            {name}
                            <span className="block truncate text-xs font-normal text-muted-foreground">
                              {parsed.records[0]?.[i]}
                            </span>
                          </span>
                          <OptionSelect
                            aria-label={`Map ${name}`}
                            className="w-full min-w-0"
                            size="default"
                            value={property?.id ?? ''}
                            onChange={(value) => {
                              const existing = database.properties.find((p) => p.id === value);
                              const next =
                                value === 'new'
                                  ? inferredProperty(
                                      name,
                                      parsed.records.map((r) => r[i] ?? ''),
                                      `p_${crypto.randomUUID().replace(/-/g, '')}`,
                                    )
                                  : (existing ?? null);
                              setMapping(mapping.map((p, j) => (j === i ? next : p)));
                            }}
                            options={[
                              { value: '', label: 'Skip' },
                              ...database.properties
                                .filter((p) => !automatic(p.type))
                                .map((p) => ({ value: p.id, label: p.name })),
                              ...(isNew ? [{ value: property.id, label: `New: ${property.name}` }] : []),
                              { value: 'new', label: 'New property' },
                            ]}
                          />
                          {isNew ? (
                            <div className="flex min-w-0 gap-1.5">
                              <Input
                                aria-label={`Name for ${name}`}
                                className="w-1/2 min-w-0"
                                value={property.name}
                                onChange={(e) =>
                                  setMapping(
                                    mapping.map((p, j) => (j === i ? { ...property, name: e.target.value } : p)),
                                  )
                                }
                              />
                              <OptionSelect
                                aria-label={`Type for ${name}`}
                                className="w-1/2 min-w-0"
                                size="default"
                                value={property.type}
                                onChange={(value) => {
                                  try {
                                    const next = csvOptions(
                                      { ...property, type: value as Property['type'] },
                                      parsed.records.map((r) => r[i] ?? ''),
                                    );
                                    setMapping(mapping.map((p, j) => (j === i ? next : p)));
                                  } catch (error) {
                                    // Its only failure is a plain message about the column (too many options for a select).
                                    setNotice(error instanceof Error ? error.message : errorText(error));
                                  }
                                }}
                                options={(
                                  [
                                    'text',
                                    'number',
                                    'select',
                                    'multi_select',
                                    'status',
                                    'date',
                                    'checkbox',
                                    'url',
                                    'email',
                                    'phone',
                                  ] as const
                                ).map((type) => ({ value: type, label: typeLabel(type) }))}
                              />
                            </div>
                          ) : (
                            <span className="text-muted-foreground">
                              {property ? typeLabel(property.type) : 'Skipped'}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </Card>
                  <div className="flex items-center gap-2 text-sm font-medium">
                    Key column
                    <OptionSelect
                      aria-label="Import key column"
                      className="w-56 min-w-0"
                      size="default"
                      value={importKey}
                      onChange={setKeyProperty}
                      options={[
                        { value: '', label: 'Add every row' },
                        ...keyChoices.map((p) => ({ value: p.id, label: p.name })),
                      ]}
                    />
                  </div>
                </fieldset>
                <Card className="overflow-hidden">
                  <Table className="text-xs">
                    <TableHeader>
                      <TableRow>
                        {parsed.headers.map((h) => (
                          <TableHead key={h}>{h}</TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {parsed.records.slice(0, 5).map((r, i) => (
                        <TableRow key={i}>
                          {parsed.headers.map((_, j) => (
                            <TableCell key={j} className="h-8 max-w-48 truncate">
                              {r[j]}
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </Card>
                <Button disabled={busy || job?.status === 'done'} onClick={() => void (paused ? resume() : start())}>
                  {busy ? 'Importing…' : paused ? 'Resume import' : 'Import rows'}
                </Button>
              </>
            )}
            <ImportStatus
              job={paused ?? job ?? (parsed || busy ? undefined : shown)}
              earlier={!job && !parsed && !busy}
              sending={busy && !job && parsed ? { sent, total: parsed.records.length } : undefined}
              undoImport={editable ? undoImport : undefined}
            />
            {paused && (
              <Button variant="secondary" disabled={busy} onClick={() => void cancelPaused()}>
                Cancel import
              </Button>
            )}
            {notice && (
              <p className="text-sm text-destructive" role="alert">
                {notice}
              </p>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
