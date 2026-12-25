/** How many changes an open canvas is sent again with each new one, at most. Past this it asks for newer ones only. */
export const OPS_WINDOW = 20;

/**
 * The time after which a canvas asks for changes, once an answer has brought it `count` of them: as it was, or the
 * last change seen when there are more than the window holds.
 *
 * Nothing is missed, because one core gives each change a later time than the last. A change synced from another core
 * could come with an earlier time than the window's start, so settle that here before boards sync between cores.
 */
export function nextWindow(count: number, after: number, lastSeen: number): number {
  return count > OPS_WINDOW ? lastSeen : after;
}
