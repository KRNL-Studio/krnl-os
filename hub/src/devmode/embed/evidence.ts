/* What led up to a pin, recorded only while dev mode is open in this tab: console errors and
   warnings, the page's requests (method, address without its query, status, time) and the steps
   taken (clicks, fields changed, pages visited). Never what was typed, never request bodies. */
import type { PinEvidence } from './protocol';

const KEEP = 30;

/** Tokens and keys that turn up in console messages. */
export function redact(text: string): string {
  return text
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '[token]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [token]')
    .replace(/\b(sk|pk|rk|ghp|gho|github_pat|xox[abp]|krnl_dev|atlas)_[\w-]{10,}/g, '[key]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[hex]')
    .replace(/([?&](?:token|key|secret|code|sig|auth|password|session)[^=&]*=)[^&\s"']+/gi, '$1[redacted]');
}

/** A request's address as evidence: the path on this site, or host and path elsewhere. No query. */
export function requestUrl(raw: string): string {
  try {
    const url = new URL(raw, location.href);
    return url.origin === location.origin ? url.pathname : `${url.host}${url.pathname}`;
  } catch {
    return '(unknown)';
  }
}

const say = (v: unknown): string => {
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v)?.slice(0, 300) ?? String(v);
  } catch {
    return String(v);
  }
};

export type Recorder = { snapshot(): PinEvidence; step(kind: string, label: string): void; pause(on: boolean): void };

/** Starts recording. `ours` says whether an event came from dev mode's own UI, which is left out. */
export function record(ours: (e: Event) => boolean, describe: (el: Element) => string): Recorder {
  const log: PinEvidence = { console: [], network: [], steps: [] };
  let paused = false;
  const push = <K extends keyof PinEvidence>(k: K, item: PinEvidence[K][number]) => {
    if (paused) return;
    const list = log[k] as PinEvidence[K][number][];
    list.push(item);
    if (list.length > KEEP) list.shift();
  };

  for (const level of ['error', 'warn'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      push('console', { level, text: redact(args.map(say).join(' ')).slice(0, 500), at: Date.now() });
      original(...args);
    };
  }
  window.addEventListener('error', (e) =>
    push('console', {
      level: 'error',
      text: redact(`${e.message} (${requestUrl(e.filename)}:${e.lineno})`),
      at: Date.now(),
    }),
  );
  window.addEventListener('unhandledrejection', (e) =>
    push('console', { level: 'error', text: redact(`Unhandled: ${say(e.reason)}`), at: Date.now() }),
  );

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const started = performance.now();
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const url = requestUrl(input instanceof Request ? input.url : String(input));
    try {
      const res = await originalFetch(input, init);
      push('network', { method, url, status: res.status, ms: performance.now() - started, at: Date.now() });
      return res;
    } catch (e) {
      push('network', { method, url, status: 0, ms: performance.now() - started, at: Date.now() });
      throw e;
    }
  };
  // Read as plain functions and always called on the request they belong to.
  const xhr = XMLHttpRequest.prototype;
  const open = Object.getOwnPropertyDescriptor(xhr, 'open')?.value as (this: XMLHttpRequest, ...a: unknown[]) => void;
  const send = Object.getOwnPropertyDescriptor(xhr, 'send')?.value as (this: XMLHttpRequest, body?: unknown) => void;
  const meta = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  xhr.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    meta.set(this, { method: method.toUpperCase(), url: requestUrl(String(url)) });
    open.call(this, method, url, ...rest);
  };
  xhr.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const m = meta.get(this);
    const started = performance.now();
    if (m)
      this.addEventListener('loadend', () =>
        push('network', { ...m, status: this.status, ms: performance.now() - started, at: Date.now() }),
      );
    send.call(this, body);
  };

  const step = (kind: string, label: string) => push('steps', { kind, label: label.slice(0, 200), at: Date.now() });
  window.addEventListener(
    'click',
    (e) => !ours(e) && e.target instanceof Element && step('click', describe(e.target)),
    true,
  );
  window.addEventListener(
    'change',
    (e) => !ours(e) && e.target instanceof Element && step('change', describe(e.target)),
    true,
  );
  window.addEventListener(
    'submit',
    (e) => !ours(e) && e.target instanceof Element && step('submit', describe(e.target)),
    true,
  );
  const visited = () => step('page', location.pathname);
  for (const name of ['pushState', 'replaceState'] as const) {
    const original = history[name].bind(history);
    history[name] = (...args: Parameters<History['pushState']>) => {
      const before = location.pathname;
      original(...args);
      if (location.pathname !== before) visited();
    };
  }
  window.addEventListener('popstate', visited);

  return {
    snapshot: () => ({ console: log.console.slice(-20), network: log.network.slice(-20), steps: log.steps.slice(-15) }),
    step,
    pause: (on) => {
      paused = on;
    },
  };
}
