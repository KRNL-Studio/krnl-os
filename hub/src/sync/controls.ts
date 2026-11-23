// The local POST /api/sync contract in krnl/docs/sync-controls.md.
export const SYNC_STATES = {
  off: ['Off', 'This device is not syncing.'],
  starting: ['Starting', 'This device is getting ready to sync.'],
  catching_up: ['Catching up', 'This device is receiving workspace changes.'],
  up_to_date: ['Up to date', 'This device has caught up with the workspace.'],
  offline_retrying: ['Offline, trying again', 'Sync will retry automatically.'],
  removed: ['Removed from the workspace', 'Sync has stopped on this device. Its local data is still here.'],
  upgrade_required: ['This app needs an update', 'Update KRNL OS before this device can sync again.'],
} as const;

const SOURCE_ENROLLMENT_MESSAGES = {
  sync_owner_required: 'Ask a workspace owner to turn on sync from their own signed-in profile.',
  sync_workspace_missing: 'Open an existing workspace on this device before turning on sync.',
  sync_source_sign_in_required: "Select the workspace owner's sign-in on this device and try again.",
  sync_source_changed: 'Workspace data or the selected sign-in changed during enrollment. Try turning on sync again.',
  sync_channel_scope_required: 'A channel has a legacy private audience. Move it into a restricted folder with the same audience before sharing.',
  sync_baseline_handoff_too_large: "This workspace's membership or scope information exceeds the enrollment limit. Contact support before sharing.",
  sync_enrollment_unavailable: 'This device could not finish preparing the workspace for sync. Reopen the app and try again.',
} as const;

export const SYNC_ERRORS = {
  unauthorized: 'This window cannot use device sync. Reopen KRNL OS and try again.',
  invalid_request: 'KRNL OS could not read this request. Check what you pasted and try again.',
  rollout_disabled: 'Device sync is not available for this launch of KRNL OS.',
  profile_conflict: 'This profile cannot complete that step. Check that you are on the right device. If you pasted text, check that it is from the current exchange.',
  workspace_already_enrolled: 'This profile is already enrolled for another workspace. Use a separate profile to sync this workspace.',
  profile_left: 'This profile has permanently left device sync. Use a separate profile to turn on sync.',
  invalid_relay_url: 'Enter an HTTPS relay address without a path or credentials.',
  ...SOURCE_ENROLLMENT_MESSAGES,
  unavailable: 'Device sync could not finish that step. Try again in a moment.',
  invalid_join_request: 'This join request could not be verified. Ask the person to copy their full join request and paste it here again.',
  admission_authority_required: 'Open Device sync in Settings on the device that manages invitations for this workspace. Make a new invitation there and use that same device to accept the join request.',
  invitation_role_forbidden: 'Your workspace role cannot give this access. Ask a workspace administrator to make a new invitation on the device that manages invitations.',
  wrong_workspace: 'This join request is for a different workspace. Open that workspace’s Settings on the device that made the invitation.',
  invitation_wrong_device: 'Paste this join request into Device sync on the device that made the invitation.',
  invitation_expired: 'This invitation has expired. Make a new invitation and ask the person for a new join request.',
  invitation_revoked: 'This invitation or one of its devices was removed from the workspace. Ask a workspace administrator for a new invitation.',
  invitation_spent: 'Someone else already used this invitation. Make a new invitation for this person.',
  join_device_replay: 'The workspace already has a request or an admission for this person or device. Retry with the original join request. For another device of the same person, use Add another device.',
  admission_scope_unavailable: 'The workspace’s sharing settings prevent this person from receiving the data needed to join. Ask a workspace administrator to review their access.',
  import_provenance_required: "Choose this workspace's original export file to verify its import before turning on sync.",
  import_archive_unavailable: 'Select the original workspace export file. If it is unavailable, this profile can still be used locally.',
  import_archive_wrong_workspace: 'This export is for another workspace. Select the original export for this workspace.',
  import_archive_mismatch: "The file does not match this profile's import history. Choose the unmodified original export, or keep using this profile locally.",
  import_archive_invalid: 'This export could not be verified. Choose the original KRNL workspace export.',
  import_row_unverified: 'This row cannot be matched to the original export. Keep this profile and try the unmodified original export or a backup with the original row history.',
  import_repair_owner_required: 'Only the workspace owner can verify this export.',
} as const;

export type SyncAttachments = {
  pendingFiles: number;
  pendingBytes: number;
  blockedReason: 'disk_full' | null;
};

type SyncPath = { kind: 'direct' } | { kind: 'relay'; host: string };

export type SyncStatus = {
  state: keyof typeof SYNC_STATES;
  optedIn: boolean;
  rolloutEnabled: boolean;
  paused: boolean;
  restartRequired: boolean;
  recoveryWordsPending: boolean;
  attachments?: SyncAttachments;
  relayUrl?: string | null;
  relayRestartRequired?: boolean;
  syncPath?: SyncPath | null;
  address: unknown;
  workspaceId?: string | null;
  personId?: string | null;
  userId?: string | null;
};

export type SyncRequest =
  | { action: 'status' | 'opt_in' | 'invite' | 'pair_offer' | 'recovery_info' | 'read_pending_words' | 'acknowledge_words' | 'leave' }
  | { action: 'create'; workspaceId: string; deviceName: string }
  | { action: 'repair_import'; workspaceId: string; archivePath: string }
  | { action: 'accept'; invitation: string; personName: string; deviceName: string }
  | { action: 'accept' | 'recover' | 'pair_challenge'; request: string }
  | { action: 'accept' | 'recover'; welcome: string }
  | { action: 'pair_request'; offer: string; deviceName: string }
  | { action: 'pair_answer'; challenge: string }
  | { action: 'pair_compare'; answer: string }
  | { action: 'pair_approve'; code: string }
  | { action: 'pair_accept'; approval: string }
  | { action: 'recover'; recovery: string; recoveryWords: string; deviceName: string }
  | { action: 'pause'; paused: boolean }
  | { action: 'set_relay'; relayUrl: string | null }
  | { action: 'peer'; address: unknown }
  | { action: 'revoke_device'; deviceId: string };

export type Artifact = 'invitation' | 'request' | 'welcome' | 'offer' | 'challenge' | 'answer' | 'code' | 'approval' | 'recovery' | 'recoveryWords';
type ImportRepair = { state: 'verified'; workspaceId: string; verifiedRows: number; nativeRows: number; alreadyVerified: boolean };
export type SyncReply = { status: SyncStatus; repair?: ImportRepair } & Partial<Record<Artifact, unknown>>;
export type GetSyncToken = () => Promise<string | null>;

export class SyncControlError extends Error {
  readonly code: keyof typeof SYNC_ERRORS;

  constructor(code: keyof typeof SYNC_ERRORS, row?: { table: string; id: string }, message: string = SYNC_ERRORS[code]) {
    super(row ? `${message} Row ${row.table} (${row.id}).` : message);
    this.code = code;
  }
}

function importRow(row: unknown) {
  if (row && typeof row === 'object' && 'table' in row && 'id' in row &&
      typeof row.table === 'string' && typeof row.id === 'string') {
    return { table: row.table, id: row.id };
  }
}

function validStatus(status: unknown): status is SyncStatus {
  if (!status || typeof status !== 'object' || !('state' in status) || typeof status.state !== 'string') return false;
  return Object.prototype.hasOwnProperty.call(SYNC_STATES, status.state) &&
    ['optedIn', 'rolloutEnabled', 'paused', 'restartRequired', 'recoveryWordsPending'].every((key) =>
      typeof (status as Record<string, unknown>)[key] === 'boolean',
    ) && (!('attachments' in status) || validAttachments(status.attachments)) &&
    (!('relayUrl' in status) || status.relayUrl === null || typeof status.relayUrl === 'string') &&
    (!('relayRestartRequired' in status) || typeof status.relayRestartRequired === 'boolean') &&
    (!('syncPath' in status) || status.syncPath === null || validSyncPath(status.syncPath));
}

function validSyncPath(value: unknown): value is SyncPath {
  return !!value && typeof value === 'object' && 'kind' in value &&
    (value.kind === 'direct' || (value.kind === 'relay' && 'host' in value &&
      typeof value.host === 'string' && !!value.host.trim()));
}

function validAttachments(value: unknown): value is SyncAttachments {
  if (!value || typeof value !== 'object') return false;
  const { pendingFiles, pendingBytes, blockedReason } = value as Partial<SyncAttachments>;
  return [pendingFiles, pendingBytes].every((count) =>
    typeof count === 'number' && Number.isSafeInteger(count) && count >= 0,
  ) && (blockedReason === null || blockedReason === 'disk_full');
}

export async function syncControl(getToken: GetSyncToken, request: SyncRequest, signal?: AbortSignal): Promise<SyncReply> {
  const token = await getToken();
  if (!token) throw new SyncControlError('unauthorized');
  // The core can take longer to verify an original export than to handle a sync command.
  const deadline = request.action === 'repair_import' ? undefined : AbortSignal.timeout(15_000);
  let response: Response;
  let body: Partial<SyncReply> & { error?: unknown; message?: unknown; row?: unknown } | null;
  try {
    response = await fetch('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      cache: 'no-store',
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
      signal: signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline,
    });
    body = await response.json() as typeof body;
  } catch {
    throw new SyncControlError('unavailable');
  }
  if (!response.ok) {
    const code = body?.error;
    if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(SYNC_ERRORS, code)) {
      const row = request.action === 'repair_import' && code === 'import_row_unverified' ? importRow(body?.row) : undefined;
      const sourceRefusal = request.action === 'create' &&
        Object.prototype.hasOwnProperty.call(SOURCE_ENROLLMENT_MESSAGES, code);
      const attachmentRefusal = response.status === 409 && row?.table === '_storage';
      const message = (sourceRefusal || attachmentRefusal) &&
        typeof body?.message === 'string' && body.message.trim() ? body.message : undefined;
      throw new SyncControlError(code as keyof typeof SYNC_ERRORS, row, message);
    }
    throw new SyncControlError('unavailable');
  }
  if (!validStatus(body?.status)) throw new SyncControlError('unavailable');
  return { ...body, status: body.status };
}

export function syncError(error: unknown) {
  return error instanceof SyncControlError ? error.message : SYNC_ERRORS.unavailable;
}

export function syncArtifact(reply: SyncReply, key: Artifact): string {
  const value = reply[key];
  if (typeof value !== 'string' || !value.trim()) throw new SyncControlError('unavailable');
  return value;
}

export function syncStatusText(status: SyncStatus) {
  if (status.paused && status.state === 'off') {
    return ['Paused', 'This device has stopped sending and receiving workspace changes.'] as const;
  }
  return SYNC_STATES[status.state];
}

function isLoopbackSocket(value: unknown) {
  if (typeof value !== 'string') return false;
  const socket = /^(127(?:\.\d{1,3}){3}|\[::1\]):([1-9]\d{0,4})$/.exec(value);
  if (!socket || Number(socket[2]) > 65535) return false;
  const ip = socket[1];
  return ip === '[::1]' || ip.split('.').every((octet) => Number(octet) <= 255 && String(Number(octet)) === octet);
}

// The core publishes an iroh EndpointAddr. Manual peer registration is for direct
// loopback transport only. The core also checks that the endpoint belongs to a signed device.
export function isDirectSyncAddress(address: unknown) {
  return !!address && typeof address === 'object' &&
    'id' in address && typeof address.id === 'string' && /^[0-9a-f]{64}$/.test(address.id) &&
    'addrs' in address && Array.isArray(address.addrs) && address.addrs.length > 0 &&
    address.addrs.every((entry: unknown) => !!entry && typeof entry === 'object' &&
      'Ip' in entry && Object.keys(entry).length === 1 && isLoopbackSocket(entry.Ip));
}
