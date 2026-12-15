import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { Maximize2, Minus, Plus, Upload } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Hint } from '@/components/Hint';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useIsMobile } from '@/hooks/use-mobile';
import { MapCanvas, type MapHandle } from './map/MapCanvas';
import { SessionPanel, Panel } from './map/SessionPanel';
import { buildTree, search, type ItemRow, type SessionRow } from './map/layout';
import { HistoryHeader } from './HistoryHeader';
import { useHistoryFields, useHistoryFilters } from './hooks';
import { facetArgs, keeps, narrows, TEXT, type ImportSource } from './model';

/** The map applies every filter itself (model.ts `keeps`), so its layout is asked for no facet of its own. */
const ALL = { project: '', kind: '', outcome: '' };

/** Everything you have said to an agent, as a map you can zoom: projects, their topics, sessions, and what they decided. */
export function MapPage() {
  const { workspaceId } = useParams();
  const base = `/w/${workspaceId}/history`;
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const [filters, setFilters] = useHistoryFilters();
  const fields = useHistoryFields(facetArgs(filters).project);
  const [importing, setImporting] = useState<ImportSource | null>(null);
  const q = filters.find((f) => f.field === TEXT.id)?.values[0]?.trim() ?? '';
  const [focusId, setFocusId] = useState<string | null>(null);
  const handle = useRef<MapHandle>(null);
  const branchList = useRef<HTMLElement>(null);
  const keepFocus = useRef(false);

  const sessions = useQuery(api.history.map);
  const items = useQuery(api.historyWeb.mapItemsAll);
  const late = useSkeletonDelay(sessions === undefined);
  const facetKey = JSON.stringify(filters.filter((f) => f.field !== TEXT.id));
  // Only the facets pick sessions: a new search text keeps the tree, and only highlights within it.
  const facets = useMemo(() => JSON.parse(facetKey) as typeof filters, [facetKey]);
  const kept = useMemo(() => (sessions ? (sessions as SessionRow[]).filter((s) => keeps(facets, s)) : null), [sessions, facets]);
  const tree = useMemo(() => (kept ? buildTree(kept, (items ?? []) as ItemRow[], ALL) : null), [kept, items]);
  const found = useMemo(() => (tree ? search(tree, q) : null), [tree, q]);
  const none = sessions !== undefined && !sessions.length;

  // A new search shows its hits at once: the text arrives from the Filter, not from a box with its own Enter.
  // Only a new text moves the view, so a live update to the map never pulls it away from where you panned.
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!q) shownFor.current = null;
    if (!q || shownFor.current === q || !found?.hit.size) return;
    shownFor.current = q;
    handle.current?.show([...found.hit]);
  }, [found, q]);

  const selectedId = params.get('s');
  const select = useCallback((id: string | null) => setParams((p) => { const n = new URLSearchParams(p); if (id) n.set('s', id); else n.delete('s'); return n; }, { replace: true }), [setParams]);
  const open = selectedId && tree?.byId.has(selectedId) ? selectedId : null;
  const inset = open ? (mobile ? { right: 0, bottom: Math.round(window.innerHeight * 0.5) } : { right: 380, bottom: 0 }) : { right: 0, bottom: 0 };
  const scope = open ? tree!.byId.get(open)! : focusId ? tree?.byId.get(focusId) ?? null : null;
  // What the branch list offers: the children of where you are (a session's siblings while one is open).
  const here = scope?.kind === 'session' ? scope.parent : scope ?? tree?.root;
  const branches = (here?.children ?? []).filter((n) => n.kind === 'project' || n.kind === 'topic' || n.kind === 'session').slice(0, 60);
  // Opening a branch replaces the list, so focus moves to its first entry instead of falling out of it.
  useEffect(() => {
    if (!keepFocus.current) return;
    keepFocus.current = false;
    if (!branchList.current?.contains(document.activeElement)) branchList.current?.querySelector('button')?.focus();
  }, [here]);
  const trail = scope ? [...(function* () { for (let n: typeof scope | null = scope; n && n.kind !== 'root'; n = n.parent) yield n; })()].reverse() : [];
  const status = found ? `${found.hit.size} ${found.hit.size === 1 ? 'match' : 'matches'}` : tree ? `${tree.sessions} sessions` : '';

  return (
    <>
      <HistoryHeader
        view="map"
        base={base}
        trail={[{ label: 'History', href: base }, { label: 'Map' }]}
        filters={filters}
        onFilters={(f) => { setFocusId(null); setFilters(f); }}
        fields={fields}
        importing={importing}
        onImport={setImporting}
        bare={none}
      />
      <div className="history-map relative min-h-0 flex-1 overflow-hidden">
        {sessions === undefined && late && (
          <div className="absolute inset-0 grid place-items-center" role="status">
            <Skeleton className="size-56 rounded-full" />
            <span className="sr-only">Drawing the map</span>
          </div>
        )}
        {none && <Empty line="No history yet" action={{ label: 'Import history', icon: Upload, onClick: () => setImporting('claude.ai') }} />}
        {tree && !none && !tree.sessions && (
          <Empty line={narrows(filters) ? 'No sessions match' : 'No history yet'} texture={false} action={narrows(filters) ? { label: 'Clear filters', onClick: () => setFilters([]) } : undefined} />
        )}
        {tree && !!tree.sessions && (
          <>
            <MapCanvas ref={handle} tree={tree} fitKey={facetKey} focusId={focusId} selectedId={open} found={found} inset={inset} onFocus={setFocusId} onSelect={select} />
            <nav aria-label="Where you are" className="no-scrollbar absolute top-3 left-3 z-10 flex max-w-[70%] items-center gap-0.5 overflow-x-auto rounded-lg bg-popover p-0.5 text-xs shadow-float">
              <Button variant="ghost" size="xs" onClick={() => { select(null); setFocusId(null); }} className={trail.length ? 'shrink-0 text-muted-foreground' : 'shrink-0 text-foreground'}>
                All
              </Button>
              {trail.map((n, i) => (
                <span key={n.id} className="flex shrink-0 items-center gap-0.5">
                  <span className="text-subtle-foreground" aria-hidden>/</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    className={i === trail.length - 1 ? 'max-w-40 shrink-0 text-foreground' : 'max-w-40 shrink-0 text-muted-foreground'}
                    onClick={() => (n.kind === 'session' ? select(n.id) : (select(null), setFocusId(n.id)))}
                  >
                    <span className="min-w-0 truncate">{n.label}</span>
                  </Button>
                </span>
              ))}
              <span className="shrink-0 px-2 text-subtle-foreground tabular-nums" aria-live="polite">{status}</span>
            </nav>
            {/* The canvas can't be tabbed through, so keyboard and screen reader users pick branches here.
                It stays out of sight until it has focus. */}
            <nav ref={branchList} aria-label="Branches on the map" className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:top-14 focus-within:left-3 focus-within:z-20 focus-within:max-h-[60%] focus-within:w-60 focus-within:overflow-y-auto focus-within:rounded-lg focus-within:bg-popover focus-within:p-1 focus-within:shadow-float">
              <p className="flex h-7 items-center px-2 type-label">{here?.kind === 'root' ? 'Projects' : `In ${here?.label}`}</p>
              <ul>
                {branches.map((n) => (
                  <li key={n.id}>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-current={n.id === open ? 'true' : undefined}
                      onClick={() => { keepFocus.current = true; if (n.kind === 'session') select(n.id); else { select(null); setFocusId(n.id); } }}
                      className="w-full justify-between font-normal aria-[current=true]:bg-fill-selected"
                    >
                      <span className="truncate">{n.label}</span>
                      {n.kind !== 'session' && <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">{n.count}</span>}
                    </Button>
                  </li>
                ))}
              </ul>
            </nav>
            <div className="absolute bottom-3 z-10 flex flex-col rounded-lg bg-popover p-0.5 shadow-float transition-[right] duration-(--dur-slow) ease-(--ease-out)" style={{ right: 12 + (mobile ? 0 : inset.right), bottom: mobile ? 12 + inset.bottom : 12 }}>
              <Hint label="Zoom in">
                <Button variant="ghost" size="icon-sm" aria-label="Zoom in" onClick={() => handle.current?.zoom(1.5)}><Plus /></Button>
              </Hint>
              <Hint label="Zoom out">
                <Button variant="ghost" size="icon-sm" aria-label="Zoom out" onClick={() => handle.current?.zoom(1 / 1.5)}><Minus /></Button>
              </Hint>
              <Hint label="Fit everything">
                <Button variant="ghost" size="icon-sm" aria-label="Fit everything" onClick={() => { select(null); setFocusId(null); handle.current?.fit(); }}><Maximize2 /></Button>
              </Hint>
            </div>
            <ul className="pointer-events-none absolute bottom-3 left-1/2 z-10 hidden h-7 -translate-x-1/2 items-center gap-3 rounded-lg bg-popover px-3 text-xs text-subtle-foreground shadow-float lg:flex" aria-label="Legend" style={{ marginLeft: -inset.right / 2 }}>
              <li className="flex items-center gap-1.5"><i className="size-2 rounded-full bg-muted-foreground" /> project, topic, session</li>
              <li className="flex items-center gap-1.5"><i className="size-2 rotate-45 bg-room-boards" /> decision</li>
              <li className="flex items-center gap-1.5"><i className="size-2 rounded-full border-2 border-info-fg" /> open work</li>
              <li className="flex items-center gap-1.5"><i className="size-2 rounded-full border border-dashed border-room-boards" /> low confidence</li>
            </ul>
            <Panel open={!!open} mobile={mobile} onClose={() => select(null)}>{open && <SessionPanel id={open} base={base} onClose={() => select(null)} onOpen={(p) => void navigate(p)} />}</Panel>
          </>
        )}
      </div>
    </>
  );
}
