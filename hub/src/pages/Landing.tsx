import { lazy, useEffect, useState } from 'react';
import { ArrowRight, Check, Copy, KeyRound, Laptop, Scale, ShieldCheck, Terminal as TerminalIcon, Users, Zap } from 'lucide-react';
import { Logo } from '@/shell/Logo';
import { cn } from '@/lib/utils';
import { Transform } from './landing/Transform';
import { CodeCard, Flaps } from './landing/Invite';
import { Near, Reveal } from './landing/motion';
import './landing/landing.css';

// The two big interactive demos load when they are about to scroll into view.
const Rooms = lazy(() => import('./landing/Rooms').then((m) => ({ default: m.Rooms })));
const Terminal = lazy(() => import('./landing/Terminal').then((m) => ({ default: m.Terminal })));

const REPO = 'https://github.com/rohit3a/atlas';

function Github(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden {...props}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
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
            <Rooms />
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
        <Section id="open-source" tint kicker="open source" title={<>Yours to run, and yours to <span className="l-serif">keep</span></>} sub="Use KRNL OS here, or run your own copy with your own database. Your workspace is never locked in.">
          <OpenSource />
        </Section>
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
          <a href="#open-source" className="transition-colors hover:text-[var(--ink)]">Open source</a>
        </nav>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <a href={REPO} className="hidden size-9 items-center justify-center rounded-full text-[var(--ink-60)] transition-colors hover:bg-[var(--ink-06)] hover:text-[var(--ink)] sm:flex" aria-label="KRNL OS on GitHub">
            <Github className="size-[18px]" />
          </a>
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
        <a href={REPO} className="l-badge l-rise group">
          <b className="whitespace-nowrap">Open source</b>
          <span className="whitespace-nowrap sm:hidden">Free to run yourself</span>
          <span className="hidden sm:inline">Your team and your agents, one room</span>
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
          <a href={REPO} className="l-btn l-btn-white">
            <Github className="size-4" /> GitHub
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
          <Terminal />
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

const OSS = [
  { icon: Scale, title: 'MIT licensed', body: 'Read it, fork it, change it.' },
  { icon: Zap, title: 'Live by default', body: 'Convex runs the database, live updates and files.' },
  { icon: Laptop, title: 'Runs anywhere', body: 'The web app is a static site on any host.' },
];

function OpenSource() {
  const [copied, setCopied] = useState(false);
  const cmd = `git clone ${REPO}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard blocked: the text is still there to select */
    }
  };
  return (
    <Reveal className="mx-auto max-w-3xl">
      <div className="flex min-h-14 items-center gap-3 rounded-2xl bg-[var(--ink)] py-2 pr-2 pl-5 font-mono text-[13px] text-white shadow-[0_20px_40px_-20px_rgb(23_20_31/0.6)] sm:text-[14px]">
        <span className="self-start pt-px text-[#8b86a0] sm:self-center sm:pt-0">$</span>
        <span className="min-w-0 flex-1 leading-relaxed">
          git clone <span className="whitespace-nowrap">{REPO}</span>
        </span>
        <button type="button" onClick={copy} className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-white/10 px-3 font-sans text-[13px] font-medium transition-colors hover:bg-white/15" aria-label="Copy the clone command">
          {copied ? <Check className="size-4 text-[#5ee0a8]" /> : <Copy className="size-4" />}
          <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <ul className="mt-2.5 grid gap-2.5 sm:mt-3 sm:grid-cols-3 sm:gap-3">
        {OSS.map(({ icon: Icon, title, body }) => (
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
          <a href={REPO} className="l-btn l-btn-white">
            <Github className="size-4" /> View on GitHub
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
        <span className="text-[13px]">MIT licensed. Made by KRNL.</span>
        <nav className="flex gap-5 sm:ml-auto" aria-label="Footer">
          <a href="#rooms" className="hover:text-[var(--ink)]">Rooms</a>
          <a href="#agents" className="hover:text-[var(--ink)]">Agents</a>
          <a href={REPO} className="hover:text-[var(--ink)]">GitHub</a>
          <a href="/signin" className="hover:text-[var(--ink)]">Sign in</a>
        </nav>
      </div>
    </footer>
  );
}
