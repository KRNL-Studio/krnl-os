import { useEffect, useRef, useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { Link } from 'react-router';
import { format } from 'date-fns';
import { CheckCircle2, FileArchive, LoaderCircle, ShieldCheck } from 'lucide-react';
import { api } from '../../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import type { FromWorker, Known, ToWorker } from './worker';

type Preview = Extract<FromWorker, { type: 'preview' }>;
type Step = { s: 'pick' } | { s: 'scanning'; frac: number } | { s: 'preview'; p: Preview } | { s: 'sending'; p: Preview; frac: number; sent: number } | { s: 'done'; messages: number; conversations: number; diverged: string[] } | { s: 'error'; message: string };

const n = (x: number) => x.toLocaleString();
const SOURCE = { 'claude.ai': 'claude.ai', chatgpt: 'ChatGPT' } as Record<string, string>;

/** Import a claude.ai or ChatGPT export: read in a worker, shown before anything is sent, uploaded in batches. */
export function ImportDialog({ open, onOpenChange, base }: { open: boolean; onOpenChange: (o: boolean) => void; base: string }) {
  const convex = useConvex();
  const ingest = useMutation(api.historyWeb.ingestMine);
  const [step, setStep] = useState<Step>({ s: 'pick' });
  const [over, setOver] = useState(false);
  const worker = useRef<Worker | null>(null);
  const file = useRef<File | null>(null);
  const [name, setName] = useState('');
  const known = useRef<Known>({});
  const busy = step.s === 'scanning' || step.s === 'sending';

  const stop = () => {
    worker.current?.postMessage({ cmd: 'cancel' } satisfies ToWorker);
    worker.current?.terminate();
    worker.current = null;
  };
  useEffect(() => () => stop(), []);
  useEffect(() => {
    if (!open) { stop(); setStep({ s: 'pick' }); }
  }, [open]);

  const run = (cmd: 'scan' | 'send', f: File) => {
    stop();
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = async (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === 'progress') setStep((s) => (s.s === 'scanning' ? { s: 'scanning', frac: m.frac } : s.s === 'sending' ? { ...s, frac: m.frac } : s));
      else if (m.type === 'preview') { setStep({ s: 'preview', p: m }); stop(); }
      else if (m.type === 'batch') {
        try {
          const counts = await ingest({ sessions: m.sessions });
          w.postMessage({ cmd: 'ack', id: m.id, counts } satisfies ToWorker);
        } catch (err) {
          setStep({ s: 'error', message: errorText(err) });
          stop();
        }
      } else if (m.type === 'sent') setStep((s) => (s.s === 'sending' ? { ...s, sent: m.messages } : s));
      else if (m.type === 'done') { setStep({ s: 'done', messages: m.sentMessages, conversations: m.sentConversations, diverged: m.diverged }); stop(); }
      else if (m.type === 'error') { setStep({ s: 'error', message: m.message }); stop(); }
    };
    w.onerror = () => { setStep({ s: 'error', message: 'Reading the file failed.' }); stop(); };
    w.postMessage({ cmd, file: f, known: known.current } satisfies ToWorker);
  };

  const choose = async (f: File | undefined | null) => {
    if (!f) return;
    file.current = f;
    setName(f.name);
    setStep({ s: 'scanning', frac: 0 });
    try {
      // What the server already holds, so a second run only sends what is new.
      const have: Known = {};
      for (const source of Object.keys(SOURCE)) for (const r of await convex.query(api.historyWeb.importedCounts, { source })) have[`${source}:${r.id}`] = r.count;
      known.current = have;
      run('scan', f);
    } catch (err) {
      setStep({ s: 'error', message: errorText(err) });
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !(busy && !o) && onOpenChange(o)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Import from claude.ai or ChatGPT</DialogTitle>
          <DialogDescription>Upload the export zip. It is read on this computer, and only you can see what is imported. KRNL OS removes text that looks like a password or key before saving. It can miss some, so don't rely on it alone.</DialogDescription>
        </DialogHeader>

        {step.s === 'pick' && (
          <div className="space-y-3">
            <label
              onDragOver={(e) => { e.preventDefault(); setOver(true); }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); void choose(e.dataTransfer.files[0]); }}
              className={cn('flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors hover:bg-muted/40 keyboard-focus-within:ring-3 keyboard-focus-within:ring-ring/50', over && 'border-primary bg-primary/5')}
            >
              <FileArchive className="size-7 text-muted-foreground" aria-hidden />
              <span className="text-base font-medium">Choose the export .zip, or drop it here</span>
              <span className="text-xs text-muted-foreground">or its conversations.json</span>
              <input type="file" accept=".zip,.json,application/zip,application/json" className="sr-only" onChange={(e) => void choose(e.target.files?.[0])} />
            </label>
            <ul className="space-y-1 text-xs text-muted-foreground">
              <li><b className="font-medium text-foreground">claude.ai</b>: Settings, Privacy, Export data. The link comes by email.</li>
              <li><b className="font-medium text-foreground">ChatGPT</b>: Settings, Data controls, Export data. The link comes by email.</li>
            </ul>
          </div>
        )}

        {step.s === 'scanning' && (
          <div className="space-y-2 py-4" role="status">
            <p className="flex items-center gap-2 text-base"><LoaderCircle className="size-4 animate-spin" aria-hidden /> Reading {name}…</p>
            <Bar frac={step.frac} />
          </div>
        )}

        {step.s === 'preview' && (
          <div className="space-y-3">
            <dl className="grid grid-cols-2 gap-2 text-base">
              <Stat label="Conversations" value={n(step.p.conversations)} note={step.p.conversations > step.p.freshConversations ? `${n(step.p.freshConversations)} new or longer` : undefined} />
              <Stat label="Messages" value={n(step.p.messages)} note={step.p.fresh < step.p.messages ? `${n(step.p.fresh)} to send` : undefined} />
            </dl>
            <p className="text-xs text-muted-foreground">
              {Object.entries(step.p.sources).map(([s, c]) => `${n(c)} from ${SOURCE[s] ?? s}`).join(', ')}
              {step.p.first ? ` · ${format(step.p.first, 'MMM yyyy')} to ${format(step.p.last || step.p.first, 'MMM yyyy')}` : ''}
            </p>
            {!!step.p.sample.length && (
              <ul className="space-y-0.5 rounded-lg bg-muted/50 px-3 py-2 text-xs">
                {step.p.sample.map((t, i) => <li key={i} className="truncate">{t}</li>)}
                {step.p.conversations > step.p.sample.length && <li className="text-muted-foreground">and {n(step.p.conversations - step.p.sample.length)} more</li>}
              </ul>
            )}
            <p className="flex items-start gap-2 text-xs text-muted-foreground"><ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-room-docs" aria-hidden /> {step.p.redacted ? `${n(step.p.redacted)} secrets (keys, tokens, passwords) were replaced with [redacted] before anything is sent.` : 'No keys, tokens or passwords were found. Anything that looks like one is replaced before it is sent.'}</p>
            {step.p.fresh === 0 && <p className="text-base font-medium">Everything in this file is already imported.</p>}
          </div>
        )}

        {step.s === 'sending' && (
          <div className="space-y-2 py-4" role="status">
            <p className="flex items-center gap-2 text-base"><LoaderCircle className="size-4 animate-spin" aria-hidden /> Importing… {n(step.sent)} of {n(step.p.fresh)} messages</p>
            <Bar frac={Math.max(step.frac, step.p.fresh ? step.sent / step.p.fresh : 0)} />
            <p className="text-xs text-muted-foreground">You can close this tab and run the import again later: it carries on where it stopped.</p>
          </div>
        )}

        {step.s === 'done' && (
          <div className="flex flex-col items-center gap-2 py-6 text-center" role="status">
            <CheckCircle2 className="size-8 text-room-docs" aria-hidden />
            <p className="text-base font-medium">Imported {n(step.messages)} messages from {n(step.conversations)} conversations.</p>
            <p className="text-xs text-muted-foreground">Run the label command on your computer to sort them into topics on the map.</p>
            {step.diverged.length > 0 && (
              <p role="alert" className="max-w-md text-xs text-destructive">
                {n(step.diverged.length)} {step.diverged.length === 1 ? 'conversation' : 'conversations'} changed since {step.diverged.length === 1 ? 'it was' : 'they were'} imported, so {step.diverged.length === 1 ? 'its' : 'their'} imported copy was left as it was: {step.diverged.slice(0, 5).join('; ')}
              </p>
            )}
          </div>
        )}

        {step.s === 'error' && (
          <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-base text-destructive">{step.message}</p>
        )}

        <DialogFooter>
          {step.s === 'preview' && (
            <>
              <Button variant="ghost" onClick={() => setStep({ s: 'pick' })}>Choose another file</Button>
              <Button disabled={!step.p.fresh} onClick={() => { setStep({ s: 'sending', p: step.p, frac: 0, sent: 0 }); run('send', file.current!); }}>Import {n(step.p.fresh)} messages</Button>
            </>
          )}
          {step.s === 'sending' && <Button variant="ghost" onClick={() => { stop(); setStep({ s: 'pick' }); }}>Stop</Button>}
          {step.s === 'done' && (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Done</Button>
              <Button render={<Link to={`${base}/map`} />}>Open the map</Button>
            </>
          )}
          {step.s === 'error' && <Button variant="ghost" onClick={() => setStep({ s: 'pick' })}>Try again</Button>}
          {step.s === 'scanning' && <Button variant="ghost" onClick={() => { stop(); setStep({ s: 'pick' }); }}>Cancel</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-xl bg-muted/50 px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-display text-xl font-bold tracking-[-0.03em] tabular-nums">{value}</dd>
      {note && <dd className="text-xs text-muted-foreground">{note}</dd>}
    </div>
  );
}

function Bar({ frac }: { frac: number }) {
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(frac * 100)}>
      <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${Math.round(frac * 100)}%` }} />
    </div>
  );
}
