// @vitest-environment happy-dom
import { describe, expect, test } from 'vitest';
import { checkUiPageSpec, readTheme, type UiWidgetRead } from '@/components/intelligent-ui';
import { themeCss } from '@/components/intelligent-ui/widgetBridge';
import { bindingsFor, type BindableDatabase } from '../WidgetBindings';
import { widgetSpec } from '@/docs/appPageBlock';

const deals: BindableDatabase = {
  _id: 'db_deals',
  name: 'Deals',
  properties: [
    { id: 'name', name: 'Name', type: 'title' },
    { id: 'value', name: 'Value', type: 'number' },
    { id: 'stage', name: 'Stage', type: 'select' },
  ],
};
const reads: UiWidgetRead[] = [
  { key: 'pipeline', kind: 'aggregate', description: 'Pipeline value' },
  { key: 'recent', kind: 'rows' },
  { key: 'goal', kind: 'value' },
];

describe('a person binds a widget that reads data', () => {
  test('nothing is ready until every read slot has a source', () => {
    expect(bindingsFor(reads, {}, [deals])).toBeNull();
    expect(bindingsFor(reads, { pipeline: { databaseId: 'db_deals' } }, [deals])).toBeNull();
  });

  test('a sum needs a number property; a count does not', () => {
    const base = { recent: { databaseId: 'db_deals' } };
    expect(
      bindingsFor(reads, { ...base, pipeline: { databaseId: 'db_deals', aggregation: 'sum' } }, [deals]),
    ).toBeNull();
    expect(
      bindingsFor(reads, { ...base, pipeline: { databaseId: 'db_deals', aggregation: 'sum', propertyId: 'stage' } }, [
        deals,
      ]),
    ).toBeNull();
    const counted = bindingsFor(reads, { ...base, pipeline: { databaseId: 'db_deals' } }, [deals]);
    expect(counted?.pipeline).toEqual({ kind: 'aggregate', databaseId: 'db_deals', aggregation: 'count' });
  });

  test('the bindings it makes pass the same checks an agent spec does, and name only that database', () => {
    const made = bindingsFor(
      reads,
      {
        pipeline: { databaseId: 'db_deals', aggregation: 'sum', propertyId: 'value' },
        recent: { databaseId: 'db_deals' },
        goal: { value: '500000' },
      },
      [deals],
    );
    expect(made).toEqual({
      pipeline: { kind: 'aggregate', databaseId: 'db_deals', aggregation: 'sum', propertyId: 'value' },
      recent: { kind: 'rows', databaseId: 'db_deals', propertyIds: ['name', 'value', 'stage'] },
      goal: { kind: 'value', value: '500000' },
    });
    const checked = checkUiPageSpec(widgetSpec({ _id: 'widget1', title: 'Pipeline' }, JSON.stringify(made)));
    expect(checked.ok).toBe(true);
  });

  test('a database the editor cannot see is never bound', () => {
    expect(bindingsFor([{ key: 'recent', kind: 'rows' }], { recent: { databaseId: 'db_other' } }, [deals])).toBeNull();
  });
});

describe('the theme a widget gets', () => {
  test("carries the overhaul's text levels, fills and radii, so a widget can look native", () => {
    const names = ['--subtle-foreground', '--faint-foreground', '--fill-hover', '--fill-selected', '--border-strong'];
    for (const name of names) document.documentElement.style.setProperty(name, '#123456');
    const theme = readTheme(document);
    for (const name of names) expect(theme.tokens[name]).toBe('#123456');
    expect(theme.tokens['--radius-md']).toBe('6px');
    expect(theme.tokens['--radius-lg']).toBe('8px');
    expect(themeCss(theme)).toContain('--radius-md:6px');
  });
});
