import { createContext, useContext, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { Ellipsis } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { ContextMenuPopup, MenuPopup, MenuSheet, SHEET_AFTER, menuSize, type MenuItemSpec } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { typingIn } from '@/lib/keys';

/**
 * One menu for many things: the cards of a grid, the messages of a chat. Each is marked with `data-menu="<its key>"`, and a right
 * click, a long press or its "⋯" (`MenuMore`) opens the same items, asked for with `itemsFor` only then. So a thousand things cost
 * one menu, and the menu can be as rich as it likes without slowing the list. (A `List` does the same for its rows.)
 */
type Area = { handle: MenuPrimitive.Handle<string>; itemsFor: (key: string) => MenuItemSpec[]; openSheet: (items: MenuItemSpec[]) => void };
const AreaContext = createContext<Area | null>(null);

const markOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('[data-menu]') : null);

export function MenuArea({ itemsFor, children, ref, ...props }: ComponentProps<'div'> & { itemsFor: (key: string) => MenuItemSpec[]; children: ReactNode }) {
  const [handle] = useState(() => MenuPrimitive.createHandle<string>());
  const mobile = useIsMobile();
  const pressed = useRef<HTMLElement | null>(null);
  const [context, setContext] = useState<{ open: boolean; items: MenuItemSpec[]; at: HTMLElement | null }>({ open: false, items: [], at: null });
  const [trigger, setTrigger] = useState<Element | null>(null);
  const [sheet, setSheet] = useState<{ open: boolean; items: MenuItemSpec[] }>({ open: false, items: [] });
  const asked = (el: HTMLElement | null) => (el ? itemsFor(el.dataset.menu ?? '') : []);
  const area = useMemo<Area>(() => ({ handle, itemsFor, openSheet: (items) => setSheet({ open: true, items }) }), [handle, itemsFor]);

  return (
    <AreaContext.Provider value={area}>
      <ContextMenuPrimitive.Root
        open={context.open}
        onOpenChange={(open) => {
          if (!open) return setContext((c) => ({ ...c, open: false }));
          const items = asked(pressed.current);
          if (!menuSize(items)) return;
          if (mobile && menuSize(items) > SHEET_AFTER) return area.openSheet(items);
          setContext({ open: true, items, at: pressed.current });
        }}
      >
        <ContextMenuPrimitive.Trigger
          {...props}
          render={<div />}
          ref={ref}
          onContextMenu={(e) => {
            pressed.current = markOf(e.target);
            if (pressed.current && !typingIn(e.target)) return;
            // No menu here: the browser keeps its own, for a field's spelling or a link.
            e.preventBaseUIHandler();
            e.stopPropagation();
          }}
          onTouchStart={(e) => {
            pressed.current = markOf(e.target);
          }}
        >
          {children}
        </ContextMenuPrimitive.Trigger>
        {context.items.length > 0 && <ContextMenuPopup trigger={context.at} items={context.items} />}
      </ContextMenuPrimitive.Root>
      <MenuPrimitive.Root
        handle={handle}
        onOpenChange={(open, details) => {
          if (open) setTrigger(details.trigger ?? null);
        }}
      >
        {({ payload }: { payload: string | undefined }) => (payload ? <MenuPopup trigger={trigger} items={itemsFor(payload)} /> : null)}
      </MenuPrimitive.Root>
      <MenuSheet items={sheet.items} open={sheet.open} onOpenChange={(open) => setSheet((s) => ({ ...s, open }))} />
    </AreaContext.Provider>
  );
}

/** The "⋯" of one thing in a `MenuArea`. */
export function MenuMore({ of, label, className }: { of: string; label: string; className?: string }) {
  const area = useContext(AreaContext);
  const mobile = useIsMobile();
  if (!area) throw new Error('MenuMore goes inside a MenuArea');
  const button = <Button variant="ghost" size="icon-xs" aria-label={label} className={className} />;
  if (mobile)
    return (
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={label}
        aria-haspopup="menu"
        className={className}
        onClick={() => area.openSheet(area.itemsFor(of))}
      >
        <Ellipsis aria-hidden />
      </Button>
    );
  return (
    <Hint label="More actions">
      <MenuPrimitive.Trigger handle={area.handle} payload={of} render={button}>
        <Ellipsis aria-hidden />
      </MenuPrimitive.Trigger>
    </Hint>
  );
}
