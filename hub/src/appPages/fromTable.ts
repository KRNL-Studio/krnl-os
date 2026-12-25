import type { TabsBlock, UiBlock, UiCover, UiFigure, UiPageSpecV1 } from '@/components/intelligent-ui';
import { resultType, type Property } from '../../shared/databases';

/* An app made of a table as it is, with nothing asked: what its columns are says what there is to see in them. Everything is bound by
   ids, so the table and its columns can be renamed and the app keeps working. */

export type AppTable = { _id: string; name: string; properties?: readonly Pick<Property, 'id' | 'name' | 'type' | 'settings'>[] };
type UiTab = TabsBlock['tabs'][number];
type Column = NonNullable<AppTable['properties']>[number];

/** What a spec takes as an id (schema.ts). A column it cannot name is left out. */
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
/** The columns its table shows at most. */
const COLUMNS = 8;
/** Numbers that say how much of something each row has are averaged, for their sum means nothing. */
const LEVEL = /\b(rating|score|rate|age|weight|height|temperature|mood|energy|level|average|avg|percent)\b|%/i;
/** Numbers that are not amounts at all. */
const NO_AMOUNT = /\b(year|id|no|number|order|rank|position|phone|zip|pin)\b/i;

type Amount = { column: Column; aggregation: 'sum' | 'avg'; format: UiFigure['format'] };

function amountOf(column: Column): Amount {
  const { format, currency, max } = column.settings ?? {};
  const level = format === 'percent' || max !== undefined || LEVEL.test(column.name);
  return {
    column,
    aggregation: level ? 'avg' : 'sum',
    format: format === 'currency' ? (currency === '$' ? 'currency_usd' : 'currency_inr') : format === 'percent' ? 'percent' : 'number',
  };
}

const text = (words: string, most: number) => words.trim().slice(0, most);

export function appOfTable(table: AppTable): UiPageSpecV1 {
  const databaseId = table._id;
  const name = text(table.name, 60) || 'Untitled table';
  const columns = (table.properties ?? []).filter((c) => ID.test(c.id));
  const kind = (...types: Property['type'][]) => columns.filter((c) => types.includes(resultType(c as Property)));

  const title = kind('title')[0];
  const amounts = kind('number')
    .filter((c) => !NO_AMOUNT.test(c.name))
    .map(amountOf)
    .sort((a, b) => Number(b.format?.startsWith('currency')) - Number(a.format?.startsWith('currency')));
  const main = amounts[0];
  const day = kind('date')[0] ?? kind('created_time')[0];
  const planned = kind('date')[0];
  const choices = [...kind('status'), ...kind('select')].filter((c) => (c.settings?.options?.length ?? 0) > 1);
  const stage = choices[0];
  const shares = [...choices.slice(1), ...kind('multi_select')].find((c) => (c.settings?.options?.length ?? 0) > 1) ?? stage;
  const done = stage?.settings?.options?.filter((o) => o.group === 'done').map((o) => o.id) ?? [];
  const over = day && { propertyId: day.id, last: 12, unit: 'month' as const };
  const valued = (a: Amount) => ({ propertyId: a.column.id, aggregation: a.aggregation, format: a.format ?? ('number' as const) });

  const kpis: UiBlock[] = [
    { type: 'kpi_card', id: 'rows', title: 'In all', databaseId, aggregation: 'count', format: 'number' },
    // Its months add the main one up already, so here it is what one row is worth.
    ...amounts.slice(0, 2).map((a, i) => (i === 0 && day ? { ...a, aggregation: 'avg' as const } : a)).map((a, i): UiBlock => ({
      type: 'kpi_card',
      id: `amount_${i + 1}`,
      title: text(a.aggregation === 'avg' ? `${a.column.name}, on average` : a.column.name, 200) || 'Total',
      databaseId,
      ...valued(a),
    })),
  ];
  const charts: UiBlock[] = [
    ...(day && over
      ? [{ type: 'chart_block', id: 'months', title: main ? text(main.column.name, 80) : 'By month', databaseId, chartType: 'bar', groupByPropertyId: day.id, ...(main ? { valuePropertyId: main.column.id, aggregation: main.aggregation, format: main.format ?? 'number' } : { aggregation: 'count', format: 'number' }), over, grain: 'month', unit: 'in a year' } satisfies UiBlock]
      : []),
    ...(shares
      ? [{ type: 'chart_block', id: 'shares', title: text(shares.name, 80) || 'Shares', databaseId, chartType: 'donut', groupByPropertyId: shares.id, aggregation: 'count', format: 'number' } satisfies UiBlock]
      : []),
  ];
  const overview: UiBlock[] = [
    { type: 'grid', id: 'figures', columns: kpis.length as 1 | 2 | 3, children: kpis },
    ...(charts.length > 1 ? [{ type: 'grid', id: 'charts', columns: 2, children: charts } satisfies UiBlock] : charts),
  ];
  const all: UiBlock = {
    type: 'filter_group',
    id: 'find',
    databaseId,
    search: true,
    controls: choices.slice(0, 2).map((c) => ({ propertyId: c.id })),
    children: [
      {
        type: 'data_table',
        id: 'table',
        databaseId,
        propertyIds: columns.slice(0, COLUMNS).map((c) => c.id),
        ...(planned && { sort: [{ propertyId: planned.id, direction: 'desc' }] }),
        ...(main?.aggregation === 'sum' && { showTotals: true }),
      },
    ],
  };
  const tabs: UiTab[] = [
    ...(stage
      ? [{
          id: 'tab_board',
          label: 'Board',
          children: [{
            type: 'board_view',
            id: 'board',
            databaseId,
            groupByPropertyId: stage.id,
            cardPropertyIds: columns.filter((c) => c !== title && c !== stage && c !== main?.column && !['files', 'relation', 'rollup'].includes(c.type)).slice(0, 3).map((c) => c.id),
            ...(main?.aggregation === 'sum' && { valuePropertyId: main.column.id, format: main.format }),
          }],
        } satisfies UiTab]
      : []),
    { id: 'tab_overview', label: 'Overview', children: [{ type: 'stack', id: 'overview', gap: 'lg', children: overview }] },
    ...(planned && title
      ? [{ id: 'tab_dates', label: 'Dates', children: [{ type: 'calendar_view', id: 'dates', databaseId, datePropertyId: planned.id, titlePropertyId: title.id, ...(stage && { badgePropertyId: stage.id }), windowDays: 60 }] } satisfies UiTab]
      : []),
    { id: 'tab_all', label: 'All', children: [all] },
  ];
  return {
    specVersion: 1,
    id: 'table_app',
    title: name,
    cover: coverOf(databaseId, name, stage && done.length ? { stage: stage.id, done } : undefined, main),
    embeddable: { allowed: true },
    // With nothing to group or date there is one thing to see, and it needs no tabs.
    root: stage || day ? { type: 'tabs', id: 'root', tabs } : { type: 'stack', id: 'root', gap: 'lg', children: columns.length ? [...overview, all] : overview },
  };
}

/** What it says first: what is left to do where the table knows what is done, and otherwise how much there is. */
function coverOf(databaseId: string, name: string, work: { stage: string; done: string[] } | undefined, main: Amount | undefined): UiCover {
  // Braces are for figures.
  const called = name.replace(/[{}]/g, '');
  const worth = main && { name: 'worth', databaseId, propertyId: main.column.id, aggregation: main.aggregation, format: main.format };
  const line = worth ? `{worth} ${worth.aggregation === 'avg' ? 'on average' : 'in all'}.` : undefined;
  const count: UiFigure = { name: 'count', databaseId, aggregation: 'count' };
  if (!work) return { says: [{ say: `{count} in ${called}`, ...(line && { line }) }], figures: [count, ...(worth ? [worth] : [])] };
  return {
    says: [
      { say: '{left} still to do', line: `{count} in ${called} in all.`, figure: 'left', op: 'gt', value: 0 },
      { say: 'Nothing left to do', line: `{count} in ${called} in all.` },
    ],
    figures: [{ name: 'left', databaseId, aggregation: 'count', filter: { propertyId: work.stage, op: 'none_of', value: work.done } }, count],
  };
}
