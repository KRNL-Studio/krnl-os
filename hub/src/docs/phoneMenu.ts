import type { MouseEvent } from 'react';

/**
 * How the editor's suggestion menus (/, @ and [[) sit at phone width. BlockNote gives each menu
 * `style: { zIndex: 80 }` and an `onMouseDownCapture` that keeps the editor focused when the
 * menu's scrollbar is pressed, but any `elementProps` passed in replace both. Without them a menu
 * sat at z-index 0, under a wide table's scroll cue, so both are given back here. The menu scrolls inside
 * itself: were this box around it to scroll too, it would cut off the menu's outline.
 */
export const MENU_Z_INDEX = 80;

export const phoneMenuOptions = {
  elementProps: {
    onMouseDownCapture: (event: MouseEvent) => event.preventDefault(),
    style: {
      zIndex: MENU_Z_INDEX,
      maxWidth: 'calc(100vw - 48px)',
      maxHeight: 'calc(var(--visual-h, 100dvh) * 0.45)',
    },
  },
};
