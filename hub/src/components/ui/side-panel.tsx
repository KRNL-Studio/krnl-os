import type { CSSProperties, ReactNode } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { useIsMobile } from '@/hooks/use-mobile';
import { useSwipeClose } from '@/hooks/use-swipe-close';
import { insideOverlay, modalOpen, typingIn } from '@/lib/keys';
import { Button } from './button';
import './side-panel.css';

/** The key belongs to a field, a menu or a window that is not this panel. */
const elsewhere = (target: EventTarget | null) =>
  modalOpen() || (!(target instanceof Element && target.closest('[data-slot="side-panel"]')) && (typingIn(target) || insideOverlay(target)));

/**
 * A panel beside the page, which stays in use: nothing is dimmed, a click outside does not close it and the page keeps its keys.
 * On a phone it rises from the bottom. Escape closes it.
 */
export function SidePanel({
  open,
  onOpenChange,
  title,
  style,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const swipe = useSwipeClose(useIsMobile() ? 'bottom' : 'right');
  return (
    <DialogPrimitive.Root
      open={open}
      modal={false}
      disablePointerDismissal
      onOpenChange={(next, details) => {
        if (details.reason === 'escape-key' && elsewhere(details.event.target)) details.cancel();
        else onOpenChange(next);
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Popup data-slot="side-panel" data-modeless data-surface="page" className="side-panel" style={style} {...swipe}>
          <header>
            <DialogPrimitive.Title>{title}</DialogPrimitive.Title>
            <DialogPrimitive.Close render={<Button variant="ghost" size="icon" aria-label="Close" data-sheet-dismiss />}>
              <X aria-hidden />
            </DialogPrimitive.Close>
          </header>
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
