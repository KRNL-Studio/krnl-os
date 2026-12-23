//! What the app reads from and tells macOS itself, apart from signing in (native_auth).

use objc2::rc::autoreleasepool;
use objc2_foundation::{ns_string, NSFullUserName, NSUserDefaults};

/// Turns off AppKit's window restoration for this app, before the app object starts. KRNL OS reopens
/// nothing from a saved state, and with restoration on, a launch after a crash or a forced quit asks
/// whether to reopen windows that never come back. Kept in the app's own defaults, which come before
/// the person's global setting.
pub fn ignore_saved_state() {
    autoreleasepool(|_| {
        let defaults = NSUserDefaults::standardUserDefaults();
        defaults.setBool_forKey(true, ns_string!("ApplePersistenceIgnoreState"));
        defaults.setBool_forKey(false, ns_string!("NSQuitAlwaysKeepsWindows"));
    });
}

/// Whether the Mac is in dark mode now (the account's appearance setting), for the window's first ground.
pub fn prefers_dark() -> bool {
    autoreleasepool(|_| {
        let defaults = NSUserDefaults::standardUserDefaults();
        defaults
            .stringForKey(ns_string!("AppleInterfaceStyle"))
            .is_some_and(|style| style.to_string().eq_ignore_ascii_case("dark"))
    })
}

/// The full name of the account signed in to the Mac, or `None` when it has none.
pub fn full_name() -> Option<String> {
    let name = autoreleasepool(|_| NSFullUserName().to_string());
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}
