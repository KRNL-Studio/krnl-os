import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { fullTime, shortAgo } from '../src/knowledge/time';
import { dragRef, parseRef } from '../src/folders/model';
import { keyCaps } from '../src/docs/keyCaps';

/*
 * Small things Docs relies on: short times, the ref a dragged item carries, key caps and the page's type.
 * The library's own filters and cards are in library.test.ts.
 */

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

describe('the page body type (spec 2.8, 7)', () => {
  const css = readFileSync(new URL('../src/docs/editor.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim(), body }));
  // BlockNote's own rule, `.bn-block-outer:not([data-prev-type]) > .bn-block > .bn-block-content[data-content-type="heading"]`,
  // sets bold with five classes and attributes. Ours has to outweigh it.
  const weight = (selector: string) => (selector.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length;

  test('headings keep the page weight over BlockNote bold', () => {
    const rule = rules.find((r) => r.sel.includes('.bn-block-outer') && r.sel.includes("[data-content-type='heading']") && /--font-weight-semibold:\s*var\(--doc-heading-weight\)/.test(r.body));
    expect(rule).toBeDefined();
    expect(weight(rule!.sel.split(',')[0])).toBeGreaterThan(5);
  });

  test('the leading is set on the block, where BlockNote sets 1.5', () => {
    const rule = rules.find((r) => r.sel.split(',').some((s) => s.trim().endsWith('.bn-block-outer')) && /line-height:\s*var\(--leading-relaxed\)/.test(r.body));
    expect(rule).toBeDefined();
  });
});
