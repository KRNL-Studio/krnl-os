// @vitest-environment happy-dom
// A New issue being written is kept on this device (audit F03): a reload, a crash or a stray close does not lose it.
// It is offered back when New issue opens again, cleared when the issue is made or the draft is discarded, and kept
// per home, workspace and person, so it never shows in another workspace or to someone else on the same browser. Two
// tabs each keep their own, and a draft still open in another tab is not offered.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import type { Perms } from '../src/shell/access';
import type { Id } from '../convex/_generated/dataModel';
import {
  DRAFT_MAX_AGE,
  draftPrefix,
  heldDrafts,
  holdDraft,
  listDrafts,
  lockName,
  saveDraft,
  type IssueDraft,
  type Locks,
} from '../src/issues/newIssueDraft';

const backend = vi.hoisted(() => ({
  home: 'local',
  create: vi.fn<(args: Record<string, unknown>) => Promise<{ id: string; key: string }>>(async () => ({
    id: 'i1',
    key: 'LAU-1',
  })),
  /** Who can be assigned. */
  people: [{ id: 'm2', name: 'Ada Lovelace', kind: 'human' }],
  /** Issues by id, as `issues:get` answers: null for one deleted or out of sight. */
  issues: {} as Record<string, { issue: { projectId: string } } | null>,
}));
vi.mock('../src/backend/react', () => ({
  useQuery: (ref: FunctionReference<'query'>, args: unknown) => {
    if (args === 'skip') return undefined;
    const name = getFunctionName(ref);
    if (name === 'members:mentionable') return backend.people;
    if (name === 'issues:get') return backend.issues[(args as { issueId: string }).issueId];
    return undefined;
  },
  useMutation: () => backend.create,
  useAction: () => vi.fn(),
  useConvex: () => ({ refresh: vi.fn(), homeId: backend.home }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { NewIssueDialog } = await import('../src/issues/NewIssue');

/** Web Locks as a browser keeps them: a lock is held until its holder lets go, and `query` lists what is held. */
function fakeLocks() {
  const held = new Set<string>();
  const locks: Locks = {
    request: async (name, _options, hold) => {
      held.add(name);
      try {
        await hold();
      } finally {
        held.delete(name);
      }
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  };
  return { locks, held };
}

const FULL: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const workspaceOf = (workspaceId: string, memberId: string) =>
  ({
    workspace: { _id: workspaceId, name: 'Verify', color: '#888888' },
    me: { _id: memberId, kind: 'human', role: 'owner' },
    perms: FULL,
    projects: [
      { project: { _id: 'p1', name: 'Launch', color: '#4f46e5' }, perms: FULL },
      { project: { _id: 'p2', name: 'Ops', color: '#4f46e5' }, perms: FULL },
    ],
    channels: [],
    folders: [{ _id: 'f1', projectId: 'p1', name: 'Venues', order: 0 }],
  }) as unknown as WorkspaceData;

const draft = (more: Partial<IssueDraft> = {}): IssueDraft => ({
  savedAt: Date.now(),
  projectId: 'p1',
  title: 'Book the venue',
  description: '',
  status: 'todo',
  priority: 0,
  assigneeId: null,
  due: '',
  folderId: null,
  labels: [],
  label: '',
  parent: null,
  ...more,
});

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let tab: ReturnType<typeof fakeLocks>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  backend.home = 'local';
  backend.create.mockReset();
  backend.create.mockResolvedValue({ id: 'i1', key: 'LAU-1' });
  backend.issues = {};
  tab = fakeLocks();
  Object.defineProperty(navigator, 'locks', { value: tab.locks, configurable: true });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

/** The dialog as `memberId` in `workspaceId`, opened in `projectId`. Waits for the offer, which reads the locks. */
async function show({ open = true, workspaceId = 'w1', memberId = 'm1', projectId = 'p1' } = {}) {
  await act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(
          WorkspaceContext,
          { value: workspaceOf(workspaceId, memberId) },
          createElement(NewIssueDialog, { projectId: projectId as Id<'projects'>, open, onOpenChange: () => {} }),
        ),
      ),
    ),
  );
  await act(async () => {});
}

/** A reload: the page and its dialog go, and with them this tab's locks. */
async function reload() {
  await act(() => root.unmount());
  root = createRoot(host);
}

const titleField = () => document.querySelector<HTMLInputElement>('#issue-title')!;
const descField = () => document.querySelector<HTMLTextAreaElement>('#issue-desc')!;
const offer = () => document.querySelector('[data-slot=issue-draft-offer]');
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);
const kept = () => Object.keys(localStorage).filter((k) => k.includes('issueDraft'));

async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function createIt() {
  await act(async () => {
    titleField().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
    );
  });
}

describe('in the dialog', () => {
  test('what was typed survives a reload and is offered back, then restored and made', async () => {
    await show();
    expect(offer()).toBeNull();
    await type(titleField(), 'Draft the launch announcement');
    await type(descField(), 'A short post for the blog.');
    expect(kept()).toHaveLength(1);

    await reload();
    await show();
    // A fresh dialog, with the draft offered rather than poured in.
    expect(titleField().value).toBe('');
    expect(offer()?.textContent).toContain('Draft the launch announcement');

    await act(async () => button('Restore')!.click());
    expect(titleField().value).toBe('Draft the launch announcement');
    expect(descField().value).toBe('A short post for the blog.');
    expect(offer()).toBeNull();
    // Still one draft: it became this dialog's own.
    expect(kept()).toHaveLength(1);

    await createIt();
    expect(backend.create).toHaveBeenCalledTimes(1);
    expect(backend.create.mock.calls[0][0]).toMatchObject({
      projectId: 'p1',
      title: 'Draft the launch announcement',
      description: 'A short post for the blog.',
    });
    // Made, so nothing is left to offer.
    expect(kept()).toHaveLength(0);
    await reload();
    await show();
    expect(offer()).toBeNull();
  });

  test('closing the dialog keeps the draft; Discard forgets it', async () => {
    await show();
    await type(titleField(), 'Fix the sign-in loop');
    await show({ open: false });
    expect(kept()).toHaveLength(1);

    await show();
    expect(offer()?.textContent).toContain('Fix the sign-in loop');
    await act(async () => button('Discard')!.click());
    expect(offer()).toBeNull();
    expect(kept()).toHaveLength(0);
  });

  test('every pick is kept with the words, and comes back with them', async () => {
    localStorage.setItem(
      `${draftPrefix('local', 'w1', 'm1')}old`,
      JSON.stringify(
        draft({ priority: 2, status: 'in_progress', labels: ['launch'], label: 'press', due: '2026-12-24' }),
      ),
    );
    await show();
    await act(async () => button('Restore')!.click());
    await createIt();
    expect(backend.create.mock.calls[0][0]).toMatchObject({
      projectId: 'p1',
      title: 'Book the venue',
      status: 'in_progress',
      priority: 2,
      dueDate: '2026-12-24',
      labels: ['launch', 'press'],
    });
  });

  test('a draft from another project goes back to that project', async () => {
    localStorage.setItem(`${draftPrefix('local', 'w1', 'm1')}old`, JSON.stringify(draft({ projectId: 'p2' })));
    await show({ projectId: 'p1' });
    expect(offer()?.textContent).toContain('in Ops');
    await act(async () => button('Restore')!.click());
    expect(document.querySelector('[data-slot=dialog-title]')?.textContent).toBe('New issue in Ops');
    await createIt();
    expect(backend.create.mock.calls[0][0]).toMatchObject({ projectId: 'p2', title: 'Book the venue' });
  });

  test('a draft is never offered in another workspace, to another person or in another home', async () => {
    await show({ workspaceId: 'w1', memberId: 'm1' });
    await type(titleField(), 'Only for m1 in w1');
    await reload();

    await show({ workspaceId: 'w2', memberId: 'm1' });
    expect(offer()).toBeNull();
    await reload();
    // Someone else signed in on the same browser.
    await show({ workspaceId: 'w1', memberId: 'm9' });
    expect(offer()).toBeNull();
    await reload();
    backend.home = 'h2';
    await show({ workspaceId: 'w1', memberId: 'm1' });
    expect(offer()).toBeNull();
    await reload();

    backend.home = 'local';
    await show({ workspaceId: 'w1', memberId: 'm1' });
    expect(offer()?.textContent).toContain('Only for m1 in w1');
  });

  test('two tabs: each keeps its own, and one still open in the other tab is not offered', async () => {
    // The other tab is writing an issue now: its draft is kept and its lock held.
    const prefix = draftPrefix('local', 'w1', 'm1');
    saveDraft(prefix, 'other-tab', draft({ title: 'Written next door', savedAt: Date.now() - 1_000 }));
    tab.held.add(lockName(`${prefix}other-tab`));

    await show();
    expect(offer()).toBeNull();
    await type(titleField(), 'Written here');
    // Both are kept, neither over the other.
    expect(kept()).toHaveLength(2);
    expect(localStorage.getItem(`${prefix}other-tab`)).toContain('Written next door');
    // This dialog holds its own entry while it is open, and lets go when it closes.
    const mine = kept().find((k) => !k.endsWith('other-tab'))!;
    expect(tab.held.has(lockName(mine))).toBe(true);
    await show({ open: false });
    await vi.waitFor(() => expect(tab.held.has(lockName(mine))).toBe(false));

    // The other tab closes, or crashes: its lock goes. Here the newest is offered first, and once that is discarded,
    // the other tab's.
    tab.held.delete(lockName(`${prefix}other-tab`));
    await show();
    expect(offer()?.textContent).toContain('Written here');
    await act(async () => button('Discard')!.click());
    await act(async () => {});
    expect(offer()?.textContent).toContain('Written next door');
  });

  test('a dialog open in one tab keeps its draft from the dialog opened in another', async () => {
    await show();
    await type(titleField(), 'Tab one is writing this');

    // A second dialog, as another tab would open it, while the first is still open.
    const other = document.body.appendChild(document.createElement('div'));
    const otherRoot = createRoot(other);
    const second = (open: boolean) =>
      act(async () =>
        otherRoot.render(
          createElement(
            MemoryRouter,
            null,
            createElement(
              WorkspaceContext,
              { value: workspaceOf('w1', 'm1') },
              createElement(NewIssueDialog, { projectId: 'p1' as Id<'projects'>, open, onOpenChange: () => {} }),
            ),
          ),
        ),
      );
    await second(true);
    await act(async () => {});
    expect(document.querySelectorAll('[data-slot=issue-draft-offer]')).toHaveLength(0);

    // The first tab goes away without making it: the second offers it the next time it opens.
    await reload();
    await second(false);
    await second(true);
    await act(async () => {});
    expect(offer()?.textContent).toContain('Tab one is writing this');
    await act(() => otherRoot.unmount());
    other.remove();
  });

  test('the person, folder and parent kept in a draft come back while they are still there', async () => {
    backend.issues = { i7: { issue: { projectId: 'p1' } } };
    localStorage.setItem(
      `${draftPrefix('local', 'w1', 'm1')}old`,
      JSON.stringify(draft({ assigneeId: 'm2', folderId: 'f1', parent: { _id: 'i7', key: 'LAU-7' } })),
    );
    await show();
    await act(async () => button('Restore')!.click());
    expect(document.querySelector('[data-slot=dialog-title]')?.textContent).toBe('New sub-issue of LAU-7');
    await createIt();
    expect(backend.create.mock.calls[0][0]).toMatchObject({ assigneeId: 'm2', folderId: 'f1', parentId: 'i7' });
  });

  test('what a draft can no longer reach is dropped on restore, so the issue is not refused', async () => {
    const prefix = draftPrefix('local', 'w1', 'm1');
    // A project this person can no longer file in, a folder and a parent there, someone who has left, a lost status.
    localStorage.setItem(
      `${prefix}old`,
      JSON.stringify(
        draft({
          projectId: 'p3',
          folderId: 'f9',
          parent: { _id: 'i8', key: 'OLD-8' },
          assigneeId: 'm-left',
          status: 'someday',
        }),
      ),
    );
    await show();
    await act(async () => button('Restore')!.click());
    await createIt();
    const sent = backend.create.mock.calls[0][0];
    expect(sent).toMatchObject({ projectId: 'p1', status: 'todo', title: 'Book the venue' });
    expect(sent.folderId).toBeUndefined();
    expect(sent.parentId).toBeUndefined();
    expect(sent.assigneeId).toBeUndefined();
  });

  test('a parent deleted since the draft was kept is dropped, in the heading and the create call', async () => {
    backend.issues = { i7: null };
    localStorage.setItem(
      `${draftPrefix('local', 'w1', 'm1')}old`,
      JSON.stringify(draft({ parent: { _id: 'i7', key: 'LAU-7' } })),
    );
    await show();
    await act(async () => button('Restore')!.click());
    expect(document.querySelector('[data-slot=dialog-title]')?.textContent).toBe('New issue');
    await createIt();
    expect(backend.create.mock.calls[0][0].parentId).toBeUndefined();
  });

  test('a create that fails keeps the draft', async () => {
    backend.create.mockRejectedValueOnce(new Error('Offline'));
    await show();
    await type(titleField(), 'Order the banners');
    await createIt();
    expect(backend.create).toHaveBeenCalledTimes(1);
    expect(kept()).toHaveLength(1);
    await reload();
    await show();
    expect(offer()?.textContent).toContain('Order the banners');
  });

  test('with Create more on, each issue made clears its draft and the next one keeps its own', async () => {
    await show();
    // The switch sits in its label. A click on its hidden checkbox is one toggle here; on the switch itself, the
    // label would pass the click on to the checkbox and toggle it back.
    const more = document.querySelector<HTMLElement>('[data-slot=switch]')!;
    const toggle = more.closest('label')?.querySelector<HTMLInputElement>('input[type=checkbox]') ?? more;
    await act(async () => toggle.click());
    expect(more.getAttribute('aria-checked')).toBe('true');
    await type(titleField(), 'First of many');
    expect(kept()).toHaveLength(1);
    await createIt();
    expect(backend.create).toHaveBeenCalledTimes(1);
    expect(kept()).toHaveLength(0);
    expect(titleField().value).toBe('');

    await type(titleField(), 'Second of many');
    expect(kept()).toHaveLength(1);
    expect(localStorage.getItem(kept()[0])).toContain('Second of many');
  });
});

describe('the store', () => {
  const prefix = draftPrefix('local', 'w1', 'm1');

  test('keys name the home, the workspace and the person; Local keeps the plain key', () => {
    expect(prefix).toBe('atlas.issueDraft.w1.m1.');
    expect(draftPrefix('h2', 'w1', 'm1')).toBe('krnl.home.h2:atlas.issueDraft.w1.m1.');
    expect(draftPrefix('local', 'w1', 'm2')).not.toBe(prefix);
  });

  test('newest first; blank, stale and unreadable entries are dropped; skipped ones are left alone', () => {
    const now = 10 * DRAFT_MAX_AGE;
    saveDraft(prefix, 'a', draft({ title: 'Older', savedAt: now - 2_000 }));
    saveDraft(prefix, 'b', draft({ title: 'Newer', savedAt: now - 1_000 }));
    saveDraft(prefix, 'mine', draft({ title: 'Mine', savedAt: now }));
    localStorage.setItem(`${prefix}stale`, JSON.stringify(draft({ savedAt: now - DRAFT_MAX_AGE - 1 })));
    localStorage.setItem(`${prefix}junk`, '{not json');
    localStorage.setItem(`${prefix}blank`, JSON.stringify(draft({ title: '  ', savedAt: now })));
    localStorage.setItem('atlas.issueDraft.w2.m1.x', JSON.stringify(draft({ savedAt: now })));

    expect(listDrafts(prefix, new Set(['mine']), now).map((d) => d.draft.title)).toEqual(['Newer', 'Older']);
    expect(localStorage.getItem(`${prefix}stale`)).toBeNull();
    expect(localStorage.getItem(`${prefix}junk`)).toBeNull();
    expect(localStorage.getItem(`${prefix}blank`)).toBeNull();
    expect(localStorage.getItem(`${prefix}mine`)).not.toBeNull();
    expect(localStorage.getItem('atlas.issueDraft.w2.m1.x')).not.toBeNull();
  });

  test('saving a draft with nothing in it forgets the entry', () => {
    saveDraft(prefix, 'a', draft());
    expect(localStorage.getItem(`${prefix}a`)).not.toBeNull();
    saveDraft(prefix, 'a', draft({ title: '', labels: ['carried over'] }));
    expect(localStorage.getItem(`${prefix}a`)).toBeNull();
  });

  test('a held entry is known to be open until its holder lets go', async () => {
    const { locks } = fakeLocks();
    const release = holdDraft(prefix, 'a', locks);
    await Promise.resolve();
    expect([...(await heldDrafts(prefix, locks))]).toEqual(['a']);
    // Another workspace's lock is not this one's.
    holdDraft(draftPrefix('local', 'w2', 'm1'), 'b', locks);
    expect([...(await heldDrafts(prefix, locks))]).toEqual(['a']);
    release();
    await vi.waitFor(async () => expect([...(await heldDrafts(prefix, locks))]).toEqual([]));
  });

  test('a save that storage refuses says so', () => {
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('Full', 'QuotaExceededError');
      },
      removeItem: () => {},
      key: () => null,
      length: 0,
    };
    expect(saveDraft(prefix, 'a', draft(), full)).toBe(false);
    expect(saveDraft(prefix, 'a', draft())).toBe(true);
  });

  test('without Web Locks nothing is held and every draft is offered', async () => {
    expect(await heldDrafts(prefix, null)).toEqual(new Set());
    expect(() => holdDraft(prefix, 'a', null)()).not.toThrow();
  });
});
