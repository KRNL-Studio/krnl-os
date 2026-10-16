import { describe, expect, it } from 'vitest';
import { revisionContent } from '../src/knowledge/revisionContent';

describe('revision preview', () => {
  it('renders a revision from its blocks, not its raw text', () => {
    const blocks = [{ id: 'a', type: 'heading', props: { level: 2 }, content: 'Plan' }];
    expect(revisionContent({ blocks, markdown: '## Plan' })).toEqual({ kind: 'blocks', blocks });
  });

  it('falls back to Markdown for a revision saved before pages had blocks', () => {
    expect(revisionContent({ markdown: '**Old** page' })).toEqual({ kind: 'markdown', markdown: '**Old** page' });
    expect(revisionContent({ blocks: [], markdown: '**Old** page' }).kind).toBe('markdown');
  });

  it('says when a revision is empty', () => {
    expect(revisionContent({ blocks: [], markdown: '  ' })).toEqual({ kind: 'empty' });
  });
});
