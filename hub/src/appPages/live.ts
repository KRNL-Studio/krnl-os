/* What the core says to an app's questions, as the renderer reads it (LiveAnswers.tsx). No React, so it is tested on
   its own. */
import { makeFunctionReference } from 'convex/server';
import {
  askKey,
  type UiAnswer,
  type UiAsk,
  type UiDataSource,
  type UiProperty,
} from '@/components/intelligent-ui';

export type AskArgs = { workspaceId: string; today: string; timeZone: string; asks: UiAsk[] };
/** `uiData:ask`: a database the reader cannot see is null, and so is every answer from it. */
export type AskReply = {
  databases: Record<string, { name: string; properties: UiProperty[]; rows: number | null } | null>;
  /** Titles of the rows that shown rows link to. */
  labels: Record<string, string>;
  answers: (UiAnswer | null)[];
};
export const askData = makeFunctionReference<'query', AskArgs, AskReply>('uiData:ask');

/** An answer the core could not give, for a property that went a moment ago. The repair card follows. */
const NOTHING: UiAnswer = { matched: 0, values: [], used: [] };

/** The most questions one call takes. A tab with more asks the core more than once. */
export const MAX_ASKS = 96;

/** Each question once, however many blocks ask it, in calls the core takes. */
export function batches(asks: UiAsk[]): UiAsk[][] {
  const once = [...new Map(asks.map((ask) => [askKey(ask), ask])).values()];
  return Array.from({ length: Math.ceil(once.length / MAX_ASKS) }, (_, i) => once.slice(i * MAX_ASKS, (i + 1) * MAX_ASKS));
}

/**
 * The replies to a page's questions as the renderer reads them. A question that is not among them is still on its way,
 * so its block waits. One the core could not answer has no database here, so its block offers a repair.
 */
export function sourceOf(replies: { asks: UiAsk[]; reply: AskReply }[], names: Record<string, string> = {}): UiDataSource {
  const answers = new Map<string, UiAnswer | null>();
  const databases = new Map<string, AskReply['databases'][string]>();
  const titles = new Map<string, string>();
  const labels = { ...names };
  for (const { asks, reply } of replies) {
    Object.assign(labels, Object.fromEntries(Object.entries(reply.labels).map(([id, title]) => [id, title || 'Untitled'])));
    for (const [id, database] of Object.entries(reply.databases)) databases.set(id, database);
    asks.forEach((ask, i) => {
      answers.set(askKey(ask), reply.answers[i]);
      for (const row of reply.answers[i]?.rows ?? []) titles.set(`${ask.databaseId}:${row.id}`, row.title);
    });
  }
  return {
    getDatabase: (id) => {
      const found = databases.get(id);
      return found ? { id, name: found.name, properties: found.properties, rowCount: found.rows ?? 0, labels } : undefined;
    },
    isPending: (id) => !databases.has(id),
    answer: (ask) => {
      const found = answers.get(askKey(ask));
      return found === null ? NOTHING : found;
    },
    rowTitle: (id, rowId) => titles.get(`${id}:${rowId}`),
  };
}
