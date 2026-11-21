// The shortcut rules in src/lib/keys.ts that need no page: the modifier and input-method checks.
import { expect, test, vi } from 'vitest';

// The first set of cases uses Ctrl, regardless of the host's Node navigator.
vi.stubGlobal('navigator', { platform: 'Linux x86_64' });
const { composing, isMac, modifierShortcut } = await import('../src/lib/keys').finally(() => vi.unstubAllGlobals());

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
