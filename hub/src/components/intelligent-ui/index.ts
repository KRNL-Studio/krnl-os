/**
 * Intelligent UI: Knowledge App Pages (Tier 1, declarative Kernel blocks) and sandboxed custom widgets
 * (Tier 2). See schema.ts for the spec, resolve.ts for the data engine and widgetBridge.ts for the sandbox.
 */
export * from './schema';
export * from './resolve';
export * from './cover';
export { DRAWINGS } from './grammar';
export { describeAction, type ActionSummary, type ActionSummaryLine } from './actionText';
export { IntelligentUiContext, useIntelligentUi, type IntelligentUiEnvironment, type UiActionOrigin, type UiAnswersProps, type UiCoverTabs, type UiExecuteAction } from './context';
export type { IntelligentUiHostProps } from './environment';
export { IntelligentUiPage, type IntelligentUiPageProps } from './IntelligentUiPage';
export { IntelligentUiBlock, BlockRenderer, type IntelligentUiBlockProps } from './IntelligentUiBlock';
export { UiErrorBoundary } from './UiErrorBoundary';
export { RepairBindingCard } from './blocks/RepairBindingCard';
export { SandboxedWidget, type SandboxedWidgetProps } from './SandboxedWidget';
export {
  BRIDGE_PROTOCOL,
  SANDBOX_RUNTIME,
  WIDGET_CSP,
  WIDGET_SANDBOX,
  WIDGET_SANDBOX_PATH,
  WIDGET_SANDBOX_RESPONSE_HEADERS,
  acceptWidgetMessage,
  authorizeWidgetAction,
  buildSandboxDocument,
  clampHeight,
  connectMessage,
  createNonce,
  createWidgetHost,
  deliveredRowIdsOf,
  readTheme,
  widgetDefinitionKey,
  type ConnectMessage,
  type HostMessage,
  type RowAccess,
  type WidgetMessage,
  type WidgetReadsRecord,
  type WidgetTheme,
} from './widgetBridge';
export { burnTrackerTemplateV1, burnRunwayGaugeWidget, burnTrackerSampleData, BURN_DB, BURN_PROPS } from './templates/burnTracker';
