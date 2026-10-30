import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { prefetchBoards } from '@/lib/prefetch';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Plus, Waypoints } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { FolderChip, FolderFilter, FolderPicker } from '@/folders/FolderUI';
import { dragProps, matchesFolder, useFileItem, useFolders } from '@/folders/model';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar } from '@/components/ItemsBar';

export function BoardsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const mobile = useIsMobile();
  const data = useQuery(api.boards.list, { workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> });
  const create = useMutation(api.boards.create);
  useEffect(prefetchBoards, []);
  const navigate = useNavigate();
  const base = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/boards`;
  const tree = useFolders(projectId);
  const fileItem = useFileItem();
  const [folder, setFolder] = useState('all');
  const boards = (data?.boards ?? []).filter((b) => matchesFolder(tree, folder, b.folderId));
  // Ticking several boards to move, archive or delete them together (KOB-146).
  const ids = boards.map((b) => b._id as string);
  const { checked, toggle, clear, all } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const picked = boards.filter((b) => checked.has(b._id)).map((b) => ({ kind: 'board' as const, id: b._id, name: b.name }));

  const make = async () => {
    try {
      const folderId = folder !== 'all' && folder !== 'none' ? (folder as Id<'folders'>) : undefined;
      const id = await create({ workspaceId: w.workspace._id, projectId: projectId as Id<'projects'>, folderId });
      navigate(`${base}/${id}`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  return (
    <>
      <PageHeader trail={[homeCrumb(w, projectId), { label: 'Boards' }]}>
        {projectId && <FolderFilter tree={tree} value={folder} onChange={setFolder} />}
        {data?.canEdit && !mobile && (
          <Button size="sm" onClick={() => void make()}>
            <Plus /> New board
          </Button>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-5xl px-3 py-4">
        {data === undefined ? (
          <p className="text-base text-muted-foreground">Loading…</p>
        ) : data === null ? (
          <Empty title="You cannot see boards here" />
        ) : data.boards.length && !boards.length ? (
          <Empty title="No boards in this folder">
            Pick another folder, or move a board here with its folder button.
          </Empty>
        ) : !data.boards.length ? (
          <Empty
            title="No boards yet"
            action={
              data.canEdit &&
              !mobile && (
                <Button onClick={() => void make()}>
                  <Plus /> Make the first one
                </Button>
              )
            }
          >
            {mobile
              ? 'Create a board on a computer. Once shared, you can explore it by touch and present each card here.'
              : 'A board is an infinite canvas to lay a subject out on with cards, arrows and images, and then present it, one step at a time.'}
          </Empty>
        ) : (
          <ul className="board-library grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-selecting={checked.size ? '' : undefined}>
            {boards.map((b) => (
              <li key={b._id} className="relative" data-select-row>
                <Link
                  to={`${base}/${b._id}`}
                  {...dragProps({ kind: 'board', id: b._id, projectId: projectId! }, data.canEdit && !!projectId)}
                  className="board-library-row group block rounded-xl bg-card p-3 shadow-raised transition-[transform,box-shadow] duration-200 hover:-translate-y-0.5"
                >
                  <BoardThumbnail cards={b.preview} className="board-library-preview mb-3 h-32" />
                  <p className="board-library-title truncate px-1 text-base font-medium tracking-tight">{b.name}</p>
                  <p className="board-library-meta px-1 pb-0.5 text-xs text-muted-foreground">
                    {b.cards} card{b.cards === 1 ? '' : 's'} · {b.updatedBy} ·{' '}
                    {formatDistanceToNowStrict(b.updatedAt, { addSuffix: true })}
                  </p>
                  {folder === 'all' && (
                    <FolderChip tree={tree} folderId={b.folderId} className="mt-1 max-w-full px-1" />
                  )}
                </Link>
                {data.canEdit && projectId && (
                  <FolderPicker
                    compact
                    row={b.name}
                    projectId={projectId}
                    value={b.folderId}
                    onChange={(to) => void fileItem('board', b._id, to)}
                    className="board-folder-picker absolute top-4 right-4 bg-card/90"
                  />
                )}
                {data.canEdit && (
                  <SelectCheck
                    name={b.name}
                    checked={checked.has(b._id)}
                    onCheck={(range) => toggle(ids, ids.indexOf(b._id), range)}
                    className="board-select absolute top-5 left-5"
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {picked.length > 0 && (
          <ItemsBar
            workspaceId={w.workspace._id}
            label="Selected boards"
            picked={picked}
            shown={ids.length}
            onSelectAll={() => all(ids)}
            projectId={projectId}
            move
            archive
            remove
            onClear={clear}
          />
        )}
      </div>
    </>
  );
}

export function BoardThumbnail({
  cards,
  className = 'mb-3 h-32',
}: {
  cards: { x: number; y: number; w: number; h: number; label: string }[];
  className?: string;
}) {
  if (!cards.length)
    return (
      <div className={cn('thumb-dots flex items-center justify-center rounded-lg', className)}>
        <Waypoints className="size-8 text-muted-foreground/60" aria-hidden />
      </div>
    );
  const minX = Math.min(...cards.map((c) => c.x));
  const minY = Math.min(...cards.map((c) => c.y));
  const maxX = Math.max(...cards.map((c) => c.x + c.w));
  const maxY = Math.max(...cards.map((c) => c.y + c.h));
  const width = Math.max(500, maxX - minX + 120);
  const height = Math.max(240, maxY - minY + 100);
  return (
    <svg
      className={cn('thumb-dots w-full rounded-lg', className)}
      viewBox={`${minX - 60} ${minY - 50} ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label="Board card preview"
    >
      {cards.map((card, i) => (
        <g key={i}>
          <rect
            x={card.x}
            y={card.y}
            width={card.w}
            height={card.h}
            rx="14"
            fill="var(--card)"
            stroke="var(--border)"
            strokeWidth="3"
          />
          <text x={card.x + 18} y={card.y + 36} fill="var(--foreground)" fontSize="22" fontWeight="600">
            {card.label}
          </text>
        </g>
      ))}
    </svg>
  );
}
