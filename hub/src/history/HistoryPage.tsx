import { PageBar } from '@/components/PageBar';
import { SupportHistory } from './SupportHistory';
import { Activity } from './Activity';
import { FrameIndex } from '@/shell/Regions';
import { useIndexBesidePage } from '@/shell/useIndexBesidePage';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePaginatedQuery, useQuery } from 'convex/react';
import { Link, useParams, useSearchParams } from 'react-router';
import { stamp } from '@/lib/dates';
import { Bot, ChevronDown, ChevronUp, Circle, CircleAlert, Diamond, MessageSquare, Network, Terminal, Upload } from 'lucide-react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton, PageSkeleton } from '@/components/ui/skeleton';
import { DisplaySection, DisplaySwitch } from '@/components/ui/toolbar';
import { Hint } from '@/components/Hint';
import { PageBody, PageSection } from '@/shell/PageBody';
import { NotFound } from '@/shell/NotFound';
import { useSkeletonDelay } from '@/shell/QueryState';
import { looksLikeId } from '@/lib/ids';
import { cn } from '@/lib/utils';
import { HistoryHeader } from './HistoryHeader';
import { useHistoryFields, useHistoryFilters } from './hooks';
import { LabelledBy } from './HistorySetup';
import { facetArgs, itemLabel, keeps, markParts, narrows, searchText, sessionLine, sourceName, when, type ImportSource } from './model';

const PAGE = 60;
/** How many sessions the list loads by itself when an "is not" filter leaves none of those loaded. */
const LOOK_AHEAD = 400;
/** Lead and trailing cells of a session row: its source glyph, and when it ended. */
const LEAD = ['16px'];
const TRAIL = ['88px'];

/** Your own Claude Code, Codex and chat-export history: search it, then open the passage in context. */
export function HistoryPage() {
  const { workspaceId, sessionId } = useParams();
  const base = `/w/${workspaceId}/history`;
  const beside = useIndexBesidePage();
  const [params] = useSearchParams();
  if (sessionId === 'support') return <SupportHistory visit={params.get('visit')} />;
  if (sessionId === 'sessions' || (sessionId === undefined && params.size)) return <div className="reading-tools"><Browse base={base} /></div>;
  if (sessionId === undefined) return <Activity key={workspaceId} />;
  if (!looksLikeId(sessionId)) return <SessionNotFound base={base} />;
  return (
    <div className="reading-tools">
      {beside && <SessionIndex base={base} active={sessionId} />}
      <Session id={sessionId as Id<'historySessions'>} base={base} />
    </div>
  );
}

function SessionNotFound({ base }: { base: string }) {
  return <NotFound kind="record" noun="session" parent={[{ label: 'History', href: base }]} back={{ label: 'Go to History', href: base }} />;
}

/** The search words in a snippet, in text-1 at 500: no tinted highlight, so a page of hits stays quiet. */
function Marked({ text, q }: { text: string; q: string }) {
  return (
    <>
      {markParts(text, q).map((part, i) =>
        i % 2 ? (
          <mark key={i} className="bg-transparent font-medium text-foreground">
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** Topic, kind and outcome as outline badges, for the session page only (spec 3.15). */
export function Labels({ s }: { s: { kind?: string; outcome?: string; topic?: string; flagged?: boolean } }) {
  return (
    <>
      {s.topic && <Badge variant="outline">{s.topic}</Badge>}
      {s.kind && <Badge variant="outline">{s.kind}</Badge>}
      {s.outcome && <Badge variant="outline">{s.outcome}</Badge>}
      {s.flagged && (
        <Hint label="Some labels are low confidence">
          <CircleAlert className="size-3.5 text-faint-foreground" aria-label="Some labels are low confidence" />
        </Hint>
      )}
    </>
  );
}

/** A 16 px glyph for where a session came from: a terminal for coding agents, a bubble for chat exports. */
function SourceGlyph({ source, automated }: { source: string; automated?: boolean }) {
  const Icon = automated ? Bot : source === 'claude' || source === 'codex' ? Terminal : MessageSquare;
  return <Icon className="size-4 text-faint-foreground" aria-label={automated ? 'Agent run' : sourceName(source)} />;
}

function ItemGlyph({ type }: { type: 'decision' | 'open' }) {
  const Icon = type === 'decision' ? Diamond : Circle;
  return <Icon className="size-3.5 text-faint-foreground" aria-label={type === 'decision' ? 'Decision' : 'Open work'} />;
}

function Browse({ base }: { base: string }) {
  const [filters, setFilters] = useHistoryFilters();
  const [params, setParams] = useSearchParams();
  const auto = params.get('agents') === '1';
  const setAuto = (on: boolean) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (on) n.set('agents', '1');
      else n.delete('agents');
      return n;
    }, { replace: true });
  const [importing, setImporting] = useState<ImportSource | null>(null);
  const args = facetArgs(filters);
  const fields = useHistoryFields(args.project);
  const q = searchText(filters);
  const found = useQuery(api.history.search, q ? { q, ...args } : 'skip');
  const sessions = usePaginatedQuery(api.history.list, { ...args, automated: auto || undefined }, { initialNumItems: 40 });
  const loading = sessions.status === 'LoadingFirstPage';
  const rows = useMemo(() => sessions.results.filter((s) => keeps(filters, s)), [sessions.results, filters]);
  // "Is not" filters run here, on the pages loaded so far, because the server cannot ask them. When every loaded
  // session is filtered out, the matches may be further back: look a few pages on before saying none match.
  const lookFurther = !q && !rows.length && sessions.status === 'CanLoadMore' && sessions.results.length < LOOK_AHEAD;
  const { loadMore } = sessions;
  useEffect(() => {
    if (lookFurther) loadMore(PAGE);
  }, [lookFurther, loadMore]);
  const looking = lookFurther || (!rows.length && sessions.status === 'LoadingMore');
  // The skeleton shows while it looks further too, not a blank page.
  const late = useSkeletonDelay(loading || looking || (!!q && found === undefined));
  const none = !loading && !sessions.results.length && !narrows(filters) && !auto;

  const header = (
    <HistoryHeader
      view="list"
      base={base}
      filters={filters}
      onFilters={setFilters}
      fields={fields}
      importing={importing}
      onImport={setImporting}
      bare={none}
      display={
        <DisplaySection>
          <DisplaySwitch label="Show agent runs" checked={auto} onCheckedChange={setAuto} />
        </DisplaySection>
      }
    />
  );

  if (none)
    return (
      <>
        {header}
        <Empty page line="Search your past AI conversations in one place." action={{ label: 'Import history', icon: Upload, onClick: () => setImporting('claude.ai') }} />
      </>
    );

  return (
    <>
      {header}
      <PageBody width="list" className="history-page">
        {q ? (
          found === undefined ? (
            late && <ListSkeleton density="two-line" rows={6} columns={LEAD} />
          ) : (
            <SearchResults found={found} filters={filters} q={q} base={base} />
          )
        ) : loading || looking ? (
          late && <ListSkeleton density="two-line" rows={10} columns={LEAD} trailingColumns={TRAIL} />
        ) : !rows.length && sessions.status === 'CanLoadMore' ? (
          <Empty
            line={`No sessions match in the latest ${sessions.results.length}`}
            texture={false}
            action={{ label: 'Show more', onClick: () => sessions.loadMore(PAGE) }}
          />
        ) : !rows.length ? (
          <Empty line="No sessions match" texture={false} action={{ label: 'Clear filters', onClick: () => setFilters([]) }} />
        ) : (
          <>
            <List aria-label="Sessions" density="two-line" columns={LEAD} trailingColumns={TRAIL}>
              {rows.map((s) => (
                <ListRow
                  key={s._id}
                  href={`${base}/${s._id}`}
                  lead={[<SourceGlyph key="g" source={s.source} automated={s.automated} />]}
                  title={s.heading ?? s.title}
                  secondary={sessionLine(s)}
                  trailing={[<span key="t" className="tabular-nums">{when(s.endedAt)}</span>]}
                />
              ))}
            </List>
            {sessions.status === 'CanLoadMore' && (
              <div className="mt-2 flex justify-center">
                <Button variant="ghost" size="sm" onClick={() => sessions.loadMore(60)}>
                  Show more
                </Button>
              </div>
            )}
          </>
        )}
      </PageBody>
    </>
  );
}

type Found = NonNullable<ReturnType<typeof useQuery<typeof api.history.search>>>;

/** What the text matched: sessions by their labels, decisions and open work, then passages. */
function SearchResults({ found, filters, q, base }: { found: Found; filters: Parameters<typeof keeps>[0]; q: string; base: string }) {
  const sessions = found.sessions.filter((s) => keeps(filters, s));
  const items = found.items.filter((i) => keeps(filters, i));
  const messages = found.messages.filter((m) => keeps(filters, m));
  if (!sessions.length && !items.length && !messages.length) return <Empty line={`Nothing matches ‘${q}’`} texture={false} />;
  return (
    <div aria-label="Results">
      <PageSection title="Sessions" count={sessions.length} empty={!sessions.length}>
        <List aria-label="Matching sessions" density="two-line" columns={LEAD} trailingColumns={TRAIL}>
          {sessions.map((s) => (
            <ListRow
              key={s.sessionId}
              href={`${base}/${s.sessionId}`}
              lead={[<SourceGlyph key="g" source={s.source} />]}
              title={s.title}
              secondary={s.summary ? <Marked text={s.summary} q={q} /> : sessionLine(s)}
              trailing={[<span key="t" className="tabular-nums">{when(s.endedAt)}</span>]}
            />
          ))}
        </List>
      </PageSection>
      <PageSection title="Decisions and open work" count={items.length} empty={!items.length}>
        <List aria-label="Decisions and open work" density="two-line" columns={LEAD} trailingColumns={TRAIL}>
          {items.map((i) => (
            <ListRow
              key={i.id}
              href={`${base}/${i.sessionId}?seq=${i.seq}`}
              lead={[<ItemGlyph key="g" type={i.type} />]}
              title={<span className={cn(i.state && 'text-subtle-foreground line-through')}><Marked text={i.text} q={q} /></span>}
              secondary={`${itemLabel(i)} · ${i.title}`}
              trailing={[<span key="t" className="tabular-nums">{when(i.at)}</span>]}
            />
          ))}
        </List>
      </PageSection>
      <PageSection title="Passages" count={messages.length} empty={!messages.length}>
        <List aria-label="Passages" density="two-line" columns={LEAD} trailingColumns={TRAIL}>
          {messages.map((h) => (
            <ListRow
              key={`${h.sessionId}-${h.seq}`}
              href={`${base}/${h.sessionId}?seq=${h.seq}`}
              lead={[<SourceGlyph key="g" source={h.source} automated={h.automated} />]}
              titleWeight={400}
              title={<Marked text={h.text} q={q} />}
              secondary={`${h.role === 'user' ? 'You' : 'Assistant'} · ${h.title} · ${h.project}`}
              trailing={[<span key="t" className="tabular-nums">{when(h.at)}</span>]}
            />
          ))}
        </List>
      </PageSection>
    </div>
  );
}

function Session({ id, base }: { id: Id<'historySessions'>; base: string }) {
  const [params] = useSearchParams();
  const hit = params.has('seq') ? Number(params.get('seq')) : undefined;
  const [from, setFrom] = useState(Math.max(0, (hit ?? 0) - 15));
  const [target, setTarget] = useState(hit);
  const data = useQuery(api.history.messages, { sessionId: id, from, limit: PAGE });
  const late = useSkeletonDelay(data === undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const scrolled = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!data || target === undefined || scrolled.current === target) return;
    const el = document.getElementById(`m-${target}`);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      scrolled.current = target;
    }
  }, [data, target]);

  const rows = useMemo(() => data?.messages ?? [], [data]);
  if (data === null) return <SessionNotFound base={base} />;
  const s = data?.session;
  const total = s?.messageCount ?? 0;
  const jump = (seq: number) => {
    setTarget(seq);
    // Windows can be shorter than PAGE (byte-bounded), so the test uses the window the server returned.
    if (!data || seq < data.from || seq >= data.next) setFrom(Math.max(0, seq - 15));
  };
  const title = s ? (s.heading ?? s.title) : 'Session';

  return (
    <>
      <PageBar up={{ label: 'Sessions', to: base + '/sessions' }} title={title} under={heading} there={!!data}>
        <Hint label="Show on the map">
          <Button variant="ghost" size="icon-sm" aria-label="Show on the map" render={<Link to={`${base}/map?s=${id}`} />}>
            <Network />
          </Button>
        </Hint>
      </PageBar>
      {data === undefined ? (
        late && <PageSkeleton kind="doc" />
      ) : (
        <PageBody width="read" className="history-session">
          <h1 ref={heading} className="shell-title mb-3">{title}</h1>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-subtle-foreground">
            <span>{s!.project}</span>
            <span aria-hidden>·</span>
            <span>{sourceName(s!.source)}</span>
            {s!.branch && (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono">{s!.branch}</span>
              </>
            )}
            <span aria-hidden>·</span>
            <span className="tabular-nums">{stamp(s!.startedAt)}</span>
            <span aria-hidden>·</span>
            <span className="tabular-nums">{total} messages</span>
            {s!.labelledBy && <span aria-hidden>·</span>}
            <LabelledBy by={s!.labelledBy} />
          </div>
          {(s!.topic || s!.kind || s!.outcome || s!.automated) && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {s!.automated && <Badge variant="outline">agent run</Badge>}
              <Labels s={s!} />
            </div>
          )}
          {s!.summary && <p className="mt-4 text-base text-foreground">{s!.summary}</p>}
          {(data.parent || !!data.children.length) && (
            <p className="mt-3 text-xs text-subtle-foreground">
              {data.parent && (
                <>
                  Started by{' '}
                  <Link to={`${base}/${data.parent.id}`} className="text-muted-foreground underline-offset-2 hover:underline">
                    {data.parent.title}
                  </Link>
                </>
              )}
              {data.parent && !!data.children.length && ' · '}
              {!!data.children.length && (
                <>
                  Agent runs it started:{' '}
                  {data.children.map((c, i) => (
                    <span key={c.id}>
                      {i > 0 && ', '}
                      <Link to={`${base}/${c.id}`} className="text-muted-foreground underline-offset-2 hover:underline">
                        {c.title.slice(0, 40)}
                      </Link>
                    </span>
                  ))}
                </>
              )}
            </p>
          )}
          <PageSection title="Decisions and open work" count={data.items.length} empty={!data.items.length}>
            <List aria-label="Decisions and open work" density="compact" columns={['16px']}>
              {data.items.map((i, k) => (
                <ListRow
                  key={k}
                  onOpen={() => jump(i.seq)}
                  lead={[<ItemGlyph key="g" type={i.type} />]}
                  titleWeight={400}
                  title={<span className={cn(i.state && 'text-subtle-foreground line-through')}>{i.text}</span>}
                  meta={i.state ?? (i.flagged ? 'low confidence' : undefined)}
                />
              ))}
            </List>
          </PageSection>
          <PageSection title="Conversation" count={total}>
            {from > 0 && (
              <Button variant="ghost" size="sm" className="mb-2" onClick={() => setFrom(data.prev)}>
                <ChevronUp /> Earlier messages
              </Button>
            )}
            <ol className="grid gap-1" aria-label="Messages">
              {rows.map((m) => (
                <Message key={m.seq} seq={m.seq} who={m.role === 'user' ? 'You' : 'Assistant'} at={m.at} target={m.seq === target}>
                  {m.text}
                </Message>
              ))}
            </ol>
            {data.next < total && (
              <Button variant="ghost" size="sm" className="mt-2" onClick={() => setFrom(data.next)}>
                <ChevronDown /> Later messages
              </Button>
            )}
          </PageSection>
        </PageBody>
      )}
    </>
  );
}

/** One message as a plain block, as chat shows them: who, when, then the text. The one you came for is filled. */
function Message({ seq, who, at, target, children }: { seq: number; who: string; at: number; target: boolean; children: ReactNode }) {
  return (
    <li
      id={`m-${seq}`}
      data-target={target ? '' : undefined}
      className="-mx-3 scroll-mt-20 rounded-lg px-3 py-2 data-target:bg-fill-selected"
    >
      <p className="flex items-baseline gap-2">
        <span className="text-sm font-medium text-foreground">{who}</span>
        <span className="text-xs text-subtle-foreground tabular-nums">{stamp(at)}</span>
      </p>
      <p className="mt-0.5 text-base break-words whitespace-pre-wrap text-foreground">{children}</p>
    </li>
  );
}

function SessionIndex({ base, active }: { base: string; active: string }) {
  const sessions = usePaginatedQuery(api.history.list, {}, { initialNumItems: 40 });
  return (
    <FrameIndex title="History">
      <List layout="connected" aria-label="Recent sessions" density="two-line" columns={LEAD}>
        <ListRow title="All sessions" href={base + '/sessions'} />
        {sessions.results.map((s) => (
          <ListRow key={s._id} href={base + '/' + s._id} active={s._id === active}
            lead={[<SourceGlyph key="g" source={s.source} automated={s.automated} />]}
            title={s.heading ?? s.title} secondary={sessionLine(s)} />
        ))}
      </List>
      {sessions.status === 'CanLoadMore' && (
        <Button variant="ghost" onClick={() => sessions.loadMore(40)}>Show more</Button>
      )}
    </FrameIndex>
  );
}
