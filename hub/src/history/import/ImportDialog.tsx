import { useEffect, useRef, useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { Link } from 'react-router';
import { monthYear } from '@/lib/dates';
import { Check, FileArchive } from 'lucide-react';
import { api } from '../../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { ClaudeCodeSetup } from '../HistorySetup';
import { IMPORT_SOURCES, type ImportSource } from '../model';
import type { FromWorker, Known, ToWorker } from './worker';

type Preview = Extract<FromWorker, { type: 'preview' }>;
type Step = { s: 'pick' } | { s: 'scanning'; frac: number } | { s: 'preview'; p: Preview } | { s: 'sending'; p: Preview; frac: number; sent: number } | { s: 'done'; messages: number; conversations: number; diverged: string[] } | { s: 'error'; message: string };

const n = (x: number) => x.toLocaleString();
const SOURCE = { 'claude.ai': 'claude.ai', chatgpt: 'ChatGPT' } as Record<string, string>;

/** Where each account keeps its export, as one line. */
const WHERE: Record<Exclude<ImportSource, 'claude-code'>, string> = {
  'claude.ai': 'In claude.ai, open Settings, Privacy, Export data. The link comes by email.',
  'chatgpt': 'In ChatGPT, open Settings, Data controls, Export data. The link comes by email.',
};

/**
 * Import history (docs/design/kernel-ui-spec.md 7, History): an account export from claude.ai or ChatGPT, read in a
 * worker, shown before anything is sent and uploaded in batches; or Claude Code, which comes through the watcher.
 * Open while `source` is set. The tabs switch source until a file is being read or sent.
 */
export function ImportDialog({ source, onSourceChange, base }: { source: ImportSource | null; onSourceChange: (s: ImportSource | null) => void; base: string }) {
  const convex = useConvex();
  const ingest = useMutation(api.historyWeb.ingestMine);
  const [step, setStep] = useState<Step>({ s: 'pick' });
  const [over, setOver] = useState(false);
  const worker = useRef<Worker | null>(null);
  const file = useRef<File | null>(null);
  const [name, setName] = useState('');
  const known = useRef<Known>({});
  const busy = step.s === 'scanning' || step.s === 'sending';
  const exportSource = source && source !== 'claude-code' ? source : null;

  // Bumped by every stop: a file still being looked at, or a batch still on its way, from before it is dropped.
  const turn = useRef(0);
  const stop = () => {
    turn.current++;
    worker.current?.postMessage({ cmd: 'cancel' } satisfies ToWorker);
    worker.current?.terminate();
    worker.current = null;
  };
  useEffect(() => () => stop(), []);
  const close = () => {
    stop();
    setStep({ s: 'pick' });
    onSourceChange(null);
  };

  const run = (cmd: 'scan' | 'send', f: File) => {
    stop();
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = async (e: MessageEvent<FromWorker>) => {
      if (worker.current !== w) return;
      const m = e.data;
      if (m.type === 'progress') setStep((s) => (s.s === 'scanning' ? { s: 'scanning', frac: m.frac } : s.s === 'sending' ? { ...s, frac: m.frac } : s));
      else if (m.type === 'preview') { setStep({ s: 'preview', p: m }); stop(); }
      else if (m.type === 'batch') {
        try {
          const counts = await ingest({ sessions: m.sessions });
          if (worker.current !== w) return;
          w.postMessage({ cmd: 'ack', id: m.id, counts } satisfies ToWorker);
        } catch (err) {
          if (worker.current !== w) return;
          setStep({ s: 'error', message: errorText(err) });
          stop();
        }
      } else if (m.type === 'sent') setStep((s) => (s.s === 'sending' ? { ...s, sent: m.messages } : s));
      else if (m.type === 'done') { setStep({ s: 'done', messages: m.sentMessages, conversations: m.sentConversations, diverged: m.diverged }); stop(); }
      else if (m.type === 'error') { setStep({ s: 'error', message: m.message }); stop(); }
    };
    w.onerror = () => { if (worker.current !== w) return; setStep({ s: 'error', message: 'Could not read the file. Try again.' }); stop(); };
    w.postMessage({ cmd, file: f, known: known.current } satisfies ToWorker);
  };

  const choose = async (f: File | undefined | null) => {
    if (!f) return;
    stop();
    const mine = turn.current;
    file.current = f;
    setName(f.name);
    setStep({ s: 'scanning', frac: 0 });
    try {
      // What the server already holds, so a second run only sends what is new.
      const have: Known = {};
      for (const s of Object.keys(SOURCE)) for (const r of await convex.query(api.historyWeb.importedCounts, { source: s })) have[`${s}:${r.id}`] = r.count;
      // Cancelled, or the dialog closed, while the counts came: read nothing.
      if (turn.current !== mine) return;
      known.current = have;
      run('scan', f);
    } catch (err) {
      if (turn.current === mine) setStep({ s: 'error', message: errorText(err) });
    }
  };

  return (
    <Dialog open={source !== null} onOpenChange={(o) => !o && !busy && close()}>
      <DialogContent size="lg" data-slot="history-import">
        <DialogHeader>
          <DialogTitle>Import history</DialogTitle>
          <DialogDescription className="sr-only">Bring in your chats from claude.ai, ChatGPT or Claude Code. Only you can see them.</DialogDescription>
        </DialogHeader>
        {step.s === 'pick' && (
          <SegmentedControl<ImportSource>
            aria-label="Import from"
            value={source ?? 'claude.ai'}
            onValueChange={onSourceChange}
            items={IMPORT_SOURCES}
            className="justify-self-start max-md:justify-self-stretch"
            block={false}
          />
        )}

        {source === 'claude-code' && <ClaudeCodeSetup />}

        {exportSource && step.s === 'pick' && (
          <div className="grid gap-3">
            <p className="text-sm text-muted-foreground">{WHERE[exportSource]}</p>
            <label
              onDragOver={(e) => { e.preventDefault(); setOver(true); }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); void choose(e.dataTransfer.files[0]); }}
              className={cn(
                'flex cursor-default flex-col items-center gap-1 rounded-lg border border-dashed border-border-strong px-4 py-8 text-center transition-colors duration-(--dur-fast) hover:bg-fill-hover hover:duration-0 keyboard-focus-within:outline-2 keyboard-focus-within:outline-offset-2 keyboard-focus-within:outline-ring',
                over && 'bg-fill-selected',
              )}
            >
              <FileArchive className="mb-1 size-5 text-faint-foreground" aria-hidden />
              <span className="text-sm font-medium text-foreground">Choose the export .zip, or drop it here</span>
              <span className="text-xs text-subtle-foreground">or its conversations.json</span>
              <Input type="file" accept=".zip,.json,application/zip,application/json" className="sr-only" aria-label="Export file" onChange={(e) => void choose(e.target.files?.[0])} />
            </label>
            <p className="text-xs text-subtle-foreground">
              Read on this computer, and only you can see it. Text that looks like a password or key is removed before
              saving, but it can miss some.
            </p>
          </div>
        )}

        {step.s === 'scanning' && (
          <div className="grid gap-2 py-4" role="status">
            <p className="truncate text-sm">Reading {name}</p>
            <Bar frac={step.frac} />
          </div>
        )}

        {step.s === 'preview' && (
          <div className="grid gap-3">
            <dl className="grid grid-cols-2 gap-4">
              <Stat label="Conversations" value={n(step.p.conversations)} note={step.p.conversations > step.p.freshConversations ? `${n(step.p.freshConversations)} new or longer` : undefined} />
              <Stat label="Messages" value={n(step.p.messages)} note={step.p.fresh < step.p.messages ? `${n(step.p.fresh)} to send` : undefined} />
            </dl>
            <p className="text-xs text-subtle-foreground">
              {Object.entries(step.p.sources).map(([s, c]) => `${n(c)} from ${SOURCE[s] ?? s}`).join(', ')}
              {step.p.first ? ` · ${monthYear(step.p.first, 'short')} to ${monthYear(step.p.last || step.p.first, 'short')}` : ''}
            </p>
            {!!step.p.sample.length && (
              <ul className="grid gap-1 rounded-lg border border-border px-3 py-2 text-sm">
                {step.p.sample.map((t, i) => <li key={i} className="truncate">{t}</li>)}
                {step.p.conversations > step.p.sample.length && <li className="text-subtle-foreground">and {n(step.p.conversations - step.p.sample.length)} more</li>}
              </ul>
            )}
            <p className="text-xs text-subtle-foreground">{step.p.redacted ? `${n(step.p.redacted)} secrets (keys, tokens, passwords) were replaced with [redacted] before anything is sent.` : 'No keys, tokens or passwords were found. Anything that looks like one is replaced before it is sent.'}</p>
            {step.p.fresh === 0 && <p className="text-sm font-medium">Everything in this file is already imported.</p>}
          </div>
        )}

        {step.s === 'sending' && (
          <div className="grid gap-2 py-4" role="status">
            <p className="text-sm tabular-nums">Importing {n(step.sent)} of {n(step.p.fresh)} messages</p>
            <Bar frac={Math.max(step.frac, step.p.fresh ? step.sent / step.p.fresh : 0)} />
            <p className="text-xs text-subtle-foreground">You can close this tab and import again later. It carries on where it stopped.</p>
          </div>
        )}

        {step.s === 'done' && (
          <div className="grid gap-2 py-2" role="status">
            <p className="flex items-center gap-2 text-sm font-medium"><Check className="size-4 text-muted-foreground" aria-hidden /> Imported {n(step.messages)} messages from {n(step.conversations)} conversations</p>
            <p className="text-xs text-subtle-foreground">Run the label command on your computer to sort them into topics on the map.</p>
            {step.diverged.length > 0 && (
              <p role="alert" className="text-xs text-danger-fg">
                {n(step.diverged.length)} {step.diverged.length === 1 ? 'conversation' : 'conversations'} changed since {step.diverged.length === 1 ? 'it was' : 'they were'} imported, so {step.diverged.length === 1 ? 'its' : 'their'} imported copy was left as it was: {step.diverged.slice(0, 5).join('; ')}
              </p>
            )}
          </div>
        )}

        {step.s === 'error' && (
          <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-sm text-danger-fg">{step.message}</p>
        )}

        {step.s !== 'pick' || source === 'claude-code' ? (
          <DialogFooter>
            {source === 'claude-code' && step.s === 'pick' && <Button variant="ghost" onClick={close}>Done</Button>}
            {step.s === 'preview' && (
              <>
                <Button variant="ghost" onClick={() => setStep({ s: 'pick' })}>Choose another file</Button>
                <Button variant="primary" disabled={!step.p.fresh} onClick={() => { setStep({ s: 'sending', p: step.p, frac: 0, sent: 0 }); run('send', file.current!); }}>Import {n(step.p.fresh)} messages</Button>
              </>
            )}
            {step.s === 'sending' && <Button variant="ghost" onClick={() => { stop(); setStep({ s: 'pick' }); }}>Stop</Button>}
            {step.s === 'done' && (
              <>
                <Button variant="ghost" onClick={close}>Done</Button>
                <Button variant="primary" render={<Link to={`${base}/map`} />} onClick={close}>Open the map</Button>
              </>
            )}
            {step.s === 'error' && <Button variant="ghost" onClick={() => setStep({ s: 'pick' })}>Try again</Button>}
            {step.s === 'scanning' && <Button variant="ghost" onClick={() => { stop(); setStep({ s: 'pick' }); }}>Cancel</Button>}
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <dt className="text-xs text-subtle-foreground">{label}</dt>
      <dd className="type-title tabular-nums">{value}</dd>
      {note && <dd className="text-xs text-subtle-foreground">{note}</dd>}
    </div>
  );
}

function Bar({ frac }: { frac: number }) {
  return (
    <div className="h-1 overflow-hidden rounded-full bg-fill-selected" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(frac * 100)}>
      <div className="h-full rounded-full bg-foreground transition-[width] duration-(--dur-slow)" style={{ width: `${Math.round(frac * 100)}%` }} />
    </div>
  );
}
