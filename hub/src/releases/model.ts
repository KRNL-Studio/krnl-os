import { useCallback, useEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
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
export type Product = { id: string; name: string; slug: string; timezone: string; autoPublishOnDeploy: boolean };
export type Snapshot = { products: Product[]; entries: Entry[]; releases: Release[]; destinations: Destination[]; deliveries: Delivery[]; audiences: { id: string; name: string }[] };
type Result<T> = { ok: boolean; data?: T; error?: { code: string; message: string } };

export const KIND_LABEL: Record<Kind, string> = { feature: 'New', improvement: 'Improved', fix: 'Fixed', security: 'Security', internal: 'Internal' };
export const KIND_TONE: Record<Kind, 'review' | 'teal' | 'orange' | 'blocked' | 'info'> = { feature: 'review', improvement: 'teal', fix: 'orange', security: 'blocked', internal: 'info' };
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

/**
 * The linked product's workspace, read through the project's own permissions.
 * Every write goes through the same Convex action, then the snapshot reloads so the screen shows what the service saved.
 */
export function useWhatChanged(projectId: Id<'projects'>) {
  const status = useQuery(api.whatChanged.status, { projectId });
  const command = useAction(api.whatChanged.command);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const linked = !!status?.linked;
  const generation = useRef(0);

  const call = useCallback(async <T,>(name: string, args: Record<string, unknown> = {}) => {
    const result = (await command({ projectId, command: name, args })) as Result<T>;
    if (!result.ok) throw new CommandError(result.error?.message || 'The linked product refused that request.');
    return result.data as T;
  }, [command, projectId]);

  const reload = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const data = await call<Snapshot>('workspace.get');
      if (mine === generation.current) { setSnapshot(data); setLoadError(''); }
    } catch (e) {
      if (mine === generation.current) setLoadError(e instanceof CommandError ? e.message : 'The linked product did not answer. Check it is available.');
    }
  }, [call]);

  useEffect(() => {
    if (!linked) return;
    const latest = generation;
    const onFocus = () => { if (document.visibilityState === 'visible') void reload(); };
    const first = setTimeout(() => void reload(), 0);
    document.addEventListener('visibilitychange', onFocus);
    const timer = setInterval(onFocus, 30_000);
    // Moving on invalidates any answer still in flight.
    return () => { clearTimeout(first); document.removeEventListener('visibilitychange', onFocus); clearInterval(timer); latest.current++; };
  }, [linked, status?.productId, reload]);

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

  const product = snapshot?.products.find((p) => p.id === status?.productId) ?? snapshot?.products[0];
  return { status, snapshot, product, loadError, busy, run, call, reload };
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
