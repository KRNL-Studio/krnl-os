import { useMemo, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { AlertTriangle, ArrowUpRight, Check, CheckCircle2, ExternalLink, Inbox, Layers, Link2, Loader2, Lock, Plus, RotateCcw, Search, Send } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Card } from '@/components/ui/card';
import { OptionSelect } from '@/components/OptionSelect';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { EnableDialog } from './EnableDialog';
import { GitHubFeeds } from './GitHubFeeds';
import { LinkPanel } from './LinkPanel';
import { AuthorMark, DestinationLogo } from './logos';
import { KIND_LABEL, KIND_TONE, KINDS, PRODUCT_PARAM, ago, authorOf, dayLabel, productLabel, shortDate, uncertainReleaseCommand, useSeen, useWhatChanged, webHref, type Author, type Delivery, type Entry, type Kind, type Release, type WhatChanged } from './model';

type Tab = 'log' | 'releases' | 'deliveries';
const TABS: { key: Tab; label: string; Icon: typeof Inbox }[] = [
  { key: 'log', label: 'Log', Icon: Inbox },
  { key: 'releases', label: 'Releases', Icon: Layers },
  { key: 'deliveries', label: 'Deliveries', Icon: Send },
];

/** A project's releases, natively: the shared log, release drafts and every delivery receipt from the linked what changed? product. */
export function ReleasesPage() {
  const { projectId } = useParams();
  const pid = projectId as Id<'projects'>;
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}/p/${projectId}/releases`;
  const wc = useWhatChanged(pid, base);
  const [params, setParams] = useSearchParams();
  const tab = (TABS.some((t) => t.key === params.get('tab')) ? params.get('tab') : 'log') as Tab;
  const several = wc.linkedProducts.length > 1;
  /** A tab of one product. The product stays in the address when there is a choice, so a reload or a shared link opens it. */
  const show = (next: Tab, productId = wc.current?.productId) =>
    setParams({ ...(next === 'log' ? {} : { tab: next }), ...(several && productId ? { [PRODUCT_PARAM]: productId } : {}) });
  const [managing, setManaging] = useState(false);
  // What the last unlink or enable left to do, such as a token that could not be revoked. It stays until dismissed.
  const [notice, setNotice] = useState<string | null>(null);
  const { status, snapshot, product, loadError } = wc;
  const projectName = w.projects.find((p) => p.project._id === pid)?.project.name ?? '';
  const finished = (note?: string | null) => { setManaging(false); setNotice(note ?? null); };
  const connect = status?.provisioning ? 'Enable releases' : 'Link a product';
  const counts = {
    releases: snapshot?.releases.filter((r) => r.state === 'draft' || r.state === 'approved').length ?? 0,
    deliveries: snapshot?.deliveries.filter((d) => d.state === 'failed' || d.state === 'needs_check').length ?? 0,
  };

  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader trail={[homeCrumb(w, projectId), { label: 'Releases' }]}>
        {wc.current && product && (
          <a className="hidden items-center gap-1 text-sm text-muted-foreground hover:text-foreground sm:inline-flex" href={`${wc.current.origin}/${product.slug}`} target="_blank" rel="noreferrer">
            Public changelog <ArrowUpRight className="size-3.5" aria-hidden />
          </a>
        )}
        {status?.canManage && (
          <Button variant="outline" size="sm" onClick={() => setManaging(!managing)}><Link2 /> <span className="max-md:sr-only">{status.linked ? 'Manage products' : status.provisioning ? 'Enable releases' : 'Link product'}</span></Button>
        )}
      </PageHeader>

      {status?.linked && !managing && (
        <div className="flex flex-wrap items-center gap-1 border-b border-border/70 px-4 py-1.5">
          <div className="flex items-center gap-1" role="tablist" aria-label="Releases">
          {TABS.map(({ key, label, Icon }) => {
            const badge = key === 'releases' ? counts.releases : key === 'deliveries' ? counts.deliveries : 0;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => show(key)}
                className={cn('inline-flex h-8 items-center gap-2 rounded-md px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground', tab === key && 'bg-muted text-foreground')}
              >
                <Icon className="size-4" aria-hidden /> {label}
                {badge > 0 && <span className={cn('inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full px-1.5 text-2xs font-semibold tabular-nums', key === 'deliveries' && status?.role === 'publisher' ? 'bg-primary-fill text-primary-foreground' : 'bg-ink-100 text-ink-700')}>{badge}</span>}
              </button>
            );
          })}
          </div>
          {several && wc.current ? (
            <OptionSelect
              aria-label="Product"
              className="ml-auto w-48 max-w-full"
              value={wc.current.productId}
              onChange={(id) => show(tab, id)}
              options={wc.linkedProducts.map((p) => ({ value: p.productId, label: productLabel(p) }))}
            />
          ) : (
            product && <span className="ml-auto truncate pl-3 text-xs text-muted-foreground">{product.name}</span>
          )}
        </div>
      )}

      {notice && (
        <div role="status" className="flex items-start gap-3 border-b border-border/70 bg-warning-bg px-4 py-2.5 text-sm text-warning-fg">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1">{notice}</p>
          <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>Dismiss</Button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {status === undefined ? (
          <p className="p-6 text-base text-muted-foreground" role="status">Loading…</p>
        ) : managing && status.canManage && status.provisioning ? (
          <EnableDialog projectId={pid} projectName={projectName} origin={status.provisioning} linked={wc.linkedProducts} current={wc.current ?? null} done={finished} />
        ) : managing && status.canManage ? (
          <div className="p-6"><LinkPanel projectId={pid} current={wc.current ?? null} done={finished} /></div>
        ) : !status.linked ? (
          <Empty
            title="Tell people what changed"
            action={status.canManage && { label: <><Link2 /> {connect}</>, main: true, onClick: () => setManaging(true) }}
          >
            Link a what changed? product to keep a shared log of finished work, draft releases from it and send them, all from this project.
            {!status.canManage && ' An owner or admin can link one.'}
          </Empty>
        ) : loadError && !snapshot ? (
          <Empty title="The linked product didn’t answer" action={{ label: <><RotateCcw /> Try again</>, onClick: () => void wc.reload() }}>{loadError}</Empty>
        ) : !snapshot ? (
          <p className="p-6 text-base text-muted-foreground" role="status">Opening the log…</p>
        ) : tab === 'log' ? (
          <LogTab wc={wc} projectId={pid} changelog={`/w/${w.workspace._id}/p/${projectId}/changelog`} choose={(id) => show(tab, id)} />
        ) : tab === 'releases' ? (
          <BoardTab wc={wc} />
        ) : (
          <DeliveriesTab wc={wc} />
        )}
      </div>
    </div>
  );
}

function KindBadge({ kind }: { kind: Kind }) {
  return <Badge tone={KIND_TONE[kind]}>{kind === 'internal' && <Lock aria-hidden />}{KIND_LABEL[kind]}</Badge>;
}

function LogTab({ wc, projectId, changelog, choose }: { wc: WhatChanged; projectId: Id<'projects'>; changelog: string; choose: (productId: string) => void }) {
  const { snapshot, status, run, busy } = wc;
  const navigate = useNavigate();
  const canEdit = status?.role !== 'viewer';
  const { seen, markSeen } = useSeen(projectId);
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<Kind>('improvement');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<'all' | Kind>('all');
  const [chosen, setChosen] = useState<string[]>([]);
  const entries = useMemo(() => [...(snapshot?.entries ?? [])].sort((a, b) => b.occurredAt - a.occurredAt || b.createdAt - a.createdAt), [snapshot]);
  const fresh = entries.filter((e) => e.createdAt > seen);
  const authors = useMemo(() => {
    const map = new Map<string, { author: Author; count: number }>();
    for (const e of fresh) { const a = authorOf(e); const key = `${a.type}:${a.name}`; map.set(key, { author: a, count: (map.get(key)?.count ?? 0) + 1 }); }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }, [fresh]);
  const needle = q.trim().toLowerCase();
  const visible = entries.filter((e) => (filter === 'all' || e.kind === filter) && (!needle || `${e.title} ${e.body} ${authorOf(e).name}`.toLowerCase().includes(needle)));
  const groups: [string, Entry[]][] = [];
  for (const e of visible) { const label = dayLabel(e.occurredAt); const last = groups[groups.length - 1]; if (last?.[0] === label) last[1].push(e); else groups.push([label, [e]]); }

  async function record(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    try {
      await run('entry.create', { title: title.trim(), kind, body: '', sources: [{ type: 'manual', id: crypto.randomUUID(), label: 'Recorded in KRNL OS' }] });
      setTitle('');
      toast.success('Recorded. It stays private until it’s in a release.');
    } catch (e) { toast.error((e as Error).message); }
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6 sm:px-6">
      {entries.length > 0 && (fresh.length ? (
        <Card render={<section />} className="animate-rise flex flex-wrap items-center gap-4 px-5 py-4" aria-label="Catch up">
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 font-display text-base font-bold tracking-[-0.01em]">
              <span className="relative flex size-2"><span className="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-60" /><span className="relative inline-flex size-2 rounded-full bg-brand" /></span>
              {fresh.length} new {seen ? `since you looked ${ago(seen)}` : 'to catch up on'}
            </p>
            <ul className="mt-2.5 flex flex-wrap gap-1.5">
              {authors.slice(0, 5).map((a) => (
                <li key={`${a.author.type}:${a.author.name}`} className="inline-flex items-center gap-1.5 rounded-full bg-muted py-0.5 pr-2.5 pl-0.5 text-xs font-medium">
                  <AuthorMark author={a.author} size={20} className="rounded-full" /> {a.author.name} <b className="font-bold">{a.count}</b>
                </li>
              ))}
            </ul>
          </div>
          <Button variant="outline" size="sm" onClick={markSeen}><Check /> Mark as caught up</Button>
        </Card>
      ) : (
        <p className="inline-flex items-center gap-2 rounded-lg bg-status-done-bg px-3 py-1.5 text-sm font-medium text-status-done-fg"><CheckCircle2 className="size-4" aria-hidden /> You’re caught up{seen ? `. Last checked ${ago(seen)}.` : '.'}</p>
      ))}

      {canEdit && <DoneIssues wc={wc} projectId={projectId} choose={choose} />}

      <GitHubFeeds wc={wc} projectId={projectId} changelog={changelog} />

      {canEdit && (
        <Card render={<form onSubmit={(e) => void record(e)} />} className="flex items-center gap-2 p-1.5 focus-within:ring-2 focus-within:ring-ring">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What changed?" aria-label="What changed?" maxLength={200} className="h-9 border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent" />
          <OptionSelect aria-label="Type of change" className="w-32 shrink-0" value={kind} onChange={(v) => setKind(v as Kind)} options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))} />
          <Button type="submit" size="sm" disabled={busy || !title.trim()}>Record</Button>
        </Card>
      )}

      {!entries.length ? (
        <Empty title="Nothing recorded yet">Capture a finished issue above, record a change, or let your agents record theirs. Nothing here is public until it’s in a release.</Empty>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter the log…" aria-label="Filter the log" className="h-8 w-52 pl-8" />
            </div>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Type">
              {(['all', ...KINDS] as const).map((k) => (
                <Button key={k} type="button" variant="ghost" size="xs" aria-pressed={filter === k} className={cn(filter === k && 'bg-muted text-foreground')} onClick={() => setFilter(k)}>{k === 'all' ? 'All' : KIND_LABEL[k]}</Button>
              ))}
            </div>
          </div>
          {groups.map(([label, items]) => (
            <section key={label} aria-label={label}>
              <h2 className="sticky top-0 z-[1] bg-background/90 py-2 text-xs font-semibold text-muted-foreground backdrop-blur">{label} <span className="font-normal">{items.length}</span></h2>
              <Card variant="list" render={<ol />}>
                {items.map((e) => <EntryRow key={e.id} entry={e} wc={wc} fresh={e.createdAt > seen} chosen={chosen.includes(e.id)} canEdit={canEdit} toggle={() => setChosen(chosen.includes(e.id) ? chosen.filter((x) => x !== e.id) : [...chosen, e.id])} />)}
              </Card>
            </section>
          ))}
          {!visible.length && <p className="py-8 text-center text-sm text-muted-foreground">Nothing matches.</p>}
        </>
      )}

      {chosen.length > 0 && (
        <div className="animate-rise sticky bottom-4 z-10 mx-auto flex w-fit items-center gap-3 rounded-xl bg-foreground py-1.5 pr-1.5 pl-3 text-sm font-medium text-background shadow-float" role="region" aria-label="Chosen changes">
          <span className="grid min-w-6 place-items-center rounded-md bg-background/15 px-1.5 py-0.5 font-bold tabular-nums text-background">{chosen.length}</span>
          {chosen.length === 1 ? 'change' : 'changes'} chosen
          <Button variant="ghost" size="sm" className="text-background/70 hover:bg-background/10 hover:text-background" onClick={() => setChosen([])}>Clear</Button>
          <Button size="sm" variant="secondary" onClick={() => navigate(wc.href('/new', { entries: chosen.join(',') }))}>Draft a release</Button>
        </div>
      )}
    </div>
  );
}

function EntryRow({ entry: e, wc, fresh, chosen, canEdit, toggle }: { entry: Entry; wc: WhatChanged; fresh: boolean; chosen: boolean; canEdit: boolean; toggle: () => void }) {
  const a = authorOf(e);
  const release = e.releaseId ? wc.snapshot?.releases.find((r) => r.id === e.releaseId) : undefined;
  const internal = e.kind === 'internal';
  return (
    <li className={cn('group relative flex items-start gap-3 px-3.5 py-3 transition-colors hover:bg-muted/40', internal && 'bg-muted/40', chosen && 'bg-accent', e.state === 'released' && 'opacity-70')}>
      {fresh && <span aria-label="New" className="absolute top-4.5 left-1 size-1.5 rounded-full bg-brand" />}
      <Checkbox className="mt-1" checked={chosen} disabled={!canEdit || e.state === 'released'} onCheckedChange={toggle} aria-label={`Choose ${e.title} for a release`} />
      <AuthorMark author={a} size={26} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <p className="text-base leading-snug font-medium">{e.title}</p>
        {e.body && <p className="mt-0.5 line-clamp-2 text-sm text-muted-foreground">{e.body}</p>}
        <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground/80">{a.name}</span>
          <span>{ago(e.createdAt)}</span>
          {e.sources.filter((s) => webHref(s.url)).slice(0, 2).map((s) => <a key={s.id} href={webHref(s.url)} className="inline-flex items-center gap-0.5 hover:text-foreground" target={s.type === 'krnl' ? undefined : '_blank'} rel="noreferrer">{s.label || s.type}<ArrowUpRight className="size-3" aria-hidden /></a>)}
          {release && <Link to={wc.href(`/${release.id}`)} className="rounded-full bg-muted px-2 py-0.5 hover:text-foreground">In {release.title || 'a release'}</Link>}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <KindBadge kind={e.kind} />
        {e.state === 'held' && <Badge tone="neutral">On hold</Badge>}
        {e.state === 'ready' && <Badge tone="done">Ready</Badge>}
      </div>
    </li>
  );
}

/** Finished issues that aren't in the log yet. Capture re-reads each issue on the server, so the source can be trusted.
 *  With several products it asks which one the issues go to: choosing one shows that product, so the list is of the
 *  issues not yet in its log. */
function DoneIssues({ wc, projectId, choose }: { wc: WhatChanged; projectId: Id<'projects'>; choose: (productId: string) => void }) {
  const issues = useQuery(api.issues.list, { projectId, closedLimit: 30 });
  const captureIssue = useAction(api.whatChanged.captureIssue);
  const [working, setWorking] = useState<string[]>([]);
  const [hidden, setHidden] = useState(false);
  const captured = new Set(wc.snapshot?.entries.flatMap((e) => e.sources.filter((s) => s.type === 'krnl').map((s) => s.id)) ?? []);
  const waiting = (issues?.rows ?? []).filter((r) => r.issue.status === 'done' && !captured.has(`issue:${r.issue._id}`)).slice(0, 6);
  const target = wc.current;
  if (hidden || !waiting.length || !target) return null;
  const several = wc.linkedProducts.length > 1;
  const log = several ? `${productLabel(target)}’s log` : 'the log';
  async function capture(rows: typeof waiting) {
    if (!target) return;
    setWorking(rows.map((r) => r.issue._id));
    let ok = 0;
    let uncertain = false;
    for (const row of rows) {
      try {
        const result = (await captureIssue({ projectId, issueId: row.issue._id, productId: target.productId })) as { ok: boolean };
        if (result.ok) ok++;
      } catch (error) {
        uncertain ||= uncertainReleaseCommand(error);
      }
    }
    setWorking([]);
    await wc.reload();
    if (ok === rows.length) toast.success(rows.length === 1 ? `${rows[0].key} is in ${log}, privately.` : `${ok} issues are in ${log}, privately.`);
    else if (uncertain) toast.error(`Some captures may have reached ${log}. Check it before trying again.`);
    else toast.error(`${rows.length - ok} could not be captured. Check ${log} before trying again.`);
  }
  return (
    <Card render={<section />} className="animate-rise p-3" aria-label="Finished issues">
      <div className="flex flex-wrap items-center gap-2 px-1 pb-2">
        <CheckCircle2 className="size-4 text-status-done-fg" aria-hidden />
        <h2 className="min-w-0 flex-1 text-sm font-semibold">Finished, not in {log} yet</h2>
        <div className="ml-auto flex shrink-0 gap-1">
          <Button variant="ghost" size="xs" disabled={working.length > 0} onClick={() => void capture(waiting)}>Capture all {waiting.length}</Button>
          <Button variant="ghost" size="xs" onClick={() => setHidden(true)}>Hide</Button>
        </div>
      </div>
      {several && (
        <div className="flex flex-wrap items-center gap-2 px-1 pb-2 text-sm text-muted-foreground">
          <label htmlFor="capture-to">Capture to</label>
          <OptionSelect
            id="capture-to"
            className="w-48 max-w-full"
            value={target.productId}
            disabled={working.length > 0}
            onChange={choose}
            options={wc.linkedProducts.map((p) => ({ value: p.productId, label: productLabel(p) }))}
          />
        </div>
      )}
      <ul className="space-y-1">
        {waiting.map((row) => (
          <li key={row.issue._id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-muted/50">
            <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{row.key}</span>
            <span className="min-w-0 flex-1 truncate text-sm">{row.issue.title}</span>
            <Button size="xs" variant="outline" disabled={working.length > 0} aria-label={several ? `Capture ${row.key} to ${productLabel(target)}` : undefined} onClick={() => void capture([row])}>{working.includes(row.issue._id) ? <Loader2 className="animate-spin" /> : <Plus />} Capture</Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const COLUMNS: { key: string; label: string; states: Release['state'][]; dot: string }[] = [
  { key: 'draft', label: 'Drafts', states: ['draft'], dot: 'bg-ink-300' },
  { key: 'approved', label: 'Approved', states: ['approved'], dot: 'bg-foreground' },
  { key: 'scheduled', label: 'On the way', states: ['scheduled', 'publishing'], dot: 'bg-info-fg' },
  { key: 'published', label: 'Sent', states: ['published'], dot: 'bg-status-done-fg' },
];

function BoardTab({ wc }: { wc: WhatChanged }) {
  const releases = [...(wc.snapshot?.releases ?? [])].sort((a, b) => (b.publishedAt || b.updatedAt) - (a.publishedAt || a.updatedAt));
  const canEdit = wc.status?.role !== 'viewer';
  const navigate = useNavigate();
  if (!releases.length) {
    return <Empty title="No releases yet" action={canEdit && { label: <><Plus /> Write a release</>, main: true, onClick: () => void navigate(wc.href('/new')) }}>Choose changes in the log, draft a release from them, approve the exact revision and send it.</Empty>;
  }
  return (
    <div className="px-4 py-5 sm:px-6">
      <div className="mb-4 flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Each approval covers one exact revision. Editing after approval needs a new one.</p>
        {canEdit && <Button size="sm" onClick={() => navigate(wc.href('/new'))}><Plus /> New release</Button>}
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {COLUMNS.map((column) => {
          const items = releases.filter((r) => column.states.includes(r.state));
          return (
            <section key={column.key} className="min-w-0 rounded-xl bg-muted/50 p-2" aria-label={column.label}>
              <h2 className="flex items-center gap-2 px-1.5 pt-0.5 pb-2 text-sm font-semibold"><span className={cn('size-2 rounded-full', column.dot)} aria-hidden />{column.label}<span className="ml-auto text-xs font-normal text-muted-foreground">{items.length}</span></h2>
              {items.length ? (
                <ul className="space-y-2">{items.map((r) => <li key={r.id}><ReleaseCard release={r} wc={wc} to={wc.href(`/${r.id}`)} /></li>)}</ul>
              ) : <p className="px-3 py-5 text-center text-xs text-muted-foreground">Nothing here</p>}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function ReleaseCard({ release: r, wc, to }: { release: Release; wc: WhatChanged; to: string }) {
  const entries = wc.snapshot?.entries.filter((e) => r.entryIds.includes(e.id)) ?? [];
  const people = [...new Map(entries.map((e) => { const a = authorOf(e); return [a.name, a]; })).values()].slice(0, 4);
  const stale = r.approvedRevision !== null && r.approvedRevision !== r.revision && r.state === 'draft';
  const failed = wc.snapshot?.deliveries.filter((d) => d.releaseId === r.id && (d.state === 'failed' || d.state === 'needs_check')).length ?? 0;
  // Approved and waiting to be sent: orange only for someone who can send it.
  const mine = wc.status?.role === 'publisher';
  return (
    <Card render={<Link to={to} />} className="group relative block p-3 transition-colors hover:bg-muted/40">
      <div className="flex items-center gap-1.5"><KindBadge kind={r.kind} />{r.version && <Badge tone="neutral" variant="outline" className="font-mono">{r.version}</Badge>}</div>
      <p className="mt-2 text-base leading-snug font-medium">{r.title || 'Untitled release'}</p>
      {r.summary && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{r.summary}</p>}
      <div className="mt-3 flex items-center justify-between gap-2">
        {/* Side by side: the identity tint's own hairline replaces a separating ring, so overlapping marks hid each other's initials. */}
        <span className="flex gap-1">{people.map((a) => <AuthorMark key={a.name} author={a} size={18} />)}</span>
        <span className="text-right text-xs text-muted-foreground">
          {stale ? <span className="font-medium text-status-progress-fg">Edited after approval</span> : r.state === 'published' ? `Sent ${shortDate(r.publishedAt)}` : r.state === 'scheduled' ? `Sends ${shortDate(r.scheduledAt)}` : `Revision ${r.revision}`}
          {failed > 0 && <span className="block font-medium text-status-blocked-fg">{failed} need{failed === 1 ? 's' : ''} a look</span>}
        </span>
      </div>
      {r.state === 'approved' && <span aria-hidden className={cn('absolute top-2.5 right-2.5 rotate-[-8deg] rounded border-2 px-1 text-2xs font-extrabold tracking-widest uppercase', mine ? 'border-accent-500 text-accent-500' : 'border-foreground/60 text-foreground')}>Approved</span>}
    </Card>
  );
}

const DELIVERY: Record<Delivery['state'], { label: string; tone: 'done' | 'blocked' | 'progress' | 'neutral' }> = {
  published: { label: 'Delivered', tone: 'done' },
  failed: { label: 'Failed', tone: 'blocked' },
  needs_check: { label: 'Needs checking', tone: 'progress' },
  pending: { label: 'Waiting', tone: 'neutral' },
  processing: { label: 'Sending', tone: 'neutral' },
};

function DeliveriesTab({ wc }: { wc: WhatChanged }) {
  const { snapshot, status, run, busy } = wc;
  const canPublish = status?.role === 'publisher';
  const deliveries = [...(snapshot?.deliveries ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
  if (!deliveries.length) return <Empty title="Nothing sent yet">Every send leaves a receipt here: where it went, which revision, and whether it landed.</Empty>;
  const attempt = async (name: string, args: Record<string, unknown>, done: string) => {
    try { await run(name, args); toast.success(done); } catch (e) { toast.error((e as Error).message); }
  };
  const groups = [
    { label: 'Needs a look', Icon: AlertTriangle, items: deliveries.filter((d) => d.state === 'failed' || d.state === 'needs_check') },
    { label: 'On the way', Icon: Loader2, items: deliveries.filter((d) => d.state === 'pending' || d.state === 'processing') },
    { label: 'Delivered', Icon: CheckCircle2, items: deliveries.filter((d) => d.state === 'published') },
  ];
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 px-4 py-6 sm:px-6">
      {groups.filter((g) => g.items.length).map(({ label, Icon, items }) => (
        <section key={label} aria-label={label}>
          <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold"><Icon className={cn('size-4', label === 'On the way' && 'animate-spin', label === 'Needs a look' && 'text-status-blocked-fg', label === 'Delivered' && 'text-status-done-fg')} aria-hidden />{label}<span className="text-xs font-normal text-muted-foreground">{items.length}</span></h2>
          <Card variant="list" render={<ul />}>
            {items.map((d) => {
              const release = snapshot?.releases.find((r) => r.id === d.releaseId);
              const destination = snapshot?.destinations.find((t) => t.id === d.destinationId);
              return (
                <li key={d.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <DestinationLogo kind={destination?.kind ?? 'webhook'} size={32} />
                  <div className="min-w-0 flex-1">
                    <p className="text-base font-medium">{destination?.name ?? 'A removed destination'}</p>
                    <p className="truncate text-xs text-muted-foreground">{release ? <Link to={wc.href(`/${release.id}`)} className="hover:text-foreground">{release.title || 'Untitled release'}</Link> : 'A removed release'}, revision {d.revision} · {ago(d.updatedAt)}</p>
                    {d.error && <p className="mt-1 text-xs text-status-blocked-fg">{d.error}</p>}
                  </div>
                  <Badge tone={DELIVERY[d.state].tone}>{DELIVERY[d.state].label}</Badge>
                  {webHref(d.remoteUrl) && <a href={webHref(d.remoteUrl)} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground" aria-label="Open the post"><ExternalLink className="size-4" /></a>}
                  {d.state === 'failed' && canPublish && <Button size="xs" variant="outline" disabled={busy} onClick={() => void attempt('delivery.retry', { id: d.id }, 'Trying that one again.')}><RotateCcw /> Retry</Button>}
                  {d.state === 'needs_check' && canPublish && (
                    <>
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => void attempt('delivery.reconcile', { id: d.id, state: 'published' }, 'Marked as posted.')}>It was posted</Button>
                      <Button size="xs" variant="ghost" disabled={busy} onClick={() => void attempt('delivery.reconcile', { id: d.id, state: 'failed' }, 'Marked as failed. You can retry it.')}>It never arrived</Button>
                    </>
                  )}
                </li>
              );
            })}
          </Card>
        </section>
      ))}
      <p className="text-xs text-muted-foreground">A retry only touches the destination that failed. Check the provider before marking a timed-out send as posted, so nothing goes out twice.</p>
    </div>
  );
}
