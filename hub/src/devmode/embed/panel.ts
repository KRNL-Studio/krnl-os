/* The Test panel in the dev mode toolbar: the app's own test identities, its scenarios and its
   access check (@krnl/devmode), each call made with a pass KRNL OS just signed. app.ts talks to
   the app; this draws it, inside the overlay's shadow root. */
import { AppError, accessGrid, appDevmode, describeResult, type Offer } from './app';
import { DevmodeError } from './protocol';

type Options = {
  root: ShadowRoot;
  /** KRNL OS, for the "how to set it up" hint. */
  base: string;
  site: string;
  app: ReturnType<typeof appDevmode>;
  /** Called after a sign-in, so the app loads as the test account. */
  reload: () => void;
};

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') =>
  Object.assign(document.createElement(tag), { className: cls, textContent: text });

const button = (text: string, cls = '', aria?: string) => {
  const b = el('button', cls, text);
  b.type = 'button';
  if (aria) b.setAttribute('aria-label', aria);
  return b;
};

/** What went wrong, for a person: KRNL OS (the pass) or the app. */
function problem(e: unknown, mount: string, opts: Options): { text: string; hint?: string } {
  if (e instanceof DevmodeError) {
    if (e.code === 'not_configured') return { text: 'This KRNL OS does not issue dev mode passes yet.' };
    return { text: e.message || 'KRNL OS could not be reached' };
  }
  if (e instanceof AppError && e.code === 'missing')
    return {
      text: `This app has no dev mode at ${mount}, or it does not accept this pass.`,
      hint: `Mount @krnl/devmode there with site ${opts.site}, issuer ${opts.base} and origin ${location.origin}, exactly.`,
    };
  if (e instanceof AppError) return { text: e.message };
  return { text: 'The app could not be reached' };
}

export function testPanel(opts: Options) {
  const { app } = opts;
  const panel = el('section', 'panel');
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Test as');
  const body = el('div', 'body');
  // How the last action went, at the panel's foot, so the toolbar's toast never covers the panel.
  const said = el('p', 'said');
  said.setAttribute('role', 'status');
  said.hidden = true;
  panel.append(head(), body, said);
  opts.root.append(panel);
  const say = (text: string) => {
    said.textContent = text;
    said.hidden = !text;
  };

  let offer: Offer | null = null;
  let busy = false;
  let asIdentity = '';

  function head() {
    const h = el('div', 'head');
    const shut = button('', 'shut', 'Close');
    shut.innerHTML =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    shut.addEventListener('click', close);
    h.append(el('h2', '', 'Test as'), shut);
    return h;
  }

  const show = (...children: Node[]) => body.replaceChildren(...children);

  function fail(e: unknown) {
    const p = problem(e, app.mount, opts);
    const box = el('div', 'problem');
    box.setAttribute('role', 'alert');
    box.append(el('p', '', p.text));
    if (p.hint) box.append(el('p', 'muted', p.hint));
    const again = button('Try again', 'ghost');
    again.addEventListener('click', () => void load());
    box.append(again);
    return box;
  }

  /** Runs one action with every button held, then says how it went. */
  async function act(b: HTMLButtonElement, doing: string, run: () => Promise<void>) {
    if (busy) return;
    busy = true;
    const was = b.textContent;
    panel.querySelectorAll<HTMLButtonElement>('button:not(.shut)').forEach((x) => (x.disabled = true));
    b.textContent = doing;
    say('');
    try {
      await run();
    } catch (e) {
      say(problem(e, app.mount, opts).text);
    } finally {
      busy = false;
      b.textContent = was;
      panel.querySelectorAll('button').forEach((x) => (x.disabled = false));
    }
  }

  function draw(o: Offer) {
    const parts: Node[] = [el('p', 'muted', `On ${location.host}, with a five-minute pass from KRNL OS.`)];
    const label = (id: string) => o.identities.find((i) => i.id === id)?.label ?? id;

    // Identities: sign in as one, and the page reloads as them.
    const people = el('div', 'group');
    people.append(el('h3', '', 'Identities'));
    if (!o.identities.length) people.append(el('p', 'muted', 'The app lists no test identities.'));
    for (const i of o.identities) {
      const row = el('div', 'item');
      const words = el('div', 'words');
      words.append(el('div', 'name', i.label));
      if (i.description) words.append(el('div', 'muted', i.description));
      const go = button('Sign in', '', `Sign in as ${i.label}`);
      go.addEventListener('click', () =>
        void act(go, 'Signing in…', async () => {
          await app.signIn(i.id);
          say(`Signed in as ${i.label}. Reloading…`);
          opts.reload();
        }),
      );
      row.append(words, go);
      people.append(row);
    }
    parts.push(people);

    // Scenarios: put one test account in a known state.
    if (o.scenarios.length && o.identities.length) {
      const group = el('div', 'group');
      const top = el('div', 'grouphead');
      const pick = el('select');
      pick.setAttribute('aria-label', 'Identity for scenarios');
      for (const i of o.identities) pick.append(Object.assign(el('option', '', i.label), { value: i.id }));
      if (!o.identities.some((i) => i.id === asIdentity)) asIdentity = o.identities[0].id;
      pick.value = asIdentity;
      pick.addEventListener('change', () => (asIdentity = pick.value));
      const forWho = el('label', 'for', 'for ');
      forWho.append(pick);
      top.append(el('h3', '', 'Scenarios'), forWho);
      group.append(top);
      for (const s of o.scenarios) {
        const row = el('div', 'item');
        const words = el('div', 'words');
        words.append(el('div', 'name', s.label));
        if (s.description) words.append(el('div', 'muted', s.description));
        const go = button('Run', 'ghost', `Run ${s.label}`);
        go.addEventListener('click', () =>
          void act(go, 'Running…', async () => {
            const who = asIdentity;
            await app.scenario(s.id, who);
            say(`${s.label}: done for ${label(who)}`);
          }),
        );
        row.append(words, go);
        group.append(row);
      }
      parts.push(group);
    }

    // The access check: every identity, and someone signed out, on every page.
    if (o.access) {
      const group = el('div', 'group');
      const top = el('div', 'grouphead');
      top.append(el('h3', '', 'Access'));
      const go = button('Check access', '');
      const out = el('div', 'report');
      out.setAttribute('aria-live', 'polite');
      top.append(go);
      group.append(
        top,
        el('p', 'muted', `${o.access.pages.length} ${o.access.pages.length === 1 ? 'page' : 'pages'}, ${o.identities.length + 1} ways in: signed out and each identity.`),
        out,
      );
      go.addEventListener('click', () =>
        void act(go, 'Checking…', async () => {
          out.replaceChildren(el('p', 'muted', 'Trying every page as everyone…'));
          try {
            out.replaceChildren(...report(o, await app.checkAccess()));
          } catch (e) {
            out.replaceChildren();
            throw e;
          }
        }),
      );
      parts.push(group);
    }
    show(...parts);
  }

  function report(o: Offer, r: Awaited<ReturnType<typeof app.checkAccess>>): Node[] {
    const grid = accessGrid(o, r);
    const labelOf = (id: string | null) => grid.rows.find((x) => x.id === id)?.label ?? id ?? 'Signed out';
    const summary = el(
      'p',
      grid.wrong ? 'summary bad' : 'summary good',
      grid.wrong ? `${grid.wrong} of ${grid.checked} not as expected` : `All ${grid.checked} as expected`,
    );
    const nodes: Node[] = [summary];
    if (grid.wrong) {
      const list = el('ul', 'wrong');
      for (const m of r.mismatches) list.append(el('li', '', describeResult(m, labelOf(m.identity))));
      nodes.push(list);
    }
    const scroll = el('div', 'gridwrap');
    const table = el('table', 'grid');
    table.setAttribute('aria-label', 'Access by identity and page');
    const thead = el('thead');
    const hr = el('tr');
    hr.append(el('th', '', ''), ...grid.pages.map((p) => Object.assign(el('th', '', p), { scope: 'col' })));
    thead.append(hr);
    const tbody = el('tbody');
    for (const row of grid.rows) {
      const tr = el('tr');
      tr.append(Object.assign(el('th', '', row.label), { scope: 'row' }));
      for (const c of row.cells) {
        const td = el('td', c ? (c.ok ? 'ok' : 'no') : '', c ? (c.actual === 'allow' ? 'in' : c.actual === 'deny' ? 'out' : 'error') : '');
        if (c) td.title = describeResult(c, row.label);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scroll.append(table);
    nodes.push(scroll);
    return nodes;
  }

  async function load() {
    say('');
    show(el('p', 'muted', 'Asking KRNL OS for a pass…'));
    try {
      offer = await app.offer();
      draw(offer);
    } catch (e) {
      offer = null;
      show(fail(e));
    }
  }

  function open() {
    panel.hidden = false;
    // Asked again each time it opens: the app may have changed what it offers.
    void load();
  }
  function close() {
    panel.hidden = true;
  }
  return {
    open,
    close,
    toggle: () => (panel.hidden ? open() : close()),
    get isOpen() {
      return !panel.hidden;
    },
    element: panel,
  };
}

export const PANEL_CSS = `
  .panel { position: fixed; right: 16px; bottom: 60px; width: 360px; max-height: calc(100vh - 80px); overflow: auto; padding: 10px 12px 12px; box-shadow: 0 8px 24px rgba(0, 0, 0, .25); }
  .panel .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 2px; }
  .panel h2 { margin: 0; font-size: 14px; font-weight: 600; color: #fff; }
  .panel h3 { margin: 0; font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .panel p { margin: 4px 0; }
  .panel .muted { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
  .panel .group { border-top: 1px solid var(--line); margin-top: 10px; padding-top: 10px; }
  .panel .grouphead { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
  .panel .item { display: flex; align-items: center; gap: 8px; padding: 6px 0; }
  .panel .words { flex: 1; min-width: 0; }
  .panel .name { font-weight: 600; overflow-wrap: anywhere; }
  .panel button:not(.shut) { flex: none; padding: 6px 10px; border-radius: 8px; font-weight: 600; background: var(--accent); color: #fff; min-height: 30px; }
  .panel button.ghost { background: #2d2d2b; color: var(--ink); }
  .panel button:disabled { opacity: .6; cursor: default; }
  .panel .shut { width: 28px; height: 28px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; color: var(--muted); }
  .panel .shut:hover { background: #2d2d2b; color: var(--ink); }
  .panel .for { color: var(--muted); font-size: 12px; display: flex; align-items: center; gap: 4px; }
  .panel select { font: inherit; font-size: 12px; color: var(--ink); background: #2a2a28; border: 1px solid var(--line); border-radius: 6px; padding: 3px 6px; max-width: 160px; }
  .panel .said { margin: 10px 0 0; padding-top: 8px; border-top: 1px solid var(--line); color: var(--ink); overflow-wrap: anywhere; }
  .panel .problem p:first-child { color: var(--ink); }
  .panel .problem button { margin-top: 6px; }
  .panel .summary { font-weight: 600; }
  .panel .summary.good { color: #7fcf97; }
  .panel .summary.bad { color: #ff8a5c; }
  .panel .wrong { margin: 4px 0 8px; padding-left: 18px; color: var(--ink); }
  .panel .wrong li { margin: 2px 0; overflow-wrap: anywhere; }
  .panel .gridwrap { overflow-x: auto; margin-top: 6px; }
  .panel .grid { border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
  .panel .grid th, .panel .grid td { padding: 4px 6px; border: 1px solid var(--line); text-align: center; white-space: nowrap; }
  .panel .grid th { color: var(--muted); font-weight: 500; }
  .panel .grid th[scope=row] { text-align: left; color: var(--ink); }
  .panel .grid td.ok { color: #7fcf97; }
  .panel .grid td.no { color: #fff; background: rgba(234, 71, 17, .55); font-weight: 600; }
  @media (max-width: 480px) { .panel { left: 8px; right: 8px; width: auto; bottom: 58px; max-height: calc(100vh - 74px); } }
  @media (pointer: coarse) { .panel button:not(.shut) { min-height: 36px; } .panel select { font-size: 16px; } }
`;
