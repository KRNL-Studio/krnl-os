import { expect, test } from 'vitest';
import { BRANCH_MAX, branchName } from '../shared/branchName';
import { issueKeys } from '../convex/lib/github';

test('the key in lower case, then a few words of the title', () => {
  expect(branchName('KOB-22', 'Agents name the issue key in branches and PRs')).toBe('kob-22-agents-name-issue-key');
  expect(branchName('RES-7', 'Fix login redirect')).toBe('res-7-fix-login-redirect');
  expect(branchName('kob-22', 'Already lower')).toBe('kob-22-already-lower');
  expect(branchName('R2D2-105', 'Add a thing')).toBe('r2d2-105-add-thing');
});

test('accents are dropped to their letters and other scripts leave only the key', () => {
  expect(branchName('KOB-22', 'Café résumé export')).toBe('kob-22-cafe-resume-export');
  expect(branchName('KOB-22', 'Ünïcödé ﬁx')).toBe('kob-22-unicode-fix');
  expect(branchName('KOB-22', 'Søren and Straße')).toBe('kob-22-soren-strasse');
  expect(branchName('KOB-22', '日本語のタイトル')).toBe('kob-22');
  expect(branchName('KOB-22', 'Fix 日本語 bug 🐛')).toBe('kob-22-fix-bug');
  expect(branchName('KOB-22', 'Привет мир')).toBe('kob-22');
});

test('a title of only symbols, nothing, or small words still gives a branch that links', () => {
  expect(branchName('KOB-22', '!!! ??? --- ***')).toBe('kob-22');
  expect(branchName('KOB-22', '')).toBe('kob-22');
  expect(branchName('KOB-22', '   ')).toBe('kob-22');
  expect(branchName('KOB-22', '🐛🔥')).toBe('kob-22');
  expect(branchName('KOB-22', 'The')).toBe('kob-22-the');
  expect(branchName('KOB-22', 'To do')).toBe('kob-22-do');
});

test('a long title is cut at four words, and a long word is cut to fit', () => {
  const long = Array.from({ length: 60 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}`).join(' ');
  expect(branchName('KOB-22', long)).toBe('kob-22-worda-wordb-wordc-wordd');
  const big = 'x'.repeat(120);
  const cut = branchName('KOB-22', big);
  expect(cut).toHaveLength(BRANCH_MAX);
  expect(cut).toBe(`kob-22-${'x'.repeat(BRANCH_MAX - 7)}`);
  // Words that do not fit are left whole out, not cut in the middle.
  const fits = branchName('KOB-22', `${'a'.repeat(20)} ${'b'.repeat(20)} ${'c'.repeat(20)}`);
  expect(fits).toBe(`kob-22-${'a'.repeat(20)}-${'b'.repeat(20)}`);
  expect(fits.length).toBeLessThanOrEqual(BRANCH_MAX);
});

test('a word that starts with a digit is left out, so it cannot read as another issue key', () => {
  expect(branchName('KOB-22', 'Fix top 10 bug')).toBe('kob-22-fix-top-bug');
  expect(branchName('KOB-22', 'Support 3D models')).toBe('kob-22-support-models');
  expect(branchName('KOB-22', '2FA for sign in')).toBe('kob-22-sign');
  // A digit inside or at the end of a word is fine.
  expect(branchName('KOB-22', 'Q3 plan for e2e tests')).toBe('kob-22-q3-plan-e2e-tests');
});

test('every branch is plain ASCII words and numbers joined by single hyphens, within the limit', () => {
  const titles = [
    'Agents name the issue key in branches and PRs',
    '   leading and trailing   spaces   ',
    'Under_score and.dots/slashes',
    'UPPER CASE TITLE',
    'a'.repeat(300),
    'emoji 🚀 in the middle',
    '日本語 only',
    '---',
    "It's a \"quoted\" title",
    'x'.repeat(46),
    'x'.repeat(43) + ' yy',
  ];
  for (const title of titles) {
    const name = branchName('KOB-22', title);
    expect(name, title).toMatch(/^kob-22(-[a-z0-9]+)*$/);
    expect(name.length, title).toBeLessThanOrEqual(BRANCH_MAX);
  }
});

test('GitHub linking reads exactly the issue the branch is for, from the branch alone', () => {
  const titles = [
    'Agents name the issue key in branches and PRs',
    'Fix top 10 bug',
    'Support 3D models in v2-3 of the importer',
    'Q3-2026 plan',
    'Bump node to 22-lts',
    'Handle 404 page',
    '日本語',
    '!!!',
    'x'.repeat(200),
  ];
  for (const title of titles) {
    expect(issueKeys(branchName('KOB-22', title)), title).toEqual([{ key: 'KOB', number: 22 }]);
    // Also behind the prefix a tool puts on a branch.
    expect(issueKeys(`claude/${branchName('KOB-22', title)}`), title).toEqual([{ key: 'KOB', number: 22 }]);
  }
});
