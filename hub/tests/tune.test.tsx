// @vitest-environment happy-dom
// Make it yours: what is picked shows at once, a theme of someone's own is never lost by trying another, and the app keeps its keys.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { WorkspaceData } from '../src/shell/workspace';

vi.mock('../src/world/stills', () => ({ useLevelPicture: () => undefined, useThemePicture: () => undefined }));
vi.mock('../src/appPages/useOptionalQuery', () => ({ useOptionalQuery: () => ({ status: 'ok', value: [] }) }));
vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn() }));
const { ThemeProvider } = await import('../src/lib/theme');
const { Tune } = await import('../src/shell/tune/Tune');
const { modalOpen, plainKey } = await import('../src/lib/keys');
const { activeLook, activeTheme, saveDevice, setLook } = await import('../src/theme/resolver');
const { dark } = await import('../src/theme/builtins');
const { artOf } = await import('../src/theme/contract');
const { plainLook } = await import('../src/theme/look');
const { WorkspaceContext } = await import('../src/shell/workspace');
const workspace = { workspace: { _id: 'w1', name: 'KRNL' }, me: { _id: 'm1', name: 'Rohan', role: 'owner' }, projects: [] } as unknown as WorkspaceData;

let root: Root;
const close = vi.fn();
const found = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const press = (group: string, name: string) =>
  act(() => [...found(`[aria-label="${group}"]`).querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === name)!.click());
/** The next frame is on the screen, and what waited for it is done. */
const painted = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done))));
async function pick(group: string, name: string) {
  await press(group, name);
  await painted();
}
const chosen = (group: string) => found(`[aria-label="${group}"] [aria-checked="true"]`)?.textContent;
/** As a drag does: the slider's value, then the event the browser sends. */
const slide = (name: string, value: number) =>
  act(() => {
    const slider = found<HTMLInputElement>(`input[aria-label="${name}"]`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, String(value));
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
async function open() {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(() =>
    root.render(
      <ThemeProvider>
        <WorkspaceContext.Provider value={workspace}>
          <Tune open onOpenChange={close} />
        </WorkspaceContext.Provider>
      </ThemeProvider>,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  close.mockClear();
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  setLook(plainLook);
  vi.unstubAllGlobals();
});

test('every choice shows as it is made', async () => {
  await open();
  expect([chosen('Theme'), chosen('Art'), chosen('Project colours'), chosen('Space'), chosen('Movement')]).toEqual(['Mixed', 'Quiet', 'Loud', 'Regular', 'Full']);
  await pick('Theme', 'Cobalt');
  expect(activeTheme().id).toBe('cobalt');
  await pick('Art', 'Full');
  await pick('Project colours', 'None');
  expect(artOf(activeTheme())).toMatchObject({ print: 'full', colours: 'off' });
  await pick('Space', 'Tight');
  expect(document.documentElement.dataset.density).toBe('compact');
  await pick('Movement', 'Still');
  expect(document.documentElement.hasAttribute('data-theme-still')).toBe(true);
  await pick('Sidebar', 'Right');
  expect(document.documentElement.dataset.side).toBe('right');
  // The panel holds still while the app behind it changes.
  expect(found('[data-slot="side-panel"]').style.getPropertyValue('--background')).toBe(dark.values.page.text.inverted);
});

test('a theme shows as pressed before the page is drawn in it, and of several quick presses only the last is put on', async () => {
  await open();
  const worn: string[] = [];
  const watch = new MutationObserver(() => worn.push(activeTheme().id));
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme-id'] });
  await press('Theme', 'Cobalt');
  expect([chosen('Theme'), activeTheme().id]).toEqual(['Cobalt', 'mixed']);
  await press('Theme', 'Light');
  expect([chosen('Theme'), activeTheme().id]).toEqual(['Light', 'mixed']);
  await painted();
  expect([chosen('Theme'), activeTheme().id]).toEqual(['Light', 'light']);
  expect(worn).not.toContain('cobalt');
  watch.disconnect();
});

test('the sliders answer at every step, and corners put back where the theme has them follow it again', async () => {
  await open();
  await slide('Text size', 18);
  expect(activeTheme().values.type.body).toBe(Math.round(dark.values.type.body * 1.125 * 2) / 2);
  expect(found('input[aria-label="Text size"]').getAttribute('aria-valuetext')).toBe('113%');
  await slide('Corners', 0);
  expect([activeLook().corners, activeTheme().values.shape.panel]).toEqual([0, 0]);
  await slide('Corners', dark.values.shape.panel);
  expect(activeLook().corners).toBeNull();
});

test('a theme of your own stays on offer after you try another', async () => {
  saveDevice({ themeId: 'mine', mode: 'dark', density: 'compact', custom: { ...dark, id: 'mine', name: 'Midnight', pair: undefined } });
  await open();
  expect([chosen('Theme'), chosen('Yours')]).toEqual([undefined, 'Midnight']);
  await pick('Theme', 'Light');
  expect(activeTheme().id).toBe('light');
  await pick('Yours', 'Midnight');
  expect(activeTheme().id).toBe('mine');
});

test('the page keeps its keys, and Escape closes the panel unless a field had it', async () => {
  await open();
  expect(modalOpen()).toBe(false);
  const key = (target: EventTarget, name: string) => {
    let plain = false;
    const hear = (e: KeyboardEvent) => void (plain = plainKey(e));
    window.addEventListener('keydown', hear);
    void act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
    window.removeEventListener('keydown', hear);
    return plain;
  };
  expect(key(document.body, 'c')).toBe(true);
  expect(key(found('input[aria-label="Corners"]'), 'c')).toBe(false);
  const field = document.body.appendChild(document.createElement('input'));
  key(field, 'Escape');
  expect(close).not.toHaveBeenCalled();
  key(document.body, 'Escape');
  expect(close).toHaveBeenCalledWith(false);
});
