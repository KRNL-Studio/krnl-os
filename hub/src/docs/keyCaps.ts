import { isMac } from '@/lib/keys';

/**
 * BlockNote writes a slash menu shortcut as "⌘-Alt-0" or "Ctrl-Shift-7". A key cap reads it the way the rest of the
 * app does (docs/design/kernel-ui-spec.md 3.12): ⌘⌥0 on a Mac, Ctrl+Shift+7 elsewhere.
 */
export function keyCaps(badge: string | undefined, mac = isMac): string | undefined {
  if (!badge) return badge;
  const glyph: Record<string, string> = { Alt: '⌥', Shift: '⇧', Ctrl: '⌃', Mod: '⌘', Meta: '⌘' };
  const keys = badge.split('-').filter(Boolean);
  return mac ? keys.map((k) => glyph[k] ?? k).join('') : keys.map((k) => (k === '⌘' || k === 'Mod' ? 'Ctrl' : k)).join('+');
}
