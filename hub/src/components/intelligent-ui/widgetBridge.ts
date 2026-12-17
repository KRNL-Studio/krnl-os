/**
 * The Tier 2 widget bridge: how a sandboxed widget and the KRNL page talk.
 *
 * A widget is HTML an agent wrote. It runs in `<iframe sandbox="allow-scripts">` (an opaque origin: no
 * cookies, no storage, no access to the page), inside KRNL's own sandbox document (`/widget-sandbox.html`,
 * built by `buildSandboxDocument`), under a Content-Security-Policy that allows no network at all.
 *
 * The page and the widget share one private channel, a `MessagePort`, handed over exactly once:
 *
 *  1. The frame's first `load` is KRNL's sandbox document, never widget code (the widget's markup has not
 *     been sent yet). The host posts `connect` to that window with one end of a fresh `MessageChannel`.
 *  2. The sandbox takes the first `connect` from its parent, stops listening to window messages, and says
 *     `ready` over the port. The host answers with `init`: the widget's markup, theme and declared reads.
 *  3. From then on everything goes over the port and nothing else is listened to. A second `ready`, any
 *     request before `ready`, and anything without this mount's nonce are ignored. A second `load` means
 *     the frame navigated away: the host closes the port and stops the widget.
 *
 * The host delivers only the reads the manifest declares, and an action only when the manifest grants
 * it, for the database and properties the grant names. An update may only touch a row that was in the
 * last reads sent and is still in the live ones. Every granted action waits for the person to confirm it
 * in a Kernel dialog, and is checked again, against the data of that moment, after they confirm.
 *
 * Everything here is plain functions, so the security rules are unit-tested without a browser.
 */
import { ConvexError } from 'convex/values';
import { LIMITS, MUTATING_ACTIONS, matchUrlGrant, validateUiAction, type UiAction, type UiWidgetDefinitionV1, type UiWidgetManifestV1 } from './schema';
import type { RowIdMap, WidgetReadPayload } from './resolve';

export const BRIDGE_PROTOCOL = 'krnl-widget/1';

/**
 * The policy every widget runs under: no network, no frames, no forms, no <base>, inline code only. The
 * sandbox document carries it as a <meta>; the server should send it as a header too (below).
 */
export const WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

/** Where the sandbox document is served from (public/widget-sandbox.html). */
export const WIDGET_SANDBOX_PATH = '/widget-sandbox.html';

/**
 * The headers the server must send for `WIDGET_SANDBOX_PATH`, and the only Content-Security-Policy it
 * may send there (Phase 2B: krnl-api for the desktop and self-hosted app, and vercel.json with
 * shared/securityHeaders.ts for the hosted one). The site-wide policy says `script-src 'self'`, which
 * blocks every inline script, so served under it the sandbox never starts and every widget shows its
 * "could not start" card. Two policies would both be enforced, so the site-wide one must be left off this
 * path, the way it is left off `/api/devmode/frame`.
 *
 * `frame-ancestors 'self'` keeps other sites from framing it, and the `sandbox` directive keeps the
 * document in an opaque origin even when it is opened on its own, outside the iframe.
 */
export const WIDGET_SANDBOX_RESPONSE_HEADERS = {
  'Content-Security-Policy': `${WIDGET_CSP}; frame-ancestors 'self'; sandbox allow-scripts`,
  'X-Frame-Options': 'SAMEORIGIN',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache',
} as const;

/** The iframe's sandbox. Never add allow-same-origin: with allow-scripts it would undo the sandbox. */
export const WIDGET_SANDBOX = 'allow-scripts';

export const clampHeight = (h: unknown, fallback: number = LIMITS.minWidgetHeight * 3) => {
  const n = typeof h === 'number' && Number.isFinite(h) ? h : fallback;
  return Math.min(LIMITS.maxWidgetHeight, Math.max(LIMITS.minWidgetHeight, Math.round(n)));
};

/** A fresh nonce for one mount: 128 random bits from the platform's CSPRNG, as hex. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------------------------------------
// Theme

export type WidgetTheme = { mode: 'light' | 'dark'; tokens: Record<string, string> };

/** The Kernel tokens a widget may style itself with. Values are read live from the page. */
export const THEME_TOKENS = [
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--muted',
  '--muted-foreground',
  '--border',
  '--input',
  '--ring',
  '--primary',
  '--primary-fill',
  '--primary-foreground',
  '--accent',
  '--accent-foreground',
  '--brand',
  '--accent-500',
  '--accent-50',
  '--raised',
  '--paper',
  '--ink-50',
  '--ink-100',
  '--ink-200',
  '--ink-300',
  '--ink-400',
  '--ink-500',
  '--ink-600',
  '--ink-700',
  '--ink-800',
  '--ink-900',
  '--success-fg',
  '--success-bg',
  '--warning-fg',
  '--warning-bg',
  '--danger-fg',
  '--danger-bg',
  '--info-fg',
  '--info-bg',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
] as const;

/**
 * Type and font tokens. The CSP allows no font downloads, so the faces resolve to Geist where it is
 * installed and to the system face otherwise; sizes are the app's type scale.
 */
export const STATIC_TOKENS: Record<string, string> = {
  '--font-sans': "'Geist Variable', 'Geist', ui-sans-serif, system-ui, sans-serif",
  '--font-mono': "'Geist Mono Variable', 'Geist Mono', ui-monospace, 'SF Mono', Menlo, monospace",
  '--text-2xs': '0.6875rem',
  '--text-xs': '0.75rem',
  '--text-sm': '0.8125rem',
  '--text-md': '0.9375rem',
  '--text-lg': '1.0625rem',
  '--text-xl': '1.25rem',
  '--text-2xl': '1.75rem',
  '--radius-md': '7px',
  '--radius-xl': '10px',
};

/** Reads the page's current theme. Works without the app's ThemeProvider (previews, embeds). */
export function readTheme(doc: Document = document): WidgetTheme {
  const root = doc.documentElement;
  const style = doc.defaultView?.getComputedStyle(root);
  const tokens: Record<string, string> = { ...STATIC_TOKENS };
  for (const name of THEME_TOKENS) {
    const v = style?.getPropertyValue(name).trim();
    if (v) tokens[name] = v;
  }
  return { mode: root.classList.contains('dark') ? 'dark' : 'light', tokens };
}

/** Only `--name: value` pairs that cannot close the rule or the style element. */
const SAFE_TOKEN_NAME = /^--[a-z0-9-]{1,40}$/;
const SAFE_TOKEN_VALUE = /^[^;{}<>\\]{1,200}$/;
export function themeCss(theme: WidgetTheme): string {
  const decls = Object.entries(theme.tokens)
    .filter(([k, v]) => SAFE_TOKEN_NAME.test(k) && SAFE_TOKEN_VALUE.test(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
  return `:root{${decls};color-scheme:${theme.mode === 'dark' ? 'dark' : 'light'}}`;
}

// ---------------------------------------------------------------------------------------------------------
// The sandbox document

/**
 * The script KRNL's sandbox document runs before any widget code. It waits for the one `connect` from its
 * parent, then talks only over the port it was given, and defines `window.krnlWidget`:
 *
 *   krnlWidget.onData(fn)          fn(reads) now (if delivered) and on every change
 *   krnlWidget.onTheme(fn)         fn({ mode, tokens }) on every theme change
 *   krnlWidget.getData()           the latest reads, or null
 *   krnlWidget.requestAction(a)    Promise of { ok, error? } once the person answers
 *   krnlWidget.resize(px)          ask for a height; the host clamps it to 80..1600
 *
 * On `init` it adds the widget's markup to the body and runs its inline scripts in order (scripts parsed
 * from markup never run on their own). It reports the document's height whenever it changes.
 */
export const SANDBOX_RUNTIME = `(function(){
"use strict";
["RTCPeerConnection","webkitRTCPeerConnection","mozRTCPeerConnection","RTCDataChannel"].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false});}catch(e){}});
var P=${JSON.stringify(BRIDGE_PROTOCOL)},N=null,port=null,started=false,reads=null,dataFns=[],themeFns=[],waiting=Object.create(null),seq=0,lastH=0;
var own=Object.prototype.hasOwnProperty;
function send(type,body){if(!port)return;var m={protocol:P,nonce:N,type:type};if(body)for(var k in body)if(own.call(body,k))m[k]=body[k];try{port.postMessage(m)}catch(e){}}
function each(fns,v){for(var i=0;i<fns.length;i++)try{fns[i](v)}catch(e){console.error(e)}}
function applyTheme(t){if(!t||typeof t!=="object")return;var s=document.getElementById("krnl-theme");if(s&&typeof t.css==="string")s.textContent=t.css;document.documentElement.setAttribute("data-theme",t.mode==="dark"?"dark":"light");each(themeFns,{mode:t.mode,tokens:t.tokens});}
function report(h){h=Math.ceil(h);if(!port||Math.abs(h-lastH)<2)return;lastH=h;send("resize",{height:h});}
function measure(){report(document.documentElement.scrollHeight);}
function mount(html){var t=document.createElement("template");t.innerHTML=typeof html==="string"?html:"";document.body.appendChild(t.content);var old=document.body.querySelectorAll("script");for(var i=0;i<old.length;i++){var o=old[i],s=document.createElement("script");for(var j=0;j<o.attributes.length;j++)s.setAttribute(o.attributes[j].name,o.attributes[j].value);s.text=o.text;o.parentNode.replaceChild(s,o);}try{document.dispatchEvent(new Event("DOMContentLoaded",{bubbles:true}));window.dispatchEvent(new Event("load"));}catch(e){}}
function onPort(e){var m=e.data;if(!m||typeof m!=="object"||m.protocol!==P||m.nonce!==N)return;
if(m.type==="init"){if(started)return;started=true;applyTheme(m.theme);reads=m.reads;mount(m.html);measure();return;}
if(!started)return;
if(m.type==="data"){reads=m.reads;each(dataFns,reads);}
else if(m.type==="theme")applyTheme(m.theme);
else if(m.type==="actionResult"&&typeof m.requestId==="string"&&own.call(waiting,m.requestId)){var w=waiting[m.requestId];delete waiting[m.requestId];w({ok:m.ok===true,error:typeof m.error==="string"?m.error:undefined});}}
function onConnect(e){if(port||e.source!==parent)return;var m=e.data;if(!m||typeof m!=="object"||m.protocol!==P||m.type!=="connect"||typeof m.nonce!=="string"||!/^[0-9a-f]{32}$/.test(m.nonce)||!e.ports||e.ports.length!==1)return;
window.removeEventListener("message",onConnect);N=m.nonce;port=e.ports[0];port.onmessage=onPort;send("ready");}
window.addEventListener("message",onConnect);
var api={
onData:function(fn){if(typeof fn==="function"){dataFns.push(fn);if(reads)fn(reads);}},
onTheme:function(fn){if(typeof fn==="function")themeFns.push(fn);},
getData:function(){return reads;},
requestAction:function(action){var id="a"+(++seq);return new Promise(function(res){if(!started){res({ok:false,error:"The widget is not connected yet."});return;}waiting[id]=res;send("requestAction",{requestId:id,action:action});});},
resize:function(h){if(typeof h==="number")report(h);}
};
Object.freeze(api);
Object.defineProperty(window,"krnlWidget",{value:api,writable:false,configurable:false});
if(typeof ResizeObserver==="function")new ResizeObserver(measure).observe(document.documentElement);
})();`;

/** The base look every widget starts from: Kernel tokens, Geist, hairlines, no shadows. */
const BASE_CSS = `*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent}
body{font-family:var(--font-sans);font-size:var(--text-sm);line-height:1.4;color:var(--foreground);-webkit-font-smoothing:antialiased}
.mono,code,kbd,samp{font-family:var(--font-mono);font-variant-numeric:tabular-nums}`;

/**
 * KRNL's sandbox document: the CSP first (so it covers everything after it), an empty theme, the runtime.
 * It holds no widget code and no nonce; both arrive over the port. public/widget-sandbox.html is exactly
 * this (a test keeps them equal), and the srcdoc fallback (`sandboxSrc={null}`) uses it too. A widget
 * cannot loosen the CSP: a second policy can only add restrictions.
 */
export function buildSandboxDocument(): string {
  return `<!doctype html>
<html data-theme="light">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>KRNL widget</title>
<style id="krnl-theme"></style>
<style>${BASE_CSS}</style>
<script>${SANDBOX_RUNTIME}</script>
</head>
<body></body>
</html>
`;
}

/** 32-bit FNV-1a, as hex: enough to tell two versions of a widget apart, not a security check. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * A key that changes whenever the widget does: its id, slug, version, manifest or markup. Mounts are keyed
 * by it, so a replaced definition gets a fresh frame, nonce and port, and any question it was asking is
 * dropped with the old mount.
 */
export function widgetDefinitionKey(definition: UiWidgetDefinitionV1): string {
  const { id, manifest, htmlBundle } = definition;
  return `${id}:${manifest.slug}:${manifest.version}:${fnv1a(JSON.stringify(manifest))}${fnv1a(htmlBundle)}`;
}

// ---------------------------------------------------------------------------------------------------------
// Messages

type Envelope = { protocol: typeof BRIDGE_PROTOCOL; nonce: string };
export type WidgetReadsRecord = Record<string, WidgetReadPayload | null>;

/** Posted once to the frame's window, with the port. Everything else goes over the port. */
export type ConnectMessage = Envelope & { type: 'connect' };

export type HostMessage =
  | (Envelope & { type: 'init'; html: string; reads: WidgetReadsRecord; theme: WidgetTheme & { css: string } })
  | (Envelope & { type: 'data'; reads: WidgetReadsRecord })
  | (Envelope & { type: 'theme'; theme: WidgetTheme & { css: string } })
  | (Envelope & { type: 'actionResult'; requestId: string; ok: boolean; error?: string });

export type WidgetMessage =
  | { type: 'ready' }
  | { type: 'resize'; height: number }
  | { type: 'requestAction'; requestId: string; action: unknown };

export const connectMessage = (nonce: string): ConnectMessage => ({ protocol: BRIDGE_PROTOCOL, nonce, type: 'connect' });

/**
 * The message, if it is well formed and carries this mount's nonce: right protocol, a known type with
 * well-formed fields. Anything else is null and is dropped without a reply. Only port messages reach
 * this; the port itself is what says which frame sent them.
 */
export function acceptWidgetMessage(data: unknown, nonce: string): WidgetMessage | null {
  const m = data as Record<string, unknown> | null;
  if (!m || typeof m !== 'object' || m.protocol !== BRIDGE_PROTOCOL) return null;
  if (typeof m.nonce !== 'string' || !timingSafeEqual(m.nonce, nonce)) return null;
  switch (m.type) {
    case 'ready':
      return { type: 'ready' };
    case 'resize':
      return typeof m.height === 'number' && Number.isFinite(m.height) ? { type: 'resize', height: m.height } : null;
    case 'requestAction':
      return typeof m.requestId === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(m.requestId)
        ? { type: 'requestAction', requestId: m.requestId, action: m.action }
        : null;
    default:
      return null;
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------------------------------------
// Permission

export type ActionDecision = { allowed: true; action: UiAction } | { allowed: false; reason: string };

/**
 * The rows a widget may update: `delivered`, the row ids in the last reads sent to it, and `eligible`,
 * the row ids in the reads computed from the live data now. A row must be in both.
 */
export type RowAccess = { delivered: RowIdMap; eligible: RowIdMap };

/** The row ids in a set of reads, per database, from the rows reads. */
export function deliveredRowIdsOf(reads: WidgetReadsRecord): RowIdMap {
  const out: RowIdMap = new Map();
  for (const key of Object.keys(reads)) {
    const read = reads[key];
    if (read?.kind !== 'rows') continue;
    let ids = out.get(read.database.id);
    if (!ids) out.set(read.database.id, (ids = new Set()));
    for (const row of read.rows) ids.add(row.id);
  }
  return out;
}

const NO_ROWS: RowAccess = { delivered: new Map(), eligible: new Map() };

/**
 * Whether the manifest grants this action. The action returned is the one to run: for a link, the
 * canonical URL the grant covers, never the string the widget sent.
 */
export function authorizeWidgetAction(manifest: UiWidgetManifestV1, raw: unknown, rows: RowAccess = NO_ROWS): ActionDecision {
  const checked = validateUiAction(raw);
  if (!checked.ok) return { allowed: false, reason: 'The widget asked for an action KRNL does not understand.' };
  const action = checked.value;
  const grants = manifest.allowedActions.filter((g) => g.type === action.type);
  if (!grants.length) return { allowed: false, reason: `This widget is not allowed to ${actionVerb(action)}.` };
  if (action.type === 'open_url') {
    for (const g of grants) {
      if (g.type !== 'open_url') continue;
      const url = matchUrlGrant(g.urlPrefixes, action.url);
      if (url) return { allowed: true, action: { type: 'open_url', url } };
    }
    return { allowed: false, reason: 'This widget is not allowed to open that link.' };
  }
  const grant = grants.find((g) => g.type !== 'open_url' && g.databaseId === action.databaseId);
  if (!grant || grant.type === 'open_url') return { allowed: false, reason: 'This widget is not allowed to change that database.' };
  const keys = Object.keys(action.values ?? {});
  if (keys.some((k) => !grant.propertyIds.includes(k))) return { allowed: false, reason: 'This widget is not allowed to change those fields.' };
  if (action.type === 'db_row_update') {
    if (!rows.delivered.get(action.databaseId)?.has(action.rowId)) return { allowed: false, reason: 'This widget can only change rows it was shown.' };
    if (!rows.eligible.get(action.databaseId)?.has(action.rowId))
      return { allowed: false, reason: 'That row is no longer in what this widget reads, so it was not changed.' };
  }
  return { allowed: true, action };
}

export const isMutating = (action: UiAction) => MUTATING_ACTIONS.includes(action.type);

export function actionVerb(action: Pick<UiAction, 'type'>): string {
  return action.type === 'db_row_create' ? 'add rows' : action.type === 'db_row_update' ? 'change rows' : 'open links';
}

// ---------------------------------------------------------------------------------------------------------
// The host side, without React

export type WidgetHostOptions = {
  manifest: UiWidgetManifestV1;
  nonce: string;
  /** The widget's markup, sent once in `init`. */
  htmlBundle: string;
  /** Sends a message over the port. */
  post: (message: HostMessage) => void;
  /** The reads computed from the live data now. */
  getReads: () => WidgetReadsRecord;
  getTheme: () => WidgetTheme;
  /** Asks the person. Resolves true to go ahead. */
  confirm: (action: UiAction) => Promise<boolean>;
  execute: (action: UiAction) => Promise<void> | void;
  onResize: (height: number) => void;
  /** Called once, when the widget has said it is ready and has its markup. */
  onReady?: () => void;
  /** Called with each refused action, for a toast or a log. */
  onRefused?: (reason: string) => void;
};

export const NOT_READY = 'The widget is not connected yet.';
export const BUSY = 'Another request is waiting for an answer.';

/** What a widget hears when its action failed. A ConvexError's `message` is its data as JSON, so this reads the data. */
function failureText(e: unknown): string {
  const failed = 'The action failed.';
  if (e instanceof ConvexError) {
    const d = e.data as { message?: unknown } | string | undefined;
    const said = typeof d === 'string' ? d : d?.message;
    return typeof said === 'string' && said ? said.slice(0, 200) : failed;
  }
  return e instanceof Error && e.message ? e.message.slice(0, 200) : failed;
}

/**
 * The host's handler for port messages. One action waits for an answer at a time; another asked
 * meanwhile is refused, so a widget cannot stack dialogs. After `close` (unmount, a new definition, the
 * frame navigating away) nothing is sent and nothing runs, even an action the person already confirmed.
 */
export function createWidgetHost(o: WidgetHostOptions) {
  let ready = false;
  let busy = false;
  let closed = false;
  let delivered: RowIdMap = new Map();
  let lastCss = '';
  const base = { protocol: BRIDGE_PROTOCOL, nonce: o.nonce } as const;
  const themed = (theme: WidgetTheme) => {
    const t = { ...theme, css: themeCss(theme) };
    lastCss = t.css;
    return t;
  };
  const post = (message: HostMessage) => {
    if (!closed) o.post(message);
  };
  const reply = (requestId: string, ok: boolean, error?: string) => post({ ...base, type: 'actionResult', requestId, ok, error });
  const authorize = (raw: unknown) => authorizeWidgetAction(o.manifest, raw, { delivered, eligible: deliveredRowIdsOf(o.getReads()) });
  /** Sends the live reads and remembers exactly which rows they held. */
  const readsToSend = () => {
    const reads = o.getReads();
    delivered = deliveredRowIdsOf(reads);
    return reads;
  };

  async function handle(data: unknown): Promise<void> {
    if (closed) return;
    const message = acceptWidgetMessage(data, o.nonce);
    if (!message) return;
    if (message.type === 'ready') {
      // One handshake per mount: a second `ready` is not a reason to send the markup again.
      if (ready) return;
      ready = true;
      post({ ...base, type: 'init', html: o.htmlBundle, reads: readsToSend(), theme: themed(o.getTheme()) });
      o.onReady?.();
      return;
    }
    if (!ready) {
      if (message.type === 'requestAction') reply(message.requestId, false, NOT_READY);
      return;
    }
    if (message.type === 'resize') {
      o.onResize(clampHeight(message.height));
      return;
    }
    const first = authorize(message.action);
    if (!first.allowed) {
      o.onRefused?.(first.reason);
      return reply(message.requestId, false, first.reason);
    }
    if (busy) return reply(message.requestId, false, BUSY);
    busy = true;
    try {
      const yes = await o.confirm(first.action);
      if (closed) return;
      if (!yes) return reply(message.requestId, false, 'Cancelled');
      // The person answered about the data of a moment ago. Check the grant and the row against now.
      const now = authorize(message.action);
      if (!now.allowed) {
        o.onRefused?.(now.reason);
        return reply(message.requestId, false, now.reason);
      }
      await o.execute(now.action);
      reply(message.requestId, true);
    } catch (e) {
      reply(message.requestId, false, failureText(e));
    } finally {
      busy = false;
    }
  }

  return {
    handle,
    /** Sends fresh reads once the widget has said it is ready. */
    pushData: () => {
      if (ready && !closed) post({ ...base, type: 'data', reads: readsToSend() });
    },
    /** Sends the theme when it changed: the page touches <html> for other reasons too (a dialog's scroll lock). */
    pushTheme: () => {
      if (!ready || closed) return;
      const theme = o.getTheme();
      if (themeCss(theme) !== lastCss) post({ ...base, type: 'theme', theme: themed(theme) });
    },
    /** Ends the session for good. */
    close: () => {
      closed = true;
    },
    get ready() {
      return ready;
    },
    get closed() {
      return closed;
    },
    /** The row ids in the last reads sent. */
    get deliveredRowIds(): RowIdMap {
      return delivered;
    },
  };
}
