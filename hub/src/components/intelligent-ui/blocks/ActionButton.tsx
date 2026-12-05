import { useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { errorText } from '@/lib/errors';
import { describeAction } from '../actionText';
import { useIntelligentUi } from '../context';
import type { ActionButtonBlock, UiAction } from '../schema';
import { ActionSummaryText } from './ActionSummaryText';
import { buttonVariant } from './buttonVariant';

/** Opens an in-app path in place and anything else in a new tab, without handing it this window. */
function openUrl(url: string) {
  if (url.startsWith('/')) window.location.assign(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * A button that adds a row, changes a row or opens a link. One that writes always asks first, saying what it will
 * change (with `confirmMessage` as its note, when there is one); a link asks only when given `confirmMessage`.
 */
export function ActionButton({ block }: { block: ActionButtonBlock }) {
  const env = useIntelligentUi();
  const [asking, setAsking] = useState(false);
  const [running, setRunning] = useState(false);
  const run = async (action: UiAction) => {
    if (env.onExecuteAction) await env.onExecuteAction(action, { source: 'block', blockId: block.id });
    else if (action.type === 'open_url') openUrl(action.url);
  };
  const canRun = !!env.onExecuteAction || block.action.type === 'open_url';
  const asks = !!block.confirmMessage || block.action.type !== 'open_url';
  const onClick = async () => {
    if (asks) return setAsking(true);
    setRunning(true);
    try {
      await run(block.action);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setRunning(false);
    }
  };
  const summary = describeAction(block.action, env.data, env.resolve);
  return (
    <div data-ui-block="action_button" data-block-id={block.id} className="flex items-center">
      <Hint label={canRun ? null : 'Actions are not connected here'}>
        <Button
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
          open={asking}
          onOpenChange={setAsking}
          title={summary.title}
          description={<ActionSummaryText summary={summary} note={block.confirmMessage} />}
          confirmLabel={block.label}
          destructive={block.variant === 'destructive'}
          onConfirm={() => run(block.action)}
        />
      )}
    </div>
  );
}

