/* devmode-overlay.js: the dev mode UI on an app's page, loaded by devmode.js once someone opens dev
   mode in the tab. A toolbar, a pencil (Alt+Shift+P) to point at an element and say what is wrong, and the
   page's pins, and the Test panel for the app's own dev mode (panel.ts). Everything that reaches
   KRNL OS goes through the frame (devmode-frame.js), which holds the member's token; this script
   never sees it. It only gets passes for the app's own dev mode, good at this origin for minutes. */
import { describe, label, locate, pick } from './target';
import { record } from './evidence';
import { takeShots } from './shots';
import { appDevmode } from './app';
import { PANEL_CSS, testPanel } from './panel';
import { overlayKey } from './keys';
import { composing } from '../../lib/keys';
import { pinTitle } from '../../../convex/lib/devmode';
import {
  DevmodeError,
  PROTOCOL,
  TAG,
  isConfig,
  osUrl,
  protocolOf,
  type Calls,
  type Config,
  type Hello,
  type Notice,
  type PagePin,
  type PinTarget,
  type Reply,
  type Shot,
} from './protocol';

function start(cfg: Config) {
  // ---------------------------------------------------------------- the shadow root everything lives in
  const host = document.createElement('krnl-devmode');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS_TEXT}${PANEL_CSS}</style>
    <div class="hl" hidden><span class="tag"></span></div>
    <div class="marks"></div>
    <div class="card off"><iframe title="KRNL OS dev mode" referrerpolicy="no-referrer"></iframe></div>
    <form class="box" hidden>
      <div class="what"></div>
      <textarea rows="3" placeholder="What is wrong here?" aria-label="What is wrong here?"></textarea>
      <input class="title" type="text" autocomplete="off" aria-label="Title" placeholder="${TITLE_HINT}">
      <div class="row"><span class="hint">Enter to add · Esc to stop</span><button type="button" class="ghost cancel">Cancel</button><button type="submit">Add issue</button></div>
    </form>
    <div class="pop" hidden></div>
    <div class="bar" role="toolbar" aria-label="KRNL OS dev mode">
      <span class="logo" aria-hidden="true"></span>
      <span class="status">Dev mode</span>
      <button type="button" class="pencil" title="Pin an element (${MOD}+Shift+P)" aria-label="Pin an element" aria-keyshortcuts="Alt+Shift+P" aria-pressed="false" disabled>${PENCIL}</button>
      <button type="button" class="count" title="Pins on this page: show or hide" aria-pressed="true" hidden>${PIN}<span>0</span></button>
      <button type="button" class="test" title="Test as an identity, run a scenario, check access" aria-label="Test as" aria-expanded="false" hidden>${PERSON}</button>
      <button type="button" class="more" title="More" aria-haspopup="menu" aria-expanded="false" hidden>${DOTS}</button>
      <button type="button" class="close" title="Close dev mode (${MOD}+Shift+K)">${CROSS}</button>
      <div class="menu" role="menu" hidden>
        <a class="issues" role="menuitem" target="_blank" rel="noopener">Open issues in KRNL OS</a>
        <button type="button" class="disconnect" role="menuitem">Disconnect this browser</button>
      </div>
    </div>
    <div class="toast" role="status" aria-live="polite" hidden></div>`;
  document.documentElement.appendChild(host);
  const $ = <T extends Element>(s: string) => root.querySelector(s) as T;
  const ui = {
    hl: $<HTMLDivElement>('.hl'),
    tag: $<HTMLSpanElement>('.hl .tag'),
    marks: $<HTMLDivElement>('.marks'),
    card: $<HTMLDivElement>('.card'),
    frame: $<HTMLIFrameElement>('iframe'),
    box: $<HTMLFormElement>('.box'),
    what: $<HTMLDivElement>('.box .what'),
    note: $<HTMLTextAreaElement>('.box textarea'),
    title: $<HTMLInputElement>('.box input.title'),
    submit: $<HTMLButtonElement>('.box button[type=submit]'),
    pop: $<HTMLDivElement>('.pop'),
    status: $<HTMLSpanElement>('.status'),
    pencil: $<HTMLButtonElement>('.pencil'),
    count: $<HTMLButtonElement>('.count'),
    test: $<HTMLButtonElement>('.test'),
    more: $<HTMLButtonElement>('.more'),
    menu: $<HTMLDivElement>('.menu'),
    issues: $<HTMLAnchorElement>('.issues'),
    toast: $<HTMLDivElement>('.toast'),
  };
  const ours = (e: Event) => e.composedPath().includes(host);

  // ---------------------------------------------------------------- the frame, and calls through it
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: DevmodeError) => void }>();
  const frameUrl = `${cfg.base}/api/devmode/frame?site=${encodeURIComponent(cfg.site)}`;
  const unavailable = 'The home device is unavailable';
  const enterFrame = () => {
    const ready = new Promise<boolean>((resolve) => {
      const timer = cfg.member ? setTimeout(() => {
        ui.frame.removeEventListener('load', loaded);
        resolve(false);
      }, 8_000) : undefined;
      function loaded() {
        clearTimeout(timer);
        resolve(true);
      }
      ui.frame.addEventListener('load', loaded, { once: true });
    });
    ui.frame.src = frameUrl;
    return ready;
  };
  let frameReady = enterFrame();
  let frameUnavailable = false;

  async function call<A extends keyof Calls>(action: A, args: Calls[A]['args']): Promise<Calls[A]['result']> {
    if (!(await frameReady)) throw new DevmodeError('unavailable', unavailable);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ui.frame.contentWindow?.postMessage({ [TAG]: PROTOCOL, id, action, args }, cfg.base);
      setTimeout(() => {
        if (pending.delete(id)) {
          reject(cfg.member ? new DevmodeError('unavailable', unavailable) : new DevmodeError('timeout', 'KRNL OS did not answer'));
        }
      }, cfg.member ? (action === 'hello' ? 8_000 : 50_000) : 60_000);
    });
  }

  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== ui.frame.contentWindow || e.origin !== cfg.base || protocolOf(e.data) !== PROTOCOL) return;
    const d = e.data as Partial<Reply> & { event?: Notice['event']; height?: number };
    if (typeof d.id === 'number') {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) p?.reject(new DevmodeError(d.error.code, d.error.message));
      else p?.resolve(d.result);
    } else if (d.event === 'card' && typeof d.height === 'number')
      ui.frame.style.height = `${Math.min(Math.max(d.height, 60), 320)}px`;
    else if (d.event === 'connected') void hello();
    else if (d.event === 'signed-out') signedOut();
  });

  // ---------------------------------------------------------------- the app's own dev mode (Test)
  // Every call to the app gets a pass of its own: the app takes each one once, so a kept pass would be refused.
  const panel = testPanel({
    root,
    base: cfg.base,
    site: cfg.site,
    app: appDevmode({ mount: cfg.mount ?? '', pass: async () => (await call('pass', {})).token }),
    reload: () => setTimeout(() => location.reload(), 600),
  });
  new MutationObserver(() => ui.test.setAttribute('aria-expanded', String(panel.isOpen))).observe(panel.element, {
    attributeFilter: ['hidden'],
  });

  // ---------------------------------------------------------------- connection
  let me: Hello | null = null;
  let shown = true;
  // What the bar says when pin mode is off; while it is on, the bar says so instead.
  let idle = 'Dev mode';
  const pinning = matchMedia('(pointer: coarse)').matches ? 'Pin mode on' : 'Pin mode on · Esc to stop';
  function showStatus(text = idle) {
    idle = text;
    ui.status.textContent = pencil ? pinning : idle;
    ui.status.classList.toggle('unavailable', frameUnavailable);
  }

  async function hello() {
    frameUnavailable = false;
    showStatus('Connecting…');
    try {
      me = await call('hello', {});
      ui.card.classList.add('off');
      showStatus(me.canFile ? `${me.project.key} · ${me.me.name}` : `${me.project.key} · view only`);
      ui.pencil.disabled = !me.canFile;
      setLink(ui.issues, osUrl(cfg.base, me.issues));
      host.setAttribute('data-connected', '');
      ui.count.hidden = false;
      // Passes need edit access, like filing (convex/devmode.ts framePass).
      ui.test.hidden = !me.canFile;
      ui.more.hidden = false;
      await loadPins();
    } catch (e) {
      const { code, message } = e as DevmodeError;
      if (cfg.member && code === 'unavailable') {
        frameUnavailable = true;
        signedOut();
        ui.card.classList.add('off');
        showStatus(unavailable);
      } else if (code === 'unauthorized') signedOut();
      else if (code === 'outdated' || code === 'newer') {
        // The frame no longer serves this overlay (or not yet): nothing else would work, so say so.
        showStatus(code === 'outdated' ? 'Update @krnl/devmode' : 'KRNL OS is too old');
        say(message);
      } else showStatus(message ?? 'KRNL OS could not be reached');
    }
  }

  /** A link to KRNL OS, or none at all when the frame sent a path that does not lead there. */
  function setLink(a: HTMLAnchorElement, href: string | null) {
    if (cfg.member) {
      a.hidden = true;
      return;
    }
    if (href) a.href = href;
    else a.removeAttribute('href');
  }

  function signedOut() {
    me = null;
    setPencil(false);
    closeBox();
    pins = [];
    drawPins();
    ui.count.hidden = true;
    ui.test.hidden = true;
    panel.close();
    ui.more.hidden = true;
    ui.menu.hidden = true;
    ui.pop.hidden = true;
    ui.pencil.disabled = true;
    showStatus('Not connected');
    host.removeAttribute('data-connected');
    ui.card.classList.remove('off');
  }

  // ---------------------------------------------------------------- what led up to a pin
  // Clicks that pin, and dev mode's own UI, are not steps in the app.
  const recorder = record(
    (e) => ours(e) || pencil,
    (el) => label(describe(pick(el), 0, 0)),
  );

  // ---------------------------------------------------------------- the pencil
  let pencil = false;
  let hovered: Element | null = null;
  let chosen: { el: Element; target: PinTarget; shots: Promise<Shot[]> } | null = null;

  function setPencil(on: boolean) {
    pencil = on && !!me?.canFile;
    ui.pencil.setAttribute('aria-pressed', String(pencil));
    host.toggleAttribute('data-pencil', pencil);
    document.documentElement.style.cursor = pencil ? 'crosshair' : '';
    if (!pencil && !chosen) ui.hl.hidden = true;
    showStatus();
  }

  function outline(el: Element, text: string) {
    const r = el.getBoundingClientRect();
    Object.assign(ui.hl.style, {
      left: `${r.left - 2}px`,
      top: `${r.top - 2}px`,
      width: `${r.width + 4}px`,
      height: `${r.height + 4}px`,
    });
    ui.tag.textContent = text;
    ui.tag.classList.toggle('below', r.top < 28);
    ui.hl.hidden = false;
  }

  const target = (e: Event) => {
    const t = e.composedPath()[0];
    return t instanceof Element ? pick(t) : null;
  };

  document.addEventListener(
    'pointermove',
    (e) => {
      if (!pencil || chosen || ours(e)) return;
      const el = target(e);
      if (!el || el === hovered) return;
      hovered = el;
      outline(el, label(describe(el, 0, 0)));
    },
    true,
  );
  // While the pencil is out, a click or tap pins: the app never sees it. On the window, so before
  // anything the app listens with, even while capturing.
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'] as const)
    window.addEventListener(
      type,
      (e) => {
        if (!pencil || ours(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type !== 'click') return;
        // With the note still empty, another click picks again; with words in it, they are kept.
        if (chosen && ui.note.value.trim()) return ui.note.focus();
        const el = target(e);
        if (el) choose(el, e.clientX, e.clientY);
      },
      true,
    );
  // Touches are kept from the app too (its swipes and long presses), but not cancelled: the page
  // still scrolls under a finger, and the tap still becomes the click above.
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const)
    window.addEventListener(
      type,
      (e) => {
        if (pencil && !ours(e)) e.stopImmediatePropagation();
      },
      { capture: true, passive: true },
    );

  function choose(el: Element, x: number, y: number) {
    const t = describe(el, x, y);
    // The screenshots are drawn while the note is typed.
    chosen = { el, target: t, shots: takeShots(el, host).catch(() => []) };
    outline(el, label(t));
    host.setAttribute('data-chosen', '');
    ui.what.textContent = label(t);
    ui.box.hidden = false;
    placeBox(el);
    ui.note.value = '';
    ui.note.focus();
  }

  function placeBox(el: Element) {
    const r = el.getBoundingClientRect();
    const w = Math.min(360, window.innerWidth - 16);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    const below = r.bottom + 12 + 200 < window.innerHeight;
    Object.assign(ui.box.style, {
      left: `${left}px`,
      width: `${w}px`,
      top: below ? `${r.bottom + 10}px` : '',
      bottom: below ? '' : `${Math.max(8, window.innerHeight - r.top + 10)}px`,
    });
  }

  function closeBox() {
    chosen = null;
    host.removeAttribute('data-chosen');
    hovered = null;
    ui.box.hidden = true;
    ui.hl.hidden = true;
    ui.submit.disabled = false;
    ui.title.value = '';
    ui.title.placeholder = TITLE_HINT;
  }

  /** Escape, Cancel, or a pin filed: the note goes and pin mode ends, so the next click is the app's. */
  function stopPinning() {
    closeBox();
    setPencil(false);
  }

  ui.box.addEventListener('submit', (e) => {
    e.preventDefault();
    void file();
  });
  // With the title empty, the placeholder shows what it will be: the note's first sentence.
  ui.note.addEventListener('input', () => {
    ui.title.placeholder = ui.note.value.trim() ? pinTitle('', ui.note.value) : TITLE_HINT;
  });
  // Keys in the form are the form's: Enter in the note or the title adds the issue, Escape stops.
  ui.box.addEventListener('keydown', (e) => {
    const field = e.composedPath()[0];
    if (e.key === 'Enter' && !e.shiftKey && !composing(e) && (field === ui.note || field === ui.title)) {
      e.preventDefault();
      void file();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stopPinning();
    }
  });
  $<HTMLButtonElement>('.box .cancel').addEventListener('click', stopPinning);

  async function file() {
    if (!chosen || ui.submit.disabled) return;
    const note = ui.note.value.trim();
    if (!note) return ui.note.focus();
    // The title as written, or the note's first sentence; KRNL OS applies the same rule again.
    const title = pinTitle(ui.title.value, note);
    ui.submit.disabled = true;
    ui.submit.textContent = 'Adding…';
    const { target: t, shots } = chosen;
    try {
      const timeout = new Promise<Shot[]>((resolve) => setTimeout(() => resolve([]), 8000));
      const filed = await call('file', {
        title,
        note,
        url: location.href,
        target: t,
        page: {
          title: document.title,
          viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 },
          scrollY: window.scrollY,
          theme: theme(),
          userAgent: navigator.userAgent,
        },
        evidence: recorder.snapshot(),
        build: cfg.build ?? document.querySelector<HTMLMetaElement>('meta[name="krnl-build"]')?.content ?? undefined,
        shots: await Promise.race([shots, timeout]),
      });
      // Pin mode ends with the pin, so the next click goes to the app.
      stopPinning();
      say(`${filed.key} added`, cfg.member ? undefined : osUrl(cfg.base, filed.path) ?? undefined);
      await loadPins();
    } catch (e) {
      say((e as DevmodeError).message ?? 'Could not add the issue');
    } finally {
      ui.submit.disabled = false;
      ui.submit.textContent = 'Add issue';
    }
  }

  // What the page shows, not what the system prefers: plenty of apps have no dark look.
  const theme = (): 'light' | 'dark' => {
    const html = document.documentElement;
    if (html.classList.contains('dark') || html.dataset.theme === 'dark') return 'dark';
    if (html.classList.contains('light') || html.dataset.theme === 'light') return 'light';
    const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    for (const el of [document.body, html]) {
      if (!paint || !el) break;
      // Drawn to read it back as sRGB, whatever colour syntax the page used.
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = getComputedStyle(el).backgroundColor;
      paint.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
      if (a > 0) return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 ? 'dark' : 'light';
    }
    return getComputedStyle(html).colorScheme.includes('dark') && matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  };

  // ---------------------------------------------------------------- pins on this page
  let pins: PagePin[] = [];
  let route = location.pathname;

  async function loadPins() {
    if (!me) return;
    route = location.pathname;
    try {
      pins = await call('pins', { route });
    } catch {
      pins = [];
    }
    ui.count.querySelector('span')!.textContent = String(pins.length);
    ui.count.setAttribute('aria-label', `${pins.length} ${pins.length === 1 ? 'pin' : 'pins'} on this page`);
    drawPins();
  }

  function drawPins() {
    ui.marks.replaceChildren(
      ...pins.map((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `mark ${statusOf(p.status)}`;
        b.textContent = p.key.split('-').pop() ?? '';
        b.title = `${p.key}: ${p.title}`;
        b.addEventListener('click', () => openPop(p, b));
        return b;
      }),
    );
    placePins();
  }

  function placePins() {
    ui.marks.hidden = !shown;
    if (!shown) return;
    const taken: { x: number; y: number }[] = [];
    pins.forEach((p, i) => {
      const b = ui.marks.children[i] as HTMLButtonElement | undefined;
      if (!b) return;
      const el = locate(p.target);
      const r =
        el?.getBoundingClientRect() ??
        new DOMRect(
          p.target.rect.x - window.scrollX,
          p.target.rect.y - window.scrollY,
          p.target.rect.w,
          p.target.rect.h,
        );
      // On a small element, a badge on its top right corner keeps its label readable; on a big one,
      // the mark's tip is where the click landed.
      const small = r.width * r.height < 160 * 120;
      let x = small ? r.right - 8 : r.left + r.width * p.target.point.x;
      const y = small ? r.top - 14 : r.top + r.height * p.target.point.y - 22;
      // Pins on the same spot fan out, rightwards unless that runs off the screen, so each can be clicked.
      const step = x + 48 > window.innerWidth ? -24 : 24;
      x = Math.min(x, window.innerWidth - 24);
      while (taken.some((t) => Math.abs(t.x - x) < 20 && Math.abs(t.y - y) < 20)) x += step;
      taken.push({ x, y });
      b.classList.toggle('lost', !el);
      b.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      b.hidden = y < -30 || y > window.innerHeight + 10;
    });
  }

  function openPop(p: PagePin, anchor: HTMLElement) {
    const el = (tag: string, cls: string, text = '') =>
      Object.assign(document.createElement(tag), { className: cls, textContent: text });
    const head = el('div', 'head');
    const shut = el('button', 'shut') as HTMLButtonElement;
    shut.type = 'button';
    shut.title = 'Close';
    shut.setAttribute('aria-label', 'Close');
    shut.innerHTML = CROSS;
    shut.addEventListener('click', () => (ui.pop.hidden = true));
    head.append(el('span', `dot ${statusOf(p.status)}`), el('span', '', `${p.key} · ${STATUS[statusOf(p.status)]}`), shut);
    const where = el(
      'div',
      'by',
      locate(p.target) ? label(p.target) : `${label(p.target)}, not found on this page now`,
    );
    const link = el('a', '', 'Open in KRNL OS') as HTMLAnchorElement;
    setLink(link, osUrl(cfg.base, `${me?.issues ?? ''}/${p.issueId}`));
    link.target = '_blank';
    link.rel = 'noopener';
    ui.pop.replaceChildren(head, el('div', 'title', p.title), el('div', 'by', `Pinned by ${p.by}`), where, link);
    ui.pop.hidden = false;
    ui.toast.hidden = true;
    // Below the mark if it fits, above it if not, and always on screen.
    const r = anchor.getBoundingClientRect();
    const { width, height } = ui.pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const top = r.bottom + 6 + height <= window.innerHeight - 64 ? r.bottom + 6 : Math.max(8, r.top - 6 - height);
    Object.assign(ui.pop.style, { left: `${left}px`, top: `${top}px` });
  }

  let frame = 0;
  const schedule = () => {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        placePins();
        if (chosen) {
          outline(chosen.el, ui.what.textContent ?? '');
          placeBox(chosen.el);
        }
      });
  };
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  const tick = setInterval(() => {
    if (!visible) return;
    if (location.pathname !== route) void loadPins();
    else schedule();
  }, 1000);
  const refresh = setInterval(() => {
    if (visible && document.visibilityState === 'visible') void loadPins();
  }, 20_000);

  // ---------------------------------------------------------------- toolbar, keys, open and close
  let toastTimer = 0;
  function say(text: string, href?: string) {
    ui.toast.replaceChildren(text);
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = 'Open';
      ui.toast.append(' ', a);
    }
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (ui.toast.hidden = true), 6000);
  }

  ui.pencil.addEventListener('click', () => setPencil(!pencil));
  ui.count.addEventListener('click', () => {
    shown = !shown;
    ui.count.setAttribute('aria-pressed', String(shown));
    ui.pop.hidden = true;
    placePins();
  });
  ui.test.addEventListener('click', () => {
    ui.menu.hidden = true;
    ui.pop.hidden = true;
    ui.toast.hidden = true;
    panel.toggle();
  });
  ui.more.addEventListener('click', () => {
    ui.menu.hidden = !ui.menu.hidden;
    if (!ui.menu.hidden) ui.toast.hidden = true;
    // The menu opens where the panel sits.
    if (!ui.menu.hidden) panel.close();
  });
  new MutationObserver(() => ui.more.setAttribute('aria-expanded', String(!ui.menu.hidden))).observe(ui.menu, {
    attributeFilter: ['hidden'],
  });
  $<HTMLButtonElement>('.disconnect').addEventListener('click', () => {
    ui.menu.hidden = true;
    void call('disconnect', {}).finally(signedOut);
  });
  $<HTMLButtonElement>('.close').addEventListener('click', () => toggle(false));
  root.addEventListener('click', (e) => {
    const t = e.target as Element;
    if (!t.closest('.pop') && !t.closest('.mark')) ui.pop.hidden = true;
    if (!t.closest('.menu') && !t.closest('.more')) ui.menu.hidden = true;
  });

  const typing = (e: KeyboardEvent) => {
    const t = e.composedPath()[0] as HTMLElement | undefined;
    return !!t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName));
  };
  window.addEventListener(
    'keydown',
    (e) => {
      if (!visible) return;
      const action = overlayKey(e, {
        canFile: !!me?.canFile,
        open: !!chosen || pencil || !ui.pop.hidden || !ui.menu.hidden || panel.isOpen,
        typing: typing(e),
      });
      if (!action) return;
      e.preventDefault();
      if (action === 'pin') setPencil(!pencil);
      else if (chosen) stopPinning();
      else if (!ui.menu.hidden) ui.menu.hidden = true;
      else if (!ui.pop.hidden) ui.pop.hidden = true;
      else if (pencil) setPencil(false);
      else panel.close();
    },
    true,
  );

  // Whether dev mode is open in this tab is remembered here, in one place: it is written when dev mode
  // shows and forgotten when it is closed from the bar, so the next page of the tab (a redirect
  // that dropped #krnl, say) opens it again, or does not. The loader reads it (devmode-loader.js).
  const remember = (on: boolean) => {
    try {
      if (on) sessionStorage.setItem(REMEMBER, cfg.site);
      else sessionStorage.removeItem(REMEMBER);
    } catch {
      // Private windows may refuse storage; dev mode then lasts until the page reloads.
    }
  };
  let visible = true;
  function toggle(on = !visible) {
    if (on && frameUnavailable) {
      frameReady = enterFrame();
      void hello();
    }
    visible = on;
    remember(on);
    // A page that rebuilds its document can take the host out with it: showing puts it back.
    if (on && !host.isConnected) document.documentElement.appendChild(host);
    host.style.display = on ? '' : 'none';
    recorder.pause(!on);
    if (!on) {
      setPencil(false);
      closeBox();
      panel.close();
    } else void loadPins();
  }
  remember(true);
  // With no answer asked for, flip it. But a host the page took out of the document is not showing,
  // however open dev mode thinks it is: that flips to shown.
  cfg.toggle = (on) => toggle(on ?? (!visible || !host.isConnected));
  window.addEventListener('pagehide', () => {
    clearInterval(tick);
    clearInterval(refresh);
  });

  if (cfg.member) void hello();
  else void frameReady.then(hello);
}

// ---------------------------------------------------------------- look

/** The key that goes with Shift for dev mode's shortcuts: Option on a Mac, Alt elsewhere. */
const MOD = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent) ? 'Option' : 'Alt';
const TITLE_HINT = 'Title';
/** The tab's memory of an open dev mode (sessionStorage), shared with the loader. */
const REMEMBER = 'krnl.devmode';

const STATUS = { open: 'Open', working: 'In progress', done: 'Done' } as const;
/** A pin's status from the frame, or open: it is only ever used as one of these three words. */
const statusOf = (s: unknown): keyof typeof STATUS => (s === 'working' || s === 'done' ? s : 'open');

const PENCIL =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const PIN =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>';
const PERSON =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';
const DOTS =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const CROSS =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

const CSS_TEXT = `
  :host { --tile: #1f1f1e; --ink: #e7e7e6; --muted: #a3a3a0; --line: #3a3a38; --accent: #ea4711; --font: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  button, a { -webkit-tap-highlight-color: transparent; }
  button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
  button:focus-visible, a:focus-visible, textarea:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .bar, .box, .pop, .card, .toast, .menu, .panel { pointer-events: auto; font: 13px/1.4 var(--font); color: var(--ink); background: var(--tile); border: 1px solid var(--line); border-radius: 12px; }
  .bar { position: fixed; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 2px; padding: 4px 4px 4px 10px; border-radius: 999px; }
  .logo { width: 10px; height: 10px; border-radius: 50%; background: #6b6b68; margin-right: 6px; }
  :host([data-connected]) .logo { background: var(--accent); }
  .status { color: var(--muted); padding-right: 6px; white-space: nowrap; max-width: 180px; overflow: hidden; text-overflow: ellipsis; }
  .status.unavailable { max-width: none; }
  .bar > button { height: 30px; min-width: 30px; padding: 0 8px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; }
  .bar > button:hover:not(:disabled) { background: #2d2d2b; }
  .bar > button:disabled { opacity: .4; cursor: default; }
  .pencil[aria-pressed=true] { background: var(--accent) !important; color: #fff; }
  /* Pin mode is on: the whole bar says so, not only the pencil. */
  :host([data-pencil]) .bar { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  :host([data-pencil]) .status { color: var(--ink); font-weight: 600; }
  .more[aria-expanded=true], .test[aria-expanded=true] { background: #2d2d2b; }
  .count { gap: 4px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .count[aria-pressed=false] { color: var(--muted); text-decoration: line-through; }
  .menu { position: absolute; right: 0; bottom: 40px; min-width: 220px; padding: 4px; display: flex; flex-direction: column; }
  .menu a, .menu button { display: block; text-align: left; padding: 8px 10px; border-radius: 8px; color: var(--ink); text-decoration: none; }
  .menu a:hover, .menu button:hover { background: #2d2d2b; }
  .card { position: fixed; right: 16px; bottom: 60px; width: 300px; overflow: hidden; }
  /* Hidden but laid out, so the frame measures its card at its real width before it shows. */
  .card.off { visibility: hidden; pointer-events: none; }
  .card iframe { display: block; width: 100%; height: 150px; border: 0; color-scheme: normal; }
  .hl { position: fixed; border: 2px solid var(--accent); background: rgba(234, 71, 17, .08); border-radius: 4px; pointer-events: none; }
  .tag { position: absolute; left: -2px; bottom: 100%; margin-bottom: 4px; max-width: 320px; padding: 2px 6px; border-radius: 6px; background: var(--accent); color: #fff; font: 12px/1.5 var(--font); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tag.below { bottom: auto; top: 100%; margin: 4px 0 0; }
  :host([data-chosen]) .tag { display: none; }
  .box { position: fixed; padding: 10px; box-shadow: 0 8px 24px rgba(0, 0, 0, .25); }
  .what { color: var(--muted); font-size: 12px; margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  textarea, input.title { width: 100%; resize: vertical; min-height: 64px; padding: 8px; font: 14px/1.4 var(--font); color: var(--ink); background: #2a2a28; border: 1px solid var(--line); border-radius: 8px; }
  input.title { min-height: 0; margin-top: 6px; }
  .row { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
  .hint { flex: 1; color: var(--muted); font-size: 11px; }
  .row button { padding: 6px 10px; border-radius: 8px; font-weight: 600; background: var(--accent); color: #fff; }
  .row button.ghost { background: none; color: var(--muted); font-weight: 500; }
  .row button:disabled { opacity: .6; cursor: default; }
  .mark { position: fixed; left: 0; top: 0; width: 22px; height: 22px; border-radius: 50% 50% 50% 4px; pointer-events: auto; background: var(--accent); color: #fff; font: 600 11px/22px var(--font); text-align: center; padding: 0; box-shadow: 0 1px 4px rgba(0, 0, 0, .3); }
  .mark.working { background: #d99a0b; }
  .mark.done { background: #3f8f5a; opacity: .7; }
  .mark.lost { outline: 2px dashed #fff; outline-offset: -2px; opacity: .75; }
  .pop { position: fixed; left: 0; top: 0; width: min(300px, calc(100vw - 16px)); padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 4px; box-shadow: 0 8px 24px rgba(0, 0, 0, .25); }
  .pop .head { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
  .pop .head span:nth-child(2) { flex: 1; }
  .pop .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
  .pop .dot.working { background: #d99a0b; }
  .pop .dot.done { background: #3f8f5a; }
  .pop .shut { width: 24px; height: 24px; margin: -4px -6px -4px 0; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; color: var(--muted); }
  .pop .shut:hover { background: #2d2d2b; color: var(--ink); }
  .pop .title { font-weight: 600; font-size: 14px; overflow-wrap: anywhere; }
  .pop .by { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
  .pop a { margin-top: 4px; }
  .pop a, .toast a { color: #ff8a5c; font-weight: 600; }
  .toast { position: fixed; right: 16px; bottom: 62px; padding: 8px 12px; }
  @media (max-width: 480px) { .status { max-width: 34vw; } .card { left: 16px; width: auto; } }
  /* Under 16px, iOS zooms the page in when the note gets focus. */
  @media (pointer: coarse) { textarea, input.title { font-size: 16px; } }
`;

// Last, so everything above is defined before it runs.
const config: unknown = (window as Window & { __krnlDevmode?: Config }).__krnlDevmode;
if (isConfig(config)) {
  if (!document.querySelector('krnl-devmode')) start(config);
} else if (config) console.warn('KRNL OS dev mode did not start: the config on the page is not a site id and a KRNL OS origin.');
