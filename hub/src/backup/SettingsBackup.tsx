import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { SettingsSection } from '@/pages/SettingsSection';
import { syncControl, type GetSyncToken } from '@/sync/controls';
import { BackupDevices } from './BackupDevices';
import { RecoveredCopy } from './RecoveredCopy';
import { backupControl, backupError, type BackupReply, type BackupRequest, type BackupStatus, type CopyInfo, type RecoveryPreview } from './controls';
import { BackupApprovalReply, CollectBackupApprovals, type ApprovalDraft } from './BackupApprovals';
import { RecoveredWorkReview, type RecoveredWork } from './RecoveredWorkReview';
import { RecoveryConfirmation } from './RecoveryConfirmation';

type Workspace = { id: string; owner: boolean };
type Form = 'approve_backup' | 'enable' | 'show_kit' | 'disable' | 'restore';

const titles = {
  off: 'Backup is off',
  ready: 'Backup is on',
  uploading: 'Backing up now',
  retrying: 'Backup will retry',
  restoring: 'Restore in progress',
  restored: 'Workspace restored',
  disabled: 'Backup is off',
  superseded: 'This device was replaced by a backup restore',
  removed: 'This device was removed from the workspace',
} satisfies Record<BackupStatus['state'], string>;

type Surface = 'settings' | 'welcome' | 'restore';

export function SettingsBackup({ workspace, surface = 'settings' }: { workspace?: Workspace; surface?: Surface }) {
  const { deviceSync, getAccessToken } = useAuth();
  return deviceSync ? <BackupPanel key={workspace?.id ?? ''} getToken={getAccessToken} workspace={workspace} surface={surface} /> : null;
}

export function BackupPanel({ getToken, workspace, surface = 'settings' }: {
  getToken: GetSyncToken;
  workspace?: Workspace;
  surface?: Surface;
}) {
  const [status, setStatus] = useState<BackupStatus>();
  const [form, setForm] = useState<Form | undefined>(surface === 'restore' ? 'restore' : undefined);
  const [secret, setSecret] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [preview, setPreview] = useState<RecoveryPreview>();
  const [copy, setCopy] = useState<CopyInfo>();
  const [confirmed, setConfirmed] = useState(false);
  const [work, setWork] = useState<RecoveredWork | null>();
  const [approvalDraft, setApprovalDraft] = useState<ApprovalDraft>();
  const [approvals, setApprovals] = useState('');
  const [signedApproval, setSignedApproval] = useState('');
  const [kit, setKit] = useState('');
  const [error, setError] = useState('');
  const [operation, setOperation] = useState<BackupRequest['action'] | 'revoke_device'>();
  const busy = operation !== undefined;
  const revision = useRef(0);
  const heading = useId();
  const secretInput = useId();
  const nameInput = useId();
  const confirmationId = useId();

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const previous = revision.current;
      try {
        const { status: next } = await backupControl(getToken, { action: 'status' }, controller.signal);
        if (controller.signal.aborted) return;
        if (revision.current === previous && previous % 2 === 0) setStatus(next);
        if (!next.configured) return;
      } catch {
        if (controller.signal.aborted) return;
      }
      timer = setTimeout(() => void poll(), 2_500);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [getToken]);

  if (!status?.configured || (workspace && status.workspaceId && workspace.id !== status.workspaceId)) return null;
  const openingRestoredWorkspace = !workspace && status.state === 'restored';
  if (surface === 'welcome') {
    return (status.canRestore || openingRestoredWorkspace) ? (
      <Button variant="outline" className="h-9 w-full" render={<Link to="/restore" />}>
        {status.state === 'restoring' ? 'Resume restore' : 'Restore from a kit'}
      </Button>
    ) : null;
  }
  if (surface === 'restore' && !status.canRestore && !openingRestoredWorkspace) {
    return <p role="status">Restore requires an empty profile.</p>;
  }
  const showingForm = form && !copy && !status.restartRequired && !openingRestoredWorkspace;
  const canManage = !openingRestoredWorkspace && (!workspace || workspace.owner);
  const on = ['ready', 'uploading', 'retrying', 'restored'].includes(status.state);
  const waitingForRestore = !workspace && status.canRestore;
  let headline = titles[status.state];
  if (operation === 'preview_restore') headline = 'Checking recovery kit…';
  else if (operation === 'open_recovered_copy') headline = 'Opening the recovered copy…';
  else if (operation === 'checkpoint') headline = 'Backing up now';
  else if (operation === 'declare_total_loss') headline = 'Restore in progress';
  else if (preview) headline = 'Review checkpoint';
  else if (form === 'restore' && !status.restartRequired && !openingRestoredWorkspace) headline = 'Restore workspace';

  const run = async (request: BackupRequest, apply?: (reply: BackupReply) => void) => {
    if (revision.current % 2 !== 0) return;
    revision.current += 1;
    setOperation(request.action);
    setError('');
    try {
      const reply = await backupControl(getToken, request);
      setStatus(reply.status);
      if (request.action !== 'preview_restore' && !reply.approvalDraft) setSecret('');
      apply?.(reply);
    } catch (cause) {
      setError(backupError(cause));
    } finally {
      revision.current += 1;
      setOperation(undefined);
    }
  };

  const removeDevice = async (deviceId: string) => {
    if (revision.current % 2 !== 0) return;
    revision.current += 1;
    setOperation('revoke_device');
    setError('');
    try {
      await syncControl(getToken, { action: 'revoke_device', deviceId });
      setApprovalDraft(undefined);
      setApprovals('');
      // The signed removal succeeded. A failed status read can be retried by the poll.
      try {
        const { status: next } = await backupControl(getToken, { action: 'status' });
        setStatus(next);
      } catch {
        setStatus((current) => current && {
          ...current,
          devices: current.devices?.map((device) => device.deviceId === deviceId
            ? { ...device, state: 'retired' } : device),
        });
      }
    } finally {
      revision.current += 1;
      setOperation(undefined);
    }
  };

  const choose = (next?: Form) => {
    setError('');
    setSecret('');
    setDeviceName('');
    setPreview(undefined);
    setApprovalDraft(undefined);
    setApprovals('');
    setSignedApproval('');
    setConfirmed(false);
    setForm(next);
  };

  const submit = () => {
    if (!form) return;
    let request: BackupRequest;
    if (form === 'restore') {
      if (!preview) {
        void run({ action: 'preview_restore', kit: secret }, (reply) => setPreview(reply.recoveryPreview));
        return;
      }
      if (!preview.canDeclareLoss || !confirmed) return;
      request = { action: 'declare_total_loss', kit: secret, deviceName, checkpoint: preview.checkpoint };
    } else if (form === 'approve_backup') {
      request = { action: form, request: secret };
    } else if (form === 'enable' && approvalDraft) {
      if (!approvals.trim()) return;
      request = { action: form, recoveryWords: secret, approvals };
    } else {
      request = { action: form, recoveryWords: secret };
    }
    void run(request, (reply) => {
      if (reply.approvalDraft) {
        setApprovalDraft(reply.approvalDraft);
        return;
      }
      setApprovalDraft(undefined);
      setApprovals('');
      setSignedApproval(reply.signedApproval ?? '');
      setPreview(undefined);
      setConfirmed(false);
      setForm(undefined);
      setKit(reply.kit ?? '');
    });
  };

  const normalControls = (
    <>
      <div role="status" className="space-y-1">
        {(surface !== 'restore' || headline !== 'Restore workspace') && <p className="text-md font-medium">{headline}</p>}
        {status.checkpointAt !== null ? (
          <p className="text-muted-foreground">
            Last checkpoint <time dateTime={new Date(status.checkpointAt).toISOString()}>{new Date(status.checkpointAt).toLocaleString()}</time>
          </p>
        ) : on && <p className="text-muted-foreground">There is no complete checkpoint yet.</p>}
        {status.state === 'superseded' && <p>Continue using the device that restored this workspace.</p>}
        {status.state === 'removed' && <p>This device can no longer sync or read new work.</p>}
        {status.restartRequired && <p>Quit and reopen this profile, then return here to finish restoring.</p>}
      </div>
      {kit && (
        <div className="space-y-3">
          <p>Save this recovery kit somewhere separate from this device. Anyone with the kit can recover the workspace.</p>
          <Textarea aria-label="Recovery kit" readOnly value={kit} rows={8} className="break-all font-mono" />
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void navigator.clipboard.writeText(kit).catch(() => setError('Could not copy the kit. Select it and copy it manually.'))}>Copy recovery kit</Button>
            <Button disabled={busy} onClick={() => void run({ action: 'acknowledge_kit' }, () => setKit(''))}>I saved the kit</Button>
          </div>
        </div>
      )}
      {signedApproval && !form && (
        <BackupApprovalReply approval={signedApproval} onError={setError} />
      )}
      {canManage && status.canEnable && status.devices && (
        <BackupDevices devices={approvalDraft?.devices ?? status.devices} busy={busy} onRemove={removeDevice} />
      )}
      {showingForm && (
        <form className="max-w-lg space-y-3" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          {form === 'disable' && (
            <p>Local workspace data stays here. The service deletes its backup copies and the recovery kit stops working with the service.</p>
          )}
          {form === 'restore' && !preview && (
            <>
              <p>If you still have a device with this workspace, pair from that device. Use your recovery kit when every earlier device is lost.</p>
              <Label htmlFor={nameInput}>Device name</Label>
              <Input id={nameInput} value={deviceName} maxLength={80} onChange={(event) => setDeviceName(event.target.value)} />
            </>
          )}
          {form === 'approve_backup' && (
            <p>The request identifies the workspace and the device turning on encrypted backup. Approve only a request from your other device.</p>
          )}
          {form === 'enable' && approvalDraft ? (
            <CollectBackupApprovals draft={approvalDraft} approvals={approvals} onChange={setApprovals} onError={setError} />
          ) : form === 'restore' && preview ? (
            <RecoveryConfirmation
              preview={preview} confirmationId={confirmationId} confirmed={confirmed} onConfirm={setConfirmed}
            />
          ) : (
            <>
              <Label htmlFor={secretInput}>{form === 'restore' ? 'Recovery kit' : form === 'approve_backup' ? 'Backup approval request' : 'Recovery words'}</Label>
              <Textarea
                id={secretInput}
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                rows={form === 'restore' ? 6 : 3}
                maxLength={form === 'approve_backup' ? 4096 : undefined}
                autoComplete="off"
                spellCheck={false}
              />
            </>
          )}
          <div className="flex flex-wrap gap-2">
            {form === 'restore' && preview && !preview.canDeclareLoss ? (
              <Button
                type="button"
                disabled={busy}
                onClick={() => void run({ action: 'open_recovered_copy', kit: secret, checkpoint: preview.checkpoint }, (reply) => setCopy(reply.recoveredCopy))}
              >
                Open read-only copy
              </Button>
            ) : (
              <Button
                type="submit"
                variant={form === 'disable' || (form === 'restore' && preview) ? 'destructive' : 'default'}
                disabled={busy || !secret.trim() || (form === 'enable' && !!approvalDraft && !approvals.trim()) || (form === 'restore' && (!deviceName.trim()
                  || (preview !== undefined && (!confirmed || !preview.canDeclareLoss))))}
              >
                {{ approve_backup: 'Approve backup', enable: approvalDraft ? 'Check approvals and turn on backup' : 'Turn on backup', show_kit: 'Show recovery kit', disable: 'Turn off backup', restore: preview ? 'Restore this checkpoint' : 'Review checkpoint' }[form]}
              </Button>
            )}
            <Button variant="outline" type="button" disabled={busy} onClick={() => choose()}>Cancel</Button>
          </div>
        </form>
      )}
      {!kit && !form && status.canReviewWork && work && (
        <RecoveredWorkReview work={work} busy={busy} onNote={(index, decision) => {
          void run({ action: 'record_recovery_work', epoch: work.epoch, index, decision }, (reply) => setWork(reply.recoveryWork));
        }} />
      )}
      {!kit && !form && status.canReviewWork && work === null && (
        <p>Earlier work has been reconciled.</p>
      )}
      {!kit && !showingForm && (
        <div className="flex flex-wrap items-center gap-2">
          {canManage && status.canApproveBackup && !signedApproval && (
            <Button variant="outline" onClick={() => choose('approve_backup')}>Approve backup on this device</Button>
          )}
          {canManage && status.canEnable && <Button onClick={() => choose('enable')}>Turn on backup</Button>}
          {canManage && on && status.kitPending && <Button onClick={() => choose('show_kit')}>Save recovery kit</Button>}
          {canManage && on && !status.kitPending && (
            <Button disabled={busy || status.state === 'uploading'} onClick={() => void run({ action: 'checkpoint' })}>Back up now</Button>
          )}
          {canManage && on && <Button disabled={busy} variant="outline" onClick={() => choose('disable')}>Turn off backup</Button>}
          {waitingForRestore && !status.restartRequired && <Button variant="outline" onClick={() => choose('restore')}>{status.state === 'restoring' ? 'Resume restore' : 'Restore from a kit'}</Button>}
          {status.canReviewWork && work === undefined && (
            <Button disabled={busy} variant="outline" onClick={() => void run({ action: 'recovery_work' }, (reply) => setWork(reply.recoveryWork))}>
              Review work from lost devices
            </Button>
          )}
          {openingRestoredWorkspace && status.workspaceId && (
            <Button render={<Link to={`/w/${status.workspaceId}/inbox`} reloadDocument />}>Open workspace</Button>
          )}
        </div>
      )}
    </>
  );
  const card = (
    <Card variant="padded" className="min-w-0 space-y-4 text-base">
      {copy ? (
        <RecoveredCopy copy={copy} getToken={getToken} onClose={() => {
          void run({ action: 'close_recovered_copy' }, () => {
            setCopy(undefined);
            choose('restore');
          });
        }} />
      ) : normalControls}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </Card>
  );
  if (surface === 'restore') return <section aria-label="Backup">{card}</section>;

  return (
    <section aria-labelledby={heading}>
      <SettingsSection id={heading} title="Backup" desc="Keep an encrypted copy of a workspace for one person and their devices.">
        {card}
      </SettingsSection>
    </section>
  );
}
