import { createContext, useContext } from 'react';
import type { BindingRepair, ResolveContext, UiDataSource, ValueSet } from './resolve';
import type { UiAction, UiWidgetDefinitionV1 } from './schema';

/** Where an action came from, so the host can log it and scope permissions. */
export type UiActionOrigin =
  | { source: 'block'; blockId: string }
  | { source: 'widget'; blockId: string; widgetSlug: string; widgetVersion: string };

export type UiExecuteAction = (action: UiAction, origin: UiActionOrigin) => Promise<void> | void;

export type UiOpenRow = (databaseId: string, rowId: string) => void;

export type IntelligentUiEnvironment = {
  data: UiDataSource;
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
  /** Where widgets' sandbox document is served; see SandboxedWidgetProps.sandboxSrc. */
  widgetSandboxSrc?: string | null;
};

export const IntelligentUiContext = createContext<IntelligentUiEnvironment | null>(null);

export function useIntelligentUi(): IntelligentUiEnvironment {
  const env = useContext(IntelligentUiContext);
  if (!env) throw new Error('Intelligent UI blocks render inside <IntelligentUiPage> or <IntelligentUiBlock>');
  return env;
}
