import { useEffect, useMemo, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { Archive, Ellipsis, Folder as FolderIcon, FolderInput, Plus, SquareArrowOutUpRight } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { prefetchBoards } from '@/lib/prefetch';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { Hint } from '@/components/Hint';
import { Skeleton } from '@/components/ui/skeleton';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ContextMenu, MenuPopup, MenuSheet, useMenuAsSheet, type MenuItemSpec } from '@/components/ui/context-menu';
import { FilterChips, Toolbar, type ActiveFilter, type FilterField } from '@/components/ui/toolbar';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { QueryState } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { useIsMobile } from '@/hooks/use-mobile';
import { folderMoveItems } from '@/folders/FolderUI';
import { dragProps, useFileItem, useFolders, type FolderTree } from '@/folders/model';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar } from '@/components/ItemsBar';
import { BoardThumbnail } from './BoardThumbnail';
import { NewBoardDialog } from './NewBoard';
import { boardFacts, chosenFolder, keepBoard, BOARD_FIELD, NO_FOLDER } from './listModel';
import type { BoardTemplate } from './templates';
import './boards.css';

type BoardMeta = {
  _id: Id<'boards'>;
  name: string;
  cards: number;
  updatedAt: number;
  folderId?: Id<'folders'>;
  preview: { x: number; y: number; w: number; h: number; label: string }[];
};

/**
 * A project's boards (docs/design/kernel-ui-spec.md 7, Boards): a grid of cards at list width, each a thumbnail, its
 * name and "6 cards · 2h". The header holds Filter (folder and name) and "New board"; a card's "⋯", its right click
 * and a long press open one menu (open, move to a folder, archive), and ticked cards share the selection bar.
 */
export function BoardsPage() {
  const { projectId } = useParams();
  // One project route stays mounted when you move to another project's Boards, so the list is keyed by its project:
  // its filters, ticked boards and the template picker start empty in each project, as Docs does.
  return <BoardsList key={projectId ?? ''} projectId={projectId} />;
}

function BoardsList({ projectId }: { projectId: string | undefined }) {
  const w = useWorkspace();
  const mobile = useIsMobile();
  const backend = useConvex();
  const listArgs = useMemo(
    () => ({ workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> }),
    [w.workspace._id, projectId],
  );
  const data = useQuery(api.boards.list, listArgs);
  // Edits made in the minute after a board's last notice send none of their own (KOB-158).
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) backend.refresh(api.boards.list, listArgs);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [backend, listArgs]);
  const create = useMutation(api.boards.create);
  const update = useMutation(api.boards.update);
  useEffect(prefetchBoards, []);
  const navigate = useNavigate();
  const base = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/boards`;
  const tree = useFolders(projectId);
  const fileItem = useFileItem();
  const [filters, setFilters] = useState<ActiveFilter[]>([]);
  const all: BoardMeta[] = useMemo(() => data?.boards ?? [], [data]);
  const boards = all.filter((b) => keepBoard(filters, tree, b));
  // Ticking several boards to move, archive or delete them together (KOB-146).
  const ids = boards.map((b) => b._id as string);
  const { checked, toggle, clear, all: selectAll } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const picked = boards
    .filter((b) => checked.has(b._id))
    .map((b) => ({ kind: 'board' as const, id: b._id, name: b.name }));
  const canEdit = !!data?.canEdit;

  const [choosing, setChoosing] = useState(false);
  // A blank board, or one made from a template (KOB-106), in the folder the list is showing.
  const start = async (template: BoardTemplate | null) => {
    try {
      const id = await create({
        workspaceId: w.workspace._id,
        projectId: projectId as Id<'projects'>,
        folderId: chosenFolder(filters),
        ...(template ? { name: template.name, board: JSON.stringify(template.make(template.name)) } : {}),
      });
      setChoosing(false);
      navigate(`${base}/${id}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  // Archived at once, with Undo (spec 3.11): restoring is the same update.
  const archive = async (b: BoardMeta) => {
    try {
      await update({ boardId: b._id, archived: true });
      toast('Board archived', {
        duration: 8000,
        action: {
          label: 'Undo',
          onClick: () => void update({ boardId: b._id, archived: false }).catch((e) => toast.error(errorText(e))),
        },
      });
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const fields: FilterField[] = [
    ...(projectId && tree.folders.length
      ? [
          {
            id: BOARD_FIELD.folder,
            label: 'Folder',
            icon: FolderIcon,
            single: true,
            values: () => [
              { id: NO_FOLDER, label: 'Not in a folder' },
              ...tree.flat.map(({ folder }) => ({ id: folder._id, label: tree.path(folder._id), icon: FolderIcon })),
            ],
          },
        ]
      : []),
  ];
  const text = { id: BOARD_FIELD.text, label: 'Name' };

  const menuFor = (b: BoardMeta): MenuItemSpec[] => [
    { id: 'open', label: 'Open', icon: SquareArrowOutUpRight, onSelect: () => void navigate(`${base}/${b._id}`) },
    ...(canEdit && projectId && tree.folders.length
      ? [
          {
            id: 'move',
            label: 'Move to',
            icon: FolderInput,
            items: folderMoveItems(tree, b.folderId, (to) => void fileItem('board', b._id, to)),
          },
        ]
      : []),
    ...(canEdit
      ? [
          { separator: true } as const,
          { id: 'archive', label: 'Archive', icon: Archive, onSelect: () => void archive(b) },
        ]
      : []),
  ];

  const trail = [homeCrumb(w, projectId), { label: 'Boards' }];

  return (
    <>
      <PageHeader
        trail={trail}
        actions={
          <Toolbar
            filter={{ fields, value: filters, onChange: setFilters, text }}
            action={
              canEdit && !mobile ? { label: 'New board', icon: Plus, onClick: () => setChoosing(true) } : undefined
            }
          />
        }
        chips={
          filters.length ? <FilterChips fields={fields} value={filters} onChange={setFilters} text={text} /> : undefined
        }
      />
      <PageBody width="list">
        <QueryState
          data={data}
          isEmpty={(d) => d === null || !d.boards.length}
          skeleton={<BoardsSkeleton />}
          empty={
            data === null ? (
              <Empty line="You cannot see boards here" />
            ) : (
              <Empty
                line="No boards yet"
                action={
                  canEdit && !mobile ? { label: 'New board', icon: Plus, onClick: () => setChoosing(true) } : undefined
                }
              />
            )
          }
        >
          {() =>
            boards.length ? (
              <ul aria-label="Boards" className="board-grid" data-selecting={checked.size ? '' : undefined}>
                {boards.map((b) => (
                  <BoardTile
                    key={b._id}
                    board={b}
                    href={`${base}/${b._id}`}
                    tree={tree}
                    showFolder={!filters.some((f) => f.field === BOARD_FIELD.folder)}
                    menu={menuFor(b)}
                    drag={canEdit && !!projectId ? projectId : undefined}
                    picked={checked.has(b._id)}
                    onPick={canEdit ? (range) => toggle(ids, ids.indexOf(b._id), range) : undefined}
                  />
                ))}
              </ul>
            ) : (
              <Empty
                line={
                  filters.every((f) => f.field === BOARD_FIELD.folder) ? 'No boards in this folder' : 'No boards match'
                }
                action={{ label: 'Clear filters', onClick: () => setFilters([]) }}
                texture={false}
              />
            )
          }
        </QueryState>
        {picked.length > 0 && (
          <ItemsBar
            workspaceId={w.workspace._id}
            label="Selected boards"
            picked={picked}
            shown={ids.length}
            onSelectAll={() => selectAll(ids)}
            projectId={projectId}
            move
            archive
            remove
            onClear={clear}
          />
        )}
      </PageBody>
      <NewBoardDialog open={choosing} onOpenChange={setChoosing} onPick={start} />
    </>
  );
}

/** One board in the grid: the card is a link, and the tick box and "⋯" sit over its thumbnail beside it. */
function BoardTile({
  board,
  href,
  tree,
  showFolder,
  menu,
  drag,
  picked,
  onPick,
}: {
  board: BoardMeta;
  href: string;
  tree: FolderTree;
  showFolder: boolean;
  menu: MenuItemSpec[];
  /** The project a board can be dragged into a folder of, when it can be. */
  drag?: string;
  picked: boolean;
  onPick?: (range: boolean) => void;
}) {
  const folder = showFolder && board.folderId ? tree.byId.get(board.folderId)?.name : undefined;
  return (
    <li className="board-tile relative" data-select-row data-picked={picked ? '' : undefined}>
      <ContextMenu items={menu}>
        <Link
          to={href}
          aria-label={board.name}
          className="board-card block overflow-hidden"
          {...dragProps({ kind: 'board', id: board._id, projectId: drag ?? '' }, !!drag)}
        >
          <BoardThumbnail cards={board.preview} className="h-35 border-b border-border" />
          <span className="board-facts block px-3 pt-2 pb-2.5">
            <span className="block truncate text-sm font-medium text-foreground">{board.name}</span>
            <span className="mt-0.5 block truncate text-xs text-subtle-foreground tabular-nums">
              {[folder, boardFacts(board.cards, board.updatedAt)].filter(Boolean).join(' · ')}
            </span>
          </span>
        </Link>
      </ContextMenu>
      {onPick && (
        <span className="board-over board-select absolute top-2 left-2 flex size-6 items-center justify-center rounded-xs bg-popover shadow-(--elev-1)">
          <SelectCheck name={board.name} checked={picked} onCheck={onPick} />
        </span>
      )}
      <BoardMore name={board.name} items={menu} />
    </li>
  );
}

/** The card's "⋯": the same items as its right click; on a phone, past six, a sheet. */
function BoardMore({ name, items }: { name: string; items: MenuItemSpec[] }) {
  const asSheet = useMenuAsSheet(items);
  const [open, setOpen] = useState(false);
  const label = `More actions for ${name}`;
  const trigger = (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      className="bg-popover shadow-(--elev-1) hover:bg-popover"
      onClick={asSheet ? () => setOpen(true) : undefined}
    >
      <Ellipsis aria-hidden />
    </Button>
  );
  return (
    <span className="board-over board-more absolute top-2 right-2" data-open={open ? '' : undefined}>
      {asSheet ? (
        <>
          <Hint label="More actions">{trigger}</Hint>
          <MenuSheet items={items} open={open} onOpenChange={setOpen} />
        </>
      ) : (
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <Hint label="More actions">
            <DropdownMenuTrigger render={trigger} />
          </Hint>
          <MenuPopup items={items} width="sm" />
        </DropdownMenu>
      )}
    </span>
  );
}

/** Six cards in the grid's own shape while the list loads. */
function BoardsSkeleton() {
  return (
    <div className="board-grid" aria-busy>
      <span className="sr-only">Loading boards</span>
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="board-card overflow-hidden" aria-hidden>
          <div className="board-thumb h-35 border-b border-border" />
          <div className="space-y-2 px-3 pt-3 pb-3">
            <Skeleton className="h-2.5" style={{ width: ['55%', '70%', '40%', '85%'][i % 4] }} />
            <Skeleton className="h-2.25 w-1/4" />
          </div>
        </div>
      ))}
    </div>
  );
}
