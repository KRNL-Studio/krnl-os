import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { LoaderCircle, Upload } from 'lucide-react';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SettingsRow } from '@/pages/SettingsSection';
import { cn } from '@/lib/utils';
import { importWorkspaceExport, leftOutLabel, summary, welcomeHold, type ImportReport } from './importer';

/*
 * "Import a workspace export": choose the ZIP, wait while the core reads it, then see what came in, what stayed
 * out and why, and a way into the new workspace. In Settings > Export it is one settings row with a secondary
 * button (docs/design/kernel-ui-spec.md 7, Settings); on first run it is the frame's one action (Welcome).
 */

/** What an import is doing, and the hidden file field that starts one. `onWelcome` holds the first-run screen open. */
export function useWorkspaceImport(onWelcome: boolean) {
  const { getAccessToken } = useAuth();
  const field = useRef<HTMLInputElement>(null);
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

  const picker = (
    <Input
      ref={field}
      type="file"
      accept=".zip,application/zip"
      aria-label="Workspace export ZIP"
      className="hidden"
      tabIndex={-1}
      onChange={(e) => {
        const file = e.currentTarget.files?.[0];
        // Cleared, so choosing the same file again imports it again.
        e.currentTarget.value = '';
        if (file) void run(file);
      }}
    />
  );
  return { busy, error, report, picker, choose: () => field.current?.click() };
}

/** The button that opens the file picker. While an import runs, its icon is the one spinner a button may show. */
export function ChooseExport({
  busy,
  again,
  onChoose,
  variant = 'secondary',
  size = 'sm',
  className,
}: {
  busy: boolean;
  again: boolean;
  onChoose: () => void;
  variant?: 'primary' | 'secondary';
  size?: 'sm' | 'lg';
  className?: string;
}) {
  return (
    <Button variant={variant} size={size} disabled={busy} onClick={onChoose} className={className}>
      {busy ? <LoaderCircle className="animate-spin" aria-hidden /> : <Upload aria-hidden />}
      {busy ? 'Importing' : again ? 'Import another' : 'Choose export ZIP'}
    </Button>
  );
}

/** What came in, what stayed out and why, then a way into the new workspace. */
export function ImportReportView({ report, open }: { report: ImportReport; open: React.ReactNode }) {
  return (
    <div className="space-y-2 text-left" role="status">
      <p className="text-sm text-foreground">
        <span className="font-medium">{report.name}</span> is ready. {summary(report)}
      </p>
      {report.formerMembers > 0 && (
        <p className="text-xs text-muted-foreground">
          {report.formerMembers === 1 ? 'One person or agent' : `${report.formerMembers} people and agents`} came in as former members, so what they
          wrote keeps their name. Invite them again to let them back in.
        </p>
      )}
      {!!report.unlinked && (
        <p className="text-xs text-muted-foreground">
          {report.unlinked === 1 ? 'One link or mention' : `${report.unlinked.toLocaleString()} links and mentions`} in text point to something that did
          not come in, so they lead nowhere.
        </p>
      )}
      {report.leftOut.length > 0 && (
        <div className="text-xs text-muted-foreground">
          <p className="type-label">Left out</p>
          <ul className="mt-1 space-y-1">
            {report.leftOut.map((l) => (
              <li key={l.table}>
                <span className="text-foreground">{leftOutLabel(l.table)}</span> <span className="tabular-nums text-subtle-foreground">({l.rows.toLocaleString()})</span>:{' '}
                {l.why}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="pt-1">{open}</div>
    </div>
  );
}

const openLink = (report: ImportReport) => <Link to={`/w/${report.workspaceId}/inbox`} onClick={() => welcomeHold.set(false)} />;

/** Settings > Export: one row, the button on the right, the report under it once the import is done. */
export function ImportRow() {
  const { busy, error, report, picker, choose } = useWorkspaceImport(false);
  return (
    <SettingsRow
      title="Import a workspace export"
      wide
      help="Make a new workspace from a ZIP that Export workspace made, here or on another computer. You become its owner. Everyone else comes in as a former member, and keys, codes, connections and other secrets stay out."
      description={
        busy ? (
          <span aria-live="polite">Importing {busy}. This can take a minute</span>
        ) : error ? (
          <span role="alert" className="text-danger-fg">
            {error}
          </span>
        ) : (
          'A new workspace from an export ZIP. You become its owner'
        )
      }
      below={
        report ? (
          <ImportReportView
            report={report}
            open={
              <Button variant="secondary" size="sm" render={openLink(report)}>
                Open {report.name}
              </Button>
            }
          />
        ) : undefined
      }
    >
      {picker}
      <ChooseExport busy={!!busy} again={!!report} onChoose={choose} />
    </SettingsRow>
  );
}

/** First run: the import as the frame's one action, with the report and Open in place of the button once done. */
export function WelcomeImport({ className }: { className?: string }) {
  const { busy, error, report, picker, choose } = useWorkspaceImport(true);
  return (
    <div className={cn('grid gap-3', className)}>
      {picker}
      {report ? (
        <ImportReportView
          report={report}
          open={
            <Button size="lg" className="w-full" render={openLink(report)}>
              Open {report.name}
            </Button>
          }
        />
      ) : (
        <ChooseExport busy={!!busy} again={false} onChoose={choose} variant="primary" size="lg" className="w-full" />
      )}
      {busy && (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          Importing {busy}. This can take a minute
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      )}
    </div>
  );
}
