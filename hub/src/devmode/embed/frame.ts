/* devmode-frame.js: runs in KRNL OS's frame (/api/devmode/frame) inside an app's page.

   It holds the member's dev mode token, in storage the browser keeps apart for each site that
   embeds it, and is the only thing that calls KRNL OS. It answers the parent page only when that
   page is on one of the site's origins, and sends every call with that origin, which the server
   checks against the origin the token was approved on. Until there is a token it shows a Connect
   button, which opens KRNL OS's approval popup; the popup sends the token back here. */
import {
  TAG,
  gate,
  isMessage,
  type Action,
  type Approval,
  type Failure,
  type Notice,
  type Reply,
  type Shot,
} from './protocol';

type Site = { id: string; name: string; origins: string[]; member?: true };
type Handoff = { id: string; proof: string; code: string; until: number };
type HandoffReply = { id?: string; proof?: string; code?: string; expiresIn?: number; state?: string; token?: string };
const UNAVAILABLE = 'The home device is unavailable';

const site = JSON.parse(document.getElementById('krnl-site')?.textContent ?? 'null') as Site | null;
const KEY = site ? `atlas.devmode.${site.id}` : '';
let parentOrigin: string | null = null;
/** The protocol the embedding overlay speaks: what every message to it carries. */
let parentProtocol = 0;
let token: string | null = null;
let popup: Window | null = null;
let handoff: Handoff | null = null;
let starting = false;
let message = '';

function remembered(origin: string): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as { token?: unknown; origin?: unknown } | null;
    return saved && saved.origin === origin && typeof saved.token === 'string' ? saved.token : null;
  } catch {
    return null;
  }
}
function remember(value: string | null) {
  token = value;
  try {
    if (value && parentOrigin) localStorage.setItem(KEY, JSON.stringify({ token: value, origin: parentOrigin }));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage refused: the token lasts as long as this frame.
  }
}

/** A reply is sent at the version of the request it answers; news, at the version the overlay last spoke. */
const tell = (message: Reply | Notice, version = parentProtocol) => {
  if (parentOrigin) window.parent.postMessage({ [TAG]: version, ...message }, parentOrigin);
};

class CallError extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
  }
}

async function memberFetch(path: string, body: BodyInit, headers: Record<string, string>, timeout = 12_000) {
  const abort = new AbortController();
  const watchdog = setTimeout(() => abort.abort(), timeout);
  try {
    const res = await fetch(path, {
      method: 'POST', headers, body, signal: abort.signal,
      cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error',
      // POST needs a real Origin even though the frame document has no-referrer.
      referrerPolicy: 'origin',
    });
    if (res.status >= 500) throw new Error(UNAVAILABLE);
    return res;
  } catch {
    throw new CallError({ code: 'unavailable', message: UNAVAILABLE });
  } finally {
    clearTimeout(watchdog);
  }
}

async function api(action: string, args: unknown = {}): Promise<unknown> {
  if (!token) throw new CallError({ code: 'unauthorized', message: 'Connect dev mode first' });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const payload = JSON.stringify({ origin: parentOrigin, action, args });
  const res = site?.member
    ? await memberFetch('/api/devmode/call', payload, headers)
    : await fetch('/api/devmode/call', { method: 'POST', headers, body: payload });
  const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: Failure };
  if (res.status === 401) {
    remember(null);
    render();
    tell({ event: 'signed-out' });
  }
  if (!res.ok || body.error)
    throw new CallError(body.error ?? { code: 'error', message: `KRNL OS answered ${res.status}` });
  return body.result;
}

/** A screenshot's upload: a single-use link for this site and member, then the bytes. Null if it fails. */
async function upload(shot: Shot): Promise<string | null> {
  try {
    const grant = await api('upload');
    const type = shot.blob.type || 'image/png';
    let res: Response;
    if (site?.member) {
      const { url, ticket } = grant as { url: string; ticket: string };
      if (typeof token !== 'string' || url !== '/api/devmode/screenshot' || typeof ticket !== 'string') return null;
      res = await memberFetch(url, shot.blob, {
        authorization: `Bearer ${token}`, 'content-type': type, 'x-krnl-devmode-shot': ticket,
      });
    } else {
      res = await fetch(grant as string, {
        method: 'POST', headers: { 'content-type': type }, body: shot.blob,
      });
    }
    return res.ok ? ((await res.json()) as { storageId: string }).storageId : null;
  } catch {
    return null;
  }
}

const handlers: Record<Action, (args: Record<string, unknown>) => Promise<unknown>> = {
  hello: () => api('hello'),
  pins: (args) => api('pins', { route: args.route }),
  pass: () => api('pass'),
  file: async (args) => {
    const shots = Array.isArray(args.shots)
      ? (args.shots as Shot[]).filter((s) => s?.blob instanceof Blob).slice(0, 2)
      : [];
    const stored = [];
    for (const s of shots) {
      const storageId = await upload(s);
      if (storageId) stored.push({ storageId, role: s.role });
    }
    const filed = (await api('file', { ...args, shots: stored })) as Record<string, unknown>;
    return { ...filed, shots: stored.length };
  },
  disconnect: async () => {
    await api('disconnect').catch(() => null);
    remember(null);
    render();
    return null;
  },
};

window.addEventListener('message', (e: MessageEvent) => {
  // The approval popup, on KRNL OS itself.
  if (!site?.member && e.origin === location.origin && e.source && e.source === popup) {
    const a = e.data as Approval;
    if (
      a?.[TAG] === 'token' &&
      a.site === site?.id &&
      a.origin === parentOrigin &&
      typeof a.token === 'string' &&
      a.token.startsWith('krnl_dev_')
    ) {
      remember(a.token);
      popup?.close();
      popup = null;
      render();
      tell({ event: 'connected' });
    }
    return;
  }
  // The page that embeds this frame, on one of the site's origins, and only that page.
  if (!site || e.source !== window.parent || !site.origins.includes(e.origin) || !isMessage(e.data)) return;
  if (parentOrigin && e.origin !== parentOrigin) return;
  const { id, action, args } = e.data as { id?: unknown; action?: unknown; args?: unknown };
  // An overlay this frame no longer serves (or does not know yet) is told so, in words its status line shows.
  const verdict = gate(e.data);
  if ('ignore' in verdict) return;
  if ('refuse' in verdict) {
    window.parent.postMessage(verdict.refuse, e.origin);
    return;
  }
  const version = verdict.serve;
  parentProtocol = version;
  if (!parentOrigin) {
    parentOrigin = e.origin;
    token = remembered(parentOrigin);
    render();
  }
  if (typeof id !== 'number' || typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(handlers, action)) return;
  handlers[action as Action]((args ?? {}) as Record<string, unknown>).then(
    (result) => tell({ id, result }, version),
    (err: unknown) =>
      tell(
        { id, error: err instanceof CallError ? err.failure : { code: 'error', message: 'KRNL OS could not be reached' } },
        version,
      ),
  );
});

// ---------------------------------------------------------------- the Connect card

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.45 ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif; color: #e7e7e6; background: #1f1f1e; }
  main { padding: 14px 16px 16px; }
  h1 { margin: 0 0 4px; font-size: 14px; font-weight: 650; color: #fff; }
  p { margin: 0 0 12px; color: #b5b5b3; }
  button { font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: 8px 12px; cursor: pointer; background: #ea4711; color: #fff; width: 100%; }
  button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
  .muted { color: #8f8f8c; font-size: 12px; margin: 10px 0 0; }
  .code { display: block; font: 600 22px/1.5 ui-monospace, monospace; letter-spacing: .12em; margin-block: 8px; }
  button.cancel { color: inherit; background: transparent; border: 1px solid #777; }
`;

function render() {
  if (!site) return;
  document.head.innerHTML = `<meta charset="utf-8"><style>${STYLE}</style>`;
  const main = document.createElement('main');
  const h = document.createElement('h1');
  const p = document.createElement('p');
  const button = document.createElement('button');
  const note = document.createElement('p');
  note.className = 'muted';
  if (token) {
    h.textContent = 'Connected to KRNL OS';
    p.textContent = `Pins on ${site.name} become issues.`;
    main.append(h, p);
  } else if (site.member && handoff) {
    h.textContent = 'Approve in KRNL OS';
    p.textContent = 'Open Dev mode in the KRNL OS app and enter this code.';
    const code = document.createElement('strong');
    code.className = 'code';
    code.textContent = handoff.code;
    button.type = 'button';
    button.className = 'cancel';
    button.textContent = 'Cancel';
    button.onclick = cancelHandoff;
    main.append(h, p, code, button);
  } else {
    h.textContent = `Dev mode on ${site.name}`;
    p.textContent = 'Connect this browser to KRNL OS to pin issues on this site.';
    button.type = 'button';
    button.textContent = starting ? 'Starting…' : popup ? 'Waiting for KRNL OS…' : 'Connect to KRNL OS';
    button.disabled = starting;
    button.onclick = site.member ? () => void startHandoff() : connect;
    note.textContent = message || 'Only people in the project can connect. The site never sees your KRNL OS sign-in.';
    if (site.member) note.setAttribute('role', 'status');
    main.append(h, p, button, note);
  }
  document.body.replaceChildren(main);
  tellHeight();
}

// The card is measured whenever it changes size: it is laid out at zero width while the overlay hides it.
const tellHeight = () => tell({ event: 'card', height: Math.ceil(document.body.getBoundingClientRect().height) });
new ResizeObserver(tellHeight).observe(document.body);

async function handoffCall(path: string, body: Record<string, unknown>, proof?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (proof) headers.authorization = `Bearer ${proof}`;
  const res = await memberFetch(path, JSON.stringify(body), headers);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as HandoffReply };
}

async function startHandoff() {
  if (!site?.member || !parentOrigin || starting || handoff) return;
  starting = true;
  message = '';
  render();
  try {
    const { status, body } = await handoffCall('/api/devmode/handoff/start', { site: site.id, origin: parentOrigin });
    const { id, code, proof, expiresIn } = body;
    if (status === 200 && id && code && proof && typeof expiresIn === 'number') {
      const current = { id, code, proof, until: Date.now() + expiresIn * 1000 };
      handoff = current;
      window.setTimeout(() => void pollHandoff(current), 2400);
    } else {
      message = status === 429 ? 'Too many requests. Wait a minute and try again.' : 'Dev mode is unavailable for this address.';
    }
  } catch {
    message = UNAVAILABLE;
  } finally {
    starting = false;
    render();
  }
}

async function pollHandoff(current: Handoff | null) {
  if (!current || current !== handoff) return;
  try {
    const { status, body } = await handoffCall('/api/devmode/handoff/poll', { id: current.id }, current.proof);
    if (current !== handoff) return;
    if (status === 200 && body.state === 'connected' && body.token?.startsWith('krnl_dev_member_')) {
      remember(body.token);
      tell({ event: 'connected' });
      finishHandoff('');
    } else if (status === 200 && body.state === 'refused') {
      finishHandoff('The request was refused in KRNL OS.');
    } else if (status === 404 || Date.now() >= current.until) {
      finishHandoff('This code has expired. Start a new request.');
    } else if (status === 429 || (status === 200 && body.state === 'waiting')) {
      window.setTimeout(() => void pollHandoff(current), 2400);
    } else {
      finishHandoff(UNAVAILABLE);
    }
  } catch {
    if (current === handoff) finishHandoff(UNAVAILABLE);
  }
}

function finishHandoff(note: string) {
  handoff = null;
  message = note;
  render();
}

function cancelHandoff() {
  const current = handoff;
  if (!current) return;
  void handoffCall('/api/devmode/handoff/poll', { id: current.id, cancel: true }, current.proof).catch(() => {});
  finishHandoff('The request was cancelled.');
}

function connect() {
  if (!site || !parentOrigin) return;
  const url = `/connect/devmode?site=${encodeURIComponent(site.id)}&origin=${encodeURIComponent(parentOrigin)}`;
  popup = window.open(url, 'krnl-devmode-connect', 'popup=yes,width=480,height=640');
  if (!popup) {
    // Popups blocked: open it as a tab instead. It can still answer through window.opener.
    popup = window.open(url, '_blank');
  }
  render();
  const watch = setInterval(() => {
    if (popup && !popup.closed) return;
    clearInterval(watch);
    popup = null;
    render();
  }, 500);
}

render();
