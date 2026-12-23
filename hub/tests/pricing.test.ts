// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, test } from 'vitest';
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
    expect(pricingPage).toContain('No card is needed.');
    expect(pricingPage).toContain('with a minimum of 2 seats');
    expect(pricingPage).toContain('The workspace owner counts as a seat');
    expect(pricingPage).toContain('AIs and guests are free.');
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

describe('Cloud plans', () => {
  test('publishing the policies does not require account acceptance', async () => {
    const { REQUIRE_TERMS_ACCEPTANCE } = await import('../shared/legal');
    expect(REQUIRE_TERMS_ACCEPTANCE).toBe(false);
  });

  test('both plans lead to Cloud sign-up and explain the trial', async () => {
    const { Landing } = await import('../src/pages/Landing');
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    await act(async () => root.render(createElement(Landing)));
    expect(host.querySelector('nav a[href="#pricing"]')?.textContent).toBe('Pricing');
    const section = host.querySelector('#pricing')!;
    // The same terms as the legal page above.
    expect(section.textContent).toContain('No card. Your workspace pauses after 14 days unless you choose a plan');
    expect(section.textContent).not.toContain('You need a card');
    expect(section.textContent).toContain(`${TRIAL_DAYS} days free on Solo and Team, once for each owner.`);
    expect(section.textContent).toContain('Each also gets a private Personal workspace. Guests and AIs are free.');
    const plans = [...section.querySelectorAll('article')];
    expect(plans.map((plan) => plan.querySelector('h3')?.textContent)).toEqual(['Solo', 'Team', 'Your own server']);
    const [solo, team] = plans;
    expect(solo.textContent).toMatch(/\$19\s*a month/);
    expect(team.textContent).toMatch(/\$75\s*a month\$25 a person, for two people or more/);
    for (const plan of [solo, team]) expect(plan.querySelector('a')?.href).toBe('https://app.krnlcloud.app/signup');
    // The price follows the number of people, and stops at the smallest team.
    const [fewer, more] = team.querySelectorAll('button');
    await act(async () => more.click());
    expect(team.textContent).toMatch(/\$100\s*a month/);
    await act(async () => fewer.click());
    await act(async () => fewer.click());
    expect(team.textContent).toMatch(/\$50\s*a month/);
    expect(team.textContent).toContain('2 people');
    expect(fewer.disabled).toBe(true);
    await act(() => root.unmount());
    host.remove();
  });
});
