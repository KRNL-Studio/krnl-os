import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BookOpen, CircleDashed, Folder as FolderIcon, Layers, Shapes } from 'lucide-react';
import { NavigationType, useNavigationType, useSearchParams } from 'react-router';
import type { Id } from '../../shared/api';
import { Headlines, type Says } from '@/appPages/says';
import { PageBar } from '@/components/PageBar';
import { ItemsBar } from '@/components/ItemsBar';
import { OptionSelect } from '@/components/OptionSelect';
import { Button } from '@/components/ui/button';
import { CrumbMark } from '@/components/ui/breadcrumb';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { Empty } from '@/components/ui/empty';
import { DisplayRow, DisplaySection, FilterChips, Toolbar, type ActiveFilter, type FilterField } from '@/components/ui/toolbar';
import { folderTree, useFolders, type Folder } from '@/folders/model';
import { useIsMobile } from '@/hooks/use-mobile';
import { warmDocs } from '@/lib/prefetch';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { useLeads } from '@/memory/useLeads';
import { useTitleBar } from '@/shell/desktopWindow';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { FIELD, KIND_OPTIONS, NO_FOLDER, STATUS_OPTIONS, TYPE_OPTIONS, keepRow, libraryArgs, readFilters, writeFilters } from './filters';
import { pickOf } from './items';
import { NewMenu, NewStarts } from './NewMenu';
import { AppsSay, Papers, PapersWaiting } from './Papers';
import { SearchResults } from './SearchResults';
import { Shelf } from './Shelf';
import { SORTS, useLibrary, useSort, type Sort } from './useLibrary';
import { useItemMenu } from './useItemMenu';
import { useNew } from './useNew';
import './library-page.css';

const WORDS = { id: FIELD.text, label: 'Text' };

/** The filters in the address, with the words searched for as one of them. */
function useFilters() {
  const [address, setAddress] = useSearchParams();
  const q = address.get(FIELD.text)?.trim() ?? '';
  const filters = useMemo(() => readFilters(address), [address]);
  const set = (next: ActiveFilter[]) =>
    setAddress((now) => writeFilters(now, next, next.find((f) => f.field === FIELD.text)?.values[0] ?? ''), { replace: true });
  return { q, filters, shown: q ? [...filters, { field: FIELD.text, op: 'contains' as const, values: [q] }] : filters, set };
}

/** What Filter offers. A project's folders only inside that project, and the projects only outside one. */
function useFields(projectId: string | undefined, folder: Folder | undefined): FilterField[] {
  const w = useWorkspace();
  const tree = useFolders(projectId);
  return [
    { id: FIELD.kind, label: 'Kind', icon: Layers, values: () => KIND_OPTIONS },
    { id: FIELD.type, label: 'Type', icon: Shapes, single: true, values: () => TYPE_OPTIONS },
    { id: FIELD.status, label: 'Status', icon: CircleDashed, single: true, values: () => STATUS_OPTIONS },
    ...(projectId
      ? []
      : [
          {
            id: FIELD.project,
            label: 'Project',
            icon: BookOpen,
            single: true,
            values: () => w.projects.map((p) => ({ id: p.project._id, label: p.project.name, glyph: <CrumbMark colour={p.project.color} /> })),
          },
        ]),
    ...(projectId && !folder && tree.folders.length
      ? [
          {
            id: FIELD.folder,
            label: 'Folder',
            icon: FolderIcon,
            single: true,
            values: () => [{ id: NO_FOLDER, label: 'Not in a folder' }, ...tree.flat.map(({ folder }) => ({ id: folder._id, label: tree.path(folder._id), icon: FolderIcon }))],
          },
        ]
      : []),
  ];
}

export type LibraryProps = {
  /** What the page is called, and what goes before and after its name. */
  title: ReactNode;
  up?: { label: string; to: string };
  beside?: ReactNode;
  projectId?: Id<'projects'>;
  /** One folder of the project, in place of all of it. */
  folder?: Folder;
  /** Only the apps, in whatever folder they are. */
  apps?: boolean;
  /** More that can be made here, and the page's own menu. */
  extra?: MenuItemSpec[];
  more?: MenuItemSpec[];
  /** Under the items: what else is filed here. */
  after?: ReactNode;
};

/**
 * Pages, tables, canvases, app pages and files: one list, newest first, of a workspace, a project or a folder. A project shows its
 * folders and then what is in none of them. Filtered, searched or across the workspace it is everything, each with its project. The
 * apps have a page of their own as well.
 */
export function Library({ title, up, beside, projectId, folder, apps, extra = [], more, after }: LibraryProps) {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const base = `/w/${workspaceId}${projectId ? `/p/${projectId}` : ''}`;
  const { platform } = useTitleBar();
  const { q, filters, shown, set } = useFilters();
  const [sort, setSort] = useSort();
  const every = useFields(projectId, folder);
  // An app has no type and no status, and its words are its tables', so there is nothing to search in it.
  const fields = apps ? every.filter(({ id }) => id === FIELD.project || id === FIELD.folder) : every;
  const { starts, more: ways, busy, element } = useNew({ projectId, folderId: folder?._id, apps });
  const making = [...ways, ...extra];
  useEffect(warmDocs, []);
  const heading = useRef<HTMLHeadingElement>(null);
  const tools = (
    <div className="library-tools">
      <Toolbar
        filter={{
          find: !apps,
          fields,
          value: shown,
          onChange: set,
          text: WORDS,
          children: (
            <DisplaySection>
              <DisplayRow label="Order by">
                <OptionSelect size="sm" aria-label="Order by" value={sort} onChange={(v) => setSort(v as Sort)} options={SORTS} />
              </DisplayRow>
            </DisplaySection>
          ),
        }}
        more={more?.length ? more : undefined}
      />
      <NewMenu starts={starts} more={making} busy={busy} />
    </div>
  );

  return (
    <div className="library">
      {up && <PageBar up={up} title={folder?.name} under={heading}>{tools}</PageBar>}
      <header className="library-head" data-tauri-drag-region={platform === 'macos' ? 'deep' : undefined}>
        <h1 ref={heading}>{title}</h1>
        {beside}
        {!up && tools}
      </header>
      {shown.length > 0 && (
        <div className="library-chips">
          <FilterChips fields={fields} value={shown} onChange={set} text={WORDS} />
        </div>
      )}
      {q && !apps ? (
        <div className="library-found">
          <SearchResults key={q} projectId={projectId} q={q} />
        </div>
      ) : (
        <Items
          key={JSON.stringify([filters, sort])}
          projectId={projectId}
          folder={folder}
          apps={apps}
          filters={filters}
          sort={sort}
          base={base}
          clear={() => set([])}
          begin={apps ? <NoApps make={starts[0]?.make} /> : starts.length ? <NewStarts starts={starts} busy={busy} /> : undefined}
          after={after}
        />
      )}
      {element}
    </div>
  );
}

/** What an app is, for someone who has none. */
function NoApps({ make }: { make?: () => void }) {
  return (
    <Empty
      line="No apps yet"
      hint="A tracker, a dashboard, a planner: say what you need, and your AI builds it out of your tables."
      action={make && { label: 'New app', onClick: make }}
    />
  );
}

const NOTHING: Says = new Map();

/** How far down each list was when it was last left, for the way Back to it. */
const left = new Map<string, { offset: number; count: number }>();

function Items({
  projectId,
  folder,
  apps,
  filters,
  sort,
  base,
  clear: clearFilters,
  begin,
  after,
}: {
  projectId?: Id<'projects'>;
  folder?: Folder;
  apps?: boolean;
  filters: ActiveFilter[];
  sort: Sort;
  base: string;
  clear: () => void;
  begin?: ReactNode;
  after?: ReactNode;
}) {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const phone = useIsMobile();
  const inProject = useFolders(projectId);
  const everywhere = useMemo(() => folderTree(w.folders), [w.folders]);
  const tree = projectId ? inProject : everywhere;
  const filtered = filters.length > 0;
  const args = useMemo(
    () => ({
      ...libraryArgs(filters, projectId, tree),
      ...(folder && { folderIds: filtered ? ([...tree.within(folder._id)] as Id<'folders'>[]) : [folder._id] }),
      ...(projectId && !folder && !filtered && !apps && { folderId: null }),
      ...(apps && { kinds: ['app' as const] }),
    }),
    [filters, filtered, folder, projectId, tree, apps],
  );
  const keep = useMemo(() => keepRow(filters, tree), [filters, tree]);
  const place = `${base} ${apps ? 'apps' : (folder?._id ?? '')} ${sort} ${JSON.stringify(filters)}`;
  const back = useNavigationType() === NavigationType.Pop;
  const [from] = useState(() => (back ? left.get(place) : undefined));
  const { items: found, loading, all, count, onNeed } = useLibrary({ workspaceId, args, sort, keep, pictures: true, from: from?.count });
  // The apps someone has pinned come first among them.
  const items = useMemo(() => (apps ? [...found].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)) : found), [apps, found]);
  const covered = useMemo(() => items.filter((item) => item.kind === 'app'), [items]);
  const [says, setSays] = useState<Says>(NOTHING);
  const leads = useLeads(projectId, !filtered && !folder && !apps);
  const waiting = loading || !leads;
  const late = useSkeletonDelay(waiting);
  const { menuFor, canEdit, filesIn, approve, dialog } = useItemMenu();
  const { checked, toggle, clear, all: checkAll } = useChecked();
  useEscapeClears(checked.size > 0, clear);

  const picks = useMemo(
    () =>
      new Map(
        items.flatMap((item) => {
          const pick = canEdit(item) ? pickOf(item) : undefined;
          return pick ? [[item.id, pick] as const] : [];
        }),
      ),
    [items, canEdit],
  );
  const order = useMemo(() => [...picks.keys()], [picks]);
  const picked = order.filter((id) => checked.has(id)).map((id) => picks.get(id)!);
  // Every card holds this. A new one for each new order drew them all when one of them changed.
  const inOrder = useRef(order);
  useEffect(() => void (inOrder.current = order), [order]);
  const onPick = useCallback(
    (id: string, range: boolean) => {
      const at = inOrder.current.indexOf(id);
      if (at >= 0) toggle(inOrder.current, at, range);
    },
    [toggle],
  );
  const archived = !!args.archived;
  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const itemsFor = useCallback(
    (id: string) => {
      const item = byId.get(id);
      return item ? menuFor(item, { archived, onSelect: () => onPick(id, false) }) : [];
    },
    [byId, menuFor, archived, onPick],
  );

  const folders = filtered || !projectId || apps ? [] : tree.children(folder?._id);
  const nothing = all && !items.length;
  const reviewing = args.status === 'in_review';

  return (
    <>
      <Shelf folders={folders} base={base} review={!filtered && !folder && !apps ? { workspaceId, projectId } : undefined} />
      {waiting ? (
        late && <PapersWaiting label={apps ? 'Loading apps' : 'Loading docs'} />
      ) : nothing && !leads.length ? (
        filtered ? (
          <Empty texture={false} line={archived ? 'Nothing archived' : 'Nothing matches'} action={{ label: 'Clear filters', onClick: clearFilters }} />
        ) : (
          !after && (begin ?? <Empty line="Nothing here yet" />)
        )
      ) : (
        <AppsSay value={says}>
          <Papers
            label={apps ? 'Apps' : 'Docs'}
            leads={leads}
            items={items}
            count={count}
            start={from?.offset}
            itemsFor={itemsFor}
            onNeed={onNeed}
            onLeave={(offset) => left.set(place, { offset, count: items.length })}
            onPick={onPick}
            selecting={picked.length > 0}
            tapPicks={phone && picked.length > 0}
          >
            {(item) => ({
              workspaceId,
              me: w.me._id,
              sort,
              project: projectId ? undefined : w.projects.find((p) => p.project._id === item.projectId)?.project,
              dragIn: filesIn(item),
              picked: checked.has(item.id),
              pickable: picks.has(item.id),
              action:
                reviewing && item.kind === 'page' && canEdit(item) ? (
                  <Button requiresServer variant="secondary" size="sm" className="paper-approve" onClick={() => void approve(item)}>
                    Approve
                  </Button>
                ) : undefined,
            })}
          </Papers>
        </AppsSay>
      )}
      {apps && <Headlines apps={covered} onSay={setSays} />}
      {nothing && !waiting && leads.length > 0 && begin}
      {all && after}
      {picked.length > 0 && (
        <ItemsBar
          workspaceId={workspaceId}
          label="Selected docs"
          picked={picked}
          shown={order.length}
          onSelectAll={() => checkAll(order)}
          projectId={projectId}
          move={!!projectId}
          archive={!archived && picked.some((p) => p.kind !== 'database')}
          restore={archived}
          remove
          archived={archived}
          onClear={clear}
        />
      )}
      {dialog}
    </>
  );
}
