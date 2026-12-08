import { isNegated, type ActiveFilter } from '@/lib/filters';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { statuses, templates, type DocType } from './templates';

/*
 * The Knowledge list's filters (docs/design/kernel-ui-spec.md 7, Knowledge list): the header's one Filter control
 * holds Type, Status, Project and Folder, and typing text searches. Pure, so the mapping from chips to the listing's
 * arguments is tested without React.
 *
 * The listing (`knowledge.page`) takes one type, one status, one project and a set of folders. A chip that says
 * "is not" cannot be asked of it, so those are applied to the rows that come back (`keep`).
 */

export type DocStatus = (typeof statuses)[number];

/** The ids of the filter fields. "Archived" is a status here: it is what a viewer reaches for. */
export const FIELD = { type: 'type', status: 'status', project: 'project', folder: 'folder', text: 'q' } as const;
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

export const TYPE_OPTIONS = (Object.keys(templates) as DocType[]).map((id) => ({ id, label: templates[id].label }));
export const STATUS_OPTIONS = ([...statuses, ARCHIVED] as const).map((id) => ({ id, label: STATUS_LABEL[id] }));

/** What the listing is asked for. */
export type KnowledgeArgs = {
  docType?: DocType;
  status?: DocStatus;
  archived: boolean;
  projectId?: Id<'projects'>;
  /** A folder and every folder inside it; `null` asks for pages in no folder. */
  folderIds?: Id<'folders'>[] | null;
  /** Text to search for: the list becomes search results. */
  q?: string;
};

/** A row the listing can return, as far as the filters look at it. */
export type FilterableRow = Partial<Pick<Doc<'docs'>, 'docType' | 'status' | 'archived' | 'projectId'>> & {
  folderId?: Id<'folders'>;
  effectiveFolderId?: Id<'folders'>;
  /** A database has no type or status, so only its project and folder are checked. */
  kind?: 'doc' | 'database';
};

type FolderScope = { within: (id: Id<'folders'>) => Set<string> };

const first = (f: ActiveFilter | undefined) => (f && !isNegated(f.op) ? f.values[0] : undefined);

/**
 * The listing's arguments for a set of chips. `scopeProject` is the project the page is in (its own Knowledge), which
 * a Project chip cannot widen.
 */
export function knowledgeArgs(filters: ActiveFilter[], scopeProject: Id<'projects'> | undefined, tree: FolderScope): KnowledgeArgs {
  const by = (id: string) => filters.find((f) => f.field === id);
  const type = first(by(FIELD.type)) as DocType | undefined;
  const status = first(by(FIELD.status));
  const project = first(by(FIELD.project)) as Id<'projects'> | undefined;
  const folder = first(by(FIELD.folder));
  const q = by(FIELD.text)?.values[0]?.trim();
  return {
    docType: type,
    status: status && status !== ARCHIVED ? (status as DocStatus) : undefined,
    archived: status === ARCHIVED,
    projectId: scopeProject ?? project,
    folderIds: folder === NO_FOLDER ? null : folder ? ([...tree.within(folder as Id<'folders'>)] as Id<'folders'>[]) : undefined,
    q: q || undefined,
  };
}

/** Whether a returned row passes the "is not" chips, which the listing cannot apply itself. */
export function keepRow(filters: ActiveFilter[], tree: FolderScope) {
  const negated = filters.filter((f) => isNegated(f.op));
  if (!negated.length) return () => true;
  return (row: FilterableRow) =>
    negated.every((f) => {
      const v = new Set(f.values);
      if (f.field === FIELD.type) return row.kind === 'database' || !v.has(row.docType ?? 'note');
      if (f.field === FIELD.status) return row.kind === 'database' || !(row.archived ? v.has(ARCHIVED) : v.has(row.status ?? 'draft'));
      if (f.field === FIELD.project) return !row.projectId || !v.has(row.projectId);
      if (f.field === FIELD.folder) {
        const at = row.effectiveFolderId ?? row.folderId;
        if (!at) return !v.has(NO_FOLDER);
        return ![...v].some((id) => id !== NO_FOLDER && tree.within(id as Id<'folders'>).has(at));
      }
      return true;
    });
}

/** Whether any chip narrows the list (text search aside). A filtered list is flat: folders do not nest it. */
export function narrows(filters: ActiveFilter[]) {
  return filters.some((f) => f.field !== FIELD.text);
}
