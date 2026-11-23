import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { SyncControlError, type SyncReply, type SyncRequest } from './controls';

type ArchivePickerBridge = {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args: { options: { title: string; multiple: boolean; directory: boolean; canCreateDirectories: boolean } }) => Promise<unknown>;
  };
};

async function chooseArchive() {
  const bridge = (window as Window & ArchivePickerBridge).__TAURI_INTERNALS__;
  if (!('__KRNL_LOCAL__' in window) || !bridge) throw new Error('Archive picker unavailable');
  const result = await bridge.invoke('plugin:dialog|open', {
    options: {
      title: 'Choose the original workspace export',
      multiple: false,
      directory: false,
      canCreateDirectories: false,
    },
  });
  if (result === null) return null;
  if (typeof result !== 'string' || !result) throw new Error('Invalid archive picker response');
  return result;
}

type Props = {
  workspaceId: string;
  busy: boolean;
  run: (request: SyncRequest, apply: (reply: SyncReply) => void) => Promise<void>;
  onVerified: () => void;
  onCancel: () => void;
};

export function ImportRepairPicker({ workspaceId, busy, run, onVerified, onCancel }: Props) {
  const [choosing, setChoosing] = useState(false);
  const [pickerError, setPickerError] = useState(false);

  const verify = async () => {
    setPickerError(false);
    setChoosing(true);
    let archivePath: string | null;
    try {
      archivePath = await chooseArchive();
    } catch {
      setPickerError(true);
      return;
    } finally {
      setChoosing(false);
    }
    if (!archivePath) return;
    await run({ action: 'repair_import', workspaceId, archivePath }, ({ repair }) => {
      if (repair?.state !== 'verified' || repair.workspaceId !== workspaceId) throw new SyncControlError('unavailable');
      onVerified();
    });
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || choosing} onClick={() => void verify()}>Choose original export</Button>
        <Button variant="outline" disabled={busy || choosing} onClick={onCancel}>Cancel</Button>
      </div>
      {busy && <p role="status" className="text-muted-foreground">Verifying original export…</p>}
      {pickerError && <p role="alert" className="text-destructive">The file picker could not open. Reopen Settings in KRNL OS and try again.</p>}
    </div>
  );
}
