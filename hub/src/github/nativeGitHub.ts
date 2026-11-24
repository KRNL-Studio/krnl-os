import { ConvexError } from 'convex/values';
import type { Id } from '../../convex/_generated/dataModel';
import { activeHomeIsRemote } from '@/homes/active';

export type GitHubDeviceCommand =
  | { operation: 'status' | 'start' | 'disconnect' | 'install' }
  | { operation: 'poll' | 'open' | 'confirm' | 'cancel'; id: string };

export type GitHubDeviceState =
  | { state: 'disabled' | 'disconnected' | 'cancelled' }
  | { state: 'reconnect'; login?: string }
  | { state: 'connected'; login: string }
  | { state: 'starting'; flowId: string }
  | { state: 'waiting'; flowId: string; userCode: string; verificationUri: string }
  | { state: 'confirm'; flowId: string; login: string }
  | { state: 'failed'; flowId: string; message: string };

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
