import { WorkingIcon } from '@/components/WorkingIcon';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { nativeBridge } from '@/homes/native';
import { size } from '@/lib/size';
import { stamp } from '@/lib/dates';
import { SettingsGroup, SettingsRow } from './SettingsSection';

type Failure = 'space' | 'other';
type Status = { latest: number | null; verified: number | null; count: number; bytes: number; failure: Failure | null };

function failure(reason: unknown): Failure {
  return reason === 'space' ? 'space' : 'other';
}

function summary(status: Status | null) {
  if (!status) return 'Checking backups…';
  if (status.latest === null) return 'No backups yet';
  const when = stamp(status.latest);
  const check = status.latest === status.verified ? 'Verified' : 'Failed its check';
  const copies = status.count === 1 ? '1 copy' : `${status.count} copies`;
  return `Last backup ${when} · ${check} · ${copies} (${size(status.bytes)})`;
}

export function SettingsLocalBackup() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<Failure | null>(null);
  useEffect(() => {
    let gone = false;
    void nativeBridge()
      ?.invoke<Status>('local_backup', { take: false })
      .then((s) => {
        if (!gone) setStatus(s);
      })
      .catch((reason: unknown) => {
        if (!gone) setError(failure(reason));
      })
      .finally(() => {
        if (!gone) setBusy(false);
      });
    return () => {
      gone = true;
    };
  }, []);

  async function backUp() {
    const bridge = nativeBridge();
    if (!bridge) return;
    setBusy(true);
    try {
      setStatus(await bridge.invoke<Status>('local_backup', { take: true }));
      setError(null);
    } catch (reason) {
      setError(failure(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!nativeBridge()) return null;
  const problem = error ?? status?.failure;
  return (
    <SettingsGroup title="Local backups">
      <SettingsRow
        wide
        title={
          <span role="status" className="block text-balance">
            {error && !status ? 'Backup status unavailable' : summary(status)}
          </span>
        }
        description="Daily copies stay on this disk. Keep a .krnl export elsewhere in case it fails."
        below={
          problem && (
            <p role="alert" className="text-xs text-danger-fg">
              {problem === 'space'
                ? 'Not enough disk space for a backup. Free up space and try again.'
                : 'Could not complete the backup check or copy. Check free space and folder permissions, then try again.'}
            </p>
          )
        }
      >
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void backUp()}>
          {busy && <WorkingIcon label="Working" className="size-3.5" />}
          Back up now
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
