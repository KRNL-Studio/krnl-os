//! lib/scan.ts: the one way to list rows a check can refuse.

use std::cell::Cell;

use krnl_core::access::{Policy, Viewer, Visible, Walk};

/// lib/scan.ts `takeVisible`: walks in order and keeps the rows `keep` accepts, up to `limit`.
/// Refused rows (no access, closed, wrong folder) do not count towards the limit, so they cannot
/// push visible rows out of the result.
///
/// The flag says more visible rows may follow: one was found past the limit, or `budget` rows were
/// read first. Pass a budget when most rows could be refused, so the work stays bounded; `None` is
/// today's `Infinity`.
#[allow(dead_code, reason = "lib/sessionRoute.ts is its first caller; T4's runs and workQueue ports follow")]
pub(crate) fn take_visible<T, I: Iterator<Item = T>>(
    rows: Walk<I>,
    viewer: &Viewer,
    limit: usize,
    keep: &impl Policy<T>,
    budget: Option<usize>,
) -> (Vec<Visible<T>>, bool) {
    let (read, kept) = (Cell::new(0usize), Cell::new(0usize));
    let take = |v: &Viewer, row: &T| {
        if !keep.may_view(v, row) {
            return false;
        }
        kept.set(kept.get() + 1);
        kept.get() <= limit
    };
    // Checked before each row: a row kept past the limit ends the walk, and so does the budget.
    let stop = |_: &T| {
        if kept.get() > limit {
            return true;
        }
        read.set(read.get() + 1);
        budget.is_some_and(|b| read.get() > b)
    };
    let (rows, more) = rows.visible_until(viewer, &take, usize::MAX, stop);
    (rows, more || kept.get() > limit)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn take(rows: Vec<u32>, limit: usize, budget: Option<usize>) -> (Vec<u32>, bool) {
        let viewer = Viewer { user_id: "u".into(), memberships: HashMap::new() };
        let even = |_: &Viewer, n: &u32| n.is_multiple_of(2);
        let (rows, truncated) = take_visible(Walk::new(rows.into_iter()), &viewer, limit, &even, budget);
        (rows.into_iter().map(Visible::into_inner).collect(), truncated)
    }

    #[test]
    fn refused_rows_never_use_up_the_limit() {
        assert_eq!(take(vec![1, 3, 2, 5, 4, 7, 6], 2, None), (vec![2, 4], true));
    }

    #[test]
    fn it_is_truncated_only_when_a_visible_row_follows_the_limit() {
        assert_eq!(take(vec![2, 4, 1, 3, 5], 2, None), (vec![2, 4], false));
        assert_eq!(take(vec![2, 4, 1, 6], 2, None), (vec![2, 4], true));
        assert_eq!(take(vec![1, 2], 0, None), (vec![], true));
        assert_eq!(take(vec![1, 3], 0, None), (vec![], false));
    }

    #[test]
    fn the_budget_bounds_the_rows_read_whatever_is_kept() {
        assert_eq!(take(vec![1, 3, 5, 2], 1, Some(3)), (vec![], true));
        assert_eq!(take(vec![1, 3, 2], 1, Some(3)), (vec![2], false));
        assert_eq!(take(vec![1, 2, 3, 4], 5, Some(2)), (vec![2], true));
    }
}
