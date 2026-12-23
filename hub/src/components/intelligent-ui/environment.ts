import { useMemo } from 'react';
import type { IntelligentUiEnvironment, UiExecuteAction, UiOpenRow } from './context';
import { defaultContext, type BindingRepair, type ResolveContext, type UiDataSource, type ValueSet } from './resolve';
import type { UiPageSpecV1, UiWidgetDefinitionV1 } from './schema';

export type IntelligentUiHostProps = {
  data: UiDataSource;
  /** The viewer's day and number style. Default: today, and the spec's locale. */
  context?: ResolveContext;
  /** Widgets from the workspace registry, beside the spec's own. */
  widgets?: UiWidgetDefinitionV1[];
  onExecuteAction?: UiExecuteAction;
  onOpenRow?: UiOpenRow;
  databaseHref?: (databaseId: string) => string;
  onRepairBinding?: (repair: BindingRepair) => void | Promise<unknown>;
  onSetValue?: (set: ValueSet) => void | Promise<unknown>;
  /**
   * Where widgets' sandbox document is served. Default `/widget-sandbox.html`. `null` writes it into
   * srcdoc instead (tests and previews whose page policy allows inline scripts).
   */
  widgetSandboxSrc?: string | null;
};

/** Builds the environment the blocks read, from a page spec and the host's props. */
export function useEnvironment(spec: Pick<UiPageSpecV1, 'locale' | 'widgets'> | undefined, props: IntelligentUiHostProps): IntelligentUiEnvironment {
  const { data, context, widgets, onExecuteAction, onOpenRow, databaseHref, onRepairBinding, onSetValue, widgetSandboxSrc } = props;
  const locale = spec?.locale;
  const specWidgets = spec?.widgets;
  const resolve = useMemo(() => context ?? defaultContext({ locale }), [context, locale]);
  const all = useMemo(() => [...(specWidgets ?? []), ...(widgets ?? [])], [specWidgets, widgets]);
  return useMemo(
    () => ({ data, resolve, widgets: all, onExecuteAction, onOpenRow, databaseHref, onRepairBinding, onSetValue, widgetSandboxSrc }),
    [data, resolve, all, onExecuteAction, onOpenRow, databaseHref, onRepairBinding, onSetValue, widgetSandboxSrc],
  );
}

