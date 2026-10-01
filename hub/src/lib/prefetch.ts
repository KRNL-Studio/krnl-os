/** Start loading a heavy page's code before it is opened (on hover, focus or arrival at its list). */
let docs = false;
let boards = false;

export function prefetchDocs() {
  if (docs) return;
  docs = true;
  // Opening a doc loads these one after another, so ask for all three now.
  void import('@/docs/DocPage');
  void import('@/docs/DocEditor');
  void import('@/docs/BlockNoteRender');
}

export function prefetchBoards() {
  if (boards) return;
  boards = true;
  void import('@/boards/BoardPage');
}

export const prefetchFor: Record<string, (() => void) | undefined> = { docs: prefetchDocs, boards: prefetchBoards };
