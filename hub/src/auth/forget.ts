import { forgetChatDrafts } from '../chat/drafts';
import { forgetExports } from '../export/staging';
import { forgetIssueDrafts } from '../issues/newIssueDraft';
import { forgetMemory } from '../memory/kept';
import { forgetAccountTheme } from '../theme/resolver';
import { forgetMade } from '../theme/worn';
import { endEverywhere } from './signedOut';

/** Signing out on purpose leaves nothing on this device that the next person could read: half-written chat messages, issues and
 *  lines of About me, a staged export, the account's own colours and the themes they made. A session that runs out keeps them, so
 *  signing back in finds the typing. */
export async function forgetPerson() {
  // First, so that no tab writes anything down again behind the rest.
  endEverywhere();
  forgetChatDrafts();
  forgetIssueDrafts();
  forgetMemory();
  forgetAccountTheme();
  await forgetMade();
  await forgetExports();
}
