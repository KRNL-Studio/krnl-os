import { expect, test } from 'vitest';
import { blocksToMarkdown, markdownToBlocks } from './lib/blocknote';

const round = (md: string) => blocksToMarkdown(markdownToBlocks(md) as never);

test('markdown survives a round trip through blocks', () => {
  const md = [
    '# Launch plan',
    '',
    'Ship **Atlas** to *everyone*, see [site](https://example.com) and `code`.',
    '',
    '- one',
    '  - nested',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '- [x] done',
    '- [ ] todo',
    '',
    '> quote',
    '',
    '```ts',
    'const a = 1;',
    '```',
    '',
    '---',
    '',
  ].join('\n');
  expect(round(md)).toBe(md);
});

test('text that only looks like syntax stays text', () => {
  const blocks = [{ type: 'paragraph', content: [{ type: 'text', text: '# not a heading', styles: {} }] }];
  const md = blocksToMarkdown(blocks as never);
  expect(md).toBe('\\# not a heading\n');
  expect(markdownToBlocks(md)[0].type).toBe('paragraph');
});
