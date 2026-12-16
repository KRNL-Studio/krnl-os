import { ConvexError } from 'convex/values';
import { activeHomeIsRemote } from '@/homes/active';

/**
 * Settings, Connectors, on the desktop app's own core (krnl-api `native_connectors`). The core answers only the
 * app's window, with its launch token. A core that does not run connectors (the hosted app, a server) answers
 * 404, and the section stays hidden. Keys typed here go to the core once and are kept in the computer's keychain:
 * nothing here stores them, and the core never sends them back.
 */

export type ConnectorId = 'github' | 'stripe' | 'burn-alerts' | 'webhooks' | 'gmail' | 'calendar';

export type ConnectorState = {
  id: ConnectorId;
  /** False for connectors that need a public URL, with `note` saying so. */
  available: boolean;
  note: string | null;
  configured: boolean;
  enabled: boolean;
  config: Record<string, unknown> | null;
  /** Which keys are kept, never their values. */
  secrets: Record<string, boolean>;
  /** From the running sidecar, when it runs. */
  loaded?: boolean;
  loadError?: string | null;
  lastSuccessAt?: string | null;
  lastError?: string | null;
  failures?: number;
  syncing?: boolean;
};

export type ConnectorsStatus = {
  runtime: {
    node: { state: 'ready' | 'old'; version: string } | { state: 'missing' };
    minimumNode: string;
    bundled: boolean;
    /**
     * The Node the app downloads when this computer has none new enough, the first time a connector is on. `null`
     * while none is being downloaded. Absent from a core that does not download Node.
     */
    download?:
      { state: 'downloading'; received: number; total: number | null } | { state: 'failed'; message: string } | null;
    /** The Node release it downloads, or null where it cannot for this computer. */
    downloadVersion?: string | null;
  };
  sidecar:
    | { state: 'stopped' | 'starting' }
    | { state: 'running'; since: number }
    | { state: 'restarting'; attempt: number; retryAt: number; lastExit: string; lastError: string | null };
  /** `keyEndsAt`: when the sidecar's workspace key ends, in ms. The core renews it a month before. */
  workspace: { id: string; projectId: string; projectName: string; keyEndsAt?: number } | null;
  connectors: ConnectorState[];
};

export type ConnectorsCommand =
  | { operation: 'status' }
  | {
      operation: 'save';
      workspaceId: string;
      projectId: string;
      connector: ConnectorId;
      enabled: boolean;
      config: Record<string, unknown>;
      /** Only the keys typed this time; a blank one keeps the saved key. */
      secrets: Record<string, string>;
    }
  | { operation: 'enable'; connector: ConnectorId; enabled: boolean }
  | { operation: 'sync'; connector?: ConnectorId }
  | { operation: 'remove'; connector: ConnectorId }
  /** Downloads Node again after a download that failed. */
  | { operation: 'installNode' };

/** The desktop window's launch token, while the Local home is open. Elsewhere there are no local connectors. */
export function connectorsToken(): string | undefined {
  if (typeof window === 'undefined' || activeHomeIsRemote()) return undefined;
  return (window as { __KRNL_LOCAL__?: { token: string } }).__KRNL_LOCAL__?.token;
}

/** Null when this core does not run connectors. */
export async function connectors(
  token: string,
  command: ConnectorsCommand,
  signal?: AbortSignal,
): Promise<ConnectorsStatus | null> {
  const response = await fetch('/api/native/connectors', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal,
  });
  // A core without the route answers 404, as JSON or as plain text.
  if (response.status === 404 && command.operation === 'status') return null;
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    throw new ConvexError({
      code: typeof error?.code === 'string' ? error.code : 'connectors_failed',
      message: typeof error?.message === 'string' ? error.message : 'Connectors could not answer. Try again.',
    });
  }
  return body as ConnectorsStatus;
}
