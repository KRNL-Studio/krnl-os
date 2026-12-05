// @vitest-environment happy-dom
// Importing a workspace export, as the overhaul draws it: on first run "Import an export" turns Welcome into the
// import, which holds the screen open until its report is read; in Settings > Export it is one settings row whose
// refusal shows in the row and whose report shows under it.
import { act, createElement as h, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const imports = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../src/export/importer', async (real) => ({
  ...(await real<typeof import('../src/export/importer')>()),
  importWorkspaceExport: imports.run,
}));
vi.mock('../src/backend/react', () => ({ useQuery: () => undefined, useMutation: () => vi.fn(), useConvex: () => ({}) }));
vi.mock('../src/auth', () => ({ useAuth: () => ({ getAccessToken: async () => 'token', signOut: vi.fn(), user: null }) }));
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));

const { Welcome } = await import('../src/pages/Welcome');
const { ImportRow } = await import('../src/export/ImportCard');
const { welcomeHold } = await import('../src/export/importer');

const report = {
  workspaceId: 'w2',
  name: 'Studio',
  imported: { projects: 1, issues: 3 },
  files: 0,
  formerMembers: 1,
  leftOut: [{ table: 'apiKeys', rows: 1, why: 'Device and agent keys stay with the workspace they were made for.' }],
};

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  welcomeHold.set(false);
  imports.run.mockReset();
  vi.unstubAllGlobals();
});

const render = (node: ReactNode) => act(() => root.render(h(MemoryRouter, null, node)));
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
async function choose() {
  const field = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File([new Uint8Array([80, 75, 5, 6])], 'studio.zip', { type: 'application/zip' });
  Object.defineProperty(field, 'files', { value: [file], configurable: true });
  await act(async () => {
    field.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return file;
}

test('Welcome offers the import under the form, and the import holds the screen until its report is read', async () => {
  imports.run.mockResolvedValue(report);
  await render(h(Welcome));
  expect(host.textContent).toContain('Name your workspace');
  await act(async () => button('Import an export')!.click());
  expect(host.textContent).toContain('Import a workspace');
  expect(button('Choose export ZIP')).toBeDefined();
  const file = await choose();
  expect(imports.run).toHaveBeenCalledWith(file, expect.any(Function));
  expect(welcomeHold.get()).toBe(true);
  expect(host.textContent).toContain('Studio is ready.');
  expect(host.textContent).toContain('Device and agent keys');
  const open = [...host.querySelectorAll('a')].find((a) => a.textContent === 'Open Studio')!;
  expect(open.getAttribute('href')).toBe('/w/w2/inbox');
  await act(async () => open.click());
  expect(welcomeHold.get()).toBe(false);
});

test('a refused import lets the welcome screen go, and says why', async () => {
  imports.run.mockRejectedValue(new Error('This server cannot import a workspace export.'));
  await render(h(Welcome));
  await act(async () => button('Import an export')!.click());
  await choose();
  expect(welcomeHold.get()).toBe(false);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('This server cannot import a workspace export.');
  await act(async () => button('Name a new workspace instead')!.click());
  expect(host.textContent).toContain('Name your workspace');
});

test('in Settings the import is one row: the refusal in its line, the report under it, and no welcome hold', async () => {
  imports.run.mockRejectedValueOnce(new Error('A workspace export can be up to 512 MB to import here.'));
  await render(h(ImportRow));
  expect(host.querySelector('[data-slot="settings-row"]')).not.toBeNull();
  await choose();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('A workspace export can be up to 512 MB to import here.');
  imports.run.mockResolvedValueOnce(report);
  await choose();
  expect(welcomeHold.get()).toBe(false);
  expect(host.textContent).toContain('Studio is ready.');
  expect(button('Import another')).toBeDefined();
});
