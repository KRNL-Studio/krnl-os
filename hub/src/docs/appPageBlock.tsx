/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported spec. */
import { useContext, useMemo, useState, type ReactNode } from 'react';
import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { Link } from 'react-router';
import { AppWindow, ExternalLink, Puzzle } from 'lucide-react';
import { appPageBlockConfig } from '../../shared/databaseBlock';
import { DatabaseBlockContext } from './blockContext';
import type { DocumentEditor } from './databaseBlock';
import { AppPageBody, LiveSpec } from '@/appPages/AppPageBody';
import { useExecuteAction } from '@/appPages/useExecuteAction';
import {
  appPageUrl,
  getAppPage,
  getStoredWidget,
  isGoneError,
  listStoredWidgets,
  type StoredWidget,
} from '@/appPages/core';
import { useAppPages } from '@/appPages/useAppPages';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import {
  IntelligentUiBlock,
  UiErrorBoundary,
  type UiPageSpecV1,
  type UiWidgetBinding,
} from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/OptionSelect';
import { ViewSkeleton } from '@/databases/ViewSkeleton';
import { errorText } from '@/lib/errors';
import '@/databases/record.css';

export type AppPageBlockProps = { pageId: string; blockId: string; widgetId: string; bindings: string };
const empty: AppPageBlockProps = { pageId: '', blockId: '', widgetId: '', bindings: '{}' };

/** Inserts an App Page block after the cursor's block. With no props it is the picker. */
export function insertAppPageBlock(editor: DocumentEditor, props: Partial<AppPageBlockProps> = {}) {
  const cursor = editor.getTextCursorPosition().block;
  editor.insertBlocks([{ type: 'appPage', props: { ...empty, ...props } }], cursor, 'after');
}

/** Why a block shows nothing: calm, in the doc's own words, never a crash. */
function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div contentEditable={false} className="db-linked-placeholder" data-app-page-placeholder>
      {children}
    </div>
  );
}

const GONE = 'This app page is not available. It may have been deleted, or you cannot see it.';
const NO_CORE = 'App pages need the KRNL OS core, and this copy does not have it.';

function Frame({
  title,
  icon,
  to,
  children,
}: {
  title: string;
  icon?: string | null;
  to?: string;
  children: ReactNode;
}) {
  const name = (
    <>
      {icon ? <span aria-hidden>{icon}</span> : <AppWindow aria-hidden />}
      <span>{title}</span>
      {to && <ExternalLink aria-hidden />}
    </>
  );
  return (
    <div contentEditable={false} className="db-linked-view" data-app-page-embed>
      <div className="db-linked-head">
        {to ? (
          <Link to={to} className="db-linked-title" aria-label={`Open ${title}`}>
            {name}
          </Link>
        ) : (
          <span className="db-linked-title">{name}</span>
        )}
      </div>
      <div className="min-w-0 p-3">{children}</div>
    </div>
  );
}

/** A page from Knowledge, live, as far as this reader can read it and its data. */
function EmbeddedPage({ pageId, blockId }: { pageId: string; blockId: string }) {
  const result = useOptionalQuery(getAppPage, { pageId });
  if (result.status === 'loading')
    return (
      <Placeholder>
        <ViewSkeleton />
      </Placeholder>
    );
  if (result.status === 'missing') return <Placeholder>{NO_CORE}</Placeholder>;
  if (result.status === 'error' && !isGoneError(result.error))
    return <Placeholder>{errorText(result.error)}</Placeholder>;
  if (result.status !== 'ok' || !result.value) return <Placeholder>{GONE}</Placeholder>;
  const page = result.value;
  return (
    <Frame title={page.title} icon={page.icon} to={appPageUrl(page)}>
      <AppPageBody page={page} blockId={blockId || undefined} />
    </Frame>
  );
}

function parseBindings(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The page a stored widget is drawn on in a doc: the widget alone, with the bindings the block gives it. */
export function widgetSpec(widget: Pick<StoredWidget, '_id' | 'title'>, bindings: string): UiPageSpecV1 {
  return {
    specVersion: 1,
    id: 'doc_widget',
    title: widget.title,
    embeddable: { allowed: true },
    root: {
      type: 'embedded_widget',
      id: 'widget',
      widgetId: widget._id,
      // Checked with the rest of the spec before anything is drawn.
      bindings: parseBindings(bindings) as Record<string, UiWidgetBinding>,
    },
  };
}

/** A stored widget, in its sandbox, fed only what its bindings name and this reader can read. */
function EmbeddedWidget({ widgetId, bindings, editable }: { widgetId: string; bindings: string; editable: boolean }) {
  const context = useContext(DatabaseBlockContext);
  const result = useOptionalQuery(getStoredWidget, { widgetId });
  const execute = useExecuteAction();
  const widget = result.status === 'ok' ? result.value : null;
  const spec = useMemo(() => (widget ? widgetSpec(widget, bindings) : null), [widget, bindings]);
  const definitions = useMemo(
    () =>
      widget && typeof widget.htmlBundle === 'string'
        ? [{ id: widget._id, manifest: widget.manifest, htmlBundle: widget.htmlBundle }]
        : [],
    [widget],
  );
  if (result.status === 'loading')
    return (
      <Placeholder>
        <ViewSkeleton />
      </Placeholder>
    );
  if (result.status === 'missing') return <Placeholder>{NO_CORE}</Placeholder>;
  if (result.status === 'error' && !isGoneError(result.error))
    return <Placeholder>{errorText(result.error)}</Placeholder>;
  if (!widget || !spec || !context)
    return <Placeholder>This widget is not available. It may have been deleted, or you cannot see it.</Placeholder>;
  return (
    <Frame title={widget.title}>
      <LiveSpec workspaceId={context.workspaceId} spec={spec}>
        {(data) => (
          <IntelligentUiBlock
            spec={spec}
            blockId="widget"
            data={data}
            widgets={definitions}
            onExecuteAction={editable ? execute : undefined}
          />
        )}
      </LiveSpec>
    </Frame>
  );
}

/** What an editor picks from: the App Pages Knowledge lists, and the stored widgets that need no data bound. */
function Picker({ workspaceId, onPick }: { workspaceId: string; onPick: (props: Partial<AppPageBlockProps>) => void }) {
  const pages = useAppPages(workspaceId);
  const widgets = useOptionalQuery(listStoredWidgets, { workspaceId });
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState('');
  if (widgets.status === 'missing') return <Placeholder>{NO_CORE}</Placeholder>;
  const loose = widgets.status === 'ok' ? widgets.value.filter((w) => w.manifest.reads.length === 0) : [];
  const match = (title: string) => title.toLowerCase().includes(search.trim().toLowerCase());
  const options = [
    ...pages.map((p) => ({ value: `page:${p._id}`, label: p.title })),
    ...loose.map((w) => ({ value: `widget:${w._id}`, label: `${w.title} · widget` })),
  ].filter((o) => o.value === chosen || match(o.label));
  const add = () => {
    const [kind, id] = chosen.split(':');
    if (kind === 'page') onPick({ pageId: id });
    else if (kind === 'widget') onPick({ widgetId: id, bindings: '{}' });
  };
  return (
    <div className="db-linked-picker" contentEditable={false} data-app-page-picker>
      <p className="text-sm font-medium">Add an app page</p>
      <Input
        className="max-md:min-h-11"
        aria-label="Find an app page"
        placeholder="Find an app page"
        autoFocus
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <OptionSelect
        className="w-full max-md:min-h-11"
        aria-label="Choose an app page"
        value={chosen}
        onChange={setChosen}
        options={[{ value: '', label: 'Choose an app page' }, ...options]}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={!chosen} onClick={add}>
          Add
        </Button>
        {!pages.length && !loose.length && (
          <span className="text-sm text-muted-foreground">
            No app pages yet. Make one from Knowledge, or ask your agent.
          </span>
        )}
      </div>
      <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
        <Puzzle className="mt-0.5 size-3.5 shrink-0" aria-hidden />A widget that reads data is shown through the app
        page that binds it.
      </p>
    </div>
  );
}

/** What the block shows for its props in the doc it is in: the page, the widget, or for an editor the picker. */
export function AppPageBlockView({
  props,
  onPick,
}: {
  props: AppPageBlockProps;
  onPick: (props: Partial<AppPageBlockProps>) => void;
}) {
  const context = useContext(DatabaseBlockContext);
  if (!context) return <p>App page</p>;
  const { pageId, blockId, widgetId, bindings } = props;
  if (pageId) return <EmbeddedPage pageId={pageId} blockId={blockId} />;
  if (widgetId) return <EmbeddedWidget widgetId={widgetId} bindings={bindings} editable={context.editable} />;
  if (!context.editable) return <Placeholder>No app page has been chosen here yet.</Placeholder>;
  return <Picker workspaceId={context.workspaceId} onPick={onPick} />;
}

function AppPageBlock({ block, editor }: ReactCustomBlockRenderProps<typeof appPageBlockConfig>) {
  return <AppPageBlockView props={block.props} onPick={(props) => editor.updateBlock(block, { props })} />;
}

export const appPage = createReactBlockSpec(appPageBlockConfig, {
  render: (props) => (
    <UiErrorBoundary resetKey={JSON.stringify(props.block.props)} what="block">
      <AppPageBlock {...props} />
    </UiErrorBoundary>
  ),
  // Copied out of the editor, the block says what it was; its page is never read into the copy.
  toExternalHTML: ({ block }) => (
    <div data-atlas-app-page={JSON.stringify(block.props)}>
      <p>{block.props.widgetId ? 'Widget' : 'App page'}</p>
    </div>
  ),
})();
