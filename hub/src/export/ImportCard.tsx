import { useState } from 'react';
import { Link } from 'react-router';
import { LoaderCircle, Upload } from 'lucide-react';
import { useAuth } from '@/auth';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { importWorkspaceExport, leftOutLabel, summary, welcomeHold, type ImportReport } from './importer';

/*
 * "Import a workspace export": choose the ZIP, wait while the core reads it, then see what came in, what stayed
 * out and why, and a way into the new workspace. Used on first run (Welcome) and in Settings.
 */

/** `onWelcome`: on the first-run screen, which stays open until the report has been read. */
export function ImportCard({ onWelcome = false }: { onWelcome?: boolean }) {
  const { getAccessToken } = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  const run = async (file: File) => {
    setBusy(file.name);
    setError(null);
    setReport(null);
    if (onWelcome) welcomeHold.set(true);
    try {
      setReport(await importWorkspaceExport(file, getAccessToken));
    } catch (e) {
      if (onWelcome) welcomeHold.set(false);
      setError(e instanceof Error ? e.message : 'The import failed.');
    } finally {
      setBusy(null);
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
          {report.formerMembers > 0 && (
            <p className="text-base text-muted-foreground">
              {report.formerMembers === 1 ? 'One person or agent' : `${report.formerMembers} people and agents`} came in
              as former members, so what they wrote keeps their name. Invite them again to let them back in.
            </p>
          )}
          {!!report.unlinked && (
            <p className="text-base text-muted-foreground">
              {report.unlinked === 1 ? 'One link or mention' : `${report.unlinked.toLocaleString()} links and mentions`}{' '}
              in text point to something that did not come in, so they lead nowhere.
            </p>
          )}
          {report.leftOut.length > 0 && (
            <div className="text-base text-muted-foreground">
              <p>Left out:</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {report.leftOut.map((l) => (
                  <li key={l.table}>
                    {leftOutLabel(l.table)} ({l.rows.toLocaleString()}): {l.why}
                  </li>
                ))}
              </ul>
            </div>
          )}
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
