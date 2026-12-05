import { ConvexError } from 'convex/values';
import { formatDistanceStrict } from 'date-fns';
import type { Id } from '../../convex/_generated/dataModel';
import { activeHomeIsRemote } from '@/homes/active';

/** When the poller last read a repository, as its row says it: "just now" inside the first minute rather than
 *  "0 seconds ago", then "2 minutes ago". */
export function checkedLine(checkedAt: number | null, now = Date.now()) {
  if (!checkedAt) return 'Not checked yet.';
  if (now - checkedAt < 60_000) return 'Checked GitHub just now.';
  return `Checked GitHub ${formatDistanceStrict(checkedAt, now, { addSuffix: true })}.`;
}

export type GitHubDeviceCommand =
  | { operation: 'status' | 'start' | 'disconnect' | 'install' }
  | { operation: 'poll' | 'open' | 'confirm' | 'cancel'; id: string }
  | { operation: 'useToken'; token: string };

/** What the core says about the ways in when no sign-in is open. A core from before tokens leaves both out. */
type Ways = { appSignIn?: boolean; appSignInUnavailable?: string };

export type GitHubDeviceState =
  | { state: 'disabled' | 'cancelled' }
  | ({ state: 'disconnected' } & Ways)
  | ({ state: 'reconnect'; login?: string; via?: 'app' | 'token' } & Ways)
  | ({ state: 'connected'; login: string; via?: 'app' | 'token' } & Ways)
  | { state: 'starting'; flowId: string }
  | { state: 'waiting'; flowId: string; userCode: string; verificationUri: string }
  | { state: 'confirm'; flowId: string; login: string }
  | { state: 'failed'; flowId: string; message: string };

/** GitHub's form for a new fine-grained token, filled in with what KRNL OS reads (docs/github.md). The person
 *  still picks the repositories and can change anything before creating it. */
export const NEW_TOKEN_URL =
  'https://github.com/settings/personal-access-tokens/new?' +
  new URLSearchParams({
    name: 'KRNL OS',
    description: 'Lets KRNL OS on this computer read repositories, issues and pull requests.',
    expires_in: '90',
    contents: 'read',
    issues: 'read',
    pull_requests: 'read',
    metadata: 'read',
  }).toString();

/** The desktop app's launch token, for the Local core's GitHub device flow. None while a remote home is open:
 *  that home's projects are not the Local core's, and the launch token is for this machine's core alone. */
export function nativeGitHubToken() {
  if (typeof window === 'undefined' || activeHomeIsRemote()) return undefined;
  return (window as { __KRNL_LOCAL__?: { token: string } }).__KRNL_LOCAL__?.token;
}

export async function githubDevice(
  token: string,
  projectId: Id<'projects'>,
  command: GitHubDeviceCommand,
  signal?: AbortSignal,
): Promise<GitHubDeviceState> {
  const response = await fetch('/api/native/github', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, command }),
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 404 && body && typeof body === 'object' && 'error' in body && body.error === 'not_found') {
    return { state: 'disabled' };
  }
  if (!response.ok) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    throw new ConvexError({
      code: typeof error?.code === 'string' ? error.code : 'github_device_failed',
      message: typeof error?.message === 'string' ? error.message : 'GitHub sign-in did not finish. Try again.',
    });
  }
  return body as GitHubDeviceState;
}

/** Why the desktop's GitHub poller is not reading GitHub right now. */
export type GitHubPollPause = {
  reason: 'background' | 'rate_limited' | 'offline' | 'signed_out';
  /** When it reads again, in milliseconds since the epoch, when that is known. */
  until?: number;
};

/** What the desktop's GitHub poller says about a project's repositories (krnl `github_poll.rs`). */
export type GitHubPollStatus = {
  pause: GitHubPollPause | null;
  repos: { id: string; checkedAt: number | null; error: string | null }[];
};

/** When the core last read GitHub for each of the project's repositories. Null from a core without the poller
 *  (one built before it refuses the operation as a bad request): then the desktop hears nothing between imports.
 *  Any other failure throws, so a passing error does not look like a core without the poller. */
export async function githubPoll(
  token: string,
  projectId: Id<'projects'>,
  operation: 'pollStatus' | 'pollNow',
  signal?: AbortSignal,
): Promise<GitHubPollStatus | null> {
  const response = await fetch('/api/native/github', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, command: { operation } }),
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    redirect: 'error',
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
    if (response.status === 400 && code === 'bad_request') return null;
    throw new Error(`GitHub status failed (${response.status})`);
  }
  if (!body || typeof body !== 'object' || !Array.isArray((body as { repos?: unknown }).repos)) return null;
  return body as GitHubPollStatus;
}
