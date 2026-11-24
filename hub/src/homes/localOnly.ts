/* What only the Local home is told: this device's own sign-in. A remote home knows its user from its token,
   so it is sent no name, email or picture from the Local profile (users.ensure's hints). */
import { LOCAL_HOME_ID } from './types';

type LocalUser = {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  profilePictureUrl?: string | null;
} | null | undefined;

export type ProfileHint = { name?: string; email?: string; avatarUrl?: string };

/** `users.ensure`'s hints for `homeId`: the Local profile on the Local home, nothing on any other. */
export function profileHint(homeId: string, user: LocalUser): ProfileHint {
  if (homeId !== LOCAL_HOME_ID) return {};
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || undefined;
  return { name, email: user?.email ?? undefined, avatarUrl: user?.profilePictureUrl ?? undefined };
}
