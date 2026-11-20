//! What the app reads from and tells macOS itself, apart from signing in (native_auth).

use objc2::rc::autoreleasepool;
use objc2_foundation::{ns_string, NSUserDefaults};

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
