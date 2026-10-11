import { useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { useSearchParams } from 'react-router';
import Papa from 'papaparse';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { downloadFile } from '@/knowledge/templates';
import { errorText } from '@/lib/errors';
import {
  automatic,
  displayValue,
  localDay,
  type Property,
  type Values,
  type ViewRequest,
} from '../../shared/databases';
import { csvOptions, csvValues, inferredProperty, readCsv } from '../../shared/databaseCsv';
import { importMapping } from '../../shared/databaseImport';

type Parsed = ReturnType<typeof readCsv>;
export function ImportExport({
  database,
  request,
  visible,
  editable,
  imported,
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
  members: { id: string; name: string }[];
}) {
  const relatedDatabases = useQuery(api.databaseRelations.targets, { databaseId: database._id });
  const [includeRelated, setIncludeRelated] = useState(true);
  const backend = useConvex();
  const add = useMutation(api.databases.rowsAdd);
  const schema = useMutation(api.databases.properties);
  const [params, setParams] = useSearchParams();
  // Knowledge → New opens the Sheets import with ?import=sheet; the ⋯ menu opens either source.
  const [linkedSheet, setLinkedSheet] = useState(() => editable && params.get('import') === 'sheet');
  const [localOpen, setLocalOpen] = useState(false);
  const open = linkedSheet || (mode === undefined ? localOpen : mode === 'import' || mode === 'sheet');
  const source: 'csv' | 'sheet' = linkedSheet || mode === 'sheet' ? 'sheet' : 'csv';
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
  const [mapping, setMapping] = useState<(Property | null)[]>([]);
  const [keyProperty, setKeyProperty] = useState('');
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(0);
  const [batch, setBatch] = useState<string>();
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
    setCount(0);
    setBatch(undefined);
  };
  const load = async (file: File) => {
    reset();
    try {
      if (file.size > 100 * 1024 * 1024) throw new Error('CSV files must be 100 MB or smaller.');
      prepare(await file.text());
    } catch (error) {
      setNotice(errorText(error));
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
        if (result.csv === undefined) throw new Error('Google returned no CSV. Try again.');
        prepare(result.csv);
      }
    } catch (error) {
      setNotice(errorText(error));
    } finally {
      setFetching(false);
    }
  };
  const valuesFor = (record: string[]) => {
    const current = mapping.map((p) => (p ? (database.properties.find((old) => old.id === p.id) ?? p) : null));
    const values = csvValues(record, current);
    for (const p of current)
      if (p?.type === 'person' && Array.isArray(values[p.id]))
        values[p.id] = (values[p.id] as string[]).map(
          (name) => members.find((m) => m.id === name || m.name.toLowerCase() === name.toLowerCase())?.id ?? name,
        );
    return values;
  };
  const start = async () => {
    if (!parsed) return;
    setBusy(true);
    setNotice('');
    const batchId = batch ?? crypto.randomUUID();
    setBatch(batchId);
    imported(batchId);
    try {
      if (!mapping.some((p) => p?.type === 'title')) throw new Error('Map a column to the title property.');
      if (new Set(mapping.filter((p) => !!p).map((p) => p.id)).size !== mapping.filter(Boolean).length)
        throw new Error('Map each property once.');
      const fresh = mapping.flatMap((p) => (p && !database.properties.some((old) => old.id === p.id) ? [p] : []));
      if (fresh.length) await schema({ databaseId: database._id, properties: [...database.properties, ...fresh] });
      for (let offset = count; offset < parsed.records.length; offset += 500) {
        const rows: Values[] = parsed.records.slice(offset, offset + 500).map(valuesFor);
        await add({ databaseId: database._id, rows, keyProperty: keyProperty || undefined, batchId });
        setCount(Math.min(offset + 500, parsed.records.length));
      }
      toast.success(`${parsed.records.length.toLocaleString('en-IN')} rows imported`);
    } catch (error) {
      setNotice(errorText(error));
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
          request: { ...request, today: localDay(), nested: false, cursor, limit: 500 },
        });
        for (const row of page.rows.filter(
          (r: { _id: string; contextOnly?: boolean }) => !r.contextOnly && !exported.has(r._id),
        )) {
          exported.add(row._id);
          rows.push(
            visible.map((p) =>
              ['person', 'created_by', 'edited_by'].includes(p.type)
                ? (Array.isArray(row.values[p.id])
                    ? (row.values[p.id] as string[])
                    : typeof row.values[p.id] === 'string'
                      ? [row.values[p.id] as string]
                      : []
                  )
                    .map((id) => members.find((m) => m.id === id)?.name ?? id)
                    .join(', ')
                : p.type === 'relation'
                  ? [
                      ...(row.relations?.[p.id]?.rows.map((r: { title: string }) => r.title) ?? []),
                      ...(row.relations?.[p.id]?.hidden ? [`${row.relations[p.id].hidden} restricted`] : []),
                    ].join(', ')
                  : displayValue(row.values[p.id], p),
            ),
          );
        }
        cursor = page.cursor;
      } while (cursor);
      downloadFile(
        `${database.name} view`,
        Papa.unparse({ fields: visible.map((p) => p.name), data: rows }, { escapeFormulae: true }),
        'csv',
      );
    } catch (error) {
      toast.error(errorText(error));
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
          if (selected.length > 50) throw new Error('Export at most 50 related databases together.');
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
      downloadFile(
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
      toast.error(errorText(error));
    } finally {
      setExporting(undefined);
    }
  };
  return (
    <>
      {mode === undefined && editable && (
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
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
            <Button variant="outline" disabled={!!exporting} onClick={() => void exportCsv()}>
              Export CSV
            </Button>
            <p className="text-base text-muted-foreground">Visible properties and matching rows.</p>
            <Button
              variant="outline"
              disabled={!!exporting || (includeRelated && !relatedDatabases)}
              onClick={() => void exportJson()}
            >
              Export JSON
            </Button>
            <p className="text-base text-muted-foreground">All rows, views and page content.</p>
            {database.properties.some((p) => p.type === 'relation') && (
              <label className="text-base flex gap-2 items-center">
                <input type="checkbox" checked={includeRelated} onChange={(e) => setIncludeRelated(e.target.checked)} />
                Include related databases
              </label>
            )}
            {exporting && (
              <p className="text-base text-muted-foreground" role="status">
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
      >
        <SheetContent finalFocus={returnFocus} className="w-full! max-w-3xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{source === 'sheet' ? 'Import from Google Sheets' : 'Import CSV'}</SheetTitle>
            <SheetDescription>Match columns and choose a key to update existing rows.</SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4 db-controls">
            {source === 'sheet' ? (
              <fieldset disabled={busy || fetching || count > 0} className="space-y-3">
                <label className="block text-base">
                  Google Sheets link
                  <input
                    aria-label="Google Sheets link"
                    type="url"
                    className="block mt-2 w-full rounded border p-2"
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
                <Button disabled={!sheetLink.trim()} onClick={() => void fetchSheet(true)}>
                  {fetching ? 'Loading…' : 'Find tabs'}
                </Button>
                {tabs.length > 0 && (
                  <>
                    <label className="flex items-center gap-2 text-base">
                      Tab
                      <select
                        aria-label="Sheet tab"
                        value={tab}
                        onChange={(e) => {
                          setTab(e.target.value);
                          reset();
                        }}
                      >
                        {!tabs.some((t) => t.gid === tab) && <option value={tab}>Linked tab</option>}
                        {tabs.map((t) => (
                          <option key={t.gid} value={t.gid}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {sheetNote && (
                      <p className="text-xs text-muted-foreground" role="status">
                        {sheetNote}
                      </p>
                    )}
                    <Button onClick={() => void fetchSheet(false)}>Load tab</Button>
                  </>
                )}
              </fieldset>
            ) : (
              <label
                className="block border-2 border-dashed rounded-lg p-5 text-base"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!busy && e.dataTransfer.files[0]) void load(e.dataTransfer.files[0]);
                }}
              >
                Choose or drop a CSV file
                <input
                  disabled={busy}
                  type="file"
                  accept=".csv,text/csv"
                  aria-label="CSV file"
                  className="block mt-2 max-w-full"
                  onChange={(e) => {
                    if (e.target.files?.[0]) void load(e.target.files[0]);
                  }}
                />
              </label>
            )}
            {parsed && (
              <>
                <p className="text-base text-muted-foreground">
                  {parsed.records.length.toLocaleString('en-IN')} rows · {parsed.headers.length} columns
                </p>
                <fieldset disabled={busy || count > 0} className="space-y-3">
                  {parsed.headers.map((name, i) => {
                    const property = mapping[i];
                    const isNew = property && !database.properties.some((p) => p.id === property.id);
                    return (
                      <div
                        className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-base items-center border-b pb-2"
                        key={i}
                      >
                        <span className="truncate" title={name}>
                          {name}
                          <small className="block text-muted-foreground truncate">{parsed.records[0]?.[i]}</small>
                        </span>
                        <select
                          aria-label={`Map ${name}`}
                          value={property?.id ?? ''}
                          onChange={(e) => {
                            const existing = database.properties.find((p) => p.id === e.target.value);
                            const next =
                              e.target.value === 'new'
                                ? inferredProperty(
                                    name,
                                    parsed.records.map((r) => r[i] ?? ''),
                                    `p_${crypto.randomUUID().replace(/-/g, '')}`,
                                  )
                                : (existing ?? null);
                            setMapping(mapping.map((p, j) => (j === i ? next : p)));
                          }}
                        >
                          <option value="">Skip</option>
                          {database.properties
                            .filter((p) => !automatic(p.type))
                            .map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                          {isNew && <option value={property.id}>New: {property.name}</option>}
                          <option value="new">New property</option>
                        </select>
                        {isNew ? (
                          <div className="flex gap-1">
                            <input
                              aria-label={`Name for ${name}`}
                              className="min-w-0 w-1/2 rounded border p-1"
                              value={property.name}
                              onChange={(e) =>
                                setMapping(mapping.map((p, j) => (j === i ? { ...property, name: e.target.value } : p)))
                              }
                            />
                            <select
                              aria-label={`Type for ${name}`}
                              className="min-w-0 w-1/2"
                              value={property.type}
                              onChange={(e) => {
                                try {
                                  const next = csvOptions(
                                    { ...property, type: e.target.value as Property['type'] },
                                    parsed.records.map((r) => r[i] ?? ''),
                                  );
                                  setMapping(mapping.map((p, j) => (j === i ? next : p)));
                                } catch (error) {
                                  setNotice(errorText(error));
                                }
                              }}
                            >
                              {[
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
                              ].map((type) => (
                                <option key={type} value={type}>
                                  {type.replace(/_/g, ' ')}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">
                            {property?.type.replace(/_/g, ' ') ?? 'Skipped'}
                          </span>
                        )}
                      </div>
                    );
                  })}
                  <label className="flex gap-2 items-center text-base">
                    Key column
                    <select
                      aria-label="Import key column"
                      value={keyProperty}
                      onChange={(e) => setKeyProperty(e.target.value)}
                    >
                      <option value="">Add every row</option>
                      {mapping
                        .filter((p): p is Property => !!p && !['person', 'multi_select', 'files'].includes(p.type))
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                    </select>
                  </label>
                </fieldset>
                <div className="overflow-x-auto rounded border text-xs">
                  <table className="min-w-full">
                    <thead>
                      <tr>
                        {parsed.headers.map((h) => (
                          <th key={h} className="px-2 py-1 text-left">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.records.slice(0, 5).map((r, i) => (
                        <tr key={i}>
                          {parsed.headers.map((_, j) => (
                            <td key={j} className="px-2 py-1 max-w-48 truncate">
                              {r[j]}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {count > 0 && (
                  <div role="status">
                    <progress className="w-full" value={count} max={parsed.records.length} />
                    <p className="text-xs text-muted-foreground">
                      {count.toLocaleString('en-IN')} of {parsed.records.length.toLocaleString('en-IN')} rows
                    </p>
                  </div>
                )}
                <Button disabled={busy || count === parsed.records.length} onClick={() => void start()}>
                  {busy ? 'Importing…' : count ? 'Resume import' : 'Import rows'}
                </Button>
              </>
            )}
            {notice && (
              <p className="text-base text-destructive" role="alert">
                {notice}
                {count > 0 ? ' Completed batches are kept. Undo the batch from the database to start over.' : ''}
              </p>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
