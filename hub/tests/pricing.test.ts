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
  test('gives each plan its monthly price', () => {
    const [solo, team] = PLANS;
    expect(priceFor(solo)).toEqual({ amount: '$19', unit: 'a month' });
    expect(priceFor(team)).toEqual({ amount: '$25', unit: 'per seat a month' });
  });

  test('the legal pricing page says the same as the source', () => {
    expect(pricingPage).toContain(`${TRIAL_DAYS}-day free trial`);
    expect(pricingPage).toContain('Plans are billed monthly');
    for (const plan of PLANS) {
      const line = pricingPage.split('\n').find((l) => l.startsWith(`- **${plan.name},**`));
      expect(line, plan.name).toBeDefined();
      const { amount, unit } = priceFor(plan);
      expect(line).toContain(`${amount} ${unit}`);
    }
    // No price on the page that the source does not have.
    const amounts = new Set(PLANS.map((plan) => priceFor(plan).amount));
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
    const cards = [...shown.host.querySelectorAll('#pricing h3')];
    expect(cards.map((heading) => heading.textContent)).toEqual(['Solo', 'Team']);
    const soloCard = cards[0].closest('li');
    const teamCard = cards[1].closest('li');
    expect(soloCard?.textContent).toMatch(/\$19\s*a month/);
    expect(teamCard?.textContent).toMatch(/\$25\s*per seat a month/);
    for (const card of [soloCard, teamCard]) {
      expect(card?.textContent).toContain('Choose what each code unlocks');
    }
    expect(shown.host.querySelector('#pricing button')).toBeNull();
    await shown.unmount();
  });
});
