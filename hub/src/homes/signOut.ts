import { forgetHomeChatDrafts } from '../chat/drafts';
import { forgetStagedExports } from '../export/staging';
import { forgetHomeIssueDrafts } from '../issues/newIssueDraft';
import { switchHome, type HomesValue } from './context';
import { homeKeyPrefix } from './scope';
import { LOCAL_HOME_ID } from './types';

/** What signing out of one home leaves behind of it: nothing a person had half written there, as a full sign-out does for every
 *  home (auth/forget.ts). Pages and boards keep what is not saved yet, as they do then. It never stops the sign-out, which is done. */
export async function forgetHomeTyping(homeId: string) {
  if (homeId === LOCAL_HOME_ID) return;
  forgetHomeChatDrafts(homeId);
  forgetHomeIssueDrafts(homeId);
  await forgetStagedExports(homeKeyPrefix(homeId)).catch(() => {});
}

/** Sign out on the core and forget this computer's credentials. Keep the home for next time. */
export async function signOutHome({ registry, env }: Pick<HomesValue, 'registry' | 'env'>, home = registry.active()) {
  if (home.authMode !== 'workos') return;
  await env.vault.forget(home);
  if (registry.active().id === home.id) switchHome(registry, LOCAL_HOME_ID);
  await forgetHomeTyping(home.id);
}
