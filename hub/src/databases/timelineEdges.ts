/** The part of the timeline in view, in the same pixels as a bar's left edge: past the property pane, to the right edge. */
export type TimelineView = { left: number; right: number };

/** Less than this much of a bar in view reads as a sliver, so the row shows a chip at the edge instead. */
export const EDGE_MIN = 48;

/**
 * Where a bar sits against the view: `before` or `after` when it is out of view, or shows less than `EDGE_MIN`
 * at an edge, and nothing when enough of it shows to read.
 */
export function barEdge(bar: { left: number; width: number }, view: TimelineView): 'before' | 'after' | undefined {
  if (bar.left + bar.width < view.left + EDGE_MIN) return 'before';
  if (bar.left > view.right - EDGE_MIN) return 'after';
  return undefined;
}

/** About the width of one character of a tick's label, a little over, so a label is never cut. */
const TICK_CHAR = 7;

/** The ticks whose whole label shows: none under the property pane and none cut at the right edge. */
export function ticksInView<T extends { left: number; label: string }>(ticks: T[], view: TimelineView): T[] {
  return ticks.filter((tick) => tick.left >= view.left && tick.left + tick.label.length * TICK_CHAR <= view.right);
}

/**
 * The control of a row's bar that the edge chip hands the focus to: the bar's move handle, or on a phone, where the
 * handle is not shown (databases.css), the button that opens the row. Focus on a hidden control falls to the page.
 */
export function shownBarControl(row: Element | null) {
  return [...(row?.querySelectorAll<HTMLElement>('.db-timeline-move, .db-timeline-phone') ?? [])].find(
    (control) => getComputedStyle(control).display !== 'none',
  );
}
