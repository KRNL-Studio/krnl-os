// Every template the core ships, with its made-up rows and with none: it passes the checks any app does, each of its blocks finds what
// it reads, and its cover has something to say.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { asksOf, checkUiPageSpec, coverAsks, createStaticDataSource, resolveBlock, resolveCover, walkBlocks, type UiBlock, type UiCellValue } from '@/components/intelligent-ui';
import type { Property } from '../../../shared/databases';
import { databaseIdsOf, type TemplatePreview } from '../core';
import { exampleDay, withExamples, type TemplateExamples } from '../examples';
import { MAX_ASKS } from '../live';

const at = join(import.meta.dirname, '../../../../krnl/crates/krnl-api/src/functions/ui_templates');
const read = <T,>(...path: string[]): T => JSON.parse(readFileSync(join(at, ...path), 'utf8')) as T;
type Bundle = TemplatePreview['bundle'] & { key: string; name: string; description: string };
const versions = readdirSync(at).flatMap((file) => {
  const [, key, v] = /^(.*)_v(\d+)\.json$/.exec(file) ?? [];
  return key ? [{ key, v: Number(v), file }] : [];
});
const latest = versions.filter(({ key, v }) => !versions.some((o) => o.key === key && o.v > v));
const examplesOf = new Set(readdirSync(join(at, 'examples')).map((file) => file.replace('.json', '')));
const ctx = { today: '2026-12-25', locale: 'en-IN' as const };
const LAYOUT = ['grid', 'stack', 'tabs', 'section', 'filter_group', 'action_button', 'embedded_widget'];

/** Whether a made-up value is one its column could hold. */
function holds({ type, settings }: Property, value: UiCellValue): boolean {
  if (value === null) return true;
  const option = (id: unknown) => !!settings?.options?.some((o) => o.id === id);
  switch (type) {
    case 'number':
      return typeof value === 'number' && value >= (settings?.min ?? -Infinity) && value <= (settings?.max ?? Infinity);
    case 'checkbox':
      return typeof value === 'boolean';
    case 'date':
      return typeof value === 'string' && /^@-?\d+(T\d\d:\d\d)?(\/@-?\d+(T\d\d:\d\d)?)?$/.test(value);
    case 'select':
    case 'status':
      return option(value);
    case 'multi_select':
      return Array.isArray(value) && value.every(option);
    default:
      return typeof value === 'string';
  }
}

describe.each(latest)('$key', ({ key, file }) => {
  const bundle = read<Bundle>(file);
  // One older than covers is given its own by the core, as its page is made.
  if (existsSync(join(at, `${key}_cover.json`))) (bundle.pages[0].spec as { cover?: unknown }).cover = read(`${key}_cover.json`);
  const examples = examplesOf.has(key) ? read<TemplateExamples>('examples', `${key}.json`) : null;
  const refs = bundle.databases.map((d) => d.ref);

  test('passes the checks, reads its own tables, and says what it is', () => {
    for (const { spec } of bundle.pages) {
      const checked = checkUiPageSpec(spec);
      expect(checked.ok ? [] : checked.errors).toEqual([]);
      expect(refs).toEqual(expect.arrayContaining(databaseIdsOf(spec)));
    }
    // The core refuses an id with anything else in it.
    const ids = bundle.databases.flatMap(({ ref, properties }) => [ref, ...properties.flatMap((p) => [p.id, ...(p.settings?.options ?? []).map((o) => o.id)])]);
    expect(ids.filter((id) => !/^[a-zA-Z0-9_-]+$/.test(id))).toEqual([]);
    expect(bundle.description).toMatch(/^[A-Z₹].*\.$/);
    expect(JSON.stringify(bundle)).not.toMatch(/\u2014/);
  });

  test.runIf(examples)('its made-up rows fit its tables', () => {
    expect(Object.keys(examples!).sort()).toEqual([...refs].sort());
    for (const { ref, properties } of bundle.databases) {
      const { columns, rows } = examples![ref];
      expect(rows.length).toBeGreaterThan(0);
      const props = columns.map((id) => properties.find((p) => p.id === id)!);
      // A formula is worked out, never written down.
      expect(props.map((p) => p?.type).filter((type) => !type || type === 'formula')).toEqual([]);
      expect(rows.filter((row) => row.length !== columns.length || !row.every((v, i) => holds(props[i], v)))).toEqual([]);
    }
  });

  test.each([
    ['its made-up rows', examples ?? {}],
    ['no rows yet', {}],
  ])('every block and the cover are drawn with %s', async (_, rows) => {
    const data = createStaticDataSource(await withExamples(bundle.databases, rows, ctx.today));
    for (const { spec } of bundle.pages) {
      const checked = checkUiPageSpec(spec);
      if (!checked.ok) continue;
      const leaves: UiBlock[] = [];
      walkBlocks(checked.value.root, (b) => LAYOUT.includes(b.type) || leaves.push(b));
      const wrong = leaves.flatMap((b) => {
        const found = resolveBlock(b, data, ctx) as { status: string; warnings?: unknown[] };
        return found.status === 'ok' && !found.warnings?.length ? [] : [{ id: b.id, found }];
      });
      expect(wrong).toEqual([]);
      const { cover } = checked.value;
      // All of it goes to the core in one question.
      expect(asksOf(checked.value.root, ctx).length + coverAsks(cover, ctx).length).toBeLessThanOrEqual(MAX_ASKS);
      if (!cover) throw new Error('No cover');
      const words = resolveCover(cover, data, ctx)!;
      expect(`${words.headline} ${words.line ?? ''}`).not.toMatch(/[{}]|undefined|NaN/);
      expect(words.headline.length).toBeLessThan(48);
      // With nothing in it, it asks for the first thing and does not say that all is well. What is left of a budget is so all the same.
      if (rows !== examples && !['money', 'deals'].includes(key)) expect(words.headline).toMatch(/\?$/);
    }
  });
});

test('early in a month the made-up rows are told late in the one before, so "this month" has something in it', () => {
  expect(exampleDay('2026-12-25')).toBe('2026-12-25');
  expect(exampleDay('2026-12-15')).toBe('2026-12-15');
  expect(exampleDay('2026-12-14')).toBe('2026-11-25');
  expect(exampleDay('2027-01-01')).toBe('2026-12-25');
});
