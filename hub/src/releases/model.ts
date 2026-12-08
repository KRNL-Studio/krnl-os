import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { useSearchParams } from 'react-router';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';

/** The parts of a what changed? workspace these screens read. The linked service owns the full shape. */
export type Kind = 'feature' | 'improvement' | 'fix' | 'security' | 'internal';
export type Author = { type: 'person' | 'agent' | 'github' | 'krnl'; name: string };
export type Source = { type: string; id: string; url?: string; label?: string };
export type Entry = { id: string; title: string; body: string; kind: Kind; state: 'captured' | 'ready' | 'held' | 'released'; sources: Source[]; createdAt: number; occurredAt: number; releaseId?: string; author?: Author };
export type ReleaseState = 'draft' | 'approved' | 'scheduled' | 'publishing' | 'published';
export type Release = { id: string; title: string; slug: string; summary: string; body: string; kind: Kind; state: ReleaseState; audience: string; version: string; entryIds: string[]; revision: number; approvedRevision: number | null; updatedAt: number; publishedAt: number | null; scheduledAt: number | null; heroUrl: string; variants: Record<string, { title: string; body: string; scheduledAt?: number | null }> };
export type Destination = { id: string; kind: string; name: string; enabled: boolean; configured: boolean; lastError?: string };
export type Delivery = { id: string; releaseId: string; destinationId: string; revision: number; state: 'pending' | 'processing' | 'published' | 'failed' | 'needs_check'; attempts: number; scheduledAt: number; remoteUrl: string | null; error: string | null; updatedAt: number };
export type Product = { id: string; name: string; slug: string; timezone: string; autoPublishOnDeploy: boolean; repository?: string };
export type Snapshot = { products: Product[]; entries: Entry[]; releases: Release[]; destinations: Destination[]; deliveries: Delivery[]; audiences: { id: string; name: string }[] };
type Result<T> = { ok: boolean; data?: T; error?: { code: string; message: string } };

export const KIND_LABEL: Record<Kind, string> = { feature: 'New', improvement: 'Improved', fix: 'Fixed', security: 'Security', internal: 'Internal' };
export const KINDS = Object.keys(KIND_LABEL) as Kind[];

/** Who recorded an entry. Entries from before authors were recorded fall back to their source. */
export function authorOf(entry: Pick<Entry, 'author' | 'sources'>): Author {
  if (entry.author) return entry.author;
  const source = entry.sources[0]?.type;
  if (source === 'github') return { type: 'github', name: 'GitHub' };
  if (source === 'krnl') return { type: 'krnl', name: 'KRNL OS' };
  if (source === 'mcp') return { type: 'agent', name: 'An agent' };
  return { type: 'person', name: 'Someone' };
}

/** A first draft from chosen changes: their most common type, one line each, grouped when the types differ. Internal changes stay out. */
export function draftFrom(entries: Entry[]): { kind: Kind; body: string } {
  const shown = entries.filter((e) => e.kind !== 'internal');
  const count = (k: Kind) => shown.filter((e) => e.kind === k).length;
  const kinds = KINDS.filter((k) => count(k) > 0);
  const kind = [...kinds].sort((a, b) => count(b) - count(a))[0] ?? 'improvement';
  const lines = (list: Entry[]) => list.map((e) => `- ${e.title}`).join('\n');
  const body = kinds.length > 1 ? kinds.map((k) => `## ${KIND_LABEL[k]}\n\n${lines(shown.filter((e) => e.kind === k))}`).join('\n\n') : lines(shown);
  return { kind, body };
}

/** A link from the linked product, only when it opens a web page. */
export const webHref = (value?: string | null) => (value && /^https?:\/\//i.test(value) ? value : undefined);

/** The changelog address a project name suggests, made the way what changed? makes one: lowercase letters and digits
 *  (accents dropped) with single hyphens between, at most 70 long. Empty when the name has none (a person types one then). */
export function changelogAddress(projectName: string) {
  const address = projectName.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70).replace(/-$/, '');
  return address.length >= 2 ? address : '';
}
/** Whether an address is one what changed? takes: 2 to 71 lowercase letters, digits and hyphens, starting with a letter or digit. */
export const validAddress = (value: string) => /^[a-z0-9][a-z0-9-]{1,70}$/.test(value);

export class CommandError extends Error {}

/** A product this project links, as `whatChanged.status` lists it. */
export type LinkedProduct = { productId: string; origin: string; name: string | null; slug: string | null };
/** What a linked product is called: its name, else its address, until what changed? has said. */
export const productLabel = (p: { name: string | null; slug: string | null }) => p.name ?? p.slug ?? 'Linked product';

/** Which linked product a screen shows: the one `?product=` names, else the first. */
export const PRODUCT_PARAM = 'product';

/**
 * One linked product's workspace, read through the project's own permissions. A project can link several (KOB-43):
 * `?product=` picks one, and links between these screens keep it.
 * Every write goes through the same Convex action, then the snapshot reloads so the screen shows what the service saved.
 */
export function useWhatChanged(projectId: Id<'projects'>, base: string) {
  const status = useQuery(api.whatChanged.status, { projectId });
  const command = useAction(api.whatChanged.command);
  const [params] = useSearchParams();
  const asked = params.get(PRODUCT_PARAM);
  const linkedProducts = status?.products ?? [];
  const current = linkedProducts.find((p) => p.productId === asked) ?? linkedProducts[0];
  const productId = current?.productId;
  const several = linkedProducts.length > 1;
  // Each answer is kept with the product it is for, so a switch never shows one product under another's name.
  const [loaded, setLoaded] = useState<{ productId: string; snapshot: Snapshot | null; error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  // The product on screen. A write to another one that finishes after a switch reloads nothing, so it can neither
  // cancel this product's answer in flight nor put its own over it.
  const shown = useRef(productId);
  useLayoutEffect(() => { shown.current = productId; }, [productId]);

  const call = useCallback(async <T,>(name: string, args: Record<string, unknown> = {}) => {
    const result = (await command({ projectId, productId, command: name, args })) as Result<T>;
    if (!result.ok) throw new CommandError(result.error?.message || 'The linked product refused that request.');
    return result.data as T;
  }, [command, projectId, productId]);

  const reload = useCallback(async () => {
    if (!productId || productId !== shown.current) return;
    const mine = ++generation.current;
    const current = () => mine === generation.current && productId === shown.current;
    try {
      const data = await call<Snapshot>('workspace.get');
      if (current()) setLoaded({ productId, snapshot: data, error: '' });
    } catch (e) {
      const error = e instanceof CommandError ? e.message : 'The linked product did not answer. Check it is available.';
      if (current()) setLoaded((was) => ({ productId, snapshot: was?.productId === productId ? was.snapshot : null, error }));
    }
  }, [call, productId]);

  useEffect(() => {
    if (!productId) return;
    const latest = generation;
    const onFocus = () => { if (document.visibilityState === 'visible') void reload(); };
    const first = setTimeout(() => void reload(), 0);
    document.addEventListener('visibilitychange', onFocus);
    const timer = setInterval(onFocus, 30_000);
    // Moving on invalidates any answer still in flight.
    return () => { clearTimeout(first); document.removeEventListener('visibilitychange', onFocus); clearInterval(timer); latest.current++; };
  }, [productId, reload]);

  /** Run one command, then reload. Throws a readable error for the caller to show. */
  const run = useCallback(async <T,>(name: string, args: Record<string, unknown> = {}) => {
    setBusy(true);
    try {
      const data = await call<T>(name, args);
      await reload();
      return data;
    } catch (e) {
      throw e instanceof CommandError ? e : new CommandError('The request did not finish. Check the saved state before trying again.');
    } finally { setBusy(false); }
  }, [call, reload]);

  const mine = loaded?.productId === productId ? loaded : null;
  const snapshot = mine?.snapshot ?? null;
  const product = snapshot?.products.find((p) => p.id === productId) ?? snapshot?.products[0];
  /** A link to `path` under these screens, for the product on screen when there is a choice. */
  const href = useCallback((path = '', query: Record<string, string> = {}) => {
    const search = new URLSearchParams({ ...query, ...(several && productId ? { [PRODUCT_PARAM]: productId } : {}) }).toString();
    return `${base}${path}${search ? `?${search}` : ''}`;
  }, [base, several, productId]);
  return { status, linkedProducts, current, snapshot, product, loadError: mine?.error ?? '', busy, run, call, reload, href };
}
export type WhatChanged = ReturnType<typeof useWhatChanged>;

const seenKey = (projectId: string) => `atlas.releases.seen.${projectId}`;
/** When this person last caught up on this project's log, kept on this device. */
export function useSeen(projectId: string) {
  const [seen, setSeen] = useState(() => { try { return Number(localStorage.getItem(seenKey(projectId))) || 0; } catch { return 0; } });
  const markSeen = useCallback(() => { const now = Date.now(); try { localStorage.setItem(seenKey(projectId), String(now)); } catch { /* private mode */ } setSeen(now); }, [projectId]);
  return { seen, markSeen };
}

/** The Releases view's groups, in order: each release sits in the one its state belongs to. */
export const RELEASE_GROUPS: { key: string; label: string; states: ReleaseState[] }[] = [
  { key: 'draft', label: 'Drafts', states: ['draft'] },
  { key: 'approved', label: 'Approved', states: ['approved'] },
  { key: 'scheduled', label: 'On the way', states: ['scheduled', 'publishing'] },
  { key: 'published', label: 'Sent', states: ['published'] },
];

/** The releases in their groups, newest first in each. Empty groups are left out. */
export function groupReleases(releases: Release[]) {
  const sorted = [...releases].sort((a, b) => (b.publishedAt || b.updatedAt) - (a.publishedAt || a.updatedAt));
  return RELEASE_GROUPS.map((g) => ({ ...g, items: sorted.filter((r) => g.states.includes(r.state)) })).filter((g) => g.items.length);
}

/** A release waits on the viewer only when it is approved and they are the one who can send it. */
export const releaseWaits = (r: Pick<Release, 'state'>, role: string | undefined) => r.state === 'approved' && role === 'publisher';

/** Whether a draft changed after its last approval, so it needs approving again before it can go. */
export const editedAfterApproval = (r: Pick<Release, 'approvedRevision' | 'revision' | 'state'>) =>
  r.approvedRevision !== null && r.approvedRevision !== r.revision && r.state === 'draft';

/** The one fact a release row says about where it is: edited after approval, when it went or goes, or its revision. */
export function releaseFact(r: Release) {
  if (editedAfterApproval(r)) return 'Edited after approval';
  if (r.state === 'published') return `Sent ${shortDate(r.publishedAt)}`;
  if (r.state === 'scheduled') return `Sends ${shortDate(r.scheduledAt)}`;
  if (r.state === 'publishing') return 'Sending';
  return `Revision ${r.revision}`;
}

/** Deliveries that need a person: failed, or timed out with no answer. */
export const needsLook = (d: Pick<Delivery, 'state'>) => d.state === 'failed' || d.state === 'needs_check';

/** The Deliveries view's groups, newest first in each; empty groups are left out. */
export function groupDeliveries(deliveries: Delivery[]) {
  const sorted = [...deliveries].sort((a, b) => b.updatedAt - a.updatedAt);
  return [
    { label: 'Needs a look', items: sorted.filter(needsLook) },
    { label: 'On the way', items: sorted.filter((d) => d.state === 'pending' || d.state === 'processing') },
    { label: 'Delivered', items: sorted.filter((d) => d.state === 'published') },
  ].filter((g) => g.items.length);
}

export const DELIVERY_LABEL: Record<Delivery['state'], string> = {
  published: 'Delivered',
  failed: 'Failed',
  needs_check: 'Needs checking',
  pending: 'Waiting',
  processing: 'Sending',
};

/** The filter fields of the log: the type of change, and text over the title, the body and who recorded it. */
export type LogFilter = { field: string; op: string; values: string[] };
export function entryMatches(e: Entry, filters: LogFilter[]) {
  return filters.every((f) => {
    if (f.field === 'kind') {
      const hit = f.values.includes(e.kind);
      return f.op === 'is not' || f.op === 'is none of' ? !hit : hit;
    }
    if (f.field === 'title') {
      const needle = (f.values[0] ?? '').trim().toLowerCase();
      return !needle || `${e.title} ${e.body} ${authorOf(e).name}`.toLowerCase().includes(needle);
    }
    return true;
  });
}

/** Entries newest first, in day groups ("Today", "Yesterday", a weekday, then a date). */
export function groupByDay(entries: Entry[], now = Date.now()) {
  const sorted = [...entries].sort((a, b) => b.occurredAt - a.occurredAt || b.createdAt - a.createdAt);
  const groups: { label: string; items: Entry[] }[] = [];
  for (const e of sorted) {
    const label = dayLabel(e.occurredAt, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(e);
    else groups.push({ label, items: [e] });
  }
  return groups;
}

export function ago(value: number, now = Date.now()) {
  const minutes = Math.round((now - value) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(value);
}
export const shortDate = (value: number | null) => (value ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(value) : 'Not yet');
export function dayLabel(value: number, now = Date.now()) {
  const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const diff = Math.round((day(now) - day(value)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return new Intl.DateTimeFormat('en-GB', { weekday: 'long' }).format(value);
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }).format(value);
}

/** The word for where a release is, beside its revision in the header. */
export function releaseState(release: Release | null, approved: boolean) {
  if (!release) return 'New draft';
  if (release.state === 'published') return 'Sent';
  if (release.state === 'publishing') return 'Sending';
  if (release.state === 'scheduled') return 'Scheduled';
  return approved ? 'Approved' : 'Draft';
}

/** One line saying what the project's repositories send to the log, for the GitHub dialog's description. */
export function feedSummary(repos: { mode: string }[], log: string) {
  const sending = repos.filter((r) => r.mode !== 'off').length;
  if (!repos.length) return 'No repository is connected to this project';
  if (!sending) return `Nothing sent to ${log} yet`;
  return `${sending} of ${repos.length} ${repos.length === 1 ? 'repository sends' : 'repositories send'} to ${log}`;
}
