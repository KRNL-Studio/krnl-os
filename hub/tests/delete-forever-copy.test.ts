import { describe, expect, it } from 'vitest';
import { SUBJECT_MAX, cannotUndo, countOf, deleteWords, goesWords, inWords, typesName } from '../src/lib/deleteForever';

const ARCHIVE = 'This cannot be undone. Archiving can, if you are not sure.';

describe('delete forever warning', () => {
  it('counts selected canvases', () => {
    expect(countOf([{ kind: 'board' }])).toBe('1 canvas');
    expect(countOf([{ kind: 'board' }, { kind: 'board' }])).toBe('2 canvases');
  });

  it('does not offer archiving for an issue, which has no archive', () => {
    expect(cannotUndo('issue')).toBe('This cannot be undone.');
    expect(cannotUndo('issue')).not.toMatch(/archiv/i);
  });

  it('does not offer archiving for a project, which is archived before it can be deleted', () => {
    expect(cannotUndo('project')).toBe('This cannot be undone.');
  });

  it('does not offer archiving for a database, which has no archive', () => {
    expect(cannotUndo('database')).toBe('This cannot be undone.');
    expect(cannotUndo(['database', 'database'])).toBe('This cannot be undone.');
  });

  it('still points to archiving for what can be archived', () => {
    for (const kind of ['doc', 'row', 'board', 'channel'] as const) expect(cannotUndo(kind)).toBe(ARCHIVE);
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
    // Its title after its key, so the question says which issue in words; the toast keeps the key.
    expect(deleteWords('issue', 'KS-12', false, ' Fix the sign-in loop ')).toEqual({
      title: 'Delete KS-12 “Fix the sign-in loop”?',
      button: 'Delete',
      done: 'KS-12 is deleted',
    });
  });

  it('cuts a long issue title at 80 characters, so the question stays a heading', () => {
    const long = `${'Plan the venue '.repeat(20)}`.trim();
    const { title } = deleteWords('issue', 'KS-12', false, long);
    const said = title.slice('Delete KS-12 “'.length, -'”?'.length);
    expect(said.length).toBeLessThanOrEqual(SUBJECT_MAX);
    expect(said.endsWith('…')).toBe(true);
    expect(long.startsWith(said.slice(0, -1))).toBe(true);
    // One of exactly 80 is whole.
    const eighty = 'x'.repeat(SUBJECT_MAX);
    expect(deleteWords('issue', 'KS-12', false, eighty).title).toBe(`Delete KS-12 “${eighty}”?`);
  });

  it('never splits an emoji where it cuts a long title', () => {
    // 78 letters, then emoji that each take two UTF-16 units: a cut by units would end on half of one.
    const long = `${'x'.repeat(78)}🎉🎉🎉`;
    const said = deleteWords('issue', 'KS-12', false, long).title.slice('Delete KS-12 “'.length, -'”?'.length);
    expect(said).toBe(`${'x'.repeat(78)}🎉…`);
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
    expect(inWords(['3 pages', '2 canvases', '1 file'])).toBe('3 pages, 2 canvases and 1 file');
    expect(inWords(['4 comments and changes', '2 files'])).toBe('4 comments and changes, and 2 files');
  });

  it('ends a count that stopped short with "and more", never "at least" before the first part', () => {
    expect(goesWords([{ count: 500, words: 'issues' }, { count: 3, words: 'pages' }], 0, true)).toBe(
      '500 issues, 3 pages and more',
    );
    expect(goesWords([{ count: 500, words: 'issues' }], 2, false)).toBe('500 issues and 2 files');
    expect(goesWords([{ count: 1200, words: 'messages' }], 1, true)).toBe('1,200 messages, 1 file and more');
  });
});
