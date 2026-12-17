import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useConvex } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { showSaved } from '@/lib/saveDownload';
import { SettingsRow } from '@/pages/SettingsSection';
import { cancel, discard, look, reset, saveAgain, start, subscribe, viewOf, type View } from './controller';
import { keyOf, type Progress, type Target } from './runner';

/*
 * One export as a settings row (docs/design/kernel-ui-spec.md 7, Settings > Export): its name and one line, and a
 * secondary button on the right. While it runs the row holds a progress bar and Cancel; once done, Download again;
 * after one stopped part way, Resume. The work itself is in controller.ts and runner.ts.
 */

export const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export function percent(p: Progress) {
  if (p.phase === 'done') return 100;
  if (p.phase === 'building') return 95;
  const tables = p.tables ? p.tableIndex / p.tables : 0;
  if (p.phase === 'tables' || p.phase === 'starting') return Math.round(70 * tables);
  return 70 + Math.round(25 * (p.files ? p.filesDone / p.files : 1));
}

export function describe(p: Progress) {
  if (p.waiting) return 'The server asked for a pause. Trying again shortly';
  switch (p.phase) {
    case 'starting':
      return 'Starting';
    case 'tables':
      // A middle dot, not a comma: "of 42, 265 rows" read as 42,265.
      return `Table ${Math.min(p.tableIndex + 1, p.tables)} of ${p.tables} · ${p.rows.toLocaleString('en-GB')} ${p.rows === 1 ? 'row' : 'rows'} so far`;
    case 'files':
      return `Files ${p.filesDone} of ${p.files}`;
    case 'building':
      return 'Building the ZIP';
    default:
      return 'Done';
  }
}

export function ExportRow({ target, title, description, action }: { target: Target; title: string; description: string; action: string }) {
  const convex = useConvex();
  const key = keyOf(target);
  // The same subscribe function each render: a new one made React subscribe again on every progress tick.
  const listen = useCallback((listener: () => void) => subscribe(key, listener), [key]);
  const view: View = useSyncExternalStore(listen, () => viewOf(key));
  useEffect(() => {
    void look(key);
  }, [key]);
  const run = (fresh: boolean) => void start(target, (ref, args) => convex.query(ref, args), { fresh });

  if (view.kind === 'running') {
    const pct = percent(view.progress);
    return (
      <SettingsRow
        title={title}
        description={<span aria-live="polite">{describe(view.progress)}. Keep this tab open</span>}
        below={
          <div
            role="progressbar"
            aria-label="Export progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-1 overflow-hidden rounded-full bg-fill-selected"
          >
            <div className="h-full rounded-full bg-foreground transition-[width] duration-(--dur-base)" style={{ width: `${pct}%` }} />
          </div>
        }
      >
        <Button variant="ghost" size="sm" onClick={() => cancel(key)}>
          Cancel
        </Button>
      </SettingsRow>
    );
  }

  if (view.kind === 'done') {
    // In the app, a saved file can be shown in the file manager (krnl-desktop page_file.rs), by its save's id.
    const file = !view.saving && view.download?.ok ? view.download.file : null;
    const shownId = file?.where === 'desktop' ? file.id : null;
    return (
      // Wide: on a phone its buttons go under the line, which keeps room to be read.
      <SettingsRow
        wide
        title={title}
        description={
          view.download && !view.download.ok && !view.saving ? (
            <span role="alert" className="break-words text-danger-fg">
              {view.download.text}
            </span>
          ) : (
            // Read out once: the live line holds only how the save went, so "Saving" is shown but never announced
            // before it. Its own key, so the running row's live line is not reused with "Saving" in it.
            <span key="done" className="break-words">
              {view.saving || !view.download ? `Saving ${view.name}, ${size(view.size)}` : null}
              <span aria-live="polite">{view.saving || !view.download ? '' : `${view.download.text}, ${size(view.size)}`}</span>
            </span>
          )
        }
        below={
          view.warnings.length > 0 ? (
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-default select-none">
                {view.warnings.length === 1 ? 'One thing was left out' : `${view.warnings.length} things were left out`}
              </summary>
              <ul className="mt-1 list-disc pl-5">
                {view.warnings.slice(0, 5).map((w) => (
                  <li key={w} className="break-words">
                    {w}
                  </li>
                ))}
                {view.warnings.length > 5 && <li>and {view.warnings.length - 5} more, listed in the README</li>}
              </ul>
            </details>
          ) : undefined
        }
      >
        <Button variant="ghost" size="sm" disabled={view.saving} onClick={() => reset(key)}>
          Done
        </Button>
        {shownId !== null && (
          <Button variant="ghost" size="sm" onClick={() => void showSaved(shownId)}>
            Show file
          </Button>
        )}
        <Button variant="secondary" size="sm" disabled={view.saving} onClick={() => void saveAgain(key)}>
          <Download aria-hidden /> Download again
        </Button>
      </SettingsRow>
    );
  }

  const saved = view.saved;
  return (
    <SettingsRow
      title={title}
      description={
        view.kind === 'error' ? (
          <span role="alert" className="text-danger-fg">
            {view.message}
          </span>
        ) : saved ? (
          `Stopped ${formatDistanceToNowStrict(saved.startedAt, { addSuffix: true })}, after ${saved.tableIndex} of ${saved.tables} tables`
        ) : (
          description
        )
      }
    >
      {saved ? (
        <>
          <Button variant="ghost" size="sm" onClick={() => void discard(key)}>
            Discard
          </Button>
          <Button variant="ghost" size="sm" onClick={() => run(true)}>
            Start again
          </Button>
          <Button variant="secondary" size="sm" onClick={() => run(false)}>
            Resume
          </Button>
        </>
      ) : (
        <Button variant="secondary" size="sm" aria-label={action} onClick={() => run(true)}>
          <Download aria-hidden /> Export
        </Button>
      )}
    </SettingsRow>
  );
}
