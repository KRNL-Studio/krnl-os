/**
 * Intelligent UI: Knowledge App Pages (Tier 1, declarative Kernel blocks) and sandboxed custom widgets
 * (Tier 2). See schema.ts for the spec, resolve.ts for the data engine and widgetBridge.ts for the sandbox.
 */
export * from './schema';
export * from './resolve';
export * from './cover';
export type { UiActionOrigin, UiAnswersProps, UiCoverTabs } from './context';
export { IntelligentUiPage } from './IntelligentUiPage';
export { IntelligentUiBlock } from './IntelligentUiBlock';
