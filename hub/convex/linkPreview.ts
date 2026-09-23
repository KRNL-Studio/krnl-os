"use node";

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch } from 'undici';
import { v } from 'convex/values';
import { action } from './_generated/server';
import { internal } from './_generated/api';

const MAX_HTML = 512_000;

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (isIP(address) !== 6) return false;
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return publicAddress(lower.slice(7));
  // Only globally routable unicast addresses. This excludes loopback, ULA,
  // link-local, multicast, mapped and other special-purpose address space.
  return /^[23][0-9a-f]{3}:/.test(lower) && !lower.startsWith('2001:db8:');
}

function pageUrl(raw: string) {
  if (raw.length > 2_000) throw new Error('Link is too long');
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    (url.port && !['80', '443'].includes(url.port))) throw new Error('Use a public web URL');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || /\.(localhost|local|internal|test|invalid)$/.test(host)) {
    throw new Error('Use a public web URL');
  }
  return url;
}

function decode(value: string) {
  return value.replace(/&#(x[\da-f]+|\d+);?/gi, (_, code: string) => {
    const point = code.startsWith('x') ? parseInt(code.slice(1), 16) : parseInt(code, 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
  }).replace(/&(amp|quot|apos|lt|gt|nbsp);/gi, (_, entity: string) =>
    ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' })[entity.toLowerCase() as 'amp'] ?? '');
}

function meta(html: string, key: string) {
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs: Record<string, string> = {};
    for (const attr of match[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attrs[attr[1].toLowerCase()] = attr[2] ?? attr[3] ?? attr[4];
    }
    if ((attrs.property ?? attrs.name ?? '').toLowerCase() === key) return decode(attrs.content ?? '');
  }
  return '';
}

export const fetchPreview = action({
  args: { boardId: v.id('boards'), url: v.string() },
  returns: v.object({ title: v.string(), description: v.string(), host: v.string(), url: v.string(), image: v.string() }),
  handler: async (ctx, { boardId, url: raw }) => {
    if (!(await ctx.runQuery(internal.boards.canPreview, { boardId }))) throw new Error('Board not available');
    const url = pageUrl(raw);
    const addresses = await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some((a) => !publicAddress(a.address))) throw new Error('Link does not resolve to a public address');

    // Pin the validated address for the connection to prevent a second DNS
    // lookup from resolving the same host to an internal address.
    const selected = addresses[0];
    const dispatcher = new Agent({ connect: {
      lookup: (_host, options, callback) => options.all
        ? callback(null, [selected])
        : callback(null, selected.address, selected.family),
    } });
    let html = '';
    try {
      const response = await fetch(url, {
        dispatcher, redirect: 'manual', signal: AbortSignal.timeout(5_000),
        headers: { accept: 'text/html', 'user-agent': 'AtlasLinkPreview/1.0' },
      });
      if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/html')) throw new Error('No page preview available');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('No page preview available');
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_HTML) { await reader.cancel(); break; }
        chunks.push(value);
      }
      html = new TextDecoder().decode(Buffer.concat(chunks));
    } catch {
      throw new Error('No page preview available');
    } finally {
      await dispatcher.close();
    }
    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
    const title = (meta(html, 'og:title') || decode(titleTag.replace(/<[^>]+>/g, '')) || url.hostname).trim().slice(0, 180);
    const description = (meta(html, 'og:description') || meta(html, 'description')).trim().slice(0, 300);
    let image = '';
    const rawImage = meta(html, 'og:image') || meta(html, 'twitter:image');
    if (rawImage) {
      try {
        const resolved = pageUrl(new URL(rawImage, url).href);
        if (resolved.protocol === 'https:' && resolved.hostname === url.hostname && !isIP(resolved.hostname)) image = resolved.href;
      } catch { /* Ignore unsafe image URLs. */ }
    }
    return { title, description, host: url.hostname, url: url.href, image };
  },
});
