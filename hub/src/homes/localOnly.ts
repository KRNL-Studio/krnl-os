/* What only the Local home is told: this device's own sign-in. A remote home knows its user from its token,
   so it is sent no name, email or picture from the Local profile (users.ensure's hints). */
import { LOCAL_HOME_ID } from './types';

type LocalUser =
  | {
      firstName?: string | null;
      lastName?: string | null;
      email?: string | null;
      profilePictureUrl?: string | null;
    }
  | null
  | undefined;

export type ProfileHint = { name?: string; email?: string; avatarUrl?: string };

/** `users.ensure`'s hints for `homeId`: the Local profile on the Local home, nothing on any other. */
export function profileHint(homeId: string, user: LocalUser): ProfileHint {
  if (homeId !== LOCAL_HOME_ID) return {};
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || undefined;
  return { name, email: user?.email ?? undefined, avatarUrl: user?.profilePictureUrl ?? undefined };
}

/* Pages that belong to this device's own core: the MCP connection review. The desktop app opens it for a
   request waiting on the Local core (its handoff), so it is always read, approved and discarded there, never
   on a remote home the window had open. */
const LOCAL_ONLY_PATHS = ['/connect/mcp'];

/** Whether `pathname` is a page only the Local home shows. */
export function isLocalOnlyPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, '') || '/';
  return LOCAL_ONLY_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}
