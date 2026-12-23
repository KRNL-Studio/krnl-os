import { useLayoutEffect } from 'react';

/** Something in the text of an editor, such as a tick box. The editor draws a line again when an attribute in it changes, so a mark there
 *  took the box away between the press and the click, and the tick was lost. The blocks React draws in a page are not watched. */
const inText = (el: Element) => !!el.parentElement?.closest('.ProseMirror, [data-node-view-wrapper]')?.matches('.ProseMirror');

/** The focus ring is for the keyboard. What a pointer reached carries `data-pointed` and shows none, until a key is pressed on it. A
 *  sheet's first focus inherits the way it was opened, on Safari too. The mark is never on the page as a whole: there the first key after
 *  a click made the browser work out every style again. */
export function useInputModality() {
  useLayoutEffect(() => {
    // A deep link can open a sheet before the first touch.
    let pointed = matchMedia('(pointer: coarse)').matches;
    const mark = (el: Element | null) => {
      if (el && el !== document.body && !inText(el)) el.toggleAttribute('data-pointed', pointed);
    };
    const focus = (e: Event) => mark(e.target as Element);
    const pointer = (e: Event) => {
      pointed = true;
      mark(document.activeElement);
      // What opens a menu shows a ring while the menu has the focus, and Safari does not focus a button that is clicked.
      mark((e.target as Element).closest('[aria-haspopup]'));
    };
    const key = () => {
      pointed = false;
      mark(document.activeElement);
    };
    mark(document.activeElement);
    const heard = [['focusin', focus], ['pointerdown', pointer], ['keydown', key]] as const;
    for (const [type, then] of heard) document.addEventListener(type, then, true);
    return () => {
      for (const [type, then] of heard) document.removeEventListener(type, then, true);
    };
  }, []);
}
