import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { ArrowLeft, Check, Clock, History, Lock, Send, ShieldCheck } from 'lucide-react';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Card } from '@/components/ui/card';
import { DateField } from '@/components/DateField';
import { OptionSelect } from '@/components/OptionSelect';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';
import { Markdown } from '@/chat/Markdown';
import { cn } from '@/lib/utils';
import { composing } from '@/lib/keys';
import { AuthorMark, DestinationLogo } from './logos';
import { KIND_LABEL, KINDS, ago, authorOf, draftFrom, productLabel, shortDate, useWhatChanged, webHref, type Delivery, type Kind, type Release, type WhatChanged } from './model';

const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const RECEIPT: Record<Delivery['state'], { label: string; tone: 'done' | 'blocked' | 'progress' | 'neutral' }> = {
  published: { label: 'Delivered', tone: 'done' }, failed: { label: 'Failed', tone: 'blocked' }, needs_check: { label: 'Needs checking', tone: 'progress' }, pending: { label: 'Waiting', tone: 'neutral' }, processing: { label: 'Sending', tone: 'neutral' },
};

/** One release: write it, approve the exact revision, then send it to the product's destinations. */
export function ReleaseDetail() {
  const { projectId, releaseId } = useParams();
  const w = useWorkspace();
  const wc = useWhatChanged(projectId as Id<'projects'>, `/w/${w.workspace._id}/p/${projectId}/releases`);
  const release = releaseId === 'new' ? null : wc.snapshot?.releases.find((r) => r.id === releaseId);
  const board = wc.href('', { tab: 'releases' });
  // With several products the trail names the one this release belongs to.
  const releases = wc.linkedProducts.length > 1 && wc.current ? `${productLabel(wc.current)} releases` : 'Releases';
  const trail = [homeCrumb(w, projectId), { label: releases, to: board }, { label: release?.title || (releaseId === 'new' ? 'New release' : 'Release') }];
  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader trail={trail} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {wc.status === undefined || (wc.status.linked && !wc.snapshot && !wc.loadError) ? (
          <p className="p-6 text-base text-muted-foreground" role="status">Loading…</p>
        ) : !wc.status.linked ? (
          <Empty title="No product linked" action={{ label: 'Back to releases', render: <Link to={wc.href()} /> }} />
        ) : !wc.snapshot ? (
          <Empty title="The linked product didn’t answer">{wc.loadError}</Empty>
        ) : releaseId !== 'new' && !release ? (
          <Empty title="That release isn’t here" action={{ label: 'Back to releases', render: <Link to={board} /> }}>It may have been removed, or it belongs to another product.</Empty>
        ) : (
          <Editor key={release?.id ?? 'new'} wc={wc} release={release ?? null} />
        )}
      </div>
    </div>
  );
}

function Editor({ wc, release }: { wc: WhatChanged; release: Release | null }) {
  const { snapshot, status, run, busy, product } = wc;
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const canEdit = status?.role !== 'viewer';
  const canPublish = status?.role === 'publisher';
  const preset = useMemo(() => (params.get('entries') || '').split(',').filter((id) => snapshot?.entries.some((e) => e.id === id)), [params, snapshot]);
  // A new draft from chosen changes starts as a list of them, ready to rewrite for readers.
  const [first] = useState(() => draftFrom((snapshot?.entries ?? []).filter((e) => preset.includes(e.id))));
  const [title, setTitle] = useState(release?.title ?? '');
  const [summary, setSummary] = useState(release?.summary ?? '');
  const [body, setBody] = useState(release?.body ?? first.body);
  const [version, setVersion] = useState(release?.version ?? '');
  const [kind, setKind] = useState<Kind>(release?.kind ?? (preset.length ? first.kind : 'improvement'));
  const [audience, setAudience] = useState(release?.audience ?? 'public');
  const [entryIds, setEntryIds] = useState<string[]>(release?.entryIds ?? preset);
  const [dirty, setDirty] = useState(!release && preset.length > 0);
  const [targets, setTargets] = useState<string[]>([]);
  const [when, setWhen] = useState('');
  const [picking, setPicking] = useState(false);
  const [history, setHistory] = useState<{ id?: string; createdAt?: number; release?: Release }[] | null>(null);
  const [stamp, setStamp] = useState(0);
  const [view, setView] = useState<'write' | 'preview'>('write');
  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); setDirty(true); };

  const published = release?.state === 'published';
  const sending = release?.state === 'publishing';
  const scheduled = release?.state === 'scheduled';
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
  const steps = [
    { label: release ? (dirty ? 'Save your edits' : `Saved as revision ${release.revision}`) : 'Save the draft', done: !!release && !dirty },
    { label: approved || published ? `Revision ${release?.approvedRevision} approved` : `Approve revision ${release?.revision ?? 1}`, done: approved || published },
    { label: targets.length ? `${targets.length} ${targets.length === 1 ? 'destination' : 'destinations'} chosen` : sentTo.size ? `Going to ${sentTo.size} ${sentTo.size === 1 ? 'destination' : 'destinations'}` : 'Choose where it goes', done: targets.length > 0 || sentTo.size > 0 || published },
    { label: published ? `Sent ${shortDate(release?.publishedAt ?? null)}` : sending ? 'On its way' : scheduled ? `Sends ${shortDate(release.scheduledAt)}` : 'Send it', done: published || scheduled || sending },
  ];
  const next = steps.findIndex((s) => !s.done);
  // The next step is this person's move only when they may take it: saving needs edit access, the rest admin.
  const mine = next === 0 ? canEdit : canPublish;

  const attempt = async <T,>(name: string, args: Record<string, unknown>, done: string) => {
    try { const result = await run<T>(name, args); toast.success(done); return result; } catch (e) { toast.error((e as Error).message); return undefined; }
  };
  async function save() {
    const data = { title, summary, body, version, kind, audience, entryIds, heroUrl: release?.heroUrl ?? '', variants: release?.variants ?? {} };
    const result = await attempt<Release | { release: Release }>(release ? 'release.update' : 'release.create', release ? { id: release.id, ...data } : data, release ? 'Saved as a new revision. It needs approving again.' : 'Draft saved.');
    if (!result) return;
    setDirty(false);
    const saved = 'release' in result ? result.release : result;
    if (!release) navigate(wc.href(`/${saved.id}`), { replace: true });
  }
  async function approve() {
    if (!release) return;
    if (await attempt('release.approve', { id: release.id, revision: release.revision }, `Revision ${release.revision} approved.`)) setStamp((n) => n + 1);
  }
  async function send() {
    if (!release) return;
    const schedule = when ? { scheduledAt: new Date(when).getTime(), timezone: zone() } : null;
    try {
      await run(schedule ? 'release.schedule' : 'release.publish', {
        id: release.id, revision: release.revision, destinationIds: targets, ...schedule,
      });
      setTargets([]);
      toast.success(schedule ? 'Scheduled.' : 'Sending now. Receipts appear below.');
    } catch (error) {
      toast.error((error as Error).message);
    }
  }
  async function loadHistory() {
    if (!release) return;
    try { setHistory(await wc.call('release.revisions', { id: release.id })); } catch (e) { toast.error((e as Error).message); }
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pb-8 sm:px-6">
      <div className="sticky top-0 z-10 -mx-4 mb-4 flex flex-wrap items-center gap-2 border-b border-transparent bg-background/90 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <Button variant="ghost" size="sm" className="max-sm:hidden" render={<Link to={wc.href('', { tab: 'releases' })} />}><ArrowLeft /> Releases</Button>
        {release ? <Badge tone={published ? 'done' : sending || scheduled ? 'info' : approved ? 'accent' : 'neutral'}>{published ? 'Sent' : sending ? 'Sending' : scheduled ? 'Scheduled' : approved ? 'Approved' : 'Draft'}</Badge> : <Badge>New draft</Badge>}
        {release && <span className="text-xs text-muted-foreground">Revision {release.revision}</span>}
        {dirty && <span className="inline-flex items-center gap-1.5 text-xs font-medium text-status-progress-fg"><span className="size-1.5 rounded-full bg-current" />Unsaved</span>}
        <span className="ml-auto flex gap-2">
          {!published && <Button size="sm" variant={dirty || !release ? 'default' : 'outline'} disabled={busy || !canEdit || !title.trim() || (!dirty && !!release)} onClick={() => void save()}>{release ? 'Save' : 'Save draft'}</Button>}
          {release && !published && <Button size="sm" variant={canPublish && !dirty && !approved ? 'default' : 'outline'} disabled={busy || !canPublish || dirty || approved} title={dirty ? 'Save first, then approve that revision.' : !canPublish ? 'Approving needs admin access to this project.' : undefined} onClick={() => void approve()}><ShieldCheck /> {approved ? 'Approved' : `Approve revision ${release.revision}`}</Button>}
        </span>
      </div>
      {!published && stale && <p className="mb-4 rounded-lg bg-status-progress-bg px-3 py-2 text-sm text-status-progress-fg">This changed after revision {release?.approvedRevision} was approved. {dirty ? 'Save, then approve the new revision.' : `Approve revision ${release?.revision} before sending.`}</p>}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Card className="relative min-w-0 p-6 sm:p-8">
          {(approved || published) && (
            <span key={stamp} aria-hidden className={cn('animate-rise pointer-events-none float-right mb-2 ml-3 grid rotate-[-9deg] sm:absolute sm:top-5 sm:right-5 sm:float-none sm:m-0 justify-items-center rounded-md border-2 px-3 py-1 text-lg font-extrabold tracking-[0.08em] uppercase', published ? 'border-status-done-fg text-status-done-fg' : canPublish ? 'border-accent-500 text-accent-500' : 'border-foreground/60 text-foreground')}>
              {published ? 'Sent' : 'Approved'}<small className="text-2xs tracking-[0.14em]">Revision {release?.approvedRevision}</small>
            </span>
          )}
          <label className="sr-only" htmlFor="release-title">Title</label>
          <textarea id="release-title" rows={1} value={title} readOnly={locked} maxLength={200} onChange={(e) => edit(setTitle)(e.target.value.replace(/\n/g, ' '))} onKeyDown={(e) => { if (e.key === 'Enter' && !composing(e)) e.preventDefault(); }} placeholder="A title people want to open" className="field-sizing-content w-full resize-none bg-transparent font-display text-xl leading-tight font-bold tracking-[-0.03em] placeholder:text-muted-foreground sm:pr-32 sm:text-2xl" />
          {reading ? (
            <p className="mt-3 text-base text-muted-foreground sm:pr-24">{summary || <span className="italic">No summary yet.</span>}</p>
          ) : (
            <>
              <label className="sr-only" htmlFor="release-summary">Summary</label>
              <Textarea id="release-summary" value={summary} maxLength={1000} onChange={(e) => edit(setSummary)(e.target.value)} placeholder="One or two sentences for the feed and previews" className="mt-3 min-h-14 resize-none border-0 bg-transparent p-0 text-base text-muted-foreground shadow-none focus-visible:ring-0 dark:bg-transparent" />
            </>
          )}
          <div className="mt-4 flex items-center justify-between border-t border-border pt-3">
            <span className="text-xs font-medium text-muted-foreground">{locked ? 'What readers see' : 'Release notes, in Markdown'}</span>
            {!locked && (
              <span className="inline-flex rounded-lg bg-muted p-0.5" role="group" aria-label="View">
                {(['write', 'preview'] as const).map((v) => (
                  <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)} className={cn('rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors', view === v && 'bg-card text-foreground shadow-raised')}>{v === 'write' ? 'Write' : 'Preview'}</button>
                ))}
              </span>
            )}
          </div>
          {reading ? (
            <div className="min-h-80 pt-4 text-md leading-7">{body.trim() ? <Markdown body={body} /> : <p className="text-muted-foreground italic">Nothing written yet.</p>}</div>
          ) : (
            <>
              <label className="sr-only" htmlFor="release-body">Release notes</label>
              <Textarea id="release-body" value={body} onChange={(e) => edit(setBody)(e.target.value)} placeholder={'What changed for your users?\n\n## Headings, lists and **bold** work here'} className="mt-2 min-h-80 border-0 bg-transparent px-0 text-md leading-7 shadow-none focus-visible:ring-0 dark:bg-transparent" />
            </>
          )}
        </Card>

        <aside className="space-y-3">
          <Card render={<section />} variant="padded" aria-label="Steps">
            <ol className="space-y-2">
              {steps.map((s, i) => (
                <li key={i} className={cn('flex items-center gap-2.5 text-sm', s.done ? 'text-foreground' : i === next ? 'font-medium text-foreground' : 'text-muted-foreground')}>
                  <span className={cn('grid size-5 shrink-0 place-items-center rounded-full border text-2xs font-bold', s.done ? 'border-foreground bg-foreground text-background' : i === next ? (mine ? 'border-accent-500 text-accent-500' : 'border-foreground text-foreground') : 'border-border')}>{s.done ? <Check className="size-3" strokeWidth={3} /> : i + 1}</span>
                  {s.label}
                </li>
              ))}
            </ol>
          </Card>

          <Card render={<section />} variant="padded" className="space-y-3" aria-label="Details">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1 text-xs font-medium text-muted-foreground"><label htmlFor="release-version" className="block">Version</label><Input id="release-version" value={version} disabled={locked} onChange={(e) => edit(setVersion)(e.target.value)} placeholder="2.4" className="h-8" /></div>
              <div className="space-y-1 text-xs font-medium text-muted-foreground"><label htmlFor="release-kind" className="block">Type</label><OptionSelect id="release-kind" className="w-full" value={kind} disabled={locked} onChange={(v) => edit(setKind)(v as Kind)} options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))} /></div>
            </div>
            <div className="space-y-1 text-xs font-medium text-muted-foreground"><label htmlFor="release-audience" className="block">Who can read it</label><OptionSelect id="release-audience" className="w-full" value={audience} disabled={locked} onChange={edit(setAudience)} options={[{ value: 'public', label: 'Everyone' }, { value: 'internal', label: 'Product members' }, ...(snapshot?.audiences ?? []).map((a) => ({ value: a.id, label: a.name }))]} /></div>
          </Card>

          <Card render={<section />} variant="padded" aria-label="Behind this release">
            <div className="mb-2 flex items-center justify-between"><h2 className="text-sm font-semibold">Behind this release</h2>{!locked && <Button size="xs" variant="ghost" onClick={() => setPicking(!picking)}>{picking ? 'Done' : 'Change'}</Button>}</div>
            {picking ? (
              <ul className="max-h-72 space-y-0.5 overflow-y-auto">
                {entries.filter((e) => e.state !== 'released' || entryIds.includes(e.id)).map((e) => (
                  <li key={e.id}><label className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-sm hover:bg-muted"><Checkbox checked={entryIds.includes(e.id)} onCheckedChange={(on) => { setEntryIds(on ? [...entryIds, e.id] : entryIds.filter((x) => x !== e.id)); setDirty(true); }} /><span className="min-w-0 flex-1 truncate">{e.title}</span></label></li>
                ))}
              </ul>
            ) : behind.length ? (
              <ul className="space-y-1 rounded-lg bg-muted/60 p-1.5">
                {behind.map((e) => { const a = authorOf(e); return <li key={e.id} className="flex items-center gap-2 px-1 py-0.5 text-sm"><AuthorMark author={a} size={18} /><span className="min-w-0 flex-1 truncate">{e.title}</span></li>; })}
              </ul>
            ) : <p className="text-sm text-muted-foreground">No changes linked yet.</p>}
            <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"><Lock className="size-3" aria-hidden /> Readers never see this list.</p>
          </Card>

          {release && !published && (
            <Card render={<section />} variant="padded" className="space-y-3" aria-label="Send it">
              <h2 className="text-sm font-semibold">Send it</h2>
              {destinations.length ? (
                <ul className="space-y-1">
                  {destinations.map((d) => {
                    const ready = d.enabled && d.configured;
                    const sent = sentTo.get(d.id);
                    return (
                      <li key={d.id}>
                        <label className={cn('flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-sm', targets.includes(d.id) ? 'border-foreground/40 bg-accent' : 'border-border', (!ready || !canPublish) && !sent && 'opacity-60')}>
                          <Checkbox checked={!!sent || targets.includes(d.id)} disabled={!!sent || !ready || !canPublish} onCheckedChange={(on) => setTargets(on ? [...targets, d.id] : targets.filter((x) => x !== d.id))} />
                          <DestinationLogo kind={d.kind} size={24} />
                          <span className="min-w-0 flex-1"><span className="block truncate font-medium">{d.name}</span>{sent ? <span className="text-xs text-muted-foreground">{RECEIPT[sent.state].label}, revision {sent.revision}</span> : !ready && <span className="text-xs text-muted-foreground">{d.configured ? 'Paused' : 'Needs setup in what changed?'}</span>}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              ) : <p className="text-sm text-muted-foreground">Add a destination in what changed? first.</p>}
              <div className="space-y-1 text-xs font-medium text-muted-foreground"><span className="block">Schedule, optional</span><DateField withTime value={when} onChange={setWhen} placeholder="Not scheduled" aria-label="Schedule" /><span className="block font-normal">In {zone()}.{product ? ` ${product.name} publishes in ${product.timezone}.` : ''}</span></div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant={approved && canPublish ? 'default' : 'outline'} disabled={!approved || !canPublish || busy || !targets.length} onClick={() => void send()}>{when ? <Clock /> : <Send />} {when ? 'Schedule' : 'Send now'}</Button>
                {release.state === 'scheduled' && <Button size="sm" variant="ghost" disabled={!canPublish || busy} onClick={() => void attempt('release.unschedule', { id: release.id }, 'Back in drafts.')}>Cancel schedule</Button>}
              </div>
              {!approved && <p className="text-xs text-muted-foreground">{canPublish ? 'Approve the current revision to send it.' : 'Sending needs admin access to this project.'}</p>}
            </Card>
          )}

          {receipts.length > 0 && (
            <Card render={<section />} variant="padded" aria-label="Receipts">
              <h2 className="mb-2 text-sm font-semibold">Receipts</h2>
              <ul className="space-y-1.5">
                {receipts.map((d) => (
                  <li key={d.id} className="flex items-center gap-2.5 text-sm">
                    <DestinationLogo kind={destinations.find((t) => t.id === d.destinationId)?.kind ?? 'webhook'} size={24} />
                    <span className="min-w-0 flex-1"><span className="block truncate font-medium">{destinations.find((t) => t.id === d.destinationId)?.name ?? 'Destination'}</span><span className="block text-xs text-muted-foreground">Revision {d.revision} · {ago(d.updatedAt)}</span></span>
                    {webHref(d.remoteUrl) ? <a href={webHref(d.remoteUrl)} target="_blank" rel="noreferrer"><Badge tone={RECEIPT[d.state].tone}>{RECEIPT[d.state].label}</Badge></a> : <Badge tone={RECEIPT[d.state].tone}>{RECEIPT[d.state].label}</Badge>}
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {published && canEdit && (
            <Card render={<section />} variant="padded" aria-label="Correct it">
              <p className="text-sm text-muted-foreground">Sent. To fix something, create a correction. The original keeps its history and receipts.</p>
              <Button className="mt-2" size="sm" variant="outline" disabled={busy} onClick={() => void (async () => { const result = await attempt<Release>('release.correct', { id: release.id, title, summary, body, version, kind, audience, entryIds }, 'Correction drafted. Approve it to send the fix.'); if (result) navigate(wc.href(`/${result.id}`)); })()}>Create a correction</Button>
            </Card>
          )}

          {release && (
            <Card render={<section />} variant="padded" aria-label="History">
              <div className="flex items-center justify-between"><h2 className="flex items-center gap-1.5 text-sm font-semibold"><History className="size-4" aria-hidden /> History</h2>{!history && <Button size="xs" variant="ghost" onClick={() => void loadHistory()}>Show</Button>}</div>
              {history && (history.length ? (
                <ul className="mt-2 space-y-1.5">{history.map((h, i) => <li key={h.id ?? i} className="rounded-md bg-muted/60 px-2 py-1.5 text-xs"><span className="font-medium">Revision {h.release?.revision ?? i + 1}</span> · {h.release?.title || 'Untitled'}<span className="block text-muted-foreground">{shortDate(h.createdAt ?? null)}{h.release?.approvedRevision === h.release?.revision ? ', approved' : ''}</span></li>)}</ul>
              ) : <p className="mt-2 text-xs text-muted-foreground">This is the first revision.</p>)}
            </Card>
          )}
        </aside>
      </div>
    </div>
  );
}
