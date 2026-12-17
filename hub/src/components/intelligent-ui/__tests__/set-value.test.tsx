// @vitest-environment happy-dom
import { runInNewContext } from 'node:vm';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { IntelligentUiBlock } from '../IntelligentUiBlock';
import { parseNumber } from '../blocks/SetValueRow';
import { createStaticDataSource, resolveWidgetReads, setWidgetValue, type ResolveContext } from '../resolve';
import type { EmbeddedWidgetBlock, UiBlock } from '../schema';
import { burnRunwayGaugeWidget, burnTrackerSampleData, burnTrackerTemplateV1 } from '../templates/burnTracker';

const TODAY = '2026-11-24';
const context: ResolveContext = { today: TODAY, locale: 'en-IN' };
const data = () => createStaticDataSource(burnTrackerSampleData(TODAY));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function findWidget(root: UiBlock, id: string): EmbeddedWidgetBlock | undefined {
  if (root.id === id && root.type === 'embedded_widget') return root;
  const children = root.type === 'tabs' ? root.tabs.flatMap((t) => t.children) : 'children' in root ? root.children : [];
  for (const child of children) {
    const found = findWidget(child, id);
    if (found) return found;
  }
}

const buttons = () => [...host.querySelectorAll('button')];
const button = (name: string) => buttons().find((b) => b.textContent === name);

function type(input: HTMLInputElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe("a widget's unset value", () => {
  test('the burn tracker offers Set for its cash, and saves the number typed', async () => {
    const onSetValue = vi.fn(() => Promise.resolve());
    await act(async () =>
      root.render(
        <IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="widget_runway" data={data()} context={context} onSetValue={onSetValue} />,
      ),
    );
    // Cash is empty. The starting cap has its own question.
    const rows = [...host.querySelectorAll('[data-set-value]')];
    expect(rows.map((r) => r.getAttribute('data-set-value'))).toEqual(['cashInBank']);
    expect(rows[0].textContent).toContain('Cash in the bank in rupees: not set');
    expect(button('Set')!.getAttribute('aria-label')).toBe('Set cash in the bank in rupees');

    await act(async () => button('Set')!.click());
    const input = host.querySelector<HTMLInputElement>('[data-set-value] input')!;
    expect(button('Save')!.disabled).toBe(true);

    await act(async () => type(input, 'lots'));
    expect(host.textContent).toContain('Enter a number such as 1850000, 18,50,000 or 12.50.');
    await act(async () => type(input, '12,50'));
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await act(async () => button('Save')!.click());
    expect(onSetValue).not.toHaveBeenCalled();
    expect(button('Save')!.disabled).toBe(true);

    await act(async () => type(input, '18,50,000'));
    expect(host.textContent).not.toContain('Enter a number');
    await act(async () => button('Save')!.click());
    expect(onSetValue).toHaveBeenCalledTimes(1);
    expect(onSetValue).toHaveBeenCalledWith({ blockId: 'widget_runway', key: 'cashInBank', value: 1850000 });
    // Saved: the field closes. The row itself goes once the page comes back with the number in it.
    expect(host.querySelector('[data-set-value] input')).toBeNull();
  });

  test.each([['Keep', 4200000], ['Clear', null]] as const)('withholds the old sample until %s', async (choice, expected) => {
    const spec = structuredClone(burnTrackerTemplateV1);
    const widget = findWidget(spec.root, 'widget_runway')!;
    widget.bindings.cashInBank = { kind: 'value', valueType: 'number', value: 4200000, unconfirmed: true };
    const cash = (block: EmbeddedWidgetBlock) =>
      resolveWidgetReads(block.id, burnRunwayGaugeWidget.manifest, block.bindings, data(), context).reads.cashInBank;
    expect(cash(widget)).toEqual({ kind: 'value', value: null });
    const onSetValue = vi.fn();
    await act(async () => root.render(
      <IntelligentUiBlock spec={spec} blockId={widget.id} data={data()} context={context} onSetValue={onSetValue} />,
    ));
    expect(host.textContent).toContain('42,00,000 (unconfirmed). Is this your real balance?');
    const choices = host.querySelector('[role="group"][aria-label="Cash in the bank in rupees"]');
    expect([...choices?.querySelectorAll('button') ?? []].map((b) => b.textContent)).toEqual(['Keep', 'Clear']);
    await act(async () => button(choice)!.click());
    const update = { blockId: widget.id, key: 'cashInBank', value: expected };
    expect(onSetValue).toHaveBeenCalledWith(update);
    const saved = findWidget(setWidgetValue(spec, update)!.root, widget.id)!;
    expect(saved.bindings.cashInBank).not.toHaveProperty('unconfirmed');
    expect(cash(saved)).toEqual({ kind: 'value', value: expected });
  });

  test('the starting cap needs confirmation and changing it updates the linked card', async () => {
    const spec = burnTrackerTemplateV1;
    const widget = findWidget(spec.root, 'widget_runway')!;
    const reads = resolveWidgetReads(widget.id, burnRunwayGaugeWidget.manifest, widget.bindings, data(), context).reads;
    expect(reads.hardCap).toEqual({ kind: 'value', value: null });
    const onSetValue = vi.fn();
    await act(async () => root.render(
      <IntelligentUiBlock spec={spec} blockId={widget.id} data={data()} context={context} onSetValue={onSetValue} />,
    ));
    expect(host.textContent).toContain('Starting cap in rupees · 3,00,000');
    await act(async () => button('Confirm')!.click());
    expect(onSetValue).toHaveBeenCalledWith({ blockId: widget.id, key: 'hardCap', value: 300000 });
    await act(async () => button('Change')!.click());
    await act(async () => type(host.querySelector<HTMLInputElement>('[data-set-value="hardCap"] input')!, '220000'));
    await act(async () => button('Save')!.click());
    const update = { blockId: widget.id, key: 'hardCap', value: 220000 };
    expect(onSetValue).toHaveBeenCalledWith(update);
    const changed = setWidgetValue(spec, update)!;
    expect(findWidget(changed.root, widget.id)?.bindings.hardCap).toEqual({ kind: 'value', valueType: 'number', value: 220000 });
    expect(JSON.stringify(changed.root)).toContain('"capTarget":{"value":220000,"warnAt":0.8,"label":"Hard cap"}');
  });

  test('an untyped null binding never offers or accepts a numeric Set', async () => {
    const spec = structuredClone(burnTrackerTemplateV1);
    const widget = findWidget(spec.root, 'widget_runway')!;
    widget.bindings.cashInBank = { kind: 'value', value: null };
    await act(async () => root.render(
      <IntelligentUiBlock spec={spec} blockId={widget.id} data={data()} context={context} onSetValue={vi.fn()} />,
    ));
    expect(button('Set')).toBeUndefined();
    expect(setWidgetValue(spec, { blockId: widget.id, key: 'cashInBank', value: 5 })).toBeNull();
  });

  test('a failed save keeps the field open with the number in it', async () => {
    const onSetValue = vi.fn(() => Promise.reject(new Error('refused')));
    await act(async () =>
      root.render(
        <IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="widget_runway" data={data()} context={context} onSetValue={onSetValue} />,
      ),
    );
    await act(async () => button('Set')!.click());
    await act(async () => type(host.querySelector<HTMLInputElement>('[data-set-value] input')!, '1850000'));
    await act(async () => button('Save')!.click());
    expect(onSetValue).toHaveBeenCalledTimes(1);
    expect(host.querySelector<HTMLInputElement>('[data-set-value] input')?.value).toBe('1850000');
  });

  test('someone who cannot change the page sees no Set', async () => {
    await act(async () =>
      root.render(<IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="widget_runway" data={data()} context={context} />),
    );
    expect(host.querySelector('iframe')).not.toBeNull();
    expect(host.querySelector('[data-set-value]')).toBeNull();
    expect(button('Set')).toBeUndefined();
  });

  test('a value already set gets no row', async () => {
    const spec = setWidgetValue(burnTrackerTemplateV1, { blockId: 'widget_runway', key: 'cashInBank', value: 1850000 })!;
    await act(async () =>
      root.render(<IntelligentUiBlock spec={spec} blockId="widget_runway" data={data()} context={context} onSetValue={() => {}} />),
    );
    expect(host.querySelector('[data-set-value]')).toBeNull();
  });
});

describe('setWidgetValue', () => {
  test('sets one value binding in a copy and leaves the original alone', () => {
    const next = setWidgetValue(burnTrackerTemplateV1, { blockId: 'widget_runway', key: 'cashInBank', value: 1850000 });
    expect(next).not.toBeNull();
    expect(findWidget(next!.root, 'widget_runway')!.bindings.cashInBank).toEqual({ kind: 'value', valueType: 'number', value: 1850000 });
    expect(findWidget(burnTrackerTemplateV1.root, 'widget_runway')!.bindings.cashInBank).toEqual({ kind: 'value', valueType: 'number', value: null });
    // Nothing else moved.
    const before = findWidget(burnTrackerTemplateV1.root, 'widget_runway')!.bindings;
    const after = findWidget(next!.root, 'widget_runway')!.bindings;
    expect({ ...after, cashInBank: before.cashInBank }).toEqual(before);
  });

  test('refuses what is not a value binding of that widget, and a number that is not one', () => {
    const spec = burnTrackerTemplateV1;
    const bindings = findWidget(spec.root, 'widget_runway')!.bindings;
    const rowsKey = Object.keys(bindings).find((k) => bindings[k].kind !== 'value')!;
    expect(rowsKey).toBeDefined();
    expect(setWidgetValue(spec, { blockId: 'widget_runway', key: rowsKey, value: 1 })).toBeNull();
    expect(setWidgetValue(spec, { blockId: 'widget_runway', key: 'nope', value: 1 })).toBeNull();
    expect(setWidgetValue(spec, { blockId: 'widget_runway', key: '__proto__', value: 1 })).toBeNull();
    expect(setWidgetValue(spec, { blockId: 'no_such_block', key: 'cashInBank', value: 1 })).toBeNull();
    expect(setWidgetValue(spec, { blockId: 'widget_runway', key: 'cashInBank', value: Number.NaN })).toBeNull();
    expect(setWidgetValue(spec, { blockId: 'widget_runway', key: 'cashInBank', value: Infinity })).toBeNull();
  });
});

test('parseNumber reads a number as a person types one', () => {
  for (const bad of ['12,50', '1,,000', '1,23,4', '1,000,00', '1 2', '1_25', '12.3,4']) {
    expect(parseNumber(bad)).toBeNull();
  }
  expect(parseNumber('1,850,000.50')).toBe(1850000.5);
  expect(parseNumber('1850000')).toBe(1850000);
  expect(parseNumber('18,50,000')).toBe(1850000);
  expect(parseNumber(' 1 850 000 ')).toBe(1850000);
  expect(parseNumber('-12.5')).toBe(-12.5);
  expect(parseNumber('')).toBeNull();
  expect(parseNumber('12abc')).toBeNull();
  expect(parseNumber('1e9')).toBeNull();
  expect(parseNumber('₹100')).toBeNull();
});

test('the gauge distinguishes zero cash and zero runway from missing data', () => {
  // Run the built-in gauge with a single full month of expenses.
  const [markup, script] = burnRunwayGaugeWidget.htmlBundle.split('<script>');
  host.innerHTML = markup;
  const expenses = {
    columns: [
      { type: 'date', propertyId: 'day' },
      { type: 'number', propertyId: 'amount' },
    ],
    rows: [{ values: { day: '2000-01-01', amount: 100 } }],
  };
  const onData = (render: (reads: unknown) => void) => {
    render({ expenses, cashInBank: { value: null } });
    expect(host.querySelector('#g-note')?.textContent).toContain('Confirm or change');
    expect(host.querySelector('#f-left')?.textContent).toBe('Not enough data');
    expect(host.querySelector('#f-cash')?.textContent).toBe('Not set');
    expect(host.querySelector('#f-runway')?.textContent).toBe('Not enough data');
    render({ expenses, cashInBank: { value: 0 } });
    expect(host.querySelector('#f-cash')?.textContent).toBe('₹0');
    expect(host.querySelector('#f-runway')?.textContent).toBe('0.0 months');
  };
  runInNewContext(script.split('</script>')[0], { document, window: { krnlWidget: { onData } } });
});
