/* The homes this page knows, and which one is open. Only what is not secret is kept in localStorage: id,
   name, host type, address, auth mode and the name of the secret (authRef). A token is never written here:
   it goes to the OS keychain (vault.ts). What is read back is checked field by field, so a stray field (a
   token someone wrote by hand, an older shape) is dropped and the stored list is rewritten without it, and
   an authRef is one home's only.

   The list is shared by every window of the app. Each window keeps its own open home across reloads and
   desktop relaunches. A new window opens the home last chosen in any window. */
import { normalizeEndpoint } from './endpoint';
import { desktopWindowLabel } from './native';
import { HISTORY_HOME, LOCAL_HOME_ID, type HomeAuthMode, type HostType, type WorkspaceHome } from './types';

export const HOMES_KEY = 'krnl.homes.v1';
/** This window's open home, in sessionStorage. */
export const ACTIVE_HOME_KEY = 'krnl.homes.active';
/** The home last opened in any window, in localStorage: where a new window starts. */
export const LAST_HOME_KEY = 'krnl.homes.last';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const AUTH_REF = /^[A-Za-z0-9_-]{8,64}$/;
/** A KRNL Cloud workspace id, as the dashboard writes it. */
export const CLOUD_WORKSPACE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME_MAX = 60;

export const LOCAL_HOME: WorkspaceHome = Object.freeze({
  id: LOCAL_HOME_ID,
  name: 'Local',
  hostType: 'local',
  endpointUrl: '',
  authMode: 'local',
  addedAt: 0,
});

export type NewHome = {
  name: string;
  hostType: Exclude<HostType, 'local'>;
  endpointUrl: string;
  authMode: Exclude<HomeAuthMode, 'local'>;
  /** With authMode `cloud`: the workspace on the KRNL Cloud dashboard. */
  cloudWorkspace?: string;
};

export interface HomeRegistry {
  list: () => readonly WorkspaceHome[];
  get: (id: string) => WorkspaceHome | undefined;
  active: () => WorkspaceHome;
  subscribe: (listener: () => void) => () => void;
  /** Checks a new remote home and names it (id, authRef) without adding it, so its token can be kept first;
   *  throws an Error whose message can be shown. */
  draft: (input: NewHome) => WorkspaceHome;
  /** Adds a drafted home, checked again against the list as it is now. */
  insert: (home: WorkspaceHome) => WorkspaceHome;
  /** `insert(draft(input))`, for a home that keeps no secret yet. */
  add: (input: NewHome) => WorkspaceHome;
  rename: (id: string, name: string) => WorkspaceHome;
  /** Removes a remote home and returns it, so its secret can be forgotten. The Local home stays. */
  remove: (id: string) => WorkspaceHome;
  setActive: (id: string) => void;
}

export function cleanName(name: string): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('Give the home a name.');
  if (clean.length > NAME_MAX) throw new Error(`Keep the name to ${NAME_MAX} characters.`);
  return clean;
}

/** Only the fields a home is made of, and only valid ones. */
function stored(raw: unknown): WorkspaceHome | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ID.test(r.id) || r.id === LOCAL_HOME_ID) return null;
  if (r.hostType !== 'vps' && r.hostType !== 'cloud') return null;
  if (r.authMode !== 'token' && r.authMode !== 'workos' && r.authMode !== 'cloud') return null;
  // A Cloud account home is a KRNL Cloud workspace, named by its id; no other home names one.
  const cloud = r.authMode === 'cloud';
  if (cloud !== (r.cloudWorkspace !== undefined)) return null;
  if (
    cloud &&
    (r.hostType !== 'cloud' || typeof r.cloudWorkspace !== 'string' || !CLOUD_WORKSPACE.test(r.cloudWorkspace))
  )
    return null;
  if (typeof r.name !== 'string') return null;
  if (typeof r.endpointUrl !== 'string') return null;
  const endpoint = normalizeEndpoint(r.endpointUrl);
  if (!endpoint.ok) return null;
  if (r.authRef !== undefined && (typeof r.authRef !== 'string' || !AUTH_REF.test(r.authRef))) return null;
  let name: string;
  try {
    name = cleanName(r.name);
  } catch {
    return null;
  }
  return {
    id: r.id,
    name,
    hostType: r.hostType,
    endpointUrl: endpoint.url,
    authMode: r.authMode,
    ...(typeof r.authRef === 'string' ? { authRef: r.authRef } : {}),
    ...(cloud ? { cloudWorkspace: r.cloudWorkspace as string } : {}),
    addedAt: typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) ? r.addedAt : 0,
  };
}

const randomId = (prefix: string) => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

export function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function safeSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Another window removed the home this one had open, and Local opens in its place: at Local's root, as a switch
 *  would, so the Local app never reads the removed home's address (its workspace ids). The entry is replaced,
 *  not added, so Back does not return to the removed home. */
function leaveRemovedHome() {
  try {
    window.history.replaceState({ ...(window.history.state as object | null), [HISTORY_HOME]: LOCAL_HOME_ID }, '', '/');
  } catch {
    /* a page with no history */
  }
}

export function createHomeRegistry(
  storage: Storage | null = safeLocalStorage(),
  {
    now = Date.now,
    newId = () => randomId('home_'),
    newAuthRef = () => randomId('ref_'),
    session = safeSessionStorage(),
    windowLabel = desktopWindowLabel(),
  }: {
    now?: () => number;
    newId?: () => string;
    newAuthRef?: () => string;
    session?: Storage | null;
    windowLabel?: string;
  } = {},
): HomeRegistry {
  const listeners = new Set<() => void>();
  let remotes: WorkspaceHome[] = [];
  let activeId = LOCAL_HOME_ID;
  let snapshot: readonly WorkspaceHome[] = [LOCAL_HOME];
  const windowHomeKey = windowLabel ? `${ACTIVE_HOME_KEY}.${windowLabel}` : null;

  const read = () => {
    let parsed: unknown = [];
    let raw: string | null = null;
    try {
      raw = storage?.getItem(HOMES_KEY) ?? null;
      parsed = raw ? JSON.parse(raw) : [];
    } catch {
      parsed = [];
    }
    const ids = new Set<string>();
    const refs = new Set<string>();
    remotes = (Array.isArray(parsed) ? parsed : []).flatMap((h) => {
      const home = stored(h);
      // One id, and one secret, per home: a second entry naming either is dropped.
      if (!home || ids.has(home.id) || (home.authRef && refs.has(home.authRef))) return [];
      ids.add(home.id);
      if (home.authRef) refs.add(home.authRef);
      return [home];
    });
    snapshot = [LOCAL_HOME, ...remotes];
    // Anything dropped (a secret, a bad entry) leaves storage too.
    if (raw !== null && JSON.stringify(remotes) !== raw) writeList();
  };

  const get = (store: Storage | null, key: string) => {
    try {
      return store?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const put = (store: Storage | null, key: string, value: string) => {
    try {
      store?.setItem(key, value);
    } catch {
      /* private mode, or storage full: this lasts for the page */
    }
  };

  const writeList = () => put(storage, HOMES_KEY, JSON.stringify(remotes));
  /** Keep a change the person made, or say it was not kept: a home added but never stored would be gone at the
   *  next load, with its token left in the keychain (AddHomeDialog forgets the token when this throws). */
  const commit = (next: WorkspaceHome[]) => {
    try {
      storage?.setItem(HOMES_KEY, JSON.stringify(next));
    } catch {
      throw new Error('This device would not keep the change to your homes. Free some space and try again.');
    }
    remotes = next;
    snapshot = [LOCAL_HOME, ...remotes];
    notify();
  };
  const writeWindowHome = () => {
    put(session, ACTIVE_HOME_KEY, activeId);
    if (windowHomeKey) put(storage, windowHomeKey, activeId);
  };
  const writeActive = () => {
    writeWindowHome();
    put(storage, LAST_HOME_KEY, activeId);
  };

  const notify = () => {
    for (const l of [...listeners]) l();
  };
  const known = (id: string | null) => !!id && remotes.some((h) => h.id === id);

  read();
  // On a desktop relaunch the session is new, but the native label is the same.
  const mine = get(session, ACTIVE_HOME_KEY) ?? (windowHomeKey && get(storage, windowHomeKey));
  const last = get(storage, LAST_HOME_KEY);
  activeId = known(mine) ? mine! : mine === LOCAL_HOME_ID ? LOCAL_HOME_ID : known(last) ? last! : LOCAL_HOME_ID;
  if (windowHomeKey) writeWindowHome();
  if (typeof window !== 'undefined' && storage) {
    // Another window added, renamed or removed a home. Which home this window has open is its own, unless
    // that home is gone.
    window.addEventListener('storage', (e) => {
      if (e.key !== HOMES_KEY) return;
      read();
      if (!known(activeId) && activeId !== LOCAL_HOME_ID) {
        activeId = LOCAL_HOME_ID;
        writeWindowHome();
        leaveRemovedHome();
      }
      notify();
    });
  }

  const find = (id: string) => snapshot.find((h) => h.id === id);

  const taken = (home: { endpointUrl: string; authRef?: string; id?: string }) => {
    if (remotes.some((h) => h.endpointUrl === home.endpointUrl))
      throw new Error('This server is already one of your homes.');
    if (home.id !== undefined && (home.id === LOCAL_HOME_ID || remotes.some((h) => h.id === home.id)))
      throw new Error('This home is already added.');
    if (home.authRef && remotes.some((h) => h.authRef === home.authRef))
      throw new Error('This sign-in is already used by another home.');
  };

  function draft(input: NewHome): WorkspaceHome {
    const name = cleanName(input.name);
    if (input.hostType !== 'vps' && input.hostType !== 'cloud') throw new Error('Choose VPS or Cloud.');
    if (input.authMode === 'workos' && input.hostType !== 'vps') throw new Error('WorkOS needs a self-hosted server.');
    if (input.authMode !== 'token' && input.authMode !== 'cloud' && input.authMode !== 'workos')
      throw new Error('Choose how this home signs in.');
    const cloud = input.authMode === 'cloud';
    if (cloud && (input.hostType !== 'cloud' || !input.cloudWorkspace || !CLOUD_WORKSPACE.test(input.cloudWorkspace)))
      throw new Error('This is not a KRNL Cloud workspace.');
    const endpoint = normalizeEndpoint(input.endpointUrl);
    if (!endpoint.ok) throw new Error(endpoint.error);
    const home: WorkspaceHome = {
      id: newId(),
      name,
      hostType: input.hostType,
      endpointUrl: endpoint.url,
      authMode: input.authMode,
      authRef: newAuthRef(),
      ...(cloud ? { cloudWorkspace: input.cloudWorkspace } : {}),
      addedAt: now(),
    };
    taken(home);
    return home;
  }

  function insert(given: WorkspaceHome): WorkspaceHome {
    const home = stored(given);
    if (!home) throw new Error('This home is not one KRNL OS can keep.');
    if (home.authMode === 'workos' && (!home.authRef || home.hostType !== 'vps'))
      throw new Error('WorkOS needs a server and a saved sign-in.');
    taken(home);
    commit([...remotes, home]);
    return home;
  }

  return {
    list: () => snapshot,
    get: find,
    active: () => find(activeId) ?? LOCAL_HOME,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    draft,
    insert,
    add: (input) => insert(draft(input)),
    rename: (id, next) => {
      const name = cleanName(next);
      const home = remotes.find((h) => h.id === id);
      if (!home) throw new Error(id === LOCAL_HOME_ID ? 'The Local home keeps its name.' : 'This home is gone.');
      const renamed = { ...home, name };
      commit(remotes.map((h) => (h.id === id ? renamed : h)));
      return renamed;
    },
    remove: (id) => {
      if (id === LOCAL_HOME_ID) throw new Error('The Local home cannot be removed.');
      const home = remotes.find((h) => h.id === id);
      if (!home) throw new Error('This home is gone.');
      commit(remotes.filter((h) => h.id !== id));
      if (activeId === id) {
        activeId = LOCAL_HOME_ID;
        writeActive();
        notify();
      }
      return home;
    },
    setActive: (id) => {
      if (!find(id)) throw new Error('This home is gone.');
      if (activeId === id) return;
      activeId = id;
      writeActive();
      notify();
    },
  };
}
