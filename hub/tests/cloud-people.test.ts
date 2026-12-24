// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { remotePath } from '../src/homes/transport';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import { CloudPeople } from '../src/pages/CloudPeople';
import { InvitePeople } from '../src/pages/InvitePeople';

const client = vi.hoisted(() => ({ fetch: vi.fn() }));
const mutate = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useConvex: () => client,
  useMutation: () => mutate,
  useQuery: () => undefined,
}));
vi.mock('sonner', () => ({ toast }));
vi.mock('../src/lib/confirm', () => ({ confirmAction: async () => true }));

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.append(host);
  root = createRoot(host);
  client.fetch.mockReset();
  mutate.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const projects = [
  { project: { _id: 'launch', name: 'Launch', key: 'LAU' } },
  { project: { _id: 'old', name: 'Archived', status: 'archived' } },
];
const LEVELS = ['view', 'comment', 'edit'];
/** What the control plane answers a workspace whose core takes every level. */
const roster = (more: object = {}) =>
  Response.json({
    owner: true,
    used: 1,
    seats: 2,
    people: [],
    levels: LEVELS,
    guests: { limit: 50, used: 3, left: 47 },
    ...more,
  });
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const click = async (label: string) => act(async () => button(label).click());
const check = async (n = 0) =>
  act(async () => document.querySelectorAll<HTMLElement>('input[type="checkbox"]')[n].click());
const type = async (field: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const sent = () => client.fetch.mock.calls.filter(([, init]) => init).map(([, init]) => JSON.parse(init.body));

function peopleView(humans: ComponentProps<typeof CloudPeople>['humans'], cloudPlan: 'solo' | 'team' = 'team') {
  return createElement(
    WorkspaceContext,
    { value: { projects, cloudPlan } as unknown as WorkspaceData },
    createElement(CloudPeople, { humans }),
  );
}

test('Retry people reports a second failure and recovers when Cloud answers', async () => {
  client.fetch.mockRejectedValue(new Error('unavailable'));
  await act(async () => root.render(peopleView([])));
  expect(toast.error).not.toHaveBeenCalled();
  await click('Retry people');
  expect(toast.error).toHaveBeenCalledWith('KRNL Cloud still has not answered. Try again later.');
  client.fetch.mockResolvedValueOnce(roster());
  await click('Retry people');
  expect(button('Retry people')).toBeUndefined();
});

async function dialog(plan: 'solo' | 'team', answer: object = {}) {
  client.fetch.mockResolvedValueOnce(roster(answer));
  const w = { cloudPlan: plan, workspace: { _id: 'w', name: 'Team' }, projects } as unknown as WorkspaceData;
  await act(async () =>
    root.render(
      createElement(
        WorkspaceContext,
        { value: w },
        createElement(InvitePeople, { onClose: () => {} }),
      ),
    ),
  );
}

test('Team invites reserve a seat or offer a guest at a level, View unless changed, and show a refusal', async () => {
  await dialog('team');
  expect(document.body.textContent).toContain('paid seat');
  expect(document.body.textContent).not.toContain('Create invite code');
  await type(document.querySelector<HTMLInputElement>('#team-email')!, 'guest@example.test');
  client.fetch.mockResolvedValueOnce(Response.json({ error: 'No seats left' }, { status: 403 }));
  await click('Send invitation');
  expect(document.body.textContent).toContain('No seats left');
  await click('Guest');
  expect(document.body.textContent).toContain('3 of 50 guest places');
  expect(document.body.textContent).not.toMatch(/read-only/i);
  await click('Send invitation');
  expect(sent()).toHaveLength(1);
  expect(document.body.textContent).not.toContain('Archived');
  await check();
  client.fetch.mockResolvedValueOnce(Response.json({ error: 'Not now' }, { status: 403 }));
  await click('Send invitation');
  await click('Edit');
  client.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await click('Send invitation');
  const invite = { action: 'invite', email: 'guest@example.test' };
  expect(sent()).toEqual([
    { ...invite, role: 'member' },
    { ...invite, role: 'guest', projects: ['launch'] },
    { ...invite, role: 'guest', projects: ['launch'], level: 'edit' },
  ]);
  expect(toast.success).toHaveBeenLastCalledWith('Invitation sent');
});

test('Solo invites guests and no members', async () => {
  await dialog('solo', { guests: { limit: 5, used: 1, left: 4 } });
  expect(document.body.textContent).toContain('1 of 5 guest places');
  expect(document.body.textContent).not.toContain('paid seat');
  expect(button('Member')).toBeUndefined();
  await type(document.querySelector<HTMLInputElement>('#team-email')!, 'guest@example.test');
  await check();
  // They had an open invitation, so the project is added to it and no second email goes out.
  client.fetch.mockResolvedValueOnce(Response.json({ mailed: false }));
  await click('Send invitation');
  expect(sent()).toEqual([
    { action: 'invite', email: 'guest@example.test', role: 'guest', projects: ['launch'] },
  ]);
  expect(toast.success).toHaveBeenLastCalledWith('Invitation updated. The email they have still works.');
  await click('An agent');
  expect(document.body.textContent).toContain('Create agent invite');
});

test('A workspace from before levels offers only what it can do', async () => {
  await dialog('solo', { levels: [] });
  expect(document.body.textContent).toContain('needs an update before it can have guests');
  expect(document.querySelector('#team-email')).toBeNull();
  await act(() => root.unmount());
  root = createRoot(host);
  await dialog('team', { levels: ['view'], guests: undefined });
  await click('Guest');
  expect(document.querySelector('[aria-label="Access"]')).toBeNull();
});

test('A guest’s projects are changed in the workspace, each with its level, and a mixed set stays as it is', async () => {
  const same = (level: string) => ({ chat: level, issues: level, docs: level, boards: level, agents: 'view' });
  const humans = [
    {
      grants: [{ projectId: 'launch', perms: same('comment') }],
      member: { _id: 'gus', name: 'Gus', role: 'guest' },
    },
  ] as unknown as ComponentProps<typeof CloudPeople>['humans'];
  const gus = { id: 'p1', member: 'gus', role: 'guest', email: 'gus@example.test', state: 'active', projects: [] };
  const open = { ...gus, id: 'p2', member: null, email: 'new@example.test', state: 'pending', projects: ['launch'] };
  const people = [gus, { ...open, levels: { launch: 'edit' } }];
  const render = async (levels: string[]) => {
    client.fetch.mockResolvedValueOnce(roster({ people, levels }));
    await act(async () => root.render(peopleView(humans, 'solo')));
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Projects for gus@example.test"]')!.click());
  };
  await render(LEVELS);
  expect(host.textContent).toContain('Launch (Comment)');
  expect(host.textContent).toContain('Launch (Edit)');
  expect(host.textContent).not.toContain('seats');
  expect(host.querySelector('[aria-label="Role of gus@example.test"]')).toBeNull();
  expect(document.querySelector('[aria-label="Access to Launch"]')!.textContent).toBe('Comment');
  await click('Save projects');
  expect(mutate).toHaveBeenLastCalledWith({ memberId: 'gus', projects: [{ projectId: 'launch', level: 'comment' }] });
  expect(sent()).toEqual([]);
  // A mixed set is sent without a level, which keeps it.
  humans[0].grants[0].perms.chat = 'edit';
  await act(() => root.unmount());
  root = createRoot(host);
  await render(LEVELS);
  expect(document.querySelector('[aria-label="Access to Launch"]')!.textContent).toBe('Custom');
  await click('Save projects');
  expect(mutate).toHaveBeenLastCalledWith({ memberId: 'gus', projects: [{ projectId: 'launch', level: undefined }] });
  // An older workspace has KRNL Cloud set them, at View.
  await act(() => root.unmount());
  root = createRoot(host);
  await render(['view']);
  expect(document.querySelector('[aria-label="Access to Launch"]')).toBeNull();
  client.fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(roster());
  await click('Save projects');
  expect(sent()).toEqual([{ action: 'role', id: 'p1', role: 'guest', projects: ['launch'] }]);
});

test('People shows reserved seats, protects the owner and revokes a pending invitation', async () => {
  const pending = { id: 'a', state: 'pending', email: 'someone@example.test', role: 'member' };
  client.fetch.mockResolvedValueOnce(Response.json({ owner: true, used: 2, seats: 2, people: [pending] }));
  await act(async () => root.render(peopleView([])));
  const labels = [...host.querySelectorAll('span.text-sm')].map((span) => span.textContent);
  expect(labels).toEqual(expect.arrayContaining(['Owner', 'member']));
  expect(host.textContent).toContain('2 of 2');
  expect(host.textContent).toContain('Pending');
  expect(host.textContent).not.toContain('Remove');
  client.fetch
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ owner: true, used: 1, seats: 2, people: [] }));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Revoke someone@example.test"]')!.click());
  expect(JSON.parse(client.fetch.mock.calls[1][1].body)).toEqual({ action: 'remove', id: 'a' });
  expect(host.textContent).not.toContain('Pending');
  for (const method of ['GET', 'POST']) expect(remotePath('/api/cloud/people', method)).toBe('/api/cloud/people');
  expect(() => remotePath('/api/cloud/people', 'PUT')).toThrow();
});

test('Only the owner can invite a former guest back onto the original record', async () => {
  const humans = [
    {
      grants: [{ projectId: 'launch', perms: { issues: 'view', docs: 'view', boards: 'view', chat: 'view' } }],
      member: { _id: 'former', name: 'Former guest', role: 'guest' },
      email: 'former@example.test',
    },
  ] as unknown as ComponentProps<typeof CloudPeople>['humans'];
  client.fetch.mockResolvedValueOnce(roster({ owner: false }));
  await act(async () => root.render(peopleView(humans)));
  expect(host.textContent).toContain('Without Cloud access');
  expect(host.textContent).toContain('former@example.test · Launch');
  expect(host.textContent).not.toContain('Invite back');
  client.fetch.mockResolvedValueOnce(roster());
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  client.fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(roster());
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Invite back')!;
  await act(async () => button.click());
  expect(JSON.parse(client.fetch.mock.calls[2][1].body)).toEqual({
    action: 'invite',
    member: 'former',
    email: 'former@example.test',
    role: 'guest',
    projects: ['launch'],
  });
});

test('Invite back asks for the access a former guest had, where the workspace takes levels', async () => {
  const at = (level: string) => ({ issues: level, docs: level, boards: level, chat: level, agents: 'view' });
  const inviteBack = async (perms: object, levels?: string[]) => {
    client.fetch.mockReset();
    const humans = [
      {
        grants: [{ projectId: 'launch', perms }],
        member: { _id: 'former', name: 'Rae', role: 'guest' },
        email: 'rae@example.test',
      },
    ] as unknown as ComponentProps<typeof CloudPeople>['humans'];
    client.fetch.mockImplementation(async (_: string, init?: RequestInit) =>
      init ? new Response(null, { status: 204 }) : roster({ levels }),
    );
    await act(async () => root.render(peopleView(humans)));
    await act(async () => window.dispatchEvent(new Event('focus')));
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Invite back')!.click());
    return JSON.parse(client.fetch.mock.calls.find(([, init]) => init)![1].body).level;
  };
  expect(await inviteBack(at('edit'), LEVELS)).toBe('edit');
  expect(await inviteBack(at('comment'), LEVELS)).toBe('comment');
  expect(await inviteBack({ ...at('view'), chat: 'edit' }, LEVELS)).toBe('edit');
  expect(await inviteBack(at('view'), LEVELS)).toBeUndefined();
  // An older workspace refuses anything but View.
  expect(await inviteBack(at('edit'))).toBeUndefined();
});

test('An owner can supply a missing address when inviting a former member back', async () => {
  const humans = [{ member: { _id: 'old', name: 'Rae', role: 'member' } }] as unknown as ComponentProps<
    typeof CloudPeople
  >['humans'];
  client.fetch.mockResolvedValueOnce(roster());
  await act(async () => root.render(peopleView(humans)));
  const input = host.querySelector<HTMLInputElement>('[aria-label="Email address for Rae"]')!;
  const send = host.querySelector<HTMLButtonElement>('button')!;
  expect(send.disabled).toBe(true);
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'rae@example.test');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  client.fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(roster());
  await act(async () => send.click());
  expect(JSON.parse(client.fetch.mock.calls[1][1].body)).toEqual({
    action: 'invite',
    member: 'old',
    email: 'rae@example.test',
    role: 'member',
  });
});

test('A live change of role or person refreshes People and the seat count without a focus event', async () => {
  const render = async (id: string, role: 'member' | 'guest', used: number) => {
    const people = [{ id, email: `${id}@example.test`, member: id, state: 'active', me: false, role }];
    const humans = [{ member: { _id: id, role, name: id } }] as unknown as ComponentProps<typeof CloudPeople>['humans'];
    client.fetch.mockImplementation(async () => Response.json({ owner: true, seats: 2, used, people }));
    await act(async () => root.render(peopleView(humans)));
  };
  const roleOf = (id: string) => host.querySelector(`[aria-label="Role of ${id}@example.test"]`)?.textContent;
  await render('sam', 'member', 2);
  expect(roleOf('sam')).toBe('Member');
  expect(host.textContent).toContain('2 of 2');
  await render('sam', 'guest', 1);
  expect(roleOf('sam')).toBe('Guest');
  expect(host.textContent).toContain('1 of 2');
  await render('rae', 'guest', 1);
  expect(roleOf('rae')).toBe('Guest');
  expect(roleOf('sam')).toBeUndefined();
  await render('rae', 'guest', 1);
  expect(client.fetch).toHaveBeenCalledTimes(3);
});

test('Invite back requires a choice when only an archived grant remains', async () => {
  const humans = [
    {
      grants: [{ projectId: 'old', perms: { chat: 'view' } }],
      member: { _id: 'former', name: 'Rae', role: 'guest' },
      email: 'rae@example.test',
    },
  ] as unknown as ComponentProps<typeof CloudPeople>['humans'];
  client.fetch.mockResolvedValueOnce(roster());
  await act(async () => root.render(peopleView(humans)));
  await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
  const send = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Send invitation')!;
  expect(send.disabled).toBe(true);
  expect(client.fetch).toHaveBeenCalledTimes(1);
  await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  client.fetch.mockResolvedValueOnce(new Response(null, { status: 204 })).mockResolvedValueOnce(roster());
  await act(async () => send.click());
  expect(JSON.parse(client.fetch.mock.calls[1][1].body)).toEqual({
    action: 'invite',
    member: 'former',
    email: 'rae@example.test',
    role: 'guest',
    projects: ['launch'],
  });
});
