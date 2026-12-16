import { useState } from 'react';
import { Link } from 'react-router';
import { LoaderCircle, Upload } from 'lucide-react';
import { useAuth } from '@/auth';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useLocality } from '@/shell/locality';
import { importWorkspaceExport, leftOutLabel, summary, welcomeHold, type ImportReport } from './importer';

/*
 * "Import a workspace export": choose the ZIP, wait while the core reads it, then see what came in, what stayed
 * out and why, and a way into the new workspace. Used on first run (Welcome) and in Settings.
 */

/**
 * `onWelcome`: on the first-run screen, which stays open until the report has been read. There the report is the
 * screen's own (Welcome shows it in place of "Name your workspace"), so it goes to `onImported` rather than here.
 * `onBusyChange` says when an import starts and ends, so a dialog round the card can stay open while it runs.
 */
export function ImportCard({
  onWelcome = false,
  onImported,
  onBusyChange,
}: {
  onWelcome?: boolean;
  onImported?: (report: ImportReport) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { getAccessToken } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  const run = async (file: File) => {
    setBusy(file.name);
    onBusyChange?.(true);
    setError(null);
    setReport(null);
    if (onWelcome) welcomeHold.set(true);
    try {
      const made = await importWorkspaceExport(file, getAccessToken);
      if (onImported) onImported(made);
      else setReport(made);
    } catch (e) {
      if (onWelcome) welcomeHold.set(false);
      setError(e instanceof Error ? e.message : 'The import failed.');
    } finally {
      setBusy(null);
      onBusyChange?.(false);
    }
  };

  return (
    <div className="max-w-xl space-y-3 text-left">
      {busy ? (
        <p className="flex items-center gap-2 text-base text-muted-foreground" role="status">
          <LoaderCircle className="size-4 animate-spin" aria-hidden /> Importing {busy}. This can take a minute.
        </p>
      ) : (
        <label className={cn(buttonVariants({ variant: 'secondary' }), 'h-9 cursor-pointer')}>
          <Upload className="size-4" aria-hidden />
          {report ? 'Import another export' : 'Choose export ZIP'}
          <Input
            type="file"
            accept=".zip,application/zip"
            aria-label="Workspace export ZIP"
            className="sr-only"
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
            render={<Link to={`/w/${report.workspaceId}/inbox`} onClick={() => welcomeHold.set(false)} />}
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
