import { activeHomeId } from '@/homes/active';
import type { ImportReport } from './importer';

/* The app asks at every start whether an import holds the welcome screen. This is apart from importer.ts, so a start does not bring the
   import itself. */

/** The welcome screen held by an import: the home it was started in (the hold means nothing in another), which
 *  import holds it, and that import's report once it lands. */
let held: { home: string; ticket: number; report: ImportReport | null } | null = null;
let tickets = 0;
const holders = new Set<() => void>();
const tell = () => holders.forEach((l) => l());
/** Held in the open home: a home switched to while another home's import runs is not held by it. */
const heldHere = () => (held && held.home === activeHomeId() ? held : null);
/** Keeps the welcome screen open while an import started there runs and its report is read. */
export const welcomeHold = {
  get: () => !!heldHere(),
  /** Holds the screen in the open home for a new import; the ticket names that import to `land` and `release`. */
  start: (): number => {
    held = { home: activeHomeId(), ticket: ++tickets, report: null };
    tell();
    return held.ticket;
  },
  releasePending: (ticket: number) => {
    if (held?.ticket === ticket && !held.report) welcomeHold.release(ticket);
  },
  /** Letting go of the screen forgets what landed too. With a ticket, only that import's hold is let go: an import
   *  given up on (Stop waiting) that fails later does not let go of a newer one. */
  release: (ticket?: number) => {
    if (!held || (ticket !== undefined && held.ticket !== ticket)) return;
    held = null;
    tell();
  },
  /** The report of the import that landed while held: kept here, not in the screen, so a screen that mounts again
   *  (Home shows its skeleton for a moment while the new workspace loads) still shows it instead of the question. */
  report: () => heldHere()?.report ?? null,
  /** An import's report, kept only while that import still holds the screen: one given up on has let go of it. */
  land: (ticket: number, report: ImportReport) => {
    if (held?.ticket !== ticket) return;
    held = { ...held, report };
    tell();
  },
  subscribe: (listener: () => void) => {
    holders.add(listener);
    return () => void holders.delete(listener);
  },
};
