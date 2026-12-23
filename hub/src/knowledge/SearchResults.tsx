import { useMemo } from 'react';
import { usePaginatedQuery } from 'convex/react';
import { CircleDot, Hash, ListChecks } from 'lucide-react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { folderTree } from '@/folders/model';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { KindIcon } from './KindIcon';
import { hitPreview, type KnowledgeHit } from './document';

const HIT = {
  doc: { label: 'Page', icon: <KindIcon kind="page" /> },
  row: { label: 'Row', icon: <KindIcon kind="table" /> },
  board: { label: 'Canvas', icon: <KindIcon kind="canvas" /> },
  issue: { label: 'Issue', icon: <CircleDot aria-hidden className="kind-icon" /> },
  message: { label: 'Message', icon: <Hash aria-hidden className="kind-icon" /> },
  decision: { label: 'Decision', icon: <ListChecks aria-hidden className="kind-icon" /> },
};
const kindOf = (hit: KnowledgeHit) => HIT[hit.docType === 'decision' ? 'decision' : hit.type];

/** The core stops looking here. */
const MOST = 500;

/** What the words were found in, by title and by text: pages, decisions, rows, canvases, issues and messages, with the line that matched. */
export function SearchResults({ projectId, q }: { projectId?: Id<'projects'>; q: string }) {
  const w = useWorkspace();
  const folders = useMemo(() => folderTree(w.folders), [w.folders]);
  const { results, status, loadMore } = usePaginatedQuery(
    api.knowledge.search,
    { workspaceId: w.workspace._id, q, ...(projectId ? { projectId } : { workspace: true }) },
    { initialNumItems: 40 },
  );
  const hits = results as KnowledgeHit[];
  const loading = status === 'LoadingFirstPage';
  const late = useSkeletonDelay(loading);
  if (loading) return late ? <ListSkeleton density="two-line" rows={6} columns={['24px']} /> : null;
  if (!hits.length) return <Empty texture={false} line={`Nothing has “${q}” in it`} />;
  return (
    <>
      <List aria-label="Search results" density="two-line" columns={['24px']}>
        {hits.map((hit) => {
          const project = projectId ? undefined : w.projects.find((p) => p.project._id === hit.projectId)?.project.name;
          const folder = hit.folderId && folders.byId.has(hit.folderId) ? folders.path(hit.folderId) : undefined;
          return (
            <ListRow
              key={`${hit.type}:${hit.id}`}
              href={hit.url}
              lead={[kindOf(hit).icon]}
              title={hit.title || 'Untitled'}
              meta={[kindOf(hit).label, project, folder].filter(Boolean).join(', ')}
              secondary={hitPreview(hit.snippet) || undefined}
            />
          );
        })}
      </List>
      {status === 'Exhausted' && hits.length >= MOST && <p className="library-more">Search stopped after {MOST} matches. Add a word to narrow it.</p>}
      {status === 'CanLoadMore' && (
        <Button variant="secondary" className="library-more" onClick={() => loadMore(40)}>
          Show more
        </Button>
      )}
    </>
  );
}
