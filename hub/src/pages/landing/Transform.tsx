import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, Bell, Bot, CircleDot, FileText, GitPullRequest, Hash, Inbox, KeyRound, Search, Sparkles, Waypoints } from 'lucide-react';
import { Logo } from '@/shell/Logo';
import { cn } from '@/lib/utils';
import { prefersReducedMotion, useInView } from './motion';
import { onTabKey, tabAttrs } from './tabKeys';

/* The hero's before and after, in one browser window. Before: eleven tabs a
   team keeps open, piled up. After: each of those tabs has become one tile of
   the KRNL OS dashboard, so nothing is closed, it just finds its place. It
   tidies itself once it is on screen, and the toggle flips it either way. */

type Rect = { x: number; y: number; w: number; h: number; r?: number };
type Piece = { key: string; tab: string; color: string; before: Rect; after: Rect };
type Layout = { w: number; h: number; pieces: Piece[] };

const T = {
  bookmarks: { tab: 'Bookmarks', color: 'var(--peach)' },
  ai: { tab: 'AI chat', color: 'var(--lilac)' },
  chat: { tab: '#eng · chat', color: 'var(--sky)' },
  prs: { tab: 'Pull requests', color: 'var(--ink)' },
  tracker: { tab: 'Tracker', color: 'var(--rose)' },
  terminal: { tab: 'terminal', color: '#3a3646' },
  doc: { tab: 'spec_final_v3.doc', color: 'var(--mint)' },
  board: { tab: 'Whiteboard', color: 'var(--sun)' },
  mail: { tab: 'Mail · 38 unread', color: '#e5484d' },
  sheet: { tab: 'who is on what.xlsx', color: '#1f9d55' },
  drive: { tab: 'Shared drive', color: '#4c8dff' },
} as const;
type Key = keyof typeof T;

const piece = (key: Key, before: Rect, after: Rect): Piece => ({ key, ...T[key], before, after });

// Desktop: a 1120 x 680 window body.
const WIDE: Layout = {
  w: 1120,
  h: 680,
  pieces: [
    piece('bookmarks', { x: 40, y: 360, w: 230, h: 180, r: -6 }, { x: 16, y: 16, w: 196, h: 648 }),
    piece('ai', { x: 590, y: 400, w: 260, h: 150, r: 4 }, { x: 224, y: 16, w: 880, h: 44 }),
    piece('chat', { x: 70, y: 40, w: 300, h: 170, r: -5 }, { x: 224, y: 72, w: 420, h: 220 }),
    piece('prs', { x: 820, y: 250, w: 260, h: 130, r: 6 }, { x: 224, y: 304, w: 420, h: 108 }),
    piece('tracker', { x: 400, y: 30, w: 300, h: 170, r: 3 }, { x: 656, y: 72, w: 448, h: 200 }),
    piece('terminal', { x: 760, y: 50, w: 300, h: 160, r: 5 }, { x: 656, y: 284, w: 448, h: 128 }),
    piece('doc', { x: 300, y: 240, w: 280, h: 170, r: -3 }, { x: 224, y: 424, w: 204, h: 240 }),
    piece('board', { x: 610, y: 210, w: 250, h: 170, r: -7 }, { x: 440, y: 424, w: 204, h: 240 }),
    piece('mail', { x: 90, y: 200, w: 240, h: 150, r: 7 }, { x: 656, y: 424, w: 216, h: 240 }),
    piece('sheet', { x: 330, y: 450, w: 250, h: 160, r: 5 }, { x: 884, y: 424, w: 220, h: 116 }),
    piece('drive', { x: 850, y: 420, w: 230, h: 150, r: -4 }, { x: 884, y: 552, w: 220, h: 112 }),
  ],
};

// Phone: a 360 x 700 window body.
const NARROW: Layout = {
  w: 360,
  h: 700,
  pieces: [
    piece('bookmarks', { x: 150, y: 470, w: 190, h: 130, r: 5 }, { x: 10, y: 10, w: 340, h: 40 }),
    piece('ai', { x: 20, y: 540, w: 200, h: 120, r: -4 }, { x: 10, y: 58, w: 340, h: 38 }),
    piece('chat', { x: 12, y: 16, w: 210, h: 140, r: -5 }, { x: 10, y: 104, w: 340, h: 140 }),
    piece('prs', { x: 150, y: 330, w: 195, h: 110, r: 6 }, { x: 10, y: 252, w: 340, h: 66 }),
    piece('tracker', { x: 150, y: 50, w: 200, h: 130, r: 4 }, { x: 10, y: 326, w: 166, h: 124 }),
    piece('terminal', { x: 20, y: 160, w: 210, h: 110, r: 3 }, { x: 184, y: 326, w: 166, h: 124 }),
    piece('doc', { x: 170, y: 200, w: 180, h: 120, r: -4 }, { x: 10, y: 458, w: 108, h: 124 }),
    piece('board', { x: 10, y: 290, w: 180, h: 120, r: -7 }, { x: 126, y: 458, w: 108, h: 124 }),
    piece('mail', { x: 30, y: 410, w: 180, h: 110, r: 6 }, { x: 242, y: 458, w: 108, h: 124 }),
    piece('sheet', { x: 170, y: 590, w: 180, h: 100, r: -3 }, { x: 10, y: 590, w: 166, h: 100 }),
    piece('drive', { x: 8, y: 620, w: 170, h: 74, r: 4 }, { x: 184, y: 590, w: 166, h: 100 }),
  ],
};

const CHROME = 44;

export function Transform() {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [boxRef, seen] = useInView<HTMLDivElement>('0px 0px -25% 0px');
  const [tidy, setTidy] = useState(() => prefersReducedMotion());
  const touched = useRef(false);

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const on = () => setWidth(el.clientWidth);
    on();
    const ro = new ResizeObserver(on);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Tidy up on its own a moment after it comes into view.
  useEffect(() => {
    if (!seen || touched.current || tidy) return;
    const t = setTimeout(() => {
      if (!touched.current) setTidy(true);
    }, 1400);
    return () => clearTimeout(t);
  }, [seen, tidy]);

  const L = width && width < 640 ? NARROW : WIDE;
  const scale = width ? width / L.w : 0;
  const choose = (v: boolean) => {
    touched.current = true;
    setTidy(v);
  };

  return (
    <div ref={wrap} className="relative">
      <div className="mb-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
        <div className="inline-flex rounded-full bg-white p-1 shadow-[0_0_0_1px_var(--ink-06),0_4px_14px_-6px_rgb(23_20_31/0.2)]" role="tablist" aria-label="Before and after KRNL OS">
          <button type="button" {...tabAttrs(0, tidy ? 1 : 0)} onKeyDown={(e) => onTabKey(e, tidy ? 1 : 0, 2, (i) => choose(i === 1))} onClick={() => choose(false)} className={cn('h-9 rounded-full px-4 text-base font-medium transition-colors', !tidy ? 'bg-[var(--ink)] text-white' : 'text-[var(--ink-60)] hover:text-[var(--ink)]')}>
            Before
          </button>
          <button type="button" {...tabAttrs(1, tidy ? 1 : 0)} onKeyDown={(e) => onTabKey(e, tidy ? 1 : 0, 2, (i) => choose(i === 1))} onClick={() => choose(true)} className={cn('flex h-9 items-center gap-1.5 rounded-full px-4 text-base font-medium transition-colors', tidy ? 'bg-[var(--ink)] text-white' : 'text-[var(--ink-60)] hover:text-[var(--ink)]')}>
            <Sparkles className="size-3.5" aria-hidden /> With KRNL OS
          </button>
        </div>
        <span className="l-serif text-xl text-[var(--iris)]">{tidy ? 'every tab found its room' : 'watch them find their places'}</span>
      </div>

      <div ref={boxRef} style={{ height: scale ? (L.h + CHROME) * scale : undefined }} className={cn('relative', !scale && 'aspect-[1120/724]')}>
        {scale > 0 && (
          <div
            className="l-win absolute top-0 left-0 origin-top-left"
            style={{ width: L.w, height: L.h + CHROME, transform: `scale(${scale})`, borderRadius: 22 }}
            role="img"
            aria-label={
              tidy
                ? 'The KRNL OS dashboard: chat, issues, docs, boards, inbox, agents and your team, each in its own tile'
                : 'Eleven browser tabs piled on top of each other: chat, a tracker, a terminal, docs, mail and more'
            }
          >
            <Chrome tidy={tidy} narrow={L === NARROW} />
            <div className="relative overflow-hidden" style={{ height: L.h, background: 'var(--paper-2)' }}>
              <div aria-hidden className="l-dots absolute inset-0 transition-opacity duration-700" style={{ opacity: tidy ? 0 : 1 }} />
              {L.pieces.map((p, i) => (
                <Card key={p.key} p={p} i={i} tidy={tidy} narrow={L === NARROW} withTidy={tidy || seen} />
              ))}
              <Notes tidy={tidy} narrow={L === NARROW} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Chrome({ tidy, narrow }: { tidy: boolean; narrow: boolean }) {
  const tabs = Object.values(T);
  return (
    <div className="relative flex items-end gap-1 overflow-hidden border-b border-[var(--ink-06)] bg-[var(--paper)] px-3" style={{ height: CHROME }} aria-hidden>
      <span className="mr-2 mb-[15px] flex gap-1.5">
        <i className="size-2.5 rounded-full bg-[#ff5f57]" />
        <i className="size-2.5 rounded-full bg-[#febc2e]" />
        <i className="size-2.5 rounded-full bg-[#28c840]" />
      </span>
      {tidy ? (
        <span key="one" className="demo-pop flex h-8 items-center gap-2 rounded-t-lg bg-white px-3 text-[12px] font-medium shadow-[0_0_0_1px_var(--ink-06)]">
          <Logo className="size-4" /> KRNL OS
        </span>
      ) : (
        <span key="many" className="flex min-w-0 flex-1 gap-1">
          {(narrow ? tabs.slice(0, 5) : tabs).map((t, i) => (
            <span key={t.tab} className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-t-lg bg-white/70 px-2 text-[11px] text-[var(--ink-60)] shadow-[0_0_0_1px_var(--ink-06)]" style={{ maxWidth: 130, animationDelay: `${i * 30}ms` }}>
              <i className="size-2.5 shrink-0 rounded-[3px]" style={{ background: t.color }} />
              <span className="truncate">{t.tab}</span>
            </span>
          ))}
          {narrow && <span className="flex h-8 items-center px-2 text-[11px] font-medium text-[var(--ink-60)]">+6</span>}
        </span>
      )}
    </div>
  );
}

function Card({ p, i, tidy, narrow, withTidy }: { p: Piece; i: number; tidy: boolean; narrow: boolean; withTidy: boolean }) {
  const r = tidy ? p.after : p.before;
  const dark = p.key === 'terminal' && !tidy;
  return (
    <div
      className="absolute overflow-hidden"
      style={{
        // Moves by transform, not left/top: animating those counts as layout shift.
        left: 0,
        top: 0,
        width: r.w,
        height: r.h,
        transform: `translate(${r.x}px, ${r.y}px) rotate(${r.r ?? 0}deg)`,
        borderRadius: tidy ? 14 : 12,
        background: dark ? '#1c1a24' : '#fff',
        boxShadow: tidy ? '0 0 0 1px rgb(23 20 31 / 0.07), 0 1px 2px rgb(23 20 31 / 0.04)' : 'var(--shadow-win)',
        zIndex: tidy ? 1 : 2 + i,
        transition: `width 0.9s var(--ease-out) ${i * 45}ms, height 0.9s var(--ease-out) ${i * 45}ms, transform 0.9s var(--ease-out) ${i * 45}ms, box-shadow 0.6s, background-color 0.4s, border-radius 0.6s`,
      }}
    >
      <div className="absolute inset-0 transition-opacity duration-500" style={{ opacity: tidy ? 0 : 1, transitionDelay: tidy ? `${i * 45 + 120}ms` : `${i * 45 + 250}ms` }}>
        <Messy k={p.key as Key} />
      </div>
      {/* The tidy layer is built once the hero has painted, not in the first render. */}
      {withTidy && (
        <div className="absolute inset-0 transition-opacity duration-500" style={{ opacity: tidy ? 1 : 0, transitionDelay: tidy ? `${i * 45 + 280}ms` : '0ms' }}>
          <Tidy k={p.key as Key} narrow={narrow} on={tidy} />
        </div>
      )}
    </div>
  );
}

function Notes({ tidy, narrow }: { tidy: boolean; narrow: boolean }) {
  const hide = { opacity: tidy ? 0 : 1, transform: tidy ? 'scale(0.9) rotate(-10deg)' : undefined, transition: 'opacity 0.4s, transform 0.6s var(--ease-out)' };
  return (
    <div aria-hidden>
      <span className="l-note z-40 bg-[#ffe36e]" style={{ left: narrow ? 196 : 560, top: narrow ? 160 : 170, width: narrow ? 140 : 180, fontSize: narrow ? 17 : 21, rotate: '-6deg', ...hide }}>
        wait, did the agent finish?
      </span>
      <span className="l-note z-40 bg-[#ffc7d6]" style={{ left: narrow ? 200 : 900, top: narrow ? 640 : 560, width: narrow ? 130 : 160, fontSize: narrow ? 16 : 20, rotate: '7deg', ...hide }}>
        where is the latest spec??
      </span>
    </div>
  );
}

/* ---------- before: what each tab looks like today ---------- */

function Bar({ k, dark }: { k: Key; dark?: boolean }) {
  return (
    <div className="l-bar" style={{ background: dark ? '#26232f' : 'var(--paper)', color: dark ? '#bdb8cc' : 'var(--ink)' }}>
      <i style={{ background: T[k].color }} />
      <span className="truncate">{T[k].tab}</span>
    </div>
  );
}

const line = 'flex items-center gap-2 px-3 py-1.5 text-[12px] text-[var(--ink-60)]';

function Messy({ k }: { k: Key }) {
  switch (k) {
    case 'bookmarks':
      return (
        <>
          <Bar k={k} />
          {['stripe dashboard', 'old tracker (do not use)', 'the other tracker', 'design files v2', 'standup doc?'].map((t) => (
            <div key={t} className={line}>☆ <span className="truncate">{t}</span></div>
          ))}
        </>
      );
    case 'ai':
      return (
        <>
          <Bar k={k} />
          <div className="p-3 text-[12px] leading-relaxed text-[var(--ink-60)]">
            <div className="rounded-lg bg-[var(--paper)] p-2">Here is the context from 4 tabs, the issue, the doc and the repo…</div>
            <div className="mt-2 text-[var(--ink-40)]">Which repository do you mean?</div>
          </div>
        </>
      );
    case 'chat':
      return (
        <>
          <Bar k={k} />
          <MRow n="Maya Chen" c="var(--lilac)">who owns the stripe bug??</MRow>
          <MRow n="Sam Okafor" c="var(--mint)">check the tracker</MRow>
          <MRow n="Maya Chen" c="var(--lilac)">which one 😅</MRow>
        </>
      );
    case 'prs':
      return (
        <>
          <Bar k={k} />
          <div className={line}><GitPullRequest className="size-3.5" /> #128 waiting on review</div>
          <div className={line}><GitPullRequest className="size-3.5" /> #121 who opened this?</div>
          <div className={cn(line, 'text-[var(--ink-40)]')}>3 days, no reviewer</div>
        </>
      );
    case 'tracker':
      return (
        <>
          <Bar k={k} />
          <div className={line}>◌ VAL-38 Webhook retries</div>
          <div className={line}>◌ VAL-41 Accessibility pass</div>
          <div className={cn(line, 'text-[var(--ink-40)]')}>◌ VAL-12 ??? (duplicate)</div>
        </>
      );
    case 'terminal':
      return (
        <>
          <Bar k={k} dark />
          <div className="p-3 font-mono text-[11.5px] leading-[1.8] text-[#9fe8c4]">
            &gt; paste the issue here
            <br />&gt; which repo is this?
            <br />
            <span className="text-[#8b86a0]">&gt; waiting for you…</span>
          </div>
        </>
      );
    case 'doc':
      return (
        <>
          <Bar k={k} />
          <div className="p-3 text-[12px] leading-relaxed text-[var(--ink-60)]">
            <b className="text-[var(--ink)]">Who Vale is for</b>
            <br />
            Students writing their first resume…
            <br />
            <span className="text-[#c81f52]">outdated, see the other doc</span>
          </div>
        </>
      );
    case 'board':
      return (
        <>
          <Bar k={k} />
          <div className="l-dots relative h-full">
            <span className="absolute top-4 left-4 h-8 w-20 rounded-md bg-[#ffe08a]" />
            <span className="absolute top-14 left-32 h-8 w-20 rounded-md bg-[#cfe4ff]" />
            <span className="absolute top-24 left-10 h-8 w-16 rounded-md bg-[#ffd0dc]" />
          </div>
        </>
      );
    case 'mail':
      return (
        <>
          <Bar k={k} />
          {['Re: Re: Fwd: stripe webhook', 'Build failed on main', 'You were mentioned (x12)'].map((t) => (
            <div key={t} className={line}><b className="size-1.5 shrink-0 rounded-full bg-[#e5484d]" /> <span className="truncate">{t}</span></div>
          ))}
        </>
      );
    case 'sheet':
      return (
        <>
          <Bar k={k} />
          <div className="grid grid-cols-3 gap-px bg-[var(--ink-06)] p-px text-[11px] text-[var(--ink-60)]">
            {['Who', 'On', 'Done?', 'Maya', 'brief', '?', 'Sam', 'VAL-38?', '?', 'agent', '??', ''].map((c, i) => (
              <span key={i} className="bg-white px-2 py-1">{c}</span>
            ))}
          </div>
        </>
      );
    case 'drive':
      return (
        <>
          <Bar k={k} />
          <div className="p-3 text-[12px] text-[var(--ink-60)]">
            You need permission.
            <div className="mt-2 inline-flex rounded-md bg-[#2f6fe0] px-2.5 py-1 text-[11.5px] font-medium text-white">Request access</div>
          </div>
        </>
      );
  }
}

function MRow({ n, c, children }: { n: string; c: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-3 py-1.5 text-[12px] text-[var(--ink-60)]">
      <Av n={n} c={c} />
      <span className="truncate">{children}</span>
    </div>
  );
}

function Av({ n, c, size = 22, agent = false, ring = false }: { n: string; c: string; size?: number; agent?: boolean; ring?: boolean }) {
  const initials = n.split(/\s/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return (
    <span className={cn('inline-flex shrink-0 items-center justify-center font-semibold text-white', ring && 'ring-2 ring-white')} style={{ width: size, height: size, borderRadius: agent ? size * 0.3 : 9999, background: c === 'var(--mint)' ? 'var(--mint-ink)' : c, fontSize: size * 0.4 }}>
      {agent ? <Bot style={{ width: size * 0.58, height: size * 0.58 }} /> : initials}
    </span>
  );
}

/* ---------- after: the same tab as a tile of the Atlas dashboard ---------- */

function TileHead({ icon: Icon, color, label, right }: { icon: typeof Hash; color: string; label: string; right?: React.ReactNode }) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-[12.5px] font-semibold tracking-tight">
      <span className="flex size-5 items-center justify-center rounded-md" style={{ background: `color-mix(in oklch, ${color} 16%, white)`, color }}>
        <Icon className="size-3" />
      </span>
      <span className="truncate">{label}</span>
      {right && <span className="ml-auto text-[11px] font-normal text-[var(--ink-40)]">{right}</span>}
    </div>
  );
}

function Tidy({ k, narrow, on }: { k: Key; narrow: boolean; on: boolean }) {
  switch (k) {
    case 'bookmarks':
      if (narrow)
        return (
          <div className="flex h-full items-center gap-2 px-3 text-[12.5px]">
            <Logo className="size-5" />
            <b className="font-semibold">KRNL</b>
            <span className="ml-auto flex gap-1.5">
              {['var(--sky)', 'var(--rose)', 'var(--mint)', 'var(--sun)'].map((c) => (
                <i key={c} className="size-2.5 rounded-full" style={{ background: c }} />
              ))}
            </span>
          </div>
        );
      return (
        <div className="flex h-full flex-col gap-0.5 bg-[var(--paper)] p-2.5 text-[12.5px]">
          <div className="mb-2 flex items-center gap-2 px-1.5 py-1 font-semibold">
            <Logo className="size-5" /> KRNL
          </div>
          <Nav icon={Inbox} label="Inbox" badge="2" />
          <Nav icon={CircleDot} label="My issues" />
          <Nav icon={Bot} label="Agents" />
          <div className="mt-3 px-2 pb-1 text-[11px] text-[var(--ink-40)]">Projects</div>
          <div className="flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 font-medium shadow-[0_0_0_1px_var(--ink-06),0_1px_2px_rgb(23_20_31/0.05)]">
            <i className="size-2.5 rounded-[3px] bg-[var(--sky)]" /> Vale
          </div>
          {[
            ['Chat', 'var(--sky)'],
            ['Issues', 'var(--rose)'],
            ['Docs', 'var(--mint)'],
            ['Boards', 'var(--sun)'],
          ].map(([l, c]) => (
            <div key={l} className="flex items-center gap-2 py-1 pr-2 pl-7 text-[var(--ink-60)]">
              <i className="size-1.5 rounded-full" style={{ background: c }} /> {l}
            </div>
          ))}
          <div className="flex items-center gap-2 px-2 py-1.5 text-[var(--ink-60)]"><i className="size-2.5 rounded-[3px] bg-[var(--lilac)]" /> KRNL OS</div>
          <div className="flex items-center gap-2 px-2 py-1.5 text-[var(--ink-60)]"><i className="size-2.5 rounded-[3px] bg-[var(--peach)]" /> Launch site</div>
          <div className="mt-auto flex items-center gap-2 px-1.5 py-1">
            <Av n="Rohit A" c="var(--peach)" size={24} />
            <span className="text-[12px]">Rohit</span>
          </div>
        </div>
      );
    case 'ai':
      return (
        <div className="flex h-full items-center gap-2.5 px-3 text-[13px] text-[var(--ink-40)]">
          <Search className="size-4" />
          <span className="truncate">Search everything, or ask an agent…</span>
          {!narrow && (
            <span className="ml-auto flex items-center gap-3">
              <span className="flex -space-x-1.5">
                <Av n="Maya Chen" c="var(--lilac)" size={22} ring />
                <Av n="Sam Okafor" c="var(--mint)" size={22} ring />
                <Av n="Claude" c="var(--ink)" size={22} agent ring />
              </span>
              <kbd className="rounded-md bg-[var(--paper)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-60)]">⌘K</kbd>
            </span>
          )}
        </div>
      );
    case 'chat':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={Hash} color="var(--sky)" label="vale" right="3 online" />
          <div className="flex flex-1 flex-col justify-end gap-2.5 px-3 pb-3 text-[12.5px]">
            {!narrow && <TMsg n="Maya Chen" c="var(--lilac)">Customers see double charges when Stripe retries.</TMsg>}
            <TMsg n="Rohit" c="var(--peach)">
              <span className="rounded bg-[var(--iris-t)] px-1 font-medium text-[var(--iris)]">@Claude</span> pick up VAL-38 and open a PR
            </TMsg>
            <TMsg n="Claude" c="var(--ink)" agent>
              On it. Running on <span className="font-mono text-[11.5px]">macbook</span>.
            </TMsg>
          </div>
          {!narrow && (
            <div className="mx-3 mb-3 flex h-8 shrink-0 items-center rounded-lg px-2.5 text-[12px] text-[var(--ink-40)] shadow-[0_0_0_1px_var(--ink-12)]">Message #vale</div>
          )}
        </div>
      );
    case 'prs':
      return (
        <div className="flex h-full items-center gap-3 px-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--mint-t)] text-[var(--mint-ink)]">
            <GitPullRequest className="size-4" />
          </span>
          <div className="min-w-0 flex-1 text-[12.5px]">
            <div className="truncate font-semibold">Claude opened #128</div>
            <div className="truncate text-[var(--ink-60)]">Make Stripe webhooks idempotent · tests pass</div>
          </div>
          <span className="shrink-0 rounded-full bg-[var(--mint-t)] px-2 py-0.5 text-[11px] font-medium text-[var(--mint-ink)]">Ready</span>
        </div>
      );
    case 'tracker':
      if (narrow)
        return (
          <div className="flex h-full flex-col">
            <TileHead icon={CircleDot} color="var(--rose)" label="Issues" />
            {[
              ['VAL-38', 'var(--mint)'],
              ['VAL-41', 'var(--sun)'],
              ['VAL-35', 'var(--ink-40)'],
            ].map(([k2, c]) => (
              <div key={k2} className="flex items-center gap-2 px-3 py-1 text-[11.5px]">
                <i className="size-2 rounded-full" style={{ background: c }} />
                <span className="font-mono text-[var(--ink-60)]">{k2}</span>
              </div>
            ))}
          </div>
        );
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={CircleDot} color="var(--rose)" label="Issues · Vale" right="10 open" />
          <div className="grid flex-1 grid-cols-3 gap-2 px-3 pb-3">
            {[
              ['Todo', 'var(--ink-40)', ['Accessibility pass', 'Import from LinkedIn']],
              ['In progress', 'var(--sun)', ['Template preview']],
              ['In review', 'var(--mint)', ['Webhook retries']],
            ].map(([col, c, items]) => (
              <div key={col as string} className="rounded-xl bg-[var(--paper)] p-2">
                <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-[var(--ink-60)]">
                  <i className="size-2 rounded-full" style={{ background: c as string }} /> {col as string}
                </div>
                {(items as string[]).map((t) => (
                  <div key={t} className="mb-1.5 truncate rounded-lg bg-white px-2 py-1.5 text-[11.5px] shadow-[0_0_0_1px_var(--ink-06)]">{t}</div>
                ))}
              </div>
            ))}
          </div>
        </div>
      );
    case 'terminal':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={Bot} color="var(--lilac)" label={narrow ? 'Agents' : 'Claude is working on VAL-38'} right={narrow ? undefined : 'macbook'} />
          <div className="px-3">
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--lilac-t)]">
              <div className="h-full rounded-full bg-[var(--lilac)]" style={{ width: on ? '72%' : '5%', transition: 'width 2.4s var(--ease-out) 1s' }} />
            </div>
            <div className="mt-2 space-y-0.5 font-mono text-[11px] text-[var(--ink-60)]">
              <div className="truncate">✓ found the handler</div>
              <div className="truncate">✓ tests pass</div>
              {!narrow && <div className="truncate text-[var(--ink)]">● opening a pull request</div>}
            </div>
          </div>
        </div>
      );
    case 'doc':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={FileText} color="var(--mint)" label={narrow ? 'Docs' : 'Vale brief'} />
          <div className="px-3 text-[12px] leading-relaxed text-[var(--ink-60)]">
            {!narrow && <b className="block text-[var(--ink)]">Who Vale is for</b>}
            <span>Students writing their first resume</span>
            <span className="relative ml-0.5 inline-block h-3.5 w-0.5 translate-y-0.5 bg-[var(--mint)]">
              {!narrow && <span className="absolute -top-1.5 left-1 rounded rounded-bl-none bg-[var(--mint)] px-1 text-[9.5px] font-medium whitespace-nowrap text-white">Maya</span>}
            </span>
            {!narrow && (
              <>
                <div className="mt-2 h-1.5 w-11/12 rounded-full bg-[var(--paper-2)]" />
                <div className="mt-1.5 h-1.5 w-3/4 rounded-full bg-[var(--paper-2)]" />
              </>
            )}
          </div>
        </div>
      );
    case 'board':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={Waypoints} color="var(--sun)" label={narrow ? 'Boards' : 'Journey map'} />
          <div className="l-dots mx-2 mb-2 min-h-0 flex-1 rounded-lg bg-[var(--paper)]">
            <svg viewBox="0 0 180 170" className="size-full" fill="none" preserveAspectRatio="xMidYMid meet">
              <path d="M78 36 C 100 36, 112 44, 112 70" stroke="var(--ink-40)" strokeWidth="1.5" className="l-flow" />
              <path d="M112 106 C 112 128, 96 134, 80 134" stroke="var(--ink-40)" strokeWidth="1.5" className="l-flow" />
              <rect x="12" y="16" width="66" height="40" rx="9" fill="#fff" stroke="var(--ink-12)" />
              <rect x="80" y="70" width="88" height="36" rx="9" fill="#fff" stroke="var(--ink-12)" />
              <rect x="14" y="116" width="66" height="36" rx="9" fill="#fff" stroke="var(--ink-12)" />
              <rect x="22" y="27" width="26" height="6" rx="3" fill="var(--sun)" />
              <rect x="22" y="39" width="44" height="5" rx="2.5" fill="var(--sun-t)" />
              <rect x="90" y="80" width="30" height="6" rx="3" fill="var(--sky)" />
              <rect x="90" y="92" width="62" height="5" rx="2.5" fill="var(--sky-t)" />
              <rect x="24" y="126" width="26" height="6" rx="3" fill="var(--rose)" />
              <rect x="24" y="138" width="42" height="5" rx="2.5" fill="var(--rose-t)" />
            </svg>
          </div>
        </div>
      );
    case 'mail':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={Bell} color="var(--peach)" label="Inbox" right={narrow ? undefined : '2 new'} />
          <div className="space-y-1 px-2 text-[11.5px]">
            {[
              ['Maya asked you', 'var(--lilac)'],
              ['Claude finished', 'var(--ink)'],
              ['Scout assigned you', 'var(--rose)'],
            ]
              .slice(0, narrow ? 2 : 3)
              .map(([t, c], i) => (
                <div key={t} className="flex items-center gap-1.5 rounded-lg px-1.5 py-1" style={{ background: i < 2 ? 'var(--iris-t)' : undefined }}>
                  <i className="size-1.5 shrink-0 rounded-full" style={{ background: c }} />
                  <span className="truncate">{t}</span>
                </div>
              ))}
          </div>
        </div>
      );
    case 'sheet':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={Sparkles} color="var(--iris)" label="Who is on what" />
          <div className="flex flex-wrap gap-1.5 px-3">
            {[
              ['Maya Chen', 'var(--lilac)', false],
              ['Sam Okafor', 'var(--mint)', false],
              ['Claude', 'var(--ink)', true],
              ['Scout', 'var(--rose)', true],
            ].map(([n, c, a]) => (
              <span key={n as string} className="relative">
                <Av n={n as string} c={c as string} size={narrow ? 24 : 28} agent={a as boolean} />
                <i className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-white bg-[var(--mint)]" />
              </span>
            ))}
          </div>
          <div className="mt-2 px-3 text-[11.5px] text-[var(--ink-60)]">{narrow ? '2 people, 2 agents' : '2 people and 2 agents, all online'}</div>
        </div>
      );
    case 'drive':
      return (
        <div className="flex h-full flex-col">
          <TileHead icon={KeyRound} color="var(--sky)" label="Invite with a code" />
          <div className="px-3">
            <span className="inline-block rounded-lg bg-[var(--ink)] px-2.5 py-1.5 font-mono text-[13px] font-semibold tracking-[0.14em] text-white">QX7T-M2KD</span>
            {!narrow && <div className="mt-1.5 flex items-center gap-1 text-[11px] text-[var(--ink-60)]">Anyone with it gets in <ArrowRight className="size-3" /></div>}
          </div>
        </div>
      );
  }
}

function Nav({ icon: Icon, label, badge }: { icon: typeof Hash; label: string; badge?: string }) {
  return (
    <div className="flex items-center gap-2 px-2 py-1.5 text-[var(--ink-60)]">
      <Icon className="size-3.5" /> {label}
      {badge && <span className="ml-auto rounded-full bg-[var(--iris)] px-1.5 text-[10px] font-semibold text-white">{badge}</span>}
    </div>
  );
}

function TMsg({ n, c, agent, children }: { n: string; c: string; agent?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <Av n={n} c={c} size={24} agent={agent} />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-[11.5px] font-semibold">
          {n}
          {agent && <span className="rounded bg-[var(--iris-t)] px-1 text-[9.5px] font-medium text-[var(--iris)]">agent</span>}
        </div>
        <div className="leading-snug text-[var(--ink-80)]">{children}</div>
      </div>
    </div>
  );
}
