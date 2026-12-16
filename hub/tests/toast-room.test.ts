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
import { TOAST_EDGE, toastBottom, type Box } from '../src/shell/toastRoom';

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

test('the composers and the footers of dialogs and sheets keep toasts clear', () => {
  for (const file of [
    'src/chat/Composer.tsx',
    'src/databases/RowPage.tsx',
    'src/components/ui/dialog.tsx',
    'src/components/ui/alert-dialog.tsx',
    'src/components/ui/sheet.tsx',
  ]) {
    expect(readFileSync(resolve(import.meta.dirname, '..', file), 'utf8'), file).toContain('data-toast-clear');
  }
});
