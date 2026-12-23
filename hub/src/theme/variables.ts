import { attentionLift, graphiteAdd, mixed, orange } from './builtins';
import { densityVariables } from './density';
import { rgba, type Theme } from './contract';

function fontStack(face: Theme['values']['type']['sans'], widget = false) {
  const fallback =
    face === 'Geist' ? 'ui-sans-serif, system-ui, sans-serif' : "ui-monospace, 'SF Mono', Menlo, monospace";
  const local = widget ? `'${face}', ` : '';
  return `'${face} Variable', ${local}${fallback}`;
}

// Widget protocol 1 uses local font fallbacks because it cannot download fonts.
// Preserve its historical type sizes until a widget migration can change them.
export function widgetVariables(theme: Theme, names: readonly string[]) {
  const page = variables(theme);
  const { control, card } = theme.values.shape;
  return {
    ...Object.fromEntries(names.map((name) => [name, page[name]])),
    '--font-sans': fontStack(theme.values.type.sans, true),
    '--font-mono': fontStack(theme.values.type.mono, true),
    // Protocol 1 drew controls at 7 px and cards at 10. Its corners scale with the theme, and square stays square.
    '--radius-md': Math.max(Math.min(control, 7), control - 2) + 'px',
    '--radius-xl': (card ? Math.max(Math.min(card + 2, 10), card) : 0) + 'px',
    '--text-md': '0.9375rem',
    '--text-xl': '1.25rem',
    '--text-2xl': '1.75rem',
  };
}

/** The type and the corners. */
export function sizes({ type, shape }: Theme['values']): Record<string, string> {
  const rem = (n: number) => n / 16 + 'rem';
  return {
    '--font-sans': fontStack(type.sans),
    '--font-mono': fontStack(type.mono),
    '--text-3xs': rem(type.initial),
    '--text-2xs': rem(type.count),
    '--text-xs': rem(type.caption),
    '--text-sm': rem(type.control),
    '--text-base': rem(type.body),
    '--text-md': rem(type.title),
    '--text-lg': rem(type.lead),
    '--text-xl': rem(type.heading),
    '--text-2xl': rem(type.display),
    '--radius': rem(shape.card),
    '--radius-xs': shape.small + 'px',
    '--radius-sm': shape.small + 'px',
    '--radius-md': shape.control + 'px',
    '--radius-lg': shape.card + 'px',
    '--radius-xl': shape.card + 'px',
    '--radius-2xl': shape.panel + 'px',
    '--radius-3xl': shape.panel + 'px',
    '--radius-4xl': shape.panel + 'px',
  };
}

function motionVariables({ tempo, distance, still }: Theme['values']['motion']) {
  const round = (n: number) => Number(n.toFixed(4));
  const duration = (ms: number, most = 250) => (still ? 0.01 : round(Math.min(most, ms * tempo))) + 'ms';
  const travel = still ? 0 : distance;
  return {
    '--dur-fast': duration(100),
    '--dur-base': duration(150),
    '--dur-slow': duration(200),
    '--dur-long': duration(350, 450),
    '--dur-fold': duration(550, 700),
    '--dist-rise': round(4 * travel) + 'px',
    '--dist-sheet': round(40 * travel) + 'px',
    '--scale-pop': String(round(1 - 0.02 * travel)),
  };
}

// Keep compatibility names here. The format contains only literal values.
// A sidebar alias always points at the frame, even when read from the page.
export function variables(theme: Theme, surface: 'page' | 'frame' = 'page'): Record<string, string> {
  const { surfaces: s, text: t, controls: c, actions: a, feedback: f, data: d } = theme.values[surface];
  const frame = theme.values.frame;
  const depth = theme.values.depth[surface];
  const shadow = ({ x, y, blur, spread, colour }: typeof depth.edge) => {
    const px = (n: number) => (n ? n + 'px' : '0');
    return [x, y, blur, ...(spread ? [spread] : [])].map(px).join(' ') + ' ' + colour;
  };
  // The project's colour, or the theme's own. KRNL's orange is kept for what waits on someone, so without one it is ink.
  const own = a.attention !== orange;
  const raised = shadow(depth.edge) + (depth.shadow ? ', ' + shadow(depth.shadow) : '');
  const panel = shadow(depth.panelEdge);
  const { density: _density, ...steps } = theme.values.space;
  return {
    ...Object.fromEntries(
      Object.entries(steps).map(([name, px]) => ['--space-' + name.toLowerCase(), px / 16 + 'rem']),
    ),
    ...sizes(theme.values),
    ...densityVariables(theme.values.space.density),
    ...motionVariables(theme.values.motion),
    '--background': s.bg,
    '--paper': s.bg,
    '--card': s.card,
    '--white': s.card,
    '--raised': s.raised,
    '--popover': s.floating,
    '--foreground': t.fg,
    '--card-foreground': t.fg,
    '--popover-foreground': t.fg,
    '--primary': t.fg,
    '--primary-fill': a.attention,
    '--primary-foreground': t.inverted,
    '--tick': own ? a.attention : t.fg,
    '--tick-ink': own ? t.inverted : s.bg,
    '--secondary': s.soft,
    '--secondary-foreground': t.fg,
    '--muted': s.soft,
    '--muted-foreground': t.secondary,
    '--subtle-foreground': t.muted,
    '--faint-foreground': t.faint,
    '--accent': s.highlight,
    '--accent-foreground': t.fg,
    '--destructive': f.dangerInk,
    '--ink-900': t.fg,
    '--ink-800': a.strong,
    '--ink-700': t.secondary,
    '--ink-600': t.secondary,
    '--ink-500': t.muted,
    '--ink-400': t.faint,
    '--ink-300': c.outline,
    '--ink-200': c.divider,
    '--ink-100': c.subtle,
    '--ink-50': c.wash,
    '--border': c.line,
    '--border-strong': c.border,
    '--input': c.input,
    '--ring': c.focus,
    '--fill-hover': c.hover,
    '--fill-selected': c.selected,
    '--rail-add': theme.id === mixed.id ? graphiteAdd : frame.controls.border,
    '--rail-current': `color-mix(in srgb, ${c.hover} 65%, ${c.pressed})`,
    '--fill-pressed': c.pressed,
    '--overlay': s.overlay,
    '--selection': t.selection,
    '--brand': a.brand,
    '--accent-50': a.accentSoft,
    '--accent-100': a.accentTint,
    '--accent-500': a.accent,
    '--accent-600': a.accentHover,
    '--accent-ink': a.accentInk,
    '--success-fg': f.positiveInk,
    '--success-bg': f.positive,
    '--danger-fg': f.dangerInk,
    '--danger-on-solid': s.bg,
    '--attention-lift': attentionLift,
    '--danger-bg': f.danger,
    '--warning-fg': f.warningInk,
    '--warning-bg': f.warning,
    '--info-fg': f.infoInk,
    '--info-bg': f.info,
    '--status-backlog-fg': t.secondary,
    '--status-backlog-bg': c.subtle,
    '--status-todo-fg': a.strong,
    '--status-todo-bg': c.divider,
    '--status-progress-fg': f.warningInk,
    '--status-progress-bg': f.warning,
    '--status-review-fg': f.reviewInk,
    '--status-review-bg': f.review,
    '--status-done-fg': f.positiveInk,
    '--status-done-bg': f.positive,
    '--status-blocked-fg': f.dangerInk,
    '--status-blocked-bg': f.danger,
    '--status-info-fg': f.infoInk,
    '--status-info-bg': f.info,
    '--hue-teal-fg': d.category1Ink,
    '--hue-teal-bg': d.category1,
    '--hue-orange-fg': d.category2Ink,
    '--hue-orange-bg': d.category2,
    '--hue-pink-fg': d.category3Ink,
    '--hue-pink-bg': d.category3,
    '--area-chat': d.communication,
    '--area-issues': d.work,
    '--area-knowledge': d.knowledge,
    '--area-boards': d.planning,
    '--area-agents': d.agent,
    '--area-inbox': d.system,
    '--room-chat': d.communication,
    '--room-issues': d.work,
    '--room-docs': d.knowledge,
    '--room-boards': d.planning,
    '--room-agents': d.agent,
    '--room-inbox': d.system,
    '--chart-1': d.series1,
    '--chart-2': d.series2,
    '--chart-3': d.series3,
    '--chart-4': d.series4,
    '--chart-5': d.series5,
    '--id-l': String(d.identityLightness),
    '--id-c': String(d.identityChroma),
    '--idt-l': String(d.initialLightness),
    '--tint-l': String(d.tintLightness),
    '--tint-c': String(d.tintChroma),
    '--sidebar': frame.surfaces.bg,
    '--sidebar-foreground': frame.text.secondary,
    '--sidebar-primary': frame.actions.attention,
    '--sidebar-primary-foreground': frame.text.inverted,
    '--sidebar-accent': frame.controls.selected,
    '--sidebar-accent-foreground': frame.text.fg,
    '--sidebar-border': frame.controls.line,
    '--sidebar-ring': frame.controls.focus,
    '--elev-1': raised,
    '--elev-2': panel,
    '--elev-raised': raised,
    '--elev-panel': panel,
    '--elev-float': [depth.floatEdge, depth.shade, depth.depth].map(shadow).join(', '),
    '--elev-popover': [depth.shade, depth.depth].map(shadow).join(', '),
    '--glow': a.glow,
    '--texture-ink': s.texture,
    '--texture-ink-accent': s.textureAccent,
    '--texture-opacity': String(s.textureOpacity),
    '--texture-opacity-chrome': String(s.textureQuiet),
    '--texture-opacity-foot': String(s.textureStrong),
    '--grain-opacity': String(s.grain),
  };
}

/** Tailwind's own name for each colour goes with it, so a direct CSS read of either resolves on the same element. */
function named(vars: Record<string, string>) {
  for (const [key, value] of Object.entries(vars)) if (rgba(value)) vars['--color-' + key.slice(2)] = value;
  return vars;
}

/** The colours of one surface of a theme, for an element that keeps them whatever the app is wearing. Sizes and pace stay the app's. */
export function coloursOf(theme: Theme, surface: 'page' | 'frame') {
  return named(Object.fromEntries(Object.entries(variables(theme, surface)).filter(([key, value]) => rgba(value) || key.startsWith('--elev'))));
}

// A nested page must reset any values changed by its enclosing frame.
export function rules(theme: Theme) {
  const root = theme.appearance === 'dark' ? ':root.dark' : ':root:not(.dark)';
  const page = variables(theme);
  const frame = variables(theme, 'frame');
  // Keep shared values on the root. Always set both grounds, even if a custom
  // theme uses the same ground twice, to override the two CSS defaults.
  const different = Object.keys(page).filter(
    (key) => key === '--background' || key === '--paper' || page[key] !== frame[key],
  );
  const scope = (values: Record<string, string>) => named(Object.fromEntries(different.map((key) => [key, values[key]])));
  return {
    [root]: page,
    [root + ' [data-surface="frame"]']: scope(frame),
    [root + ' [data-surface="page"]']: scope(page),
  };
}
