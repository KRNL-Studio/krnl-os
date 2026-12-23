import { useMemo, useState, type ReactNode, type Ref } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { AttachedFiles } from '@/attachments/AttachUI';
import { issueFiles, type AttachedFile, type FileArg } from '@/attachments/files';
import { useAttachLimits } from '@/attachments/useUploads';
import { Composer, type ComposerHandle } from '@/chat/Composer';
import { chatDraftKey } from '@/chat/drafts';
import { sentIn } from '@/chat/feedItems';
import { Markdown } from '@/chat/Markdown';
import { useMentionables } from '@/chat/mentionables';
import { decodeMentions } from '@/chat/mentionText';
import { useReport, useSend, type SendTo } from '@/chat/send';
import { useRunConfirm } from '@/chat/useRunConfirm';
import { aiSpoke, plainReply, useThreadAnswers } from '@/chat/useThreadAnswers';
import { Skeleton } from '@/components/ui/skeleton';
import { useComment } from '@/issues/optimistic';
import { aiName } from '@/lib/aiName';
import { cameIn } from '@/lib/dates';
import { errorText } from '@/lib/errors';
import { around, logOf, threadOf } from '@/lib/opens';
import { signedBy } from '@/lib/signed';
import { useMinute } from '@/lib/useMinute';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { useAway } from '@/spaces/context';
import type { Item } from './actions';
import { Answers } from './Answers';
import { OwnWords, useUnsent } from './OwnWords';
import { yesNo } from './words';

/*
 * A message in the Inbox with what stands around it: all it says, what came just before, what was said since, and the box
 * to answer in. A chat message, a comment on an issue and a comment on a board each know where to look for that.
 */

type Names = Record<string, string>;
type Line = { key: string; name: string; agent?: boolean; url?: string; at: number; body: string; names: Names; files?: AttachedFile[] };

type Reply = {
  send: (body: string, files?: FileArg[], sendId?: string, to?: SendTo) => Promise<unknown>;
  box: Partial<Parameters<typeof Composer>[0]>;
};

export type StoryProps = {
  item: Item;
  /** What the notice itself carries: the start of the message, or all of a short one. */
  text: string;
  /** What is left of a message once its headline is said. */
  rest: (text: string) => string;
  /** Who a reply goes to, by first name. */
  to: string;
  /** It waits for an answer, so an answer is the end of it. */
  asked: boolean;
  /** An answer is on its way. */
  onAnswer: (sending: Promise<unknown>) => void;
  /** The answer keys do nothing for a moment after a sheet has come by itself. */
  hold: boolean;
  box: Ref<ComposerHandle>;
  /** What else came with it, given what is on screen already. */
  also: (told: readonly string[]) => ReactNode;
};

export function Story(p: StoryProps) {
  const { n, threadId } = p.item;
  if (n.messageId && threadId) return <ChatStory {...p} messageId={n.messageId} rootId={threadId} />;
  if (n.issueId) return <IssueStory {...p} issueId={n.issueId} />;
  if (n.boardId && n.boardCommentId) return <BoardStory {...p} boardId={n.boardId} commentId={n.boardCommentId} />;
  return <Told {...p} />;
}

function ChatStory({ messageId, rootId, ...p }: StoryProps & { messageId: Id<'messages'>; rootId: Id<'messages'> }) {
  const w = useWorkspace();
  const client = useConvex();
  const send = useSend();
  const report = useReport();
  const thread = useQuery(api.messages.thread, threadOf(rootId));
  const channelId = p.item.n.channelId ?? thread?.root.message.channelId;
  // The first message of a thread has nothing before it in the thread, so what came before it is in the channel.
  const first = rootId === messageId;
  // Another space's server hands over the thread that is in the Inbox, and not the channel around it.
  const away = useAway();
  const beside = first && !away;
  const channel = useQuery(api.messages.list, beside && channelId ? around(channelId) : 'skip');
  const info = useQuery(api.messages.channel, channelId ? { channelId } : 'skip');
  const line = ({ message: m, author, names }: NonNullable<typeof thread>['root']): Line => ({
    key: m._id,
    name: signedBy(m, author.name),
    agent: author.kind === 'agent' || !!m.mcpClient,
    url: author.avatarUrl,
    at: m._creationTime,
    body: m.body,
    names,
    files: m.files,
  });
  const all = thread ? [thread.root, ...thread.replies] : [];
  const answers = useThreadAnswers(rootId, !away && aiSpoke(all));
  const at = all.findIndex((x) => x.message._id === messageId);
  const older = first ? (channel?.page.slice(channel.page.findIndex((x) => x.message._id === messageId) + 1) ?? []) : all.slice(0, Math.max(at, 0)).reverse();
  const seen = beside && channel && !channel.page.some((x) => x.message._id === messageId) ? [] : older;
  const before = seen.find((x) => x.message.kind !== 'system' && x.message.deletedAt === undefined);
  const mine = useMemo(() => (thread ? sentIn([thread.root, ...thread.replies].map((x) => x.message), w.me._id) : undefined), [thread, w.me._id]);
  return (
    <Told
      {...p}
      loading={thread === undefined || (beside && !!channelId && channel === undefined)}
      full={at < 0 ? undefined : line(all[at])}
      before={before && line(before)}
      since={at < 0 ? [] : all.slice(at + 1).filter((x) => x.message.deletedAt === undefined).map(line)}
      reply={
        channelId && info?.canPost !== false
          ? {
              send: async (body, files, sendId, to) => {
                const done = await send({ channelId, body, parentId: rootId, sendId, files }, to);
                report(done.id, done, body);
              },
              box: {
                pending: !info,
                projectId: info?.channel.projectId,
                attach: { channelId },
                draft: chatDraftKey(client.homeId, w.me._id, channelId, rootId),
                feed: mine,
                answers,
              },
            }
          : undefined
      }
    />
  );
}

function IssueStory({ issueId, ...p }: StoryProps & { issueId: Id<'issues'> }) {
  const w = useWorkspace();
  const client = useConvex();
  const comment = useComment();
  const issue = useQuery(api.issues.get, { issueId });
  const files = useQuery(issueFiles, useAttachLimits() ? { issueId } : 'skip');
  const log = useQuery(api.issues.activity, logOf(issueId));
  const comments = (log?.page ?? []).filter((x) => x.entry.kind === 'comment');
  // A notice does not say which comment it is about. It is written with the comment, so it is the last one before it.
  const at = comments.findIndex((x) => x.entry._creationTime <= p.item.n._creationTime + 1000 && x.author?.name === p.item.actor?.name);
  const line = ({ entry, author, names }: (typeof comments)[number]): Line => ({
    key: entry._id,
    name: signedBy(entry, author?.name ?? 'Someone'),
    agent: author?.kind === 'agent' || !!entry.mcpClient,
    url: author?.avatarUrl,
    at: entry._creationTime,
    body: entry.body,
    names,
    files: files?.filter((f) => f.activityId === entry._id),
  });
  return (
    <Told
      {...p}
      loading={log === undefined}
      full={at < 0 ? undefined : line(comments[at])}
      before={at < 0 || !comments[at + 1] ? undefined : line(comments[at + 1])}
      since={at < 0 ? [] : comments.slice(0, at).reverse().map(line)}
      reply={
        issue?.canComment === false || issue === null
          ? undefined
          : {
              send: (body, files) => comment({ issueId, body, files }),
              box: {
                pending: !issue,
                projectId: issue?.issue.projectId,
                attach: { issueId },
                draft: chatDraftKey(client.homeId, w.me._id, issueId),
              },
            }
      }
    />
  );
}

function BoardStory({ boardId, commentId, ...p }: StoryProps & { boardId: Id<'boards'>; commentId: string }) {
  const reply = useMutation(api.boardComments.reply);
  const board = useQuery(api.boardComments.list, { boardId });
  const people = useMentionables();
  const names = useMemo(() => Object.fromEntries(people.map((x) => [x.id, x.name])), [people]);
  const thread = board?.threads.find((t) => t.comments.some((c) => c._id === commentId));
  const at = thread?.comments.findIndex((c) => c._id === commentId) ?? -1;
  const line = (c: NonNullable<typeof thread>['comments'][number]): Line => ({
    key: c._id,
    name: aiName(c.author),
    agent: people.some((x) => x.name === c.author && x.kind === 'agent'),
    at: c.at,
    body: c.body,
    names,
  });
  return (
    <Told
      {...p}
      loading={board === undefined}
      full={thread && line(thread.comments[at])}
      before={thread && at > 0 ? line(thread.comments[at - 1]) : undefined}
      since={thread ? thread.comments.slice(at + 1).map(line) : []}
      reply={thread && board?.canComment ? { send: (body) => reply({ threadId: thread._id, body }), box: { noRuns: true } } : undefined}
    />
  );
}

function Told({
  item,
  text,
  rest,
  to,
  asked,
  onAnswer,
  hold,
  box,
  also,
  loading,
  full,
  before,
  since = [],
  reply,
}: StoryProps & { loading?: boolean; full?: Line; before?: Line; since?: Line[]; reply?: Reply }) {
  const away = useAway();
  // The notice carries the first few hundred letters. The whole message takes their place when it is here.
  const words = (line: Line) => aiName(decodeMentions(line.body, line.names).text);
  const said = full ? words(full) : text;
  const more = rest(said);
  const plain = plainReply(reply?.box.answers);
  const confirm = useRunConfirm({ answers: reply?.box.answers });
  const answer = (body: string, files?: FileArg[], sendId?: string, sendTo?: SendTo) => {
    const sending = reply!.send(body, files, sendId, sendTo);
    if (asked) onAnswer(sending);
    else sending.catch((e) => toast.error(errorText(e)));
    return sending;
  };
  return (
    <>
      {more && (
        <div className="inbox-more">
          <Markdown body={more} names={full?.names ?? {}} />
        </div>
      )}
      {!!full?.files?.length && <AttachedFiles files={full.files} />}
      {loading ? (
        <Said label="Just before that">
          <li aria-hidden className="inbox-said">
            <Skeleton className="size-(--inbox-face)" />
            <div>
              <Skeleton className="h-4 w-32" />
              <Skeleton className="mt-2 h-4 w-72 max-w-full" />
            </div>
          </li>
        </Said>
      ) : (
        before && (
          <Said label="Just before that">
            <Spoken line={before} />
          </Said>
        )
      )}
      {since.length > 0 && (
        <Said label="Since then">
          {since.map((line) => (
            <Spoken key={line.key} line={line} />
          ))}
        </Said>
      )}
      {reply && asked && yesNo(text) && (
        <Answers
          hold={hold}
          list={['Yes', 'No'].map((word) => ({ label: word, run: () => confirm.ask(plain.starts ?? [], () => void answer(word, undefined, undefined, plain)) }))}
        />
      )}
      {reply && away && !reply.box.pending && (
        <Plain key={item.n._id} about={item.n._id} label={`${asked ? 'Answer' : 'Reply to'} ${to}`} send={(body) => answer(body)} box={box} />
      )}
      {reply && !away && (
        <div className="inbox-write">
          <Composer
            ref={box}
            compact
            allowQuestion={false}
            placeholder={asked ? 'Answer' : 'Reply'}
            label={`${asked ? 'Answer' : 'Reply to'} ${to}`}
            {...reply.box}
            onSend={(body, { files, sendId, to: sendTo }) => answer(body, files, sendId, sendTo)}
          />
        </div>
      )}
      {!loading && also((before ? [before, ...since] : since).map(words))}
      {confirm.dialog}
    </>
  );
}

/** The box for a space on another server: words only. Files, mentions and the picker need the space itself. */
function Plain({ about, label, send, box }: { about: string; label: string; send: (body: string) => Promise<unknown>; box: Ref<ComposerHandle> }) {
  const [text, setText] = useUnsent(about);
  const [sending, setSending] = useState(false);
  return (
    <OwnWords
      label={label}
      action="Send"
      most={10_000}
      needed
      still
      busy={sending}
      box={box}
      text={text}
      onText={setText}
      onSend={() => {
        setSending(true);
        // What was typed stays until it has got through. Why it did not is said by the sender.
        send(text.trim())
          .then(() => setText(''), () => {})
          .finally(() => setSending(false));
      }}
    />
  );
}

const Said = ({ label, children }: { label: string; children: ReactNode }) => (
  <section className="inbox-talk" aria-label={label}>
    <h2>{label}</h2>
    <ol>{children}</ol>
  </section>
);

function Spoken({ line }: { line: Line }) {
  const now = useMinute();
  return (
    <li className="inbox-said">
      <Avatar name={line.name} url={line.url} agent={line.agent} size="lg" />
      <div>
        <p>
          <b>{line.name}</b> <time dateTime={new Date(line.at).toISOString()}>{cameIn(line.at, now)}</time>
        </p>
        {line.body && <Markdown body={line.body} names={line.names} />}
        {!!line.files?.length && <AttachedFiles files={line.files} />}
      </div>
    </li>
  );
}
