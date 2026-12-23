import { describe, expect, test } from 'vitest';
import type { Doc, Id, LibraryItem } from '../shared/api';
import type { ActiveFilter } from '../src/lib/filters';
import { folderTree } from '../src/folders/model';
import { ARCHIVED, FIELD, NO_FOLDER, keepRow, libraryArgs, readFilters, writeFilters } from '../src/knowledge/filters';
import { dayWord, endingOf, itemUrl, leave, nameOf, pickOf, saidOf } from '../src/knowledge/items';
import { HIGH, blocksOf, sentences } from '../src/knowledge/picture';

/* The library: its chips become the listing's arguments and the address, "is not" chips drop rows that come back,
   and each kind has its own name, address, line of facts and small picture. */

const id = <T extends 'folders' | 'projects' | 'docs' | 'databases' | 'boards' | 'docMedia'>(s: string) => s as Id<T>;
const folder = (name: string, parentId?: string, order = 0) =>
  ({ _id: id<'folders'>(name), name, parentId: parentId ? id<'folders'>(parentId) : undefined, order, projectId: id<'projects'>('p1') }) as unknown as Doc<'folders'>;

// Brand > Guidelines, and Research beside it.
const tree = folderTree([folder('brand'), folder('guides', 'brand'), folder('research', undefined, 1)]);
const chip = (field: string, values: string[], op: ActiveFilter['op'] = 'is'): ActiveFilter => ({ field, op, values }) as ActiveFilter;

const now = new Date(2026, 11, 18, 12).getTime();
const by = { id: 'me', name: 'Ada' };
const row = { title: 'Plan', projectId: id<'projects'>('p1'), folderId: undefined, editedAt: now, madeAt: now, by };
const page = (more: object = {}) => ({ ...row, kind: 'page', id: 'd1', docType: 'note', status: 'draft', revision: 1, ...more }) as unknown as LibraryItem;
const table = (more: object = {}) => ({ ...row, kind: 'table', id: 't1', count: 2, ...more }) as unknown as LibraryItem;
const canvas = (more: object = {}) => ({ ...row, kind: 'canvas', id: 'b1', count: 6, ...more }) as unknown as LibraryItem;
const app = (more: object = {}) => ({ ...row, kind: 'app', id: 'a1', ...more }) as unknown as LibraryItem;
const file = (more: object = {}) =>
  ({ ...row, kind: 'file', id: 'f1', title: 'plan.pdf', contentType: 'application/pdf', size: 2048, page: { id: 'd9', title: 'Notes' }, ...more }) as unknown as LibraryItem;

describe('what the listing is asked for', () => {
  test('no chips ask for everything that is not archived', () => {
    expect(libraryArgs([], undefined, tree)).toEqual({});
  });

  test('kinds, a type, a status and a project pass through', () => {
    const args = libraryArgs(
      [chip(FIELD.kind, ['canvas', 'table'], 'is any of'), chip(FIELD.type, ['decision']), chip(FIELD.status, ['in_review']), chip(FIELD.project, ['p2'])],
      undefined,
      tree,
    );
    expect(args).toEqual({ kinds: ['table', 'canvas'], docType: 'decision', status: 'in_review', projectId: 'p2' });
  });

  test('"is not" a kind asks for the other kinds', () => {
    expect(libraryArgs([chip(FIELD.kind, ['file', 'app'], 'is not')], undefined, tree).kinds).toEqual(['page', 'table', 'canvas']);
  });

  test('Archived is asked as the archived flag, not a status', () => {
    expect(libraryArgs([chip(FIELD.status, [ARCHIVED])], undefined, tree)).toEqual({ archived: true });
  });

  test("a project's own Docs keeps its project whatever the Project chip says", () => {
    expect(libraryArgs([chip(FIELD.project, ['p2'])], id<'projects'>('p1'), tree).projectId).toBe('p1');
  });

  test('a folder chip asks for that folder and every folder inside it, or for what is in none', () => {
    expect(new Set(libraryArgs([chip(FIELD.folder, ['brand'])], undefined, tree).folderIds)).toEqual(new Set(['brand', 'guides']));
    expect(libraryArgs([chip(FIELD.folder, [NO_FOLDER])], undefined, tree)).toEqual({ folderId: null });
  });

  test('the other "is not" chips are never sent', () => {
    expect(libraryArgs([chip(FIELD.type, ['note'], 'is not'), chip(FIELD.folder, ['brand'], 'is not')], undefined, tree)).toEqual({});
  });
});

describe('rows an "is not" chip drops', () => {
  test('keeps everything without one', () => {
    expect(keepRow([chip(FIELD.type, ['note'])], tree)(page({ docType: 'brief' }))).toBe(true);
  });

  test('a type, a status and a project', () => {
    const keep = keepRow([chip(FIELD.type, ['note'], 'is not'), chip(FIELD.status, ['approved'], 'is not'), chip(FIELD.project, ['p2'], 'is not')], tree);
    expect(keep(page({ docType: 'brief' }))).toBe(true);
    expect(keep(page())).toBe(false);
    expect(keep(page({ docType: 'brief', status: 'approved' }))).toBe(false);
    // An approved page past its review is still approved.
    expect(keep(page({ docType: 'brief', status: 'review_overdue' }))).toBe(false);
    expect(keep(page({ docType: 'brief', projectId: 'p2' }))).toBe(false);
  });

  test('a table has no type or status to exclude', () => {
    expect(keepRow([chip(FIELD.type, ['note'], 'is not'), chip(FIELD.status, ['draft'], 'is not')], tree)(table())).toBe(true);
  });

  test('an excluded folder takes the folders inside it', () => {
    const keep = keepRow([chip(FIELD.folder, ['brand'], 'is not')], tree);
    expect(keep(page({ folderId: 'guides' }))).toBe(false);
    expect(keep(page({ folderId: 'research' }))).toBe(true);
    expect(keep(page())).toBe(true);
    expect(keepRow([chip(FIELD.folder, [NO_FOLDER], 'is not')], tree)(page())).toBe(false);
  });
});

describe('filters in the address', () => {
  test('survive the round trip, with "-" for "is not"', () => {
    const chips = [chip(FIELD.kind, ['table', 'canvas'], 'is any of'), chip(FIELD.status, ['draft'], 'is not')];
    const address = writeFilters(new URLSearchParams('tab=x'), chips, ' hall ');
    expect(address.toString()).toBe('tab=x&kind=table%2Ccanvas&status=-draft&q=+hall+');
    expect(readFilters(address)).toEqual(chips);
  });

  test('taking the last chip away leaves nothing behind', () => {
    expect(writeFilters(new URLSearchParams('kind=table&q=hall'), [], ' ').toString()).toBe('');
  });
});

describe('names, addresses and facts', () => {
  test('each kind opens where it lives, and a file opens on the page it is in', () => {
    const at = (item: LibraryItem) => itemUrl('w', item);
    expect(at(page())).toBe('/w/w/p/p1/docs/d1');
    expect(at(table({ projectId: undefined }))).toBe('/w/w/databases/t1');
    expect(at(canvas())).toBe('/w/w/p/p1/boards/b1');
    expect(at(app())).toBe('/w/w/p/p1/apps/a1');
    expect(at(file())).toBe('/w/w/p/p1/docs/d9');
  });

  test('something without a name says what it is', () => {
    expect(nameOf(page({ title: '' }))).toBe('Untitled');
    expect(nameOf(canvas({ title: '' }))).toBe('Untitled canvas');
  });

  test('an app page and a file cannot be picked to move or archive', () => {
    expect(pickOf(app())).toBeUndefined();
    expect(pickOf(file())).toBeUndefined();
    expect(pickOf(table())).toEqual({ kind: 'database', id: 't1', name: 'Plan' });
  });

  test('the line under a name counts what is in it, or says who changed it', () => {
    const day = 86_400_000;
    expect(saidOf(table({ count: 1 }), 'me', now)).toBe('1 row');
    expect(saidOf(canvas(), 'me', now)).toBe('6 cards');
    expect(saidOf(canvas({ count: 0 }), 'me', now)).toBe('Empty');
    expect(saidOf(file(), 'me', now)).toBe('2 KB, in Notes');
    expect(saidOf(file({ size: null }), 'me', now)).toBe('in Notes');
    expect(saidOf(page({ editedAt: now - day }), 'me', now)).toBe('Edited yesterday');
    expect(saidOf(page({ madeAt: now - 40 * day }), 'me', now, 'made')).toBe('Made 8 Nov');
    expect(saidOf(page({ by: { id: 'x', name: 'Claude' }, editedAt: now - 1000 }), 'me', now)).toBe('Claude, just now');
  });

  test('days are said as people say them', () => {
    expect(dayWord(now - 3 * 3_600_000, now)).toBe('today');
    expect(dayWord(new Date(2026, 11, 14, 9).getTime(), now)).toBe('Monday');
  });

  test("a file's ending comes from its name, or from its type", () => {
    expect(endingOf('plan.final.docx', '')).toBe('DOCX');
    expect(endingOf('scan', 'image/svg+xml')).toBe('SVG');
    expect(endingOf('scan', '')).toBe('FILE');
  });
});

describe('the small picture of what is inside', () => {
  const inside = (b: { x: number; y: number; w: number; h: number }) => b.x >= 0 && b.y >= 0 && b.w > 0 && b.h > 0 && b.x + b.w <= 100 && b.y + b.h <= HIGH;

  test('draws what is there and keeps it inside the frame', () => {
    const words = Array.from({ length: 200 }, (_, i) => [(['h', 'p', 'l', 'q', 'c', 'd', 'i', 't', 'e'] as const)[i % 9], 400]);
    const pictures = [
      page({ title: 'x'.repeat(400), shape: words }),
      page({ shape: [] }),
      table({ shape: { of: 'words', rows: Array.from({ length: 6 }, () => [900, 900]) } }),
      table({ shape: { of: 'bars', rows: Array.from({ length: 6 }, () => [9, 1]) } }),
      // Places and sizes on the canvas itself, which has no edges.
      canvas({ shape: [[-4000, 60, 300, 180, 36], [420, 60, 300, 180, 4], [90_000, 0, 300, 180, 0]] }),
      canvas({ shape: [[5, 5, 0, 0, 0]] }),
      canvas({ shape: [[0, 0, 1e300, 1e300, 0]] }),
      app({ shape: ['kpi_card', 'kpi_card', 'kpi_card', 'kpi_card', 'chart_block', 'data_table', 'board_view', 'calendar_view'] }),
    ].map((item) => blocksOf(item)!);
    for (const picture of [...pictures, sentences([{ letters: 900, full: 1, hot: true }, { letters: 1, full: 0.3 }, { letters: 90, full: 1 }, { letters: 0, full: 1 }])]) {
      expect(picture.length).toBeGreaterThan(0);
      expect(picture.filter((b) => !inside(b))).toEqual([]);
    }
  });

  test('a table with no rows yet still reads as a table', () => {
    expect(blocksOf(table({ count: 0, shape: { of: 'words', rows: [] } }))).toHaveLength(12);
  });

  test('a canvas keeps where its cards lie, with the largest one lit', () => {
    const [, first, second] = blocksOf(canvas({ shape: [[0, 0, 300, 180, 36], [420, 320, 600, 400, 4]] }))!;
    expect(first.x + first.w).toBeLessThan(second.x);
    expect(first.y + first.h).toBeLessThan(second.y);
    expect(second.w / first.w).toBeCloseTo(2);
    expect([first.hot, second.hot]).toEqual([undefined, true]);
  });

  test('a longer page has more lines than a short one, and a file has no picture', () => {
    const lines = (n: number) => blocksOf(page({ shape: Array.from({ length: n }, () => ['p', 40]) }))!.length;
    expect(lines(5)).toBeGreaterThan(lines(2));
    expect(blocksOf(file())).toBeUndefined();
  });
});

test('an archived item is out of the list at once, and a restored one out of the archive', () => {
  const lists = [{ workspaceId: 'w1' }, { workspaceId: 'w1', archived: true }].map((args) => ({ args, value: { page: [{ id: 'd1' }, { id: 'd2' }] } }));
  const left = () => lists.map((q) => q.value.page.map((item) => item.id));
  const store = {
    getAllQueries: () => lists,
    setQuery: (_: unknown, args: unknown, value: never) => void (lists.find((q) => q.args === args)!.value = value),
  } as never;
  leave(store, 'd1', undefined);
  expect(left()).toEqual([['d1', 'd2'], ['d1', 'd2']]);
  leave(store, 'd1', true);
  expect(left()).toEqual([['d2'], ['d1', 'd2']]);
  leave(store, 'd2', false);
  expect(left()).toEqual([['d2'], ['d1']]);
});
