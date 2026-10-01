import { useEffect, useMemo, useRef, useState } from 'react';
import { usePaginatedQuery, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { format, formatDistanceToNowStrict } from 'date-fns';
import { ArrowLeft, ChevronDown, ChevronUp, Search } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { NativeSelect } from '@/components/NativeSelect';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { cn } from '@/lib/utils';

const PAGE = 60;

/** Your own Claude Code and Codex history: search it, then open the passage in context. */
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
        i % 2 ? <mark key={i} className="rounded-sm bg-room-boards/30 px-0.5 text-foreground">{part}</mark> : part,
      )}
    </>
  );
}

function Browse({ base }: { base: string }) {
  const [text, setText] = useState('');
  const [project, setProject] = useState('');
  const q = useDebounced(text.trim(), 120);
  const navigate = useNavigate();
  const projects = useQuery(api.history.projects);
  const hits = useQuery(api.history.search, q.length >= 2 ? { q, project: project || undefined } : 'skip');
  const sessions = usePaginatedQuery(api.history.list, { project: project || undefined }, { initialNumItems: 40 });
  const empty = sessions.status !== 'LoadingFirstPage' && !sessions.results.length && !project;

  return (
    <>
      <PageHeader title="History" />
      <div className="mx-auto w-full max-w-3xl px-4 py-5">
        {empty ? (
          <Empty title="No history yet">Run the importer on your computer. It sends only what you and the assistant said, strips secrets first, and only you can see it. See the History section of the README.</Empty>
        ) : (
          <>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden />
                <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Search everything you have said to an agent" aria-label="Search history" className="pl-8" />
              </div>
              <NativeSelect
                aria-label="Project"
                value={project}
                onChange={setProject}
                options={[{ value: '', label: 'All projects' }, ...(projects ?? []).map((p) => ({ value: p.name, label: `${p.name} (${p.sessions})` }))]}
                className="w-44 shrink-0"
              />
            </div>

            {q.length >= 2 ? (
              <ul className="mt-4 divide-y divide-border/60" aria-label="Results">
                {hits === undefined && [0, 1, 2].map((i) => <Skeleton key={i} className="my-3 h-14" />)}
                {hits?.length === 0 && <li className="py-8 text-center text-sm text-muted-foreground">Nothing matches “{q}”.</li>}
                {hits?.map((h) => (
                  <li key={`${h.sessionId}-${h.seq}`}>
                    <button type="button" onClick={() => navigate(`${base}/${h.sessionId}?seq=${h.seq}`)} className="block w-full rounded-md px-2 py-2.5 text-left hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
                      <span className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span className="truncate font-medium text-foreground">{h.title}</span>
                        <Badge variant="outline">{h.project}</Badge>
                        <span className="shrink-0">{h.role === 'user' ? 'you' : 'assistant'} · {format(h.at, 'd MMM yyyy')}</span>
                      </span>
                      <span className="mt-1 line-clamp-3 text-sm text-muted-foreground"><Marked text={h.text} q={q} /></span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="mt-4 divide-y divide-border/60" aria-label="Sessions">
                {sessions.status === 'LoadingFirstPage' && [0, 1, 2, 3].map((i) => <Skeleton key={i} className="my-3 h-10" />)}
                {sessions.results.map((s) => (
                  <li key={s._id}>
                    <Link to={`${base}/${s._id}`} className="flex items-center gap-3 rounded-md px-2 py-2.5 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{s.title}</span>
                        <span className="block text-xs text-muted-foreground">{s.messageCount} messages · {formatDistanceToNowStrict(s.endedAt, { addSuffix: true })}</span>
                      </span>
                      <Badge variant="outline">{s.project}</Badge>
                      <Badge variant="secondary">{s.source}</Badge>
                    </Link>
                  </li>
                ))}
                {sessions.status === 'CanLoadMore' && (
                  <li className="py-3 text-center">
                    <Button variant="outline" size="sm" onClick={() => sessions.loadMore(60)}>Show more</Button>
                  </li>
                )}
              </ul>
            )}
          </>
        )}
      </div>
    </>
  );
}

function Session({ id, base }: { id: Id<'historySessions'>; base: string }) {
  const [params] = useSearchParams();
  const hit = params.has('seq') ? Number(params.get('seq')) : undefined;
  const [from, setFrom] = useState(Math.max(0, (hit ?? 0) - 15));
  const data = useQuery(api.history.messages, { sessionId: id, from, limit: PAGE });
  const scrolled = useRef(false);

  useEffect(() => {
    if (!data || scrolled.current || hit === undefined) return;
    const el = document.getElementById(`m-${hit}`);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      scrolled.current = true;
    }
  }, [data, hit]);

  const total = data?.session.messageCount ?? 0;
  const title = data?.session.title ?? 'Session';
  const rows = useMemo(() => data?.messages ?? [], [data]);
  return (
    <>
      <PageHeader title={title}>
        <Button variant="ghost" size="sm" render={<Link to={base} />}><ArrowLeft /> <span className="hidden sm:inline">Back</span></Button>
      </PageHeader>
      <div className="mx-auto w-full max-w-3xl px-4 py-5">
        {data === null && <Empty title="Not found">That session is not in your history.</Empty>}
        {data === undefined && [0, 1, 2].map((i) => <Skeleton key={i} className="my-3 h-16" />)}
        {data && (
          <>
            <p className="mb-4 text-xs text-muted-foreground">
              {data.session.project} · {data.session.source}{data.session.branch ? ` · ${data.session.branch}` : ''} · {format(data.session.startedAt, 'd MMM yyyy, HH:mm')} · {total} messages
            </p>
            {from > 0 && (
              <Button variant="outline" size="sm" className="mb-3 w-full" onClick={() => setFrom(Math.max(0, from - PAGE))}><ChevronUp /> Earlier</Button>
            )}
            <ol className="space-y-3">
              {rows.map((m) => (
                <li key={m.seq} id={`m-${m.seq}`} className={cn('scroll-mt-20 rounded-lg border px-3 py-2.5', m.role === 'user' ? 'bg-muted/40' : 'bg-card', m.seq === hit && 'border-room-boards ring-2 ring-room-boards/40')}>
                  <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{m.role === 'user' ? 'You' : 'Assistant'} · {format(m.at, 'd MMM, HH:mm')}</p>
                  <p className="text-sm leading-relaxed break-words whitespace-pre-wrap">{m.text}</p>
                </li>
              ))}
            </ol>
            {from + PAGE < total && (
              <Button variant="outline" size="sm" className="mt-3 w-full" onClick={() => setFrom(from + PAGE)}><ChevronDown /> Later</Button>
            )}
          </>
        )}
      </div>
    </>
  );
}
