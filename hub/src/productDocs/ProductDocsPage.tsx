import { useCallback, useEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { Link, useParams } from 'react-router';
import { format, formatDistanceToNowStrict } from 'date-fns';
import { toast } from 'sonner';
import {
  AlertTriangle,
  ArrowUpRight,
  FileCheck2,
  FolderGit2,
  KeyRound,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { webHref } from '@/releases/model';
import { EnableDocsDialog } from './EnableDocsDialog';
import { LinkTokenDialog } from './LinkTokenDialog';
import {
  dayOf,
  statusLabel,
  statusTone,
  tierLabel,
  today,
  type DueDoc,
  type Overview,
  type StaleRecord,
} from './model';

type Linked = { name: string; appUrl: string };

/** A project's product docs (the legal, support and changelog pages in its repository), kept true by the linked
 *  what's true? product. This page reads it; approving a fix or answering a legal question is done in what's true?. */
export function ProductDocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const pid = entry.project._id;
  const allowed = entry.perms.docs !== 'none';
  const status = useQuery(api.whatsTrue.status, allowed ? { projectId: pid } : 'skip');
  const [dialog, setDialog] = useState<'enable' | 'token' | null>(null);
  // What the last unlink left to do, such as a token that could not be revoked. It stays until dismissed.
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <>
      <PageHeader trail={[homeCrumb(w, pid), { label: 'Product docs' }]} />
      {notice && (
        <div
          role="status"
          className="flex items-start gap-3 border-b border-border/70 bg-warning-bg px-4 py-2.5 text-sm text-warning-fg"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">{notice}</p>
          <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
            Dismiss
          </Button>
        </div>
      )}
      {!allowed ? (
        <Empty title="Product docs are not shared with you">
          You need access to knowledge in this project to see them.
        </Empty>
      ) : status === undefined ? (
        <p className="p-6 text-base text-muted-foreground" role="status">
          Loading…
        </p>
      ) : status.product ? (
        <LinkedDocs
          key={status.product.appUrl}
          projectId={pid}
          linked={status.product}
          canManage={status.canManage}
          unlinked={setNotice}
        />
      ) : (
        <NotLinked
          projectId={pid}
          canManage={status.canManage}
          available={status.available}
          provisioning={status.provisioning}
          openEnable={() => setDialog('enable')}
          openToken={() => setDialog('token')}
        />
      )}
      {dialog === 'enable' && status?.provisioning && (
        <EnableDocsDialog
          projectId={pid}
          projectName={entry.project.name}
          origin={status.provisioning}
          done={() => setDialog(null)}
        />
      )}
      {dialog === 'token' && <LinkTokenDialog projectId={pid} done={() => setDialog(null)} />}
    </>
  );
}

function NotLinked({
  projectId,
  canManage,
  available,
  provisioning,
  openEnable,
  openToken,
}: {
  projectId: Id<'projects'>;
  canManage: boolean;
  available: boolean;
  provisioning: string | null;
  openEnable: () => void;
  openToken: () => void;
}) {
  const people = useQuery(api.members.ofProject, canManage || !available ? 'skip' : { projectId });
  const managers = (people ?? [])
    .filter((p) => p.kind === 'human' && (p.role === 'owner' || p.role === 'admin'))
    .map((p) => p.name);
  // Until this server can hold a what's true? token, nobody here can link docs, so nothing is offered.
  if (!available)
    return (
      <Empty title="Keep your product docs true">
        what's true? finds docs that may no longer be true after a merge. It isn't set up on this KRNL OS yet.
      </Empty>
    );
  return (
    <Empty
      title="Keep your product docs true"
      action={
        canManage && (
          <div className="flex flex-wrap justify-center gap-2">
            {provisioning && (
              <Button aria-haspopup="dialog" onClick={openEnable}>
                <FileCheck2 aria-hidden /> Enable docs
              </Button>
            )}
            <Button variant={provisioning ? 'outline' : 'default'} aria-haspopup="dialog" onClick={openToken}>
              <KeyRound aria-hidden /> Link with a token
            </Button>
          </div>
        )
      }
    >
      what's true? finds docs that may no longer be true after a merge and opens{' '}
      <code className="font-mono text-xs">docs</code> issues here. People approve the fixes in what's true?.
      {!canManage && (
        <span className="mt-3 block">
          {managers.length
            ? `Only an owner or admin can link it: ${managers.slice(0, 3).join(', ')}${managers.length > 3 ? ` and ${managers.length - 3} more` : ''}.`
            : 'Only an owner or admin can link it.'}
        </span>
      )}
    </Empty>
  );
}

/** The overview, read from what's true? with the project's token when the page opens and each time it is looked at
 *  again. A later answer never puts an earlier one back. */
function useOverview(projectId: Id<'projects'>) {
  const read = useAction(api.whatsTrue.overview);
  const [state, setState] = useState<{ overview: Overview | null; error: string; reading: boolean }>({
    overview: null,
    error: '',
    reading: true,
  });
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    setState((was) => ({ ...was, reading: true }));
    try {
      const overview = await read({ projectId });
      if (mine === generation.current) setState({ overview, error: '', reading: false });
    } catch (e) {
      const error = e instanceof ConvexError ? errorText(e) : "Could not reach what's true?. Try again in a moment.";
      if (mine === generation.current) setState((was) => ({ overview: was.overview, error, reading: false }));
    }
  }, [read, projectId]);
  useEffect(() => {
    const latest = generation;
    const first = setTimeout(() => void load(), 0);
    const again = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', again);
    // Moving on invalidates any answer still in flight.
    return () => {
      clearTimeout(first);
      document.removeEventListener('visibilitychange', again);
      latest.current++;
    };
  }, [load]);
  return { ...state, reload: load };
}

function LinkedDocs({
  projectId,
  linked,
  canManage,
  unlinked,
}: {
  projectId: Id<'projects'>;
  linked: Linked;
  canManage: boolean;
  unlinked: (notice: string | null) => void;
}) {
  const { overview, error, reading, reload } = useOverview(projectId);
  const [confirming, setConfirming] = useState(false);
  const product = overview?.product;
  const appUrl = webHref(product?.appUrl ?? linked.appUrl);
  return (
    <div className="animate-rise mx-auto w-full max-w-4xl space-y-6 px-4 py-6 sm:px-6">
      <section aria-label="Linked product" className="rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg font-bold tracking-[-0.02em] break-words">
              {product?.name ?? linked.name}
            </h2>
            {product && (
              <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
                <FolderGit2 className="size-4 shrink-0" aria-hidden />
                {product.repo ? (
                  <span className="truncate font-mono text-xs">{product.repo}</span>
                ) : (
                  <span>No repository connected in what's true? yet</span>
                )}
              </p>
            )}
          </div>
          {appUrl && (
            // A link that looks like a button: it opens what's true?, so it reads as a link.
            <a
              href={appUrl}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              Review in what's true? <ArrowUpRight aria-hidden />
            </a>
          )}
        </div>
        {product && (
          <ul className="mt-3 space-y-1.5 text-sm">
            <Protection enforced={product.enforced} />
            <li className="pl-6 text-xs text-muted-foreground">
              {product.indexedAt
                ? `Docs last read from the repository ${formatDistanceToNowStrict(product.indexedAt, { addSuffix: true })}.`
                : 'Docs not read from the repository yet.'}
            </li>
          </ul>
        )}
        {product?.indexError && (
          <p role="alert" className="mt-3 rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger-fg">
            what's true? could not read the docs: {product.indexError}
          </p>
        )}
      </section>

      {error && overview && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg bg-warning-bg px-3 py-2 text-sm text-warning-fg"
        >
          <p className="min-w-0 flex-1">This may be out of date. {error}</p>
          <Button variant="ghost" size="sm" disabled={reading} onClick={() => void reload()}>
            <RotateCcw aria-hidden /> Try again
          </Button>
        </div>
      )}

      {overview ? (
        <>
          <Tiers tiers={overview.tiers} />
          <Stale records={overview.stale} />
          <Due docs={overview.due} />
        </>
      ) : error ? (
        <Empty
          title="what's true? did not answer"
          action={
            <Button variant="outline" disabled={reading} onClick={() => void reload()}>
              <RotateCcw aria-hidden /> Try again
            </Button>
          }
        >
          {error}
        </Empty>
      ) : (
        <p className="py-6 text-base text-muted-foreground" role="status">
          Loading docs from what's true?…
        </p>
      )}

      <footer className="space-y-4 border-t border-border/70 pt-4 text-sm text-muted-foreground">
        <p>Approving fixes and answering legal questions happen only in what's true?.</p>
        {canManage && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="min-w-0 flex-1 text-xs">Unlinking stops new docs issues here. Issues already opened stay.</p>
            <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setConfirming(true)}>
              Unlink docs
            </Button>
          </div>
        )}
      </footer>
      {confirming && (
        <UnlinkDialog
          projectId={projectId}
          name={product?.name ?? linked.name}
          done={(result) => {
            setConfirming(false);
            if (result) unlinked(result.notice);
          }}
        />
      )}
    </div>
  );
}

const PROTECTION = {
  on: {
    Icon: ShieldCheck,
    tone: 'text-status-done-fg',
    text: "Branch protection requires the what's true? check, so a merge waits until the docs agree.",
  },
  off: {
    Icon: ShieldAlert,
    tone: 'text-status-progress-fg',
    text: "Branch protection does not require the what's true? check yet. Merges can go in while a doc disagrees.",
  },
  unknown: {
    Icon: ShieldQuestion,
    tone: 'text-muted-foreground',
    text: "Not checked yet whether branch protection requires the what's true? check.",
  },
};

function Protection({ enforced }: { enforced: boolean | null }) {
  const { Icon, tone, text } = PROTECTION[enforced === true ? 'on' : enforced === false ? 'off' : 'unknown'];
  return (
    <li className="flex items-start gap-2">
      <Icon className={cn('mt-0.5 size-4 shrink-0', tone)} aria-hidden />
      <span>{text}</span>
    </li>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-2 flex items-baseline gap-2 text-sm font-semibold">
        {title}
        {count !== undefined && (
          <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
        )}
      </h2>
      {children}
    </section>
  );
}

const quiet = 'rounded-xl border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground';

function Tiers({ tiers }: { tiers: Overview['tiers'] }) {
  return (
    <Section title="Health by tier">
      {tiers.length ? (
        <ul className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {tiers.map((t) => (
            <li key={t.tier} className="rounded-xl border border-border bg-card px-3 py-2.5">
              <p className="text-xs font-medium text-muted-foreground">{tierLabel(t.tier)}</p>
              <p className="mt-1 font-display text-2xl leading-none font-bold tabular-nums">
                {t.published}
                <span className="ml-1.5 font-sans text-xs font-normal text-muted-foreground">published</span>
              </p>
              <p className="mt-2 flex flex-wrap gap-x-2 text-xs tabular-nums">
                <span className={t.stale ? 'font-medium text-status-progress-fg' : 'text-muted-foreground'}>
                  {t.stale} stale
                </span>
                <span className={t.overdue ? 'font-medium text-status-blocked-fg' : 'text-muted-foreground'}>
                  {t.overdue} overdue
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className={quiet}>
          No published docs yet. They show here once what's true? has read them from the repository.
        </p>
      )}
    </Section>
  );
}

/** A link to the KRNL OS issue a record opened: inside the app when it is this KRNL OS, a plain link otherwise. */
function IssueLink({ issue }: { issue: { key: string; url: string } }) {
  const href = webHref(issue.url);
  if (!href) return <span className="font-mono">{issue.key}</span>;
  const url = new URL(href);
  return url.origin === window.location.origin ? (
    <Link to={`${url.pathname}${url.search}`} className="font-mono font-medium text-foreground hover:underline">
      {issue.key}
    </Link>
  ) : (
    <a href={href} className="font-mono font-medium text-foreground hover:underline">
      {issue.key}
    </a>
  );
}

function Stale({ records }: { records: StaleRecord[] }) {
  return (
    <Section title="May no longer be true" count={records.length}>
      {records.length ? (
        <ol className="overflow-hidden rounded-xl border border-border bg-card">
          {records.map((r) => (
            <li key={r.id} className="border-b border-border/60 px-4 py-3 last:border-b-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <p className="min-w-0 flex-1 basis-48 font-semibold break-words">{r.docTitle}</p>
                <Badge variant="outline">{tierLabel(r.tier)}</Badge>
                <Badge tone={statusTone(r.status)}>{statusLabel(r.status)}</Badge>
              </div>
              {r.reasons.length > 0 && (
                <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-sm text-muted-foreground marker:text-ink-300">
                  {r.reasons.map((reason, i) => (
                    <li key={i} className="break-words">
                      {reason}
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <time dateTime={new Date(r.openedAt).toISOString()} title={format(r.openedAt, 'PPpp')}>
                  Opened {formatDistanceToNowStrict(r.openedAt, { addSuffix: true })}
                </time>
                {r.issue && (
                  <span>
                    Issue <IssueLink issue={r.issue} />
                  </span>
                )}
                {webHref(r.url) && (
                  <a
                    href={webHref(r.url)}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Review ${r.docTitle} in what's true?`}
                    className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline"
                  >
                    Review in what's true? <ArrowUpRight className="size-3" aria-hidden />
                  </a>
                )}
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className={quiet}>
          No doc is stale. When a merge may make one untrue, it shows here and a docs issue opens.
        </p>
      )}
    </Section>
  );
}

function Due({ docs }: { docs: DueDoc[] }) {
  const now = today();
  return (
    <Section title="Due for review in the next 30 days" count={docs.length}>
      {docs.length ? (
        <ul className="overflow-hidden rounded-xl border border-border bg-card">
          {docs.map((d) => {
            const late = d.due < now;
            return (
              <li
                key={d.docId}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 px-4 py-2.5 last:border-b-0"
              >
                <span className="min-w-0 flex-1 basis-48">
                  {webHref(d.url) ? (
                    <a
                      href={webHref(d.url)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex max-w-full items-center gap-1 font-medium hover:underline"
                    >
                      <span className="truncate">{d.title}</span>
                      <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="sr-only"> (review in what's true?)</span>
                    </a>
                  ) : (
                    <span className="font-medium">{d.title}</span>
                  )}
                </span>
                <Badge variant="outline">{tierLabel(d.tier)}</Badge>
                <time
                  dateTime={d.due}
                  className={cn(
                    'text-xs whitespace-nowrap tabular-nums sm:min-w-32 sm:text-right',
                    late ? 'font-medium text-status-blocked-fg' : 'text-muted-foreground',
                  )}
                >
                  {late ? 'Overdue since ' : 'Due '}
                  {format(dayOf(d.due), 'd MMM yyyy')}
                </time>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className={quiet}>Nothing is due for review in the next 30 days.</p>
      )}
    </Section>
  );
}

function UnlinkDialog({
  projectId,
  name,
  done,
}: {
  projectId: Id<'projects'>;
  name: string;
  done: (result: { notice: string | null } | null) => void;
}) {
  const unlink = useAction(api.whatsTrue.unlink);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const result = await unlink({ projectId });
      if (result.revoked) toast.success('Docs are unlinked, and the token is revoked.');
      done({ notice: result.notice });
    } catch (e) {
      setError(e instanceof ConvexError ? errorText(e) : 'Could not unlink docs. Try again in a moment.');
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && done(null)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Unlink {name}?</DialogTitle>
          <DialogDescription>
            what's true? stops opening docs issues in this project, and KRNL OS revokes the project's token where it
            can. Issues already opened stay.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => done(null)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Unlinking…' : 'Unlink docs'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
