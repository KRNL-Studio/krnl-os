/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported schema. */
import { createContext, useContext, useState } from 'react';
import { BlockNoteSchema, BlockNoteEditor, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { ExternalLink, Link2, Plus, RotateCcw, Table2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { databaseBlockConfig } from '../../shared/databaseBlock';
import type { ViewConfig } from '../../shared/databases';
import { LinkedViewBoundary } from './LinkedViewBoundary';
import { mention } from './mention';
import { ViewSkeleton } from '@/databases/ViewSkeleton';
import { DatabaseView, type DatabaseData } from '@/databases/DatabasePage';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import '@/databases/record.css';

export const DatabaseBlockContext = createContext<{
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  editable: boolean;
} | null>(null);

/** The block's props. An empty `databaseId` and `viewId` is the unconfigured placeholder. */
export type DatabaseBlockProps = {
  databaseId: string;
  viewId: string;
  config: string;
  databaseName: string;
  viewName: string;
  url: string;
};
export const emptyDatabaseBlockProps: DatabaseBlockProps = {
  databaseId: '',
  viewId: '',
  config: '{}',
  databaseName: '',
  viewName: '',
  url: '',
};

/**
 * Creates a new database for a page and returns the block props that show its first table view.
 * The database lives in the page's project, and the block shows it inline. Use it from the slash
 * menu, then insert the props with `insertDatabaseBlock`.
 */
export async function createInlineDatabase(
  client: ReturnType<typeof useConvex>,
  input: { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'> | null; name?: string },
): Promise<DatabaseBlockProps> {
  const name = input.name?.trim() || 'Untitled database';
  const databaseId = await client.mutation(api.databases.create, {
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    name,
  });
  const data = await client.query(api.databases.get, { databaseId });
  const view = data.views[0];
  return {
    databaseId,
    viewId: view._id,
    config: JSON.stringify(view.config ?? {}),
    databaseName: data.database.name,
    viewName: view.name,
    url: databaseUrl(data.database),
  };
}

/** Inserts a database block after the cursor's block. With no props it is the unconfigured picker. */
export function insertDatabaseBlock(editor: DocumentEditor, props: Partial<DatabaseBlockProps> = {}) {
  const cursor = editor.getTextCursorPosition().block;
  editor.insertBlocks([{ type: 'databaseView', props: { ...emptyDatabaseBlockProps, ...props } }], cursor, 'after');
}

const databaseUrl = (database: { _id: string; workspaceId: string; projectId?: string | null }) =>
  `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}/databases/${database._id}`;

function DatabaseBlock({ block, editor }: ReactCustomBlockRenderProps<typeof databaseBlockConfig>) {
  const context = useContext(DatabaseBlockContext);
  const convex = useConvex();
  const add = useMutation(api.databases.rowsAdd);
  const [databaseId, setDatabaseId] = useState('');
  const [search, setSearch] = useState('');
  const [linking, setLinking] = useState(false);
  const [creating, setCreating] = useState(false);
  const picker = useQuery(
    api.databaseLinked.picker,
    context?.editable && !block.props.databaseId ? { workspaceId: context.workspaceId } : 'skip',
  );
  const doc = useQuery(api.docs.get, context && !block.props.databaseId ? { docId: context.docId } : 'skip');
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
  // The other views of a database are listed only to editors; viewers see the view they were given.
  const tabs = useQuery(
    api.databases.get,
    context?.editable && block.props.databaseId && data?.status === 'ready'
      ? { databaseId: block.props.databaseId as Id<'databases'> }
      : 'skip',
  );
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
    const chosen = picker?.find((item) => item.database._id === databaseId);
    const create = async () => {
      setCreating(true);
      try {
        const props = await createInlineDatabase(convex, {
          workspaceId: context.workspaceId,
          projectId: doc?.doc.projectId ?? null,
        });
        editor.updateBlock(block, { props });
      } catch (error) {
        toast.error(errorText(error));
      } finally {
        setCreating(false);
      }
    };
    return (
      <div className="db-linked-picker" contentEditable={false}>
        {!linking ? (
          <>
            <p className="text-sm font-medium">Add a database</p>
            <div className="db-linked-picker-choices">
              <button type="button" className="db-linked-choice" disabled={creating} onClick={() => void create()}>
                <strong>{creating ? 'Creating…' : 'New inline database'}</strong>
                <span>An empty table in this project, shown here.</span>
              </button>
              <button
                type="button"
                className="db-linked-choice"
                // Focusing the button on press shows the editor toolbar and moves it before click.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setLinking(true)}
              >
                <strong>Link existing database</strong>
                <span>Show a view of a database you can already see.</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <p className="text-sm font-medium">Link existing database</p>
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setLinking(false)}>
                Back
              </Button>
            </div>
            <input
              className="db-cell-input max-md:min-h-11"
              aria-label="Find a database"
              placeholder="Find a database"
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <OptionSelect
              className="w-full max-md:min-h-11"
              aria-label="Choose database"
              value={databaseId}
              onChange={setDatabaseId}
              options={[
                { value: '', label: 'Choose database' },
                // The chosen database stays in the list when the search hides it, so the trigger keeps its name.
                ...(picker ?? [])
                  .filter(
                    (item) =>
                      item.database._id === databaseId ||
                      item.database.name.toLowerCase().includes(search.toLowerCase()),
                  )
                  .map((item) => ({ value: item.database._id, label: item.database.name })),
              ]}
            />
            {chosen && (
              <div className="flex flex-wrap gap-2">
                {chosen.views.map((view) => (
                  <Button
                    key={view._id}
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    onClick={() =>
                      editor.updateBlock(block, {
                        props: {
                          databaseId: chosen.database._id,
                          viewId: view._id,
                          config: JSON.stringify(view.config),
                          databaseName: chosen.database.name,
                          viewName: view.name,
                        },
                      })
                    }
                  >
                    {view.name} · {view.type}
                  </Button>
                ))}
              </div>
            )}
            {!picker && (
              <p role="status" className="text-sm text-muted-foreground">
                Loading databases…
              </p>
            )}
            {picker?.length === 0 && <p className="text-sm text-muted-foreground">No databases available.</p>}
          </>
        )}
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
  const url = databaseUrl(shown.database);
  const savedViews = tabs?.views ?? [];
  const saved = savedViews.find((item) => item._id === block.props.viewId);
  const differs = !!saved && JSON.stringify(saved.config ?? {}) !== block.props.config;
  const switchView = (next: (typeof savedViews)[number]) =>
    editor.updateBlock(block, {
      props: { viewId: next._id, viewName: next.name, config: JSON.stringify(next.config ?? {}) },
    });
  const addRow = () => {
    void add({ databaseId: shown.database._id, rows: [{}] }).catch((error) => toast.error(errorText(error)));
  };
  return (
    <div contentEditable={false} className="db-linked-view">
      <div className="db-linked-head">
        <a href={url} className="db-linked-title" aria-label={`Open ${shown.database.name} database`}>
          <Table2 aria-hidden />
          <span>{shown.database.name}</span>
          <ExternalLink aria-hidden />
        </a>
        {savedViews.length > 1 ? (
          <div className="db-linked-tabs" role="tablist" aria-label="Database views">
            {savedViews.map((item) => (
              <button
                key={item._id}
                type="button"
                role="tab"
                aria-selected={item._id === view._id}
                className="db-linked-tab"
                onClick={() => switchView(item)}
              >
                {item.name}
              </button>
            ))}
          </div>
        ) : (
          <span className="min-w-0 truncate text-sm text-ink-600">{view.name}</span>
        )}
        {context.editable && (
          <div className="db-linked-actions">
            <Button size="sm" variant="ghost" onClick={addRow} aria-label={`New row in ${shown.database.name}`}>
              <Plus />
              New
            </Button>
          </div>
        )}
      </div>
      {differs && (
        <div className="db-linked-note" role="status">
          <Link2 className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0">
            Filters and sorts here apply only to this block. The database view is unchanged.
          </span>
          <button
            type="button"
            className="ml-auto inline-flex items-center gap-1"
            onClick={() => editor.updateBlock(block, { props: { config: JSON.stringify(saved?.config ?? {}) } })}
          >
            <RotateCcw className="size-3" aria-hidden />
            Reset to view
          </button>
        </div>
      )}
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
export const atlasDocumentSchema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, databaseView },
  inlineContentSpecs: { ...defaultInlineContentSpecs, mention },
});
// The sync/view libraries accept arbitrary schemas; avoid propagating the full schema type across their boundary.
export type DocumentEditor = BlockNoteEditor<any, any, any>;
