// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { Avatar } from '../src/shell/Avatar';
import { initialsOf } from '../src/shell/initials';

test('initials use the same two parts of a name or address', () => {
  expect(initialsOf('Maya Wong')).toBe('MW');
  expect(initialsOf('maya.wong@example.com')).toBe('MW');
  expect(initialsOf('')).toBe('');
});

test('every size keeps the same initials and tint', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    const colours = new Set<string>();
    for (const size of ['xs', 'sm', 'md', 'lg'] as const) {
      await act(async () => root.render(h(Avatar, { name: 'Maya Wong', size })));
      const avatar = host.querySelector<HTMLElement>('[data-slot=avatar]')!;
      expect(avatar.textContent).toBe('MW');
      colours.add(avatar.style.getPropertyValue('--h'));
    }
    expect(colours.size).toBe(1);
    expect(colours.has('')).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

test('every AI has the same face at every avatar size', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    for (const size of ['xs', 'sm', 'md', 'lg'] as const) {
      await act(async () => root.render(h(Avatar, { name: 'Scout', size, agent: true })));
      expect(host.querySelector('.ai-tint > svg')).not.toBeNull();
      expect(host.textContent).toBe('');
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
