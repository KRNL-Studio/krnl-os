// Stand-ins for the homes tests: browser storage in memory, and the desktop app's native side
// (krnl-desktop src/remote_homes.rs) as the page sees it, with the same rules the Rust tests check there:
// a token is kept with its address, and a call naming another address is refused.
import { convexToJson } from 'convex/values';
import type { NativeBridge } from '../native';

export class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
  dump() {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('\n');
  }
}

export type Call = { command: string; args: any };
export type Probe = { ok: boolean; homeAuth?: string; kind?: string; message?: string };

export type FakeNative = NativeBridge & {
  calls: Call[];
  records: Map<string, { endpoint: string; token: string; cloud?: string }>;
  /** The device's KRNL Cloud account (krnl-desktop remote_homes/cloud.rs), or null when signed out. */
  cloudAccount: any;
  /** The account a browser sign-in comes back with. */
  cloudSignIn: any;
  workosEmail: string;
  /** False for an app built before KRNL Cloud sign-in: its cloud commands do not exist. */
  cloudCommands: boolean;
  /** How many times KRNL Cloud was asked for the account's workspaces. */
  cloudListings: number;
  /** Tokens the servers accept; any other gets `auth`. */
  accepted: Set<string>;
  /** Invite codes the servers will trade, once each, for a token they accept. */
  invites: Set<string>;
  /** Overrides the connection test for an address. */
  health: Map<string, Probe>;
  /** Make a command fail, once or always. */
  fail: Map<string, string>;
  /** Hold `remote_home_probe` answers until released. */
  holdProbes: boolean;
  held: (() => void)[];
  /** Hold `remote_home_fetch` calls until released, as calls waiting for a place on the native side. */
  holdFetches: boolean;
  heldFetches: (() => void)[];
  /** Calls the page cancelled, by request id. */
  cancelled: Set<string>;
  /** Calls the native side sent to a server. */
  sent: any[];
  /** The RPC value for each call, by home address. */
  value: (endpoint: string, call: { kind: string; path: string; args: any }) => unknown;
  /** Answer a non-RPC request. */
  other: (args: any) => { status: number; body?: unknown } | null;
};

/** A command's refusal, as Tauri gives it: the command's error string, not an Error. */
function refuse(message: string): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- Tauri rejects with the command's own string
  throw message;
}

const enc = (text: string) => btoa(unescape(encodeURIComponent(text)));
const dec = (b64: string) => decodeURIComponent(escape(atob(b64)));

export function fakeNative(): FakeNative {
  const native: FakeNative = {
    calls: [],
    records: new Map(),
    cloudAccount: null,
    cloudSignIn: null,
    workosEmail: 'ana@example.com',
    cloudCommands: true,
    cloudListings: 0,
    accepted: new Set(),
    invites: new Set(),
    health: new Map(),
    fail: new Map(),
    holdProbes: false,
    held: [],
    holdFetches: false,
    heldFetches: [],
    cancelled: new Set(),
    sent: [],
    value: () => null,
    other: () => null,
    invoke: async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
      native.calls.push({ command, args });
      const failure = native.fail.get(command);
      if (failure) refuse(failure);
      const a = args as any;
      if (command.startsWith('cloud_') && !native.cloudCommands) refuse(`Command ${command} not found`);
      // A Cloud home's request carries a workspace token while the device is signed in to KRNL Cloud.
      const takes = (r: { token: string; cloud?: string }) =>
        r.cloud ? !!native.cloudAccount : native.accepted.has(r.token);
      const saved = (ref: string, endpoint: string) => {
        const r = native.records.get(ref);
        if (!r) refuse('This home has no token saved on this device.');
        if (r.endpoint !== endpoint) refuse("This home's saved token is for another address.");
        return r;
      };
      switch (command) {
        case 'remote_home_sign_in': {
          native.records.set(a.authRef, { endpoint: a.endpoint, token: 'browser' });
          native.accepted.add('browser');
          return native.workosEmail as T;
        }
        case 'remote_home_save': {
          const r = native.records.get(a.authRef);
          if (r && r.endpoint !== a.endpoint) refuse('This sign-in name is already used for another address.');
          native.records.set(a.authRef, { endpoint: a.endpoint, token: a.token });
          return null as T;
        }
        case 'remote_home_redeem': {
          const r = native.records.get(a.authRef);
          if (r && r.endpoint !== a.endpoint) refuse('This sign-in name is already used for another address.');
          if (!native.invites.has(a.code))
            refuse('This invite is not one this server knows. It may have been used already.');
          native.invites.delete(a.code);
          const token = `krnld1.device-token-for-${a.code.slice(7, 15)}`;
          native.accepted.add(token);
          native.records.set(a.authRef, { endpoint: a.endpoint, token });
          return { name: 'Ana', email: 'ana@example.com', admin: false } as T;
        }
        case 'remote_home_forget': {
          const r = native.records.get(a.authRef);
          if (r && r.endpoint !== a.endpoint) refuse("This home's saved token is for another address.");
          native.records.delete(a.authRef);
          return null as T;
        }
        case 'remote_home_status': {
          const r = native.records.get(a.authRef);
          const ok = !!r && r.endpoint === a.endpoint;
          return { saved: ok, endpoint: ok ? r.endpoint : null } as T;
        }
        case 'remote_home_probe': {
          if (native.holdProbes) await new Promise<void>((r) => native.held.push(r));
          const given = native.health.get(a.endpoint);
          if (given) return given as T;
          let token: string | null = a.token ?? null;
          if (!token && a.authRef) {
            try {
              const r = saved(a.authRef, a.endpoint);
              if (r.cloud) {
                if (!native.cloudAccount) refuse('Sign in to KRNL Cloud on this device to open this home.');
                return { ok: true, message: 'Connected.' } as T;
              }
              token = r.token;
            } catch (e) {
              return { ok: false, kind: 'auth', message: String(e) } as T;
            }
          }
          if (token && !native.accepted.has(token))
            return { ok: false, kind: 'auth', message: 'The server refused this token.' } as T;
          return { ok: true, message: token ? 'Connected. The server accepted this token.' : 'Connected.' } as T;
        }
        case 'remote_home_fetch': {
          if (!/^page_[0-9a-f]{32}$/.test(a.page) || !/^req_[0-9a-f]{24}$/.test(a.request))
            refuse('This request has no valid id.');
          if (native.cancelled.has(a.request)) refuse('This request was cancelled.');
          if (native.holdFetches) await new Promise<void>((r) => native.heldFetches.push(r));
          if (native.cancelled.has(a.request)) refuse('This request was cancelled.');
          native.sent.push(a);
          const r = saved(a.authRef, a.endpoint);
          if (!takes(r)) return { status: 401, headers: [], body: enc('{}') } as T;
          if (a.path === '/api/rpc') {
            const body = JSON.parse(dec(a.body)) as { calls: { kind: string; path: string; args: any }[] };
            const results = body.calls.map((call) => ({
              status: 'success',
              value: convexToJson(native.value(a.endpoint, call) as any),
              deps: [{ topic: 'atlas-wR-items', tables: ['items'] }],
            }));
            return {
              status: 200,
              headers: [['content-type', 'application/json']],
              body: enc(JSON.stringify({ results })),
            } as T;
          }
          if (a.path === '/api/realtime-token')
            return { status: 200, headers: [], body: enc(JSON.stringify({ pass: null })) } as T;
          const answer = native.other(a) ?? { status: 404, body: { error: 'not_found' } };
          return {
            status: answer.status,
            headers: [['content-type', 'application/json']],
            body: enc(JSON.stringify(answer.body ?? {})),
          } as T;
        }
        case 'cloud_account':
          // Asked without the listing, the native side answers from the keychain alone.
          if (a.list === false) return (native.cloudAccount && { ...native.cloudAccount, workspaces: [] }) as T;
          native.cloudListings += 1;
          return native.cloudAccount as T;
        case 'cloud_sign_in':
          if (!native.cloudSignIn) refuse('The sign-in was cancelled.');
          native.cloudAccount = native.cloudSignIn;
          return native.cloudAccount as T;
        case 'cloud_sign_out':
          native.cloudAccount = null;
          return null as T;
        case 'cloud_home_save': {
          const r = native.records.get(a.authRef);
          if (r && r.endpoint !== a.endpoint) refuse('This sign-in name is already used for another address.');
          native.records.set(a.authRef, { endpoint: a.endpoint, token: '', cloud: a.workspace });
          return null as T;
        }
        case 'remote_home_cancel':
          native.cancelled.add(a.request);
          return null as T;
        case 'remote_home_broadcast':
          saved(a.authRef, a.endpoint);
          return 202 as T;
        case 'remote_home_socket_open':
          saved(a.authRef, a.endpoint);
          return 1 as T;
        case 'remote_home_socket_next':
          return new Promise<T>(() => {});
        default:
          return null as T;
      }
    },
  };
  return native;
}

/** Make this page the desktop app's window, with `native` as its native side. Returns the undo. */
export function asDesktopWindow(native: NativeBridge): () => void {
  const w = window as unknown as Record<string, unknown>;
  w.__KRNL_LOCAL__ = { token: 'local-launch-token' };
  w.__TAURI_INTERNALS__ = { invoke: native.invoke };
  return () => {
    delete w.__KRNL_LOCAL__;
    delete w.__TAURI_INTERNALS__;
  };
}

export const settle = () => new Promise((r) => setTimeout(r, 0));
