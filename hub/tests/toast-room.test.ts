// @vitest-environment happy-dom
// No toast covers a primary action (docs/design/kernel-ui-spec.md 3.17). "Branch name copied" sat over Send at the
// right end of the issue comment box at 1024, 1152 and 1280 px; toasts now rise above any box marked
// `data-toast-clear` they would cover.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { toast } from 'sonner';
import { AppToaster } from '../src/shell/AppToaster';
import { ThemeProvider } from '../src/lib/theme';
import { TOAST_EDGE, TOAST_EDGE_PHONE, toastBottom, type Box } from '../src/shell/toastRoom';

const box = (top: number, bottom: number, left: number, right: number): Box => ({ top, bottom, left, right });

describe('toastBottom', () => {
  // The issue page at 1152 x 900 with a long thread: the comment box at the foot of the panel, Send at its right end.
  const view = { width: 1152, height: 900 };
  const composer = box(788, 832, 265, 968);

  test('rises above a composer it would cover', () => {
    expect(toastBottom(view, [composer], 52)).toBe(900 - 788 + 8);
  });

  test('stays at the corner when the composer is higher up the page or outside the toasts’ column', () => {
    expect(toastBottom(view, [box(486, 532, 365, 940)], 52)).toBe(TOAST_EDGE);
    expect(toastBottom(view, [box(788, 832, 24, 700)], 52)).toBe(TOAST_EDGE);
    expect(toastBottom(view, [], 52)).toBe(TOAST_EDGE);
  });

  test('ignores a box out of sight or with no size', () => {
    expect(toastBottom(view, [box(920, 980, 265, 968)], 52)).toBe(TOAST_EDGE);
    expect(toastBottom(view, [box(800, 800, 265, 968)], 52)).toBe(TOAST_EDGE);
  });

  test('clears a second box that rising brought it onto', () => {
    const above = box(700, 780, 800, 1100);
    expect(toastBottom(view, [above, composer], 52)).toBe(900 - 700 + 8);
  });

  test('never rises past the top of the window', () => {
    expect(toastBottom(view, [box(40, 880, 265, 968)], 52)).toBe(900 - 52 - TOAST_EDGE);
  });
});

describe('AppToaster on a computer', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1152 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(52);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => void toast.dismiss());
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Sonner adds a toast on its next task, so wait for it to be there.
  const shown = async (text: string) =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-sonner-toast]')?.textContent).toContain(text);
    });
  const lift = () => document.documentElement.style.getPropertyValue('--toast-bottom');
  const composerAt = (y: number) => {
    const composer = document.createElement('div');
    composer.setAttribute('data-toast-clear', '');
    composer.getBoundingClientRect = () => DOMRect.fromRect({ x: 265, y, width: 703, height: 44 });
    document.body.append(composer);
    return composer;
  };

  test('a toast shown over the comment box rises above it, and goes back once the box has gone', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const composer = composerAt(788);
    toast.success('Branch name copied');
    await shown('Branch name copied');
    expect(lift()).toBe('120px');
    const list = document.querySelector<HTMLElement>('[data-sonner-toaster]');
    expect(list?.style.getPropertyValue('--offset-bottom')).toBe('var(--toast-bottom, 24px)');

    // The box leaving the page while the toast shows lets it back down.
    composer.remove();
    await vi.waitFor(() => expect(lift()).toBe(''));
  });

  test('a box that arrives under a toast already showing pushes it up', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    toast('Issue created');
    await shown('Issue created');
    expect(lift()).toBe('');
    composerAt(788);
    await vi.waitFor(() => expect(lift()).toBe('120px'));
  });

  test("a toast's action is a ghost xs button, not an ink fill", async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    toast('Page archived', { action: { label: 'Undo', onClick: () => {} } });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-sonner-toast] [data-button]')).not.toBeNull();
    });
    const undo = document.querySelector<HTMLElement>('[data-sonner-toast] [data-button]')!;
    expect(undo.textContent).toBe('Undo');
    for (const c of ['touch-face', 'h-6!', 'bg-transparent!', 'text-xs!', 'hover:bg-fill-hover!']) expect(undo.classList.contains(c), c).toBe(true);
  });

  test('toasts are in Geist, with a teal success check and an error icon in the danger hue', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    toast.success('Link copied');
    toast.error('Could not save');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelectorAll('[data-sonner-toast]').length).toBe(2);
    });
    // Sonner's stylesheet gives its list the system face; the list's own style puts Geist back.
    expect(document.querySelector<HTMLElement>('[data-sonner-toaster]')?.style.fontFamily).toBe('var(--font-sans)');
    const icon = (type: string) => document.querySelector(`[data-sonner-toast][data-type="${type}"] [data-icon] svg`);
    expect(icon('success')?.classList.contains('text-success-fg')).toBe(true);
    expect(icon('error')?.classList.contains('text-danger-fg')).toBe(true);
  });

  test('a box behind an open dialog does not lift the toasts', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const dialog = document.createElement('div');
    dialog.setAttribute('data-slot', 'dialog-content');
    for (const hide of [['inert', ''], ['aria-hidden', 'true']]) {
      const page = document.createElement('div');
      page.setAttribute(hide[0], hide[1]);
      document.body.append(page);
      page.append(composerAt(788));
      document.body.append(dialog);
      const id = toast(`Saved ${hide[0]}`);
      await shown(`Saved ${hide[0]}`);
      expect(lift(), hide[0]).toBe('');
      act(() => void toast.dismiss(id));
      page.remove();
    }
  });

  // A context menu hides the rest of the page from assistive tech while it is open. The composer beside it is still
  // there, so a toast fired from its action keeps clear of it rather than starting low and jumping once it closes.
  test('a box hidden only by an open menu still lifts the toasts', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const page = document.createElement('div');
    page.setAttribute('aria-hidden', 'true');
    document.body.append(page);
    page.append(composerAt(788));
    const menu = document.createElement('div');
    menu.setAttribute('data-slot', 'context-menu-content');
    document.body.append(menu);
    toast('Link copied');
    await shown('Link copied');
    expect(lift()).toBe('120px');
  });

  test('a box put behind a dialog while a toast shows lets the toast back down', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const page = document.createElement('div');
    document.body.append(page);
    page.append(composerAt(788));
    toast('Saved');
    await shown('Saved');
    await vi.waitFor(() => expect(lift()).toBe(`${900 - 788 + 8}px`));
    // Nothing is added or removed: the dialog only marks the page.
    page.setAttribute('inert', '');
    await vi.waitFor(() => expect(lift()).toBe(''));
  });

  test('a toast on its way out keeps its room until it has gone', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    composerAt(788);
    const id = toast('Saved');
    await shown('Saved');
    expect(lift()).toBe('120px');
    act(() => void toast.dismiss(id));
    await vi.waitFor(() => expect(document.querySelector('[data-sonner-toast][data-removed="true"]')).not.toBeNull());
    expect(lift()).toBe('120px');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-sonner-toast]')).toBeNull();
    });
    expect(lift()).toBe('');
  });
});

// On a phone toasts sat top centre, half off the screen and over the back arrow and the title, so Undo was hard to hit.
// Spec 3.17: bottom centre, 16 px above the safe area, and above the composer.
describe('toastBottom on a phone', () => {
  const view = { width: 390, height: 844 };
  const column = { left: 16, right: 374, edge: TOAST_EDGE_PHONE };

  test('sits 16 px up when nothing is in the way', () => {
    expect(toastBottom(view, [], 52, column)).toBe(TOAST_EDGE_PHONE);
  });

  test('rises above the composer across the foot of the screen', () => {
    expect(toastBottom(view, [box(780, 824, 0, 390)], 52, column)).toBe(844 - 780 + 8);
  });

  test('keeps above the keyboard', () => {
    expect(toastBottom(view, [], 52, { ...column, edge: TOAST_EDGE_PHONE + 300 })).toBe(316);
  });

  // iOS Safari: the keyboard (336) covers the layout viewport's foot and a sheet with a focused field sits on it. The
  // keyboard is in `edge` but not in the room kept at the top, or the toasts could not rise above the sheet.
  test('rises above a sheet on the keyboard, which is room at the foot, not the top', () => {
    const keyboard = { ...column, edge: TOAST_EDGE_PHONE + 336, top: TOAST_EDGE_PHONE };
    expect(toastBottom(view, [box(258, 508, 0, 390)], 52, keyboard)).toBe(844 - 258 + 8);
    // Still never past the top.
    expect(toastBottom(view, [box(10, 508, 0, 390)], 52, keyboard)).toBe(844 - 52 - TOAST_EDGE_PHONE);
  });
});

describe('AppToaster on a phone', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList,
    );
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(52);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => void toast.dismiss());
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
    document.documentElement.style.removeProperty('--toast-bottom');
    document.documentElement.style.removeProperty('--toast-room');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const shown = async (text: string) =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-sonner-toast]')?.textContent).toContain(text);
    });
  const style = (name: string) => document.documentElement.style.getPropertyValue(name);
  const boxAt = (attrs: Record<string, string>, y: number, height: number) => {
    const el = document.createElement('div');
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    el.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y, width: 390, height });
    document.body.append(el);
    return el;
  };

  test('toasts sit at the bottom centre, above the safe area, not over the header', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    toast.success('Page archived');
    await shown('Page archived');
    const list = document.querySelector<HTMLElement>('[data-sonner-toaster]');
    expect(list?.getAttribute('data-y-position')).toBe('bottom');
    expect(list?.getAttribute('data-x-position')).toBe('center');
    expect(list?.style.getPropertyValue('--mobile-offset-bottom')).toContain('env(safe-area-inset-bottom)');
    expect(style('--toast-bottom')).toBe('');
  });

  test('they rise above the composer', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    boxAt({ 'data-toast-clear': '' }, 780, 44);
    toast('Message sent');
    await shown('Message sent');
    expect(style('--toast-bottom')).toBe('72px');
  });

  test('they follow a box that scrolls, and with none showing a scroll asks for nothing', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const box = boxAt({ 'data-toast-clear': '' }, 780, 44);
    const asked = vi.spyOn(window, 'requestAnimationFrame');
    for (let i = 0; i < 5; i++) box.dispatchEvent(new Event('scroll'));
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
    toast('Message sent');
    await shown('Message sent');
    expect(style('--toast-bottom')).toBe('72px');
    box.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 760, width: 390, height: 44 });
    box.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(style('--toast-bottom')).toBe('92px'));
  });

  test('they rise above the bulk bar, 52 px tall at the foot of the screen', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    boxAt({ 'data-toast-clear': '', 'data-slot': 'selection-bar' }, 844 - 8 - 52, 52);
    toast('Changed 3 issues');
    await shown('Changed 3 issues');
    expect(style('--toast-bottom')).toBe(`${8 + 52 + 8}px`);
  });

  test('they rise above a dialog, which is a bottom sheet, and the sheet leaves them room at the top', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    boxAt({ 'data-slot': 'dialog-content' }, 500, 344);
    toast.error('Name the agent');
    await shown('Name the agent');
    expect(style('--toast-bottom')).toBe(`${844 - 500 + 8}px`);
    expect(style('--toast-room')).toBe('76px');
  });

  // A list opened in a sheet hides the sheet from assistive tech. The sheet dropped out of what the toasts keep clear
  // of, so a toast fell to the foot of the screen, over the options and the sheet's main button.
  test('with a list open in a sheet, they stay above the sheet and the list', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const hidden = boxAt({ 'aria-hidden': 'true' }, 0, 0);
    const sheet = boxAt({ 'data-slot': 'dialog-content' }, 500, 344);
    hidden.append(sheet);
    const footer = boxAt({ 'data-toast-clear': '' }, 780, 64);
    sheet.append(footer);
    boxAt({ 'data-slot': 'select-content' }, 300, 240);
    toast.error('Choose a project');
    await shown('Choose a project');
    expect(style('--toast-bottom')).toBe(`${844 - 300 + 8}px`);
  });

  // A toast made every full-height sheet shorter while it showed: an open thread sheet dropped by the toast's height
  // and came back when it went.
  test('a sheet already open does not move when a toast comes or goes; one opened under a toast starts below it', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    const open = boxAt({ 'data-slot': 'sheet-content' }, 0, 844);
    const id = toast('Saved');
    await shown('Saved');
    expect(style('--toast-room')).toBe('76px');
    expect(open.style.getPropertyValue('--sheet-room')).toBe('0px');
    const later = boxAt({ 'data-slot': 'sheet-content' }, 76, 768);
    await vi.waitFor(() => expect(later.style.getPropertyValue('--sheet-room')).toBe('76px'));
    act(() => void toast.dismiss(id));
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-sonner-toast]')).toBeNull();
    });
    expect(style('--toast-room')).toBe('');
    // Neither moves as the toast goes.
    expect(open.style.getPropertyValue('--sheet-room')).toBe('0px');
    expect(later.style.getPropertyValue('--sheet-room')).toBe('76px');
  });

  // iOS keeps a focused field above the keyboard by scrolling the visual viewport, not the page, and says so with
  // the viewport's own scroll event.
  test('a scroll of the visual viewport places them again, and stops being heard once they are gone', async () => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0, height: 844, width: 390 });
    const add = vi.spyOn(viewport, 'addEventListener');
    const remove = vi.spyOn(viewport, 'removeEventListener');
    vi.stubGlobal('visualViewport', viewport);
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    let top = 780;
    const composer = boxAt({ 'data-toast-clear': '' }, 0, 44);
    composer.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: top, width: 390, height: 44 });
    toast('Message sent');
    await shown('Message sent');
    expect(style('--toast-bottom')).toBe('72px');
    // The keyboard takes the foot of the screen and the composer rides above it; only the scroll says so here.
    Object.assign(viewport, { height: 500 });
    top = 456;
    await act(async () => void viewport.dispatchEvent(new Event('scroll')));
    await vi.waitFor(() => expect(style('--toast-bottom')).toBe(`${844 - 456 + 8}px`));
    act(() => root.unmount());
    expect(add.mock.calls.map((c) => c[0])).toContain('scroll');
    expect(remove.mock.calls.map((c) => c[0])).toContain('scroll');
    root = createRoot(host);
  });

  // Three things cleared in a row put three toasts over the page. Collapsed, the ones behind showed as empty bars (F53).
  test('one shows at a time: a newer one replaces it, and one with an Undo waits behind a button', async () => {
    await act(async () => root.render(createElement(ThemeProvider, null, createElement(AppToaster))));
    boxAt({ 'data-slot': 'dialog-content' }, 500, 344);
    const said = (visible: boolean) =>
      [...document.querySelectorAll<HTMLElement>(`[data-sonner-toast][data-visible="${visible}"]:not([data-removed="true"])`)].map(
        (t) => t.querySelector('[data-title]')?.textContent,
      );
    const more = () => document.querySelector<HTMLButtonElement>('.toast-more');
    const undo = { action: { label: 'Undo', onClick: () => {} } };
    toast('Link copied');
    await shown('Link copied');
    toast('Moved 1 item to Done', undo);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(said(true)).toEqual(['Moved 1 item to Done']);
      expect(said(false)).toEqual([]);
    });
    expect(more()).toBeNull();
    toast('Snoozed 1 item', undo);
    toast('Name saved');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(said(true)).toEqual(['Name saved']);
      expect(said(false)).toEqual(['Snoozed 1 item', 'Moved 1 item to Done']);
    });
    // The room at the top of a sheet is for the one that shows.
    expect(style('--toast-room')).toBe('76px');
    expect(more()?.textContent).toBe('2 more');
    act(() => more()!.click());
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(said(true)).toEqual(['Name saved', 'Snoozed 1 item', 'Moved 1 item to Done']);
    });
    expect(more()).toBeNull();
    await vi.waitFor(() => expect(style('--toast-room')).toBe(`${3 * 52 + 2 * 14 + 16 + 8}px`));
  });
});

test('a dialog, a sheet and a menu sheet on a phone leave the toasts the room they had when it opened', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../src/mobile.css'), 'utf8');
  const rule = (slot: string) => new RegExp(`\\[data-slot='${slot}'\\] \\{[^}]*--sheet-room`).test(css);
  // The room of the moment (--toast-room) would move a sheet that is already open.
  expect(css).not.toMatch(/var\(--toast-room/);
  expect(rule('dialog-content')).toBe(true);
  expect(rule('sheet-content')).toBe(true);
  // The account menu is ten rows: on a short phone it reached 56 px from the top, under a toast.
  expect(rule('menu-sheet')).toBe(true);
});

test('the composers and the footers of dialogs keep toasts clear', () => {
  for (const file of [
    'src/chat/Composer.tsx',
    'src/databases/RowPage.tsx',
    'src/components/ui/dialog.tsx',
    'src/components/ui/alert-dialog.tsx',
    // The bulk bar: "Changed 3 issues" with Undo landed on its actions at the foot of a phone.
    'src/components/SelectionBar.tsx',
  ]) {
    expect(readFileSync(resolve(import.meta.dirname, '..', file), 'utf8'), file).toContain('data-toast-clear');
  }
});
