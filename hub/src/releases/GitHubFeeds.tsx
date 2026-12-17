import { past } from '@/lib/dates';
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { OptionSelect } from '@/components/OptionSelect';
import { toastError } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { feedSummary, productLabel, type WhatChanged } from './model';

type Mode = 'off' | 'pulls' | 'pushes';

/** GitHub's names are case-insensitive, and a product lists its repositories separated by commas, spaces or lines. */
const listed = (repository: string | undefined, fullName: string) =>
  (repository ?? '').split(/[\s,]+/).some((r) => r.toLowerCase() === fullName.toLowerCase());

/**
 * What each of the project's GitHub repositories sends to the product's log through the KRNL OS GitHub App (KOB-44),
 * in a dialog the Releases page's "⋯" opens. No webhook or secret to keep: GitHub already tells KRNL OS, which hands
 * it on. Merged pull requests or pushes land as private changes until they are in a release.
 */
export function GitHubFeeds({
  wc,
  projectId,
  changelog,
  open,
  onOpenChange,
}: {
  wc: WhatChanged;
  projectId: Id<'projects'>;
  changelog: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const target = wc.current;
  const feeds = useQuery(api.releaseFeeds.list, target && open ? { projectId, productId: target.productId } : 'skip');
  const setFeed = useMutation(api.releaseFeeds.set);
  const retry = useMutation(api.releaseFeeds.retry);
  const [saving, setSaving] = useState<string | null>(null);
  const log = target && wc.linkedProducts.length > 1 ? `${productLabel(target)}’s log` : 'the log';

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
      toastError(e);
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
      toastError(e);
    } finally {
      setSaving(null);
    }
  }

  const authorityDevice =
    feeds && 'authorityDevice' in feeds && typeof feeds.authorityDevice === 'string' ? feeds.authorityDevice : undefined;
  const retryHere = !feeds || !('canRetryHere' in feeds) || feeds.canRetryHere !== false;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>From GitHub</DialogTitle>
          <DialogDescription>
            {feeds ? feedSummary(feeds.repos, log) : 'Merged pull requests or pushes, as private changes in the log.'}
          </DialogDescription>
        </DialogHeader>
        {!feeds ? (
          <div className="space-y-2" aria-hidden>
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : !feeds.repos.length ? (
          <p className="text-sm text-muted-foreground">
            <Link className="text-foreground underline underline-offset-2" to={`${changelog}?github=manage`}>
              Connect GitHub
            </Link>
            , then choose what each repository sends.
          </p>
        ) : (
          <ul aria-label="Repositories" className="-mx-1">
            {feeds.repos.map((r) => {
              const unlisted = r.mode !== 'off' && !listed(wc.product?.repository, r.fullName);
              return (
                <li key={r.githubRepoId} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-1 py-2">
                  <div className="min-w-48 flex-1">
                    <p className="truncate font-mono text-sm">{r.fullName}</p>
                    {r.last ? (
                      <p className={cn('text-xs', r.last.ok ? 'text-subtle-foreground' : 'text-danger-fg')}>
                        {r.last.ok ? 'Last sent' : 'Not sent'} {past(r.last.at)}: {r.last.message}
                      </p>
                    ) : r.mode !== 'off' && !r.waiting && !r.stopped ? (
                      <p className="text-xs text-subtle-foreground">
                        The next {r.mode === 'pulls' ? 'merge' : `push to ${r.defaultBranch}`} goes to {log}.
                      </p>
                    ) : null}
                    {r.waiting > 0 && (
                      <p className="text-xs text-subtle-foreground">
                        {r.waiting === 1 ? 'One change' : `${r.waiting} changes`} on the way.
                      </p>
                    )}
                    {!retryHere && authorityDevice && r.mode !== 'off' && (
                      <p className="text-xs text-subtle-foreground">Retry on {authorityDevice}.</p>
                    )}
                    {r.stopped > 0 && retryHere && (
                      <p className="flex flex-wrap items-center gap-x-2 text-xs">
                        <span className="text-danger-fg">
                          {r.stopped === 1 ? 'One change wasn’t sent.' : `${r.stopped} changes weren’t sent.`}
                        </span>
                        {feeds.canManage && (
                          <Button
                            variant="ghost"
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
                        {target ? productLabel(target) : 'The product'} doesn’t list this repository, so it refuses
                        what it sends. Add it to the product’s repositories.
                      </p>
                    )}
                  </div>
                  <OptionSelect
                    aria-label={`What ${r.fullName} sends`}
                    className="w-full sm:w-52"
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
        {feeds && !feeds.canManage && (
          <p className="text-xs text-subtle-foreground">An owner or admin chooses what each repository sends.</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
