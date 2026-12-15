/** True when a box's content is wider than the box, so the reader has to scroll it sideways. A 1 px difference is
 *  sub-pixel rounding on a box that fits. */
export const overflows = (el: { scrollWidth: number; clientWidth: number }) => el.scrollWidth - el.clientWidth > 1;
