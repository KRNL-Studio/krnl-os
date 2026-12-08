// @vitest-environment happy-dom
// Hint and Kbd (docs/design/kernel-ui-spec.md 3.12): the label and its keys show on hover, keys read as this system
// writes them, a sequence says "then", an empty label shows nothing, and a device that cannot hover gets no hint.
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Hint, ShortcutKeys } from '../src/components/Hint';
import { Button } from '../src/components/ui/button';
import { canHover } from '../src/lib/hover';
import { KbdKeys } from '../src/components/ui/kbd';
import { TooltipProvider } from '../src/components/ui/tooltip';

let root: Root;
let host: HTMLDivElement;

function hoverable(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(hover: hover)' ? matches : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  hoverable(true);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const render = (node: Parameters<Root['render']>[0]) => act(() => root.render(node));
const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim();

describe('KbdKeys', () => {
  test('a chord on a Mac draws its symbols', () => {
    render(h(KbdKeys, { keys: [['Mod', 'Shift', 'Enter']], mac: true }));
    expect([...host.querySelectorAll('[data-slot=kbd]')].map((k) => k.textContent)).toEqual(['⌘', '⇧', '↵']);
  });

  test('elsewhere the modifier is spelt out', () => {
    render(h(KbdKeys, { keys: [['Mod', 'K']], mac: false }));
    expect([...host.querySelectorAll('[data-slot=kbd]')].map((k) => k.textContent)).toEqual(['Ctrl', 'K']);
  });

  test('a sequence has "then" between its caps', () => {
    render(h(ShortcutKeys, { id: 'go.inbox' }));
    expect(host.querySelectorAll('[data-slot=kbd]')).toHaveLength(2);
    expect(text(host)).toBe('GthenI');
  });
});

describe('canHover', () => {
  test('follows the main pointer', () => {
    hoverable(false);
    expect(canHover()).toBe(false);
    hoverable(true);
    expect(canHover()).toBe(true);
  });

  test('without matchMedia hints stay on', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(canHover()).toBe(true);
  });
});

describe('Hint', () => {
  async function hover(label: string | undefined, shortcut?: 'issue.new') {
    vi.useFakeTimers();
    render(
      h(
        TooltipProvider,
        null,
        h(Hint, { label, shortcut, children: h('button', { 'aria-label': 'New issue', 'type': 'button' }, '+') }),
      ),
    );
    const button = host.querySelector('button')!;
    await act(async () => {
      button.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, pointerType: 'mouse' }));
      button.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      button.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(600);
    });
    return { button, popup: document.querySelector('[data-hint]') };
  }

  test('renders the control itself, with nothing around it until hovered', () => {
    render(h(Hint, { label: 'Copy', children: h('button', { type: 'button' }, 'c') }));
    expect(host.children).toHaveLength(1);
    expect(host.firstElementChild?.tagName).toBe('BUTTON');
    expect(document.querySelector('[data-hint]')).toBeNull();
  });

  test('shows its label and keys after the delay', async () => {
    const { popup } = await hover('New issue', 'issue.new');
    expect(popup).not.toBeNull();
    expect(popup!.firstElementChild?.textContent).toBe('New issue');
    expect(popup!.querySelector('[data-slot=kbd]')?.textContent).toBe('C');
  });

  test('an empty label shows nothing', async () => {
    const { popup } = await hover(undefined);
    expect(popup).toBeNull();
  });

  test('never on touch', async () => {
    hoverable(false);
    const { popup } = await hover('New issue');
    expect(popup).toBeNull();
  });

  test('a disabled Button with a hint stays focusable, so the hint can say why', () => {
    const onClick = vi.fn();
    render(h(Hint, { label: 'Save first', children: h(Button, { disabled: true, onClick }, 'Approve') }));
    const button = host.querySelector('button')!;
    act(() => button.click());
    expect(onClick).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('data-disabled')).toBe(true);
  });

  test('a disabled Button with no hint stays natively disabled', () => {
    render(h(Hint, { label: undefined, children: h(Button, { disabled: true }, 'Approve') }));
    expect(host.querySelector('button')!.disabled).toBe(true);
  });

  test('a label that is more than the name is the description; one that repeats it is not', () => {
    render(
      h(
        'div',
        null,
        h(Hint, { label: 'Only issues pinned in dev mode', children: h(Button, null, 'Pinned') }),
        h(Hint, { label: 'Copy', children: h(Button, { 'aria-label': 'Copy' }, 'c') }),
        h(Hint, { label: 'Publish', children: h(Button, null, 'Publish') }),
      ),
    );
    const [pinned, copy, publish] = host.querySelectorAll('button');
    expect(pinned.getAttribute('aria-description')).toBe('Only issues pinned in dev mode');
    expect(copy.hasAttribute('aria-description')).toBe(false);
    expect(publish.hasAttribute('aria-description')).toBe(false);
  });
});
