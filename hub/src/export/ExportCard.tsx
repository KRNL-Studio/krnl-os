import { useEffect, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { Download, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cancel, discard, look, reset, saveBlob, start, subscribe, viewOf, type View } from './controller';
import { keyOf, type Progress, type Target } from './runner';

/*
 * One export on a screen: a button to start it, a bar while it runs, a way to stop it, and a way to pick up
 * one that was stopped part way. The work itself is in controller.ts and runner.ts.
 */

const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

function percent(p: Progress) {
  if (p.phase === 'done') return 100;
  if (p.phase === 'building') return 95;
  const tables = p.tables ? p.tableIndex / p.tables : 0;
  if (p.phase === 'tables' || p.phase === 'starting') return Math.round(70 * tables);
  return 70 + Math.round(25 * (p.files ? p.filesDone / p.files : 1));
}

function describe(p: Progress) {
  if (p.waiting) return 'The server asked for a pause. Trying again shortly.';
  switch (p.phase) {
    case 'starting':
      return 'Starting';
    case 'tables':
      return `Reading table ${Math.min(p.tableIndex + 1, p.tables)} of ${p.tables}${p.table ? `: ${p.table}` : ''}. ${p.rows.toLocaleString()} rows so far.`;
    case 'files':
      return `Fetching files: ${p.filesDone} of ${p.files}`;
    case 'building':
      return 'Building the ZIP';
    default:
      return 'Done';
  }
}

export function ExportCard({ target, action, resumeNote }: { target: Target; action: string; resumeNote?: string }) {
  const convex = useConvex();
  const key = keyOf(target);
  const view: View = useSyncExternalStore(
    (listener) => subscribe(key, listener),
    () => viewOf(key),
  );
  useEffect(() => {
    void look(key);
  }, [key]);
  const run = (fresh: boolean) => void start(target, (ref, args) => convex.query(ref, args), { fresh });

  if (view.kind === 'running') {
    const pct = percent(view.progress);
    return (
      <div className="max-w-xl">
        <div
          role="progressbar"
          aria-label="Export progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
        </div>
        <p aria-live="polite" className="mt-2 flex items-start gap-2 text-base">
          <LoaderCircle className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
          <span className="min-w-0 break-words">{describe(view.progress)}</span>
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          Keep this tab open until the file downloads. If it closes, you can pick up where it stopped.
        </p>
        <Button className="mt-3" variant="outline" onClick={() => cancel(key)}>
          Cancel export
        </Button>
      </div>
    );
  }

  if (view.kind === 'done') {
    return (
      <div className="max-w-xl">
        <p aria-live="polite" className="text-base">
          Downloaded <span className="font-medium break-all">{view.name}</span> ({size(view.size)},{' '}
          {view.rows.toLocaleString()} rows).
        </p>
        {view.warnings.length > 0 && (
          <div className="mt-2 text-sm text-muted-foreground">
            <p>Some things were left out, and the README in the ZIP says which:</p>
            <ul className="mt-1 list-disc pl-5">
              {view.warnings.slice(0, 5).map((w) => (
                <li key={w} className="break-words">
                  {w}
                </li>
              ))}
              {view.warnings.length > 5 && <li>and {view.warnings.length - 5} more</li>}
            </ul>
          </div>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => saveBlob(view.blob, view.name)}>
            <Download /> Download again
          </Button>
          <Button variant="ghost" onClick={() => reset(key)}>
            Done
          </Button>
        </div>
      </div>
    );
  }

  const saved = view.saved;
  return (
    <div className="max-w-xl">
      {view.kind === 'error' && (
        <p role="alert" className="mb-3 text-base text-destructive">
          {view.message}
        </p>
      )}
      {saved && (
        <p className="mb-3 text-base">
          An export stopped part way {formatDistanceToNowStrict(saved.startedAt, { addSuffix: true })}, after{' '}
          {saved.tableIndex} of {saved.tables} tables
          {saved.files ? ` and with ${saved.files} ${saved.files === 1 ? 'file' : 'files'} to fetch` : ''}. {resumeNote}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {saved ? (
          <>
            <Button onClick={() => run(false)}>Resume export</Button>
            <Button variant="outline" onClick={() => run(true)}>
              Start again
            </Button>
            <Button variant="ghost" onClick={() => void discard(key)}>
              Discard
            </Button>
          </>
        ) : (
          // Two exports share the page, so neither start is the page's one orange button.
          <Button variant="outline" onClick={() => run(true)}>
            <Download /> {action}
          </Button>
        )}
      </div>
    </div>
  );
}
