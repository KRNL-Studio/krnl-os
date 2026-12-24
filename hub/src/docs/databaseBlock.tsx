/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported schema. */
import { Suspense, useContext, useState } from 'react';
import { BlockNoteSchema, BlockNoteEditor, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { useConvex, useQuery } from 'convex/react';
import { ExternalLink, Link2, RotateCcw, Table2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { databaseBlockConfig } from '../../shared/databaseBlock';
import type { ViewConfig } from '../../shared/databases';
import { appPage } from './appPageBlock';
import { DatabaseBlockContext } from './blockContext';
import { LinkedViewBoundary } from './LinkedViewBoundary';
import { mention } from './mention';
import { ViewSkeleton } from '@/databases/ViewSkeleton';
import type { DatabaseData } from '@/databases/DatabasePage';
import { useSelectedTabInView } from '@/databases/tabsInView';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import { DatabaseView, useReady } from '@/lib/lazyPages';
import '@/databases/databases.css';
import '@/databases/record.css';

export { DatabaseBlockContext };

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
  return databaseBlockProps(data.database, view);
}

type LinkedDatabase = { _id: string; name: string; workspaceId: string; projectId?: string | null };

/**
 * The props of a block showing one view of a database, made or linked. Its `url` is the database's page, which a copied
 * or exported block links to, so a linked database must have one as a new one does.
 */
export function databaseBlockProps(
  database: LinkedDatabase,
  view: { _id: string; name: string; config?: unknown },
): DatabaseBlockProps {
  return {
    databaseId: database._id,
    viewId: view._id,
    config: JSON.stringify(view.config ?? {}),
    databaseName: database.name,
    viewName: view.name,
    url: databaseUrl(database),
  };
}

/** Inserts a database block after the cursor's block. With no props it is the unconfigured picker. */
export function insertDatabaseBlock(editor: DocumentEditor, props: Partial<DatabaseBlockProps> = {}) {
  const cursor = editor.getTextCursorPosition().block;
  editor.insertBlocks([{ type: 'databaseView', props: { ...emptyDatabaseBlockProps, ...props } }], cursor, 'after');
}

const databaseUrl = (database: { _id: string; workspaceId: string; projectId?: string | null }) =>
  `/w/${database.workspaceId}${database.projectId ? `/p/${database.projectId}` : ''}/databases/${database._id}`;

function Loading() {
  return (
    <div contentEditable={false} className="db-linked-placeholder">
      <ViewSkeleton />
    </div>
  );
}

function DatabaseBlock({ block, editor }: ReactCustomBlockRenderProps<typeof databaseBlockConfig>) {
  const context = useContext(DatabaseBlockContext);
  const convex = useConvex();
  // The code comes while the rows are asked for, so neither waits for the other.
  const drawable = useReady(DatabaseView, !!block.props.databaseId);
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
  const tabStrip = useSelectedTabInView<HTMLDivElement>(block.props.viewId);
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
              <Button requiresServer variant="ghost" className="db-linked-choice" disabled={creating} onClick={() => void create()}>
                <strong>New inline database</strong>
                <span>An empty table in this project, shown here.</span>
              </Button>
              <Button
                variant="ghost"
                className="db-linked-choice"
                // Focusing the button on press shows the editor toolbar and moves it before click.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setLinking(true)}
              >
                <strong>Link existing database</strong>
                <span>Show a view of a database you can already see.</span>
              </Button>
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
            <Input
              className="max-md:min-h-11"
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
                    variant="secondary"
                    className="max-md:min-h-11"
                    onClick={() => editor.updateBlock(block, { props: databaseBlockProps(chosen.database, view) })}
                  >
                    {view.name}
                    {view.name.toLowerCase() !== view.type && (
                      <span className="font-normal text-subtle-foreground">{view.type}</span>
                    )}
                  </Button>
                ))}
              </div>
            )}
            {!picker && (
              <div className="grid gap-2" aria-hidden>
                <Skeleton className="h-8" />
                <Skeleton className="h-8 w-2/3" />
              </div>
            )}
            {picker?.length === 0 && <p className="text-sm text-muted-foreground">No databases available.</p>}
          </>
        )}
      </div>
    );
  }
  if (!shown) return <Loading />;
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
  if (!drawable) return <Loading />;
  const view = shown.views[0];
  const url = databaseUrl(shown.database);
  const savedViews = tabs?.views ?? [];
  const saved = savedViews.find((item) => item._id === block.props.viewId);
  const differs = !!saved && JSON.stringify(saved.config ?? {}) !== block.props.config;
  const switchView = (next: (typeof savedViews)[number]) =>
    editor.updateBlock(block, {
      props: { viewId: next._id, viewName: next.name, config: JSON.stringify(next.config ?? {}) },
    });
  // The view bar starts with the database's name, a link to its page, then the saved views as tabs.
  const head = (
    <div className="db-linked-head">
      <a href={url} className="db-linked-title" aria-label={`Open ${shown.database.name} database`}>
        <Table2 aria-hidden />
        <span>{shown.database.name}</span>
        <ExternalLink aria-hidden />
      </a>
      {savedViews.length > 1 ? (
        <Tabs
          value={view._id}
          onValueChange={(next) => {
            const item = savedViews.find((v) => v._id === next);
            if (item) switchView(item);
          }}
          className="min-w-0"
        >
          <TabsList
            ref={tabStrip}
            variant="line"
            aria-label="Database views"
            className="max-w-full justify-start overflow-x-auto [scrollbar-width:none] group-data-horizontal/tabs:h-9"
          >
            {savedViews.map((item) => (
              <TabsTrigger key={item._id} value={item._id} className="flex-none">
                {item.name}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      ) : (
        <span className="min-w-0 truncate text-sm text-muted-foreground">{view.name}</span>
      )}
    </div>
  );
  return (
    <div contentEditable={false} className="db-linked-view">
      {differs && (
        <div className="db-linked-note" role="status">
          <Link2 className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0">
            Filters and sorts here apply only to this block. The database view is unchanged.
          </span>
          <Button
            variant="ghost"
            size="xs"
            className="ml-auto"
            onClick={() => editor.updateBlock(block, { props: { config: JSON.stringify(saved?.config ?? {}) } })}
          >
            <RotateCcw aria-hidden />
            Reset to view
          </Button>
        </div>
      )}
      <DatabaseView
        key={`${block.id}:${block.props.databaseId}:${block.props.viewId}`}
        data={shown}
        view={view}
        embedded
        tabs={head}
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
      <Suspense fallback={<Loading />}>
        <DatabaseBlock {...props} />
      </Suspense>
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
  blockSpecs: { ...defaultBlockSpecs, databaseView, appPage },
  inlineContentSpecs: { ...defaultInlineContentSpecs, mention },
});
// The sync/view libraries accept arbitrary schemas; avoid propagating the full schema type across their boundary.
export type DocumentEditor = BlockNoteEditor<any, any, any>;
