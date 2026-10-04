import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Archive, Copy, Download, MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/shadcn/style.css';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { TitleField } from '@/components/TitleField';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

const Editor = lazy(() => import('./DocEditor').then((m) => ({ default: m.DocEditor })));

export function DocPage() {
  const { projectId, docId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const data = useQuery(api.docs.get, { docId: docId as Id<'docs'> });
  const update = useMutation(api.docs.update);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const isNew = useRef(!!params.get('new')); // read once: the flag is dropped from the URL below
  const [title, setTitle] = useState('');
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const back = `/w/${w.workspace._id}/p/${projectId}/docs`;

  useEffect(() => {
    if (data) setTitle(data.doc.title === 'Untitled' && isNew.current ? '' : data.doc.title);
  }, [data?.doc.title]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new doc opens with the caret in its title, once the doc has loaded.
  const loaded = !!data;
  useEffect(() => {
    if (!loaded || !params.get('new')) return;
    titleRef.current?.focus();
    setParams((p) => {
      p.delete('new');
      return p;
    }, { replace: true });
  }, [params, setParams, loaded]);

  if (data === undefined) return <PageHeader title="Loading…" />;
  if (data === null)
    return (
      <>
        <PageHeader title="Not found" />
        <Empty title="This doc is gone, or you cannot see it" action={<Button variant="outline" render={<Link to={back} />}>Back to docs</Button>} />
      </>
    );

  const { doc, canEdit } = data;
  if (doc.archived) {
    return (
      <>
        <PageHeader title={doc.title} />
        <Empty
          title="This doc is archived"
          action={
            <div className="flex gap-2">
              {canEdit && <Button onClick={() => void update({ docId: doc._id, archived: false })}>Restore it</Button>}
              <Button variant="outline" render={<Link to={back} />}>Back to docs</Button>
            </div>
          }
        >
          It is out of the list, and nobody can edit it until it is restored.
        </Empty>
      </>
    );
  }
  const saveTitle = () => {
    const t = title.trim() || 'Untitled';
    if (t !== doc.title) void update({ docId: doc._id, title: t }).catch((e) => toast.error(errorText(e)));
  };
  const download = () => {
    const blob = new Blob([`# ${doc.title}\n\n${doc.markdown}`], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${doc.title.replace(/[^\w\- ]+/g, '').trim() || 'doc'}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        back={{ to: back, label: 'Back to docs' }}
        crumbs={
          <Link to={back} className="flex items-center gap-1.5 hover:text-foreground">
            <span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />
            {entry.project.name} · Docs
          </Link>
        }
        title={doc.title}
      >
        <span className="hidden text-xs text-muted-foreground sm:inline">
          Edited {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Doc actions" />}>
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void navigator.clipboard.writeText(doc.markdown).then(() => toast.success('Copied as Markdown'))}>
              <Copy /> Copy as Markdown
            </DropdownMenuItem>
            <DropdownMenuItem onClick={download}>
              <Download /> Download .md
            </DropdownMenuItem>
            {canEdit && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={async () => {
                    await update({ docId: doc._id, archived: true }).catch((e) => toast.error(errorText(e)));
                    toast.success('Doc archived');
                    navigate(back);
                  }}
                >
                  <Archive /> Archive
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </PageHeader>
      <main className="mx-auto w-full min-w-0 max-w-3xl flex-1 px-2 py-8 sm:px-6">
        <label htmlFor="doc-title" className="sr-only">Title</label>
        <TitleField
          id="doc-title"
          ref={titleRef}
          value={title}
          readOnly={!canEdit}
          placeholder="Untitled"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              saveTitle();
              document.querySelector<HTMLElement>('.bn-editor')?.focus();
            }
          }}
          className="mb-4 w-full bg-transparent px-3 sm:px-[54px] font-display text-[2rem] leading-[1.1] font-bold tracking-[-0.035em] outline-none placeholder:text-muted-foreground/50 sm:text-[2.6rem]"
        />
        <Suspense fallback={<p className="px-3 sm:px-[54px] text-sm text-muted-foreground">Opening…</p>}>
          <Editor docId={doc._id} editable={canEdit} />
        </Suspense>
      </main>
    </div>
  );
}
