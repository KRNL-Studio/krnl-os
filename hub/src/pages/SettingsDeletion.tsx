// Deleting a workspace or your account (KOB-17). Both ask for a typed name and a sign-in from the last 10 minutes,
// then wait before anything goes: 14 days read-only for a workspace, 7 days locked for an account. Either can be
// cancelled until then.
import { useEffect, useId, useState, type ReactNode } from 'react';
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
import { composing } from '@/lib/keys';
import { deletionDay } from '../../shared/deletion';

/** The nightly database backups are kept 30 days (docs/go-live.md, Backups). Files are not in them. */
const BACKUPS = 'Nightly backups of our database keep its records for up to 30 days more; then they are gone for good.';

/** Signing in again comes back to Settings with this, and the dialog opens again. */
const REOPEN = 'confirm';

function Section({ title, desc, children }: { title: string; desc: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-10">
      <h2 className="text-md font-semibold">{title}</h2>
      <p className="mt-1 text-base text-muted-foreground">{desc}</p>
      <div className="mt-4">{children}</div>
    </div>
  );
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
  const w = useWorkspace();
  const schedule = useMutation(api.workspaceDeletion.schedule);
  const [asking, setAsking] = useReopen('delete-workspace');
  const { name, _id: workspaceId, deletion } = w.workspace;
  if (w.me.kind !== 'human' || w.me.role !== 'owner') return null;
  if (deletion)
    return (
      <Section
        title="Delete workspace"
        desc={`${name} will be deleted on ${deletionDay(deletion.at)}. Until then it is read-only, and any owner can cancel.`}
      >
        <CancelWorkspaceDeletion />
      </Section>
    );
  return (
    <Section
      title="Delete workspace"
      desc={`Everything in ${name} goes, for everyone in it: messages, issues, pages, boards, files and runs. Export it first to keep a copy.`}
    >
      <Button variant="destructive" aria-haspopup="dialog" onClick={() => setAsking(true)}>
        Delete workspace
      </Button>
      <TypedConfirm
        open={asking}
        onOpenChange={setAsking}
        reopen="delete-workspace"
        title={`Delete ${name}?`}
        description={
          <>
            For 14 days it stays read-only: nothing new is written, device keys and room codes stop, and any owner can
            cancel. Then every message, issue, page, board, file and run in it is deleted. {BACKUPS}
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
    </Section>
  );
}

export function DeleteAccount() {
  const preview = useQuery(api.accountDeletion.preview);
  const schedule = useMutation(api.accountDeletion.schedule);
  const [asking, setAsking] = useReopen('delete-account');
  if (!preview) return null;
  const { email, blockers, alone } = preview;
  const list = (places: { name: string }[]) => places.map((p) => p.name).join(', ');
  return (
    <Section
      title="Delete account"
      desc="Your account, your History and your sign-in go. In workspaces shared with others, what you wrote stays, under Deleted user."
    >
      <Button variant="destructive" aria-haspopup="dialog" onClick={() => setAsking(true)}>
        Delete account
      </Button>
      <TypedConfirm
        open={asking}
        onOpenChange={setAsking}
        reopen="delete-account"
        title="Delete your account?"
        description={
          <>
            For 7 days it is locked: nothing reaches it, your devices&apos; agents stop, and signing in offers to
            cancel. Then your profile, History and connections are deleted, and so is your sign-in. {BACKUPS}
          </>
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
                Nobody else is in {list(alone)}, so {alone.length > 1 ? 'they go' : 'it goes'} with your account.
              </p>
            )}
          </>
        }
        blocked={blockers.length > 0}
        label={`Type your email address, ${email}, to confirm`}
        matches={(typed) => !!email && typed.trim().toLowerCase() === email.toLowerCase()}
        confirmLabel="Delete account"
        onConfirm={async (confirm) => {
          await schedule({ confirm });
        }}
      />
    </Section>
  );
}

/** Asks for a name to be typed, and when the server wants a fresh sign-in, offers one that comes back here. */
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
  const { pathname } = useLocation();
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ text: string; reauth: boolean } | null>(null);
  const change = (next: boolean) => {
    if (pending) return;
    onOpenChange(next);
    if (!next) {
      setTyped('');
      setError(null);
    }
  };
  const run = async () => {
    if (pending || blocked || !matches(typed)) return;
    setPending(true);
    setError(null);
    try {
      await onConfirm(typed);
      setTyped('');
      onOpenChange(false);
    } catch (e) {
      const reauth = e instanceof ConvexError && (e.data as { code?: string })?.code === 'reauth';
      setError({ text: errorText(e), reauth });
    } finally {
      setPending(false);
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
            void run();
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
            <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
              {error.text}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button type="button" variant="outline" disabled={pending} onClick={() => change(false)}>
              Cancel
            </Button>
            {error?.reauth ? (
              <Button key="again" type="button" onClick={signInAgain}>
                Sign in again
              </Button>
            ) : (
              <Button
                key="confirm"
                type="submit"
                variant="destructive"
                disabled={pending || blocked || !matches(typed)}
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
