import { useCallback } from 'react';
import { useAction } from 'convex/react';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { aiName } from '@/lib/aiName';
import { cameIn } from '@/lib/dates';
import { useMinute } from '@/lib/useMinute';
import { Avatar } from '@/shell/Avatar';
import { wants, where, type Approval } from './call';
import { Placed, PlainRow, type OneRow } from './PlainRow';

/* Calls an AI may make only when the person says so. The Inbox shows each as a row and a page of its own (One.tsx), and Today asks
   it in place. Both say it in the words of call.ts and answer it with `useDecide`. */

export { where };
export type { Approval };
export type Decision = 'once' | 'always' | 'no';

/** Answers a request, and says what came of it. It throws when the call was allowed and then failed. */
export function useDecide() {
  const decide = useAction(api.approvals.decide);
  return useCallback(
    async (q: Approval, decision: Decision) => {
      const answer = await decide({ requestId: q._id, decision });
      if (answer.status === 'failed') throw new ConvexError(answer.message);
      toast.success(answer.status === 'done' ? 'Allowed, and done' : `${aiName(q.asker)} was told no`);
    },
    [decide],
  );
}

/** The calls that wait, as rows of the Inbox's list. */
export function Approvals({ requests, ...row }: OneRow & { requests: Approval[] }) {
  const now = useMinute();
  return requests.map((q) => (
    <PlainRow
      key={q._id}
      {...row}
      waiting
      title={wants(q)}
      small={<Placed place={where(q)} time={cameIn(q._creationTime, now)} />}
      face={<Avatar key="face" name={aiName(q.asker)} agent size="md" />}
    />
  ));
}
