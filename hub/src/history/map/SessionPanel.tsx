import { useQuery } from 'convex/react';
import { format } from 'date-fns';
import { ArrowRight, Circle, CircleAlert, Diamond, X } from 'lucide-react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Hint } from '@/components/Hint';
import { cn } from '@/lib/utils';
import { itemLabel, sourceName } from '../model';

/** A label and how sure Jev was of it, as a quiet meter in ink. */
function Meter({ label, value, text }: { label: string; value?: number; text?: string }) {
  if (!text) return null;
  const pct = value === undefined ? undefined : Math.round(value * 100);
  return (
    <div className="flex h-7 items-center gap-2 text-sm">
      <span className="w-16 shrink-0 text-xs text-subtle-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate text-foreground">{text}</span>
      {pct !== undefined && (
        <span className="flex w-16 shrink-0 items-center gap-1.5" aria-label={`${pct}% confident`}>
          <span className="h-1 flex-1 overflow-hidden rounded-full bg-fill-selected">
            <span className={cn('block h-full rounded-full', pct >= 60 ? 'bg-muted-foreground' : 'bg-faint-foreground')} style={{ width: `${pct}%` }} />
          </span>
          <span className="w-6 text-right text-xs text-subtle-foreground tabular-nums">{pct}</span>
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
      <div data-sheet-handle className="flex items-start gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          {data === undefined ? <Skeleton className="h-2.5 w-3/4" /> : <h2 className="type-section">{s?.heading ?? s?.title ?? 'This session does not exist or was deleted'}</h2>}
          {s && (
            <p className="mt-1 text-xs text-subtle-foreground">
              {s.project} · {sourceName(s.source)}{s.branch ? ` · ${s.branch}` : ''} · {format(s.endedAt, 'd MMM yyyy')} · {s.messageCount} messages
            </p>
          )}
        </div>
        <Hint label="Close">
          <Button variant="ghost" size="icon-sm" data-sheet-dismiss aria-label="Close" onClick={onClose}><X /></Button>
        </Hint>
      </div>
      <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-4 py-4">
        {data === undefined && <><Skeleton className="h-2.5" /><Skeleton className="h-2.5 w-5/6" /><Skeleton className="h-2.5 w-2/3" /></>}
        {s && (
          <>
            {(s.kind || s.outcome || s.topic) && (
              <div>
                <Meter label="Topic" text={s.topic} value={s.conf?.topic} />
                <Meter label="Kind" text={s.kind} value={s.conf?.kind} />
                <Meter label="Outcome" text={s.outcome} value={s.conf?.outcome} />
                {s.flagged && <p className="flex h-7 items-center gap-1.5 text-xs text-subtle-foreground"><CircleAlert className="size-3.5 text-faint-foreground" aria-hidden /> Some labels are low confidence</p>}
              </div>
            )}
            {s.summary ? <p className="text-base text-foreground">{s.summary}</p> : <p className="text-sm text-muted-foreground">{s.messageCount < 2 ? 'Too short to summarise' : 'Not summarised yet. Run the label command on your computer.'}</p>}
            {!!data.items.length && (
              <section aria-label="Decisions and open work">
                <h3 className="mb-1 flex h-7 items-center type-label">Decisions and open work</h3>
                <ul className="-mx-2 grid gap-0.5">
                  {data.items.map((i, k) => {
                    const Icon = i.type === 'decision' ? Diamond : Circle;
                    return (
                      <li key={k}>
                        <Button
                          variant="ghost"
                          aria-label={`${itemLabel(i)}: ${i.text}`}
                          onClick={() => onOpen(`${base}/${id}?seq=${i.seq}`)}
                          className="h-auto min-h-8 w-full items-start justify-start gap-2 px-2 py-1.5 text-left font-normal whitespace-normal text-foreground"
                        >
                          <Icon className="mt-0.5 size-3.5 text-faint-foreground" aria-hidden />
                          <span className={cn('min-w-0 flex-1', i.state && 'text-subtle-foreground line-through')}>{i.text}</span>
                          {i.flagged && <CircleAlert className="mt-0.5 size-3.5 text-faint-foreground" aria-hidden />}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {data.parent && (
              <p className="text-xs text-subtle-foreground">
                Started by{' '}
                <Button variant="link" size="xs" className="h-auto p-0 text-xs" onClick={() => onOpen(`${base}/${data.parent!.id}`)}>
                  {data.parent.title}
                </Button>
              </p>
            )}
          </>
        )}
      </div>
      <div className="border-t border-border p-3">
        <Button variant="secondary" className="w-full" onClick={() => onOpen(`${base}/${id}`)}>Open the conversation <ArrowRight /></Button>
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
    'absolute top-0 right-0 z-30 h-full w-95 border-l border-border bg-background transition-transform duration-(--dur-slow) ease-(--ease-out)',
    open ? 'translate-x-0' : 'translate-x-full',
  )}>{children}</aside>;
}
