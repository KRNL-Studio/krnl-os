import { useEffect, useState, useSyncExternalStore } from 'react';
import { Link, Navigate, useLocation } from 'react-router';
import { useAuth } from '@/auth';
import { SettingsBackup } from '@/backup/SettingsBackup';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { SettingsSection } from '@/pages/SettingsSection';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { syncControl, syncError, syncStatusText, type GetSyncToken, type SyncReply, type SyncRequest, type SyncStatus } from './controls';
import { type Step, type StepName } from './flows';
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

export function SettingsSync({ workspace, showBackup = false }: { workspace?: Workspace; showBackup?: boolean }) {
  const { deviceSync, getAccessToken } = useAuth();
  const { state } = useLocation();
  const back = (state as { returnTo?: string } | null)?.returnTo ?? '/welcome';
  if (!deviceSync) return null;
  return <SyncPanel key={workspace?.id ?? ''} getToken={getAccessToken} workspace={workspace} back={back} showBackup={showBackup} />;
}

type StatusRead = { status?: SyncStatus; error?: string };

function SyncPanel({ getToken, workspace, back, showBackup }: { getToken: GetSyncToken; workspace?: Workspace; back: string; showBackup: boolean }) {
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
  if (!status?.rolloutEnabled) {
    return !workspace && read ? <Navigate to={back} replace /> : null;
  }
  const step = pairing ?? saved.step;
  const stopped = status.state === 'removed' || status.state === 'upgrade_required';
  const wrongWorkspace = !!(workspaceId && status.workspaceId && workspaceId !== status.workspaceId);
  const enrolled = !!status.workspaceId || status.paused || status.state !== 'off';
  const canExchange = !status.paused && ['up_to_date', 'offline_retrying'].includes(status.state);
  const [summary, detail] = syncStatusText(status);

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
      setError(syncError(err));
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
          </div>
          {read?.error && <p role="alert" className="text-destructive">{read.error}</p>}
          {wrongWorkspace && <p>This profile syncs a different workspace. Open that workspace’s Settings to manage sync.</p>}
          {status.restartRequired && !wrongWorkspace && (
            <p>Quit and reopen KRNL OS with this same profile. Then return to Settings to continue.</p>
          )}
          {step && !wrongWorkspace && !status.restartRequired && (!stopped || step.words) && (
            <SyncFlow key={step.name + (step.words ? '-words' : '')} step={step} workspaceId={workspaceId} busy={saved.busy} change={change} run={run} />
          )}
          {!step && !wrongWorkspace && !status.restartRequired && !stopped && (
            <div className="flex flex-wrap items-start gap-2">
              {!enrolled && workspace?.owner && <Button disabled={saved.busy} onClick={() => choose('create', true)}>Turn on device sync</Button>}
              {!enrolled && workspace && !workspace.owner && <p>A workspace owner can turn on device sync.</p>}
              {!enrolled && !workspace && (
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
              {!workspace && status.state === 'up_to_date' && (
                <Button render={<Link to={status.workspaceId ? `/w/${status.workspaceId}/inbox` : '/'} reloadDocument />}>
                  Open workspace
                </Button>
              )}
            </div>
          )}
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </Card>
      </SettingsSection>
      <ConfirmDialog
        open={leaving && !wrongWorkspace}
        onOpenChange={setLeaving}
        contentClassName="max-md:translate-x-0 max-md:translate-y-0"
        title="Leave device sync?"
        description="This profile will permanently stop sending and receiving workspace changes. The workspace data already on this device stays here. A workspace administrator can remove this device from the workspace separately."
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
      {showBackup && <SettingsBackup />}
      <Button variant="outline" render={<Link to={back} />}>{back === '/welcome' ? 'Back to welcome' : 'Back'}</Button>
    </AuthFrame>
  );
}
