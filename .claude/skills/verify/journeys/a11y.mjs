import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

/* Accessibility of the signed-in app, in Mixed, Light and Dark, at the width the run is started with
   (add --phone for 390). Run it with:  atlas-verify.mjs run .claude/skills/verify/journeys/a11y.mjs [--phone]

   It seeds a busier workspace (issues, chat, runs, keys, codes, inbox items), then on the inbox, an issue,
   a page and chat (and, as information, the other main pages) it checks:
   - axe-core with the WCAG 2.0 / 2.1 / 2.2 A and AA rules: no violations;
   - no two buttons, checkboxes or tabs with the same accessible name (a list of "Mark done" tells a screen
     reader user nothing about which row each one is), and no two links with one name to different pages
     unless where they sit tells them apart;
   - the first Tab stop is "Skip to content", it moves focus to main, and the next Tab is inside main;
   - the issue's title is its h1;
   - every Tab stop has a focus ring of at least 3:1 against what is behind it;
   - at phone width, no tap target under 24px (and a count of those under 44px);
   - smooth scrolling asks for the reduced-motion setting (a spy on scrollIntoView). */

const hubRequire = createRequire(new URL('../../../../hub/package.json', import.meta.url));
const axeModule = hubRequire('@axe-core/playwright');
const AxeBuilder = axeModule.default ?? axeModule.AxeBuilder ?? axeModule;

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const NAMED_ROLES = ['button', 'link', 'checkbox', 'switch', 'tab', 'menuitem', 'radio', 'combobox'];

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const phone = page.viewportSize().width < 768;
  const { workspaceId, projectId, channelId, issueId, docId } = state.ids;
  const stamp = Date.now().toString(36);
  const report = { width: page.viewportSize().width, themes: {}, seeded: {} };
  const failures = [];
  const fail = (what) => failures.push(what);

  // ---- A busier workspace, so lists have more than one row. ----
  const existing = await rpc('query', 'issues:list', { projectId });
  if (existing.rows.length < 5) {
    const titles = [
      ['Decide the launch venue', 'todo', 1],
      ['Draft the press note', 'in_progress', 2],
      ['Book the photographer', 'backlog', 3],
      ['Collect the speaker slides', 'done', 0],
    ];
    for (const [title, status, priority] of titles) await rpc('mutation', 'issues:create', { projectId, title, status, priority });
  }
  // My issues has a row to Tab to.
  const me = (await rpc('query', 'workspaces:get', { workspaceId })).me;
  if (!(await rpc('query', 'issues:mine', { workspaceId })).length) await rpc('mutation', 'issues:create', { projectId, title: 'Confirm the catering numbers', status: 'todo', priority: 2, assigneeId: me._id });
  const feed = await rpc('query', 'messages:list', { channelId, paginationOpts: { numItems: 20, cursor: null } });
  if (feed.page.length < 5) {
    const root = await rpc('mutation', 'messages:send', { channelId, body: 'Who is booking the venue? Needs an answer before Friday.', needsReply: true });
    await rpc('mutation', 'messages:send', { channelId, body: 'I can take the venue.', parentId: root });
    await rpc('mutation', 'messages:send', { channelId, body: 'The press note is in the Launch plan page.' });
    await rpc('mutation', 'messages:send', { channelId, body: 'Slides are due on the 3rd.' });
    await rpc('mutation', 'messages:send', { channelId, body: 'Photographer quote came in.' });
  }
  const runbook = await rpc('mutation', 'docs:create', { workspaceId, projectId, title: `Runbook ${stamp}` });
  // A page in a folder: the sidebar shows its row by itself, and that must not move where Tab starts.
  const folderId = await rpc('mutation', 'folders:create', { projectId, name: `Guides ${stamp}` });
  await rpc('mutation', 'folders:file', { kind: 'doc', id: runbook, folderId });
  await rpc('mutation', 'keys:create', { workspaceId, label: `Studio laptop ${stamp}` });
  const desk = await rpc('mutation', 'keys:create', { workspaceId, label: `Desk tower ${stamp}` });
  await rpc('mutation', 'rooms:createCode', { workspaceId });
  await rpc('mutation', 'rooms:createCode', { workspaceId, projectId });

  // An agent on a device: it asks questions (inbox, unread badge), and has a finished run and a queued one.
  const host = `a11y@verify-${stamp}`;
  const device = `verify-${stamp}`;
  const agent = async (action, args = {}) => {
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${desk.key}` },
      body: JSON.stringify({ agent: host, action, args }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, `${action} failed: ${body.error?.message ?? response.status}`);
    return body.result;
  };
  // A current kit: it authorises its launches and knows run levels, as the device kit does today.
  const poll = () => agent('runner_poll', { device, agents: [host], sealed: true, platform: 'linux', kit: 'verify-a11y', authorize: true, levels: true });
  await poll();
  const members = await rpc('query', 'members:list', { workspaceId });
  const hostMember = members.find((m) => m.member.name === host);
  assert.ok(hostMember, 'the device agent did not register');
  const named = await rpc('mutation', 'agents:createAgent', { workspaceId, name: `Scout ${stamp}`, hostId: hostMember.member._id });
  await poll();
  const done = await rpc('action', 'runs:start', { agentId: named, prompt: `Read the launch checklist ${stamp}.`, projectId });
  const claim = await agent('run_claim', { id: done, device, runner: 'synthetic-a11y', hold: true, levels: true, authorize: true, nonce: `a11y-${stamp}` });
  assert.ok(claim.won, `the device did not win its run: ${JSON.stringify(claim)}`);
  // The runner asks leave to start, then reports under the claim's nonce, as dogfood.mjs does.
  await agent('run_update', { id: done, nonce: `a11y-${stamp}`, launch: true });
  await agent('run_update', { id: done, nonce: `a11y-${stamp}`, status: 'done', exit: 0, tail: 'Synthetic output. Nothing was launched.', ...(claim.release ? { release: claim.release } : {}) });
  await rpc('action', 'runs:start', { agentId: named, prompt: `Summarise the press note ${stamp}.`, projectId });
  for (const text of ['Which venue do you want?', 'Can the slides wait?', 'Is the photographer approved?']) {
    await agent('post', { text, to: 'Verify Owner', kind: 'question', needs_reply: true, project: 'Launch' }).catch((e) => report.seeded.inbox = `agent post failed: ${e.message}`);
  }
  report.seeded.ok = true;

  const w = `/w/${workspaceId}`;
  const pages = {
    inbox: state.routes.inbox,
    issue: `${state.routes.issues}/${issueId}`,
    doc: state.routes.doc,
    ...(phone ? { 'chat-index': state.routes.chat } : {}),
    chat: state.routes.chat,
    issues: state.routes.issues,
    project: state.routes.project,
    knowledge: state.routes.knowledge,
    boards: state.routes.boards,
    agents: state.routes.agents,
    'my-issues': `${w}/my-issues`,
    'doc-in-folder': `${w}/p/${projectId}/docs/${runbook}`,
    'settings-members': `${w}/settings/members`,
    'settings-codes': `${w}/settings/codes`,
    'settings-devices': `${w}/settings/agents`,
  };
  const required = new Set(['inbox', 'issues', 'issue', 'doc', 'chat', 'chat-index']);
  async function theme(name) {
    await page.goto(url('/'));
    await page.evaluate((t) => localStorage.setItem('atlas.theme', t), name);
  }

  // What the checks below read colours with.
  await page.addInitScript(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const cx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (s) => {
      cx.clearRect(0, 0, 1, 1);
      cx.fillStyle = '#000';
      cx.fillStyle = s;
      cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (f, b) => [0, 1, 2].map((i) => f[i] * f[3] + b[i] * (1 - f[3]));
    const lum = (c) => {
      const f = (x) => ((x /= 255) <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a, b) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x + 0.05) / (y + 0.05);
    };
    const ground = (from) => {
      const layers = [];
      for (let e = from; e; e = e.parentElement)
        for (const part of ['::before', null]) {
          const style = getComputedStyle(e, part);
          const bg = part && style.content === 'none' ? [0, 0, 0, 0] : rgba(style.backgroundColor);
          if (bg[3] > 0) layers.push(bg);
        }
      let c = [255, 255, 255];
      for (const l of layers.reverse()) c = over(l, c);
      return c;
    };
    window.colours = { rgba, over, ratio, ground };
  });

  /** Focus ring of the element that has focus: where it is drawn, how wide, and its contrast with what is behind it. */
  const focusRing = () =>
    page.evaluate(async () => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      // Rings fade in (transition-all on Button): read them once they have.
      const fading = [];
      for (let e = el, depth = 0; e && depth < 5; e = e.parentElement, depth++) fading.push(...e.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity));
      await Promise.all(fading.map((a) => a.finished.catch(() => {})));
      const { rgba, over, ratio, ground } = window.colours;
      const name = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.id || '').trim().replace(/\s+/g, ' ').slice(0, 50);
      const base = { tag: el.tagName.toLowerCase(), name, inMain: !!el.closest('main'), role: el.getAttribute('role') || '' };
      for (let e = el, depth = 0; e && depth < 5; e = e.parentElement, depth++) {
        const cs = getComputedStyle(e);
        // A row whose link covers it draws the ring on its own fill or on the link's cover, so those count too.
        for (const part of [null, '::before', '::after']) {
          const ring = part ? getComputedStyle(e, part) : cs;
          if (ring.outlineStyle === 'none' || parseFloat(ring.outlineWidth) < 1.5 || (part && ring.content === 'none')) continue;
          const c = rgba(ring.outlineColor);
          const under = part ? ground(e) : ground(e.parentElement ?? e);
          return { ...base, kind: 'outline', width: parseFloat(ring.outlineWidth), on: depth ? 'ancestor' : 'self', ratio: ratio(over(c, under), under), alpha: c[3] };
        }
        const behind = ground(e.parentElement ?? e);
        // Computed box-shadow lists: colour first, then x y blur spread. A ring is a shadow with spread of 2 or more.
        const shadows = cs.boxShadow === 'none' ? [] : cs.boxShadow.split(/,(?![^(]*\))/).map((s) => s.trim()).filter((s) => !s.includes('inset'));
        for (const s of shadows) {
          const m = s.match(/^(rgba?\([^)]*\)|color\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\)|lab\([^)]*\)|#\w+)\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px\s+([\d.]+)px/);
          if (m && parseFloat(m[5]) >= 1.5 && parseFloat(m[4]) <= 1) {
            const c = rgba(m[1]);
            // The colour of the ring on what is behind it; a ring that is the page colour is a gap, not an indicator.
            if (c[3] > 0.2 && ratio(over(c, behind), behind) > 1.3) return { ...base, kind: 'shadow', width: parseFloat(m[5]), on: depth ? 'ancestor' : 'self', ratio: ratio(over(c, behind), behind), alpha: c[3] };
          }
        }
      }
      const cs = getComputedStyle(el);
      // A page's editor shows where you are with its caret, as a text field does; a ring round the whole page says less.
      if (el.isContentEditable && rgba(cs.caretColor)[3] > 0) {
        const behind = ground(el);
        return { ...base, kind: 'caret', width: 1, on: 'self', ratio: ratio(over(rgba(cs.caretColor), behind), behind), alpha: rgba(cs.caretColor)[3] };
      }
      return { ...base, kind: 'none', bg: cs.backgroundColor, border: cs.borderColor };
    });

  async function visit(name, route) {
    // Each visit loads the development server's 600 modules again. The browser may keep the old ones until it runs out of files.
    await page.requestGC();
    await page.goto(url(route));
    await settle();
    if (phone && name === 'chat') {
      await page.getByRole('button', { name: 'Back to list' }).click();
      await page.getByRole('region', { name: 'Chat index' }).getByText('launch', { exact: true }).click();
      await page.getByRole('textbox', { name: 'Message #launch' }).waitFor();
    }
  }

  async function pageChecks(name, route, themeName) {
    const out = { axe: [], axeIncomplete: 0, duplicates: [], tab: [], badRings: [], noRing: [] };
    await visit(name, route);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.themeId), themeName);
    const dark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    assert.equal(dark, themeName === 'dark', `${name}: the page is not in ${themeName} mode`);

    // axe: the WCAG rules, including colour contrast, target size and names.
    const result = await new AxeBuilder({ page }).withTags(TAGS).options({ rules: { 'target-size': { enabled: true } } }).analyze();
    out.axe = result.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      count: v.nodes.length,
      sample: v.nodes.slice(0, 3).map((n) => ({ target: n.target.join(' '), summary: n.failureSummary?.split('\n').slice(0, 3).join(' | ') })),
    }));
    out.axeIncomplete = result.incomplete.filter((i) => i.id === 'color-contrast').reduce((n, i) => n + i.nodes.length, 0);

    // Names that repeat. Links are checked below, by where they go.
    const snapshot = await page.locator('body').ariaSnapshot();
    const counts = new Map();
    for (const line of snapshot.split('\n')) {
      const m = line.match(/^\s*- (\w+) "((?:[^"\\]|\\.)*)"/);
      if (!m || m[1] === 'link' || !NAMED_ROLES.includes(m[1])) continue;
      const k = `${m[1]} "${m[2]}"`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    out.duplicates = [...counts].filter(([, n]) => n > 1).map(([k, n]) => `${n} x ${k}`);
    // Two links with one name are fine when they go to the same page (the sidebar and the breadcrumb), or
    // when what holds them says which is which (WCAG 2.4.4): the list item a sub-list hangs from (a
    // project's Knowledge under its name) or a labelled landmark ("Launch channels").
    out.duplicates.push(
      ...(await page.evaluate(() => {
        const text = (el) =>
          [...el.childNodes]
            .map((n) => (n.nodeType === 3 ? n.textContent : n.nodeType === 1 && n.getAttribute('aria-hidden') !== 'true' ? text(n) : ''))
            .join('');
        const nameOf = (el) => (el.getAttribute('aria-label') ?? text(el)).trim().replace(/\s+/g, ' ');
        const contextOf = (a) => {
          const list = a.closest('li')?.parentElement;
          const item = list?.closest('li');
          const owner = item && [...item.querySelectorAll('a[href],button')].find((el) => !list.contains(el));
          const landmark = a.closest('nav[aria-label],[role=navigation][aria-label],[role=region][aria-label],section[aria-label],[role=group][aria-label]');
          return [landmark?.getAttribute('aria-label'), owner && nameOf(owner)].filter(Boolean).join(' > ') || 'the page';
        };
        const pages = new Map();
        for (const a of document.querySelectorAll('a[href]')) {
          if (a.closest('[aria-hidden=true],[inert]') || !a.getClientRects().length) continue;
          const name = nameOf(a);
          if (!name) continue;
          const key = `link "${name}" in ${contextOf(a)}`;
          const { pathname, search } = new URL(a.href);
          pages.set(key, new Set([...(pages.get(key) ?? []), pathname + search]));
        }
        return [...pages].filter(([, to]) => to.size > 1).map(([key, to]) => `${to.size} x ${key}, to different pages`);
      })),
    );

    // Opening a phone channel moves focus into the conversation. Check the heading,
    // then start from the document again. Blur alone leaves Tab at the last heading.
    if (phone && name === 'chat') {
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1');
      await page.evaluate(() => {
        const body = document.body;
        const previous = body.getAttribute('tabindex');
        body.tabIndex = -1;
        body.focus();
        if (previous === null) body.removeAttribute('tabindex');
        else body.setAttribute('tabindex', previous);
      });
    }

    // Tab order from the top of the page: the skip link first, then main.
    await page.evaluate(() => {
      document.activeElement?.blur?.();
      window.scrollTo(0, 0);
    });
    await page.keyboard.press('Tab');
    const first = await focusRing();
    out.skipLink = { first: first?.name, ring: first && { kind: first.kind, ratio: first.ratio && +first.ratio.toFixed(2) } };
    if (themeName === 'light' && (name === 'inbox' || name === 'issue')) await shot(`a11y-skip-link-focused-${name}${phone ? '-phone' : ''}`);
    if (first?.name !== 'Skip to content') fail(`${name} (${themeName}): the first Tab stop is "${first?.name}", not the skip link`);
    const box = await page.getByRole('link', { name: 'Skip to content' }).boundingBox();
    const view = page.viewportSize();
    if (!box || box.x < 0 || box.y < 0 || box.x + box.width > view.width || box.y + box.height > view.height || box.height < 24) fail(`${name} (${themeName}): the skip link is not visible when focused ${JSON.stringify(box)}`);
    await page.keyboard.press('Enter');
    const landed = await page.evaluate(() => ({ id: document.activeElement?.id, tag: document.activeElement?.tagName.toLowerCase(), hash: location.hash }));
    out.skipLink.landed = landed;
    if (landed.id !== 'main-content' || landed.tag !== 'main') fail(`${name} (${themeName}): the skip link left focus on ${JSON.stringify(landed)}`);
    if (landed.hash) fail(`${name} (${themeName}): the skip link changed the address to ${landed.hash}`);
    await page.keyboard.press('Tab');
    const next = await focusRing();
    out.skipLink.next = next && { name: next.name, inMain: next.inMain };
    // A page with nothing to Tab to in it (an empty state) sends the next Tab on, which is right.
    const empty = await page.evaluate(() => ![...document.querySelectorAll('main a[href], main button, main input, main textarea, main select, main [tabindex]:not([tabindex="-1"])')].some((el) => el.getClientRects().length && !el.disabled));
    if (!next?.inMain && !empty) fail(`${name} (${themeName}): Tab after the skip link did not reach the page (${next?.name})`);

    // Focus rings on the stops in the page, from the top.
    await page.evaluate(() => {
      document.activeElement?.blur?.();
      window.scrollTo(0, 0);
    });
    const seen = new Set();
    for (let i = 0; i < 70; i++) {
      await page.keyboard.press('Tab');
      const ring = await focusRing();
      if (!ring) break;
      const id = `${ring.tag}|${ring.name}|${i > 40 ? i : ''}`;
      if (seen.has(id) && i > 5) continue;
      seen.add(id);
      out.tab.push(`${ring.tag}${ring.role ? `[${ring.role}]` : ''} ${ring.name} :: ${ring.kind}${ring.kind === 'none' ? '' : ` ${ring.width}px ${ring.on} ${ring.ratio.toFixed(2)}:1 a${ring.alpha.toFixed(2)}`}`);
      if (ring.kind === 'none') out.noRing.push(`${ring.tag} ${ring.name}`);
      else if (ring.ratio < 3) out.badRings.push(`${ring.tag} ${ring.name} ${ring.ratio.toFixed(2)}:1`);
    }

    // The list supplies its own checkbox slot. Press the row itself so the box's own hover cannot help it.
    if (name === 'issues' && !phone) {
      const row = page.locator('[data-issue]').filter({ hasText: 'Write the launch checklist' });
      await row.hover();
      await page.mouse.down();
      try {
        const edge = await row.getByRole('checkbox', { checked: false }).evaluate(async (box) => {
          await Promise.all(box.getAnimations().map((a) => a.finished.catch(() => {})));
          const { rgba, over, ratio, ground } = window.colours;
          const under = ground(box.parentElement);
          return box.matches(':hover') ? 0 : ratio(over(rgba(getComputedStyle(box).borderTopColor), under), under);
        });
        if (edge < 3) fail(`issues (${themeName}): the edge of an empty tick box is ${edge.toFixed(2)}:1 on a pressed row`);
      } finally {
        await page.mouse.move(4, 4);
        await page.mouse.up();
      }
    }

    if (name === 'issue') {
      const issue = await rpc('query', 'issues:get', { issueId });
      const heading = page.getByRole('heading', { level: 1 });
      out.h1 = await heading.allTextContents();
      const count = await heading.count();
      if (count !== 1) fail(`issue (${themeName}): ${count} h1 headings`);
      else {
        // The h1 is a hidden copy of the title, and the field that edits it sits beside it (as on a page).
        const title = await page.locator('#issue-title-edit').inputValue();
        if (title !== issue.issue.title) fail(`issue (${themeName}): the title field holds "${title}", not the title`);
        await page.getByRole('heading', { level: 1, name: issue.issue.title }).waitFor({ timeout: 3000 }).catch(() => fail(`issue (${themeName}): the h1 is not named by the issue title`));
      }
    }
    return out;
  }

  for (const themeName of ['mixed', 'light', 'dark']) {
    await theme(themeName);
    report.themes[themeName] = {};
    for (const [name, route] of Object.entries(pages)) {
      let out;
      try {
        out = await pageChecks(name, route, themeName);
      } catch (e) {
        report.themes[themeName][name] = { error: e.message.split('\n')[0] };
        fail(`${name} (${themeName}): ${e.message.split('\n')[0]}`);
        continue;
      }
      report.themes[themeName][name] = out;
      const own = required.has(name);
      if (out.axe.length) (own ? fail : (m) => (out.axeInfo = m))(`${name} (${themeName}): axe ${out.axe.map((v) => `${v.id} x${v.count}`).join(', ')}`);
      if (out.duplicates.length) (own ? fail : () => {})(`${name} (${themeName}): repeated names ${out.duplicates.join('; ')}`);
      if (out.badRings.length) (own ? fail : () => {})(`${name} (${themeName}): focus ring under 3:1 ${out.badRings.join('; ')}`);
      if (out.noRing.length) (own ? fail : () => {})(`${name} (${themeName}): no focus ring on ${out.noRing.join('; ')}`);
    }
  }

  // ---- Phone: tap targets. ----
  if (phone) {
    report.targets = {};
    for (const [name, route] of Object.entries(pages)) {
      await visit(name, route);
      const small = await page.evaluate(() => {
        const sel = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=checkbox],[role=switch],[role=tab],[role=radio],[role=combobox],[role=menuitem],[tabindex]:not([tabindex="-1"])';
        const visible = (el) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && !el.closest('[aria-hidden=true],[inert]');
        };
        /* What a finger can hit: the box, or the 44 px ::after a small control draws round itself on a phone
           (mobile.css), or the ::after a row's link stretches over the whole row (ListRow). */
        const hit = (el) => {
          const r = el.getBoundingClientRect();
          const after = getComputedStyle(el, '::after');
          if (after.content === 'none' || after.position !== 'absolute') return r;
          return { width: Math.max(r.width, parseFloat(after.width) || 0), height: Math.max(r.height, parseFloat(after.height) || 0) };
        };
        const out = { under24: [], under44: 0, total: 0 };
        for (const el of document.querySelectorAll(sel)) {
          if (!visible(el)) continue;
          // Visually hidden text that only a screen reader reaches (the skip link before it has focus).
          const box = el.getBoundingClientRect();
          if (box.width <= 1 && box.height <= 1) continue;
          const r = hit(el);
          // A bare inline link inside a sentence is exempt from the minimum size.
          const inline = el.tagName === 'A' && getComputedStyle(el).display === 'inline' && el.parentElement && /\S/.test([...el.parentElement.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''));
          if (inline) continue;
          out.total++;
          if (r.height < 44 || r.width < 44) out.under44++;
          if (r.height < 24 || r.width < 24) out.under24.push(`${el.tagName.toLowerCase()}${el.getAttribute('role') ? `[${el.getAttribute('role')}]` : ''} "${(el.getAttribute('aria-label') || el.textContent || el.id || '').trim().replace(/\s+/g, ' ').slice(0, 40)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
        return out;
      });
      // Long titles and group counts must fit even when the touch controls are visible.
      const collisions = await page.evaluate(() => {
        const errors = [];
        for (const row of document.querySelectorAll('.shell-index [data-slot=list-row]')) {
          const bounds = row.getBoundingClientRect();
          for (const line of row.querySelectorAll('[data-slot=row-title-text], [data-slot=row-description]')) {
            const box = line.getBoundingClientRect();
            if (box.height && (box.top < bounds.top || box.bottom > bounds.bottom)) errors.push(line.dataset.slot);
          }
        }
        for (const group of document.querySelectorAll('.issue-group')) {
          const count = group.querySelector('h2 span')?.getBoundingClientRect();
          const add = group.querySelector(':scope > button')?.getBoundingClientRect();
          if (count && add?.width && (!count.width || count.right > add.left)) errors.push('group count and add button');
        }
        return errors;
      });
      if (collisions.length) fail(`${name}: index overlap at ${report.width}px in ${collisions.join(', ')}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      report.targets[name] = { under24: small.under24, under44: small.under44, total: small.total, overflow };
      if (small.under24.length) fail(`${name}: tap targets under 24px: ${small.under24.slice(0, 6).join('; ')}`);
      if (overflow) fail(`${name}: the page scrolls sideways at ${report.width}px`);
    }
  }

  // ---- Smooth scrolling asks for reduced motion. ----
  // The page gets two headings through the API, so its outline has an entry that scrolls to one.
  await theme('light');
  const current = await rpc('query', 'docs:get', { docId: state.ids.docId });
  if (!/^# Budget$/m.test(current.markdown ?? '')) {
    await rpc('action', 'docs:write', {
      docId: state.ids.docId,
      markdown: '# Plan\n\nText under the plan.\n\n# Budget\n\nText under the budget.\n',
      expectedRevision: current.doc.revision,
    });
  }
  const asked = {};
  for (const reduce of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion: reduce });
    await page.goto(url(pages.doc));
    await settle();
    await page.getByRole('textbox', { name: 'Document content' }).waitFor();
    await page.evaluate(() => {
      window.__behaviours = [];
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (arg) {
        window.__behaviours.push(typeof arg === 'object' ? arg?.behavior : arg);
        return original.call(this, arg);
      };
    });
    // The outline is in the margin where there is room for it, and in the panel elsewhere.
    const jump = () => page.getByRole('button', { name: /^Budget$/ }).locator('visible=true').first();
    if (!(await jump().count())) {
      const opener = page.getByRole('button', { name: 'Panel', exact: true });
      if (await opener.count()) await opener.click();
    }
    await jump().click({ timeout: 5000 });
    await page.waitForTimeout(300);
    asked[reduce] = await page.evaluate(() => window.__behaviours);
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  report.smoothScroll = asked;
  if (!asked['no-preference'].length || !asked.reduce.length) fail('the outline did not scroll to its heading');
  if (asked['no-preference'].length && !asked['no-preference'].includes('smooth')) fail(`scroll asked for ${asked['no-preference']} without a reduced-motion setting`);
  if (asked.reduce.includes('smooth')) fail('a scroll asked for smooth behaviour although reduced motion was set');

  report.failures = failures;
  console.log(JSON.stringify(report, null, 1));
  assert.deepEqual(failures, [], `${failures.length} accessibility check(s) failed`);
};
