import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { usePaginatedQuery, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { format, formatDistanceToNowStrict } from 'date-fns';
import { ArrowLeft, ChevronDown, ChevronUp, CircleAlert, Network, Search, Upload } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { OptionSelect } from '@/components/OptionSelect';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { HistorySetup, LabelledBy } from './HistorySetup';

const PAGE = 60;
const ImportDialog = lazy(() => import('./import/ImportDialog').then((m) => ({ default: m.ImportDialog })));

/** Your own Claude Code, Codex and chat-export history: search it, then open the passage in context. */
export function HistoryPage() {
  const { workspaceId, sessionId } = useParams();
  const base = `/w/${workspaceId}/history`;
  return sessionId ? <Session id={sessionId as Id<'historySessions'>} base={base} /> : <Browse base={base} />;
}

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** The search text's words, marked inside a snippet. */
function Marked({ text, q }: { text: string; q: string }) {
  const terms = q.split(/\s+/).filter((t) => t.length > 1).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!terms.length) return <>{text}</>;
  return (
    <>
      {text.split(new RegExp(`\\b((?:${terms.join('|')})\\w*)`, 'ig')).map((part, i) =>
        i % 2 ? <mark key={i} className="rounded-sm bg-warning-bg px-0.5 text-foreground">{part}</mark> : part,
      )}
    </>
  );
}

/** What Jev and your Claude said about a session; an unsure one carries a flag. */
export function Labels({ s }: { s: { kind?: string; outcome?: string; topic?: string; flagged?: boolean } }) {
  return (
    <>
      {s.topic && <Badge>{s.topic}</Badge>}
      {s.kind && <Badge variant="outline">{s.kind}</Badge>}
      {s.outcome && <Badge variant="outline">{s.outcome}</Badge>}
      {s.flagged && <CircleAlert className="size-3.5 text-warning-fg" aria-label="Some labels are low confidence" />}
    </>
  );
}

const row = 'history-list-row block w-full px-3 py-2.5 text-left hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset';
const all = { value: '', label: '' };

function Browse({ base }: { base: string }) {
  const w = useWorkspace();
  const mobile = useIsMobile();
  const [text, setText] = useState('');
  const [f, setF] = useState({ project: '', kind: '', outcome: '', topic: '' });
  const [auto, setAuto] = useState(false);
  const q = useDebounced(text.trim(), 120);
  const navigate = useNavigate();
  const [importing, setImporting] = useState(false);
  const projects = useQuery(api.history.projects);
  const facets = useQuery(api.history.facets, { project: f.project || undefined });
  const filter = { project: f.project || undefined, kind: f.kind || undefined, outcome: f.outcome || undefined, topic: f.topic || undefined };
  const found = useQuery(api.history.search, q.length >= 2 ? { q, ...filter } : 'skip');
  const sessions = usePaginatedQuery(api.history.list, { ...filter, automated: auto || undefined }, { initialNumItems: 40 });
  const empty = sessions.status !== 'LoadingFirstPage' && !sessions.results.length && !Object.values(f).some(Boolean);
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v, ...(k === 'project' ? { topic: '' } : {}) }));
  const opts = (label: string, xs: string[] = []) => [{ ...all, label }, ...xs.map((x) => ({ value: x, label: x }))];

  return (
    <>
      <PageHeader trail={[{ label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` }, { label: 'History' }]}>
        <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setImporting(true)}><Upload /> <span className="hidden sm:inline">Import from claude.ai / ChatGPT</span><span className="sm:hidden">Import</span></Button>
        <Button variant="ghost" size="sm" aria-label="History map" render={<Link to={`${base}/map`} />}><Network /> Map</Button>
      </PageHeader>
      {importing && <Suspense fallback={null}><ImportDialog open onOpenChange={setImporting} base={base} /></Suspense>}
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
        <HistorySetup />
        {empty ? (
          <Empty title="No history yet" action={{ label: <><Upload /> Import from claude.ai / ChatGPT</>, main: true, 'aria-haspopup': 'dialog', onClick: () => setImporting(true) }}>Upload an account export here, or run the importer on your computer for Claude Code and Codex. Only what you and the assistant said is kept, and only you can see it. KRNL OS removes text that looks like a password or key before saving. It can miss some, so don't rely on it alone.</Empty>
        ) : (
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden />
              <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={mobile ? 'Search your history' : 'Search everything you have said to an agent'} aria-label="Search history" className="pl-8" />
            </div>
            {/* Two to a row on a phone, where a tap target's minimum width would squeeze them in one row. */}
            <div className="mt-2 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              <OptionSelect aria-label="Project" value={f.project} onChange={set('project')} className="w-full sm:w-auto sm:min-w-32 sm:flex-1" options={[{ ...all, label: 'All projects' }, ...(projects ?? []).map((p) => ({ value: p.name, label: `${p.name} (${p.sessions})` }))]} />
              {!!facets?.kinds.length && <OptionSelect aria-label="Kind" value={f.kind} onChange={set('kind')} className="w-full sm:w-auto sm:min-w-28 sm:flex-1" options={opts('Any kind', facets.kinds)} />}
              {!!facets?.outcomes.length && <OptionSelect aria-label="Outcome" value={f.outcome} onChange={set('outcome')} className="w-full sm:w-auto sm:min-w-28 sm:flex-1" options={opts('Any outcome', facets.outcomes)} />}
              {!!facets?.topics.length && <OptionSelect aria-label="Topic" value={f.topic} onChange={set('topic')} className="w-full sm:w-auto sm:min-w-28 sm:flex-1" options={opts('Any topic', facets.topics)} />}
              <label className="col-span-2 flex items-center gap-1.5 text-xs text-muted-foreground"><Checkbox checked={auto} onCheckedChange={(yes) => setAuto(yes)} /> Agent-spawned runs</label>
            </div>

            {q.length >= 2 ? (
              <div className="mt-4" aria-label="Results">
                {found === undefined && [0, 1, 2].map((i) => <Skeleton key={i} className="my-3 h-14" />)}
                {found && !found.messages.length && !found.sessions.length && !found.items.length && <p className="py-8 text-center text-base text-muted-foreground">Nothing matches “{q}”.</p>}
                {!!found?.sessions.length && <Section title="Sessions">{found.sessions.map((s) => (
                  <li key={s.sessionId}>
                    <button type="button" onClick={() => navigate(`${base}/${s.sessionId}`)} className={row}>
                      <span className="flex flex-wrap items-center gap-1.5 text-xs"><span className="truncate text-base font-medium">{s.title}</span><Badge variant="outline">{s.project}</Badge><Labels s={s} /></span>
                      {s.summary && <span className="mt-1 line-clamp-2 block text-base text-muted-foreground"><Marked text={s.summary} q={q} /></span>}
                    </button>
                  </li>
                ))}</Section>}
                {!!found?.items.length && <Section title="Decisions and open work">{found.items.map((i) => (
                  <li key={i.id}>
                    <button type="button" onClick={() => navigate(`${base}/${i.sessionId}?seq=${i.seq}`)} className={row}>
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Badge tone={i.type === 'decision' ? 'accent' : 'neutral'} variant={i.type === 'decision' ? 'soft' : 'outline'}>{i.type === 'decision' ? 'decision' : 'open'}{i.state ? ` · ${i.state}` : ''}</Badge><span className="truncate">{i.title}</span>{i.flagged && <CircleAlert className="size-3.5 text-warning-fg" aria-label="Low confidence" />}</span>
                      <span className={cn('mt-1 block text-base', i.state && 'text-muted-foreground line-through')}><Marked text={i.text} q={q} /></span>
                    </button>
                  </li>
                ))}</Section>}
                {!!found?.messages.length && <Section title="Passages">{found.messages.map((h) => (
                  <li key={`${h.sessionId}-${h.seq}`}>
                    <button type="button" onClick={() => navigate(`${base}/${h.sessionId}?seq=${h.seq}`)} className={row}>
                      <span className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className="truncate font-medium text-foreground">{h.title}</span>
                        <Badge variant="outline">{h.project}</Badge>
                        {h.automated && <Badge>agent run</Badge>}
                        <span className="shrink-0">{h.role === 'user' ? 'you' : 'assistant'} · {format(h.at, 'd MMM yyyy')}</span>
                      </span>
                      <span className="mt-1 line-clamp-3 text-base text-muted-foreground"><Marked text={h.text} q={q} /></span>
                    </button>
                  </li>
                ))}</Section>}
              </div>
            ) : (
              <Card variant="list" render={<ul />} className="mt-4" aria-label="Sessions">
                {sessions.status === 'LoadingFirstPage' && [0, 1, 2, 3].map((i) => <li key={i} className="px-3"><Skeleton className="my-3 h-10" /></li>)}
                {sessions.results.map((s) => (
                  <li key={s._id}>
                    <Link to={`${base}/${s._id}`} className={cn(row, 'flex items-center gap-3')}>
                      <span className="min-w-0 flex-1">
                        <span className="history-list-title block truncate text-base font-medium">{s.heading ?? s.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">{s.summary ?? `${s.messageCount} messages`} · {formatDistanceToNowStrict(s.endedAt, { addSuffix: true })}</span>
                      </span>
                      <span className="hidden shrink-0 items-center gap-1.5 sm:flex">{s.automated && <Badge>agent run</Badge>}<Labels s={s} /><Badge variant="outline">{s.project}</Badge></span>
                    </Link>
                  </li>
                ))}
                {sessions.status === 'CanLoadMore' && (
                  <li className="py-3 text-center">
                    <Button variant="outline" size="sm" onClick={() => sessions.loadMore(60)}>Show more</Button>
                  </li>
                )}
              </Card>
            )}
          </>
        )}
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4">
      <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">{title}</h2>
      <Card variant="list" render={<ul />}>{children}</Card>
    </section>
  );
}

function Session({ id, base }: { id: Id<'historySessions'>; base: string }) {
  const w = useWorkspace();
  const [params] = useSearchParams();
  const hit = params.has('seq') ? Number(params.get('seq')) : undefined;
  const [from, setFrom] = useState(Math.max(0, (hit ?? 0) - 15));
  const [target, setTarget] = useState(hit);
  const data = useQuery(api.history.messages, { sessionId: id, from, limit: PAGE });
  const scrolled = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!data || target === undefined || scrolled.current === target) return;
    const el = document.getElementById(`m-${target}`);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      scrolled.current = target;
    }
  }, [data, target]);

  const total = data?.session.messageCount ?? 0;
  const rows = useMemo(() => data?.messages ?? [], [data]);
  const jump = (seq: number) => {
    setTarget(seq);
    // Windows can be shorter than PAGE (byte-bounded), so the test uses the window the server returned.
    if (!data || seq < data.from || seq >= data.next) setFrom(Math.max(0, seq - 15));
  };
  return (
    <>
      <PageHeader
        trail={[
          { label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` },
          { label: 'History', to: base },
          { label: data?.session.heading ?? data?.session.title ?? 'Session' },
        ]}
      >
        <Button variant="ghost" size="sm" className="max-md:hidden" aria-label="Back to history" render={<Link to={base} />}><ArrowLeft /> Back</Button>
      </PageHeader>
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
        {data === null && <Empty title="Not found">That session is not in your history.</Empty>}
        {data === undefined && [0, 1, 2].map((i) => <Skeleton key={i} className="my-3 h-16" />)}
        {data && (
          <>
            <p className="mb-2 text-xs text-muted-foreground">
              {data.session.project} · {data.session.source}{data.session.branch ? ` · ${data.session.branch}` : ''} · {format(data.session.startedAt, 'd MMM yyyy, HH:mm')} · {total} messages
            </p>
            <div className="mb-3 flex flex-wrap items-center gap-1.5">
              {data.session.automated && <Badge>agent run</Badge>}
              {data.parent && <Link to={`${base}/${data.parent.id}`} className="text-xs underline underline-offset-2">spawned by {data.parent.title}</Link>}
              <Labels s={data.session} />
              <LabelledBy by={data.session.labelledBy} />
            </div>
            {!!data.children.length && (
              <p className="mb-3 text-xs text-muted-foreground">Agent runs it started: {data.children.map((c, i) => <span key={c.id}>{i > 0 && ', '}<Link to={`${base}/${c.id}`} className="underline underline-offset-2">{c.title.slice(0, 40)}</Link></span>)}</p>
            )}
            {data.session.summary && <p className="mb-4 text-base leading-relaxed">{data.session.summary}</p>}
            {!!data.items.length && (
              <Card render={<ul />} className="mb-5 space-y-1 p-2.5" aria-label="Decisions and open work">
                {data.items.map((i, k) => (
                  <li key={k}>
                    <button type="button" onClick={() => jump(i.seq)} className="flex w-full items-start gap-2 rounded px-1.5 py-1 text-left text-base hover:bg-muted/70">
                      <Badge tone={i.type === 'decision' ? 'accent' : 'neutral'} variant={i.type === 'decision' ? 'soft' : 'outline'} className="mt-0.5 shrink-0">{i.type === 'decision' ? 'decision' : 'open'}{i.state ? ` · ${i.state}` : ''}</Badge>
                      <span className={cn(i.state && 'text-muted-foreground line-through')}>{i.text}</span>
                      {i.flagged && <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-warning-fg" aria-label="Low confidence" />}
                    </button>
                  </li>
                ))}
              </Card>
            )}
            {from > 0 && <Button variant="outline" size="sm" className="mb-3 w-full" onClick={() => setFrom(data.prev)}><ChevronUp /> Earlier</Button>}
            <ol className="space-y-3">
              {rows.map((m) => (
                <Card key={m.seq} render={<li id={`m-${m.seq}`} />} className={cn('scroll-mt-20 px-3 py-2.5', m.role === 'user' && 'bg-muted/40', m.seq === target && 'shadow-none ring-2 ring-foreground/50')}>
                  <p className="mb-1 text-xs font-medium text-muted-foreground">{m.role === 'user' ? 'You' : 'Assistant'} · {format(m.at, 'd MMM, HH:mm')}</p>
                  <p className="text-base leading-relaxed break-words whitespace-pre-wrap">{m.text}</p>
                </Card>
              ))}
            </ol>
            {data.next < total && <Button variant="outline" size="sm" className="mt-3 w-full" onClick={() => setFrom(data.next)}><ChevronDown /> Later</Button>}
          </>
        )}
      </div>
    </>
  );
}
