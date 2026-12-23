import { useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { ArrowDown } from 'lucide-react';
import type { Request } from '@/agents/RunRequests';
import { Button } from '@/components/ui/button';
import { Skeleton, barWidth } from '@/components/ui/skeleton';
import { dayHeading } from '@/lib/dates';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { at, isMine, lineOf, rowsOf, senderOf, type Item } from './feedItems';
import { Message, type MessageAsks } from './Message';
import { isSending } from './sending';
import { useFeedWindow } from './useFeedWindow';
import type { Run } from './useWorking';
import { WorkingLines } from './WorkingLine';

export type FeedHandle = { toEnd: () => void };

/** The same functions on every render, each calling the newest one given. */
export function useSame<T extends Record<string, ((...args: any[]) => unknown) | undefined>>(given: T): T {
  const newest = useRef(given);
  useEffect(() => {
    newest.current = given;
  });
  const names = Object.keys(given).filter((k) => given[k]).join(' ');
  return useMemo(
    () => Object.fromEntries(names.split(' ').map((k) => [k, (...args: unknown[]) => newest.current[k]?.(...args)])) as T,
    [names],
  );
}

const none: ReadonlyMap<string, never[]> = new Map();

/**
 * Messages, the newest at the bottom, drawn only near what you are reading (useFeedWindow.ts). A channel and a thread are both one.
 */
export function Feed({ ref, items, loading, empty, more, start, second, label, asks, canWrite, projectId, editing, open, picking, waiting = none, under = none, working = [], newFrom }: {
  ref?: Ref<FeedHandle>;
  /** Oldest first. Undefined until the first of them are here. */
  items: readonly Item[] | undefined;
  loading: boolean;
  /** What it says when it is known to hold nothing. */
  empty?: string;
  /** Asks for older ones, while there are any. */
  more?: () => void;
  /** Stands over the first message. */
  start?: ReactNode;
  /** Stands between the first message and the rest, as in a thread. */
  second?: ReactNode;
  label: string;
  asks: MessageAsks;
  canWrite: boolean;
  projectId?: string;
  editing: string | null;
  /** The message whose thread is open. */
  open?: string | null;
  picking?: ReadonlySet<string> | null;
  waiting?: ReadonlyMap<string, Request[]>;
  under?: ReadonlyMap<string, Run[]>;
  /** AIs at work here, on no message in particular. */
  working?: readonly Run[];
  /** Messages after this moment came while the reader was away. */
  newFrom?: number;
}) {
  const w = useWorkspace();
  const rows = useMemo(() => rowsOf(items ?? []), [items]);
  const keys = useMemo(() => rows.map((r) => r.key), [rows]);
  // The rows with a pointer or the keyboard on them have their tools drawn. Each keeps them until another row takes over, so a menu
  // or a question opened from one stays.
  const [hot, setHot] = useState<{ pointer?: string; focus?: string }>({});
  const same = useSame(asks);
  const { box, sized, onScroll, parts, toEnd, away } = useFeedWindow({ keys, held: [editing, hot.focus], more });
  useImperativeHandle(ref, () => ({ toEnd }), [toEnd]);
  const late = useSkeletonDelay(loading);
  const firstNew = useMemo(
    () => (newFrom === undefined ? undefined : rows.find(({ item: { message: m } }) => !isMine(m, w.me._id) && m._creationTime > newFrom)?.key),
    [rows, newFrom, w.me._id],
  );
  const keyOf = (e: { target: EventTarget }) => (e.target as Element).closest?.<HTMLElement>('[data-row]')?.dataset.row;

  return (
    <div className="feed-frame">
      <div
        ref={box}
        className="feed"
        role="log"
        aria-label={label}
        // The status line under it says what comes in, so older messages are never read out as news.
        aria-live="off"
        aria-busy={loading || undefined}
        onScroll={onScroll}
        onPointerOver={(e) => {
          const key = keyOf(e);
          if (key && key !== hot.pointer) setHot((h) => ({ ...h, pointer: key }));
        }}
        onFocus={(e) => {
          const key = keyOf(e);
          if (key && key !== hot.focus) setHot((h) => ({ ...h, focus: key }));
        }}
      >
        <div className="feed-all">
          {start}
          <div className="feed-gap" />
          {loading && late && <MessageSkeleton rows={6} />}
          {!loading && !rows.length && empty && <p className="feed-empty">{empty}</p>}
          {parts.map((part) => {
            if (typeof part !== 'number') return <div key={part.key} aria-hidden style={{ height: part.gap }} />;
            const { key, item, day, joins } = rows[part];
            return (
              <div key={key} ref={sized} data-row={key}>
                {!second && day && <h2 className="feed-day">{dayHeading(at(item.message))}</h2>}
                {key === firstNew && <p className="feed-new">New</p>}
                <Message
                  id={key}
                  item={item}
                  asks={same}
                  canWrite={canWrite}
                  joins={joins && key !== firstNew && !(second && part === 1)}
                  projectId={projectId}
                  editing={editing === key}
                  tools={hot.pointer === key || hot.focus === key}
                  active={open === item.message._id}
                  picking={!!picking}
                  picked={!!picking?.has(key)}
                  waiting={waiting.get(item.message._id)}
                  runs={under.get(item.message._id)}
                />
                {part === 0 && second}
              </div>
            );
          })}
          <div ref={sized} className="feed-tail" aria-live="polite">
            <WorkingLines runs={working} />
          </div>
        </div>
      </div>
      {away && (away.far || away.missed > 0) && (
        <Button variant="secondary" size="sm" className="feed-latest" onClick={toEnd}>
          <ArrowDown aria-hidden />
          {away.missed ? `${away.missed} new ${away.missed === 1 ? 'message' : 'messages'}` : 'Latest'}
        </Button>
      )}
      <Arrivals items={items} />
    </div>
  );
}

/** Says each message that comes in, for someone who cannot see it. */
function Arrivals({ items }: { items: readonly Item[] | undefined }) {
  const w = useWorkspace();
  const last = items?.[items.length - 1];
  const [seen, setSeen] = useState<{ at: number; said: string } | null>(null);
  if (items && !(last && isSending(last.message._id))) {
    const time = last?.message._creationTime ?? 0;
    if (!seen) setSeen({ at: time, said: '' });
    else if (last && time > seen.at) setSeen({ at: time, said: isMine(last.message, w.me._id) ? '' : `${senderOf(last, w.me._id).whole}: ${lineOf(last)}` });
  }
  return (
    <p role="status" className="sr-only">
      {seen?.said}
    </p>
  );
}

/** The feed while it loads: messages as they will stand. */
function MessageSkeleton({ rows }: { rows: number }) {
  return (
    <div data-slot="message-skeleton">
      <span className="sr-only">Loading messages</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden className="msg">
          <Skeleton className="face" />
          <div className="msg-body flex flex-col gap-3 pt-1">
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3.5" style={{ width: barWidth(i + 1) }} />
            {i % 3 === 1 && <Skeleton className="h-3.5" style={{ width: barWidth(i + 2) }} />}
          </div>
        </div>
      ))}
    </div>
  );
}
