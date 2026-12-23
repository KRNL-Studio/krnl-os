// @vitest-environment happy-dom
// Make a theme: the app is the preview, every step can be taken back, and nothing is kept until it is saved.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { WorkspaceData } from '../src/shell/workspace';
import type { Own, Theme } from '../src/theme/contract';

const core = vi.hoisted(() => ({ library: [] as unknown[], offers: [] as unknown[] | null, calls: [] as [string, Record<string, unknown>][], fails: '' }));
vi.mock('../src/world/stills', () => ({ useLevelPicture: () => undefined, useThemePicture: () => undefined }));
vi.mock('../src/appPages/useOptionalQuery', () => ({
  useOptionalQuery: (ref: never) => ({ status: 'ok', value: getFunctionName(ref) === 'appearance:library' ? core.library : core.offers }),
}));
vi.mock('../src/backend/react', () => ({
  useMutation: (ref: never) => (args: Record<string, unknown>) => {
    const name = getFunctionName(ref);
    core.calls.push([name, args]);
    if (name === core.fails) return Promise.reject(new Error('The core is not answering'));
    return Promise.resolve(name === 'appearance:addPicture' ? { file: 'a'.repeat(32), hash: 'b'.repeat(64) } : null);
  },
}));
const screen = vi.hoisted(() => ({ phone: false }));
vi.mock('../src/lib/confirm', () => ({ confirmAction: () => Promise.resolve(true) }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => screen.phone, useMediaQuery: () => false }));
// A picture is made small on a canvas, which this page has none of.
const jpeg = new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 0xff, 0xd9])], { type: 'image/jpeg' });
vi.mock('../src/theme/made/photo', async (real) => ({
  ...(await real<object>()),
  opened: () => Promise.resolve({}),
  small: () => Promise.resolve(jpeg),
  sample: () => Uint8ClampedArray.from([200, 30, 40, 255, 20, 20, 60, 255]),
}));

const { ThemeProvider } = await import('../src/lib/theme');
const { Tune } = await import('../src/shell/tune/Tune');
const { WorkspaceContext } = await import('../src/shell/workspace');
const { activeLook, activeTheme, readDevice, setLook, wearing } = await import('../src/theme/resolver');
const { DRAFT } = await import('../src/theme/worn');
const { isTheme } = await import('../src/theme/contract');
const { dark, light, shipped } = await import('../src/theme/builtins');
const { plainLook } = await import('../src/theme/look');
const { ratio } = await import('../src/theme/world');
const { build, newId, takeApart } = await import('../src/theme/made/make');
const { toFile } = await import('../src/theme/made/share');
const { isMac } = await import('../src/lib/keys');
await import('../src/shell/make/Maker');

let root: Root;
let role = 'owner';
const found = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)!;
const press = (name: string) => act(() => button(name).click());
const pick = async (group: string, name: string) => {
  await act(() => [...found(`[aria-label="${group}"]`).querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === name)!.click());
  // A theme goes on once the press is on the screen.
  await act(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done))));
};
const field = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[aria-label="${name}"], textarea[aria-label="${name}"]`) ??
  [...document.querySelectorAll('label')].find((l) => l.querySelector('span')?.textContent === name)!.querySelector('input')!;
/** As typing, a drag or the device's colour picker does: the value, then the event the browser sends. */
const set = (name: string, value: string) =>
  act(() => {
    const el = field(name);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** The picker is closed, or the pointer let go. */
const letGo = (name: string) => act(() => field(name).dispatchEvent(new Event('change', { bubbles: false })));
const give = async (name: string | null, file: Blob) => {
  const el = name ? field(name) : found<HTMLInputElement>('.make-drop input');
  await act(() => {
    Object.defineProperty(el, 'files', { value: [file], configurable: true });
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await vi.waitFor(async () => {
    await act(() => Promise.resolve());
    expect(found('[aria-busy="true"]')).toBeNull();
  });
};
const page = () => activeTheme().values.page;
const saved = () => core.calls.filter(([name]) => name === 'appearance:save').map(([, { value }]) => value as Theme);

const draw = (open = true) =>
  act(async () => {
    const workspace = { workspace: { _id: 'w1', name: 'KRNL' }, me: { _id: 'm1', name: 'Rohan Mehta', role }, projects: [] } as unknown as WorkspaceData;
    root.render(
      <ThemeProvider>
        <WorkspaceContext.Provider value={workspace}>
          <Tune open={open} onOpenChange={() => {}} />
        </WorkspaceContext.Provider>
      </ThemeProvider>,
    );
    await Promise.resolve();
  });
async function make() {
  await draw();
  await press('Make a theme');
  await vi.waitFor(() => expect(field('Name')).toBeTruthy());
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  Object.assign(core, { library: [], offers: [], calls: [], fails: '' });
  role = 'owner';
  screen.phone = false;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  setLook(plainLook);
  vi.unstubAllGlobals();
});

test('the app wears each change as it is made, each can be taken back, and going back puts everything as it was', async () => {
  await make();
  const before = activeTheme().values;
  await set('Paper', '#ffeedd');
  expect(page().surfaces.bg).toBe('#ffeedd');
  await letGo('Paper');
  await set('Corners', '4');
  expect(activeTheme().values.shape.panel).toBe(4);
  await press('Undo');
  expect([activeTheme().values.shape.panel, page().surfaces.bg]).toEqual([dark.values.shape.panel, '#ffeedd']);
  await press('Redo');
  expect(activeTheme().values.shape.panel).toBe(4);
  await press('Undo');
  await press('Undo');
  expect([activeTheme().values, button('Undo').hasAttribute('data-disabled')]).toEqual([before, true]);
  await set('Ground', '#203040');
  expect(document.documentElement.dataset.themeId).toMatch(/^made-/);
  await press('Back');
  expect([activeTheme().values, activeTheme().id, !!wearing.tried]).toEqual([before, 'mixed', false]);
  expect(core.calls).toEqual([]);
});

test('one drag is one step, and the keys take steps back but not out of a field that has its own', async () => {
  await make();
  for (const value of ['20', '18', '12', '9']) await set('Corners', value);
  await act(() => field('Corners').dispatchEvent(new Event('pointerup', { bubbles: true })));
  for (const value of ['17', '18']) await set('Text size', value);
  const key = (target: Element, name: string, shiftKey = false) =>
    act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: name, shiftKey, [isMac ? 'metaKey' : 'ctrlKey']: true, bubbles: true, cancelable: true })));
  await key(field('Name'), 'z');
  expect(activeTheme().values.type.body).toBeGreaterThan(dark.values.type.body);
  await key(document.body, 'z');
  expect([activeTheme().values.type.body, activeTheme().values.shape.panel]).toEqual([dark.values.type.body, 9]);
  await key(document.body, 'z');
  expect(activeTheme().values.shape.panel).toBe(dark.values.shape.panel);
  await key(document.body, 'z', true);
  expect(activeTheme().values.shape.panel).toBe(9);
});

test('the ink moves so words can be read, the colour picked stays, and one line says so', async () => {
  await make();
  await set('Paper', '#c0c0c0');
  await set('Ink', '#b0b0b0');
  expect(found('[aria-label="Colours"] p').textContent).toBe('The ink is darker than you chose, so words can be read on the paper.');
  expect(field('Ink').value).toBe('#b0b0b0');
  expect(ratio(page().text.fg, page().surfaces.bg)).toBeGreaterThanOrEqual(4.5);
});

test('it starts from a colour, from a picture that goes nowhere, or from any theme', async () => {
  await make();
  await set('Your colour', '#1550c0');
  await pick('How much of it', 'All of it');
  expect(field('Ground').value).toBe('#1550c0');
  await pick('Start from', 'A picture');
  await give(null, new Blob(['x']));
  expect(field('Ground').value).not.toBe('#1550c0');
  expect(core.calls).toEqual([]);
  await press('Undo');
  expect(field('Ground').value).toBe('#1550c0');
});

test('saving keeps the theme in the account and wears it, with this device’s sizes in it', async () => {
  setLook({ text: 18, corners: 6 });
  await make();
  await set('Name', 'Dusk (2)');
  await set('Paper', '#fff4e8');
  const seen = JSON.stringify(activeTheme().values);
  await press('Save');
  const [theme] = saved();
  expect([isTheme(theme), theme.name, theme.values.shape.panel]).toEqual([true, 'Dusk 2', 6]);
  expect([activeLook().text, activeLook().corners]).toEqual([16, null]);
  expect(JSON.stringify(activeTheme().values)).toBe(seen);
  expect([readDevice()?.custom?.id, !!wearing.tried, localStorage.getItem(DRAFT)]).toEqual([theme.id, false, null]);
});

test('a theme that was not saved can be carried on with, or forgotten', async () => {
  await make();
  await set('Name', 'Dusk');
  await set('Paper', '#fff4e8');
  await draw(false);
  expect(!!wearing.tried).toBe(false);
  await vi.waitFor(() => expect(document.querySelector('.side-panel')).toBeNull());
  await draw();
  await press('Carry on');
  await vi.waitFor(() => expect(field('Name').value).toBe('Dusk'));
  expect(page().surfaces.bg).toBe('#fff4e8');
  await press('Back');
  await press('forget it');
  expect([localStorage.getItem(DRAFT), button('Carry on')]).toEqual([null, undefined]);
});

test('a picture under the app stays on this device until the theme is saved', async () => {
  await make();
  await pick('Under the app', 'Picture');
  expect(activeTheme().own?.picture).toBeUndefined();
  await give(null, new Blob(['x']));
  await set('Strength', '55');
  const hung = activeTheme().own?.picture;
  expect(hung).toMatchObject({ way: 'dots', strength: 55, file: '0'.repeat(32) });
  expect(core.calls).toEqual([]);
  await press('Save');
  expect(core.calls.map(([name]) => name)).toEqual(['appearance:addPicture', 'appearance:save']);
  expect(core.calls[0][1]).toEqual({ workspaceId: 'w1', data: btoa(String.fromCharCode(...new Uint8Array(await jpeg.arrayBuffer()))) });
  expect(saved()[0].own?.picture).toEqual({ way: 'dots', strength: 55, blur: 0, file: 'a'.repeat(32), hash: 'b'.repeat(64) });
});

test('a theme that could not be deleted stays on, and one that was is let go of', async () => {
  const mine = build(takeApart(light, newId(), 'Mine')).theme;
  core.library = [mine];
  await draw();
  await pick('Yours', 'Mine');
  const remove = async () => {
    await press('More for Mine');
    await act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Delete')!.click());
    await act(() => Promise.resolve());
  };
  core.fails = 'appearance:remove';
  await remove();
  expect(core.calls).toEqual([['appearance:remove', { themeId: mine.id }]]);
  expect(activeTheme().id).toBe(mine.id);
  core.fails = '';
  await remove();
  expect(core.calls.length).toBe(2);
  expect(activeTheme().id).toBe('mixed');
});

test('a guest adds no pictures and offers nothing', async () => {
  role = 'guest';
  const mine = { ...build(takeApart(light, newId(), 'Mine')).theme };
  core.library = [mine];
  await draw();
  await pick('Yours', 'Mine');
  await press('More for Mine');
  expect([...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(['Save as a file', 'Delete']);
  await press('Make a theme');
  await vi.waitFor(() => expect(field('Name')).toBeTruthy());
  expect([...found('[aria-label="Under the app"]').querySelectorAll('[role="radio"]')].map((r) => r.textContent)).toEqual(['Mark', 'Letter', 'Drawing']);
});

test('changing a theme saves it where it was, or as a new one', async () => {
  const mine = build({ ...takeApart(light, newId(), 'Mine'), corners: 3 }).theme;
  core.library = [mine];
  await draw();
  await pick('Yours', 'Mine');
  await press('Change Mine');
  await vi.waitFor(() => expect(field('Name').value).toBe('Mine'));
  expect(field('Corners').value).toBe('3');
  await set('Corners', '12');
  await press('Save');
  expect(saved().map((t) => [t.id, t.values.shape.panel])).toEqual([[mine.id, 12]]);
  await press('Change Mine');
  await vi.waitFor(() => expect(button('Save as a new one')).toBeTruthy());
  await press('Save as a new one');
  expect(saved()[1].id).not.toBe(mine.id);
});

test('what is offered to the workspace has none of its maker’s own CSS', async () => {
  const own: Own = { css: 'h1 { letter-spacing: 0px; position: fixed }' };
  const mine = { ...build(takeApart(light, newId(), 'Mine')).theme, own };
  core.library = [mine];
  await draw();
  await pick('Yours', 'Mine');
  await press('More for Mine');
  await act(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === 'Offer it to the workspace')!.click());
  const [, sent] = core.calls.find(([name]) => name === 'appearance:offer')!;
  expect((sent.value as Theme).own).toEqual({ rules: [{ on: 'h1', set: { 'letter-spacing': '0px' } }] });
});

test('a theme from the workspace is looked over before it is on offer', async () => {
  const good = { ...build(takeApart(light, newId(), 'Theirs')).theme };
  const bad = { ...good, id: newId(), name: 'Bad', own: { css: '* { display: none }' } };
  core.offers = [
    { theme: good, by: 'm2' },
    { theme: bad, by: 'm2' },
  ];
  await draw();
  expect([...found('[aria-label="From KRNL"]').querySelectorAll('[role="radio"]')].map((r) => r.textContent)).toEqual(['Theirs']);
  await pick('From KRNL', 'Theirs');
  expect(activeTheme().id).toBe(good.id);
});

test('a theme in a file is on show before it is kept', async () => {
  const theirs = build({ ...takeApart(shipped.themes[0], newId(), 'Theirs'), corners: 2 }).theme;
  await draw();
  await give('Theme file', new Blob(['{"krnl":"theme"}']));
  expect(found('[role="alert"]').textContent).toBe('This theme was made in a newer KRNL OS. Update the app to open it');
  await give('Theme file', await toFile(theirs, null));
  await vi.waitFor(() => expect(button('Keep it')).toBeTruthy());
  expect([activeTheme().values.shape.panel, !!wearing.tried, found('[role="alert"]')]).toEqual([2, true, null]);
  await press('No thanks');
  expect([activeTheme().id, !!wearing.tried, core.calls.length]).toEqual(['mixed', false, 0]);
  await give('Theme file', await toFile(theirs, null));
  await vi.waitFor(() => expect(button('Keep it')).toBeTruthy());
  await press('Keep it');
  expect([saved()[0].name, saved()[0].id === theirs.id, activeTheme().values.shape.panel, !!wearing.tried]).toEqual(['Theirs', false, 2, false]);
});

test('every colour can be set by hand, and let go of again', async () => {
  await make();
  await pick('What to change', 'Every colour');
  const was = page().controls.line;
  await set('Lines', '#ff0000');
  expect(page().controls.line).toBe('#ff0000');
  await press('Let Lines follow again');
  expect(page().controls.line).toBe(was);
});

test('a phone has the easy view only', async () => {
  screen.phone = true;
  await make();
  expect([found('[aria-label="What to change"]'), field('Paper').type]).toEqual([null, 'color']);
});

test('everything in it has a name of its own', async () => {
  await make();
  const names = (view: string) => {
    const all = [...document.querySelectorAll<HTMLElement>('.side-panel :is(button, input, textarea, [role="radiogroup"])')]
      .filter((el) => el.getAttribute('type') !== 'hidden' && el.getAttribute('aria-hidden') !== 'true')
      .map((el) => el.getAttribute('aria-label') || el.closest('label')?.textContent || (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.textContent);
    expect(all.filter((name) => !name?.trim()), view).toEqual([]);
  };
  names('The look');
  for (const view of ['Every colour', 'CSS']) {
    await pick('What to change', view);
    names(view);
  }
});
