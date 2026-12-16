// The line under a page in the [[ and @ menus, the page picker and Knowledge's search results (F11): the page's
// text, blocks a space apart, without the title said again. The server quotes title and text together when only
// the title matched what was typed, so "Brand guidelines Use the teal mark…" said the title twice.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { hitPreview } from '../src/knowledge/document';

test('a snippet that opens with the title shows only what follows it', () => {
  expect(hitPreview('Brand guidelines', 'Brand guidelines\nUse the teal mark on dark grounds.\nNotes\nNext steps')).toBe(
    'Use the teal mark on dark grounds. Notes Next steps',
  );
  expect(hitPreview('Brand guidelines', 'brand guidelines Use the teal mark')).toBe('Use the teal mark');
});

test('a page whose first heading is its title, and a channel, do not repeat their names', () => {
  expect(hitPreview('Launch plan', 'Launch plan Launch plan Venue and budget')).toBe('Venue and budget');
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
  expect(read('docs/mention.tsx')).toContain('subtext: short(hitPreview(item.page.title, item.page.snippet)) || undefined');
  expect(read('knowledge/PagePicker.tsx')).toContain('hitPreview(hit.title, hit.snippet)');
  expect(read('docs/DocsPage.tsx')).toContain('secondary={hitPreview(hit.title, hit.snippet) || undefined}');
});
