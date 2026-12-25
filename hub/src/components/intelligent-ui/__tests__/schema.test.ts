import { describe, expect, test, vi } from 'vitest';
import {
  LIMITS,
  checkUiPageSpec,
  findWidgetDefinition,
  isSafeUrl,
  parseUrlPrefix,
  validateUiAction,
  validateUiPageSpec,
  validateWidgetManifest,
  type UiBlock,
  type UiPageSpecV1,
  type UiWidgetDefinitionV1,
} from '../schema';
import { burnRunwayGaugeWidget, burnTrackerTemplateV1 } from '../templates/burnTracker';

const page = (root: unknown, extra: Record<string, unknown> = {}) => ({ specVersion: 1, id: 'p', title: 'Test', root, ...extra });
const kpi = (id = 'k'): UiBlock => ({ type: 'kpi_card', id, title: 'Spend', databaseId: 'db', propertyId: 'amount', aggregation: 'sum', format: 'currency_inr' });
const paths = (r: ReturnType<typeof validateUiPageSpec>) => (r.ok ? [] : r.errors.map((e) => `${e.path}: ${e.message}`));

describe('validateUiPageSpec', () => {
  test('accepts the burn tracker template', () => {
    const r = validateUiPageSpec(burnTrackerTemplateV1);
    expect(paths(r)).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test('accepts every block type', () => {
    const spec = page({
      type: 'stack',
      id: 'root',
      children: [
        { type: 'grid', id: 'g', columns: 3, children: [kpi('k1'), { ...kpi('k2'), span: 2 }] },
        { type: 'section', id: 's', title: 'Section', children: [{ type: 'data_table', id: 't', databaseId: 'db', propertyIds: ['a', 'b'], showTotals: true, groupByPropertyId: 'c', sort: [{ propertyId: 'a', direction: 'desc' }] }] },
        {
          type: 'tabs',
          id: 'tabs',
          tabs: [
            { id: 't1', label: 'Board', children: [{ type: 'board_view', id: 'b', databaseId: 'db', groupByPropertyId: 'c', cardPropertyIds: ['a'] }] },
            { id: 't2', label: 'Calendar', children: [{ type: 'calendar_view', id: 'c', databaseId: 'db', datePropertyId: 'd', titlePropertyId: 'a', badgePropertyId: 'c' }] },
          ],
        },
        { type: 'chart_block', id: 'ch', databaseId: 'db', chartType: 'donut', groupByPropertyId: 'c', aggregation: 'count', format: 'number' },
        { type: 'action_button', id: 'btn', label: 'Docs', action: { type: 'open_url', url: 'https://os.krnl.studio/docs' } },
        { type: 'embedded_widget', id: 'w', widgetSlug: 'some-widget', bindings: { cap: { kind: 'value', value: 5 } } },
      ],
    });
    expect(paths(validateUiPageSpec(spec))).toEqual([]);
  });

  test('rejects an unknown block type', () => {
    const r = validateUiPageSpec(page({ type: 'stack', id: 'root', children: [{ type: 'iframe_raw', id: 'x', src: 'https://evil.example' }] }));
    expect(r.ok).toBe(false);
    expect(paths(r)).toContain('root.children[0].type: Unknown block type: iframe_raw');
  });

  test('rejects unknown fields on a known block', () => {
    const r = validateUiPageSpec(page({ ...kpi(), onClick: 'alert(1)' }));
    expect(paths(r)).toContain(
      'root.onClick: Unknown field. Use id, type, span, title, databaseId, propertyId, aggregation, format, filter, capTarget, caption, target, over, unit',
    );
  });

  test('rejects a tree deeper than the limit', () => {
    let root: UiBlock = kpi('leaf');
    for (let i = 0; i < LIMITS.maxDepth + 2; i++) root = { type: 'stack', id: `s${i}`, children: [root] };
    const r = validateUiPageSpec(page(root));
    expect(r.ok).toBe(false);
    expect(paths(r).some((p) => p.includes(`nest deeper than ${LIMITS.maxDepth}`))).toBe(true);
  });

  test('rejects a tree with more nodes than the limit', () => {
    const grids = Array.from({ length: 6 }, (_, g) => ({
      type: 'grid',
      id: `g${g}`,
      columns: 4,
      children: Array.from({ length: 40 }, (_, i) => kpi(`k${g}_${i}`)),
    }));
    const r = validateUiPageSpec(page({ type: 'stack', id: 'root', children: grids }));
    expect(r.ok).toBe(false);
    expect(paths(r).some((p) => p.includes(`More than ${LIMITS.maxNodes} blocks`))).toBe(true);
  });

  test.each(['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///etc/passwd', '//evil.example/x'])(
    'rejects the unsafe URL %j on an action button',
    (url) => {
      const r = validateUiPageSpec(page({ type: 'action_button', id: 'b', label: 'Go', action: { type: 'open_url', url } }));
      expect(r.ok).toBe(false);
      expect(paths(r)).toContain('root.action.url: Only https, http, mailto and in-app links are allowed');
    },
  );

  test('allows https, mailto and in-app links', () => {
    for (const url of ['https://os.krnl.studio/w/krnl', 'mailto:rohan@example.com', '/w/krnl/p/rg']) expect(isSafeUrl(url)).toBe(true);
  });

  test('rejects duplicate block ids and wrong spec versions', () => {
    const r = validateUiPageSpec({ ...page({ type: 'stack', id: 'root', children: [kpi('k'), kpi('k')] }), specVersion: 2 });
    expect(paths(r)).toEqual(expect.arrayContaining(['specVersion: Only spec version 1 is supported', 'root.children[1].id: Another block already uses the id k']));
  });

  test('requires a property for every aggregation but count', () => {
    const { propertyId: _, ...noProperty } = kpi() as Extract<UiBlock, { type: 'kpi_card' }>;
    expect(validateUiPageSpec(page(noProperty)).ok).toBe(false);
    expect(validateUiPageSpec(page({ ...noProperty, aggregation: 'count' })).ok).toBe(true);
  });

  test('checks embeddable block ids and widget bindings against the spec', () => {
    const spec: UiPageSpecV1 = structuredClone(burnTrackerTemplateV1);
    spec.embeddable = { allowed: true, blockIds: ['nope'] };
    const w = (spec.root as Extract<UiBlock, { type: 'stack' }>).children[1] as Extract<UiBlock, { type: 'grid' }>;
    const widget = w.children[0] as Extract<UiBlock, { type: 'embedded_widget' }>;
    widget.bindings.secrets = { kind: 'value', value: 'x' };
    expect(paths(validateUiPageSpec(spec))).toEqual(
      expect.arrayContaining(['embeddable.blockIds[0]: No block has the id nope', 'root.children[1].children[0].bindings.secrets: The widget burn-runway-gauge declares no read named secrets']),
    );
  });

  test('rejects a widget bundle over the size limit', () => {
    const big = { ...burnRunwayGaugeWidget, htmlBundle: 'x'.repeat(LIMITS.maxHtmlBundleBytes + 1) };
    const r = validateUiPageSpec({ ...burnTrackerTemplateV1, widgets: [big] });
    expect(paths(r)).toContain('widgets[0].htmlBundle: Larger than 512 KB');
  });

  test('returns errors, never throws, on hostile input', () => {
    for (const input of [null, 42, 'spec', [], { specVersion: 1, root: null }, { specVersion: 1, root: { type: '__proto__' } }])
      expect(validateUiPageSpec(input).ok).toBe(false);
  });
});

describe('validateWidgetManifest', () => {
  test('accepts the runway gauge manifest', () => {
    expect(validateWidgetManifest(burnRunwayGaugeWidget.manifest)).toEqual({ ok: true, value: burnRunwayGaugeWidget.manifest });
  });

  test('rejects open_url grants that do not pin a host, and unknown actions', () => {
    const r = validateWidgetManifest({
      ...burnRunwayGaugeWidget.manifest,
      allowedActions: [{ type: 'open_url', urlPrefixes: ['https:', 'javascript:'] }, { type: 'db_row_delete', databaseId: 'db' }],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.path)).toEqual(['allowedActions[0].urlPrefixes[0]', 'allowedActions[0].urlPrefixes[1]', 'allowedActions[1].type']);
  });

  test('rejects a bad slug, version and duplicate reads', () => {
    const r = validateWidgetManifest({
      ...burnRunwayGaugeWidget.manifest,
      slug: 'Bad Slug',
      version: 'latest',
      reads: [
        { key: 'a', kind: 'value' },
        { key: 'a', kind: 'rows' },
      ],
    });
    expect(r.ok ? [] : r.errors.map((e) => e.path)).toEqual(['slug', 'version', 'reads[1].key']);
  });
});

describe('validateUiAction', () => {
  test('requires values on an update and refuses unknown action types', () => {
    expect(validateUiAction({ type: 'db_row_update', databaseId: 'db', rowId: 'r' }).ok).toBe(false);
    expect(validateUiAction({ type: 'eval', code: '1' }).ok).toBe(false);
    expect(validateUiAction({ type: 'db_row_create', databaseId: 'db', values: { amount: 12 } }).ok).toBe(true);
  });
});

describe('a spec with many problems is never mistaken for a valid one', () => {
  test('a broken widget after the 100th error is still broken, and validation does not throw on it', () => {
    // 120 unknown fields fill the error list; the widget definition after them has no reads list at all.
    const noise = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`junk${i}`, 1]));
    const children = Array.from({ length: 40 }, (_, i) => ({ ...kpi(`k${i}`), ...Object.fromEntries(Object.entries(noise).slice(0, 5)) }));
    const brokenWidget = { id: 'w', manifest: { manifestVersion: 1, slug: 'bad', name: 'Bad', version: '1.0.0', reads: 'not a list', allowedActions: [] }, htmlBundle: '<p></p>' };
    const spec = page(
      { type: 'stack', id: 'root', children: [...children, { type: 'embedded_widget', id: 'ew', widgetSlug: 'bad', bindings: { x: { kind: 'value', value: 1 } } }] },
      { widgets: [brokenWidget] },
    );
    const r = validateUiPageSpec(spec);
    expect(r.ok).toBe(false);
    expect(r.ok ? 0 : r.errors.length).toBeLessThanOrEqual(100);
  });

  test('a binding that is not an object is reported, not read', () => {
    const spec = page(
      { type: 'embedded_widget', id: 'ew', widgetSlug: 'burn-runway-gauge', bindings: { monthSpend: null } },
      { widgets: [burnRunwayGaugeWidget] },
    );
    expect(() => validateUiPageSpec(spec)).not.toThrow();
    expect(validateUiPageSpec(spec).ok).toBe(false);
  });

  test('a block type is never turned into text by calling it', () => {
    const hostile = { toString: () => { throw new Error('boom'); }, [Symbol.toPrimitive]: () => { throw new Error('boom'); } };
    const r = validateUiPageSpec(page({ type: hostile, id: 'x' }));
    expect(paths(r)).toEqual(['root.type: Unknown block type: object']);
    expect(paths(validateUiPageSpec(page({ type: Symbol('x'), id: 'x' })))).toEqual(['root.type: Unknown block type: symbol']);
  });

  test('checkUiPageSpec turns input that defeats the checks into one problem', () => {
    const trap = new Proxy({}, { ownKeys: () => { throw new Error('trap'); }, get: () => { throw new Error('trap'); } });
    expect(checkUiPageSpec(trap)).toEqual({ ok: false, errors: [{ path: '', message: 'The spec could not be read' }] });
  });
});

describe('budgets are checked before the work', () => {
  test('an oversized values map is refused without checking each value', () => {
    const values = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`p${i}`, 'x']));
    const r = validateUiAction({ type: 'db_row_create', databaseId: 'db', values });
    expect(r.ok ? [] : r.errors).toEqual([{ path: 'action.values', message: 'Too many properties' }]);
  });

  test('an oversized filter list is refused as one problem', () => {
    const filters = Array.from({ length: 10_000 }, () => ({ propertyId: 'p', op: 'empty' }));
    const r = validateUiPageSpec(page({ ...kpi(), filter: { op: 'and', filters } }));
    expect(paths(r)).toEqual(['root.filter.filters: More than 32 conditions']);
  });

  test('an action may write so much text in all, however it is split', () => {
    const values = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, 'x'.repeat(1_500)]));
    const r = validateUiAction({ type: 'db_row_create', databaseId: 'db', values });
    expect(r.ok ? [] : r.errors.map((e) => e.message)).toEqual([`More than ${LIMITS.maxActionPayloadChars} characters of text in all`]);
    expect(validateUiAction({ type: 'db_row_create', databaseId: 'db', values: { a: 'x'.repeat(1_500) } }).ok).toBe(true);
  });

  test('a huge bundle is refused by its length, before it is encoded', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const big = { ...burnRunwayGaugeWidget, htmlBundle: 'x'.repeat(LIMITS.maxHtmlBundleBytes * 4) };
    expect(paths(validateUiPageSpec({ ...burnTrackerTemplateV1, widgets: [big] }))).toContain('widgets[0].htmlBundle: Larger than 512 KB');
    expect(encode).not.toHaveBeenCalled();
    encode.mockRestore();
  });

  test('a block with a million unknown fields lists a few, not all', () => {
    const wide = { ...kpi(), ...Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`f${i}`, 1])) };
    const r = validateUiPageSpec(page(wide));
    expect(r.ok ? 0 : r.errors.length).toBeLessThanOrEqual(8);
  });
});

describe('ids that would reach a prototype', () => {
  test.each(['__proto__', 'constructor', 'prototype'])('%s is not an id', (key) => {
    expect(validateUiAction({ type: 'db_row_create', databaseId: key, values: {} }).ok).toBe(false);
    expect(validateUiAction({ type: 'db_row_create', databaseId: 'db', values: JSON.parse(`{"${key}": 1}`) }).ok).toBe(false);
    const spec = page({ type: 'embedded_widget', id: 'ew', widgetSlug: 'x', bindings: JSON.parse(`{"${key}": {"kind": "value", "value": 1}}`) });
    expect(validateUiPageSpec(spec).ok).toBe(false);
  });
});

describe('widget identity', () => {
  const def = (id: string, slug: string): UiWidgetDefinitionV1 => ({ ...burnRunwayGaugeWidget, id, manifest: { ...burnRunwayGaugeWidget.manifest, slug } });

  test('two widgets may not share an id or a slug', () => {
    const r = validateUiPageSpec({ ...burnTrackerTemplateV1, widgets: [def('w1', 'one'), def('w1', 'two'), def('w3', 'one'), burnRunwayGaugeWidget] });
    expect(paths(r)).toEqual(['widgets[1].id: Another widget already uses the id w1', 'widgets[2].manifest.slug: Another widget already uses the slug one']);
  });

  test('an id and a slug that name different widgets name none, in the validator and the renderer alike', () => {
    const defs = [def('w1', 'one'), def('w2', 'two')];
    expect(findWidgetDefinition(defs, { widgetId: 'w1', widgetSlug: 'two' })).toBeUndefined();
    expect(findWidgetDefinition(defs, { widgetId: 'w1', widgetSlug: 'one' })?.id).toBe('w1');
    expect(findWidgetDefinition(defs, { widgetId: 'w9' })).toBeUndefined();
    expect(findWidgetDefinition(defs, { widgetSlug: 'two' })?.id).toBe('w2');
    const spec = page({ type: 'embedded_widget', id: 'ew', widgetId: 'w1', widgetSlug: 'two', bindings: {} }, { widgets: defs });
    expect(paths(validateUiPageSpec(spec))).toEqual(['root.widgetSlug: The widget w1 is not two']);
  });
});

describe('links', () => {
  test('a link with whitespace around it is refused, not trimmed', () => {
    expect(isSafeUrl(' https://os.krnl.studio/')).toBe(false);
    expect(isSafeUrl('https://os.krnl.studio/ ')).toBe(false);
    expect(isSafeUrl('https://os.krnl.studio/')).toBe(true);
  });

  test('a grant prefix pins a host and carries no query, fragment or credentials', () => {
    for (const bad of ['https:', 'https://os.krnl.studio', 'https://os.krnl.studio/?a=1', 'https://os.krnl.studio/#x', 'https://u:p@os.krnl.studio/', 'mailto:a@b.c', '//os.krnl.studio/', ' /w/'])
      expect(parseUrlPrefix(bad), bad).toBeNull();
    expect(parseUrlPrefix('https://os.krnl.studio/docs/')?.url.href).toBe('https://os.krnl.studio/docs/');
    expect(parseUrlPrefix('/w/acme')?.inApp).toBe(true);
  });
});
