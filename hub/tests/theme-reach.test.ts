// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { light } from '../src/theme/builtins';
import { applyTheme, subscribeTheme } from '../src/theme/resolver';
import { isTheme } from '../src/theme/contract';
import { variables } from '../src/theme/variables';
import { optionSwatch, TONE_TOKENS } from '../src/databases/presentation';
import { readTheme, themeCss } from '../src/components/intelligent-ui/widgetBridge';
import { burnRunwayGaugeWidget, withGaugeLayout } from '../src/components/intelligent-ui/templates/burnTracker';
import { loud, reachThemes } from './themeReach';

describe('a change within one appearance', () => {
  it('updates the board sheet and asks the minimap to redraw without reloading', async () => {
    applyTheme(light);
    const frame = document.implementation.createHTMLDocument();
    const child = new EventTarget();
    const draw = vi.fn();
    child.addEventListener('krnl-theme', draw);
    const script = readFileSync('public/canvas/look.js', 'utf8');
    runInNewContext(script, { window: child, document: frame, parent: window, MutationObserver, Event });
    expect(draw).toHaveBeenCalledOnce();
    applyTheme(loud);
    await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
    expect(frame.getElementById('krnl-theme')!.textContent).toContain(loud.values.page.surfaces.bg);
    child.dispatchEvent(new Event('pagehide'));
    applyTheme(light);
  });

  it('publishes the new palette, square corners, spacing and type to widgets', () => {
    applyTheme(light);
    const old = readTheme();
    const received: ReturnType<typeof readTheme>[] = [];
    const stop = subscribeTheme(() => received.push(readTheme()));
    applyTheme(loud);
    stop();
    applyTheme(light);
    expect(received).toHaveLength(1);
    expect(themeCss(received[0])).not.toBe(themeCss(old));
    expect(received[0].tokens).toMatchObject({
      '--background': loud.values.page.surfaces.bg,
      '--radius-md': '0px',
      '--radius-xl': '0px',
      '--spacing': '0.25rem',
      '--text-sm': '0.875rem',
      '--font-sans': expect.stringContaining('Geist Mono'),
      '--elev-float': variables(loud)['--elev-float'],
    });
  });

  it('uses the shared grid for the stock gauge and preserves edited HTML', () => {
    const html = burnRunwayGaugeWidget.htmlBundle;
    expect(withGaugeLayout(html)).toContain('var(--spacing)');
    expect(withGaugeLayout(html + 'edited')).toBe(html + 'edited');
  });

  it.each(Object.values(reachThemes))('resolves every option tone for $id', (theme) => {
    expect(isTheme(theme)).toBe(true);
    const page = variables(theme);
    for (const [fill, ink] of Object.values(TONE_TOKENS)) {
      expect(page[fill]).toBeTruthy();
      expect(page[ink]).toBeTruthy();
    }
    const [blue] = TONE_TOKENS[optionSwatch('#1f5fbf').tone];
    expect(page[blue]).toBe(theme.values.page.feedback.info);
  });
});
