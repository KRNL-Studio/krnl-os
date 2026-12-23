// @vitest-environment happy-dom
// The Share window (src/share/Share.tsx): one project, a name or an address, what they can do, and who is in. It shows only what the
// server's answer allows, on a server of one's own and on KRNL Cloud, and says what a person loses before it goes.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

const client = vi.hoisted(() => ({ fetch: vi.fn() }));
const answers = vi.hoisted(() => new Map<string, unknown>());
const calls = vi.hoisted(() => ({ made: [] as [string, unknown][], answer: undefined as unknown }));
const nameOf = (ref: unknown) => getFunctionName(ref as FunctionReference<'query'>);
vi.mock('../src/backend/react', () => ({
  useConvex: () => client,
  useQuery: (ref: unknown, args: unknown) => (args === 'skip' ? undefined : answers.get(nameOf(ref))),
  useMutation: (ref: unknown) => async (args: unknown) => {
    calls.made.push([nameOf(ref), args]);
    if (calls.answer instanceof Error) throw calls.answer;
    return calls.answer;
  },
}));
// The print paints on a canvas, which this browser does not draw.
vi.mock('../src/world/stills', () => ({ usePoster: () => undefined }));

const { Share } = await import('../src/share/Share');

const LEVELS = ['view', 'comment', 'edit'];
const ada = { memberId: 'ada', name: 'Ada', role: 'owner', via: 'admin', level: 'edit', you: true, canChange: false };
const gus = { memberId: 'gus', name: 'Gus', role: 'guest', via: 'project', level: 'edit', agents: 'view', canChange: true };
const sharing = (more: object = {}) => ({
  projectId: 'p1',
  name: 'Harbour',
  canShare: true,
  people: [ada, gus],
  levels: LEVELS,
  canStartAgents: false,
  canLink: true,
  invite: 'link',
  invitations: [],
  link: null,
  guests: null,
  ...more,
});

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  client.fetch.mockReset();
  answers.clear();
  calls.made = [];
  calls.answer = undefined;
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function open(answer: object, w: { role?: string; cloudPlan?: 'solo' | 'team' } = {}) {
  answers.set('sharing:project', answer);
  answers.set('members:list', [
    { member: { _id: 'ada', name: 'Ada', kind: 'human' }, email: 'ada@example.test' },
    { member: { _id: 'bea', name: 'Bea Lund', kind: 'human' }, email: 'bea@example.test' },
  ]);
  const value = {
    workspace: { _id: 'w1', name: 'Northwind' },
    me: { _id: 'ada', role: w.role ?? 'owner' },
    cloudPlan: w.cloudPlan,
    projects: [],
  } as unknown as WorkspaceData;
  const project = { _id: 'p1', name: 'Harbour', color: '#888888' } as never;
  await act(async () =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(WorkspaceContext, { value }, createElement(Share, { project, onClose: () => {} })),
      ),
    ),
  );
}
const text = () => document.body.textContent ?? '';
const field = () => document.querySelector<HTMLInputElement>('[aria-label="Name or email"]')!;
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name);
const click = (name: string) => act(async () => button(name)!.click());
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('letting someone in', () => {
  test('an address nobody here has gets a link to send, at View unless told otherwise', async () => {
    await open(sharing());
    expect(text()).toContain('Share Harbour');
    await type('cy@example.test');
    calls.answer = {
      status: 'invited',
      email: 'cy@example.test',
      level: 'view',
      path: '/join/ABCD1234',
      expiresAt: Date.UTC(2026, 11, 30),
    };
    await click('Invite');
    expect(calls.made).toEqual([['sharing:share', { projectId: 'p1', email: 'cy@example.test', level: 'view' }]]);
    expect(document.querySelector('#share-said')?.textContent).toContain('Send cy@example.test this link. It works once');
    expect(field().value).toBe('');
  });

  test('a few letters find someone in the workspace, who is let in at once', async () => {
    await open(sharing());
    await type('lun');
    calls.answer = { status: 'shared', memberId: 'bea', level: 'view' };
    await act(async () => document.querySelector<HTMLElement>('[aria-label="People here"] button')!.click());
    expect(calls.made).toEqual([['sharing:share', { projectId: 'p1', email: 'bea@example.test', level: 'view' }]]);
    expect(text()).toContain('Bea Lund is in.');
  });

  test('a name that means nobody asks for an address, and sends nothing', async () => {
    await open(sharing());
    await type('Zed');
    await click('Invite');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Type their email address');
    expect(calls.made).toEqual([]);
  });

  test('someone who may not share sees who is in and why, and no field', async () => {
    await open(sharing({ canShare: false, reason: 'Only an admin can share projects here', canLink: false }), {
      role: 'member',
    });
    expect(text()).toContain('Only an admin can share projects here.');
    expect(text()).toContain('Gus');
    expect(field()).toBeNull();
    expect(text()).not.toContain('Anyone with the link');
  });
});

describe('who is in', () => {
  test('nothing is lowered or stopped before the window has said what goes', async () => {
    await open(sharing());
    await click('Gus: Can edit');
    const item = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((i) => i.textContent?.trim() === name)!;
    await act(async () => item('Can view').click());
    expect(calls.made).toEqual([]);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('not post, comment or change anything');
    await click('Change');
    expect(calls.made).toEqual([
      ['sharing:setLevel', { projectId: 'p1', memberId: 'gus', level: 'view', startAgents: undefined }],
    ]);
  });

  test('your own row, and an owner’s, have no menu', async () => {
    await open(sharing());
    expect(button('Ada: Owner')).toBeUndefined();
    expect(text()).toContain('Owner');
  });
});

describe('on KRNL Cloud', () => {
  const cloud = (more: object = {}) =>
    Response.json({ levels: LEVELS, invitations: [], guests: { limit: 5, used: 1, left: 4 }, ...more });
  const byCloud = sharing({ invite: 'cloud', canLink: false });

  test('KRNL Cloud sends the invitation, and the window says how many guest places are left', async () => {
    client.fetch.mockResolvedValue(cloud());
    await open(byCloud, { cloudPlan: 'solo' });
    expect(client.fetch).toHaveBeenCalledWith('/api/cloud/people?project=p1');
    expect(text()).toContain('4 of 5 guest places left.');
    expect(text()).not.toContain('Anyone with the link');
    await type('cy@example.test');
    calls.answer = { status: 'cloud' };
    client.fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValue(cloud());
    await click('Invite');
    const post = client.fetch.mock.calls.find(([, init]) => init)!;
    expect(JSON.parse(post[1].body)).toEqual({
      action: 'invite',
      role: 'guest',
      email: 'cy@example.test',
      projects: ['p1'],
      level: 'view',
    });
    expect(text()).toContain('We sent cy@example.test an invitation.');
  });

  test('an open invitation that was changed says so, as no second email goes out', async () => {
    client.fetch.mockResolvedValue(cloud());
    await open(byCloud, { cloudPlan: 'team' });
    await type('cy@example.test');
    calls.answer = { status: 'cloud' };
    client.fetch.mockResolvedValueOnce(Response.json({ mailed: false })).mockResolvedValue(cloud());
    await click('Invite');
    expect(text()).toContain('The invitation cy@example.test already has now says can view.');
  });

  test('a workspace that needs an update, and a KRNL Cloud that does not answer, say so in place of the field', async () => {
    client.fetch.mockResolvedValue(cloud({ levels: [] }));
    await open(byCloud, { cloudPlan: 'solo' });
    expect(text()).toContain('needs an update before it can have guests');
    expect(field()).toBeNull();
    await act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    client.fetch.mockRejectedValue(new Error('offline'));
    await open(byCloud, { cloudPlan: 'solo' });
    expect(text()).toContain('KRNL Cloud did not answer');
    expect(button('Ask again')).toBeDefined();
    expect(field()).toBeNull();
    const pending = Promise.withResolvers<Response>();
    client.fetch.mockReturnValueOnce(pending.promise);
    await click('Ask again');
    expect(button('Checking…')?.disabled).toBe(true);
    await act(async () => pending.resolve(cloud()));
    expect(field()).not.toBeNull();
  });
});
