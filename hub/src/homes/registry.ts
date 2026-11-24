/* The homes this page knows, and which one is open. Only what is not secret is kept in localStorage: id,
   name, host type, address, auth mode and the name of the secret (authRef). A token is never written here:
   it goes to the OS keychain on the desktop, and stays in memory on the web (vault.ts). What is read back is
   checked field by field, so a stray field (a token someone wrote by hand, an older shape) is dropped and the
   stored list is rewritten without it. */
import { normalizeEndpoint } from './endpoint';
import { LOCAL_HOME_ID, type HomeAuthMode, type HostType, type WorkspaceHome } from './types';

export const HOMES_KEY = 'krnl.homes.v1';
export const ACTIVE_HOME_KEY = 'krnl.homes.active';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const AUTH_REF = /^[A-Za-z0-9_-]{8,64}$/;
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
};

export interface HomeRegistry {
  list: () => readonly WorkspaceHome[];
  get: (id: string) => WorkspaceHome | undefined;
  active: () => WorkspaceHome;
  subscribe: (listener: () => void) => () => void;
  /** Checks and adds a remote home; throws an Error whose message can be shown. */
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
  if (r.authMode !== 'token' && r.authMode !== 'workos') return null;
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

export function createHomeRegistry(
  storage: Storage | null = safeLocalStorage(),
  { now = Date.now, newId = () => randomId('home_'), newAuthRef = () => randomId('ref_') } = {},
): HomeRegistry {
  const listeners = new Set<() => void>();
  let remotes: WorkspaceHome[] = [];
  let activeId = LOCAL_HOME_ID;
  let snapshot: readonly WorkspaceHome[] = [LOCAL_HOME];

  const read = () => {
    let parsed: unknown = [];
    let raw: string | null = null;
    try {
      raw = storage?.getItem(HOMES_KEY) ?? null;
      parsed = raw ? JSON.parse(raw) : [];
    } catch {
      parsed = [];
    }
    const seen = new Set<string>();
    remotes = (Array.isArray(parsed) ? parsed : []).flatMap((h) => {
      const home = stored(h);
      if (!home || seen.has(home.id)) return [];
      seen.add(home.id);
      return [home];
    });
    let active: string | null = null;
    try {
      active = storage?.getItem(ACTIVE_HOME_KEY) ?? null;
    } catch {
      /* storage blocked */
    }
    activeId = active && remotes.some((h) => h.id === active) ? active : LOCAL_HOME_ID;
    snapshot = [LOCAL_HOME, ...remotes];
    // Anything dropped (a secret, a bad entry) leaves storage too.
    if (raw !== null && JSON.stringify(remotes) !== raw) write();
  };

  const write = () => {
    try {
      storage?.setItem(HOMES_KEY, JSON.stringify(remotes));
      storage?.setItem(ACTIVE_HOME_KEY, activeId);
    } catch {
      /* private mode: the homes last for this page */
    }
  };

  const changed = () => {
    snapshot = [LOCAL_HOME, ...remotes];
    write();
    for (const l of [...listeners]) l();
  };

  read();
  if (typeof window !== 'undefined' && storage) {
    // Another window of this app added or removed a home.
    window.addEventListener('storage', (e) => {
      if (e.key !== HOMES_KEY && e.key !== ACTIVE_HOME_KEY) return;
      const before = activeId;
      read();
      // Each window keeps the home it has open unless that home is gone.
      if (before !== activeId && remotes.some((h) => h.id === before)) activeId = before;
      for (const l of [...listeners]) l();
    });
  }

  const find = (id: string) => snapshot.find((h) => h.id === id);

  return {
    list: () => snapshot,
    get: find,
    active: () => find(activeId) ?? LOCAL_HOME,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add: (input) => {
      const name = cleanName(input.name);
      if (input.hostType !== 'vps' && input.hostType !== 'cloud') throw new Error('Choose VPS or Cloud.');
      if (input.authMode !== 'token' && input.authMode !== 'workos') throw new Error('Choose how this home signs in.');
      const endpoint = normalizeEndpoint(input.endpointUrl);
      if (!endpoint.ok) throw new Error(endpoint.error);
      if (remotes.some((h) => h.endpointUrl === endpoint.url))
        throw new Error('This server is already one of your homes.');
      const home: WorkspaceHome = {
        id: newId(),
        name,
        hostType: input.hostType,
        endpointUrl: endpoint.url,
        authMode: input.authMode,
        authRef: newAuthRef(),
        addedAt: now(),
      };
      remotes = [...remotes, home];
      changed();
      return home;
    },
    rename: (id, next) => {
      const name = cleanName(next);
      const home = remotes.find((h) => h.id === id);
      if (!home) throw new Error(id === LOCAL_HOME_ID ? 'The Local home keeps its name.' : 'This home is gone.');
      const renamed = { ...home, name };
      remotes = remotes.map((h) => (h.id === id ? renamed : h));
      changed();
      return renamed;
    },
    remove: (id) => {
      if (id === LOCAL_HOME_ID) throw new Error('The Local home cannot be removed.');
      const home = remotes.find((h) => h.id === id);
      if (!home) throw new Error('This home is gone.');
      remotes = remotes.filter((h) => h.id !== id);
      if (activeId === id) activeId = LOCAL_HOME_ID;
      changed();
      return home;
    },
    setActive: (id) => {
      if (!find(id)) throw new Error('This home is gone.');
      if (activeId === id) return;
      activeId = id;
      changed();
    },
  };
}
