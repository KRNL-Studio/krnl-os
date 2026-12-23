import { memo, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useMutation } from 'convex/react';
import { CheckCircle2, CircleDot, CircleHelp, ListChecks, MessageSquareReply, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { Id } from '../../shared/api';
import { WaitingRequests, type Request } from '@/agents/RunRequests';
import { AttachedFiles } from '@/attachments/AttachUI';
import { removeFromMessage } from '@/attachments/files';
import { useRemoveFiles } from '@/attachments/useRemoveFiles';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { MenuItems, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { aiNameOn } from '@/lib/aiName';
import { clock, stamp } from '@/lib/dates';
import { errorText } from '@/lib/errors';
import { rowAction } from '@/lib/labels';
import { useMinute } from '@/lib/useMinute';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { Composer } from './Composer';
import { Face } from './Face';
import { at, filesOf, lineOf, repliedAgo, senderOf, unaskedLabel, type Item } from './feedItems';
import { Markdown } from './Markdown';
import { decodeMentions } from './mentionText';
import { useEditMessage, useRemoveMessage, useResolveMessage } from './optimistic';
import { isSending, knownId, serverId } from './sending';
import { useReport, WAITING_TO_SEND, whenSent } from './send';
import { doing, type Run } from './useWorking';
import { Doing } from './WorkingLine';

/** What a message can ask of the feed it is in. The same functions on every render, so a message draws again only when it changes. */
export type MessageAsks = {
  edit: (key: string | null) => void;
  /** Tick or untick it, while messages are being chosen. */
  pick: (key: string) => void;
  /** Start choosing, with this one chosen. Not offered in a thread. */
  select?: (key: string) => void;
  /** Open its thread. Not offered in one. */
  thread?: (id: Id<'messages'>) => void;
};

type Props = {
  id: string;
  item: Item;
  asks: MessageAsks;
  /** The member can comment here: only then may they edit, delete or resolve (the server checks the same). */
  canWrite: boolean;
  /** It goes on from the message above, so it does not say who again. */
  joins: boolean;
  /** The channel's project, whose agents access decides whether a mention in an edit starts a run. */
  projectId?: string;
  editing: boolean;
  /** Its tools are there: a pointer is on it, or the keyboard is. A feed holds many messages, and only those two need them. */
  tools: boolean;
  /** Its thread is open. */
  active: boolean;
  /** Choosing messages to delete together (KOB-148): a box on each one this member may delete. */
  picking: boolean;
  picked: boolean;
  waiting?: Request[];
  /** AIs at work on it. */
  runs?: Run[];
};

export const Message = memo(function Message({ id, item, asks, canWrite, joins, projectId, editing, tools, active, picking, picked, waiting, runs }: Props) {
  const w = useWorkspace();
  const self = useRef<HTMLElement>(null);
  const { message: m, author, names } = item;
  // A deleted root stays for its replies, but there is nothing left in it to change.
  const gone = m.deletedAt !== undefined;
  const canDelete = canWrite && (m.authorId === w.me._id || isAdmin(w)) && !gone;
  const { ai, name, via, whole } = senderOf(item, w.me._id);
  const files = filesOf(m);
  const time = clock(at(m));
  // Which message a button is for: who wrote it and how it starts. Messages in a run share an author and a minute.
  const line = lineOf(item);
  const subject = line ? `${whole}: ${line}` : `${whole} at ${time}`;
  const when = (
    <time dateTime={new Date(at(m)).toISOString()} title={stamp(at(m))}>
      {time}
    </time>
  );
  return (
    <article
      ref={self}
      tabIndex={0}
      data-message
      data-joins={joins || undefined}
      data-active={active || picked || undefined}
      data-sending={isSending(m._id) || undefined}
      className="msg"
      aria-label={`${whole} at ${time}`}
      onClick={
        picking && canDelete
          ? () => asks.pick(id)
          : (e) => {
              if (!(e.target as Element).closest('a, button, input, textarea, [contenteditable]')) e.currentTarget.focus({ preventScroll: true });
            }
      }
    >
      {picking && canDelete ? (
        <span className="msg-pick">
          <Checkbox checked={picked} onCheckedChange={() => asks.pick(id)} onClick={(e) => e.stopPropagation()} aria-label={rowAction('Select', subject)} />
        </span>
      ) : joins ? (
        when
      ) : (
        <Face name={author.name} url={author.avatarUrl} ai={ai} />
      )}
      <div className="msg-body">
        {!joins && (
          <h3>
            <b title={ai ? aiNameOn(m.mcpClient ?? author.name) : undefined}>{name}</b>
            {via && <span>{via}</span>}
            {when}
          </h3>
        )}
        <Marks m={m} />
        {editing ? (
          <Editor item={item} projectId={projectId} onDone={() => asks.edit(null)} />
        ) : (
          <>
            {/* A message that is only files has no text line: its files sit under the name. */}
            {(m.body.trim() || !files.length) && <Markdown body={m.body} names={names} className={gone ? 'text-muted-foreground' : undefined} />}
            <AttachedFiles files={files} />
            {m.editedAt && <small>(edited)</small>}
          </>
        )}
        {!!waiting?.length && <WaitingRequests requests={waiting} />}
        {asks.thread && runs?.map((r) => <Working key={r.run._id} run={r} subject={subject} onOpen={() => asks.thread!(m._id)} />)}
        {asks.thread && !!m.replyCount && <Replies count={m.replyCount} last={m.lastReplyAt} subject={subject} onOpen={() => asks.thread!(m._id)} />}
      </div>
      {tools && !editing && !picking && (
        <Tools id={id} item={item} asks={asks} line={line} subject={subject} canWrite={canWrite} canDelete={canDelete} held={!!waiting?.length} self={self} />
      )}
    </article>
  );
});

/** What a message is besides words: a result, a status, or a question and whether it is answered. */
function Marks({ m }: { m: Item['message'] }) {
  if (m.kind !== 'result' && m.kind !== 'status' && !m.needsReply) return null;
  const unasked = m.noOneAsked && !m.resolved;
  return (
    <p className="msg-marks">
      {m.kind === 'result' && (
        <span>
          <CheckCircle2 aria-hidden /> Result
        </span>
      )}
      {m.kind === 'status' && (
        <span>
          <CircleDot aria-hidden /> Status
        </span>
      )}
      {m.needsReply && (
        <Hint label={unasked ? 'It reached no one. Edit it to mention someone with @ who can see this channel.' : null}>
          <span data-open={(!m.resolved && !m.noOneAsked) || undefined}>
            {m.resolved ? <CheckCircle2 aria-hidden /> : <CircleHelp aria-hidden />}
            {m.resolved ? 'Answered' : unasked ? unaskedLabel(m.body) : 'Needs a reply'}
          </span>
        </Hint>
      )}
    </p>
  );
}

/** An AI at work on what the message asked. It opens the thread, where the answer comes. */
function Working({ run: r, subject, onOpen }: { run: Run; subject: string; onOpen: () => void }) {
  const { run } = r;
  const { said, why } = doing(r, useMinute() - run._creationTime);
  const since = run.status === 'running' ? `since ${clock(run.startedAt ?? run._creationTime)}` : (why ?? `asked at ${clock(run._creationTime)}`);
  return (
    <Button variant="ghost" className="msg-card" aria-label={rowAction(`${said}, ${since}`, subject)} onClick={onOpen}>
      <Doing r={r} />
    </Button>
  );
}

/** "2 replies, last just now" under a message: opens its thread. Its own component, so only these lines follow the minute clock. */
function Replies({ count, last, subject, onOpen }: { count: number; last?: number; subject: string; onOpen: () => void }) {
  const now = useMinute();
  const replies = `${count} ${count === 1 ? 'reply' : 'replies'}`;
  const latest = last ? `last reply ${repliedAgo(last, now)}` : '';
  return (
    <Button
      variant="ghost"
      className="msg-card"
      data-replies
      aria-haspopup="dialog"
      aria-label={rowAction(latest ? `${replies}, ${latest}` : replies, subject)}
      onClick={(e) => {
        e.currentTarget.focus({ preventScroll: true });
        onOpen();
      }}
    >
      <MessageSquareReply aria-hidden />
      <span>
        {replies} {last && <small>{repliedAgo(last, now)}</small>}
      </span>
    </Button>
  );
}

/** What can be done to a message, over its top right corner, and the questions that come of it. */
function Tools({ id, item, asks, line, subject, canWrite, canDelete, held, self }: {
  id: string;
  item: Item;
  asks: MessageAsks;
  line: string;
  subject: string;
  canWrite: boolean;
  canDelete: boolean;
  /** A run it asked for waits on someone, so its words stay as they were asked. */
  held: boolean;
  /** Where focus goes when a question about the message closes. The "⋯" that asked is hidden by then, so it could not take it. */
  self: RefObject<HTMLElement | null>;
}) {
  const w = useWorkspace();
  const { message: m } = item;
  const resolve = useResolveMessage();
  const remove = useRemoveMessage();
  const removeFile = useMutation(removeFromMessage);
  // The message the delete dialog is about, fixed when Delete is chosen: the dialog names it and
  // deletes it by id, whatever the list does while the dialog is open.
  const [deleting, setDeleting] = useState<{ id: Id<'messages'>; line: string; open: boolean } | null>(null);
  // The delete question waits, and can still be cancelled, while the message is still on its way.
  const [waiting, setWaiting] = useState(false);
  const confirmDelete = async (signal: AbortSignal) => {
    if (!deleting) return;
    let sent = knownId(deleting.id);
    if (!sent) {
      setWaiting(true);
      // A send that fails has its own toast, and its row goes with the question.
      sent = await serverId(deleting.id).catch(() => null);
      setWaiting(false);
    }
    if (sent && !signal.aborted) await remove({ id: sent });
  };
  // A sent message's files are taken off from its menu, never from the file itself.
  const files = useRemoveFiles(filesOf(m), canDelete ? (f) => removeFile({ messageId: m._id, storageId: f.storageId }) : undefined, undefined, self);
  const canEdit = canWrite && m.authorId === w.me._id && m.deletedAt === undefined && !held && m.kind !== 'system';
  const answer = m.resolved ? 'Reopen question' : 'Mark answered';
  /** Mark answered or reopen, once the message has its id on the server. */
  const toggleAnswered = () =>
    void whenSent(m._id, (sent) => resolve({ id: sent, resolved: !m.resolved })).catch((e) => toast.error(errorText(e)));
  const select = asks.select;
  const more: MenuItemSpec[] = [
    ...(canEdit ? [{ id: 'edit', label: 'Edit', icon: Pencil, onSelect: () => asks.edit(id) }] : []),
    ...(canDelete && select ? [{ id: 'select', label: 'Select', icon: ListChecks, onSelect: () => select(id) }] : []),
    ...(canDelete ? files.items : []),
    ...(canDelete ? [{ id: 'delete', label: 'Delete', icon: Trash2, danger: true, onSelect: () => setDeleting({ id: m._id, line, open: true }) }] : []),
  ];
  const answers = m.needsReply && canWrite;
  if (!asks.thread && !answers && !more.length) return null;
  return (
    <>
      <div className="msg-tools">
        {asks.thread && (
          <Hint label="Reply in thread">
            <Button variant="ghost" size="icon-sm" aria-label={rowAction('Reply in thread', subject)} aria-haspopup="dialog" onClick={() => asks.thread!(m._id)}>
              <MessageSquareReply />
            </Button>
          </Hint>
        )}
        {answers && (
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
        waiting={waiting ? WAITING_TO_SEND : undefined}
        finalFocus={self}
        onConfirm={confirmDelete}
      />
      {files.dialog}
    </>
  );
}

/** The message's words in a box, in its place. It stays in sight while it grows and while a phone's keyboard comes up. */
function Editor({ item: { message: m, names }, projectId, onDone }: { item: Item; projectId?: string; onDone: () => void }) {
  const edit = useEditMessage();
  const report = useReport();
  const box = useRef<HTMLDivElement>(null);
  const [initial] = useState(() => decodeMentions(m.body, names));
  useLayoutEffect(() => {
    const el = box.current;
    const feed = el?.closest<HTMLElement>('.feed');
    if (!el || !feed) return;
    const field = el.querySelector('textarea');
    field?.focus({ preventScroll: true });
    // A box given its words starts with the caret before them. People go on from the end.
    field?.setSelectionRange(field.value.length, field.value.length);
    let frame = 0;
    const reveal = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const at = el.getBoundingClientRect();
        const view = feed.getBoundingClientRect();
        if (at.bottom > view.bottom - 8) feed.scrollTop += at.bottom - view.bottom + 8;
        else if (at.top < view.top + 8) feed.scrollTop -= view.top - at.top + 8;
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
  }, []);
  return (
    <div ref={box} className="msg-editor">
      <Composer
        compact
        allowQuestion={false}
        projectId={projectId}
        placeholder="Edit message"
        initial={initial}
        onCancel={onDone}
        onSend={async (body) => {
          await whenSent(m._id, async (sent) => report(sent, await edit({ id: sent, body })));
          onDone();
        }}
      />
    </div>
  );
}
