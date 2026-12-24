import { useEffect, useState } from 'react';
import { useConvex, useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { MessageSquareReply } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { useFolders, type FolderTree } from '@/folders/model';
import { firstMessages } from '@/lib/opens';
import { useMinute } from '@/lib/useMinute';
import { shortAgo } from '@/lib/dates';
import { ChatGlyph } from '@/shell/glyphs';
import { useIndexBesidePage } from '@/shell/useIndexBesidePage';
import { useRowVisibility } from '@/shell/useRowVisibility';
import { useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';
import { at, groupByFolder, isMine, lineOf, senderOf, type Item } from './feedItems';
import { useReadMarks } from './readMarks';
import type { Threads } from './useThreads';

export type ChannelRow = { _id: Id<'channels'>; name: string; topic?: string; projectId?: Id<'projects'>; folderId?: Id<'folders'> };

const pathOf = (tree: FolderTree) => (id: string) => (tree.byId.has(id as Id<'folders'>) ? tree.path(id as Id<'folders'>) : undefined);

/** A place's channels, by folder, and under them the threads in the one that is open. */
export function ChannelIndex({ base, channels, current, newest, threadId, threads, finding, onOpen, onThread }: {
  base: string;
  channels: ChannelRow[];
  current: Id<'channels'>;
  threadId: Id<'messages'> | null;
  /** The open channel's newest message. */
  newest: Item | undefined;
  /** The open channel's threads. */
  threads: Threads;
  /** A box to find a channel or thread by name is open. */
  finding: boolean;
  /** The channel already open was chosen. */
  onOpen: () => void;
  onThread: (id: Id<'messages'>) => void;
}) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const now = useMinute();
  const beside = useIndexBesidePage();
  const tree = useFolders(channels[0]?.projectId);
  const [typed, setTyped] = useState('');
  const matches = (text: string) => !finding || text.toLowerCase().includes(typed.trim().toLowerCase());
  const groups = groupByFolder(channels.filter((c) => matches(c.name)), pathOf(tree));
  const answered = threads.items.filter((t) => matches(lineOf(t)));
  return (
    <>
      {finding && (
        <Input autoFocus value={typed} aria-label="Find a channel or thread" placeholder="Find a channel or thread" onChange={(e) => setTyped(e.target.value)} />
      )}
      <List aria-label="Channels and threads" layout="connected" density="two-line" columns={['24px']}>
        {groups.flatMap(({ folder, rows }) => [
          folder && <ListGroup key={folder} label={folder} />,
          ...rows.map((c) => (
            <Channel
              key={c._id}
              channel={c}
              active={beside && c._id === current && !threadId}
              loaded={c._id === current ? newest : undefined}
              onOpen={() => (c._id === current ? onOpen() : void navigate(`${base}/${c._id}`, { state: { channel: true } }))}
            />
          )),
        ])}
        {answered.length > 0 && <ListGroup label="Threads" />}
        {answered.map((t) => {
          const { _id: id, replyCount, lastReplyAt } = t.message;
          return (
            <ListRow
              key={id}
              title={lineOf(t)}
              active={beside && id === threadId}
              secondary={
                <span className="index-meta">
                  <span className="truncate">
                    {senderOf(t, w.me._id).name}, {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
                  </span>
                  <span className="shrink-0">· {shortAgo(lastReplyAt ?? at(t.message), now)}</span>
                </span>
              }
              lead={[<MessageSquareReply key="i" aria-hidden />]}
              onOpen={() => onThread(id)}
            />
          );
        })}
      </List>
      {threads.more && (
        <div className="mt-2 flex justify-center">
          <Button variant="ghost" size="sm" onClick={threads.more}>
            Show more
          </Button>
        </div>
      )}
    </>
  );
}

/** A channel with the last thing said in it. Its name is heavier while there is something this person has not read. */
function Channel({ channel, active, loaded, onOpen }: {
  channel: ChannelRow;
  active: boolean;
  /** Its newest message, when the page has it already. */
  loaded?: Item;
  onOpen: () => void;
}) {
  const w = useWorkspace();
  const client = useConvex();
  const { ref, visible } = useRowVisibility();
  const now = useMinute();
  const { upTo } = useReadMarks();
  const asked = useQuery(api.messages.list, visible && !loaded ? { channelId: channel._id, paginationOpts: { numItems: 1, cursor: null } } : 'skip');
  const last = loaded ?? asked?.page[0];
  const unread = !active && !!last && !isMine(last.message, w.me._id) && last.message._creationTime > upTo(channel._id);
  // A pointer on its way to the row is time enough to have its messages here.
  useEffect(() => {
    const row = ref.current?.closest('[data-slot=list-row]');
    if (!row || active) return;
    const fetch = () => client.prefetch(api.messages.list, firstMessages(channel._id));
    row.addEventListener('pointerenter', fetch);
    row.addEventListener('focusin', fetch);
    return () => {
      row.removeEventListener('pointerenter', fetch);
      row.removeEventListener('focusin', fetch);
    };
  }, [ref, active, client, channel._id]);
  return (
    <ListRow
      title={
        <span className="chat-name" data-unread={unread || undefined}>
          {channel.name}
          {unread && <span className="sr-only">, new messages</span>}
        </span>
      }
      active={active}
      secondary={
        <span ref={ref} className="index-meta">
          {last ? (
            <>
              <span className="truncate">
                {isMine(last.message, w.me._id) ? 'You' : senderOf(last, w.me._id).name}: {lineOf(last)}
              </span>
              <span className="shrink-0">· {shortAgo(at(last.message), now)}</span>
            </>
          ) : (
            // Blank until it is known: a channel that is still loading is not an empty one.
            <span className="truncate">{channel.topic || (asked ? 'No messages yet' : '\u00a0')}</span>
          )}
        </span>
      }
      lead={[<ChatGlyph key="i" />]}
      onOpen={onOpen}
    />
  );
}
