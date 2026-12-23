import { describe, expect, test } from 'vitest';
import { describeAction } from '../actionText';
import { donutShares } from '../blocks/chartMath';
import {
  aggregate,
  collectBrokenBindings,
  createStaticDataSource,
  filterFits,
  formatValue,
  matchesFilter,
  propertySlots,
  repairBinding,
  resolveBoard,
  resolveCalendar,
  resolveChart,
  resolveKpi,
  resolveTable,
  resolveWidgetReads,
  snapshotFromKrnl,
  type ResolveContext,
  type UiDatabaseSnapshot,
} from '../resolve';
import { findBlock, type ChartBlock, type DataTableBlock, type KpiCardBlock, type UiBlock, type UiWidgetManifestV1 } from '../schema';
import { BURN_DB, BURN_PROPS as P, burnRunwayGaugeWidget, burnTrackerSampleData, burnTrackerTemplateV1 } from '../templates/burnTracker';

const TODAY = '2026-11-24';
const ctx: ResolveContext = { today: TODAY, locale: 'en-IN' };
const sample = () => burnTrackerSampleData(TODAY);
const block = <T extends UiBlock['type']>(id: string) => findBlock(burnTrackerTemplateV1, id) as Extract<UiBlock, { type: T }>;
const withExpenses = (change: (db: UiDatabaseSnapshot) => UiDatabaseSnapshot | undefined) => {
  const [expenses, ...rest] = sample();
  return createStaticDataSource([change(expenses), ...rest].filter((d): d is UiDatabaseSnapshot => !!d));
};

describe('formatValue', () => {
  test('rupees group the Indian way and drop paise on whole amounts', () => {
    expect(formatValue(123456, 'currency_inr')).toBe('₹1,23,456');
    expect(formatValue(12345678, 'currency_inr')).toBe('₹1,23,45,678');
    expect(formatValue(1234.5, 'currency_inr')).toBe('₹1,234.50');
  });

  test('dollars group the US way', () => {
    expect(formatValue(123456, 'currency_usd')).toBe('$123,456');
    expect(formatValue(1234567.891, 'currency_usd')).toBe('$1,234,567.89');
  });

  test('numbers follow the locale and percent takes a share', () => {
    expect(formatValue(1234567, 'number', 'en-IN')).toBe('12,34,567');
    expect(formatValue(1234567, 'number', 'en-US')).toBe('1,234,567');
    expect(formatValue(0.425, 'percent')).toBe('42.5%');
    expect(formatValue(null, 'currency_inr')).toBe('No data');
  });
});

describe('aggregations', () => {
  const rows = [10, 20.5, null, 30].map((n, i) => ({ id: `r${i}`, values: { n } }));
  test.each([
    ['count', 4],
    ['sum', 60.5],
    ['avg', 60.5 / 3],
    ['min', 10],
    ['max', 30],
  ] as const)('%s', (aggregation, expected) => {
    expect(aggregate(rows, aggregation === 'count' ? undefined : 'n', aggregation)).toBe(expected);
  });

  test('count with a property counts filled values only; avg of nothing is null', () => {
    expect(aggregate(rows, 'n', 'count')).toBe(3);
    expect(aggregate([], 'n', 'avg')).toBeNull();
    expect(aggregate([], 'n', 'sum')).toBe(0);
  });

  test('sums money without floating point noise', () => {
    expect(aggregate([0.1, 0.2].map((n, i) => ({ id: String(i), values: { n } })), 'n', 'sum')).toBe(0.3);
  });
});

describe('the burn tracker on sample data', () => {
  const data = createStaticDataSource(sample());

  test('a starting cap gives no advice until confirmed', () => {
    const r = resolveKpi(block<'kpi_card'>('kpi_month_spend'), data, ctx);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.data.formatted).toBe('₹2,60,000');
    expect(r.data.cap).toBeUndefined();
    const confirmed = resolveKpi({ ...block<'kpi_card'>('kpi_month_spend'), capTarget: { value: 300000 } }, data, ctx);
    expect(confirmed.status === 'ok' && confirmed.data.cap).toMatchObject({ state: 'warning', remaining: '₹40,000 left' });
  });

  test('a month over the cap is a breach', () => {
    const over: KpiCardBlock = { ...block<'kpi_card'>('kpi_month_spend'), capTarget: { value: 200_000 } };
    const r = resolveKpi(over, data, ctx);
    expect(r.status === 'ok' && r.data.cap).toMatchObject({ state: 'breach', remaining: '₹60,000 over' });
  });

  test('last month, subscriptions and the count', () => {
    const value = (id: string) => {
      const r = resolveKpi(block<'kpi_card'>(id), data, ctx);
      return r.status === 'ok' ? r.data.formatted : r.status;
    };
    expect(value('kpi_last_month')).toBe('₹2,36,700');
    expect(value('kpi_recurring')).toBe('₹1,04,400');
    expect(value('kpi_count')).toBe('8');
  });

  test('the ledger is this month, newest first, with a total', () => {
    const r = resolveTable(block<'data_table'>('table_expenses'), data, ctx);
    if (r.status !== 'ok') throw new Error('broken');
    expect(r.data.columns.map((c) => c.name)).toEqual(['Name', 'Provider', 'Category', 'Date', 'Amount']);
    expect(r.data.rowCount).toBe(8);
    expect(r.data.groups[0].rows[0].cells[P.item]).toBe('AI subscriptions');
    expect(r.data.groups[0].rows[0].cells[P.date]).toBe('23 Nov 2026');
    expect(r.data.groups[0].rows[0].cells[P.category]).toBe('Software');
    expect(r.data.totals?.[P.amount]).toBe('₹2,60,000');
  });

  test('a grouped table has subtotals per group', () => {
    const r = resolveTable({ ...block<'data_table'>('table_expenses'), groupByPropertyId: P.category }, data, ctx);
    if (r.status !== 'ok') throw new Error('broken');
    expect(r.data.groups.map((g) => [g.label, g.totals?.[P.amount]])).toEqual([
      ['Infrastructure', '₹76,500'],
      ['Software', '₹23,300'],
      ['Team', '₹95,200'],
      ['Marketing', '₹44,800'],
      ['Other', '₹20,200'],
    ]);
  });

  test('the board groups by category in option order', () => {
    const r = resolveBoard(block<'board_view'>('board_categories'), data, ctx);
    if (r.status !== 'ok') throw new Error('broken');
    expect(r.data.columns.map((c) => `${c.label}:${c.cards.length}`)).toEqual(['Infrastructure:3', 'Software:2', 'Team:1', 'Marketing:1', 'Other:1']);
    expect(r.data.columns[0].cards[0].fields.map((f) => f.name)).toEqual(['Amount', 'Date']);
  });

  test('renewals bucket into overdue, today, the next 7 days and later, without cancelled ones', () => {
    const r = resolveCalendar(block<'calendar_view'>('calendar_renewals'), data, ctx);
    if (r.status !== 'ok') throw new Error('broken');
    expect(r.data.buckets.map((b) => [b.key, b.entries.map((e) => e.title)])).toEqual([
      ['overdue', ['krnl.studio domain']],
      ['today', ['Amazon Web Services']],
      ['week', ['Figma', 'Linear']],
      ['later', ['Anthropic', 'WeWork']],
    ]);
    expect(r.data.buckets[2].entries[1]).toMatchObject({ relative: 'In 5 days', badge: { text: 'Trial' } });
  });

  test('charts: spend by category and the monthly burn', () => {
    const bars = resolveChart(block<'chart_block'>('chart_by_category'), data, ctx);
    const line = resolveChart(block<'chart_block'>('chart_monthly'), data, ctx);
    if (bars.status !== 'ok' || line.status !== 'ok') throw new Error('broken');
    expect(bars.data.series.find((s) => s.label === 'Team')?.formatted).toBe('₹95,200');
    expect(bars.data.formattedTotal).toBe('₹2,60,000');
    expect(line.data.series.map((s) => s.label)).toEqual(['Jun 2026', 'Jul 2026', 'Aug 2026', 'Sep 2026', 'Oct 2026', 'Nov 2026']);
    expect(line.data.series[line.data.series.length - 1]?.formatted).toBe('₹2,60,000');
  });

  test('nothing is broken', () => {
    expect(collectBrokenBindings(burnTrackerTemplateV1, data, ctx)).toEqual([]);
  });
});

describe('rows an AI made an app for', () => {
  const db = (rows: UiDatabaseSnapshot['rows'], labels?: Record<string, string>): UiDatabaseSnapshot => ({
    id: 'log',
    name: 'Sleep',
    properties: [
      { id: 'name', name: 'Name', type: 'title' },
      { id: 'on', name: 'Date', type: 'date' },
      { id: 'n', name: 'Hours', type: 'number' },
      { id: 'client', name: 'Client', type: 'relation' },
      {
        id: 'st',
        name: 'Status',
        type: 'status',
        settings: { options: [{ id: 'o1', name: 'To do', color: 'gray', group: 'todo' }, { id: 'o2', name: 'Done', color: 'gray', group: 'done' }] },
      },
    ] as UiDatabaseSnapshot['properties'],
    rows,
    labels,
  });
  const nights = (days: Record<string, number | null>) =>
    createStaticDataSource([db(Object.entries(days).map(([on, n], i) => ({ id: `r${i}`, values: { name: `Night ${i}`, on, n } })))]);
  const line = (over: Partial<ChartBlock> = {}): ChartBlock => ({
    type: 'chart_block', id: 'c', databaseId: 'log', chartType: 'line', groupByPropertyId: 'on', valuePropertyId: 'n', aggregation: 'avg', format: 'number', ...over,
  });
  const drawn = (data: ReturnType<typeof nights>, over: Partial<ChartBlock> = {}) => {
    const r = resolveChart(line(over), data, ctx);
    if (r.status !== 'ok') throw new Error('expected a chart');
    return r.data;
  };
  const past = (value: number) => ({ propertyId: 'on', op: 'within_past_days', value }) as const;

  test('a chart of the past month draws days, of the past quarter weeks, and of all time months', () => {
    const data = nights({ '2026-11-09': 6, '2026-11-20': 7, '2026-11-24': 8 });
    expect(drawn(data, { filter: past(30) }).series.map((p) => p.label)).toEqual(['9 Nov', '20 Nov', '24 Nov']);
    expect(drawn(data, { filter: { op: 'and', filters: [past(90), { propertyId: 'n', op: 'gt', value: 1 }] } }).series.map((p) => [p.label, p.value])).toEqual([
      ['Week of 9 Nov', 6],
      ['Week of 16 Nov', 7],
      ['Week of 23 Nov', 8],
    ]);
    expect(drawn(data).series.map((p) => p.label)).toEqual(['Nov 2026']);
    // Fourteen bars fit a card and thirty do not, so a bar chart of a month is by week.
    expect(drawn(data, { chartType: 'bar', filter: past(30) }).series[0].label).toBe('Week of 9 Nov');
  });

  test('a day with nothing logged is 0 in a total, up to today, and is not a point in an average', () => {
    const data = nights({ '2026-11-20': 7, '2026-11-21': null, '2026-11-22': 8 });
    const total = drawn(data, { aggregation: 'sum', filter: past(7) });
    expect(total.series.map((p) => [p.label, p.value])).toEqual([['20 Nov', 7], ['21 Nov', 0], ['22 Nov', 8], ['23 Nov', 0], ['24 Nov', 0]]);
    const average = drawn(data, { filter: past(7) });
    expect(average.series.map((p) => [p.label, p.value])).toEqual([['20 Nov', 7], ['22 Nov', 8]]);
    // Points stand where they fall in time.
    expect(average.series[1].at! - average.series[0].at!).toBe(2);
  });

  test('an average is drawn between its own ends, a total from 0, and each says what it is', () => {
    const data = nights({ '2026-11-20': 71, '2026-11-24': 73 });
    expect(drawn(data, { filter: past(7) })).toMatchObject({ scale: { low: 71, high: 73, lowText: '71', highText: '73' }, totalWord: 'Average', formattedTotal: '72' });
    expect(drawn(data, { aggregation: 'sum', filter: past(7) })).toMatchObject({ scale: { low: 0, high: 73 }, totalWord: 'Total' });
  });

  test('a year of months keeps the latest twelve, with none folded into Other', () => {
    const months = Array.from({ length: 14 }, (_, i) => [`${2025 + Math.floor((i + 9) / 12)}-${String(((i + 9) % 12) + 1).padStart(2, '0')}-05`, 1] as const);
    const bars = drawn(nights(Object.fromEntries(months)), { chartType: 'bar', aggregation: 'sum' });
    expect(bars.series.map((p) => p.label)).toEqual(expect.arrayContaining(['Dec 2025', 'Nov 2026']));
    expect(bars.series).toHaveLength(12);
  });

  test('a number reads as it does in its database, so a year has no comma', () => {
    const shown = (settings?: Record<string, unknown>) => {
      const properties = [{ id: 'y', name: 'Year', type: 'number', settings }] as UiDatabaseSnapshot['properties'];
      const data = createStaticDataSource([{ id: 'films', name: 'Films', properties, rows: [{ id: 'r', values: { y: 2023 } }] }]);
      const r = resolveTable({ type: 'data_table', id: 't', databaseId: 'films', propertyIds: ['y'] }, data, ctx);
      return r.status === 'ok' && r.data.groups[0].rows[0].cells.y;
    };
    expect(shown()).toBe('2023');
    expect(shown({ format: 'plain' })).toBe('2023');
    expect(shown({ format: 'comma' })).toBe('2,023');
    expect(shown({ format: 'currency', currency: '₹' })).toBe('₹2,023');
  });

  test('a figure without a caption says in words what it was worked out from', () => {
    const caption = (block: Partial<KpiCardBlock>, rows: Record<string, number | null> = { '2026-11-20': 7, '2026-11-22': 8 }) => {
      const r = resolveKpi({ type: 'kpi_card', id: 'k', title: 'K', databaseId: 'log', propertyId: 'n', aggregation: 'avg', format: 'number', ...block }, nights(rows), ctx);
      return r.status === 'ok' && r.data.caption;
    };
    expect(caption({})).toBe('Average of 2 rows');
    expect(caption({ aggregation: 'max' })).toBe('Highest of 2 rows');
    expect(caption({ aggregation: 'count', propertyId: undefined })).toBe('Sleep');
    expect(caption({ filter: { propertyId: 'n', op: 'gt', value: 99 } })).toBe('No rows match');
    expect(caption({}, {})).toBe('No rows yet');
    // A row with nothing in the property is not in the figure.
    const gaps = { '2026-11-20': 7, '2026-11-21': null, '2026-11-22': 8, '2026-11-23': null };
    for (const [aggregation, words] of [['avg', 'Average'], ['sum', 'Total'], ['min', 'Lowest'], ['max', 'Highest']] as const)
      expect(caption({ aggregation }, gaps)).toBe(`${words} of 2 rows`);
    expect(caption({}, { '2026-11-20': null })).toBe('No values yet');
    expect(caption({ caption: 'This week' })).toBe('This week');
  });

  test('a linked row shows its title, and one the reader may not open is counted, never shown by its id', () => {
    const snapshot = snapshotFromKrnl(
      { _id: 'log', name: 'Sleep', properties: db([]).properties },
      [{ _id: 'r1', values: { name: 'Site', client: ['k1', 'k2'] }, relations: { client: { rows: [{ id: 'k1', title: 'Fern & Co' }] } } }],
    );
    const r = resolveTable({ type: 'data_table', id: 't', databaseId: snapshot.id, propertyIds: ['client'] }, { getDatabase: () => snapshot }, ctx);
    expect(r.status === 'ok' && r.data.groups[0].rows[0].cells.client).toBe('Fern & Co, 1 restricted');
  });

  test('a row that is done is not overdue once its day has passed', () => {
    const rows = [['Call', 'o1'], ['Invoice', 'o2']].map(([name, st], i) => ({ id: `r${i}`, values: { name, st, on: '2026-11-20' } }));
    const block = { type: 'calendar_view', id: 'c', databaseId: 'log', datePropertyId: 'on', titlePropertyId: 'name' } as const;
    const titles = (today: string) => {
      const r = resolveCalendar(block, createStaticDataSource([db(rows)]), { ...ctx, today });
      return r.status === 'ok' && r.data.buckets.map((b) => [b.key, b.entries.map((e) => e.title)]);
    };
    expect(titles('2026-11-24')).toEqual([['overdue', ['Call']]]);
    expect(titles('2026-11-20')).toEqual([['today', ['Call', 'Invoice']]]);
  });
});

describe('filters', () => {
  test('the past 7 days are today and the six before it', () => {
    const kept = (value: number) =>
      ['2026-11-17', '2026-11-18', '2026-11-24', '2026-11-25'].filter((d) =>
        matchesFilter({ id: 'r', values: { d } }, { propertyId: 'd', op: 'within_past_days', value }, { ...ctx, today: '2026-11-24' }),
      );
    expect(kept(7)).toEqual(['2026-11-18', '2026-11-24']);
    expect(kept(8)).toEqual(['2026-11-17', '2026-11-18', '2026-11-24']);
    expect(kept(0)).toEqual(['2026-11-24']);
  });
  const row = { id: 'r', values: { d: '2026-11-03', n: 5, s: 'opt_a', m: ['x', 'y'], c: true, t: 'Cloud Hosting' } };
  test.each([
    [{ propertyId: 'd', op: 'in_current_month' }, true],
    [{ propertyId: 'd', op: 'in_previous_month' }, false],
    [{ propertyId: 'd', op: 'within_past_days', value: 30 }, true],
    [{ propertyId: 'd', op: 'within_next_days', value: 30 }, false],
    [{ propertyId: 'd', op: 'before_today' }, true],
    [{ propertyId: 'n', op: 'gte', value: 5 }, true],
    [{ propertyId: 'n', op: 'lt', value: 5 }, false],
    [{ propertyId: 's', op: 'any_of', value: ['opt_a', 'opt_b'] }, true],
    [{ propertyId: 's', op: 'none_of', value: ['opt_a'] }, false],
    [{ propertyId: 'm', op: 'equals', value: 'y' }, true],
    [{ propertyId: 't', op: 'contains', value: 'hosting' }, true],
    [{ propertyId: 'c', op: 'is_checked' }, true],
    [{ propertyId: 'missing', op: 'empty' }, true],
    [{ op: 'or', filters: [{ propertyId: 'n', op: 'gt', value: 10 }, { propertyId: 'c', op: 'is_checked' }] }, true],
    [{ op: 'and', filters: [{ propertyId: 'n', op: 'gt', value: 10 }, { propertyId: 'c', op: 'is_checked' }] }, false],
  ] as const)('%j is %s', (filter, expected) => {
    expect(matchesFilter(row, filter as never, ctx)).toBe(expected);
  });
});

describe('schema drift', () => {
  test('a renamed property shows its live name, because bindings use ids', () => {
    const data = withExpenses((db) => ({ ...db, properties: db.properties.map((p) => (p.id === P.amount ? { ...p, name: 'Spend (INR)' } : p)) }));
    const r = resolveTable(block<'data_table'>('table_expenses'), data, ctx);
    expect(r.status === 'ok' && r.data.columns.map((c) => c.name)).toContain('Spend (INR)');
    const kpi = resolveKpi(block<'kpi_card'>('kpi_month_spend'), data, ctx);
    expect(kpi.status === 'ok' && kpi.data.propertyName).toBe('Spend (INR)');
  });

  test('a deleted value property is a broken binding with the properties that could replace it', () => {
    const data = withExpenses((db) => ({
      ...db,
      properties: [...db.properties.filter((p) => p.id !== P.amount && p.id !== P.amountUsd), { id: 'p_tax', name: 'Tax', type: 'number' }],
    }));
    const r = resolveKpi(block<'kpi_card'>('kpi_month_spend'), data, ctx);
    expect(r.status).toBe('broken');
    if (r.status !== 'broken') return;
    expect(r.broken).toEqual([
      expect.objectContaining({
        blockId: 'kpi_month_spend',
        path: ['propertyId'],
        reason: 'property_missing',
        propertyId: P.amount,
        databaseName: 'Expenses',
        replacements: [{ propertyId: 'p_tax', name: 'Tax', type: 'number' }],
        required: true,
      }),
    ]);
  });

  test('a property whose type changed no longer fits as a value', () => {
    const data = withExpenses((db) => ({ ...db, properties: db.properties.map((p) => (p.id === P.amount ? { ...p, type: 'text' as const } : p)) }));
    const r = resolveChart(block<'chart_block'>('chart_by_category'), data, ctx);
    expect(r.status === 'broken' && r.broken[0]).toMatchObject({ reason: 'property_incompatible', propertyName: 'Amount', propertyType: 'text' });
  });

  test('a deleted database is reported, not thrown', () => {
    const data = withExpenses(() => undefined);
    const r = resolveKpi(block<'kpi_card'>('kpi_month_spend'), data, ctx);
    expect(r.status === 'broken' && r.broken[0]).toMatchObject({ reason: 'database_missing', databaseId: BURN_DB.expenses });
  });

  test('a deleted column hides itself and leaves a warning', () => {
    const data = withExpenses((db) => ({ ...db, properties: db.properties.filter((p) => p.id !== P.vendor) }));
    const r = resolveTable(block<'data_table'>('table_expenses'), data, ctx);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.data.columns.map((c) => c.propertyId)).not.toContain(P.vendor);
    expect(r.warnings).toEqual([expect.objectContaining({ path: ['propertyIds', 1], required: false })]);
  });

  test('a filter on a deleted property breaks the block instead of matching every row', () => {
    const data = withExpenses((db) => ({ ...db, properties: db.properties.filter((p) => p.id !== P.date) }));
    const r = resolveKpi(block<'kpi_card'>('kpi_month_spend'), data, ctx);
    expect(r.status === 'broken' && r.broken.map((b) => b.path)).toEqual([['filter', 'propertyId']]);
  });

  test('repairBinding points the binding at the replacement, and the block resolves again', () => {
    const data = withExpenses((db) => ({
      ...db,
      properties: db.properties.map((p) => (p.id === P.amount ? { ...p, id: 'p_amount_v2' } : p)),
      rows: db.rows.map((r) => ({ ...r, values: { ...r.values, p_amount_v2: r.values[P.amount] } })),
    }));
    const broken = collectBrokenBindings(burnTrackerTemplateV1, data, ctx);
    expect(broken.length).toBeGreaterThan(0);
    let spec = burnTrackerTemplateV1;
    for (const b of broken) spec = repairBinding(spec, { blockId: b.blockId, path: b.path, propertyId: 'p_amount_v2' })!;
    expect(collectBrokenBindings(spec, data, ctx)).toEqual([]);
    const r = resolveKpi(findBlock(spec, 'kpi_month_spend') as KpiCardBlock, data, ctx);
    expect(r.status === 'ok' && r.data.formatted).toBe('₹2,60,000');
    // The template itself is untouched.
    expect((findBlock(burnTrackerTemplateV1, 'kpi_month_spend') as KpiCardBlock).propertyId).toBe(P.amount);
  });
});

describe('widget reads', () => {
  const widgetBlock = block<'embedded_widget'>('widget_runway');

  test('deliver exactly the declared reads, with only the bound columns', () => {
    const r = resolveWidgetReads(widgetBlock.id, burnRunwayGaugeWidget.manifest, widgetBlock.bindings, createStaticDataSource(sample()), ctx);
    expect(Object.keys(r.reads).sort()).toEqual(['cashInBank', 'expenses', 'hardCap', 'monthSpend']);
    expect(r.reads.monthSpend).toMatchObject({ kind: 'aggregate', value: 260_000, formatted: '₹2,60,000' });
    // The template invents no cash in the bank: the person adds it.
    expect(r.reads.cashInBank).toMatchObject({ kind: 'value', value: null });
    const expenses = r.reads.expenses;
    if (expenses?.kind !== 'rows') throw new Error('expected rows');
    expect(expenses.columns.map((c) => c.propertyId)).toEqual([P.item, P.amount, P.date]);
    expect(Object.keys(expenses.rows[0].values)).toEqual([P.item, P.amount, P.date]);
    expect(JSON.stringify(expenses)).not.toContain('Amazon Web Services'); // the vendor column was not bound
    expect(r.deliveredRowIds.get(BURN_DB.expenses)?.size).toBe(expenses.rows.length);
  });

  test('drop bindings the manifest does not declare', () => {
    const bindings = { ...widgetBlock.bindings, salaries: { kind: 'rows' as const, databaseId: BURN_DB.subscriptions, propertyIds: [P.owner] } };
    const r = resolveWidgetReads(widgetBlock.id, burnRunwayGaugeWidget.manifest, bindings, createStaticDataSource(sample()), ctx);
    expect(r.undeclared).toEqual(['salaries']);
    expect(r.reads).not.toHaveProperty('salaries');
    expect(r.deliveredRowIds.has(BURN_DB.subscriptions)).toBe(false);
  });
});

test('snapshotFromKrnl leaves archived rows out', () => {
  const snap = snapshotFromKrnl({ _id: 'db', name: 'D', properties: [] }, [
    { _id: 'a', values: {}, archived: false },
    { _id: 'b', values: {}, archived: true },
  ]);
  expect(snap.rows.map((r) => r.id)).toEqual(['a']);
});

describe('repairs never make an invalid spec', () => {
  // The ledger shows item, vendor, category, date and amount. Vendor is deleted.
  const noVendor = () => withExpenses((db) => ({ ...db, properties: db.properties.filter((p) => p.id !== P.vendor) }));

  test('a column repair offers no property that is already another column of the table', () => {
    const r = resolveTable(block<'data_table'>('table_expenses'), noVendor(), ctx);
    const vendor = r.warnings.find((w) => w.path.join('.') === 'propertyIds.1')!;
    for (const taken of [P.item, P.category, P.date, P.amount]) expect(vendor.replacements.map((x) => x.propertyId)).not.toContain(taken);
    expect(vendor.replacements.map((x) => x.propertyId)).toEqual([P.recurring, P.syncKey, P.account, P.product, P.currency, P.amountUsd, P.source, P.invoice]);
  });

  test('a board card repair offers no card field it already shows', () => {
    const data = withExpenses((db) => ({ ...db, properties: db.properties.filter((p) => p.id !== P.date) }));
    const r = resolveBoard(block<'board_view'>('board_categories'), data, ctx);
    const issue = [...(r.status === 'broken' ? r.broken : []), ...r.warnings].find((w) => w.path.join('.') === 'cardPropertyIds.1');
    expect(issue?.replacements.map((x) => x.propertyId)).not.toContain(P.amount);
  });

  test('repairBinding refuses a repair that would list a column twice', () => {
    expect(repairBinding(burnTrackerTemplateV1, { blockId: 'table_expenses', path: ['propertyIds', 1], propertyId: P.item })).toBeNull();
    const ok = repairBinding(burnTrackerTemplateV1, { blockId: 'table_expenses', path: ['propertyIds', 1], propertyId: P.recurring });
    expect((findBlock(ok!, 'table_expenses') as DataTableBlock).propertyIds[1]).toBe(P.recurring);
  });

  test('repairBinding writes property slots only: never the prototype, a title or a made-up index', () => {
    const attempts: unknown[][] = [
      ['__proto__', 'polluted'],
      ['constructor', 'prototype', 'polluted'],
      ['title'],
      ['databaseId'],
      ['propertyIds', 9],
      ['propertyIds', '1'],
      ['filter', '__proto__'],
      [],
    ];
    for (const path of attempts) {
      expect(repairBinding(burnTrackerTemplateV1, { blockId: 'table_expenses', path: path as (string | number)[], propertyId: 'p_x' }), JSON.stringify(path)).toBeNull();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(repairBinding(burnTrackerTemplateV1, { blockId: 'nope', path: ['propertyId'], propertyId: 'p_x' })).toBeNull();
    // An invalid id is refused by validation of the result.
    expect(repairBinding(burnTrackerTemplateV1, { blockId: 'kpi_month_spend', path: ['propertyId'], propertyId: '__proto__' })).toBeNull();
    expect(repairBinding(burnTrackerTemplateV1, { blockId: 'kpi_month_spend', path: ['propertyId'], propertyId: 'has space' })).toBeNull();
  });

  test('property slots cover every binding a block has, widget bindings included', () => {
    expect(propertySlots(block('table_expenses')).map((p) => p.join('.'))).toEqual([
      'propertyIds.0', 'propertyIds.1', 'propertyIds.2', 'propertyIds.3', 'propertyIds.4', 'sort.0.propertyId', 'filter.propertyId',
    ]);
    expect(propertySlots(block('widget_runway')).map((p) => p.join('.'))).toEqual(expect.arrayContaining(['bindings.monthSpend.propertyId', 'bindings.expenses.propertyIds.0']));
  });
});

describe('filters on a property whose type changed', () => {
  const asText = (id: string) => withExpenses((db) => ({ ...db, properties: db.properties.map((p) => (p.id === id ? { ...p, type: 'text' as const, settings: undefined } : p)) }));

  test('a checkbox condition on what is now text breaks the block instead of matching the wrong rows', () => {
    const kpi: KpiCardBlock = { type: 'kpi_card', id: 'k', title: 'Recurring', databaseId: BURN_DB.expenses, aggregation: 'count', format: 'number', filter: { propertyId: P.recurring, op: 'is_checked' } };
    expect(resolveKpi(kpi, createStaticDataSource(sample()), ctx).status).toBe('ok');
    const r = resolveKpi(kpi, asText(P.recurring), ctx);
    expect(r.status).toBe('broken');
    if (r.status !== 'broken') return;
    expect(r.broken[0]).toMatchObject({ path: ['filter', 'propertyId'], reason: 'property_incompatible', role: 'Filter', propertyType: 'text' });
    // No checkbox is left in Expenses, so nothing is offered.
    expect(r.broken[0].replacements).toEqual([]);
  });

  test('a date condition on what is now text breaks the block', () => {
    const r = resolveKpi(block<'kpi_card'>('kpi_month_spend'), asText(P.date), ctx);
    expect(r.status === 'broken' && r.broken.map((b) => [b.path.join('.'), b.reason])).toEqual([['filter.propertyId', 'property_incompatible']]);
  });

  test('operand types must fit too', () => {
    const number = { id: 'n', name: 'N', type: 'number' as const };
    const date = { id: 'd', name: 'D', type: 'date' as const };
    const check = { id: 'c', name: 'C', type: 'checkbox' as const };
    const text = { id: 't', name: 'T', type: 'text' as const };
    expect(filterFits(number, 'gt', 5)).toBe(true);
    expect(filterFits(number, 'gt', 'five')).toBe(false);
    expect(filterFits(date, 'gte', '2026-01-01')).toBe(true);
    expect(filterFits(check, 'equals', true)).toBe(true);
    expect(filterFits(check, 'equals', 'true')).toBe(false);
    expect(filterFits(text, 'contains', 'x')).toBe(true);
    expect(filterFits(number, 'contains', 'x')).toBe(false);
    expect(filterFits(text, 'in_current_month', undefined)).toBe(false);
    expect(filterFits(text, 'empty', undefined)).toBe(true);
  });
});

describe('numbers that stay true', () => {
  const rows = (values: (number | null)[]) => values.map((n, i) => ({ id: `r${i}`, values: { n } }));

  test('a huge sum does not overflow to Infinity, and a tiny one is not rounded away', () => {
    expect(aggregate(rows([1e300, 1e300]), 'n', 'sum')).toBe(2e300);
    expect(aggregate(rows([1e-7, 2e-7]), 'n', 'sum')).toBe(3e-7);
    expect(aggregate(rows([0.1, 0.2]), 'n', 'sum')).toBe(0.3);
    expect(aggregate(rows([1e308, 1e308]), 'n', 'sum')).toBeNull();
    expect(aggregate(rows([1e308, 1e308]), 'n', 'avg')).toBe(1e308);
  });

  test('min and max of a long list do not overflow the stack', () => {
    const many = rows(Array.from({ length: 200_000 }, (_, i) => i - 5));
    expect(aggregate(many, 'n', 'min')).toBe(-5);
    expect(aggregate(many, 'n', 'max')).toBe(199_994);
  });

  const multiSelectData = () =>
    createStaticDataSource([
      {
        id: 'db',
        name: 'Deals',
        properties: [
          { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, name: `Tag ${i}`, color: 'gray' })) } },
          { id: 'amt', name: 'Amount', type: 'number' },
        ],
        rows: [
          { id: 'a', values: { tags: ['t0', 't1'], amt: 100 } },
          { id: 'b', values: { tags: ['t8', 't9'], amt: 50 } },
          { id: 'c', values: { tags: ['t2'], amt: -30 } },
          { id: 'd', values: { tags: ['t3', 't4'], amt: 10 } },
          { id: 'e', values: { tags: ['t5'], amt: 0 } },
        ],
      },
    ]);
  const chart = (chartType: ChartBlock['chartType'], aggregation: ChartBlock['aggregation'] = 'sum'): ChartBlock => ({
    type: 'chart_block', id: 'c', databaseId: 'db', chartType, groupByPropertyId: 'tags', valuePropertyId: 'amt', aggregation, format: 'number',
  });

  test('a chart total counts each row once, whatever multi-select fan-out or folding draws', () => {
    for (const type of ['bar', 'donut', 'line'] as const) {
      const r = resolveChart(chart(type), multiSelectData(), ctx);
      expect(r.status === 'ok' && r.data.total, type).toBe(130);
      expect(r.status === 'ok' && r.data.formattedTotal, type).toBe('130');
    }
    const count = resolveChart(chart('bar', 'count'), multiSelectData(), ctx);
    expect(count.status === 'ok' && count.data.total).toBe(5);
  });

  test('"Other" holds a row once even when it sits in two folded groups', () => {
    // Eight groups: a donut keeps five and folds t5, t8 and t9. Row b is in t8 and t9, both folded.
    const r = resolveChart(chart('donut'), multiSelectData(), ctx);
    if (r.status !== 'ok') throw new Error('expected a chart');
    const other = r.data.series.find((p) => p.key === '__other');
    expect(other?.value).toBe(50);
    expect(r.data.series.every((p) => Number.isFinite(p.value))).toBe(true);
  });
});

describe('widget reads are prototype-free', () => {
  test('a read named like a prototype key is ordinary data', () => {
    const manifest: UiWidgetManifestV1 = { ...burnRunwayGaugeWidget.manifest, reads: [{ key: 'valueOf', kind: 'value' }] };
    const r = resolveWidgetReads('w', manifest, { valueOf: { kind: 'value' as const, value: 3 } }, createStaticDataSource(sample()), ctx);
    expect(Object.getPrototypeOf(r.reads)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(r.reads, 'valueOf')?.value).toEqual({ kind: 'value', value: 3 });
    expect(r.deliveredRowIds).toBeInstanceOf(Map);
  });
});

describe('widget identity', () => {
  test('collectBrokenBindings uses the same lookup as the renderer: an id with the wrong slug names nothing', () => {
    const spec = structuredClone(burnTrackerTemplateV1);
    const data = withExpenses((db) => ({ ...db, properties: db.properties.filter((p) => p.id !== P.amount) }));
    const w = findBlock(spec, 'widget_runway') as Extract<UiBlock, { type: 'embedded_widget' }>;
    expect(collectBrokenBindings(spec, data, ctx).some((b) => b.blockId === 'widget_runway')).toBe(true);
    w.widgetId = burnRunwayGaugeWidget.id;
    w.widgetSlug = 'some-other-widget';
    expect(collectBrokenBindings(spec, data, ctx).some((b) => b.blockId === 'widget_runway')).toBe(false);
  });
});

describe('Sol review regressions', () => {
  test('text equality does not match another row that merely shares a date prefix', () => {
    const db: UiDatabaseSnapshot = {
      id: 'db_text',
      name: 'Notes',
      properties: [{ id: 'p_label', name: 'Label', type: 'text' }],
      rows: [
        { id: 'r1', values: { p_label: '2026-01-01 Alpha' } },
        { id: 'r2', values: { p_label: '2026-01-01 Beta' } },
      ],
    };
    const manifest: UiWidgetManifestV1 = {
      manifestVersion: 1,
      slug: 'notes',
      name: 'Notes',
      version: '1.0.0',
      reads: [{ key: 'items', kind: 'rows' }],
      allowedActions: [],
    };
    const r = resolveWidgetReads(
      'w1',
      manifest,
      {
        items: {
          kind: 'rows',
          databaseId: 'db_text',
          propertyIds: ['p_label'],
          filter: { propertyId: 'p_label', op: 'equals', value: '2026-01-01 Alpha' },
        },
      },
      createStaticDataSource([db]),
      ctx,
    );
    expect(r.reads.items?.kind).toBe('rows');
    if (r.reads.items?.kind === 'rows') {
      expect(r.reads.items.rows.map((row) => row.id)).toEqual(['r1']);
    }
    expect(r.deliveredRowIds.get('db_text')).toEqual(new Set(['r1']));
  });

  test('describeAction preserves exact submitted numeric and timestamp precision', () => {
    const db: UiDatabaseSnapshot = {
      id: 'db_acc',
      name: 'Ledger',
      properties: [
        { id: 'p_amt', name: 'Amount', type: 'number' },
        { id: 'p_when', name: 'When', type: 'date' },
      ],
      rows: [{ id: 'row_1', values: {} }],
    };
    const summary = describeAction(
      {
        type: 'db_row_update',
        databaseId: 'db_acc',
        rowId: 'row_1',
        values: { p_amt: 0.004, p_when: '2026-11-24T14:30:00+05:30' },
      },
      createStaticDataSource([db]),
      ctx,
    );
    expect(summary.lines.find((l) => l.propertyId === 'p_amt')?.value).toContain('0.004');
    expect(summary.lines.find((l) => l.propertyId === 'p_when')?.value).toContain('2026-11-24T14:30:00+05:30');
  });

  test('single-value sum preserves exact 16-digit safe integers and donutShares handles 1e308 without overflow', () => {
    const exact = aggregate([{ id: 'r1', values: { p: 1000000000000001 } }], 'p', 'sum');
    expect(exact).toBe(1000000000000001);

    const { shares } = donutShares([
      { key: 'a', label: 'A', value: 1e308, formatted: '1e308' },
      { key: 'b', label: 'B', value: 1e308, formatted: '1e308' },
    ]);
    expect(shares).toEqual([50, 50]);
  });
});
