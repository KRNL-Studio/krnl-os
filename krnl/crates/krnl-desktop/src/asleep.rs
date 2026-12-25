//! Lets go of the page of a window nobody can see. A page holds 150 to 250 MB while its window is covered, put away or
//! on another desktop, and WebKit gives none of it back. After a while the page asks to sleep (hub/src/shell/sleep.ts,
//! which knows whether something would be lost). Then its web process ends, and the window keeps a picture of the page.
//!
//! - `window_sleep`: may this window sleep? Only while no part of it is on the screen. The picture is taken now.
//! - `window_slept`: the page has put down what it needs to come back. The picture goes over it and the process ends.
//!   A window that was seen in between does not sleep, and the page starts again by itself.
//! - The system is short of memory: every page hears it, and one that is hidden no longer waits for its half hour.
//! - The window is seen: the page loads again at its own address, under the picture, in the same turn.
//! - `window_woken`: the page stands as it was, so the picture goes. It goes by itself after `LONGEST`.
//!
//! What is pressed, typed or scrolled before that waits, and then goes to the page in its order: until it stands as it
//! was, a click would land on something other than what the picture shows, and a letter would be lost.
//!
//! Ending the process is `_killWebContentProcessAndResetState`, which WebKit has had since before macOS 11. It is not
//! public, so a Mac without it says no and the page stays. The history, session storage and the scripts that run at
//! the start belong to the web view and stay. A sleeping web view has no address: `WebviewWindow::url` panics on it.
//!
//! An update takes the place of the files a page starts from while this core runs on (update.rs). So every page is there
//! before that (`all_up`), and none sleeps again until the app has started anew.
//!
//! All of it is on the main thread, where AppKit and WebKit are.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ptr::{null_mut, NonNull};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use block2::RcBlock;
use dispatch2::{
    _dispatch_source_type_memorypressure, dispatch_source_memorypressure_flags_t, DispatchObject, DispatchQueue,
    DispatchSource,
};
use objc2::rc::{autoreleasepool, Retained};
use objc2::{msg_send, sel, AnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSEvent, NSEventMask, NSEventModifierFlags, NSEventType,
    NSImage, NSView, NSWindowDidChangeOcclusionStateNotification, NSWindowOcclusionState,
};
use objc2_core_graphics::CGImage;
use objc2_foundation::{
    NSData, NSDictionary, NSError, NSNotification, NSNotificationCenter, NSNumber, NSObjectProtocol, NSSize,
};
use objc2_quartz_core::{CALayer, CATransaction};
use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
use tauri::ipc::CapabilityBuilder;
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::sync::oneshot;

/// The longest the picture stays over a page that does not say it is back, such as one that could not load.
const LONGEST: Duration = Duration::from_secs(5);

/// How long the picture takes to go.
const UNCOVER: Duration = Duration::from_millis(150);

/// More than anybody presses, types and scrolls while a page comes back.
const MOST_HELD: usize = 1000;

/// What sleeping and waking do to a window. The tests stand in for the web view.
trait Page {
    /// Any part of the window is on the screen.
    fn seen(&self) -> bool;
    fn cover(&self);
    fn end(&self);
    fn load(&self);
    fn uncover(&self);
    /// Give the page what was pressed and typed while it was not there.
    fn hand_over(&self);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// It may sleep, and the page is putting itself down.
    Nodding,
    Asleep,
    Waking,
}

struct Sleepers<P> {
    /// The windows on their way to sleep, asleep or on their way back. One that is not here is awake.
    windows: HashMap<String, (Stage, P)>,
    /// None may sleep any more (`all_up`).
    stay: bool,
}

impl<P> Default for Sleepers<P> {
    fn default() -> Self {
        Self { windows: HashMap::new(), stay: false }
    }
}

impl<P: Page> Sleepers<P> {
    /// The window may sleep, unless it was seen while its picture was taken.
    fn nod(&mut self, label: &str, page: P) -> bool {
        let away = matches!(self.windows.get(label), Some((Stage::Asleep | Stage::Waking, _)));
        let may = !self.stay && !page.seen() && !away;
        if may {
            self.windows.insert(label.to_owned(), (Stage::Nodding, page));
        }
        may
    }

    /// End the page, if nobody has seen its window since it was told it may sleep.
    fn fall(&mut self, label: &str) -> bool {
        let Some((stage @ Stage::Nodding, page)) = self.windows.get_mut(label) else { return false };
        if self.stay || page.seen() {
            self.windows.remove(label);
            return false;
        }
        *stage = Stage::Asleep;
        page.cover();
        page.end();
        true
    }

    /// Wake every window that can be seen. Answers which ones, each once however often it is asked.
    fn look(&mut self) -> Vec<String> {
        self.windows.retain(|_, (stage, page)| *stage != Stage::Nodding || !page.seen());
        self.wake(P::seen)
    }

    /// Wake every window, seen or not, and let none sleep from here on.
    fn all_up(&mut self) -> Vec<String> {
        self.stay = true;
        self.wake(|_| true)
    }

    fn wake(&mut self, which: impl Fn(&P) -> bool) -> Vec<String> {
        let mut woken = Vec::new();
        for (label, (stage, page)) in &mut self.windows {
            if *stage == Stage::Asleep && which(page) {
                *stage = Stage::Waking;
                page.load();
                woken.push(label.clone());
            }
        }
        woken
    }

    /// The process of a window's page has ended. True if nobody here ended it, so the page has to load again.
    fn crashed(&self, label: &str) -> bool {
        !matches!(self.windows.get(label), Some((Stage::Asleep, _)))
    }

    /// The page stands as it was, or has had long enough. Then what was held for it could land anywhere.
    fn woken(&mut self, label: &str, stands: bool) {
        if !matches!(self.windows.get(label), Some((Stage::Waking, _))) {
            return;
        }
        if let Some((_, page)) = self.windows.remove(label) {
            page.uncover();
            if stands {
                page.hand_over();
            }
        }
    }

    /// The pages that are not there, or not yet as they were.
    fn away(&self) -> impl Iterator<Item = &P> {
        self.windows.values().filter(|(stage, _)| *stage != Stage::Nodding).map(|(_, page)| page)
    }

    /// The window has closed, or goes to another page.
    fn forget(&mut self, label: &str) {
        if let Some((_, page)) = self.windows.remove(label) {
            page.uncover();
        }
    }
}

/// A window's web view and the picture of its page.
struct Window {
    web: Retained<WKWebView>,
    /// One pixel to a point: 5 MB, where one as sharp as the screen is 20.
    picture: Retained<CALayer>,
    /// The same as sharp as the screen, as a file. It takes the other's place as the window is seen.
    sharp: Arc<OnceLock<Vec<u8>>>,
    /// What waits for the page.
    held: RefCell<Vec<Retained<NSEvent>>>,
    /// What the picture was taken in. In another size or appearance it is not what the page will be.
    size: NSSize,
    dark: bool,
}

/// Whether an event waits until the page is back. `on_page` says it is over the page and not over the window's buttons,
/// `pressed` that a button went down over the page and has not come up.
fn waits(kind: NSEventType, command: bool, on_page: bool, pressed: bool) -> bool {
    match kind {
        // The menus and the system have those with Command.
        NSEventType::KeyDown | NSEventType::KeyUp => !command,
        NSEventType::LeftMouseDown | NSEventType::RightMouseDown | NSEventType::ScrollWheel => on_page,
        NSEventType::LeftMouseUp
        | NSEventType::LeftMouseDragged
        | NSEventType::RightMouseUp
        | NSEventType::RightMouseDragged => pressed,
        _ => false,
    }
}

impl Window {
    /// Keep an event of this window for its page. False if it is not one that waits.
    fn hold(&self, event: &Retained<NSEvent>, mtm: MainThreadMarker) -> bool {
        let Some(window) = self.web.window() else { return false };
        if event.window(mtm).as_deref() != Some(&*window) {
            return false;
        }
        let mut held = self.held.borrow_mut();
        let pressed = held.iter().rev().map(|e| e.r#type()).find_map(|kind| match kind {
            NSEventType::LeftMouseDown | NSEventType::RightMouseDown => Some(true),
            NSEventType::LeftMouseUp | NSEventType::RightMouseUp => Some(false),
            _ => None,
        });
        let over = window.contentView().and_then(|view| view.hitTest(event.locationInWindow()));
        let on_page = over.is_some_and(|view| view.isDescendantOf(&self.web));
        let command = event.modifierFlags().contains(NSEventModifierFlags::Command);
        let waits = waits(event.r#type(), command, on_page, pressed == Some(true));
        if waits && held.len() < MOST_HELD {
            held.push(event.clone());
        }
        waits
    }

    /// The sharp picture in the place of the other, at once.
    fn sharpen(&self) {
        let file = self.sharp.get().map(|file| NSData::with_bytes(file));
        let Some(image) = file.and_then(|file| NSImage::initWithData(NSImage::alloc(), &file)) else { return };
        CATransaction::begin();
        CATransaction::setDisableActions(true);
        // Safety: a layer takes an `NSImage`.
        unsafe { self.picture.setContents(Some(&image)) };
        CATransaction::commit();
    }
}

/// A picture as a file, which is a few megabytes at most. The file is made from the picture itself: by way of a TIFF, the
/// system kept 20 MB of what was copied, every time. All that was made on the way goes at once, as off the main thread
/// nobody else lets go of it.
fn file_of(image: &CGImage) -> Option<Vec<u8>> {
    autoreleasepool(|_| {
        let drawn = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), image);
        // Safety: no properties are given.
        let file =
            unsafe { drawn.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) };
        Some(file?.to_vec())
    })
}

fn seen(web: &WKWebView) -> bool {
    web.window().is_some_and(|window| window.occlusionState().contains(NSWindowOcclusionState::Visible))
}

impl Page for Window {
    fn seen(&self) -> bool {
        seen(&self.web)
    }

    fn cover(&self) {
        let view: &NSView = &self.web;
        self.picture.setFrame(view.bounds());
        self.picture.setZPosition(1.0);
        if let Some(layer) = view.layer() {
            layer.addSublayer(&self.picture);
        }
    }

    fn end(&self) {
        // Safety: `picture` asked the web view for this method before the window could nod. It takes and gives nothing.
        let () = unsafe { msg_send![&*self.web, _killWebContentProcessAndResetState] };
    }

    fn load(&self) {
        if self.web.bounds().size != self.size || crate::macos::prefers_dark() != self.dark {
            self.uncover();
        }
        // Safety: a public method, on the main thread.
        let _ = unsafe { self.web.reload() };
        // The page starts in a process of its own meanwhile.
        self.sharpen();
    }

    /// The print may have moved on since, so the picture goes over in a moment, not in a frame.
    fn uncover(&self) {
        let picture = self.picture.clone();
        CATransaction::begin();
        CATransaction::setAnimationDuration(UNCOVER.as_secs_f64());
        // Safety: the block runs on the main thread, where the layer belongs.
        unsafe { CATransaction::setCompletionBlock(Some(&RcBlock::new(move || picture.removeFromSuperlayer()))) };
        self.picture.setOpacity(0.0);
        CATransaction::commit();
    }

    /// They go the way every event goes, after what is already on it.
    fn hand_over(&self) {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let app = NSApplication::sharedApplication(mtm);
        for event in self.held.take() {
            app.postEvent_atStart(&event, false);
        }
    }
}

thread_local! {
    /// On the main thread. Every other thread has an empty one.
    static WINDOWS: RefCell<Sleepers<Window>> = RefCell::default();
}

/// Take a picture of the page as it was last drawn, `across` points wide. A page nobody sees draws nothing new.
fn snapshot(web: &WKWebView, across: Option<f64>, mtm: MainThreadMarker, done: impl FnOnce(&NSImage) + 'static) {
    let done = Cell::new(Some(done));
    let taken = RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
        // Safety: WebKit gives a picture or none, which is there for as long as this runs.
        if let (Some(done), Some(image)) = (done.take(), unsafe { image.as_ref() }) {
            done(image);
        }
    });
    // Safety: public methods, on the main thread, given what they are declared to take.
    unsafe {
        let config = WKSnapshotConfiguration::new(mtm);
        config.setAfterScreenUpdates(false);
        config.setSnapshotWidth(across.map(NSNumber::new_f64).as_deref());
        web.takeSnapshotWithConfiguration_completionHandler(Some(&config), &taken);
    }
}

/// Take the window's pictures. `tell` hears whether the window may sleep.
fn picture(view: &PlatformWebview, label: String, tell: oneshot::Sender<bool>) {
    let mtm = MainThreadMarker::new();
    // Safety: tauri gives the window's own web view, here on the main thread.
    let web = unsafe { Retained::retain(view.inner().cast::<WKWebView>()) };
    let (Some(mtm), Some(web)) = (mtm, web) else { return };
    let stay = WINDOWS.with_borrow(|windows| windows.stay);
    if stay || seen(&web) || !web.respondsToSelector(sel!(_killWebContentProcessAndResetState)) {
        return;
    }
    let (size, dark) = (web.bounds().size, crate::macos::prefers_dark());
    let scale = web.window().map_or(1.0, |window| window.backingScaleFactor());
    let page = web.clone();
    snapshot(&web, None, mtm, move |image| {
        let sharp = Arc::new(OnceLock::new());
        // Safety: a null rectangle asks for all of it, and no hints are given.
        if let Some(drawn) = unsafe { image.CGImageForProposedRect_context_hints(null_mut(), None, None) } {
            let place = sharp.clone();
            // A fifth of a second of work, and nobody waits for it.
            tauri::async_runtime::spawn_blocking(move || file_of(&drawn).map(|file| place.set(file)));
        }
        snapshot(&page.clone(), Some(size.width / scale), mtm, move |image| {
            let layer = CALayer::new();
            // Safety: a layer takes an `NSImage`.
            unsafe { layer.setContents(Some(image)) };
            let window = Window { web: page, picture: layer, sharp, held: RefCell::default(), size, dark };
            let _ = tell.send(WINDOWS.with_borrow_mut(|windows| windows.nod(&label, window)));
        });
    });
}

/// Whether an event waits for a page that is not back yet.
fn hold(event: &Retained<NSEvent>) -> bool {
    let Some(mtm) = MainThreadMarker::new() else { return false };
    WINDOWS.with(|w| w.try_borrow().is_ok_and(|w| w.away().any(|window| window.hold(event, mtm))))
}

/// Wake what can be seen.
fn look(app: &AppHandle) {
    // A notice that comes while a window is being put to sleep changes nothing here: `window_slept` looks after it.
    let woken = WINDOWS.with(|w| w.try_borrow_mut().map(|mut w| w.look()).unwrap_or_default());
    uncover_in_time(app, woken, "a sleeping window was seen, and its page loads again");
}

/// A new version is about to take the place of the files that pages start from, and this one runs on until it is started again.
/// So every page that sleeps loads now, from the files that belong to this core, and none sleeps after that.
pub async fn all_up(app: &AppHandle) {
    let (tell, told) = oneshot::channel();
    let handle = app.clone();
    let asked = app.run_on_main_thread(move || {
        let woken = WINDOWS.with_borrow_mut(Sleepers::all_up);
        let _ = tell.send(!woken.is_empty());
        uncover_in_time(&handle, woken, "a sleeping window loads its page before the new version is put in place");
    });
    // A page nobody sees does not say that it is back.
    if asked.is_ok() && told.await == Ok(true) {
        tokio::time::sleep(LONGEST).await;
    }
}

/// The new version was not put in place after all.
pub fn may_sleep(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| WINDOWS.with_borrow_mut(|w| w.stay = false));
}

/// Let no picture stay for good.
fn uncover_in_time(app: &AppHandle, woken: Vec<String>, why: &str) {
    for label in woken {
        tracing::info!(window = label, "{why}");
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LONGEST).await;
            let _ = app.run_on_main_thread(move || WINDOWS.with_borrow_mut(|w| w.woken(&label, false)));
        });
    }
}

/// A page's process has ended. Tauri loads every such page again at once unless the app looks after it. That is right for
/// a page that crashed, and would wake one that was put to sleep. On the main thread.
pub fn ended(page: &tauri::Webview) {
    // WebKit tells of it while `window_slept` is still ending the page.
    let crashed = WINDOWS.with(|w| w.try_borrow().is_ok_and(|w| w.crashed(page.label())));
    if crashed {
        tracing::warn!(window = page.label(), "the page's process ended, and it loads again");
        if let Err(error) = page.reload() {
            tracing::error!(%error, "could not load the page again");
        }
    }
}

/// The window has closed, or is about to be sent to another page. On the main thread.
pub fn forget(label: &str) {
    WINDOWS.with_borrow_mut(|w| w.forget(label));
}

/// May this window sleep? No answer, such as a picture that could not be taken, is a no.
#[tauri::command]
pub async fn window_sleep(window: WebviewWindow) -> bool {
    let (tell, told) = oneshot::channel();
    let label = window.label().to_owned();
    window.with_webview(move |view| picture(&view, label, tell)).is_ok() && told.await.unwrap_or(false)
}

/// The page is ready to go. It hears an answer only if its window was seen after all, and then starts again.
#[tauri::command]
pub fn window_slept(window: WebviewWindow) {
    if WINDOWS.with_borrow_mut(|w| w.fall(window.label())) {
        tracing::info!(window = window.label(), "nobody sees this window, and its page sleeps");
        crate::pages_gone(window.app_handle(), window.label());
        look(window.app_handle());
    }
}

/// The page stands as it was before it slept.
#[tauri::command]
pub fn window_woken(window: WebviewWindow) {
    tracing::info!(window = window.label(), "a page that slept stands as it was");
    WINDOWS.with_borrow_mut(|w| w.woken(window.label(), true));
}

const COMMANDS: [&str; 3] = ["allow-window-sleep", "allow-window-slept", "allow-window-woken"];

fn capability(origin: &str) -> CapabilityBuilder {
    COMMANDS.iter().fold(
        CapabilityBuilder::new("window-asleep").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, command| cap.permission(*command),
    )
}

/// Tell the pages when the system runs short of memory (`warn` and worse). One that sleeps does not hear it.
fn tell_of_shortage(app: &AppHandle) {
    let app = app.clone();
    let short = RcBlock::new(move || {
        tracing::info!("the system is short of memory, and hidden pages may sleep early");
        for window in app.webview_windows().values() {
            if let Err(error) = window.eval("window.dispatchEvent(new Event('krnl:memory-short'))") {
                tracing::warn!(window = window.label(), %error, "could not tell the page");
            }
        }
    });
    let kinds = dispatch_source_memorypressure_flags_t::DISPATCH_MEMORYPRESSURE_WARN.0
        | dispatch_source_memorypressure_flags_t::DISPATCH_MEMORYPRESSURE_CRITICAL.0;
    // Safety: this kind of source has no handle and takes these flags. The block runs on the main thread, where it was made,
    // and the source copies it.
    let source = unsafe {
        let shortage = &raw const _dispatch_source_type_memorypressure;
        let source = DispatchSource::new(shortage.cast_mut(), 0, kinds as usize, Some(DispatchQueue::main()));
        source.set_event_handler_with_block(RcBlock::as_ptr(&short));
        source
    };
    source.activate();
    // For the life of the app.
    std::mem::forget(source);
}

/// Let the UI at this launch's loopback origin ask to sleep, and wake its windows as they are seen. On the main thread.
pub fn install(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(capability(origin))?;
    let handle = app.clone();
    let changed = RcBlock::new(move |_: NonNull<NSNotification>| look(&handle));
    // Safety: AppKit sends this notice on the main thread, where the block runs and where it was made.
    let watch = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSWindowDidChangeOcclusionStateNotification),
            None,
            None,
            &changed,
        )
    };
    let sent = RcBlock::new(|event: NonNull<NSEvent>| {
        // Safety: AppKit gives an event it holds on to while this runs, on the main thread.
        let held = unsafe { Retained::retain(event.as_ptr()) }.is_some_and(|event| hold(&event));
        if held {
            null_mut()
        } else {
            event.as_ptr()
        }
    });
    let kinds = NSEventMask::KeyDown
        | NSEventMask::KeyUp
        | NSEventMask::ScrollWheel
        | NSEventMask::LeftMouseDown
        | NSEventMask::LeftMouseUp
        | NSEventMask::LeftMouseDragged
        | NSEventMask::RightMouseDown
        | NSEventMask::RightMouseUp
        | NSEventMask::RightMouseDragged;
    // Safety: the block gives back the event it was given, or none.
    let events = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(kinds, &sent) };
    // For the life of the app.
    std::mem::forget((watch, events));
    tell_of_shortage(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::rc::Rc;

    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;

    use super::*;

    /// A window that says what was done to it.
    #[derive(Clone, Default)]
    struct Told(Rc<(Cell<bool>, RefCell<Vec<&'static str>>)>);

    impl Told {
        fn look_at(&self, seen: bool) {
            self.0 .0.set(seen);
        }
        fn did(&self) -> Vec<&'static str> {
            self.0 .1.take()
        }
        fn note(&self, what: &'static str) {
            self.0 .1.borrow_mut().push(what);
        }
    }

    impl Page for Told {
        fn seen(&self) -> bool {
            self.0 .0.get()
        }
        fn cover(&self) {
            self.note("cover");
        }
        fn end(&self) {
            self.note("end");
        }
        fn load(&self) {
            self.note("load");
        }
        fn uncover(&self) {
            self.note("uncover");
        }
        fn hand_over(&self) {
            self.note("hand over");
        }
    }

    fn asleep(label: &str) -> (Sleepers<Told>, Told) {
        let (mut windows, page) = (Sleepers::default(), Told::default());
        assert!(windows.nod(label, page.clone()));
        assert!(windows.fall(label));
        assert_eq!(page.did(), ["cover", "end"]);
        (windows, page)
    }

    #[test]
    fn a_window_sleeps_under_its_picture_and_loads_once_when_it_is_seen() {
        let (mut windows, page) = asleep("main-0");
        assert!(windows.look().is_empty());
        assert!(page.did().is_empty());
        page.look_at(true);
        assert_eq!(windows.look(), ["main-0"]);
        assert!(windows.look().is_empty());
        assert_eq!(page.did(), ["load"]);
        windows.woken("main-0", true);
        windows.woken("main-0", true);
        assert_eq!(page.did(), ["uncover", "hand over"]);
        assert!(windows.windows.is_empty());
    }

    #[test]
    fn a_window_that_was_seen_in_between_does_not_sleep() {
        for look_first in [false, true] {
            let (mut windows, page) = (Sleepers::default(), Told::default());
            assert!(windows.nod("main-0", page.clone()));
            page.look_at(true);
            if look_first {
                assert!(windows.look().is_empty());
                page.look_at(false);
            }
            assert!(!windows.fall("main-0"));
            assert!(page.did().is_empty());
            assert!(windows.windows.is_empty());
        }
    }

    #[test]
    fn before_a_new_version_is_put_in_place_every_page_loads_and_none_sleeps_after_that() {
        let (mut windows, page) = asleep("main-0");
        let nodding = Told::default();
        assert!(windows.nod("main-1", nodding.clone()));
        assert_eq!(windows.all_up(), ["main-0"]);
        assert_eq!(page.did(), ["load"]);
        assert!(!windows.fall("main-1"), "it was told it may sleep just before");
        assert!(nodding.did().is_empty());
        windows.woken("main-0", false);
        assert!(!windows.nod("main-0", page.clone()));
        windows.stay = false;
        assert!(windows.nod("main-0", page));
    }

    #[test]
    fn a_window_on_the_screen_may_not_sleep_and_one_that_sleeps_is_not_put_to_sleep_again() {
        let (mut windows, page) = (Sleepers::default(), Told::default());
        page.look_at(true);
        assert!(!windows.nod("main-0", page));
        assert!(!windows.fall("main-0"));
        let (mut windows, _) = asleep("main-0");
        assert!(!windows.nod("main-0", Told::default()));
        assert!(!windows.fall("main-0"));
    }

    #[test]
    fn a_page_that_crashed_loads_again_and_one_that_sleeps_does_not() {
        let (mut windows, page) = asleep("main-0");
        assert!(!windows.crashed("main-0"));
        assert!(windows.crashed("main-1"));
        page.look_at(true);
        windows.look();
        assert!(windows.crashed("main-0"));
        windows.woken("main-0", true);
        assert!(windows.crashed("main-0"));
    }

    #[test]
    fn each_window_sleeps_for_itself() {
        let (mut windows, first) = asleep("main-0");
        let second = Told::default();
        assert!(windows.nod("main-1", second.clone()));
        assert!(windows.fall("main-1"));
        second.did();
        second.look_at(true);
        assert_eq!(windows.look(), ["main-1"]);
        windows.woken("main-0", true);
        assert!(first.did().is_empty());
        assert_eq!(second.did(), ["load"]);
    }

    #[test]
    fn a_window_that_closes_or_goes_elsewhere_is_forgotten_without_loading() {
        let (mut windows, page) = asleep("main-0");
        windows.forget("main-0");
        page.look_at(true);
        assert!(windows.look().is_empty());
        assert_eq!(page.did(), ["uncover"]);
    }

    #[test]
    fn what_is_done_to_a_window_waits_from_the_moment_its_page_ends_until_it_is_back() {
        let (mut windows, page) = (Sleepers::default(), Told::default());
        windows.nod("main-0", page.clone());
        assert_eq!(windows.away().count(), 0);
        windows.fall("main-0");
        assert_eq!(windows.away().count(), 1);
        page.look_at(true);
        windows.look();
        assert_eq!(windows.away().count(), 1);
        page.did();
        // A page that never said it was back may show anything.
        windows.woken("main-0", false);
        assert_eq!(page.did(), ["uncover"]);
        assert_eq!(windows.away().count(), 0);
    }

    #[test]
    fn keys_clicks_and_scrolls_on_the_page_wait_and_the_rest_goes_on() {
        use NSEventType as Kind;
        for kind in [Kind::KeyDown, Kind::KeyUp] {
            assert!(waits(kind, false, false, false));
            assert!(!waits(kind, true, false, false), "Command belongs to the menus");
        }
        for kind in [Kind::LeftMouseDown, Kind::RightMouseDown, Kind::ScrollWheel] {
            assert!(waits(kind, false, true, false));
            assert!(!waits(kind, false, false, false), "the window's own buttons work");
        }
        for kind in [Kind::LeftMouseDragged, Kind::LeftMouseUp, Kind::RightMouseUp] {
            assert!(waits(kind, false, false, true));
            assert!(!waits(kind, false, true, false), "it began before the page went, or on a button of the window");
        }
        assert!(!waits(Kind::MouseMoved, false, true, false));
    }

    #[test]
    fn the_sharp_picture_is_kept_as_a_file_and_is_whole_again() {
        // Three pixels by two, as the plainest file a Mac reads: a head of 54 bytes, then rows of 9 and 3 to fill up.
        let mut drawn = b"BM\x4e\0\0\0\0\0\0\0\x36\0\0\0\x28\0\0\0\x03\0\0\0\x02\0\0\0\x01\0\x18\0".to_vec();
        drawn.resize(54, 0);
        drawn.resize(78, 200);
        let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(&drawn)).unwrap();
        // Safety: a null rectangle asks for all of it, and no hints are given.
        let image = unsafe { image.CGImageForProposedRect_context_hints(null_mut(), None, None) }.unwrap();
        let file = file_of(&image).unwrap();
        assert!(file.starts_with(b"\x89PNG"));
        assert_eq!(file[16..24], [0, 0, 0, 3, 0, 0, 0, 2]);
    }

    #[test]
    fn this_web_kit_can_end_a_page() {
        use objc2::ClassType;
        assert!(WKWebView::class().instance_method(sel!(_killWebContentProcessAndResetState)).is_some());
    }

    #[test]
    fn only_the_main_windows_on_the_launched_origin_may_sleep() {
        let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
            panic!("expected one capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main-*"]);
        assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
        let granted: Vec<&str> = cap.permissions.iter().map(|p| p.identifier().get()).collect();
        assert_eq!(granted, COMMANDS);
    }
}
