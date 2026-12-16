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
    expect(pricingPage).toContain('You need a card to start');
    expect(pricingPage).toContain('with a minimum of 2 seats');
    expect(pricingPage).toContain('The workspace owner counts as a seat');
    expect(pricingPage).toContain('Agents and read-only guests are free');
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

  test('the switch stays off until Rohit turns it on, after the lawyer review (docs/go-live.md)', async () => {
    // Turning it on publishes draft pages and asks everyone signed in to accept the Terms, which is recorded on
    // their account and cannot be undone. A change that turns it on changes this line, with the owner's OK.
    const { LEGAL_LIVE } = await import('../shared/legal');
    expect(LEGAL_LIVE).toBe(false);
  });

  test('production follows the legal switch', async () => {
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
    const section = shown.host.querySelector('#pricing');
    expect(section?.textContent).toContain('You need a card to start');
    expect(section?.textContent).toContain('One trial per person and per team');
    expect(section?.textContent).toContain('the workspace is read-only until a paid plan is active');
    expect(section?.textContent).toContain('Agents and read-only guests are free');
    const cards = [...shown.host.querySelectorAll('#pricing h3')];
    expect(cards.map((heading) => heading.textContent)).toEqual(['Solo', 'Team']);
    const soloCard = cards[0].closest('li');
    const teamCard = cards[1].closest('li');
    expect(soloCard?.textContent).toMatch(/\$19\s*a month/);
    expect(teamCard?.textContent).toMatch(/\$25\s*per seat a month/);
    expect(teamCard?.textContent).toContain('From 2 seats, including the workspace owner');
    for (const card of [soloCard, teamCard]) {
      expect(card?.textContent).toContain('Choose what each code unlocks');
    }
    expect(shown.host.querySelector('#pricing button')).toBeNull();
    await shown.unmount();
  });
});
