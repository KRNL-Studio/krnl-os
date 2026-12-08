import { describe, expect, it } from 'vitest';
import { cannotUndo } from '../src/lib/deleteForever';

describe('delete forever warning', () => {
  it('does not offer archiving for an issue, which has no archive', () => {
    expect(cannotUndo('issue')).toBe('This cannot be undone.');
    expect(cannotUndo('issue')).not.toMatch(/archiv/i);
  });

  it('still points to archiving for what can be archived', () => {
    for (const kind of ['doc', 'database', 'row', 'board', 'channel', 'project'] as const)
      expect(cannotUndo(kind)).toBe('This cannot be undone. Archiving can, if you are not sure.');
  });
});
