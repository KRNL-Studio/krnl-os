import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import type { RecoveryPreview } from './controls';

export function RecoveryConfirmation({ preview, confirmationId, confirmed, onConfirm }: {
  preview: RecoveryPreview;
  confirmationId: string;
  confirmed: boolean;
  onConfirm: (confirmed: boolean) => void;
}) {
  const captured = new Date(preview.checkpointAt);
  return (
    <div className="space-y-3">
      <p>Checkpoint saved <time dateTime={captured.toISOString()}>{captured.toLocaleString()}</time>.</p>
      {preview.canDeclareLoss ? (
        <>
          <p>Work recorded only on the lost devices after this checkpoint will be gone. Restoring replaces their access to this workspace.</p>
          <div className="flex items-start gap-3">
            <Checkbox id={confirmationId} checked={confirmed} onCheckedChange={onConfirm} />
            <Label htmlFor={confirmationId}>I have lost every earlier device and want to use this checkpoint.</Label>
          </div>
        </>
      ) : (
        <p>The workspace’s signed settings changed after this checkpoint. This copy cannot open for writing.</p>
      )}
    </div>
  );
}
