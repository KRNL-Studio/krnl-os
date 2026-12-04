// The issues list's filters as the header's Filter control sees them (docs/design/kernel-ui-spec.md 3.5 and 3.6): one
// FilterChip per filter, read from and written back to the view in the address. Pure, so the round trip is tested.
import type { ActiveFilter, FilterOp } from '@/lib/filters';
import { opFor } from '@/lib/filters';
import {
  EMPTY_VIEW,
  ISSUE_STATUSES,
  PRIORITY_LEVELS,
  WHO,
  type IssueStatus,
  type IssueView,
  type Who,
} from '../../shared/issueView';

/** The Filter fields, in the order the popover lists them. `title` is the text filter typing offers. */
export const FIELD = {
  assignee: 'assignee',
  folder: 'folder',
  status: 'status',
  priority: 'priority',
  label: 'label',
  pinned: 'pinned',
  stale: 'stale',
  title: 'title',
} as const;

/** The one value of an on-or-off filter (Pinned, Stale). */
export const YES = 'yes';

/**
 * The statuses a "not" filter keeps the rest of. Triage is left out: issues in Triage show only when asked for, so
 * "Status is not Done" means every status a list shows by default, except Done.
 */
const OPEN_SET: readonly IssueStatus[] = ISSUE_STATUSES.filter((s) => s !== 'triage');

/** Which fields can say "is not". The others hold one choice, so the chip offers no operator. */
export const NEGATABLE: ReadonlySet<string> = new Set([FIELD.status, FIELD.priority]);

function op(count: number, negated: boolean): FilterOp {
  return opFor(count, negated);
}

/** The filters that are set in a view, as chips: a status or priority set that is most of the list reads as "not". */
export function activeFilters(view: IssueView): ActiveFilter[] {
  const out: ActiveFilter[] = [];
  if (view.who !== 'all') out.push({ field: FIELD.assignee, op: 'is', values: [view.who] });
  if (view.folder !== 'all') out.push({ field: FIELD.folder, op: 'is', values: [view.folder] });
  if (view.statuses.length) {
    const rest = OPEN_SET.filter((s) => !view.statuses.includes(s));
    const negate = !view.statuses.includes('triage') && rest.length > 0 && rest.length < view.statuses.length;
    out.push(
      negate
        ? { field: FIELD.status, op: op(rest.length, true), values: rest }
        : { field: FIELD.status, op: op(view.statuses.length, false), values: [...view.statuses] },
    );
  }
  if (view.priorities.length) {
    const rest = PRIORITY_LEVELS.filter((p) => !view.priorities.includes(p));
    const negate = rest.length > 0 && rest.length < view.priorities.length;
    out.push(
      negate
        ? { field: FIELD.priority, op: op(rest.length, true), values: rest.map(String) }
        : { field: FIELD.priority, op: op(view.priorities.length, false), values: view.priorities.map(String) },
    );
  }
  if (view.labels.length) out.push({ field: FIELD.label, op: op(view.labels.length, false), values: [...view.labels] });
  if (view.pins) out.push({ field: FIELD.pinned, op: 'is', values: [YES] });
  if (view.stale) out.push({ field: FIELD.stale, op: 'is', values: [YES] });
  if (view.q.trim()) out.push({ field: FIELD.title, op: 'contains', values: [view.q.trim()] });
  return out;
}

const isNot = (f: ActiveFilter) => f.op === 'is not' || f.op === 'is none of';

/** The view the chips describe, keeping the sort of `base`. A filter the view cannot hold is left out. */
export function viewOf(filters: ActiveFilter[], base: IssueView): IssueView {
  const next: IssueView = { ...EMPTY_VIEW, sort: base.sort };
  for (const f of filters) {
    const v = f.values;
    switch (f.field) {
      case FIELD.assignee:
        if (WHO.includes(v[0] as Who)) next.who = v[0] as Who;
        break;
      case FIELD.folder:
        if (v[0]) next.folder = v[0];
        break;
      case FIELD.status: {
        const chosen = v.filter((s): s is IssueStatus => (ISSUE_STATUSES as readonly string[]).includes(s));
        next.statuses = isNot(f) ? OPEN_SET.filter((s) => !chosen.includes(s)) : chosen;
        break;
      }
      case FIELD.priority: {
        const chosen = v.map(Number).filter((p) => (PRIORITY_LEVELS as readonly number[]).includes(p));
        next.priorities = isNot(f) ? PRIORITY_LEVELS.filter((p) => !chosen.includes(p)) : chosen;
        break;
      }
      case FIELD.label:
        next.labels = [...v];
        break;
      case FIELD.pinned:
        next.pins = v.includes(YES);
        break;
      case FIELD.stale:
        next.stale = v.includes(YES);
        break;
      case FIELD.title:
        next.q = v[0] ?? '';
        break;
    }
  }
  return next;
}
