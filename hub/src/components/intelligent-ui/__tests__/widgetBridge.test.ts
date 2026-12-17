import fs from 'node:fs';
import path from 'node:path';
import { ConvexError } from 'convex/values';
import { describe, expect, test, vi } from 'vitest';
import type { WidgetReadPayload } from '../resolve';
import type { UiWidgetDefinitionV1, UiWidgetManifestV1 } from '../schema';
import {
  BRIDGE_PROTOCOL,
  BUSY,
  NOT_READY,
  SANDBOX_RUNTIME,
  WIDGET_CSP,
  WIDGET_SANDBOX,
  WIDGET_SANDBOX_PATH,
  WIDGET_SANDBOX_RESPONSE_HEADERS,
  acceptWidgetMessage,
  authorizeWidgetAction,
  buildSandboxDocument,
  clampHeight,
  createNonce,
  createWidgetHost,
  deliveredRowIdsOf,
  themeCss,
  widgetDefinitionKey,
  type HostMessage,
  type RowAccess,
  type WidgetHostOptions,
  type WidgetReadsRecord,
} from '../widgetBridge';

const manifest: UiWidgetManifestV1 = {
  manifestVersion: 1,
  slug: 'test-widget',
  name: 'Test widget',
  version: '1.0.0',
  reads: [
    { key: 'spend', kind: 'aggregate' },
    { key: 'rows', kind: 'rows' },
  ],
  allowedActions: [
    { type: 'db_row_create', databaseId: 'db_expenses', propertyIds: ['amount', 'item'] },
    { type: 'db_row_update', databaseId: 'db_expenses', propertyIds: ['reviewed'] },
    { type: 'open_url', urlPrefixes: ['https://os.krnl.studio/'] },
  ],
};

const rowsRead = (ids: string[]): WidgetReadPayload => ({
  kind: 'rows',
  database: { id: 'db_expenses', name: 'Expenses' },
  columns: [],
  rows: ids.map((id) => ({ id, values: {}, text: {} })),
  total: ids.length,
});
const readsWith = (ids: string[]): WidgetReadsRecord => ({ spend: { kind: 'aggregate', value: 10, formatted: '₹10', rowCount: 1 }, rows: rowsRead(ids) });
const access = (delivered: string[], eligible = delivered): RowAccess => ({
  delivered: new Map([['db_expenses', new Set(delivered)]]),
  eligible: new Map([['db_expenses', new Set(eligible)]]),
});
const update = (rowId = 'row_seen') => ({ type: 'db_row_update', databaseId: 'db_expenses', rowId, values: { reviewed: true } });

function setup(overrides: Partial<WidgetHostOptions> = {}, initialRows = ['row_seen']) {
  const nonce = createNonce();
  const posted: HostMessage[] = [];
  let reads = readsWith(initialRows);
  const options: WidgetHostOptions = {
    manifest,
    nonce,
    htmlBundle: '<p>Widget</p>',
    post: (m) => posted.push(m),
    getReads: () => reads,
    getTheme: () => ({ mode: 'dark', tokens: { '--background': 'black' } }),
    confirm: vi.fn(async () => true),
    execute: vi.fn(async () => {}),
    onResize: vi.fn(),
    onRefused: vi.fn(),
    ...overrides,
  };
  const host = createWidgetHost(options);
  const send = (data: Record<string, unknown>) => host.handle({ protocol: BRIDGE_PROTOCOL, nonce, ...data });
  const setRows = (ids: string[]) => (reads = readsWith(ids));
  return { host, nonce, posted, options, send, setRows };
}

async function readySetup(overrides: Partial<WidgetHostOptions> = {}, rows?: string[]) {
  const s = setup(overrides, rows);
  await s.send({ type: 'ready' });
  s.posted.length = 0;
  return s;
}

describe('message checks', () => {
  test('a message with the wrong nonce is dropped', () => {
    expect(acceptWidgetMessage({ protocol: BRIDGE_PROTOCOL, nonce: createNonce(), type: 'ready' }, createNonce())).toBeNull();
  });

  test('unknown message types and malformed fields are dropped', () => {
    const nonce = createNonce();
    const check = (data: unknown) => acceptWidgetMessage(data, nonce);
    expect(check(null)).toBeNull();
    expect(check('ready')).toBeNull();
    expect(check({ protocol: BRIDGE_PROTOCOL, nonce, type: 'readCookies' })).toBeNull();
    expect(check({ protocol: BRIDGE_PROTOCOL, nonce, type: 'resize', height: 'tall' })).toBeNull();
    expect(check({ protocol: BRIDGE_PROTOCOL, nonce, type: 'requestAction', requestId: '<script>' })).toBeNull();
    expect(check({ protocol: 'other', nonce, type: 'ready' })).toBeNull();
    expect(check({ protocol: BRIDGE_PROTOCOL, nonce, type: 'ready' })).toEqual({ type: 'ready' });
  });

  test('nonces are 128 random bits and differ per mount', () => {
    const a = createNonce();
    const b = createNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});

describe('the host', () => {
  test('answers ready with the markup, the declared reads and the theme, under its nonce', async () => {
    const { posted, send, nonce } = setup();
    await send({ type: 'ready' });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ protocol: BRIDGE_PROTOCOL, nonce, type: 'init', html: '<p>Widget</p>', reads: { spend: { value: 10 } }, theme: { mode: 'dark' } });
  });

  test('the ready handshake is one-shot: a second ready sends nothing', async () => {
    const { posted, send, options } = setup({ onReady: vi.fn() });
    await send({ type: 'ready' });
    await send({ type: 'ready' });
    await send({ type: 'ready' });
    expect(posted.map((m) => m.type)).toEqual(['init']);
    expect(options.onReady).toHaveBeenCalledTimes(1);
  });

  test('refuses every action asked before ready, without asking the person', async () => {
    const { posted, send, options } = setup();
    await send({ type: 'requestAction', requestId: 'a0', action: { type: 'open_url', url: 'https://os.krnl.studio/x' } });
    expect(options.confirm).not.toHaveBeenCalled();
    expect(posted).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a0', ok: false, error: NOT_READY })]);
  });

  test('ignores resizes before ready', async () => {
    const { send, options } = setup();
    await send({ type: 'resize', height: 300 });
    expect(options.onResize).not.toHaveBeenCalled();
  });

  test('ignores everything with the wrong nonce', async () => {
    const { posted, host, options } = setup();
    await host.handle({ protocol: BRIDGE_PROTOCOL, nonce: 'f'.repeat(32), type: 'ready' });
    await host.handle({ protocol: BRIDGE_PROTOCOL, nonce: 'f'.repeat(32), type: 'requestAction', requestId: 'a1', action: { type: 'open_url', url: 'https://os.krnl.studio/x' } });
    expect(posted).toEqual([]);
    expect(options.confirm).not.toHaveBeenCalled();
  });

  test('pushes data only after ready, and never after close', async () => {
    const { posted, host, send } = setup();
    host.pushData();
    expect(posted).toEqual([]);
    await send({ type: 'ready' });
    host.pushData();
    expect(posted.map((m) => m.type)).toEqual(['init', 'data']);
    host.close();
    host.pushData();
    host.pushTheme();
    await send({ type: 'resize', height: 100 });
    expect(posted.map((m) => m.type)).toEqual(['init', 'data']);
  });

  test('sends the theme only when it changed', async () => {
    let mode: 'light' | 'dark' = 'dark';
    const { posted, host } = await readySetup({ getTheme: () => ({ mode, tokens: {} }) });
    host.pushTheme();
    expect(posted).toEqual([]);
    mode = 'light';
    host.pushTheme();
    host.pushTheme();
    expect(posted.map((m) => m.type)).toEqual(['theme']);
  });

  test('clamps the height between 80 and 1600', async () => {
    const { send, options } = await readySetup();
    await send({ type: 'resize', height: 10 });
    await send({ type: 'resize', height: 50_000 });
    await send({ type: 'resize', height: 412.4 });
    expect(vi.mocked(options.onResize).mock.calls.map((c) => c[0])).toEqual([80, 1600, 412]);
    expect(clampHeight(Number.NaN)).toBe(240);
  });

  test('refuses an action type the manifest does not grant, without asking', async () => {
    const strict: UiWidgetManifestV1 = { ...manifest, allowedActions: [] };
    const { posted, send, options } = await readySetup({ manifest: strict });
    await send({ type: 'requestAction', requestId: 'a1', action: { type: 'db_row_create', databaseId: 'db_expenses', values: { amount: 5 } } });
    expect(options.confirm).not.toHaveBeenCalled();
    expect(options.execute).not.toHaveBeenCalled();
    expect(posted).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a1', ok: false, error: 'This widget is not allowed to add rows.' })]);
  });

  test('refuses writes to undeclared fields, other databases, unseen rows and other sites', () => {
    const cases: [unknown, string][] = [
      [{ type: 'db_row_create', databaseId: 'db_expenses', values: { amount: 5, salary: 1 } }, 'This widget is not allowed to change those fields.'],
      [{ type: 'db_row_create', databaseId: 'db_payroll', values: { amount: 5 } }, 'This widget is not allowed to change that database.'],
      [update('row_never_shown'), 'This widget can only change rows it was shown.'],
      [{ type: 'open_url', url: 'https://evil.example/' }, 'This widget is not allowed to open that link.'],
      [{ type: 'open_url', url: 'https://os.krnl.studio.evil.example/' }, 'This widget is not allowed to open that link.'],
      [{ type: 'open_url', url: 'javascript:alert(1)' }, 'The widget asked for an action KRNL does not understand.'],
      [{ type: 'db_row_delete', databaseId: 'db_expenses', rowId: 'row_seen' }, 'The widget asked for an action KRNL does not understand.'],
    ];
    for (const [action, reason] of cases) expect(authorizeWidgetAction(manifest, action, access(['row_seen']))).toEqual({ allowed: false, reason });
  });

  test('an update needs the row both in the last reads sent and in the live reads', () => {
    expect(authorizeWidgetAction(manifest, update(), access(['row_seen'], ['row_seen'])).allowed).toBe(true);
    expect(authorizeWidgetAction(manifest, update(), access(['row_seen'], []))).toEqual({
      allowed: false,
      reason: 'That row is no longer in what this widget reads, so it was not changed.',
    });
    expect(authorizeWidgetAction(manifest, update(), access([], ['row_seen']))).toEqual({ allowed: false, reason: 'This widget can only change rows it was shown.' });
    // A database id that is a prototype key reaches nothing.
    expect(authorizeWidgetAction({ ...manifest, allowedActions: [{ type: 'db_row_update', databaseId: 'constructor', propertyIds: ['x'] }] }, { type: 'db_row_update', databaseId: 'constructor', rowId: 'r', values: { x: 1 } }).allowed).toBe(false);
  });

  test('tracks the rows of the exact payload last sent, not rows it was sent long ago', async () => {
    const { send, setRows, host, options, posted } = setup({}, ['row_old']);
    await send({ type: 'ready' });
    expect([...(host.deliveredRowIds.get('db_expenses') ?? [])]).toEqual(['row_old']);
    setRows(['row_new']);
    host.pushData();
    expect([...(host.deliveredRowIds.get('db_expenses') ?? [])]).toEqual(['row_new']);
    posted.length = 0;
    await send({ type: 'requestAction', requestId: 'a1', action: update('row_old') });
    expect(options.confirm).not.toHaveBeenCalled();
    expect(posted).toEqual([expect.objectContaining({ requestId: 'a1', ok: false, error: 'This widget can only change rows it was shown.' })]);
  });

  test('a row that leaves the live data while the person decides is not changed', async () => {
    let answer: (yes: boolean) => void = () => {};
    const { send, setRows, options, posted } = await readySetup({ confirm: vi.fn(() => new Promise<boolean>((r) => (answer = r))) });
    const pending = send({ type: 'requestAction', requestId: 'a1', action: update() });
    expect(options.confirm).toHaveBeenCalledTimes(1);
    setRows([]); // the row was archived, or no longer matches the filter
    answer(true);
    await pending;
    expect(options.execute).not.toHaveBeenCalled();
    expect(options.onRefused).toHaveBeenCalledWith('That row is no longer in what this widget reads, so it was not changed.');
    expect(posted).toEqual([expect.objectContaining({ requestId: 'a1', ok: false })]);
  });

  test('closing while the person decides runs nothing and answers nothing', async () => {
    let answer: (yes: boolean) => void = () => {};
    const { send, host, options, posted } = await readySetup({ confirm: vi.fn(() => new Promise<boolean>((r) => (answer = r))) });
    const pending = send({ type: 'requestAction', requestId: 'a1', action: update() });
    host.close();
    answer(true);
    await pending;
    expect(options.execute).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  test('a granted action waits for the person, then runs', async () => {
    const { posted, send, options } = await readySetup();
    const action = update();
    await send({ type: 'requestAction', requestId: 'a2', action });
    expect(options.confirm).toHaveBeenCalledWith(action);
    expect(options.execute).toHaveBeenCalledWith(action);
    expect(posted).toEqual([expect.objectContaining({ type: 'actionResult', requestId: 'a2', ok: true })]);
  });

  test('a refused write reaches the widget as words, not as JSON', async () => {
    const refused = new ConvexError({ code: 'bad_request', message: 'Date needs a valid date or range' });
    const { posted, send } = await readySetup({ execute: vi.fn(() => Promise.reject(refused)) });
    await send({ type: 'requestAction', requestId: 'a6', action: update() });
    expect(posted).toEqual([expect.objectContaining({ requestId: 'a6', ok: false, error: 'Date needs a valid date or range' })]);
  });

  test('a cancelled action never runs', async () => {
    const { posted, send, options } = await readySetup({ confirm: vi.fn(async () => false) });
    await send({ type: 'requestAction', requestId: 'a3', action: { type: 'open_url', url: 'https://os.krnl.studio/w' } });
    expect(options.execute).not.toHaveBeenCalled();
    expect(posted).toEqual([expect.objectContaining({ ok: false, error: 'Cancelled' })]);
  });

  test('one question at a time: a second request while one waits is refused', async () => {
    let answer: (yes: boolean) => void = () => {};
    const { posted, send, options } = await readySetup({ confirm: vi.fn(() => new Promise<boolean>((r) => (answer = r))) });
    const first = send({ type: 'requestAction', requestId: 'a4', action: { type: 'open_url', url: 'https://os.krnl.studio/1' } });
    await send({ type: 'requestAction', requestId: 'a5', action: { type: 'open_url', url: 'https://os.krnl.studio/2' } });
    expect(posted).toEqual([expect.objectContaining({ requestId: 'a5', ok: false, error: BUSY })]);
    answer(true);
    await first;
    expect(options.execute).toHaveBeenCalledTimes(1);
    expect(posted[1]).toMatchObject({ requestId: 'a4', ok: true });
  });
});

describe('links a widget may open', () => {
  const linkManifest = (urlPrefixes: string[]): UiWidgetManifestV1 => ({ ...manifest, allowedActions: [{ type: 'open_url', urlPrefixes }] });
  const open = (urlPrefixes: string[], url: string) => authorizeWidgetAction(linkManifest(urlPrefixes), { type: 'open_url', url });

  test('runs the canonical URL, never the string the widget sent', () => {
    expect(open(['https://os.krnl.studio/docs/'], 'https://OS.krnl.studio:443/docs/a/../b?q=1#top')).toEqual({
      allowed: true,
      action: { type: 'open_url', url: 'https://os.krnl.studio/docs/b?q=1#top' },
    });
    expect(open(['/w/acme/'], '/w/acme/./inbox')).toEqual({ allowed: true, action: { type: 'open_url', url: '/w/acme/inbox' } });
  });

  test('dot segments cannot climb out of the prefix', () => {
    expect(open(['https://os.krnl.studio/allowed/'], 'https://os.krnl.studio/allowed/../secret').allowed).toBe(false);
    expect(open(['https://os.krnl.studio/allowed/'], 'https://os.krnl.studio/allowed/%2e%2e/secret').allowed).toBe(false);
    expect(open(['/w/acme/'], '/w/acme/../other/inbox').allowed).toBe(false);
  });

  test('a prefix covers whole path segments only', () => {
    expect(open(['https://os.krnl.studio/allowed'], 'https://os.krnl.studio/allowed-evil').allowed).toBe(false);
    expect(open(['https://os.krnl.studio/allowed'], 'https://os.krnl.studio/allowed').allowed).toBe(true);
    expect(open(['https://os.krnl.studio/allowed'], 'https://os.krnl.studio/allowed/x').allowed).toBe(true);
  });

  test('refuses relative, protocol-relative, padded, credentialed and encoded-slash URLs', () => {
    const prefixes = ['https://os.krnl.studio/', '/w/'];
    for (const url of [
      'os.krnl.studio/x',
      '//evil.example/w/',
      ' https://os.krnl.studio/x',
      'https://os.krnl.studio/x ',
      'https://os.krnl.studio/x\n',
      'https://user:pw@os.krnl.studio/x',
      'https://os.krnl.studio/a%2f..%2fb',
      'http://os.krnl.studio/x',
    ])
      expect(open(prefixes, url).allowed, url).toBe(false);
  });

  test('an in-app path that resolves to "//host" is refused, even under the prefix "/"', () => {
    expect(open(['/'], '/.//evil.example').allowed).toBe(false);
    expect(open(['/'], '/w/acme')).toEqual({ allowed: true, action: { type: 'open_url', url: '/w/acme' } });
  });

  test('an in-app prefix never covers another site, and an absolute one never covers in-app paths', () => {
    expect(open(['/w/'], 'https://evil.example/w/x').allowed).toBe(false);
    expect(open(['https://os.krnl.studio/w/'], '/w/x').allowed).toBe(false);
  });
});

describe('the sandbox document', () => {
  const html = buildSandboxDocument();

  test('carries the strict CSP before any script', () => {
    const csp = `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">`;
    expect(WIDGET_CSP).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'");
    expect(html).toContain(csp);
    expect(html.indexOf(csp)).toBeLessThan(html.indexOf('<script'));
    expect(html).toContain('window,"krnlWidget"');
  });

  test('public/widget-sandbox.html is exactly the built document', () => {
    const file = fs.readFileSync(path.join(__dirname, '../../../../public/widget-sandbox.html'), 'utf8');
    expect(file, 'Regenerate public/widget-sandbox.html from buildSandboxDocument()').toBe(html);
    expect(WIDGET_SANDBOX_PATH).toBe('/widget-sandbox.html');
  });

  test('holds no widget code and no nonce: both arrive over the port', () => {
    expect(html).not.toMatch(/[0-9a-f]{32}/);
    expect(html).toContain('<body></body>');
    // It listens to window messages only until the one connect, then only to its port.
    expect(SANDBOX_RUNTIME).toContain('window.removeEventListener("message",onConnect)');
    expect(SANDBOX_RUNTIME).toContain('e.source!==parent');
    expect(SANDBOX_RUNTIME).toContain('e.ports.length!==1');
    expect(SANDBOX_RUNTIME).not.toContain('parent.postMessage');
  });

  test('the server headers for the sandbox path keep it sandboxed and unframeable elsewhere', () => {
    const csp = WIDGET_SANDBOX_RESPONSE_HEADERS['Content-Security-Policy'];
    expect(csp.startsWith(WIDGET_CSP)).toBe(true);
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
  });

  test('theme values cannot close the style element', () => {
    const css = themeCss({ mode: 'dark', tokens: { '--background': 'red}</style><script>alert(1)</script>', '--foreground': 'white', 'color': 'red' } });
    expect(css).toBe(':root{--foreground:white;color-scheme:dark}');
  });

  test('the sandbox allows scripts and nothing else', () => {
    expect(WIDGET_SANDBOX).toBe('allow-scripts');
    expect(WIDGET_SANDBOX).not.toContain('allow-same-origin');
  });
});

describe('identity and row maps', () => {
  const def: UiWidgetDefinitionV1 = { id: 'w1', manifest, htmlBundle: '<p>One</p>' };

  test('a widget key changes with the version, the manifest or the markup', () => {
    const key = widgetDefinitionKey(def);
    expect(widgetDefinitionKey({ ...def })).toBe(key);
    expect(widgetDefinitionKey({ ...def, htmlBundle: '<p>Two</p>' })).not.toBe(key);
    expect(widgetDefinitionKey({ ...def, manifest: { ...manifest, version: '1.0.1' } })).not.toBe(key);
    expect(widgetDefinitionKey({ ...def, manifest: { ...manifest, allowedActions: [] } })).not.toBe(key);
    expect(widgetDefinitionKey({ ...def, id: 'w2' })).not.toBe(key);
  });

  test('row ids come from rows reads only, into a Map', () => {
    const reads = Object.create(null) as WidgetReadsRecord;
    // On a prototype-free object "__proto__" is an ordinary key.
    reads['__proto__'] = rowsRead(['a']);
    reads.other = rowsRead(['b']);
    const ids = deliveredRowIdsOf(reads);
    expect(ids).toBeInstanceOf(Map);
    expect([...(ids.get('db_expenses') ?? [])].sort()).toEqual(['a', 'b']);
    expect(({} as Record<string, unknown>).kind).toBeUndefined();
  });
});
