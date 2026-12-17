// @vitest-environment happy-dom
// On a phone an issue page's header showed Copy branch name and Assign agent as bare icons: a phone shows no Hint, so
// neither had a name, and why Assign agent was off was never said. There they are rows of the "⋯" with their names,
// and a refusal is a line above a greyed Assign agent. A computer keeps the icons and their Hints.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MenuSheet, type MenuItemSpec } from '../src/components/ui/context-menu';
import { phoneHeaderItems, runRefusal } from '../src/issues/phoneHeader';

const REFUSED = 'claude-code@rog runs only for its owner. Ask them to let you start runs on it.';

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
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const ids = (items: MenuItemSpec[]) => items.map((i) => ('id' in i ? i.id : 'group' in i ? `group:${i.group}` : '|'));

test('a refusal is said only once access is known and no agent may start', () => {
  expect(runRefusal(undefined)).toBeNull();
  expect(runRefusal([{ access: { allowed: true } }, { access: { allowed: false, reason: REFUSED } }])).toBeNull();
  expect(runRefusal([{ access: { allowed: false, reason: REFUSED } }])).toBe(REFUSED);
  expect(runRefusal([])).toBe('No agent can be started now');
});

test('the rows: Copy branch name for everyone, Assign agent for someone who may run agents', () => {
  const copyBranch = vi.fn();
  const onSelect = vi.fn();
  expect(ids(phoneHeaderItems({ copyBranch }))).toEqual(['copy-branch', '|']);
  const ready = phoneHeaderItems({ copyBranch, run: { onSelect, blocked: null } });
  expect(ids(ready)).toEqual(['copy-branch', 'assign-agent', '|']);
  const assign = ready.find((i) => 'id' in i && i.id === 'assign-agent') as Extract<MenuItemSpec, { id: string }>;
  expect(assign.disabled).toBe(false);
  assign.onSelect?.();
  expect(onSelect).toHaveBeenCalledTimes(1);
  // Refused: the reason is a line of its own, above Assign agent, which is greyed.
  const refused = phoneHeaderItems({ copyBranch, run: { onSelect, blocked: REFUSED } });
  expect(ids(refused)).toEqual(['copy-branch', `group:${REFUSED}`, 'assign-agent', '|']);
  expect((refused[2] as Extract<MenuItemSpec, { id: string }>).disabled).toBe(true);
});

test('in the phone sheet the refusal reads above a greyed Assign agent, and Copy branch name has its name', async () => {
  const copyBranch = vi.fn();
  const items: MenuItemSpec[] = [
    ...phoneHeaderItems({ copyBranch, run: { onSelect: vi.fn(), blocked: REFUSED } }),
    { id: 'copy-link', label: 'Copy link' },
  ];
  await act(async () => root.render(createElement(MenuSheet, { items, open: true, onOpenChange: () => {} })));
  const rows = [...document.querySelectorAll<HTMLButtonElement>('[data-slot=menu-sheet] [role=menuitem]')];
  expect(rows.map((r) => r.textContent?.trim())).toEqual(['Copy branch name', 'Assign agent', 'Copy link']);
  expect(rows[1].disabled).toBe(true);
  const sheet = document.querySelector('[data-slot=menu-sheet]')!.textContent!;
  expect(sheet.indexOf(REFUSED)).toBeGreaterThan(-1);
  expect(sheet.indexOf(REFUSED)).toBeLessThan(sheet.indexOf('Assign agent'));
  await act(async () => rows[0].click());
  expect(copyBranch).toHaveBeenCalledTimes(1);
});

test('the issue page shows the two icons on a computer only, and puts the rows in its "⋯" on a phone', () => {
  // The page itself needs the whole workspace to draw; its source says which way each goes.
  const page = readFileSync(join(process.cwd(), 'src/issues/IssueDetail.tsx'), 'utf8');
  expect(page).toMatch(/\{!mobile && \(\s*<Hint label=\{`Copy branch name: \$\{branch\}`\}>/);
  expect(page).toContain('{canRun && !mobile && <AssignAgentButton');
  expect(page).toMatch(/\.\.\.\(mobile\s*\?\s*phoneHeaderItems\(/);
});
