import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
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
/** Status tones only: orange is for what waits on you, and teal, orange and pink are for database options. */
export const KIND_TONE: Record<Kind, 'review' | 'done' | 'neutral' | 'blocked' | 'info'> = { feature: 'review', improvement: 'done', fix: 'neutral', security: 'blocked', internal: 'info' };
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

export function uncertainReleaseCommand(error: unknown) {
  return error instanceof ConvexError
    && typeof error.data === 'object' && error.data !== null
    && 'code' in error.data && error.data.code === 'outcome_unknown';
}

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
      if (uncertainReleaseCommand(e)) throw new CommandError('The linked product may have acted. Check its saved state before trying again.');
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

export const unlinkUnconfirmed = 'Could not confirm whether the product was unlinked. Check the linked products before trying again.';
