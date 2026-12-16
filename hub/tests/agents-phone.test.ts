// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { getFunctionName } from 'convex/server';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';

// The fixture's clock, pinned, so the row's "5m" never depends on when the test runs.
const NOW = Date.UTC(2026, 11, 16, 9, 0);

const question = (id: string, preview: string, older = false) => ({
  n: { _id: id, _creationTime: NOW - 5 * 60_000, kind: 'question', title: 'Scout mentioned you in Launch', preview },
  actor: { name: 'Scout', kind: 'agent' },
  projectId: 'p1',
  source: { key: `agent:a1:${id}`, kind: 'agent', name: 'Scout' },
  older,
});
const WAITING = [question('n1', '@Verify Owner Which venue do you want for the launch party?')];

// A phone, one agent, and one question it put to the viewer in the Launch project.
const viewer = vi.hoisted(() => ({ role: 'owner', agents: 'edit' }));
const answers: Record<string, unknown> = {
  'members:list': [
    { member: { _id: 'me', name: 'Verify Owner', kind: 'human' } },
    { member: { _id: 'a1', name: 'Scout', kind: 'agent', agent: {} } },
  ],
  'runs:list': [],
  'runLimits:releaseHolds': { runs: [], cursor: null },
  'inbox:list': WAITING,
};
vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: (ref: unknown, args: unknown) => (args === 'skip' ? undefined : (answers[getFunctionName(ref as never)] ?? [])),
  usePaginatedQuery: () => ({ results: [], status: 'Exhausted', loadMore: vi.fn() }),
  useConvex: () => ({ refresh: vi.fn() }),
}));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => true }));
vi.mock('../src/shell/workspace', async (real) => ({
  ...(await real<typeof import('../src/shell/workspace')>()),
  useWorkspace: () => ({
    workspace: { _id: 'w' },
    projects: [{ project: { _id: 'p1', name: 'Launch' } }],
    me: { _id: 'me', role: viewer.role },
    perms: { agents: viewer.agents },
  }),
}));

const { AgentsPage } = await import('../src/agents/AgentsPage');
const { McpConnectionsPage } = await import('../src/agents/ConnectMcp');

let root: ReturnType<typeof createRoot> | undefined;
beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterAll(() => vi.useRealTimers());
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  viewer.role = 'owner';
  viewer.agents = 'edit';
  answers['inbox:list'] = WAITING;
});

function page() {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root!.render(createElement(MemoryRouter, null, createElement(AgentsPage))));
  return host;
}

test('on a phone the header is one named icon and a "⋯", not four bare icons', () => {
  // A phone shows no Hints, so History, Connect a device, New agent and Start a run were four icons to guess at.
  const host = page();
  const header = host.querySelector('[data-header-actions]')!;
  const controls = [...header.querySelectorAll('button, a')];
  expect(controls.map((c) => c.getAttribute('aria-label'))).toEqual(['New agent', 'More actions']);
  for (const c of controls) expect(c.getAttribute('aria-label')).toBeTruthy();
});

test('without edit or admin access the phone header offers History alone', () => {
  viewer.role = 'member';
  viewer.agents = 'view';
  const header = page().querySelector('[data-header-actions]')!;
  expect(header.querySelector('button')).toBeNull();
  expect(header.querySelector('a')?.textContent).toBe('History');
});

test('a view-only admin can still open the phone menu to connect a device', () => {
  viewer.role = 'admin';
  viewer.agents = 'view';
  const header = page().querySelector('[data-header-actions]')!;
  expect([...header.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))).toEqual(['More actions']);
});

test('a waiting question leads with what was asked, with who asked and where on the second line', () => {
  const host = page();
  const list = host.querySelector('[aria-label="Waiting on you"]')!;
  const row = list.querySelector('[data-slot="list-row"]')!;
  expect(row.querySelector('[data-slot="row-title"]')?.textContent).toBe('Which venue do you want for the launch party?Scout · Launch');
  expect(row.textContent).not.toContain('mentioned you');
  expect(row.textContent).not.toContain('@Verify Owner');
  expect(row.hasAttribute('data-waiting')).toBe(true);
  expect(row.querySelector('[data-slot="row-trailing"]')?.textContent).toBe('5m');
  // Nothing older, so no line about it.
  expect(host.querySelector('[data-slot="older-questions"]')).toBeNull();
});

test('questions that moved to Older are named at the foot of "Waiting on you", with the way to them', () => {
  // They left Agents without a word: a question that had gone quiet for a week was simply gone from the page.
  answers['inbox:list'] = [...WAITING, question('n2', 'Is the photographer approved?', true), question('n3', 'Slides by Friday?', true)];
  const host = page();
  const section = host.querySelector('[aria-label="Waiting on you"][data-slot="page-section"]')!;
  expect(section.querySelectorAll('[data-slot="list-row"]')).toHaveLength(1);
  // Older questions are not counted as waiting: the section's count stays the one that waits.
  expect(section.querySelector('h2')?.nextElementSibling?.textContent).toBe('1');
  const line = section.querySelector<HTMLAnchorElement>('[data-slot="older-questions"]');
  expect(line?.textContent).toBe('2 older questions in Inbox');
  expect(line?.getAttribute('href')).toBe('/w/w/inbox?older');
  // The list hangs 12 px into the gutter. Only the avatar and gap precede the text (24 + 12).
  expect(line?.classList.contains('ml-8')).toBe(true);
  expect(line?.classList.contains('px-1')).toBe(true);
  // It ends the section, after the questions.
  expect(section.lastElementChild).toBe(line);
});

test('with only older questions the section keeps its heading and the one line, singular', () => {
  answers['inbox:list'] = [question('n2', 'Is the photographer approved?', true)];
  const host = page();
  const section = host.querySelector('[aria-label="Waiting on you"][data-slot="page-section"]')!;
  expect(section).not.toBeNull();
  expect(section.querySelector('[data-slot="list-row"]')).toBeNull();
  // No count of nothing beside the heading.
  expect(section.querySelector('h2')?.parentElement?.textContent).toBe('Waiting on you');
  expect(section.querySelector('[data-slot="older-questions"]')?.textContent).toBe('1 older question in Inbox');
});

test('the last question still has a way back when there are no agents or runs', () => {
  const members = answers['members:list'];
  answers['members:list'] = [{ member: { _id: 'me', name: 'Verify Owner', kind: 'human' } }];
  answers['inbox:list'] = [question('n2', 'Is the photographer approved?', true)];
  try {
    const host = page();
    expect(host.querySelector('[data-slot="older-questions"]')?.getAttribute('href')).toBe('/w/w/inbox?older');
    expect(host.textContent).not.toContain('No devices connected');
  } finally {
    answers['members:list'] = members;
  }
});

test('on a phone Connections names its controls: Connect a client, and Copy server URL in the "⋯"', () => {
  // The copy button and the plug were two bare icons beside the title.
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() =>
    root!.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/w/w/connections'] },
        createElement(Routes, null, createElement(Route, { path: '/w/:workspaceId/connections', element: createElement(McpConnectionsPage) })),
      ),
    ),
  );
  const header = host.querySelector('[data-header-actions]')!;
  expect([...header.querySelectorAll('button, a')].map((c) => c.getAttribute('aria-label'))).toEqual(['Connect a client', 'More actions']);
});

test("a waiting question's words are found by their own slot, and its row keeps no room for a menu it never has", () => {
  const host = page();
  const row = host.querySelector('[aria-label="Waiting on you"] [data-slot="list-row"]')!;
  expect(row.querySelector('[data-slot="row-title-text"]')?.textContent).toBe('Which venue do you want for the launch party?');
  expect(row.querySelector('[data-slot="row-menu"]')).toBeNull();
  const css = readFileSync(join(__dirname, '../src/agents/agents.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // The two-line rule names the slot, not the spans that happen to hold the title today.
  expect(css).toContain("[data-waiting] [data-slot='row-title-text'] {");
  expect(css).not.toMatch(/row-title'\]\s*>\s*span/);
  // On a phone the spacer that stands in for a "⋯" is left off a waiting row: 44 px of nothing after its time.
  const phone = css.slice(css.indexOf('@media (max-width: 767px)'));
  const rule = /\.agents-page \[data-slot='list-row'\]\[data-waiting\] > div::after \{([^}]*)\}/.exec(phone);
  expect(rule?.[1].trim()).toBe('content: none;');
});
