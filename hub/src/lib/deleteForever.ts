import { isAdmin, type WorkspaceData } from '@/shell/workspace';
import type { DeleteTarget } from '@/components/DeleteForeverDialog';
import { plural } from '@/lib/selection';

/** Whether to offer Delete forever on a doc, database, board or issue: whoever made it, or an owner or admin. */
export const mayDeleteForever = (w: WorkspaceData, madeBy: string | undefined) => isAdmin(w) || madeBy === w.me._id;

const NOUN: Record<DeleteTarget['kind'], string> = {
  doc: 'page',
  database: 'database',
  row: 'row',
  board: 'board',
  channel: 'channel',
  issue: 'issue',
  project: 'project',
};

/** "3 pages", or "5 items" when they are of more than one kind (KOB-146). */
export function countOf(targets: readonly { kind: DeleteTarget['kind'] }[], n = targets.length) {
  const kinds = new Set(targets.map((t) => t.kind));
  return plural(n, kinds.size === 1 ? NOUN[targets[0].kind] : 'item');
}

/** The warning before deleting for good. Issues have no archive, so their warning does not offer one. */
export function cannotUndo(kind: DeleteTarget['kind']) {
  return kind === 'issue' ? 'This cannot be undone.' : 'This cannot be undone. Archiving can, if you are not sure.';
}
