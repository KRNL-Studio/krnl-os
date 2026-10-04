import { useQuery } from 'convex/react';
import { format } from 'date-fns';
import { ArrowRight, CircleAlert, X } from 'lucide-react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';

/** Confidence as a small meter: how sure Jev was of a label. */
function Meter({ label, value, text }: { label: string; value?: number; text?: string }) {
  if (!text) return null;
  const pct = value === undefined ? undefined : Math.round(value * 100);
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate font-medium">{text}</span>
      {pct !== undefined && (
        <span className="flex w-16 shrink-0 items-center gap-1.5" title={`${pct}% confident`}>
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
            <span className={cn('block h-full rounded-full', pct >= 60 ? 'bg-room-docs' : 'bg-room-boards')} style={{ width: `${pct}%` }} />
          </span>
          <span className="w-7 text-right text-muted-foreground tabular-nums">{pct}</span>
        </span>
      )}
    </div>
  );
}

/** One session, beside the map (or over it on a phone): its summary, labels, and what it decided or left open. */
export function SessionPanel({ id, base, onClose, onOpen }: { id: string; base: string; onClose: () => void; onOpen: (path: string) => void }) {
  const data = useQuery(api.history.messages, { sessionId: id as Id<'historySessions'>, from: 0, limit: 1 });
  const s = data?.session;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div data-sheet-handle className="flex items-start gap-2 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          {data === undefined ? <Skeleton className="h-5 w-3/4" /> : <h2 className="font-display text-base leading-snug font-bold tracking-[-0.02em]">{s?.heading ?? s?.title ?? 'Not found'}</h2>}
          {s && (
            <p className="mt-1 text-xs text-muted-foreground">
              {s.project} · {s.source}{s.branch ? ` · ${s.branch}` : ''} · {format(s.endedAt, 'd MMM yyyy')} · {s.messageCount} messages
            </p>
          )}
        </div>
        <Button variant="ghost" size="icon-sm" data-sheet-dismiss aria-label="Close" onClick={onClose}><X /></Button>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {data === undefined && <><Skeleton className="h-4" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-16" /></>}
        {s && (
          <>
            {(s.kind || s.outcome || s.topic) && (
              <div className="space-y-1.5 rounded-xl bg-muted/50 p-3">
                <Meter label="Topic" text={s.topic} value={s.conf?.topic} />
                <Meter label="Kind" text={s.kind} value={s.conf?.kind} />
                <Meter label="Outcome" text={s.outcome} value={s.conf?.outcome} />
                {s.flagged && <p className="flex items-center gap-1.5 pt-1 text-xs text-muted-foreground"><CircleAlert className="size-3.5 text-room-boards" aria-hidden /> Some labels are low confidence.</p>}
              </div>
            )}
            {s.summary ? <p className="text-sm leading-relaxed">{s.summary}</p> : <p className="text-sm text-muted-foreground">{s.messageCount < 2 ? 'Too short to summarise.' : 'Not summarised yet. Run the label command on your computer.'}</p>}
            {!!data.items.length && (
              <section aria-label="Decisions and open work">
                <h3 className="mb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Decisions and open work</h3>
                <ul className="space-y-1">
                  {data.items.map((i, k) => (
                    <li key={k}>
                      <button type="button" onClick={() => onOpen(`${base}/${id}?seq=${i.seq}`)} className="group flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted/70 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
                        <span aria-hidden className={cn('mt-1.5 size-2.5 shrink-0', i.type === 'decision' ? 'rotate-45 bg-room-boards' : 'rounded-full border-2 border-room-inbox')} />
                        <span className="min-w-0 flex-1">
                          <span className="block text-[11px] text-muted-foreground">{i.type === 'decision' ? 'Decision' : 'Open'}{i.state ? ` · ${i.state}` : ''}</span>
                          <span className={cn('block', i.state && 'text-muted-foreground line-through')}>{i.text}</span>
                        </span>
                        {i.flagged && <CircleAlert className="mt-1 size-3.5 shrink-0 text-room-boards" aria-label="Low confidence" />}
                        <ArrowRight className="mt-1 size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {data.parent && <p className="text-xs text-muted-foreground">Spawned by <button type="button" className="underline underline-offset-2" onClick={() => onOpen(`${base}/${data.parent!.id}`)}>{data.parent.title}</button></p>}
          </>
        )}
      </div>
      <div className="border-t p-3">
        <Button className="w-full" onClick={() => onOpen(`${base}/${id}`)}>Open the conversation <ArrowRight /></Button>
      </div>
    </div>
  );
}

export function Panel({ open, children, mobile, onClose }: { open: boolean; children: React.ReactNode; mobile: boolean; onClose: () => void }) {
  if (mobile) return <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
    <SheetContent side="bottom" className="map-sheet rounded-t-2xl p-0" showCloseButton={false}>
      <SheetTitle className="sr-only">History session</SheetTitle>
      {children}
    </SheetContent>
  </Sheet>;
  return <aside aria-label="Session" aria-hidden={!open} inert={!open} className={cn(
    'absolute top-0 right-0 z-30 h-full w-[380px] border-l bg-card shadow-raised transition-transform duration-300 ease-out',
    open ? 'translate-x-0' : 'translate-x-full',
  )}>{children}</aside>;
}
