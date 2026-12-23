import type { Density } from './contract';

// Dimensions in CSS pixels at the default text size. A density is independent of the palette.
export const workDensity = {
  avatar: { xs: 'size-4', sm: 'size-5', md: 'size-6', lg: 'size-8' },
  shape: { small: 4, control: 9, card: 10, panel: 14 },
  type: {
    sans: 'Geist',
    mono: 'Geist Mono',
    initial: 10,
    count: 11,
    caption: 12,
    control: 13,
    body: 14,
    title: 17,
    lead: 17,
    heading: 22,
    display: 22,
  },
  metrics: {
    'header': 48,
    'footer': 36,
    'row': 40,
    'nav': 32,
    'status': 16,
    'lane-gap': 12,
    'row-gap': 2,
    'ring-inset': 4,
    'ring': 2,
    'popup-gap': 4,
    'count': 16,
    'count-pad': 4,
    'label-inline': 7,
    'label-block': 2,
    'label-radius': 6,
    'waiting-dot': 6,
    'menu-inset': 5,
    'menu-radius': 10,
    'menu-item-radius': 6,
    'keycap-height': 18,
    'detail': 52,
    'button': 32,
    'hit': 32,
    'tile': 28,
    'inset': 8,
    'gutter': 16,
    'block': 6,
    'text': 12,
    'frame': 14,
    'page': 10,
    'join': 12,
    'corner': 9,
    'body-line': 20,
    'title-line': 28,
    'section-line': 22,
    'control-line': 18,
    'fact-line': 16,
    'radio-dot': 9,
    'choice': 17,
    'keycap': 17,
    'segment-inset': 3,
    'switch': 34,
    'track': 20,
    'thumb': 14,
    'menu-row': 32,
    'field-line': 21,
    'worker': 18,
    'dialog-padding': 24,
    'dialog-title': 22,
    'dialog-line': 27,
  },
} as const;

export const windowDensity = {
  'header': 58,
  'footer': 46,
  'row': 36,
  'detail': 65,
  'button': 34,
  'hit': 32,
  'tile': 32,
  'inset': 12,
  'gutter': 24,
  'frame': 15,
  'page': 12,
  'join': 16,
  'corner': 11,
  'body': 14,
  'body-line': 21,
  'title': 34,
  'title-line': 38,
  'section': 22,
  'section-line': 27,
} as const;

export const phoneDensity = {
  'hit': 48,
  'header': 56,
  'row': 48,
  'detail': 72,
  'body': 16,
  'body-line': 24,
  'title': 30,
  'title-line': 34,
} as const;

function steps(prefix: string, values: Record<string, number>) {
  return Object.fromEntries(Object.entries(values).map(([role, px]) => ['--' + prefix + '-' + role, px / 16 + 'rem']));
}

// Compact and Comfortable move the same rows and controls as spaceFor() does, by the same 4 px. Phone steps
// keep their touch floor.
const spaced = new Set(['row', 'detail', 'nav', 'button', 'hit', 'menu-row']);
const delta: Record<Density, number> = { compact: -4, regular: 0, comfortable: 4 };
const move = (values: Record<string, number>, by: number) =>
  Object.fromEntries(Object.entries(values).map(([role, px]) => [role, spaced.has(role) ? px + by : px]));

export const densityVariables = (density: Density) => ({
  ...steps('work', move(workDensity.metrics, delta[density])),
  ...steps('window', move(windowDensity, delta[density])),
  ...steps('phone', phoneDensity),
  '--work-clearance': 'calc(var(--work-page) + var(--work-join))',
  '--text-work-fact': 'var(--text-2xs)',
  '--work-label-weight': '530',
  '--work-item-weight': '555',
  '--work-heading-weight': '585',
  '--work-selected-weight': '640',
  '--work-disabled': '0.52',
  '--type-rendering': 'geometricPrecision',
  '--type-label-spacing': '0.06em',
  '--text-2xs--letter-spacing': '0.018em',
  '--text-xs--letter-spacing': '0em',
  '--text-sm--letter-spacing': '0em',
  '--text-base--letter-spacing': '0em',
  '--text-xl--letter-spacing': '-0.04em',
  '--text-2xl--letter-spacing': '-0.04em',
  '--text-dialog': 'var(--work-dialog-title)',
  '--text-base--line-height': 'var(--work-body-line)',
  '--text-md--line-height': 'var(--work-section-line)',
  '--text-sm--line-height': 'var(--work-control-line)',
  '--text-2xs--line-height': 'var(--work-fact-line)',
  '--text-xl--line-height': 'var(--work-title-line)',
  '--text-2xl--line-height': 'var(--work-title-line)',
});

// Placeholders and loaded rows use the same minimum. A compact list still takes a full work row.
export const rowHeight = {
  'compact': 'min-h-(--ui-row)',
  'default': 'min-h-(--ui-row)',
  'two-line': 'min-h-(--ui-detail)',
};
