//! Which of the app's windows are in front, for the core's GitHub poller (krnl-api functions/github_poll.rs),
//! which slows down once no window has been in front for a while and catches up when one is back.
//!
//! The shell keeps this itself rather than the core: a move of the workspace makes the core again
//! (`serve_moving` in main.rs), and the new core is told at once which windows are in front. The shell holds
//! the core only weakly, so the database and its lock still go with the core's last strong hold.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, Weak};

/// What hears about focus: the core.
pub trait Sink: Send + Sync {
    fn focus(&self, window: &str, focused: bool);
}

impl Sink for krnl_api::App {
    fn focus(&self, window: &str, focused: bool) {
        self.github_window_focus(window, focused);
    }
}

#[derive(Default)]
struct State {
    focused: HashSet<String>,
    sink: Option<Weak<dyn Sink>>,
}

/// The windows in front, and the core told about them.
#[derive(Default)]
pub struct Focus {
    state: Mutex<State>,
}

impl Focus {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A window gained focus, or lost it or closed. The core hears it while the lock is held, so a core let go
    /// of (`detach`) never hears another word, and is never kept alive past it.
    pub fn changed(&self, window: &str, focused: bool) {
        tracing::debug!(window, focused, "a window's focus changed");
        let mut state = self.state();
        if focused {
            state.focused.insert(window.to_owned());
        } else {
            state.focused.remove(window);
        }
        if let Some(sink) = state.sink.as_ref().and_then(Weak::upgrade) {
            sink.focus(window, focused);
        }
    }

    /// A new core: it is told which windows are in front now, or that none is.
    pub fn attach(&self, sink: &Arc<dyn Sink>) {
        let mut state = self.state();
        state.sink = Some(Arc::downgrade(sink));
        if state.focused.is_empty() {
            sink.focus("", false);
        }
        for window in &state.focused {
            sink.focus(window, true);
        }
    }

    /// The core is going: it hears nothing more.
    pub fn detach(&self) {
        self.state().sink = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Heard(Mutex<Vec<(String, bool)>>);

    impl Sink for Heard {
        fn focus(&self, window: &str, focused: bool) {
            self.0.lock().unwrap().push((window.to_owned(), focused));
        }
    }

    impl Heard {
        fn take(&self) -> Vec<(String, bool)> {
            std::mem::take(&mut self.0.lock().unwrap())
        }
    }

    fn said(list: &[(&str, bool)]) -> Vec<(String, bool)> {
        list.iter().map(|(w, f)| (w.to_string(), *f)).collect()
    }

    #[test]
    fn the_core_hears_every_window_gain_and_lose_focus() {
        let focus = Focus::default();
        let core = Arc::new(Heard::default());
        let sink: Arc<dyn Sink> = core.clone();
        focus.attach(&sink);
        assert_eq!(core.take(), said(&[("", false)]), "no window is in front yet");
        focus.changed("main-0", true);
        focus.changed("main-1", true);
        focus.changed("main-0", false);
        assert_eq!(core.take(), said(&[("main-0", true), ("main-1", true), ("main-0", false)]));
    }

    #[test]
    fn a_core_made_again_is_told_which_windows_are_in_front() {
        let focus = Focus::default();
        // Before any core: nothing to tell, but it is kept.
        focus.changed("main-0", true);
        let first = Arc::new(Heard::default());
        let sink: Arc<dyn Sink> = first.clone();
        focus.attach(&sink);
        assert_eq!(first.take(), said(&[("main-0", true)]));
        // A move: the old core is let go of and hears no more, and the new one starts where the old left off.
        focus.detach();
        focus.changed("main-1", true);
        assert!(first.take().is_empty());
        let second = Arc::new(Heard::default());
        let sink: Arc<dyn Sink> = second.clone();
        focus.attach(&sink);
        let mut heard = second.take();
        heard.sort();
        assert_eq!(heard, said(&[("main-0", true), ("main-1", true)]));
    }

    #[test]
    fn the_core_is_never_kept_alive_by_the_shell() {
        let focus = Focus::default();
        let core = Arc::new(Heard::default());
        let sink: Arc<dyn Sink> = core.clone();
        focus.attach(&sink);
        drop(sink);
        let weak = Arc::downgrade(&core);
        drop(core);
        assert!(weak.upgrade().is_none(), "the shell held the core");
        // A core gone hears nothing, and nothing fails.
        focus.changed("main-0", true);
    }
}
