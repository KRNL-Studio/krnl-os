import { Suspense, useState, type ReactNode } from 'react';
import { RunConfirm } from '@/lib/lazyPages';
import { skipAgents, skippedAgents } from './confirmAgents';
import type { Candidate } from './mentionPicker';
import type { ThreadAnswers } from './useThreadAnswers';

const FURTHER = 'It can do more now than when you last said yes in this thread. Nothing is sent until you confirm.';

/** Asks before words start a run of an AI, unless this person has said yes to it in this thread, at the reach it has now,
 *  or told this browser not to ask. */
export function useRunConfirm({ answers, confirmLabel = 'Send', onBack }: {
  answers?: ThreadAnswers;
  confirmLabel?: string;
  /** The question closed with nothing sent. */
  onBack?: () => void;
}): { ask: (agents: readonly Candidate[], go: () => void) => void; asking: boolean; dialog: ReactNode } {
  // `n` makes each ask a fresh dialog.
  const [now, setNow] = useState<{ agents: Candidate[]; go: () => void; open: boolean; n: number } | null>(null);
  const close = () => setNow((x) => x && { ...x, open: false });
  return {
    ask: (agents, go) => {
      const skipped = skippedAgents();
      const left = agents.filter((a) => !skipped.has(a.id) && !answers?.agreed(a.id));
      if (left.length) setNow((x) => ({ agents: left, go, open: true, n: (x?.n ?? 0) + 1 }));
      else go();
    },
    asking: !!now?.open,
    dialog: now && (
      <Suspense key={now.n} fallback={null}>
        <RunConfirm
          open={now.open}
          agents={now.agents}
          confirmLabel={confirmLabel}
          description={now.agents.some((a) => answers?.further(a.id)) ? FURTHER : undefined}
          onBack={() => {
            close();
            onBack?.();
          }}
          onConfirm={(dontAsk) => {
            skipAgents(dontAsk);
            answers?.agree(now.agents.map((a) => a.id));
            close();
            now.go();
          }}
        />
      </Suspense>
    ),
  };
}
