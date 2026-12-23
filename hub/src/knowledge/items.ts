import type { OptimisticLocalStore } from 'convex/browser';
import { api, type LibraryItem, type LibraryKind } from '../../shared/api';
import type { Picked } from '@/components/ItemsBar';
import type { ItemKind } from '@/folders/model';
import { dayHeading, shortDay } from '@/lib/dates';
import { size as fileSize } from '@/lib/size';
import { aiName } from '@/lib/aiName';
import { plural } from '@/lib/selection';

/* What a page, table, canvas, app page or file is called, where it opens and what is said under its name. */

export const KIND_LABEL: Record<LibraryKind, string> = { page: 'Page', table: 'Table', canvas: 'Canvas', app: 'App', file: 'File' };

const ROUTE = { page: 'docs', table: 'databases', canvas: 'boards', app: 'apps' } as const;

export const nameOf = (item: { title: string; kind: LibraryKind }) => item.title || (item.kind === 'page' ? 'Untitled' : `Untitled ${KIND_LABEL[item.kind].toLowerCase()}`);

/** Where an item opens: under its project when it has one. A file opens on the page it is in. */
export function itemUrl(workspaceId: string, item: LibraryItem): string {
  const root = `/w/${workspaceId}${item.projectId ? `/p/${item.projectId}` : ''}`;
  return item.kind === 'file' ? `${root}/docs/${item.page.id}` : `${root}/${ROUTE[item.kind]}/${item.id}`;
}

/** The same item to the folders, which file it, and to the bar that acts on several. An app page and a file go with something else. */
export const FILED = { page: 'doc', table: 'database', canvas: 'board' } as const satisfies Partial<Record<LibraryKind, ItemKind>>;
export function pickOf(item: LibraryItem): Picked | undefined {
  return item.kind === 'app' || item.kind === 'file' ? undefined : { kind: FILED[item.kind], id: item.id, name: nameOf(item) };
}

/** "just now", "today", "yesterday", "Monday" in the last week, then "12 December". */
export function dayWord(at: number, now: number): string {
  if (Math.abs(now - at) < 60_000) return 'just now';
  const word = dayHeading(at, now);
  if (word === 'Today' || word === 'Yesterday') return word.toLowerCase();
  return now - at < 7 * 86_400_000 ? word : shortDay(at, now);
}

/** The ending of a file's name, for the face of its card: "PDF". */
export function endingOf(title: string, contentType: string): string {
  const ending = /\.([a-z0-9]{1,5})$/i.exec(title)?.[1] ?? contentType.split(/[/+]/)[1]?.split(/[.-]/).pop() ?? '';
  return (ending || 'file').slice(0, 5).toUpperCase();
}

/** The line under an item's name: how much is in it, or who changed it and when. */
export function saidOf(item: LibraryItem, me: string, now: number, sort: 'edited' | 'made' | 'name' = 'edited'): string {
  const at = sort === 'made' ? item.madeAt : item.editedAt;
  const day = dayWord(at, now);
  if (item.kind === 'table') return plural(item.count, 'row');
  if (item.kind === 'canvas' && item.count !== undefined) return item.count ? plural(item.count, 'card') : 'Empty';
  if (item.kind === 'file') return [item.size === null ? '' : fileSize(item.size), `in ${item.page.title || 'Untitled'}`].filter(Boolean).join(', ');
  if (item.by.id !== me) return `${aiName(item.by.name)}, ${day}`;
  return `${sort === 'made' ? 'Made' : 'Edited'} ${day}`;
}

/** An item leaves the list it was in at once. The list it goes to hears of it from the server. */
export function leave(store: OptimisticLocalStore, id: string, archived?: boolean) {
  if (archived === undefined) return;
  for (const { args, value } of store.getAllQueries(api.library.page)) {
    if (!value || !!args.archived === archived || !value.page.some((item) => item.id === id)) continue;
    store.setQuery(api.library.page, args, { ...value, page: value.page.filter((item) => item.id !== id) });
  }
}
