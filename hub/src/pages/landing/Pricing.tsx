import { memo, useState } from 'react';
import { clamp } from '@/print';
import { PLANS, priceFor, TRIAL_DAYS } from '../../../shared/pricing';
import { useHome } from './home';
import { LINKS } from './links';
import type { Live } from './live';

const [SOLO, TEAM] = PLANS;
const SMALLEST_TEAM = 2;
const LARGEST = 60;

/** The line under the plans, and the answer about the end of the trial. Both follow docs/cloud.md. */
const trial = ({ noCardTrial }: Live) =>
  noCardTrial
    ? {
        line: `${TRIAL_DAYS} days free on Solo and Team, once for each owner. No card. Your workspace pauses after ${TRIAL_DAYS} days unless you choose a plan, and we keep your data for 30 days. Prices are in US dollars, before tax.`,
        answer: 'Your workspace pauses. Choose a plan within 30 days and it opens again as it was. After that we delete it.',
      }
    : {
        line: `${TRIAL_DAYS} days free on Solo and Team, once for each owner. You need a card to start, and the first payment is taken when the ${TRIAL_DAYS} days end unless you cancel. Prices are in US dollars, before tax.`,
        answer: `Your first payment is taken and you carry on. If you cancel first, you pay nothing. Your workspace closes, and you have 30 days to export it or start again before it’s deleted.`,
      };

const questions = (live: Live) => [
  {
    q: 'Which AIs work with it?',
    a: 'Claude, Codex, ChatGPT, Cursor and anything else that speaks MCP. You connect each one once.',
  },
  {
    q: 'Do I pay for the AI too?',
    a: 'You use the AI plans you already have. KRNL OS never charges you for AI usage.',
  },
  {
    q: 'Who can read my work?',
    a: 'You, the people you add and the AIs you connect. We only look at a workspace to fix a problem you report, to keep the service running and secure, or when the law requires it. We don’t train AI on it.',
  },
  { q: 'Can I leave?', a: 'Yes. Export everything in one file, and open it on your own server if you like.' },
  { q: `What happens after ${TRIAL_DAYS} days?`, a: trial(live).answer },
  { q: 'Is there an app?', a: 'There’s an app for Mac and Linux, and KRNL OS works in the browser on your phone.' },
];

export const Pricing = memo(function Pricing() {
  const { live } = useHome();
  const [people, setPeople] = useState(3);
  const count = (by: number) => setPeople((n) => clamp(n + by, SMALLEST_TEAM, LARGEST));
  return (
    <section id="pricing" className="pricing">
      <div className="wrap">
        <h2>
          We run it, or you run it<i>.</i>
        </h2>
        <div className="plans">
          <article className="plan" data-pick>
            <h3>{SOLO.name}</h3>
            <div className="cost">
              <b>{priceFor(SOLO).amount}</b>
              <span>a month</span>
            </div>
            <p>
              Your own workspace, ready whenever you or your AIs need it.{' '}
              {live.projectSharing ? 'Every AI you use, and 5 guests.' : 'Every AI you use.'}
            </p>
            <a className="btn" href={LINKS.start} aria-label={`Start free with ${SOLO.name}`}>
              Start free
            </a>
          </article>
          <article className="plan">
            <h3>{TEAM.name}</h3>
            <div className="cost" aria-live="polite">
              <b>${people * TEAM.monthly}</b>
              <span>a month</span>
            </div>
            <p>
              {priceFor(TEAM).amount} a person, for two people or more. Each also gets a private Personal workspace. Guests and
              AIs are free.
            </p>
            <div className="step">
              <button
                type="button"
                aria-label="One person fewer"
                disabled={people === SMALLEST_TEAM}
                onClick={() => count(-1)}
              >
                −
              </button>
              <b>{people} people</b>
              <button type="button" aria-label="One person more" disabled={people === LARGEST} onClick={() => count(1)}>
                +
              </button>
            </div>
            <a className="btn line" href={LINKS.start} aria-label={`Start free with ${TEAM.name}`}>
              Start free
            </a>
          </article>
          <article className="plan">
            <h3>Your own server</h3>
            <div className="cost">
              <b>$0</b>
            </div>
            <p>The same KRNL OS on your own computer or server, at home or at work.</p>
            <a className="btn line" href={LINKS.ownServer}>
              Read the guide
            </a>
          </article>
        </div>
        <p className="fine">{trial(live).line}</p>
        <div id="questions" className="qa">
          <h2>
            Questions<i>.</i>
          </h2>
          <div>
            {questions(live).map(({ q, a }) => (
              <details key={q} name="questions">
                <summary>{q}</summary>
                <p>{a}</p>
              </details>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
});
