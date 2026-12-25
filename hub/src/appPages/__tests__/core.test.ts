import { describe, expect, test } from 'vitest';
import { ConvexError } from 'convex/values';
import {
  agentPrompt,
  changePrompt,
  appPageUrl,
  databaseIdsOf,
  errorCode,
  isGoneError,
  isMissingFunction,
  knowledgePages,
  type AppPageSummary,
} from '../core';
import { batches, sourceOf, MAX_ASKS, type AskReply } from '../live';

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

describe('live answers', () => {
  const count = (databaseId: string, n = 0) => ({ databaseId, rows: { propertyIds: [], limit: n + 1 } });
  const reply = (over: Partial<AskReply> = {}): AskReply => ({ databases: {}, labels: {}, answers: [], ...over });

  test('ask each thing once, in calls the core takes', () => {
    expect(batches([count('a'), count('b'), count('a')])).toEqual([[count('a'), count('b')]]);
    const many = Array.from({ length: MAX_ASKS + 1 }, (_, i) => count('a', i));
    expect(batches(many).map((b) => b.length)).toEqual([MAX_ASKS, 1]);
    expect(batches([])).toEqual([]);
  });

  test('tell a database that is gone from one not asked about yet', () => {
    const source = sourceOf([{ asks: [count('gone')], reply: reply({ databases: { gone: null }, answers: [null] }) }]);
    expect(source.getDatabase('gone')).toBeUndefined();
    expect(source.isPending?.('gone')).toBe(false);
    expect(source.isPending?.('other')).toBe(true);
    const ctx = { today: '2026-12-25', locale: 'en-IN' } as const;
    expect(source.answer(count('gone'), ctx)?.matched).toBe(0);
    expect(source.answer(count('other'), ctx)).toBeUndefined();
  });

  test('name people and linked rows, and the rows they hold', () => {
    const row = { id: 'r1', title: 'Hosting', values: {} };
    const source = sourceOf(
      [
        {
          asks: [count('a')],
          reply: reply({
            databases: { a: { name: 'Spend', properties: [], rows: 3 } },
            labels: { k1: '' },
            answers: [{ matched: 1, values: [], used: [], rows: [row] }],
          }),
        },
      ],
      { m1: 'Asha' },
    );
    expect(source.getDatabase('a')).toMatchObject({ name: 'Spend', rowCount: 3, labels: { m1: 'Asha', k1: 'Untitled' } });
    expect(source.rowTitle?.('a', 'r1')).toBe('Hosting');
  });

  test('only a refusal that says the database is not there reads as gone', () => {
    expect(isGoneError(new ConvexError({ code: 'not_found', message: 'No such database' }))).toBe(true);
    expect(isGoneError(new ConvexError({ code: 'forbidden', message: 'No access' }))).toBe(true);
    expect(isGoneError(new ConvexError({ code: 'internal', message: 'Busy' }))).toBe(false);
    expect(isGoneError(new Error('No such database'))).toBe(false);
  });
});

describe('the words for an agent', () => {
  test('name the place, its project and the tools that make and change an app', () => {
    const prompt = agentPrompt('Website relaunch', 'project1');
    for (const part of ['Website relaunch', 'project1', 'ui_guide', 'ui_page_create']) expect(prompt).toContain(part);
    expect(agentPrompt('All knowledge')).not.toContain('projectId');
    expect(changePrompt('page1')).toMatch(/page1.*ui_page_get.*ui_page_update/);
    expect(prompt + changePrompt('page1')).not.toMatch(/\u2014/);
  });
});

describe('a refusal', () => {
  test('says its code, and only a refusal has one', () => {
    expect(errorCode(new ConvexError({ code: 'conflict', message: 'Taken' }))).toBe('conflict');
    expect(errorCode(new Error('conflict'))).toBeUndefined();
    expect(errorCode(new ConvexError('plain'))).toBeUndefined();
  });
});
