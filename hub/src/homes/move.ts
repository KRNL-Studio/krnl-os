/* Moving this computer's home to a remote home, and back (krnl-desktop src/remote_homes/moving.rs, krnl-api
   moves.rs). The desktop app runs the move: the page starts it, reads how it goes and can cancel it until the
   point of no return. Neither home's token comes to the page. In a browser, or an app without these commands,
   there is nothing to move with. */

import { nativeBridge, nativeError, type NativeBridge } from './native';
import type { WorkspaceHome } from './types';

export type MoveDirection = 'away' | 'back';
export type MoveStep =
  'check' | 'fenceSource' | 'fenceTarget' | 'transfer' | 'install' | 'verify' | 'mark' | 'open' | 'done';
export type MoveStanding = 'running' | 'done' | 'unfinished' | 'failed' | 'cancelled';

export type MoveProgress = {
  standing: MoveStanding;
  step: MoveStep;
  sent: number;
  total: number;
  cancellable: boolean;
  message: string;
  error: string | null;
  source: string;
  target: string;
  targetUrl: string;
};

/** The core's own answer about moving (GET /api/admin/move). */
export type MoveState = {
  ok: boolean;
  readOnly: boolean;
  movedTo: { url: string; name: string; at: string } | null;
  pending: boolean;
  workspaces: { id: string; name: string }[];
  canReceive: boolean;
  canExport: boolean;
};

/** The steps a person is shown, in order. The target being readied is part of the first. */
export const MOVE_STEPS: { step: MoveStep; label: string }[] = [
  { step: 'check', label: 'Check both homes' },
  { step: 'fenceSource', label: 'Pause changes here' },
  { step: 'transfer', label: 'Send a copy' },
  { step: 'install', label: 'Put it in place there' },
  { step: 'verify', label: 'Compare the two copies' },
  { step: 'mark', label: 'Mark this copy as moved' },
  { step: 'open', label: 'Open it there' },
];

const ORDER: MoveStep[] = [
  'check',
  'fenceSource',
  'fenceTarget',
  'transfer',
  'install',
  'verify',
  'mark',
  'open',
  'done',
];

/** Whether `step` is before, at or after where the move stands. */
export function stepState(step: MoveStep, at: MoveStep): 'done' | 'now' | 'later' {
  const shown = at === 'fenceTarget' ? 'fenceSource' : at;
  const [i, j] = [ORDER.indexOf(step), ORDER.indexOf(shown)];
  return i < j ? 'done' : i === j ? 'now' : 'later';
}

export function canMove(bridge: NativeBridge | null = nativeBridge()): boolean {
  return bridge !== null;
}

/** The home the copy moved to, from the homes this device knows: matched by address. */
export function homeAt(homes: readonly WorkspaceHome[], url: string): WorkspaceHome | undefined {
  const origin = (u: string) => {
    try {
      return new URL(u).origin;
    } catch {
      return null;
    }
  };
  const want = origin(url);
  return want ? homes.find((h) => h.endpointUrl && origin(h.endpointUrl) === want) : undefined;
}

function remoteArgs(home: WorkspaceHome) {
  if (!home.authRef || !home.endpointUrl) throw new Error('Sign in to this home on this device first.');
  return { authRef: home.authRef, endpoint: home.endpointUrl, name: home.name };
}

async function call<T>(bridge: NativeBridge | null, command: string, args?: Record<string, unknown>): Promise<T> {
  if (!bridge) throw new Error('Moving a workspace needs the KRNL OS desktop app.');
  try {
    return await bridge.invoke<T>(command, args);
  } catch (e) {
    throw new Error(nativeError(e));
  }
}

export function startMove(direction: MoveDirection, remote: WorkspaceHome, bridge = nativeBridge()) {
  return call<MoveProgress>(bridge, 'remote_home_move', { direction, ...remoteArgs(remote) });
}

export function moveStatus(bridge = nativeBridge()) {
  return call<MoveProgress | null>(bridge, 'remote_home_move_status');
}

export function cancelMove(bridge = nativeBridge()) {
  return call<boolean>(bridge, 'remote_home_move_cancel');
}

export function finishMove(direction: MoveDirection, remote: WorkspaceHome, bridge = nativeBridge()) {
  return call<void>(bridge, 'remote_home_move_finish', { direction, ...remoteArgs(remote) });
}
