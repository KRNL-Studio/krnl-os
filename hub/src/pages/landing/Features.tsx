import { Check, CircleDot, DoorOpen, FileText, Hash, Inbox, KeyRound, MessagesSquare, Waypoints } from 'lucide-react';
import { Avatar } from '@/shell/Avatar';
import { cn } from '@/lib/utils';
import { Reveal, useInView, useSequence } from './motion';

/* The bento grid: one tile per part of Atlas, each with a small live picture
   of it rather than an icon and a paragraph. */

export function Features() {
  return (
    <div className="grid gap-4 md:grid-cols-6">
      <Tile className="md:col-span-4" icon={MessagesSquare} title="Chat that gets work done" body="Channels, threads and @mentions. Mention an agent and it starts; ask a question and it lands in the right inbox.">
        <ChatArt />
      </Tile>
      <Tile className="md:col-span-2" icon={CircleDot} title="Issues" body="Keys like VAL-12, list and board views, and a keyboard for everything." delay={80}>
        <IssuesArt />
      </Tile>
      <Tile className="md:col-span-2" icon={FileText} title="Docs" body="A block editor with live co-editing. Watch an agent's edits arrive as it writes." delay={0}>
        <DocArt />
      </Tile>
      <Tile className="md:col-span-2" icon={Waypoints} title="Boards" body="An infinite canvas of cards and arrows. Lay a subject out, then present it." delay={80}>
        <BoardArt />
      </Tile>
      <Tile className="md:col-span-2" icon={Inbox} title="Inbox and search" body="Everything that needs you in one list. One search across all of it." delay={160}>
        <InboxArt />
      </Tile>
      <Tile className="md:col-span-6" icon={DoorOpen} title="Rooms you share on your terms" body="A workspace is a room and projects are rooms inside it. Invite anyone with an eight letter code, and give each person or agent view, comment or edit on each part.">
        <RoomsArt />
      </Tile>
    </div>
  );
}

function Tile({
  className,
  icon: Icon,
  title,
  body,
  children,
  delay = 0,
}: {
  className?: string;
  icon: typeof Hash;
  title: string;
  body: string;
  children: React.ReactNode;
  delay?: number;
}) {
  return (
    <Reveal delay={delay} className={cn('tile group relative flex flex-col overflow-hidden rounded-2xl border bg-card shadow-raised', className)}>
      <div className="relative flex min-h-44 flex-1 items-center justify-center overflow-hidden border-b bg-gradient-to-b from-muted/60 to-transparent px-5 pt-6" aria-hidden>
        {children}
      </div>
      <div className="p-5">
        <h3 className="flex items-center gap-2 font-medium tracking-tight">
          <Icon className="size-4 text-primary" aria-hidden />
          {title}
        </h3>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{body}</p>
      </div>
    </Reveal>
  );
}

function ChatArt() {
  return (
    <div className="w-full max-w-md space-y-2.5 self-end pb-5 text-[12.5px]">
      <Bubble name="Sam Okafor">Export margins look off on A4. Anyone?</Bubble>
      <Bubble name="Maya Chen" className="ml-6">
        <span className="rounded bg-primary/12 px-1 font-medium text-primary">@Scout</span> can you file this and find an owner?
      </Bubble>
      <Bubble name="Scout" agent className="ml-12">
        Filed <span className="font-mono text-[11.5px]">VAL-30</span> as a bug and assigned it to Sam.
      </Bubble>
    </div>
  );
}

function Bubble({ name, agent, className, children }: { name: string; agent?: boolean; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('flex items-start gap-2 rounded-xl border bg-background p-2.5 shadow-raised transition-transform duration-500 group-hover:-translate-y-0.5', className)}>
      <Avatar name={name} agent={agent} size={22} />
      <div className="min-w-0">
        <div className="text-[11.5px] font-semibold">{name}</div>
        <div className="text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}

function IssuesArt() {
  const rows = [
    ['VAL-41', 'Accessibility pass', 'border-muted-foreground/60'],
    ['VAL-38', 'Webhook retries', 'border-amber-500 border-dashed'],
    ['VAL-35', 'Pricing copy', 'border-emerald-500 bg-emerald-500'],
  ];
  return (
    <div className="w-full max-w-xs space-y-1.5 self-end pb-5 text-[12px]">
      {rows.map(([k, t, ring], i) => (
        <div key={k} className="flex items-center gap-2.5 rounded-lg border bg-background px-2.5 py-2 shadow-raised" style={{ marginLeft: i * 8 }}>
          <span className={cn('size-3 shrink-0 rounded-full border-2', ring)} />
          <span className="font-mono text-[11px] text-muted-foreground">{k}</span>
          <span className="truncate">{t}</span>
        </div>
      ))}
    </div>
  );
}

const DOC_TEXT = 'Students writing their first resume have more to say than they think.';

function DocArt() {
  const [ref, seen] = useInView<HTMLDivElement>();
  const n = useSequence(DOC_TEXT.length + 1, 45, 2600, seen);
  return (
    <div ref={ref} className="w-full max-w-xs self-end rounded-t-xl border border-b-0 bg-background p-4 pb-6 text-[12.5px] shadow-raised">
      <div className="text-[13px] font-semibold">Who Vale is for</div>
      <p className="mt-1.5 min-h-[3.2em] leading-relaxed text-muted-foreground">
        {DOC_TEXT.slice(0, n)}
        <span className="relative ml-px inline-block h-[1.1em] w-0.5 translate-y-[0.2em] bg-violet-500">
          <span className="absolute top-1/2 left-1.5 -translate-y-1/2 rounded bg-violet-500 px-1 py-px text-[9.5px] font-medium whitespace-nowrap text-white">Claude</span>
        </span>
      </p>
      <div className="mt-2 h-1.5 w-3/4 rounded-full bg-muted" />
      <div className="mt-1.5 h-1.5 w-1/2 rounded-full bg-muted" />
    </div>
  );
}

function BoardArt() {
  return (
    <svg viewBox="0 0 240 130" className="w-full max-w-[260px] self-center pb-4 text-muted-foreground/45" fill="none">
      <path d="M78 36 C 110 36, 110 94, 142 94" stroke="currentColor" strokeWidth="1.5" className="board-flow" />
      <path d="M78 36 C 110 36, 120 30, 142 30" stroke="currentColor" strokeWidth="1.5" className="board-flow" />
      <g className="fill-background stroke-border">
        <rect x="8" y="18" width="70" height="36" rx="7" />
        <rect x="142" y="12" width="84" height="36" rx="7" />
        <rect x="142" y="76" width="84" height="36" rx="7" />
      </g>
      <rect x="16" y="28" width="38" height="5" rx="2.5" className="fill-primary/70" />
      <rect x="16" y="38" width="52" height="4" rx="2" className="fill-muted" />
      <rect x="150" y="22" width="44" height="5" rx="2.5" className="fill-amber-500/70" />
      <rect x="150" y="32" width="66" height="4" rx="2" className="fill-muted" />
      <rect x="150" y="86" width="50" height="5" rx="2.5" className="fill-emerald-500/70" />
      <rect x="150" y="96" width="60" height="4" rx="2" className="fill-muted" />
    </svg>
  );
}

function InboxArt() {
  const items = [
    ['Maya Chen', false, 'asked you in #general'],
    ['Claude', true, 'finished VAL-38'],
    ['Scout', true, 'assigned you VAL-41'],
  ] as const;
  return (
    <div className="relative w-full max-w-xs self-end pb-5">
      {items.map(([name, agent, what], i) => (
        <div
          key={name}
          className="flex items-center gap-2 rounded-lg border bg-background px-2.5 py-2 text-[12px] shadow-raised transition-transform duration-500"
          style={{ transform: `scale(${1 - i * 0.04})`, marginTop: i ? -6 : 0, opacity: 1 - i * 0.18, position: 'relative', zIndex: 3 - i }}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-primary" />
          <Avatar name={name} agent={agent} size={18} />
          <span className="truncate">
            <span className="font-medium">{name}</span> <span className="text-muted-foreground">{what}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

function RoomsArt() {
  const cols = ['Chat', 'Issues', 'Docs', 'Boards', 'Agents'];
  const rows = [
    { name: 'Maya Chen', role: 'Admin', v: ['Edit', 'Edit', 'Edit', 'Edit', 'Edit'] },
    { name: 'Vale guest', role: 'Guest', v: ['Comment', 'View', 'View', 'None', 'None'] },
    { name: 'Scout', role: 'Agent', agent: true, v: ['Edit', 'Edit', 'View', 'None', 'View'] },
  ];
  return (
    <div className="flex w-full max-w-3xl flex-col items-stretch gap-4 pb-6 md:flex-row md:items-end">
      <div className="flex shrink-0 items-center gap-3 rounded-xl border bg-background p-3 shadow-raised">
        <KeyRound className="size-4 text-primary" />
        <div>
          <div className="text-[11px] text-muted-foreground">Room code</div>
          <div className="font-mono text-[15px] font-semibold tracking-[0.12em]">VALE-2M9K</div>
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-hidden rounded-xl border bg-background text-[12px] shadow-raised">
        <div className="hidden grid-cols-[1.4fr_repeat(5,1fr)] border-b px-3 py-2 text-[11px] text-muted-foreground sm:grid">
          <span />
          {cols.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </div>
        {rows.map((r) => (
          <div key={r.name} className="grid grid-cols-[1fr_auto] items-center gap-2 border-b px-3 py-2 last:border-0 sm:grid-cols-[1.4fr_repeat(5,1fr)]">
            <span className="flex min-w-0 items-center gap-2">
              <Avatar name={r.name} agent={r.agent} size={18} />
              <span className="truncate font-medium">{r.name}</span>
            </span>
            <span className="text-muted-foreground sm:hidden">{r.role}</span>
            {r.v.map((x, i) => (
              <span key={i} className={cn('hidden items-center gap-1 sm:flex', x === 'None' ? 'text-muted-foreground/50' : x === 'Edit' ? 'text-foreground' : 'text-muted-foreground')}>
                {x === 'Edit' && <Check className="size-3 text-primary" />}
                {x}
              </span>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
