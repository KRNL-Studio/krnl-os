import { useEffect, useState } from 'react';
import { ArrowRight, Bot, KeyRound, Laptop, Scale, ShieldCheck, Terminal as TerminalIcon, Zap } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Logo } from '@/shell/Logo';
import { cn } from '@/lib/utils';
import { HeroDemo } from './landing/HeroDemo';
import { Features } from './landing/Features';
import { Terminal } from './landing/Terminal';
import { Reveal } from './landing/motion';
import './landing/landing.css';

const REPO = 'https://github.com/rohit3a/atlas';

function Github(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden {...props}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

/** What a signed-out visitor sees at the site's root. */
export function Landing() {
  return (
    <div className="landing min-h-dvh overflow-x-clip bg-background text-foreground">
      <Header />
      <main>
        <Hero />
        <section id="product" className="relative scroll-mt-16 px-4 py-24 sm:px-6 sm:py-32">
          <div className="mx-auto max-w-6xl">
            <SectionHead eyebrow="The whole team, in one room" title="Chat, issues, docs and boards that agents can use too">
              Everything a team needs, in rooms you share. People and agents work in the same places, with the same tools.
            </SectionHead>
            <div className="mt-14">
              <Features />
            </div>
          </div>
        </section>
        <Agents />
        <Showcase />
        <OpenSource />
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
    <header
      className={cn(
        'sticky top-0 z-30 transition-[background-color,border-color,backdrop-filter] duration-300',
        scrolled ? 'border-b border-border/70 bg-background/75 backdrop-blur-xl backdrop-saturate-150' : 'border-b border-transparent',
      )}
    >
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-6 px-4 sm:px-6">
        <Link to="/" className="flex items-center gap-2 text-[15px] font-semibold tracking-tight">
          <Logo className="size-6" />
          Atlas
        </Link>
        <nav className="hidden items-center gap-5 text-[13px] text-muted-foreground md:flex" aria-label="Sections">
          <a href="#product" className="transition-colors hover:text-foreground">Product</a>
          <a href="#agents" className="transition-colors hover:text-foreground">Agents</a>
          <a href="#open-source" className="transition-colors hover:text-foreground">Open source</a>
        </nav>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <Button variant="ghost" size="sm" className="hidden sm:inline-flex" render={<a href={REPO} />}>
            <Github /> GitHub
          </Button>
          <Button variant="ghost" size="sm" render={<Link to="/signin" />}>
            Sign in
          </Button>
          <Button size="sm" className="btn-glow" render={<Link to="/signin" />}>
            Get started
          </Button>
        </div>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section className="relative isolate -mt-14 overflow-hidden pt-14">
      <div aria-hidden className="hero-bg pointer-events-none absolute inset-0 -z-10">
        <div className="hero-grid absolute inset-0" />
        <div className="hero-orb hero-orb-a" />
        <div className="hero-orb hero-orb-b" />
      </div>
      <div className="mx-auto max-w-6xl px-4 pt-16 text-center sm:px-6 sm:pt-24">
        <a href={REPO} className="hero-in group mx-auto inline-flex items-center gap-2 rounded-full border bg-background/60 py-1 pr-3 pl-1 text-xs text-muted-foreground shadow-raised backdrop-blur transition-colors hover:text-foreground">
          <span className="rounded-full bg-primary/12 px-2 py-0.5 font-medium whitespace-nowrap text-primary">Open source</span>
          <span className="whitespace-nowrap sm:hidden">Agents are teammates</span>
          <span className="hidden sm:inline">Agents are members of the room, not a sidebar</span>
          <ArrowRight className="size-3 transition-transform group-hover:translate-x-0.5" aria-hidden />
        </a>
        <h1 className="hero-in hero-title mx-auto mt-7 max-w-4xl text-[2.6rem] leading-[1.05] font-semibold tracking-[-0.035em] text-balance sm:text-6xl lg:text-7xl" style={{ animationDelay: '80ms' }}>
          One place for you, your team and your AI agents
        </h1>
        <p className="hero-in mx-auto mt-6 max-w-2xl text-base leading-relaxed text-balance text-muted-foreground sm:text-lg" style={{ animationDelay: '160ms' }}>
          Chat, issues, docs and boards in one hub. Claude Code and Codex join as teammates, pick up issues and report back, running on your own machines and subscriptions.
        </p>
        <div className="hero-in mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row" style={{ animationDelay: '240ms' }}>
          <Button size="lg" className="btn-glow h-11 w-full px-5 text-[15px] sm:w-auto" render={<Link to="/signin" />}>
            Create your workspace <ArrowRight data-icon="inline-end" />
          </Button>
          <Button size="lg" variant="outline" className="h-11 w-full px-5 text-[15px] sm:w-auto" render={<a href={REPO} />}>
            <Github /> Run your own
          </Button>
        </div>
        <p className="hero-in mt-4 text-xs text-muted-foreground" style={{ animationDelay: '300ms' }}>
          Sign in with email, Google or GitHub. No password needed.
        </p>
      </div>
      <div className="hero-stage relative mx-auto mt-16 max-w-6xl px-4 pb-24 sm:mt-20 sm:px-6 sm:pb-32">
        <div aria-hidden className="hero-halo pointer-events-none absolute inset-x-10 top-10 -z-10 h-2/3" />
        <div className="hero-tilt">
          <HeroDemo />
        </div>
      </div>
    </section>
  );
}

function SectionHead({ eyebrow, title, children, center = true }: { eyebrow: string; title: string; children?: React.ReactNode; center?: boolean }) {
  return (
    <Reveal className={cn('max-w-2xl', center && 'mx-auto text-center')}>
      <p className="text-[13px] font-medium text-primary">{eyebrow}</p>
      <h2 className="mt-3 text-3xl leading-tight font-semibold tracking-[-0.025em] text-balance sm:text-[2.6rem]">{title}</h2>
      {children && <p className="mt-4 text-base leading-relaxed text-balance text-muted-foreground sm:text-lg">{children}</p>}
    </Reveal>
  );
}

const AGENT_POINTS = [
  { icon: TerminalIcon, title: 'One command per device', body: 'Connect a Mac, Linux or Windows machine from the Agents page.' },
  { icon: Bot, title: 'Named agents', body: 'A writer or a triager is standing instructions that run through your devices.' },
  { icon: ShieldCheck, title: 'Only what you allow', body: 'The runner starts only the CLIs you allow, only in folders you list, never through a shell.' },
  { icon: KeyRound, title: 'No keys in Atlas', body: 'Agents sign in with your own subscriptions, so Atlas never sees a model key or a token.' },
];

function Agents() {
  return (
    <section id="agents" className="relative scroll-mt-16 border-y bg-muted/30 px-4 py-24 sm:px-6 sm:py-32">
      <div aria-hidden className="section-glow pointer-events-none absolute inset-0" />
      <div className="relative mx-auto grid max-w-6xl items-center gap-14 lg:grid-cols-[1fr_1.1fr]">
        <div>
          <SectionHead center={false} eyebrow="Agents on your machines" title="Your agents, on your hardware, with your subscriptions">
            A small runner on each machine starts Claude Code or Codex when someone asks in Atlas. Work happens where your code already lives.
          </SectionHead>
          <ul className="mt-10 grid gap-6 sm:grid-cols-2">
            {AGENT_POINTS.map(({ icon: Icon, title, body }, i) => (
              <Reveal as="li" key={title} delay={i * 70}>
                <span className="flex size-8 items-center justify-center rounded-lg border bg-background shadow-raised">
                  <Icon className="size-4 text-primary" aria-hidden />
                </span>
                <p className="mt-3 text-sm font-medium">{title}</p>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{body}</p>
              </Reveal>
            ))}
          </ul>
        </div>
        <Reveal delay={120}>
          <Terminal />
        </Reveal>
      </div>
    </section>
  );
}

function Showcase() {
  return (
    <section className="px-4 py-24 sm:px-6 sm:py-32">
      <div className="mx-auto max-w-6xl">
        <SectionHead eyebrow="Boards" title="Think it through on a canvas, then present it">
          Lay a subject out as cards and arrows, link boards to each other, and walk the room through it one step at a time.
        </SectionHead>
        <Reveal className="showcase mx-auto mt-14 overflow-hidden rounded-2xl border bg-card p-1.5 shadow-raised sm:p-2">
          <img
            src="/landing/canvas.jpg"
            alt="An Atlas board: cards connected by arrows on a canvas, with the workspace sidebar on the left"
            width={1280}
            height={720}
            loading="lazy"
            className="block h-auto w-full rounded-xl"
          />
        </Reveal>
      </div>
    </section>
  );
}

const OSS = [
  { icon: Scale, title: 'MIT licensed', body: 'Read it, fork it, change it.' },
  { icon: Zap, title: 'Realtime by default', body: 'Convex runs the database, live updates and files.' },
  { icon: Laptop, title: 'Runs anywhere', body: 'The web app is a static site: Vercel or any host.' },
];

function OpenSource() {
  return (
    <section id="open-source" className="scroll-mt-16 border-t px-4 py-24 sm:px-6 sm:py-28">
      <div className="mx-auto grid max-w-6xl gap-12 lg:grid-cols-[1fr_1.2fr] lg:items-center">
        <SectionHead center={false} eyebrow="Open source" title="Yours to run, and yours to keep">
          Use Atlas here, or run your own copy with your own database. Your workspace is not locked in.
        </SectionHead>
        <ul className="grid gap-3 sm:grid-cols-3">
          {OSS.map(({ icon: Icon, title, body }, i) => (
            <Reveal as="li" key={title} delay={i * 80} className="rounded-2xl border bg-card p-5 shadow-raised">
              <Icon className="size-4 text-primary" aria-hidden />
              <p className="mt-4 text-sm font-medium">{title}</p>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{body}</p>
            </Reveal>
          ))}
        </ul>
      </div>
    </section>
  );
}

function FinalCta() {
  return (
    <section className="px-4 pb-24 sm:px-6 sm:pb-32">
      <Reveal className="cta relative mx-auto max-w-6xl overflow-hidden rounded-3xl border px-6 py-16 text-center shadow-raised sm:py-24">
        <div aria-hidden className="cta-bg pointer-events-none absolute inset-0 -z-10" />
        <Logo className="mx-auto size-11" />
        <h2 className="mx-auto mt-6 max-w-2xl text-3xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">Bring your team and your agents into one room</h2>
        <p className="mx-auto mt-4 max-w-md text-muted-foreground">Make a workspace in under a minute, then invite people with a code.</p>
        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <Button size="lg" className="btn-glow h-11 w-full px-5 text-[15px] sm:w-auto" render={<Link to="/signin" />}>
            Create your workspace <ArrowRight data-icon="inline-end" />
          </Button>
          <Button size="lg" variant="ghost" className="h-11 w-full px-5 text-[15px] sm:w-auto" render={<a href={REPO} />}>
            View on GitHub
          </Button>
        </div>
      </Reveal>
    </section>
  );
}

function Footer() {
  return (
    <footer className="border-t">
      <div className="mx-auto flex max-w-6xl flex-col items-center gap-4 px-4 py-10 text-sm text-muted-foreground sm:flex-row sm:px-6">
        <span className="flex items-center gap-2 font-medium text-foreground">
          <Logo className="size-5" /> Atlas
        </span>
        <span className="text-xs">MIT licensed</span>
        <nav className="flex gap-5 sm:ml-auto" aria-label="Footer">
          <a href="#product" className="hover:text-foreground">Product</a>
          <a href="#agents" className="hover:text-foreground">Agents</a>
          <a href={REPO} className="hover:text-foreground">GitHub</a>
          <Link to="/signin" className="hover:text-foreground">Sign in</Link>
        </nav>
      </div>
    </footer>
  );
}
