// The pages in a project's own navigation (the sidebar), and who is offered each one.
import { expect, test } from 'vitest';
import { projectPages } from '../src/shell/projectPages';
import { ALL_EDIT, NONE, type Perms } from '../convex/lib/access';

const ROOT = '/w/w1/p/p1';
const labels = (perms: Perms) =>
  projectPages(ROOT, perms)
    .filter((p) => p.show)
    .map((p) => p.label);

test('Dev mode is in the project navigation, right under Releases', () => {
  expect(labels(ALL_EDIT)).toEqual([
    'Overview',
    'Chat',
    'Issues',
    'Product docs',
    'Releases',
    'Dev mode',
    'Changelog',
    'Knowledge',
    'Boards',
  ]);
  expect(projectPages(ROOT, ALL_EDIT).find((p) => p.key === 'devmode')?.to).toBe(`${ROOT}/devmode`);
});

test('everyone who can see the issues is offered Dev mode, whatever else they can see', () => {
  // The dev mode page lists the sites for anyone who can view issues (convex/devmode.ts, sites).
  expect(labels({ ...NONE, issues: 'view' })).toContain('Dev mode');
  // Releases also needs docs; Dev mode does not borrow that rule.
  expect(labels({ ...NONE, issues: 'view' })).not.toContain('Releases');
  expect(labels({ ...ALL_EDIT, issues: 'view', docs: 'none' })).toContain('Dev mode');
});

test('Product docs is offered to everyone who can see the knowledge, and to no one else', () => {
  // whatsTrue.status needs docs view, whatever else the person can see.
  expect(labels({ ...NONE, docs: 'view' })).toContain('Product docs');
  expect(labels({ ...ALL_EDIT, docs: 'none' })).not.toContain('Product docs');
  expect(projectPages(ROOT, ALL_EDIT).find((p) => p.key === 'product-docs')?.to).toBe(`${ROOT}/product-docs`);
});

test('without issues there is no Dev mode entry', () => {
  expect(labels({ ...ALL_EDIT, issues: 'none' })).not.toContain('Dev mode');
  expect(labels(NONE)).toEqual(['Overview']);
});
