import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { prefetchDocs } from '@/lib/prefetch';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { FileText, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { FolderChip, FolderFilter, FolderPicker } from '@/folders/FolderUI';
import { dragProps, matchesFolder, useFileItem, useFolders } from '@/folders/model';

export function DocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const data = useQuery(api.docs.list, { workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> });
  const create = useMutation(api.docs.create);
  const navigate = useNavigate();
  useEffect(prefetchDocs, []);
  const base = `/w/${w.workspace._id}/p/${projectId}/docs`;
  const tree = useFolders(projectId);
  const fileItem = useFileItem();
  const [folder, setFolder] = useState('all');
  const docs = (data?.docs ?? []).filter((d) => matchesFolder(tree, folder, d.folderId));
  const ids = new Set(docs.map((doc) => doc._id));
  const byParent = new Map<string, typeof docs>();
  for (const doc of docs) {
    const parent = doc.parentId && ids.has(doc.parentId) && doc.parentId !== doc._id ? doc.parentId : '';
    byParent.set(parent, [...(byParent.get(parent) ?? []), doc]);
  }

  const renderDoc = (doc: (typeof docs)[number], ancestors = new Set<string>()) => {
    if (ancestors.has(doc._id)) return null;
    const next = new Set(ancestors).add(doc._id);
    const children = byParent.get(doc._id) ?? [];
    return (
      <li key={doc._id} className="relative">
        <Link to={`${base}/${doc._id}`} {...dragProps({ kind: 'doc', id: doc._id, projectId: projectId! }, !!data?.canEdit && !doc.parentId)} className="doc-library-row flex items-start gap-3 px-4 py-3 hover:bg-muted/50">
          <span className="mt-0.5 flex w-6 shrink-0 justify-center text-lg leading-none" aria-hidden>{doc.icon ?? <FileText className="size-5 text-muted-foreground" />}</span>
          <span className="min-w-0 flex-1">
            <span className="doc-library-title block truncate font-medium">{doc.title}</span>
            {doc.excerpt && <span className="doc-library-excerpt mt-0.5 line-clamp-1 block text-sm text-muted-foreground">{doc.excerpt}</span>}
            {!doc.parentId && folder === 'all' && <FolderChip tree={tree} folderId={doc.folderId} className="mt-1 max-w-full" />}
            <span className="mt-1 block truncate text-xs text-muted-foreground sm:hidden">
              {doc.updatedBy.name} · {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
            </span>
          </span>
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
            {doc.updatedBy.name} · {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
          </span>
          {data?.canEdit && !doc.parentId && <span className="w-7 shrink-0" aria-hidden />}
        </Link>
        {data?.canEdit && !doc.parentId && (
          <FolderPicker compact projectId={projectId!} value={doc.folderId} onChange={(to) => void fileItem('doc', doc._id, to)} className="doc-folder-picker absolute top-2.5 right-2" />
        )}
        {children.length > 0 && <ul className="ml-6 border-l border-border">{children.map((child) => renderDoc(child, next))}</ul>}
      </li>
    );
  };

  const newDoc = async () => {
    try {
      const folderId = folder !== 'all' && folder !== 'none' ? (folder as Id<'folders'>) : undefined;
      const id = await create({ workspaceId: w.workspace._id, projectId: projectId as Id<'projects'>, folderId });
      navigate(`${base}/${id}?new=1`);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  return (
    <>
      <PageHeader
        crumbs={<span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />{entry.project.name}</span>}
        title="Docs"
      >
        <FolderFilter tree={tree} value={folder} onChange={setFolder} />
        {data?.canEdit && (
          <Button size="sm" onClick={() => void newDoc()}>
            <Plus /> <span className="max-md:sr-only">New doc</span>
          </Button>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-4xl px-3 py-4">
        {data === undefined ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : data === null ? (
          <Empty title="You cannot see docs here" />
        ) : data.docs.length && !docs.length ? (
          <Empty title="No docs in this folder">Pick another folder, or move a doc here with its folder button.</Empty>
        ) : !data.docs.length ? (
          <Empty title="No docs yet" action={data.canEdit && <Button onClick={() => void newDoc()}><Plus /> Write the first one</Button>}>
            Specs, briefs, scripts, meeting notes. Everyone here, and your agents, can read and edit them together.
          </Empty>
        ) : (
          <ul className="animate-rise divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised">{(byParent.get('') ?? []).map((doc) => renderDoc(doc))}</ul>
        )}
      </div>
    </>
  );
}
