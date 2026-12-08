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
import type { UiWidgetManifestV1 } from '@/components/intelligent-ui';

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

/** True when the backend has no such function: the legacy hosted backend, for App Pages. */
export function isMissingFunction(error: unknown): boolean {
  return error instanceof Error && /Could not find (public )?function/.test(error.message);
}

/** True when a read was refused because the thing is not there for this reader: deleted, or out of reach. */
export function isGoneError(error: unknown): boolean {
  const data = error instanceof ConvexError ? (error.data as { code?: unknown } | null) : null;
  return data !== null && typeof data === 'object' && ['not_found', 'forbidden'].includes(String(data.code));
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
