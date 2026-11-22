import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { GitBranch } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { OptionSelect } from '@/components/OptionSelect';
import { cn } from '@/lib/utils';
import { ago, productLabel, type WhatChanged } from './model';

type Mode = 'off' | 'pulls' | 'pushes';

/** GitHub's names are case-insensitive, and a product lists its repositories separated by commas, spaces or lines. */
const listed = (repository: string | undefined, fullName: string) =>
  (repository ?? '').split(/[\s,]+/).some((r) => r.toLowerCase() === fullName.toLowerCase());

/**
 * What each of the project's GitHub repositories sends to the product's log through the KRNL OS GitHub App (KOB-44).
 * No webhook or secret to keep: GitHub already tells KRNL OS, which hands it on.
 */
export function GitHubFeeds({
  wc,
  projectId,
  changelog,
}: {
  wc: WhatChanged;
  projectId: Id<'projects'>;
  changelog: string;
}) {
  const target = wc.current;
  const feeds = useQuery(api.releaseFeeds.list, target ? { projectId, productId: target.productId } : 'skip');
  const setFeed = useMutation(api.releaseFeeds.set);
  const retry = useMutation(api.releaseFeeds.retry);
  const [saving, setSaving] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  if (!target || !feeds || (!feeds.repos.length && !feeds.canManage)) return null;
  const authorityDevice =
    'authorityDevice' in feeds && typeof feeds.authorityDevice === 'string' ? feeds.authorityDevice : undefined;
  const retryHere = !('canRetryHere' in feeds) || feeds.canRetryHere !== false;
  const sending = feeds.repos.filter((r) => r.mode !== 'off');
  const log = wc.linkedProducts.length > 1 ? `${productLabel(target)}’s log` : 'the log';

  async function choose(githubRepoId: Id<'githubRepos'>, fullName: string, mode: Mode) {
    if (!target) return;
    setSaving(githubRepoId);
    try {
      await setFeed({ projectId, productId: target.productId, githubRepoId, mode });
      toast.success(
        mode === 'off'
          ? `${fullName} sends nothing now.`
          : `${fullName} sends ${mode === 'pulls' ? 'merged pull requests' : 'pushes'} to ${log}.`,
      );
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(null);
    }
  }

  async function sendAgain(githubRepoId: Id<'githubRepos'>, fullName: string) {
    if (!target) return;
    setSaving(githubRepoId);
    try {
      const n = await retry({ projectId, productId: target.productId, githubRepoId });
      toast.success(`${n === 1 ? 'One change' : `${n} changes`} from ${fullName} on the way again.`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(null);
    }
  }

  return (
    <Card render={<section />} className="p-3" aria-label="From GitHub">
      <div className="flex flex-wrap items-center gap-2 px-1">
        <GitBranch className="size-4 text-muted-foreground" aria-hidden />
        <h2 className="text-sm font-semibold">From GitHub</h2>
        <span className="min-w-0 flex-1 text-sm text-muted-foreground">
          {sending.length
            ? `${sending.length} of ${feeds.repos.length} ${feeds.repos.length === 1 ? 'repository sends' : 'repositories send'} to ${log}`
            : `Nothing sent to ${log} yet`}
        </span>
        <Button variant="ghost" size="xs" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Close' : feeds.canManage ? 'Choose' : 'Show'}
        </Button>
      </div>
      {open && (
        <div className="mt-2 space-y-2 px-1">
          <p className="text-sm text-muted-foreground">
            Merged pull requests or pushes to the default branch land in {log} as changes signed by GitHub, privately
            until they’re in a release. They never write or send a release on their own.
          </p>
          {!feeds.repos.length ? (
            <p className="text-sm">
              No repository is connected to this project.{' '}
              <Link className="font-medium underline underline-offset-2" to={`${changelog}?github=manage`}>
                Connect GitHub
              </Link>
              , then choose here what each repository sends.
            </p>
          ) : (
            <ul className="divide-y divide-border border-y border-border">
              {feeds.repos.map((r) => {
                const unlisted = r.mode !== 'off' && !listed(wc.product?.repository, r.fullName);
                return (
                  <li key={r.githubRepoId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <div className="min-w-48 flex-1">
                      <p className="truncate font-mono text-sm">{r.fullName}</p>
                      {r.last ? (
                        <p className={cn('text-xs', r.last.ok ? 'text-muted-foreground' : 'text-status-blocked-fg')}>
                          {r.last.ok ? 'Last sent' : 'Not sent'} {ago(r.last.at)}: {r.last.message}
                        </p>
                      ) : r.mode !== 'off' && !r.waiting && !r.stopped ? (
                        <p className="text-xs text-muted-foreground">
                          Nothing sent yet. The next {r.mode === 'pulls' ? 'merge' : `push to ${r.defaultBranch}`} goes
                          to {log}.
                        </p>
                      ) : null}
                      {r.waiting > 0 && (
                        <p className="text-xs text-muted-foreground">
                          {r.waiting === 1 ? 'One change' : `${r.waiting} changes`} on the way.
                        </p>
                      )}
                      {!retryHere && authorityDevice && r.mode !== 'off' && (
                        <p className="text-xs text-muted-foreground">Retry on {authorityDevice}.</p>
                      )}
                      {r.stopped > 0 && retryHere && (
                        <p className="flex flex-wrap items-center gap-x-2 text-xs">
                          <span className="text-status-blocked-fg">
                            {r.stopped === 1 ? 'One change wasn’t sent.' : `${r.stopped} changes weren’t sent.`}
                          </span>
                          {feeds.canManage && (
                            <Button
                              variant="outline"
                              size="xs"
                              aria-label={`Send again from ${r.fullName}`}
                              disabled={saving !== null}
                              onClick={() => void sendAgain(r.githubRepoId, r.fullName)}
                            >
                              {authorityDevice ? `Send again on ${authorityDevice}` : 'Send again'}
                            </Button>
                          )}
                        </p>
                      )}
                      {unlisted && (
                        <p className="text-xs text-warning-fg">
                          {productLabel(target)} doesn’t list this repository, so it refuses what it sends. In what
                          changed?, add it to the product’s repositories.
                        </p>
                      )}
                    </div>
                    <OptionSelect
                      aria-label={`What ${r.fullName} sends`}
                      className="w-full sm:w-56"
                      value={r.mode}
                      disabled={!feeds.canManage || saving !== null}
                      onChange={(mode) => void choose(r.githubRepoId, r.fullName, mode as Mode)}
                      options={[
                        { value: 'off', label: 'Nothing' },
                        { value: 'pulls', label: 'Merged pull requests' },
                        { value: 'pushes', label: `Pushes to ${r.defaultBranch}` },
                      ]}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          {!feeds.canManage && (
            <p className="text-xs text-muted-foreground">An owner or admin chooses what each repository sends.</p>
          )}
        </div>
      )}
    </Card>
  );
}
