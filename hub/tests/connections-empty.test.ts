// The Connections page with nothing connected is a full-panel empty, so it carries the texture like every other
// full-panel empty (spec 3.14). Inside the sign-in frame, where the list sits in a card, it stays plain.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { McpConnections } from '../src/agents/ConnectMcp';
import { ConvexProvider, type ConvexReactClient } from '../src/backend/react';

/** A client whose every query answers with an empty last page. */
const client = {
  subscribe: () => () => {},
  current: () => ({ value: { page: [], isDone: true, continueCursor: '' }, error: null, loaded: true }),
} as unknown as ConvexReactClient;

const render = (inSection?: boolean, onConnect?: () => void) =>
  renderToStaticMarkup(h(MemoryRouter, null, h(ConvexProvider, { client }, h(McpConnections, { inSection, onConnect }))));

test('no connections on the Connections page is a textured full-panel empty', () => {
  const out = render();
  expect(out).toContain('No connections yet');
  expect(out).toContain('data-texture=""');
});

test('no connections inside a card is a plain empty', () => {
  const out = render(true);
  expect(out).toContain('No connections yet');
  expect(out).not.toContain('data-texture');
});

test('the empty list offers Connect a client, not a hint about a URL (spec 7, Connections)', () => {
  const out = render(false, () => {});
  expect(out).toContain('Connect a client');
  expect(out).not.toContain('Add the server URL');
});
