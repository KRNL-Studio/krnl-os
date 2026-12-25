import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { BLOCKS, DRAWINGS, PARTS, slotsOf } from '../grammar';
import { AGGREGATIONS, VALUE_FORMATS, validateUiPageSpec, walkBlocks, type UiPageSpecV1 } from '../schema';
import table from '../../../../shared/uiBlocks.json';

/*
 * Specs the Rust core judges too (krnl-api's ui_spec.rs), so an agent is told the same as the renderer would say. To
 * write them again after the table changes: WRITE_CASES=1 npx vitest run grammar.test.ts, then read the difference and
 * run the core's test.
 */
const FILE = new URL('../../../../tests/fixtures/ui-spec-cases.json', import.meta.url);

const page = (children: unknown[], more: object = {}) => ({ specVersion: 1, id: 'p', title: 'P', root: { type: 'stack', id: 'root', children }, ...more });
const over = { propertyId: 'on', last: 30, unit: 'day' };
const done = { propertyId: 'done', op: 'is_checked' };
const kpi = { type: 'kpi_card', id: 'k', title: 'Slept', databaseId: 'log', propertyId: 'slept', aggregation: 'avg', format: 'duration' };
const chart = { type: 'chart_block', id: 'c', databaseId: 'log', chartType: 'line', groupByPropertyId: 'on', valuePropertyId: 'slept', aggregation: 'avg', format: 'duration' };
const cover = (more: object) => page([], { cover: { says: [{ say: 'Hello' }], ...more } });
const figure = { name: 'won', databaseId: 'deals', aggregation: 'sum', propertyId: 'value' };
const block = (type: string, more: object) => page([{ type, id: 'b', databaseId: 'log', ...more }]);

const SPECS: Record<string, unknown> = {
  'an empty page': page([]),
  'a figure over a time, with a target': page([{ ...kpi, over, target: { value: 480, label: '8 hours', limit: true }, unit: 'a night' }]),
  'a stretch of time that is not one': page([{ ...kpi, over: { propertyId: 'on', last: 0, unit: 'fortnight', to: 'today' } }]),
  'a target and a cap that are not numbers': page([{ ...kpi, target: { value: 0, limit: false }, capTarget: { value: 'a lot', warnAt: 2, unconfirmed: false } }]),
  'parts that are not objects': page([{ ...kpi, target: 8, over: 'week', capTarget: [] }]),
  'a figure with no number': page([{ ...kpi, propertyId: undefined }]),
  'a count needs no number': page([{ ...kpi, propertyId: undefined, aggregation: 'count' }]),
  'charts of every kind': page(['bar', 'line', 'donut', 'weeks', 'trend'].map((chartType) => ({ ...chart, id: chartType, chartType, over, grain: 'day', running: true, target: { value: 5 } }))),
  'a chart that is not one': page([{ ...chart, chartType: 'pie', grain: 'minute', running: 'yes', span: 5 }]),
  'rows on lines': block('list_view', { propertyIds: ['role'], sort: [{ propertyId: 'name', direction: 'asc' }], limit: 5, faces: true, empty: 'Nobody yet', filter: done }),
  'a button on each row': page([
    { type: 'list_view', id: 'a', databaseId: 'log', filter: { propertyId: 'on', op: 'on_or_before_today' }, press: { label: 'Watered', values: { on: { start: '@today' }, done: true } } },
    { type: 'calendar_view', id: 'b', databaseId: 'log', datePropertyId: 'on', titlePropertyId: 'name', press: { label: 'Paid', values: { done: true } } },
  ]),
  'a button that sets nothing': block('list_view', { press: { label: '', values: {} } }),
  'a button that is not one': block('list_view', { press: { values: { on: { from: 1 } }, colour: 'red' } }),
  'bars in parts': page([{ ...chart, chartType: 'bar', aggregation: 'sum', splitByPropertyId: 'kind' }, { ...chart, id: 'd', splitByPropertyId: 5 }]),
  'too many details': block('list_view', { propertyIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], limit: 101 }),
  'a gallery': block('gallery_view', { captionPropertyIds: ['by', 'year'], drawingPropertyId: 'art', colourPropertyId: 'colour', ratingPropertyId: 'stars', large: true }),
  'the day and the days': page([
    { type: 'time_view', id: 'a', databaseId: 'log', shows: 'day', datePropertyId: 'when', kindPropertyId: 'kind' },
    { type: 'time_view', id: 'b', databaseId: 'log', shows: 'days', datePropertyId: 'when', days: 30, target: { from: '23:00', to: '07:00' } },
  ]),
  'times that are not times': block('time_view', { shows: 'days', datePropertyId: 'when', days: 3, target: { from: '24:00', to: '7am' } }),
  'things to log': block('log_block', { datePropertyId: 'on', entries: [{ propertyId: 'water', most: 9, unit: 'glasses' }, { propertyId: 'slept', step: 15 }] }),
  'nothing to log': block('log_block', { datePropertyId: 'on', entries: [] }),
  'what goes together': block('factors_block', { propertyId: 'slept', datePropertyId: 'on', after: 1, factors: [{ say: 'You moved', filter: { propertyId: 'moved', op: 'gte', value: 30 } }] }),
  'a comparison with nothing to compare': block('factors_block', { propertyId: 'slept', after: 1.5, factors: [{ say: '' }] }),
  'a board with totals': block('board_view', { groupByPropertyId: 'stage', cardPropertyIds: ['next'], valuePropertyId: 'value', format: 'currency_inr', sort: [{ propertyId: 'on', direction: 'asc' }] }),
  'blocks to narrow down': page([{ type: 'filter_group', id: 'f', databaseId: 'log', controls: [{ propertyId: 'kind', label: 'Which' }], search: true, children: [{ ...kpi, filter: done }] }]),
  'blocks to narrow down by nothing': page([{ type: 'filter_group', id: 'f', controls: [{}], children: {} }]),
  'a cover': cover({
    colour: '#D7263d',
    drawing: 'heart',
    says: [{ say: '{won} won', line: '{left} to go', figure: 'won', op: 'gt', value: 0 }, { say: 'Nothing yet' }],
    figures: [{ ...figure, over }, { ...figure, name: 'left', leftOf: 30, filter: done }, { name: 'last', databaseId: 'deals', showPropertyId: 'name', sort: [{ propertyId: 'on', direction: 'desc' }] }],
  }),
  'a letter and outlines': [cover({ drawing: '₹' }), cover({ drawing: { lines: [[0, 0, 10, 0, 10, 10]] } })][1],
  'a character to draw': cover({ drawing: '₹' }),
  'a colour and a drawing there are not': cover({ colour: 'red', drawing: 'unicorn' }),
  'outlines off the sheet': cover({ drawing: { lines: [[0, 0, 500, 0, 10, 10]], solid: true } }),
  'words about a figure there is not': cover({ says: [{ say: '{won} and {lost}', line: '{}', figure: 'gone' }], figures: [figure, figure] }),
  'words that go with a figure': cover({ says: [{ say: '{won} {won|deal|deals}', line: '{won||s}' }], figures: [figure] }),
  'half the words that go with a figure': cover({ says: [{ say: '{won|deal}', line: '{won|a|b|c} {lost|deal|deals}' }], figures: [figure] }),
  'a cover with nothing to say': page([], { cover: { figures: [{ name: 'a', databaseId: 'deals' }] } }),
  'a cover that is not one': page([], { cover: 'red' }),
  'a button and a widget with no name': page([{ type: 'action_button', id: 'a' }, { type: 'embedded_widget', id: 'w', bindings: {} }]),
};

const dotted = (path: (string | number)[]) => path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${p}`)).join('');
/** Every property a spec names, as the table finds them, by its place in the spec. */
function names(spec: UiPageSpecV1): string[] {
  const out: string[] = [];
  const add = (at: string, block: { type: string; press?: { values: object } }) => {
    for (const { path, field, within } of slotsOf(block)) {
      const v = within[field.name];
      const place = `${at}${dotted(path)}`;
      if (field.is === 'property') out.push(place);
      else if (field.is === 'filter') out.push(`${place}.propertyId`);
      else out.push(...(v as unknown[]).map((_, i) => (field.is === 'sort' ? `${place}[${i}].propertyId` : `${place}[${i}]`)));
    }
    // What a button writes is named by its keys. One that is gone takes the button with it, so there is no slot to choose another in.
    out.push(...Object.keys(block.press?.values ?? {}).sort().map((key) => `${at}.press.values.${key}`));
  };
  const at = new Map<unknown, string>([[spec.root, 'root']]);
  walkBlocks(spec.root, (b) => {
    if ('children' in b) b.children.forEach((c, i) => at.set(c, `${at.get(b)}.children[${i}]`));
    add(at.get(b)!, b);
  });
  return out;
}

describe('the shared table of blocks', () => {
  test('both sides judge the same specs the same way', () => {
    const cases = Object.entries(SPECS).map(([name, spec]) => {
      const clean = JSON.parse(JSON.stringify(spec)) as UiPageSpecV1;
      const r = validateUiPageSpec(clean);
      return { name, spec: clean, errors: r.ok ? [] : r.errors, ...(r.ok && !clean.cover?.figures && { names: names(clean) }) };
    });
    if (process.env.WRITE_CASES) writeFileSync(FILE, `[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]\n`);
    expect(cases).toEqual(JSON.parse(readFileSync(FILE, 'utf8')));
  });

  test('its lists are the ones the types name', () => {
    expect(table.lists.aggregations).toEqual([...AGGREGATIONS]);
    expect(table.lists.formats).toEqual([...VALUE_FORMATS]);
    for (const { fields } of [...Object.values(BLOCKS), ...Object.values(PARTS)])
      for (const f of fields) if (f.is === 'part' || f.is === 'parts') expect(PARTS[f.of as string]).toBeDefined();
  });

  test('every drawing is on its sheet', () => {
    for (const [name, lines] of Object.entries(DRAWINGS)) {
      const spec = page([], { cover: { says: [{ say: 'x' }], drawing: { lines } } });
      expect(validateUiPageSpec(spec), name).toMatchObject({ ok: true });
    }
  });
});
