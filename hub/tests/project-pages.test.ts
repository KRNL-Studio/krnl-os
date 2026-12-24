// The pages of a project, which of them are its header tabs, and who is offered each one.
import { expect, test } from 'vitest';
import { navActive } from '../src/shell/navActive';
import { projectNav, projectPages, projectTools } from '../src/shell/projectPages';
import type { Perms } from '../shared/api';
const ALL_EDIT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
const NONE: Perms = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' };

const ROOT = '/w/w1/p/p1';
const labels = (perms: Perms) =>
  projectPages(ROOT, perms)
    .filter((p) => p.show)
    .map((p) => p.label);
const nav = (perms: Perms) => projectNav(ROOT, perms).map((p) => p.label);
const tools = (perms: Perms) => projectTools(ROOT, perms).map((p) => p.label);

test('after Now, the tabs are exactly Issues, Chat, Docs and Apps', () => {
  expect(nav(ALL_EDIT)).toEqual(['Issues', 'Chat', 'Docs', 'Apps']);
  // Now is the first page's own tab; set-up tools never are tabs.
  expect(nav(ALL_EDIT)).not.toContain('Now');
  for (const tool of ['Product docs', 'Releases', 'Dev mode', 'Changelog']) expect(nav(ALL_EDIT)).not.toContain(tool);
});

test('the set-up tools stay reachable for the command menu and settings', () => {
  expect(tools(ALL_EDIT)).toEqual(['Product docs', 'Releases', 'Dev mode', 'Changelog']);
  expect(projectPages(ROOT, ALL_EDIT).find((p) => p.key === 'devmode')?.to).toBe(`${ROOT}/devmode`);
});

test('Releases and Changelog no longer share an icon', () => {
  const pages = projectPages(ROOT, ALL_EDIT);
  const icon = (key: string) => pages.find((p) => p.key === key)?.icon;
  expect(icon('releases')).not.toBe(icon('changelog'));
});

test('everyone who can see the issues is offered Dev mode, whatever else they can see', () => {
  // The dev mode page lists the sites for anyone who can view issues (convex/devmode.ts, sites).
  expect(labels({ ...NONE, issues: 'view' })).toContain('Dev mode');
  // Releases also needs docs; Dev mode does not borrow that rule.
  expect(labels({ ...NONE, issues: 'view' })).not.toContain('Releases');
  expect(labels({ ...ALL_EDIT, issues: 'view', docs: 'none' })).toContain('Dev mode');
});

test('Product docs is offered to everyone who can see the knowledge, and to no one else', () => {
  expect(labels({ ...NONE, docs: 'view' })).toContain('Product docs');
  expect(labels({ ...ALL_EDIT, docs: 'none' })).not.toContain('Product docs');
});

test('a sub-link the person may not see is not listed', () => {
  expect(nav({ ...ALL_EDIT, chat: 'none', boards: 'none' })).toEqual(['Issues', 'Docs', 'Apps']);
  expect(labels(NONE)).toEqual(['Now']);
  expect(nav(NONE)).toEqual([]);
});

test('Docs stays lit on its folders, tables and canvases, Apps on an app, and no other link lights for them', () => {
  expect(navActive(`${ROOT}/f/folder1`, `${ROOT}/docs`)).toBe(true);
  expect(navActive(`${ROOT}/databases/db1`, `${ROOT}/docs`)).toBe(true);
  expect(navActive(`${ROOT}/boards/b1`, `${ROOT}/docs`)).toBe(true);
  expect(navActive(`${ROOT}/apps/a1`, `${ROOT}/docs`)).toBe(false);
  expect(navActive(`${ROOT}/apps/a1`, `${ROOT}/apps`)).toBe(true);
  expect(navActive(`${ROOT}/docs/d1`, `${ROOT}/docs`)).toBe(true);
  expect(navActive('/w/w1/databases/db1', '/w/w1/docs')).toBe(true);
  expect(navActive(`${ROOT}/f/folder1`, '/w/w1/docs')).toBe(false);
  expect(navActive(`${ROOT}/f/folder1`, `${ROOT}/issues`)).toBe(false);
  expect(navActive(`${ROOT}/issues-archive`, `${ROOT}/issues`)).toBe(false);
});

test('Docs holds canvases too, so someone who may only see those is offered it, and Apps go with the docs', () => {
  expect(nav({ ...NONE, boards: 'view' })).toEqual(['Docs']);
  expect(nav({ ...NONE, docs: 'view' })).toEqual(['Docs', 'Apps']);
});

test('the local app is offered neither Product docs nor Releases, anywhere (owner decision D4: hide)', () => {
  const local = projectPages(ROOT, ALL_EDIT, true);
  expect(local.find((p) => p.key === 'product-docs')?.show).toBe(false);
  expect(local.find((p) => p.key === 'releases')?.show).toBe(false);
  expect(projectTools(ROOT, ALL_EDIT, true).map((p) => p.label)).toEqual(['Dev mode', 'Changelog']);
  // Hosted is as it was, and the tabs are the same in both.
  expect(projectTools(ROOT, ALL_EDIT, false).map((p) => p.label)).toEqual(['Product docs', 'Releases', 'Dev mode', 'Changelog']);
  expect(projectNav(ROOT, ALL_EDIT)).toEqual(local.filter((p) => p.place === 'nav' && p.show));
});
