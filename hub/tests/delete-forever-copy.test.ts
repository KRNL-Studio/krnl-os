import { describe, expect, it } from 'vitest';
import { cannotUndo, typesName } from '../src/lib/deleteForever';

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
