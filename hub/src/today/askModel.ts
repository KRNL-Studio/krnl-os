import { useCallback, useMemo, useState } from 'react';
import { useConvex, useQuery } from 'convex/react';
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
import { api, type Handoff, type Id } from '../../shared/api';
import type { Request } from '@/agents/RunRequests';
import { where, type Approval } from '@/inbox/Approvals';
import { isWaiting, type Item } from '@/inbox/actions';
import { unkeyed, wants } from '@/inbox/call';
import { reviewOf, reviewsOf, useIssues, type Issue } from '@/inbox/reviews';
import { ready, subjectOf, toRun } from '@/inbox/words';
import { aiName } from '@/lib/aiName';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';

/* What waits on this person, from everywhere it can come from, as one list. Nothing here is stored: an ask is there while the thing
   behind it waits, and goes when it is answered here or anywhere else. */

type Words = {
  id: string;
  /** The thing itself, in the words it came in. */
  title: string;
  /** Who asks, for the notice after the answer. */
  who: string;
  /** Who asks and where, under the title. */
  from: string;
};
export type Ask = Words &
  (
    | { kind: 'approval'; request: Approval }
    | { kind: 'request'; request: Request }
    | { kind: 'question'; item: Item }
    | { kind: 'review'; item: Item; issueId: Id<'issues'>; revision: number }
    | { kind: 'handoff'; note: Handoff }
  );

const inPlace = (who: string | undefined, place: string | undefined) => (who && place ? `${who} in ${place}` : (who ?? place ?? ''));

export function asksOf(
  w: Pick<WorkspaceData, 'me' | 'projects'>,
  {
    items,
    approvals,
    requests,
    notes,
    issues,
  }: { items: Item[]; approvals: Approval[]; requests: Request[]; notes: Handoff[]; issues: readonly (Issue | undefined)[] },
): Ask[] {
  const project = (id?: string) => w.projects.find((p) => p.project._id === id)?.project.name;
  const asks: Ask[] = [];
  for (const request of approvals) {
    const title = wants(request);
    // A name too long for the headline, or one of several, is under it: what a person is asked to allow always has its name.
    const unsaid = request.about.filter((a) => !title.includes(unkeyed(a.title))).map((a) => a.title);
    asks.push({ kind: 'approval', id: request._id, title, who: aiName(request.asker), from: unsaid.join(', ') || where(request) || request.groupName, request });
  }
  for (const request of requests) {
    if (request.mine) continue;
    const who = aiName(request.agent);
    const title = toRun(request).text;
    asks.push({ kind: 'request', id: request._id, title, who, from: `${request.asker} asked ${who} in ${request.place}`, request });
  }
  for (const item of items) {
    if (!isWaiting(item) || item.older) continue;
    const who = item.actor && aiName(item.actor.name);
    asks.push({ kind: 'question', id: item.n._id, title: subjectOf(item, w.me.name).text, who: who ?? 'They', from: inPlace(who, project(item.projectId) ?? item.source.name), item });
  }
  const reviews = reviewsOf(items, issues, w.me._id);
  for (const item of items) {
    const review = reviews.get(item.n._id);
    if (!review) continue;
    const who = item.actor && aiName(item.actor.name);
    const { issueId, projectId, title, revision } = review;
    asks.push({ kind: 'review', id: item.n._id, title: ready(title), who: who ?? 'They', from: inPlace(who, project(projectId)), item, issueId, revision });
  }
  for (const note of notes) {
    if (note.to !== 'person' || note.takenBy) continue;
    const who = aiName(note.writtenBy);
    asks.push({ kind: 'handoff', id: note.id, title: note.doing, who, from: inPlace(`Handed over by ${who}`, project(note.projectId)), note });
  }
  return asks;
}

/** Where an ask is open in full. */
export const askPath = (base: string, ask: Ask) =>
  ask.kind === 'review' ? `${base}/p/${ask.item.projectId}/issues/${ask.issueId}` : `${base}/inbox?request=${ask.id}`;

/** What waits, as far as this window knows already. It asks for nothing, so a list that opens with it does not move afterwards. */
export function useKnownAsks(): Ask[] {
  const client = useConvex();
  const w = useWorkspace();
  const [known] = useState(() => {
    const read = <Q extends FunctionReference<'query'>>(ref: Q, args: FunctionArgs<Q>) => client.current(getFunctionName(ref), args).value as FunctionReturnType<Q> | undefined;
    const workspaceId = w.workspace._id;
    const items = read(api.inbox.list, { workspaceId, done: false });
    if (!items) return [];
    return asksOf(w, {
      items,
      approvals: read(api.approvals.list, { workspaceId }) ?? [],
      requests: read(api.runRequests.list, { workspaceId }) ?? [],
      notes: read(api.inbox.handoffs, { workspaceId }) ?? [],
      issues: items.flatMap((i) => reviewOf(i) ?? []).map((issueId) => read(api.issues.get, { issueId })),
    });
  });
  return known;
}

/** Everything that waits, or undefined until all of it is known. `answer` takes one off the list at once and puts it back if it fails. */
export function useAsks() {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const items = useQuery(api.inbox.list, { workspaceId, done: false });
  const approvals = useQuery(api.approvals.list, { workspaceId });
  const requests = useQuery(api.runRequests.list, { workspaceId });
  const notes = useQuery(api.inbox.handoffs, { workspaceId });
  const reviews = useMemo(() => [...new Set((items ?? []).flatMap((i) => reviewOf(i) ?? []))], [items]);
  const issues = useIssues(reviews);
  const [away, setAway] = useState<ReadonlySet<string>>(new Set());
  const known = items && approvals && requests && notes && !issues.includes(undefined);
  const asks = useMemo(
    () => (known ? asksOf(w, { items, approvals, requests, notes, issues }).filter((a) => !away.has(a.id)) : undefined),
    [known, w, items, approvals, requests, notes, issues, away],
  );
  const answer = useCallback(async (ask: Ask, send: () => Promise<unknown>) => {
    const without = (id: string) => (was: ReadonlySet<string>) => new Set([...was].filter((other) => other !== id));
    setAway((was) => new Set(was).add(ask.id));
    try {
      await send();
    } finally {
      setAway(without(ask.id));
    }
  }, []);
  return { asks, answer };
}
