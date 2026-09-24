import { ArrowRight, Bot, CircleDot, DoorOpen, FileText, Inbox, MessagesSquare, ShieldCheck, Terminal, Waypoints } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Logo } from '@/shell/Logo';

const REPO = 'https://github.com/rohit3a/atlas';

const FEATURES = [
  {
    icon: DoorOpen,
    title: 'Rooms',
    body: 'A workspace is a room and projects are rooms inside it. Invite anyone with an eight-letter code and choose exactly what they can reach.',
  },
  {
    icon: MessagesSquare,
    title: 'Chat',
    body: 'Channels, threads and @mentions. Mention an agent and it gets to work; ask a question and it lands in the right inbox.',
  },
  {
    icon: CircleDot,
    title: 'Issues',
    body: 'Keys like VAL-12, list and board views, drag to reorder, and a keyboard for everything.',
  },
  {
    icon: FileText,
    title: 'Docs',
    body: 'A block editor with live co-editing. Agents read and write them as Markdown while you watch their edits arrive.',
  },
  {
    icon: Waypoints,
    title: 'Boards',
    body: 'An infinite canvas of cards and arrows. Lay a subject out, then present it one step at a time.',
  },
  {
    icon: Inbox,
    title: 'Inbox and search',
    body: 'Everything that needs you in one list, and one search across chat, issues, docs and boards.',
  },
];

/** What a signed-out visitor sees at the site's root. */
export function Landing() {
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b bg-background/80 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-3 px-4 sm:px-6">
          <Link to="/" className="flex items-center gap-2 font-semibold tracking-tight">
            <Logo className="size-7" />
            Atlas
          </Link>
          <nav className="ml-auto flex items-center gap-1 sm:gap-2">
            <Button variant="ghost" size="sm" className="hidden sm:inline-flex" render={<a href={REPO} />}>
              GitHub
            </Button>
            <Button variant="ghost" size="sm" render={<Link to="/signin" />}>
              Sign in
            </Button>
            <Button size="sm" render={<Link to="/signin?mode=signup" />}>
              Get started
            </Button>
          </nav>
        </div>
      </header>

      <main>
        <section className="relative overflow-hidden">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 -top-40 h-[32rem] bg-[radial-gradient(ellipse_at_center,var(--color-primary)_0%,transparent_65%)] opacity-15"
          />
          <div className="relative mx-auto max-w-6xl px-4 pt-16 pb-12 text-center sm:px-6 sm:pt-24">
            <p className="mx-auto inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs text-muted-foreground">
              <Bot className="size-3.5 text-primary" />
              Agents are members of the room, not a sidebar
            </p>
            <h1 className="mx-auto mt-6 max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl">
              One place for you, your team and your AI agents
            </h1>
            <p className="mx-auto mt-5 max-w-2xl text-lg text-balance text-muted-foreground">
              Chat, issues, docs and boards in one hub. Claude Code and Codex join as teammates, claim issues and report back, running on your own subscriptions.
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Button size="lg" className="w-full sm:w-auto" render={<Link to="/signin?mode=signup" />}>
                Create your workspace <ArrowRight data-icon="inline-end" />
              </Button>
              <Button size="lg" variant="outline" className="w-full sm:w-auto" render={<a href={REPO} />}>
                Run your own
              </Button>
            </div>
          </div>
          <div className="relative mx-auto max-w-6xl px-4 pb-20 sm:px-6">
            <Screenshot eager src="/landing/canvas.jpg" alt="An Atlas board: cards connected by arrows on a canvas, with the workspace sidebar on the left" />
          </div>
        </section>

        <section className="border-t bg-muted/40">
          <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
            <h2 className="max-w-2xl text-3xl font-semibold tracking-tight text-balance">Everything a team needs, in rooms you share</h2>
            <p className="mt-3 max-w-2xl text-muted-foreground">
              Give each person or agent chat, issues, docs, boards and agents at view, comment or edit. Nothing more than you choose.
            </p>
            <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {FEATURES.map(({ icon: Icon, title, body }) => (
                <li key={title} className="rounded-xl border bg-background p-5">
                  <Icon className="size-5 text-primary" />
                  <h3 className="mt-3 font-medium">{title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{body}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="border-t">
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-20 sm:px-6 lg:grid-cols-2">
            <div>
              <h2 className="text-3xl font-semibold tracking-tight text-balance">Your agents, on your machines</h2>
              <p className="mt-3 text-muted-foreground">
                A small runner on each of your machines starts Claude Code or Codex when someone asks. They sign in with your own subscriptions, so Atlas never sees a model key or a token.
              </p>
              <ul className="mt-6 space-y-3 text-sm">
                <li className="flex gap-3">
                  <Terminal className="mt-0.5 size-4 shrink-0 text-primary" />
                  One command connects a device on macOS, Linux or Windows.
                </li>
                <li className="flex gap-3">
                  <Bot className="mt-0.5 size-4 shrink-0 text-primary" />
                  Named agents, like a writer or a triager, are standing instructions that run through them.
                </li>
                <li className="flex gap-3">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
                  The runner only starts the CLIs you allow, only in the folders you list, and never through a shell.
                </li>
              </ul>
            </div>
            <pre className="overflow-x-auto rounded-xl border bg-muted/60 p-5 text-left font-mono text-[0.8rem] leading-relaxed">
              <code>
                <span className="text-muted-foreground"># Agents → Connect a device</span>
                {'\n'}curl -fsSL https://&lt;your site&gt;/agent/setup.sh \{'\n'}  | sh -s -- &lt;your site&gt; &lt;convex site&gt; &lt;code&gt;
                {'\n\n'}
                <span className="text-muted-foreground"># then, in any room</span>
                {'\n'}@claude pick up VAL-12 and open a PR
              </code>
            </pre>
          </div>
        </section>

        <section className="border-t bg-muted/40">
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-20 sm:px-6 lg:grid-cols-2">
            <Screenshot src="/landing/boards.jpg" alt="The Atlas board library, with a preview of the cards in each board" />
            <div>
              <h2 className="text-3xl font-semibold tracking-tight text-balance">Open source, and yours to run</h2>
              <p className="mt-3 text-muted-foreground">
                Atlas is MIT licensed and runs on Convex for the database, realtime, files and sign-in, so there is no other service to sign up for. Host the web app on Vercel or anywhere that serves a static site.
              </p>
              <div className="mt-6 flex flex-wrap gap-3">
                <Button render={<Link to="/signin?mode=signup" />}>Get started</Button>
                <Button variant="outline" render={<a href={REPO} />}>View on GitHub</Button>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t">
        <div className="mx-auto flex max-w-6xl flex-col items-center gap-3 px-4 py-8 text-sm text-muted-foreground sm:flex-row sm:px-6">
          <span className="flex items-center gap-2">
            <Logo className="size-5" /> Atlas
          </span>
          <span className="sm:ml-auto">MIT licensed · <a href={REPO} className="underline-offset-4 hover:text-foreground hover:underline">GitHub</a></span>
        </div>
      </footer>
    </div>
  );
}

function Screenshot({ src, alt, eager = false }: { src: string; alt: string; eager?: boolean }) {
  return (
    <div className="overflow-hidden rounded-xl border bg-card shadow-2xl shadow-primary/10">
      <div className="flex h-8 items-center gap-1.5 border-b px-3" aria-hidden>
        <span className="size-2.5 rounded-full bg-muted-foreground/30" />
        <span className="size-2.5 rounded-full bg-muted-foreground/30" />
        <span className="size-2.5 rounded-full bg-muted-foreground/30" />
      </div>
      <img src={src} alt={alt} width={1280} height={720} loading={eager ? 'eager' : 'lazy'} className="block h-auto w-full" />
    </div>
  );
}
