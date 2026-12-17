// @vitest-environment happy-dom
// First run with an import (kernel-ui-spec 7, Welcome and first run): once an export has come in, the screen says
// so and opens it, and no longer asks for a name. The first screen offers no MCP connections and no real
// company's name as its example.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ImportReport } from '../src/export/importer';

// The core: it answers attachments:limits, so it can take an import. One client, as the app has one per home: a new
// one each render would ask again on every render.
const client = vi.hoisted(() => ({ query: () => Promise.resolve({ maxBytes: 1, filesAtOnce: 1 }) }));
vi.mock('../src/backend/react', () => ({
  useQuery: () => undefined,
  useMutation: () => vi.fn(),
  useConvex: () => client,
}));
vi.mock('../src/auth', () => ({ useAuth: () => ({ getAccessToken: async () => 't', user: null }) }));
vi.mock('../src/components/texture/TextureField', () => ({ TextureField: () => null }));

const { importWorkspaceExport, report } = vi.hoisted(() => {
  const report: ImportReport = {
    workspaceId: 'w9',
    name: 'Northwind',
    imported: { projects: 2, issues: 14 },
    files: 0,
    formerMembers: 3,
    // The core's own reasons (workspace_import.rs LEFT_OUT): two of them talk of inviting people.
    leftOut: [
      { table: 'apiKeys', rows: 2, why: 'Keys are made again on each device.' },
      { table: 'roomCodes', rows: 2, why: 'Invite codes are not carried over. Make new ones to invite people.' },
      {
        table: 'grants',
        rows: 5,
        why: 'People come in as former members, so their permissions stay behind. Invite them again.',
      },
    ],
  };
  return {
    importWorkspaceExport: vi.fn(
      async (_file: File, _token: unknown, _onSent?: (sent: number, total: number) => void): Promise<ImportReport> =>
        report,
    ),
    report,
  };
});
vi.mock('../src/export/importer', async (original) => ({
  ...(await original<typeof import('../src/export/importer')>()),
  importWorkspaceExport,
}));

const { Welcome } = await import('../src/pages/Welcome');
const { HomesContext } = await import('../src/homes/context');
const { welcomeHold } = await import('../src/export/importer');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  welcomeHold.release();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render(where: 'local' | 'hosted') {
  if (where === 'local') vi.stubGlobal('__KRNL_LOCAL__', { token: 't', platform: 'linux' });
  const home = {
    home: { id: where === 'local' ? 'local' : 'vps-1', hostType: where === 'local' ? 'local' : 'vps', name: 'Home' },
  };
  await act(() => root.render(h(HomesContext.Provider, { value: home as never }, h(MemoryRouter, null, h(Welcome)))));
  // The import is offered once the server has answered.
  await act(async () => {});
}
const text = () => document.body.textContent ?? '';
const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

describe('first run', () => {
  test('offers no MCP connections and no real company as the example name', async () => {
    await render('hosted');
    expect(text()).not.toContain('MCP');
    expect(document.querySelector<HTMLInputElement>('#ws-name')?.placeholder).not.toMatch(/KRNL/);
  });

  test('the import is a quiet link that opens a dialog, not a disclosure', async () => {
    await render('hosted');
    expect(document.querySelector('details')).toBeNull();
    await act(async () => button('Import a workspace export')!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Choose export ZIP');
  });

  for (const where of ['local', 'hosted'] as const) {
    test(`after an import (${where}) the screen says the workspace is ready and opens it, not "Name your workspace"`, async () => {
      await render(where);
      await act(async () => button('Import a workspace export')!.click());
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, 'files', { value: [new File(['zip'], 'northwind.zip')] });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      await act(async () => {});

      expect(importWorkspaceExport).toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.querySelector('h1')?.textContent).toBe('Northwind is ready');
      expect(text()).not.toContain('Name your workspace');
      expect(button('Create workspace')).toBeUndefined();
      const open = [...document.querySelectorAll('a')].find((a) => a.textContent === 'Open Northwind');
      expect(open?.getAttribute('href')).toBe('/w/w9/inbox');
      expect(text()).toContain('2 projects and 14 issues came in.');
      // A local workspace has one person: no member or invite words for the people who came in.
      if (where === 'local') expect(text()).not.toMatch(/member|invite/i);
      else expect(text()).toContain('Invite them again');
      // The way in takes focus: the dialog's link that had it is gone.
      expect(document.activeElement).toBe(open);
    });
  }

  async function importIt() {
    await act(async () => button('Import a workspace export')!.click());
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [new File(['zip'], 'northwind.zip')] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    await act(async () => {});
  }

  test('the screen holds what landed even if it mounts again, and lets go once the workspace is opened', async () => {
    await render('hosted');
    await importIt();
    expect(welcomeHold.get()).toBe(true);
    // Home shows its skeleton for a moment while the new workspace loads, then this screen again.
    await act(() => root.render(h('div')));
    await act(() =>
      root.render(
        h(
          HomesContext.Provider,
          { value: { home: { id: 'vps-1', hostType: 'vps', name: 'Home' } } as never },
          h(MemoryRouter, null, h(Welcome)),
        ),
      ),
    );
    expect(document.querySelector('h1')?.textContent).toBe('Northwind is ready');
    expect(text()).not.toContain('Name your workspace');
    await act(async () => [...document.querySelectorAll('a')].find((a) => a.textContent === 'Open Northwind')!.click());
    expect(welcomeHold.get()).toBe(false);
    expect(welcomeHold.report()).toBeNull();
  });

  test('a failed import lets go of the screen and keeps the question', async () => {
    importWorkspaceExport.mockRejectedValueOnce(new Error('That file is not a workspace export.'));
    await render('hosted');
    await importIt();
    expect(welcomeHold.get()).toBe(false);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('That file is not a workspace export.');
  });

  test('leaving during upload lets go of the ticket and a late reply cannot take it back', async () => {
    let finish: (r: ImportReport) => void = () => {};
    importWorkspaceExport.mockImplementationOnce(() => new Promise<ImportReport>((resolve) => (finish = resolve)));
    await render('local');
    await importIt();
    expect(welcomeHold.get()).toBe(true);
    await act(() => root.render(h('div')));
    await render('local');
    expect(welcomeHold.get()).toBe(false);
    expect(text()).toContain('Name your workspace');
    await act(async () => finish(report));
    expect(welcomeHold.report()).toBeNull();
    expect(text()).toContain('Name your workspace');
  });

  test('Escape closes an idle import', async () => {
    await render('local');
    await act(async () => button('Import a workspace export')!.click());
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(welcomeHold.get()).toBe(false);
  });

  test('Escape does not close the dialog while the import runs', async () => {
    let finish: (r: ImportReport) => void = () => {};
    importWorkspaceExport.mockImplementationOnce(() => new Promise<ImportReport>((resolve) => (finish = resolve)));
    await render('hosted');
    await importIt();
    await act(async () =>
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Importing northwind.zip');
    await act(async () => finish(report));
  });

  test('while the ZIP goes up the dialog says how much has gone, then that the server is importing it', async () => {
    let onSent: (sent: number, total: number) => void = () => {};
    let finish: (r: ImportReport) => void = () => {};
    importWorkspaceExport.mockImplementationOnce((_file, _token, progress) => {
      onSent = progress!;
      return new Promise<ImportReport>((resolve) => (finish = resolve));
    });
    await render('local');
    await importIt();
    await act(async () => onSent(30, 100));
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe('Sending northwind.zip: 30%');
    await act(async () => onSent(100, 100));
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe(
      'Importing northwind.zip. This can take a minute.',
    );
    await act(async () => finish(report));
  });

  test('a long import offers Stop waiting, which closes the dialog and gives the question back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finish: (r: ImportReport) => void = () => {};
    importWorkspaceExport.mockImplementationOnce(() => new Promise<ImportReport>((resolve) => (finish = resolve)));
    await render('local');
    await importIt();
    expect(welcomeHold.get()).toBe(true);
    await act(async () => vi.advanceTimersByTime(29_999));
    expect(button('Stop waiting')).toBeUndefined();
    await act(async () => vi.advanceTimersByTime(1));
    // It cannot stop the server, so it is not called Cancel, and it says what may still happen.
    expect(button('Cancel')).toBeUndefined();
    expect(text()).toContain('The server may finish the import even if you stop waiting. Check your workspaces before trying again.');
    vi.useRealTimers();
    await act(async () => button('Stop waiting')!.click());
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(welcomeHold.get()).toBe(false);
    expect(text()).toContain('Name your workspace');
    // The server finishes after all: the screen was let go, so its report does not take the question's place.
    await act(async () => finish(report));
    expect(welcomeHold.report()).toBeNull();
    expect(text()).toContain('Name your workspace');
  });
});
