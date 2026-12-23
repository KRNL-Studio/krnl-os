import type { BadgeTone } from '@/components/ui/badge';
import { nativeBridge, nativeError, type NativeBridge } from '@/homes/native';

/**
 * krnld, the runner, on this computer, as the desktop app runs it (krnl-desktop src/local_runner.rs). Only the
 * app's own window has these commands. Anywhere else, and in an older app without them, there is no local runner
 * to show, and the page offers Connect a device as before.
 */
export type LocalRunnerState =
  'unavailable' | 'not_installed' | 'stopped' | 'starting' | 'idle' | 'running' | 'revoked' | 'error';

export type LocalRunnerStatus = {
  state: LocalRunnerState;
  runs?: number;
  error?: string;
  device?: string;
  /** The workspace krnld was paired with: its name, and its id. */
  workspace?: string;
  workspaceId?: string;
  keepRunning: boolean;
};

/**
 * Whether krnld runs agents for a workspace other than `here`. The app pairs it with one workspace of its core; any
 * other workspace's page says where it runs rather than showing its state as its own.
 */
export function pairedElsewhere(s: LocalRunnerStatus, here: { _id: string; name: string }): boolean {
  if (s.state === 'unavailable' || s.state === 'not_installed') return false;
  if (s.workspaceId) return s.workspaceId !== here._id;
  return !!s.workspace && s.workspace !== here.name;
}

const STATES: readonly string[] = [
  'unavailable',
  'not_installed',
  'stopped',
  'starting',
  'idle',
  'running',
  'revoked',
  'error',
];

/** A status the app sent, or null for anything else (an older app, a command it does not have). */
export function readStatus(value: unknown): LocalRunnerStatus | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.state !== 'string' || !STATES.includes(v.state)) return null;
  return {
    state: v.state as LocalRunnerState,
    runs: typeof v.runs === 'number' ? v.runs : undefined,
    error: typeof v.error === 'string' ? v.error : undefined,
    device: typeof v.device === 'string' ? v.device : undefined,
    workspace: typeof v.workspace === 'string' ? v.workspace : undefined,
    workspaceId: typeof v.workspaceId === 'string' ? v.workspaceId : undefined,
    keepRunning: v.keepRunning === true,
  };
}

/** This computer's name for the button: "this Mac" on a Mac, "this computer" elsewhere. */
export function thisComputer(platform: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): string {
  return /Mac/i.test(platform) ? 'this Mac' : 'this computer';
}

/** What the page says of a status, and the badge's tone. */
export function describeStatus(s: LocalRunnerStatus): { label: string; tone: BadgeTone; detail: string } {
  switch (s.state) {
    case 'unavailable':
      return {
        label: 'Not included',
        tone: 'neutral',
        detail:
          'This build of KRNL OS does not include krnld, the runner. Connect a device to run agents with the device kit instead.',
      };
    case 'not_installed':
      return {
        label: 'Off',
        tone: 'neutral',
        detail: 'Agents mentioned here can run on this computer, with your own Claude Code or Codex.',
      };
    case 'stopped':
      return {
        label: 'Stopped',
        tone: 'neutral',
        detail: 'krnld is paired with this workspace but not running, so no agent starts here.',
      };
    case 'starting':
      return { label: 'Starting', tone: 'info', detail: 'krnld is starting and reaching this workspace.' };
    case 'idle':
      return {
        label: 'Idle',
        tone: 'done',
        detail: s.keepRunning
          ? 'Ready for runs, and it keeps running when KRNL OS is closed.'
          : 'Ready for runs while KRNL OS is open.',
      };
    case 'running':
      return {
        label: s.runs && s.runs > 1 ? `Running ${s.runs}` : 'Running',
        tone: 'progress',
        detail: 'An agent is working on this computer now.',
      };
    case 'revoked':
      return { label: 'Revoked', tone: 'blocked', detail: 'This device was revoked. Turn it on again to reconnect.' };
    case 'error':
      return {
        label: 'Error',
        tone: 'blocked',
        detail: s.error || 'krnld stopped. Start it again, or see krnld.log in its folder.',
      };
  }
}

/** The app's local runner commands, or null where there are none. */
export function localRunnerBridge(bridge: NativeBridge | null = nativeBridge()) {
  if (!bridge) return null;
  const call = async (command: string, args?: Record<string, unknown>) => {
    try {
      return readStatus(await bridge.invoke(command, args));
    } catch (error) {
      throw new Error(nativeError(error));
    }
  };
  return {
    /** The status, or null when this app has no local runner commands. */
    status: async () => {
      try {
        return readStatus(await bridge.invoke('local_runner_status'));
      } catch {
        return null;
      }
    },
    start: (code: string | undefined, keepRunning: boolean, workspaceId?: string) =>
      call('local_runner_start', { code, keepRunning, workspaceId }),
    stop: () => call('local_runner_stop'),
  };
}

export type LocalRunnerBridge = NonNullable<ReturnType<typeof localRunnerBridge>>;

// A distinct command keeps an older app from silently starting its local runner for a remote home.
export function remoteRunnerBridge(
  authRef: string | undefined,
  endpoint: string,
  bridge = nativeBridge(),
): LocalRunnerBridge | null {
  if (!bridge || !authRef) return null;
  const call = async (action: string, code?: string, workspaceId?: string) =>
    readStatus(await bridge.invoke('remote_home_runner', { action, authRef, endpoint, code, workspaceId }));
  return {
    status: () => call('status').catch(() => null),
    start: (code, _keepRunning, workspaceId) => call('start', code, workspaceId),
    stop: () => call('stop'),
  };
}
