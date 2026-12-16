import { isMac } from '@/lib/keys';
import { unsentHomeData } from './scope';
import type { WorkspaceHome } from './types';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What Remove does, said whole: the token, the drafts and the unsent changes kept here for that home go too
 *  (`remove` in ManageHomesDialog.tsx), and when there are some, how many. */
export function removeLine(home: WorkspaceHome, storage?: Storage | null): string {
  const here = isMac ? 'This Mac' : 'This computer';
  const token = home.authMode === 'token' && home.authRef ? ' and any saved token' : '';
  const { boards, changes, pages } = unsentHomeData(home.id, storage);
  const unsent = [
    pages && `drafts for ${plural(pages, 'page')}`,
    changes && `${plural(changes, 'unsent change')} to ${plural(boards, 'board')}`,
  ].filter(Boolean);
  const lost = unsent.length
    ? `${unsent.join(', ')} and any unfinished exports`
    : 'any drafts, unsent changes and unfinished exports for this home';
  return `${here} forgets the home${token}. It deletes ${lost}. The server and its workspaces stay.`;
}
