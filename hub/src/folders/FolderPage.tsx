import { Suspense, useMemo, useState } from 'react';
import { useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { CircleDot, FolderInput, Hash, Link2, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { NewChannel } from '@/chat/NewChannel';
import { StatusGlyph, type StatusKind } from '@/components/StatusGlyph';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { List, ListRow } from '@/components/ui/list-row';
import { Library } from '@/knowledge/Library';
import { copyText } from '@/lib/clipboard';
import { NewIssueDialog } from '@/lib/lazyPages';
import { NotFound } from '@/shell/NotFound';
import { homeCrumb } from '@/shell/crumbs';
import { useCan, useProject, useWorkspace } from '@/shell/workspace';
import { folderMoveItems, useFolderActions } from './FolderUI';
import { dragRef, useFileItem, useFolders, type Folder } from './model';

/** One folder: the library, of what is filed in it. Its folders come first, and its channels and issues last. */
export function FolderPage() {
  const { projectId, folderId } = useParams();
  const w = useWorkspace();
  const folder = useFolders(projectId).byId.get(folderId as Id<'folders'>);
  const docs = `/w/${w.workspace._id}/p/${projectId}/docs`;
  if (!folder)
    return <NotFound kind="record" noun="folder" parent={[homeCrumb(w, projectId), { label: 'Docs', to: docs }]} back={{ label: 'Go to Docs', href: docs }} />;
  // One page for each folder: what is picked, or a dialog that is open, belongs to the folder it was in.
  return <FolderView key={folderId} folder={folder} />;
}

function FolderView({ folder }: { folder: Folder }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { projectId } = folder;
  const { project } = useProject(projectId)!;
  const base = `/w/${w.workspace._id}/p/${projectId}`;
  const parent = useFolders(projectId).byId.get(folder.parentId as Id<'folders'>);
  const up = parent ? { label: parent.name, to: `${base}/f/${parent._id}` } : { label: 'Docs', to: `${base}/docs` };
  const actions = useFolderActions(folder, () => void navigate(up.to, { replace: true }));
  const [making, setMaking] = useState<'issue' | 'channel' | null>(null);
  const canIssue = useCan('issues', 'edit', projectId) && project.status !== 'archived';
  const canChat = useCan('chat', 'edit', projectId);
  const extra: MenuItemSpec[] = [
    ...(canIssue ? [{ id: 'issue', label: 'Issue', icon: CircleDot, onSelect: () => setMaking('issue') }] : []),
    ...(canChat ? [{ id: 'channel', label: 'Channel', icon: Hash, onSelect: () => setMaking('channel') }] : []),
  ];
  const others = useOthers(folder);
  return (
    <>
      <Library
        title={
          <>
            {folder.name}
            {folder.restrictedTo && <Lock className="library-lock" aria-label="Restricted" />}
          </>
        }
        up={up}
        projectId={projectId}
        folder={folder}
        extra={extra}
        more={actions.items}
        after={others.length > 0 && <Others folder={folder} items={others} base={base} may={{ issue: canIssue, channel: canChat }} />}
      />
      {actions.dialogs}
      {making === 'channel' && <NewChannel projectId={projectId} folderId={folder._id} base={`${base}/chat`} onClose={() => setMaking(null)} />}
      {making === 'issue' && (
        <Suspense fallback={null}>
          <NewIssueDialog projectId={projectId} open onOpenChange={(open) => !open && setMaking(null)} defaults={{ folderId: folder._id }} />
        </Suspense>
      )}
    </>
  );
}

/** The channels and issues filed in a folder. They live in Chat and Issues, and are listed here too. */
function useOthers(folder: Folder) {
  const filed = useQuery(api.folders.contents, { projectId: folder.projectId });
  return useMemo(
    () =>
      (filed ?? []).flatMap((item) =>
        item.folderId === folder._id && (item.kind === 'issue' || item.kind === 'channel') ? [{ ...item, kind: item.kind }] : [],
      ),
    [filed, folder._id],
  );
}

function Others({ folder, items, base, may }: { folder: Folder; items: ReturnType<typeof useOthers>; base: string; may: { issue: boolean; channel: boolean } }) {
  const tree = useFolders(folder.projectId);
  const fileItem = useFileItem();
  return (
    <section className="library-others" aria-label={`Channels and issues in ${folder.name}`}>
      <List aria-label={`Channels and issues in ${folder.name}`} columns={['24px']} trailingColumns={['auto']}>
        {items.map(({ kind, id, title, key, status }) => {
          const url = `${base}/${kind === 'issue' ? 'issues' : 'chat'}/${id}`;
          return (
            <ListRow
              key={id}
              href={url}
              lead={[kind === 'issue' ? <StatusGlyph key="s" s={status as StatusKind} /> : <Hash key="s" aria-hidden className="kind-icon" />]}
              title={title || 'Untitled'}
              trailing={key ? [<span key="key" className="font-mono">{key}</span>] : []}
              dragData={may[kind] ? dragRef({ kind, id, projectId: folder.projectId }) : undefined}
              menu={[
                ...(may[kind] ? [{ id: 'move', label: 'Move to', icon: FolderInput, items: folderMoveItems(tree, folder._id, (to) => void fileItem(kind, id, to)) }] : []),
                {
                  id: 'link',
                  label: 'Copy link',
                  icon: Link2,
                  onSelect: () => void copyText(new URL(url, location.origin).href).then((ok) => ok && toast.success('Link copied')),
                },
              ]}
            />
          );
        })}
      </List>
    </section>
  );
}
