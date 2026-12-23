import { describe, expect, it } from 'vitest';
import { rowAction } from '../src/lib/labels';
import { plural } from '../src/lib/selection';

describe('rowAction: the name of a button that acts on one row of a list', () => {
  it('says what it does and to what, keeping the visible words first', () => {
    expect(rowAction('Mark done', 'Fix the login page')).toBe('Mark done: Fix the login page');
    expect(rowAction('Show output', 'claude-code@rog: write the checklist')).toMatch(/^Show output: /);
    expect(rowAction('Revoke', 'Rohan’s MacBook')).toBe('Revoke: Rohan’s MacBook');
  });

  it('gives two rows two names', () => {
    expect(rowAction('Revoke', 'Laptop key')).not.toBe(rowAction('Revoke', 'Desk key'));
  });

  it('falls back to the action when the row has no title yet', () => {
    expect(rowAction('Mark done', '')).toBe('Mark done');
    expect(rowAction('Mark done', undefined)).toBe('Mark done');
    expect(rowAction('Mark done', '   \n ')).toBe('Mark done');
  });

  it('puts a multi-line title on one line', () => {
    expect(rowAction('Reply in thread', 'First line\n\nsecond   line')).toBe('Reply in thread: First line second line');
  });

  it('shortens a long title at a word, with an ellipsis, so a name stays readable aloud', () => {
    const long = 'Decision: resolve six duplicate cover-letter pages and thin the resume sample hubs before the next crawl';
    const name = rowAction('Mark done', long);
    expect(name.length).toBeLessThanOrEqual('Mark done: '.length + 80);
    expect(name.endsWith('…')).toBe(true);
    expect(name).not.toMatch(/ …$/);
    expect(long.startsWith(name.slice('Mark done: '.length, -1))).toBe(true);
  });

  it('leaves a title that fits exactly as it is', () => {
    const exact = 'x'.repeat(80);
    expect(rowAction('Open', exact)).toBe(`Open: ${exact}`);
  });
});

describe('plural: a count and its noun, as database row counts show them', () => {
  it('says one row, never one rows', () => {
    expect(plural(1, 'row')).toBe('1 row');
    expect(plural(0, 'row')).toBe('0 rows');
    expect(plural(2, 'column')).toBe('2 columns');
    expect(plural(12000, 'row')).toBe('12,000 rows');
  });
});
