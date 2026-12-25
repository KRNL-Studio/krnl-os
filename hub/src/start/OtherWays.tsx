import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ImportCard, ReportNotes } from '@/export/ImportCard';
import { summary, useCanImport, type ImportReport } from '@/export/importer';
import { welcomeHold } from '@/export/welcomeHold';
import { AddHomeDialog } from '@/homes/AddHomeDialog';
import { homesEnabled, type HomeEnv } from '@/homes/connection';
import { switchHome, useHomesContext } from '@/homes/context';
import type { HomeRegistry } from '@/homes/registry';
import { FrontNote } from '@/shell/Front';
import { useLocality } from '@/shell/locality';

/* Other ways to a workspace than making a new one: an invite code, a server, or an export. Each shows only where it works. */

/** A local workspace has one person, so there are no codes for it. */
export function CodeLink() {
  return useLocality() === 'local' ? null : <Link to="/join">Have an invite code?</Link>;
}

/** In the desktop app on this computer: a workspace that is already on a server, or on KRNL Cloud, opens as a home of its own. */
export function ServerLink() {
  const homes = useHomesContext();
  if (!homes || !homesEnabled() || homes.home.hostType !== 'local') return null;
  return <Server registry={homes.registry} env={homes.env} />;
}

function Server({ registry, env }: { registry: HomeRegistry; env: HomeEnv }) {
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Button variant="link" data-testid="welcome-homes" onClick={() => setAdding(true)}>
        Connect to a server
      </Button>
      <AddHomeDialog
        open={adding}
        onOpenChange={setAdding}
        registry={registry}
        env={env}
        onAdded={(home) => switchHome(registry, home.id)}
      />
    </>
  );
}

/** Opens the import in a dialog, which stays open while it runs. A long one offers to stop waiting, and that closes it. */
export function ImportLink() {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  if (!useCanImport()) return null;
  return (
    <>
      <Button variant="link" onClick={() => setOpen(true)}>
        Import a workspace export
      </Button>
      <Dialog open={open} onOpenChange={(next) => (next || !running) && setOpen(next)}>
        <DialogContent size="lg" showCloseButton={!running}>
          <DialogHeader>
            <DialogTitle>Import a workspace export</DialogTitle>
            <DialogDescription>Choose the ZIP that Export workspace made in Settings.</DialogDescription>
          </DialogHeader>
          <ImportCard
            onWelcome
            onBusyChange={setRunning}
            onStopWaiting={() => setOpen(false)}
            onImported={(report, ticket) => {
              setOpen(false);
              welcomeHold.land(ticket, report);
            }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

/** What came in with an import, and the way into it. It takes the question's place, as the workspace it asks for is there. */
export function Imported({ report }: { report: ImportReport }) {
  // The dialog has closed and its link is gone, so focus would fall to the page.
  const open = useRef<HTMLAnchorElement>(null);
  useEffect(() => open.current?.focus(), []);
  return (
    <FrontNote
      kind="form"
      title={`${report.name} is ready`}
      action={
        <Button
          render={<Link ref={open} to={`/w/${report.workspaceId}/today`} onClick={() => welcomeHold.release()} />}
        >
          Open {report.name}
        </Button>
      }
      more={<ReportNotes report={report} />}
    >
      {summary(report)}
    </FrontNote>
  );
}
