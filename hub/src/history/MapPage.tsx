import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { ArrowLeft, Maximize2, Minus, Plus, Search, X } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { NativeSelect } from '@/components/NativeSelect';
import { useIsMobile } from '@/hooks/use-mobile';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useWorkspace } from '@/shell/workspace';
import { MapCanvas, type MapHandle } from './map/MapCanvas';
import { SessionPanel, Panel } from './map/SessionPanel';
import { buildTree, search, type Filters, type ItemRow, type SessionRow } from './map/layout';
import { composing } from '@/lib/keys';

const uniq = (xs: (string | undefined)[] = []) => [...new Set(xs.filter((x): x is string => !!x))].sort();
const sel = (label: string, xs: string[] = []) => [{ value: '', label }, ...xs.map((x) => ({ value: x, label: x }))];

/** Everything you have said to an agent, as a map you can zoom: projects, their topics, sessions, and what they decided. */
export function MapPage() {
  const { workspaceId } = useParams();
  const w = useWorkspace();
  const base = `/w/${workspaceId}/history`;
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const [f, setF] = useState<Filters>({ project: '', kind: '', outcome: '' });
  const [q, setQ] = useState('');
  const [focusId, setFocusId] = useState<string | null>(null);
  const handle = useRef<MapHandle>(null);
  const branchList = useRef<HTMLElement>(null);
  const keepFocus = useRef(false);

  const sessions = useQuery(api.history.map);
  const items = useQuery(api.historyWeb.mapItemsAll);
  const selectedId = params.get('s');
  const tree = useMemo(() => (sessions ? buildTree(sessions as SessionRow[], (items ?? []) as ItemRow[], f) : null), [sessions, items, f]);
  const found = useMemo(() => (tree ? search(tree, q.trim()) : null), [tree, q]);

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

  return (
    <>
      <PageHeader
        trail={[
          { label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` },
          { label: 'History', to: base },
          { label: 'History map' },
        ]}
      >
        <Button variant="ghost" size="sm" className="max-md:hidden" aria-label="Back to history search" render={<Link to={base} />}><ArrowLeft /> Search</Button>
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-base sm:px-4">
          <div className="relative min-w-40 flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" aria-hidden />
            <Input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !composing(e) && found?.hit.size) handle.current?.show([...found.hit]); if (e.key === 'Escape') setQ(''); }} placeholder="Find on the map" aria-label="Find on the map" className="h-8 pl-7" />
            {q && <button type="button" aria-label="Clear search" onClick={() => setQ('')} className="absolute top-1.5 right-1.5 rounded p-1 text-muted-foreground hover:text-foreground"><X className="size-3.5" /></button>}
          </div>
          <NativeSelect aria-label="Project" value={f.project} onChange={(v) => { setFocusId(null); setF({ ...f, project: v }); }} options={sel('All projects', uniq(sessions?.map((s) => s.project)))} />
          <NativeSelect aria-label="Kind" value={f.kind} onChange={(v) => setF({ ...f, kind: v })} options={sel('Any kind', uniq(sessions?.map((s) => s.kind)))} />
          <NativeSelect aria-label="Outcome" value={f.outcome} onChange={(v) => setF({ ...f, outcome: v })} options={sel('Any outcome', uniq(sessions?.map((s) => s.outcome)))} />
          <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">
            {found ? `${found.hit.size} match${found.hit.size === 1 ? '' : 'es'}` : tree ? `${tree.sessions} sessions` : ''}
          </span>
        </div>
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {sessions === undefined && (
            <div className="absolute inset-0 grid place-items-center" role="status"><Skeleton className="size-56 rounded-full" /><span className="sr-only">Loading the map</span></div>
          )}
          {tree && !tree.sessions && <Empty title="Nothing to map">Import some history, then run the label command to sort it into topics.</Empty>}
          {tree && !!tree.sessions && (
            <>
              <MapCanvas ref={handle} tree={tree} fitKey={`${f.project}|${f.kind}|${f.outcome}`} focusId={focusId} selectedId={open} found={found} inset={inset} onFocus={setFocusId} onSelect={select} />
              <nav aria-label="Where you are" className="absolute top-3 left-3 z-10 flex max-w-[70%] items-center gap-1 overflow-x-auto [scrollbar-width:none] rounded-full border bg-card/90 px-1.5 py-1 text-xs shadow-raised backdrop-blur">
                <button type="button" onClick={() => { select(null); setFocusId(null); }} className="rounded-full px-2 py-0.5 font-medium hover:bg-muted">History</button>
                {trail.map((n) => (
                  <span key={n.id} className="flex items-center gap-1">
                    <span className="text-muted-foreground" aria-hidden>/</span>
                    <button type="button" onClick={() => (n.kind === 'session' ? select(n.id) : (select(null), setFocusId(n.id)))} className="max-w-40 truncate rounded-full px-2 py-0.5 hover:bg-muted">{n.label}</button>
                  </span>
                ))}
              </nav>
              {/* The canvas can't be tabbed through, so keyboard and screen reader users pick branches here.
                  It stays out of sight until it has focus. */}
              <nav ref={branchList} aria-label="Branches on the map" className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:top-12 focus-within:left-3 focus-within:z-20 focus-within:max-h-[60%] focus-within:w-64 focus-within:overflow-y-auto focus-within:rounded-xl focus-within:border focus-within:bg-card focus-within:p-1 focus-within:shadow-raised">
                <p className="px-2 py-1 text-xs text-muted-foreground">{here?.kind === 'root' ? 'Projects' : `In ${here?.label}`}</p>
                <ul>
                  {branches.map((n) => (
                    <li key={n.id}>
                      <button type="button" aria-current={n.id === open ? 'true' : undefined} onClick={() => { keepFocus.current = true; if (n.kind === 'session') select(n.id); else { select(null); setFocusId(n.id); } }} className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none aria-[current=true]:font-medium">
                        <span className="truncate">{n.label}</span>
                        {n.kind !== 'session' && <span className="shrink-0 text-xs text-muted-foreground">{n.count}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
              <div className="absolute bottom-3 z-10 flex flex-col overflow-hidden rounded-xl border bg-card/90 shadow-raised backdrop-blur transition-[right] duration-300" style={{ right: 12 + (mobile ? 0 : inset.right), bottom: mobile ? 12 + inset.bottom : 12 }}>
                <Button variant="ghost" size="icon" aria-label="Zoom in" onClick={() => handle.current?.zoom(1.5)}><Plus /></Button>
                <Button variant="ghost" size="icon" aria-label="Zoom out" onClick={() => handle.current?.zoom(1 / 1.5)}><Minus /></Button>
                <Button variant="ghost" size="icon" className="phone-fit-map" aria-label="Fit everything" onClick={() => { select(null); setFocusId(null); handle.current?.fit(); }}><Maximize2 /><span data-mobile-only className="hidden">Fit</span></Button>
              </div>
              <ul className="pointer-events-none absolute bottom-3.5 left-1/2 z-10 hidden -translate-x-1/2 items-center gap-3 rounded-full border bg-card/80 px-3 py-1 text-2xs text-muted-foreground backdrop-blur lg:flex" aria-label="Legend" style={{ marginLeft: -inset.right / 2 }}>
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full bg-foreground/70" /> project, topic, session</li>
                <li className="flex items-center gap-1.5"><i className="size-2 rotate-45 bg-room-boards" /> decision</li>
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full border-2 border-room-inbox" /> open work</li>
                <li className="flex items-center gap-1.5"><i className="size-2.5 rounded-full border border-dashed border-room-boards" /> low confidence</li>
              </ul>
              <Panel open={!!open} mobile={mobile} onClose={() => select(null)}>{open && <SessionPanel id={open} base={base} onClose={() => select(null)} onOpen={(p) => navigate(p)} />}</Panel>
            </>
          )}
        </div>
      </div>
    </>
  );
}
