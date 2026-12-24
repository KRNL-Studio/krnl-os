// A hand-written stand-in for the server's answers to the chat screens, for tests of what the browser does with them.
// It answers /api/rpc the way both backends do, for the calls ChatView and the channel pages make (`messages:*`,
// `channels:setArchived`, `members:mentionable`, `members:ofProject`, `runs:list`, `runLimits:availability`), keeps the channels and
// messages in memory, and tells the client which queries a write changes. Writes can be held until the test lets them
// run or refuses them, so the order of events is fixed and nothing waits on a clock. What the real server does with a message is tested
// against the core in tests/chat-sent-row-engine.test.ts.
import { makeFunctionReference } from 'convex/server';
import { convexToJson, jsonToConvex, type JSONValue } from 'convex/values';
import { act } from 'react';
import { vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/react';
import type { WorkspaceData } from '../src/shell/workspace';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
let made = 0;
/** A new id shaped like the server's: 32 characters of Convex's base32 (src/lib/ids.ts). */
export function fakeId(lead: string) {
  let n = ++made;
  let tail = '';
  while (n > 0) {
    tail = ALPHABET[n % 32] + tail;
    n = Math.floor(n / 32);
  }
  return (lead + tail.padStart(32 - lead.length, '0')).slice(0, 32);
}

type Channel = { _id: string; _creationTime: number; workspaceId: string; projectId?: string; name: string; topic?: string; archivedAt?: number };
type Message = {
  _id: string;
  _creationTime: number;
  workspaceId: string;
  channelId: string;
  parentId?: string;
  authorId: string;
  body: string;
  kind: 'note';
  mentions: string[];
  needsReply?: boolean;
  noOneAsked?: boolean;
  resolved?: boolean;
  editedAt?: number;
  deletedAt?: number;
  replyCount?: number;
  lastReplyAt?: number;
  files?: unknown[];
};

const MENTION = /<@([a-z0-9]{10,64})>/g;

export function chatServer() {
  const workspaceId = fakeId('m57');
  const me = { _id: fakeId('k57'), _creationTime: 1, workspaceId, kind: 'human', name: 'Rohan', role: 'owner' };
  const projectId = fakeId('kn7');
  // The server's clock: each write is a millisecond later than the one before.
  let clock = 1_800_000_000_000;
  const tick = () => ++clock;
  const channels: Channel[] = [];
  const messages: Message[] = [];
  /** An AI in the workspace, what the core says of a plain reply to it, its runs, and how far they reach. A test changes them. */
  const ai = { _id: fakeId('k57'), kind: 'agent', name: 'codex@rog' };
  const mate = { id: fakeId('k57'), kind: 'human', name: 'Maya' };
  const agents = {
    answers: null as Record<string, unknown> | null,
    runs: [] as Record<string, any>[],
    availability: [{ agentId: ai._id, access: { allowed: true }, runner: true, device: 'rog', level: 'chat' }] as Record<string, unknown>[],
  };
  /** What each send asked for. */
  const sent: Record<string, any>[] = [];
  const requests: { _id: string; messageId: string; owner: string; agent: string; mine: boolean }[] = [];
  const addChannel = (name: string, project?: boolean) => {
    const c: Channel = { _id: fakeId('jh7'), _creationTime: tick(), workspaceId, name, ...(project ? { projectId } : {}) };
    channels.push(c);
    return c._id;
  };
  const general = addChannel('general');
  const projectGeneral = addChannel('general', true);

  /** A message posted by me, as `messages:send` stores it. */
  const post = (channelId: string, body: string, extra: Partial<Message> = {}) => {
    const m: Message = { _id: fakeId('k97'), _creationTime: tick(), workspaceId, channelId, authorId: me._id, body: body.trim(), kind: 'note', mentions: [], ...extra };
    messages.push(m);
    if (m.parentId) {
      const root = messages.find((x) => x._id === m.parentId)!;
      root.replyCount = (root.replyCount ?? 0) + 1;
      root.lastReplyAt = m._creationTime;
    }
    return m._id;
  };
  const item = (m: Message) => {
    const { _id, kind, name } = m.authorId === ai._id ? ai : me;
    return { message: m, author: { _id, kind, name }, names: {} };
  };
  const channelOf = (id: string) => channels.find((c) => c._id === id);
  /** Changes a page of messages on its way to the browser, for a shape the stand-in does not make itself. */
  let editPage: ((page: ReturnType<typeof item>[]) => void) | undefined;

  const handlers: Record<string, (a: any) => unknown> = {
    'messages:channel': ({ channelId }) => {
      const c = channelOf(channelId);
      return c ? { channel: c, canPost: !c.archivedAt } : null;
    },
    'messages:list': ({ channelId }) => {
      const page = messages
        .filter((m) => m.channelId === channelId && !m.parentId)
        .sort((a, b) => b._creationTime - a._creationTime)
        .map((m) => item(structuredClone(m)));
      editPage?.(page);
      return { page, isDone: true, continueCursor: '_end_cursor', pageStatus: null, splitCursor: null };
    },
    'messages:threads': ({ channelId, paginationOpts: { numItems } }) => {
      const all = messages
        .filter((m) => m.channelId === channelId && m.replyCount)
        .sort((a, b) => b.lastReplyAt! - a.lastReplyAt!)
        .map((m) => item(structuredClone(m)));
      return { page: all.slice(0, numItems), isDone: all.length <= numItems, continueCursor: '_end_cursor', pageStatus: null, splitCursor: null };
    },
    'messages:thread': ({ rootId }) => {
      const root = messages.find((m) => m._id === rootId);
      if (!root) return null;
      const replies = messages.filter((m) => m.parentId === rootId).sort((a, b) => a._creationTime - b._creationTime);
      return { root: item(structuredClone(root)), replies: replies.map((m) => item(structuredClone(m))), hasEarlier: false };
    },
    'messages:answers': () => agents.answers,
    'messages:deliver': ({ sendId: _, ...args }) => {
      const { channelId, body, parentId, needsReply, answerBy } = args;
      sent.push(args);
      const c = channelOf(channelId);
      if (!c) throw new Error('No such channel');
      if (c.archivedAt) throw new Error(`#${c.name} is archived. An owner or admin can restore it.`);
      const asked = [...String(body).matchAll(MENTION)].length > 0;
      const id = post(channelId, body, { ...(parentId ? { parentId } : {}), ...(needsReply ? { needsReply: true, ...(!asked && !parentId ? { noOneAsked: true } : {}) } : {}) });
      return { id, nobodyTold: !!needsReply && !asked, notTold: [], ...(answerBy ? { started: [answerBy] } : {}) };
    },
    'messages:edit': ({ id, body }) => {
      const m = messages.find((x) => x._id === id)!;
      m.body = body.trim();
      m.editedAt = tick();
      return { nobodyTold: false, notTold: [] };
    },
    'messages:resolve': ({ id, resolved }) => {
      messages.find((x) => x._id === id)!.resolved = resolved || undefined;
      return null;
    },
    'messages:remove': ({ id }) => {
      const i = messages.findIndex((x) => x._id === id);
      if (i < 0) throw new Error('No such message');
      if (messages[i].replyCount) messages[i].deletedAt = tick();
      else messages.splice(i, 1);
      return null;
    },
    'messages:removeMany': ({ ids }) => {
      for (const id of ids as string[]) handlers['messages:remove']({ id });
      return { deleted: ids.length, skipped: [] };
    },
    'channels:setArchived': ({ channelId, archived }) => {
      const c = channelOf(channelId)!;
      if (archived) c.archivedAt = tick();
      else delete c.archivedAt;
      return null;
    },
    'members:mentionable': () => [{ id: me._id, kind: 'human', name: me.name }, ...(agents.answers ? [mate, { id: ai._id, kind: 'agent', name: ai.name }] : [])],
    'members:ofProject': () => [{ id: me._id, name: me.name, kind: me.kind, role: me.role, via: 'admin' }],
    'runs:list': () => agents.runs,
    'runRequests:list': () => requests,
    'runRequests:decide': ({ requestId, decision }) => {
      const index = requests.findIndex((q) => q._id === requestId);
      if (decision !== 'withdraw' || index < 0) throw new Error('No such request');
      requests.splice(index, 1);
      return null;
    },
    'runLimits:availability': () => (agents.answers ? agents.availability : []),
  };

  const notice = [{ topic: 'test', tables: ['messages', 'channels'] }];
  /** The calls made, by path, in order. */
  const calls: string[] = [];
  /** Writes to hold until `release()`, by path. */
  const holding = new Set<string>();
  const held: ((outcome: 'answer' | 'fail') => void)[] = [];
  const respond = async (init: RequestInit) => {
    const { calls: batch } = JSON.parse(String(init.body)) as { calls: { path: string; args: JSONValue }[] };
    const results = [];
    // A held write waits before it runs: let go, it runs and answers; failed, it changes nothing and says so.
    if (batch.some(({ path }) => holding.has(path))) {
      const outcome = await new Promise<'answer' | 'fail'>((resolve) => held.push(resolve));
      if (outcome === 'fail') return Response.json({ results: batch.map(() => ({ status: 'error', errorMessage: 'The server could not take it' })) });
    }
    for (const { path, args } of batch) {
      calls.push(path);
      const run = handlers[path];
      try {
        // Today's backend has no attachments module: the box offers no way to attach.
        if (!run) throw new Error(`No module "${path.split(':')[0]}"`);
        const value = run(jsonToConvex(args) as Record<string, any>);
        results.push({ status: 'success', value: convexToJson(value as never), deps: notice, writes: notice });
      } catch (error) {
        results.push({ status: 'error', errorMessage: error instanceof Error ? error.message : String(error) });
      }
    }
    return Response.json({ results });
  };
  const pending = new Set<Promise<Response>>();
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (String(url).endsWith('/api/auth/token')) return Promise.resolve(Response.json({ user: null }));
    const response = respond(init);
    if ([...holding].some((p) => String(init.body).includes(`"${p}"`))) return response;
    pending.add(response);
    const done = () => pending.delete(response);
    void response.then(done, done);
    return response;
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });

  return {
    client,
    me,
    workspaceId,
    projectId,
    general,
    projectGeneral,
    channels,
    messages,
    requests,
    ai,
    mate,
    agents,
    sent,
    /** A core from before this call was made. */
    without: (path: string) => delete handlers[path],
    calls,
    addChannel,
    post,
    tick,
    editPage: (edit: typeof editPage) => (editPage = edit),
    /** What the shell is given: this workspace as I see it. Archived channels are in no list. */
    workspace: () =>
      ({
        workspace: { _id: workspaceId, _creationTime: 1, name: 'Chat', color: '#888888' },
        me,
        perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
        projects: [
          {
            project: { _id: projectId, _creationTime: 1, workspaceId, name: 'Website relaunch', key: 'WR', color: '#888888', order: 0 },
            perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
          },
        ],
        channels: channels.filter((c) => !c.archivedAt),
        folders: [],
      }) as unknown as WorkspaceData,
    /** Archive a channel, or restore it, as an owner in another browser would: the change reaches this one's queries. */
    archive: (channelId: string, archived = true) =>
      act(async () => void (await client.mutation(makeFunctionReference<'mutation'>('channels:setArchived'), { channelId, archived }))),
    /** Hold the answers to these writes until `release()`. */
    hold: (...paths: string[]) => paths.forEach((p) => holding.add(p)),
    /** How many answers are being held. */
    heldCount: () => held.length,
    /** Let the first held write run and answer. Later ones stay held. */
    releaseFirst: () => held.shift()?.('answer'),
    /** Let the held writes run and answer. */
    release: () => {
      holding.clear();
      for (const go of held.splice(0)) go('answer');
    },
    /** Refuse the held writes. */
    fail: () => {
      holding.clear();
      for (const go of held.splice(0)) go('fail');
    },
    /** Let every answer that is not held arrive, and React draw what they change. */
    settle: () =>
      act(async () => {
        do {
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (!pending.size) return;
          await Promise.all(pending);
        } while (true);
      }),
    /** The bodies of a channel's top-level messages, newest first. */
    bodies: (channelId = general) =>
      messages
        .filter((m) => m.channelId === channelId && !m.parentId)
        .sort((a, b) => b._creationTime - a._creationTime)
        .map((m) => m.body),
    close: () => {
      holding.clear();
      for (const go of held.splice(0)) go('answer');
      vi.unstubAllGlobals();
    },
  };
}
