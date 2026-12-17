import { describe, expect, it } from 'vitest';
import type { ActiveFilter } from '../src/lib/filters';
import {
  BOARD_FIELD,
  NO_FOLDER,
  boardFacts,
  boardRename,
  chosenFolder,
  emptyBoardLine,
  keepBoard,
} from '../src/boards/listModel';
import type { Id } from '../convex/_generated/dataModel';

/* The boards list's filters, the folder a new board goes in, its one line of facts and the empty board's line. */

const research = 'f-research' as Id<'folders'>;
const interviews = 'f-interviews' as Id<'folders'>;
// Research holds Interviews.
const tree = { within: (id: Id<'folders'>) => new Set<string>(id === research ? [research, interviews] : [id]) };

const folder = (values: string[], op: ActiveFilter['op'] = 'is'): ActiveFilter => ({
  field: BOARD_FIELD.folder,
  op,
  values,
});
const name = (text: string): ActiveFilter => ({ field: BOARD_FIELD.text, op: 'contains', values: [text] });

describe('which boards the list keeps', () => {
  const loose = { name: 'Site map' };
  const filed = { name: 'User journeys', folderId: interviews };

  it('keeps every board with no filter', () => {
    expect(keepBoard([], tree, loose)).toBe(true);
    expect(keepBoard([], tree, filed)).toBe(true);
  });

  it('keeps a board in the folder or a folder inside it, and only those', () => {
    expect(keepBoard([folder([research])], tree, filed)).toBe(true);
    expect(keepBoard([folder([research])], tree, loose)).toBe(false);
  });

  it('turns over with "is not", and finds boards in no folder', () => {
    expect(keepBoard([folder([research], 'is not')], tree, filed)).toBe(false);
    expect(keepBoard([folder([research], 'is not')], tree, loose)).toBe(true);
    expect(keepBoard([folder([NO_FOLDER])], tree, loose)).toBe(true);
    expect(keepBoard([folder([NO_FOLDER])], tree, filed)).toBe(false);
  });

  it('matches part of a name, whatever the case, and ignores an empty search', () => {
    expect(keepBoard([name('MAP')], tree, loose)).toBe(true);
    expect(keepBoard([name('retro')], tree, loose)).toBe(false);
    expect(keepBoard([name('  ')], tree, loose)).toBe(true);
  });

  it('needs every chip to pass', () => {
    expect(keepBoard([folder([research]), name('journeys')], tree, filed)).toBe(true);
    expect(keepBoard([folder([research]), name('map')], tree, filed)).toBe(false);
  });
});

describe('the folder a new board goes in', () => {
  it('is the one folder the list shows', () => {
    expect(chosenFolder([folder([research])])).toBe(research);
  });

  it('is none for no folder, several, "not", or boards in no folder', () => {
    expect(chosenFolder([])).toBeUndefined();
    expect(chosenFolder([folder([research, interviews], 'is any of')])).toBeUndefined();
    expect(chosenFolder([folder([research], 'is not')])).toBeUndefined();
    expect(chosenFolder([folder([NO_FOLDER])])).toBeUndefined();
  });
});

describe("a board card's facts", () => {
  const now = Date.UTC(2026, 11, 5, 12);
  it('counts the cards and says how long ago in one short line', () => {
    expect(boardFacts(6, now - 2 * 3_600_000, now)).toBe('6 cards · 2h');
    expect(boardFacts(1, now - 30_000, now)).toBe('1 card · just now');
    expect(boardFacts(0, now - 5 * 60_000, now)).toBe('0 cards · 5m');
  });
});

describe("an empty board's line", () => {
  it('says how to add a card with a mouse or on touch, and nothing to do when view only', () => {
    expect(emptyBoardLine({ canEdit: true, touch: false })).toBe('Double-click to add a card');
    expect(emptyBoardLine({ canEdit: true, touch: true })).toBe('Add a card from the tool bar');
    expect(emptyBoardLine({ canEdit: false, touch: false })).toBe('This board is empty');
  });
});

describe('renaming a board from its header', () => {
  it('saves a changed name and leaves an unchanged one alone', () => {
    expect(boardRename('Roadmap 2027', 'Roadmap')).toEqual({ save: 'Roadmap 2027', show: 'Roadmap 2027' });
    expect(boardRename('Roadmap', 'Roadmap')).toEqual({ show: 'Roadmap' });
  });

  it('puts the saved name back when the field is cleared, instead of leaving it blank', () => {
    expect(boardRename('', 'Roadmap')).toEqual({ show: 'Roadmap' });
    expect(boardRename('   ', 'Roadmap')).toEqual({ show: 'Roadmap' });
  });
});
