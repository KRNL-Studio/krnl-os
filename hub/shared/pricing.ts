// The plans and their prices, in one place. The landing page shows them, and a test checks that
// src/pages/legal/pricing.md says the same.

/** Every plan starts with a free trial of this many days. */
export const TRIAL_DAYS = 14;

export type Billing = 'monthly' | 'annual';

export type Plan = {
  id: 'solo' | 'team';
  name: string;
  /** Who it is for, in a few words. */
  for: string;
  /** US dollars a month, for one person or one seat. */
  monthly: number;
  /** US dollars a year. Still to be confirmed by Rohit (about 2 months free). */
  annual: number;
  perSeat: boolean;
};

export const PLANS: readonly Plan[] = [
  { id: 'solo', name: 'Solo', for: 'For one person', monthly: 19, annual: 190, perSeat: false },
  { id: 'team', name: 'Team', for: 'For a workspace you share', monthly: 25, annual: 250, perSeat: true },
];

/** The price and its unit for a billing period, such as "$25" and "per seat a month". */
export function priceFor(plan: Plan, billing: Billing) {
  const amount = billing === 'monthly' ? plan.monthly : plan.annual;
  const period = billing === 'monthly' ? 'a month' : 'a year';
  return { amount: `$${amount}`, unit: plan.perSeat ? `per seat ${period}` : period };
}
