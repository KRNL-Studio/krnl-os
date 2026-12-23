import { describe, expect, it } from 'vitest';
import { boardRename, emptyBoardLine } from '../src/boards/listModel';

/* The empty canvas's line, and renaming a canvas from its header. */

describe("an empty board's line", () => {
  it('says how to add a card with a mouse or on touch, and nothing to do when view only', () => {
    expect(emptyBoardLine({ canEdit: true, touch: false })).toBe('Double-click to add a card');
    expect(emptyBoardLine({ canEdit: true, touch: true })).toBe('Add a card from the tool bar');
    expect(emptyBoardLine({ canEdit: false, touch: false })).toBe('This canvas is empty');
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
