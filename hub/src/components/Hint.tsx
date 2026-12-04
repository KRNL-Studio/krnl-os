import { cloneElement, isValidElement, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { KbdKeys } from '@/components/ui/kbd';
import { useCanHover } from '@/lib/hover';
import { shortcut as findShortcut, type ShortcutId } from '@/lib/shortcuts';

/**
 * A hint on hover or keyboard focus (docs/design/kernel-ui-spec.md 3.12): a label and, when the action has one,
 * its keys as Kbd on the right. Every icon-only button has one, and `title=` on an interactive element is not
 * used (`scripts/hint-codemod.mjs` turns one into the other). The one TooltipProvider sits at the root
 * (`boot.tsx`), so after one hint the next shows at once, on first run and sign-in pages too.
 *
 * Never on touch: a device that cannot hover gets no hint, so a tap never leaves one open over the thing it
 * pressed. An empty label (`title={busy ? 'Saving' : undefined}` after the codemod) shows nothing but keeps the
 * same tree, so the control is never remounted and keeps its focus.
 *
 * A disabled Button with a hint stays hoverable and focusable (`focusableWhenDisabled`), so the hint can say why it
 * is disabled; it still does nothing when pressed. A disabled native control gets no pointer events, so a hint on
 * one shows only while it is enabled. A label that is more than the control's name is also its accessible
 * description, as the title was.
 */
export type HintProps = {
  /** What the control does, in a few words. Empty shows no hint. */
  label: string | null | undefined;
  shortcut?: ShortcutId;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  /** Holds the hint open. Only the gallery and tests use it; a screen leaves it to hover and focus. */
  open?: boolean;
  /** The control the hint describes: one element that takes a ref and passes its props to the DOM. */
  children: ReactElement;
};

/** The keys of a shortcut from `lib/shortcuts.ts`, as caps: "⌘ K", or "G then I" for a sequence. */
export function ShortcutKeys({ id }: { id: ShortcutId }) {
  return <KbdKeys keys={findShortcut(id).keys} />;
}

export function Hint({ label, shortcut, side = 'bottom', align = 'center', open, children }: HintProps) {
  const hover = useCanHover();
  const shown = !!label && hover;
  const element = children as ReactElement<Record<string, unknown>>;
  const props = isValidElement(element) ? element.props : {};
  // Base UI's Button renders `disabled`, which takes pointer events away; this keeps them and blocks the press.
  const control =
    shown && element.type === Button && props.disabled
      ? cloneElement(element, { focusableWhenDisabled: true })
      : children;
  const description = label && label !== props['aria-label'] && label !== props.children ? label : undefined;
  return (
    <Tooltip disabled={!shown && !open} open={open}>
      <TooltipTrigger render={control} aria-description={description} />
      <TooltipContent
        side={side}
        align={align}
        data-hint=""
        // With keys the caps set the height: 2 px above and below a 20 px cap keeps the hint 24 px, as without.
        className="max-w-80 text-foreground has-data-[slot=kbd]:py-0.5 has-data-[slot=kbd]:pr-0.5"
      >
        <span className="min-w-0">{label}</span>
        {shortcut && <ShortcutKeys id={shortcut} />}
      </TooltipContent>
    </Tooltip>
  );
}
