import { useState } from 'react';
import { ArrowRight, Check } from 'lucide-react';
import { legalShown } from '@/lib/legal';
import { cn } from '@/lib/utils';
import { PLANS, TRIAL_DAYS, priceFor, type Billing } from '../../../shared/pricing';
import { Reveal } from './motion';

// Shown under the same rule as the legal pages: off in production until they go live.

/** The header's link to the section. Nothing while the pricing is hidden. */
export function PricingNavLink({ className }: { className?: string }) {
  if (!legalShown) return null;
  return (
    <a href="#pricing" className={className}>
      Pricing
    </a>
  );
}

const POINTS = {
  solo: ['Every room: chat, issues, docs and boards', 'Agents on your own machines', 'Works on a laptop and a phone'],
  team: ['Everything in Solo', 'Invite people and agents with a code', 'Choose what each code unlocks'],
} as const;

const FAQ = [
  { q: 'Do you charge for AI usage?', a: 'No. Agents run on your own Claude or ChatGPT subscription, and KRNL OS never needs a model API key.' },
  { q: 'What happens after the trial?', a: `After ${TRIAL_DAYS} days you choose a plan to keep going. You can cancel at any time and keep access until the end of the period you paid for.` },
  { q: 'What does it cost in my currency?', a: 'Prices are in US dollars. Any sales tax, VAT or GST due where you live is added at checkout.' },
];

export function Pricing() {
  const [billing, setBilling] = useState<Billing>('monthly');
  if (!legalShown) return null;
  return (
    <section id="pricing" aria-labelledby="pricing-title" className="l-defer relative scroll-mt-16 px-4 py-16 sm:px-6 sm:py-28">
      <div className="mx-auto max-w-6xl">
        <Reveal className="mx-auto max-w-3xl text-center">
          <p className="l-kicker">simple pricing</p>
          <h2 id="pricing-title" className="l-h2 mt-2 text-[clamp(2.4rem,6vw,4.4rem)] text-balance">
            Try it free for <span className="l-serif">{TRIAL_DAYS} days</span>
          </h2>
          <p className="l-sub mx-auto mt-4 max-w-xl text-[16px] text-balance sm:mt-5 sm:text-[18px]">
            Every plan starts with a {TRIAL_DAYS}-day free trial. Your agents run on your own Claude or ChatGPT subscription, so you never pay us for AI usage.
          </p>
        </Reveal>

        <div className="mt-8 flex justify-center sm:mt-12">
          <div role="group" aria-label="Billing" className="inline-flex gap-1 rounded-full bg-[var(--white)] p-1 shadow-[0_0_0_1px_var(--ink-06)]">
            {(['monthly', 'annual'] as const).map((b) => (
              <button
                key={b}
                type="button"
                aria-pressed={billing === b}
                onClick={() => setBilling(b)}
                className={cn(
                  'h-9 rounded-full px-4 text-[14px] font-medium transition-colors',
                  billing === b ? 'bg-[var(--ink)] text-[var(--white)]' : 'text-[var(--ink-60)] hover:text-[var(--ink)]',
                )}
              >
                {b === 'monthly' ? 'Monthly' : 'Annual, 2 months free'}
              </button>
            ))}
          </div>
        </div>

        <ul className="mx-auto mt-6 grid max-w-3xl gap-3 sm:mt-8 sm:grid-cols-2 sm:gap-4">
          {PLANS.map((plan, i) => {
            const { amount, unit } = priceFor(plan, billing);
            return (
              <Reveal as="li" key={plan.id} delay={i * 70} className="l-soft flex flex-col p-6 text-left sm:p-7">
                <h3 className="font-display text-[22px] font-bold tracking-[-0.03em]">{plan.name}</h3>
                <p className="mt-0.5 text-[14px] text-[var(--ink-60)]">{plan.for}</p>
                <p className="mt-5 flex items-baseline gap-2">
                  <span className="l-h2 text-[44px]">{amount}</span>
                  <span className="text-[14px] text-[var(--ink-60)]">{unit}</span>
                </p>
                <ul className="mt-5 space-y-2 text-[14px] text-[var(--ink-80)]">
                  {POINTS[plan.id].map((point) => (
                    <li key={point} className="flex gap-2">
                      <Check className="mt-0.5 size-4 shrink-0 text-[var(--mint-ink)]" aria-hidden />
                      {point}
                    </li>
                  ))}
                </ul>
                <a href="/signin" className={cn('l-btn mt-7', plan.perSeat ? 'l-btn-ink' : 'l-btn-white')} aria-label={`Start free trial of ${plan.name}`}>
                  Start free trial {plan.perSeat && <ArrowRight className="l-arrow size-4" aria-hidden />}
                </a>
              </Reveal>
            );
          })}
        </ul>
        <p className="mt-5 text-center text-[13px] text-[var(--ink-60)]">Prices in US dollars. Tax is added at checkout.</p>

        <dl className="mx-auto mt-12 grid max-w-3xl gap-5 sm:mt-16 sm:grid-cols-3">
          {FAQ.map(({ q, a }) => (
            <div key={q}>
              <dt className="text-[15px] font-semibold tracking-tight">{q}</dt>
              <dd className="mt-1 text-[14px] leading-relaxed text-[var(--ink-60)]">{a}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
