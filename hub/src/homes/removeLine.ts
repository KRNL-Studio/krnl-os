import { isMac } from '@/lib/keys';
import { isChatDraftKey, parseChatDraft } from '@/chat/drafts';
import { keptPageBackup } from '@/docs/saveState';
import { isIssueDraftKey, keptIssueDraft } from '@/issues/newIssueDraft';
import { homeKeyPrefix, safeStorage } from './scope';
import type { WorkspaceHome } from './types';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function unsentHomeData(homeId: string, storage: Storage | null, now: number) {
  const counts = { boards: 0, changes: 0, chats: 0, issues: 0, complete: !!storage };
  const pages = new Set<string>();
  const prefix = homeKeyPrefix(homeId);
  try {
    for (let i = 0; storage && i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const raw = storage.getItem(key);
      if (isChatDraftKey(rest)) {
        const chat = parseChatDraft(raw, now);
        if (chat && (chat.text.trim() || chat.unsent.length)) counts.chats++;
      } else if (isIssueDraftKey(rest)) {
        if (keptIssueDraft(raw, now)) counts.issues++;
      } else if (rest.startsWith('atlas.canvas.outbox.')) {
        const queue: unknown = JSON.parse(raw ?? 'null');
        if (!Array.isArray(queue)) counts.complete = false;
        else if (queue.length) {
          counts.boards++;
          counts.changes += queue.length;
        }
      } else {
        const page = /^(?:(.+)\.)?atlas\.(unsaved|native-doc-draft\.v1)\.([^.]+)/.exec(rest);
        if (!page) continue;
        if (page[2] === 'unsaved' && !keptPageBackup(raw, now)) continue;
        pages.add(JSON.stringify([page[1], page[3]]));
      }
    }
  } catch {
    counts.complete = false;
  }
  return { ...counts, pages: pages.size };
}

export function removeLine(home: WorkspaceHome, storage: Storage | null = safeStorage(), now = Date.now()): string {
  const here = isMac ? 'This Mac' : 'This computer';
  const token = home.authMode === 'token' && home.authRef ? ' and any saved token' : '';
  const { boards, changes, pages, chats, issues, complete } = unsentHomeData(home.id, storage, now);
  const unsent = [
    pages && plural(pages, 'page draft'),
    chats && plural(chats, 'chat draft'),
    issues && plural(issues, 'New issue draft'),
    changes && `${plural(changes, 'unsent change')} to ${plural(boards, 'canvas', 'canvases')}`,
  ].filter(Boolean);
  const lost = complete
    ? unsent.length ? `${unsent.join(', ')} and any unfinished exports` : 'any drafts, unsent changes and unfinished exports'
    : 'unfinished exports, unsent changes, page drafts, chat drafts, New issue drafts and any other drafts';
  return `${here} forgets the home${token}. It deletes ${lost}. This covers every account of this home on this device. The server and its workspaces stay.`;
}
