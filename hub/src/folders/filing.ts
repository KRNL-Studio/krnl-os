import type { Id } from '../../convex/_generated/dataModel';
import type { ItemKind } from './model';

export type Filed = { kind: ItemKind; id: string; folderId: Id<'folders'>; title: string; key?: string; icon?: string };

/** Where each kind of filed item opens, under a project's root. */
export const ROUTE = { channel: 'chat', issue: 'issues', doc: 'docs', board: 'boards', database: 'databases' } as const;

export const NONE: Filed[] = [];

/** What is filed, by folder, and the folders holding the item the page is on. Worked out once for the tree, not
 *  once for each folder: every folder used to filter every filed item on each route change. */
export function fileByFolder(items: readonly Filed[], root: string, pathname: string) {
  const byFolder = new Map<string, Filed[]>();
  const holding = new Set<string>();
  for (const i of items) {
    const list = byFolder.get(i.folderId);
    if (list) list.push(i);
    else byFolder.set(i.folderId, [i]);
    if (pathname.startsWith(`${root}/${ROUTE[i.kind]}/${i.id}`)) holding.add(i.folderId);
  }
  return { byFolder, holding };
}
export type Filing = ReturnType<typeof fileByFolder>;
