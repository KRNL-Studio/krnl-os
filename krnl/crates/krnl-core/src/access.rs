//! Access, checked by the compiler rather than by review or lint.
//!
//! - A reply to a client can only carry `Visible<T>`, and only this module can make one from a row,
//!   after an access check. `map`, `zip` and `empty` trust their caller: a closure given to `map`
//!   must build only from what it was handed and from constants, never from a row it read itself.
//! - A listing comes from the store as a `Walk`, which cannot be cut to a page directly. The only
//!   way to a page is `Walk::visible_page`, which checks each row as it walks, so rows a check
//!   refuses never use up the page. Today that rule (`takeVisible`, "filter while walking") needs
//!   an eslint rule because it shipped wrong five times; here the wrong version does not compile.

use std::collections::HashMap;

/// Who is asking, and what they belong to.
#[derive(Clone, Debug)]
pub struct Viewer {
    pub user_id: String,
    pub memberships: HashMap<String, Membership>,
}

#[derive(Clone, Debug)]
pub struct Membership {
    pub member_id: String,
    pub role: Role,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Role {
    Guest,
    Member,
    Admin,
    Owner,
}

impl Viewer {
    pub fn membership(&self, workspace_id: &str) -> Option<&Membership> {
        self.memberships.get(workspace_id)
    }
}

/// A rule for who may see a kind of row.
pub trait Policy<T> {
    fn may_view(&self, viewer: &Viewer, row: &T) -> bool;
}

impl<T, F: Fn(&Viewer, &T) -> bool> Policy<T> for F {
    fn may_view(&self, viewer: &Viewer, row: &T) -> bool {
        self(viewer, row)
    }
}

/// A row the viewer may see. Made only by `check` and `Walk::visible_page`.
#[derive(Debug)]
pub struct Visible<T> {
    value: T,
}

impl<T> Visible<T> {
    pub fn get(&self) -> &T {
        &self.value
    }

    pub fn into_inner(self) -> T {
        self.value
    }

    /// Something derived from a visible row is visible too (a join, a projection).
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Visible<U> {
        Visible { value: f(self.value) }
    }

    /// Two visible things together are visible.
    pub fn zip<U>(self, other: Visible<U>) -> Visible<(T, U)> {
        Visible { value: (self.value, other.value) }
    }
}

impl<T: Default> Visible<T> {
    /// Nothing (null, an empty list) reveals nothing, so anyone may see it.
    pub fn empty() -> Self {
        Visible { value: T::default() }
    }
}

impl<T> Visible<Vec<Visible<T>>> {
    /// A list of visible rows is a visible list.
    pub fn from_rows(rows: Vec<Visible<T>>) -> Self {
        Visible { value: rows }
    }
}

impl<T> Visible<Vec<Visible<T>>> {
    pub fn flatten(self) -> Visible<Vec<T>> {
        Visible { value: self.value.into_iter().map(|v| v.value).collect() }
    }
}

/// The row, if the viewer may see it.
pub fn check<T>(viewer: &Viewer, row: T, policy: &impl Policy<T>) -> Option<Visible<T>> {
    policy.may_view(viewer, &row).then_some(Visible { value: row })
}

/// Rows in index order from the store. Deliberately not an `Iterator`: the only way to take rows
/// out is through an access check.
pub struct Walk<I> {
    rows: I,
}

impl<T, I: Iterator<Item = T>> Walk<I> {
    pub fn new(rows: I) -> Self {
        Walk { rows }
    }

    /// Only the rows `keep` says yes to, still a walk, as a query's `.filter` reads: a page's size
    /// never counts the rows it leaves out.
    pub fn filter(self, keep: impl FnMut(&T) -> bool) -> Walk<impl Iterator<Item = T>> {
        Walk { rows: self.rows.filter(keep) }
    }

    /// The rows up to the first that `go` says no to, still a walk: a walk that ends early.
    pub fn take_while(self, go: impl FnMut(&T) -> bool) -> Walk<impl Iterator<Item = T>> {
        Walk { rows: self.rows.take_while(go) }
    }

    /// Stream checked rows for aggregates that can stop without looking ahead or keeping a page.
    pub fn visible_rows<'a>(
        self,
        viewer: &'a Viewer,
        policy: &'a impl Policy<T>,
    ) -> impl Iterator<Item = Visible<T>> + 'a
    where
        I: 'a,
        T: 'a,
    {
        self.rows.filter_map(move |row| check(viewer, row, policy))
    }

    /// Up to `n` rows the viewer may see, stopping at the `n`th, as a query's `.take(n)` reads: it
    /// never looks past the page, so it cannot say whether more follow.
    pub fn visible_take(self, viewer: &Viewer, policy: &impl Policy<T>, n: usize) -> Vec<Visible<T>> {
        let mut page = Vec::new();
        if n == 0 {
            return page;
        }
        for row in self.rows {
            if policy.may_view(viewer, &row) {
                page.push(Visible { value: row });
                if page.len() == n {
                    break;
                }
            }
        }
        page
    }

    /// Up to `n` rows the viewer may see, checking each as it walks, and whether another the viewer
    /// may see follows. As today's `takeVisible`, the page is only cut short by a row that passed
    /// its check, so one more row is checked once the page is full.
    pub fn visible_page(self, viewer: &Viewer, policy: &impl Policy<T>, n: usize) -> (Vec<Visible<T>>, bool) {
        let mut page = Vec::with_capacity(n.min(256));
        for row in self.rows {
            if !policy.may_view(viewer, &row) {
                continue;
            }
            if page.len() == n {
                return (page, true);
            }
            page.push(Visible { value: row });
        }
        (page, false)
    }

    /// As `visible_page`, but the walk also ends before the first row `stop` says is past the
    /// page's end (a page bounded by a cursor rather than a size).
    pub fn visible_until(
        self,
        viewer: &Viewer,
        policy: &impl Policy<T>,
        n: usize,
        stop: impl Fn(&T) -> bool,
    ) -> (Vec<Visible<T>>, bool) {
        let mut page = Vec::new();
        for row in self.rows {
            if stop(&row) {
                return (page, true);
            }
            if page.len() == n {
                return (page, true);
            }
            if policy.may_view(viewer, &row) {
                page.push(Visible { value: row });
            }
        }
        (page, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn viewer() -> Viewer {
        Viewer { user_id: "u".into(), memberships: HashMap::new() }
    }

    #[test]
    fn refused_rows_never_use_up_the_page() {
        let even = |_: &Viewer, n: &u32| n.is_multiple_of(2);
        let (page, more) = Walk::new(1..=10u32).visible_page(&viewer(), &even, 3);
        assert_eq!(page.into_iter().map(Visible::into_inner).collect::<Vec<_>>(), vec![2, 4, 6]);
        assert!(more);
    }

    #[test]
    fn a_filtered_walk_fills_its_page_from_the_rows_it_keeps() {
        let all = |_: &Viewer, _: &u32| true;
        let (page, more) = Walk::new(1..=10u32).filter(|n| n % 3 == 0).visible_page(&viewer(), &all, 2);
        assert_eq!(page.into_iter().map(Visible::into_inner).collect::<Vec<_>>(), vec![3, 6]);
        assert!(more);
    }

    #[test]
    fn a_full_page_followed_only_by_refused_rows_is_the_end() {
        let small = |_: &Viewer, n: &u32| *n <= 3;
        let (page, more) = Walk::new(1..=10u32).visible_page(&viewer(), &small, 3);
        assert_eq!(page.len(), 3);
        assert!(!more);
    }

    #[test]
    fn a_take_stops_at_its_last_row() {
        let seen = std::cell::Cell::new(0);
        let counted = |_: &Viewer, n: &u32| {
            seen.set(seen.get() + 1);
            n.is_multiple_of(2)
        };
        let page = Walk::new(1..=100u32).visible_take(&viewer(), &counted, 2);
        assert_eq!(page.into_iter().map(Visible::into_inner).collect::<Vec<_>>(), vec![2, 4]);
        assert_eq!(seen.get(), 4);
    }

    #[test]
    fn says_when_nothing_follows() {
        let all = |_: &Viewer, _: &u32| true;
        let (page, more) = Walk::new(1..=3u32).visible_page(&viewer(), &all, 3);
        assert_eq!(page.len(), 3);
        assert!(!more);
    }
}
