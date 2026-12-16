// Mentions in a page (KOB-60): a person or agent picked after @ is stored as a mention node, and each
// one a change adds puts one item in their inbox, linking to its block.
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { access, foldersOf, seesOwn, type Place } from './access';
import { directoryOf } from './directory';
import { notify } from './notify';
import { deviceFor } from './runPolicy';

/** The most people one change can tell. A page that names more at once tells the first ones. */
export const MENTIONS_TOLD = 50;

type Named = { count: number; blocks: Map<string, number> };
type Node = {
  id?: unknown;
  type?: unknown;
  props?: { memberId?: unknown };
  content?: unknown;
  rows?: unknown;
  cells?: unknown;
  children?: unknown;
};

/** Who a page's blocks name, how often, and how often in each block. */
export function mentionsIn(blocks: unknown) {
  const out = new Map<string, Named>();
  const inline = (value: unknown, blockId: string) => {
    if (!Array.isArray(value)) return;
    for (const item of value as Node[]) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'mention' && typeof item.props?.memberId === 'string') {
        const named = out.get(item.props.memberId) ?? { count: 0, blocks: new Map<string, number>() };
        named.count++;
        named.blocks.set(blockId, (named.blocks.get(blockId) ?? 0) + 1);
        out.set(item.props.memberId, named);
      }
      // Table content keeps its text in rows of cells, each a list or a cell with content.
      for (const key of ['content', 'rows', 'cells'] as const) {
        const inner = item[key];
        if (Array.isArray(inner)) inline(inner, blockId);
        else if (inner && typeof inner === 'object') inline([inner], blockId);
      }
    }
  };
  const visit = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const block of value as Node[]) {
      if (!block || typeof block !== 'object') continue;
      const id = typeof block.id === 'string' ? block.id : '';
      const content = block.content;
      inline(Array.isArray(content) ? content : content && typeof content === 'object' ? [content] : [], id);
      visit(block.children);
    }
  };
  visit(blocks);
  return out;
}

/** A block's words, with each mention as @Name, for the inbox preview. A table's cells are joined with spaces. */
function blockText(blocks: unknown, blockId: string): string {
  const text = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(text).join('');
    if (!value || typeof value !== 'object') return '';
    const c = value as Node & { text?: unknown; props?: { name?: unknown } };
    if (c.type === 'mention') return `@${typeof c.props?.name === 'string' ? c.props.name : ''}`;
    if (typeof c.text === 'string') return c.text;
    if (Array.isArray(c.rows)) return c.rows.map(text).join(' ');
    if (Array.isArray(c.cells)) return c.cells.map(text).join(' ');
    return text(c.content);
  };
  const find = (value: unknown): string | undefined => {
    if (!Array.isArray(value)) return undefined;
    for (const block of value as Node[]) {
      if (block?.id === blockId) return text(block.content);
      const inner = find(block?.children);
      if (inner !== undefined) return inner;
    }
    return undefined;
  };
  return (find(blocks) ?? '').trim();
}

/** Whether a member could read the page on their own. An agent reads through its device's owner, so the owner must
 *  reach it too; runs that narrow the agent come and go, so they don't count here. */
export async function readsOnOwn(
  ctx: QueryCtx,
  folders: Awaited<ReturnType<typeof foldersOf>>,
  m: Doc<'members'>,
  place: Place,
) {
  if (!(await seesOwn(ctx, folders, m, place, 'docs'))) return false;
  if (m.kind !== 'agent') return true;
  const device = await deviceFor(ctx, m);
  return !!device && (await seesOwn(ctx, folders, device.owner, place, 'docs'));
}

/** Tell each member a change names more often than the page did before: once, linking to the first
 *  block where they are named more. So a change that keeps a mention, moves it or splits its paragraph
 *  tells nobody again; one that names them where the page had stopped naming them tells them again.
 *  Only a member who could read the page on their own is told, and notify() never tells the writer about
 *  themselves or an archived agent. A restore calls nothing here (recordDocument). */
export async function notifyMentions(
  ctx: MutationCtx,
  doc: Doc<'docs'>,
  before: unknown,
  after: unknown,
  by: Id<'members'>,
) {
  const was = mentionsIn(before);
  let place: Place | undefined;
  let told = 0;
  // Someone hidden from a guest is told nothing, as in chat (messages.ts, mentionsIn).
  const writer = await ctx.db.get('members', by);
  const directory = writer ? await directoryOf(ctx, writer) : null;
  for (const [memberId, now] of mentionsIn(after)) {
    const then = was.get(memberId);
    if (now.count <= (then?.count ?? 0)) continue;
    const id = ctx.db.normalizeId('members', memberId);
    const member = id ? await ctx.db.get('members', id) : null;
    if (!member || member.workspaceId !== doc.workspaceId || member._id === by) continue;
    if (directory && !(await directory(member))) continue;
    // A page that cannot be placed (its database is gone) counts as restricted, and saving it still works.
    place ??= await access(ctx, member).listPlace(doc);
    if (!(await readsOnOwn(ctx, await foldersOf(ctx, doc.workspaceId), member, place))) continue;
    if (++told > MENTIONS_TOLD) break;
    const blockId = [...now.blocks].find(([block, n]) => n > (then?.blocks.get(block) ?? 0))?.[0] || undefined;
    await notify(ctx, member._id, {
      workspaceId: doc.workspaceId,
      kind: 'mention',
      actorId: by,
      title: doc.title || 'Untitled',
      preview: blockId ? blockText(after, blockId) || undefined : undefined,
      docId: doc._id,
      blockId,
    });
  }
}

/** The blocks with each mention showing the member's name now, for a reader who may see them, so a page
 *  read as Markdown names people as the page does after a rename. Someone who has left, an archived agent,
 *  or anyone the reader may not see keeps the name they were named by. */
export async function withCurrentNames<B>(ctx: QueryCtx, me: Doc<'members'>, blocks: B[]): Promise<B[]> {
  const sees = await directoryOf(ctx, me);
  const names = new Map<string, string | null>();
  const nameOf = async (memberId: string) => {
    if (!names.has(memberId)) {
      const id = ctx.db.normalizeId('members', memberId);
      const m = id ? await ctx.db.get('members', id) : null;
      // As the picker and the page's chips: only a current member, not one who left or an archived agent.
      const current = m && m.workspaceId === me.workspaceId && !m.removed && m.archivedAt === undefined;
      names.set(memberId, current && (!sees || (await sees(m))) ? m.name : null);
    }
    return names.get(memberId);
  };
  const inline = async (value: unknown): Promise<unknown> => {
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) out.push(await inline(item));
      return out;
    }
    if (!value || typeof value !== 'object') return value;
    const node = value as Node & Record<string, unknown>;
    if (node.type === 'mention' && typeof node.props?.memberId === 'string') {
      const name = await nameOf(node.props.memberId);
      return name ? { ...node, props: { ...node.props, name } } : node;
    }
    const copy: Record<string, unknown> = { ...node };
    for (const key of ['content', 'rows', 'cells']) if (node[key] !== undefined) copy[key] = await inline(node[key]);
    return copy;
  };
  const block = async (value: B): Promise<B> => {
    const b = value as Node & Record<string, unknown>;
    const copy: Record<string, unknown> = { ...b };
    if (b.content !== undefined) copy.content = await inline(b.content);
    if (Array.isArray(b.children)) {
      const children = [];
      for (const child of b.children as B[]) children.push(await block(child));
      copy.children = children;
    }
    return copy as B;
  };
  const out = [];
  for (const b of blocks) out.push(await block(b));
  return out;
}
