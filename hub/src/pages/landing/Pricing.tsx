import { duration } from '@/lib/dates';
import { ArrowRight, Check } from 'lucide-react';
import { legalShown } from '@/lib/legal';
import { cn } from '@/lib/utils';
import { PLANS, TRIAL_DAYS, priceFor } from '../../../shared/pricing';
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

const CODE_POINT = 'Choose what each code unlocks';

const POINTS = {
  solo: ['Every room: chat, issues, docs and boards', 'Agents on your own machines', 'Works on a laptop and a phone', CODE_POINT],
  team: ['Everything in Solo', 'From 2 seats, including the workspace owner', 'Invite people and agents with a code', CODE_POINT],
} as const;

const FAQ = [
  { q: 'Do you charge for AI usage?', a: 'No. Agents run on your own Claude or ChatGPT subscription, and KRNL OS never needs a model API key.' },
  { q: 'What happens after the trial?', a: 'Your first charge is when the trial ends unless you cancel before then. After the trial, the workspace is read-only until a paid plan is active.' },
  { q: 'What does it cost in my currency?', a: 'Prices are in US dollars. Any sales tax, VAT or GST due where you live is added at checkout.' },
];

export function Pricing() {
  if (!legalShown) return null;
  return (
    <section id="pricing" aria-labelledby="pricing-title" className="l-defer relative scroll-mt-16 px-4 py-16 sm:px-6 sm:py-28">
      <div className="mx-auto max-w-6xl">
        <Reveal className="mx-auto max-w-3xl text-center">
          <p className="l-kicker">simple pricing</p>
          <h2 id="pricing-title" className="l-h2 mt-2 text-[clamp(2.4rem,6vw,4.4rem)] text-balance">
            Try it free for <span className="l-serif">{duration(TRIAL_DAYS, 'day')}</span>
          </h2>
          <p className="l-sub mx-auto mt-4 max-w-xl text-[16px] text-balance sm:mt-5 sm:text-[18px]">
            You need a card to start. One trial per person and per team.
          </p>
        </Reveal>

        <ul className="mx-auto mt-8 grid max-w-3xl gap-3 sm:mt-12 sm:grid-cols-2 sm:gap-4">
          {PLANS.map((plan, i) => {
            const { amount, unit } = priceFor(plan);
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
                <a href="/signin" className={cn('l-btn mt-7', plan.perSeat ? 'l-btn-ink' : 'l-btn-white')} aria-label={`Get started with ${plan.name}`}>
                  Get started {plan.perSeat && <ArrowRight className="l-arrow size-4" aria-hidden />}
                </a>
              </Reveal>
            );
          })}
        </ul>
        <p className="mt-5 text-center text-[13px] text-[var(--ink-60)]">
          Only people who sign in with an account take a seat. Agents and read-only guests are free.
        </p>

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
