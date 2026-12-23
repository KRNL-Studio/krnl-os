// The settings screens of the overhaul (spec 7): which tabs a workspace and a project show, the field that saves
// itself on blur and Enter, the colour swatches, and the small helpers behind New project, rules and export.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const dom = await vi.hoisted(async () => {
  const { Window } = await import('happy-dom');
  const window = new Window({ url: 'http://localhost/settings' });
  const names = new Set([
    ...Object.getOwnPropertyNames(window),
    ...Object.getOwnPropertyNames(Object.getPrototypeOf(window)),
  ]);
  for (const name of names) {
    if (name in globalThis || name === 'constructor') continue;
    const value: unknown = Reflect.get(window, name);
    const own = typeof value === 'function' && !/^[A-Z]/.test(name) ? (value as () => unknown).bind(window) : value;
    Object.defineProperty(globalThis, name, { value: own, configurable: true, writable: true });
  }
  Object.assign(globalThis, { window });
  return window;
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { missingTabLine, settingsTabs, usesText } = await import('../src/pages/Settings');
const { settingsSections } = await import('../src/pages/settingsSections');
const { projectSettingsTabs } = await import('../src/pages/ProjectSettings');
const { AutosaveInput, SettingsSheet, SAVED_MS, SettingsGroup, SettingsRow } =
  await import('../src/pages/SettingsSection');
const { MemoryRouter } = await import('react-router');
const { ColourPicker, cleanKey, COLOUR_NAMES } = await import('../src/shell/ColourPicker');
const { PROJECT_COLOURS } = await import('../src/shell/projectColour');
const { lines, parseRounds, ROUNDS_MAX } = await import('../src/rules/WorkingRules');
const { describe: describeExport, percent } = await import('../src/export/ExportCard');

type W = Parameters<typeof settingsTabs>[0];
const as = (role: string) => ({ me: { role } }) as unknown as W;
const keys = (tabs: { key: string }[]) => tabs.map((t) => t.key);

test('a hosted admin sees every workspace tab, in order', () => {
  expect(keys(settingsTabs(as('owner'), false))).toEqual([
    'general',
    'members',
    'rules',
    'codes',
    'agents',
    'archive',
    'export',
  ]);
  expect(settingsTabs(as('owner'), false).find((t) => t.key === 'codes')?.label).toBe('Invite codes');
});

test('a guest on KRNL Cloud is not offered Rules, on Solo as on Team', () => {
  const offered = (role: string, cloudPlan?: 'solo' | 'team') =>
    keys(settingsSections({ ...as(role), cloudPlan } as W, false));
  expect(offered('guest', 'team')).toEqual(['you', 'look', 'people', 'devices', 'data']);
  expect(offered('guest', 'solo')).toEqual(offered('guest', 'team'));
  expect(offered('member', 'solo')).toContain('rules');
  expect(offered('guest')).toContain('rules');
});

test('a local workspace has Sharing in place of members and invite codes', () => {
  expect(keys(settingsTabs(as('owner'), true))).toEqual(['general', 'sharing', 'rules', 'agents', 'archive', 'export']);
  // Hosted, there is no Sharing tab: Members does that job.
  expect(keys(settingsTabs(as('owner'), false))).not.toContain('sharing');
});

test('a tab this workspace lacks says why, and a local one names no members or invites (principle 8, 6.6)', () => {
  for (const key of ['members', 'codes']) {
    const line = missingTabLine(key, as('owner'), true);
    expect(line).toBe('This workspace is just you, so it has no such page');
    expect(line).not.toMatch(/member|invite/i);
  }
  // Shown in a browser on a server too, so it names the desktop app's home, not "this computer". No one on a server
  // can open Connectors, so a member is told the same, not to ask an admin.
  for (const role of ['owner', 'member']) {
    const line = missingTabLine('connectors', as(role), false);
    expect(line).toBe("Connectors run only in the desktop app's Local home");
    expect(line).not.toMatch(/this computer|this Mac/);
  }
  expect(missingTabLine('archive', as('member'), false)).toBe(
    'Only an admin of this workspace can open these settings',
  );
  expect(missingTabLine('sharing', as('owner'), false)).toBe('This workspace has no Sharing page');
  expect(missingTabLine('nowhere', as('owner'), true)).toBe('This page does not exist');
});

test('an invite code says how often it was used, never a bare number', () => {
  expect(usesText(0)).toBe('Not used yet');
  expect(usesText(1)).toBe('Used once');
  expect(usesText(4)).toBe('Used 4 times');
  expect(usesText(0, 5)).toBe('Used 0 of 5');
  expect(usesText(5, 5)).toBe('Used 5 of 5');
});

test('a member sees no admin tabs', () => {
  expect(keys(settingsTabs(as('member'), false))).toEqual(['general', 'members', 'rules', 'export']);
});

test('project settings: Members only when hosted, Danger only for an admin', () => {
  expect(keys(projectSettingsTabs({ admin: true, local: false }))).toEqual([
    'general',
    'tools',
    'rules',
    'members',
    'archive',
    'danger',
  ]);
  expect(keys(projectSettingsTabs({ admin: false, local: true }))).toEqual(['general', 'tools', 'rules', 'archive']);
});

test("project members: where someone reaches and what they may do are two lines of one column, each line whole", async () => {
  const { accessOf, ACCESS_COLUMNS } = await import('../src/pages/ProjectSettings');
  const { PRESETS } = await import('../src/shell/access');

  // One 120 px line held both and cut them to "Whole workspace, f…". Geist at 12 px averages under 6.5 px a
  // character (the widest value, "Whole workspace", measures about 100 px), so 7 px each is a safe bound. One
  // column, since a phone keeps only a row's first trailing column and would drop a second.
  const fits = (text: string, column: string) => text.length * 7 <= parseInt(column, 10);
  const full = PRESETS[0].perms;
  const reaches = (['admin', 'project', 'workspace'] as const).flatMap((via) =>
    (['owner', 'admin', 'member', 'guest'] as const).map((role) => accessOf({ via, role, perms: full } as never)),
  );
  expect(ACCESS_COLUMNS).toHaveLength(1);
  for (const { reach } of reaches) expect(fits(reach, ACCESS_COLUMNS[0]), reach).toBe(true);
  const presets = [...PRESETS.map((x) => accessOf({ via: 'project', role: 'member', perms: x.perms } as never).preset!), 'Custom access'];
  for (const preset of presets) expect(fits(preset, ACCESS_COLUMNS[0]), preset).toBe(true);
  expect(accessOf({ via: 'workspace', role: 'member', perms: full } as never)).toEqual({ reach: 'Whole workspace', preset: 'Full access' });
  expect(accessOf({ via: 'admin', role: 'owner', perms: full } as never)).toEqual({ reach: 'Owner', preset: undefined });
});

test('a typed issue key keeps up to five capitals and digits', () => {
  expect(cleanKey('web-site 2')).toBe('WEBSI');
  expect(cleanKey('k1')).toBe('K1');
  expect(cleanKey('--')).toBe('');
});

test('every project colour has a name', () => {
  expect(COLOUR_NAMES).toHaveLength(PROJECT_COLOURS.length);
});

test('review rules: blocking lines are trimmed and unique, rounds stay in bounds', () => {
  expect(lines(' high \n\nhigh\ncritical ')).toEqual(['high', 'critical']);
  expect(parseRounds('3')).toBe(3);
  expect(() => parseRounds('0')).toThrow();
  expect(() => parseRounds(String(ROUNDS_MAX + 1))).toThrow();
  expect(() => parseRounds('2.5')).toThrow();
});

test('an export says where it is and how far along', () => {
  const p = {
    phase: 'tables' as const,
    tables: 10,
    tableIndex: 5,
    table: 'issues',
    rows: 1200,
    files: 0,
    filesDone: 0,
    waiting: false,
  };
  expect(percent(p)).toBe(35);
  expect(describeExport(p)).toBe('Table 6 of 10 · 1,200 rows so far');
  // Never a comma after the table count, which read as one number: "Table 9 of 42, 265 rows" as 42,265.
  expect(describeExport({ ...p, tableIndex: 8, tables: 42, rows: 265 })).toBe('Table 9 of 42 · 265 rows so far');
  expect(describeExport({ ...p, rows: 1 })).toBe('Table 6 of 10 · 1 row so far');
  expect(percent({ ...p, phase: 'files', files: 4, filesDone: 2 })).toBe(83);
  expect(percent({ ...p, phase: 'done' })).toBe(100);
  expect(describeExport({ ...p, waiting: true })).toMatch(/pause/);
});

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  toast.error.mockReset();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('project settings keep the sections beside the selected content on one sheet', async () => {
  const sheet = createElement(SettingsSheet, {
    tabs: [{ key: 'general', label: 'General' }, { key: 'members', label: 'Members' }],
    current: 'members',
    base: '/w/w1/p/p1/settings',
    label: 'Project settings sections',
    children: 'People',
  });
  await act(() => root.render(createElement(MemoryRouter, null, sheet)));
  const links = host.querySelectorAll('.choice-sheet[data-compact] nav a');
  expect(links).toHaveLength(2);
  expect(links[0].getAttribute('href')).toBe('/w/w1/p/p1/settings');
  expect(links[1].getAttribute('href')).toBe('/w/w1/p/p1/settings/members');
  expect(links[1].getAttribute('aria-current')).toBe('page');
  expect(host.querySelector('.settings-panel')?.textContent).toBe('People');
});

test('going to another section keeps the keyboard in the list and starts that section afresh', async () => {
  const tabs = [{ key: 'you', label: 'You' }, { key: 'look', label: 'Look' }];
  const show = (current: string) =>
    act(() => root.render(createElement(MemoryRouter, null,
      createElement(SettingsSheet, { tabs, current, base: '/w/w1/settings', label: 'Settings sections', children: current }))));
  await show('you');
  const look = host.querySelectorAll<HTMLAnchorElement>('nav a')[1];
  const panel = host.querySelector('.settings-panel');
  look.focus();
  await show('look');
  expect(look.isConnected).toBe(true);
  expect(document.activeElement).toBe(look);
  expect(look.getAttribute('aria-current')).toBe('page');
  expect(host.querySelector('.settings-panel')).not.toBe(panel);
});

const field = () => host.querySelector('input')!;

async function type(value: string) {
  await act(() => {
    const input = field();
    input.focus();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new dom.Event('input', { bubbles: true }));
  });
}

async function key(k: string) {
  await act(async () => {
    field().dispatchEvent(new dom.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}

test('Enter saves the trimmed value and shows Saved for 1.5 s', async () => {
  vi.useFakeTimers();
  const onSave = vi.fn(async () => {});
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('  New  ');
  await key('Enter');
  expect(onSave).toHaveBeenCalledWith('New');
  expect(field().value).toBe('New');
  expect(host.textContent).toContain('Saved');
  await act(() => vi.advanceTimersByTime(SAVED_MS + 1));
  expect(host.textContent).not.toContain('Saved');
});

test('a refused edit clears the previous Saved message immediately', async () => {
  vi.useFakeTimers();
  const onSave = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Refused'));
  await act(() => root.render(createElement(AutosaveInput, { id: 'n', value: 'Old', onSave })));
  await type('New');
  await key('Enter');
  expect(host.textContent).toContain('Saved');
  await type('Refused');
  await key('Enter');
  expect(field().value).toBe('New');
  expect(host.textContent).not.toContain('Saved');
  expect(toast.error).toHaveBeenCalledTimes(1);
});

test('Escape puts the saved value back without saving', async () => {
  const onSave = vi.fn(async () => {});
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('Changed');
  await key('Escape');
  expect(field().value).toBe('Old');
  expect(onSave).not.toHaveBeenCalled();
});

test('a declined save goes back quietly, a refused one goes back with a toast', async () => {
  const declined = vi.fn(async () => false as const);
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'KEY', 'onSave': declined, 'aria-label': 'Key' })),
  );
  await type('NEW');
  await key('Enter');
  expect(declined).toHaveBeenCalledWith('NEW');
  expect(field().value).toBe('KEY');
  expect(toast.error).not.toHaveBeenCalled();

  const refused = vi.fn(async () => {
    throw new Error('That key is taken');
  });
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'KEY', 'onSave': refused, 'aria-label': 'Key' })),
  );
  await type('TAKEN');
  await key('Enter');
  expect(field().value).toBe('KEY');
  expect(toast.error).toHaveBeenCalledTimes(1);
});

test('an edit made while a save is on its way is saved after it, not dropped', async () => {
  let finish = () => {};
  const onSave = vi.fn((next: string) =>
    next === 'First' ? new Promise<void>((done) => (finish = done)) : Promise.resolve(),
  );
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('First');
  await key('Enter');
  expect(onSave).toHaveBeenCalledTimes(1);
  // The server has not answered yet: the person types again and leaves the field.
  await type('Second');
  await key('Enter');
  expect(field().value).toBe('Second');
  await act(async () => finish());
  expect(onSave).toHaveBeenLastCalledWith('Second');
  expect(field().value).toBe('Second');
});

test('Escape while a save is on its way goes back to that save, and leaving then saves nothing more', async () => {
  let finish = () => {};
  const onSave = vi.fn((next: string) =>
    next === 'First' ? new Promise<void>((done) => (finish = done)) : Promise.resolve(),
  );
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('First');
  await key('Enter');
  await type('Typo');
  await key('Escape');
  expect(field().value).toBe('First');
  await key('Enter');
  await act(async () => finish());
  // Before, Escape showed "Old", and that was queued and saved over "First" once it landed.
  expect(onSave.mock.calls).toEqual([['First']]);
  expect(field().value).toBe('First');
});

test('an edit queued after the field moved to another project saves to that project', async () => {
  // Project settings can go from one project to another without a new field (the command menu does).
  let finish = () => {};
  const saveA = vi.fn((_: string) => new Promise<void>((done) => (finish = done)));
  const saveB = vi.fn(async (_: string) => {});
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Alpha', 'onSave': saveA, 'aria-label': 'Name' })),
  );
  await type('Alpha two');
  await key('Enter');
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Beta', 'onSave': saveB, 'aria-label': 'Name' })),
  );
  await type('Beta two');
  await key('Enter');
  await act(async () => finish());
  expect(saveA.mock.calls).toEqual([['Alpha two']]);
  expect(saveB.mock.calls).toEqual([['Beta two']]);
  expect(field().value).toBe('Beta two');
});

test('Escape while a save is on its way, then a refusal, sends that save once and says so once', async () => {
  let refuse = (_: Error) => {};
  const onSave = vi.fn((_: string) => new Promise<void>((_done, fail) => (refuse = fail)));
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('First');
  await key('Enter');
  await type('Typo');
  await key('Escape');
  await key('Enter');
  await act(async () => refuse(new Error('Network down')));
  // Before, leaving the field queued "First" again, so a refused save went a second time with a second toast.
  expect(onSave.mock.calls).toEqual([['First']]);
  expect(toast.error).toHaveBeenCalledTimes(1);
  expect(field().value).toBe('Old');
});

test('a value from the server that lands during a save stays the base, so typing the saved value again saves it', async () => {
  let finish = () => {};
  let calls = 0;
  const onSave = vi.fn((_: string) =>
    ++calls === 1 ? new Promise<void>((done) => (finish = done)) : Promise.resolve(),
  );
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('Mine');
  await key('Enter');
  // Someone else's edit arrives after ours, then ours finishes.
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Theirs', onSave, 'aria-label': 'Name' })),
  );
  await act(async () => finish());
  expect(field().value).toBe('Theirs');
  await type('Mine');
  await key('Enter');
  // Without the guard the field took "Mine" as saved and sent nothing, leaving "Theirs" on the server.
  expect(onSave.mock.calls).toEqual([['Mine'], ['Mine']]);
});

test('an empty required field is not saved', async () => {
  const onSave = vi.fn(async () => {});
  await act(() =>
    root.render(createElement(AutosaveInput, { 'id': 'n', 'value': 'Old', onSave, 'aria-label': 'Name' })),
  );
  await type('   ');
  await key('Enter');
  expect(onSave).not.toHaveBeenCalled();
  expect(field().value).toBe('Old');
});

test('the colour swatches are a radio group that picks one colour', async () => {
  const onChange = vi.fn();
  await act(() => root.render(createElement(ColourPicker, { value: PROJECT_COLOURS[0], onChange })));
  const radios = [...host.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
  expect(radios).toHaveLength(8);
  expect(radios[0].getAttribute('aria-checked')).toBe('true');
  await act(() => radios[2].click());
  expect(onChange).toHaveBeenCalledWith(PROJECT_COLOURS[2]);
  expect(radios[2].getAttribute('aria-checked')).toBe('true');
  expect(radios[0].getAttribute('aria-checked')).toBe('false');
  // No promise came back, so this is a form picking, not a setting saving.
  expect(host.textContent).not.toContain('Saved');
  // In a form a swatch only picks: it never submits.
  expect(radios.every((r) => r.type === 'button')).toBe(true);
});

test('the colour swatches are one Tab stop, and the arrows move and pick', async () => {
  const onChange = vi.fn();
  await act(() => root.render(createElement(ColourPicker, { value: PROJECT_COLOURS[7], onChange })));
  const radios = () => [...host.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
  expect(radios().map((r) => r.tabIndex)).toEqual([-1, -1, -1, -1, -1, -1, -1, 0]);
  const group = host.querySelector('[role="radiogroup"]')!;
  await act(() => group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  // From the last it wraps to the first, picks it and moves focus there.
  expect(onChange).toHaveBeenLastCalledWith(PROJECT_COLOURS[0]);
  expect(radios()[0].getAttribute('aria-checked')).toBe('true');
  expect(radios()[0].tabIndex).toBe(0);
  expect(document.activeElement).toBe(radios()[0]);
  await act(() => group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
  expect(onChange).toHaveBeenLastCalledWith(PROJECT_COLOURS[7]);
});

test('a colour save that fails after a later pick leaves the later pick showing', async () => {
  const saves: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const onChange = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        saves.push({ resolve, reject });
      }),
  );
  await act(() => root.render(createElement(ColourPicker, { value: PROJECT_COLOURS[0], onChange })));
  const radios = () => [...host.querySelectorAll('[role="radio"]')] as HTMLButtonElement[];
  await act(() => radios()[2].click());
  await act(() => radios()[5].click());
  // The first save fails while the second is still on its way: the second pick stays.
  await act(async () => saves[0].reject(new Error('Network down')));
  expect(radios()[5].getAttribute('aria-checked')).toBe('true');
  expect(toast.error).toHaveBeenCalled();
  // The latest save failing puts back the saved colour.
  await act(async () => saves[1].reject(new Error('Network down')));
  expect(radios()[0].getAttribute('aria-checked')).toBe('true');
});

test('a settings page starts its first group at the top of the content, with no margin above it', async () => {
  const row = createElement(SettingsRow, { title: 'Name' });
  const frame = createElement(SettingsSheet, { tabs: [], base: '/', current: 'general', label: 'Settings', children: createElement(SettingsGroup, null, row) });
  await act(() => root.render(createElement(MemoryRouter, null, frame)));
  const group = host.querySelector('[data-slot="settings-group"]')!;
  // `first:mt-0` only holds when the group is its box's first child; the title sits outside that box.
  expect(group.parentElement!.firstElementChild).toBe(group);
  expect(group.parentElement!.querySelector('h1')).toBeNull();
});

test('Connectors shows only to an admin of a core that runs connectors', () => {
  expect(keys(settingsTabs(as('owner'), true, true))).toEqual([
    'general',
    'sharing',
    'rules',
    'agents',
    'archive',
    'export',
    'connectors',
  ]);
  expect(keys(settingsTabs(as('owner'), true, false))).not.toContain('connectors');
  expect(keys(settingsTabs(as('member'), true, true))).not.toContain('connectors');
});

test('Cloud replaces room codes and keeps Members and Devices for an admin', () => {
  for (const cloudPlan of ['solo', 'team'] as const) {
    const tabs = keys(settingsTabs({ ...as('admin'), cloudPlan }, false));
    expect(tabs).toContain('members');
    expect(tabs).toContain('agents');
    expect(tabs).not.toContain('codes');
  }
});

test('A Cloud guest cannot open workspace rules or exports', () => {
  expect(settingsTabs({ ...as('guest'), cloudPlan: 'team' }, false).map((t) => t.key)).toEqual(['general', 'members']);
});
