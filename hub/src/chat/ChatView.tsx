import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useSearchParams } from 'react-router';
import { format, formatDistanceToNowStrict, isSameDay, isToday, isYesterday } from 'date-fns';
import { ArrowLeft, CheckCircle2, CircleHelp, Hash, ListChecks, MessageSquareReply, MoreHorizontal, Pencil, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SelectionBar } from '@/components/SelectionBar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useIsMobile } from '@/hooks/use-mobile';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace, isAdmin } from '@/shell/workspace';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errors';
import { useEscapeClears } from '@/lib/selection';
import { cn } from '@/lib/utils';
import { Markdown } from './Markdown';
import { Composer, type ComposerHandle } from './Composer';
import { decodeMentions, firstLine } from './mentionText';
import { useFeedScroll } from './use-feed-scroll';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { rowAction } from '@/lib/labels';
import { AttachedFiles } from '@/attachments/AttachUI';
import { filesLine, removeFromMessage, sendingFiles, withFiles, type AttachedFile, type FileArg } from '@/attachments/files';

type Item = FunctionReturnType<typeof api.messages.list>['page'][number];

/** The files a message carries (the core's own field; today's backend keeps none). */
const filesOf = (m: Item['message']): AttachedFile[] => (m as { files?: AttachedFile[] }).files ?? [];
/** The files a send names (`withFiles`), which today's backend's generated types do not know. */
const filesIn = (a: object): FileArg[] => (a as { files?: FileArg[] }).files ?? [];

/** Sending shows the message at once; the server's copy replaces it a moment later. */
function useSend() {
  const w = useWorkspace();
  const { user } = useAuth();
  return useMutation(api.messages.deliver).withOptimisticUpdate((store, a) => {
    const now = Date.now();
    const temp: Item = {
      message: {
        _id: `pending-${now}` as Id<'messages'>,
        _creationTime: now,
        workspaceId: w.workspace._id,
        channelId: a.channelId,
        parentId: a.parentId,
        authorId: w.me._id,
        body: a.body,
        kind: 'note',
        mentions: [],
        needsReply: a.needsReply || undefined,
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
      return;
    }
    // Only the newest page needs it: that is where a new message lands.
    for (const q of store.getAllQueries(api.messages.list)) {
      if (q.args.channelId !== a.channelId || q.args.paginationOpts.cursor !== null || !q.value) continue;
      store.setQuery(api.messages.list, q.args, { ...q.value, page: [temp, ...q.value.page] });
    }
  });
}

type Reach = { notTold: { id: Id<'members'>; name: string; canShare: boolean }[]; nobodyTold: boolean };

const names = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Tell the sender who a message did not reach. An admin can let the people it missed in from there. */
function useReport() {
  const share = useMutation(api.messages.shareMention);
  return (messageId: Id<'messages'>, r: Reach) => {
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
    if (r.nobodyTold) toast.info('Nobody was asked. Mention someone with @ so your question reaches them.');
  };
}

/** When it was said: imported history keeps its original time. */
const at = (m: { createdAt?: number; _creationTime: number }) => m.createdAt ?? m._creationTime;

/** One channel: the feed, the composer, and a thread beside it. */
export function ChatView({ channelId }: { channelId: Id<'channels'> }) {
  const info = useQuery(api.messages.channel, { channelId });
  const { results, status, loadMore } = usePaginatedQuery(api.messages.list, { channelId }, { initialNumItems: 40 });
  const send = useSend();
  const report = useReport();
  const [params, setParams] = useSearchParams();
  const threadId = params.get('m') as Id<'messages'> | null;
  const composer = useRef<ComposerHandle>(null);
  const top = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<Id<'messages'> | null>(null);
  // Messages chosen to delete together (KOB-148), in the channel they were chosen in.
  const [pick, setPick] = useState<{ channelId: Id<'channels'>; ids: Set<Id<'messages'>> } | null>(null);
  const picking = pick?.channelId === channelId ? pick.ids : null;
  // Which messages the delete dialog is about, fixed when Delete is pressed, as the one-message dialog's is.
  const [confirming, setConfirming] = useState<{ ids: Id<'messages'>[]; open: boolean } | null>(null);
  const removeMany = useMutation(api.messages.removeMany);
  const w = useWorkspace();
  const isMobile = useIsMobile();
  const feedRef = useRef<HTMLDivElement>(null);
  const onFeedScroll = useFeedScroll(feedRef, results[0]?.message._id, results.length, editing !== null);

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

  const openThread = (id: Id<'messages'> | null) => {
    const next = new URLSearchParams(params);
    if (id) next.set('m', id);
    else next.delete('m');
    setParams(next, { replace: true });
  };

  const mineLast = results.find((r) => r.message.authorId === w.me._id);
  const canPost = info?.canPost ?? false;
  const togglePick = (id: Id<'messages'>) =>
    setPick((p) => {
      if (!p) return p;
      const ids = new Set(p.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...p, ids };
    });
  const deleteMany = async () => {
    if (!confirming?.ids.length) return;
    const r = await removeMany({ workspaceId: w.workspace._id, ids: confirming.ids });
    const reasons = [...new Set(r.skipped.map((x) => x.reason))].join(', ');
    toast.success(`Deleted ${r.deleted} ${r.deleted === 1 ? 'message' : 'messages'}${r.skipped.length ? `; ${r.skipped.length} skipped (${reasons})` : ''}`);
    setPick(null);
  };

  const feed = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={feedRef} onScroll={onFeedScroll} className="feed-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain px-2 py-3 sm:px-4" role="log" aria-label={`Messages in #${info?.channel.name ?? ''}`} aria-live="polite">
        <div className="mt-auto flex min-w-0 shrink-0 flex-col">
        <div ref={top} className="text-muted-foreground">
          {status === 'LoadingMore' || status === 'LoadingFirstPage' ? (
            <p className="py-2 text-center text-xs">Loading…</p>
          ) : status === 'Exhausted' && results.length > 0 ? (
            <div className="px-2 pt-8 pb-4">
              <span className="flex size-11 items-center justify-center rounded-2xl bg-muted text-muted-foreground" aria-hidden>
                <Hash className="size-5" />
              </span>
              <p className="mt-3 font-display text-xl font-bold tracking-[-0.03em] text-foreground">#{info?.channel.name}</p>
              <p className="mt-1 text-base">{info?.channel.topic ? `${info.channel.topic}. ` : ''}This is the start of the channel.</p>
            </div>
          ) : null}
        </div>
          {[...results].reverse().map((r, i) => {
            const older = results[results.length - i];
            const grouped =
              !!older && older.message.authorId === r.message.authorId && at(r.message) - at(older.message) < 5 * 60_000 && r.message.kind === older.message.kind;
            const newDay = !older || !isSameDay(at(older.message), at(r.message));
            return (
              <div key={r.message._id}>
                {newDay && <DayDivider t={at(r.message)} />}
                <Message
                  item={r}
                  grouped={grouped && !newDay}
                  canWrite={canPost}
                  projectId={info?.channel.projectId}
                  editing={editing === r.message._id}
                  onEdit={() => setEditing(r.message._id)}
                  onDoneEditing={() => setEditing(null)}
                  onThread={() => openThread(r.message._id)}
                  active={threadId === r.message._id}
                  picking={!!picking}
                  picked={!!picking?.has(r.message._id)}
                  onPick={() => togglePick(r.message._id)}
                  onSelect={() => setPick({ channelId, ids: new Set([r.message._id]) })}
                />
              </div>
            );
          })}
        {status === 'Exhausted' && results.length === 0 && (
          <div className="mx-auto max-w-sm px-4 py-16 text-center">
            <span className="mx-auto flex size-11 items-center justify-center rounded-2xl bg-muted text-muted-foreground" aria-hidden>
              <Hash className="size-5" />
            </span>
            <p className="mt-3 font-display text-lg font-bold tracking-[-0.02em]">#{info?.channel.name} is quiet</p>
            <p className="mt-1 text-base text-muted-foreground">Say hello, or @mention an agent to hand it something.</p>
          </div>
        )}
        </div>
      </div>
      <div className={cn('chat-composer relative shrink-0 px-2 pb-3 sm:px-4', editing && 'phone-editing')}>
        {/* Out of sight, not removed, while choosing: a half-written message stays, and the feed does not move. */}
        <div className={picking ? 'invisible' : undefined}>
        <Composer
          ref={composer}
          projectId={info?.channel.projectId}
          placeholder={`Message #${info?.channel.name ?? ''}`}
          disabled={!canPost}
          onArrowUpEmpty={() => canPost && mineLast && setEditing(mineLast.message._id)}
          attach={{ channelId }}
          onSend={async (body, { needsReply, files }) => {
            try {
              const sent = await send(withFiles({ channelId, body, needsReply }, files));
              report(sent.id, sent);
            } catch (e) {
              toast.error(errorText(e));
              throw e;
            }
          }}
        />
        </div>
        {picking && (
          <SelectionBar count={picking.size} label="Selected messages" onClear={stopPicking}>
            <Button size="sm" variant="ghost" className="text-destructive" disabled={!picking.size} aria-haspopup="dialog" onClick={() => setConfirming({ ids: [...picking], open: true })}>
              <Trash2 />
              Delete
            </Button>
          </SelectionBar>
        )}
      </div>
      <ConfirmDialog
        open={!!confirming?.open}
        onOpenChange={(open) => !open && setConfirming((c) => c && { ...c, open: false })}
        title={confirming?.ids.length === 1 ? 'Delete 1 message?' : `Delete ${confirming?.ids.length ?? 0} messages?`}
        description="They go for everyone, and this can’t be undone. A message with replies keeps its thread, marked as deleted."
        confirmLabel="Delete"
        destructive
        onConfirm={deleteMany}
      />
    </div>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {feed}
      {threadId &&
        (isMobile ? (
          <Sheet open onOpenChange={(o) => !o && openThread(null)}>
            <SheetContent side="right" showCloseButton={false} className="thread-sheet flex w-full flex-col p-0 sm:max-w-md">
              <SheetHeader className="shrink-0 gap-0 border-b p-0">
                <div className="flex h-[52px] items-center gap-0.5 px-1">
                  <Button variant="ghost" size="icon" className="size-11 rounded-full" data-sheet-dismiss aria-label="Back to channel" onClick={() => openThread(null)}><ArrowLeft /></Button>
                  <SheetTitle className="text-md font-semibold tracking-tight">Thread</SheetTitle>
                </div>
              </SheetHeader>
              <PanelBoundary label="thread"><Thread key={threadId} rootId={threadId} canPost={canPost} projectId={info?.channel.projectId} /></PanelBoundary>
            </SheetContent>
          </Sheet>
        ) : (
          <aside className="flex w-[380px] shrink-0 flex-col border-l" aria-label="Thread">
            <div className="flex h-11 items-center justify-between border-b px-3">
              <h2 className="text-base font-medium">Thread</h2>
              <Button variant="ghost" size="icon-sm" aria-label="Close thread" onClick={() => openThread(null)}>
                <X />
              </Button>
            </div>
            <PanelBoundary label="thread"><Thread key={threadId} rootId={threadId} canPost={canPost} projectId={info?.channel.projectId} /></PanelBoundary>
          </aside>
        ))}
    </div>
  );
}

function DayDivider({ t }: { t: number }) {
  const label = isToday(t) ? 'Today' : isYesterday(t) ? 'Yesterday' : format(t, 'EEEE d MMMM');
  return (
    <div className="my-3 flex items-center gap-3 px-2 text-xs font-medium text-muted-foreground" role="separator" aria-label={label}>
      <span className="h-px flex-1 bg-border" />
      {label}
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

/** How many replies a thread shows at first, and how many more each "load earlier" adds. */
const REPLY_PAGE = 200;

function Thread({ rootId, canPost, projectId }: { rootId: Id<'messages'>; canPost: boolean; projectId?: string }) {
  const [shown, setShown] = useState(REPLY_PAGE);
  const t = useQuery(api.messages.thread, { rootId, limit: shown });
  const send = useSend();
  const report = useReport();
  const [editing, setEditing] = useState<Id<'messages'> | null>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const onFeedScroll = useFeedScroll(feedRef, t?.replies.slice(-1)[0]?.message._id, t?.replies.length ?? 0, editing !== null);
  if (t === undefined) return <p className="p-4 text-base text-muted-foreground">Loading…</p>;
  if (t === null) return <p className="p-4 text-base text-muted-foreground">This thread is gone.</p>;
  const total = t.root.message.replyCount ?? t.replies.length;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={feedRef} onScroll={onFeedScroll} className="feed-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain py-2 max-md:px-2"><div>
        <Message item={t.root} grouped={false} inThread canWrite={canPost} projectId={projectId} editing={editing === t.root.message._id} onEdit={() => setEditing(t.root.message._id)} onDoneEditing={() => setEditing(null)} />
        <div className="mx-4 my-2 flex items-center gap-2 text-xs text-muted-foreground">
          {total} {total === 1 ? 'reply' : 'replies'}
          <span className="h-px flex-1 bg-border" />
        </div>
        {t.hasEarlier && (
          <div className="mx-4 mb-2 flex justify-center">
            <Button variant="ghost" size="sm" onClick={() => setShown((n) => n + REPLY_PAGE)}>Load earlier replies</Button>
          </div>
        )}
        {t.replies.map((r, i) => (
          <Message
            key={r.message._id}
            item={r}
            inThread
            canWrite={canPost}
            projectId={projectId}
            grouped={i > 0 && t.replies[i - 1].message.authorId === r.message.authorId}
            editing={editing === r.message._id}
            onEdit={() => setEditing(r.message._id)}
            onDoneEditing={() => setEditing(null)}
          />
        ))}
        </div>
      </div>
      <div className={cn('chat-composer shrink-0 p-2', editing && 'phone-editing')}>
        <Composer
          compact
          allowQuestion={false}
          projectId={projectId}
          placeholder="Reply in thread"
          disabled={!canPost}
          attach={{ channelId: t.root.message.channelId }}
          onSend={async (body, { files }) => {
            try {
              const sent = await send(withFiles({ channelId: t.root.message.channelId, body, parentId: rootId }, files));
              report(sent.id, sent);
            } catch (e) {
              toast.error(errorText(e));
              throw e;
            }
          }}
        />
      </div>
    </div>
  );
}

/** Result, status and "needs a reply" markers. */
function MessageTags({ m, className }: { m: Item['message']; className?: string }) {
  if (m.kind !== 'result' && m.kind !== 'status' && !m.needsReply) return null;
  return (
    <div className={cn('message-tags flex items-center gap-1.5', className)}>
      {m.kind === 'result' && (
        <Badge tone="done" dot={false} className="gap-1">
          <CheckCircle2 aria-hidden /> Result
        </Badge>
      )}
      {m.kind === 'status' && <Badge>Status</Badge>}
      {m.needsReply && (
        <Badge
          tone={m.resolved || m.noOneAsked ? 'neutral' : 'progress'}
          dot={false}
          className="gap-1"
          title={m.noOneAsked && !m.resolved ? 'It mentioned no one who could hear it. Edit it to mention someone with @.' : undefined}
        >
          {m.resolved ? <CheckCircle2 aria-hidden /> : <CircleHelp aria-hidden />} {m.resolved ? 'Answered' : m.noOneAsked ? 'No one asked' : 'Needs a reply'}
        </Badge>
      )}
    </div>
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
  const editor = useRef<HTMLDivElement>(null);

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
        const box = el.getBoundingClientRect(), viewport = feed.getBoundingClientRect();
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

  /** The phone's "…" menu. It stays one 44px target; the glyph is smaller than the box. */
  const touchMenu = (className: string) => (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button className={cn('size-11 shrink-0 rounded-full text-muted-foreground md:hidden', className)} variant="ghost" size="icon" aria-label={rowAction('More actions', subject)} />}><MoreHorizontal /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {!inThread && onThread && <DropdownMenuItem onClick={onThread}><MessageSquareReply />Reply in thread</DropdownMenuItem>}
        {m.needsReply && canWrite && <DropdownMenuItem onClick={() => void act(resolve({ id: m._id, resolved: !m.resolved }))}><CheckCircle2 />{m.resolved ? 'Reopen question' : 'Mark answered'}</DropdownMenuItem>}
        {canEdit && <DropdownMenuItem onClick={onEdit}><Pencil />Edit</DropdownMenuItem>}
        {canDelete && onSelect && <DropdownMenuItem onClick={onSelect}><ListChecks />Select</DropdownMenuItem>}
        {canDelete && <DropdownMenuItem variant="destructive" onClick={askDelete}><Trash2 />Delete</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <>
    <article
      tabIndex={0}
      className={cn(
        'chat-message group relative flex min-w-0 gap-3 rounded-lg px-2.5 transition-colors hover:bg-muted/45 focus-visible:outline-2 focus-visible:outline-ring',
        grouped ? 'is-grouped py-0.5' : 'mt-2.5 py-1.5',
        active && 'bg-primary/[0.06]',
      )}
      aria-label={`${author.name} at ${time}`}
      onClick={picking && canDelete ? onPick : undefined}
    >
      {picking && (
        <div className="flex w-5 shrink-0 justify-center pt-2">
          {canDelete && <Checkbox checked={picked} onCheckedChange={() => onPick?.()} onClick={(e) => e.stopPropagation()} aria-label={rowAction('Select', subject)} />}
        </div>
      )}
      <div className="w-8 shrink-0 pt-0.5">
        {grouped ? (
          <time className="hidden text-2xs leading-6 text-muted-foreground group-hover:block" dateTime={new Date(at(m)).toISOString()}>
            {time}
          </time>
        ) : (
          <Avatar name={author.name} url={author.avatarUrl} agent={author.kind === 'agent'} size={32} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <div className="message-heading flex min-w-0 items-center gap-x-2">
            <b className="min-w-0 truncate text-sm font-semibold tracking-tight max-md:text-base">{author.name}</b>
            {author.kind === 'agent' && <Badge variant="outline">agent</Badge>}
            <time className="shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={new Date(at(m)).toISOString()} title={format(at(m), 'PPpp')}>
              {time}
            </time>
            <MessageTags m={m} className="max-md:hidden" />
            {!picking && touchMenu('message-touch-actions -my-2.5 -mr-2.5 ml-auto')}
          </div>
        )}
        <MessageTags m={m} className="mt-0.5 flex-wrap md:hidden" />
        {grouped && <MessageTags m={m} className="max-md:hidden" />}
        {grouped && <span aria-hidden className="float-right h-8 w-9 md:hidden" />}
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
                  report(m._id, await edit({ id: m._id, body }));
                } catch (e) {
                  toast.error(errorText(e));
                  throw e;
                }
                onDoneEditing();
              }}
            />
          </div>
        ) : (
          <Markdown body={m.body} names={names} className="text-base text-foreground/90" />
        )}
        {!editing && (
          <AttachedFiles
            files={filesOf(m)}
            onRemove={canDelete ? (f) => removeFile({ messageId: m._id, storageId: f.storageId }) : undefined}
          />
        )}
        {m.editedAt && !editing && <span className="text-xs text-muted-foreground">(edited)</span>}
        {!inThread && !!m.replyCount && (
          <button type="button" aria-haspopup="dialog" onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); onThread?.(); }} aria-label={rowAction(`${m.replyCount} ${m.replyCount === 1 ? 'reply' : 'replies'}${m.lastReplyAt ? ` · last ${formatDistanceToNowStrict(m.lastReplyAt, { addSuffix: true })}` : ''}`, subject)} className="group/replies mt-0.5 -ml-1 flex min-w-0 max-w-full items-center rounded-lg px-1 py-0 text-xs font-medium text-primary max-md:min-h-11 md:mt-1.5 md:ml-0 md:p-0">
            <span className="flex min-w-0 items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 transition-colors group-hover/replies:bg-muted/60 md:rounded-md md:px-2">
              <MessageSquareReply className="size-3.5 shrink-0" aria-hidden />
              <span className="shrink-0">{m.replyCount} {m.replyCount === 1 ? 'reply' : 'replies'}</span>
              {m.lastReplyAt && <span className="truncate font-normal text-muted-foreground">· last {formatDistanceToNowStrict(m.lastReplyAt, { addSuffix: true })}</span>}
            </span>
          </button>
        )}
      </div>

      {grouped && !editing && !picking && touchMenu('message-touch-actions absolute -top-1 -right-1.5 z-[1]')}

      {/* Shown on hover or focus, and while its menu is open: the menu is placed against "More actions", so a
          hidden bar would send it to the window's corner once the pointer moves onto the menu. */}
      {!editing && !picking && (
        <div className="message-hover-actions absolute top-0 right-2 hidden -translate-y-1/2 items-center rounded-lg bg-popover p-0.5 shadow-float group-focus-within:flex group-hover:flex has-data-popup-open:flex">
          {!inThread && onThread && (
            <Button variant="ghost" size="icon-sm" aria-label={rowAction('Reply in thread', subject)} title="Reply in thread" aria-haspopup="dialog" onClick={onThread}>
              <MessageSquareReply />
            </Button>
          )}
          {m.needsReply && canWrite && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={rowAction(m.resolved ? 'Reopen question' : 'Mark answered', subject)}
              title={m.resolved ? 'Reopen question' : 'Mark answered'}
              onClick={() => void act(resolve({ id: m._id, resolved: !m.resolved }))}
            >
              <CheckCircle2 />
            </Button>
          )}
          {(canEdit || canDelete) && (
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={rowAction('More actions', subject)} />}>
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canEdit && (
                  <DropdownMenuItem onClick={onEdit}>
                    <Pencil /> Edit
                  </DropdownMenuItem>
                )}
                {canDelete && onSelect && (
                  <DropdownMenuItem onClick={onSelect}>
                    <ListChecks /> Select
                  </DropdownMenuItem>
                )}
                {canDelete && (
                  <DropdownMenuItem variant="destructive" onClick={askDelete}>
                    <Trash2 /> Delete
                  </DropdownMenuItem>
                )}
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
          {deleting?.line && <span className="mb-2 block rounded-md bg-muted px-2.5 py-1.5 break-words text-foreground">“{deleting.line}”</span>}
          {m.replyCount
            ? 'Its replies stay. The message itself is replaced with a note that it was deleted, for everyone.'
            : 'It goes for everyone, and this can’t be undone.'}
        </>
      }
      confirmLabel="Delete"
      destructive
      onConfirm={() => deleting && remove({ id: deleting.id })}
    />
    </>
  );
}
