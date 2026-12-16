// Deleting a workspace or your account (KOB-17). Both ask for a typed name and a sign-in from the last 10 minutes
// (in the desktop app, system authentication), then wait before anything goes: 14 days read-only for a workspace,
// 7 days locked for an account. Either can be cancelled until then.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useLocation, useSearchParams } from 'react-router';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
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
import { deletionDay } from '../../shared/deletion';
import { useAuth } from '@/auth';
import localProfile from './localProfileConfirm.txt?raw';
import { useDeletionGrace } from '../lib/useDeletionGrace';
import { SettingsRow } from './SettingsSection';
import { useHomesContext } from '@/homes/context';
import { whereDeleted } from '@/homes/cloud';
import { useLocality } from '@/shell/locality';

/** The nightly database backups are kept 30 days (docs/go-live.md, Backups). Files are not in them. */
const BACKUPS = 'Nightly backups of our database keep its records for up to 30 days more; then they are gone for good.';

/** What a desktop profile with no email types to delete it. The core checks the same file (krnl/DECISIONS.md). */
const LOCAL_CONFIRM = localProfile.trim();

/** Signing in again comes back to Settings with this, and the dialog opens again. */
const REOPEN = 'confirm';

function systemAuthError(e: unknown): string {
  if (e instanceof ConvexError) {
    const code = (e.data as { code?: string })?.code;
    if (code === 'linux_policy_missing') {
      return 'Linux deletion needs the KRNL OS polkit policy. Install the .deb, or ask an administrator to install the policy from your verified AppImage in /usr/share/polkit-1/actions/.';
    }
    if (code === 'linux_auth_session_unavailable') {
      return 'System authentication is unavailable in this Linux session. Open KRNL OS in an active desktop session with a polkit authentication agent, then try again.';
    }
    return errorText(e);
  }
  return e instanceof Error ? e.message : errorText(e);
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
  const native = !!useAuth().reauthenticate;
  const hostType = useHomesContext()?.home.hostType;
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
    : hostType === 'cloud'
      ? 'Deletes it on KRNL Cloud'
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
            Then every message, issue, page, board, file and run in it is deleted.{!native && ` ${BACKUPS}`}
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

export function DeleteAccount() {
  const native = !!useAuth().reauthenticate;
  const preview = useQuery(api.accountDeletion.preview);
  const schedule = useMutation(api.accountDeletion.schedule);
  const [asking, setAsking] = useReopen('delete-account');
  if (!preview) return null;
  const { email, blockers, alone } = preview;
  const list = (places: { name: string }[]) => places.map((p) => p.name).join(', ');
  return (
    <SettingsRow
      title={native ? 'Delete local profile' : 'Delete account'}
      description={
        native
          ? 'Your local profile and History go. Accounts on servers are not touched'
          : 'Your account, History and sign-in go. What you wrote for others stays'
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
          native ? (
            <>
              For 7 days your local profile is locked and your devices&apos; agents stop. Reopen this app to cancel.
              Then your local profile, History and connections are deleted.
            </>
          ) : (
            <>
              For 7 days it is locked: nothing reaches it, your devices&apos; agents stop, and signing in offers to
              cancel. Then your profile, History and connections are deleted, and so is your sign-in. {BACKUPS}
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
        label={native && !email ? `Type ${LOCAL_CONFIRM} to confirm` : `Type your email address, ${email}, to confirm`}
        matches={(typed) =>
          native && !email
            ? typed.trim() === LOCAL_CONFIRM
            : !!email && typed.trim().toLowerCase() === email.toLowerCase()
        }
        confirmLabel={native ? 'Delete local profile' : 'Delete account'}
        onConfirm={async (confirm) => {
          await schedule({ confirm });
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
  const { reauthenticate } = useAuth();
  const { pathname } = useLocation();
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState<'saving' | 'authenticating' | null>(null);
  const [error, setError] = useState<{ text: string; reauth: boolean } | null>(null);
  // The system prompt being shown, if any. Editing, cancelling or closing stops it, and nothing is sent.
  const prompt = useRef<AbortController | null>(null);
  const stopPrompt = () => {
    prompt.current?.abort();
    prompt.current = null;
  };
  useEffect(() => () => prompt.current?.abort(), []);
  const change = (next: boolean) => {
    if (pending === 'saving') return;
    stopPrompt();
    setPending(null);
    onOpenChange(next);
    if (!next) {
      setTyped('');
      setError(null);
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
        setError({ text: systemAuthError(e), reauth: true });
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
      const reauth = e instanceof ConvexError && (e.data as { code?: string })?.code === 'reauth';
      setError({ text: reauth && reauthenticate ? 'Use system authentication to confirm.' : errorText(e), reauth });
    } finally {
      setPending(null);
    }
  };
  const signInAgain = () => {
    const back = `${pathname}?${REOPEN}=${reopen}`;
    // A full page load: the app picks up the new session as it starts.
    window.location.assign(`/signin?again=1&return=${encodeURIComponent(back)}`);
  };
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent>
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
            disabled={blocked}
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
            aria-invalid={!!error}
            aria-describedby={error ? `${id}-error` : undefined}
          />
          {error && (
            <p id={`${id}-error`} role="alert" className="text-xs text-danger-fg">
              {error.text}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button type="button" variant="ghost" disabled={pending === 'saving'} onClick={() => change(false)}>
              Cancel
            </Button>
            {reauthenticate && (error?.reauth || pending === 'authenticating') ? (
              <Button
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
