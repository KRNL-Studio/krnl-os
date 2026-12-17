import { useQuery } from 'convex/react';
import type { FunctionReference, FunctionReturnType } from 'convex/server';
import { useParams } from 'react-router';
import { NotFound } from '@/shell/NotFound';
import { errorCode } from '@/shell/PanelBoundary';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';

/**
 * A database read, or null when what it names is not there (docs/design/kernel-ui-spec.md 3.18). Both backends
 * answer a read of a database that was deleted, or never was, with a `not_found` error rather than a null, so
 * here that error is Not found and not a failure. Issues, docs and boards have no such error: they answer null.
 * Any other error still reaches the page's boundary. useQuery calls all its hooks before it throws, so catching
 * its error keeps the hooks in the same order on every render.
 */
export function useFoundQuery<Query extends FunctionReference<'query'>>(
  query: Query,
  args: Query['_args'],
): FunctionReturnType<Query> | null | undefined {
  try {
    return useQuery(query as FunctionReference<'query'>, args) as FunctionReturnType<Query> | undefined;
  } catch (error) {
    if (errorCode(error) === 'not_found') return null;
    throw error;
  }
}

/**
 * Not found for a database, or for a row of one, under the trail the page would have had: Knowledge, then the
 * database when it is still there. The way back is the nearest thing that is.
 */
export function MissingDatabase({ database }: { database?: { _id: string; name: string } }) {
  const { projectId } = useParams();
  const w = useWorkspace();
  const place = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}`;
  const knowledge = `${place}/docs`;
  const parent = `${place}/databases/${database?._id}`;
  return (
    <div className="flex min-h-(--shell-h) flex-col">
      <NotFound
        kind="record"
        noun={database ? 'row' : 'database'}
        parent={[
          ...(projectId ? [homeCrumb(w, projectId)] : []),
          { label: 'Knowledge', to: knowledge },
          ...(database ? [{ label: database.name, to: parent }] : []),
        ]}
        back={
          database ? { label: `Go to ${database.name}`, href: parent } : { label: 'Go to Knowledge', href: knowledge }
        }
      />
    </div>
  );
}
