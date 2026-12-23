import { createExtension } from '@blocknote/core';
import { Plugin } from '@tiptap/pm/state';

/**
 * Where the text of the open slash or mention menu starts, kept right while someone else writes in the page.
 *
 * BlockNote moves that place only after a change has been applied, and decides whether the menu stays open while it is
 * being applied. So any edit further up the page closed the menu under the person using it. It asks an extension with
 * this name first, which it has for its own shared pages (`trackPosition` in @blocknote/core). One menu is open at a
 * time, so only the newest place is kept.
 */
export const MenuPlace = createExtension(() => {
  let place = { at: 0, side: -1 };
  return {
    key: 'yPositionMapping',
    runsBefore: ['suggestionMenu'],
    prosemirrorPlugins: [
      new Plugin({
        state: {
          init: () => null,
          apply(tr) {
            if (tr.docChanged) place.at = tr.mapping.map(place.at, place.side);
            return null;
          },
        },
      }),
    ],
    mapPosition(at: number, side: 'left' | 'right' = 'left') {
      const mine = (place = { at, side: side === 'left' ? -1 : 1 });
      return () => mine.at;
    },
  } as const;
});
