import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';

type FoundHit = FunctionReturnType<typeof api.search.all>[number];
/** A hit of `search:all`. The core also finds App Pages (`app`), which today's backend's types do not name. */
export type SearchHit = Omit<FoundHit, 'kind'> & { kind: FoundHit['kind'] | 'app' };

/** Where a search hit opens, under the workspace's base path. */
export function searchHref(base: string, h: SearchHit): string {
  if (h.url) return h.url;
  // A workspace-level doc, board or message has no project: its routes sit directly under the workspace.
  const scope = h.projectId ? `${base}/p/${h.projectId}` : base;
  if (h.kind === 'issue') return `${scope}/issues/${h.id}`;
  if (h.kind === 'doc') return `${scope}/docs/${h.id}`;
  if (h.kind === 'board') return `${scope}/boards/${h.id}`;
  if (h.kind === 'folder') return `${scope}/f/${h.id}`;
  if (h.kind === 'app') return `${scope}/apps/${h.id}`;
  return `${scope}/chat/${h.channelId}?m=${h.threadId}`;
}
