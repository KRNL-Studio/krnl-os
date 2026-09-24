import { Bot, Check, CircleDot, FileText, GitPullRequest, Hash, Inbox, Waypoints } from 'lucide-react';
import { Avatar } from '@/shell/Avatar';
import { cn } from '@/lib/utils';
import { useInView, useSequence } from './motion';

/* A working Atlas room, drawn in HTML: someone asks an agent for something in
   chat, the agent picks it up on a laptop and reports back with a pull
   request, and the issue moves along by itself. It plays while on screen. */

const STEPS = 6;

export function HeroDemo() {
  const [ref, seen] = useInView<HTMLDivElement>('0px');
  const step = useSequence(STEPS, 1500, 4200, seen);
  const status = step >= 5 ? 'review' : step >= 3 ? 'progress' : 'todo';
  return (
    <div ref={ref} className="hero-window relative overflow-hidden rounded-2xl border border-border/80 bg-background text-left shadow-raised">
      <div className="flex h-10 items-center gap-2 border-b bg-sidebar/80 px-4" aria-hidden>
        <span className="size-2.5 rounded-full bg-[#ff5f57]/90" />
        <span className="size-2.5 rounded-full bg-[#febc2e]/90" />
        <span className="size-2.5 rounded-full bg-[#28c840]/90" />
        <span className="mx-auto rounded-md bg-background/70 px-3 py-0.5 text-[11px] text-muted-foreground shadow-raised">atlas.krnl.studio</span>
        <span className="w-12" />
      </div>
      <div className="grid h-[400px] grid-cols-1 sm:h-[440px] md:grid-cols-[200px_1fr] lg:grid-cols-[200px_1fr_260px]">
        <DemoSidebar />
        <div className="flex min-w-0 flex-col border-border/70 md:border-l">
          <div className="flex h-11 items-center gap-2 border-b px-4 text-[13px]">
            <Hash className="size-3.5 text-muted-foreground" aria-hidden />
            <span className="font-medium">vale</span>
            <span className="ml-auto flex -space-x-1.5" aria-hidden>
              <Avatar name="Maya Chen" size={20} className="ring-2 ring-background" />
              <Avatar name="Rohit" size={20} className="ring-2 ring-background" />
              <Avatar name="Claude" agent size={20} className="ring-2 ring-background" />
            </span>
          </div>
          <div className="flex flex-1 flex-col justify-end gap-4 overflow-hidden p-4 text-[13px]" aria-live="off">
            <Msg name="Maya Chen" time="10:02">Customers are seeing double charges when Stripe retries a webhook.</Msg>
            <Msg name="Rohit" time="10:04" shown={step >= 1}>
              <Mention>@Claude</Mention> pick up VAL-38 and open a PR when it is ready
            </Msg>
            <Msg name="Claude" agent time="10:04" shown={step >= 2}>
              {step < 4 ? (
                <span className="inline-flex items-center gap-2 text-muted-foreground">
                  <span className="relative flex size-2">
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500/60" />
                    <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                  </span>
                  Working on VAL-38 on <span className="font-mono text-[12px] text-foreground">macbook</span>
                  <Dots />
                </span>
              ) : (
                <span>
                  Done. The handler now skips events it has already seen.
                  <span className="demo-pop mt-2 flex items-center gap-3 rounded-lg border bg-card p-2.5 shadow-raised">
                    <GitPullRequest className="size-4 shrink-0 text-emerald-500" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">Make Stripe webhooks idempotent</span>
                      <span className="block text-[11.5px] text-muted-foreground">#128 · 3 files · tests pass</span>
                    </span>
                    <span className="hidden rounded-md bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-600 sm:inline dark:text-emerald-400">
                      Ready
                    </span>
                  </span>
                </span>
              )}
            </Msg>
          </div>
          <div className="m-3 mt-0 flex h-10 items-center rounded-lg border bg-card px-3 text-[13px] text-muted-foreground shadow-raised">
            Message #vale
          </div>
        </div>
        <IssuePanel status={status} step={step} />
      </div>
    </div>
  );
}

function DemoSidebar() {
  const nav = [
    { icon: Inbox, label: 'Inbox', badge: 2 },
    { icon: CircleDot, label: 'My issues' },
    { icon: Hash, label: 'general' },
    { icon: Bot, label: 'Agents' },
  ];
  return (
    <div className="hidden flex-col gap-0.5 bg-sidebar/60 p-2.5 text-[12.5px] md:flex" aria-hidden>
      <div className="mb-2 flex items-center gap-2 px-1.5 py-1">
        <span className="flex size-5 items-center justify-center rounded-md bg-gradient-to-b from-indigo-400 to-indigo-600 text-[10px] font-semibold text-white">K</span>
        <span className="font-semibold">KRNL</span>
      </div>
      {nav.map((n) => (
        <div key={n.label} className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sidebar-foreground">
          <n.icon className="size-3.5 opacity-65" />
          {n.label}
          {n.badge && <span className="ml-auto rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">{n.badge}</span>}
        </div>
      ))}
      <div className="mt-3 px-2 pb-1 text-[11px] text-sidebar-foreground/55">Projects</div>
      {[
        ['Vale', '#0e7490', true],
        ['Atlas', '#4f46e5', false],
        ['Launch site', '#b45309', false],
      ].map(([name, color, active]) => (
        <div key={name as string}>
          <div className={cn('flex items-center gap-2 rounded-md px-2 py-1.5', active ? 'font-medium text-sidebar-accent-foreground' : 'text-sidebar-foreground')}>
            <span className="size-2.5 rounded-[3px]" style={{ background: color as string }} />
            {name}
          </div>
          {active && (
        <div className="mb-1 ml-3.5 flex flex-col gap-0.5 border-l pl-2 text-sidebar-foreground">
          {[
            [Hash, 'Chat'],
            [CircleDot, 'Issues'],
            [FileText, 'Docs'],
            [Waypoints, 'Boards'],
          ].map(([Icon, l]) => {
            const I = Icon as typeof Hash;
            return (
              <div key={l as string} className={cn('flex items-center gap-2 rounded-md px-2 py-1', l === 'Chat' && 'bg-sidebar-accent text-sidebar-accent-foreground')}>
                <I className="size-3 opacity-60" />
                {l as string}
              </div>
            );
          })}
        </div>
          )}
        </div>
      ))}
    </div>
  );
}

const STATUS = {
  todo: { label: 'Todo', cls: 'text-muted-foreground', ring: 'border-muted-foreground/60' },
  progress: { label: 'In progress', cls: 'text-amber-600 dark:text-amber-400', ring: 'border-amber-500 border-dashed' },
  review: { label: 'In review', cls: 'text-emerald-600 dark:text-emerald-400', ring: 'border-emerald-500' },
} as const;

function IssuePanel({ status, step }: { status: keyof typeof STATUS; step: number }) {
  const s = STATUS[status];
  return (
    <div className="hidden flex-col border-l border-border/70 bg-sidebar/40 p-4 text-[12.5px] lg:flex" aria-hidden>
      <div className="font-mono text-[11px] text-muted-foreground">VAL-38</div>
      <div className="mt-1 text-[14px] font-semibold tracking-tight">Stripe webhook retries</div>
      <dl className="mt-4 grid grid-cols-[72px_1fr] gap-y-2.5">
        <dt className="text-muted-foreground">Status</dt>
        <dd key={status} className={cn('demo-pop flex items-center gap-1.5 font-medium', s.cls)}>
          <span className={cn('size-3 rounded-full border-2', s.ring)} />
          {s.label}
        </dd>
        <dt className="text-muted-foreground">Assignee</dt>
        <dd className="flex items-center gap-1.5">
          {step >= 3 ? (
            <span key="c" className="demo-pop flex items-center gap-1.5">
              <Avatar name="Claude" agent size={16} /> Claude
            </span>
          ) : (
            <span className="text-muted-foreground">No one</span>
          )}
        </dd>
        <dt className="text-muted-foreground">Priority</dt>
        <dd className="font-medium text-rose-600 dark:text-rose-400">Urgent</dd>
      </dl>
      <div className="mt-5 border-t pt-4 text-[11.5px] text-muted-foreground">Activity</div>
      <ul className="mt-2 space-y-2 text-[12px] text-muted-foreground">
        <li>Maya created the issue</li>
        {step >= 3 && <li className="demo-pop">Claude moved it to In progress</li>}
        {step >= 5 && (
          <li className="demo-pop flex items-center gap-1.5 text-foreground">
            <Check className="size-3.5 text-emerald-500" /> Claude linked #128
          </li>
        )}
      </ul>
    </div>
  );
}

function Msg({ name, time, agent = false, shown = true, children }: { name: string; time: string; agent?: boolean; shown?: boolean; children: React.ReactNode }) {
  if (!shown) return null;
  return (
    <div className="demo-msg flex gap-2.5">
      <Avatar name={name} agent={agent} size={26} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5">
          <span className="font-semibold">{name}</span>
          {agent && <span className="rounded bg-primary/12 px-1 text-[10px] font-medium text-primary">agent</span>}
          <span className="text-[11px] text-muted-foreground">{time}</span>
        </div>
        <div className="mt-0.5 leading-relaxed">{children}</div>
      </div>
    </div>
  );
}

function Mention({ children }: { children: React.ReactNode }) {
  return <span className="rounded bg-primary/12 px-1 font-medium text-primary">{children}</span>;
}

function Dots() {
  return (
    <span className="inline-flex gap-0.5" aria-hidden>
      {[0, 1, 2].map((i) => (
        <span key={i} className="demo-dot size-1 rounded-full bg-muted-foreground" style={{ animationDelay: `${i * 160}ms` }} />
      ))}
    </span>
  );
}
