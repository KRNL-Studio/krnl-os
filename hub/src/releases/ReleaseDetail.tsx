import { PageBar } from '@/components/PageBar';
import { past, shortAgo } from '@/lib/dates';
import { useEffect, useRef, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { CircleHelp, Clock, Eye, History, PenLine, Send, ShieldCheck, Trash2, Undo2 } from 'lucide-react';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { List, ListRow } from '@/components/ui/list-row';
import { PageSkeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/ui/segmented';
import { Textarea } from '@/components/ui/textarea';
import { Toolbar } from '@/components/ui/toolbar';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { DateField } from '@/components/DateField';
import { Hint } from '@/components/Hint';
import { TitleField } from '@/components/TitleField';
import { OptionSelect } from '@/components/OptionSelect';
import { PageBody, PageHeading } from '@/shell/PageBody';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useLocality } from '@/shell/locality';
import { useWorkspace } from '@/shell/workspace';
import { Markdown } from '@/chat/Markdown';
import { useIsMobile } from '@/hooks/use-mobile';
import { confirmAction } from '@/lib/confirm';
import { cn } from '@/lib/utils';
import { AuthorMark, DestinationLogo } from './logos';
import { keepRelease, keptRelease } from './releaseDraft';
import { NotInLocalApp } from './ReleasesPage';
import { DELIVERY_LABEL, KIND_LABEL, KINDS, authorOf, draftFrom, productLabel, releaseState, shortDate, useWhatChanged, webHref, type Kind, type Release, type WhatChanged } from './model';

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * One release (spec 7, Releases and changelog): write it, approve the exact revision, then send it. A record page:
 * the title is editable in the page. The bar holds the state, Save and
 * Approve, and a "⋯" with History and Create a correction. Properties, what is behind it, where it goes and its
 * receipts sit in the 280 px column, as on an issue.
 */
export function ReleaseDetail() {
  // The local app has no changelog service (P04): an old address to a release is not found there.
  const local = useLocality() === 'local';
  return local ? <NotInLocalApp /> : <Detail />;
}

function Detail() {
  const { projectId, releaseId } = useParams();
  const [params] = useSearchParams();
  const [discards, setDiscards] = useState(0);
  const w = useWorkspace();
  const wc = useWhatChanged(projectId as Id<'projects'>, `/w/${w.workspace._id}/p/${projectId}/releases`);
  const release = releaseId === 'new' ? null : wc.snapshot?.releases.find((r) => r.id === releaseId);
  const board = wc.href('', { tab: 'releases' });
  // With several products the way back names the one this release belongs to.
  const releases = wc.linkedProducts.length > 1 && wc.current ? `${productLabel(wc.current)} releases` : 'Releases';
  const up = { label: releases, to: board };
  const loading = wc.status === undefined || (wc.status.linked && !wc.snapshot && !wc.loadError);
  const late = useSkeletonDelay(loading);
  if (loading)
    return (
      <>
        <PageBar up={up} />
        {late && <PageSkeleton kind="record" />}
      </>
    );
  if (!wc.status?.linked)
    return (
      <>
        <PageBar up={up} />
        <PageHeading title="New release" />
        <Empty page line="Link a product in Releases before you draft release notes." action={{ label: 'Back to releases', href: wc.href() }} />
      </>
    );
  if (!wc.snapshot)
    return (
      <>
        <PageBar up={up} />
        <Empty line="The changelog service did not answer" hint={wc.loadError} />
      </>
    );
  if (releaseId !== 'new' && !release)
    return (
      <>
        <PageBar up={up} />
        <PageHeading title="Not found" />
        <Empty page line="This release does not exist or was removed" action={{ label: 'Back to releases', href: board }} />
      </>
    );
  // Two drafts from different changes are two drafts.
  const kept = `release.${w.me._id}.${wc.current?.productId}.${release?.id ?? `new.${params.get('entries') ?? ''}`}`;
  return <Editor key={`${kept}.${discards}`} wc={wc} release={release ?? null} up={up} kept={kept} onDiscarded={() => setDiscards((n) => n + 1)} />;
}

/** One property row of the side column (spec 7, Issue detail): a 12 text-3 label in 88 px, the value on the right. */
function Property({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center gap-2">
      <dt className="flex w-22 shrink-0 items-center gap-1 text-xs text-subtle-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-1 items-center text-sm">{children}</dd>
    </div>
  );
}

/** A group of the side column: a type-label heading, an optional ghost action, then its rows. */
function Side({ title, action, children, label }: { title: ReactNode; action?: ReactNode; children: ReactNode; label: string }) {
  return (
    <section aria-label={label} className="mt-6">
      <div className="mb-1 flex h-7 items-center gap-2">
        <h2 className="type-label flex items-center gap-1">{title}</h2>
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
    </section>
  );
}

function Editor({ wc, release, up, kept, onDiscarded }: {
  wc: WhatChanged;
  release: Release | null;
  up: { label: string; to: string };
  /** Where this tab keeps what is written here and not saved. */
  kept: string;
  onDiscarded: () => void;
}) {
  const { snapshot, status, run, busy, product } = wc;
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [params] = useSearchParams();
  const canEdit = status?.role !== 'viewer';
  const canPublish = status?.role === 'publisher';
  const preset = useMemo(() => (params.get('entries') || '').split(',').filter((id) => snapshot?.entries.some((e) => e.id === id)), [params, snapshot]);
  // A new draft from chosen changes starts as a list of them, ready to rewrite for readers.
  const [first] = useState(() => draftFrom((snapshot?.entries ?? []).filter((e) => preset.includes(e.id))));
  const [draft] = useState(() => (canEdit && release?.state !== 'published' ? keptRelease(kept) : null));
  const from = draft ?? release;
  const heading = useRef<HTMLHeadingElement>(null);
  const [title, setTitle] = useState(from?.title ?? '');
  const [summary, setSummary] = useState(from?.summary ?? '');
  const [body, setBody] = useState(from?.body ?? first.body);
  const [version, setVersion] = useState(from?.version ?? '');
  const [kind, setKind] = useState<Kind>(from?.kind ?? (preset.length ? first.kind : 'improvement'));
  const [audience, setAudience] = useState(from?.audience ?? 'public');
  const [entryIds, setEntryIds] = useState<string[]>(from?.entryIds ?? preset);
  const [dirty, setDirty] = useState(!!draft || (!release && preset.length > 0));
  const [targets, setTargets] = useState<string[]>([]);
  const [when, setWhen] = useState('');
  const [picking, setPicking] = useState(false);
  const [history, setHistory] = useState<{ id?: string; createdAt?: number; release?: Release }[] | null>(null);
  const [view, setView] = useState<'write' | 'preview'>('write');
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setDirty(true);
  };

  useEffect(() => {
    if (dirty) keepRelease(kept, { title, summary, body, version, kind, audience, entryIds });
  }, [kept, dirty, title, summary, body, version, kind, audience, entryIds]);

  const published = release?.state === 'published';
  const approved = !!release && release.approvedRevision === release.revision && !dirty;
  const stale = !!release && release.approvedRevision !== null && (release.approvedRevision !== release.revision || dirty);
  const locked = !canEdit || published;
  const reading = locked || view === 'preview';
  const entries = snapshot?.entries ?? [];
  const behind = entries.filter((e) => entryIds.includes(e.id));
  const destinations = snapshot?.destinations ?? [];
  const receipts = release ? (snapshot?.deliveries ?? []).filter((d) => d.releaseId === release.id).sort((a, b) => b.updatedAt - a.updatedAt) : [];
  // Destinations this exact revision already went to (or is going to). Sending again skips them.
  const sentTo = new Map(receipts.filter((d) => d.revision === release?.revision).map((d) => [d.destinationId, d]));

  const attempt = async <T,>(name: string, args: Record<string, unknown>, done: string) => {
    try {
      const result = await run<T>(name, args);
      toast.success(done);
      return result;
    } catch (e) {
      toast.error((e as Error).message);
      return undefined;
    }
  };
  async function save() {
    const data = { title, summary, body, version, kind, audience, entryIds, heroUrl: release?.heroUrl ?? '', variants: release?.variants ?? {} };
    const result = await attempt<Release | { release: Release }>(release ? 'release.update' : 'release.create', release ? { id: release.id, ...data } : data, release ? 'Saved as a new revision. It needs approving again.' : 'Draft saved.');
    if (!result) return;
    keepRelease(kept, null);
    setDirty(false);
    const saved = 'release' in result ? result.release : result;
    if (!release) void navigate(wc.href(`/${saved.id}`), { replace: true });
  }
  async function discard() {
    const yes = await confirmAction({
      title: 'Discard your changes?',
      description: release ? `The release goes back to revision ${release.revision}.` : 'This draft was never saved.',
      confirmLabel: 'Discard',
      destructive: true,
    });
    if (!yes) return;
    keepRelease(kept, null);
    onDiscarded();
  }
  async function approve() {
    if (!release) return;
    await attempt('release.approve', { id: release.id, revision: release.revision }, `Revision ${release.revision} approved.`);
  }
  async function send() {
    if (!release) return;
    if (when) await attempt('release.schedule', { id: release.id, revision: release.revision, destinationIds: targets, scheduledAt: new Date(when).getTime(), timezone: zone() }, 'Scheduled.');
    else await attempt('release.publish', { id: release.id, revision: release.revision, destinationIds: targets }, 'Sending now. Receipts appear in the side column.');
    setTargets([]);
  }
  async function loadHistory() {
    if (!release) return;
    try {
      setHistory(await wc.call('release.revisions', { id: release.id }));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  async function correct() {
    if (!release) return;
    const result = await attempt<Release>('release.correct', { id: release.id, title, summary, body, version, kind, audience, entryIds }, 'Correction drafted. Approve it to send the fix.');
    if (result) void navigate(wc.href(`/${result.id}`));
  }

  const more: MenuItemSpec[] = [
    ...(dirty ? [{ id: 'discard', label: 'Discard changes…', icon: Trash2, disabled: busy, onSelect: () => void discard() }] : []),
    ...(release ? [{ id: 'history', label: 'History', icon: History, onSelect: () => void loadHistory() }] : []),
    ...(published && canEdit ? [{ id: 'correct', label: 'Create a correction', icon: Undo2, disabled: busy, onSelect: () => void correct() }] : []),
  ];
  const canSave = !published && canEdit && (dirty || !release);
  const approveHint = dirty ? 'Save first, then approve that revision' : !canPublish ? 'Approving needs admin access to this project' : `Approve revision ${release?.revision ?? 1}`;

  const actions = (
    <div className="flex items-center gap-1">
      <span className="mr-2 flex items-center gap-1.5 text-xs whitespace-nowrap text-subtle-foreground max-sm:hidden">
        {dirty && <span className="size-1.5 rounded-full bg-current" aria-hidden />}
        {dirty ? 'Unsaved' : releaseState(release, approved)}
        {release && <span className="tabular-nums">· revision {release.revision}</span>}
      </span>
      {canSave && (
        <Button size="sm" variant="primary" disabled={busy || !title.trim()} onClick={() => void save()}>
          {release ? 'Save' : 'Save draft'}
        </Button>
      )}
      {release && !published && !approved && (
        <Hint label={approveHint}>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Approve revision ${release.revision}`}
            disabled={busy || !canPublish || dirty}
            onClick={() => void approve()}
          >
            <ShieldCheck aria-hidden />
            <span className="max-md:hidden">Approve</span>
          </Button>
        </Hint>
      )}
      {more.length > 0 && <Toolbar more={more} />}
    </div>
  );

  const properties = (
    <dl>
      <Property label="Version">
        <Input aria-label="Version" value={version} disabled={locked} onChange={(e) => edit(setVersion)(e.target.value)} placeholder="2.4" className="h-7 border-transparent bg-transparent px-2 font-mono hover:border-border-strong" />
      </Property>
      <Property label="Type">
        <OptionSelect aria-label="Type" className="w-full" value={kind} disabled={locked} onChange={(v) => edit(setKind)(v as Kind)} options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))} />
      </Property>
      <Property label="Readers">
        <OptionSelect aria-label="Who can read it" className="w-full" value={audience} disabled={locked} onChange={edit(setAudience)} options={[{ value: 'public', label: 'Everyone' }, { value: 'internal', label: 'Product members' }, ...(snapshot?.audiences ?? []).map((a) => ({ value: a.id, label: a.name }))]} />
      </Property>
    </dl>
  );

  return (
    <div className="flex min-h-(--shell-h) flex-col">
      <PageBar up={up} title={title || 'New release'} under={heading}>{actions}</PageBar>
      <div className="flex flex-1 max-lg:flex-col">
        <div className="min-w-0 flex-1">
          <PageBody width="read" className="max-lg:pb-6">
            {!published && stale && (
              <p className="mb-4 rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-fg">
                Changed after revision {release?.approvedRevision} was approved. {dirty ? 'Save, then approve the new revision.' : `Approve revision ${release?.revision} before sending.`}
              </p>
            )}
            <h1 ref={heading}>
              <label className="sr-only" htmlFor="release-title">Title</label>
              <TitleField
                id="release-title"
                value={title}
                readOnly={locked}
                maxLength={200}
                onChange={(e) => edit(setTitle)(e.target.value)}
                placeholder="Release title"
                className="w-full bg-transparent placeholder:text-faint-foreground"
              />
            </h1>
            {reading ? (
              summary && <p className="mt-1 text-sm text-muted-foreground">{summary}</p>
            ) : (
              <>
                <label className="sr-only" htmlFor="release-summary">Summary</label>
                <Textarea
                  id="release-summary"
                  value={summary}
                  maxLength={1000}
                  onChange={(e) => edit(setSummary)(e.target.value)}
                  placeholder="Add a summary for the feed and previews"
                  className="mt-1 min-h-6 resize-none rounded-none border-0 bg-transparent p-0 text-sm text-muted-foreground shadow-none dark:bg-transparent"
                />
              </>
            )}
            {mobile && <div className="mt-6">{properties}</div>}
            <div className="mt-6 flex h-7 items-center justify-between">
              <span className="type-label">{locked ? 'What readers see' : 'Release notes'}</span>
              {!locked && (
                <SegmentedControl
                  aria-label="Notes view"
                  value={view}
                  onValueChange={setView}
                  iconOnly
                  items={[
                    { value: 'write', label: 'Write', icon: PenLine },
                    { value: 'preview', label: 'Preview', icon: Eye },
                  ]}
                />
              )}
            </div>
            {reading ? (
              <div className="type-doc min-h-60 pt-3">{body.trim() ? <Markdown body={body} /> : <p className="text-muted-foreground">Nothing written yet</p>}</div>
            ) : (
              <>
                <label className="sr-only" htmlFor="release-body">Release notes</label>
                <Textarea
                  id="release-body"
                  value={body}
                  onChange={(e) => edit(setBody)(e.target.value)}
                  placeholder={'What changed for your users?\n\n## Headings, lists and **bold** work here'}
                  className="type-doc mt-2 min-h-80 resize-none rounded-none border-0 bg-transparent px-0 shadow-none dark:bg-transparent"
                />
              </>
            )}
          </PageBody>
        </div>

        <aside className="w-70 shrink-0 border-l border-border px-4 pt-4 pb-16 max-lg:w-full max-lg:border-t max-lg:border-l-0 max-lg:pt-2" aria-label="Properties">
          {!mobile && properties}

          <Side
            label="Behind this release"
            title={
              <>
                Behind this release
                <Hint label="Readers never see this list">
                  <Button variant="ghost" size="icon-xs" aria-label="Who sees this list" className="text-faint-foreground max-md:hidden">
                    <CircleHelp aria-hidden />
                  </Button>
                </Hint>
              </>
            }
            action={!locked && <Button size="xs" variant="ghost" onClick={() => setPicking(!picking)}>{picking ? 'Done' : 'Change'}</Button>}
          >
            {picking ? (
              <ul className="max-h-72 overflow-y-auto">
                {entries
                  .filter((e) => e.state !== 'released' || entryIds.includes(e.id))
                  .map((e) => (
                    <li key={e.id}>
                      <label className="flex h-8 items-center gap-2 rounded-md px-1 text-sm hover:bg-fill-hover">
                        <Checkbox
                          checked={entryIds.includes(e.id)}
                          onCheckedChange={(on) => {
                            setEntryIds(on ? [...entryIds, e.id] : entryIds.filter((x) => x !== e.id));
                            setDirty(true);
                          }}
                        />
                        <span className="min-w-0 flex-1 truncate">{e.title}</span>
                      </label>
                    </li>
                  ))}
              </ul>
            ) : behind.length ? (
              <List aria-label="Changes behind this release" density="compact" columns={['16px']}>
                {behind.map((e) => (
                  <ListRow key={e.id} lead={[<AuthorMark key="by" author={authorOf(e)} size="xs" />]} title={e.title} />
                ))}
              </List>
            ) : (
              <p className="text-xs text-subtle-foreground">No changes linked yet</p>
            )}
          </Side>

          {release && !published && (
            <Side label="Send it" title="Send it">
              {destinations.length ? (
                <ul>
                  {destinations.map((d) => {
                    const ready = d.enabled && d.configured;
                    const sent = sentTo.get(d.id);
                    return (
                      <li key={d.id}>
                        <label className={cn('flex min-h-8 items-center gap-2 rounded-md px-1 text-sm hover:bg-fill-hover', (!ready || !canPublish) && !sent && 'text-subtle-foreground')}>
                          <Checkbox checked={!!sent || targets.includes(d.id)} disabled={!!sent || !ready || !canPublish} onCheckedChange={(on) => setTargets(on ? [...targets, d.id] : targets.filter((x) => x !== d.id))} />
                          <DestinationLogo kind={d.kind} size="xs" />
                          <span className="min-w-0 flex-1 truncate">{d.name}</span>
                          <span className="shrink-0 text-xs text-subtle-foreground">{sent ? DELIVERY_LABEL[sent.state] : !ready ? (d.configured ? 'Paused' : 'Not set up') : ''}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-xs text-subtle-foreground">No destinations yet</p>
              )}
              <div className="mt-2 space-y-1">
                <DateField withTime value={when} onChange={setWhen} placeholder="Pick a time to schedule" aria-label="Schedule" />
                {when && <p className="text-xs text-subtle-foreground">In {zone()}.{product ? ` ${product.name} publishes in ${product.timezone}.` : ''}</p>}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button size="sm" variant={approved && canPublish && targets.length ? 'primary' : 'secondary'} disabled={!approved || !canPublish || busy || !targets.length} onClick={() => void send()}>
                  {when ? <Clock aria-hidden /> : <Send aria-hidden />} {when ? 'Schedule' : 'Send now'}
                </Button>
                {release.state === 'scheduled' && (
                  <Button size="sm" variant="ghost" disabled={!canPublish || busy} onClick={() => void attempt('release.unschedule', { id: release.id }, 'Back in drafts.')}>
                    Cancel schedule
                  </Button>
                )}
              </div>
              {!approved && <p className="mt-2 text-xs text-subtle-foreground">{canPublish ? 'Approve the current revision to send it' : 'Sending needs admin access to this project'}</p>}
            </Side>
          )}

          {receipts.length > 0 && (
            <Side label="Receipts" title="Receipts">
              <List aria-label="Receipts" density="compact" columns={['16px']} trailingColumns={['auto', '56px']}>
                {receipts.map((d) => {
                  const dest = destinations.find((t) => t.id === d.destinationId);
                  const href = webHref(d.remoteUrl);
                  return (
                    <ListRow
                      key={d.id}
                      lead={[<DestinationLogo key="to" kind={dest?.kind ?? 'webhook'} size="xs" />]}
                      title={dest?.name ?? 'Destination'}
                      trailing={[
                        href ? (
                          <a key="state" href={href} target="_blank" rel="noreferrer" className="relative z-1 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                            {DELIVERY_LABEL[d.state]}
                          </a>
                        ) : (
                          <span key="state" className="text-muted-foreground">{DELIVERY_LABEL[d.state]}</span>
                        ),
                        `r${d.revision} · ${shortAgo(d.updatedAt)}`,
                      ]}
                    />
                  );
                })}
              </List>
            </Side>
          )}

          {release && (
            <p className="mt-6 text-xs text-subtle-foreground">
              {published ? `Sent ${shortDate(release.publishedAt)}` : `Updated ${past(release.updatedAt)}`}
            </p>
          )}
        </aside>
      </div>

      <Dialog open={history !== null} onOpenChange={(o) => !o && setHistory(null)}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>History</DialogTitle>
          </DialogHeader>
          {history && history.length ? (
            <List aria-label="Revisions" density="compact" columns={['80px']} trailingColumns={['auto']}>
              {history.map((h, i) => (
                <ListRow
                  key={h.id ?? i}
                  lead={[<span key="revision" className="text-xs text-subtle-foreground tabular-nums">Revision {h.release?.revision ?? i + 1}</span>]}
                  title={h.release?.title || 'Untitled'}
                  trailing={[`${shortDate(h.createdAt ?? null)}${h.release?.approvedRevision === h.release?.revision ? ', approved' : ''}`]}
                />
              ))}
            </List>
          ) : (
            <p className="text-sm text-muted-foreground">This is the first revision</p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
