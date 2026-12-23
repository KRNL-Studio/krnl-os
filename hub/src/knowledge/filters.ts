import { isNegated, opFor, type ActiveFilter } from '@/lib/filters';
import type { Id, LibraryItem, LibraryKind } from '../../shared/api';
import { KIND_LABEL } from './items';
import { statuses, templates, type DocType } from './templates';

/*
 * The library's filters. They live in the address (`?kind=canvas&status=in_review`, and `-` for "is not"), so a link opens the
 * list as it was and Back returns to it. Pure, so the mapping from chips to the listing's arguments is tested without React.
 *
 * The listing (`library.page`) takes kinds, one type, one status, one project and a set of folders. The other "is not" chips
 * cannot be asked of it, so those are applied to the rows that come back (`keepRow`).
 */

export type DocStatus = (typeof statuses)[number];

/** The ids of the filter fields, which are also their names in the address. "Archived" is a status here: it is what a person reaches for. */
export const FIELD = { kind: 'kind', type: 'type', status: 'status', project: 'project', folder: 'folder', text: 'q' } as const;
export const ARCHIVED = 'archived';
/** The folder filter's value for things filed in no folder. */
export const NO_FOLDER = 'none';

export const STATUS_LABEL: Record<DocStatus | typeof ARCHIVED, string> = {
  draft: 'Draft',
  in_review: 'In review',
  approved: 'Approved',
  superseded: 'Superseded',
  archived: 'Archived',
};

const KINDS = Object.keys(KIND_LABEL) as LibraryKind[];
export const KIND_OPTIONS = KINDS.map((id) => ({ id, label: KIND_LABEL[id] }));
export const TYPE_OPTIONS = (Object.keys(templates) as DocType[]).map((id) => ({ id, label: templates[id].label }));
export const STATUS_OPTIONS = ([...statuses, ARCHIVED] as const).map((id) => ({ id, label: STATUS_LABEL[id] }));

/** What the listing is asked for, besides the workspace, the order and the page of it. */
export type LibraryArgs = {
  kinds?: LibraryKind[];
  docType?: DocType;
  status?: DocStatus;
  archived?: true;
  projectId?: Id<'projects'>;
  folderId?: null;
  /** A folder and every folder inside it. */
  folderIds?: Id<'folders'>[];
};

type FolderScope = { within: (id: Id<'folders'>) => Set<string> };

const first = (f: ActiveFilter | undefined) => (f && !isNegated(f.op) ? f.values[0] : undefined);

/** The listing's arguments for a set of chips. `scopeProject` is the project the page is in, which a Project chip cannot widen. */
export function libraryArgs(filters: ActiveFilter[], scopeProject: Id<'projects'> | undefined, tree: FolderScope): LibraryArgs {
  const by = (id: string) => filters.find((f) => f.field === id);
  const kind = by(FIELD.kind);
  const type = first(by(FIELD.type)) as DocType | undefined;
  const status = first(by(FIELD.status));
  const projectId = scopeProject ?? (first(by(FIELD.project)) as Id<'projects'> | undefined);
  const folder = first(by(FIELD.folder));
  return {
    ...(kind && { kinds: KINDS.filter((k) => kind.values.includes(k) !== isNegated(kind.op)) }),
    ...(type && { docType: type }),
    ...(status === ARCHIVED ? { archived: true as const } : status && { status: status as DocStatus }),
    ...(projectId && { projectId }),
    ...(folder === NO_FOLDER ? { folderId: null } : folder && { folderIds: [...tree.within(folder as Id<'folders'>)] as Id<'folders'>[] }),
  };
}

/** Whether a returned row passes the "is not" chips the listing cannot apply itself. */
export function keepRow(filters: ActiveFilter[], tree: FolderScope): (row: LibraryItem) => boolean {
  const negated = filters.filter((f) => isNegated(f.op));
  if (!negated.length) return () => true;
  return (row) =>
    negated.every((f) => {
      const has = (value: string) => f.values.includes(value);
      if (f.field === FIELD.kind) return row.kind !== 'file' || !row.contentType.startsWith('image/');
      // Only a page has a type or a status.
      if (f.field === FIELD.type) return row.kind !== 'page' || !has(row.docType);
      if (f.field === FIELD.status) return row.kind !== 'page' || !has(row.status === 'review_overdue' ? 'approved' : row.status);
      if (f.field === FIELD.project) return !row.projectId || !has(row.projectId);
      if (f.field === FIELD.folder) {
        const at = row.folderId;
        return at ? !f.values.some((id) => id !== NO_FOLDER && tree.within(id as Id<'folders'>).has(at)) : !has(NO_FOLDER);
      }
      return true;
    });
}

const FIELDS = [FIELD.kind, FIELD.type, FIELD.status, FIELD.project, FIELD.folder];

/** The chips an address asks for. A value nobody knows is kept, and finds nothing, rather than showing everything. */
export function readFilters(address: URLSearchParams): ActiveFilter[] {
  return FIELDS.flatMap((field) => {
    const said = address.get(field) ?? '';
    const negated = said.startsWith('-');
    const values = said.slice(negated ? 1 : 0).split(',').filter(Boolean);
    return values.length ? [{ field, op: opFor(values.length, negated), values }] : [];
  });
}

/** The address with these chips and search words, and everything else it said left alone. */
export function writeFilters(address: URLSearchParams, filters: readonly ActiveFilter[], q: string): URLSearchParams {
  const next = new URLSearchParams(address);
  for (const field of FIELDS) {
    const f = filters.find((x) => x.field === field);
    if (f?.values.length) next.set(field, (isNegated(f.op) ? '-' : '') + f.values.join(','));
    else next.delete(field);
  }
  if (q.trim()) next.set(FIELD.text, q);
  else next.delete(FIELD.text);
  return next;
}
