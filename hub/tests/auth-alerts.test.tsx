// @vitest-environment happy-dom
// A page that can fail keeps a line for saying so, so nothing moves when it does.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { AccountClosing } from '../src/pages/AccountClosing';
import { TermsGate } from '../src/pages/TermsGate';

vi.mock('../src/lib/useDeletionGrace', () => ({ useDeletionGrace: () => true }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ signOut: vi.fn() }) }));
vi.mock('../src/backend/react', () => ({ useConvex: () => ({}), useMutation: () => vi.fn() }));

test.each([
  ['terms', <TermsGate again={false} />],
  ['account deletion', <AccountClosing at={0} />],
] as const)('%s reserves the alert line before a failure', async (_, screen) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(() => root.render(<MemoryRouter>{screen}</MemoryRouter>));
  const alert = host.querySelector('p[role="alert"]');
  expect([alert?.className, alert?.textContent]).toEqual(['front-error', '']);
  await act(() => root.unmount());
  vi.unstubAllGlobals();
  const css = readFileSync(join(__dirname, '../src/shell/front-door.css'), 'utf8');
  expect(css).toMatch(/\.front-error \{[^}]*min-height: 1\.5em/);
});
