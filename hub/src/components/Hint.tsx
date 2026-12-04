import type { ReactElement } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { keyLabel, shortcut as findShortcut, type ShortcutId } from '@/lib/shortcuts';

/**
 * A hint on hover or keyboard focus (docs/design/kernel-ui-spec.md 3.12): a label and, when the action has one,
 * its keys as Kbd. Every icon-only button has one; `title=` on an interactive element is not used. One
 * TooltipProvider groups them, so after one hint the next shows at once.
 *
 * Contract from wave 2.0. Wave 2d owns the look and the touch rule (never on touch).
 */
export type HintProps = {
  label: string;
  shortcut?: ShortcutId;
  side?: 'top' | 'bottom' | 'left' | 'right';
  /** The control the hint describes: one element that takes a ref. */
  children: ReactElement;
};

export function ShortcutKeys({ id }: { id: ShortcutId }) {
  const { keys } = findShortcut(id);
  return (
    <KbdGroup>
      {keys.map((chord, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <span className="text-2xs text-subtle-foreground">then</span>}
          {chord.map((k) => (
            <Kbd key={k}>{keyLabel(k)}</Kbd>
          ))}
        </span>
      ))}
    </KbdGroup>
  );
}

export function Hint({ label, shortcut, side = 'bottom', children }: HintProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side={side}>
        <span>{label}</span>
        {shortcut && <ShortcutKeys id={shortcut} />}
      </TooltipContent>
    </Tooltip>
  );
}
