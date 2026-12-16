import { describe, expect, it } from 'vitest';
import { cannotUndo, deleteWords, inWords, typesName } from '../src/lib/deleteForever';

const ARCHIVE = 'This cannot be undone. Archiving can, if you are not sure.';

describe('delete forever warning', () => {
  it('does not offer archiving for an issue, which has no archive', () => {
    expect(cannotUndo('issue')).toBe('This cannot be undone.');
    expect(cannotUndo('issue')).not.toMatch(/archiv/i);
  });

  it('does not offer archiving for a project, which is archived before it can be deleted', () => {
    expect(cannotUndo('project')).toBe('This cannot be undone.');
  });

  it('still points to archiving for what can be archived', () => {
    for (const kind of ['doc', 'database', 'row', 'board', 'channel'] as const) expect(cannotUndo(kind)).toBe(ARCHIVE);
  });

  it('does not point to archiving for something archived already', () => {
    for (const kind of ['doc', 'database', 'row', 'board', 'channel'] as const)
      expect(cannotUndo(kind, true)).toBe('This cannot be undone.');
  });

  it('reads several kinds at once: archiving is offered while any of them can still be archived', () => {
    expect(cannotUndo(['doc', 'board'])).toBe(ARCHIVE);
    expect(cannotUndo(['project', 'channel'])).toBe(ARCHIVE);
    expect(cannotUndo(['project', 'project'])).toBe('This cannot be undone.');
    expect(cannotUndo(['doc', 'board'], true)).toBe('This cannot be undone.');
  });
});

describe('typing the name to confirm', () => {
  it('is asked only for a project or a database', () => {
    expect(typesName('project')).toBe(true);
    expect(typesName('database')).toBe(true);
  });

  it('is not asked for an issue or another single record', () => {
    for (const kind of ['issue', 'doc', 'row', 'board', 'channel'] as const) expect(typesName(kind)).toBe(false);
  });
});

describe('the question in words', () => {
  it('asks to delete an issue, not to delete it forever, since it has no archive', () => {
    expect(deleteWords('issue', 'KS-12')).toEqual({ title: 'Delete KS-12?', button: 'Delete', done: 'KS-12 is deleted' });
    expect(deleteWords('issue', undefined).title).toBe('Delete issue');
  });

  it('says forever for everything that has an archive, and in an Archive view', () => {
    for (const kind of ['doc', 'database', 'row', 'board', 'channel', 'project'] as const)
      expect(deleteWords(kind, 'Plan')).toMatchObject({ title: 'Delete “Plan” forever?', button: 'Delete forever' });
    expect(deleteWords('doc', undefined).title).toBe('Delete forever');
    expect(deleteWords('issue', 'KS-12', true)).toMatchObject({ title: 'Delete “KS-12” forever?', button: 'Delete forever' });
  });

  it('joins a list as a sentence does', () => {
    expect(inWords([])).toBe('');
    expect(inWords(['1 file'])).toBe('1 file');
    expect(inWords(['3 pages', '1 file'])).toBe('3 pages and 1 file');
    expect(inWords(['3 pages', '2 boards', '1 file'])).toBe('3 pages, 2 boards and 1 file');
    expect(inWords(['4 comments and changes', '2 files'])).toBe('4 comments and changes, and 2 files');
  });
});
