import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { densityVariables as steps } from '../src/theme/density';

const densityVariables: Record<string, string> = steps('regular');
import { theme } from './themeDeclarations';
import { avatarPx } from '../src/shell/Avatar';
import { buttonVariants } from '../src/components/ui/button';

/*
 * The wave 1 tokens of docs/design/kernel-ui-spec.md, read from src/index.css and the shared primitives, so a later
 * change cannot quietly bring back the near-duplicates the audit found (radii 7 and 8 side by side, hand-written
 * tracking, transition-all, an orange main button on every page).
 */
const hub = join(__dirname, '..');
const css = readFileSync(join(hub, 'src/index.css'), 'utf8');
const html = readFileSync(join(hub, 'index.html'), 'utf8');
const uiDir = join(hub, 'src/components/ui');
const ui = readdirSync(uiDir)
  .filter((n) => n.endsWith('.tsx'))
  .map((n) => ({ name: n, text: readFileSync(join(uiDir, n), 'utf8') }));

describe('radii', () => {
  it('collapse to 4, 6, 8 and 12', () => {
    const radii = Object.entries(theme).filter(([k]) => /^--radius-/.test(k) && k !== '--radius-sm');
    expect(new Set(radii.map(([, v]) => v))).toEqual(new Set(['4px', '6px', '8px', '12px']));
    // sm is an alias of xs only, so it tracks it.
    expect(theme['--radius-sm']).toBe('var(--radius-xs)');
    expect(theme['--radius-md']).toBe('6px');
    expect(theme['--radius-lg']).toBe('8px');
    expect(theme['--radius-2xl']).toBe('12px');
  });

  it('the sheet takes 12', () => {
    const frame = readFileSync('src/shell/frame.css', 'utf8');
    expect(frame.slice(frame.indexOf(".shell-stage > main[data-slot='sidebar-inset'] {"))).toMatch(/^[^{]*\{[^&]*border-radius: var\(--radius-2xl\)/);
  });

  it('menus, pickers and mentions share one highlighted fill', () => {
    const command = ui.find((f) => f.name === 'command.tsx')!.text;
    const styles = readFileSync(join(hub, 'src/krnl-ui.css'), 'utf8');
    const highlight = styles.slice(styles.indexOf(":is([role^='menuitem'], [data-slot='select-item'])")).split('}')[0];
    expect(highlight).toContain('[data-highlighted]');
    expect(highlight).toContain("[data-slot='command-item'][data-selected='true']");
    expect(highlight).toContain("[data-slot='mention-option'][aria-selected='true']");
    expect(highlight).toContain('background-color: var(--ink-200)');
    expect(highlight).toContain('background-color: var(--fill-pressed)');
    expect(command).not.toMatch(/data-selected:bg-muted/);
  });
});

describe('type', () => {
  it('uses the original fonts and fractional advances at both pixel densities', () => {
    const sheet = readFileSync(join(hub, 'src/krnl-ui.css'), 'utf8');
    expect(html).toContain('/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2');
    expect(sheet).not.toContain('@font-face');
    expect(sheet).toContain('text-rendering: var(--type-rendering)');
    expect(sheet).toContain('button, input, select, textarea { text-rendering: inherit; }');
    expect(densityVariables['--type-rendering']).toBe('geometricPrecision');
    for (const step of ['xs', 'sm', 'base'] as const) {
      expect(densityVariables[`--text-${step}--letter-spacing`]).toBe('0em');
    }
    expect(sheet.match(/\bletter-spacing: [^;]+;/g)).toEqual(['letter-spacing: var(--type-label-spacing);']);
  });

  it('every step carries its own letter-spacing', () => {
    for (const step of ['3xs', '2xs', 'xs', 'sm', 'base', 'md', 'lg', 'xl', '2xl']) {
      expect(theme[`--text-${step}--letter-spacing`], step).toMatch(/^-?\d*\.?\d+em$/);
    }
    expect(theme['--text-sm--letter-spacing']).toBe('-0.01em');
    expect(theme['--text-xl--letter-spacing']).toBe('-0.018em');
  });

  it('bold and extrabold draw at 600', () => {
    expect(theme['--font-weight-bold']).toBe('600');
    expect(theme['--font-weight-extrabold']).toBe('600');
  });

  it('defines the type roles', () => {
    for (const name of ['type-title', 'type-display', 'type-section', 'type-label', 'type-doc']) {
      expect(css).toContain(`@utility ${name} `);
    }
  });
});

describe('grid, motion and layers', () => {
  it('has every height of the grid and nothing else', () => {
    const heights = Object.keys(theme).filter((k) => k.startsWith('--h-'));
    expect(heights).toEqual(['--h-16', '--h-20', '--h-24', '--h-28', '--h-32', '--h-36', '--h-40', '--h-44', '--h-48', '--h-52', '--h-56']);
    for (const h of heights) expect(theme[h]).toBe(`${h.slice(4)}px`);
  });

  it('names the durations and easings', () => {
    expect(theme).toMatchObject({ '--dur-fast': '100ms', '--dur-base': '150ms', '--dur-slow': '200ms', '--dur-pulse': '2000ms' });
    expect(theme['--ease-standard']).toBe('cubic-bezier(0.4, 0, 0.2, 1)');
    expect(theme['--ease-out']).toBe('cubic-bezier(0.23, 1, 0.32, 1)');
    expect(theme['--ease-in']).toBe('cubic-bezier(0.4, 0, 1, 1)');
    expect(theme['--default-transition-duration']).toBe('var(--dur-fast)');
  });

  it('the primitives take their durations and layers from the tokens', () => {
    const layered = ['alert-dialog', 'dialog', 'dropdown-menu', 'popover', 'select', 'sheet', 'switch', 'tooltip'];
    for (const name of layered) {
      const text = ui.find((f) => f.name === `${name}.tsx`)!.text;
      expect(text, name).not.toMatch(/duration-(?:100|150|200)(?![\d])/);
      expect(text, name).not.toMatch(/(?<![\w-])z-50(?![\d])/);
    }
    const tooltip = ui.find((f) => f.name === 'tooltip.tsx')!.text;
    expect(tooltip).toContain('isolate z-(--z-tooltip)');
    const popover = ui.find((f) => f.name === 'popover.tsx')!.text;
    expect(popover).toContain('isolate z-(--z-layer)');
    const sonner = ui.find((f) => f.name === 'sonner.tsx')!.text;
    expect(sonner).toContain('zIndex: "var(--z-toast)"');
  });

  it('scrollbars are overlay style in WebKit too (spec 4.6)', () => {
    expect(css).toMatch(/::-webkit-scrollbar \{ width: 8px; height: 8px; background: transparent; \}/);
    expect(css).toMatch(/::-webkit-scrollbar-thumb \{ background: transparent; border-radius: 9999px; \}/);
    expect(css).toMatch(/:hover::-webkit-scrollbar-thumb \{ background: var\(--fill-pressed\); \}/);
  });

  it('the rise is 200 ms and only plays while the route is new', () => {
    expect(css).not.toMatch(/0\.32s/);
    expect(css).toMatch(/:root\[data-rise\] \.animate-rise \{ animation: atlas-rise var\(--dur-slow\)/);
  });

  it('one stroke for every icon', () => {
    expect(css).toMatch(/\.lucide \{ stroke-width: 1\.75; \}/);
  });
});

describe('the shared primitives', () => {
  it.each(ui.map((f) => [f.name, f.text] as const))('%s has no transition-all, ring focus, hand radius or tracking', (_n, text) => {
    expect(text).not.toMatch(/transition-all/);
    expect(text).not.toMatch(/focus-visible:ring-(?:2|\[3px\])/);
    expect(text).not.toMatch(/rounded-\[/);
    expect(text).not.toMatch(/tracking-\[/);
  });

  it('the primary button is ink; orange is only the attention variant', () => {
    const primary = buttonVariants({ variant: 'primary' });
    expect(primary).toContain('bg-foreground');
    expect(primary).not.toContain('primary-fill');
    expect(buttonVariants()).toBe(primary);
    expect(buttonVariants({ variant: 'attention' })).toContain('bg-primary-fill');
    expect(buttonVariants({ variant: 'attention' })).toContain('border-ring');
    // The wave 2 shims are gone (spec 8, wave 5): the old names draw nothing of their own.
    for (const old of ['default', 'outline', 'destructive']) {
      expect(buttonVariants({ variant: old as 'primary' })).not.toContain('bg-foreground');
      expect(buttonVariants({ variant: old as 'primary' })).not.toContain('bg-fill-hover');
      expect(buttonVariants({ variant: old as 'primary' })).not.toContain('bg-danger-bg');
    }
    expect(buttonVariants({ variant: 'ghost' })).toContain('hover:bg-fill-hover');
    expect(buttonVariants()).not.toMatch(/translate-y/);
    expect(buttonVariants()).not.toContain('bg-clip-padding');
  });

  it('a keycap inherits the filled button ink and has no extra box', () => {
    const kbd = ui.find((f) => f.name === 'kbd.tsx')!.text;
    for (const cls of ['bg-transparent', 'text-current']) {
      expect(kbd).toContain(`group-data-filled/button:${cls}`);
    }
    expect(kbd).not.toContain('group-data-filled/button:ring-1');
    const button = ui.find((f) => f.name === 'button.tsx')!.text;
    expect(button).toMatch(/new Set<string>\(\["primary", "attention", "danger"\]\)/);
    expect(button).toContain('data-filled=');
    expect(buttonVariants()).toContain('group/button');
  });

  it('avatars land on 16, 20, 24 or 32', () => {
    expect([avatarPx('xs'), avatarPx('sm'), avatarPx('md'), avatarPx('lg')]).toEqual([16, 20, 24, 32]);
  });
});

describe('the app shell page', () => {
  it('does not preload the landing page font', () => {
    expect(html).not.toMatch(/bricolage/i);
  });

  it('uses the Mixed frame colour before the theme script runs', () => {
    expect(html).toContain('<meta name="theme-color" content="#181816" />');
  });
});
