// @vitest-environment happy-dom
// The 16 px avatar shows one initial: two 10 px capitals ("MW") ran past the circle's edge (spec 3.16).
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { Avatar } from '../src/shell/Avatar';
import { initialsOf } from '../src/shell/initials';

test('two initials from sm up, one at xs', () => {
  expect(initialsOf('Maya Wong', 'lg')).toBe('MW');
  expect(initialsOf('Maya Wong', 'md')).toBe('MW');
  expect(initialsOf('Maya Wong', 'sm')).toBe('MW');
  expect(initialsOf('Maya Wong', 'xs')).toBe('M');
  expect(initialsOf('maya.wong@example.com', 'xs')).toBe('M');
  expect(initialsOf('', 'xs')).toBe('');
});

test('the xs avatar draws one letter', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(h(Avatar, { name: 'Maya Wong', size: 'xs' })));
  expect(host.querySelector('[data-slot=avatar]')!.textContent).toBe('M');
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
