import { isNegated, type ActiveFilter } from '@/lib/filters';
import { shortAgo } from '@/knowledge/time';
import type { Id } from '../../convex/_generated/dataModel';

/*
 * The boards list's filters and its one line of facts (docs/design/kernel-ui-spec.md 7, Boards). Pure, so they are
 * tested without React. The header's Filter holds Folder (in a project with folders), and typing searches names.
 */

export const BOARD_FIELD = { folder: 'folder', text: 'name' } as const;
/** The folder filter's value for boards filed in no folder. */
export const NO_FOLDER = 'none';

type Within = { within: (id: Id<'folders'>) => Set<string> };

/** Whether a board passes every chip: a folder (and the folders inside it), or not that folder; a name containing the text. */
export function keepBoard(filters: ActiveFilter[], tree: Within, board: { name: string; folderId?: string }): boolean {
  return filters.every((f) => {
    if (f.field === BOARD_FIELD.text) {
      const q = (f.values[0] ?? '').trim().toLowerCase();
      return !q || board.name.toLowerCase().includes(q);
    }
    if (f.field === BOARD_FIELD.folder) {
      if (!f.values.length) return true;
      const inAny = f.values.some((v) =>
        v === NO_FOLDER ? !board.folderId : !!board.folderId && tree.within(v as Id<'folders'>).has(board.folderId),
      );
      return isNegated(f.op) ? !inAny : inAny;
    }
    return true;
  });
}

/** The folder a new board goes in: the one folder the list is showing, if it shows one. */
export function chosenFolder(filters: ActiveFilter[]): Id<'folders'> | undefined {
  const f = filters.find((x) => x.field === BOARD_FIELD.folder);
  if (!f || isNegated(f.op) || f.values.length !== 1 || f.values[0] === NO_FOLDER) return undefined;
  return f.values[0] as Id<'folders'>;
}

/** The line over an empty board's canvas: how to add the first card here, or that there is nothing to see. */
export function emptyBoardLine({ canEdit, touch }: { canEdit: boolean; touch: boolean }): string {
  if (!canEdit) return 'This board is empty';
  return touch ? 'Add a card from the tool bar' : 'Double-click to add a card';
}

/** "6 cards · 2h": how much is on the board and how long ago it changed. */
export function boardFacts(cards: number, updatedAt: number, now = Date.now()): string {
  const ago = shortAgo(updatedAt, now);
  return `${cards} ${cards === 1 ? 'card' : 'cards'} · ${ago}`;
}

/**
 * What leaving the board's name field does: a name with text in it that differs from the saved one is saved, and a
 * blank one (nothing, or only spaces) is not saved and puts the saved name back in the field, which stayed empty before.
 */
export function boardRename(draft: string, saved: string | undefined): { save?: string; show: string } {
  if (!draft.trim()) return { show: saved ?? '' };
  return draft === saved ? { show: draft } : { save: draft, show: draft };
}
