/* What a canvas says in its own header and when it is empty. Pure, so it is tested without React. */

/** The line over an empty board's canvas: how to add the first card here, or that there is nothing to see. */
export function emptyBoardLine({ canEdit, touch }: { canEdit: boolean; touch: boolean }): string {
  if (!canEdit) return 'This canvas is empty';
  return touch ? 'Add a card from the tool bar' : 'Double-click to add a card';
}

/**
 * What leaving the board's name field does: a name with text in it that differs from the saved one is saved, and a
 * blank one (nothing, or only spaces) is not saved and puts the saved name back in the field, which stayed empty before.
 */
export function boardRename(draft: string, saved: string | undefined): { save?: string; show: string } {
  if (!draft.trim()) return { show: saved ?? '' };
  return draft === saved ? { show: draft } : { save: draft, show: draft };
}
