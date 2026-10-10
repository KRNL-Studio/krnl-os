/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported schema. */
import { createContext, useContext, useState } from 'react';
import { BlockNoteSchema, BlockNoteEditor, defaultBlockSpecs } from '@blocknote/core';
import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { databaseBlockConfig } from '../../shared/databaseBlock';
import type { ViewConfig } from '../../shared/databases';
import { LinkedViewBoundary } from './LinkedViewBoundary';
import { ViewSkeleton } from '@/databases/ViewSkeleton';
import { DatabaseView, type DatabaseData } from '@/databases/DatabasePage';
import { Button } from '@/components/ui/button';

export const DatabaseBlockContext = createContext<{
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  editable: boolean;
} | null>(null);
function DatabaseBlock({ block, editor }: ReactCustomBlockRenderProps<typeof databaseBlockConfig>) {
  const context = useContext(DatabaseBlockContext);
  const [databaseId, setDatabaseId] = useState('');
  const [search, setSearch] = useState('');
  const picker = useQuery(
    api.databaseLinked.picker,
    context?.editable && !block.props.databaseId ? { workspaceId: context.workspaceId } : 'skip',
  );
  let config: ViewConfig = {};
  try {
    config = JSON.parse(block.props.config);
  } catch {
    /* Invalid imports show the query placeholder. */
  }
  const data = useQuery(
    api.databaseLinked.open,
    context && block.props.databaseId && block.props.viewId
      ? {
          docId: context.docId,
          databaseId: block.props.databaseId as Id<'databases'>,
          viewId: block.props.viewId as Id<'databaseViews'>,
          config,
        }
      : 'skip',
  ) as (DatabaseData & { status: string }) | undefined;
  const source = `${context?.docId}:${block.props.databaseId}:${block.props.viewId}`;
  const [previous, setPrevious] = useState<{
    source: string;
    config: string;
    data: DatabaseData & { status: string };
  }>();
  // Preserve the controls while a block-local configuration query refreshes.
  // A denied/deleted result replaces the snapshot immediately; a new source never reuses it.
  if (
    data?.status === 'ready' &&
    (previous?.source !== source || previous.config !== block.props.config || previous.data !== data)
  )
    setPrevious({ source, config: block.props.config, data });
  else if (previous && (previous.source !== source || (data && data.status !== 'ready'))) setPrevious(undefined);
  const shown =
    data ?? (previous?.source === source && previous.config !== block.props.config ? previous.data : undefined);
  if (!context) return <p>Database view</p>;
  if (!block.props.databaseId) {
    if (!context.editable) return <p className="p-4 text-base text-muted-foreground">Choose a database view.</p>;
    const database = picker?.find((item) => item.database._id === databaseId);
    return (
      <div className="db-linked-picker db-controls" contentEditable={false}>
        <p className="font-medium text-base">Database view</p>
        <input
          aria-label="Find a database"
          placeholder="Find a database"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <select aria-label="Choose database" value={databaseId} onChange={(event) => setDatabaseId(event.target.value)}>
          <option value="">Choose database</option>
          {picker
            ?.filter((item) => item.database.name.toLowerCase().includes(search.toLowerCase()))
            .map((item) => (
              <option key={item.database._id} value={item.database._id}>
                {item.database.name}
              </option>
            ))}
        </select>
        {database && (
          <div className="flex flex-wrap gap-2">
            {database.views.map((view) => (
              <Button
                key={view._id}
                size="sm"
                variant="outline"
                onClick={() =>
                  editor.updateBlock(block, {
                    props: {
                      databaseId: database.database._id,
                      viewId: view._id,
                      config: JSON.stringify(view.config),
                    },
                  })
                }
              >
                {view.name} · {view.type}
              </Button>
            ))}
          </div>
        )}
        {!picker && <p role="status">Loading databases…</p>}
        {picker?.length === 0 && <p>No databases available.</p>}
      </div>
    );
  }
  if (!shown)
    return (
      <div contentEditable={false} className="db-linked-placeholder">
        <ViewSkeleton />
      </div>
    );
  if (shown.status !== 'ready')
    return (
      <div contentEditable={false} className="db-linked-placeholder">
        {shown.status === 'no_access'
          ? 'No access'
          : shown.status === 'missing_view'
            ? 'This view was deleted.'
            : 'View settings need updating.'}
      </div>
    );
  const view = shown.views[0];
  const url = `/w/${shown.database.workspaceId}${shown.database.projectId ? `/p/${shown.database.projectId}` : ''}/databases/${shown.database._id}`;
  return (
    <div contentEditable={false} className="db-linked-view">
      <a href={url} className="text-base font-medium">
        {shown.database.name} · {view.name}
      </a>
      <DatabaseView
        key={`${block.id}:${block.props.databaseId}:${block.props.viewId}`}
        data={shown}
        view={view}
        embedded
        initialSource={{
          ref: api.databaseLinked.open,
          args: { docId: context.docId, databaseId: block.props.databaseId, viewId: block.props.viewId, config },
        }}
        settingsEditable={context.editable}
        onConfig={(next) => {
          if (context.editable) editor.updateBlock(block, { props: { config: JSON.stringify(next) } });
        }}
      />
    </div>
  );
}
const databaseView = createReactBlockSpec(databaseBlockConfig, {
  render: (props) => (
    <LinkedViewBoundary key={`${props.block.props.databaseId}:${props.block.props.viewId}`}>
      <DatabaseBlock {...props} />
    </LinkedViewBoundary>
  ),
  toExternalHTML: ({ block }) => (
    <div data-atlas-database-view={JSON.stringify(block.props)}>
      <a href={block.props.url}>
        {block.props.databaseName || 'Database'} · {block.props.viewName || 'View'}
      </a>
    </div>
  ),
})();
export const atlasDocumentSchema = BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, databaseView } });
// The sync/view libraries accept arbitrary schemas; avoid propagating the full schema type across their boundary.
export type DocumentEditor = BlockNoteEditor<any, any, any>;
