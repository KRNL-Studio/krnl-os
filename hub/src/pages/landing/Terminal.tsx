import { useLive, useSequence } from './motion';

/* Connecting a device, as it looks in a terminal: one command, then the
   runner reports what it found. Types itself out while on screen. */

const CMD = 'curl -fsSL https://os.krnl.studio/agent/setup.sh | sh -s -- … 7Q4X-M2KD';
const OUT = [
  ['ok', 'Connected to KRNL as claude-code@macbook'],
  ['ok', 'KRNL OS tools added to Claude Code'],
  ['ok', 'KRNL OS tools added to Codex'],
  ['dim', 'Runner started. It only opens the folders you list.'],
  ['live', 'Done. Mention an agent in KRNL OS and it starts here.'],
] as const;

export function Terminal() {
  const [ref, live] = useLive<HTMLDivElement>('0px 0px -12% 0px');
  const total = CMD.length + OUT.length * 6 + 1;
  const step = useSequence(total, 28, 5000, live);
  const typed = CMD.slice(0, Math.min(step, CMD.length));
  const lines = step > CMD.length ? Math.min(OUT.length, Math.floor((step - CMD.length) / 6) + 1) : 0;
  return (
    <div ref={ref} data-live={live} className="overflow-hidden rounded-[18px] bg-[#1c1a24] text-left font-mono text-[11.5px] leading-relaxed sm:text-[12.5px] text-[#d9d5e6] shadow-[0_0_0_1px_rgb(23_20_31/0.2),0_30px_60px_-24px_rgb(23_20_31/0.55)]">
      <div className="flex h-10 items-center gap-1.5 bg-[#24212e] px-4" aria-hidden>
        <span className="size-2.5 rounded-full bg-[#ff5f57]" />
        <span className="size-2.5 rounded-full bg-[#febc2e]" />
        <span className="size-2.5 rounded-full bg-[#28c840]" />
        <span className="ml-3 font-sans text-[12px] text-[#8b86a0]">zsh · macbook</span>
      </div>
      <div className="min-h-[200px] p-4 sm:min-h-[220px] sm:p-6" aria-label={`${CMD}. ${OUT.map((o) => o[1]).join('. ')}`}>
        <div className="break-all">
          <span className="text-[#b3a8ff]">~</span> <span className="text-[#8b86a0]">$</span> <span className="text-white">{typed}</span>
          {step <= CMD.length && <span className="term-caret ml-px inline-block h-[1.1em] w-[7px] translate-y-[0.2em] bg-[#d9d5e6]" />}
        </div>
        <ul className="mt-3 space-y-1">
          {OUT.slice(0, lines).map(([kind, text]) => (
            <li key={text} className="demo-msg flex gap-2">
              {kind === 'ok' && <span className="text-[#5ee0a8]">✓</span>}
              {kind === 'dim' && <span className="text-[#8b86a0]">·</span>}
              {kind === 'live' && (
                <span className="relative mt-[0.45em] flex size-2 shrink-0">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#ffc02e]/60" />
                  <span className="relative inline-flex size-2 rounded-full bg-[#ffc02e]" />
                </span>
              )}
              <span className={kind === 'dim' ? 'text-[#8b86a0]' : kind === 'live' ? 'text-[#ffe08a]' : ''}>{text}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
