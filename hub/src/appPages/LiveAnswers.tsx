import { createContext, useContext, useMemo, useState } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { viewerZone } from '../../shared/databases';
import type { UiAnswersProps, UiAsk, UiDataSource } from '@/components/intelligent-ui';
import { Skeleton } from '@/components/ui/skeleton';
import { aiName } from '@/lib/aiName';
import { errorText } from '@/lib/errors';
import { askData, batches, sourceOf, type AskReply } from './live';
import { useOptionalQuery } from './useOptionalQuery';

/** The workspace an app's questions are asked in. */
export const AnswersWorkspace = createContext<Id<'workspaces'> | null>(null);

type Reply = { asks: UiAsk[]; reply: AskReply };

/**
 * Asks the core everything the blocks inside it need, in one live call, and draws them once the answers are in. A
 * renamed property shows its new name and a new row counts at once. While changed questions are on their way the last
 * answers stay, so a page never falls back to a skeleton that was already drawn. With `failed` it draws with that when the
 * answers cannot be had, in place of saying why.
 */
export function LiveAnswers({ asks, today, meanwhile, failed, children }: UiAnswersProps & { failed?: UiDataSource }) {
  const [first, ...more] = useMemo(() => batches(asks), [asks]);
  // One level per call, so each is a hook of its own. A page needs a second only past 96 questions.
  return (
    <Asked asks={first ?? NONE} more={more} today={today} meanwhile={meanwhile} failed={failed} before={NO_REPLIES}>
      {children}
    </Asked>
  );
}
const NONE: UiAsk[] = [];
const NO_REPLIES: Reply[] = [];

function Asked({
  asks,
  more,
  today,
  meanwhile,
  failed,
  before,
  children,
}: {
  asks: UiAsk[];
  more: UiAsk[][];
  today: string;
  meanwhile: UiDataSource | undefined;
  failed: UiDataSource | undefined;
  before: Reply[];
  children: UiAnswersProps['children'];
}) {
  const workspaceId = useContext(AnswersWorkspace);
  const [timeZone] = useState(viewerZone);
  const quiet = !workspaceId || !asks.length;
  const result = useOptionalQuery(askData, quiet ? 'skip' : { workspaceId, today, timeZone, asks });
  const [held, setHeld] = useState<Reply | null>(null);
  const reply = result.status === 'ok' ? result.value : null;
  if (reply && (held?.reply !== reply || held.asks !== asks)) setHeld({ asks, reply });
  const shown = reply ? { asks, reply } : held;
  const refused = result.status === 'error' || result.status === 'missing';
  if (refused && !failed)
    return (
      <p role="alert" className="text-sm text-destructive">
        {result.status === 'error'
          ? `This app's data could not be read: ${errorText(result.error)}`
          : 'This app needs a newer version of KRNL OS on the computer it is kept on.'}
      </p>
    );
  if (!shown && !quiet && !refused && !meanwhile)
    return (
      <div role="status" aria-busy className="space-y-3">
        {/* A plain div's label is not read out: the words go in the status itself. */}
        <span className="sr-only">Reading this app's data</span>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  return (
    <Joined reply={shown} more={more} today={today} meanwhile={refused && !shown ? failed : meanwhile} failed={failed} before={before}>
      {children}
    </Joined>
  );
}

function Joined({
  reply,
  more,
  today,
  meanwhile,
  failed,
  before,
  children,
}: {
  reply: Reply | null;
  more: UiAsk[][];
  today: string;
  meanwhile: UiDataSource | undefined;
  failed: UiDataSource | undefined;
  before: Reply[];
  children: UiAnswersProps['children'];
}) {
  const [asked, answered] = [reply?.asks, reply?.reply];
  const all = useMemo(() => (asked && answered ? [...before, { asks: asked, reply: answered }] : before), [before, asked, answered]);
  const [next, ...rest] = more;
  if (next)
    return (
      <Asked asks={next} more={rest} today={today} meanwhile={meanwhile} failed={failed} before={all}>
        {children}
      </Asked>
    );
  return (
    <Named replies={all} meanwhile={meanwhile}>
      {children}
    </Named>
  );
}

/** The answers with people's names in them, as the renderer reads them. */
function Named({ replies, meanwhile, children }: { replies: Reply[]; meanwhile: UiDataSource | undefined; children: UiAnswersProps['children'] }) {
  const workspaceId = useContext(AnswersWorkspace);
  const members = useQuery(api.members.mentionable, workspaceId ? { workspaceId } : 'skip');
  const source = useMemo(() => {
    if (!replies.length && meanwhile) return meanwhile;
    const names: Record<string, string> = {};
    for (const member of members ?? [])
      if (member.name) names[member.id] = member.kind === 'agent' ? aiName(member.name) : member.name;
    return sourceOf(replies, names);
  }, [members, replies, meanwhile]);
  return children(source);
}
