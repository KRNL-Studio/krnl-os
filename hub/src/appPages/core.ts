/**
 * App Pages: the Intelligent UI pages (hub/src/components/intelligent-ui) that agents make through MCP
 * (`ui_page_create`, `template_install`) and the Rust core stores (krnl-api functions/ui_pages.rs).
 *
 * These references also work with older cores. The UI hides entry points if the connected
 * core does not yet support App Pages.
 */
import { makeFunctionReference } from 'convex/server';
import { ConvexError } from 'convex/values';
import type { Id } from '../../shared/api';
import type { UiCover, UiWidgetDefinitionV1, UiWidgetManifestV1 } from '@/components/intelligent-ui';
import type { TemplateDatabase, TemplateExamples } from './examples';

/** A page as `uiPages:list` gives it: everything but its spec. */
export type AppPageSummary = {
  _id: string;
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  slug?: string;
  title: string;
  icon?: string | null;
  pinned?: boolean;
  embeddedInDocId?: string;
  version: number;
  createdBy?: Id<'members'>;
  createdAt?: number;
  updatedAt?: number;
  template?: { key?: string; version?: string; source?: string };
};

/** How one binding reads now, as the core reports it (`binding_report`). */
export type AppPageBinding = {
  path: string;
  databaseId: string;
  databaseName?: string;
  status: 'ok' | 'missing_database' | 'missing_property' | 'incompatible_type';
  write: boolean;
};

/** A page as `uiPages:get` gives it: its spec, the stored widgets it embeds and whether the reader may change it. */
export type AppPage = AppPageSummary & {
  spec: unknown;
  widgets: { id: string; manifest: UiWidgetManifestV1; htmlBundle?: string }[];
  widgetsOmitted?: unknown[];
  bindings: AppPageBinding[];
  canEdit: boolean;
};

export const listAppPages = makeFunctionReference<
  'query',
  { workspaceId: string; projectId?: string; pinned?: boolean },
  AppPageSummary[]
>('uiPages:list');

export const getAppPage = makeFunctionReference<'query', { pageId: string }, AppPage | null>('uiPages:get');

export const updateAppPage = makeFunctionReference<
  'mutation',
  { pageId: string; expectedVersion: number; title?: string; icon?: string | null; pinned?: boolean; spec?: unknown },
  { id: string; version: number }
>('uiPages:update');

export const removeAppPage = makeFunctionReference<
  'mutation',
  { pageId: string; expectedVersion?: number },
  { id: string; version: number; archived: true }
>('uiPages:remove');

export const createAppPage = makeFunctionReference<
  'mutation',
  {
    workspaceId: string;
    projectId?: string;
    folderId?: string;
    title?: string;
    icon?: string;
    embeddedInDocId?: string;
    spec: unknown;
  },
  { id: string; version: number; slug?: string | null }
>('uiPages:create');

/** A stored widget as `uiWidgets:get` gives it, its markup included. */
export type StoredWidget = {
  _id: string;
  workspaceId: string;
  projectId?: string;
  slug: string;
  title: string;
  description?: string;
  version: number;
  manifest: UiWidgetManifestV1;
  htmlBundle?: string;
};

export const getStoredWidget = makeFunctionReference<'query', { widgetId: string }, StoredWidget | null>(
  'uiWidgets:get',
);

export const listStoredWidgets = makeFunctionReference<
  'query',
  { workspaceId: string; projectId?: string },
  Omit<StoredWidget, 'htmlBundle'>[]
>('uiWidgets:list');

/** A built-in template as `templates:list` gives it: `template` is the name `templates:install` takes. */
export type AppTemplate = {
  template: string;
  key: string;
  version: number;
  name: string;
  description?: string;
  databases: number;
  widgets: number;
  pages: number;
  /** It has made-up rows to be tried with. */
  examples?: boolean;
  /** Its cover's. */
  colour?: string;
  drawing?: UiCover['drawing'];
};

export const listTemplates = makeFunctionReference<'query', { workspaceId: string }, AppTemplate[]>('templates:list');

/** All of a template, with its made-up rows, so it can be tried before it is made. */
export type TemplatePreview = {
  bundle: {
    databases: TemplateDatabase[];
    pages: { title: string; spec: unknown }[];
    widgets?: Omit<UiWidgetDefinitionV1, 'id'>[];
  };
  examples: TemplateExamples | null;
};

export const previewTemplate = makeFunctionReference<'query', { workspaceId: string; template: string }, TemplatePreview | null>(
  'templates:preview',
);

export const installTemplate = makeFunctionReference<
  'mutation',
  { workspaceId: string; projectId?: string; folderId?: string; template: string; slug?: string },
  { installed: boolean; template: string; pages: { id: string; title: string; slug?: string }[] }
>('templates:install');

/** What a backend without App Pages says of them: a plain fact, no talk of cores or copies. */
export const APP_PAGES_UNAVAILABLE = 'Apps are not available in this workspace yet';

/** The error code a backend refusal carries (`not_found`, `conflict`, …), if any. */
export function errorCode(error: unknown): string | undefined {
  const data = error instanceof ConvexError ? (error.data as { code?: unknown } | null) : null;
  return data !== null && typeof data === 'object' && typeof data.code === 'string' ? data.code : undefined;
}

/** True when the backend has no such function: the legacy hosted backend, for App Pages. */
export function isMissingFunction(error: unknown): boolean {
  return error instanceof Error && /Could not find (public )?function/.test(error.message);
}

/** True when a read was refused because the thing is not there for this reader: deleted, or out of reach. */
export function isGoneError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'not_found' || code === 'forbidden';
}

/** Where apps are listed: a project's, or all of the workspace's. */
export const appsUrl = (workspaceId: string, projectId?: string) => `/w/${workspaceId}${projectId ? `/p/${projectId}` : ''}/apps`;

/** Where a page opens: beside its project's docs and databases, or under the workspace. */
export function appPageUrl(page: Pick<AppPageSummary, '_id' | 'workspaceId' | 'projectId'>): string {
  return `${appsUrl(page.workspaceId, page.projectId)}/${page._id}`;
}

/** The pages a Knowledge list shows: not those that live inside a doc, pinned ones first, then newest first. */
export function knowledgePages(
  pages: readonly AppPageSummary[],
  where: { folderId?: string | null } = {},
): AppPageSummary[] {
  return pages
    .filter((p) => !p.embeddedInDocId)
    .filter((p) => (where.folderId === undefined ? true : (p.folderId ?? null) === where.folderId))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

/**
 * Every database a spec names: in blocks, in widget bindings and in actions. Read from the JSON as it is,
 * so a spec that fails validation still loads what it can and the renderer can say what is wrong.
 */
export function databaseIdsOf(spec: unknown): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, depth: number) => {
    if (depth > 32 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      // A widget's own markup and manifest are not bindings: its grants name databases it may write, which
      // the page's blocks bind to anyway.
      if (key === 'htmlBundle') continue;
      if (key === 'databaseId' && typeof item === 'string' && item) out.add(item);
      else walk(item, depth + 1);
    }
  };
  walk(spec, 0);
  return [...out].sort();
}

/** What an AI is told when it is asked for an app here. What the person wants follows it. */
export function agentPrompt(place: string, projectId?: string): string {
  return [
    `Make a KRNL OS app in ${place}${projectId ? ` (projectId ${projectId})` : ''}.`,
    'Call ui_guide first: it has the blocks, the drawings and worked examples.',
    'Use the tables that are there, or make the ones it needs with a few rows to start from.',
    'Then call ui_page_create, and give me the link.',
  ].join(' ');
}

/** What it is told when it is asked to change one. */
export const changePrompt = (pageId: string) =>
  `Change KRNL OS app page ${pageId}. Read it with ui_page_get before using ui_page_update.`;
