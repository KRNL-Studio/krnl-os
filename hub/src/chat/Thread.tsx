import { useMemo, useRef, useState } from 'react';
import { useConvex, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { Empty } from '@/components/ui/empty';
import { useOverSleep } from '@/lib/overSleep';
import { useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';
import { Composer } from './Composer';
import { chatDraftKey } from './drafts';
import { sentIn } from './feedItems';
import { Feed, type FeedHandle } from './Feed';
import { usePost } from './usePost';
import { aiSpoke, useThreadAnswers } from './useThreadAnswers';
import { useWaiting, useWorking } from './useWorking';

/** How many replies a thread shows at first, and how many more it asks for near the oldest. */
const REPLY_PAGE = 200;

/** A message and the replies to it, with a box of its own. */
export function Thread({ rootId, canPost, projectId, channelId }: {
  rootId: Id<'messages'>;
  canPost: boolean;
  projectId?: string;
  channelId: Id<'channels'>;
}) {
  const w = useWorkspace();
  const client = useConvex();
  const [limit, setLimit] = useOverSleep('thread.replies', REPLY_PAGE);
  const latest = useQuery(api.messages.thread, { rootId, limit });
  // The replies already here stay while more are fetched.
  const [kept, setKept] = useState<FunctionReturnType<typeof api.messages.thread>>();
  if (latest !== undefined && latest !== kept) setKept(latest);
  const t = latest ?? kept;
  const [editing, setEditing] = useState<string | null>(null);
  const feed = useRef<FeedHandle>(null);
  const post = usePost(channelId, { parentId: rootId, onSent: () => feed.current?.toEnd(), onFailed: (gone) => setEditing((e) => (e === gone ? null : e)) });
  const waiting = useWaiting();
  const working = useWorking(channelId).under.get(rootId);
  const items = useMemo(() => (t ? [t.root, ...t.replies] : undefined), [t]);
  const answers = useThreadAnswers(rootId, aiSpoke(items));
  const sent = useMemo(() => items && sentIn(items.map((r) => r.message), w.me._id), [items, w.me._id]);
  if (t === null) return <Empty line="This thread was deleted" texture={false} />;
  const total = t ? (t.root.message.replyCount ?? t.replies.length) : 0;
  return (
    <>
      <Feed
        ref={feed}
        items={items}
        loading={!items}
        label="Thread"
        second={<h3 className="feed-day">{total} {total === 1 ? 'reply' : 'replies'}</h3>}
        more={t?.hasEarlier && latest ? () => setLimit((n) => n + REPLY_PAGE) : undefined}
        asks={{ edit: setEditing, pick: () => {} }}
        canWrite={canPost}
        projectId={projectId}
        editing={editing}
        waiting={waiting}
        working={working}
      />
      <div className="chat-write" data-editing={editing ? '' : undefined}>
        <Composer
          allowQuestion={false}
          projectId={projectId}
          placeholder="Reply in thread"
          disabled={!canPost}
          attach={{ channelId }}
          draft={chatDraftKey(client.homeId, w.me._id, channelId, rootId)}
          feed={sent}
          answers={answers}
          onSend={post}
        />
      </div>
    </>
  );
}
