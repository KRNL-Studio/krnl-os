import { useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';

export type BackupDevice = {
  deviceId: string;
  name: string;
  state: 'local' | 'approved' | 'waiting' | 'retired';
};

const labels = {
  local: 'This device',
  approved: 'Approved',
  waiting: 'Waiting',
  retired: 'Retired',
} satisfies Record<BackupDevice['state'], string>;

export function BackupDevices({ devices, busy, onRemove }: {
  devices: BackupDevice[];
  busy: boolean;
  onRemove: (deviceId: string) => Promise<void>;
}) {
  const [removing, setRemoving] = useState<BackupDevice>();
  return (
    <section aria-label="Devices for backup" className="space-y-2">
      <h3 className="font-medium">Devices for backup</h3>
      <ul className="divide-y rounded-md border">
        {devices.map((device) => (
          <li key={device.deviceId} className="flex flex-wrap items-center justify-between gap-2 p-3">
            <div className="min-w-0">
              <p className="break-words">{device.name}</p>
              <p className="text-muted-foreground">{labels[device.state]}</p>
            </div>
            {(device.state === 'approved' || device.state === 'waiting') && (
              <Button
                type="button"
                variant="outline"
                aria-label={`Remove this device: ${device.name}`}
                disabled={busy}
                onClick={() => setRemoving(device)}
              >
                Remove this device
              </Button>
            )}
          </li>
        ))}
      </ul>
      {removing && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setRemoving(undefined); }}
          title={`Remove ${removing.name}?`}
          description="This device will stop syncing and lose access to new work. Work on it that never reached another device will be lost."
          confirmLabel="Remove this device"
          destructive
          onConfirm={() => onRemove(removing.deviceId)}
        />
      )}
    </section>
  );
}
