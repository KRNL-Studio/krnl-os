// Deleting a workspace or your account (KOB-17). Both ask for a typed name and a sign-in from the last 10 minutes
// (in the desktop app, system authentication), then wait before anything goes: 14 days read-only for a workspace,
// 7 days locked for an account. Either can be cancelled until then.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { changeCloudAccount, CloudSignIn } from './cloudAccount';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { useLocation, useSearchParams } from 'react-router';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useWorkspace } from '@/shell/workspace';
import { CancelWorkspaceDeletion } from '@/shell/ClosingBanner';
import { errorText } from '@/lib/errors';
import { composing, isMac } from '@/lib/keys';
import { NO_EMAIL_CONFIRM } from '../../shared/deletion';
import { deletionDay } from '@/lib/dates';
import { useAuth, type HostedBackups } from '@/auth';
import localProfile from './localProfileConfirm.txt?raw';
import { useDeletionGrace } from '../lib/useDeletionGrace';
import { SettingsRow } from './SettingsSection';
import { useHomesContext } from '@/homes/context';
import { linuxBridge } from '@/homes/native';
import { whereDeleted } from '@/homes/cloud';
import { useLocality } from '@/shell/locality';

function backupCadence(seconds: number): string {
  if (seconds === 86_400) return 'every day';
  if (seconds === 3_600) return 'every hour';
  if (seconds === 60) return 'every minute';
  if (seconds % 86_400 === 0) return `every ${seconds / 86_400} days`;
  if (seconds % 3_600 === 0) return `every ${seconds / 3_600} hours`;
  if (seconds % 60 === 0) return `every ${seconds / 60} minutes`;
  return `every ${seconds} seconds`;
}

function backupNote(backups: HostedBackups | null | undefined): string | null {
  if (!backups) return null;
  const points = backups.retain === 1 ? '1 recovery point' : `${backups.retain} recovery points`;
  return `This server checks ${backupCadence(backups.intervalSeconds)} whether a new encrypted backup is due, and keeps ${points}. Earlier copies stay until newer backups replace them.`;
}

/** What a desktop profile with no email types to delete it. The core checks the same file (krnl/DECISIONS.md). */
const LOCAL_CONFIRM = localProfile.trim();

/** Signing in again comes back to Settings with this, and the dialog opens again. */
const REOPEN = 'confirm';

/** Where Linux deletion authentication is explained step by step: the .deb, and an AppImage's one-time setup. */
export const LINUX_AUTH_HELP = 'https://github.com/KRNL-Studio/krnl-os/blob/main/docs/linux-deletion-auth.md';

/** What stands between the typed name and the deletion. `step` is the system's own check, the normal next step;
 *  `help` is a Linux machine that cannot ask for it yet, with what to do; `error` is anything that went wrong. */
type Problem = {
  text: string;
  reauth: boolean;
  tone: 'error' | 'step' | 'help';
  link?: { label: string; href: string };
  install?: boolean;
};

function policyHelp(text: string, install = false): Problem {
  return { text, reauth: true, tone: 'help', install, link: { label: 'How to set it up', href: LINUX_AUTH_HELP } };
}

function installError(code: unknown): Problem {
  switch (code) {
    case 'missing_pkexec':
      return policyHelp('This computer has no pkexec. Ask an administrator to install the policy manually.');
    case 'no_agent':
      return policyHelp('No password prompt is available. Start a polkit agent in your desktop session and try again.');
    case 'cancelled':
      return policyHelp('Installation cancelled. Nothing was deleted.', true);
    case 'read_only':
      return policyHelp('KRNL OS cannot install the policy because /usr is read-only.');
    case 'unverified':
      return policyHelp('KRNL OS could not verify the policy with polkit. Check the installation and try again.');
    default:
      return policyHelp('Could not install the policy. Ask an administrator for help or try again.', true);
  }
}

function systemAuthError(e: unknown): Problem {
  if (e instanceof ConvexError) {
    const code = (e.data as { code?: string })?.code;
    if (code === 'linux_policy_missing') {
      return policyHelp(
        'Nothing was deleted. An administrator must install the KRNL OS polkit policy once.',
        !!linuxBridge(),
      );
    }
    if (code === 'linux_auth_session_unavailable') {
      return {
        reauth: true,
        tone: 'help',
        text: 'Nothing was deleted. This Linux session has no system password prompt. Open KRNL OS from your desktop login, then try again.',
        link: { label: 'What to do', href: `${LINUX_AUTH_HELP}#when-settings-cannot-authenticate` },
      };
    }
    return { reauth: true, tone: 'error', text: errorText(e) };
  }
  return { reauth: true, tone: 'error', text: e instanceof Error ? e.message : errorText(e) };
}

/** Open when Settings was reached by signing in again for this dialog; the mark is then taken off the address. */
function useReopen(which: string) {
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(params.get(REOPEN) === which);
  useEffect(() => {
    if (params.get(REOPEN) !== which) return;
    const next = new URLSearchParams(params);
    next.delete(REOPEN);
    setParams(next, { replace: true });
  }, [params, setParams, which]);
  return [open, setOpen] as const;
}

export function DeleteWorkspace() {
  const { reauthenticate, hostedDeletion } = useAuth();
  const native = !!reauthenticate;
  const hostType = useHomesContext()?.home.hostType;
  const cloud = hostType === 'cloud';
  const canDelete = hostedDeletion === undefined ? true : !!hostedDeletion?.workspace;
  const backups = backupNote(hostedDeletion?.backups);
  // One person's workspace only in the desktop window on its own core. A browser's home is called local too.
  const local = useLocality() === 'local';
  const w = useWorkspace();
  const schedule = useMutation(api.workspaceDeletion.schedule);
  const [asking, setAsking] = useReopen('delete-workspace');
  const { name, _id: workspaceId, deletion } = w.workspace;
  const canCancel = useDeletionGrace(deletion?.at);
  // In the desktop app, where the open home runs says what a delete reaches (the dialog has the whole story).
  const where = !native
    ? null
    : hostType && hostType !== 'local'
      ? 'Deletes it on the server this home runs on'
      : `Deletes it from ${isMac ? 'this Mac' : 'this computer'} only`;
  if (w.me.kind !== 'human' || w.me.role !== 'owner') return null;
  if (deletion)
    return (
      <SettingsRow
        title="Delete workspace"
        description={`Deleted on ${deletionDay(deletion.at)}. ${canCancel ? 'Read-only until then' : 'It can no longer be cancelled'}`}
      >
        {canCancel && <CancelWorkspaceDeletion />}
      </SettingsRow>
    );
  if (cloud)
    return (
      <SettingsRow
        title="Delete workspace"
        description="Delete this workspace from the KRNL Cloud dashboard"
      />
    );
  if (!canDelete) return null;
  return (
    <SettingsRow
      title="Delete workspace"
      description={where ? `${where}. Export it first to keep a copy` : 'Everything in it goes, for everyone. Export it first to keep a copy'}
    >
      <Button variant="danger" size="sm" aria-haspopup="dialog" onClick={() => setAsking(true)}>
        Delete workspace
      </Button>
      <TypedConfirm
        open={asking}
        onOpenChange={setAsking}
        reopen="delete-workspace"
        title={`Delete ${name}?`}
        description={
          <>
            {local
              ? 'For 14 days it stays read-only: nothing new is written, its device keys stop, and you can cancel.'
              : 'For 14 days it stays read-only: nothing new is written, device keys and invite codes stop, and any owner can cancel.'}{' '}
            Then every message, issue, page, canvas, file and run in it is deleted.{!native && backups && ` ${backups}`}
            {native && whereDeleted(hostType)}
          </>
        }
        label={`Type ${name} to confirm`}
        matches={(typed) => typed.trim() === name}
        confirmLabel="Delete workspace"
        onConfirm={async (confirm) => {
          const { at } = await schedule({ workspaceId, confirm });
          toast.success(`${name} will be deleted on ${deletionDay(at)}`);
        }}
      />
    </SettingsRow>
  );
}

export function DeleteAccount({ cloud = false }: { cloud?: boolean }) {
  const client = useConvex();
  const { reauthenticate, hostedDeletion } = useAuth();
  const native = !cloud && !!reauthenticate;
  const cloudHome = useHomesContext()?.home.hostType === 'cloud';
  const canDelete = cloud || (!cloudHome && (hostedDeletion === undefined || !!hostedDeletion?.account));
  const backups = backupNote(hostedDeletion?.backups);
  // With no email address to type: the desktop's own words, or the ones the hosted service checks.
  const words = native ? LOCAL_CONFIRM : NO_EMAIL_CONFIRM;
  const preview = useQuery(api.accountDeletion.preview, canDelete ? {} : 'skip');
  const deletesLogin = hostedDeletion?.deletesLogin ?? true;
  const schedule = useMutation(api.accountDeletion.schedule);
  const [asking, setAsking] = useReopen('delete-account');
  if (!canDelete || !preview) return null;
  const { email, blockers, alone } = preview;
  const list = (places: { name: string }[]) => places.map((p) => p.name).join(', ');
  return (
    <SettingsRow
      title={native ? 'Delete local profile' : 'Delete account'}
      description={
        cloud
          ? 'Only your account and History in this workspace go'
          : native
            ? 'Your local profile and History go. Workspaces on servers are not touched'
            : deletesLogin
              ? 'Your account, History and sign-in go. What you wrote for others stays'
              : 'Your account and History go. What you wrote for others stays'
      }
    >
      {/* One red button per screen: Delete workspace (spec 7). This one asks in a danger dialog before anything goes. */}
      <Button variant="secondary" size="sm" aria-haspopup="dialog" onClick={() => setAsking(true)}>
        {native ? 'Delete local profile' : 'Delete account'}
      </Button>
      <TypedConfirm
        open={asking}
        onOpenChange={setAsking}
        reopen="delete-account"
        title={native ? 'Delete your local profile?' : 'Delete your account?'}
        description={
          cloud ? (
            <>
              Your account here locks for 7 days. Sign in again to cancel. Your devices disconnect now.
              Then this workspace deletes your account and History. What you wrote stays under “Deleted user”.
              Your KRNL Cloud sign-in and other workspaces stay as they are.
            </>
          ) : native ? (
            <>
              For 7 days your local profile is locked and your devices&apos; agents stop. Reopen this app to cancel.
              Then your local profile, History and connections are deleted.
            </>
          ) : (
            <>
              For 7 days it is locked: nothing reaches it, your devices&apos; agents stop, and signing in offers to
              cancel. Then your profile, History and connections are deleted{deletesLogin && ', and so is your sign-in'}.
              {backups && ` ${backups}`}
            </>
          )
        }
        notes={
          <>
            {blockers.length > 0 && (
              <p role="alert" className="rounded-md bg-warning-bg px-3 py-2 text-base text-warning-fg">
                You are the only owner of {list(blockers)}, and others are in it. Make someone else an owner there, or
                delete it, first.
              </p>
            )}
            {alone.length > 0 && (
              <p className="rounded-md bg-muted px-3 py-2 text-base">
                Nobody else is in {list(alone)}, so {alone.length > 1 ? 'they go' : 'it goes'} with your{' '}
                {native ? 'local profile' : 'account'}.
              </p>
            )}
          </>
        }
        blocked={blockers.length > 0}
        label={email ? `Type your email address, ${email}, to confirm` : `Type ${words} to confirm`}
        matches={(typed) => (email ? typed.trim().toLowerCase() === email.toLowerCase() : typed.trim() === words)}
        confirmLabel={native ? 'Delete local profile' : 'Delete account'}
        onConfirm={async (confirm) => {
          if (cloud) await changeCloudAccount(client, { action: 'delete', confirm });
          else await schedule({ confirm });
        }}
      />
    </SettingsRow>
  );
}

/** Asks for a name to be typed, and when the server wants a fresh sign-in, offers one that comes back here. In the
 * desktop app that is system authentication, after which the same value is sent once more. */
function TypedConfirm({
  open,
  onOpenChange,
  reopen,
  title,
  description,
  notes,
  blocked = false,
  label,
  matches,
  confirmLabel,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reopen: string;
  title: string;
  description: ReactNode;
  notes?: ReactNode;
  blocked?: boolean;
  label: string;
  matches: (typed: string) => boolean;
  confirmLabel: string;
  onConfirm: (typed: string) => Promise<void>;
}) {
  const id = useId();
  const { reauthenticate, hostedDeletion } = useAuth();
  const { pathname } = useLocation();
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState<'saving' | 'authenticating' | 'installing' | null>(null);
  const busy = pending === 'saving' || pending === 'installing';
  const [error, setError] = useState<Problem | null>(null);
  // The system prompt being shown, if any. Editing, cancelling or closing stops it, and nothing is sent.
  const prompt = useRef<AbortController | null>(null);
  const stopPrompt = () => {
    prompt.current?.abort();
    prompt.current = null;
  };
  useEffect(() => () => prompt.current?.abort(), []);
  const change = (next: boolean) => {
    if (busy) return;
    stopPrompt();
    setPending(null);
    onOpenChange(next);
    if (!next) {
      setTyped('');
      setError(null);
    }
  };
  const installPolicy = async () => {
    const bridge = linuxBridge();
    if (!bridge || pending || !error?.install) return;
    setPending('installing');
    try {
      await bridge.invoke('install_deletion_policy');
      // Installation grants no proof. Leave the typed value for a separate authentication attempt.
      setError({ tone: 'step', reauth: true, text: 'Policy installed. Use system authentication to continue.' });
    } catch (e) {
      setError(installError(e));
    } finally {
      setPending(null);
    }
  };
  const run = async (authenticate = false) => {
    if (pending || prompt.current || blocked || !matches(typed)) return;
    const confirm = typed;
    setError(null);
    if (authenticate && reauthenticate) {
      const controller = new AbortController();
      prompt.current = controller;
      setPending('authenticating');
      try {
        await reauthenticate(controller.signal);
      } catch (e) {
        if (prompt.current !== controller) return;
        prompt.current = null;
        setPending(null);
        setError(systemAuthError(e));
        return;
      }
      if (prompt.current !== controller) return;
      prompt.current = null;
    }
    setPending('saving');
    try {
      await onConfirm(confirm);
      setTyped('');
      onOpenChange(false);
    } catch (e) {
      if (e instanceof CloudSignIn) {
        setError({ reauth: false, tone: 'help', text: e.message, link: { label: 'Sign in again', href: e.href } });
        return;
      }
      const reauth = e instanceof ConvexError && (e.data as { code?: string })?.code === 'reauth';
      // In the desktop app the system's own check is the expected next step, not a failure.
      setError(
        reauth && reauthenticate
          ? { reauth, tone: 'step', text: 'Confirm it is you with system authentication.' }
          : { reauth, tone: 'error', text: errorText(e) },
      );
    } finally {
      setPending(null);
    }
  };
  const signInAgain = () => hostedDeletion?.signInAgain(`${pathname}?${REOPEN}=${reopen}`);
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent data-guard>
        <DialogHeader className="pr-6">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {notes}
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            // After the desktop app's refusal, Enter does what the button in front of the person does.
            void run(!!reauthenticate && !!error?.reauth);
          }}
        >
          <Label htmlFor={id}>{label}</Label>
          <Input
            id={id}
            value={typed}
            autoComplete="off"
            spellCheck={false}
            disabled={blocked || pending === 'installing'}
            onChange={(e) => {
              if (pending === 'authenticating') {
                stopPrompt();
                setPending(null);
              }
              setTyped(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && composing(e)) e.preventDefault();
            }}
            aria-invalid={error?.tone === 'error'}
            aria-describedby={error ? `${id}-error` : undefined}
          />
          {error?.tone === 'error' && (
            <p id={`${id}-error`} role="alert" className="text-xs text-danger-fg">
              {error.text}
            </p>
          )}
          {error?.tone === 'step' && (
            <p id={`${id}-error`} role="status" className="text-xs text-muted-foreground">
              {error.text}
            </p>
          )}
          {error?.tone === 'help' && (
            <p id={`${id}-error`} role="status" className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              {error.text}{' '}
              {error.link && (
                <a href={error.link.href} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-4">
                  {error.link.label}
                </a>
              )}
            </p>
          )}
          {error?.install && (
            <Button
              requiresServer
              type="button"
              variant="secondary"
              className="justify-self-start"
              disabled={!!pending}
              onClick={() => void installPolicy()}
            >
              {pending === 'installing' ? 'Installing…' : 'Install policy'}
            </Button>
          )}
          <DialogFooter className="mt-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => change(false)}>
              Cancel
            </Button>
            {reauthenticate && (error?.reauth || pending === 'authenticating') ? (
              <Button
                requiresServer
                key="confirm"
                type="button"
                disabled={!!pending || blocked || !matches(typed)}
                onClick={() => void run(true)}
              >
                {pending === 'authenticating' ? 'Authenticating…' : 'Use system authentication'}
              </Button>
            ) : error?.reauth ? (
              <Button key="again" type="button" onClick={signInAgain}>
                Sign in again
              </Button>
            ) : (
              <Button
                key="confirm"
                type="submit"
                variant="danger"
                disabled={!!pending || blocked || !matches(typed)}
              >
                {pending ? 'Working…' : confirmLabel}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
