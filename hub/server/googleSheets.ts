// Public Sheets only. Every request URL is constructed here; caller URLs are never fetched.
export const SHEET_LIMIT = 20 * 1024 * 1024;
export const SHEET_TIMEOUT = 20_000;
export const PRIVATE_SHEET =
  "This sheet isn't shared. In Google Sheets choose Share → Anyone with the link → Viewer, or download it as CSV and import that.";
export type SheetTab = { gid: string; name: string };
export class SheetError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
const badLink = () => new SheetError('bad_request', 'Paste a Google Sheets link from docs.google.com/spreadsheets/d/…');
function gidFor(value: string) {
  if (!/^\d{1,10}$/.test(value)) throw new SheetError('bad_request', 'Use a valid sheet tab ID.');
  return String(Number(value));
}
export function parseSheetLink(link: string) {
  if (typeof link !== 'string' || link.length > 2000) throw badLink();
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    throw badLink();
  }
  const path = /^\/spreadsheets\/d\/([A-Za-z0-9_-]{1,200})(?:\/|$)/.exec(url.pathname);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'docs.google.com' ||
    url.port ||
    url.username ||
    url.password ||
    !path ||
    path[1] === 'e'
  )
    throw badLink();
  const gid = new URLSearchParams(url.hash.slice(1)).get('gid') ?? url.searchParams.get('gid');
  return { id: path[1], ...(gid !== null ? { gid: gidFor(gid) } : {}) };
}
export function sheetExportUrl(id: string, gid: string) {
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`;
}
function allowed(url: URL) {
  return (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    (url.hostname === 'docs.google.com' || url.hostname.endsWith('.googleusercontent.com'))
  );
}
const unshared = () => new SheetError('forbidden', PRIVATE_SHEET);
async function boundedText(response: Response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > SHEET_LIMIT) {
    await response.body?.cancel();
    throw new SheetError('bad_request', 'This sheet is too big. Export at most 20 MB at a time.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SHEET_LIMIT) {
        await reader.cancel();
        throw new SheetError('bad_request', 'This sheet is too big. Export at most 20 MB at a time.');
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    reader.releaseLock();
  }
}
async function request(url: string, signal: AbortSignal, fetcher: typeof fetch) {
  let current = new URL(url);
  for (let i = 0; i <= 5; i++) {
    if (!allowed(current)) throw new SheetError('bad_request', 'Google returned an unsupported redirect.');
    const response = await fetcher(current.href, { redirect: 'manual', signal, credentials: 'omit' });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new SheetError('bad_request', 'Google returned an invalid redirect.');
      const next = new URL(location, current);
      if (next.hostname === 'accounts.google.com') throw unshared();
      if (!allowed(next)) throw new SheetError('bad_request', 'Google returned an unsupported redirect.');
      current = next;
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw unshared();
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      throw new SheetError('not_found', 'This sheet or tab was deleted or could not be found.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SheetError('bad_request', 'Google could not export this sheet. Try again or download a CSV.');
    }
    const text = await boundedText(response);
    const type = response.headers.get('content-type') ?? '';
    if (
      (/text\/html/i.test(type) || /^\s*(?:<!doctype\s+html|<html\b|<form\b|<title\b)/i.test(text)) &&
      /<(?:form|title)[^>]*>[\s\S]{0,2000}(?:ServiceLogin|Sign in|sign-in)|accounts\.google\.com\/ServiceLogin/i.test(
        text,
      )
    )
      throw unshared();
    return { text, type };
  }
  throw new SheetError('bad_request', 'Google returned too many redirects.');
}
async function timed<T>(work: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new SheetError('timeout', 'Google took too long. Try again or download a CSV.'));
        }, SHEET_TIMEOUT);
      }),
    ]);
  } catch (e) {
    if (controller.signal.aborted)
      throw new SheetError('timeout', 'Google took too long. Try again or download a CSV.');
    if (e instanceof SheetError) throw e;
    throw new SheetError('bad_request', 'Could not reach Google Sheets. Try again or download a CSV.');
  } finally {
    clearTimeout(timer);
  }
}
function entities(text: string) {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, entity: string) => {
    if (entity.startsWith('#')) {
      const n = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return (
      ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[entity.toLowerCase()] ?? all
    );
  });
}
export function parseSheetTabs(html: string): SheetTab[] {
  const tabs = new Map<string, SheetTab>();
  // Google's HTML view emits items.push({name:"…", pageUrl:"…", gid:"…"}).
  // Decode string literals as JSON; never execute the page's JavaScript or use its URLs.
  for (const m of html.matchAll(
    /items\.push\(\{\s*name:\s*("(?:\\.|[^"\\])*"),\s*pageUrl:\s*"(?:\\.|[^"\\])*",\s*gid:\s*"(\d{1,10})"/g,
  )) {
    try {
      const name: unknown = JSON.parse(m[1].replace(/\\x([\da-f]{2})/gi, '\\u00$1'));
      if (typeof name === 'string') tabs.set(m[2], { gid: gidFor(m[2]), name: name.slice(0, 200) });
    } catch {
      /* Changed public markup: use the fallback below. */
    }
  }
  for (const m of html.matchAll(
    /<a\b[^>]*href=["'][^"']*[?&](?:amp;)?gid=(\d{1,10})[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    const name = entities(m[2].replace(/<[^>]+>/g, '').trim()).slice(0, 200);
    if (name && !tabs.has(m[1])) tabs.set(m[1], { gid: gidFor(m[1]), name });
  }
  return [...tabs.values()].slice(0, 200);
}
export async function sheetTabs(link: string, fetcher: typeof fetch = fetch) {
  const sheet = parseSheetLink(link);
  return timed(async (signal) => {
    const { text } = await request(`https://docs.google.com/spreadsheets/d/${sheet.id}/htmlview`, signal, fetcher);
    const tabs = parseSheetTabs(text);
    const gid = sheet.gid ?? tabs[0]?.gid ?? '0';
    return {
      id: sheet.id,
      gid,
      tabs: tabs.length ? tabs : [{ gid, name: sheet.gid ? 'Linked tab' : 'First tab' }],
      note: tabs.length
        ? ''
        : `Google did not list the tabs. Using the ${sheet.gid ? 'linked' : 'first'} tab; paste a link to another tab to select it.`,
    };
  });
}
export async function sheetCsv(link: string, tab?: string, fetcher: typeof fetch = fetch) {
  const sheet = parseSheetLink(link);
  if (tab !== undefined && (typeof tab !== 'string' || !tab.length || tab.length > 200))
    throw new SheetError('bad_request', 'Use a tab name or ID.');
  return timed(async (signal) => {
    let gid = sheet.gid ?? '0';
    if (tab !== undefined && /^\d+$/.test(tab)) gid = gidFor(tab);
    else if (tab !== undefined || sheet.gid === undefined) {
      const { text } = await request(`https://docs.google.com/spreadsheets/d/${sheet.id}/htmlview`, signal, fetcher);
      const tabs = parseSheetTabs(text);
      if (tab === undefined) gid = tabs[0]?.gid ?? '0';
      else {
        const matches = tabs.filter((t) => t.name.toLowerCase() === tab.toLowerCase());
        if (matches.length !== 1)
          throw new SheetError('bad_request', 'That tab was not found. Use its tab ID or paste its link.');
        gid = matches[0].gid;
      }
    }
    const result = await request(sheetExportUrl(sheet.id, gid), signal, fetcher);
    if (/text\/html/i.test(result.type) || /^\s*(?:<!doctype\s+html|<html\b)/i.test(result.text)) throw unshared();
    return { id: sheet.id, gid, csv: result.text };
  });
}
