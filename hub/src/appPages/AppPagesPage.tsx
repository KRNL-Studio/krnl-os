import { useParams } from 'react-router';
import { AppWindow, Pin, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { useSkeletonDelay } from '@/shell/QueryState';
import { Updated, LEAD, TRAIL } from '@/knowledge/rows';
import { errorText } from '@/lib/errors';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useShellActions, useWorkspace } from '@/shell/workspace';
import { appPagePlaces } from './places';
import { appPageUrl, knowledgePages, listAppPages, type AppPageSummary } from './core';
import { useAppPages } from './useAppPages';
import { useOptionalQuery } from './useOptionalQuery';

/**
 * A project's Apps tab (docs/design/kernel-ui-spec.md 4.2): the App Pages agents made for it, pinned ones first, then
 * the newest. Each opens on its own route. A page that lives inside a doc is read there, so it is not listed.
 */
export function AppPagesPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const result = useOptionalQuery(listAppPages, { workspaceId: w.workspace._id, ...(projectId ? { projectId } : {}) });
  const late = useSkeletonDelay(result.status === 'loading');
  const pages = result.status === 'ok' ? knowledgePages(result.value) : [];
  const { newAppPage } = useShellActions();
  // Made here, in this project, by whoever may edit its docs.
  const canMake = result.status === 'ok' && appPagePlaces(w).some((p) => p.value === (projectId ?? ''));
  const make = () => newAppPage(projectId ? { projectId } : {});
  return (
    <>
      <PageHeader
        trail={[homeCrumb(w, projectId), { label: 'Apps' }]}
        actions={
          canMake && (
            <Button size="sm" variant="ghost" onClick={make}>
              <Plus />
              New app page
            </Button>
          )
        }
      />
      <PageBody width="list">
        {result.status === 'loading' ? (
          late ? (
            <ListSkeleton rows={4} columns={LEAD} trailingColumns={TRAIL} />
          ) : null
        ) : result.status === 'missing' ? (
          <Empty line="App pages need the KRNL OS core, and this copy does not have it" />
        ) : result.status === 'error' ? (
          <Empty line={errorText(result.error)} />
        ) : pages.length ? (
          <AppPagesList pages={pages} label="App pages" />
        ) : (
          <Empty
            line="No app pages yet"
            hint="An agent makes one when you ask it for a dashboard or tracker here."
            action={canMake ? { label: 'New app page', icon: Plus, onClick: make } : undefined}
          />
        )}
      </PageBody>
    </>
  );
}

/**
 * The App Pages that belong to no project, above the workspace's own Knowledge list: they have no Apps tab to live
 * in. Nothing while there are none, or on a backend without App Pages.
 */
export function WorkspaceAppPages({ workspaceId }: { workspaceId: string }) {
  const pages = useAppPages(workspaceId).filter((p) => !p.projectId);
  if (!pages.length) return null;
  return <AppPagesList pages={pages} label="App pages" heading className="mb-4" />;
}

/** App Pages as rows: the page's own icon, its title, Pinned, and when it last changed. */
export function AppPagesList({
  pages,
  label,
  heading,
  className,
}: {
  pages: readonly AppPageSummary[];
  label: string;
  /** A group label over the rows, where they sit above another list. */
  heading?: boolean;
  className?: string;
}) {
  return (
    <List aria-label={label} columns={LEAD} trailingColumns={TRAIL} className={className}>
      {heading && <ListGroup label={label} count={pages.length} />}
      {pages.map((p) => (
        <ListRow
          key={p._id}
          href={appPageUrl(p)}
          lead={[
            p.icon ? (
              <span key="i" className="flex size-4 items-center justify-center text-sm leading-none" aria-hidden>
                {p.icon}
              </span>
            ) : (
              <AppWindow key="i" className="size-4 text-faint-foreground" aria-hidden />
            ),
          ]}
          title={p.title}
          meta={
            p.pinned ? (
              <span className="inline-flex items-center gap-1">
                <Pin className="size-3" aria-hidden />
                Pinned
              </span>
            ) : undefined
          }
          trailing={[<Updated key="t" at={p.updatedAt} />]}
        />
      ))}
    </List>
  );
}
