/* Atlas — themes.
 *
 * A theme is data, not code: colour, shape, surface, grain, placement, arrows,
 * motion and typography in one document. They live as JSON under
 * ~/Atlas/.atlas/themes/ so they can be duplicated, edited by hand and deleted.
 *
 * Everything here is decided by the theme, never by a control the user has to
 * find. A theme is the only place a design decision is allowed to live.
 */

const BUILTIN_THEMES = [

  /* ------------------------------------------------------------------ brutalist
   * Flat blocks, black rules, no radius, no shadow. Chosen as the default because
   * it is the one that survives YouTube's encoder: heavy strokes and high contrast
   * stay crisp where hairlines and soft shadows turn to mush. */
  {
    id: 'brutalist',
    name: 'Brutalist',
    colors: {
      canvas: '#E9E7E1', dot: '#CFCBC1',
      paper: '#FFFFFF', paper2: '#F1EFE9',
      line: '#14130F', ink: '#14130F', ink2: '#4E4B44', ink3: '#847F76',
      accent: '#1F2BFF', accentSoft: 'rgba(31,43,255,.13)', danger: '#D02B14',
      panel: 'rgba(255,255,255,.94)', panelLine: '#14130F',
      fills: { white: '#FFFFFF', paper: '#EFEDE6', butter: '#FFE45C',
               sky: '#B9CBFF', sage: '#A6E0BB', blush: '#FFC2C7', ink: '#14130F' },
    },
    shape: { cardRadius: 0, ctrlRadius: 0, cardPad: 24, border: 2, gap: 30 },
    surface: 'graph',
    grain: 0,
    jitter: 0,
    shadow: 'none',
    arrows: { style: 'straight', width: 2.5 },
    motion: { fast: 80, base: 130, ease: 'cubic-bezier(.2,0,0,1)' },
    type: {
      title:     { family: 'sans',  size: 42, weight: 750, tone: 'ink'  },
      headline:  { family: 'sans',  size: 24, weight: 750, tone: 'ink'  },
      text:      { family: 'sans',  size: 16, weight: 400, tone: 'ink'  },
      bullets:   { family: 'sans',  size: 16, weight: 400, tone: 'ink'  },
      toggle:    { family: 'mono',  size: 14, weight: 650, tone: 'ink'  },
      quote:     { family: 'sans',  size: 19, weight: 560, tone: 'ink'  },
      code:      { family: 'mono',  size: 13, weight: 400, tone: 'ink'  },
    },
  },

  /* --------------------------------------------------------------------- paper
   * Warm, flat, hand-placed. Notes sit a fraction of a degree off square and the
   * surface carries a little grain, which is most of why it reads as paper rather
   * than as a web page. */
  {
    id: 'paper',
    name: 'Paper',
    colors: {
      canvas: '#EFE9DC', dot: '#CFC3A9',
      paper: '#FFFCF4', paper2: '#F4EDDC',
      line: '#CDC0A6', ink: '#1E1A13', ink2: '#57503F', ink3: '#8A8168',
      accent: '#A8442A', accentSoft: 'rgba(168,68,42,.14)', danger: '#9A2E1B',
      panel: 'rgba(255,252,244,.93)', panelLine: 'rgba(30,26,19,.14)',
      fills: { white: '#FFFCF4', paper: '#F1E8D4', butter: '#FBE39B',
               sky: '#CFDDF0', sage: '#CFE0C4', blush: '#F2CFC4', ink: '#26221A' },
    },
    shape: { cardRadius: 10, ctrlRadius: 8, cardPad: 26, border: 1.5, gap: 30 },
    surface: 'dots',
    grain: 0.07,
    jitter: 0.55,
    shadow: 'none',
    arrows: { style: 'sketch', width: 2 },
    motion: { fast: 130, base: 250, ease: 'cubic-bezier(.18,.9,.28,1)' },
    type: {
      title:     { family: 'hand',  size: 42, weight: 700, tone: 'ink'  },
      headline:  { family: 'hand',  size: 26, weight: 700, tone: 'ink'  },
      text:      { family: 'serif', size: 17, weight: 400, tone: 'ink'  },
      bullets:   { family: 'serif', size: 17, weight: 400, tone: 'ink'  },
      toggle:    { family: 'hand',  size: 21, weight: 700, tone: 'ink'  },
      quote:     { family: 'serif', size: 19, weight: 400, tone: 'soft' },
      code:      { family: 'mono',  size: 13.5, weight: 400, tone: 'ink' },
    },
  },

  /* ----------------------------------------------------------------- editorial
   * Nothing is a box. Cards sit on the page and hairline rules and whitespace do
   * the separating, the way a printed spread does it. */
  {
    id: 'editorial',
    name: 'Editorial',
    colors: {
      canvas: '#FBFAF7', dot: '#FBFAF7',
      paper: '#FBFAF7', paper2: '#F2F0EA',
      line: 'rgba(17,17,17,.16)', ink: '#111111', ink2: '#4A4741', ink3: '#8B857B',
      accent: '#7A1F1F', accentSoft: 'rgba(122,31,31,.10)', danger: '#7A1F1F',
      panel: 'rgba(251,250,247,.94)', panelLine: 'rgba(17,17,17,.12)',
      fills: { white: '#FBFAF7', paper: '#F2F0EA', butter: '#F6EFD3',
               sky: '#E8EDF2', sage: '#E6EDE2', blush: '#F5E6E2', ink: '#111111' },
    },
    shape: { cardRadius: 0, ctrlRadius: 3, cardPad: 26, border: 1, gap: 34 },
    surface: 'none',
    grain: 0.02,
    jitter: 0,
    shadow: 'none',
    arrows: { style: 'straight', width: 1.2 },
    motion: { fast: 110, base: 200, ease: 'cubic-bezier(.22,.61,.36,1)' },
    type: {
      title:     { family: 'serif', size: 46, weight: 700, tone: 'ink'  },
      headline:  { family: 'serif', size: 26, weight: 700, tone: 'ink'  },
      text:      { family: 'serif', size: 17, weight: 400, tone: 'ink'  },
      bullets:   { family: 'serif', size: 17, weight: 400, tone: 'ink'  },
      toggle:    { family: 'serif', size: 20, weight: 700, tone: 'ink'  },
      quote:     { family: 'serif', size: 20, weight: 400, tone: 'soft' },
      code:      { family: 'mono',  size: 13, weight: 400, tone: 'ink'  },
    },
  },
  /* ------------------------------------------------------------------- marker
   * The counterpart to Brutalist: same conviction, opposite hand. Everything is
   * drawn rather than printed — thick handwriting throughout, heavy strokes,
   * sketched arrows, cards sitting slightly off square. */
  {
    id: 'marker',
    name: 'Marker',
    colors: {
      canvas: '#F2EFE6', dot: '#C9C2B0',
      paper: '#FFFFFF', paper2: '#F4F1E7',
      line: '#1A1712', ink: '#141109', ink2: '#4C463A', ink3: '#837C6C',
      accent: '#D2451E', accentSoft: 'rgba(210,69,30,.14)', danger: '#B62D12',
      panel: 'rgba(255,255,255,.93)', panelLine: '#1A1712',
      fills: { white: '#FFFFFF', paper: '#F4F1E7', butter: '#FFDE59',
               sky: '#9FC4FF', sage: '#93DCA9', blush: '#FFB3B8', ink: '#141109' },
    },
    shape: { cardRadius: 6, ctrlRadius: 6, cardPad: 26, border: 3, gap: 32 },
    surface: 'none',
    grain: 0.06,
    jitter: 0.8,
    shadow: 'hard',
    arrows: { style: 'sketch', width: 3.5 },
    motion: { fast: 110, base: 190, ease: 'cubic-bezier(.2,.8,.3,1)' },
    type: {
      title:     { family: 'marker', size: 46, weight: 700, tone: 'ink'  },
      headline:  { family: 'marker', size: 28, weight: 700, tone: 'ink'  },
      text:      { family: 'marker', size: 17, weight: 400, tone: 'ink'  },
      bullets:   { family: 'marker', size: 17, weight: 400, tone: 'ink'  },
      toggle:    { family: 'marker', size: 21, weight: 700, tone: 'ink'  },
      quote:     { family: 'marker', size: 20, weight: 400, tone: 'soft' },
      code:      { family: 'mono',   size: 13, weight: 400, tone: 'ink'  },
    },
  },
];

/* Roles a theme does not spell out fall back to body text, so a hand-written
   theme file can be as short as a palette. */
const ROLE_FALLBACK = ['accordion', 'link', 'board', 'image', 'widget', 'divider'];

const Themes = {
  all: [],
  active: null,

  async load() {
    let files = [];
    try { files = (await Store.call('themes.list')) || []; } catch {}
    let parsed = files.map(f => { try { return JSON.parse(f); } catch { return null; } }).filter(Boolean);

    // Seed the built-ins the first time, then never overwrite: an edited theme
    // is the user's, and a deleted one should stay deleted.
    const have = new Set(parsed.map(t => t.id));
    const missing = BUILTIN_THEMES.filter(t => !have.has(t.id));
    if (parsed.length === 0) {
      for (const t of BUILTIN_THEMES) await Store.call('themes.write', { id: t.id, data: JSON.stringify(t, null, 2) });
      parsed = BUILTIN_THEMES.map(t => JSON.parse(JSON.stringify(t)));
    } else if (missing.length && !Store.native) {
      parsed = parsed.concat(missing);
    }

    this.all = parsed.length ? parsed : BUILTIN_THEMES.slice();
    return this.all;
  },

  get(id) {
    return this.all.find(t => t.id === id)
        || this.all.find(t => t.id === 'brutalist')
        || this.all[0]
        || BUILTIN_THEMES[0];
  },

  /** Push a theme into CSS custom properties. This is the only place that happens. */
  apply(id) {
    const t = this.get(id);
    this.active = t;
    const root = document.documentElement;
    const set = (k, v) => root.style.setProperty(k, String(v));
    const c = t.colors, s = t.shape, m = t.motion;

    set('--canvas', c.canvas);       set('--canvas-dot', c.dot);
    set('--paper', c.paper);         set('--paper-2', c.paper2);
    set('--line', c.line);           set('--ink', c.ink);
    set('--ink-2', c.ink2);          set('--ink-3', c.ink3);
    set('--accent', c.accent);       set('--accent-soft', c.accentSoft);
    set('--danger', c.danger);
    set('--panel', c.panel);         set('--panel-line', c.panelLine);
    for (const [k, v] of Object.entries(c.fills)) set(`--fill-${k}`, v);

    set('--r-card', s.cardRadius + 'px');
    set('--r-ctrl', s.ctrlRadius + 'px');
    set('--card-pad', s.cardPad + 'px');
    set('--border', s.border + 'px');
    set('--gap', s.gap + 'px');
    set('--grain', t.grain);
    set('--arrow-w', t.arrows.width);

    set('--t-fast', m.fast + 'ms');
    set('--t-base', m.base + 'ms');
    set('--ease', m.ease);

    root.dataset.surface = t.surface;
    root.dataset.shadow = t.shadow;
    root.dataset.arrows = t.arrows.style;
    root.dataset.theme = t.id;
    return t;
  },

  /** Typography for a role, from the active theme. */
  role(kind) {
    const t = this.active || BUILTIN_THEMES[0];
    // A checklist reads as a list, so it follows the list role rather than body
    // text. Named here rather than added to every theme file: the four that ship
    // were seeded to disk long ago and are never overwritten, so a theme the
    // user already has would have no entry for it.
    if (kind === 'checklist') return t.type.checklist || t.type.bullets || t.type.text;
    return t.type[kind] || t.type.text;
  },

  save(theme) { return Store.call('themes.write', { id: theme.id, data: JSON.stringify(theme, null, 2) }); },
  remove(id) { return Store.call('themes.delete', { id }); },
  reveal() { return Store.call('themes.reveal'); },
};

window.Themes = Themes;
window.BUILTIN_THEMES = BUILTIN_THEMES;
