// The plans and their prices, in one place. The landing page shows them, and a test checks that
// src/pages/legal/pricing.md says the same.

/** Trial length for eligible owners on either plan. */
export const TRIAL_DAYS = 14;

export type Plan = {
  id: 'solo' | 'team';
  name: string;
  /** US dollars a month, for one person or one seat. */
  monthly: number;
  perSeat: boolean;
};

export const PLANS: readonly Plan[] = [
  { id: 'solo', name: 'Solo', monthly: 19, perSeat: false },
  { id: 'team', name: 'Team', monthly: 25, perSeat: true },
];

/** The monthly price and its unit, such as "$25" and "per seat a month". */
export function priceFor(plan: Plan) {
  return { amount: `$${plan.monthly}`, unit: plan.perSeat ? 'per seat a month' : 'a month' };
}
