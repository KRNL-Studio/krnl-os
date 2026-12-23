import { expect, test } from 'vitest';
import { slashMatch } from '../src/docs/slashMatch';

const items = [
  { title: 'Paragraph', group: 'Text', aliases: ['p'] },
  { title: 'Divider', group: 'Text', aliases: ['hr', 'horizontal rule'] },
  { title: 'Heading 1', group: 'Headings', aliases: ['h1'] },
  { title: 'Heading 2', group: 'Headings', aliases: ['h2'] },
  { title: 'To-do list', group: 'Lists', aliases: ['checkbox', 'todo'] },
  { title: 'Database (inline)', group: 'Database', aliases: ['table'] },
  { title: 'Table', group: 'Database', aliases: [] },
  { title: 'Highlighted note', group: 'Callout', aliases: ['quote'] },
];
const shown = (typed: string) => slashMatch(items, typed).map((i) => i.title);

test('the first one is the one whose name starts with what was typed, and groups stay together', () => {
  expect(shown('')).toEqual(items.map((i) => i.title));
  expect(shown('ta')).toEqual(['Table', 'Database (inline)', 'Divider']);
  expect(shown('h')).toEqual(['Heading 1', 'Heading 2', 'Highlighted note', 'Divider', 'Paragraph', 'To-do list']);
  expect(shown('heading 2')).toEqual(['Heading 2']);
  expect(shown('Todo')).toEqual(['To-do list']);
  expect(shown('list')).toEqual(['To-do list']);
  expect(shown('zebra')).toEqual([]);
});
