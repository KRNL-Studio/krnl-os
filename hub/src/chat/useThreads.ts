import { useMemo, useState } from 'react';
import type { FunctionReturnType } from 'convex/server';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { api, type Id } from '../../shared/api';
import { threadsOf, type Item } from './feedItems';

/** How many threads the list has at first, and how many more each time. */
const THREADS = 20;

type Answer = FunctionReturnType<typeof api.messages.threads>;
export type Threads = { items: Item[]; /** Adds some, where there are more. */ more?: () => void };

/**
 * A channel's threads, the last answered first, however old. Until the core says, and with a core that cannot, they are the
 * ones among the messages that are `loaded`.
 */
export function useThreads(channelId: Id<'channels'>, loaded: readonly Item[], wanted: boolean): Threads {
  const [asked, setAsked] = useState({ channelId, size: THREADS });
  const size = asked.channelId === channelId ? asked.size : THREADS;
  const answer = useOptionalQuery(api.messages.threads, wanted ? { channelId, paginationOpts: { numItems: size, cursor: null } } : 'skip');
  const [kept, setKept] = useState<{ channelId: Id<'channels'>; answer: Answer } | null>(null);
  const given = answer.status === 'ok' ? answer.value : undefined;
  if (given && kept?.answer !== given) setKept({ channelId, answer: given });
  // The ones that are here stay while more come.
  const known = given ?? (answer.status === 'loading' && kept?.channelId === channelId ? kept.answer : undefined);
  const shown = known?.page ?? loaded;
  const items = useMemo(() => threadsOf([...shown]), [shown]);
  return { items, more: known && !known.isDone ? () => setAsked({ channelId, size: size + THREADS }) : undefined };
}
