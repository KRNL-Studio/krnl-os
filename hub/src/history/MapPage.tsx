import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { ArrowLeft } from 'lucide-react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { NativeSelect } from '@/components/NativeSelect';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { cn } from '@/lib/utils';

type Sessions = FunctionReturnType<typeof api.history.map>;
type Items = FunctionReturnType<typeof api.history.mapItems>;
type Kind = 'root' | 'project' | 'topic' | 'session' | 'decision' | 'open';
type Node = { id: string; kind: Kind; label: string; count: number; to?: string; flagged?: boolean; faded?: boolean; children: Node[]; x: number; y: number };

const COL = 290;
const ROW = 24;
const PAD = 24;
const uniq = (xs: (string | undefined)[] = []) => [...new Set(xs.filter((x): x is string => !!x))].sort();
const radius = (n: Node) => (n.kind === 'project' ? Math.min(22, 6 + Math.sqrt(n.count) * 1.4) : n.kind === 'topic' ? Math.min(16, 4 + Math.sqrt(n.count) * 1.8) : n.kind === 'session' ? 4 : 3);
const FILL: Record<Kind, string> = { root: 'fill-foreground', project: 'fill-room-chat', topic: 'fill-room-docs', session: 'fill-muted-foreground', decision: 'fill-room-boards', open: 'fill-room-inbox' };

/** Project -> topic -> session -> decisions and open work, from the labelled sessions that pass the filters. */
function build(sessionRows: Sessions, itemRows: Items | undefined, f: { project: string; kind: string; outcome: string }) {
  const byProject = new Map<string, Map<string, Node[]>>();
  const mine = new Map<string, Items>();
  for (const i of itemRows ?? []) mine.set(i.session, [...(mine.get(i.session) ?? []), i]);
  let sessions = 0;
  for (const s of sessionRows) {
    if ((f.project && s.project !== f.project) || (f.kind && s.kind !== f.kind) || (f.outcome && s.outcome !== f.outcome)) continue;
    const kids: Node[] = (mine.get(s.id) ?? []).map((i) => ({ id: i.id, kind: i.type, label: i.text, count: 1, to: `${s.id}?seq=${i.seq}`, flagged: i.flagged, faded: !!i.state, children: [], x: 0, y: 0 }));
    const topics = byProject.get(s.project) ?? new Map<string, Node[]>();
    const topic = s.topic ?? (s.messages < 2 ? 'Too short to label' : 'Not labelled yet');
    topics.set(topic, [...(topics.get(topic) ?? []), { id: s.id, kind: 'session', label: s.title, count: s.messages, to: s.id, flagged: s.flagged, children: kids, x: 0, y: 0 }]);
    byProject.set(s.project, topics);
    sessions++;
  }
  const projects: Node[] = [...byProject].map(([name, topics]) => {
    let kids: Node[] = [...topics].map(([t, ss]): Node => ({ id: `${name}/${t}`, kind: 'topic', label: t, count: ss.length, children: ss, x: 0, y: 0 })).sort((a, b) => b.count - a.count);
    // Topics of a single session crowd the map: fold them into one "one-off sessions" branch when there are many.
    const single = kids.filter((k) => k.count === 1);
    if (single.length > 4) {
      const rest = kids.filter((k) => k.count > 1);
      kids = [...rest, { id: `${name}/~one-offs`, kind: 'topic', label: 'One-off sessions', count: single.length, children: single.flatMap((k) => k.children), x: 0, y: 0 }];
    }
    return { id: name, kind: 'project', label: name, count: kids.reduce((n, k) => n + k.count, 0), children: kids, x: 0, y: 0 };
  });
  projects.sort((a, b) => b.count - a.count);
  return { root: { id: 'root', kind: 'root', label: 'History', count: sessions, children: projects, x: 0, y: 0 } as Node, sessions };
}

/** Left-to-right tidy tree over the nodes that are open. Returns what is on screen and the links between. */
function layout(root: Node, open: Set<string>) {
  const nodes: Node[] = [];
  const links: [Node, Node][] = [];
  let row = 0;
  const place = (n: Node, depth: number) => {
    n.x = PAD + depth * COL;
    nodes.push(n);
    const kids = n.kind === 'root' || n.kind === 'session' || open.has(n.id) ? n.children : [];
    if (!kids.length) return void (n.y = PAD + row++ * ROW);
    for (const k of kids) {
      place(k, depth + 1);
      links.push([n, k]);
    }
    n.y = (kids[0].y + kids[kids.length - 1].y) / 2;
  };
  place(root, 0);
  return { nodes, links, height: PAD * 2 + row * ROW };
}

export function MapPage() {
  const { workspaceId } = useParams();
  const base = `/w/${workspaceId}/history`;
  const navigate = useNavigate();
  const [f, setF] = useState({ project: '', kind: '', outcome: '' });
  const [items, setItems] = useState(false);
  const data = useQuery(api.history.map);
  const itemRows = useQuery(api.history.mapItems, items && f.project ? { project: f.project } : 'skip');
  const [open, setOpen] = useState<Set<string> | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, h: 800 });

  const tree = useMemo(() => (data ? build(data, itemRows, f) : null), [data, itemRows, f]);
  // Until you touch it: with a few projects they are open (their topics show), with many only the projects show.
  const openSet = useMemo(() => open ?? new Set(tree && tree.root.children.length <= 3 ? tree.root.children.map((p) => p.id) : []), [open, tree]);
  const shown = useMemo(() => (tree ? layout(tree.root, openSet) : null), [tree, openSet]);
  const toggle = (id: string) => setOpen((o) => { const n = new Set(o ?? openSet); if (!n.delete(id)) n.add(id); return n; });
  const all = () => setOpen(new Set(tree?.root.children.flatMap((p) => [p.id, ...p.children.map((t) => t.id)])));

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setView({ top: el.scrollTop, h: el.clientHeight });
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => { el.removeEventListener('scroll', measure); window.removeEventListener('resize', measure); };
  }, [shown === null]); // eslint-disable-line react-hooks/exhaustive-deps

  const on = (n: Node) => (n.kind === 'project' || n.kind === 'topic' ? toggle(n.id) : n.to ? navigate(`${base}/${n.to}`) : undefined);
  const sel = (label: string, xs: string[] = []) => [{ value: '', label }, ...xs.map((x) => ({ value: x, label: x }))];
  const lo = view.top - 60;
  const hi = view.top + view.h + 60;
  const width = shown ? Math.max(...shown.nodes.map((n) => n.x)) + 420 : 0;

  return (
    <>
      <PageHeader title="History map">
        <Button variant="ghost" size="sm" render={<Link to={base} />}><ArrowLeft /> <span className="hidden sm:inline">Search</span></Button>
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm">
          <NativeSelect aria-label="Project" value={f.project} onChange={(v) => setF({ ...f, project: v })} options={sel('All projects', uniq(data?.map((s) => s.project)))} />
          <NativeSelect aria-label="Kind" value={f.kind} onChange={(v) => setF({ ...f, kind: v })} options={sel('Any kind', uniq(data?.map((s) => s.kind)))} />
          <NativeSelect aria-label="Outcome" value={f.outcome} onChange={(v) => setF({ ...f, outcome: v })} options={sel('Any outcome', uniq(data?.map((s) => s.outcome)))} />
          <label className={cn('flex items-center gap-1.5 text-muted-foreground', !f.project && 'opacity-60')} title={f.project ? undefined : 'Pick a project to see its decisions and open work'}><input type="checkbox" disabled={!f.project} checked={items && !!f.project} onChange={(e) => setItems(e.target.checked)} /> Decisions and open work</label>
          <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
            {tree && <span>{tree.sessions} sessions</span>}
            <Button variant="ghost" size="xs" onClick={all}>Open all</Button>
            <Button variant="ghost" size="xs" onClick={() => setOpen(new Set())}>Close all</Button>
          </span>
        </div>
        <div ref={box} className="relative min-h-0 flex-1 overflow-auto" aria-label="Map of your history">
          {data === undefined && <div className="p-4"><Skeleton className="h-40" /></div>}
          {tree && !tree.sessions && <Empty title="Nothing to map">Import some history, then run the label command to sort it into topics.</Empty>}
          {shown && !!tree?.sessions && (
            <svg width={width} height={shown.height} role="tree" className="select-none">
              {shown.links.filter(([a, b]) => b.y > lo && b.y < hi || a.y > lo && a.y < hi).map(([a, b]) => (
                <path key={a.id + b.id} d={`M${a.x + radius(a)} ${a.y} C${a.x + COL / 2} ${a.y} ${b.x - COL / 2} ${b.y} ${b.x - radius(b)} ${b.y}`} className="fill-none stroke-border" strokeWidth={1.2} />
              ))}
              {shown.nodes.filter((n) => n.y > lo && n.y < hi).map((n) => {
                const r = radius(n);
                const branch = n.kind === 'project' || n.kind === 'topic';
                return (
                  <g key={n.id} role="treeitem" aria-expanded={branch ? openSet.has(n.id) : undefined} tabIndex={0} transform={`translate(${n.x} ${n.y})`} className={cn('cursor-pointer outline-none focus-visible:[&>circle]:stroke-ring', n.faded && 'opacity-45')}
                    onClick={() => on(n)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), on(n))}>
                    <title>{n.label}{n.kind === 'project' || n.kind === 'topic' ? ` (${n.count} sessions)` : ''}</title>
                    {n.kind === 'decision' ? <rect x={-r} y={-r} width={r * 2} height={r * 2} transform="rotate(45)" className={FILL[n.kind]} /> : <circle r={r} className={cn(FILL[n.kind], n.kind === 'open' && 'fill-background stroke-room-inbox')} strokeWidth={n.kind === 'open' ? 2 : 0} strokeDasharray={n.flagged ? '2 2' : undefined} />}
                    {n.flagged && <circle r={r + 3} className="fill-none stroke-room-boards" strokeDasharray="2 2" />}
                    <text x={r + 7} y={4} paintOrder="stroke" strokeWidth={3} className={cn('stroke-background fill-foreground text-[11px]', n.kind === 'session' || n.kind === 'decision' || n.kind === 'open' ? 'fill-muted-foreground' : 'font-medium')}>
                      {(n.label.length > 38 ? n.label.slice(0, 37) + '…' : n.label) + (branch ? ` · ${n.count}` : '')}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      </div>
    </>
  );
}
