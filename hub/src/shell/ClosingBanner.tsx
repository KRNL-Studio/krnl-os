import { useState } from 'react';
import { useMutation } from 'convex/react';
import { TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/errors';
import { deletionDay } from '../../shared/deletion';
import { useWorkspace } from './workspace';
import { useDeletionGrace } from '../lib/useDeletionGrace';

/** A workspace waiting to be deleted says so on every page, and an owner can cancel from here (KOB-17). */
export function ClosingBanner() {
  const w = useWorkspace();
  const at = w.workspace.deletion?.at;
  const canCancel = useDeletionGrace(at);
  if (!at) return null;
  const owner = w.me.kind === 'human' && w.me.role === 'owner';
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-warning-bg px-4 py-2 text-base text-warning-fg"
    >
      <TriangleAlert className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        Read-only: {w.workspace.name} will be deleted on {deletionDay(at)}.{canCancel && !owner ? ' An owner can cancel.' : ''}
      </p>
      {canCancel && owner && <CancelWorkspaceDeletion size="sm" />}
    </div>
  );
}

export function CancelWorkspaceDeletion({ size }: { size?: 'sm' }) {
  const w = useWorkspace();
  const cancel = useMutation(api.workspaceDeletion.cancel);
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="secondary"
      size={size}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await cancel({ workspaceId: w.workspace._id });
          toast.success(`${w.workspace.name} will not be deleted`);
        } catch (e) {
          toast.error(errorText(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      Cancel deletion
    </Button>
  );
}
