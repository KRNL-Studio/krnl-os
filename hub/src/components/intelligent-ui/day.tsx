import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { useIntelligentUi } from './context';
import { walkBlocks, type UiBlock } from './schema';

type PickedDay = {
  /** Undefined is today, whichever day that is by now. */
  day?: string;
  pick: (day: string | undefined) => void;
  /** Whether a block shows one day, so that picking one elsewhere does something. */
  heard: boolean;
};
const Picked = createContext<PickedDay | null>(null);

const showsDay = (blocks: UiBlock[]) => {
  let found = false;
  for (const block of blocks) walkBlocks(block, (b) => (found ||= b.type === 'log_block' || (b.type === 'time_view' && b.shows === 'day')));
  return found;
};

/** The blocks of a page that show one day all show the same one. */
export function DayPicked({ blocks, children }: { blocks: UiBlock[]; children: ReactNode }) {
  const [day, pick] = useState<string>();
  const heard = useMemo(() => showsDay(blocks), [blocks]);
  const value = useMemo(() => ({ day, pick, heard }), [day, heard]);
  return <Picked.Provider value={value}>{children}</Picked.Provider>;
}

/** The day that is picked, and how to pick another. `onPick` is there only when a block shows it. */
export function useDay(): { day: string; pick: (day: string) => void; onPick?: (day: string) => void } {
  const { today } = useIntelligentUi().resolve;
  const shared = useContext(Picked);
  const [own, setOwn] = useState<string>();
  const { day, pick, heard } = shared ?? { day: own, pick: setOwn, heard: false };
  return useMemo(() => {
    const to = (next: string) => pick(next >= today ? undefined : next);
    return { day: day && day < today ? day : today, pick: to, onPick: heard ? to : undefined };
  }, [day, pick, heard, today]);
}
