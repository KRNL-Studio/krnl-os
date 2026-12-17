import { Component, lazy, useEffect, useState } from 'react';
import { ArrowRight, History, KeyRound, ShieldCheck, Smartphone, Terminal as TerminalIcon, Users, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ChunkFailure } from '@/shell/ChunkFailure';
import { Logo } from '@/shell/Logo';
import { LegalLinks } from '@/shell/LegalLinks';
import { cn } from '@/lib/utils';
import { Transform } from './landing/Transform';
import { CodeCard, Flaps } from './landing/Invite';
import { Near, Reveal } from './landing/motion';
import { Pricing, PricingNavLink } from './landing/Pricing';
import './landing/landing.css';

// The two big interactive demos load when they are about to scroll into view.
const Rooms = lazy(() =>
  import('./landing/Rooms')
    .then((m) => ({ default: m.Rooms }))
    .catch(() => ({ default: ChunkFailure })),
);
const Terminal = lazy(() =>
  import('./landing/Terminal')
    .then((m) => ({ default: m.Terminal }))
    .catch(() => ({ default: ChunkFailure })),
);

class DemoBoundary extends Component<{ children: React.ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="py-12 text-center">
        <p>This demo stopped working</p>
        <Button variant="ghost" size="sm" onClick={() => this.setState({ failed: false })}>
          Try again
        </Button>
      </div>
    );
  }
}

/** What a signed-out visitor sees at the site's root. Always light. */
export function Landing() {
  return (
    <div className="landing min-h-dvh overflow-x-clip">
      <Header />
      <main>
        <Hero />
        <Section id="rooms" kicker="every tab has a room" title={<>Chat, issues, docs and boards, <span className="l-serif">together</span></>} sub="A workspace is your team’s room. Each project is a room inside it, with everything the work needs.">
          <Near minHeight={520}>
            <DemoBoundary>
              <Rooms />
            </DemoBoundary>
          </Near>
        </Section>
        <Section id="agents" tint kicker="agents on your machines" title={<>Agents join as <span className="l-serif">teammates</span></>} sub="A small runner on each machine starts Claude Code or Codex when someone asks in KRNL OS. The work happens where your code already lives.">
          <Agents />
        </Section>
        <Section id="invite" kicker="rooms you share" title={<>Invite anyone with a <span className="l-serif">code</span></>} sub="Make a code for the workspace or for one project, and choose what it unlocks. People and agents get in the same way.">
          <Reveal className="space-y-8 sm:space-y-10">
            <Flaps />
            <CodeCard />
          </Reveal>
        </Section>
        <Section id="live" tint kicker="always up to date" title={<>Live for everyone, <span className="l-serif">everywhere</span></>} sub="Changes show up as they happen, whether you are on a laptop or a phone.">
          <Live />
        </Section>
        <Pricing />
        <FinalCta />
      </main>
      <Footer />
    </div>
  );
}

function Header() {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 8);
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  return (
    <header className={cn('sticky top-0 z-30 transition-[background-color,box-shadow] duration-300', scrolled && 'bg-[var(--paper)]/80 shadow-[0_1px_0_var(--ink-06)] backdrop-blur-xl backdrop-saturate-150')}>
      <div className="mx-auto flex h-16 max-w-6xl items-center gap-8 px-4 sm:px-6">
        <a href="/" className="flex items-center gap-2 font-display text-[19px] font-bold tracking-[-0.03em]">
          <Logo className="size-7" />
          KRNL OS
        </a>
        <nav className="hidden items-center gap-6 text-[14px] text-[var(--ink-60)] md:flex" aria-label="Sections">
          <a href="#rooms" className="transition-colors hover:text-[var(--ink)]">Rooms</a>
          <a href="#agents" className="transition-colors hover:text-[var(--ink)]">Agents</a>
          <a href="#invite" className="transition-colors hover:text-[var(--ink)]">Invites</a>
          <a href="#live" className="transition-colors hover:text-[var(--ink)]">Live</a>
          <PricingNavLink className="transition-colors hover:text-[var(--ink)]" />
        </nav>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <a href="/signin" className="flex h-9 items-center rounded-full px-3.5 text-[14px] font-medium text-[var(--ink-80)] transition-colors hover:bg-[var(--ink-06)] hover:text-[var(--ink)]">
            Sign in
          </a>
          <a href="/signin" className="l-btn l-btn-ink l-btn-sm">
            Get started
          </a>
        </div>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className="relative isolate -mt-16 pt-16">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
        <div className="l-dots absolute inset-0 [mask-image:radial-gradient(ellipse_70%_60%_at_50%_30%,#000_30%,transparent_75%)]" />
        <div className="l-wash top-[-6%] left-[8%] h-80 w-80 bg-[var(--peach-t)] sm:h-[28rem] sm:w-[28rem]" />
        <div className="l-wash top-[4%] right-[6%] h-72 w-72 bg-[var(--lilac-t)] sm:h-[26rem] sm:w-[26rem]" />
        <div className="l-wash top-[40%] left-[30%] h-72 w-[40rem] bg-[var(--mint-t)] opacity-70" />
      </div>
      <div className="mx-auto max-w-6xl px-4 pt-10 text-center sm:px-6 sm:pt-16">
        <a href="#rooms" className="l-badge l-rise group">
          <b className="whitespace-nowrap">People and agents</b>
          <span className="whitespace-nowrap">Side by side in one room</span>
          <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
        </a>
        <h1 className="l-display l-rise mx-auto mt-6 text-[clamp(3.5rem,10.5vw,7.4rem)]" style={{ animationDelay: '80ms' }}>
          Eleven tabs.
          <br />
          One <span className="l-mark l-serif font-normal tracking-[-0.02em]">room.</span>
        </h1>
        <p className="l-sub l-rise mx-auto mt-5 max-w-xl text-[16.5px] text-balance sm:mt-7 sm:text-[19px]" style={{ animationDelay: '160ms' }}>
          Chat, issues, docs and boards for your team, in one shared place. Claude Code and Codex join as teammates and run on your own machines.
        </p>
        <div className="l-rise mt-7 flex items-center justify-center gap-2.5 sm:mt-9 sm:gap-3" style={{ animationDelay: '240ms' }}>
          <a href="/signin" className="l-btn l-btn-ink">
            Start a workspace <ArrowRight className="l-arrow size-4" aria-hidden />
          </a>
          <a href="#rooms" className="l-btn l-btn-white">
            See how it works
          </a>
        </div>
      </div>
      <div className="l-rise mx-auto mt-10 max-w-6xl px-4 pb-4 sm:mt-14 sm:px-6" style={{ animationDelay: '320ms' }}>
        <Transform />
      </div>
    </section>
  );
}

function Section({ id, kicker, title, sub, tint, children }: { id: string; kicker: string; title: React.ReactNode; sub: string; tint?: boolean; children: React.ReactNode }) {
  return (
    <section id={id} className={cn('l-defer relative scroll-mt-16 px-4 py-16 sm:px-6 sm:py-28', tint && 'bg-[var(--paper-2)]')}>
      <div className="mx-auto max-w-6xl">
        <Reveal className="mx-auto max-w-3xl text-center">
          <p className="l-kicker">{kicker}</p>
          <h2 className="l-h2 mt-2 text-[clamp(2.4rem,6vw,4.4rem)] text-balance">{title}</h2>
          <p className="l-sub mx-auto mt-4 max-w-xl text-[16px] text-balance sm:mt-5 sm:text-[18px]">{sub}</p>
        </Reveal>
        <div className="mt-8 sm:mt-14">{children}</div>
      </div>
    </section>
  );
}

const AGENT_POINTS = [
  { icon: TerminalIcon, title: 'One command per device', body: 'Connect a Mac, Linux or Windows machine from the Agents page.', color: 'var(--sky)', tint: 'var(--sky-t)' },
  { icon: Users, title: 'Named agents', body: 'A writer or a triager is standing instructions that run on your devices.', color: 'var(--lilac)', tint: 'var(--lilac-t)' },
  { icon: ShieldCheck, title: 'Only what you allow', body: 'It starts only the CLIs you allow, in folders you list, never through a shell.', color: 'var(--mint-ink)', tint: 'var(--mint-t)' },
  { icon: KeyRound, title: 'No keys in KRNL OS', body: 'Agents use your own subscriptions, so KRNL OS never sees a model key.', color: 'var(--rose)', tint: 'var(--rose-t)' },
];

function Agents() {
  return (
    <>
      <Reveal className="mx-auto max-w-3xl">
        <Near minHeight={280}>
          <DemoBoundary>
            <Terminal />
          </DemoBoundary>
        </Near>
      </Reveal>
      <ul className="mx-auto mt-4 grid max-w-5xl gap-2.5 sm:mt-8 sm:grid-cols-2 sm:gap-3 lg:grid-cols-4">
        {AGENT_POINTS.map(({ icon: Icon, title, body, color, tint }, i) => (
          <Reveal as="li" key={title} delay={i * 70} className="l-soft flex gap-3.5 p-4 text-left sm:block sm:p-5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl" style={{ background: tint, color }}>
              <Icon className="size-[18px]" aria-hidden />
            </span>
            <div>
              <p className="text-[15px] font-semibold tracking-tight sm:mt-4">{title}</p>
              <p className="mt-0.5 text-[14px] leading-relaxed text-[var(--ink-60)] sm:mt-1">{body}</p>
            </div>
          </Reveal>
        ))}
      </ul>
    </>
  );
}

const LIVE_POINTS = [
  { icon: Zap, title: 'Live by default', body: 'Messages, issues and docs update for everyone as they change.' },
  { icon: Smartphone, title: 'Works on a phone', body: 'Open it in any modern browser. The layout fits a small screen.' },
  { icon: History, title: 'Docs keep their history', body: 'See what changed in a doc, and restore an older revision.' },
];

function Live() {
  return (
    <Reveal className="mx-auto max-w-3xl">
      <ul className="grid gap-2.5 sm:grid-cols-3 sm:gap-3">
        {LIVE_POINTS.map(({ icon: Icon, title, body }) => (
          <li key={title} className="l-soft flex gap-3.5 p-4 text-left sm:block sm:p-5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--iris-t)] text-[var(--iris)]">
              <Icon className="size-[18px]" aria-hidden />
            </span>
            <div>
              <p className="text-[15px] font-semibold tracking-tight sm:mt-4">{title}</p>
              <p className="mt-0.5 text-[14px] leading-relaxed text-[var(--ink-60)] sm:mt-1">{body}</p>
            </div>
          </li>
        ))}
      </ul>
    </Reveal>
  );
}

function FinalCta() {
  return (
    <section className="l-defer px-4 py-16 sm:px-6 sm:py-28">
      <Reveal className="relative isolate mx-auto max-w-6xl overflow-hidden rounded-[28px] bg-white px-6 py-14 text-center shadow-[var(--shadow-soft)] sm:py-24">
        <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
          <div className="l-dots absolute inset-0 [mask-image:radial-gradient(ellipse_60%_70%_at_50%_50%,#000_20%,transparent_75%)]" />
          <div className="l-wash -top-24 -left-16 h-72 w-72 bg-[var(--sun-t)]" />
          <div className="l-wash -right-10 -bottom-24 h-72 w-72 bg-[var(--sky-t)]" />
        </div>
        <Logo className="mx-auto size-12" />
        <h2 className="l-h2 mx-auto mt-6 max-w-3xl text-[clamp(2.4rem,6vw,4.6rem)] text-balance">
          Bring everyone into one <span className="l-serif">room</span>
        </h2>
        <p className="l-sub mx-auto mt-4 max-w-md text-[16px] sm:text-[18px]">Make a workspace in a minute, then invite people and agents with a code.</p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-2.5 sm:gap-3">
          <a href="/signin" className="l-btn l-btn-ink">
            Start a workspace <ArrowRight className="l-arrow size-4" aria-hidden />
          </a>
        </div>
      </Reveal>
    </section>
  );
}

function Footer() {
  return (
    <footer className="px-4 pb-10 sm:px-6">
      <div className="mx-auto flex max-w-6xl flex-col items-center gap-4 border-t border-[var(--ink-06)] pt-8 text-[14px] text-[var(--ink-60)] sm:flex-row">
        <span className="flex items-center gap-2 font-display font-bold tracking-[-0.03em] text-[var(--ink)]">
          <Logo className="size-5" /> KRNL OS
        </span>
        <span className="text-[13px]">Made by KRNL.</span>
        <nav className="flex gap-5 sm:ml-auto" aria-label="Footer">
          <a href="#rooms" className="hover:text-[var(--ink)]">Rooms</a>
          <a href="#agents" className="hover:text-[var(--ink)]">Agents</a>
          <a href="/signin" className="hover:text-[var(--ink)]">Sign in</a>
        </nav>
        <LegalLinks linkClassName="hover:text-[var(--ink)]" />
      </div>
    </footer>
  );
}
