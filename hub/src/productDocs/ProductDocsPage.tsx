import { useCallback, useEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { useNavigate, useParams } from 'react-router';
import { format, formatDistanceToNowStrict } from 'date-fns';
import { toast } from 'sonner';
import { AlertTriangle, ArrowUpRight, FileCheck2, Link2Off, RotateCcw, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Empty } from '@/components/ui/empty';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Toolbar } from '@/components/ui/toolbar';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { Hint } from '@/components/Hint';
import { StatusGlyph } from '@/components/StatusGlyph';
import { useIsMobile } from '@/hooks/use-mobile';
import { PageBody, PageHeader, PageSection, type Crumb } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useLocality } from '@/shell/locality';
import { RouteNotFound } from '@/shell/NotFound';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { webHref } from '@/releases/model';
import { EnableDocsDialog } from './EnableDocsDialog';
import { LinkTokenDialog } from './LinkTokenDialog';
import { dayOf, managersLine, protection, statusGlyph, statusLabel, tierLabel, today, type DueDoc, type Overview, type StaleRecord } from './model';

type Linked = { name: string; appUrl: string };

/**
 * A project's product docs (spec 7, Product docs): the legal, support and changelog pages in its repository, kept true
 * by the linked docs service. This page reads it; approving a fix or answering a legal question happens in the docs
 * service. Before a product is linked the page is one line and "Set up product docs". The local app has no docs
 * service and offers no link here, so an old address leads to not found rather than to set-up it cannot finish.
 */
export function ProductDocsPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const local = useLocality() === 'local';
  if (local)
    return <RouteNotFound parent={[homeCrumb(w, projectId)]} back={{ label: 'Go to the project', href: `/w/${w.workspace._id}/p/${projectId}` }} />;
  // One page per project: the route reuses this component from project to project, and an open set-up or unlink
  // dialog, or the warning an unlink left, belongs to the project it was made for.
  return <ProjectDocs key={projectId} />;
}

function ProjectDocs() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const pid = entry.project._id;
  const allowed = entry.perms.docs !== 'none';
  const status = useQuery(api.whatsTrue.status, allowed ? { projectId: pid } : 'skip');
  const [dialog, setDialog] = useState<'enable' | 'token' | 'unlink' | null>(null);
  // What the last unlink left to do, such as a token that could not be revoked. It stays until dismissed.
  const [notice, setNotice] = useState<string | null>(null);
  const late = useSkeletonDelay(allowed && status === undefined);
  const linked = status?.product ?? null;
  const trail = [homeCrumb(w, pid), { label: 'Product docs' }];

  return (
    <>
      {linked ? (
        <LinkedHeader trail={trail} projectId={pid} linked={linked} canManage={!!status?.canManage} unlink={() => setDialog('unlink')} />
      ) : (
        <PageHeader trail={trail} />
      )}
      {notice && (
        <div role="status" className="flex min-h-8 items-center gap-2 bg-raised px-6 py-1 text-sm text-muted-foreground max-md:px-4">
          <AlertTriangle className="size-4 shrink-0 text-warning-fg" aria-hidden />
          <p className="min-w-0 flex-1">{notice}</p>
          <Button variant="ghost" size="xs" onClick={() => setNotice(null)}>
            Dismiss
          </Button>
        </div>
      )}
      {!allowed ? (
        <Empty line="Product docs are not shared with you" />
      ) : status === undefined ? (
        <PageBody width="list">{late && <ListSkeleton density="two-line" rows={5} columns={['16px']} trailingColumns={['64px', '96px']} />}</PageBody>
      ) : linked ? (
        <LinkedDocs key={linked.appUrl} projectId={pid} linked={linked} />
      ) : (
        <NotLinked
          projectId={pid}
          canManage={status.canManage}
          available={status.available}
          setUp={() => setDialog(status.provisioning ? 'enable' : 'token')}
        />
      )}
      {dialog === 'enable' && status?.provisioning && (
        <EnableDocsDialog
          projectId={pid}
          projectName={entry.project.name}
          origin={status.provisioning}
          done={() => setDialog(null)}
          useToken={() => setDialog('token')}
        />
      )}
      {dialog === 'token' && <LinkTokenDialog projectId={pid} done={() => setDialog(null)} />}
      {dialog === 'unlink' && linked && (
        <UnlinkDialog
          projectId={pid}
          name={linked.name}
          done={(result) => {
            setDialog(null);
            if (result) setNotice(result.notice);
          }}
        />
      )}
    </>
  );
}

/** The header of a linked page: "Review" opens the product in the docs service, and the "⋯" holds Unlink. */
function LinkedHeader({
  trail,
  linked,
  canManage,
  unlink,
}: {
  trail: Crumb[];
  projectId: Id<'projects'>;
  linked: Linked;
  canManage: boolean;
  unlink: () => void;
}) {
  const mobile = useIsMobile();
  const appUrl = webHref(linked.appUrl);
  const more: MenuItemSpec[] = canManage ? [{ id: 'unlink', label: 'Unlink docs', icon: Link2Off, danger: true, onSelect: unlink }] : [];
  return (
    <PageHeader
      trail={trail}
      actions={
        <div className="flex items-center gap-1">
          {appUrl && (
            <Hint label="Review in the docs service">
              <Button
                variant="ghost"
                size={mobile ? 'icon-sm' : 'sm'}
                aria-label="Review docs"
                render={<a href={appUrl} target="_blank" rel="noreferrer" />}
              >
                <ArrowUpRight aria-hidden />
                {!mobile && 'Review'}
              </Button>
            </Hint>
          )}
          {more.length > 0 && <Toolbar more={more} />}
        </div>
      }
    />
  );
}

function NotLinked({
  projectId,
  canManage,
  available,
  setUp,
}: {
  projectId: Id<'projects'>;
  canManage: boolean;
  available: boolean;
  setUp: () => void;
}) {
  const people = useQuery(api.members.ofProject, canManage || !available ? 'skip' : { projectId });
  const managers = (people ?? [])
    .filter((p) => p.kind === 'human' && (p.role === 'owner' || p.role === 'admin'))
    .map((p) => p.name);
  // Until this server can hold a docs token, nobody here can link docs, so nothing is offered.
  if (!available || !canManage)
    return <Empty line="Product docs are not set up" hint={available ? managersLine(managers) : undefined} />;
  return <Empty line="Product docs are not set up" action={{ label: 'Set up product docs', icon: FileCheck2, onClick: setUp }} />;
}

/** The overview, read from the docs service with the project's token when the page opens and each time it is looked
 *  at again. A later answer never puts an earlier one back. */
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
      const error = e instanceof ConvexError ? errorText(e) : 'Could not reach the docs service just now. Try again in a moment.';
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

const SHIELD = { on: ShieldCheck, off: ShieldAlert, unknown: ShieldQuestion };

function LinkedDocs({ projectId, linked }: { projectId: Id<'projects'>; linked: Linked }) {
  const { overview, error, reading, reload } = useOverview(projectId);
  const late = useSkeletonDelay(!overview && !error);
  const product = overview?.product;
  if (!overview && error)
    return <Empty line="The docs service did not answer" hint={error} action={{ label: 'Try again', icon: RotateCcw, onClick: () => void reload() }} />;
  if (!overview)
    return <PageBody width="list">{late && <ListSkeleton density="two-line" rows={5} columns={['16px']} trailingColumns={['64px', '96px']} />}</PageBody>;
  const guard = protection(product?.enforced ?? null);
  const Shield = SHIELD[guard.key];
  const nothing = !overview.stale.length && !overview.due.length;
  return (
    <PageBody width="list">
      <section aria-label="Linked product" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-subtle-foreground">
        <h2 className="sr-only">{product?.name ?? linked.name}</h2>
        <span className="font-mono">{product?.repo || 'No repository yet'}</span>
        <Hint label={guard.text}>
          <span className="inline-flex items-center gap-1" tabIndex={0}>
            <Shield className={cn('size-3.5', guard.key === 'on' ? 'text-status-done-fg' : guard.key === 'off' ? 'text-warning-fg' : 'text-faint-foreground')} aria-hidden />
            {guard.word}
          </span>
        </Hint>
        <span>{product?.indexedAt ? `Read ${formatDistanceToNowStrict(product.indexedAt, { addSuffix: true })}` : 'Not read yet'}</span>
        {error && (
          <span role="status" className="inline-flex items-center gap-1">
            May be out of date
            <Button variant="ghost" size="xs" disabled={reading} onClick={() => void reload()}>
              <RotateCcw aria-hidden /> Try again
            </Button>
          </span>
        )}
      </section>
      {product?.indexError && (
        <p role="alert" className="mt-3 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">
          The docs could not be read: {product.indexError}
        </p>
      )}

      <Tiers tiers={overview.tiers} />
      <Stale records={overview.stale} />
      <Due docs={overview.due} />
      {nothing && <Empty line="Every doc is true and none is due" texture={false} />}
    </PageBody>
  );
}

/** Published, stale and overdue per tier, one compact row each. */
function Tiers({ tiers }: { tiers: Overview['tiers'] }) {
  return (
    <PageSection title="Health by tier" empty={!tiers.length} className="mt-8">
      <List aria-label="Health by tier" density="compact" trailingColumns={['88px', '64px', '80px']}>
        {tiers.map((t) => (
          <ListRow
            key={t.tier}
            // Tier rows have no menu; this keeps their numbers in line with the "⋯" rows below on a desktop.
            className="md:pr-11"
            title={tierLabel(t.tier)}
            trailing={[
              <span key="p" className="tabular-nums">{t.published} published</span>,
              <span key="s" className={cn('tabular-nums', t.stale > 0 && 'text-foreground')}>{t.stale} stale</span>,
              <span key="o" className={cn('tabular-nums', t.overdue > 0 && 'text-foreground')}>{t.overdue} overdue</span>,
            ]}
          />
        ))}
      </List>
    </PageSection>
  );
}

/** A link to the KRNL OS issue a record opened, for inside the app when it is this KRNL OS. */
function issuePath(issue: { url: string } | null | undefined) {
  const href = webHref(issue?.url);
  if (!href) return undefined;
  const url = new URL(href);
  return url.origin === window.location.origin ? `${url.pathname}${url.search}` : undefined;
}

export function StaleRow({ record: r }: { record: StaleRecord }) {
  const navigate = useNavigate();
  const review = webHref(r.url);
  const inside = issuePath(r.issue);
  const menu: MenuItemSpec[] = [
    ...(r.issue && (inside || webHref(r.issue.url))
      ? [{ id: 'issue', label: `Open ${r.issue.key}`, onSelect: () => (inside ? void navigate(inside) : void window.open(webHref(r.issue?.url), '_blank', 'noopener,noreferrer')) }]
      : []),
    ...(review ? [{ id: 'review', label: `Review ${r.docTitle}`, icon: ArrowUpRight, onSelect: () => void window.open(review, '_blank', 'noopener,noreferrer') }] : []),
  ];
  return (
    <ListRow
      title={r.docTitle}
      secondary={r.reasons.join(' · ') || statusLabel(r.status)}
      lead={[<StatusGlyph key="s" s={statusGlyph(r.status)} label={statusLabel(r.status)} />]}
      meta={r.issue?.key}
      trailing={[
        <span key="t">{tierLabel(r.tier)}</span>,
        <Hint key="o" label={format(r.openedAt, 'PPpp')}>
          <time dateTime={new Date(r.openedAt).toISOString()} className="whitespace-nowrap">
            {formatDistanceToNowStrict(r.openedAt, { addSuffix: true })}
          </time>
        </Hint>,
      ]}
      href={inside}
      onOpen={!inside && review ? () => void window.open(review, '_blank', 'noopener,noreferrer') : undefined}
      menu={menu.length ? menu : undefined}
      menuLabel={`Actions for ${r.docTitle}`}
    />
  );
}

function Stale({ records }: { records: StaleRecord[] }) {
  return (
    <PageSection title="May no longer be true" count={records.length} empty={!records.length}>
      <List aria-label="May no longer be true" density="two-line" columns={['16px']} trailingColumns={['64px', '96px']}>
        {records.map((r) => (
          <StaleRow key={r.id} record={r} />
        ))}
      </List>
    </PageSection>
  );
}

function Due({ docs }: { docs: DueDoc[] }) {
  const now = today();
  return (
    <PageSection title="Due for review" count={docs.length} empty={!docs.length}>
      <List aria-label="Due for review in the next 30 days" trailingColumns={['64px', '128px']}>
        {docs.map((d) => {
          const late = d.due < now;
          const href = webHref(d.url);
          return (
            <ListRow
              key={d.docId}
              title={d.title}
              trailing={[
                <span key="t">{tierLabel(d.tier)}</span>,
                <time key="d" dateTime={d.due} className={cn('whitespace-nowrap tabular-nums', late && 'text-foreground')}>
                  {late ? 'Overdue since ' : 'Due '}
                  {format(dayOf(d.due), 'd MMM')}
                </time>,
              ]}
              onOpen={href ? () => void window.open(href, '_blank', 'noopener,noreferrer') : undefined}
              menu={href ? [{ id: 'review', label: `Review ${d.title}`, icon: ArrowUpRight, onSelect: () => void window.open(href, '_blank', 'noopener,noreferrer') }] : undefined}
              menuLabel={`Actions for ${d.title}`}
            />
          );
        })}
      </List>
    </PageSection>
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
    <AlertDialog open onOpenChange={(open) => !open && !busy && done(null)}>
      <AlertDialogContent aria-busy={busy || undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>Unlink {name}?</AlertDialogTitle>
          <AlertDialogDescription>No new docs issues open here, and the token is revoked. Issues already opened stay.</AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} />
          <Button variant="danger" disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Unlinking' : 'Unlink docs'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
