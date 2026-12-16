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

/** Kinds whose warning offers no archive: an issue has none, and a project is archived before it can go. */
const NO_ARCHIVE: ReadonlySet<DeleteTarget['kind']> = new Set<DeleteTarget['kind']>(['issue', 'project']);

/**
 * The warning before deleting for good. It points to archiving only while archiving is still a choice: not for an
 * issue or a project, and not for something already archived, as everything in an Archive view is.
 */
export function cannotUndo(kinds: DeleteTarget['kind'] | readonly DeleteTarget['kind'][], archived = false) {
  const all: readonly DeleteTarget['kind'][] = typeof kinds === 'string' ? [kinds] : kinds;
  return archived || all.every((k) => NO_ARCHIVE.has(k))
    ? 'This cannot be undone.'
    : 'This cannot be undone. Archiving can, if you are not sure.';
}

/** Kinds that ask for their name to be typed before they go: a project or a database (spec 3.11). The rest, an
 *  issue included, ask once and go when the button is pressed. A workspace asks in its own dialog. */
const TYPED: ReadonlySet<DeleteTarget['kind']> = new Set<DeleteTarget['kind']>(['project', 'database']);

/** Whether deleting this kind for good asks for its name to be typed. */
export const typesName = (kind: DeleteTarget['kind']) => TYPED.has(kind);

/** Whether the question says "forever": against archiving, which everything but an issue has (a project is archived
 *  before it can go). An issue has no archive, so deleting one is simply deleting it (spec 3.11, 10.8). */
export const saysForever = (kind: DeleteTarget['kind'], archived = false) => archived || kind !== 'issue';

/** How much of an issue's title the delete question shows. */
export const SUBJECT_MAX = 80;

/** The question's title, and its button. `subject` is what a name alone does not say: an issue's title after its key,
 *  "Delete KS-12 “Fix the sign-in loop”?". */
export function deleteWords(kind: DeleteTarget['kind'], name: string | undefined, archived = false, subject?: string) {
  const forever = saysForever(kind, archived);
  const said = subject?.trim() ?? '';
  // A title of up to 300 characters would fill the question: past 80 it is cut, with an ellipsis.
  const named = said
    ? `${name} “${said.length > SUBJECT_MAX ? `${said.slice(0, SUBJECT_MAX - 1).trimEnd()}…` : said}”`
    : name;
  return {
    title:
      name === undefined
        ? forever
          ? 'Delete forever'
          : `Delete ${NOUN[kind]}`
        : forever
          ? `Delete “${name}” forever?`
          : `Delete ${named}?`,
    button: forever ? 'Delete forever' : 'Delete',
    done: forever ? `${name} is deleted for good` : `${name} is deleted`,
  };
}

/** What else goes, as one sentence's list. When the count stopped short, "and more" ends it, so no single count reads
 *  as the one that is "at least". */
export function goesWords(goes: readonly { count: number; words: string }[], files: number, more: boolean) {
  return inWords([
    ...goes.map((g) => `${g.count.toLocaleString('en-GB')} ${g.words}`),
    ...(files > 0 ? [`${files.toLocaleString('en-GB')} ${files === 1 ? 'file' : 'files'}`] : []),
    ...(more ? ['more'] : []),
  ]);
}

/** "3 pages, 2 boards and 1 file": a list said as one sentence says it. When a part has an "and" of its own
 *  ("comments and changes"), a comma before the last "and" keeps the parts apart. */
export function inWords(parts: readonly string[]) {
  if (parts.length < 2) return parts[0] ?? '';
  const and = parts.some((p) => p.includes(' and ')) ? ', and ' : ' and ';
  return `${parts.slice(0, -1).join(', ')}${and}${parts[parts.length - 1]}`;
}
