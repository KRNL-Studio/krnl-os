import { createContext, useCallback, useContext, useRef, type ComponentProps, type ReactNode, type Ref } from 'react';
import { useMergedRefs } from '@base-ui/utils/useMergedRefs';
import { useRender } from '@base-ui/react/use-render';

const Anchor = createContext<React.RefObject<Element | null> | null>(null);

/** The portal leaves the trigger's DOM subtree. Keep the trigger in React context. */
export function PopoverScope({ children }: { children: ReactNode }) {
  const anchorRef = useRef<Element | null>(null);
  return <Anchor.Provider value={anchorRef}>{children}</Anchor.Provider>;
}

export function usePopoverAnchor<T extends Element>(forwardedRef?: Ref<T>) {
  const anchorRef = useContext(Anchor);
  return useMergedRefs<Element>(anchorRef, forwardedRef);
}

/** Base UI renders this as the popup itself. Read the nearest surface when
 * it opens, before focus moves from the trigger into the portal. */
export function PopoverSurface({ ref, trigger, ...props }: ComponentProps<'div'> & { trigger?: Element | null }) {
  const anchorRef = useContext(Anchor);
  const origin = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const opener = trigger ?? anchorRef?.current ?? node.ownerDocument.activeElement;
      node.dataset.surface =
        opener?.closest('[data-surface]')?.getAttribute('data-surface') === 'frame' ? 'frame' : 'page';
    },
    [anchorRef, trigger],
  );
  return useRender({ ref: [origin, ref ?? null], props: { ...props, 'data-popover-surface': '' } });
}
