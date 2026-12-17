/* Where a workspace lives. A home is one KRNL OS core: this machine's own (Local), a self-hosted server
   (VPS) or KRNL Cloud. Each workspace has one writer, in one home; the sidebar switches between homes and
   the app talks only to the one that is open (docs/VISION-AND-ARCHITECTURE.md, Phase 1). */

export type HostType = 'local' | 'vps' | 'cloud';
/** `cloud`: the device's KRNL Cloud account (krnl-desktop remote_homes/cloud.rs) signs in to the workspace. */
export type HomeAuthMode = 'local' | 'token' | 'workos' | 'cloud';

export type WorkspaceHome = {
  id: string;
  name: string;
  hostType: HostType;
  /** The core's origin, `https://host[:port]`. Empty for the Local home: the page's own origin. */
  endpointUrl: string;
  authMode: HomeAuthMode;
  /** Names the home's secret in the OS keychain (desktop) or in this page's memory (web). Never the secret. */
  authRef?: string;
  /** A KRNL Cloud home's workspace id, on the KRNL Cloud dashboard. Only with authMode `cloud`. */
  cloudWorkspace?: string;
  addedAt: number;
};

export const LOCAL_HOME_ID = 'local';

/** The history entry's home, kept beside the router's own state (context.ts `bindHistory`). */
export const HISTORY_HOME = 'krnlHome';

export const HOST_LABEL: Record<HostType, string> = { local: 'Local', vps: 'VPS', cloud: 'Cloud' };
export const AUTH_LABEL: Record<HomeAuthMode, string> = {
  local: 'Launch token',
  token: 'Bearer token',
  workos: 'WorkOS',
  cloud: 'KRNL Cloud account',
};

export const isRemote = (home: WorkspaceHome) => home.hostType !== 'local';
