// The line under a page in the [[ and @ menus, the page picker and Knowledge's search results (F11): the page's
// text, blocks a space apart, without the title said again. The server quotes title and text together when only
// the title matched what was typed, so "Brand guidelines Use the teal mark…" said the title twice. The title is
// taken off once only, so a body that starts with the same words keeps them.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { hitPreview } from '../src/knowledge/document';

test('a snippet that opens with the title shows only what follows it', () => {
  expect(hitPreview('Brand guidelines', 'Brand guidelines\nUse the teal mark on dark grounds.\nNotes\nNext steps')).toBe(
    'Use the teal mark on dark grounds. Notes Next steps',
  );
  expect(hitPreview('Brand guidelines', 'brand guidelines Use the teal mark')).toBe('Use the teal mark');
});

test('the title is taken off once: a body that opens with the same words keeps them', () => {
  // The server quotes title then text: "Plan" then "Plan for Q1". Before, both were taken off and "for Q1" was left.
  expect(hitPreview('Plan', 'Plan Plan for Q1')).toBe('Plan for Q1');
  expect(hitPreview('Launch plan', 'Launch plan Launch plan Venue and budget')).toBe('Launch plan Venue and budget');
  // A channel's name has no # in its text.
  expect(hitPreview('#general', 'general Standup moved to ten')).toBe('Standup moved to ten');
});

test('blocks a snippet quotes on separate lines read a space apart', () => {
  expect(hitPreview('Launch plan', 'Venue\n\nBudget\tand\nrisks')).toBe('Venue Budget and risks');
});

test('a page with nothing but its title has no line, and a word that only starts like the title is kept', () => {
  expect(hitPreview('Launch plan', 'Launch plan')).toBe('');
  expect(hitPreview('Launch plan', '')).toBe('');
  expect(hitPreview('Launch plan', undefined)).toBe('');
  expect(hitPreview('Brand', 'Brandon wrote the brief')).toBe('Brandon wrote the brief');
  expect(hitPreview('Launch plan', '…the launch plan said')).toBe('…the launch plan said');
  expect(hitPreview('', 'Some text')).toBe('Some text');
});

test('every list of pages builds its line with hitPreview', () => {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
  for (const path of ['docs/mention.tsx', 'knowledge/PagePicker.tsx', 'docs/DocsPage.tsx'])
    expect(read(path)).toMatch(/hitPreview\((item\.page|hit)\.title, (item\.page|hit)\.snippet\)/);
});
