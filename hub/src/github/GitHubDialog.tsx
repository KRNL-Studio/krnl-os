import { useEffect, useRef, useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>GitHub</DialogTitle>
          <DialogDescription>
            Pull requests and commits that name an issue key link to it in {projectName}. Releases fill the changelog.
            KRNL OS only reads from GitHub.
          </DialogDescription>
        </DialogHeader>
        {open && <Manage projectId={projectId} />}
      </DialogContent>
    </Dialog>
  );
}

function Manage({ projectId }: { projectId: Id<'projects'> }) {
  const data = useQuery(api.github.forProject, { projectId });
  const connectUrl = useMutation(api.github.connectUrl);
  const unlink = useMutation(api.github.unlinkRepo);
  const [connecting, setConnecting] = useState(false);
  // Asked here, inside the GitHub dialog, so it is a nested dialog: Escape closes only the question.
  // It outlives the row, so after a disconnect focus goes to the list rather than to a button that is gone.
  const [disconnect, setDisconnect] = useState<{ repo: Repo; from: HTMLElement; open: boolean } | null>(null);
  const list = useRef<HTMLElement>(null);
  if (data === undefined) return <p className="py-6 text-sm text-muted-foreground">Loading…</p>;
  if (data === null) return <p className="py-6 text-sm text-muted-foreground">This project is not available.</p>;
  if (!data.configured)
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
                onDisconnect={(from) => setDisconnect({ repo: r, from, open: true })}
              />
            ))}
          </Card>
        )}
      </section>
      {data.canManage && (
        <>
          {data.installations.length > 0 && <AddRepo projectId={projectId} />}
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
            <Button variant="outline" size="sm" onClick={() => void connect()} disabled={connecting}>
              <Plus />{' '}
              {connecting
                ? 'Opening GitHub…'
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

function ConnectedRepo({
  repo,
  canManage,
  onDisconnect,
}: {
  repo: Repo;
  canManage: boolean;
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
          <label htmlFor={switchId} className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch
              id={switchId}
              size="sm"
              checked={repo.automation}
              onCheckedChange={(automation: boolean) => void run(setAutomation({ id: repo._id, automation }))}
            />
            Move issues when pull requests open and merge
          </label>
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

function AddRepo({ projectId }: { projectId: Id<'projects'> }) {
  const available = useAction(api.github.availableRepos);
  const link = useAction(api.github.linkRepo);
  const [repos, setRepos] = useState<Available[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<number | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    available({ projectId })
      .then((r) => live && setRepos(r))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [available, projectId, reload]);
  const choices = repos?.filter((r) => !r.linked) ?? [];
  return (
    <section aria-label="Add a repository" className="space-y-2">
      <h3 className="text-sm font-medium">Add a repository</h3>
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
