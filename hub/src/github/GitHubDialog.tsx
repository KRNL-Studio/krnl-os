import { useEffect, useRef, useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { Download, ExternalLink, Lock, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { errorText } from '@/lib/errors';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { githubDevice, nativeGitHubToken, type GitHubDeviceCommand, type GitHubDeviceState } from './nativeGitHub';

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
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>GitHub</DialogTitle>
          <DialogDescription>
            {nativeToken ? (
              `Connect repositories to ${projectName} and import their open issues. KRNL OS only reads from GitHub.`
            ) : (
              <>
                Pull requests and commits that name an issue key link to it in {projectName}. Releases fill the
                changelog. KRNL OS only reads from GitHub.
              </>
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
  const connectUrl = useMutation(api.github.connectUrl);
  const unlink = useMutation(api.github.unlinkRepo);
  const [connecting, setConnecting] = useState(false);
  const [accountChanged, setAccountChanged] = useState(0);
  // Asked here, inside the GitHub dialog, so it is a nested dialog: Escape closes only the question.
  // It outlives the row, so after a disconnect focus goes to the list rather than to a button that is gone.
  const [disconnect, setDisconnect] = useState<{ repo: Repo; from: HTMLElement; open: boolean } | null>(null);
  const list = useRef<HTMLElement>(null);
  if (data === undefined) return <p className="py-6 text-sm text-muted-foreground">Loading…</p>;
  if (data === null) return <p className="py-6 text-sm text-muted-foreground">This project is not available.</p>;
  if (!nativeToken && !data.configured)
    return (
      <p className="py-4 text-sm text-muted-foreground">
        GitHub is not set up here yet. Whoever runs this workspace needs to create the KRNL OS GitHub App first
        (docs/github.md).
      </p>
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
    <div className="mt-2 space-y-5">
      <section ref={list} tabIndex={-1} aria-label="Connected repositories" className="space-y-2 outline-none">
        <h3 className="text-sm font-medium">Repositories</h3>
        {data.repos.length === 0 ? (
          <p className="text-sm text-muted-foreground">None connected yet.</p>
        ) : (
          <Card render={<ul />} variant="list">
            {data.repos.map((r) => (
              <ConnectedRepo
                key={r._id}
                repo={r}
                canManage={data.canManage}
                native={!!nativeToken}
                onReconnect={() => setAccountChanged((n) => n + 1)}
                onDisconnect={(from) => setDisconnect({ repo: r, from, open: true })}
              />
            ))}
          </Card>
        )}
      </section>
      {data.canManage && nativeToken && <DeviceSignIn key={accountChanged} token={nativeToken} projectId={projectId} />}
      {data.canManage && !nativeToken && (
        <>
          {data.installations.length > 0 && !data.connectionInterrupted && <AddRepo projectId={projectId} />}
          <section aria-label="GitHub accounts" className="space-y-2">
            <h3 className="text-sm font-medium">GitHub accounts</h3>
            {data.installations.length > 0 && (
              <ul className="space-y-1 text-sm">
                {data.installations.map((i) => (
                  <li key={i.installationId} className="flex items-center gap-2">
                    <span className="font-medium">{i.account}</span>
                    {i.suspended && <span className="text-xs text-destructive">suspended on GitHub</span>}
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
            <p className="text-xs text-muted-foreground">
              GitHub asks to let KRNL OS read your code (Contents). It needs that to hear about pushes and releases, for
              commit links and the changelog. Choose <span className="font-medium">Only select repositories</span> and
              pick the ones this project uses.
            </p>
            {data.connectionInterrupted && (
              <p role="alert" className="text-sm text-destructive">The GitHub connection was interrupted. Reconnect to try again.</p>
            )}
            <Button variant="outline" size="sm" onClick={() => void connect()} disabled={connecting}>
              <Plus />{' '}
              {connecting
                ? 'Opening GitHub…'
                : data.connectionInterrupted
                  ? 'Reconnect GitHub'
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
  const flowId = state && 'flowId' in state ? state.flowId : undefined;
  const waiting = state?.state === 'waiting' || state?.state === 'starting';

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
    <Card render={<section />} variant="padded" aria-label="GitHub sign-in" className="space-y-2">
      <h3 className="text-sm font-medium">GitHub sign-in</h3>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!state &&
        (error ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ operation: 'status' })}>
            Try again
          </Button>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            Checking this device…
          </p>
        ))}
      {state?.state === 'disabled' && (
        <p className="text-sm text-muted-foreground">This build does not have GitHub sign-in configured.</p>
      )}
      {waiting && error && flowId && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ operation: 'poll', id: flowId })}>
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
          <p className="select-all font-mono text-lg" aria-label={`GitHub sign-in code ${state.userCode}`}>
            {state.userCode}
          </p>
          <Button
            size="sm"
            variant="outline"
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
            GitHub approved <strong>@{state.login}</strong>. Use this account on this device?
          </p>
          <Button size="sm" disabled={busy} onClick={() => void run({ operation: 'confirm', id: state.flowId })}>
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
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
      )}
      {state?.state === 'connected' && (
        <>
          <p role="status" className="text-sm">
            Signed in as <strong>@{state.login}</strong> on this device.
          </p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ operation: 'install' })}>
            <ExternalLink /> Install or manage the app on GitHub
          </Button>
          <AddRepo projectId={projectId} native onReconnect={() => void run({ operation: 'status' })} />
        </>
      )}
      {state?.state === 'reconnect' && (
        <p role="status" className="text-sm">
          {state.interrupted
            ? 'The GitHub connection was interrupted. Reconnect to try again.'
            : 'Reconnect your GitHub account on this device.'}
        </p>
      )}
      {state && ['disconnected', 'cancelled', 'failed', 'reconnect'].includes(state.state) && (
        <Button size="sm" disabled={busy} onClick={() => void run({ operation: 'start' })}>
          {state.state === 'reconnect' || (state.state === 'failed' && state.code === 'github_connection_interrupted') ? 'Reconnect GitHub' : 'Sign in to GitHub'}
        </Button>
      )}
      {(state?.state === 'connected' || state?.state === 'reconnect') && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setDisconnect(true)}>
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
    </Card>
  );
}

function ConnectedRepo({
  repo,
  canManage,
  native,
  onReconnect,
  onDisconnect,
}: {
  repo: Repo;
  canManage: boolean;
  native: boolean;
  onReconnect: () => void;
  onDisconnect: (from: HTMLElement) => void;
}) {
  const setAutomation = useMutation(api.github.setAutomation);
  const importIssues = useAction(api.github.importIssues);
  const [importing, setImporting] = useState(false);
  const run = (p: Promise<unknown>) => p.catch((e) => toast.error(errorText(e)));
  const switchId = `automation-${repo._id}`;
  return (
    <li className="space-y-2 px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        {repo.private && <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private" />}
        <a
          href={`https://github.com/${repo.fullName}`}
          target="_blank"
          rel="noreferrer"
          className="truncate text-sm font-medium hover:underline"
        >
          {repo.fullName}
        </a>
        <span className="font-mono text-xs text-muted-foreground">{repo.defaultBranch}</span>
        {canManage && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto"
            aria-label={`Disconnect ${repo.fullName}`}
            title="Disconnect"
            onClick={(e) => onDisconnect(e.currentTarget)}
          >
            <Trash2 />
          </Button>
        )}
      </div>
      {canManage && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {!native && (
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
  onReconnect,
}: {
  projectId: Id<'projects'>;
  native?: boolean;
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
        <h3 className="text-sm font-medium">Add a repository</h3>
        {native && (
          <Button
            size="xs"
            variant="outline"
            disabled={adding !== null || (!error && repos === null)}
            onClick={refresh}
          >
            Refresh repositories
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : repos === null ? (
        <p className="text-sm text-muted-foreground">Asking GitHub…</p>
      ) : choices.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Every repository KRNL OS can see is connected. Give it more on GitHub.
        </p>
      ) : (
        <Card render={<ul />} variant="list" className="max-h-56 overflow-y-auto">
          {choices.map((r) => (
            <li key={`${r.installationId}-${r.repoId}`} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              {r.private && <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private" />}
              <span className="truncate">{r.fullName}</span>
              <Button
                variant="outline"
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
        </Card>
      )}
    </section>
  );
}
