import { readFileSync } from 'node:fs';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, test } from 'vitest';
import type { Doc, Id } from '../convex/_generated/dataModel';
import type { ActiveFilter } from '../src/lib/filters';
import { ARCHIVED, FIELD, NO_FOLDER, keepRow, knowledgeArgs, narrows } from '../src/knowledge/filters';
import { fullTime, shortAgo } from '../src/knowledge/time';
import { dragRef, folderTree, parseRef } from '../src/folders/model';
import { hasProperties } from '../src/docs/DocProperties';
import { keyCaps } from '../src/docs/keyCaps';
import { KEEP_STATUS, Meta } from '../src/knowledge/rows';

/*
 * The Knowledge list (docs/design/kernel-ui-spec.md 7): its header's chips become the listing's arguments, "is not"
 * chips are applied to the rows that come back, row times are short, and a dragged row carries one JSON ref.
 */

const id = <T extends 'folders' | 'projects'>(s: string) => s as Id<T>;
const folder = (name: string, parentId?: string, order = 0) =>
  ({ _id: id<'folders'>(name), name, parentId: parentId ? id<'folders'>(parentId) : undefined, order, projectId: id<'projects'>('p1') }) as unknown as Doc<'folders'>;

// Brand > Guidelines, and Research beside it.
const tree = folderTree([folder('brand'), folder('guides', 'brand'), folder('research', undefined, 1)]);
const chip = (field: string, values: string[], op: ActiveFilter['op'] = 'is'): ActiveFilter => ({ field, op, values }) as ActiveFilter;

describe('knowledgeArgs', () => {
  test('no chips ask for every live page', () => {
    expect(knowledgeArgs([], undefined, tree)).toEqual({
      docType: undefined,
      status: undefined,
      archived: false,
      projectId: undefined,
      folderIds: undefined,
      q: undefined,
    });
  });

  test('type, status and project chips pass through', () => {
    const args = knowledgeArgs([chip(FIELD.type, ['decision']), chip(FIELD.status, ['in_review']), chip(FIELD.project, ['p2'])], undefined, tree);
    expect(args).toMatchObject({ docType: 'decision', status: 'in_review', archived: false, projectId: 'p2' });
  });

  test('Archived is asked as the archived flag, not a status', () => {
    expect(knowledgeArgs([chip(FIELD.status, [ARCHIVED])], undefined, tree)).toMatchObject({ status: undefined, archived: true });
  });

  test("a project's own Knowledge keeps its project whatever the Project chip says", () => {
    expect(knowledgeArgs([chip(FIELD.project, ['p2'])], id<'projects'>('p1'), tree).projectId).toBe('p1');
  });

  test('a folder chip asks for that folder and every folder inside it', () => {
    expect(new Set(knowledgeArgs([chip(FIELD.folder, ['brand'])], undefined, tree).folderIds)).toEqual(new Set(['brand', 'guides']));
    expect(knowledgeArgs([chip(FIELD.folder, [NO_FOLDER])], undefined, tree).folderIds).toBeNull();
  });

  test('"is not" chips are never sent to the listing', () => {
    expect(knowledgeArgs([chip(FIELD.type, ['note'], 'is not'), chip(FIELD.folder, ['brand'], 'is not')], undefined, tree)).toMatchObject({
      docType: undefined,
      folderIds: undefined,
    });
  });

  test('text is trimmed, and blank text is no search', () => {
    expect(knowledgeArgs([chip(FIELD.text, ['  plan '])], undefined, tree).q).toBe('plan');
    expect(knowledgeArgs([chip(FIELD.text, ['   '])], undefined, tree).q).toBeUndefined();
  });
});

describe('keepRow', () => {
  test('keeps everything with no "is not" chip', () => {
    expect(keepRow([chip(FIELD.type, ['note'])], tree)({ docType: 'brief' })).toBe(true);
  });

  test('drops a row whose type, status or project is excluded', () => {
    const keep = keepRow([chip(FIELD.type, ['note'], 'is not'), chip(FIELD.status, ['approved'], 'is not'), chip(FIELD.project, ['p2'], 'is not')], tree);
    expect(keep({ docType: 'brief', status: 'draft' })).toBe(true);
    expect(keep({})).toBe(false); // no type reads as a note
    expect(keep({ docType: 'brief', status: 'approved' })).toBe(false);
    expect(keep({ docType: 'brief', projectId: id<'projects'>('p2') })).toBe(false);
  });

  test('a database has no type or status to exclude', () => {
    const keep = keepRow([chip(FIELD.type, ['note'], 'is not'), chip(FIELD.status, ['draft'], 'is not')], tree);
    expect(keep({ kind: 'database' })).toBe(true);
  });

  test('an excluded folder takes the folders inside it, and a subpage goes by its top page', () => {
    const keep = keepRow([chip(FIELD.folder, ['brand'], 'is not')], tree);
    expect(keep({ folderId: id<'folders'>('guides') })).toBe(false);
    expect(keep({ effectiveFolderId: id<'folders'>('brand') })).toBe(false);
    expect(keep({ folderId: id<'folders'>('research') })).toBe(true);
    expect(keep({})).toBe(true);
    expect(keepRow([chip(FIELD.folder, [NO_FOLDER], 'is not')], tree)({})).toBe(false);
  });

  test('Archived is excluded as a status', () => {
    expect(keepRow([chip(FIELD.status, [ARCHIVED], 'is not')], tree)({ archived: true, status: 'draft' })).toBe(false);
  });
});

test('only chips other than text make the list flat', () => {
  expect(narrows([chip(FIELD.text, ['plan'])])).toBe(false);
  expect(narrows([chip(FIELD.type, ['note'])])).toBe(true);
});

describe('shortAgo', () => {
  const now = Date.UTC(2026, 11, 5, 12, 0);
  test('steps from now to minutes, hours, days and a date', () => {
    expect(shortAgo(now - 20_000, now)).toBe('just now');
    expect(shortAgo(now - 5 * 60_000, now)).toBe('5m');
    expect(shortAgo(now - 3 * 3_600_000, now)).toBe('3h');
    expect(shortAgo(now - 4 * 86_400_000, now)).toBe('4d');
    expect(shortAgo(Date.UTC(2026, 10, 20, 12), now)).toBe('20 Nov');
    expect(shortAgo(Date.UTC(2025, 10, 20, 12), now)).toBe('20 Nov 2025');
  });
  test('the full time names the date', () => {
    expect(fullTime(now)).toContain('2026');
  });
});

describe('drag refs', () => {
  test('a ref survives the round trip', () => {
    const item = { kind: 'doc' as const, id: 'd1', projectId: 'p1' };
    expect(parseRef(dragRef(item))).toEqual(item);
  });
  test('anything else is not ours', () => {
    expect(parseRef(null)).toBeNull();
    expect(parseRef('not json')).toBeNull();
    expect(parseRef(JSON.stringify({ kind: 'doc', id: 'd1' }))).toBeNull();
  });
});

test("the slash menu's shortcuts read as key caps", () => {
  expect(keyCaps('⌘-Alt-0', true)).toBe('⌘⌥0');
  expect(keyCaps('⌘-Shift-7', true)).toBe('⌘⇧7');
  expect(keyCaps('Ctrl-Alt-1', false)).toBe('Ctrl+Alt+1');
  expect(keyCaps('Mod-Shift-8', false)).toBe('Ctrl+Shift+8');
  expect(keyCaps(undefined)).toBeUndefined();
});

test('properties start open only when one is set beyond the defaults', () => {
  expect(hasProperties({})).toBe(false);
  expect(hasProperties({ docType: 'note', status: 'draft', tags: [] })).toBe(false);
  expect(hasProperties({ docType: 'decision' })).toBe(true);
  expect(hasProperties({ status: 'approved' })).toBe(true);
  expect(hasProperties({ tags: ['ops'] })).toBe(true);
  expect(hasProperties({ reviewDueAt: 1 })).toBe(true);
});

test('a status alone is the whole meta, so the list keeps it whole and the title truncates', () => {
  const status = createElement('span', { 'data-status': 'approved' }, 'Approved');
  expect(Meta({ status })).toBe(status);
  expect(Meta({ place: '', status })).toBe(status);
  expect(Meta({})).toBeNull();
  const both = Meta({ place: 'Launch · Research', status }) as ReactElement<{ children: ReactNode[] }>;
  expect(both.props.children).toHaveLength(2);
  expect(KEEP_STATUS).toContain('has(>[data-status])');
});

describe('the page body type (spec 2.8, 7)', () => {
  const css = readFileSync(new URL('../src/docs/editor.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim(), body }));
  // BlockNote's own rule, `.bn-block-outer:not([data-prev-type]) > .bn-block > .bn-block-content[data-content-type="heading"]`,
  // sets bold with five classes and attributes. Ours has to outweigh it.
  const weight = (selector: string) => (selector.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length;

  test('headings are 600 over BlockNote bold', () => {
    const rule = rules.find((r) => r.sel.includes('.bn-block-outer') && r.sel.includes("[data-content-type='heading']") && /font-weight:\s*600/.test(r.body));
    expect(rule).toBeDefined();
    expect(weight(rule!.sel.split(',')[0])).toBeGreaterThan(5);
  });

  test('prose lines are 24 px on the block, where BlockNote sets 1.5', () => {
    const rule = rules.find((r) => r.sel.split(',').some((s) => s.trim().endsWith('.bn-block-outer')) && /line-height:\s*1\.5rem/.test(r.body));
    expect(rule).toBeDefined();
  });
});
