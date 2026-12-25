import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { clock } from '@/lib/dates';
import { isMac } from '@/lib/keys';
import { SettingsGroup, SettingsRow } from '@/pages/SettingsSection';
import { look, restart, useAppUpdate, type AppUpdate } from './appUpdate';

/* What Settings and the window of a look say of the desktop app's updates. */

/** How it stands, in words, and what can be done about it. A `why` or a look under way: nothing now. */
export function updateWords(u: AppUpdate, mac = isMac): { line: string; does: string; run: () => void; busy?: boolean; why?: string } {
  const check = { does: 'Check for updates', run: look };
  const again = { does: 'Try again', run: look };
  switch (u.is) {
    case 'off': {
      const why = 'This copy does not update itself: it is a test copy, or runs on a profile that is not your own.';
      return { ...check, line: why, why };
    }
    case 'looking':
      return { ...check, line: 'Looking for a new version…', busy: true };
    case 'upToDate':
      return { ...check, line: `Up to date.${u.answered ? ` Checked at ${clock(u.answered)}.` : ''}` };
    case 'unreachable':
      return { ...again, line: 'Could not reach the release channel. Check your connection and try again.' };
    case 'downloading':
      return { ...check, line: `Downloading ${u.version}${u.percent === null ? '…' : `, ${u.percent}%`}`, busy: true };
    case 'asking':
      return { ...check, line: `${u.version} is out. Answer the window that asks whether to install it.`, busy: true };
    case 'installing':
      return { ...check, line: `Installing ${u.version}…`, busy: true };
    case 'putOff':
      return { does: 'Install…', run: look, line: `${u.version} is out. You chose Later.` };
    case 'refused':
      return { ...again, line: `${u.version} was not installed, because it is not signed with KRNL's key. Nothing has changed.` };
    case 'notFetched':
      return { ...again, line: `${u.version} is out, but could not be downloaded. Check your connection and try again.` };
    case 'failed':
      return {
        ...again,
        line: `${u.version} is out, but could not be installed. ${mac ? "It can need an administrator's password, KRNL OS in your Applications folder" : "It can need your computer's password"} and room on the disk.`,
      };
    case 'ready':
      return { does: 'Update now', run: restart, line: `${u.version} is ready. KRNL OS restarts to use it.` };
  }
}

function UpdateButton({ update, variant }: { update: AppUpdate; variant: 'primary' | 'secondary' }) {
  const { does, run, busy, why } = updateWords(update);
  return (
    <Button variant={variant} why={why} disabled={busy} focusableWhenDisabled onClick={run}>
      {does}
    </Button>
  );
}

/** Settings, You: the version that runs, and how the app stands with updates. */
export function SettingsAppUpdate() {
  const update = useAppUpdate();
  if (!update) return null;
  return (
    <SettingsGroup title="This app">
      <SettingsRow title={`KRNL OS ${update.current}`.trim()} description={<span role="status">{updateWords(update).line}</span>}>
        <UpdateButton update={update} variant={update.is === 'ready' ? 'primary' : 'secondary'} />
      </SettingsRow>
    </SettingsGroup>
  );
}

/** What the window of a look says (appUpdate.tsx `UpdateWindow`). */
export function UpdateDialog({ update, open, onOpenChange }: { update: AppUpdate; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>KRNL OS {update.current}</DialogTitle>
          <DialogDescription role="status">{updateWords(update).line}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <UpdateButton update={update} variant="primary" />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
