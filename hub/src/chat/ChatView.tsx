import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useConvex, usePaginatedQuery, useQuery } from 'convex/react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { ArrowLeft, MessagesSquare, Search, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Hint } from '@/components/Hint';
import { PageBar } from '@/components/PageBar';
import { SelectionBar } from '@/components/SelectionBar';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useIsMobile, useMediaQuery } from '@/hooks/use-mobile';
import { FIRST_MESSAGES } from '@/lib/opens';
import { useEscapeClears } from '@/lib/selection';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { ShellView } from '@/shell/Regions';
import { useTabName } from '@/shell/tabName';
import { useWorkspace } from '@/shell/workspace';
import { ChannelIndex, type ChannelRow } from './ChannelIndex';
import { Composer } from './Composer';
import { chatDraftKey } from './drafts';
import { isMine, lineOf, senderOf, sentIn, type Item } from './feedItems';
import { Feed, type FeedHandle } from './Feed';
import { Online } from './Online';
import { useReading } from './readMarks';
import { useRemoveMessages } from './optimistic';
import { isSending, knownId, rowKey, serverId } from './sending';
import { Thread } from './Thread';
import { usePost } from './usePost';
import { WAITING_TO_SEND, whenSent } from './send';
import { useThreads, type Threads } from './useThreads';
import { useWaiting, useWorking } from './useWorking';
import './chat.css';

/** How many older messages a page adds. */
const OLDER = 100;

/** The page round a channel: the list of channels beside it, and the tools over it. */
export type ChatPlace = {
  base: string;
  channels: ChannelRow[];
  /** New channel. */
  add?: ReactNode;
  tools?: ReactNode;
  /** The channel stands alone, as a project's only one does. */
  alone?: boolean;
};

/**
 * One channel: what has been said, the box to say something, and a thread beside it. Without a `place` (a test, an embed) only those
 * draw. `name` is what it is called when that is not its own name: a project's #general is the project's chat.
 */
export function ChatView({ channelId, place, name }: { channelId: Id<'channels'>; place?: ChatPlace; name?: string }) {
  const w = useWorkspace();
  const client = useConvex();
  const isMobile = useIsMobile();
  // Beside the list on a tablet the box is as narrow as a phone's.
  const narrow = useMediaQuery('(max-width: 1000px)');
  const info = useQuery(api.messages.channel, { channelId });
  const { results, status, loadMore } = usePaginatedQuery(api.messages.list, { channelId }, { initialNumItems: FIRST_MESSAGES });
  const items = useMemo(() => [...results].reverse(), [results]);
  const threads = useThreads(channelId, results, !!place);
  const loading = status === 'LoadingFirstPage';
  const feed = useRef<FeedHandle>(null);
  const bigName = useRef<HTMLParagraphElement>(null);
  // The row being edited, by its row key (sending.ts), so an edit opened as a message is sent stays open.
  const [editing, setEditing] = useState<string | null>(null);
  const choice = useChoice(channelId);
  const { picking } = choice;
  const { threadId, openThread, openThreadOf } = useThread(isMobile);
  // With the list beside it, the frame does this.
  useEscapeClears(!!place?.alone && !!threadId && !picking, () => openThread(null));

  const post = usePost(channelId, {
    onSent: () => feed.current?.toEnd(),
    onFailed: (gone) => {
      setEditing((e) => (e === gone ? null : e));
      choice.drop(gone);
    },
  });
  const waiting = useWaiting();
  const working = useWorking(channelId);
  // Each page is asked for once: scrolling asks again on every frame until it has come.
  const asked = useRef<unknown>(null);
  const older = () => {
    if (asked.current === loadMore) return;
    asked.current = loadMore;
    loadMore(OLDER);
  };

  const current = w.channels.find((c) => c._id === channelId);
  const channelName = info?.channel.name ?? current?.name;
  const called = name ?? (channelName ? `#${channelName}` : '');
  const shown = channelName ?? '';
  useTabName(place && channelName && `#${channelName}`);
  const projectId = info?.channel.projectId ?? current?.projectId;
  const canPost = info?.canPost ?? false;
  const mineLast = results.find((r) => isMine(r.message, w.me._id) && r.message.kind !== 'system' && !waiting.has(r.message._id));
  // What the box needs to tell that a message it kept aside was sent after all, once the feed has loaded.
  const sent = useMemo(() => (loading ? undefined : sentIn(results.map((r) => r.message), w.me._id)), [results, loading, w.me._id]);
  const newest = results.find((r) => !isSending(r.message._id))?.message._creationTime;
  const cameAt = useReading(channelId, newest);
  const whole = status === 'Exhausted';
  const people = usePeople(projectId, !!place);

  const talk = (
    <div className="talk">
      {place && (
        <PageBar heading title={<span className="chat-name">{shown}</span>} said={people} under={bigName} there={whole}>
          <Online />
          {place.alone && <ThreadsMenu threads={threads} open={threadId} onOpen={openThread} />}
          {place.alone && place.add}
          {place.tools}
        </PageBar>
      )}
      <Feed
        ref={feed}
        items={loading ? undefined : items}
        loading={loading}
        empty="No messages yet"
        label={called ? `Messages in ${called}` : 'Messages'}
        more={status === 'CanLoadMore' ? older : undefined}
        start={
          whole &&
          place && (
            <header className="feed-start">
              <p ref={bigName} className="chat-name" aria-hidden>
                {shown}
              </p>
              {current?.topic && <p>{current.topic}</p>}
            </header>
          )
        }
        asks={{ edit: setEditing, pick: choice.pick, select: choice.start, thread: openThreadOf }}
        canWrite={canPost}
        projectId={projectId}
        editing={editing}
        open={threadId}
        picking={picking}
        waiting={waiting}
        under={working.under}
        working={working.loose}
        newFrom={cameAt}
      />
      <div className="chat-write" data-editing={editing ? '' : undefined}>
        {/* Out of sight, not removed, while choosing: a half-written message stays, and the feed does not move. */}
        <div className={picking ? 'invisible' : undefined}>
          <Composer
            projectId={projectId}
            placeholder={narrow ? 'Message, or @ an AI' : 'Message everyone, or @ an AI'}
            label={called ? `Message ${called}` : 'Message'}
            disabled={info !== undefined && !canPost}
            pending={info === undefined}
            onArrowUpEmpty={() => canPost && mineLast && setEditing(rowKey(mineLast.message._id))}
            attach={{ channelId }}
            draft={chatDraftKey(client.homeId, w.me._id, channelId)}
            feed={sent}
            onSend={post}
          />
        </div>
        {choice.bar}
      </div>
    </div>
  );

  const thread = threadId && (
    <PanelBoundary label="thread">
      <Thread key={threadId} rootId={threadId} canPost={canPost} projectId={projectId} channelId={channelId} />
    </PanelBoundary>
  );

  const body = (
    <div className="chat-columns">
      {talk}
      {thread &&
        (isMobile ? (
          <Sheet open onOpenChange={(o) => !o && openThread(null)}>
            <SheetContent side="right" showCloseButton={false} className="thread-sheet flex w-full flex-col p-0 sm:max-w-md">
              <SheetHeader className="shrink-0 gap-0 p-0">
                <div className="thread-head" data-slot="thread-header">
                  <Hint label="Back to channel">
                    <Button variant="ghost" size="icon" data-sheet-dismiss aria-label="Back to channel" onClick={() => openThread(null)}>
                      <ArrowLeft />
                    </Button>
                  </Hint>
                  <SheetTitle>Thread</SheetTitle>
                </div>
              </SheetHeader>
              {thread}
            </SheetContent>
          </Sheet>
        ) : (
          <aside data-thread-panel className="thread" aria-label="Thread">
            <div className="thread-head">
              <h2>Thread</h2>
              <Hint label="Close thread">
                <Button variant="ghost" size="icon" aria-label="Close thread" onClick={() => openThread(null)}>
                  <X />
                </Button>
              </Hint>
            </div>
            {thread}
          </aside>
        ))}
      {choice.question}
    </div>
  );

  if (!place) return body;
  const page = (
    <div data-chat className="chat-page">
      {body}
    </div>
  );
  if (place.alone) return page;
  return (
    <ChatFrame place={place} channelId={channelId} threadId={threadId} newest={results[0]} threads={threads} openThread={openThread} letGo={picking && choice.stop}>
      {page}
    </ChatFrame>
  );
}

/** The threads in a channel that stands alone, with no list beside it to hold them. */
function ThreadsMenu({ threads: { items, more }, open, onOpen }: { threads: Threads; open: string | null; onOpen: (id: Id<'messages'>) => void }) {
  const w = useWorkspace();
  if (!items.length) return null;
  return (
    <DropdownMenu>
      <Hint label="Threads">
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" data-threads aria-label={`Threads, ${more ? 'more than ' : ''}${items.length}`} />}>
          <MessagesSquare />
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" width="lg">
        {items.map((t) => (
          <DropdownMenuItem key={t.message._id} aria-current={t.message._id === open || undefined} onClick={() => onOpen(t.message._id)}>
            <span className="min-w-0 flex-1 truncate">
              {senderOf(t, w.me._id).name}: {lineOf(t)}
            </span>
            <span className="text-muted-foreground tabular-nums">{t.message.replyCount}</span>
          </DropdownMenuItem>
        ))}
        {more && (
          <DropdownMenuItem closeOnClick={false} onClick={more}>
            Show more
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The list of channels beside the one that is open. A phone shows one or the other. */
function ChatFrame({ place, channelId, threadId, newest, threads, openThread, letGo, children }: {
  place: ChatPlace;
  channelId: Id<'channels'>;
  threadId: Id<'messages'> | null;
  newest: Item | undefined;
  threads: Threads;
  openThread: (id: Id<'messages'> | null) => void;
  /** Set while messages are being chosen: going back lets go of them first, and stays in the channel. */
  letGo: (() => void) | null;
  children: ReactNode;
}) {
  const { state, key } = useLocation() as { state: { channel?: boolean; list?: boolean } | null; key: string };
  const { channelId: named } = useParams();
  // An address that names a channel opens it. The Chat button names one too, and says it is the list that is wanted.
  const [opened, setOpened] = useState(!!threadId || (!!named && !state?.list));
  // Pressed again with a channel open, it goes back to the list.
  const [came, setCame] = useState(key);
  if (came !== key) {
    setCame(key);
    if (state?.list) setOpened(false);
  }
  const [finding, setFinding] = useState(false);
  return (
    <ShellView
      title="Chat"
      focusOnOpen={!!state?.channel}
      defaultSelection={channelId}
      selection={opened || threadId ? (threadId ?? channelId) : undefined}
      onBack={() => (letGo ? letGo() : threadId ? openThread(null) : setOpened(false))}
      actions={
        <>
          <Hint label="Find a channel">
            <Button variant="ghost" size="icon-sm" aria-label="Find a channel" aria-pressed={finding} onClick={() => setFinding(!finding)}>
              <Search />
            </Button>
          </Hint>
          {place.add}
        </>
      }
      index={
        <ChannelIndex
          base={place.base}
          channels={place.channels}
          current={channelId}
          threadId={threadId}
          newest={newest}
          threads={threads}
          finding={finding}
          onOpen={() => {
            setOpened(true);
            if (threadId) openThread(null);
          }}
          onThread={(id) => {
            setOpened(true);
            openThread(id);
          }}
        />
      }
    >
      {children}
    </ShellView>
  );
}

/** Who can read a channel, in a few words. */
function usePeople(projectId: Id<'projects'> | undefined, wanted: boolean) {
  const w = useWorkspace();
  const members = useQuery(api.members.ofProject, wanted && projectId ? { projectId } : 'skip');
  const everyone = useQuery(api.members.mentionable, wanted && !projectId ? { workspaceId: w.workspace._id } : 'skip');
  const here = projectId ? members?.filter((m) => m.perms?.chat !== 'none') : everyone;
  if (!here) return undefined;
  const ais = here.filter((p) => p.kind === 'agent').length;
  const humans = here.length - ais;
  if (!ais && humans < 2) return undefined;
  return [humans === 1 ? '1 person' : `${humans} people`, ais && (ais === 1 ? '1 AI' : `${ais} AIs`)].filter(Boolean).join(', ');
}

/**
 * The thread that is open, in the address (`?m=`). On a phone it is a sheet over the channel, so opening one is a step the phone's
 * Back undoes: it adds an entry to the history, marked as the thread's, and closing it goes back to the channel's. On a computer the
 * thread stands beside the channel, and the history keeps one entry. A thread opened from a link (an inbox item, a shared link)
 * adds nothing, so Back leaves the way it came.
 */
function useThread(isMobile: boolean) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const threadId = params.get('m') as Id<'messages'> | null;
  const threadEntry = (location.state as { thread?: boolean } | null)?.thread === true;
  // Counts each thread opened or closed, so a thread waiting for its message to land does not open over a later one.
  const asks = useRef(0);
  // Set while going back from a thread, so a second tap on Back does not also leave the channel.
  const leaving = useRef<string | null>(null);
  const openThread = (id: Id<'messages'> | null) => {
    asks.current++;
    if (isMobile && !id && threadEntry) {
      if (leaving.current === location.key) return;
      leaving.current = location.key;
      return void navigate(-1);
    }
    // A thread opened over another one takes its place in the history.
    const push = isMobile && !!id && !threadEntry && !threadId;
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        if (id) next.set('m', id);
        else next.delete('m');
        return next;
      },
      { replace: !push, state: isMobile && id && (push || threadEntry) ? { thread: true } : undefined },
    );
  };
  // A message still on its way opens its thread once it has its id on the server, if this channel is still open and
  // no other thread has been opened or closed since. A send that fails has said so already.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const openThreadOf = (id: Id<'messages'>) => {
    const ask = ++asks.current;
    void whenSent(id, (sid) => mounted.current && asks.current === ask && openThread(sid));
  };
  return { threadId, openThread, openThreadOf };
}

/** Messages chosen to delete together (KOB-148), in the channel they were chosen in, by their row keys. */
function useChoice(channelId: Id<'channels'>) {
  const w = useWorkspace();
  const removeMany = useRemoveMessages();
  const [pick, setPick] = useState<{ channelId: Id<'channels'>; ids: Set<string> } | null>(null);
  const picking = pick?.channelId === channelId ? pick.ids : null;
  // Which messages the delete dialog is about, fixed when Delete is pressed, as the one-message dialog's is.
  const [confirming, setConfirming] = useState<{ ids: string[]; open: boolean } | null>(null);
  // The delete question waits, and can still be cancelled, while a message chosen is still on its way.
  const [waiting, setWaiting] = useState(false);
  // Counts each try, so a cancelled one that ends late does not change the flag of a later one.
  const tries = useRef(0);
  const stop = useCallback(() => setPick(null), []);
  useEscapeClears(!!picking, stop);
  const change = (key: string, on?: boolean) =>
    setPick((p) => {
      if (!p || on === p.ids.has(key)) return p;
      const ids = new Set(p.ids);
      if (!ids.delete(key)) ids.add(key);
      return { ...p, ids };
    });
  const deleteMany = async (signal: AbortSignal) => {
    if (!confirming?.ids.length) return;
    const keys = confirming.ids as Id<'messages'>[];
    const waits = keys.some((key) => !knownId(key));
    const ask = ++tries.current;
    setWaiting(waits);
    // One that failed to send is not there to delete: the rest still go.
    const found = await Promise.allSettled(keys.map((key) => serverId(key))).finally(() => waits && tries.current === ask && setWaiting(false));
    if (signal.aborted) return;
    const ids = found.flatMap((f) => (f.status === 'fulfilled' ? [f.value] : []));
    if (!ids.length) return setPick(null);
    const r = await removeMany({ workspaceId: w.workspace._id, ids });
    const reasons = [...new Set(r.skipped.map((x) => x.reason))].join(', ');
    toast.success(
      `Deleted ${r.deleted} ${r.deleted === 1 ? 'message' : 'messages'}${r.skipped.length ? `; ${r.skipped.length} skipped (${reasons})` : ''}`,
    );
    setPick(null);
  };
  const count = confirming?.ids.length ?? 0;
  return {
    picking,
    start: (key: string) => setPick({ channelId, ids: new Set([key]) }),
    pick: (key: string) => change(key),
    drop: (key: string) => change(key, false),
    stop,
    bar: picking && (
      <SelectionBar
        count={picking.size}
        label="Selected messages"
        onClear={stop}
        actions={[
          {
            id: 'delete',
            label: 'Delete',
            icon: Trash2,
            danger: true,
            disabled: !picking.size,
            onSelect: () => setConfirming({ ids: [...picking], open: true }),
          },
        ]}
      />
    ),
    question: (
      <ConfirmDialog
        open={!!confirming?.open}
        onOpenChange={(open) => !open && setConfirming((c) => c && { ...c, open: false })}
        title={count === 1 ? 'Delete 1 message?' : `Delete ${count} messages?`}
        description="They go for everyone. A message with replies keeps its thread."
        confirmLabel="Delete"
        destructive
        waiting={waiting ? WAITING_TO_SEND : undefined}
        onConfirm={deleteMany}
      />
    ),
  };
}
