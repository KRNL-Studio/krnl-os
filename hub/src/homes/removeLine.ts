import { isMac } from '@/lib/keys';
import { unsentHomeData } from './scope';
import type { WorkspaceHome } from './types';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What Remove does, said whole: the token, the drafts and the unsent changes kept here for that home go too
 *  (`remove` in ManageHomesDialog.tsx), and when there are some, how many. */
export function removeLine(home: WorkspaceHome, storage?: Storage | null): string {
  const here = isMac ? 'This Mac' : 'This computer';
  const { boards, pages } = unsentHomeData(home.id, storage);
  const unsent = [boards && plural(boards, 'board'), pages && plural(pages, 'page')].filter(Boolean).join(' and ');
  return unsent
    ? `${here} forgets it, along with unsent changes to ${unsent} kept only here. The server and its workspaces stay.`
    : `${here} forgets it, along with any drafts and unsent changes kept here for it. The server and its workspaces stay.`;
}
