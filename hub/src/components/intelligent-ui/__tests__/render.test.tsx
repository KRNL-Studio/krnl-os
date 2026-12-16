// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { IntelligentUiBlock } from '../IntelligentUiBlock';
import { IntelligentUiPage } from '../IntelligentUiPage';
import { createStaticDataSource, type ResolveContext, type UiDatabaseSnapshot } from '../resolve';
import { BURN_DB, BURN_PROPS as P, burnTrackerSampleData, burnTrackerTemplateV1 } from '../templates/burnTracker';
import { ActionSummaryText } from '../blocks/ActionSummaryText';
import { SandboxedWidget } from '../SandboxedWidget';
import type { UiBlock, UiPageSpecV1, UiWidgetDefinitionV1 } from '../schema';
import { BRIDGE_PROTOCOL, NOT_READY, type ConnectMessage } from '../widgetBridge';

const TODAY = '2026-11-24';
const context: ResolveContext = { today: TODAY, locale: 'en-IN' };

let root: Root;
let host: HTMLDivElement;
/** Ports a test held; closed after it so none keeps the process alive. */
const openPorts: MessagePort[] = [];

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
  await act(async () => {
    root.unmount();
  });
  for (const port of openPorts.splice(0)) port.close();
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const render = (node: ReactNode) =>
  act(async () => {
    root.render(node);
  });
const q = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const text = (selector: string) => q(selector)?.textContent ?? '';

describe('the burn tracker page, both tiers', () => {
  test('renders every Tier 1 block and the sandboxed widget', async () => {
    const data = createStaticDataSource(burnTrackerSampleData(TODAY));
    await render(<IntelligentUiPage spec={burnTrackerTemplateV1} data={data} context={context} />);

    expect(text('h1')).toBe('Burn tracker');
    expect(q('[data-ui-page="page_burn_tracker"]')?.getAttribute('data-template')).toBe('burn_tracker');

    // Tier 1: KPIs with the hard cap.
    const spend = q('[data-block-id="kpi_month_spend"]')!;
    expect(spend.querySelector('[data-kpi-value]')?.textContent).toBe('₹2,60,000');
    expect(spend.querySelector('[data-cap-state]')?.getAttribute('data-cap-state')).toBe('warning');
    expect(spend.querySelector('[role="meter"]')?.getAttribute('aria-valuetext')).toBe('₹2,60,000 of ₹3,00,000');
    expect(spend.textContent).toContain('₹40,000 left');
    expect(text('[data-block-id="kpi_last_month"] [data-kpi-value]')).toBe('₹2,36,700');
    expect(text('[data-block-id="kpi_recurring"] [data-kpi-value]')).toBe('₹1,04,400');
    expect(text('[data-block-id="kpi_count"] [data-kpi-value]')).toBe('8');

    // Charts, the calendar and the ledger.
    expect(text('[data-block-id="chart_by_category"]')).toContain('₹95,200');
    expect(q('[data-block-id="chart_monthly"] svg path')).not.toBeNull();
    expect(q('[data-block-id="calendar_renewals"] [data-bucket="overdue"]')?.textContent).toContain('krnl.studio domain');
    const headers = [...host.querySelectorAll('[data-block-id="table_expenses"] th')].map((th) => th.textContent);
    expect(headers).toEqual(['Name', 'Provider', 'Category', 'Date', 'Amount']);
    expect(host.querySelectorAll('[data-block-id="table_expenses"] tbody tr[data-row-id]')).toHaveLength(8);
    expect(text('[data-block-id="table_expenses"] [data-totals]')).toContain('₹2,60,000');
    expect([...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual(['Expenses', 'By category', 'Subscriptions', 'Metered infra']);

    // Tier 2: the runway gauge, sandboxed.
    const frame = q<HTMLIFrameElement>('iframe[data-widget-slug="burn-runway-gauge"]')!;
    expect(frame).not.toBeNull();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame.getAttribute('title')).toBe('Runway');
    // KRNL's own sandbox document, served with its own policy; the widget's markup is not in the page.
    expect(frame.getAttribute('src')).toBe('/widget-sandbox.html');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(host.innerHTML).not.toContain('Spend this month against the hard cap');
    expect(frame.style.height).toBe('300px');
    // The block's header names the widget for a person: no slug, no version.
    expect(text('[data-block-id="widget_runway"]')).not.toContain('burn-runway-gauge');
    expect(text('[data-block-id="widget_runway"]')).not.toContain('1.0.0');

    // The action button has no host handler here, so it cannot run.
    // A Hint says why, so the button keeps its pointer events and is disabled through aria-disabled.
    const action = q<HTMLButtonElement>('[data-block-id="action_log_expense"] button');
    expect(action?.disabled || action?.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  test('a data table runs its rows to the card edges and keeps its title 16 px in, as the other cards do', async () => {
    const data = createStaticDataSource(burnTrackerSampleData(TODAY));
    await render(<IntelligentUiPage spec={burnTrackerTemplateV1} data={data} context={context} />);
    // The header sat flush against the card's left edge: the card dropped its side padding for the table.
    const table = q('[data-block-id="table_expenses"]')!;
    const head = table.querySelector('[data-block-head]')!;
    expect(head.className.split(' ')).toContain('px-4');
    expect(table.className.split(' ')).not.toContain('p-4');
    const kpi = q('[data-block-id="kpi_month_spend"]')!;
    expect(kpi.className.split(' ')).toContain('p-4');
    expect(kpi.querySelector('[data-block-head]')!.className.split(' ')).not.toContain('px-4');
    // A row count is metadata, not a machine fact: 12 text-3 in the sans face. A chart's total is a cost: mono.
    expect(head.lastElementChild?.className).not.toContain('font-mono');
    const total = q('[data-block-id="chart_by_category"] [data-block-head]')!.lastElementChild!;
    expect(total.textContent).toMatch(/^₹[\d,]+$/);
    expect(total.querySelector('.font-mono')?.textContent).toBe(total.textContent);
  });

  test('a deleted property shows a repair card instead of crashing, and offers replacements', async () => {
    const [expenses, ...rest] = burnTrackerSampleData(TODAY);
    const drifted: UiDatabaseSnapshot = {
      ...expenses,
      properties: [...expenses.properties.filter((p) => p.id !== P.amount && p.id !== P.amountUsd), { id: 'p_tax', name: 'Tax', type: 'number' }],
    };
    const onRepairBinding = vi.fn();
    await render(
      <IntelligentUiPage spec={burnTrackerTemplateV1} data={createStaticDataSource([drifted, ...rest])} context={context} onRepairBinding={onRepairBinding} />,
    );
    const repairs = host.querySelectorAll('[data-ui-repair]');
    expect(repairs.length).toBeGreaterThan(0);
    expect(repairs[0].textContent).toContain('Repair binding');
    expect(repairs[0].textContent).toContain('The value property was deleted from Expenses.');
    // Blocks that do not read the amount still render.
    expect(text('[data-block-id="kpi_count"] [data-kpi-value]')).toBe('8');
    expect(text('[data-block-id="kpi_recurring"] [data-kpi-value]')).toBe('₹1,04,400');
    // The ledger lost one column and says so inline.
    expect(text('[data-block-id="table_expenses"]')).toContain('Some fields are hidden');
    const use = [...repairs[0].querySelectorAll('button')].find((b) => b.textContent === 'Use this property')!;
    await act(async () => use.click());
    expect(onRepairBinding).toHaveBeenCalledWith({ blockId: 'kpi_month_spend', path: ['propertyId'], propertyId: 'p_tax' });
  });

  test('a renamed property shows its new name', async () => {
    const [expenses, ...rest] = burnTrackerSampleData(TODAY);
    const renamed = { ...expenses, properties: expenses.properties.map((p) => (p.id === P.amount ? { ...p, name: 'Spend' } : p)) };
    await render(<IntelligentUiPage spec={burnTrackerTemplateV1} data={createStaticDataSource([renamed, ...rest])} context={context} />);
    const headers = [...host.querySelectorAll('[data-block-id="table_expenses"] th')].map((th) => th.textContent);
    expect(headers).toContain('Spend');
    expect(headers).not.toContain('Amount');
  });

  test('an invalid spec says what is wrong instead of rendering', async () => {
    await render(<IntelligentUiPage spec={{ specVersion: 1, id: 'x', title: 'X', root: { type: 'script', id: 'r' } }} data={createStaticDataSource([])} />);
    expect(text('[data-ui-invalid]')).toContain('This page could not be shown');
    expect(text('[data-ui-invalid]')).toContain('Unknown block type: script');
  });
});

describe('embedding one block in a doc', () => {
  test('renders an embeddable block on its own', async () => {
    await render(<IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="kpi_month_spend" data={createStaticDataSource(burnTrackerSampleData(TODAY))} context={context} />);
    expect(q('[data-ui-embed]')).not.toBeNull();
    expect(text('[data-kpi-value]')).toBe('₹2,60,000');
  });

  test('refuses a block the page does not list as embeddable', async () => {
    await render(<IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="kpi_count" data={createStaticDataSource(burnTrackerSampleData(TODAY))} context={context} />);
    expect(text('[data-ui-embed-refused]')).toBe('This block is not embeddable.');
  });

  test('renders a bare block without a page', async () => {
    await render(
      <IntelligentUiBlock
        trusted
        block={{ type: 'kpi_card', id: 'solo', title: 'Expenses', databaseId: BURN_DB.expenses, aggregation: 'count', format: 'number' }}
        data={createStaticDataSource(burnTrackerSampleData(TODAY))}
        context={context}
      />,
    );
    expect(text('[data-kpi-value]')).toBe('48');
  });

  test('a button that writes asks first even without a confirmMessage, then runs', async () => {
    const onExecuteAction = vi.fn();
    const action = { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Printer ink' } } as const;
    await render(
      <IntelligentUiBlock
        trusted
        block={{ type: 'action_button', id: 'add', label: 'Log it', action }}
        data={createStaticDataSource(burnTrackerSampleData(TODAY))}
        context={context}
        onExecuteAction={onExecuteAction}
      />,
    );
    const button = q<HTMLButtonElement>('[data-block-id="add"] button')!;
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    await act(async () => button.click());
    expect(onExecuteAction).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Add a row to Expenses?');
    const buttons = [...document.querySelectorAll('button')].filter((b) => b.textContent === 'Log it');
    const confirm = buttons[buttons.length - 1];
    await act(async () => confirm.click());
    await act(settle);
    expect(onExecuteAction).toHaveBeenCalledWith(action, { source: 'block', blockId: 'add' });
  });
});

const settle = () => new Promise((r) => setTimeout(r, 10));

/**
 * Stands in for the sandbox document: catches what the host posts to the frame's window (the one
 * connect, with its port), and fires the frame's load.
 */
async function connectFrame(frame: HTMLIFrameElement) {
  const posted: { message: ConnectMessage; ports: MessagePort[] }[] = [];
  const fakeWindow = { postMessage: (message: ConnectMessage, _origin: string, ports: MessagePort[] = []) => posted.push({ message, ports }) };
  Object.defineProperty(frame, 'contentWindow', { configurable: true, get: () => fakeWindow });
  await act(async () => {
    frame.dispatchEvent(new Event('load'));
  });
  expect(posted).toHaveLength(1);
  const [{ message, ports }] = posted;
  expect(ports).toHaveLength(1);
  const port = ports[0];
  openPorts.push(port);
  const inbox: Record<string, unknown>[] = [];
  port.onmessage = (e: MessageEvent) => inbox.push(e.data as Record<string, unknown>);
  const send = (data: Record<string, unknown>) =>
    act(async () => {
      port.postMessage({ protocol: BRIDGE_PROTOCOL, nonce: message.nonce, ...data });
      await settle();
    });
  return { message, port, inbox, send, posted, fakeWindow };
}

const withWidgetVersion = (version: string, html = burnTrackerTemplateV1.widgets![0].htmlBundle): UiPageSpecV1 => ({
  ...burnTrackerTemplateV1,
  widgets: [{ ...burnTrackerTemplateV1.widgets![0], htmlBundle: html, manifest: { ...burnTrackerTemplateV1.widgets![0].manifest, version } }],
});

describe('the sandboxed widget bridge in the page', () => {
  // happy-dom does not load frames; it says so on the console, which is noise here.
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
  const data = () => createStaticDataSource(burnTrackerSampleData(TODAY));
  async function mountWidget(onExecuteAction = vi.fn(), spec: UiPageSpecV1 = burnTrackerTemplateV1) {
    await render(<IntelligentUiBlock spec={spec} blockId="widget_runway" data={data()} context={context} onExecuteAction={onExecuteAction} />);
    const frame = q<HTMLIFrameElement>('iframe')!;
    const bridge = await connectFrame(frame);
    return { frame, onExecuteAction, ...bridge };
  }
  const ready = async (send: (d: Record<string, unknown>) => Promise<void>, inbox: unknown[]) => {
    await send({ type: 'ready' });
    inbox.length = 0;
  };

  test('the frame gets one connect with one port, a 128-bit nonce and nothing else', async () => {
    const { message, inbox } = await mountWidget();
    expect(message).toEqual({ protocol: BRIDGE_PROTOCOL, type: 'connect', nonce: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(inbox).toEqual([]);
  });

  test('the srcdoc fallback is KRNL sandbox document too: no widget markup, no nonce', async () => {
    await render(<IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="widget_runway" data={data()} context={context} widgetSandboxSrc={null} />);
    const frame = q<HTMLIFrameElement>('iframe')!;
    expect(frame.hasAttribute('src')).toBe(false);
    const doc = frame.getAttribute('srcdoc') ?? '';
    expect(doc).toContain('window,"krnlWidget"');
    expect(doc).not.toContain('Spend this month against the hard cap');
    expect(doc).not.toMatch(/[0-9a-f]{32}/);
  });

  test('delivers the markup and only the declared reads after ready, over the port', async () => {
    const { inbox, send } = await mountWidget();
    await send({ type: 'ready' });
    const init = inbox[0] as { type: string; html: string; reads: Record<string, unknown> };
    expect(init.type).toBe('init');
    expect(init.html).toContain('Spend this month against the hard cap');
    expect(Object.keys(init.reads).sort()).toEqual(['cashInBank', 'expenses', 'hardCap', 'monthSpend']);
    expect(JSON.stringify(init.reads)).not.toContain('Vendor');
  });

  test('ready is one-shot: a second ready gets nothing', async () => {
    const { inbox, send } = await mountWidget();
    await send({ type: 'ready' });
    await send({ type: 'ready' });
    expect(inbox.map((m) => m.type)).toEqual(['init']);
  });

  test('window messages are never listened to, even with the right nonce from the frame', async () => {
    const { inbox, message, fakeWindow } = await mountWidget();
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data: { protocol: BRIDGE_PROTOCOL, nonce: message.nonce, type: 'ready' }, source: fakeWindow as unknown as Window }));
      await settle();
    });
    expect(inbox).toEqual([]);
  });

  test('a message with the wrong nonce gets no answer', async () => {
    const { inbox, send } = await mountWidget();
    await send({ type: 'ready', nonce: '0'.repeat(32) });
    expect(inbox).toEqual([]);
  });

  test('an action asked before ready is refused without a dialog', async () => {
    const { inbox, send, onExecuteAction } = await mountWidget();
    await send({ type: 'requestAction', requestId: 'a0', action: { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'x' } } });
    expect(document.body.textContent).not.toContain('Asked by the');
    expect(onExecuteAction).not.toHaveBeenCalled();
    expect(inbox).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a0', ok: false, error: NOT_READY })]);
  });

  test('resizes within bounds', async () => {
    const { frame, send, inbox } = await mountWidget();
    await ready(send, inbox);
    await send({ type: 'resize', height: 4000 });
    expect(frame.style.height).toBe('1600px');
    await send({ type: 'resize', height: 12 });
    expect(frame.style.height).toBe('80px');
  });

  test('an undeclared action is refused without a dialog', async () => {
    const { inbox, send, onExecuteAction } = await mountWidget();
    await ready(send, inbox);
    await send({ type: 'requestAction', requestId: 'a1', action: { type: 'db_row_update', databaseId: BURN_DB.expenses, rowId: 'exp_5_0', values: { [P.amount]: 1 } } });
    expect(document.body.textContent).not.toContain('Asked by the');
    expect(onExecuteAction).not.toHaveBeenCalled();
    expect(inbox).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a1', ok: false })]);
  });

  test('a granted action asks in a Kernel dialog, then runs', async () => {
    const { inbox, send, onExecuteAction } = await mountWidget();
    await ready(send, inbox);
    const action = { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Printer ink', [P.amount]: 1200, [P.date]: TODAY } };
    await send({ type: 'requestAction', requestId: 'a2', action });
    const body = document.body.textContent ?? '';
    expect(body).toContain('Add a row to Expenses?');
    expect(body).toContain('Asked by the Monthly Burn and Hard-Cap Runway Gauge widget.');
    expect(body).toContain('₹1,200');
    expect(onExecuteAction).not.toHaveBeenCalled();
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Add row')!;
    await act(async () => confirm.click());
    await act(settle);
    expect(onExecuteAction).toHaveBeenCalledWith(action, { source: 'widget', blockId: 'widget_runway', widgetSlug: 'burn-runway-gauge', widgetVersion: '1.0.0' });
    expect(inbox).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a2', ok: true })]);
  });

  test('a granted action that fails after the yes says so in KRNL, not only to the widget', async () => {
    const failed = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const { inbox, send } = await mountWidget(vi.fn().mockRejectedValue(new ConvexError({ message: 'You can only read Expenses.' })));
    await ready(send, inbox);
    const action = { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Printer ink', [P.amount]: 1200, [P.date]: TODAY } };
    await send({ type: 'requestAction', requestId: 'a5', action });
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Add row')!;
    await act(async () => confirm.click());
    await act(settle);
    expect(failed).toHaveBeenCalledWith('You can only read Expenses.');
    expect(inbox).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a5', ok: false })]);
  });

  test('a second load closes the port, stops the widget and drops an open question', async () => {
    const { inbox, send, onExecuteAction, frame } = await mountWidget();
    await ready(send, inbox);
    await send({ type: 'requestAction', requestId: 'a3', action: { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Ink' } } });
    expect(document.body.textContent).toContain('Add a row to Expenses?');
    await act(async () => {
      frame.dispatchEvent(new Event('load'));
    });
    expect(q('[data-widget-stopped="navigated"]')?.textContent).toContain('tried to load another page');
    expect(q('iframe')).toBeNull();
    expect(document.body.textContent).not.toContain('Add a row to Expenses?');
    // The port is closed: what the frame sends now reaches nothing, and nothing ran.
    await send({ type: 'requestAction', requestId: 'a4', action: { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Ink' } } });
    expect(onExecuteAction).not.toHaveBeenCalled();
    expect(inbox).toEqual([]);
  });

  test('a new widget definition is a fresh mount: new frame, new nonce, the old question dropped', async () => {
    const onExecuteAction = vi.fn();
    const { inbox, send, message, frame } = await mountWidget(onExecuteAction);
    await ready(send, inbox);
    await send({ type: 'requestAction', requestId: 'a5', action: { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Ink' } } });
    expect(document.body.textContent).toContain('Add a row to Expenses?');
    await render(
      <IntelligentUiBlock spec={withWidgetVersion('1.1.0')} blockId="widget_runway" data={data()} context={context} onExecuteAction={onExecuteAction} />,
    );
    const next = q<HTMLIFrameElement>('iframe')!;
    expect(next).not.toBe(frame);
    expect(next.getAttribute('data-widget-version')).toBe('1.1.0');
    expect(document.body.textContent).not.toContain('Add a row to Expenses?');
    const fresh = await connectFrame(next);
    expect(fresh.message.nonce).not.toBe(message.nonce);
    await send({ type: 'requestAction', requestId: 'a6', action: { type: 'db_row_create', databaseId: BURN_DB.expenses, values: { [P.item]: 'Ink' } } });
    expect(onExecuteAction).not.toHaveBeenCalled();
  });

  test('new markup under the same version is a fresh mount too', async () => {
    const { frame } = await mountWidget();
    await render(
      <IntelligentUiBlock spec={withWidgetVersion('1.0.0', '<p>Other markup</p>')} blockId="widget_runway" data={data()} context={context} />,
    );
    expect(q('iframe')).not.toBe(frame);
  });

  test('a sandbox that never answers ends in a calm card', async () => {
    const definition: UiWidgetDefinitionV1 = burnTrackerTemplateV1.widgets![0];
    await render(<SandboxedWidget definition={definition} reads={{}} describeAction={() => ({ title: '', confirmLabel: '', lines: [] })} startTimeoutMs={20} />);
    await connectFrame(q<HTMLIFrameElement>('iframe')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(q('[data-widget-stopped="no_answer"]')?.textContent).toContain('could not start here');
  });
});

describe('embedding follows the spec, always', () => {
  const data = () => createStaticDataSource(burnTrackerSampleData(TODAY));
  const solo: UiBlock = { type: 'kpi_card', id: 'kpi_count', title: 'All rows', databaseId: BURN_DB.expenses, aggregation: 'count', format: 'number' };

  test('a block passed beside a spec cannot get round the spec embedding rules', async () => {
    const props = { spec: burnTrackerTemplateV1, blockId: 'kpi_count', block: solo, trusted: true } as unknown as Parameters<typeof IntelligentUiBlock>[0];
    await render(<IntelligentUiBlock {...props} data={data()} context={context} />);
    expect(text('[data-ui-embed-refused]')).toBe('This block is not embeddable.');
    expect(q('[data-kpi-value]')).toBeNull();
  });

  test('an invalid spec is refused, even for a listed block', async () => {
    const broken = { ...burnTrackerTemplateV1, root: { ...burnTrackerTemplateV1.root, type: 'script' } };
    await render(<IntelligentUiBlock spec={broken} blockId="kpi_month_spend" data={data()} context={context} />);
    expect(text('[data-ui-embed-refused]')).toBe('This block could not be shown: its page has problems.');
  });

  test('a page that does not say it may be embedded is not', async () => {
    const { embeddable: _, ...quiet } = burnTrackerTemplateV1;
    await render(<IntelligentUiBlock spec={quiet} blockId="kpi_month_spend" data={data()} context={context} />);
    expect(text('[data-ui-embed-refused]')).toBe('This page does not allow its blocks to be embedded.');
  });

  test('a bare block renders only when the host marks it trusted', async () => {
    const props = { block: solo } as unknown as Parameters<typeof IntelligentUiBlock>[0];
    await render(<IntelligentUiBlock {...props} data={data()} context={context} />);
    expect(q('[data-ui-embed-refused]')).not.toBeNull();
  });
});

describe('a page that fails while drawing', () => {
  test('ends in a calm card, not a crash', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exploding = { getDatabase: () => { throw new Error('storage is gone'); } };
    await render(<IntelligentUiPage spec={burnTrackerTemplateV1} data={exploding} context={context} />);
    expect(text('[data-ui-crashed="page"]')).toContain('This page could not be shown');
  });

  test('an embedded block that fails ends in its own card', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exploding = { getDatabase: () => { throw new Error('storage is gone'); } };
    await render(<IntelligentUiBlock spec={burnTrackerTemplateV1} blockId="kpi_month_spend" data={exploding} context={context} />);
    expect(text('[data-ui-crashed="block"]')).toContain('This block could not be shown');
  });
});

describe('tabs', () => {
  test('when a live update removes the open tab, the first tab left opens', async () => {
    const data = createStaticDataSource(burnTrackerSampleData(TODAY));
    await render(<IntelligentUiPage spec={burnTrackerTemplateV1} data={data} context={context} />);
    const subs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === 'Subscriptions')!;
    await act(async () => subs.click());
    expect(text('[role="tab"][aria-selected="true"]')).toBe('Subscriptions');
    const spec = structuredClone(burnTrackerTemplateV1);
    const walk = (b: UiBlock): void => {
      if (b.type === 'tabs') b.tabs = b.tabs.filter((t) => t.id !== 'tab_subscriptions' && t.id !== 'tab_expenses');
      else if ('children' in b) b.children.forEach(walk);
    };
    walk(spec.root);
    await render(<IntelligentUiPage spec={spec} data={data} context={context} />);
    expect(text('[role="tab"][aria-selected="true"]')).toBe('By category');
  });
});

describe('the KPI meter', () => {
  const kpi = (capValue: number): UiBlock => ({
    type: 'kpi_card', id: 'k', title: 'Spend', databaseId: 'db', propertyId: 'amt', aggregation: 'sum', format: 'number', capTarget: { value: capValue },
  });
  const data = (amounts: number[]) =>
    createStaticDataSource([{ id: 'db', name: 'D', properties: [{ id: 'amt', name: 'Amount', type: 'number' }], rows: amounts.map((amt, i) => ({ id: `r${i}`, values: { amt } })) }]);

  test('over the cap: the position stays on the scale, the words carry the real figure', async () => {
    await render(<IntelligentUiBlock trusted block={kpi(100)} data={data([150])} context={context} />);
    const meter = q('[role="meter"]')!;
    expect(meter.getAttribute('aria-valuenow')).toBe('100');
    expect(meter.getAttribute('aria-valuemax')).toBe('100');
    expect(meter.getAttribute('aria-valuetext')).toBe('150 of 100');
    expect((meter.firstElementChild as HTMLElement).style.width).toBe('100%');
  });

  test('below zero: the meter is empty, the words still say it', async () => {
    await render(<IntelligentUiBlock trusted block={kpi(100)} data={data([-40])} context={context} />);
    const meter = q('[role="meter"]')!;
    expect(meter.getAttribute('aria-valuenow')).toBe('0');
    expect(meter.getAttribute('aria-valuetext')).toBe('-40 of 100');
    expect((meter.firstElementChild as HTMLElement).style.width).toBe('0%');
  });
});

describe('charts with negative values', () => {
  const data = createStaticDataSource([
    {
      id: 'db',
      name: 'P&L',
      properties: [
        { id: 'kind', name: 'Kind', type: 'select', settings: { options: [{ id: 'in', name: 'Income', color: 'green' }, { id: 'out', name: 'Refunds', color: 'red' }] } },
        { id: 'amt', name: 'Amount', type: 'number' },
      ],
      rows: [
        { id: 'a', values: { kind: 'in', amt: 300 } },
        { id: 'b', values: { kind: 'out', amt: -100 } },
      ],
    },
  ]);
  const chart = (chartType: 'bar' | 'donut' | 'line'): UiBlock => ({ type: 'chart_block', id: 'c', databaseId: 'db', chartType, groupByPropertyId: 'kind', valuePropertyId: 'amt', aggregation: 'sum', format: 'number' });

  test('a donut gives a negative no slice and no share', async () => {
    await render(<IntelligentUiBlock trusted block={chart('donut')} data={data} context={context} />);
    expect([...host.querySelectorAll('[data-share]')].map((s) => s.textContent)).toEqual(['100%', '']);
    expect(host.querySelectorAll('svg circle')).toHaveLength(3); // the track and one slice per group; the negative draws nothing
    expect(text('[data-ui-block="chart_block"]')).toContain('-100');
  });

  test('a bar of a negative value is drawn by its size, in the neutral colour', async () => {
    await render(<IntelligentUiBlock trusted block={chart('bar')} data={data} context={context} />);
    const negative = q<HTMLElement>('[data-negative]')!;
    expect(negative.style.width).toBe(`${(100 / 300) * 100}%`);
  });

  test('a line through a negative value stays inside the chart', async () => {
    await render(<IntelligentUiBlock trusted block={chart('line')} data={data} context={context} />);
    const d = q('svg path')?.getAttribute('d') ?? '';
    const ys = [...d.matchAll(/[ML][\d.]+,(-?[\d.]+)/g)].map((m) => Number(m[1]));
    expect(ys).toHaveLength(2);
    for (const y of ys) expect(y >= 0 && y <= 100).toBe(true);
  });
});

describe('the confirmation shows the whole action', () => {
  test('a long value is never cut off silently, and an update names its row by id', async () => {
    const long = 'x'.repeat(500) + 'END';
    await render(<ActionSummaryText summary={{ title: 't', confirmLabel: 'c', lines: [{ propertyId: 'p', name: 'Notes', value: long }], row: { id: 'row_42', title: 'Office rent' } }} />);
    expect(text('[data-action-row]')).toContain('Office rent');
    expect(text('[data-action-row]')).toContain('row_42');
    const more = [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Show all'))!;
    expect(more.textContent).toBe('Show all 503 characters');
    expect(text('[data-action-value]')).not.toContain('END');
    await act(async () => more.click());
    expect(text('[data-action-value]')).toBe(long);
  });
});

describe('the totals row', () => {
  const table = (propertyIds: string[]): UiBlock => ({ type: 'data_table', id: 'tbl', databaseId: BURN_DB.expenses, propertyIds, showTotals: true });

  test('names itself when the first column is a number', async () => {
    await render(<IntelligentUiBlock trusted block={table([P.amount, P.item])} data={createStaticDataSource(burnTrackerSampleData(TODAY))} context={context} />);
    const cells = [...host.querySelectorAll('[data-totals] td')].map((td) => td.textContent ?? '');
    expect(cells[0]).not.toContain('Total');
    expect(cells[1]).toBe('Total');
  });

  test('names itself when every column is a number', async () => {
    await render(<IntelligentUiBlock trusted block={table([P.amount])} data={createStaticDataSource(burnTrackerSampleData(TODAY))} context={context} />);
    expect(text('[data-totals] td')).toMatch(/^Total ₹/);
  });
});
