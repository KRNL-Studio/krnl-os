import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
import { firstOf, type Place } from './adds';
import type { BindingRepair, ResolveContext, UiAsk, UiDataSource, ValueSet } from './resolve';
import type { TabsBlock, UiAction, UiWidgetDefinitionV1 } from './schema';

/** Where an action came from, so the host can log it and scope permissions. */
export type UiActionOrigin =
  | { source: 'block'; blockId: string }
  /** A row filled in on the page. It is on the screen already, so nothing opens it. */
  | { source: 'log'; blockId: string }
  | { source: 'widget'; blockId: string; widgetSlug: string; widgetVersion: string };

export type UiExecuteAction = (action: UiAction, origin: UiActionOrigin) => Promise<void> | void;

export type UiOpenRow = (databaseId: string, rowId: string) => void;

/** Gets the answers to some questions, live, and draws `children` with them. */
export type UiAnswersProps = {
  asks: UiAsk[];
  today: string;
  /** What to draw with until the first answers are in. Without it there is a skeleton. */
  meanwhile?: UiDataSource;
  children: (data: UiDataSource) => ReactNode;
};

/** What the host draws of the page itself, on the app's cover: its own tabs. */
export type UiCoverTabs = { tabs?: TabsBlock; tab?: string };

export type IntelligentUiEnvironment = {
  /** The answers in hand. With `Answers`, each open part of the page has its own. */
  data: UiDataSource;
  /** Where the answers come from when they are not all in the browser already. */
  Answers?: ComponentType<UiAnswersProps>;
  resolve: ResolveContext;
  /** Widgets the page can mount: the spec's own plus any the host's registry adds. */
  widgets: UiWidgetDefinitionV1[];
  /** Runs an action after any confirmation. Without it, buttons that change data are disabled. */
  onExecuteAction?: UiExecuteAction;
  /** Opens a row the page shows, to read or change it. Without it a row is plain text. */
  onOpenRow?: UiOpenRow;
  /** Where a database itself opens, to sort, filter and edit all of it. Without it a block has no link there. */
  databaseHref?: (databaseId: string) => string;
  /** Saves a repaired binding. Without it, the repair card only explains what broke. */
  onRepairBinding?: (repair: BindingRepair) => void | Promise<unknown>;
  /** Saves a number for a widget's unset `value` read. Without it, an unset value only shows as not set. */
  onSetValue?: (set: ValueSet) => void | Promise<unknown>;
  cover?: UiCoverTabs;
  /** Where widgets' sandbox document is served; see SandboxedWidgetProps.sandboxSrc. */
  widgetSandboxSrc?: string | null;
};

export const IntelligentUiContext = createContext<IntelligentUiEnvironment | null>(null);

/** The blocks and buttons of an open part of a page, by the table whose rows they show and add. */
export const PlacesContext = createContext<ReadonlyMap<string, Place>>(new Map());

/** Where a table that is still empty asks for its first row. Undefined once it has one, or where rows cannot be added. */
export function useFirstPlace(databaseId: string | undefined): { blockId: string; button?: Place['button'] } | undefined {
  const { data, resolve, onExecuteAction, onOpenRow } = useIntelligentUi();
  const place = useContext(PlacesContext).get(databaseId ?? '');
  const database = databaseId ? data.getDatabase(databaseId) : undefined;
  if (!place || database?.rowCount !== 0 || !onExecuteAction || !onOpenRow) return undefined;
  return { blockId: firstOf(place, database.properties, resolve.today), button: place.button };
}

export function useIntelligentUi(): IntelligentUiEnvironment {
  const env = useContext(IntelligentUiContext);
  if (!env) throw new Error('Intelligent UI blocks render inside <IntelligentUiPage> or <IntelligentUiBlock>');
  return env;
}
