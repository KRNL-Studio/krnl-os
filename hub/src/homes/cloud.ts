/* KRNL Cloud from the desktop app: sign this device in once, in the system browser, and keep the account's
   workspaces as Cloud homes. The native side (krnl-desktop src/remote_homes/cloud.rs) holds the sign-in in the
   system keychain and never hands it to the page: the page sees the account's email and workspaces only. A
   Cloud home's requests go through the same native transport as any remote home's.

   An app built before these commands existed refuses them; every call here then says KRNL Cloud sign-in is
   not available, and the page offers it nowhere. Nothing here reaches KRNL Cloud until the person chooses it:
   KRNL Cloud is one of the hosts in the add dialog, and only once it is chosen is its dashboard asked whether
   it answers (`cloudAnswers`), so the sign-in is never a button that can only fail. */
import { isMac } from '@/lib/keys';
import { nativeError, type NativeBridge } from './native';
import { deviceName } from './invite';
import { testConnection } from './probe';
import type { HomeRegistry } from './registry';
import type { HostType, WorkspaceHome } from './types';
import type { HomeVault } from './vault';

/** One workspace the account owns, as the dashboard lists it (krnl-api cloud_device `CloudWorkspace`). */
export type CloudWorkspace = {
  id: string;
  display_name: string;
  slug?: string | null;
  plan: string;
  status: string;
  /** Where it is reached, once it can be opened. */
  origin?: string | null;
  /** Whether the dashboard has a billing portal for it. */
  billing_portal?: boolean;
};

export type CloudAccount = {
  email: string;
  dashboard: string;
  workspaces: CloudWorkspace[];
  /** Signed in, but the workspaces could not be listed just now. */
  error?: string | null;
};

/** The page `cloud_open` takes: the dashboard, or a workspace's billing. */
export type CloudPage = 'dashboard' | 'billing';

export const PLAN_LABEL: Record<string, string> = { personal: 'Personal', team: 'Team' };
export const planLabel = (plan: string) => PLAN_LABEL[plan] ?? plan;

/** Whether the native side refused because it has no such command: an app built before KRNL Cloud sign-in. */
function missing(error: unknown): boolean {
  return /command .*not (found|allowed)|not allowed|unknown command/i.test(nativeError(error));
}

export interface CloudAccess {
  /** The signed-in account, null when signed out, or 'unavailable' when this app has no KRNL Cloud sign-in.
   *  With `list: false` it is the account as this device keeps it, with no workspaces: KRNL Cloud is not asked. */
  account: (options?: { list?: boolean }) => Promise<CloudAccount | null | 'unavailable'>;
  /** Sign in through the system browser; resolves once the browser comes back. */
  signIn: () => Promise<CloudAccount>;
  cancel: () => Promise<void>;
  signOut: () => Promise<void>;
  open: (page: CloudPage, workspace?: string) => Promise<void>;
}

export function cloudAccess(bridge: NativeBridge | null): CloudAccess {
  const call = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (!bridge) throw new Error('KRNL Cloud sign-in needs the KRNL OS desktop app.');
    try {
      return await bridge.invoke<T>(command, args);
    } catch (e) {
      throw new Error(
        missing(e) ? 'This version of the app cannot sign in to KRNL Cloud. Update KRNL OS.' : nativeError(e),
      );
    }
  };
  return {
    account: async (options) => {
      if (!bridge) return 'unavailable';
      try {
        return (await bridge.invoke<CloudAccount | null>('cloud_account', { list: options?.list ?? true })) ?? null;
      } catch (e) {
        if (missing(e)) return 'unavailable';
        throw new Error(nativeError(e));
      }
    },
    signIn: () => call<CloudAccount>('cloud_sign_in', { device: deviceName() }),
    cancel: () => call<void>('cloud_sign_in_cancel'),
    signOut: () => call<void>('cloud_sign_out'),
    open: (page, workspace) => call<void>('cloud_open', { page, workspace: workspace ?? null }),
  };
}

/** The dashboard a release build signs in to (krnl-desktop remote_homes/cloud.rs `DEFAULT_DASHBOARD`). */
export const CLOUD_DASHBOARD = 'https://app.krnlcloud.app';
/** How long one answer to `cloudAnswers` is kept. */
export const CLOUD_CHECK_MS = 60_000;

let checked: { bridge: NativeBridge; at: number; answer: Promise<boolean>; known?: boolean } | null = null;

/** The kept answer of `cloudAnswers`, if there is one and it has come: a page can show it at once. */
export function cloudAnswered(bridge: NativeBridge | null, now: number = Date.now()): boolean | undefined {
  if (!bridge) return false;
  return checked && checked.bridge === bridge && now - checked.at < CLOUD_CHECK_MS ? checked.known : undefined;
}

/**
 * Whether KRNL Cloud can be signed in to from here now: this app has the commands, and the dashboard answers its
 * health check. The check is the connection test a home gets (`remote_home_probe` on `/healthz`, no token, one
 * deadline), sent to the dashboard this device is signed in to, or else to the release build's. It goes over the
 * network, so only a choice of KRNL Cloud asks it (useCloudAnswers). The answer is kept for `CLOUD_CHECK_MS`, so
 * choosing KRNL Cloud again in that time asks once.
 */
export function cloudAnswers(bridge: NativeBridge | null, now: number = Date.now()): Promise<boolean> {
  if (!bridge) return Promise.resolve(false);
  if (checked && checked.bridge === bridge && now - checked.at < CLOUD_CHECK_MS) return checked.answer;
  const answer = (async () => {
    const account = await cloudAccess(bridge)
      .account({ list: false })
      .catch(() => null);
    if (account === 'unavailable') return false;
    const health = await testConnection({ endpointUrl: account?.dashboard ?? CLOUD_DASHBOARD }, { bridge });
    return health.ok;
  })();
  const entry: NonNullable<typeof checked> = { bridge, at: now, answer };
  void answer.then((known) => {
    entry.known = known;
  });
  checked = entry;
  return answer;
}

/** The Cloud home for `workspace`, if this page has one. */
export function cloudHomeOf(registry: HomeRegistry, workspace: string): WorkspaceHome | undefined {
  return registry.list().find((h) => h.authMode === 'cloud' && h.cloudWorkspace === workspace);
}

/** A workspace that can be opened as a home: the dashboard gives an address only for one that is running. */
export const openable = (w: CloudWorkspace): w is CloudWorkspace & { origin: string } =>
  typeof w.origin === 'string' && w.origin.length > 0;

export const STATUS_LABEL: Record<string, string> = {
  ready: 'Running',
  provisioning: 'Starting',
  pending_checkout: 'Waiting for payment',
  suspended: 'Suspended',
  needs_attention: 'Needs attention',
  deleting: 'Being deleted',
};
export const statusLabel = (status: string) => STATUS_LABEL[status] ?? status.replace(/_/g, ' ');

/**
 * Keep each of the account's workspaces that can be opened as a Cloud home, and keep the sign-in record of
 * any Cloud home already listed (a home added before a sign-out needs its record again). Answers the homes
 * added, and the first refusal, if any, as a message.
 */
export async function addCloudHomes(
  account: CloudAccount,
  registry: HomeRegistry,
  vault: HomeVault,
): Promise<{ added: WorkspaceHome[]; error: string | null }> {
  const added: WorkspaceHome[] = [];
  let error: string | null = null;
  for (const w of account.workspaces.filter(openable)) {
    try {
      const listed = cloudHomeOf(registry, w.id);
      if (listed) {
        if (listed.endpointUrl === w.origin) await vault.saveCloud(listed);
        continue;
      }
      if (registry.list().some((h) => h.endpointUrl === w.origin)) continue;
      const home = registry.draft({
        name: w.display_name.slice(0, 60) || 'KRNL Cloud',
        hostType: 'cloud',
        endpointUrl: w.origin,
        authMode: 'cloud',
        cloudWorkspace: w.id,
      });
      await vault.saveCloud(home);
      try {
        added.push(registry.insert(home));
      } catch (e) {
        await vault.forget(home).catch(() => {});
        throw e;
      }
    } catch (e) {
      error ??= e instanceof Error ? e.message : 'A workspace could not be added.';
    }
  }
  return { added, error };
}

/** In the desktop app, where a workspace's deletion happens: on the home it is in, which may not be this computer. */
export function whereDeleted(hostType: HostType | undefined): string {
  if (hostType === 'cloud')
    return ' This deletes it on KRNL Cloud, where this home runs. To end its plan and billing, use the KRNL Cloud dashboard.';
  if (hostType && hostType !== 'local') return ' This deletes it on the server this home runs on.';
  return ` This deletes it from ${isMac ? 'this Mac' : 'this computer'} only. Workspaces on servers are not touched.`;
}
