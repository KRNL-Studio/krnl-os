import { useEffect, useRef, useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { format, formatDistanceToNowStrict } from 'date-fns';
import { Download, ExternalLink, Lock, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Hint } from '@/components/Hint';
import { errorText } from '@/lib/errors';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import {
  githubDevice,
  nativeGitHubToken,
  NEW_TOKEN_URL,
  type GitHubDeviceCommand,
  type GitHubDeviceState,
  type GitHubPollPause,
  type GitHubPollStatus,
} from './nativeGitHub';
import { useGitHubPoll } from './useGitHubPoll';

type Repo = { _id: Id<'githubRepos'>; fullName: string; defaultBranch: string; private: boolean; automation: boolean };

type Available = {
  installationId: number;
  account: string;
  repoId: number;
  fullName: string;
  private: boolean;
  linked: boolean;
};

/** Connecting GitHub repositories to a project (docs/github.md). Owners and admins only. */
export function GitHubDialog({
  projectId,
  projectName,
  open,
  onOpenChange,
}: {
  projectId: Id<'projects'>;
  projectName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const nativeToken = nativeGitHubToken();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>GitHub</DialogTitle>
          <DialogDescription>
            {nativeToken ? (
              `Connect repositories to ${projectName} and import their open issues. While KRNL OS is open, it checks GitHub every few minutes`
            ) : (
              `Issue keys in pull requests link to ${projectName}, and releases fill the changelog`
            )}
          </DialogDescription>
        </DialogHeader>
        {open && <Manage key={projectId} projectId={projectId} nativeToken={nativeToken} />}
      </DialogContent>
    </Dialog>
  );
}

function Manage({ projectId, nativeToken }: { projectId: Id<'projects'>; nativeToken?: string }) {
  const data = useQuery(api.github.forProject, { projectId });
  // The desktop reads GitHub itself (a poller in the core); a core built before it says nothing, and gets null.
  const poll = useGitHubPoll(projectId, !!nativeToken && !!data?.repos.length, true);
  const connectUrl = useMutation(api.github.connectUrl);
  const unlink = useMutation(api.github.unlinkRepo);
  const [connecting, setConnecting] = useState(false);
  const [accountChanged, setAccountChanged] = useState(0);
  // Asked here, inside the GitHub dialog, so it is a nested dialog: Escape closes only the question.
  // It outlives the row, so after a disconnect focus goes to the list rather than to a button that is gone.
  const [disconnect, setDisconnect] = useState<{ repo: Repo; from: HTMLElement; open: boolean } | null>(null);
  const list = useRef<HTMLElement>(null);
  if (data === undefined)
    return (
      <div className="mt-2 space-y-2" aria-hidden>
        <Skeleton className="h-2.5 w-24" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  if (data === null) return <p className="py-6 text-sm text-muted-foreground">This project is not available.</p>;
  if (!nativeToken && !data.configured)
    return (
      <div className="grid gap-1 py-4">
        <p className="text-sm text-muted-foreground">GitHub is not set up</p>
        {/* Spec 6.4: "not set up", never "on this server". Why, and the way round it, in one quiet line. */}
        <p className="text-xs text-subtle-foreground">
          Whoever runs this workspace adds the KRNL OS GitHub App's settings (docs/github.md). In the desktop app you can
          connect GitHub with your own sign-in or a personal access token instead.
        </p>
      </div>
    );

  const connect = async () => {
    setConnecting(true);
    try {
      window.location.assign(await connectUrl({ projectId }));
    } catch (e) {
      toast.error(errorText(e));
      setConnecting(false);
    }
  };

  return (
    <div className="space-y-6">
      <section ref={list} tabIndex={-1} aria-label="Connected repositories" className="outline-none">
        <div className="mb-1 flex h-7 items-center justify-between gap-2">
          <h3 className="type-label">Repositories</h3>
          {poll.status && data.repos.length > 0 && (
            <Button size="xs" variant="ghost" disabled={poll.checking} onClick={() => void poll.checkNow()}>
              <RefreshCw aria-hidden />
              Check GitHub now
            </Button>
          )}
        </div>
        {poll.status?.pause && data.repos.length > 0 && (
          <p role="status" className="mb-1 text-xs text-subtle-foreground">
            {pauseText(poll.status.pause)}
          </p>
        )}
        {data.repos.length === 0 ? (
          <p className="text-sm text-muted-foreground">None connected yet</p>
        ) : (
          <ul className="-mx-2">
            {data.repos.map((r) => (
              <ConnectedRepo
                key={r._id}
                repo={r}
                canManage={data.canManage}
                native={!!nativeToken}
                poll={nativeToken ? poll.status : null}
                onReconnect={() => setAccountChanged((n) => n + 1)}
                onDisconnect={(from) => setDisconnect({ repo: r, from, open: true })}
              />
            ))}
          </ul>
        )}
      </section>
      {data.canManage && nativeToken && <DeviceSignIn key={accountChanged} token={nativeToken} projectId={projectId} />}
      {data.canManage && !nativeToken && (
        <>
          {data.installations.length > 0 && <AddRepo projectId={projectId} />}
          <section aria-label="GitHub accounts" className="space-y-2">
            <h3 className="type-label flex h-7 items-center">GitHub accounts</h3>
            {data.installations.length > 0 && (
              <ul className="text-sm">
                {data.installations.map((i) => (
                  <li key={i.installationId} className="flex h-8 items-center gap-2">
                    <span className="font-medium">{i.account}</span>
                    {i.suspended && <span className="text-xs text-danger-fg">suspended on GitHub</span>}
                    <a
                      className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      href={
                        i.accountType === 'Organization'
                          ? `https://github.com/organizations/${i.account}/settings/installations/${i.installationId}`
                          : `https://github.com/settings/installations/${i.installationId}`
                      }
                      target="_blank"
                      rel="noreferrer"
                    >
                      Choose repositories on GitHub <ExternalLink className="size-3" aria-hidden />
                    </a>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-subtle-foreground">
              GitHub asks to let KRNL OS read your code (Contents), to hear about pushes and releases. Choose{' '}
              <span className="font-medium">Only select repositories</span> and pick the ones this project uses.
            </p>
            <Button variant="secondary" size="sm" onClick={() => void connect()} disabled={connecting}>
              <Plus aria-hidden />
              {connecting
                ? 'Going to GitHub'
                : data.installations.length
                  ? 'Connect another account'
                  : 'Connect GitHub'}
            </Button>
          </section>
        </>
      )}
      {disconnect && (
        <ConfirmDialog
          open={disconnect.open}
          onOpenChange={(open) => setDisconnect((d) => d && { ...d, open })}
          title={`Disconnect ${disconnect.repo.fullName}?`}
          description="What it already linked stays."
          confirmLabel="Disconnect"
          destructive
          finalFocus={() => (disconnect.from.isConnected ? disconnect.from : list.current)}
          onConfirm={() => unlink({ id: disconnect.repo._id })}
        />
      )}
    </div>
  );
}

function DeviceSignIn({ token, projectId }: { token: string; projectId: Id<'projects'> }) {
  const [state, setState] = useState<GitHubDeviceState>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const flowId = state && 'flowId' in state ? state.flowId : undefined;
  const waiting = state?.state === 'waiting' || state?.state === 'starting';
  // A core from before tokens says nothing about the ways in, and always had the App's sign-in.
  const ways = state && 'appSignIn' in state ? state : undefined;
  const appSignIn = ways?.appSignIn !== false;
  const via = state && 'via' in state ? state.via : undefined;
  const idle = state && ['disconnected', 'cancelled', 'failed', 'reconnect'].includes(state.state);
  // Without the App, or when the saved token stopped working, the token form is the way back in.
  const showToken = idle && (pasting || !appSignIn || via === 'token');

  useEffect(() => {
    if (busy || (state !== undefined && !waiting)) return;
    const controller = new AbortController();
    const command = flowId ? { operation: 'poll' as const, id: flowId } : { operation: 'status' as const };
    const timer = window.setTimeout(
      () => {
        void githubDevice(token, projectId, command, controller.signal)
          .then((next) => {
            if (controller.signal.aborted) return;
            setError('');
            setState(next);
          })
          .catch((e: unknown) => {
            if (controller.signal.aborted) return;
            setError(errorText(e));
          });
      },
      waiting ? 1000 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [token, projectId, state, waiting, flowId, busy]);

  async function run(command: GitHubDeviceCommand) {
    setBusy(true);
    setError('');
    try {
      setState(await githubDevice(token, projectId, command));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="GitHub sign-in" className="space-y-2">
      <h3 className="type-label flex h-7 items-center">GitHub sign-in</h3>
      {error && (
        <p role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      )}
      {!state &&
        (error ? (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run({ operation: 'status' })}>
            Try again
          </Button>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Checking this device…
          </p>
        ))}
      {state?.state === 'disabled' && (
        <p className="text-sm text-muted-foreground">GitHub sign-in is not available in this copy of KRNL OS.</p>
      )}
      {waiting && error && flowId && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run({ operation: 'poll', id: flowId })}>
          Check sign-in
        </Button>
      )}
      {state?.state === 'starting' && (
        <p role="status" className="text-sm text-muted-foreground">
          Asking GitHub for a code…
        </p>
      )}
      {state?.state === 'waiting' && (
        <>
          <p className="break-words text-sm">
            Enter this code at {state.verificationUri} to approve the KRNL OS GitHub App.
          </p>
          <p className="font-mono text-xl font-medium select-all" aria-label={`GitHub sign-in code ${state.userCode}`}>
            {state.userCode}
          </p>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void run({ operation: 'open', id: state.flowId })}
          >
            <ExternalLink /> Open GitHub
          </Button>
        </>
      )}
      {state?.state === 'confirm' && (
        <>
          <p role="status" className="text-sm">
            GitHub approved <span className="font-medium">@{state.login}</span>. Use this account on this device?
          </p>
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void run({ operation: 'confirm', id: state.flowId })}>
            Use this account
          </Button>
        </>
      )}
      {flowId && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run({ operation: 'cancel', id: flowId })}>
          {state?.state === 'failed' ? 'Dismiss' : 'Cancel sign-in'}
        </Button>
      )}
      {state?.state === 'failed' && (
        <p role="alert" className="text-sm text-danger-fg">
          {state.message}
        </p>
      )}
      {state?.state === 'connected' && (
        <>
          <p role="status" className="text-sm">
            Signed in as <span className="font-medium">@{state.login}</span> on this device
            {via === 'token' ? ' with a personal access token.' : '.'}
          </p>
          {via !== 'token' && appSignIn && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setInstalling(true);
                void run({ operation: 'install' });
              }}
            >
              <ExternalLink /> Install or manage the app on GitHub
            </Button>
          )}
          {installing && (
            <p role="status" className="text-xs text-subtle-foreground">
              Choose the repositories on GitHub, then come back here: KRNL OS looks for them again when you return.
              GitHub may then show the KRNL OS website, and you can close that tab.
            </p>
          )}
          <AddRepo
            projectId={projectId}
            native
            refreshOnReturn={installing}
            onReconnect={() => void run({ operation: 'status' })}
          />
        </>
      )}
      {state?.state === 'reconnect' && (
        <p role="status" className="text-sm">
          {via === 'token'
            ? 'GitHub no longer accepts the saved token. It may have expired. Paste a new one.'
            : 'Reconnect your GitHub account on this device.'}
        </p>
      )}
      {idle && !appSignIn && ways?.appSignInUnavailable && (
        <p className="text-sm text-muted-foreground">{ways.appSignInUnavailable}</p>
      )}
      {idle && appSignIn && (
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void run({ operation: 'start' })}>
          {state?.state === 'reconnect' && via !== 'token' ? 'Reconnect GitHub' : 'Sign in to GitHub'}
        </Button>
      )}
      {idle && !showToken && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setPasting(true)}>
          Use a personal access token
        </Button>
      )}
      {showToken && (
        <TokenForm
          busy={busy}
          only={!appSignIn}
          onSave={(value) => run({ operation: 'useToken', token: value })}
        />
      )}
      {(state?.state === 'connected' || state?.state === 'reconnect') && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => setDisconnect(true)}>
          Disconnect account
        </Button>
      )}
      {disconnect && (
        <ConfirmDialog
          open={disconnect}
          onOpenChange={setDisconnect}
          title="Disconnect your GitHub account?"
          description="This removes the sign-in from this device for every project. Connected repositories and imported issues stay."
          confirmLabel="Disconnect"
          destructive
          onConfirm={async () => {
            setState(await githubDevice(token, projectId, { operation: 'disconnect' }));
          }}
        />
      )}
    </section>
  );
}

/** A personal access token, pasted once. It goes straight to the core, which keeps it in this computer's keychain;
 *  the field is emptied as it is sent, and nothing here keeps it. */
function TokenForm({
  busy,
  only,
  onSave,
}: {
  busy: boolean;
  /** The only way in (no App sign-in in this copy), so saving is the section's one primary action. */
  only: boolean;
  onSave: (token: string) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const id = 'github-token';
  return (
    <form
      className="grid gap-1.5 pt-2"
      onSubmit={(e) => {
        e.preventDefault();
        const token = value.trim();
        setValue('');
        if (token) void onSave(token);
      }}
    >
      <Label htmlFor={id}>Personal access token</Label>
      <Input
        id={id}
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder="github_pat_…"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <p className="text-xs text-subtle-foreground">
        Works without the KRNL OS GitHub App.{' '}
        <a
          className="text-foreground underline-offset-2 hover:underline"
          href={NEW_TOKEN_URL}
          target="_blank"
          rel="noreferrer"
        >
          Create a fine-grained token on GitHub
        </a>{' '}
        with read access to the repositories this project uses. KRNL OS keeps it in this computer's keychain and only
        reads from GitHub.
      </p>
      <div className="pt-1">
        <Button type="submit" size="sm" variant={only ? 'primary' : 'secondary'} disabled={busy || !value.trim()}>
          Save token
        </Button>
      </div>
    </form>
  );
}

/** What the desktop says when it is not reading GitHub just now. */
function pauseText(pause: GitHubPollPause) {
  const at = pause.until ? ` at ${format(pause.until, 'HH:mm')}` : ' soon';
  switch (pause.reason) {
    case 'background':
      return 'Checking GitHub is paused while KRNL OS is in the background. It catches up when you come back.';
    case 'rate_limited':
      return `GitHub asked KRNL OS to slow down. It checks again${at}.`;
    case 'offline':
      return `GitHub is not answering. KRNL OS tries again${at}.`;
    case 'signed_out':
      return 'Sign in to GitHub again on this device to keep these repositories up to date.';
  }
}

function ConnectedRepo({
  repo,
  canManage,
  native,
  poll,
  onReconnect,
  onDisconnect,
}: {
  repo: Repo;
  canManage: boolean;
  native: boolean;
  /** The desktop's poller: undefined while asking, null where there is none (the browser, an older core). */
  poll?: GitHubPollStatus | null;
  onReconnect: () => void;
  onDisconnect: (from: HTMLElement) => void;
}) {
  const polled = poll?.repos.find((r) => r.id === repo._id);
  const setAutomation = useMutation(api.github.setAutomation);
  const importIssues = useAction(api.github.importIssues);
  const [importing, setImporting] = useState(false);
  const run = (p: Promise<unknown>) => p.catch((e) => toast.error(errorText(e)));
  const switchId = `automation-${repo._id}`;
  return (
    <li className="rounded-md px-2 py-1 hover:bg-fill-hover">
      <div className="flex h-8 min-w-0 items-center gap-2">
        {repo.private && <Lock className="size-3.5 shrink-0 text-faint-foreground" aria-label="Private" />}
        <a
          href={`https://github.com/${repo.fullName}`}
          target="_blank"
          rel="noreferrer"
          className="truncate text-sm font-medium hover:underline"
        >
          {repo.fullName}
        </a>
        <span className="font-mono text-xs text-subtle-foreground">{repo.defaultBranch}</span>
        {canManage && (
          <Hint label="Disconnect">
            <Button
              variant="ghost"
              size="icon-sm"
              className="ml-auto"
              aria-label={`Disconnect ${repo.fullName}`}
              onClick={(e) => onDisconnect(e.currentTarget)}
            >
              <Trash2 />
            </Button>
          </Hint>
        )}
      </div>
      {native && polled && (
        <p
          role={polled.error ? 'alert' : undefined}
          className={`pb-1 text-xs ${polled.error ? 'text-danger-fg' : 'text-subtle-foreground'}`}
        >
          {polled.error ??
            (polled.checkedAt
              ? `Checked GitHub ${formatDistanceToNowStrict(polled.checkedAt, { addSuffix: true })}.`
              : 'Not checked yet.')}
        </p>
      )}
      {canManage && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pb-1">
          {native && poll === undefined ? null : native && poll === null ? (
            <p className="text-xs text-subtle-foreground">
              Moving issues on merge needs live updates from GitHub, which this copy of the desktop app does not get.
              Set the status after a merge.
            </p>
          ) : (
            <label htmlFor={switchId} className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch
                id={switchId}
                size="sm"
                checked={repo.automation}
                onCheckedChange={(automation: boolean) => void run(setAutomation({ id: repo._id, automation }))}
              />
              Move issues when pull requests open and merge
            </label>
          )}
          <Button
            variant="ghost"
            size="xs"
            disabled={importing}
            onClick={async () => {
              setImporting(true);
              try {
                const r = await importIssues({ id: repo._id });
                toast.success(
                  `${r.created} issue${r.created === 1 ? '' : 's'} imported${r.skipped ? `, ${r.skipped} already here` : ''}${r.more ? '. Run it again for the rest.' : ''}`,
                );
              } catch (e) {
                toast.error(errorText(e));
                if (native && reconnectNeeded(e)) onReconnect();
              } finally {
                setImporting(false);
              }
            }}
          >
            <Download /> {importing ? 'Importing…' : 'Import open issues'}
          </Button>
        </div>
      )}
    </li>
  );
}

function reconnectNeeded(error: unknown) {
  return error instanceof ConvexError && (error.data as { code?: unknown } | null)?.code === 'github_reconnect';
}

function AddRepo({
  projectId,
  native = false,
  refreshOnReturn = false,
  onReconnect,
}: {
  projectId: Id<'projects'>;
  native?: boolean;
  /** After the person went to GitHub to install the App: ask again when they come back to this window. */
  refreshOnReturn?: boolean;
  onReconnect?: () => void;
}) {
  const available = useAction(api.github.availableRepos);
  const link = useAction(api.github.linkRepo);
  const [repos, setRepos] = useState<Available[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [reload, setReload] = useState(0);
  const onReconnectRef = useRef(onReconnect);
  useEffect(() => {
    onReconnectRef.current = onReconnect;
  }, [onReconnect]);
  useEffect(() => {
    if (!refreshOnReturn) return;
    const back = () => {
      setError(null);
      setRepos(null);
      setReload((n) => n + 1);
    };
    window.addEventListener('focus', back);
    return () => window.removeEventListener('focus', back);
  }, [refreshOnReturn]);
  useEffect(() => {
    let live = true;
    available({ projectId })
      .then((r) => live && setRepos(r))
      .catch((e: unknown) => {
        if (!live) return;
        setError(errorText(e));
        if (reconnectNeeded(e)) onReconnectRef.current?.();
      });
    return () => {
      live = false;
    };
  }, [available, projectId, reload]);
  const refresh = () => {
    setError(null);
    setRepos(null);
    setReload((n) => n + 1);
  };
  const choices = repos?.filter((r) => !r.linked) ?? [];
  return (
    <section aria-label="Add a repository" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="type-label flex h-7 items-center">Add a repository</h3>
        {native && (
          <Button
            size="xs"
            variant="secondary"
            disabled={adding !== null || (!error && repos === null)}
            onClick={refresh}
          >
            Refresh repositories
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      ) : repos === null ? (
        <div className="space-y-2" aria-hidden>
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : choices.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Every repository KRNL OS can see is connected. Give it more on GitHub.
        </p>
      ) : (
        <ul className="-mx-2 max-h-56 overflow-y-auto">
          {choices.map((r) => (
            <li key={`${r.installationId}-${r.repoId}`} className="flex h-8 items-center gap-2 rounded-md px-2 text-sm hover:bg-fill-hover">
              {r.private && <Lock className="size-3.5 shrink-0 text-faint-foreground" aria-label="Private" />}
              <span className="truncate">{r.fullName}</span>
              <Button
                variant="ghost"
                size="xs"
                className="ml-auto"
                disabled={adding !== null}
                onClick={async () => {
                  setAdding(r.repoId);
                  try {
                    await link({ projectId, installationId: r.installationId, repoId: r.repoId });
                    setReload((n) => n + 1);
                  } catch (e) {
                    toast.error(errorText(e));
                    if (reconnectNeeded(e)) onReconnect?.();
                  } finally {
                    setAdding(null);
                  }
                }}
              >
                {adding === r.repoId ? 'Connecting…' : 'Connect'}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
