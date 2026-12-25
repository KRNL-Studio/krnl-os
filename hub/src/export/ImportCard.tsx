import { WorkingIcon } from '@/components/WorkingIcon';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Upload } from 'lucide-react';
import { useAuth } from '@/auth';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useLocality } from '@/shell/locality';
import { importWorkspaceExport, leftOutLabel, summary, type ImportReport } from './importer';
import { welcomeHold } from './welcomeHold';

/*
 * "Import a workspace export": choose the ZIP, wait while the core reads it, then see what came in, what stayed
 * out and why, and a way into the new workspace. Used on first run (Welcome) and in Settings.
 */

/** How long an import runs before the card offers to stop waiting for it. */
const STOP_WAITING_AFTER_MS = 30_000;

/**
 * `onWelcome`: on the first-run screen, which stays open until the report has been read. There the report is the
 * screen's own (Welcome shows it in place of "Name your workspace"), so it goes to `onImported` with the hold's
 * ticket rather than here. `onBusyChange` says when an import starts and ends, so a dialog round the card can stay
 * open while it runs. After STOP_WAITING_AFTER_MS the card offers "Stop waiting": the core cannot be stopped, so it
 * only stops this card waiting for the answer, lets go of the welcome screen, and calls `onStopWaiting`.
 */
export function ImportCard({
  onWelcome = false,
  onImported,
  onBusyChange,
  onStopWaiting,
}: {
  onWelcome?: boolean;
  onImported?: (report: ImportReport, ticket: number) => void;
  onBusyChange?: (busy: boolean) => void;
  onStopWaiting?: () => void;
}) {
  const { getAccessToken } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);
  /** Percent of the ZIP sent, while it goes up; null once it has, or where the request cannot say. */
  const [sent, setSent] = useState<number | null>(null);
  const [slow, setSlow] = useState(false);
  // The import this card waits for. Stop waiting moves it on, so a late answer to the one given up on is dropped.
  const waiting = useRef(0);
  const ticket = useRef(0);

  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setSlow(true), STOP_WAITING_AFTER_MS);
    return () => clearTimeout(timer);
  }, [busy]);

  // Leaving Welcome gives up only this pending request. A landed report belongs to Welcome.
  useEffect(() => () => {
    waiting.current++;
    if (ticket.current) welcomeHold.releasePending(ticket.current);
  }, []);

  const run = async (file: File) => {
    const mine = ++waiting.current;
    setBusy(file.name);
    setSlow(false);
    setSent(null);
    onBusyChange?.(true);
    setError(null);
    setReport(null);
    const held = onWelcome ? welcomeHold.start() : 0;
    ticket.current = held;
    const onSent = (done: number, total: number) => {
      if (waiting.current === mine) setSent(done < total ? Math.floor((done / total) * 100) : null);
    };
    try {
      const made = await importWorkspaceExport(file, getAccessToken, onSent);
      if (waiting.current !== mine) return;
      if (onImported) onImported(made, held);
      else setReport(made);
    } catch (e) {
      if (onWelcome) welcomeHold.release(held);
      if (waiting.current !== mine) return;
      setError(e instanceof Error ? e.message : 'The import failed.');
    } finally {
      if (waiting.current === mine) {
        setBusy(null);
        setSent(null);
        onBusyChange?.(false);
      }
    }
  };

  const stopWaiting = () => {
    waiting.current++;
    if (onWelcome) welcomeHold.release(ticket.current);
    setBusy(null);
    setSent(null);
    setSlow(false);
    onBusyChange?.(false);
    onStopWaiting?.();
  };

  return (
    <div className="max-w-xl space-y-3 text-left">
      {busy ? (
        <>
          <p className="flex items-center gap-2 text-base text-muted-foreground" role="status">
            <WorkingIcon className="size-4" />
            {sent !== null ? `Sending ${busy}: ${sent}%` : `Importing ${busy}. This can take a minute.`}
          </p>
          {slow && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="text-xs text-subtle-foreground">
                The server may finish the import even if you stop waiting. Check your workspaces before trying again.
              </p>
              <Button type="button" size="sm" variant="ghost" onClick={stopWaiting}>
                Stop waiting
              </Button>
            </div>
          )}
        </>
      ) : (
        <label data-slot="file-picker" className={cn(buttonVariants({ variant: 'secondary' }), 'relative h-9 cursor-pointer')}>
          <Upload className="size-4" aria-hidden />
          {report ? 'Import another export' : 'Choose export ZIP'}
          <Input
            type="file"
            accept=".zip,application/zip"
            aria-label="Workspace export ZIP"
            className="sr-only top-0 left-0 size-px p-0"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              // Cleared, so choosing the same file again imports it again.
              e.currentTarget.value = '';
              if (file) void run(file);
            }}
          />
        </label>
      )}
      {error && (
        <p role="alert" className="text-base text-destructive">
          {error}
        </p>
      )}
      {report && (
        <div className="space-y-2" role="status">
          <p className="text-base">
            <span className="font-medium">{report.name}</span> is ready. {summary(report)}
          </p>
          <ReportNotes report={report} />
          <Button
            className="h-9"
            render={<Link to={`/w/${report.workspaceId}/today`} onClick={() => welcomeHold.release()} />}
          >
            Open {report.name}
          </Button>
        </div>
      )}
    </div>
  );
}

/** What a report says beyond its summary: people who came in as former members, links that lead nowhere now, and
 *  what stayed out and why. A local workspace has one person, so it names no members and asks no one to invite. */
export function ReportNotes({ report }: { report: ImportReport }) {
  const local = useLocality() === 'local';
  const people = report.formerMembers === 1 ? 'One person or agent' : `${report.formerMembers} people and agents`;
  // The core's reasons for invite codes and permissions talk of inviting people, which a local workspace never does.
  const shownLeftOut = local
    ? report.leftOut
        .filter((l) => l.table !== 'roomCodes')
        .map((l) => (l.table === 'grants' ? { ...l, why: 'What others were allowed to do stays behind.' } : l))
    : report.leftOut;
  return (
    <>
      {report.formerMembers > 0 && (
        <p className="text-base text-muted-foreground">
          {local
            ? `${people} wrote in it. Their names stay on what they wrote.`
            : `${people} came in as former members, so what they wrote keeps their name. Invite them again to let them back in.`}
        </p>
      )}
      {!!report.unlinked && (
        <p className="text-base text-muted-foreground">
          {report.unlinked === 1 ? 'One link or mention' : `${report.unlinked.toLocaleString()} links and mentions`}{' '}
          in text point to something that did not come in, so they lead nowhere.
        </p>
      )}
      {shownLeftOut.length > 0 && (
        <div className="text-base text-muted-foreground">
          <p>Left out:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {shownLeftOut.map((l) => (
              <li key={l.table}>
                {leftOutLabel(l.table)} ({l.rows.toLocaleString()}): {l.why}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
