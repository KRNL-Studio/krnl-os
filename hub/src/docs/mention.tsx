/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported schema. */
// @mentions in a page (KOB-60). Typing @ offers the people and agents who can read the page, people
// first; picking one stores a mention node, which shows their current name. The server tells each
// person named once (convex/lib/docMentions.ts). Naming an agent here starts no run: it only finds the
// page in its inbox.
import { useContext, useMemo } from 'react';
import { createReactInlineContentSpec, useComponentsContext, type SuggestionMenuProps } from '@blocknote/react';
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { mentionConfig } from '../../shared/databaseBlock';
import { agentDevice, agentOwnName, matchMentions, type Candidate } from '@/chat/mentionPicker';
import { Avatar } from '@/shell/Avatar';
import { isFormCandidate } from '@/lib/members';
import { WorkspaceContext } from '@/shell/workspace';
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

export type MentionItem = { candidate: Candidate; group: 'People' | 'Agents' };

/** Who the page's @ menu can offer, never a database form's identity. Empty for someone who cannot edit it. */
export function useDocMentionables(docId: Id<'docs'> | undefined, active: boolean): Candidate[] {
  const rows = useQuery(api.docs.mentionable, docId && active ? { docId } : 'skip');
  return useMemo(() => (rows ?? []).filter((c) => !isFormCandidate(c)), [rows]);
}

/** What the menu shows for what was typed after @: people, then agents, as in chat. */
export function mentionItems(everyone: Candidate[], typed: string): MentionItem[] {
  const { people, agents } = matchMentions(everyone, typed);
  return [
    ...people.map((candidate) => ({ candidate, group: 'People' as const })),
    ...agents.map((candidate) => ({ candidate, group: 'Agents' as const })),
  ];
}

/** Puts the picked member in the page where the @ was, then a space to type on. */
export function insertMention(editor: DocumentEditor, item: MentionItem) {
  editor.insertInlineContent([
    { type: 'mention', props: { memberId: item.candidate.id, name: item.candidate.name } },
    ' ',
  ]);
}

/** BlockNote's menu, keyed by member: two people may share a name. */
export function MentionMenu({ items, loadingState, selectedIndex, onItemClick }: SuggestionMenuProps<MentionItem>) {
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
      {!rows.length && loadingState !== 'loading-initial' && (
        <Components.SuggestionMenu.EmptyItem className="bn-suggestion-menu-item">
          Nobody who can read this page has that name
        </Components.SuggestionMenu.EmptyItem>
      )}
      {loadingState !== 'loaded' && <Components.SuggestionMenu.Loader className="bn-suggestion-menu-loader" />}
    </Components.SuggestionMenu.Root>
  );
}
