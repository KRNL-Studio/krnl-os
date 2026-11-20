import { useEffect, useMemo, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { prefetchBoards } from '@/lib/prefetch';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { useIsMobile } from '@/hooks/use-mobile';
import { FolderChip, FolderFilter, FolderPicker } from '@/folders/FolderUI';
import { dragProps, matchesFolder, useFileItem, useFolders } from '@/folders/model';
import { BoardThumbnail } from './BoardThumbnail';
import { NewBoardDialog } from './NewBoard';
import type { BoardTemplate } from './templates';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { SelectCheck } from '@/components/SelectionBar';
import { ItemsBar } from '@/components/ItemsBar';

export function BoardsPage() {
  const { projectId } = useParams();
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

  const [choosing, setChoosing] = useState(false);
  const make = () => setChoosing(true);
  // A blank board, or one made from a template (KOB-106), in the folder the list is showing.
  const start = async (template: BoardTemplate | null) => {
    try {
      const folderId = folder !== 'all' && folder !== 'none' ? (folder as Id<'folders'>) : undefined;
      const id = await create({
        workspaceId: w.workspace._id,
        projectId: projectId as Id<'projects'>,
        folderId,
        ...(template ? { name: template.name, board: JSON.stringify(template.make(template.name)) } : {}),
      });
      setChoosing(false);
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
          <Button size="sm" onClick={make}>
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
                <Button variant="outline" onClick={make}>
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
                <Card
                  render={<Link to={`${base}/${b._id}`} />}
                  {...dragProps({ kind: 'board', id: b._id, projectId: projectId! }, data.canEdit && !!projectId)}
                  className="board-library-row group block h-full p-3 transition-colors hover:bg-muted/40"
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
                </Card>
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
      <NewBoardDialog open={choosing} onOpenChange={setChoosing} onPick={start} />
    </>
  );
}
