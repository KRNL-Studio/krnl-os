// @vitest-environment happy-dom
// Before a run starts, the app says whose it is and where. It names the AI as every other page does, and its device once.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../src/agents/useRunAvailability', () => ({ useRunAvailability: () => undefined }));
vi.mock('../src/components/serverAction', async (all) => ({ ...(await all<object>()), useServerReason: () => undefined }));

const { RunConfirm } = await import('../src/chat/RunConfirm');
const { PinsStartRuns } = await import('../src/devmode/DevmodePage');

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const root = createRoot(document.body.appendChild(document.createElement('div')));
afterEach(() => act(async () => root.render(null)));

test.each([
  ['claude-code@studio', 'Claude Code'],
  ['scout@studio', 'scout'],
])('%s is asked about as %s on studio', async (name, own) => {
  const agent = { id: 'a1', name, kind: 'agent' as const };
  await act(async () => root.render(createElement(RunConfirm, { open: true, agents: [agent], confirmLabel: 'Send', onConfirm: () => {}, onBack: () => {} })));
  expect(document.body.textContent).toContain(`This starts a run of ${own} on studio.`);
  expect(document.body.textContent).toContain(`Don’t ask again for this agent (${own})`);
  await act(async () => root.render(createElement(PinsStartRuns, { agent })));
  expect(document.body.textContent).toContain(`Each pin added here starts a run of ${own} on studio,`);
});
