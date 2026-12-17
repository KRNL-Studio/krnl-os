import { describe, expect, it } from 'vitest';
import { ConvexError } from 'convex/values';
import { conflictDocId, documentUrl, isConflict, localDate, parseImportedDocument, separateDraftId } from '../src/knowledge/document';

describe('knowledge document import', () => {
  it('preserves rich blocks rather than sending lossy Markdown alongside them', () => {
    const blocks = [
      {
        id: 'table1',
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [[{ type: 'text', text: 'Cell', styles: { bold: true } }], ['Value']] }],
        },
        children: [],
      },
      { id: 'image1', type: 'image', props: { url: 'atlas://file/abc123', caption: 'Diagram' }, children: [] },
      {
        id: 'parent',
        type: 'paragraph',
        content: [{ type: 'text', text: 'Parent', styles: {} }],
        children: [
          {
            id: 'child',
            type: 'bulletListItem',
            content: [
              { type: 'link', href: 'atlas://doc/doc123', content: [{ type: 'text', text: 'Linked', styles: {} }] },
            ],
          },
        ],
      },
    ];
    const imported = parseImportedDocument(
      JSON.stringify({
        doc: {
          title: 'Rich reference',
          docType: 'reference',
          tags: ['howto'],
          reviewDueAt: 1800000000000,
          sourceUrl: 'https://example.com/source',
        },
        blocks,
        markdown: 'A lossy representation',
      }),
      'export.json',
    );
    expect(imported).toEqual({
      title: 'Rich reference',
      docType: 'reference',
      tags: ['howto'],
      reviewDueAt: 1800000000000,
      sourceUrl: 'https://example.com/source',
      blocks,
    });
    expect(imported).not.toHaveProperty('markdown');
  });

  it('accepts a blocks-only document and empty rich document', () => {
    expect(parseImportedDocument('{"title":"Blank","blocks":[]}', 'blank.JSON')).toEqual({
      title: 'Blank',
      blocks: [],
    });
    expect(
      parseImportedDocument('{"doc":{"blocks":[{"type":"paragraph","content":[]}]}}', 'Untitled.json').blocks,
    ).toEqual([{ type: 'paragraph', content: [] }]);
  });

  it('keeps Markdown intact and derives a filename title', () => {
    const text = 'Intro\n\n# Later heading\n\n| A | B |\n| - | - |\n| 1 | 2 |\n';
    expect(parseImportedDocument(text, 'Meeting.notes.md')).toEqual({ title: 'Meeting.notes', markdown: text });
    expect(parseImportedDocument('#hashtag first\n', 'Tags.md')).toEqual({
      title: 'Tags',
      markdown: '#hashtag first\n',
    });
    expect(parseImportedDocument('{"markdown":"Body"}', 'Notes.json')).toEqual({ title: 'Notes', markdown: 'Body' });
  });

  it('names the page by a heading the file opens with, and leaves it out of the body', () => {
    // The feature walk imported "import.md" opening with "# Imported note" and got a page called "import".
    const table = '| A | B |\n| - | - |\n| 1 | 2 |\n';
    expect(parseImportedDocument(`# Imported note\n\n${table}`, 'import.md')).toEqual({
      title: 'Imported note',
      markdown: table,
    });
    // What Download Markdown writes comes back with its own title.
    expect(parseImportedDocument('\r\n## Launch plan ##\r\n\r\nBody', 'Launch plan (1).md')).toEqual({
      title: 'Launch plan',
      markdown: 'Body',
    });
    expect(parseImportedDocument('# Only a title', 'x.md')).toEqual({ title: 'Only a title', markdown: '' });
    expect(parseImportedDocument('#   \nBody', 'Blank heading.md').title).toBe('Blank heading');
  });

  it.each([
    ['{invalid', 'not valid JSON'],
    ['[]', 'document object'],
    ['{"title":"Missing"}', 'no Markdown or rich document blocks'],
    ['{"blocks":{"type":"paragraph"},"markdown":"Fallback"}', 'array of block objects'],
    ['{"blocks":[null]}', 'array of block objects'],
    ['{"blocks":null,"markdown":"Fallback"}', 'array of block objects'],
    ['{"markdown":42}', 'Markdown must be text'],
    ['{"markdown":"x","tags":[42]}', 'array of text'],
    ['{"markdown":"x","docType":"toString"}', 'Unknown document type'],
    ['{"markdown":"x","reviewDueAt":"tomorrow"}', 'finite timestamp'],
  ])('rejects malformed content instead of quietly importing an empty page: %s', (content, message) => {
    expect(() => parseImportedDocument(content, 'doc.json')).toThrow(message);
  });
});

describe('knowledge routes and version conflicts', () => {
  it('builds workspace and project links without an undefined project segment', () => {
    expect(documentUrl({ _id: 'doc1', workspaceId: 'workspace1' })).toBe('/w/workspace1/docs/doc1');
    expect(documentUrl({ _id: 'doc1', workspaceId: 'workspace1', projectId: 'project1' })).toBe(
      '/w/workspace1/p/project1/docs/doc1',
    );
  });
  it('roundtrips date-only metadata in the local timezone, including zero timestamps', () => {
    const midnight = new Date(2026, 9, 7).getTime();
    expect(localDate(midnight)).toBe('2026-10-07');
    expect(new Date(`${localDate(midnight)}T00:00:00`).getTime()).toBe(midnight);
    expect(localDate()).toBe('');
    expect(localDate(0)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  it('only extracts authorized source conflict document IDs from structured errors', () => {
    const conflict = new ConvexError({ code: 'conflict', message: 'Read latest', docId: 'doc1' });
    expect(isConflict(conflict)).toBe(true);
    expect(conflictDocId(conflict)).toBe('doc1');
    expect(conflictDocId(new ConvexError({ code: 'forbidden', docId: 'secret' }))).toBeUndefined();
    expect(conflictDocId(new Error('conflict'))).toBeUndefined();
  });
  it('reads the separate draft the core saved when an import collided with a changed page', () => {
    // The core keeps the file's text as a draft of its own in a shared workspace, so the person is told where it is.
    const saved = new ConvexError({ code: 'conflict', message: 'Read latest', docId: 'doc1', conflictDocId: 'draft1' });
    expect(conflictDocId(saved)).toBe('doc1');
    expect(separateDraftId(saved)).toBe('draft1');
    expect(separateDraftId(new ConvexError({ code: 'conflict', message: 'Read latest', docId: 'doc1' }))).toBeUndefined();
    expect(separateDraftId(new ConvexError({ code: 'forbidden', conflictDocId: 'secret' }))).toBeUndefined();
  });
});
