// The local POST /api/backup contract in krnl/docs/backup-controls.md.
import type { GetSyncToken } from '@/sync/controls';
import type { BackupDevice } from './BackupDevices';
import type { ApprovalDraft } from './BackupApprovals';
import type { RecoveredWork, WorkDecision } from './RecoveredWorkReview';

export const BACKUP_ERRORS = {
  unauthorized: 'Reopen KRNL OS to sign in to this profile again.',
  unavailable: 'Backup is unavailable. Try again in a moment.',
  wrong_kit: 'The recovery kit could not be verified. Paste the full kit you saved when you turned backup on.',
  wrong_words: 'These recovery words do not match the workspace owner.',
  copy_closed: 'The recovered copy is closed. Review the checkpoint and open the copy again.',
  review_checkpoint: 'Review the signed checkpoint before confirming the restore.',
  restore_incomplete: 'The latest checkpoint is behind the service’s signed history. This profile is still closed.',
  changed_backup: 'The service has a newer backup or authority. Check the other device before retrying.',
  recovery_reserved: 'Another device is restoring this backup. Wait for it to finish before trying again.',
  disabled: 'This backup has been turned off. The recovery kit no longer works with the service.',
  missing_attachment: 'An attachment is unavailable on this device. The previous checkpoint is still saved.',
  damaged_backup: 'A backup file could not be verified. The restore stopped before opening the workspace.',
  keychain_unavailable: 'Unlock the device’s keychain and try again.',
  backup_approval: 'The approvals are missing or no longer match this request. Check each reply or start a new request.',
  review_unavailable: 'This work can only be reviewed by the owner on the restored device.',
  profile_conflict: 'Restore requires an empty profile. Open a separate profile to use this kit.',
} as const;

const states = ['off', 'ready', 'uploading', 'retrying', 'restoring', 'restored', 'disabled', 'superseded', 'removed'] as const;

export type BackupStatus = {
  state: (typeof states)[number];
  configured: boolean;
  canEnable: boolean;
  devices?: BackupDevice[];
  canApproveBackup?: boolean;
  canRestore: boolean;
  canReviewWork?: boolean;
  kitPending: boolean;
  restartRequired: boolean;
  workspaceId: string | null;
  checkpointAt: number | null;
};

export type CheckpointReference = { generation: number; digest: string };
export type RecoveryPreview = {
  checkpoint: CheckpointReference;
  checkpointAt: number;
  canDeclareLoss: boolean;
};

export type CopyInfo = { workspaceId: string; checkpointAt: number };
export type SnapshotRead =
  | { kind: 'query'; path: string; args: Record<string, unknown> }
  | { kind: 'files' }
  | { kind: 'part'; storageId: string; offset: number };

export type BackupRequest =
  | { action: 'status' | 'acknowledge_kit' | 'checkpoint' }
  | { action: 'enable'; recoveryWords: string; approvals?: string }
  | { action: 'approve_backup'; request: string }
  | { action: 'show_kit' | 'disable'; recoveryWords: string }
  | { action: 'recovery_work' }
  | { action: 'record_recovery_work'; epoch: number; index: number; decision: WorkDecision }
  | { action: 'preview_restore'; kit: string }
  | { action: 'open_recovered_copy'; kit: string; checkpoint: CheckpointReference }
  | { action: 'read_recovered_copy'; read: SnapshotRead }
  | { action: 'close_recovered_copy' }
  | { action: 'declare_total_loss'; kit: string; deviceName: string; checkpoint: CheckpointReference };

export type BackupReply = {
  status: BackupStatus;
  kit?: string;
  approvalDraft?: ApprovalDraft;
  signedApproval?: string;
  recoveryPreview?: RecoveryPreview;
  recoveredCopy?: CopyInfo;
  recoveredValue?: unknown;
  recoveryWork?: RecoveredWork | null;
};

class BackupError extends Error {}

function validStatus(value: unknown): value is BackupStatus {
  if (!value || typeof value !== 'object') return false;
  const status = value as Record<string, unknown>;
  return states.some((state) => state === status.state)
    && ['configured', 'canEnable', 'canRestore', 'kitPending', 'restartRequired'].every((key) => typeof status[key] === 'boolean')
    && (status.devices === undefined || validDevices(status.devices))
    && (status.canApproveBackup === undefined || typeof status.canApproveBackup === 'boolean')
    && (status.canReviewWork === undefined || typeof status.canReviewWork === 'boolean')
    && (status.workspaceId === null || typeof status.workspaceId === 'string')
    && (status.checkpointAt === null || (typeof status.checkpointAt === 'number' && Number.isFinite(status.checkpointAt)));
}

function validPreview(value: unknown): value is RecoveryPreview {
  if (!value || typeof value !== 'object') return false;
  const preview = value as Partial<RecoveryPreview>;
  return typeof preview.checkpointAt === 'number'
    && Number.isSafeInteger(preview.checkpointAt) && preview.checkpointAt >= 0
    && preview.checkpointAt <= 8_640_000_000_000_000
    && typeof preview.canDeclareLoss === 'boolean'
    && !!preview.checkpoint && Number.isSafeInteger(preview.checkpoint.generation)
    && preview.checkpoint.generation > 0 && /^[a-f0-9]{64}$/.test(preview.checkpoint.digest);
}

function validRecoveryWork(value: unknown): value is RecoveredWork | null {
  if (value === null) return true;
  if (!value || typeof value !== 'object') return false;
  const work = value as Partial<RecoveredWork>;
  return Number.isSafeInteger(work.epoch) && (work.epoch ?? 0) > 1 && Array.isArray(work.items)
    && work.items.every((item) => item && Number.isSafeInteger(item.index) && item.index >= 0
      && typeof item.kind === 'string' && [null, 'mark_done', 'do_not_retry'].includes(item.decision));
}

function validCopy(value: unknown): value is CopyInfo {
  if (!value || typeof value !== 'object') return false;
  const copy = value as Partial<CopyInfo>;
  return typeof copy.workspaceId === 'string' && typeof copy.checkpointAt === 'number'
    && Number.isSafeInteger(copy.checkpointAt) && copy.checkpointAt >= 0 && copy.checkpointAt <= 8_640_000_000_000_000;
}

function validDevices(value: unknown): value is BackupDevice[] {
  return Array.isArray(value) && value.every((device) => device && typeof device === 'object'
    && typeof device.name === 'string' && /^[a-f0-9]{64}$/.test(device.deviceId)
    && ['local', 'approved', 'waiting', 'retired'].includes(device.state));
}

function validApprovalDraft(value: unknown): value is ApprovalDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as Partial<ApprovalDraft>;
  return typeof draft.request === 'string' && draft.request.length > 0
    && Array.isArray(draft.waitingDevices) && draft.waitingDevices.length > 0
    && draft.waitingDevices.every((name) => typeof name === 'string')
    && (draft.devices === undefined || validDevices(draft.devices));
}

export async function backupControl(getToken: GetSyncToken, request: BackupRequest, signal?: AbortSignal): Promise<BackupReply> {
  const token = await getToken();
  if (!token) throw new BackupError(BACKUP_ERRORS.unauthorized);
  let response: Response;
  let body: { status?: unknown; kit?: unknown; approvalDraft?: unknown; signedApproval?: unknown; recoveryPreview?: unknown; recoveredCopy?: unknown; recoveredValue?: unknown; recoveryWork?: unknown; error?: unknown } | null;
  try {
    response = await fetch('/api/backup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      cache: 'no-store',
      credentials: 'omit',
      mode: 'same-origin',
      redirect: 'error',
      signal,
    });
    body = await response.json() as typeof body;
  } catch {
    throw new BackupError(BACKUP_ERRORS.unavailable);
  }
  if (!response.ok) {
    const code = body?.error;
    const message = typeof code === 'string' && Object.prototype.hasOwnProperty.call(BACKUP_ERRORS, code)
      ? BACKUP_ERRORS[code as keyof typeof BACKUP_ERRORS]
      : BACKUP_ERRORS.unavailable;
    throw new BackupError(message);
  }
  if (!validStatus(body?.status)) throw new BackupError(BACKUP_ERRORS.unavailable);
  if (body.recoveredCopy !== undefined && !validCopy(body.recoveredCopy)) {
    throw new BackupError(BACKUP_ERRORS.unavailable);
  }
  if (body.recoveryPreview !== undefined && !validPreview(body.recoveryPreview)) {
    throw new BackupError(BACKUP_ERRORS.unavailable);
  }
  if (body.recoveryWork !== undefined && !validRecoveryWork(body.recoveryWork)) {
    throw new BackupError(BACKUP_ERRORS.unavailable);
  }
  if (body.approvalDraft !== undefined && !validApprovalDraft(body.approvalDraft)) {
    throw new BackupError(BACKUP_ERRORS.unavailable);
  }
  return {
    status: body.status,
    kit: typeof body.kit === 'string' ? body.kit : undefined,
    approvalDraft: body.approvalDraft,
    signedApproval: typeof body.signedApproval === 'string' ? body.signedApproval : undefined,
    recoveryPreview: body.recoveryPreview,
    recoveredCopy: body.recoveredCopy,
    recoveredValue: body.recoveredValue,
    recoveryWork: body.recoveryWork,
  };
}

export function backupError(error: unknown) {
  return error instanceof BackupError ? error.message : BACKUP_ERRORS.unavailable;
}
