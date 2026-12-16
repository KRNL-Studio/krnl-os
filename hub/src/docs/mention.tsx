/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported schema. */
// @mentions in a page (KOB-60). Typing @ offers the people and agents who can read the page, people
// first; picking one stores a mention node, which shows their current name. The server tells each
// person named once (convex/lib/docMentions.ts). Naming an agent here starts no run: it only finds the
// page in its inbox.
// Pages come after them in @, and alone after [[ (F37). Picking one inserts an ordinary link to the page, the
// same link the Page link button makes, so the core records it as a page link on save and Markdown keeps it.
import { createContext, useContext, useMemo } from 'react';
import { SuggestionMenu as SuggestionMenuExtension } from '@blocknote/core/extensions';
import {
  createReactInlineContentSpec,
  useComponentsContext,
  useExtensionState,
  type SuggestionMenuProps,
} from '@blocknote/react';
import { useConvex, useQuery } from 'convex/react';
import { FileText } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { mentionConfig } from '../../shared/databaseBlock';
import { agentDevice, agentOwnName, matchMentions, type Candidate } from '@/chat/mentionPicker';
import { Avatar } from '@/shell/Avatar';
import { isFormCandidate } from '@/lib/members';
import { WorkspaceContext } from '@/shell/workspace';
import { composing } from '@/lib/keys';
import { hitPreview } from '@/knowledge/document';
import type { DocumentEditor } from './databaseBlock';

/** A mention in the page: the member's name now, or what they were called when named if this reader
 *  cannot see them. */
function MentionChip({ memberId, name }: { memberId: string; name: string }) {
  const w = useContext(WorkspaceContext);
  const everyone = useQuery(api.members.mentionable, w ? { workspaceId: w.workspace._id } : 'skip');
  const current = everyone?.find((c) => c.id === memberId)?.name ?? name;
  return (
    <span className="rounded bg-primary/10 px-1 font-medium text-primary" data-mention-id={memberId}>
      @{current}
    </span>
  );
}

export const mention = createReactInlineContentSpec(mentionConfig, {
  render: ({ inlineContent }) => (
    <MentionChip memberId={inlineContent.props.memberId} name={inlineContent.props.name} />
  ),
  toExternalHTML: ({ inlineContent }) => (
    <span data-mention-id={inlineContent.props.memberId} data-mention-name={inlineContent.props.name}>
      @{inlineContent.props.name}
    </span>
  ),
  parse: (el) => {
    const memberId = el.getAttribute('data-mention-id');
    return memberId
      ? { memberId, name: el.getAttribute('data-mention-name') ?? el.textContent?.replace(/^@/, '') ?? '' }
      : undefined;
  },
});

/** A page a menu offers: what `knowledge:search` answers for a doc. */
export type PageHit = { id: string; title: string; snippet: string; url: string };

export type MentionItem = { candidate: Candidate; group: 'People' | 'Agents' } | { page: PageHit; group: 'Pages' };

/** How long a menu waits for typing to pause before it searches pages, as the page picker does. */
export const PAGE_SEARCH_PAUSE_MS = 250;
/** The most pages a menu lists. */
export const PAGES_LISTED = 8;
/** @ searches pages from this many letters typed: one letter matches too much to help. */
export const PAGE_QUERY_MIN = 2;
/** A page's snippet in a menu, cut to about one line. */
const SNIPPET = 80;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `run`, once typing pauses. A call overtaken by a later one waits for that one's answer instead of asking the
 * server itself, so the server is asked once per pause and an older answer never replaces a newer one.
 */
export function afterPause<T>(run: (typed: string) => Promise<T>, ms: number, wait = pause) {
  let calls = 0;
  let latest: Promise<T> | undefined;
  return (typed: string): Promise<T> => {
    const mine = ++calls;
    const answer: Promise<T> = wait(ms).then(() => (mine === calls ? run(typed) : latest!));
    latest = answer;
    return answer;
  };
}

type SearchHit = PageHit & { type: string };

/** The pages among search hits, never the page being edited, at most `PAGES_LISTED`. */
export function pagesOf(hits: SearchHit[], docId: string | undefined): PageHit[] {
  return hits
    .filter((hit) => hit.type === 'doc' && hit.id !== docId)
    .slice(0, PAGES_LISTED)
    .map(({ id, title, snippet, url }) => ({ id, title, snippet, url }));
}

/** A search's answer, with what it was for: a later search can answer an earlier call (see `afterPause`). */
export type PagesFound = { typed: string; pages: PageHit[] };
export const NO_PAGES: PagesFound = { typed: '', pages: [] };

/** Pages whose title or text matches what was typed, across the workspace, never this page itself. Nothing is
 *  searched until something is typed, and a failed search lists no pages rather than breaking the menu. */
export function usePageSearch(
  workspaceId: Id<'workspaces'> | undefined,
  docId: Id<'docs'> | undefined,
): (typed: string) => Promise<PagesFound> {
  const convex = useConvex();
  return useMemo(() => {
    const search = afterPause(async (typed: string): Promise<PagesFound> => {
      if (!workspaceId) return { typed, pages: [] };
      try {
        const found = (await convex.query(api.knowledge.search, {
          workspaceId,
          workspace: true,
          type: 'doc',
          q: typed,
          paginationOpts: { numItems: PAGES_LISTED + 1, cursor: null },
        })) as { page: SearchHit[] };
        return { typed, pages: pagesOf(found.page, docId) };
      } catch {
        return { typed, pages: [] };
      }
    }, PAGE_SEARCH_PAUSE_MS);
    return (typed: string) => (typed.trim() ? search(typed.trim()) : Promise.resolve(NO_PAGES));
  }, [convex, workspaceId, docId]);
}

/** Who the page's @ menu can offer, never a database form's identity. Empty for someone who cannot edit it. */
export function useDocMentionables(docId: Id<'docs'> | undefined, active: boolean): Candidate[] {
  const rows = useQuery(api.docs.mentionable, docId && active ? { docId } : 'skip');
  return useMemo(() => (rows ?? []).filter((c) => !isFormCandidate(c)), [rows]);
}

/** What the @ menu's page search last answered for, so the menu can tell a search still running from no match. */
export const PagesSearchedFor = createContext<string | null>(null);

/** What the menu shows for what was typed after @: people, then agents, as in chat, then pages. */
export function mentionItems(everyone: Candidate[], typed: string, pages: PageHit[] = []): MentionItem[] {
  const { people, agents } = matchMentions(everyone, typed);
  return [
    ...people.map((candidate) => ({ candidate, group: 'People' as const })),
    ...agents.map((candidate) => ({ candidate, group: 'Agents' as const })),
    ...pageItems(pages),
  ];
}

/**
 * What the @ menu shows for what was typed: people and agents at once, and pages once their search has answered for
 * it (`found`, kept by the caller through `remember`). With nobody to show, it waits for the pages instead, since
 * BlockNote closes a menu that stays empty while typing goes on.
 */
export async function mentionAndPageItems(
  everyone: Candidate[],
  typed: string,
  found: PagesFound,
  search: (typed: string) => Promise<PagesFound>,
  remember: (found: PagesFound) => void,
): Promise<MentionItem[]> {
  const q = typed.trim();
  if (q.length < PAGE_QUERY_MIN || found.typed === q)
    return mentionItems(everyone, typed, found.typed === q ? found.pages : []);
  const searched = search(q).then((answer) => {
    if (answer.typed) remember(answer);
    return answer;
  });
  const people = mentionItems(everyone, typed);
  if (people.length) return people;
  const answer = await searched;
  return mentionItems(everyone, typed, answer.typed === q ? answer.pages : []);
}

/** What the [[ menu shows: pages only. */
export function pageItems(pages: PageHit[]): MentionItem[] {
  return pages.map((page) => ({ page, group: 'Pages' as const }));
}

/** The link a picked page becomes: its full address, as the Page link button writes it. */
export function pageLink(page: PageHit, origin = location.origin) {
  return { type: 'link' as const, href: new URL(page.url, origin).href, content: page.title.trim() || 'Untitled' };
}

/** Puts the picked member, or a link to the picked page, where the @ or [[ was, then a space to type on. */
export function insertMention(editor: DocumentEditor, item: MentionItem) {
  if ('page' in item) {
    editor.insertInlineContent([pageLink(item.page), ' ']);
    return;
  }
  editor.insertInlineContent([
    { type: 'mention', props: { memberId: item.candidate.id, name: item.candidate.name } },
    ' ',
  ]);
}

/**
 * Enter that finishes an input method's word belongs to the input method: it must not also pick from an open @, [[
 * or / menu. BlockNote's menus check `isComposing` only, and Safari sends that Enter after the word is done, with
 * key code 229. Held back only while a menu is open: with none, ProseMirror needs the key to know the word is done.
 */
export function enterForInputMethod(event: KeyboardEvent, editorDom: Element | null | undefined, menuOpen: boolean) {
  if (!menuOpen || event.key !== 'Enter' || !composing(event) || !editorDom) return false;
  return event.target instanceof Node && editorDom.contains(event.target);
}

/** What was typed after the menu's @ or [[. */
const useTyped = () => useExtensionState(SuggestionMenuExtension, { selector: (state) => state?.query.trim() ?? '' });

/** BlockNote's menu, keyed by member: two people may share a name. */
export function MentionMenu(props: SuggestionMenuProps<MentionItem>) {
  const typed = useTyped();
  const searchedFor = useContext(PagesSearchedFor);
  const searching = searchedFor !== null && typed.length >= PAGE_QUERY_MIN && searchedFor !== typed;
  return <MenuOf {...props} searching={searching} empty="No person, agent or page matches" />;
}

/** The [[ menu: pages to link to. */
export function PageLinkMenu(props: SuggestionMenuProps<MentionItem>) {
  const typed = useTyped();
  return <MenuOf {...props} searching={false} empty={typed ? 'No page matches' : 'Type to find a page'} />;
}

const short = (text: string) => (text.length > SNIPPET ? `${text.slice(0, SNIPPET - 1).trimEnd()}…` : text);

function MenuOf({
  items,
  loadingState,
  selectedIndex,
  onItemClick,
  searching,
  empty,
}: SuggestionMenuProps<MentionItem> & { searching: boolean; empty: string }) {
  const Components = useComponentsContext()!;
  const rows = [];
  let group: string | undefined;
  for (const [i, item] of items.entries()) {
    if (item.group !== group) {
      group = item.group;
      rows.push(
        <Components.SuggestionMenu.Label key={`group:${group}`} className="bn-suggestion-menu-label">
          {group}
        </Components.SuggestionMenu.Label>,
      );
    }
    if ('page' in item) {
      rows.push(
        <Components.SuggestionMenu.Item
          key={`page:${item.page.id}`}
          id={`bn-suggestion-menu-item-${i}`}
          className="bn-suggestion-menu-item"
          isSelected={i === selectedIndex}
          onClick={() => onItemClick?.(item)}
          item={{
            title: item.page.title.trim() || 'Untitled',
            // The title is said once: a snippet that repeats it shows only what follows (F11).
            subtext: short(hitPreview(item.page.title, item.page.snippet)) || undefined,
            icon: <FileText size={18} />,
          }}
        />,
      );
      continue;
    }
    const c = item.candidate;
    const agent = c.kind === 'agent';
    const device = agent ? agentDevice(c.name) : undefined;
    rows.push(
      <Components.SuggestionMenu.Item
        key={c.id}
        id={`bn-suggestion-menu-item-${i}`}
        className="bn-suggestion-menu-item"
        isSelected={i === selectedIndex}
        onClick={() => onItemClick?.(item)}
        item={{
          title: agent ? agentOwnName(c.name) : c.name,
          subtext: agent ? `${device ? `On ${device}. ` : ''}Finds the page in its inbox. No run starts.` : undefined,
          icon: <Avatar name={c.name} url={c.avatarUrl} agent={agent} size="sm" />,
        }}
      />,
    );
  }
  return (
    <Components.SuggestionMenu.Root id="bn-suggestion-menu" className="bn-suggestion-menu">
      {rows}
      {!rows.length && loadingState === 'loaded' && !searching && (
        <Components.SuggestionMenu.EmptyItem className="bn-suggestion-menu-item">
          {empty}
        </Components.SuggestionMenu.EmptyItem>
      )}
      {(loadingState !== 'loaded' || searching) && (
        <Components.SuggestionMenu.Loader className="bn-suggestion-menu-loader" />
      )}
    </Components.SuggestionMenu.Root>
  );
}
