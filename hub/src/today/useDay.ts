import { useState } from 'react';
import { api, type TodayDay } from '../../shared/api';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { useWorkspace } from '@/shell/workspace';
import { DAYS_KEPT, dateBack, stepFrom } from './dayModel';

// The first one takes a slow browser 25 ms, so it is made when this file arrives and not while the page is drawn.
void Intl.DateTimeFormat();

/** Asked for softly: an older core has no such query, and gives a Today without the strip. */
function useDay(now: number, back: number | null): TodayDay | undefined {
  const { workspace } = useWorkspace();
  const [timeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const answer = useOptionalQuery(api.today.day, back === null ? 'skip' : { workspaceId: workspace._id, date: dateBack(now, back), timeZone });
  return answer.status === 'ok' ? answer.value : undefined;
}

/** The day on show and the hand on it. `at` is null for now. */
export type Looking = { day?: TodayDay; back: number; at: number | null };

/**
 * Where someone is looking: now, or a moment of today or an earlier day. The next day back is asked for once they are at the strip, so
 * it is there when they reach it. Until it is, the day they were on stays.
 */
export function useLooking(now: number, near: boolean) {
  const [past, setPast] = useState<{ back: number; at: number } | null>(null);
  const [turn, setTurn] = useState<{ back: number; by: -1 | 1 } | null>(null);
  const back = past?.back ?? 0;
  const here = useDay(now, back);
  const [day, setDay] = useState(here);
  if (here && here !== day) setDay(here);
  const next = useDay(now, turn ? turn.back : near && back < DAYS_KEPT ? back + 1 : null);
  if (turn && next?.date === dateBack(now, turn.back)) {
    // Backwards lands on the last thing of the day before, forwards on the first of the day after.
    const landed = stepFrom(next.moments, turn.by < 0 ? next.endsAt : next.startsAt - 2000, turn.by);
    setTurn(null);
    setPast(turn.back || landed ? { back: turn.back, at: landed?.at ?? next.endsAt - 1 } : null);
  }
  const looking: Looking = { day: here ?? day, back, at: past?.at ?? null };
  return {
    ...looking,
    move: (at: number | null) => {
      setTurn(null);
      setPast(at === null ? null : { back, at });
    },
    turn: (by: -1 | 1) => {
      const to = back - by;
      if (to >= 0 && to <= DAYS_KEPT) setTurn({ back: to, by });
    },
  };
}
