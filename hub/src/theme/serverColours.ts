import { rgba, type Theme } from './contract';
import { variables } from './variables';

export const serverColours = {
  'ink': 'foreground',
  'ring': 'ring',
  'muted': 'muted-foreground',
  'field': 'faint-foreground',
  'border': 'ink-200',
  'line': 'ink-300',
  'soft': 'secondary',
  'canvas': 'sidebar',
  'card': 'card',
  'accent': 'accent-500',
  'tint': 'accent-50',
  'success': 'success-fg',
  'success-bg': 'success-bg',
  'warning': 'warning-fg',
  'warning-bg': 'warning-bg',
  'danger': 'danger-fg',
  'danger-bg': 'danger-bg',
  'info': 'info-fg',
  'info-bg': 'info-bg',
  'hover': 'fill-hover',
  'strong': 'ink-800',
  // Words, lines and the lit button on the ground itself, which a theme may make dark under a light page.
  'on': 'sidebar-accent-foreground',
  'on-muted': 'sidebar-foreground',
  'on-line': 'sidebar-border',
  'pop': 'sidebar-ring',
  'lit': 'sidebar-primary',
  'on-lit': 'sidebar-primary-foreground',
};

// A custom choice can be private. Share only colour channels, in the order
// checked by the generator. No theme name, account details or CSS cross over.
export function colourChannels(theme: Theme) {
  const v = variables(theme);
  const hex = (value: number, digits: number) => value.toString(16).padStart(digits, '0');
  return Object.values(serverColours)
    .map((name) => {
      const [r, g, b, a] = rgba(v['--' + name])!;
      return hex(r, 2) + hex(g, 2) + hex(b, 2) + hex(Math.round(a * 10000), 4);
    })
    .join('');
}
