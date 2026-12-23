// @vitest-environment happy-dom
// The pages of a table, in the real client against the real core. Each "load more" asked for every page that was loaded all over
// again, and the second page was first asked for with a cursor the core refuses, which could take the whole page down. Only what is
// asked for is counted here.
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexProvider, useQuery } from '../src/backend/react';
import { api, type Id } from '../shared/api';
import type { Filter, ViewRequest, ViewResult } from '../shared/databases';
import { ConvexReactClient } from '../src/backend/client';
import { useRows } from '../src/databases/useRows';
import { setup, signIn } from './setup';

type Answer = { status: string; errorMessage?: string };
type Asked = { path: string; cursor: string | null; status: string };
let asked: Asked[] = [];
let client: ConvexReactClient;
let root: ReturnType<typeof createRoot>;
let rows: ReturnType<typeof useRows> | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  asked = [];
  rows = undefined;
});
afterEach(async () => {
  await act(() => root.unmount());
  await client.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Waits until the page shows it. */
const shows = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {});
      check();
    },
    { timeout: 10_000 },
  );
/** A table of `count` rows, open on the screen as its page opens it. */
async function table(count: number, filters?: Filter) {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Workspace' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Suppliers',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'due', name: 'Due', type: 'date' },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: count }, (_, i) => ({ title: `Row ${i}`, due: { start: '2026-10-08' } })),
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { calls } = JSON.parse(init!.body as string);
    const results: Answer[] = await t.batch(calls);
    calls.forEach((call: { path: string; args: any }, i: number) =>
      asked.push({ path: call.path, cursor: call.args.request?.cursor ?? null, status: results[i].status }),
    );
    return Response.json({ results });
  });
  client = new ConvexReactClient('');
  const Table = ({ open }: { open: { request: ViewRequest; initial: ViewResult } }) => {
    const [request] = useState({ ...open.request, filters });
    rows = useRows(databaseId, request, filters ? undefined : open.initial);
    return null;
  };
  const Page = () => {
    const open = useQuery(api.databases.open, { databaseId });
    return open ? createElement(Table, { open }) : null;
  };
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(ConvexProvider, { client, children: createElement(Page) })));
  await shows(() => expect(rows?.rows).toHaveLength(100));
  return databaseId;
}
/** Asks for the next page and waits for it. */
async function more(loaded: number) {
  await act(async () => rows!.loadMore());
  await shows(() => expect(rows!.rows).toHaveLength(loaded));
}
const views = () => asked.filter((a) => a.path === 'databases:view');

test('each page of a table is asked for once, and the first comes with the table', async () => {
  await table(450);
  for (const loaded of [200, 300, 400, 450]) await more(loaded);
  expect(rows!.hasMore).toBe(false);
  expect(views().map((v) => v.status)).toEqual(['success', 'success', 'success', 'success']);
  expect(new Set(views().map((v) => v.cursor)).size).toBe(4);
  expect(rows!.rows.map((r) => r.values.title)).toEqual(Array.from({ length: 450 }, (_, i) => `Row ${i}`));
});

test('a filter by day is asked for with the day, and its pages once each too', async () => {
  await table(250, { propertyId: 'due', op: 'equals', value: { start: '2026-10-08' } });
  for (const loaded of [200, 250]) await more(loaded);
  expect(views().map((v) => v.status)).toEqual(['success', 'success', 'success']);
});

test('a row edited in a long table asks for no page twice', async () => {
  const databaseId = await table(250);
  await more(200);
  const rowId = rows!.rows[3]._id as Id<'databaseRows'>;
  asked = [];
  await act(async () => {
    await client.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId, values: { title: 'Edited' } }] });
  });
  await shows(() => expect(rows!.rows[3].values.title).toBe('Edited'));
  await more(250);
  const cursors = views().map((v) => v.cursor);
  expect(cursors).toEqual([...new Set(cursors)]);
});
