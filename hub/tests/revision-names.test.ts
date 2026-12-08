import { describe, expect, it } from 'vitest';
import { revisionNames } from '../src/knowledge/document';

const page = (...numbers: number[]) => numbers.map((revision) => ({ revision }));

describe('revision names', () => {
  it('names an editing session by the numbers it holds, so none looks lost', () => {
    // The feature walk's new page listed revisions 5, 4, 3 and 1: its first editing session took 2 and then 3.
    expect(revisionNames(page(5, 4, 3, 1), true)).toEqual([
      'Revision 5',
      'Revision 4',
      'Revisions 2 to 3',
      'Revision 1',
    ]);
  });

  it('keeps a plain name where the revision before it is not loaded', () => {
    expect(revisionNames(page(9, 6), false)).toEqual(['Revisions 7 to 9', 'Revision 6']);
    // The last page: the oldest saved revision holds everything before it.
    expect(revisionNames(page(4), true)).toEqual(['Revisions 1 to 4']);
    expect(revisionNames([], true)).toEqual([]);
  });
});
