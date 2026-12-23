import { useConvex, useMutation, type OptimisticLocalStore } from 'convex/react';
import type { FunctionArgs, FunctionReturnType } from 'convex/server';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { sendingFiles } from '@/attachments/files';
import { aiName } from '@/lib/aiName';
import { errorText } from '@/lib/errors';
import { useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';
import type { Item } from './feedItems';
import { mentionedIds } from './mentionText';
import { isLive, type Run } from '@/agents/model';
import type { Candidate } from './mentionPicker';
import { knownId, serverId, startSending } from './sending';
import { useAgree } from './useThreadAnswers';

/** Where a message goes besides the people it names: the AI a plain reply is for, and the AIs it starts a run of. `names` are those
 *  of the people it names, for the copy shown at once. */
export type SendTo = { answerBy?: string; peopleOnly?: boolean; starts?: readonly Candidate[]; names?: Record<string, string> };

/** Sending shows the message at once; the server's copy replaces it a moment later, in the same row (sending.ts).
 *  `onFailed` is told the stand-in id of a send that failed, so nothing stays open on a row that has gone. */
export function useSend(onFailed?: (standIn: string) => void) {
  const w = useWorkspace();
  const { user } = useAuth();
  const client = useConvex();
  const agree = useAgree();
  return (message: FunctionArgs<typeof api.messages.deliver>, to: SendTo = {}): Promise<FunctionReturnType<typeof api.messages.deliver>> => {
    const sending = startSending();
    // Named only where the core said who answers, so an older one is sent nothing it does not know.
    const a = { ...message, ...(to.answerBy && { answerBy: to.answerBy as Id<'members'> }), ...(to.peopleOnly && { peopleOnly: true }) };
    const optimisticUpdate = (store: OptimisticLocalStore) => {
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
          ...(a.files?.length ? { files: sendingFiles(a.files) } : {}),
        },
        author: { _id: w.me._id, name: w.me.name, kind: w.me.kind, avatarUrl: user?.profilePictureUrl ?? undefined },
        names: to.names ?? {},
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
      // The run it starts shows at once too, unless one of the AI's already has the thread: the message joins or follows that.
      const threadId = a.parentId ?? sending.id;
      const starting = to.starts ?? [];
      for (const q of starting.length ? store.getAllQueries(api.runs.list) : []) {
        if (q.args.issueId || !q.value) continue;
        const runs: Run[] = q.value;
        const fresh = starting.filter((s) => !runs.some((r) => r.run.threadId === threadId && r.run.agentId === s.id && isLive(r.run)));
        const queued = fresh.map(({ id, name }): Run => ({
          run: {
            _id: `${sending.id}-${id}` as Id<'runs'>, _creationTime: now, workspaceId: w.workspace._id, channelId: a.channelId, threadId, agentId: id as Id<'members'>,
            requestedBy: w.me._id, prompt: a.body, status: 'queued', expiresAt: now,
          },
          agent: { _id: id as Id<'members'>, name },
          requestedBy: w.me.name,
          resumed: false,
        }));
        if (queued.length) store.setQuery(api.runs.list, q.args, [...queued, ...runs]);
      }
      // Told before the copy goes, so the server's copy takes the copy's row.
      return (r: { id: Id<'messages'> }) => sending.landed(r.id);
    };
    return client.mutation(api.messages.deliver, a, { opId: a.sendId, optimisticUpdate }).then(
      (sent) => {
        // They said yes to each of these before it went, so replies in the thread do not ask again.
        if (sent.started?.length) agree(a.parentId ?? sent.id, sent.started);
        return sent;
      },
      (e: unknown) => {
        sending.failed(e);
        onFailed?.(sending.id);
        throw e;
      },
    );
  };
}

/** What an action on a message still on its way says while it waits for the message to land. */
export const WAITING_TO_SEND = 'Waiting for the message to send';

/**
 * Run `then` with the message's id on the server. While the message is still on its way, a toast says so from the
 * first moment until it lands, which on a bad connection can take minutes. A send that fails has its own toast, so
 * this says nothing more and does nothing.
 */
export function whenSent(id: Id<'messages'>, then: (id: Id<'messages'>) => unknown): Promise<unknown> {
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

/** "Priya, Sam and Claude Code". */
export const listOf = (xs: string[]) =>
  xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

/** Tell the sender who a message did not reach. An admin can let the people it missed in from there. */
export function useReport() {
  const share = useMutation(api.messages.shareMention);
  /** `body` is what was sent: a question that mentioned no one was already flagged in the box before it went. */
  return (messageId: Id<'messages'>, r: Reach, body?: string) => {
    if (r.notTold.length) {
      const open = r.notTold.filter((x) => x.canShare);
      const letIn = () =>
        Promise.all(open.map((x) => share({ messageId, memberId: x.id })))
          .then(() => toast.success(`Shared with ${listOf(open.map((x) => aiName(x.name)))}, and told`))
          .catch((e) => toast.error(errorText(e)));
      toast.warning(
        `${listOf(r.notTold.map((x) => aiName(x.name)))} can’t see this channel, so ${r.notTold.length === 1 ? 'they weren’t' : 'none of them were'} told.`,
        {
          duration: 12_000,
          ...(open.length
            ? {
                action: {
                  label: open.length === 1 ? `Let ${aiName(open[0].name)} in` : 'Let them in',
                  onClick: () => void letIn(),
                },
              }
            : {}),
        },
      );
    }
    // Someone was mentioned, yet nobody could be asked (they cannot see it, or it was you): say so once here.
    if (r.nobodyTold && !r.notTold.length && body !== undefined && mentionedIds(body).length)
      toast.info('No one you mentioned can answer this. Mention someone with @ who can see this channel.');
  };
}
