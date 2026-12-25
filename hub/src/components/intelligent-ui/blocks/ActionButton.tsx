import { useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { errorText } from '@/lib/errors';
import { describeAction } from '../actionText';
import { filled } from '../adds';
import { useFirstPlace, useIntelligentUi } from '../context';
import { openUrl } from '../openUrl';
import type { ActionButtonBlock, UiAction } from '../schema';
import { ActionSummaryText } from './ActionSummaryText';
import { buttonVariant } from './buttonVariant';

/**
 * A button that adds a row, changes a row or opens a link. One that writes values asks first, saying what it will
 * change (with `confirmMessage` as its note, when there is one). One that adds an empty row has nothing to say: it
 * adds it, and the host opens it to fill in, as New does in a database. A link asks only when given `confirmMessage`.
 * While its table is empty it stands where the rows will be, and `first` is that one.
 */
export function ActionButton({ block, first }: { block: ActionButtonBlock; first?: boolean }) {
  const env = useIntelligentUi();
  const place = useFirstPlace(block.action.type === 'db_row_create' ? block.action.databaseId : undefined);
  const [asking, setAsking] = useState(false);
  const [running, setRunning] = useState(false);
  const run = async (action: UiAction) => {
    if (env.onExecuteAction) await env.onExecuteAction(action, { source: 'block', blockId: block.id });
    else if (action.type === 'open_url') openUrl(action.url);
  };
  const canRun = !!env.onExecuteAction || block.action.type === 'open_url';
  const action: UiAction = 'values' in block.action && block.action.values ? { ...block.action, values: filled(block.action.values, env.resolve.today) } : block.action;
  const fillsIn = action.type === 'db_row_create' && !!env.onOpenRow && !Object.keys(action.values ?? {}).length;
  const asks = !!block.confirmMessage || (action.type !== 'open_url' && !fillsIn);
  const onClick = async () => {
    if (asks) return setAsking(true);
    setRunning(true);
    try {
      await run(action);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setRunning(false);
    }
  };
  if (!first && place?.button?.id === block.id) return null;
  const summary = describeAction(action, env.data, env.resolve);
  return (
    <div data-ui-block="action_button" data-block-id={block.id} className="flex items-center">
      <Hint label={canRun ? null : 'Actions are not connected here'}>
        <Button
          requiresServer={action.type !== 'open_url'}
          variant={buttonVariant(block.variant)}
          disabled={!canRun || running}
          aria-haspopup={asks ? 'dialog' : undefined}
          onClick={() => void onClick()}
        >
          {block.label}
        </Button>
      </Hint>
      {asks && (
        <ConfirmDialog
          requiresServer={action.type !== 'open_url'}
          open={asking}
          onOpenChange={setAsking}
          title={summary.title}
          description={<ActionSummaryText summary={summary} note={block.confirmMessage} />}
          confirmLabel={block.label}
          destructive={block.variant === 'destructive'}
          onConfirm={() => run(action)}
        />
      )}
    </div>
  );
}
