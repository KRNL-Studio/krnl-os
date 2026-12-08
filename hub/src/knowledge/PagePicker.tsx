import { useDeferredValue, useState } from 'react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { KnowledgeHit, KnowledgePage } from './document';

export function PagePicker({
  workspaceId,
  projectId,
  sameProject = false,
  excludeId,
  label,
  onSelect,
  disabled = false,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  sameProject?: boolean;
  excludeId?: Id<'docs'>;
  label: string;
  onSelect: (hit: KnowledgeHit) => void;
  disabled?: boolean;
}) {
  const [search, setSearch] = useState('');
  const q = useDeferredValue(search.trim());
  return (
    <div className="min-w-0">
      <label className="grid gap-1 text-xs">
        {label}
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search page titles and content"
          disabled={disabled}
        />
      </label>
      {q ? (
        <PagePickerResults
          key={`${workspaceId}:${projectId ?? ''}:${q}`}
          workspaceId={workspaceId}
          projectId={projectId}
          sameProject={sameProject}
          excludeId={excludeId}
          q={q}
          onSelect={onSelect}
          disabled={disabled}
        />
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">Type a title or phrase to find a page.</p>
      )}
    </div>
  );
}

function PagePickerResults({
  workspaceId,
  projectId,
  sameProject,
  excludeId,
  q,
  onSelect,
  disabled,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  sameProject: boolean;
  excludeId?: Id<'docs'>;
  q: string;
  onSelect: (hit: KnowledgeHit) => void;
  disabled: boolean;
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const page = useQuery(api.knowledge.search, {
    workspaceId,
    ...(sameProject && projectId ? { projectId } : { workspace: true }),
    type: 'doc',
    q,
    paginationOpts: { numItems: 30, cursor },
  }) as KnowledgePage<KnowledgeHit> | undefined;
  const hits =
    page?.page.filter(
      (hit) => hit.type === 'doc' && hit.id !== excludeId && (!sameProject || hit.projectId === projectId),
    ) ?? [];
  return (
    <div className="mt-2" aria-live="polite" aria-busy={page === undefined}>
      {page === undefined ? (
        <p className="text-base text-muted-foreground">Searching…</p>
      ) : hits.length ? (
        <ul className="max-h-60 overflow-auto rounded border">
          {hits.map((hit) => (
            <li key={hit.id}>
              <Button
                type="button"
                variant="ghost"
                disabled={disabled}
                className="h-auto min-h-10 w-full justify-start whitespace-normal px-3 py-2 text-left"
                onClick={() => onSelect(hit)}
              >
                <span className="min-w-0">
                  <span className="block break-words">{hit.title}</span>
                  {hit.snippet && (
                    <span className="line-clamp-1 block text-xs font-normal text-muted-foreground">{hit.snippet}</span>
                  )}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-base text-muted-foreground">
          {page.isDone ? 'No matching pages on this page.' : 'No results on this page. Continue searching below.'}
        </p>
      )}
      {(previous.length > 0 || (page && !page.isDone)) && (
        <div className="mt-2 flex justify-between gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={disabled || page === undefined || !previous.length}
            onClick={() => {
              setCursor(previous[previous.length - 1]);
              setPrevious((items) => items.slice(0, -1));
            }}
          >
            Previous
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={disabled || !page || page.isDone}
            onClick={() => {
              if (page) {
                setPrevious((items) => [...items, cursor]);
                setCursor(page.continueCursor);
              }
            }}
          >
            Continue searching
          </Button>
        </div>
      )}
    </div>
  );
}
