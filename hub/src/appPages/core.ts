/**
 * App Pages: the Intelligent UI pages (hub/src/components/intelligent-ui) that agents make through MCP
 * (`ui_page_create`, `template_install`) and the Rust core stores (krnl-api functions/ui_pages.rs).
 *
 * The legacy hosted backend (hub/convex) has no such functions, so they are named here by their paths
 * rather than through the generated `api`. Every reader goes through `useOptionalQuery`, which reads
 * the backend's "Could not find public function" answer as "not here" and hides the entry points.
 */
import { makeFunctionReference } from 'convex/server';
import { ConvexError } from 'convex/values';
import type { Id } from '../../convex/_generated/dataModel';
import type { UiPageSpecV1, UiWidgetManifestV1 } from '@/components/intelligent-ui';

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

/** A page as `uiPages:search` gives it: what Knowledge lists, found by title. */
export type AppPageHit = Pick<
  AppPageSummary,
  '_id' | 'workspaceId' | 'projectId' | 'folderId' | 'title' | 'icon' | 'pinned' | 'slug' | 'version' | 'updatedAt'
>;

export const searchAppPages = makeFunctionReference<
  'query',
  { workspaceId: string; q: string; projectId?: string },
  AppPageHit[]
>('uiPages:search');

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
};

export const listTemplates = makeFunctionReference<'query', { workspaceId: string }, AppTemplate[]>('templates:list');

export const installTemplate = makeFunctionReference<
  'mutation',
  { workspaceId: string; projectId?: string; folderId?: string; template: string; slug?: string },
  { installed: boolean; template: string; pages: { id: string; title: string; slug?: string }[] }
>('templates:install');

/** What a backend without App Pages says of them (the legacy hosted one): a plain fact, no talk of cores or copies. */
export const APP_PAGES_UNAVAILABLE = 'App pages are not available in this workspace yet';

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

/** Where a page opens: beside its project's docs and databases, or under the workspace. */
export function appPageUrl(page: Pick<AppPageSummary, '_id' | 'workspaceId' | 'projectId'>): string {
  return `/w/${page.workspaceId}${page.projectId ? `/p/${page.projectId}` : ''}/apps/${page._id}`;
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

/** A spec's ids and its blocks' ids follow schema.ts: a letter, digit or underscore, then those and `.:-`. */
const SPEC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
/** The columns a page made from a database shows at most. */
const TABLE_COLUMNS = 8;

/**
 * The Tier 1 page "From a database" makes: how many rows it has, and a table of its rows, its first columns in
 * the database's own order. Bound by ids, so renaming the database or a column keeps the page working.
 */
export function databasePageSpec(database: {
  _id: string;
  name: string;
  properties?: readonly { id: string; type?: string }[];
}): UiPageSpecV1 {
  const name = database.name.trim().slice(0, 200) || 'Untitled database';
  const columns = (database.properties ?? [])
    .map((p) => p.id)
    .filter((id) => SPEC_ID.test(id))
    .slice(0, TABLE_COLUMNS);
  return {
    specVersion: 1,
    id: 'database_page',
    title: name,
    root: {
      type: 'stack',
      id: 'root',
      children: [
        {
          type: 'grid',
          id: 'kpis',
          columns: 3,
          children: [
            {
              type: 'kpi_card',
              id: 'rows',
              title: 'Rows',
              databaseId: database._id,
              aggregation: 'count',
              format: 'number',
            },
          ],
        },
        { type: 'data_table', id: 'table', title: name, databaseId: database._id, propertyIds: columns },
      ],
    },
  };
}

/** What a person can give their agent to make or change an App Page here. */
export function agentPrompt(place: string, databases: readonly string[] = []): string {
  const named = databases.length
    ? ` from the ${databases.slice(0, 3).join(', ')} database${databases.length > 1 ? 's' : ''}`
    : '';
  return [
    `Make a KRNL OS App Page in ${place}${named}.`,
    'Read the databases with db_schema first, then call ui_page_create with a specVersion 1 spec:',
    'KPI cards for the numbers that matter, a table of recent rows, and a chart if one helps.',
    'To change it later, read it with ui_page_get and save it with ui_page_update.',
  ].join(' ');
}
