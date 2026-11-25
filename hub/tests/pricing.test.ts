// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PLANS, TRIAL_DAYS, priceFor } from '../shared/pricing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const pricingPage = fs.readFileSync(path.resolve(import.meta.dirname, '../src/pages/legal/pricing.md'), 'utf8');

describe('the price source', () => {
  test('gives each plan its price for each billing period', () => {
    const [solo, team] = PLANS;
    expect(priceFor(solo, 'monthly')).toEqual({ amount: '$19', unit: 'a month' });
    expect(priceFor(solo, 'annual')).toEqual({ amount: '$190', unit: 'a year' });
    expect(priceFor(team, 'monthly')).toEqual({ amount: '$25', unit: 'per seat a month' });
    expect(priceFor(team, 'annual')).toEqual({ amount: '$250', unit: 'per seat a year' });
  });

  test('the legal pricing page says the same as the source', () => {
    expect(pricingPage).toContain(`${TRIAL_DAYS}-day free trial`);
    for (const plan of PLANS) {
      const line = pricingPage.split('\n').find((l) => l.startsWith(`- **${plan.name},**`));
      expect(line, plan.name).toBeDefined();
      expect(line).toContain(`$${plan.monthly} ${plan.perSeat ? 'per seat ' : ''}a month`);
      // The annual figures are still written [confirm: $190] until Rohit confirms them.
      expect(line).toMatch(new RegExp(`\\$${plan.annual}\\]? ${plan.perSeat ? 'per seat ' : ''}a year`));
    }
    // No price on the page that the source does not have.
    const amounts = new Set(PLANS.flatMap((p) => [p.monthly, p.annual]).map((n) => `$${n}`));
    expect(pricingPage.match(/\$\d+/g)!.filter((a) => !amounts.has(a))).toEqual([]);
  });
});

describe('the gate', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.doUnmock('../src/lib/legal');
  });

  test('production hides the pricing while the legal pages are off', async () => {
    vi.stubEnv('DEV', false);
    vi.resetModules();
    const { legalShown } = await import('../src/lib/legal');
    const { LEGAL_LIVE } = await import('../shared/legal');
    expect(legalShown).toBe(LEGAL_LIVE);
  });

  test('local development shows it', async () => {
    vi.stubEnv('DEV', true);
    vi.resetModules();
    expect((await import('../src/lib/legal')).legalShown).toBe(true);
  });

  async function render(shown: boolean) {
    vi.resetModules();
    vi.doMock('../src/lib/legal', () => ({ legalShown: shown }));
    const { Pricing, PricingNavLink } = await import('../src/pages/landing/Pricing');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement('div', null, createElement(PricingNavLink), createElement(Pricing))));
    return { host, unmount: () => act(() => root.unmount()) };
  }

  test('the section and its header link follow the legal pages', async () => {
    const hidden = await render(false);
    expect(hidden.host.innerHTML).toBe('<div></div>');
    await hidden.unmount();

    const shown = await render(true);
    expect(shown.host.querySelector('a[href="#pricing"]')?.textContent).toBe('Pricing');
    expect(shown.host.querySelector('#pricing')).not.toBeNull();
    expect(shown.host.textContent).toContain('$19');
    expect(shown.host.textContent).toContain('$25');

    const annual = [...shown.host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Annual'))!;
    await act(async () => annual.click());
    expect(annual.getAttribute('aria-pressed')).toBe('true');
    expect(shown.host.textContent).toContain('$190');
    expect(shown.host.textContent).toContain('per seat a year');
    await shown.unmount();
  });
});
