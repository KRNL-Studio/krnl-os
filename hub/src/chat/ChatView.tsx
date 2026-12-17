import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useConvex, useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { format, isSameDay, isToday, isYesterday } from 'date-fns';
import { ArrowLeft, CheckCircle2, CircleDot, CircleHelp, ListChecks, MessageSquareReply, MessagesSquare, MoreHorizontal, Pencil, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import type { FunctionArgs, FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SelectionBar } from '@/components/SelectionBar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuItems, type MenuItemSpec } from '@/components/ui/context-menu';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton, barWidth } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { Hint } from '@/components/Hint';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { useIsMobile } from '@/hooks/use-mobile';
import { Avatar } from '@/shell/Avatar';
import { PageHeader, type Crumb } from '@/shell/PageHeader';
import { QueryState } from '@/shell/QueryState';
import { useWorkspace, isAdmin } from '@/shell/workspace';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errors';
import { useEscapeClears } from '@/lib/selection';
import { useMinute } from '@/lib/useMinute';
import { cn } from '@/lib/utils';
import { Markdown } from './Markdown';
import { Composer, type ComposerHandle } from './Composer';
import { decodeMentions, firstLine, mentionedIds } from './mentionText';
import { isSending, knownId, rowKey, serverId, startSending } from './sending';
import { chatDraftKey } from './drafts';
import { useFeedScroll } from './use-feed-scroll';
import { at, barInside, continues, repliedAgo, sentIn, threadsOf, unaskedLabel } from './feed';
import { Online } from './Online';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { rowAction } from '@/lib/labels';
import { AttachedFiles } from '@/attachments/AttachUI';
import { useRemoveFiles } from '@/attachments/useRemoveFiles';
import { filesLine, removeFromMessage, sendingFiles, withFiles, type AttachedFile, type FileArg } from '@/attachments/files';

type Item = FunctionReturnType<typeof api.messages.list>['page'][number];

/** The files a message carries (the core's own field; today's backend keeps none). */
const filesOf = (m: Item['message']): AttachedFile[] => (m as { files?: AttachedFile[] }).files ?? [];
/** The files a send names (`withFiles`), which today's backend's generated types do not know. */
const filesIn = (a: object): FileArg[] => (a as { files?: FileArg[] }).files ?? [];

/** Sending shows the message at once; the server's copy replaces it a moment later, in the same row (sending.ts). */
/** `onFailed` is told the stand-in id of a send that failed, so nothing stays open on a row that has gone. */
function useSend(onFailed?: (standIn: string) => void) {
  const w = useWorkspace();
  const { user } = useAuth();
  const deliver = useMutation(api.messages.deliver);
  return (args: FunctionArgs<typeof api.messages.deliver>) => {
    const sending = startSending();
    const send = deliver.withOptimisticUpdate((store, a) => {
      const now = Date.now();
      const temp: Item = {
        message: {
          _id: sending.id,
          _creationTime: now,
          workspaceId: w.workspace._id,
          channelId: a.channelId,
          parentId: a.parentId,
          authorId: w.me._id,
          body: a.body,
          kind: 'note',
          mentions: [],
          needsReply: a.needsReply || undefined,
          // A question that names no one reaches no one: the server marks it so, and so does the copy shown now.
          noOneAsked: (a.needsReply && !a.parentId && !mentionedIds(a.body).length) || undefined,
          // The files it carries show at once, by name, until the server's copy has their links.
          ...(filesIn(a).length ? { files: sendingFiles(filesIn(a)) } : {}),
        },
        author: { _id: w.me._id, name: w.me.name, kind: w.me.kind, avatarUrl: user?.profilePictureUrl ?? undefined },
        names: {},
      };
      if (a.parentId) {
        for (const q of store.getAllQueries(api.messages.thread)) {
          if (q.args.rootId !== a.parentId || !q.value) continue;
          store.setQuery(api.messages.thread, q.args, { ...q.value, replies: [...q.value.replies, temp] });
        }
      } else {
        // Only the newest page needs it: that is where a new message lands.
        for (const q of store.getAllQueries(api.messages.list)) {
          if (q.args.channelId !== a.channelId || q.args.paginationOpts.cursor !== null || !q.value) continue;
          store.setQuery(api.messages.list, q.args, { ...q.value, page: [temp, ...q.value.page] });
        }
      }
      // Told before the copy goes, so the server's copy takes the copy's row.
      return (r: { id: Id<'messages'> }) => sending.landed(r.id);
    });
    return send(args).catch((e: unknown) => {
      sending.failed(e);
      onFailed?.(sending.id);
      throw e;
    });
  };
}

/** What an action on a message still on its way says while it waits for the message to land. */
export const WAITING_TO_SEND = 'Waiting for the message to send';

/**
 * Run `then` with the message's id on the server. While the message is still on its way, a toast says so from the
 * first moment until it lands, which on a bad connection can take minutes. A send that fails has its own toast, so
 * this says nothing more and does nothing.
 */
function whenSent(id: Id<'messages'>, then: (id: Id<'messages'>) => unknown): Promise<unknown> {
  const known = knownId(id);
  if (known) return Promise.resolve().then(() => then(known));
  const note = toast(WAITING_TO_SEND, { id: `waiting-${id}`, duration: Infinity });
  return serverId(id).then(
    (sid) => {
      toast.dismiss(note);
      return then(sid);
    },
    () => void toast.dismiss(note),
  );
}

type Reach = { notTold: { id: Id<'members'>; name: string; canShare: boolean }[]; nobodyTold: boolean };

const names = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Tell the sender who a message did not reach. An admin can let the people it missed in from there. */
function useReport() {
  const share = useMutation(api.messages.shareMention);
  /** `body` is what was sent: a question that mentioned no one was already flagged in the box before it went. */
  return (messageId: Id<'messages'>, r: Reach, body?: string) => {
    if (r.notTold.length) {
      const open = r.notTold.filter((x) => x.canShare);
      const letIn = () =>
        Promise.all(open.map((x) => share({ messageId, memberId: x.id })))
          .then(() => toast.success(`Shared with ${names(open.map((x) => x.name))}, and told`))
          .catch((e) => toast.error(errorText(e)));
      toast.warning(`${names(r.notTold.map((x) => x.name))} can’t see this channel, so ${r.notTold.length === 1 ? 'they weren’t' : 'none of them were'} told.`, {
        duration: 12_000,
        ...(open.length ? { action: { label: open.length === 1 ? `Let ${open[0].name} in` : 'Let them in', onClick: () => void letIn() } } : {}),
      });
    }
    // Someone was mentioned, yet nobody could be asked (they cannot see it, or it was you): say so once here.
    if (r.nobodyTold && !r.notTold.length && body !== undefined && mentionedIds(body).length)
      toast.info('No one you mentioned can answer this. Mention someone with @ who can see this channel.');
  };
}

/** Agents working on something asked here: a run of this channel (or of one thread in it) that is running now. */
function useWorking(channelId: Id<'channels'>, threadId?: Id<'messages'>) {
  const w = useWorkspace();
  const runs = useQuery(api.runs.list, { workspaceId: w.workspace._id });
  return useMemo(
    () =>
      (runs ?? []).filter(
        (r) => r.run.status === 'running' && r.run.channelId === channelId && (threadId ? r.run.threadId === threadId : true),
      ),
    [runs, channelId, threadId],
  );
}

/** "Claude is working", after the agent glyph (spec 5.7 a): the chat's typing line for agents. */
function WorkingLine({ agents }: { agents: string[] }) {
  if (!agents.length) return null;
  const who = [...new Set(agents)];
  return (
    <div data-working className="flex h-6 items-center gap-2 px-2 text-xs text-subtle-foreground" aria-live="polite">
      <AgentGlyph state="running" />
      <span className="truncate">
        {names(who)} {who.length === 1 ? 'is' : 'are'} working
      </span>
    </div>
  );
}

/**
 * One channel: the header, the feed, the composer, and a thread beside it (spec 7, Chat). The feed runs the full
 * panel with a 720 px message column left-aligned at 24; the thread is a 400 px panel on the right, or a sheet on a
 * phone. Pass `trail` for the page header; without it (a test, an embed) only the feed renders.
 */
export function ChatView({
  channelId,
  trail,
  name,
}: {
  channelId: Id<'channels'>;
  trail?: Crumb[];
  /** What the composer and the feed call the channel. A project's #general is its chat, so it goes by the project's name. */
  name?: string;
}) {
  const info = useQuery(api.messages.channel, { channelId });
  const { results, status, loadMore } = usePaginatedQuery(api.messages.list, { channelId }, { initialNumItems: 40 });
  const report = useReport();
  const [params, setParams] = useSearchParams();
  const threadId = params.get('m') as Id<'messages'> | null;
  const composer = useRef<ComposerHandle>(null);
  const top = useRef<HTMLDivElement>(null);
  // The row being edited, by its row key (sending.ts), so an edit opened as a message is sent stays open.
  const [editing, setEditing] = useState<string | null>(null);
  // Messages chosen to delete together (KOB-148), in the channel they were chosen in, by their row keys.
  const [pick, setPick] = useState<{ channelId: Id<'channels'>; ids: Set<string> } | null>(null);
  const picking = pick?.channelId === channelId ? pick.ids : null;
  // Which messages the delete dialog is about, fixed when Delete is pressed, as the one-message dialog's is.
  const [confirming, setConfirming] = useState<{ ids: string[]; open: boolean } | null>(null);
  const send = useSend((gone) => {
    setEditing((e) => (e === gone ? null : e));
    setPick((p) => {
      if (!p?.ids.has(gone)) return p;
      const ids = new Set(p.ids);
      ids.delete(gone);
      return { ...p, ids };
    });
  });
  const removeMany = useMutation(api.messages.removeMany);
  const w = useWorkspace();
  const client = useConvex();
  const isMobile = useIsMobile();
  const feedRef = useRef<HTMLDivElement>(null);
  const followFeed = useFeedScroll(feedRef, results[0]?.message._id, results.length, editing !== null);
  // The feed scrolls inside the page, so the header cannot see it move: the page says so, for the header's hairline.
  const [feedScrolled, setFeedScrolled] = useState(false);
  const onFeedScroll = () => {
    followFeed();
    setFeedScrolled((feedRef.current?.scrollTop ?? 0) > 0);
  };
  const working = useWorking(channelId);
  const mainWorking = working.filter((r) => !r.run.threadId).map((r) => r.agent.name);

  // Older pages load when the top of the feed scrolls into view.
  useEffect(() => {
    const el = top.current;
    if (!el) return;
    const io = new IntersectionObserver((e) => {
      if (e[0].isIntersecting && status === 'CanLoadMore') loadMore(40);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [status, loadMore]);

  const stopPicking = useCallback(() => setPick(null), []);
  useEscapeClears(!!picking, stopPicking);

  // On a phone the thread is a sheet over the channel, so opening one is a step the phone's Back undoes: it adds an
  // entry to the history, marked as the thread's, and closing it goes back to the channel's. On a computer the thread
  // sits beside the channel, and the history keeps one entry. A thread opened from a link (an inbox item, a shared
  // link) adds nothing, so Back leaves the way it came.
  const location = useLocation();
  const navigate = useNavigate();
  const threadEntry = (location.state as { thread?: boolean } | null)?.thread === true;
  // Counts each thread opened or closed, so a thread waiting for its message to land does not open over a later one.
  const threadAsks = useRef(0);
  // Set while going back from a thread, so a second tap on Back does not also leave the channel.
  const leaving = useRef<string | null>(null);
  const openThread = (id: Id<'messages'> | null) => {
    threadAsks.current++;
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
    const ask = ++threadAsks.current;
    void whenSent(id, (sid) => mounted.current && threadAsks.current === ask && openThread(sid));
  };

  const mineLast = results.find((r) => r.message.authorId === w.me._id);
  // What the box needs to tell that a message it kept aside was sent after all, once the feed has loaded.
  const sent = useMemo(
    () => (status === 'LoadingFirstPage' ? undefined : sentIn(results.map((r) => r.message), w.me._id)),
    [results, status, w.me._id],
  );
  const canPost = info?.canPost ?? false;
  const channelName = info?.channel.name ?? '';
  const called = name ?? (channelName ? `#${channelName}` : '');
  const togglePick = (id: string) =>
    setPick((p) => {
      if (!p) return p;
      const ids = new Set(p.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...p, ids };
    });
  // The delete question waits, and can still be cancelled, while a message chosen is still on its way.
  const [waitingMany, setWaitingMany] = useState(false);
  // Counts each try, so a cancelled one that ends late does not change the flag of a later one.
  const manyTries = useRef(0);
  const deleteMany = async (signal: AbortSignal) => {
    if (!confirming?.ids.length) return;
    const keys = confirming.ids as Id<'messages'>[];
    const waits = keys.some((key) => !knownId(key));
    const ask = ++manyTries.current;
    setWaitingMany(waits);
    // One that failed to send is not there to delete: the rest still go.
    const found = await Promise.allSettled(keys.map((key) => serverId(key))).finally(
      () => waits && manyTries.current === ask && setWaitingMany(false),
    );
    if (signal.aborted) return;
    const ids = found.flatMap((f) => (f.status === 'fulfilled' ? [f.value] : []));
    if (!ids.length) return setPick(null);
    const r = await removeMany({ workspaceId: w.workspace._id, ids });
    const reasons = [...new Set(r.skipped.map((x) => x.reason))].join(', ');
    toast.success(`Deleted ${r.deleted} ${r.deleted === 1 ? 'message' : 'messages'}${r.skipped.length ? `; ${r.skipped.length} skipped (${reasons})` : ''}`);
    setPick(null);
  };

  const threads = threadsOf(results);
  const ordered = [...results].reverse();

  const feed = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={feedRef}
        onScroll={onFeedScroll}
        className="feed-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pt-3 pb-2 max-md:px-2"
        role="log"
        aria-label={called ? `Messages in ${called}` : 'Messages'}
        aria-live="polite"
        // Busy while older messages are added too, so a screen reader does not read the whole older page aloud.
        aria-busy={status === 'LoadingFirstPage' || status === 'LoadingMore' || undefined}
      >
        <div data-chat-column className="flex w-full max-w-184 min-w-0 shrink-0 flex-col">
          <div ref={top}>{status === 'LoadingMore' && <MessageSkeleton rows={2} />}</div>
          <QueryState
            data={results}
            status={status}
            skeleton={<MessageSkeleton rows={8} label="Loading messages" />}
            empty={<Empty line="No messages yet" texture={false} />}
          >
            {() =>
              ordered.map((r, i) => {
                const older = ordered[i - 1];
                const newDay = !older || !isSameDay(at(older.message), at(r.message));
                const key = rowKey(r.message._id);
                return (
                  <div key={key}>
                    {newDay && <DayDivider t={at(r.message)} first={i === 0} />}
                    <Message
                      item={r}
                      grouped={!newDay && continues(older?.message, r.message)}
                      canWrite={canPost}
                      projectId={info?.channel.projectId}
                      editing={editing === key}
                      onEdit={() => setEditing(key)}
                      onDoneEditing={() => setEditing(null)}
                      onThread={() => openThreadOf(r.message._id)}
                      active={threadId === r.message._id}
                      picking={!!picking}
                      picked={!!picking?.has(key)}
                      onPick={() => togglePick(key)}
                      onSelect={() => setPick({ channelId, ids: new Set([key]) })}
                    />
                  </div>
                );
              })
            }
          </QueryState>
          <WorkingLine agents={mainWorking} />
        </div>
      </div>
      <div className={cn('chat-composer relative shrink-0 px-4 pb-4 max-md:px-2 max-md:pb-2', editing && 'phone-editing')}>
        {/* Out of sight, not removed, while choosing: a half-written message stays, and the feed does not move. */}
        <div className={cn('max-w-184 px-2 max-md:px-0', picking && 'invisible')}>
          <Composer
            ref={composer}
            projectId={info?.channel.projectId}
            placeholder={called ? `Message ${called}` : 'Message'}
            disabled={info !== undefined && !canPost}
            pending={info === undefined}
            onArrowUpEmpty={() => canPost && mineLast && setEditing(rowKey(mineLast.message._id))}
            attach={{ channelId }}
            draft={chatDraftKey(client.homeId, w.me._id, channelId)}
            feed={sent}
            onSend={async (body, { needsReply, files }) => {
              try {
                const sent = await send(withFiles({ channelId, body, needsReply }, files));
                report(sent.id, sent, body);
              } catch (e) {
                toast.error(errorText(e));
                throw e;
              }
            }}
          />
        </div>
        {picking && (
          <SelectionBar
            count={picking.size}
            label="Selected messages"
            onClear={stopPicking}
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
        )}
      </div>
      <ConfirmDialog
        open={!!confirming?.open}
        onOpenChange={(open) => !open && setConfirming((c) => c && { ...c, open: false })}
        title={confirming?.ids.length === 1 ? 'Delete 1 message?' : `Delete ${confirming?.ids.length ?? 0} messages?`}
        description="They go for everyone. A message with replies keeps its thread."
        confirmLabel="Delete"
        destructive
        waiting={waitingMany ? WAITING_TO_SEND : undefined}
        onConfirm={deleteMany}
      />
    </div>
  );

  const thread = threadId && (
    <PanelBoundary label="thread">
      <Thread key={threadId} rootId={threadId} canPost={canPost} projectId={info?.channel.projectId} channelId={channelId} />
    </PanelBoundary>
  );

  const body = (
    <div className="flex min-h-0 min-w-0 flex-1">
      {feed}
      {threadId &&
        (isMobile ? (
          <Sheet open onOpenChange={(o) => !o && openThread(null)}>
            <SheetContent side="right" showCloseButton={false} className="thread-sheet flex w-full flex-col p-0 sm:max-w-md">
              <SheetHeader className="shrink-0 gap-0 p-0">
                <div className="flex h-13 items-center gap-1 px-1">
                  <Hint label="Back to channel">
                    <Button variant="ghost" size="icon" className="size-11" data-sheet-dismiss aria-label="Back to channel" onClick={() => openThread(null)}>
                      <ArrowLeft className="size-5" />
                    </Button>
                  </Hint>
                  <SheetTitle className="text-md font-semibold">Thread</SheetTitle>
                  {called && <span className="truncate text-sm text-subtle-foreground">{called}</span>}
                </div>
              </SheetHeader>
              {thread}
            </SheetContent>
          </Sheet>
        ) : (
          <aside data-thread-panel className="flex w-100 shrink-0 flex-col border-l" aria-label="Thread">
            <div className="flex h-11 shrink-0 items-center gap-2 pr-2 pl-4">
              <h2 className="text-sm font-medium text-foreground">Thread</h2>
              {called && <span className="min-w-0 truncate text-sm text-subtle-foreground">{called}</span>}
              <Hint label="Close thread">
                <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label="Close thread" onClick={() => openThread(null)}>
                  <X />
                </Button>
              </Hint>
            </div>
            {thread}
          </aside>
        ))}
    </div>
  );

  if (!trail) return body;
  return (
    <div data-chat data-feed-scrolled={feedScrolled || undefined} className="flex h-(--shell-h) flex-col">
      <PageHeader
        trail={trail}
        actions={
          <>
            <Online />
            <ThreadsButton threads={threads} current={threadId} onOpen={openThread} />
          </>
        }
      />
      {body}
    </div>
  );
}

/** The header's Threads control: how many of the loaded messages have replies, and a menu to open one. */
function ThreadsButton({ threads, current, onOpen }: { threads: Item[]; current: Id<'messages'> | null; onOpen: (id: Id<'messages'>) => void }) {
  if (!threads.length) return null;
  return (
    <DropdownMenu>
      <Hint label="Threads">
        <DropdownMenuTrigger
          render={<Button variant="ghost" size="sm" data-threads aria-label={`Threads, ${threads.length}`} className="max-md:size-11 max-md:px-0" />}
        >
          <MessagesSquare aria-hidden />
          <span className="max-md:hidden">Threads</span>
          <span className="text-subtle-foreground tabular-nums max-md:hidden">{threads.length}</span>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" width="lg">
        <DropdownMenuGroup>
        <DropdownMenuLabel>Threads</DropdownMenuLabel>
        {threads.slice(0, 20).map(({ message: m, author, names }) => {
          const line = firstLine(decodeMentions(m.body, names).text) || 'Deleted message';
          return (
            <DropdownMenuItem key={m._id} onClick={() => onOpen(m._id)} aria-current={m._id === current ? 'true' : undefined} className="min-h-8">
              <Avatar name={author.name} url={author.avatarUrl} agent={author.kind === 'agent'} size="xs" />
              <span className="min-w-0 flex-1 truncate">{line}</span>
              <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">
                {m.replyCount} {m.replyCount === 1 ? 'reply' : 'replies'}
              </span>
            </DropdownMenuItem>
          );
        })}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The feed while it loads: message shapes at the final geometry (an avatar, a name bar, one or two lines). */
function MessageSkeleton({ rows, label }: { rows: number; label?: string }) {
  return (
    <div data-slot="message-skeleton" aria-hidden={label ? undefined : true}>
      {label && <span className="sr-only">{label}</span>}
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden className="mt-3 flex gap-3 px-2 py-1">
          <Skeleton className="size-6 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-2.5 pt-1">
            <Skeleton className="h-2.5 w-24" />
            <Skeleton className="h-2.5" style={{ width: barWidth(i + 1) }} />
            {i % 3 === 1 && <Skeleton className="h-2.5" style={{ width: barWidth(i + 2) }} />}
          </div>
        </div>
      ))}
    </div>
  );
}

function DayDivider({ t, first }: { t: number; first?: boolean }) {
  const label = isToday(t) ? 'Today' : isYesterday(t) ? 'Yesterday' : format(t, 'EEEE d MMMM');
  return (
    <div className={cn('flex h-8 items-center gap-3 px-2 text-xs font-medium text-subtle-foreground select-none', first ? 'mt-0' : 'mt-4')} role="separator" aria-label={label}>
      {label}
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/** How many replies a thread shows at first, and how many more each "load earlier" adds. */
const REPLY_PAGE = 200;

function Thread({ rootId, canPost, projectId, channelId }: { rootId: Id<'messages'>; canPost: boolean; projectId?: string; channelId: Id<'channels'> }) {
  const [shown, setShown] = useState(REPLY_PAGE);
  const t = useQuery(api.messages.thread, { rootId, limit: shown });
  const w = useWorkspace();
  const client = useConvex();
  const [editing, setEditing] = useState<string | null>(null);
  const send = useSend((gone) => setEditing((e) => (e === gone ? null : e)));
  const report = useReport();
  const feedRef = useRef<HTMLDivElement>(null);
  const onFeedScroll = useFeedScroll(feedRef, t?.replies.slice(-1)[0]?.message._id, t?.replies.length ?? 0, editing !== null);
  const working = useWorking(channelId, rootId).map((r) => r.agent.name);
  const sent = useMemo(() => (t ? sentIn([t.root.message, ...t.replies.map((r) => r.message)], w.me._id) : undefined), [t, w.me._id]);
  return (
    <QueryState
      data={t}
      isEmpty={(v) => v === null}
      skeleton={<div className="px-2"><MessageSkeleton rows={3} label="Loading the thread" /></div>}
      empty={<Empty line="This thread was deleted" texture={false} />}
    >
      {(t) => {
        const total = t.root.message.replyCount ?? t.replies.length;
        return (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div ref={feedRef} onScroll={onFeedScroll} className="feed-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
              <Message
                item={t.root}
                grouped={false}
                inThread
                canWrite={canPost}
                projectId={projectId}
                editing={editing === rowKey(t.root.message._id)}
                onEdit={() => setEditing(rowKey(t.root.message._id))}
                onDoneEditing={() => setEditing(null)}
              />
              <div className="mt-2 flex h-8 items-center gap-3 px-2 text-xs text-subtle-foreground select-none">
                <span className="tabular-nums">
                  {total} {total === 1 ? 'reply' : 'replies'}
                </span>
                <span className="h-px flex-1 bg-border" />
              </div>
              {t.hasEarlier && (
                <div className="mb-2 flex justify-center">
                  <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + REPLY_PAGE)}>
                    Load earlier replies
                  </Button>
                </div>
              )}
              {t.replies.map((r, i) => {
                const key = rowKey(r.message._id);
                return (
                  <Message
                    key={key}
                    item={r}
                    inThread
                    canWrite={canPost}
                    projectId={projectId}
                    grouped={i > 0 && continues(t.replies[i - 1].message, r.message)}
                    editing={editing === key}
                    onEdit={() => setEditing(key)}
                    onDoneEditing={() => setEditing(null)}
                  />
                );
              })}
              <WorkingLine agents={working} />
            </div>
            <div className={cn('chat-composer shrink-0 px-4 pb-4 max-md:px-2 max-md:pb-2', editing && 'phone-editing')}>
              <Composer
                allowQuestion={false}
                projectId={projectId}
                placeholder="Reply in thread"
                disabled={!canPost}
                attach={{ channelId: t.root.message.channelId }}
                draft={chatDraftKey(client.homeId, w.me._id, t.root.message.channelId, rootId)}
                feed={sent}
                onSend={async (body, { files }) => {
                  try {
                    const sent = await send(withFiles({ channelId: t.root.message.channelId, body, parentId: rootId }, files));
                    report(sent.id, sent, body);
                  } catch (e) {
                    toast.error(errorText(e));
                    throw e;
                  }
                }}
              />
            </div>
          </div>
        );
      }}
    </QueryState>
  );
}

/** Result, status and "needs a reply" markers: a 14 px glyph and a text-2 word, never a tinted pill (spec 2.5). */
function MessageTags({ m, className }: { m: Item['message']; className?: string }) {
  if (m.kind !== 'result' && m.kind !== 'status' && !m.needsReply) return null;
  const open = m.needsReply && !m.resolved && !m.noOneAsked;
  return (
    <span className={cn('message-tags flex items-center gap-3 text-xs text-muted-foreground', className)}>
      {m.kind === 'result' && (
        <span className="flex items-center gap-1">
          <CheckCircle2 className="size-3.5 text-success-fg" aria-hidden /> Result
        </span>
      )}
      {m.kind === 'status' && (
        <span className="flex items-center gap-1">
          <CircleDot className="size-3.5 text-faint-foreground" aria-hidden /> Status
        </span>
      )}
      {m.needsReply && (
        <Hint label={m.noOneAsked && !m.resolved ? 'It reached no one. Edit it to mention someone with @ who can see this channel.' : null}>
          <span className="flex items-center gap-1">
          {m.resolved ? (
            <CheckCircle2 className="size-3.5 text-faint-foreground" aria-hidden />
          ) : (
            <CircleHelp className={cn('size-3.5', open ? 'text-warning-fg' : 'text-faint-foreground')} aria-hidden />
          )}
          {m.resolved ? 'Answered' : m.noOneAsked ? unaskedLabel(m.body) : 'Needs a reply'}
          </span>
        </Hint>
      )}
    </span>
  );
}

/** "2 replies, last just now" under a message: opens its thread. Its own component, so only these lines follow the
 *  minute clock. */
function RepliesButton({ count, last, subject, onOpen }: { count: number; last?: number; subject: string; onOpen?: () => void }) {
  const now = useMinute();
  const replies = `${count} ${count === 1 ? 'reply' : 'replies'}`;
  const lastReply = last ? `last reply ${repliedAgo(last, now)}` : '';
  return (
    <Button
      variant="ghost"
      size="xs"
      aria-haspopup="dialog"
      data-replies
      onClick={(e) => {
        e.stopPropagation();
        e.currentTarget.focus({ preventScroll: true });
        onOpen?.();
      }}
      aria-label={rowAction(`${replies}${lastReply ? ` · ${lastReply}` : ''}`, subject)}
      className="mt-0.5 -ml-2 max-w-full min-w-0 gap-1.5 text-foreground"
    >
      <MessageSquareReply className="text-faint-foreground" aria-hidden />
      <span className="shrink-0 font-medium tabular-nums">{replies}</span>
      {lastReply && <span className="truncate text-subtle-foreground">{lastReply}</span>}
    </Button>
  );
}

function Message({
  item,
  grouped,
  inThread = false,
  canWrite,
  projectId,
  editing,
  onEdit,
  onDoneEditing,
  onThread,
  active,
  picking = false,
  picked = false,
  onPick,
  onSelect,
}: {
  item: Item;
  grouped: boolean;
  inThread?: boolean;
  /** The member can comment here: only then may they edit, delete or resolve (the server checks the same). */
  canWrite: boolean;
  /** The channel's project, whose agents access decides whether a mention in an edit starts a run. */
  projectId?: string;
  editing: boolean;
  onEdit: () => void;
  onDoneEditing: () => void;
  onThread?: () => void;
  active?: boolean;
  /** Choosing messages to delete together (KOB-148): a box on each one this member may delete. */
  picking?: boolean;
  picked?: boolean;
  onPick?: () => void;
  /** Starts choosing, with this message chosen. */
  onSelect?: () => void;
}) {
  const w = useWorkspace();
  const { message: m, author, names } = item;
  const edit = useMutation(api.messages.edit);
  const remove = useMutation(api.messages.remove);
  const resolve = useMutation(api.messages.resolve);
  const removeFile = useMutation(removeFromMessage);
  const report = useReport();
  // The message the delete dialog is about, fixed when Delete is chosen: the dialog names it and
  // deletes it by id, whatever the list does while the dialog is open.
  const [deleting, setDeleting] = useState<{ id: Id<'messages'>; line: string; open: boolean } | null>(null);
  // How it starts, or for one that is only files, what it carries.
  const line = firstLine(decodeMentions(m.body, names).text) || filesLine(filesOf(m));
  const askDelete = () => setDeleting({ id: m._id, line, open: true });
  const mine = m.authorId === w.me._id;
  // A deleted root stays for its replies, but there is nothing left in it to change.
  const gone = m.deletedAt !== undefined;
  const canEdit = canWrite && mine && !gone;
  const canDelete = canWrite && (mine || isAdmin(w)) && !gone;
  const time = format(at(m), 'HH:mm');
  // Which message a button is for: who wrote it and how it starts. Messages in a run share an author and a minute.
  const subject = line ? `${author.name}: ${line}` : `${author.name} at ${time}`;
  const act = (p: Promise<unknown>) => p.catch((e) => toast.error(errorText(e)));
  /** Mark answered or reopen, once the message has its id on the server. */
  const toggleAnswered = () => void act(whenSent(m._id, (id) => resolve({ id, resolved: !m.resolved })));
  // The delete question waits, and can still be cancelled, while the message is still on its way.
  const [waitingDelete, setWaitingDelete] = useState(false);
  const confirmDelete = async (signal: AbortSignal) => {
    if (!deleting) return;
    let id = knownId(deleting.id);
    if (!id) {
      setWaitingDelete(true);
      // A send that fails has its own toast, and its row goes with the question.
      id = await serverId(deleting.id).catch(() => null);
      setWaitingDelete(false);
    }
    if (id && !signal.aborted) await remove({ id });
  };
  const editor = useRef<HTMLDivElement>(null);
  // The hover bar sits half above the message. Near the top of the feed that half would be cut off under the
  // header, so there it drops inside the message, below the feed's top edge.
  const [barTop, setBarTop] = useState<number | null>(null);
  const placeBar = (e: React.SyntheticEvent<HTMLElement>) => {
    const feed = e.currentTarget.closest<HTMLElement>('.feed-scroll');
    if (!feed) return;
    const room = e.currentTarget.getBoundingClientRect().top - feed.getBoundingClientRect().top;
    setBarTop(barInside(room));
  };

  useLayoutEffect(() => {
    if (!editing) return;
    const el = editor.current;
    const feed = el?.closest<HTMLElement>('.feed-scroll');
    if (!el || !feed) return;
    el.querySelector('textarea')?.focus({ preventScroll: true });
    let frame = 0;
    const reveal = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = el.getBoundingClientRect(),
          viewport = feed.getBoundingClientRect();
        if (box.bottom > viewport.bottom - 8) feed.scrollTop += box.bottom - viewport.bottom + 8;
        else if (box.top < viewport.top + 8) feed.scrollTop -= viewport.top - box.top + 8;
      });
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    observer.observe(feed);
    window.visualViewport?.addEventListener('resize', reveal);
    window.addEventListener('resize', reveal);
    reveal();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.visualViewport?.removeEventListener('resize', reveal);
      window.removeEventListener('resize', reveal);
    };
  }, [editing]);

  // A sent message's files are taken off from its menu, never from the file itself.
  // Where focus goes when a question about this message closes: the message, which shows its hover bar while it holds
  // focus. The "⋯" that asked is hidden by then, so it could not take it.
  const self = useRef<HTMLElement>(null);
  const fileRemoval = useRemoveFiles(
    filesOf(m),
    canDelete ? (f) => removeFile({ messageId: m._id, storageId: f.storageId }) : undefined,
    undefined,
    self,
  );
  const answer = m.resolved ? 'Reopen question' : 'Mark answered';
  /** One list for the hover "⋯" and the phone's "⋯" (spec 3.1): the phone one also holds the hover buttons. */
  const more: MenuItemSpec[] = [
    ...(canEdit ? [{ id: 'edit', label: 'Edit', icon: Pencil, onSelect: onEdit }] : []),
    ...(canDelete && onSelect ? [{ id: 'select', label: 'Select', icon: ListChecks, onSelect }] : []),
    ...(canDelete ? fileRemoval.items : []),
    ...(canDelete ? [{ id: 'delete', label: 'Delete', icon: Trash2, danger: true, onSelect: askDelete }] : []),
  ];
  const touch: MenuItemSpec[] = [
    ...(!inThread && onThread ? [{ id: 'thread', label: 'Reply in thread', icon: MessageSquareReply, onSelect: onThread }] : []),
    ...(m.needsReply && canWrite ? [{ id: 'answer', label: answer, icon: CheckCircle2, onSelect: toggleAnswered }] : []),
    ...more,
  ];

  /** The phone's "⋯" menu. It stays one 44 px target; the glyph is smaller than the box. */
  const touchMenu = (className: string) =>
    touch.length > 0 && (
      <DropdownMenu>
        <Hint label="More actions">
          <DropdownMenuTrigger
            render={<Button className={cn('size-11 shrink-0 text-faint-foreground md:hidden', className)} variant="ghost" size="icon" aria-label={rowAction('More actions', subject)} />}
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
        </Hint>
        <DropdownMenuContent align="end" width="md">
          <MenuItems items={touch} />
        </DropdownMenuContent>
      </DropdownMenu>
    );

  return (
    <>
      <article
        ref={self}
        tabIndex={0}
        data-message
        data-sending={isSending(m._id) || undefined}
        className={cn(
          'chat-message group relative flex min-w-0 gap-3 rounded-md px-2 transition-colors duration-(--dur-fast) hover:bg-fill-hover hover:duration-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
          grouped ? 'is-grouped py-0.5' : 'mt-3 py-1',
          active && 'bg-fill-selected hover:bg-fill-selected',
          picked && 'bg-fill-selected',
        )}
        aria-label={`${author.name} at ${time}`}
        onClick={picking && canDelete ? onPick : undefined}
        onPointerEnter={placeBar}
        onFocus={placeBar}
      >
        {picking && (
          <div className="flex w-4 shrink-0 justify-center pt-1">
            {canDelete && <Checkbox checked={picked} onCheckedChange={() => onPick?.()} onClick={(e) => e.stopPropagation()} aria-label={rowAction('Select', subject)} />}
          </div>
        )}
        <div className="w-6 shrink-0">
          {grouped ? (
            <time className="-ml-1 hidden w-7 text-right text-2xs leading-5 text-subtle-foreground tabular-nums select-none group-hover:block" dateTime={new Date(at(m)).toISOString()}>
              {time}
            </time>
          ) : (
            <Avatar name={author.name} url={author.avatarUrl} agent={author.kind === 'agent'} size="md" className="mt-0.5" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          {!grouped && (
            <div className="message-heading flex h-5 min-w-0 items-center gap-x-2">
              <span className="min-w-0 truncate text-sm font-medium text-foreground">{author.name}</span>
              {author.kind === 'agent' && <span className="text-xs text-subtle-foreground select-none">agent</span>}
              <time className="shrink-0 text-xs text-subtle-foreground tabular-nums select-none" dateTime={new Date(at(m)).toISOString()} title={format(at(m), 'PPpp')}>
                {time}
              </time>
              <MessageTags m={m} className="max-md:hidden" />
              {!picking && touchMenu('message-touch-actions -my-3 -mr-2 ml-auto')}
            </div>
          )}
          <MessageTags m={m} className="mt-0.5 flex-wrap md:hidden" />
          {grouped && <MessageTags m={m} className="h-5 max-md:hidden" />}
          {grouped && touch.length > 0 && <span aria-hidden className="float-right h-8 w-9 md:hidden" />}
          {editing ? (
            <div ref={editor} className="message-editor mt-1">
              <Composer
                compact
                allowQuestion={false}
                projectId={projectId}
                placeholder="Edit message"
                initial={decodeMentions(m.body, names)}
                onCancel={onDoneEditing}
                onSend={async (body) => {
                  // Close only once the edit has landed; on failure the editor stays open with the text.
                  try {
                    await whenSent(m._id, async (id) => report(id, await edit({ id, body })));
                  } catch (e) {
                    toast.error(errorText(e));
                    throw e;
                  }
                  onDoneEditing();
                }}
              />
            </div>
          ) : (
            // A message that is only files has no text line: its files sit under the name.
            (m.body.trim() || !filesOf(m).length) && (
              <Markdown body={m.body} names={names} className={cn('text-base text-foreground', gone && 'text-subtle-foreground')} />
            )
          )}
          {!editing && (
            <AttachedFiles files={filesOf(m)} />
          )}
          {m.editedAt && !editing && <span className="text-xs text-subtle-foreground select-none">(edited)</span>}
          {!inThread && !!m.replyCount && <RepliesButton count={m.replyCount} last={m.lastReplyAt} subject={subject} onOpen={onThread} />}
        </div>

        {grouped && !editing && !picking && touchMenu('message-touch-actions absolute -top-1 -right-1.5 z-[1]')}

        {/* Shown on hover or focus, and while its menu is open: the menu is placed against "More actions", so a
            hidden bar would send it to the window's corner once the pointer moves onto the menu. */}
        {!editing && !picking && (
          <div
            data-inside={barTop !== null || undefined}
            style={barTop !== null ? { top: barTop } : undefined}
            className={cn(
              'message-hover-actions absolute top-0 right-2 hidden items-center gap-0.5 rounded-lg bg-popover p-0.5 shadow-float group-focus-within:flex group-hover:flex has-data-popup-open:flex',
              barTop === null && '-translate-y-1/2',
            )}
          >
            {!inThread && onThread && (
              <Hint label="Reply in thread">
                <Button variant="ghost" size="icon-sm" aria-label={rowAction('Reply in thread', subject)} aria-haspopup="dialog" onClick={onThread}>
                  <MessageSquareReply />
                </Button>
              </Hint>
            )}
            {m.needsReply && canWrite && (
              <Hint label={answer}>
                <Button variant="ghost" size="icon-sm" aria-label={rowAction(answer, subject)} onClick={toggleAnswered}>
                  <CheckCircle2 />
                </Button>
              </Hint>
            )}
            {more.length > 0 && (
              <DropdownMenu>
                <Hint label="More actions">
                  <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={rowAction('More actions', subject)} />}>
                    <MoreHorizontal />
                  </DropdownMenuTrigger>
                </Hint>
                <DropdownMenuContent align="end" width="sm">
                  <MenuItems items={more} />
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </article>
      <ConfirmDialog
        open={!!deleting?.open}
        onOpenChange={(open) => !open && setDeleting((d) => d && { ...d, open: false })}
        title="Delete this message?"
        description={
          <>
            {deleting?.line && <span className="mb-2 block rounded-md bg-raised px-3 py-1.5 break-words text-foreground">“{deleting.line}”</span>}
            {m.replyCount ? 'Its replies stay, under a note that it was deleted.' : 'It goes for everyone.'}
          </>
        }
        confirmLabel="Delete"
        destructive
        waiting={waitingDelete ? WAITING_TO_SEND : undefined}
        finalFocus={self}
        onConfirm={confirmDelete}
      />
      {fileRemoval.dialog}
    </>
  );
}
