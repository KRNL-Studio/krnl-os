//! What the app reads from and tells macOS itself, apart from signing in (native_auth).

use std::path::PathBuf;

use anyhow::{Context, Result};
use objc2::rc::autoreleasepool;
use objc2_foundation::{ns_string, NSBundle, NSFullUserName, NSHomeDirectoryForUser, NSUserDefaults, NSUserName};

/// Read the signed bundle metadata before starting AppKit. Standalone debug binaries have no ID.
pub fn bundle() -> (Option<String>, bool) {
    autoreleasepool(|_| {
        let bundle = NSBundle::mainBundle();
        let id = bundle.bundleIdentifier().map(|id| id.to_string());
        let has_associations =
            [ns_string!("CFBundleURLTypes"), ns_string!("CFBundleDocumentTypes"), ns_string!("NSUserActivityTypes")]
                .into_iter()
                .any(|key| bundle.objectForInfoDictionaryKey(key).is_some());
        (id, has_associations)
    })
}

/// Use the Mac account's home, without accepting a path from the launch environment.
pub fn account_home() -> Result<PathBuf> {
    autoreleasepool(|_| NSHomeDirectoryForUser(Some(&NSUserName())).map(|path| PathBuf::from(path.to_string())))
        .context("the Mac account has no home directory")
}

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

/// The full name of the account signed in to the Mac, or `None` when it has none.
pub fn full_name() -> Option<String> {
    let name = autoreleasepool(|_| NSFullUserName().to_string());
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}
