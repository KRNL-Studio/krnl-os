// @vitest-environment happy-dom
// The list of channels says a channel is empty only once it knows that. While it was loading, or with no server, every one said so.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import type { Id } from '../shared/api';
import { core } from './helpers/fakeCore';

vi.mock('../src/backend/react', async () => (await import('./helpers/fakeCore')).fakeReact);
vi.mock('../src/shell/useRowVisibility', () => ({ useRowVisibility: () => ({ ref: { current: null }, visible: true }) }));
vi.mock('../src/folders/model', () => ({ useFolders: () => ({ byId: new Map() }) }));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1' }, me: { _id: 'me', name: 'Rohan' } }) }));

const { ChannelIndex } = await import('../src/chat/ChannelIndex');

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test('a channel is called empty only once that is known', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  core.reset();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const channels = [{ _id: 'c1' as Id<'channels'>, name: 'cloakroom' }, { _id: 'c2' as Id<'channels'>, name: 'doors', topic: 'Who opens up' }];
  const none = () => {};
  await act(async () =>
    root.render(
      createElement(MemoryRouter, null, createElement(ChannelIndex, { base: '/w/w1/chat', channels, current: channels[0]._id, newest: undefined, threadId: null, threads: { items: [] }, finding: false, onOpen: none, onThread: none })),
    ),
  );
  expect(host.textContent).toContain('cloakroom');
  expect(host.textContent).toContain('Who opens up');
  expect(host.textContent).not.toContain('No messages yet');
  await act(async () => core.set('messages:list', { page: [], isDone: true, continueCursor: '' }));
  expect(host.textContent).toContain('No messages yet');
  await act(async () => root.unmount());
});
