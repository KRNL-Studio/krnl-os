import { useEffect, useRef, useState } from 'react';
import { Bell, Bot, CircleDot, FileText, GitPullRequest, Hash, Play, Plus, Send, Waypoints } from 'lucide-react';
import { Logo } from '@/shell/Logo';
import { cn } from '@/lib/utils';
import { prefersReducedMotion, useLive, useSequence } from './motion';
import { onTabKey, tabAttrs } from './tabKeys';

/* A tour of the rooms inside a project. One window, one room at a time: the
   chips pick a room, and it moves on by itself until someone picks one. */

const ROOMS = [
  { key: 'chat', label: 'Chat', icon: Hash, color: 'var(--sky)', tint: 'var(--sky-t)', line: 'Channels and threads. Mention an agent and it gets to work.' },
  { key: 'issues', label: 'Issues', icon: CircleDot, color: 'var(--rose)', tint: 'var(--rose-t)', line: 'Keys like VAL-38, a list or a board, and agents that pick them up.' },
  { key: 'docs', label: 'Docs', icon: FileText, color: 'var(--mint)', tint: 'var(--mint-t)', line: 'Write together, live. An agent’s edits arrive as it types.' },
  { key: 'boards', label: 'Boards', icon: Waypoints, color: 'var(--sun)', tint: 'var(--sun-t)', line: 'A canvas of cards and arrows. Lay it out, then present it.' },
  { key: 'inbox', label: 'Inbox', icon: Bell, color: 'var(--peach)', tint: 'var(--peach-t)', line: 'Everything that needs you, from people and agents, in one list.' },
] as const;
type RoomKey = (typeof ROOMS)[number]['key'];

export function Rooms() {
  const [ref, live] = useLive<HTMLDivElement>('0px 0px -20% 0px');
  const [at, setAt] = useState(0);
  const [held, setHeld] = useState(false);
  const touched = useRef(false);

  useEffect(() => {
    if (!live || touched.current || held || prefersReducedMotion()) return;
    const t = setTimeout(() => setAt((i) => (i + 1) % ROOMS.length), 5200);
    return () => clearTimeout(t);
  }, [live, at, held]);

  const room = ROOMS[at];
  const pick = (i: number) => {
    touched.current = true;
    setAt(i);
  };

  return (
    <div ref={ref} data-live={live}>
      <div className="flex flex-wrap justify-center gap-2" role="tablist" aria-label="Rooms">
        {ROOMS.map((r, i) => (
          <button
            key={r.key}
            type="button"
            {...tabAttrs(i, at)}
            onKeyDown={(e) => onTabKey(e, at, ROOMS.length, pick)}
            id={`room-tab-${r.key}`}
            aria-controls="room-panel"
            onClick={() => pick(i)}
            className="l-chip"
            style={i === at ? { color: r.color, background: r.tint } : undefined}
          >
            <r.icon className="size-4" aria-hidden />
            <span className={i === at ? 'text-[var(--ink)]' : undefined}>{r.label}</span>
          </button>
        ))}
      </div>
      <p key={room.key} className="demo-msg mx-auto mt-5 max-w-md text-center text-[15px] text-[var(--ink-60)]">
        {room.line}
      </p>

      <div
        id="room-panel"
        role="tabpanel"
        aria-labelledby={`room-tab-${room.key}`}
        onPointerEnter={() => setHeld(true)}
        onPointerLeave={() => setHeld(false)}
        className="l-win relative mx-auto mt-8 flex h-[430px] max-w-5xl sm:h-[480px]"
        style={{ borderRadius: 20 }}
      >
        <aside className="hidden w-52 shrink-0 flex-col gap-0.5 bg-[var(--paper)] p-3 text-[13px] md:flex" aria-hidden>
          <div className="mb-3 flex items-center gap-2 px-1.5 py-1 font-semibold">
            <Logo className="size-5" /> KRNL
          </div>
          <div className="flex items-center gap-2 px-2 py-1.5 font-medium">
            <i className="size-2.5 rounded-[3px] bg-[var(--sky)]" /> Vale
          </div>
          {ROOMS.slice(0, 4).map((r) => (
            <div
              key={r.key}
              className={cn(
                'flex items-center gap-2 rounded-lg py-1.5 pr-2 pl-7 transition-[background-color,box-shadow,color] duration-300',
                r.key === room.key ? 'bg-white text-[var(--ink)] shadow-[0_0_0_1px_var(--ink-06),0_1px_2px_rgb(23_20_31/0.05)]' : 'text-[var(--ink-60)]',
              )}
            >
              <r.icon className="size-3.5" style={{ color: r.key === room.key ? r.color : undefined }} /> {r.label}
            </div>
          ))}
          <div className="mt-4 px-2 pb-1 text-[11px] text-[var(--ink-40)]">You</div>
          <div
            className={cn(
              'flex items-center gap-2 rounded-lg px-2 py-1.5 transition-[background-color,box-shadow,color] duration-300',
              room.key === 'inbox' ? 'bg-white text-[var(--ink)] shadow-[0_0_0_1px_var(--ink-06),0_1px_2px_rgb(23_20_31/0.05)]' : 'text-[var(--ink-60)]',
            )}
          >
            <Bell className="size-3.5" style={{ color: room.key === 'inbox' ? 'var(--peach)' : undefined }} /> Inbox
            <span className="ml-auto rounded-full bg-[var(--iris)] px-1.5 text-[10px] font-semibold text-white">2</span>
          </div>
          <div className="mt-auto flex items-center gap-2 px-1.5 py-1 text-[12.5px]">
            <Av n="Rohit A" c="var(--peach)" size={24} /> Rohit
          </div>
        </aside>
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <Pane key={room.key} k={room.key} live={live} />
        </div>
      </div>
    </div>
  );
}

function Pane({ k, live }: { k: RoomKey; live: boolean }) {
  switch (k) {
    case 'chat':
      return <ChatPane />;
    case 'issues':
      return <IssuesPane />;
    case 'docs':
      return <DocsPane live={live} />;
    case 'boards':
      return <BoardsPane />;
    case 'inbox':
      return <InboxPane />;
  }
}

function Head({ k, title, meta, children }: { k: RoomKey; title: string; meta?: string; children?: React.ReactNode }) {
  const r = ROOMS.find((x) => x.key === k)!;
  return (
    <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-[var(--ink-06)] px-4 sm:px-5">
      <span className="flex size-6 items-center justify-center rounded-lg" style={{ background: r.tint, color: r.color }}>
        <r.icon className="size-3.5" />
      </span>
      <span className="truncate text-[14px] font-semibold tracking-tight">{title}</span>
      {meta && <span className="hidden truncate text-[12.5px] text-[var(--ink-40)] sm:inline">{meta}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-2">{children}</span>
    </div>
  );
}

const rise = (i: number) => ({ animationDelay: `${120 + i * 380}ms` });

function ChatPane() {
  return (
    <div className="flex h-full flex-col" aria-hidden>
      <Head k="chat" title="vale" meta="Maya, Sam, Rohit and 2 agents">
        <span className="flex -space-x-1.5">
          <Av n="Maya Chen" c="var(--lilac)" size={22} ring />
          <Av n="Sam Okafor" c="var(--mint)" size={22} ring />
          <Av n="Claude" c="var(--ink)" size={22} agent ring />
        </span>
      </Head>
      <div className="flex min-h-0 flex-1 flex-col justify-end gap-4 overflow-hidden px-4 pb-4 sm:px-6">
        <Msg n="Maya Chen" c="var(--lilac)" t="10:02" style={rise(0)}>
          Customers see a double charge when Stripe retries a webhook.
        </Msg>
        <Msg n="Rohit" c="var(--peach)" t="10:03" style={rise(1)}>
          <Mention>@Claude</Mention> can you pick up VAL-38 and open a PR?
        </Msg>
        <Msg n="Claude" c="var(--ink)" t="10:03" agent style={rise(2)}>
          On it. Working in <code className="rounded bg-[var(--paper)] px-1 font-mono text-[12px]">~/code/vale</code> on macbook.
        </Msg>
        <div className="demo-msg ml-10 flex max-w-sm items-center gap-3 rounded-xl p-3 shadow-[0_0_0_1px_var(--ink-06),0_4px_12px_-6px_rgb(23_20_31/0.15)]" style={rise(3)}>
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--mint-t)] text-[var(--mint-ink)]">
            <GitPullRequest className="size-4" />
          </span>
          <div className="min-w-0 text-[13px]">
            <div className="truncate font-semibold">#128 Make Stripe webhooks idempotent</div>
            <div className="truncate text-[12px] text-[var(--ink-60)]">3 files · tests pass · ready for review</div>
          </div>
        </div>
        <Msg n="Sam Okafor" c="var(--mint)" t="10:21" className="hidden sm:flex" style={rise(4)}>
          Reviewing now. That was quick.
        </Msg>
      </div>
      <div className="px-4 pb-4 sm:px-6">
        <div className="flex h-11 items-center gap-2 rounded-xl bg-white px-3 text-[13px] text-[var(--ink-40)] shadow-[0_0_0_1px_var(--ink-12),0_2px_6px_-2px_rgb(23_20_31/0.08)]">
          <Plus className="size-4" /> Message #vale
          <span className="ml-auto flex size-7 items-center justify-center rounded-lg bg-[var(--sky)] text-white">
            <Send className="size-3.5" />
          </span>
        </div>
      </div>
    </div>
  );
}

function IssuesPane() {
  const cols = [
    { name: 'Todo', dot: 'var(--ink-40)', cls: 'hidden sm:flex', items: [['VAL-41', 'Accessibility pass', 'var(--lilac)', 'Maya Chen'], ['VAL-44', 'Import from LinkedIn', 'var(--rose)', 'Scout']] },
    { name: 'In progress', dot: 'var(--sun)', cls: 'flex', items: [['VAL-35', 'Template preview', 'var(--lilac)', 'Maya Chen'], ['VAL-40', 'Pricing page copy', 'var(--peach)', 'Rohit A']] },
    { name: 'In review', dot: 'var(--mint)', cls: 'flex', items: [['VAL-38', 'Webhook retries charge twice', 'var(--ink)', 'Claude']] },
    { name: 'Done', dot: 'var(--iris)', cls: 'hidden lg:flex', items: [['VAL-29', 'Onboarding emails', 'var(--mint)', 'Sam Okafor'], ['VAL-31', 'Export to PDF', 'var(--ink)', 'Claude']] },
  ];
  return (
    <div className="flex h-full flex-col" aria-hidden>
      <Head k="issues" title="Issues" meta="Vale · 10 open">
        <span className="hidden rounded-lg bg-[var(--paper)] p-0.5 text-[12px] sm:flex">
          <span className="rounded-md px-2 py-0.5 text-[var(--ink-60)]">List</span>
          <span className="rounded-md bg-white px-2 py-0.5 font-medium shadow-[0_0_0_1px_var(--ink-06)]">Board</span>
        </span>
      </Head>
      <div className="grid min-h-0 flex-1 grid-cols-2 gap-3 overflow-hidden p-4 sm:grid-cols-3 sm:p-5 lg:grid-cols-4">
        {cols.map((c, ci) => (
          <div key={c.name} className={cn('min-w-0 flex-col gap-2 rounded-2xl bg-[var(--paper)] p-2.5', c.cls)}>
            <div className="flex items-center gap-1.5 px-1 text-[12px] font-medium text-[var(--ink-60)]">
              <i className="size-2 rounded-full" style={{ background: c.dot }} /> {c.name}
              <span className="ml-auto text-[var(--ink-40)]">{c.items.length}</span>
            </div>
            {c.items.map(([key, title, col, who], ii) => {
              const agent = who === 'Claude' || who === 'Scout';
              const hot = key === 'VAL-38';
              return (
                <div
                  key={key}
                  className={cn('demo-pop rounded-xl bg-white p-2.5 text-[12.5px] shadow-[0_0_0_1px_var(--ink-06),0_1px_2px_rgb(23_20_31/0.05)]', hot && 'shadow-[0_0_0_1.5px_var(--mint),0_8px_20px_-10px_var(--mint)]')}
                  style={{ animationDelay: `${100 + (ci * 2 + ii) * 90}ms` }}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-[var(--ink-40)]">{key}</span>
                    {hot && <span className="ml-auto rounded-full bg-[var(--mint-t)] px-1.5 text-[10.5px] font-medium text-[var(--mint-ink)]">PR #128</span>}
                  </div>
                  <div className="mt-1 leading-snug font-medium">{title}</div>
                  <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--ink-60)]">
                    <Av n={who} c={col} size={18} agent={agent} /> {who.split(' ')[0]}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

const TYPED = 'Resumes should read in six seconds, so Vale leads with the result.';

function DocsPane({ live }: { live: boolean }) {
  const step = useSequence(TYPED.length + 1, 38, 2600, live);
  return (
    <div className="flex h-full flex-col" aria-hidden>
      <Head k="docs" title="Vale brief" meta="Edited just now">
        <span className="flex -space-x-1.5">
          <Av n="Maya Chen" c="var(--mint)" size={22} ring />
          <Av n="Claude" c="var(--lilac)" size={22} agent ring />
        </span>
      </Head>
      <div className="min-h-0 flex-1 overflow-hidden px-5 pt-6 sm:px-12 sm:pt-9">
        <div className="max-w-xl">
          <h3 className="l-h2 text-[26px] sm:text-[32px]">Who Vale is for</h3>
          <p className="mt-3 text-[14px] leading-relaxed text-[var(--ink-80)]">
            Students writing their first resume, and anyone changing careers who has never had to sell themselves on one page
            <Caret name="Maya" color="var(--mint)" />
          </p>
          <h4 className="mt-5 text-[15px] font-semibold">What good looks like</h4>
          <ul className="mt-2 space-y-1.5 text-[14px] text-[var(--ink-80)]">
            <li className="flex gap-2"><span className="text-[var(--mint)]">●</span> A finished resume in one sitting</li>
            <li className="flex gap-2"><span className="text-[var(--mint)]">●</span> Templates that pass hiring filters</li>
          </ul>
          <p className="mt-4 rounded-xl bg-[var(--lilac-t)]/60 px-3 py-2 text-[14px] leading-relaxed text-[var(--ink-80)]">
            {TYPED.slice(0, step)}
            <Caret name="Claude" color="var(--lilac)" />
          </p>
        </div>
      </div>
    </div>
  );
}

function Caret({ name, color }: { name: string; color: string }) {
  return (
    <span className="relative ml-0.5 inline-block h-[1.1em] w-[2px] translate-y-[0.2em]" style={{ background: color }}>
      <span className="absolute -top-[1.35em] left-0 rounded-md px-1.5 py-px text-[10.5px] font-semibold whitespace-nowrap text-white" style={{ background: color }}>
        {name}
      </span>
    </span>
  );
}

function BoardsPane() {
  const nodes = [
    { x: 6, y: 16, w: 26, t: 'Student signs up', c: 'var(--sky)', bg: 'var(--sky-t)' },
    { x: 40, y: 8, w: 26, t: 'Picks a template', c: 'var(--sun)', bg: 'var(--sun-t)' },
    { x: 70, y: 36, w: 26, t: 'Writes with Scout', c: 'var(--lilac)', bg: 'var(--lilac-t)' },
    { x: 36, y: 62, w: 28, t: 'Exports a PDF', c: 'var(--mint)', bg: 'var(--mint-t)' },
    { x: 4, y: 64, w: 24, t: 'Shares a link', c: 'var(--rose)', bg: 'var(--rose-t)' },
  ];
  return (
    <div className="flex h-full flex-col" aria-hidden>
      <Head k="boards" title="Journey map" meta="5 cards">
        <span className="flex h-7 items-center gap-1.5 rounded-lg bg-[var(--ink)] px-2.5 text-[12px] font-medium text-white">
          <Play className="size-3" /> Present
        </span>
      </Head>
      <div className="l-dots relative min-h-0 flex-1 overflow-hidden bg-[var(--paper)]">
        <svg className="absolute inset-0 size-full" viewBox="0 0 100 100" preserveAspectRatio="none" fill="none">
          {[
            'M32 24 C 36 24, 36 16, 40 16',
            'M66 16 C 76 16, 83 22, 83 36',
            'M83 50 C 83 62, 72 72, 64 72',
            'M36 72 C 32 72, 32 74, 28 74',
          ].map((d) => (
            <path key={d} d={d} stroke="var(--ink-40)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" className="l-flow" />
          ))}
        </svg>
        {nodes.map((n, i) => (
          <div
            key={n.t}
            className="demo-pop absolute rounded-xl bg-white p-2 shadow-[0_0_0_1px_var(--ink-06),0_8px_18px_-10px_rgb(23_20_31/0.3)] sm:p-2.5"
            style={{ left: `${n.x}%`, top: `${n.y}%`, width: `${n.w}%`, animationDelay: `${120 + i * 110}ms` }}
          >
            <div className="h-1.5 w-8 rounded-full" style={{ background: n.c }} />
            <div className="mt-1.5 text-[11.5px] leading-tight font-semibold sm:text-[13px]">{n.t}</div>
            <div className="mt-1.5 hidden h-1.5 w-4/5 rounded-full sm:block" style={{ background: n.bg }} />
          </div>
        ))}
        <span className="absolute right-3 bottom-3 flex items-center gap-2 rounded-lg bg-white px-2 py-1 text-[11px] text-[var(--ink-60)] shadow-[0_0_0_1px_var(--ink-06)]">
          − 100% +
        </span>
      </div>
    </div>
  );
}

function InboxPane() {
  const rows = [
    { n: 'Maya Chen', c: 'var(--lilac)', what: 'asked you in #vale', body: 'Can you check the pricing copy before Friday?', t: '2m', unread: true },
    { n: 'Claude', c: 'var(--ink)', agent: true, what: 'finished VAL-38', body: 'Opened #128. Tests pass. Ready for review.', t: '9m', unread: true },
    { n: 'Scout', c: 'var(--rose)', agent: true, what: 'assigned you VAL-44', body: 'Import from LinkedIn', t: '1h' },
    { n: 'Sam Okafor', c: 'var(--mint)', what: 'mentioned you in Vale brief', body: 'Rohit, does this match what you had in mind?', t: '3h' },
  ];
  return (
    <div className="flex h-full flex-col" aria-hidden>
      <Head k="inbox" title="Inbox" meta="2 new" />
      <div className="min-h-0 flex-1 space-y-1 overflow-hidden p-2 sm:p-3">
        {rows.map((r, i) => (
          <div key={r.body} className="demo-msg flex gap-3 rounded-xl px-3 py-3" style={{ background: r.unread ? 'var(--iris-t)' : undefined, animationDelay: `${100 + i * 120}ms` }}>
            <Av n={r.n} c={r.c} size={32} agent={r.agent} />
            <div className="min-w-0 flex-1 text-[13px]">
              <div className="flex items-center gap-1.5">
                <b className="font-semibold">{r.n}</b>
                <span className="truncate text-[var(--ink-60)]">{r.what}</span>
                <span className="ml-auto shrink-0 text-[11.5px] text-[var(--ink-40)]">{r.t}</span>
              </div>
              <div className="mt-0.5 truncate text-[var(--ink-80)]">{r.body}</div>
            </div>
            {r.unread && <i className="mt-1.5 size-2 shrink-0 rounded-full bg-[var(--iris)]" />}
          </div>
        ))}
      </div>
    </div>
  );
}

function Msg({ n, c, t, agent, className, style, children }: { n: string; c: string; t: string; agent?: boolean; className?: string; style?: React.CSSProperties; children: React.ReactNode }) {
  return (
    <div className={cn('demo-msg flex gap-3', className)} style={style}>
      <Av n={n} c={c} size={30} agent={agent} />
      <div className="min-w-0 text-[13.5px]">
        <div className="flex items-center gap-1.5 text-[13px]">
          <b className="font-semibold">{n}</b>
          {agent && <span className="rounded-md bg-[var(--iris-t)] px-1.5 text-[10.5px] font-medium text-[var(--iris)]">agent</span>}
          <span className="text-[11.5px] text-[var(--ink-40)]">{t}</span>
        </div>
        <div className="mt-0.5 leading-snug text-[var(--ink-80)]">{children}</div>
      </div>
    </div>
  );
}

function Mention({ children }: { children: React.ReactNode }) {
  return <span className="rounded-md bg-[var(--iris-t)] px-1 font-medium text-[var(--iris)]">{children}</span>;
}

export function Av({ n, c, size = 24, agent = false, ring = false }: { n: string; c: string; size?: number; agent?: boolean; ring?: boolean }) {
  const initials = n
    .split(/\s/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <span
      className={cn('inline-flex shrink-0 items-center justify-center font-semibold text-white', ring && 'ring-2 ring-white')}
      style={{ width: size, height: size, borderRadius: agent ? size * 0.3 : 9999, background: c === 'var(--mint)' ? 'var(--mint-ink)' : c, fontSize: size * 0.4 }}
    >
      {agent ? <Bot style={{ width: size * 0.58, height: size * 0.58 }} /> : initials}
    </span>
  );
}
