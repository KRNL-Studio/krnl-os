import { describe, expect, test } from 'vitest';
import { ConvexError } from 'convex/values';
import { checkUiPageSpec } from '@/components/intelligent-ui';
import {
  agentPrompt,
  appPageUrl,
  databaseIdsOf,
  databasePageSpec,
  errorCode,
  isGoneError,
  isMissingFunction,
  knowledgePages,
  type AppPageSummary,
} from '../core';
import { feedState, heldState, nextPages, sourceOf, MAX_PAGES } from '../feed';

const page = (over: Partial<AppPageSummary>): AppPageSummary =>
  ({ _id: 'p', workspaceId: 'w', title: 'Page', version: 1, ...over }) as AppPageSummary;

describe('App Page listing', () => {
  test('leaves out pages that live inside a doc, and puts pinned ones first, then the newest', () => {
    const pages = [
      page({ _id: 'old', updatedAt: 1 }),
      page({ _id: 'embedded', updatedAt: 9, embeddedInDocId: 'doc1' }),
      page({ _id: 'new', updatedAt: 5 }),
      page({ _id: 'pinned', updatedAt: 0, pinned: true }),
    ];
    expect(knowledgePages(pages).map((p) => p._id)).toEqual(['pinned', 'new', 'old']);
  });

  test('a folder lists its own pages, and the root lists those in no folder', () => {
    const pages = [page({ _id: 'loose' }), page({ _id: 'filed', folderId: 'f1' as AppPageSummary['folderId'] })];
    expect(knowledgePages(pages, { folderId: null }).map((p) => p._id)).toEqual(['loose']);
    expect(knowledgePages(pages, { folderId: 'f1' }).map((p) => p._id)).toEqual(['filed']);
    expect(knowledgePages(pages)).toHaveLength(2);
  });

  test('opens on its own route, in its project when it has one', () => {
    expect(appPageUrl(page({ _id: 'p1', workspaceId: 'w1' as AppPageSummary['workspaceId'] }))).toBe('/w/w1/apps/p1');
    expect(
      appPageUrl(
        page({
          _id: 'p1',
          workspaceId: 'w1' as AppPageSummary['workspaceId'],
          projectId: 'pr' as AppPageSummary['projectId'],
        }),
      ),
    ).toBe('/w/w1/p/pr/apps/p1');
  });

  test('reads "no such function" from either backend as App Pages not being there, and nothing else', () => {
    expect(isMissingFunction(new Error("Could not find public function for 'uiPages:list'"))).toBe(true);
    expect(isMissingFunction(new Error("Could not find function for 'uiPages:list'"))).toBe(true);
    expect(isMissingFunction(new Error('No such page'))).toBe(false);
    expect(isMissingFunction(new ConvexError({ code: 'forbidden', message: 'No' }))).toBe(false);
  });
});

describe('the databases a page reads', () => {
  test('come from blocks, widget bindings and actions, once each, but not from widget markup', () => {
    const spec = {
      root: {
        type: 'grid',
        children: [
          { type: 'kpi_card', databaseId: 'db1' },
          { type: 'embedded_widget', bindings: { rows: { kind: 'rows', databaseId: 'db2' } } },
          { type: 'action_button', action: { type: 'db_row_create', databaseId: 'db1' } },
        ],
      },
      widgets: [
        { htmlBundle: '<script>{"databaseId":"nope"}</script>', manifest: { allowedActions: [{ databaseId: 'db3' }] } },
      ],
    };
    expect(databaseIdsOf(spec)).toEqual(['db1', 'db2', 'db3']);
    expect(databaseIdsOf(null)).toEqual([]);
    expect(databaseIdsOf('nonsense')).toEqual([]);
  });
});

describe('a live database feed', () => {
  const p = (cursor: string | null, ids: string[] = []) => ({
    cursor,
    total: 3,
    rows: ids.map((id) => ({ _id: id, values: { a: 1 } }) as never),
  });

  test('asks for the next page while a page ends with a cursor, up to the cap', () => {
    expect(nextPages([undefined], 0, p('c1'))).toEqual([p('c1'), undefined]);
    expect(nextPages([p('c1'), p(null)], 0, p(null))).toEqual([p(null)]);
    const full = Array.from({ length: MAX_PAGES }, () => p('c'));
    expect(nextPages(full, MAX_PAGES - 1, p('more'))).toHaveLength(MAX_PAGES);
    // A reader that went away past the end changes nothing.
    const two = [p('c1'), p(null)];
    expect(nextPages(two, 4, undefined)).toBe(two);
  });

  test('is loading until the database and every page it asked for are in, then joins the rows', () => {
    const db = { _id: 'db1', name: 'Spend', properties: [{ id: 'a', name: 'Amount', type: 'number' }] } as never;
    expect(feedState(undefined, [p(null)]).status).toBe('loading');
    expect(feedState(db, [p('c'), undefined]).status).toBe('loading');
    expect(feedState(null, [p(null)]).status).toBe('gone');
    const ready = feedState(db, [p('c', ['r1', 'r2']), p(null, ['r3'])]);
    expect(ready.status === 'ready' && ready.snapshot.rows.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    expect(ready.status === 'ready' && ready.truncated).toBe(false);
    const capped = feedState(db, [p('c', ['r1'])]);
    expect(capped.status === 'ready' && capped.truncated).toBe(true);
  });

  test('a gone database reads as missing to the renderer, so its blocks offer a repair', () => {
    const db = { _id: 'db1', name: 'Spend', properties: [] } as never;
    const source = sourceOf({ db1: feedState(db, [p(null)]), db2: { status: 'gone' } });
    expect(source.getDatabase('db1')?.name).toBe('Spend');
    expect(source.getDatabase('db2')).toBeUndefined();
  });

  test('once read, a database keeps its rows while a later page reads again, and nothing else is held', () => {
    const db = { _id: 'db1', name: 'Spend', properties: [] } as never;
    const ready = feedState(db, [p(null)]);
    const loading = { status: 'loading' } as const;
    expect(heldState(ready, loading)).toBe(ready);
    expect(heldState(undefined, loading)).toBe(loading);
    expect(heldState(ready, { status: 'gone' })).toEqual({ status: 'gone' });
    expect(heldState(ready, { status: 'failed', message: 'x' })).toEqual({ status: 'failed', message: 'x' });
  });

  test('only a refusal that says the database is not there reads as gone', () => {
    expect(isGoneError(new ConvexError({ code: 'not_found', message: 'No such database' }))).toBe(true);
    expect(isGoneError(new ConvexError({ code: 'forbidden', message: 'No access' }))).toBe(true);
    expect(isGoneError(new ConvexError({ code: 'internal', message: 'Busy' }))).toBe(false);
    expect(isGoneError(new Error('No such database'))).toBe(false);
  });
});

describe('a page made from a database', () => {
  test('counts its rows and lists them in a table, bound by ids, and passes the checks any page does', () => {
    const spec = databasePageSpec({
      _id: 'db1',
      name: '  Deals  ',
      properties: [
        { id: 'title', type: 'title' },
        { id: 'stage', type: 'select' },
        { id: '-odd', type: 'text' },
        ...Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, type: 'number' })),
      ],
    });
    expect(checkUiPageSpec(spec).ok).toBe(true);
    expect(spec.title).toBe('Deals');
    const [kpis, table] = (spec.root as { children: { type: string; children?: unknown[] }[] }).children;
    expect(kpis.children).toEqual([
      { type: 'kpi_card', id: 'rows', title: 'Rows', databaseId: 'db1', aggregation: 'count', format: 'number' },
    ]);
    expect(table).toMatchObject({ type: 'data_table', databaseId: 'db1', title: 'Deals' });
    // A property id the spec cannot name is left out, and the table keeps to its first eight columns.
    expect((table as unknown as { propertyIds: string[] }).propertyIds).toEqual([
      'title',
      'stage',
      'p0',
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
    ]);
    expect(databaseIdsOf(spec)).toEqual(['db1']);
  });

  test('a database with no name still makes a page with a title', () => {
    const spec = databasePageSpec({ _id: 'db1', name: ' ', properties: [{ id: 'title' }] });
    expect(spec.title).toBe('Untitled database');
    expect(checkUiPageSpec(spec).ok).toBe(true);
  });
});

describe('the words for an agent', () => {
  test('name the place and the tools that make and change a page', () => {
    const prompt = agentPrompt('Website relaunch');
    expect(prompt).toContain('Website relaunch');
    expect(prompt).toContain('ui_page_create');
    expect(prompt).toContain('ui_page_update');
    expect(prompt).not.toMatch(/\u2014/);
  });
});

describe('a refusal', () => {
  test('says its code, and only a refusal has one', () => {
    expect(errorCode(new ConvexError({ code: 'conflict', message: 'Taken' }))).toBe('conflict');
    expect(errorCode(new Error('conflict'))).toBeUndefined();
    expect(errorCode(new ConvexError('plain'))).toBeUndefined();
  });
});
