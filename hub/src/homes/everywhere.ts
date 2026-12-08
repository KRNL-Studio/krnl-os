/* Every connected home's workspaces in one list, for the sidebar's workspace menu. The open home's come from its
   own client as before. Each other home is asked once, when the menu opens, with a client made for that one
   question and closed straight after: a remote home through the native side with its own sign-in, Local with this
   window's launch token. Nothing one home answers is kept with another's. */
import { useEffect, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { clientFor, type HomeEnv } from './connection';
import { HOME_BEARER } from './transport';
import { isRemote, type WorkspaceHome } from './types';

export type HomeWorkspace = { _id: string; name: string; color: string };
export type HomeWorkspaces = { home: WorkspaceHome; workspaces: HomeWorkspace[] };

/** How long one home may take to answer before the menu leaves it out. */
const ANSWER_MS = 8_000;

function localToken(): string | null {
  if (typeof window === 'undefined') return null;
  const token = (window as { __KRNL_LOCAL__?: { token?: unknown } }).__KRNL_LOCAL__?.token;
  return typeof token === 'string' && token ? token : null;
}

/** `home`'s workspaces, or null when it cannot be asked now (offline, signed out, slow). */
export async function workspacesIn(home: WorkspaceHome, env: HomeEnv): Promise<HomeWorkspace[] | null> {
  const token = isRemote(home) ? HOME_BEARER : localToken();
  if (!token) return null;
  const client = clientFor(home, env);
  client.setAuth(async () => token);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      client.query(api.workspaces.mine, {}) as Promise<HomeWorkspace[]>,
      new Promise<null>((done) => (timer = setTimeout(() => done(null), ANSWER_MS))),
    ]);
    return Array.isArray(answer) ? answer.map(({ _id, name, color }) => ({ _id: String(_id), name, color })) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    void client.close();
  }
}

/** The other homes' workspaces, asked each time `open` turns true. Homes that do not answer are left out. */
export function useOtherHomesWorkspaces(
  homes: readonly WorkspaceHome[],
  current: WorkspaceHome,
  env: HomeEnv,
  open: boolean,
): HomeWorkspaces[] {
  const [found, setFound] = useState<HomeWorkspaces[]>([]);
  const key = homes.map((h) => `${h.id}|${h.endpointUrl}|${h.name}`).join(',');
  useEffect(() => {
    if (!open || !env.bridge) return;
    let live = true;
    const others = homes.filter((h) => h.id !== current.id);
    void Promise.all(others.map(async (home) => ({ home, workspaces: await workspacesIn(home, env) }))).then((all) => {
      if (!live) return;
      setFound(all.flatMap((r) => (r.workspaces?.length ? [{ home: r.home, workspaces: r.workspaces }] : [])));
    });
    return () => {
      live = false;
    };
  }, [open, key, current.id, env]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` names the homes asked
  return found;
}
