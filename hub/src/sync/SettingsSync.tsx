import { useEffect, useState, useSyncExternalStore } from 'react';
import { Link, Navigate, useLocation } from 'react-router';
import { useConvex } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '@/auth';
import { SettingsBackup } from '@/backup/SettingsBackup';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SettingsSection } from '@/pages/SettingsSection';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { isDirectSyncAddress, syncArtifact, syncControl, SyncControlError, syncError, syncStatusText, SYNC_ERRORS, type GetSyncToken, type SyncReply, type SyncRequest, type SyncStatus } from './controls';
import { type Step, type StepName } from './flows';
import { DirectDeviceConnection } from './DirectDeviceConnection';
import { RelaySettings } from './RelaySettings';
import { SyncFlow } from './SyncFlow';

type Workspace = { id: string; owner: boolean; admin: boolean };
type Draft = { step: Step | null; busy: boolean };

// Keep completed handoff steps in memory if Settings is closed. Pairing starts at the offer on
// re-entry. Never write a transfer, code or recovery words to any form of browser storage.
function newDraft() {
  let draft: Draft = { step: null, busy: false };
  const listeners = new Set<() => void>();
  return {
    get: () => draft,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(update: Partial<Draft>) {
      draft = { ...draft, ...update };
      for (const listener of listeners) listener();
    },
  };
}

const drafts = new WeakMap<GetSyncToken, Map<string, ReturnType<typeof newDraft>>>();

function draftFor(getToken: GetSyncToken, workspaceId: string) {
  let profile = drafts.get(getToken);
  if (!profile) {
    profile = new Map();
    drafts.set(getToken, profile);
  }
  let draft = profile.get(workspaceId);
  if (!draft) {
    draft = newDraft();
    profile.set(workspaceId, draft);
  }
  return draft;
}

export function SettingsSync({ workspace }: { workspace?: Workspace }) {
  const { deviceSync, getAccessToken } = useAuth();
  const { state } = useLocation();
  const back = (state as { returnTo?: string } | null)?.returnTo ?? '/welcome';
  if (!deviceSync) return null;
  return <SyncPanel key={workspace?.id ?? ''} getToken={getAccessToken} workspace={workspace} back={back} />;
}

type StatusRead = { status?: SyncStatus; error?: string };

const fileSize = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function bytesRemaining(bytes: number) {
  if (bytes >= 1024 ** 3) return `${fileSize.format(bytes / 1024 ** 3)} GB`;
  if (bytes >= 1024 ** 2) return `${fileSize.format(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${fileSize.format(bytes / 1024)} KB`;
  return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
}

function useSignedAccount(userId?: string | null) {
  const client = useConvex();
  const [account, setAccount] = useState<{ id: string; name: string }>();
  useEffect(() => {
    if (!userId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const verify = async () => {
      // Fetch directly: the Welcome screen may have cached the provisional local account.
      const user = await client.query(api.users.me, {}).catch(() => null);
      if (stopped) return;
      if (user?._id === userId) {
        setAccount({ id: userId, name: user.name });
      } else {
        timer = setTimeout(() => void verify(), 2500);
      }
    };
    void verify();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [client, userId]);
  return account;
}

function SyncPanel({ getToken, workspace, back }: { getToken: GetSyncToken; workspace?: Workspace; back: string }) {
  const workspaceId = workspace?.id ?? '';
  const [draft] = useState(() => draftFor(getToken, workspaceId));
  const saved = useSyncExternalStore(draft.subscribe, draft.get);
  const [pairing, setPairing] = useState<Step | null>(null);
  const [read, setRead] = useState<StatusRead | null>(null);
  const [error, setError] = useState('');
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let enabled = false;
    const poll = async () => {
      const before = draft.get();
      if (!before.busy) {
        try {
          const { status } = await syncControl(getToken, { action: 'status' }, controller.signal);
          if (controller.signal.aborted) return;
          enabled = status.rolloutEnabled;
          // A status request that overlaps a command cannot replace that command's newer status.
          if (draft.get() === before) {
            setRead({ status });
            const step = before.step;
            if (step?.words && !status.recoveryWordsPending) {
              draft.set({ step: step.name === 'saveWords' ? null : { ...step, words: undefined } });
            }
            if (!enabled) return;
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          if (draft.get() === before) {
            setRead((last) => ({ ...last, error: syncError(err) }));
            // Let a newly opened Settings read stand on its own. Only a confirmed rollout polls.
            if (!enabled) return;
          }
        }
      }
      timer = setTimeout(() => void poll(), 2500);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [draft, getToken]);

  const status = read?.status;
  const receivingFiles = status?.state === 'catching_up' && (status.attachments?.pendingFiles ?? 0) > 0;
  const account = useSignedAccount(
    !workspace && status?.rolloutEnabled && (status.state === 'up_to_date' || receivingFiles) ? status.userId : null,
  );
  if (!status?.rolloutEnabled) {
    return !workspace && read ? <Navigate to={back} replace /> : null;
  }
  const step = pairing ?? saved.step;
  const stopped = status.state === 'removed' || status.state === 'upgrade_required';
  const wrongWorkspace = !!(workspaceId && status.workspaceId && workspaceId !== status.workspaceId);
  const enrollmentNote = status.state === 'removed' ? SYNC_ERRORS.profile_left
    : wrongWorkspace ? SYNC_ERRORS.workspace_already_enrolled : undefined;
  const attachments = !wrongWorkspace && !stopped ? status.attachments : undefined;
  const enrolled = !!status.workspaceId || status.paused || status.state !== 'off';
  const canExchange = !status.paused && ['up_to_date', 'offline_retrying'].includes(status.state);
  const signedIn = !workspace && account && account.id === status.userId ? account : undefined;
  const awaitingSignIn = !workspace && !signedIn && !stopped && !status.paused && (status.workspaceId || status.state === 'up_to_date');
  const [summary, detail] = awaitingSignIn
    ? ['Catching up', 'This device is receiving workspace changes and setting up your account.']
    : syncStatusText(status);
  const showPending = status.recoveryWordsPending && !wrongWorkspace && !status.restartRequired && status.state !== 'removed';
  const showDirectConnection = !step && !wrongWorkspace && !status.restartRequired && !stopped &&
    !status.paused && !!status.workspaceId && isDirectSyncAddress(status.address);
  const showRelay = !wrongWorkspace && !stopped && status.relayUrl !== undefined;
  const syncPath = showRelay ? status.syncPath : null;
  const invalidRelay = showRelay && !step && error === SYNC_ERRORS.invalid_relay_url;

  const change = (next: Step | null) => {
    setError('');
    if (pairing || next?.name.startsWith('pair')) {
      setPairing(next);
    } else {
      draft.set({ step: next });
    }
  };
  const run = async (request: SyncRequest, apply?: (reply: SyncReply) => void) => {
    if (draft.get().busy) return;
    setError('');
    draft.set({ busy: true });
    try {
      const reply = await syncControl(getToken, request);
      setRead({ status: reply.status });
      apply?.(reply);
    } catch (err) {
      if (err instanceof SyncControlError && request.action === 'create' && err.code === 'import_provenance_required') {
        change({ name: 'repairImport', deviceName: request.deviceName });
      } else if (err instanceof SyncControlError && request.action === 'repair_import' && err.code === 'profile_conflict') {
        setError('Repair the original import before this profile enrolls in device sync.');
      } else {
        setError(syncError(err));
      }
    } finally {
      draft.set({ busy: false });
    }
  };

  const choose = (name: StepName, needsOptIn = false) => {
    if (needsOptIn && !status.optedIn) {
      void run({ action: 'opt_in' }, ({ status: next }) => {
        if (!next.restartRequired) change({ name });
      });
    } else {
      change({ name });
    }
  };

  const content = (
    <section aria-labelledby="device-sync">
      <SettingsSection
        id="device-sync"
        title="Device sync"
        desc="Keep this workspace in step across devices running KRNL OS."
      >
        <Card variant="padded" className="min-w-0 space-y-4 text-base">
          <div role="status" className="space-y-1">
            <p className="text-md font-medium">{summary}</p>
            <p className="text-muted-foreground">{detail}</p>
            {signedIn && (status.state === 'up_to_date' || receivingFiles) && (
              <p className="wrap-break-word">Signed in as {signedIn.name}.</p>
            )}
            {attachments && attachments.pendingFiles > 0 && (
              <>
                <p className="text-muted-foreground">
                  {attachments.pendingFiles} {attachments.pendingFiles === 1 ? 'file' : 'files'} still to arrive.{' '}
                  {attachments.pendingBytes > 0
                    ? `${bytesRemaining(attachments.pendingBytes)} left to receive.`
                    : 'Checking and saving files.'}
                </p>
                {attachments.blockedReason === 'disk_full' && (
                  <p className="text-destructive">This device’s disk is full. Free up space to finish receiving files.</p>
                )}
              </>
            )}
            {syncPath && (
              <p className="wrap-break-word text-muted-foreground">
                {syncPath.kind === 'direct' ? 'Direct' : `Through relay ${syncPath.host}`}
              </p>
            )}
            {showRelay && status.relayRestartRequired && <p>Restart KRNL OS to use this relay.</p>}
          </div>
          {read?.error && <p role="alert" className="text-destructive">{read.error}</p>}
          {enrollmentNote && <p>{enrollmentNote}</p>}
          {status.restartRequired && !wrongWorkspace && (
            <p>Quit and reopen KRNL OS with this same profile. Then return to Settings to continue.</p>
          )}
          {showPending && !step?.words && (
            <div className="space-y-2 border-t border-border pt-4">
              <h3 className="text-md font-semibold">Recovery words still need to be saved</h3>
              <p className="text-muted-foreground">Show the words when you’re ready to write them down or copy them somewhere private.</p>
              <Button disabled={saved.busy} onClick={() => void run({ action: 'read_pending_words' }, (reply) => {
                if (reply.recoveryWords === null) return;
                change({ ...(step ?? { name: 'saveWords' }), words: syncArtifact(reply, 'recoveryWords') });
              })}>Show recovery words</Button>
            </div>
          )}
          {step && !wrongWorkspace && !status.restartRequired && (!stopped || step.words) && (
            <SyncFlow key={step.name + (step.words ? '-words' : '')} step={step} workspaceId={workspaceId} busy={saved.busy} change={change} run={run} />
          )}
          {!step && !wrongWorkspace && !status.restartRequired && !stopped && (
            <div className="flex flex-wrap items-start gap-2">
              {!enrolled && !showPending && workspace?.owner && <Button disabled={saved.busy} onClick={() => choose('create', true)}>Turn on device sync</Button>}
              {!enrolled && workspace && !workspace.owner && <p>A workspace owner can turn on device sync.</p>}
              {!enrolled && !showPending && !workspace && (
                <>
                  <Button disabled={saved.busy} onClick={() => choose('join', true)}>Join with an invitation</Button>
                  <Button disabled={saved.busy} variant="outline" onClick={() => choose('pairStart', true)}>Pair this device</Button>
                  <Button disabled={saved.busy} variant="outline" onClick={() => choose('recover', true)}>Recover with your words</Button>
                </>
              )}
              {enrolled && (workspace || status.workspaceId || status.paused) && (
                <>
                  {canExchange && workspace && (
                    <>
                      {workspace.admin && <Button disabled={saved.busy} variant="outline" onClick={() => choose('invite')}>Invite a person</Button>}
                      <Button disabled={saved.busy} variant="outline" onClick={() => choose('pairOffer')}>Add another device</Button>
                      <Button disabled={saved.busy} variant="outline" onClick={() => choose('recoveryInfo')}>Help recover a device</Button>
                    </>
                  )}
                  {(status.paused || canExchange) && (
                    <Button disabled={saved.busy} variant="outline" onClick={() => void run({ action: 'pause', paused: !status.paused })}>
                      {status.paused ? 'Resume sync' : 'Pause sync'}
                    </Button>
                  )}
                  <Button disabled={saved.busy} variant="ghost" aria-haspopup="dialog" className="text-destructive" onClick={() => setLeaving(true)}>Leave device sync</Button>
                </>
              )}
              {signedIn && status.state === 'up_to_date' && (
                <Button render={<Link to={status.workspaceId ? `/w/${status.workspaceId}/inbox` : '/'} reloadDocument />}>
                  Open workspace
                </Button>
              )}
            </div>
          )}
          {showDirectConnection && <DirectDeviceConnection address={JSON.stringify(status.address)} busy={saved.busy} run={run} />}
          {showRelay && !step && (
            <RelaySettings relayUrl={status.relayUrl ?? null} busy={saved.busy} invalid={invalidRelay}
              clearError={() => setError('')} run={run} />
          )}
          {error && error !== enrollmentNote && !invalidRelay && <p role="alert" className="text-destructive">{error}</p>}
        </Card>
      </SettingsSection>
      <ConfirmDialog
        open={leaving && !wrongWorkspace}
        onOpenChange={setLeaving}
        contentClassName="max-md:translate-x-0 max-md:translate-y-0"
        title="Leave device sync?"
        description="This profile will permanently stop sending and receiving workspace changes. The workspace data already on this device stays here."
        confirmLabel="Leave device sync"
        destructive
        onConfirm={() => run({ action: 'leave' })}
      />
    </section>
  );

  return workspace ? content : (
    <AuthFrame className="max-w-lg">
      <div className="mb-6"><AuthHeading title="Settings" mark={false} /></div>
      {content}
      <SettingsBackup />
      <Button variant="outline" render={<Link to={back} />}>{back === '/welcome' ? 'Back to welcome' : 'Back'}</Button>
    </AuthFrame>
  );
}
