import { useId } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

import type { BackupDevice } from './BackupDevices';

export type ApprovalDraft = { request: string; waitingDevices: string[]; devices?: BackupDevice[] };

function CopyApproval({ text, label, onError }: { text: string; label: string; onError: (message: string) => void }) {
  return (
    <Button type="button" variant="outline" onClick={() => {
      void navigator.clipboard.writeText(text).catch(() => onError('Could not copy. Select the text and copy it manually.'));
    }}>{label}</Button>
  );
}

export function CollectBackupApprovals({ draft, approvals, onChange, onError }: {
  draft: ApprovalDraft;
  approvals: string;
  onChange: (text: string) => void;
  onError: (message: string) => void;
}) {
  const approvalsId = useId();
  return (
    <div className="space-y-3">
      {!draft.devices && (
        <>
          <p>Waiting for approval from these devices</p>
          <ul className="list-disc break-words pl-5">
            {draft.waitingDevices.map((name, index) => <li key={index}>{name}</li>)}
          </ul>
        </>
      )}
      <p>Open Settings → Backup on each device and paste this request into Approve backup on this device. Copy each reply back here.</p>
      <Textarea aria-label="Backup approval request to share" value={draft.request} readOnly rows={3} />
      <CopyApproval text={draft.request} label="Copy approval request" onError={onError} />
      <Label htmlFor={approvalsId}>Signed approvals, one per line</Label>
      <Textarea id={approvalsId} value={approvals} onChange={(event) => onChange(event.target.value)}
        rows={4} maxLength={1_048_576} autoComplete="off" spellCheck={false} />
      <p>Backup stays off until every enrolled device has approved. If a device is lost for good, use Remove this device in Backup before starting a new request.</p>
    </div>
  );
}

export function BackupApprovalReply({ approval, onError }: { approval: string; onError: (message: string) => void }) {
  return (
    <div className="space-y-3">
      <p>Copy this signed approval to the device turning on backup.</p>
      <Textarea aria-label="Signed backup approval" readOnly value={approval} rows={3} />
      <CopyApproval text={approval} label="Copy signed approval" onError={onError} />
    </div>
  );
}
