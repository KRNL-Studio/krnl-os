// @vitest-environment happy-dom
// The shortcut rules in src/lib/keys.ts: the modifier and input-method checks, sequences and the list keys.
import { expect, test, vi } from 'vitest';

// The first set of cases uses Ctrl, regardless of the host's Node navigator.
vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
const { composing, isMac, listKey, modifierShortcut, sequences, SEQUENCE_MS } = await import('../src/lib/keys').finally(() => vi.unstubAllGlobals());

const key = (over: Partial<KeyboardEvent>) =>
  ({ key: 'k', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, repeat: false, preventDefault: vi.fn(), ...over }) as KeyboardEvent;

test('the app modifier is Ctrl off a Mac, and not Ctrl with ⌘', () => {
  expect(isMac).toBe(false);
  expect(modifierShortcut(key({ ctrlKey: true }), 'k')).toBe(true);
  expect(modifierShortcut(key({ metaKey: true }), 'k')).toBe(false);
  expect(modifierShortcut(key({ ctrlKey: true, metaKey: true }), 'k')).toBe(false);
});

test.each([
  { defaultPrevented: true }, { repeat: true }, { isComposing: true }, { keyCode: 229 },
  { altKey: true }, { shiftKey: true }, { key: 'b' },
])('modifier shortcuts leave consumed, composing and unrelated keys alone: %j', (over) => {
  expect(modifierShortcut(key({ ctrlKey: true, ...over }), 'k')).toBe(false);
});

test('Caps Lock still matches the shortcut', () => {
  expect(modifierShortcut(key({ key: 'K', ctrlKey: true }), 'k')).toBe(true);
});

test('a held shortcut stays consumed so the browser cannot take over on repeat', () => {
  const event = key({ ctrlKey: true, repeat: true });
  expect(modifierShortcut(event, 'k')).toBe(false);
  expect(event.preventDefault).toHaveBeenCalledOnce();
});

test('Mac text-editing Ctrl keys stay with the editor and Cmd is the app modifier', async () => {
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  vi.resetModules();
  try {
    const mac = await import('../src/lib/keys');
    expect(mac.modifierShortcut(key({ metaKey: true }), 'k')).toBe(true);
    expect(mac.modifierShortcut(key({ ctrlKey: true }), 'k')).toBe(false);
    expect(mac.modifierShortcut(key({ metaKey: true, ctrlKey: true }), 'k')).toBe(false);
    expect(mac.modifierShortcut(key({ metaKey: true, isComposing: true }), 'k')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

test('Enter belongs to the input method while it composes', () => {
  expect(composing(key({ key: 'Enter', isComposing: true }))).toBe(true);
  // Safari reports the composing Enter as keyCode 229 instead.
  expect(composing(key({ key: 'Enter', keyCode: 229 }))).toBe(true);
  expect(composing({ nativeEvent: key({ key: 'Enter', isComposing: true }) })).toBe(true);
  expect(composing(key({ key: 'Enter' }))).toBe(false);
});

const GO = [
  { keys: ['G', 'I'] as const, value: 'inbox' },
  { keys: ['G', 'H'] as const, value: 'history' },
];
const at = (k: string, timeStamp: number, shiftKey = false) => ({ key: k, timeStamp, shiftKey });

test('G then I completes within the window, timed by the events themselves', () => {
  const seq = sequences(GO);
  expect(seq.press(at('g', 100))).toBeNull();
  expect(seq.press(at('i', 100 + SEQUENCE_MS))).toBe('inbox');
  // Once used, the first key is spent: a lone I does nothing.
  expect(seq.press(at('i', 100 + SEQUENCE_MS + 10))).toBeNull();
});

test('a second key after the window, with Shift, or after another key completes nothing', () => {
  const late = sequences(GO);
  late.press(at('g', 0));
  expect(late.press(at('i', SEQUENCE_MS + 1))).toBeNull();

  const shifted = sequences(GO);
  shifted.press(at('g', 0));
  expect(shifted.press(at('I', 10, true))).toBeNull();

  const broken = sequences(GO);
  broken.press(at('g', 0));
  broken.press(at('x', 10));
  expect(broken.press(at('i', 20))).toBeNull();

  const reset = sequences(GO);
  reset.press(at('g', 0));
  reset.reset();
  expect(reset.press(at('i', 10))).toBeNull();
});

test('a repeated first key starts again, and Caps Lock still matches', () => {
  const seq = sequences(GO);
  seq.press(at('g', 0));
  expect(seq.press(at('g', 500))).toBeNull();
  expect(seq.press(at('H', 1400))).toBe('history');
});

function pressOn(target: EventTarget, init: KeyboardEventInit) {
  let seen: ReturnType<typeof listKey> = null;
  const probe = (e: Event) => {
    seen = listKey(e as KeyboardEvent);
  };
  window.addEventListener('keydown', probe);
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  window.removeEventListener('keydown', probe);
  return seen;
}

test('the list keys: J, K and the arrows move, Enter opens, X, E and H act on the row', () => {
  const body = document.body;
  expect(pressOn(body, { key: 'j' })).toBe('down');
  expect(pressOn(body, { key: 'K' })).toBe('up');
  expect(pressOn(body, { key: 'ArrowDown' })).toBe('down');
  expect(pressOn(body, { key: 'ArrowUp' })).toBe('up');
  expect(pressOn(body, { key: 'Enter' })).toBe('open');
  expect(pressOn(body, { key: 'x' })).toBe('select');
  expect(pressOn(body, { key: 'e' })).toBe('edit');
  expect(pressOn(body, { key: 'h' })).toBe('hide');
  expect(pressOn(body, { key: 'q' })).toBeNull();
});

test('the list keys stay out of fields, modifiers, input methods, dialogs and focused controls', () => {
  const input = document.body.appendChild(document.createElement('input'));
  const button = document.body.appendChild(document.createElement('button'));
  const dialog = document.body.appendChild(document.createElement('div'));
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('data-open', '');
  try {
    // An open dialog takes every list key, wherever the key went.
    expect(pressOn(document.body, { key: 'j' })).toBeNull();
    dialog.remove();
    expect(pressOn(input, { key: 'j' })).toBeNull();
    expect(pressOn(document.body, { key: 'j', metaKey: true })).toBeNull();
    expect(pressOn(document.body, { key: 'J', shiftKey: true })).toBeNull();
    expect(pressOn(document.body, { key: 'Enter', isComposing: true })).toBeNull();
    // A focused button keeps Enter and the arrows; the letters still move the list.
    expect(pressOn(button, { key: 'Enter' })).toBeNull();
    expect(pressOn(button, { key: 'ArrowDown' })).toBeNull();
    expect(pressOn(button, { key: 'j' })).toBe('down');
  } finally {
    input.remove();
    button.remove();
    dialog.remove();
  }
});

test('the command hint follows a Mac user agent even on a Linux test host', async () => {
  vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' });
  vi.resetModules();
  try {
    const { keysText } = await import('../src/lib/shortcuts');
    expect(keysText('palette.open')).toBe('⌘K');
    expect(keysText('palette.open', false)).toBe('Ctrl K');
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
