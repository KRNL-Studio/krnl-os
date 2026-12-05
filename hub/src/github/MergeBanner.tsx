import { useState } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { format } from 'date-fns';
import { GitMerge } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/errors';
import { STATUS } from '@/issues/meta';
import { GitHubDialog } from './GitHubDialog';
import { nativeGitHubToken } from './nativeGitHub';
import { useGitHubPoll } from './useGitHubPoll';

/**
 * KOB-128: where merging a pull request moves none of a project's issues, its issues list and issue pages say so. For
 * owners and admins, pull requests in repositories no project is connected to that name an issue here, with Connect.
 * After a repository is connected, what it merged before waits here for a person to accept or dismiss.
 */
export function MergeBanner({
  projectId,
  projectName,
  issueId,
}: {
  projectId: Id<'projects'>;
  projectName: string;
  /** On an issue's page: only what concerns that issue. */
  issueId?: Id<'issues'>;
}) {
  const data = useQuery(api.github.forProject, { projectId });
  const found = useQuery(api.github.proposals, { projectId });
  const [managing, setManaging] = useState(false);
  const [dismissedNow, setDismissedNow] = useState<string[]>([]);
  const native = !!nativeGitHubToken() && !!data?.repos.length;
  const poll = useGitHubPoll(projectId, native);
  // Without the App installed nothing here can have come from GitHub, so a workspace that doesn't use it is never asked.
  if (!data) return null;
  const moves = data.repos.some((r) => r.automation);
  // A desktop core reads GitHub itself (its poller), so its repositories move issues as the hosted app's do and its
  // GitHub settings have the switch. A desktop core built before the poller hears nothing between imports: say so
  // instead of sending the person to look for a switch, and let them put the notice away. Until the core answers,
  // say nothing.
  const quiet = native && poll.status === null;
  const asking = native && poll.status === undefined;
  const dismissed = quiet && (dismissedNow.includes(projectId) || quietDismissed(projectId));
  const warn = data.installed && !moves && !data.noRepository && !dismissed && !asking;
  const strays = issueId ? [] : data.strays;
  const proposals = (found?.rows ?? []).filter((p) => !issueId || p.issueId === issueId);
  if (!warn && !strays.length && !proposals.length) return null;
  const these = issueId ? 'this issue' : 'these issues';
  return (
    // Not just "GitHub": an issue's side panel has a GitHub section too, and two landmarks need two names.
    <section
      aria-label="GitHub notices"
      className="space-y-2 bg-raised px-6 py-2 text-sm text-muted-foreground max-md:px-4"
    >
      {warn && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <GitMerge className="size-4 shrink-0 text-faint-foreground" aria-hidden />
          <p className="min-w-0 flex-[1_1_16rem]">
            {quiet
              ? `Merges won't move ${these} yet: the desktop app does not get pull request updates from GitHub. Set the status after a merge.`
              : data.repos.length
                ? `Merges won't move ${these}: moving issues is off for every repository connected to ${projectName}.`
                : `Merges won't move ${these}. ${data.canManage ? 'Connect a repository.' : 'An owner or admin can connect a repository.'}`}
          </p>
          {quiet && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                dismissQuiet(projectId);
                setDismissedNow((ids) => [...ids, projectId]);
              }}
            >
              Dismiss
            </Button>
          )}
          {data.canManage && !quiet && (
            <div className="flex flex-wrap gap-2">
              <Button size="xs" variant="secondary" aria-haspopup="dialog" onClick={() => setManaging(true)}>
                {data.repos.length ? 'GitHub settings' : 'Connect'}
              </Button>
              {!data.repos.length && <NotCode projectId={projectId} />}
            </div>
          )}
        </div>
      )}
      {strays.length > 0 && (
        <ul aria-label="Repositories not connected" className="space-y-2">
          {strays.map((s) => (
            <Stray key={s._id} stray={s} projectId={projectId} projectName={projectName} />
          ))}
        </ul>
      )}
      {proposals.length > 0 && found && <Proposals rows={proposals} canAccept={found.canAccept} all={!issueId} />}
      <GitHubDialog projectId={projectId} projectName={projectName} open={managing} onOpenChange={setManaging} />
    </section>
  );
}

/** Per viewer and per project: whether the desktop's "merges won't move these issues yet" notice was put away. */
const quietKey = (projectId: string) => `atlas.github.quietNoticeDismissed.${projectId}`;

function quietDismissed(projectId: string): boolean {
  try {
    return localStorage.getItem(quietKey(projectId)) === '1';
  } catch {
    return false;
  }
}

function dismissQuiet(projectId: string) {
  try {
    localStorage.setItem(quietKey(projectId), '1');
  } catch {
    // Without storage the notice stays away until the page reloads.
  }
}

function NotCode({ projectId }: { projectId: Id<'projects'> }) {
  const set = useMutation(api.github.setNoRepository);
  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={() =>
        void set({ projectId, noRepository: true })
          .then(() => toast.success('This project will not ask for a repository again'))
          .catch((e) => toast.error(errorText(e)))
      }
    >
      Not a code project
    </Button>
  );
}

type StrayRow = NonNullable<FunctionReturnType<typeof api.github.forProject>>['strays'][number];

function Stray({ stray, projectId, projectName }: { stray: StrayRow; projectId: Id<'projects'>; projectName: string }) {
  const link = useAction(api.github.linkRepo);
  const dismiss = useMutation(api.github.dismissStray);
  const [busy, setBusy] = useState(false);
  const run = async (p: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await p();
      toast.success(done);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <GitMerge className="size-4 shrink-0 text-faint-foreground" aria-hidden />
      <p className="min-w-0 flex-[1_1_16rem]">
        <a href={stray.url} target="_blank" rel="noreferrer" className="font-medium text-foreground hover:underline">
          PR #{stray.number}
        </a>{' '}
        in {stray.repo} mentions {stray.key}, but this repository isn't connected to {projectName}.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="secondary"
          disabled={busy}
          onClick={() =>
            void run(
              () => link({ projectId, installationId: stray.installationId, repoId: stray.repoId }),
              `Connected ${stray.repo}`,
            )
          }
        >
          {busy ? 'Connecting…' : 'Connect'}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          aria-label={`Dismiss ${stray.repo}`}
          onClick={() => void run(() => dismiss({ id: stray._id }), `${stray.repo} won't be suggested again`)}
        >
          Dismiss
        </Button>
      </div>
    </li>
  );
}

type Proposal = NonNullable<FunctionReturnType<typeof api.github.proposals>>['rows'][number];

function Proposals({ rows, canAccept, all }: { rows: Proposal[]; canAccept: boolean; all: boolean }) {
  const accept = useMutation(api.github.acceptProposals);
  const dismiss = useMutation(api.github.dismissProposals);
  const [busy, setBusy] = useState(false);
  const run = async (p: Promise<number>, what: (n: number) => string) => {
    setBusy(true);
    try {
      toast.success(what(await p));
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const moved = (n: number) => `${n} issue${n === 1 ? '' : 's'} moved`;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <GitMerge className="size-4 shrink-0 text-faint-foreground" aria-hidden />
        <p className="min-w-0 flex-[1_1_16rem]">
          {rows.length === 1 ? 'A pull request' : `${rows.length} pull requests`} merged before the repository was
          connected.{' '}
          {canAccept
            ? 'Accept to move the issue as the merge would have.'
            : 'Someone who can edit issues can accept them.'}
        </p>
        {canAccept && all && rows.length > 1 && (
          <Button
            size="xs"
            variant="secondary"
            disabled={busy}
            onClick={() => void run(accept({ ids: rows.map((r) => r._id) }), moved)}
          >
            Accept all
          </Button>
        )}
      </div>
      <ul aria-label="Merged before connecting" className="-mx-2">
        {rows.map((r) => (
          <li key={r._id} className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1 hover:bg-fill-hover">
            <div className="min-w-0 flex-[1_1_14rem]">
              <p className="truncate text-foreground">
                <span className="font-mono text-xs text-subtle-foreground">{r.key}</span> {r.issueTitle}
              </p>
              <p className="truncate text-xs text-subtle-foreground">
                <a href={r.url} target="_blank" rel="noreferrer" className="hover:underline">
                  {r.repo}#{r.number}
                </a>{' '}
                merged {format(r.mergedAt, 'd MMM')}: {STATUS[r.status].label} to {STATUS[r.to].label}
              </p>
            </div>
            {canAccept && (
              <div className="flex gap-2">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={busy}
                  aria-label={`Accept ${r.repo}#${r.number} for ${r.key}`}
                  onClick={() => void run(accept({ ids: [r._id] }), moved)}
                >
                  Accept
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Dismiss ${r.repo}#${r.number} for ${r.key}`}
                  onClick={() => void run(dismiss({ ids: [r._id] }), () => 'Dismissed')}
                >
                  Dismiss
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
