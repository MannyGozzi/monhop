//! Explicit Windows capture lifetime. Callbacks only decode, admit, and latch failures.

use std::{
    cell::{Cell, RefCell},
    mem::size_of,
    panic::{AssertUnwindSafe, catch_unwind},
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use monhop_core::{
    CapturePermit, FloorState, MouseButton, NativeSessionClaim, Point, RevocationSignal,
    TakeBackGate,
    display_settle::{
        DISPLAY_SETTLE_LIMIT, DISPLAY_SETTLE_POLL, DisplayRead, DisplaySettle, DisplayVerdict,
    },
    pointer_ballistics::Ballistics,
};
use windows_sys::Win32::{
    Foundation::{GetLastError, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, GetDoubleClickTime, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
            KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
            MAPVK_VK_TO_VSC_EX, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
            MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
            MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP,
            MOUSEINPUT, MapVirtualKeyW, SendInput, VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_LSHIFT,
            VK_MENU, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_SHIFT,
        },
        Input::{
            GetRawInputData, GetRegisteredRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE,
            RAWINPUTHEADER, RID_INPUT, RIDEV_DEVNOTIFY, RIDEV_INPUTSINK, RIDEV_REMOVE,
            RIM_TYPEMOUSE, RegisterRawInputDevices,
        },
        WindowsAndMessaging::*,
    },
};

use crate::{
    capture::{
        CaptureConsumer, CaptureEvent, CaptureProducer, CaptureStop, CapturedEvent,
        MAX_SUPPRESSION_TTL, StopReason, SuppressionLease, capture_channel,
    },
    capture_control::{
        CaptureCommand, ControlCompletion, ControlError, ControlReader, ControlWriter,
        control_channel,
    },
    capture_decode::{
        DecodedInput, RIGHT_SHIFT_MAKE_CODE, decode_keyboard, decode_mouse, is_pen_or_touch,
    },
    capture_motion::{RawMotion, RemoteMotion},
    capture_physical::{HeldInput, LocalTransfer, PhysicalCapture},
    desktop_state::ordinary_desktop_is_active,
    displays::{DisplayGeometrySnapshot, read_display_geometry},
    input::{
        MONHOP_INJECTED_MARKER, RawCaptureOwnership, VirtualDesktop,
        absolute_send_input_coordinates,
    },
    keymap::set1_from_hid_usage,
};

const CLASS_NAME: &[u16] = &[
    76, 111, 99, 97, 108, 75, 77, 67, 97, 112, 116, 117, 114, 101, 0,
];
static ACTIVE: AtomicBool = AtomicBool::new(false);
const CLOSE_ATTEMPTS: usize = 3;
/// The loop's longest message wait, which also bounds how late its watchdogs and rereads run.
const MESSAGE_WAIT_MS: u32 = 5;
/// A capture-loop step this slow holds every hook and route command behind it, close to the 60 ms
/// progress check a lease renewal makes.
const SLOW_STEP: Duration = Duration::from_millis(50);
const KEYBOARD_INJECTED_FLAGS: u32 = 0x12;
const MOUSE_INJECTED_FLAGS: u32 = 0x03;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeCaptureError {
    AlreadyActive,
    DesktopUnavailable,
    InvalidDuration,
    StartFailed,
    StartupTimeout,
    CleanupPending,
    ControlPending,
    ControlFailed,
    WorkerPanicked,
    Stopped(StopReason),
    Windows { operation: &'static str, code: u32 },
}

/// Reads physical screen coordinates, matching MSLLHOOKSTRUCT.pt regardless of caller DPI context.
pub fn current_pointer_position() -> Option<Point> {
    let mut position = POINT::default();
    // SAFETY: the writable POINT lives through this read-only call; no hook or state is installed.
    if unsafe { GetPhysicalCursorPos(&mut position) } == 0 {
        return None;
    }
    Some(Point::new(f64::from(position.x), f64::from(position.y)))
}

/// True while a program confines the cursor to less than the virtual desktop, as a game's
/// mouse-look does; false when Windows cannot say.
pub fn pointer_confined() -> bool {
    let mut clip = RECT::default();
    // SAFETY: the writable RECT lives through this read-only call; no hook or state is installed.
    if unsafe { GetClipCursor(&mut clip) } == 0 {
        return false;
    }
    current_virtual_desktop().is_ok_and(|desktop| confines(clip, desktop))
}

/// `clip` uses Windows' exclusive right and bottom, as the desktop's left plus width does.
fn confines(clip: RECT, desktop: VirtualDesktop) -> bool {
    let right = i64::from(desktop.left) + i64::from(desktop.width);
    let bottom = i64::from(desktop.top) + i64::from(desktop.height);
    clip.left > desktop.left
        || clip.top > desktop.top
        || i64::from(clip.right) < right
        || i64::from(clip.bottom) < bottom
}

/// The user's double-click interval, or None when Windows reports none.
pub fn double_click_interval() -> Option<Duration> {
    // SAFETY: this read takes no pointers and has no preconditions.
    let millis = unsafe { GetDoubleClickTime() };
    (millis != 0).then_some(Duration::from_millis(u64::from(millis)))
}

/// How often the hook thread asks Windows whether a press held since capture start is still down.
const HELD_RECHECK_INTERVAL: Duration = Duration::from_secs(1);

/// Mouse buttons by the virtual key `GetAsyncKeyState` reads them under.
const BUTTON_VIRTUAL_KEYS: [(u32, MouseButton); 5] = [
    (1, MouseButton::Left),
    (2, MouseButton::Right),
    (4, MouseButton::Middle),
    (5, MouseButton::Back),
    (6, MouseButton::Forward),
];

struct Shared {
    origin: Instant,
    generation: u64,
    stop: CaptureStop,
    ready: AtomicBool,
    /// What keeps `ready` false, as the hook thread last published it.
    blocking: Mutex<Vec<HeldInput>>,
    progress_ms: AtomicU64,
    allows_suppression: bool,
    device_removed: AtomicBool,
    revocation: RevocationSignal,
}

enum CaptureMode {
    Session(TakeBackGate),
    Diagnostic(Duration),
}

/// What the hook thread's callback state takes ownership of when capture starts.
struct CallbackParts {
    producer: CaptureProducer,
    physical: PhysicalCapture,
    take_back: Option<TakeBackGate>,
}

/// The caller must validate the authenticated peer and topology before a session capture.
/// Dropping this owner stops forwarding. Only already-suppressed presses may keep draining.
pub struct NativeCapture {
    shared: Arc<Shared>,
    consumer: CaptureConsumer,
    worker: Option<JoinHandle<Result<(), NativeCaptureError>>>,
    control: ControlWriter,
    completion: Option<Result<(), NativeCaptureError>>,
}

impl NativeCapture {
    /// Physical input while `gate`'s floor is Receiving takes this computer back.
    pub fn start_for_session(
        generation: u64,
        revocation: RevocationSignal,
        permit: CapturePermit,
        gate: TakeBackGate,
    ) -> Result<Self, NativeCaptureError> {
        Self::start(generation, revocation, permit, CaptureMode::Session(gate))
    }

    /// Claims native input for a passive, bounded capture that never suppresses or takes back.
    pub fn start_diagnostic(duration: Duration) -> Result<Self, NativeCaptureError> {
        if duration.is_zero() || duration > Duration::from_secs(30) {
            return Err(NativeCaptureError::InvalidDuration);
        }
        let (permit, injection) = NativeSessionClaim::claim()
            .ok_or(NativeCaptureError::AlreadyActive)?
            .split();
        drop(injection);
        Self::start(
            1,
            RevocationSignal::default(),
            permit,
            CaptureMode::Diagnostic(duration),
        )
    }

    fn start(
        generation: u64,
        revocation: RevocationSignal,
        permit: CapturePermit,
        mode: CaptureMode,
    ) -> Result<Self, NativeCaptureError> {
        if generation == 0 || revocation.is_stopping() {
            return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
        }
        if ACTIVE
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(NativeCaptureError::AlreadyActive);
        }
        let ownership = match RawCaptureOwnership::claim() {
            Ok(ownership) => ownership,
            Err(_) => {
                ACTIVE.store(false, Ordering::Release);
                return Err(NativeCaptureError::AlreadyActive);
            }
        };
        let stop = CaptureStop::default();
        let (producer, consumer) = capture_channel(stop.clone());
        let (control, control_reader) = control_channel();
        let (physical, take_back, duration) = match mode {
            CaptureMode::Session(gate) => (
                PhysicalCapture::new(Duration::ZERO).with_take_back(gate.clone()),
                Some(gate),
                None,
            ),
            CaptureMode::Diagnostic(duration) => (
                PhysicalCapture::new_passive(Duration::ZERO),
                None,
                Some(duration),
            ),
        };
        let parts = CallbackParts {
            producer,
            physical,
            take_back,
        };
        let shared = Arc::new(Shared {
            origin: Instant::now(),
            generation,
            stop,
            ready: AtomicBool::new(false),
            blocking: Mutex::new(Vec::new()),
            progress_ms: AtomicU64::new(0),
            allows_suppression: duration.is_none(),
            device_removed: AtomicBool::new(false),
            revocation: revocation.clone(),
        });
        let thread_shared = shared.clone();
        let spawn_failure_revocation = revocation.clone();
        let (started_tx, started_rx) = mpsc::sync_channel(1);
        let worker = match thread::Builder::new()
            .name("monhop-capture".into())
            .spawn(move || {
                if let Err(code) = crate::threads::mark_time_sensitive() {
                    log::warn!("native capture keeps normal priority (code {code})");
                }
                let wake_after_cleanup = revocation.clone();
                let result = {
                    // Held through final local release retries, so no later session can claim
                    // native input while this capture still owes cleanup.
                    let _permit = permit;
                    struct ActiveGuard;
                    impl Drop for ActiveGuard {
                        fn drop(&mut self) {
                            ACTIVE.store(false, Ordering::Release);
                        }
                    }
                    let _active = ActiveGuard;
                    let mut ownership = ownership;
                    let result = run(
                        thread_shared.clone(),
                        parts,
                        control_reader,
                        revocation,
                        duration,
                        started_tx,
                        &mut ownership,
                    );
                    if let Err(error) = &result {
                        log::warn!("native capture worker failed: {error:?}");
                        thread_shared.stop.stop(StopReason::NativeFailure);
                    }
                    result
                };
                if thread_shared.stop.reason() == Some(StopReason::Requested) {
                    log::info!("native capture stopped as requested");
                }
                if wake_after_cleanup.is_revoked() {
                    wake_after_cleanup.revoke();
                }
                result
            }) {
            Ok(worker) => worker,
            Err(error) => {
                log::warn!("native capture worker could not start: {error}");
                ACTIVE.store(false, Ordering::Release);
                spawn_failure_revocation.mark_revoked_without_wake();
                spawn_failure_revocation.revoke();
                return Err(NativeCaptureError::StartFailed);
            }
        };
        let owner = Self {
            shared,
            consumer,
            worker: Some(worker),
            control,
            completion: None,
        };
        let error = match started_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => return Ok(owner),
            Ok(Err(error)) => error,
            Err(mpsc::RecvTimeoutError::Timeout) => NativeCaptureError::StartupTimeout,
            Err(mpsc::RecvTimeoutError::Disconnected) => NativeCaptureError::StartFailed,
        };
        // Recorded before `owner` drops: its own stop reads as requested and keeps the session.
        owner.shared.stop.stop(stop_reason(error));
        Err(error)
    }

    pub fn try_next_event(&mut self) -> Result<Option<CapturedEvent>, StopReason> {
        self.consumer.try_pop_tagged()
    }

    /// False while a key or button held at capture start keeps suppression refused.
    pub fn is_ready_for_suppression(&self) -> bool {
        self.shared.allows_suppression && self.shared.ready.load(Ordering::Acquire)
    }

    /// The presses held since capture start that still refuse suppression; empty once allowed.
    /// Up to one recheck interval stale after a physical release.
    pub fn blocking_presses(&self) -> Vec<HeldInput> {
        if !self.shared.allows_suppression || self.shared.ready.load(Ordering::Acquire) {
            return Vec::new();
        }
        self.shared
            .blocking
            .lock()
            .map(|blocking| blocking.clone())
            .unwrap_or_default()
    }

    /// Runs `waker` on the hook thread after every queued event; see `CaptureConsumer::set_waker`.
    pub fn set_waker(&self, waker: std::sync::Arc<dyn Fn() + Send + Sync>) -> bool {
        self.consumer.set_waker(waker)
    }

    pub fn renew_suppression(
        &mut self,
        generation: u64,
        ttl: Duration,
    ) -> Result<u64, NativeCaptureError> {
        if !self.shared.allows_suppression || !self.shared.ready.load(Ordering::Acquire) {
            return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
        }
        let age = self
            .shared
            .origin
            .elapsed()
            .as_millis()
            .saturating_sub(u128::from(self.shared.progress_ms.load(Ordering::Acquire)));
        if age >= 60 {
            self.shared.stop.stop(StopReason::NativeFailure);
            return Err(NativeCaptureError::Stopped(StopReason::NativeFailure));
        }
        if ttl.is_zero() || ttl > MAX_SUPPRESSION_TTL {
            self.shared.stop.stop(StopReason::InvalidInput);
            return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
        }
        let deadline = self
            .shared
            .origin
            .elapsed()
            .checked_add(ttl)
            .ok_or(NativeCaptureError::Stopped(StopReason::InvalidInput))?;
        self.submit_control(generation, CaptureCommand::RemoteUntil(deadline))
    }

    /// Requests an atomic transfer of locally delivered held input before remote capture begins.
    pub fn activate_remote(
        &mut self,
        generation: u64,
        ttl: Duration,
    ) -> Result<u64, NativeCaptureError> {
        if !self.shared.allows_suppression || !self.shared.ready.load(Ordering::Acquire) {
            return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
        }
        if ttl.is_zero() || ttl > MAX_SUPPRESSION_TTL {
            self.shared.stop.stop(StopReason::InvalidInput);
            return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
        }
        let deadline = self
            .shared
            .origin
            .elapsed()
            .checked_add(ttl)
            .ok_or(NativeCaptureError::Stopped(StopReason::InvalidInput))?;
        self.submit_control(generation, CaptureCommand::ActivateRemote { deadline })
    }

    pub fn restore_local(&mut self, generation: u64) -> Result<u64, NativeCaptureError> {
        self.submit_control(generation, CaptureCommand::Local)
    }

    /// Requests an atomic local cursor placement and held-input restoration on the capture thread.
    pub fn restore_local_at(
        &mut self,
        generation: u64,
        position: Point,
    ) -> Result<u64, NativeCaptureError> {
        self.submit_control(generation, CaptureCommand::LocalAt(position))
    }

    fn submit_control(
        &mut self,
        generation: u64,
        command: CaptureCommand,
    ) -> Result<u64, NativeCaptureError> {
        latch_session_stop(&self.shared);
        if generation != self.shared.generation {
            self.shared.stop.stop(StopReason::InvalidInput);
        }
        if let Some(reason) = self.shared.stop.reason() {
            return Err(NativeCaptureError::Stopped(reason));
        }
        self.control.submit(command).map_err(|error| match error {
            ControlError::Pending => NativeCaptureError::ControlPending,
            ControlError::Failed => self
                .shared
                .stop
                .reason()
                .map(NativeCaptureError::Stopped)
                .unwrap_or(NativeCaptureError::ControlFailed),
            ControlError::Exhausted
            | ControlError::InvalidDeadline
            | ControlError::InvalidPoint => {
                self.shared.stop.stop(StopReason::InvalidInput);
                NativeCaptureError::Stopped(StopReason::InvalidInput)
            }
        })
    }

    pub fn completed_control_revision(&self) -> Result<u64, ControlError> {
        self.control.completed_revision()
    }

    pub fn stop_reason(&self) -> Option<StopReason> {
        self.shared.stop.reason()
    }

    pub fn request_stop(&self) {
        self.shared.stop.stop(StopReason::Requested);
    }

    pub fn is_finished(&self) -> bool {
        self.worker.as_ref().is_none_or(JoinHandle::is_finished)
    }

    /// Never waits on a held physical key. The caller can poll until terminal draining finishes.
    pub fn finish(&mut self) -> Result<(), NativeCaptureError> {
        self.request_stop();
        if !self.is_finished() {
            return Err(NativeCaptureError::CleanupPending);
        }
        if let Some(worker) = self.worker.take() {
            self.completion = Some(
                worker
                    .join()
                    .unwrap_or(Err(NativeCaptureError::WorkerPanicked)),
            );
        }
        self.completion.unwrap_or(Ok(()))
    }
}

impl Drop for NativeCapture {
    fn drop(&mut self) {
        self.request_stop();
    }
}

struct CallbackState {
    shared: Arc<Shared>,
    producer: CaptureProducer,
    physical: PhysicalCapture,
    take_back: Option<TakeBackGate>,
    lease: SuppressionLease,
    route_remote: bool,
    press_revision: u64,
    ignored: IgnoredInputCounts,
    held_virtual_keys: [Option<u32>; 256],
    unsupported_presses_seen: [bool; 256],
    /// Presses held since capture start that the previous recheck trusted as up.
    read_up_last_time: Vec<HeldInput>,
    /// The user's pointer settings, read at capture start and at each crossing onto another
    /// computer.
    ballistics: Ballistics,
    /// Hook moves sent to another computer and the raw samples that settle them.
    motion: RemoteMotion,
}

#[derive(Default)]
struct IgnoredInputCounts {
    unsupported_events: u64,
    unsourced_motion_samples: u64,
    unmapped_held_keys: u64,
    recovered_releases: u64,
    released_by_other_programs: u64,
}

impl Drop for CallbackState {
    fn drop(&mut self) {
        log::info!(
            "ignored {} unsupported events, {} unsourced motion samples, {} unmapped held keys; recovered {} releases; {} presses ended by another program's release",
            self.ignored.unsupported_events,
            self.ignored.unsourced_motion_samples,
            self.ignored.unmapped_held_keys,
            self.ignored.recovered_releases,
            self.ignored.released_by_other_programs,
        );
        log::info!("{}", self.motion.summary(self.shared.origin.elapsed()));
    }
}

thread_local! {
    static CALLBACK: RefCell<Option<CallbackState>> = const { RefCell::new(None) };
    static CALLBACK_STOP: RefCell<Option<CaptureStop>> = const { RefCell::new(None) };
    static CALLBACK_FAILURE: Cell<Option<CallbackFailure>> = const { Cell::new(None) };
    static CALLBACK_SITE: Cell<Option<u32>> = const { Cell::new(None) };
    static CALLBACK_REENTRY: Cell<Option<(Option<u32>, u32)>> = const { Cell::new(None) };
    /// Set by `window_proc`; the loop turns it into a suspicion and does the rereads.
    static DISPLAY_CHANGE_SEEN: Cell<bool> = const { Cell::new(false) };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CallbackFailure {
    ReentrantCallback,
    CallbackPanicked,
    DisplayChanged,
    PowerBroadcast(usize),
    RawInputRead,
}

impl CallbackFailure {
    const fn stop_reason(self) -> StopReason {
        match self {
            Self::DisplayChanged => StopReason::DisplaysChanged,
            _ => StopReason::NativeFailure,
        }
    }
}

#[track_caller]
fn latch_failure(failure: CallbackFailure) {
    let stop = CALLBACK_STOP.with(|slot| slot.try_borrow().ok().and_then(|slot| slot.clone()));
    if let Some(stop) = stop {
        CALLBACK_FAILURE.with(|first| {
            if first.get().is_none() {
                first.set(Some(failure));
            }
        });
        stop.stop(failure.stop_reason());
    }
}

fn latch_session_stop(shared: &Shared) {
    if shared.revocation.is_stopping() {
        shared.stop.stop(StopReason::Requested);
    }
}

fn propagate_capture_stop(shared: &Shared, wake_attempted: &mut bool) {
    if !shared.stop.is_stopped() {
        return;
    }
    // CaptureStop already blocks input; this soft stop runs no waker and keeps the close's socket.
    // A requested stop stays off the signal, which the endpoint reuses for the next session.
    if let Some(reason) = shared.stop.request_session_stop(&shared.revocation) {
        log::warn!(
            "native capture stopped: {reason:?} at {}; callback failure: {:?}; callback sites (active, incoming): {:?}; requesting session stop",
            shared.stop.origin().map_or_else(
                || "?".to_owned(),
                |at| format!("{}:{}", at.file(), at.line())
            ),
            CALLBACK_FAILURE.get(),
            CALLBACK_REENTRY.get(),
        );
    }
    if shared.revocation.is_revoked() && !*wake_attempted {
        // A hard safety stop must wake observers even while suppressed presses drain.
        *wake_attempted = dispatch_revocation_wake(&shared.revocation);
    }
}

fn startup_environment_error(ordinary_desktop_active: bool) -> Option<NativeCaptureError> {
    (!ordinary_desktop_active).then_some(NativeCaptureError::DesktopUnavailable)
}

fn startup_completion_error(
    previous_stop: Option<StopReason>,
    environment: impl FnOnce() -> Option<NativeCaptureError>,
    later_stop: impl FnOnce() -> Option<StopReason>,
) -> Option<NativeCaptureError> {
    if let Some(reason) = previous_stop {
        return Some(NativeCaptureError::Stopped(reason));
    }
    environment().or_else(|| later_stop().map(NativeCaptureError::Stopped))
}

#[track_caller]
fn with_callback(action: impl FnOnce(&mut CallbackState) -> bool) -> bool {
    let incoming = std::panic::Location::caller().line();
    let result = catch_unwind(AssertUnwindSafe(|| {
        CALLBACK.with(|slot| {
            let Ok(mut slot) = slot.try_borrow_mut() else {
                if CALLBACK_REENTRY.get().is_none() {
                    CALLBACK_REENTRY.set(Some((CALLBACK_SITE.get(), incoming)));
                }
                latch_failure(CallbackFailure::ReentrantCallback);
                return false;
            };
            struct SiteGuard(Option<u32>);
            impl Drop for SiteGuard {
                fn drop(&mut self) {
                    CALLBACK_SITE.set(self.0);
                }
            }
            let _site = SiteGuard(CALLBACK_SITE.replace(Some(incoming)));
            slot.as_mut().is_some_and(action)
        })
    }));
    match result {
        Ok(result) => result,
        Err(payload) => {
            std::mem::forget(payload);
            latch_failure(CallbackFailure::CallbackPanicked);
            false
        }
    }
}

impl CallbackState {
    fn remote(&mut self) -> bool {
        latch_session_stop(&self.shared);
        self.lease.is_suppressing(self.shared.origin.elapsed())
    }

    fn renew_remote(
        &mut self,
        deadline: Duration,
        now: Duration,
    ) -> Result<(), NativeCaptureError> {
        if !self.route_remote || !self.physical.is_ready_for_suppression() {
            return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
        }
        self.renew_until(deadline, now)
    }

    fn restore_local(&mut self, revision: u64, now: Duration) -> Result<(), NativeCaptureError> {
        self.release_lease(now)?;
        self.publish_route(revision, false)
    }

    fn renew_until(&mut self, deadline: Duration, now: Duration) -> Result<(), NativeCaptureError> {
        let ttl = deadline
            .checked_sub(now)
            .filter(|ttl| !ttl.is_zero())
            .ok_or(NativeCaptureError::Stopped(StopReason::LeaseExpired))?;
        self.lease
            .renew(self.shared.generation, now, ttl)
            .map_err(NativeCaptureError::Stopped)
    }

    fn release_lease(&mut self, now: Duration) -> Result<(), NativeCaptureError> {
        self.lease
            .release(self.shared.generation, now)
            .map_err(NativeCaptureError::Stopped)
    }

    fn release_injected(&mut self) -> Result<(), NativeCaptureError> {
        let plan = self.physical.release_injected_plan();
        for transfer in plan.iter() {
            match catch_unwind(AssertUnwindSafe(|| send_local_transfer(transfer))) {
                Ok(Ok(())) => self.physical.apply_transfer_success(transfer),
                Ok(Err(error)) => return Err(error),
                Err(payload) => {
                    std::mem::forget(payload);
                    return Err(NativeCaptureError::Stopped(StopReason::NativeFailure));
                }
            }
        }
        Ok(())
    }

    fn publish_route(&mut self, revision: u64, remote: bool) -> Result<(), NativeCaptureError> {
        if remote == self.route_remote {
            return Ok(());
        }
        let event = CapturedEvent {
            event: CaptureEvent::RouteChanged { remote, revision },
            routing_revision: revision,
            remote,
            floor_generation: self
                .take_back
                .as_ref()
                .map_or(0, |gate| gate.floor().snapshot().generation),
        };
        self.producer
            .try_push_tagged(event)
            .map_err(NativeCaptureError::Stopped)?;
        self.route_remote = remote;
        self.physical.set_routing_revision(revision);
        Ok(())
    }

    fn event(&mut self, event: CaptureEvent) -> bool {
        self.event_with_travel(event, None)
    }

    fn event_with_travel(&mut self, event: CaptureEvent, travel: Option<(f64, f64)>) -> bool {
        match event {
            CaptureEvent::Key { usage, pressed, .. } => {
                crate::physical_presses::note_key(usage, pressed);
            }
            CaptureEvent::Button {
                button, pressed, ..
            } => crate::physical_presses::note_button(button, pressed),
            _ => {}
        }
        if matches!(
            event,
            CaptureEvent::Key { .. } | CaptureEvent::Button { .. }
        ) {
            match self.press_revision.checked_add(1) {
                Some(revision) => self.press_revision = revision,
                None => self.shared.stop.stop(StopReason::NativeFailure),
            }
        }
        let now = self.shared.origin.elapsed();
        let remote = self.remote();
        let result = self.physical.process_with_travel(
            event,
            travel,
            remote,
            now,
            &mut self.producer,
            &self.shared.stop,
        );
        self.shared
            .ready
            .store(self.physical.is_ready_for_suppression(), Ordering::Release);
        result
    }

    /// The low-level hook is the only point that can withhold before delivery, so it measures a
    /// physical move's travel from `cursor_before`, read only while take-back can fire or the move
    /// is withheld for another computer. A withheld move's travel is the pixels Windows would have
    /// moved it, unclipped by the desktop's edges, and is sent at once instead of its position.
    fn hook_mouse(
        &mut self,
        decoded: DecodedInput,
        cursor_before: impl FnOnce() -> Option<Point>,
        pen_or_touch: bool,
    ) -> bool {
        let DecodedInput::Event(event @ CaptureEvent::AbsoluteMotion { x, y }) = decoded else {
            return self.decoded(decoded);
        };
        let receiving = self
            .take_back
            .as_ref()
            .is_some_and(|gate| gate.floor().snapshot().state == FloorState::Receiving);
        // Pen and touch positions jump to the contact, so they never predict relative motion.
        let withheld = !receiving && !pen_or_touch && self.suppresses_as_remote();
        let travel = (receiving || withheld)
            .then(cursor_before)
            .flatten()
            .map(|before| (f64::from(x) - before.x, f64::from(y) - before.y));
        let now = self.shared.origin.elapsed();
        if let Some((dx, dy)) = self.motion.hook_move(travel.filter(|_| withheld), now) {
            return self.event(CaptureEvent::LogicalRelativeMotion { dx, dy });
        }
        self.event_with_travel(event, travel.filter(|_| receiving))
    }

    /// Whether the physical ledger would suppress a move now as one for another computer.
    fn suppresses_as_remote(&mut self) -> bool {
        self.remote() && self.physical.is_ready_for_suppression() && !self.shared.stop.is_stopped()
    }

    fn decoded(&mut self, event: DecodedInput) -> bool {
        match event {
            DecodedInput::Ignored => false,
            DecodedInput::Unsupported => {
                self.ignored.unsupported_events = self.ignored.unsupported_events.saturating_add(1);
                false
            }
            DecodedInput::Malformed => {
                self.shared.stop.stop(StopReason::InvalidInput);
                false
            }
            DecodedInput::Event(event) => self.event(event),
        }
    }

    fn keyboard(
        &mut self,
        message: u32,
        virtual_key: u32,
        scan_code: u32,
        flags: u32,
        extra_info: usize,
    ) -> bool {
        if is_other_programs_release(flags, extra_info) {
            let virtual_key = sided_virtual_key(virtual_key, scan_code, flags);
            self.end_presses_released_by_another_program(virtual_key);
            return false;
        }
        let decoded = decode_keyboard(message, virtual_key, scan_code, flags, extra_info);
        match decoded {
            DecodedInput::Event(CaptureEvent::Key { usage, pressed, .. }) => {
                self.held_virtual_keys[usize::from(usage.0)] = pressed.then_some(virtual_key);
            }
            DecodedInput::Unsupported if flags & LLKHF_UP != 0 => {
                // Recover only a physical release with one known press. Enter and keypad Enter
                // can share a virtual key, so an ambiguous release must still stop safely.
                let mut held = self
                    .held_virtual_keys
                    .iter()
                    .enumerate()
                    .filter(|(_, key)| **key == Some(virtual_key));
                if let Some((usage, _)) = held.next() {
                    if held.next().is_some()
                        || self
                            .unsupported_presses_seen
                            .get(virtual_key as usize)
                            .copied()
                            .unwrap_or(true)
                    {
                        return self.decoded(DecodedInput::Malformed);
                    }
                    self.ignored.recovered_releases =
                        self.ignored.recovered_releases.saturating_add(1);
                    return self.end_held_press(usage);
                }
            }
            DecodedInput::Unsupported => self.mark_unsupported_press(virtual_key),
            _ => {}
        }
        self.decoded(decoded)
    }

    /// Ends `usage`'s press, whose physical release never reached the hook.
    fn end_held_press(&mut self, usage: usize) -> bool {
        self.held_virtual_keys[usage] = None;
        self.event(CaptureEvent::Key {
            usage: monhop_core::HidUsage(usage as u16),
            pressed: false,
            repeat: false,
            modifiers: monhop_core::ModifierState(0),
        })
    }

    /// Windows reads a key up once another program's injected release passes, as when an earlier
    /// hook swaps the physical release for its own. Held on, the press would cross with the pointer.
    fn end_presses_released_by_another_program(&mut self, virtual_key: u32) {
        while let Some(usage) = self
            .held_virtual_keys
            .iter()
            .position(|key| *key == Some(virtual_key))
        {
            self.ignored.released_by_other_programs =
                self.ignored.released_by_other_programs.saturating_add(1);
            self.end_held_press(usage);
        }
    }

    fn mark_unsupported_press(&mut self, virtual_key: u32) {
        // Keep ambiguity for the capture lifetime: repeats and overlapping unmapped keys cannot
        // be distinguished by virtual key, so an observed release cannot safely clear it.
        if let Some(seen) = self.unsupported_presses_seen.get_mut(virtual_key as usize) {
            *seen = true;
        }
    }

    fn raw_mouse(&mut self, raw: &RAWINPUT) {
        if raw.header.dwType != RIM_TYPEMOUSE {
            return;
        }
        // SAFETY: the reported RAWINPUT type selects the initialized mouse union member.
        let mouse = unsafe { raw.data.mouse };
        if mouse.ulExtraInformation == MONHOP_INJECTED_MARKER as u32 {
            return;
        }
        // These samples cannot supply physical relative motion. Local emergency escape still runs
        // through the keyboard hook and worker timer if the remote pointer cannot move.
        if raw.header.hDevice.is_null() || mouse.usFlags & 1 != 0 {
            self.ignored.unsourced_motion_samples =
                self.ignored.unsourced_motion_samples.saturating_add(1);
            self.motion.unsourced();
            return;
        }
        // WM_INPUT arrives too late to withhold; hook_mouse withholds the same movement.
        if mouse.lLastX != 0 || mouse.lLastY != 0 {
            let now = self.shared.origin.elapsed();
            match self
                .motion
                .raw(mouse.lLastX, mouse.lLastY, &mut self.ballistics, now)
            {
                RawMotion::Whole { dx, dy, gain } => {
                    self.event(CaptureEvent::RelativeMotion { dx, dy, gain });
                }
                RawMotion::Correction { dx, dy } => {
                    self.event(CaptureEvent::LogicalRelativeMotion { dx, dy });
                }
                RawMotion::Covered => {}
            }
        }
    }

    /// Sends overshoot still owed once the hand rests. Waits out a held press, where motion can
    /// read as a drag on the other computer.
    fn settle_motion(&mut self, now: Duration) {
        if self.physical.has_suppressed_presses() {
            return;
        }
        if let Some((dx, dy)) = self.motion.settle(now) {
            self.event(CaptureEvent::LogicalRelativeMotion { dx, dy });
        }
    }

    fn seed_held_key(&mut self, virtual_key: u32, scan: u32) {
        // Reuse hook decoding so Pause cannot seed NumLock or an unsupported E1 sequence.
        let flags = match scan >> 8 {
            0 => 0,
            0xe0 => 1,
            _ => {
                self.ignored.unmapped_held_keys = self.ignored.unmapped_held_keys.saturating_add(1);
                self.mark_unsupported_press(virtual_key);
                return;
            }
        };
        if let DecodedInput::Event(CaptureEvent::Key { usage, .. }) =
            decode_keyboard(WM_KEYDOWN, virtual_key, scan & 0xff, flags, 0)
        {
            self.physical.seed_locally_held_key(usage);
            self.held_virtual_keys[usize::from(usage.0)] = Some(virtual_key);
        } else {
            self.ignored.unmapped_held_keys = self.ignored.unmapped_held_keys.saturating_add(1);
            self.mark_unsupported_press(virtual_key);
        }
    }

    /// Seeds every key and button `is_down` reads as held at capture start, then publishes.
    fn seed_from(&mut self, is_down: impl Fn(u32) -> bool) {
        // The generic Shift, Ctrl and Alt keys alias their left and right keys, seeded instead.
        for virtual_key in (8..=254).filter(|key| !matches!(key, 0x10..=0x12)) {
            if is_down(virtual_key) {
                // SAFETY: MAPVK_VK_TO_VSC_EX preserves the extended scan-code prefix.
                let scan = unsafe { MapVirtualKeyW(virtual_key, MAPVK_VK_TO_VSC_EX) };
                self.seed_held_key(virtual_key, scan);
            }
        }
        for (virtual_key, button) in BUTTON_VIRTUAL_KEYS {
            if is_down(virtual_key) {
                self.physical.seed_locally_held_button(button);
            }
        }
        self.publish_blocking();
    }

    /// Forgets each press held since capture start that `read` reported up on two consecutive
    /// rechecks: its release was injected or lost, so no physical release will reach the hook to
    /// clear it. A press read down or unknown in between stays, so a key held through capture
    /// start is never suppressed half-way.
    fn recheck_initially_held(&mut self, read: impl Fn(u32) -> KeyRead) -> usize {
        let held: Vec<HeldInput> = self.physical.initially_held().collect();
        let mut up_now = Vec::new();
        let mut forgotten = 0;
        for press in held {
            let virtual_key = match press {
                HeldInput::Key(usage) => self.held_virtual_keys[usize::from(usage.0)],
                HeldInput::Button(button) => BUTTON_VIRTUAL_KEYS
                    .iter()
                    .find(|(_, candidate)| *candidate == button)
                    .map(|(key, _)| *key),
            };
            let Some(virtual_key) = virtual_key else {
                continue;
            };
            match read(virtual_key) {
                KeyRead::Up if self.read_up_last_time.contains(&press) => {
                    if self.physical.forget_initially_held(press) {
                        if let HeldInput::Key(usage) = press {
                            self.held_virtual_keys[usize::from(usage.0)] = None;
                        }
                        // A hold the hook saw but whose release it missed would otherwise hide a
                        // later dropped release of this key from the injector's readback.
                        crate::physical_presses::clear(press);
                        forgotten += 1;
                    }
                }
                KeyRead::Up => up_now.push(press),
                KeyRead::Down | KeyRead::Unknown => {}
            }
        }
        self.read_up_last_time = up_now;
        self.publish_blocking();
        forgotten
    }

    fn publish_blocking(&self) {
        if let Ok(mut blocking) = self.shared.blocking.lock() {
            blocking.clear();
            blocking.extend(self.physical.initially_held());
        }
        self.shared
            .ready
            .store(self.physical.is_ready_for_suppression(), Ordering::Release);
    }
}

/// One key-state read for a recheck. Windows reads every key up while another desktop has the
/// input (UAC, the lock screen), so a read is only trusted on the ordinary desktop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum KeyRead {
    Down,
    Up,
    Unknown,
}

/// `virtual_key`'s state, trusted only if the ordinary desktop had the input before and after the
/// read: OpenInputDesktop names another desktop, or fails, while a secure desktop has it.
fn trusted_key_state(virtual_key: u32) -> KeyRead {
    let before = read_is_trustworthy();
    let down = key_state_down(virtual_key);
    classify_read(before, down, read_is_trustworthy())
}

/// A key-state read reflects the keyboard only on the ordinary desktop with a foreground this
/// process may read; an elevated foreground also reads every key up.
fn read_is_trustworthy() -> bool {
    ordinary_desktop_is_active() && crate::desktop_state::foreground_is_readable()
}

/// A read counts only if it was trustworthy both before and after it was taken.
fn classify_read(trusted_before: bool, down: bool, trusted_after: bool) -> KeyRead {
    match (trusted_before && trusted_after, down) {
        (false, _) => KeyRead::Unknown,
        (true, true) => KeyRead::Down,
        (true, false) => KeyRead::Up,
    }
}

/// Whether Windows' key state reads `virtual_key` down.
fn key_state_down(virtual_key: u32) -> bool {
    // SAFETY: reads the current key state without input effects.
    let state = unsafe { GetAsyncKeyState(virtual_key as i32) };
    state < 0
}

fn control_state<T>(
    action: impl FnOnce(&mut CallbackState) -> Result<T, NativeCaptureError>,
) -> Result<T, NativeCaptureError> {
    let mut result = Err(NativeCaptureError::Stopped(StopReason::NativeFailure));
    with_callback(|state| {
        result = action(state);
        false
    });
    result
}

fn check_control_live(shared: &Shared) -> Result<(), NativeCaptureError> {
    latch_session_stop(shared);
    match shared.stop.reason() {
        Some(reason) => Err(NativeCaptureError::Stopped(reason)),
        None => Ok(()),
    }
}

fn apply_control(revision: u64, command: CaptureCommand) -> ControlCompletion {
    apply_control_with(revision, command, place_local_cursor, send_local_transfer)
}

fn apply_control_with(
    revision: u64,
    command: CaptureCommand,
    place: impl FnOnce(Point) -> Result<(), NativeCaptureError>,
    mut transfer: impl FnMut(LocalTransfer) -> Result<(), NativeCaptureError>,
) -> ControlCompletion {
    let Ok(shared) = control_state(|state| Ok(state.shared.clone())) else {
        return ControlCompletion::Failed;
    };
    let result = (|| {
        check_control_live(&shared)?;
        if matches!(command, CaptureCommand::ActivateRemote { .. }) {
            control_state(|state| {
                if state.route_remote || !state.physical.is_ready_for_suppression() {
                    return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
                }
                Ok(())
            })?;
        }
        if let CaptureCommand::LocalAt(position) = command {
            // SendInput can dispatch physical hooks synchronously. Never hold CALLBACK across it.
            timed("placing the cursor", || place(position))
                .map_err(|error| control_step_failed("placing the cursor", error))?;
        }
        let target = match command {
            CaptureCommand::ActivateRemote { .. } => Some(true),
            CaptureCommand::LocalAt(_) => Some(false),
            _ => None,
        };
        if let Some(remote) = target {
            timed("handing held input over", || {
                apply_handoff(&shared, remote, &mut transfer)
            })
            .map_err(|error| control_step_failed("handing held input over", error))?;
        }
        check_control_live(&shared)?;
        control_state(|state| {
            latch_session_stop(&shared);
            if let Some(reason) = shared.stop.reason() {
                return Err(NativeCaptureError::Stopped(reason));
            }
            let now = shared.origin.elapsed();
            match command {
                CaptureCommand::ActivateRemote { deadline } => {
                    state.renew_until(deadline, now)?;
                    state.publish_route(revision, true)
                }
                CaptureCommand::RemoteUntil(deadline) => state.renew_remote(deadline, now),
                CaptureCommand::LocalAt(_) | CaptureCommand::Local => {
                    state.restore_local(revision, now)
                }
            }
        })
        .map_err(|error| control_step_failed("switching the input route", error))
    })();
    if let Err(error) = result {
        shared.stop.stop(stop_reason(error));
        return ControlCompletion::Failed;
    }
    if shared.stop.is_stopped() {
        ControlCompletion::Failed
    } else {
        ControlCompletion::Applied
    }
}

fn apply_handoff(
    shared: &Shared,
    remote: bool,
    send: &mut impl FnMut(LocalTransfer) -> Result<(), NativeCaptureError>,
) -> Result<(), NativeCaptureError> {
    // A hook can run before or after our injected effect inside SendInput. After physical
    // press activity, establish a quiet release before replanning from the current ledger.
    let mut pending_release = None;
    for _ in 0..512 {
        let next = if let Some(release) = pending_release.take() {
            release
        } else {
            check_control_live(shared)?;
            let next =
                control_state(|state| Ok(state.physical.handoff_plan(remote).iter().next()))?;
            let Some(next) = next else { return Ok(()) };
            next
        };
        let before = control_state(|state| Ok(state.press_revision))?;
        send(next)?;
        pending_release = control_state(|state| {
            let raced = state.press_revision != before;
            let pressed = matches!(
                next,
                LocalTransfer::Key { pressed: true, .. }
                    | LocalTransfer::Button { pressed: true, .. }
            );
            let compensate =
                raced || pressed && (shared.revocation.is_stopping() || shared.stop.is_stopped());
            state.physical.apply_transfer_success(next);
            if !compensate {
                return Ok(None);
            }
            let (release, owed_down) = match next {
                LocalTransfer::Key { usage, .. } => (
                    LocalTransfer::Key {
                        usage,
                        pressed: false,
                    },
                    LocalTransfer::Key {
                        usage,
                        pressed: true,
                    },
                ),
                LocalTransfer::Button { button, .. } => (
                    LocalTransfer::Button {
                        button,
                        pressed: false,
                    },
                    LocalTransfer::Button {
                        button,
                        pressed: true,
                    },
                ),
            };
            // Unknown native ordering must retain a cleanup obligation even if retry fails.
            state.physical.apply_transfer_success(owed_down);
            Ok(Some(release))
        })?;
    }
    Err(NativeCaptureError::Stopped(StopReason::NativeFailure))
}

/// Names the control step behind a failure, which the stop reason alone cannot tell apart.
/// Runs `run` and names `step` in the log when it held the capture thread for `SLOW_STEP` or more.
fn timed<T>(step: &'static str, run: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let result = run();
    let held = started.elapsed();
    if held >= SLOW_STEP {
        log::warn!(
            "native capture: {step} held the capture thread for {} ms",
            held.as_millis()
        );
    }
    result
}

fn control_step_failed(step: &'static str, error: NativeCaptureError) -> NativeCaptureError {
    if error != NativeCaptureError::Stopped(StopReason::Requested) {
        log::warn!("native capture control failed while {step}: {error:?}");
    }
    error
}

fn stop_reason(error: NativeCaptureError) -> StopReason {
    match error {
        NativeCaptureError::Stopped(reason) => reason,
        _ => StopReason::NativeFailure,
    }
}

fn send_local_transfer(transfer: LocalTransfer) -> Result<(), NativeCaptureError> {
    let input = match transfer {
        LocalTransfer::Key { usage, pressed } => keyboard_transfer_input(usage, pressed)?,
        LocalTransfer::Button { button, pressed } => button_transfer_input(button, pressed),
    };
    // SAFETY: input is one initialized INPUT record with the exact native layout.
    let sent = unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) };
    if sent == 1 {
        Ok(())
    } else {
        Err(windows_error("SendInput held-input transfer"))
    }
}

fn keyboard_transfer_input(
    usage: monhop_core::HidUsage,
    pressed: bool,
) -> Result<INPUT, NativeCaptureError> {
    let scan_code = set1_from_hid_usage(usage)
        .map_err(|_| NativeCaptureError::Stopped(StopReason::InvalidInput))?;
    let mut flags = KEYEVENTF_SCANCODE;
    if scan_code.is_extended() {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if !pressed {
        flags |= KEYEVENTF_KEYUP;
    }
    Ok(INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0,
                wScan: u16::from(scan_code.make_code),
                dwFlags: flags,
                time: 0,
                dwExtraInfo: MONHOP_INJECTED_MARKER,
            },
        },
    })
}

fn button_transfer_input(button: MouseButton, pressed: bool) -> INPUT {
    let (flags, mouse_data) = match (button, pressed) {
        (MouseButton::Left, true) => (MOUSEEVENTF_LEFTDOWN, 0),
        (MouseButton::Left, false) => (MOUSEEVENTF_LEFTUP, 0),
        (MouseButton::Right, true) => (MOUSEEVENTF_RIGHTDOWN, 0),
        (MouseButton::Right, false) => (MOUSEEVENTF_RIGHTUP, 0),
        (MouseButton::Middle, true) => (MOUSEEVENTF_MIDDLEDOWN, 0),
        (MouseButton::Middle, false) => (MOUSEEVENTF_MIDDLEUP, 0),
        (MouseButton::Back, true) => (MOUSEEVENTF_XDOWN, u32::from(XBUTTON1)),
        (MouseButton::Back, false) => (MOUSEEVENTF_XUP, u32::from(XBUTTON1)),
        (MouseButton::Forward, true) => (MOUSEEVENTF_XDOWN, u32::from(XBUTTON2)),
        (MouseButton::Forward, false) => (MOUSEEVENTF_XUP, u32::from(XBUTTON2)),
    };
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: MONHOP_INJECTED_MARKER,
            },
        },
    }
}

fn place_local_cursor(position: Point) -> Result<(), NativeCaptureError> {
    if !ordinary_desktop_is_active() {
        return Err(NativeCaptureError::DesktopUnavailable);
    }
    let displays = crate::enumerate_displays(monhop_core::DeviceId([0; 16])).map_err(|error| {
        log::warn!("native capture could not list displays: {error:?}");
        NativeCaptureError::Stopped(StopReason::NativeFailure)
    })?;
    if !position.is_finite()
        || !displays
            .iter()
            .any(|display| display.bounds().contains(position))
    {
        return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
    }
    let desktop = current_virtual_desktop()?;
    let (x, y) = local_cursor_coordinates(position, desktop)?;
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: MONHOP_INJECTED_MARKER,
            },
        },
    };
    // SAFETY: input is one initialized, marked absolute virtual-desktop mouse record.
    if unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) } != 1 {
        return Err(windows_error("SendInput local cursor placement"));
    }
    Ok(())
}

fn current_virtual_desktop() -> Result<VirtualDesktop, NativeCaptureError> {
    // SAFETY: these metrics query the active virtual desktop without changing native state.
    let left = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    // SAFETY: these metrics query the active virtual desktop without changing native state.
    let top = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    // SAFETY: these metrics query the active virtual desktop without changing native state.
    let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    // SAFETY: these metrics query the active virtual desktop without changing native state.
    let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    let width =
        u32::try_from(width).map_err(|_| NativeCaptureError::Stopped(StopReason::NativeFailure))?;
    let height = u32::try_from(height)
        .map_err(|_| NativeCaptureError::Stopped(StopReason::NativeFailure))?;
    VirtualDesktop::new(left, top, width, height)
        .map_err(|_| NativeCaptureError::Stopped(StopReason::NativeFailure))
}

fn local_cursor_coordinates(
    position: Point,
    desktop: VirtualDesktop,
) -> Result<(i32, i32), NativeCaptureError> {
    let x = cursor_coordinate(position.x)?;
    let y = cursor_coordinate(position.y)?;
    absolute_send_input_coordinates(desktop, x, y)
        .map_err(|_| NativeCaptureError::Stopped(StopReason::InvalidInput))
}

fn cursor_coordinate(value: f64) -> Result<i32, NativeCaptureError> {
    let floored = value.floor();
    if !floored.is_finite() || floored < f64::from(i32::MIN) || floored > f64::from(i32::MAX) {
        return Err(NativeCaptureError::Stopped(StopReason::InvalidInput));
    }
    Ok(floored as i32)
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && lparam != 0 {
        // SAFETY: Windows supplies KBDLLHOOKSTRUCT for a nonnegative low-level hook callback.
        let key = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
        if is_injected_keyboard(key.flags, key.dwExtraInfo) {
            // Injected input always passes and is never admitted. Only another program's release
            // reaches callback state, never re-entrantly, as MonHop's own injections arrive.
            if is_other_programs_release(key.flags, key.dwExtraInfo) && callback_is_idle() {
                with_callback(|state| {
                    state.keyboard(
                        wparam as u32,
                        key.vkCode,
                        key.scanCode,
                        key.flags,
                        key.dwExtraInfo,
                    )
                });
            }
            // SAFETY: chaining uses the original hook arguments.
            return unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) };
        }
        if with_callback(|state| {
            state.keyboard(
                wparam as u32,
                key.vkCode,
                key.scanCode,
                key.flags,
                key.dwExtraInfo,
            )
        }) {
            return 1;
        }
    }
    // SAFETY: chaining uses the original hook arguments, including negative hook codes.
    unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) }
}

unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && lparam != 0 {
        // SAFETY: Windows supplies MSLLHOOKSTRUCT for a nonnegative low-level mouse hook.
        let mouse = unsafe { &*(lparam as *const MSLLHOOKSTRUCT) };
        if is_injected_mouse(mouse.flags, mouse.dwExtraInfo) {
            // SAFETY: injected input is never admitted or borrowed from callback-local state.
            return unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) };
        }
        // The system moves the cursor only after this hook returns, so the cursor position is the
        // one this record moves from, including any injected travel since the last physical record.
        if with_callback(|state| {
            state.hook_mouse(
                decode_mouse(
                    wparam as u32,
                    mouse.flags,
                    mouse.dwExtraInfo,
                    mouse.mouseData,
                    mouse.pt.x,
                    mouse.pt.y,
                ),
                current_pointer_position,
                is_pen_or_touch(mouse.dwExtraInfo),
            )
        }) {
            return 1;
        }
    }
    // SAFETY: forwards unconsumed input with the original hook arguments.
    unsafe { CallNextHookEx(ptr::null_mut(), code, wparam, lparam) }
}

fn is_injected_keyboard(flags: u32, extra_info: usize) -> bool {
    flags & KEYBOARD_INJECTED_FLAGS != 0 || extra_info == MONHOP_INJECTED_MARKER
}

/// An injected key release from another program; MonHop's own carry its marker.
fn is_other_programs_release(flags: u32, extra_info: usize) -> bool {
    flags & LLKHF_UP != 0
        && flags & KEYBOARD_INJECTED_FLAGS != 0
        && extra_info != MONHOP_INJECTED_MARKER
}

/// The left or right key Windows takes a generic Shift, Ctrl or Alt to mean; others are unchanged.
fn sided_virtual_key(virtual_key: u32, scan_code: u32, flags: u32) -> u32 {
    let extended = flags & LLKHF_EXTENDED != 0;
    let (left, right, is_right) = match u16::try_from(virtual_key) {
        Ok(VK_SHIFT) => (VK_LSHIFT, VK_RSHIFT, scan_code == RIGHT_SHIFT_MAKE_CODE),
        Ok(VK_CONTROL) => (VK_LCONTROL, VK_RCONTROL, extended),
        Ok(VK_MENU) => (VK_LMENU, VK_RMENU, extended),
        _ => return virtual_key,
    };
    u32::from(if is_right { right } else { left })
}

/// Whether no callback holds the state, so borrowing it cannot latch a re-entry failure.
fn callback_is_idle() -> bool {
    CALLBACK
        .try_with(|slot| slot.try_borrow_mut().is_ok())
        .unwrap_or(false)
}

fn is_injected_mouse(flags: u32, extra_info: usize) -> bool {
    flags & MOUSE_INJECTED_FLAGS != 0 || extra_info == MONHOP_INJECTED_MARKER
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_INPUT {
        let mut raw = RAWINPUT::default();
        let mut size = size_of::<RAWINPUT>() as u32;
        // SAFETY: WM_INPUT supplies a live HRAWINPUT; our fixed buffer fits mouse records.
        let read = unsafe {
            GetRawInputData(
                lparam as HRAWINPUT,
                RID_INPUT,
                (&mut raw as *mut RAWINPUT).cast(),
                &mut size,
                size_of::<RAWINPUTHEADER>() as u32,
            )
        };
        if read == u32::MAX || read < size_of::<RAWINPUTHEADER>() as u32 || raw.header.dwSize > read
        {
            latch_failure(CallbackFailure::RawInputRead);
        } else {
            with_callback(|state| {
                state.raw_mouse(&raw);
                false
            });
        }
    } else if message == WM_INPUT_DEVICE_CHANGE {
        if device_change_is_loss(wparam) {
            with_callback(|state| {
                state.shared.device_removed.store(true, Ordering::Release);
                state.shared.stop.stop(StopReason::NativeFailure);
                false
            });
        }
    } else if message == WM_SETTINGCHANGE && is_pointer_setting(wparam) {
        refresh_pointer_settings();
    } else if message == WM_DISPLAYCHANGE {
        // Mode re-probes and monitor input flaps send this too; `watch_displays` decides.
        DISPLAY_CHANGE_SEEN.set(true);
    } else if message == WM_POWERBROADCAST {
        latch_failure(CallbackFailure::PowerBroadcast(wparam));
    }
    // SAFETY: WM_INPUT requires default cleanup, and other messages use their original arguments.
    unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
}

/// Registration replays an arrival for every attached device; only a removal is a loss.
fn device_change_is_loss(wparam: usize) -> bool {
    wparam == GIDC_REMOVAL as usize
}

/// The pointer speed slider and Enhance pointer precision, as Settings announces their changes.
fn is_pointer_setting(wparam: usize) -> bool {
    [SPI_SETMOUSE, SPI_SETMOUSESPEED].contains(&(wparam as u32))
}

/// Read outside the hook callback, which only takes the result.
fn refresh_pointer_settings() {
    let ballistics = crate::pointer_settings::read();
    let pixels_per_dip = crate::pointer_settings::primary_pixels_per_dip();
    with_callback(|state| {
        state.ballistics = ballistics;
        state.motion.set_pixels_per_dip(pixels_per_dip);
        false
    });
}

enum StartDisplays<G> {
    Pending,
    Known(G),
    Unreadable,
}

/// What a finished display read meant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReadLanded {
    StartKnown,
    StartUnreadable,
    Reread(DisplayVerdict),
}

/// Holds a display-change notice as a suspicion until rereads, compared with the displays capture
/// started on, show a change that holds; capture keeps its geometry meanwhile. Reads are only
/// requested here and land later, so this never blocks.
struct DisplayWatch<G> {
    start: StartDisplays<G>,
    settle: DisplaySettle,
    /// When the read in flight was requested.
    in_flight: Option<Instant>,
    last_request: Option<Instant>,
}

impl<G: PartialEq> DisplayWatch<G> {
    fn new() -> Self {
        Self {
            start: StartDisplays::Pending,
            settle: DisplaySettle::new(),
            in_flight: None,
            last_request: None,
        }
    }

    /// True when this notice unsettles steady displays. Before the start read lands it waits for it.
    fn suspect(&mut self, now: Instant) -> bool {
        let first = !self.settle.is_unsettled();
        self.settle.suspect(now);
        first
    }

    /// True when the caller must start a read now: the start read, then at most one per poll
    /// interval while unsettled, never while one is in flight.
    fn start_read(&mut self, now: Instant) -> bool {
        if self.in_flight.is_some() {
            return false;
        }
        let due = match self.start {
            StartDisplays::Pending => true,
            StartDisplays::Known(_) => {
                self.settle.is_unsettled()
                    && self.last_request.is_none_or(|last| {
                        now.saturating_duration_since(last) >= DISPLAY_SETTLE_POLL
                    })
            }
            StartDisplays::Unreadable => false,
        };
        if due {
            self.in_flight = Some(now);
            self.last_request = Some(now);
        }
        due
    }

    /// The first read becomes the start displays; later ones are judged at the instant they finished.
    fn read_landed(&mut self, read: Option<G>, finished: Instant) -> ReadLanded {
        self.in_flight = None;
        let StartDisplays::Known(start) = &self.start else {
            self.start = read.map_or(StartDisplays::Unreadable, StartDisplays::Known);
            return match self.start {
                StartDisplays::Known(_) => ReadLanded::StartKnown,
                _ => ReadLanded::StartUnreadable,
            };
        };
        let observed = match read {
            Some(current) if current == *start => DisplayRead::Same,
            Some(_) => DisplayRead::Different,
            None => DisplayRead::Unreadable,
        };
        ReadLanded::Reread(self.settle.observe(observed, finished))
    }

    /// Decides what no landed read can: a suspicion with no start displays to come back to, or a
    /// read that has not answered for the whole settle window.
    fn decide_without_read(&mut self, now: Instant) -> Option<DisplayVerdict> {
        if !self.settle.is_unsettled() {
            return None;
        }
        if matches!(self.start, StartDisplays::Unreadable) {
            return Some(DisplayVerdict::Changed);
        }
        let stuck = self
            .in_flight
            .is_some_and(|asked| now.saturating_duration_since(asked) >= DISPLAY_SETTLE_LIMIT);
        stuck.then(|| self.settle.observe(DisplayRead::Unreadable, now))
    }
}

const DISPLAY_READER_NAME: &str = "monhop-capture-displays";

/// Reads displays on its own thread: one read has taken 240-545 ms during a monitor flap, longer
/// than the hook thread may block before Windows bypasses or removes its hooks.
struct DisplayReader<G> {
    requests: Option<mpsc::SyncSender<()>>,
    results: mpsc::Receiver<(Option<G>, Instant)>,
    worker: Option<JoinHandle<()>>,
    in_flight: bool,
}

impl<G: Send + 'static> DisplayReader<G> {
    fn spawn(read: impl Fn() -> Option<G> + Send + 'static) -> Option<Self> {
        let (requests, asked) = mpsc::sync_channel::<()>(1);
        let (answer, results) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name(DISPLAY_READER_NAME.into())
            .spawn(move || {
                while asked.recv().is_ok() {
                    let geometry = read();
                    if answer.send((geometry, Instant::now())).is_err() {
                        break;
                    }
                }
            });
        match worker {
            Ok(worker) => Some(Self {
                requests: Some(requests),
                results,
                worker: Some(worker),
                in_flight: false,
            }),
            Err(error) => {
                log::warn!("native capture display reader could not start: {error}");
                None
            }
        }
    }

    /// Never blocks; false when no read can start.
    fn request(&mut self) -> bool {
        let sent = self
            .requests
            .as_ref()
            .is_some_and(|requests| requests.try_send(()).is_ok());
        self.in_flight |= sent;
        sent
    }

    /// Never blocks: the read that finished, with when it finished. A reader that died mid-read
    /// answers unreadable.
    fn take(&mut self) -> Option<(Option<G>, Instant)> {
        if !self.in_flight {
            return None;
        }
        let landed = match self.results.try_recv() {
            Ok(landed) => landed,
            Err(mpsc::TryRecvError::Empty) => return None,
            Err(mpsc::TryRecvError::Disconnected) => (None, Instant::now()),
        };
        self.in_flight = false;
        Some(landed)
    }
}

impl<G> Drop for DisplayReader<G> {
    /// Joins an idle helper at once. One mid-read is left to finish, since capture cleanup must
    /// not wait on it; its answer then fails to send and it exits, holding nothing of capture.
    fn drop(&mut self) {
        self.requests = None;
        if let Some(worker) = self.worker.take()
            && !self.in_flight
        {
            let _ = worker.join();
        }
    }
}

/// Runs in the loop, never in `window_proc`. `landed` is the read that finished since the last
/// pass; `request` starts the next one without blocking and is false when it cannot.
fn watch_displays<G: PartialEq>(
    watch: &mut DisplayWatch<G>,
    now: Instant,
    landed: Option<(Option<G>, Instant)>,
    request: impl FnOnce() -> bool,
) {
    if let Some((read, finished)) = landed
        && handle_landed_read(watch, read, finished)
    {
        return;
    }
    if DISPLAY_CHANGE_SEEN.take() && watch.suspect(now) {
        log::info!(
            "native capture: displays changed; rereading them for up to {} ms before ending sharing",
            DISPLAY_SETTLE_LIMIT.as_millis()
        );
    }
    if let Some(verdict) = watch.decide_without_read(now)
        && report_display_verdict(verdict)
    {
        return;
    }
    if watch.start_read(now) && !request() {
        handle_landed_read(watch, None, now);
    }
}

/// True when capture stops.
fn handle_landed_read<G: PartialEq>(
    watch: &mut DisplayWatch<G>,
    read: Option<G>,
    finished: Instant,
) -> bool {
    match watch.read_landed(read, finished) {
        ReadLanded::StartKnown => false,
        ReadLanded::StartUnreadable => {
            log::warn!(
                "native capture: displays unreadable at start; a display change ends sharing at once"
            );
            false
        }
        ReadLanded::Reread(verdict) => report_display_verdict(verdict),
    }
}

/// True when capture stops.
fn report_display_verdict(verdict: DisplayVerdict) -> bool {
    match verdict {
        DisplayVerdict::Recovered(away) => {
            log::info!(
                "native capture: displays changed and came back after {} ms; sharing continues",
                away.as_millis()
            );
            false
        }
        DisplayVerdict::Changed => {
            latch_failure(CallbackFailure::DisplayChanged);
            true
        }
        DisplayVerdict::Steady | DisplayVerdict::Unsettled => false,
    }
}

fn run(
    shared: Arc<Shared>,
    parts: CallbackParts,
    mut control: ControlReader,
    revocation: RevocationSignal,
    duration: Option<Duration>,
    started: mpsc::SyncSender<Result<(), NativeCaptureError>>,
    ownership: &mut RawCaptureOwnership,
) -> Result<(), NativeCaptureError> {
    CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(shared.stop.clone()));
    // Asked first, so the start displays are read while hooks install and are known soonest.
    let mut display_reader = DisplayReader::spawn(|| read_display_geometry().ok());
    let mut displays = DisplayWatch::<DisplayGeometrySnapshot>::new();
    watch_displays(&mut displays, Instant::now(), None, || {
        display_reader.as_mut().is_some_and(DisplayReader::request)
    });
    let ballistics = crate::pointer_settings::read();
    CALLBACK.with(|slot| {
        *slot.borrow_mut() = Some(CallbackState {
            shared: shared.clone(),
            producer: parts.producer,
            physical: parts.physical,
            take_back: parts.take_back,
            lease: SuppressionLease::new(shared.generation, Duration::ZERO, shared.stop.clone()),
            route_remote: false,
            ignored: IgnoredInputCounts::default(),
            held_virtual_keys: [None; 256],
            unsupported_presses_seen: [false; 256],
            read_up_last_time: Vec::new(),
            press_revision: 0,
            ballistics,
            motion: RemoteMotion::new(crate::pointer_settings::primary_pixels_per_dip()),
        })
    });
    if let Some(error) = startup_environment_error(ordinary_desktop_is_active()) {
        shared.stop.stop(stop_reason(error));
        revocation.mark_revoked_without_wake();
        let _ = started.send(Err(error));
        clear_callback();
        return Err(error);
    }
    let mut resources = match Resources::install(ownership) {
        Ok(resources) => resources,
        Err(error) => {
            shared.stop.stop(StopReason::NativeFailure);
            revocation.mark_revoked_without_wake();
            let _ = started.send(Err(error));
            clear_callback();
            return Err(error);
        }
    };
    crate::physical_presses::forget_held();
    seed_initial_state();
    if let Some(error) = startup_completion_error(
        shared.stop.reason(),
        || startup_environment_error(ordinary_desktop_is_active()),
        || shared.stop.reason(),
    ) {
        shared.stop.stop(stop_reason(error));
        if shared.stop.ends_session() {
            revocation.mark_revoked_without_wake();
            let _ = dispatch_revocation_wake(&revocation);
        }
        let _ = started.send(Err(error));
        let cleanup = resources.close_with_retries();
        clear_callback();
        return cleanup.and(Err(error));
    }
    shared.progress_ms.store(
        shared
            .origin
            .elapsed()
            .as_millis()
            .min(u128::from(u64::MAX)) as u64,
        Ordering::Release,
    );
    let _ = started.send(Ok(()));
    let mut source_loss_at = None;
    let mut last_ownership_check = Duration::ZERO;
    let mut last_held_recheck = Duration::ZERO;
    let mut revocation_wake_attempted = false;
    loop {
        shared.progress_ms.store(
            shared
                .origin
                .elapsed()
                .as_millis()
                .min(u128::from(u64::MAX)) as u64,
            Ordering::Release,
        );
        latch_session_stop(&shared);
        if duration.is_some_and(|limit| shared.origin.elapsed() >= limit) {
            shared.stop.stop(StopReason::Requested);
        }
        let command = control.pending();
        let now = shared.origin.elapsed();
        if command.is_some()
            || now.saturating_sub(last_ownership_check) >= Duration::from_millis(30)
        {
            let owns_raw = timed("checking desktop and raw input ownership", || {
                ordinary_desktop_is_active()
                    && registered_mouse().is_ok_and(|entry| {
                        entry.is_some_and(|device| owns_mouse_registration(&device, resources.hwnd))
                    })
            });
            if !owns_raw {
                shared.stop.stop(StopReason::NativeFailure);
            }
            last_ownership_check = now;
        }
        if let Some((revision, command)) = command {
            if matches!(command, CaptureCommand::ActivateRemote { .. }) {
                // Read here, before the remote barrier, so every remote record moves with them.
                timed("reading pointer settings", refresh_pointer_settings);
            }
            let mut completion = ControlCompletion::Failed;
            if !shared.stop.is_stopped() {
                completion = timed("applying a route command", || {
                    apply_control(revision, command)
                });
            }
            if completion == ControlCompletion::Failed {
                shared.stop.stop(StopReason::NativeFailure);
            }
            control.complete(revision, completion);
        }
        if !shared.stop.is_stopped() {
            timed("watching displays", || {
                let landed = display_reader.as_mut().and_then(DisplayReader::take);
                watch_displays(&mut displays, Instant::now(), landed, || {
                    display_reader.as_mut().is_some_and(DisplayReader::request)
                });
            });
        }
        let mut draining = false;
        timed("ticking held input", || {
            with_callback(|state| {
                let now = shared.origin.elapsed();
                state.physical.tick(now, &shared.stop);
                state.remote();
                state.settle_motion(now);
                draining = state.physical.has_suppressed_presses();
                if now.saturating_sub(last_held_recheck) >= HELD_RECHECK_INTERVAL {
                    last_held_recheck = now;
                    if !state.physical.is_ready_for_suppression() {
                        let forgotten = state.recheck_initially_held(trusted_key_state);
                        if forgotten > 0 {
                            log::info!(
                                "native capture: {forgotten} press(es) held at capture start now read up without a release; no longer blocking"
                            );
                        }
                    }
                }
                false
            })
        });
        if shared.stop.is_stopped() {
            propagate_capture_stop(&shared, &mut revocation_wake_attempted);
            if shared.device_removed.load(Ordering::Acquire) {
                source_loss_at.get_or_insert_with(Instant::now);
            }
            let source_lost = source_loss_at
                .is_some_and(|start: Instant| start.elapsed() >= Duration::from_millis(250));
            if !draining || source_lost {
                break;
            }
        }
        timed("pumping messages and hooks", || {
            let mut message = MSG::default();
            for _ in 0..64 {
                // SAFETY: message is writable and this pump owns its thread's windows and hooks.
                if unsafe { PeekMessageW(&mut message, ptr::null_mut(), 0, 0, PM_REMOVE) } == 0 {
                    break;
                }
                if message.message == WM_QUIT {
                    shared.stop.stop(StopReason::Requested);
                    break;
                }
                // SAFETY: the message was initialized by PeekMessageW on this thread.
                unsafe {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        });
        // SAFETY: zero handles waits only for messages, with a finite callback watchdog interval.
        if unsafe {
            MsgWaitForMultipleObjectsEx(
                0,
                ptr::null(),
                MESSAGE_WAIT_MS,
                QS_ALLINPUT,
                MWMO_INPUTAVAILABLE,
            )
        } == u32::MAX
        {
            shared.stop.stop(StopReason::NativeFailure);
        }
    }
    let result = resources.close_with_retries();
    let mut callback = take_callback_until_available(&shared.stop);
    clear_callback_stop();
    release_injected_until_complete(&mut callback, &shared.stop);
    result
}

fn dispatch_revocation_wake(revocation: &RevocationSignal) -> bool {
    let signal = revocation.clone();
    thread::Builder::new()
        .name("monhop-revoke".into())
        .spawn(move || signal.revoke())
        .is_ok()
}

fn clear_callback() {
    CALLBACK.with(|slot| *slot.borrow_mut() = None);
    clear_callback_stop();
}

fn clear_callback_stop() {
    CALLBACK_FAILURE.set(None);
    CALLBACK_REENTRY.set(None);
    DISPLAY_CHANGE_SEEN.set(false);
    CALLBACK_STOP.with(|slot| *slot.borrow_mut() = None);
}

fn take_callback_until_available(stop: &CaptureStop) -> CallbackState {
    loop {
        if let Some(state) = CALLBACK.with(|slot| slot.try_borrow_mut().ok()?.take()) {
            return state;
        }
        stop.stop(StopReason::NativeFailure);
        thread::sleep(Duration::from_millis(25));
    }
}

fn release_injected_until_complete(state: &mut CallbackState, stop: &CaptureStop) {
    loop {
        match catch_unwind(AssertUnwindSafe(|| state.release_injected())) {
            Ok(Ok(())) => return,
            Ok(Err(_)) => {}
            Err(payload) => std::mem::forget(payload),
        }
        stop.stop(StopReason::NativeFailure);
        thread::sleep(Duration::from_millis(25));
    }
}

fn seed_initial_state() {
    with_callback(|state| {
        state.seed_from(key_state_down);
        false
    });
}

struct Resources<'a> {
    ownership: &'a mut RawCaptureOwnership,
    module: HINSTANCE,
    hwnd: HWND,
    keyboard: HHOOK,
    mouse: HHOOK,
    registered: bool,
    raw: bool,
    raw_state_uncertain: bool,
    previous_mouse: Option<RAWINPUTDEVICE>,
    cleanup_finalized: bool,
    cleanup_error: Option<NativeCaptureError>,
}

impl<'a> Resources<'a> {
    fn install(ownership: &'a mut RawCaptureOwnership) -> Result<Self, NativeCaptureError> {
        // SAFETY: a null module name obtains the current process module without loading code.
        let module = unsafe { GetModuleHandleW(ptr::null()) };
        if module.is_null() {
            return Err(windows_error("GetModuleHandleW"));
        }
        let mut result = Self {
            ownership,
            module,
            hwnd: ptr::null_mut(),
            keyboard: ptr::null_mut(),
            mouse: ptr::null_mut(),
            registered: false,
            raw: false,
            raw_state_uncertain: false,
            previous_mouse: None,
            cleanup_finalized: false,
            cleanup_error: None,
        };
        let class = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: module,
            lpszClassName: CLASS_NAME.as_ptr(),
            ..Default::default()
        };
        // SAFETY: the class data and static callback remain valid for the registered class lifetime.
        if unsafe { RegisterClassW(&class) } == 0 {
            return Err(result.rollback(windows_error("RegisterClassW")));
        }
        result.registered = true;
        // SAFETY: creates an owned hidden top-level window to receive input and system-change messages.
        result.hwnd = unsafe {
            CreateWindowExW(
                0,
                CLASS_NAME.as_ptr(),
                ptr::null(),
                0,
                0,
                0,
                0,
                0,
                ptr::null_mut(),
                ptr::null_mut(),
                module,
                ptr::null(),
            )
        };
        if result.hwnd.is_null() {
            return Err(result.rollback(windows_error("CreateWindowExW")));
        }
        result.previous_mouse = match registered_mouse() {
            Ok(previous) => previous,
            Err(error) => return Err(result.rollback(error)),
        };
        if let Err(error) = register_mouse(RAWINPUTDEVICE {
            usUsagePage: 1,
            usUsage: 2,
            dwFlags: RIDEV_INPUTSINK | RIDEV_DEVNOTIFY,
            hwndTarget: result.hwnd,
        }) {
            return Err(result.rollback(error));
        }
        result.raw = true;
        // SAFETY: callbacks have static lifetime and run on this dedicated message-loop thread.
        result.keyboard =
            unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0) };
        if result.keyboard.is_null() {
            return Err(result.rollback(windows_error("SetWindowsHookExW keyboard")));
        }
        // SAFETY: the low-level mouse callback has the same owned lifetime as the keyboard callback.
        result.mouse = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0) };
        if result.mouse.is_null() {
            return Err(result.rollback(windows_error("SetWindowsHookExW mouse")));
        }
        Ok(result)
    }

    fn rollback(&mut self, startup_error: NativeCaptureError) -> NativeCaptureError {
        if self.close_with_retries().is_err() {
            NativeCaptureError::CleanupPending
        } else {
            startup_error
        }
    }

    fn close_with_retries(&mut self) -> Result<(), NativeCaptureError> {
        if self.cleanup_finalized {
            return self.cleanup_error.map_or(Ok(()), Err);
        }
        let mut result = self.close_once();
        for _ in 1..CLOSE_ATTEMPTS {
            if result.is_ok() {
                break;
            }
            result = self.close_once();
        }
        self.cleanup_error = result.err();
        self.cleanup_finalized = true;
        if self.cleanup_error.is_some() {
            self.ownership.poison();
        }
        self.cleanup_error.map_or(Ok(()), Err)
    }

    fn close_once(&mut self) -> Result<(), NativeCaptureError> {
        let mut error = None;
        for hook in [&mut self.keyboard, &mut self.mouse] {
            if !hook.is_null() {
                // SAFETY: each hook handle belongs to this thread and is removed before callback state.
                if unsafe { UnhookWindowsHookEx(*hook) } == 0 {
                    error.get_or_insert_with(|| windows_error("UnhookWindowsHookEx"));
                } else {
                    *hook = ptr::null_mut();
                }
            }
        }
        if self.raw {
            match registered_mouse() {
                Ok(Some(current)) if current.hwndTarget == self.hwnd => {
                    let previous = self.previous_mouse.unwrap_or(RAWINPUTDEVICE {
                        usUsagePage: 1,
                        usUsage: 2,
                        dwFlags: RIDEV_REMOVE,
                        hwndTarget: ptr::null_mut(),
                    });
                    if let Err(failure) = register_mouse(previous) {
                        error.get_or_insert(failure);
                    } else {
                        self.raw = false;
                    }
                }
                Ok(_) => {
                    self.raw = false;
                    self.raw_state_uncertain = true;
                    error.get_or_insert(NativeCaptureError::StartFailed);
                }
                Err(failure) => {
                    error.get_or_insert(failure);
                }
            }
        }
        if !self.raw && !self.hwnd.is_null() {
            // SAFETY: the window is owned by this thread and has no external state pointer.
            if unsafe { DestroyWindow(self.hwnd) } == 0 {
                error.get_or_insert_with(|| windows_error("DestroyWindow"));
            } else {
                self.hwnd = ptr::null_mut();
            }
        }
        if self.registered && self.hwnd.is_null() {
            // SAFETY: all windows of this class are gone before removing its registration.
            if unsafe { UnregisterClassW(CLASS_NAME.as_ptr(), self.module) } == 0 {
                error.get_or_insert_with(|| windows_error("UnregisterClassW"));
            } else {
                self.registered = false;
            }
        }
        if self.raw_state_uncertain {
            error.get_or_insert(NativeCaptureError::StartFailed);
        }
        error.map_or(Ok(()), Err)
    }
}

impl Drop for Resources<'_> {
    fn drop(&mut self) {
        let _ = self.close_with_retries();
    }
}

fn owns_mouse_registration(device: &RAWINPUTDEVICE, window: HWND) -> bool {
    // GetRegisteredRawInputDevices can omit DEVNOTIFY from its readback. Still require
    // our exact window and input mode; notification delivery does not define ownership.
    !window.is_null()
        && device.hwndTarget == window
        && device.usUsagePage == 1
        && device.usUsage == 2
        && device.dwFlags & !RIDEV_DEVNOTIFY == RIDEV_INPUTSINK
}

fn registered_mouse() -> Result<Option<RAWINPUTDEVICE>, NativeCaptureError> {
    let mut count = 0;
    // SAFETY: the null buffer queries the required number of raw-input registrations.
    if unsafe {
        GetRegisteredRawInputDevices(
            ptr::null_mut(),
            &mut count,
            size_of::<RAWINPUTDEVICE>() as u32,
        )
    } == u32::MAX
    {
        return Err(windows_error("GetRegisteredRawInputDevices count"));
    }
    if count == 0 {
        return Ok(None);
    }
    if count > 4096 {
        return Err(NativeCaptureError::StartFailed);
    }
    let mut devices = vec![RAWINPUTDEVICE::default(); count as usize];
    // SAFETY: the buffer has room for count entries, and the native function receives that capacity.
    let read = unsafe {
        GetRegisteredRawInputDevices(
            devices.as_mut_ptr(),
            &mut count,
            size_of::<RAWINPUTDEVICE>() as u32,
        )
    };
    if read == u32::MAX || read as usize > devices.len() {
        return Err(windows_error("GetRegisteredRawInputDevices"));
    }
    Ok(devices
        .into_iter()
        .take(read as usize)
        .find(|device| device.usUsagePage == 1 && device.usUsage == 2))
}

fn register_mouse(device: RAWINPUTDEVICE) -> Result<(), NativeCaptureError> {
    // SAFETY: the single initialized registration lives for this synchronous native call.
    if unsafe { RegisterRawInputDevices(&device, 1, size_of::<RAWINPUTDEVICE>() as u32) } == 0 {
        Err(windows_error("RegisterRawInputDevices"))
    } else {
        Ok(())
    }
}

fn windows_error(operation: &'static str) -> NativeCaptureError {
    NativeCaptureError::Windows {
        operation,
        // SAFETY: reads the calling thread's last error immediately after the failing native call.
        code: unsafe { GetLastError() },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use monhop_core::{display_settle::DISPLAY_STEADY_FOR, pointer_ballistics::MAX_MERGED_REPORTS};

    fn callback_fixture() -> (CallbackState, CaptureConsumer) {
        callback_fixture_with(None)
    }

    fn callback_fixture_with(take_back: Option<TakeBackGate>) -> (CallbackState, CaptureConsumer) {
        let stop = CaptureStop::default();
        let (producer, consumer) = capture_channel(stop.clone());
        let shared = Arc::new(Shared {
            origin: Instant::now(),
            generation: 1,
            stop: stop.clone(),
            ready: AtomicBool::new(true),
            blocking: Mutex::new(Vec::new()),
            progress_ms: AtomicU64::new(0),
            allows_suppression: true,
            device_removed: AtomicBool::new(false),
            revocation: RevocationSignal::default(),
        });
        let physical = match &take_back {
            Some(gate) => PhysicalCapture::new(Duration::ZERO).with_take_back(gate.clone()),
            None => PhysicalCapture::new(Duration::ZERO),
        };
        (
            CallbackState {
                shared,
                producer,
                physical,
                take_back,
                lease: SuppressionLease::new(1, Duration::ZERO, stop),
                route_remote: false,
                ignored: IgnoredInputCounts::default(),
                held_virtual_keys: [None; 256],
                unsupported_presses_seen: [false; 256],
                read_up_last_time: Vec::new(),
                press_revision: 0,
                ballistics: Ballistics::default(),
                motion: RemoteMotion::new(1.0),
            },
            consumer,
        )
    }

    fn raw_motion(has_device: bool, flags: u16) -> RAWINPUT {
        let mut raw = RAWINPUT::default();
        raw.header.dwType = RIM_TYPEMOUSE;
        raw.header.hDevice = if has_device {
            ptr::without_provenance_mut(1)
        } else {
            ptr::null_mut()
        };
        raw.data.mouse = windows_sys::Win32::UI::Input::RAWMOUSE {
            usFlags: flags,
            lLastX: 7,
            lLastY: -3,
            ..Default::default()
        };
        raw
    }

    #[test]
    fn unsupported_hook_events_neither_stop_nor_enter_the_physical_ledger() {
        let (mut state, mut consumer) = callback_fixture();
        for event in [
            decode_keyboard(WM_KEYDOWN, 0x13, 0x45, 0, 0),
            decode_keyboard(WM_KEYDOWN, 0, 0, 0, 0),
            decode_keyboard(WM_KEYDOWN, 0, 0x100, 0, 0),
            decode_keyboard(WM_KEYDOWN, 0, 0xff, 0, 0),
            decode_mouse(WM_XBUTTONDOWN, 0, 0, 3 << 16, 0, 0),
            decode_mouse(0xffff, 0, 0, 0, 0, 0),
        ] {
            assert!(!state.decoded(event));
        }
        assert_eq!(state.ignored.unsupported_events, 6);
        assert_eq!(state.shared.stop.reason(), None);
        assert!(consumer.try_pop().unwrap().is_none());
        assert!(state.physical.is_ready_for_suppression());
        assert!(state.shared.ready.load(Ordering::Acquire));
        assert!(!state.physical.has_suppressed_presses());
        assert_eq!(state.physical.handoff_plan(true).iter().len(), 0);
        assert!(!state.decoded(decode_keyboard(WM_KEYDOWN, 0, 0x1e, 0, 0)));
        assert!(matches!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::Key {
                modifiers: monhop_core::ModifierState(0),
                repeat: false,
                ..
            })
        ));
    }

    #[test]
    fn malformed_hook_metadata_still_stops_capture() {
        let (mut state, _consumer) = callback_fixture();
        assert!(!state.decoded(decode_keyboard(WM_KEYUP, 0, 0x1e, 0, 0)));
        assert_eq!(state.shared.stop.reason(), Some(StopReason::InvalidInput));
        assert_eq!(state.ignored.unsupported_events, 0);
    }

    #[test]
    fn unsupported_raw_samples_are_counted_without_forwarding() {
        let (mut state, mut consumer) = callback_fixture();
        for (has_device, flags) in [(false, 0), (true, 1), (false, 1)] {
            state.raw_mouse(&raw_motion(has_device, flags));
            assert_eq!(state.shared.stop.reason(), None);
            assert!(consumer.try_pop().unwrap().is_none());
            assert!(state.physical.is_ready_for_suppression());
            assert!(!state.physical.has_suppressed_presses());
        }
        assert_eq!(state.ignored.unsourced_motion_samples, 3);
        state.raw_mouse(&raw_motion(true, 0));
        assert!(matches!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::RelativeMotion { dx: 7, dy: -3, .. })
        ));
    }

    /// The gain `raw_mouse` gave a 7, -3 count sample after `hook_moves` physical hook moves.
    fn gain_after(
        state: &mut CallbackState,
        consumer: &mut CaptureConsumer,
        hook_moves: u32,
    ) -> f64 {
        for x in 0..hook_moves {
            state.hook_mouse(physical_move(x as i32), || None, false);
        }
        state.raw_mouse(&raw_motion(true, 0));
        std::iter::from_fn(|| consumer.try_pop().unwrap())
            .find_map(|event| match event {
                CaptureEvent::RelativeMotion { gain, .. } => Some(gain),
                _ => None,
            })
            .expect("raw motion is forwarded")
    }

    #[test]
    fn a_coalesced_raw_sample_counts_the_hook_moves_it_merged() {
        let (mut state, mut consumer) = callback_fixture();
        // Mirrors capture's own call sequence, so both climb the curve's segments alike.
        let mut windows = Ballistics::default();
        assert_eq!(
            gain_after(&mut state, &mut consumer, 0),
            windows.gain(7.0, -3.0, 1)
        );
        assert_eq!(
            gain_after(&mut state, &mut consumer, 1),
            windows.gain(7.0, -3.0, 1)
        );
        assert_eq!(
            gain_after(&mut state, &mut consumer, 8),
            windows.gain(7.0, -3.0, 8)
        );
        // The count starts over at each raw sample and never runs past the cap.
        assert_eq!(
            gain_after(&mut state, &mut consumer, 0),
            windows.gain(7.0, -3.0, 1)
        );
        assert_eq!(
            gain_after(&mut state, &mut consumer, 100),
            windows.gain(7.0, -3.0, MAX_MERGED_REPORTS)
        );
        // An unsourced sample leaves the count to the motion it precedes.
        state.hook_mouse(physical_move(1), || None, false);
        state.hook_mouse(physical_move(2), || None, false);
        state.raw_mouse(&raw_motion(false, 0));
        assert_eq!(
            gain_after(&mut state, &mut consumer, 1),
            windows.gain(7.0, -3.0, 3)
        );
        assert_eq!(state.shared.stop.reason(), None);
    }

    #[test]
    fn raw_motion_moves_with_the_settings_capture_holds() {
        let (mut state, mut consumer) = callback_fixture();
        state.ballistics = Ballistics::new(false, 6, None, None, 1.0);
        assert_eq!(gain_after(&mut state, &mut consumer, 0), 0.5);
    }

    fn raw_counts(dx: i32, dy: i32) -> RAWINPUT {
        let mut raw = raw_motion(true, 0);
        raw.data.mouse = windows_sys::Win32::UI::Input::RAWMOUSE {
            lLastX: dx,
            lLastY: dy,
            ..Default::default()
        };
        raw
    }

    const RESTING: Point = Point::new(500.0, 400.0);

    /// A physical move Windows would carry `dx`, `dy` pixels from a cursor resting at RESTING.
    fn move_by(dx: i32, dy: i32) -> DecodedInput {
        decode_mouse(WM_MOUSEMOVE, 0, 0, 0, 500 + dx, 400 + dy)
    }

    #[test]
    fn withheld_moves_are_sent_as_they_arrive_and_their_raw_sample_settles_the_total() {
        let (mut state, mut consumer) = remote_callback();
        let mut sent = 0.0;
        for pixels in [1, 1, 2, 1, 1, 2, 1, 1] {
            assert!(
                state.hook_mouse(move_by(pixels, 0), || Some(RESTING), false),
                "a move for another computer stays withheld"
            );
            let event = consumer.try_pop_tagged().unwrap().unwrap();
            assert!(event.remote);
            assert_eq!(
                event.event,
                CaptureEvent::LogicalRelativeMotion {
                    dx: f64::from(pixels),
                    dy: 0.0
                }
            );
            sent += f64::from(pixels);
        }
        state.raw_mouse(&raw_counts(16, 0));
        let truth = 16.0 * Ballistics::default().gain(16.0, 0.0, 8);
        let Some(CaptureEvent::LogicalRelativeMotion { dx, dy }) = consumer.try_pop().unwrap()
        else {
            panic!("the raw sample sends what the hook moves fell short of");
        };
        assert!(
            (sent + dx - truth).abs() < 1e-9,
            "{sent} + {dx} is not {truth}"
        );
        assert_eq!(dy, 0.0);
        assert!(consumer.try_pop().unwrap().is_none());
        assert_eq!(state.shared.stop.reason(), None);
    }

    #[test]
    fn a_withheld_move_of_no_whole_pixel_stays_withheld_as_a_position() {
        let (mut state, mut consumer) = remote_callback();
        assert!(state.hook_mouse(move_by(0, 0), || Some(RESTING), false));
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::AbsoluteMotion { x: 500, y: 400 })
        );
        state.raw_mouse(&raw_counts(1, 0));
        let truth = Ballistics::default().gain(1.0, 0.0, 1);
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::LogicalRelativeMotion { dx: truth, dy: 0.0 })
        );
    }

    #[test]
    fn a_raw_sample_no_hook_move_predicted_is_sent_whole_on_either_route() {
        for (mut state, mut consumer) in [callback_fixture(), remote_callback()] {
            let gain = Ballistics::default().gain(7.0, -3.0, 1);
            state.raw_mouse(&raw_counts(7, -3));
            assert_eq!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::RelativeMotion {
                    dx: 7,
                    dy: -3,
                    gain
                })
            );
        }
    }

    #[test]
    fn local_moves_are_never_predicted_or_read_against_the_cursor() {
        let (mut state, mut consumer) = callback_fixture();
        assert!(!state.hook_mouse(
            move_by(3, 0),
            || panic!("a local move needs no cursor read"),
            false
        ));
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::AbsoluteMotion { x: 503, y: 400 })
        );
        state.raw_mouse(&raw_counts(5, 0));
        assert!(matches!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::RelativeMotion { dx: 5, dy: 0, .. })
        ));
    }

    #[test]
    fn injected_and_pen_moves_are_never_predicted() {
        let (mut state, mut consumer) = remote_callback();
        for flags in [0x01, 0x02] {
            assert!(!state.hook_mouse(
                decode_mouse(WM_MOUSEMOVE, flags, 0, 0, 900, 400),
                || panic!("injected input is never measured"),
                false
            ));
        }
        assert!(!state.hook_mouse(
            decode_mouse(WM_MOUSEMOVE, 0, MONHOP_INJECTED_MARKER, 0, 900, 400),
            || panic!("injected input is never measured"),
            false
        ));
        assert!(consumer.try_pop().unwrap().is_none());
        // A pen jumps to its contact: still withheld, never sent as motion.
        assert!(state.hook_mouse(move_by(400, 0), || Some(RESTING), true));
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::AbsoluteMotion { x: 900, y: 400 })
        );
        let gain = Ballistics::default().gain(7.0, 0.0, 1);
        state.raw_mouse(&raw_counts(7, 0));
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::RelativeMotion { dx: 7, dy: 0, gain })
        );
    }

    #[test]
    fn a_withheld_move_no_raw_sample_follows_is_sent_once_and_never_charged_back() {
        let (mut state, mut consumer) = remote_callback();
        assert!(state.hook_mouse(move_by(4, -2), || Some(RESTING), false));
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::LogicalRelativeMotion { dx: 4.0, dy: -2.0 })
        );
        let rested = state.shared.origin.elapsed() + crate::capture_motion::SETTLE_AFTER;
        assert_eq!(state.motion.settle(rested), None);
        assert!(consumer.try_pop().unwrap().is_none());
        assert_eq!(state.shared.stop.reason(), None);
    }

    #[test]
    fn overshoot_owed_at_rest_waits_out_a_held_press() {
        let (mut state, mut consumer) = remote_callback();
        assert!(state.hook_mouse(move_by(40, 0), || Some(RESTING), false));
        state.raw_mouse(&raw_counts(1, 0));
        assert!(state.decoded(decode_mouse(WM_LBUTTONDOWN, 0, 0, 0, 0, 0)));
        while consumer.try_pop().unwrap().is_some() {}
        let rested = state.shared.origin.elapsed() + crate::capture_motion::SETTLE_AFTER;
        state.settle_motion(rested);
        assert!(consumer.try_pop().unwrap().is_none());
        assert!(state.decoded(decode_mouse(WM_LBUTTONUP, 0, 0, 0, 0, 0)));
        while consumer.try_pop().unwrap().is_some() {}
        state.settle_motion(rested);
        assert!(matches!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::LogicalRelativeMotion { dx, .. }) if dx < 0.0
        ));
    }

    #[test]
    fn injected_input_is_excluded_from_unsupported_counts() {
        let (mut state, mut consumer) = callback_fixture();
        assert!(!state.decoded(decode_keyboard(WM_KEYUP, 0x13, 0, 0x10, 0)));
        assert!(!state.decoded(decode_mouse(WM_XBUTTONDOWN, 1, 0, 0, 0, 0)));
        let mut raw = raw_motion(false, 1);
        raw.data.mouse = windows_sys::Win32::UI::Input::RAWMOUSE {
            usFlags: 1,
            ulExtraInformation: MONHOP_INJECTED_MARKER as u32,
            lLastX: 7,
            ..Default::default()
        };
        state.raw_mouse(&raw);
        assert_eq!(state.ignored.unsupported_events, 0);
        assert_eq!(state.ignored.unsourced_motion_samples, 0);
        assert_eq!(state.shared.stop.reason(), None);
        assert!(consumer.try_pop().unwrap().is_none());
    }

    fn published_blocking(state: &CallbackState) -> Vec<HeldInput> {
        state.shared.blocking.lock().unwrap().clone()
    }

    #[test]
    fn a_press_held_at_start_that_reads_up_without_a_release_stops_blocking_on_recheck() {
        const LEFT_ARROW: u32 = 0x25;
        const MIDDLE: u32 = 4;
        let (mut state, mut consumer) = callback_fixture();
        state.seed_from(|key| key == LEFT_ARROW || key == MIDDLE);
        let middle = HeldInput::Button(MouseButton::Middle);
        assert!(!state.shared.ready.load(Ordering::Acquire));
        let seeded = published_blocking(&state);
        let [left_arrow @ HeldInput::Key(_), held_button] = seeded[..] else {
            panic!(
                "expected one key and one button, got {} presses",
                seeded.len()
            );
        };
        assert_eq!(held_button, middle);

        let arrow_up = |key| {
            if key == MIDDLE {
                KeyRead::Down
            } else {
                KeyRead::Up
            }
        };
        // Still down: nothing is forgotten, so a key held through capture start keeps refusing.
        assert_eq!(state.recheck_initially_held(|_| KeyRead::Down), 0);
        assert_eq!(published_blocking(&state), [left_arrow, middle]);

        // Windows let go of the arrow without the hook seeing a release: one up read is not
        // enough, a second one a recheck later forgets it.
        assert_eq!(state.recheck_initially_held(arrow_up), 0);
        assert_eq!(published_blocking(&state), [left_arrow, middle]);
        assert_eq!(state.recheck_initially_held(arrow_up), 1);
        assert!(!state.shared.ready.load(Ordering::Acquire));
        assert_eq!(published_blocking(&state), [middle]);

        assert_eq!(state.recheck_initially_held(|_| KeyRead::Up), 0);
        assert_eq!(state.recheck_initially_held(|_| KeyRead::Up), 1);
        assert!(state.shared.ready.load(Ordering::Acquire));
        assert!(published_blocking(&state).is_empty());

        // A late physical release of the forgotten arrow passes locally and queues nothing.
        assert!(!state.decoded(decode_keyboard(WM_KEYUP, LEFT_ARROW, 0x4b, 0x81, 0)));
        assert!(consumer.try_pop().unwrap().is_none());
        assert_eq!(state.shared.stop.reason(), None);
    }

    #[test]
    fn an_unknown_or_down_read_between_two_up_reads_keeps_the_press_blocking() {
        const LEFT_ARROW: u32 = 0x25;
        let (mut state, _consumer) = callback_fixture();
        state.seed_from(|key| key == LEFT_ARROW);
        // A secure desktop had the input: an unknown read neither forgets nor counts as up.
        for _ in 0..3 {
            assert_eq!(state.recheck_initially_held(|_| KeyRead::Unknown), 0);
        }
        for between in [KeyRead::Unknown, KeyRead::Down] {
            assert_eq!(state.recheck_initially_held(|_| KeyRead::Up), 0);
            assert_eq!(state.recheck_initially_held(|_| between), 0);
            assert_eq!(state.recheck_initially_held(|_| KeyRead::Up), 0);
            assert_eq!(published_blocking(&state).len(), 1);
            assert!(!state.shared.ready.load(Ordering::Acquire));
            // Reset the streak for the next case.
            assert_eq!(state.recheck_initially_held(|_| KeyRead::Down), 0);
        }
    }

    #[test]
    fn a_read_is_trusted_only_when_trustworthy_before_and_after() {
        assert_eq!(classify_read(true, false, true), KeyRead::Up);
        assert_eq!(classify_read(true, true, true), KeyRead::Down);
        for (before, after) in [(false, true), (true, false), (false, false)] {
            for down in [false, true] {
                assert_eq!(classify_read(before, down, after), KeyRead::Unknown);
            }
        }
    }

    #[test]
    fn reads_under_an_elevated_foreground_never_forget_a_held_key() {
        const LEFT_ARROW: u32 = 0x25;
        let (mut state, _consumer) = callback_fixture();
        state.seed_from(|key| key == LEFT_ARROW);
        // An elevated foreground makes GetAsyncKeyState read zero on the ordinary desktop; the
        // read is untrustworthy, so the zero is never taken for a release.
        let elevated = |_| classify_read(false, false, false);
        for _ in 0..5 {
            assert_eq!(state.recheck_initially_held(elevated), 0);
        }
        // Nor does one such read complete a streak between two trusted up reads.
        let trusted_up = |_| classify_read(true, false, true);
        assert_eq!(state.recheck_initially_held(trusted_up), 0);
        assert_eq!(state.recheck_initially_held(elevated), 0);
        assert_eq!(state.recheck_initially_held(trusted_up), 0);
        assert_eq!(published_blocking(&state).len(), 1);
        assert!(!state.shared.ready.load(Ordering::Acquire));
    }

    #[test]
    fn forgetting_a_startup_press_clears_the_hold_the_injector_would_read() {
        // F14, which no other test presses, keeps the process-wide flags apart.
        const F14: u32 = 0x7d;
        let usage = monhop_core::HidUsage(0x69);
        let (mut state, _consumer) = callback_fixture();
        state.seed_from(|key| key == F14);
        // The hook saw the key down (a repeat) but missed its release.
        crate::physical_presses::note_key(usage, true);
        assert!(crate::physical_presses::key_held(usage));
        assert_eq!(state.recheck_initially_held(|_| KeyRead::Up), 0);
        assert_eq!(state.recheck_initially_held(|_| KeyRead::Up), 1);
        assert!(!crate::physical_presses::key_held(usage));
    }

    #[test]
    fn physical_downs_repeats_and_ups_update_what_the_injector_reads_as_held() {
        // F13, which no other test presses, keeps the process-wide counts apart.
        const F13: u32 = 0x7c;
        let usage = monhop_core::HidUsage(0x68);
        let (mut state, _consumer) = callback_fixture();
        let before = crate::physical_presses::key_presses(usage);
        state.decoded(decode_keyboard(WM_KEYDOWN, F13, 0x64, 0, 0));
        assert!(crate::physical_presses::key_held(usage));
        // Auto-repeat only comes from a finger on the key: it counts, and the key stays held.
        state.decoded(decode_keyboard(WM_KEYDOWN, F13, 0x64, 0, 0));
        assert!(crate::physical_presses::key_held(usage));
        assert_eq!(crate::physical_presses::key_presses(usage), before + 2);
        state.decoded(decode_keyboard(WM_KEYUP, F13, 0x64, 0x80, 0));
        assert!(!crate::physical_presses::key_held(usage));
        assert_eq!(crate::physical_presses::key_presses(usage), before + 2);
        // Injected input never reaches the ledger.
        state.decoded(decode_keyboard(
            WM_KEYDOWN,
            F13,
            0x64,
            0,
            MONHOP_INJECTED_MARKER,
        ));
        assert!(!crate::physical_presses::key_held(usage));
    }

    #[test]
    fn a_physical_release_still_clears_a_press_held_at_start_before_any_recheck() {
        let (mut state, mut consumer) = callback_fixture();
        state.seed_from(|key| key == 0xa3);
        assert!(!state.shared.ready.load(Ordering::Acquire));
        assert!(!state.decoded(decode_keyboard(WM_KEYUP, 0xa3, 0x1d, 0x81, 0)));
        assert!(state.physical.is_ready_for_suppression());
        assert_eq!(state.recheck_initially_held(|_| KeyRead::Down), 0);
        assert!(state.shared.ready.load(Ordering::Acquire));
        assert!(published_blocking(&state).is_empty());
        assert!(consumer.try_pop().unwrap().is_none());
    }

    #[test]
    fn nothing_held_at_start_publishes_ready_with_nothing_blocking() {
        let (mut state, _consumer) = callback_fixture();
        state.shared.ready.store(false, Ordering::Release);
        state.seed_from(|_| false);
        assert!(state.shared.ready.load(Ordering::Acquire));
        assert!(published_blocking(&state).is_empty());
    }

    #[test]
    fn unmapped_initial_keys_do_not_seed_aliases_or_block_mapped_key_release() {
        let (mut state, mut consumer) = callback_fixture();
        for (vk, scan) in [(0x13, 0x45), (0x13, 0xe11d), (0, 0), (0, 0xff), (0, 0x101)] {
            state.seed_held_key(vk, scan);
        }
        assert_eq!(state.ignored.unmapped_held_keys, 5);
        assert!(state.physical.is_ready_for_suppression());
        assert_eq!(state.shared.stop.reason(), None);
        assert_eq!(state.physical.handoff_plan(true).iter().len(), 0);

        state.seed_held_key(0xa3, 0xe01d);
        assert!(!state.physical.is_ready_for_suppression());
        assert!(!state.decoded(DecodedInput::Unsupported));
        assert!(!state.physical.is_ready_for_suppression());
        assert!(!state.decoded(decode_keyboard(WM_KEYUP, 0xa3, 0x1d, 0x81, 0)));
        assert!(state.physical.is_ready_for_suppression());
        assert!(consumer.try_pop().unwrap().is_none());
        assert_eq!(state.shared.stop.reason(), None);
    }

    #[test]
    fn supported_presses_remain_balanced_around_unsupported_input() {
        for (down, up) in [
            (
                decode_keyboard(WM_KEYDOWN, 0, 0x1d, 0, 0),
                decode_keyboard(WM_KEYUP, 0, 0x1d, 0x80, 0),
            ),
            (
                decode_mouse(WM_LBUTTONDOWN, 0, 0, 0, 0, 0),
                decode_mouse(WM_LBUTTONUP, 0, 0, 0, 0, 0),
            ),
        ] {
            let (mut state, mut consumer) = callback_fixture();
            state.publish_route(1, true).unwrap();
            assert!(matches!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::RouteChanged {
                    remote: true,
                    revision: 1
                })
            ));
            let (DecodedInput::Event(down), DecodedInput::Event(up)) = (down, up) else {
                panic!("expected supported press and release");
            };
            assert!(state.physical.process(
                down,
                true,
                Duration::ZERO,
                &mut state.producer,
                &state.shared.stop
            ));
            assert!(state.physical.has_suppressed_presses());
            assert!(consumer.try_pop().unwrap().is_some());
            assert!(!state.decoded(DecodedInput::Unsupported));
            state.raw_mouse(&raw_motion(false, 0));
            assert!(state.physical.has_suppressed_presses());
            assert!(consumer.try_pop().unwrap().is_none());
            // A release still belongs to its suppressed press after routing returns local.
            state.publish_route(2, false).unwrap();
            assert!(matches!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::RouteChanged {
                    remote: false,
                    revision: 2
                })
            ));
            assert!(state.physical.process(
                up,
                false,
                Duration::ZERO,
                &mut state.producer,
                &state.shared.stop
            ));
            assert!(!state.physical.has_suppressed_presses());
            assert!(matches!(
                consumer.try_pop().unwrap(),
                Some(
                    CaptureEvent::Key {
                        pressed: false,
                        modifiers: monhop_core::ModifierState(0),
                        ..
                    } | CaptureEvent::Button { pressed: false, .. }
                )
            ));
            assert_eq!(state.shared.stop.reason(), None);
        }
    }

    #[test]
    fn emergency_escape_restores_local_motion_after_unsupported_raw_input() {
        let (mut state, _consumer) = callback_fixture();
        state.publish_route(1, true).unwrap();
        state.raw_mouse(&raw_motion(false, 1));
        for usage in [0xe0, 0xe4, 0x29] {
            let event = CaptureEvent::Key {
                usage: monhop_core::HidUsage(usage),
                pressed: true,
                repeat: false,
                modifiers: monhop_core::ModifierState(0),
            };
            assert!(state.physical.process(
                event,
                true,
                Duration::ZERO,
                &mut state.producer,
                &state.shared.stop
            ));
        }
        let now = monhop_core::EmergencyEscape::HOLD_DURATION;
        state.physical.tick(now, &state.shared.stop);
        assert_eq!(
            state.shared.stop.reason(),
            Some(StopReason::EmergencyEscape)
        );
        assert!(!state.physical.process(
            CaptureEvent::AbsoluteMotion { x: 12, y: 34 },
            true,
            now,
            &mut state.producer,
            &state.shared.stop
        ));
        for usage in [0xe0, 0xe4, 0x29] {
            assert!(state.physical.process(
                CaptureEvent::Key {
                    usage: monhop_core::HidUsage(usage),
                    pressed: false,
                    repeat: false,
                    modifiers: monhop_core::ModifierState(0)
                },
                true,
                now,
                &mut state.producer,
                &state.shared.stop
            ));
        }
        assert!(!state.physical.has_suppressed_presses());
    }

    #[test]
    fn unsupported_physical_release_recovers_only_its_tracked_press() {
        for scan in [0, 0xff, 0x100] {
            let (mut state, mut consumer) = callback_fixture();
            state.publish_route(1, true).unwrap();
            consumer.try_pop().unwrap();
            state
                .lease
                .renew(1, Duration::ZERO, MAX_SUPPRESSION_TTL)
                .unwrap();
            assert!(state.keyboard(WM_KEYDOWN, 0xa2, 0x1d, 0, 0));
            assert!(state.physical.has_suppressed_presses());
            assert!(matches!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::Key { pressed: true, .. })
            ));

            assert!(state.keyboard(WM_KEYUP, 0xa2, scan, 0x80, 0));
            assert!(!state.physical.has_suppressed_presses());
            assert!(matches!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::Key {
                    usage: monhop_core::HidUsage(0xe0),
                    pressed: false,
                    modifiers: monhop_core::ModifierState(0),
                    ..
                })
            ));
            assert!(!state.keyboard(WM_KEYUP, 0xa2, scan, 0x80, 0));
            assert!(consumer.try_pop().unwrap().is_none());
            assert_eq!(state.shared.stop.reason(), None);
            assert_eq!(state.ignored.recovered_releases, 1);
            assert_eq!(state.ignored.unsupported_events, 1);
            assert!(state.held_virtual_keys.iter().all(Option::is_none));
        }
    }

    #[test]
    fn monhops_own_injected_release_cannot_clear_a_physical_press() {
        let (mut state, mut consumer) = callback_fixture();
        assert!(!state.keyboard(WM_KEYDOWN, 0x41, 0x1e, 0, 0));
        consumer.try_pop().unwrap();
        for flags in [0x80, 0x90] {
            assert!(!state.keyboard(WM_KEYUP, 0x41, 0, flags, MONHOP_INJECTED_MARKER));
            assert_eq!(state.held_virtual_keys[4], Some(0x41));
            assert!(consumer.try_pop().unwrap().is_none());
        }
        assert_eq!(state.ignored.recovered_releases, 0);
        assert_eq!(state.ignored.released_by_other_programs, 0);
        assert_eq!(state.ignored.unsupported_events, 0);
        assert!(!state.keyboard(WM_KEYUP, 0x41, 0, 0x80, 0));
        assert_eq!(state.ignored.recovered_releases, 1);
        assert!(state.held_virtual_keys.iter().all(Option::is_none));
    }

    #[test]
    fn another_programs_injected_release_ends_the_physical_press_it_releases() {
        for flags in [0x90, 0x82] {
            let (mut state, mut consumer) = callback_fixture();
            assert!(!state.keyboard(WM_KEYDOWN, 0x41, 0x1e, 0, 0));
            consumer.try_pop().unwrap();
            assert!(!state.keyboard(WM_KEYDOWN, 0x41, 0, flags & !0x80, 0));
            assert!(
                consumer.try_pop().unwrap().is_none(),
                "an injected press is never admitted"
            );
            assert!(!state.keyboard(WM_KEYUP, 0x42, 0, flags, 0));
            assert!(
                consumer.try_pop().unwrap().is_none(),
                "nor a release of a key not held"
            );

            assert!(!state.keyboard(WM_KEYUP, 0x41, 0, flags, 0));
            assert!(matches!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::Key {
                    usage: monhop_core::HidUsage(0x04),
                    pressed: false,
                    ..
                })
            ));
            assert!(state.held_virtual_keys.iter().all(Option::is_none));
            assert_eq!(state.ignored.released_by_other_programs, 1);

            assert!(!state.keyboard(WM_KEYUP, 0x41, 0x1e, 0x80, 0));
            assert!(
                consumer.try_pop().unwrap().is_none(),
                "the physical release that follows changes nothing"
            );
            assert_eq!(state.ignored.recovered_releases, 0);
            assert_eq!(state.shared.stop.reason(), None);
        }
    }

    #[test]
    fn another_programs_generic_modifier_release_ends_only_the_side_windows_takes_it_for() {
        // (physical vk, scan, flags, usage) for the left then right key, and a generic release's
        // (vk, scan, flags) that Windows takes for the left then right key.
        let keys = [
            (
                [(0xa0, 0x2a, 0, 0xe1), (0xa1, 0x36, 0, 0xe5)],
                [(0x10, 0x2a, 0x90), (0x10, 0x36, 0x90)],
            ),
            (
                [(0xa2, 0x1d, 0, 0xe0), (0xa3, 0x1d, 1, 0xe4)],
                [(0x11, 0, 0x90), (0x11, 0, 0x91)],
            ),
            (
                [(0xa4, 0x38, 0, 0xe2), (0xa5, 0x38, 1, 0xe6)],
                [(0x12, 0, 0x90), (0x12, 0, 0x91)],
            ),
        ];
        for (sides, releases) in keys {
            for side in 0..2 {
                let (vk, scan, flags, usage) = sides[side];
                let (mut state, mut consumer) = callback_fixture();
                assert!(!state.keyboard(WM_KEYDOWN, vk, scan, flags, 0));
                consumer.try_pop().unwrap();
                let (generic, scan, flags) = releases[1 - side];
                assert!(!state.keyboard(WM_KEYUP, generic, scan, flags, 0));
                assert!(
                    consumer.try_pop().unwrap().is_none(),
                    "the other side stays held"
                );
                let (generic, scan, flags) = releases[side];
                assert!(!state.keyboard(WM_KEYUP, generic, scan, flags, 0));
                assert!(matches!(
                    consumer.try_pop().unwrap(),
                    Some(CaptureEvent::Key { usage: monhop_core::HidUsage(u), pressed: false, .. })
                        if u == usage
                ));
            }
        }
    }

    #[test]
    fn another_programs_release_inside_a_callback_is_left_without_a_failure() {
        let (mut state, mut consumer) = callback_fixture();
        assert!(!state.keyboard(WM_KEYDOWN, 0x5b, 0x5b, 0x01, 0));
        consumer.try_pop().unwrap();
        let stop = state.shared.stop.clone();
        let _guard = install_callback(state);
        let release = KBDLLHOOKSTRUCT {
            vkCode: 0x5b,
            scanCode: 0,
            flags: LLKHF_UP | LLKHF_INJECTED,
            time: 0,
            dwExtraInfo: 0x5746_4d4c,
        };
        // SAFETY: the record outlives each call, as Windows' own does.
        let hook = || unsafe {
            keyboard_hook(
                0,
                WM_KEYUP as WPARAM,
                std::ptr::from_ref(&release) as LPARAM,
            )
        };
        assert!(!with_callback(|_| {
            hook();
            false
        }));
        assert_eq!(CALLBACK_FAILURE.get(), None);
        assert_eq!(stop.reason(), None);
        assert!(consumer.try_pop().unwrap().is_none());

        hook();
        assert!(matches!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::Key {
                usage: monhop_core::HidUsage(0xe3),
                pressed: false,
                ..
            })
        ));
        assert_eq!(stop.reason(), None);
    }

    #[test]
    fn a_hotkey_hook_that_swaps_the_windows_key_release_for_its_own_leaves_nothing_held() {
        // Recorded with a dictation hotkey of Left Ctrl + Left Windows whose hook runs before
        // MonHop's: it swallows the physical Windows release and injects Ctrl, Windows up, Ctrl up.
        const OTHER_PROGRAM: usize = 0x5746_4d4c;
        let (mut state, mut consumer) = callback_fixture();
        state.publish_route(1, true).unwrap();
        consumer.try_pop().unwrap();
        state
            .lease
            .renew(1, Duration::ZERO, MAX_SUPPRESSION_TTL)
            .unwrap();
        assert!(state.keyboard(WM_KEYDOWN, 0xa2, 0x1d, 0, 0));
        assert!(state.keyboard(WM_KEYDOWN, 0x5b, 0x5b, 0x01, 0));
        assert!(!state.keyboard(WM_KEYDOWN, 0xa2, 0, 0x10, OTHER_PROGRAM));
        assert!(!state.keyboard(WM_KEYUP, 0x5b, 0, 0x90, OTHER_PROGRAM));
        assert!(!state.keyboard(WM_KEYUP, 0xa2, 0, 0x90, OTHER_PROGRAM));
        assert!(!state.keyboard(WM_KEYUP, 0xa2, 0x1d, 0x80, 0));

        let keys: Vec<_> = std::iter::from_fn(|| consumer.try_pop().unwrap())
            .filter_map(|event| match event {
                CaptureEvent::Key { usage, pressed, .. } => Some((usage.0, pressed)),
                _ => None,
            })
            .collect();
        assert_eq!(
            keys,
            [(0xe0, true), (0xe3, true), (0xe3, false), (0xe0, false)]
        );
        assert!(state.held_virtual_keys.iter().all(Option::is_none));
        assert!(!state.physical.has_suppressed_presses());
        assert_eq!(state.ignored.released_by_other_programs, 2);
    }

    #[test]
    fn initially_held_key_can_recover_its_release_without_forwarding() {
        let (mut state, mut consumer) = callback_fixture();
        state.seed_held_key(0xa3, 0xe01d);
        assert!(!state.physical.is_ready_for_suppression());
        assert!(!state.keyboard(WM_KEYUP, 0xa3, 0, 0x80, 0));
        assert!(state.physical.is_ready_for_suppression());
        assert!(consumer.try_pop().unwrap().is_none());
        assert_eq!(state.ignored.recovered_releases, 1);
        assert_eq!(state.shared.stop.reason(), None);
    }

    #[test]
    fn ambiguous_virtual_key_release_stops_without_guessing_which_key() {
        let (mut state, mut consumer) = callback_fixture();
        assert!(!state.keyboard(WM_KEYDOWN, 0x0d, 0x1c, 0, 0));
        assert!(!state.keyboard(WM_KEYDOWN, 0x0d, 0x1c, 1, 0));
        consumer.try_pop().unwrap();
        consumer.try_pop().unwrap();
        assert!(!state.keyboard(WM_KEYUP, 0x0d, 0, 0x80, 0));
        assert_eq!(state.shared.stop.reason(), Some(StopReason::InvalidInput));
        assert_eq!(state.ignored.recovered_releases, 0);
        assert_eq!(
            state
                .held_virtual_keys
                .iter()
                .filter(|key| **key == Some(0x0d))
                .count(),
            2
        );
    }

    #[test]
    fn unmapped_press_or_initial_key_prevents_releasing_a_different_physical_key() {
        for initial in [false, true] {
            let (mut state, mut consumer) = callback_fixture();
            if initial {
                state.seed_held_key(0x0d, 0);
            } else {
                assert!(!state.keyboard(WM_KEYDOWN, 0x0d, 0, 0, 0));
                assert!(!state.keyboard(WM_KEYUP, 0x0d, 0, 0x80, 0));
            }
            // A prior unsupported release cannot prove that all overlapping presses are up.
            assert!(!state.keyboard(WM_KEYDOWN, 0x0d, 0x1c, 0, 0));
            consumer.try_pop().unwrap();
            assert!(!state.keyboard(WM_KEYDOWN, 0x0d, 0, 0, 0));
            assert!(!state.keyboard(WM_KEYUP, 0x0d, 0, 0x80, 0));
            assert_eq!(state.shared.stop.reason(), Some(StopReason::InvalidInput));
            assert_eq!(state.held_virtual_keys[0x28], Some(0x0d));
            assert_eq!(state.ignored.recovered_releases, 0);
        }
    }

    #[test]
    fn mouse_ownership_accepts_windows_readback_without_notification_flag() {
        let window = std::ptr::without_provenance_mut(1);
        for flags in [RIDEV_INPUTSINK, RIDEV_INPUTSINK | RIDEV_DEVNOTIFY] {
            let device = RAWINPUTDEVICE {
                usUsagePage: 1,
                usUsage: 2,
                dwFlags: flags,
                hwndTarget: window,
            };
            assert!(owns_mouse_registration(&device, window));
        }
    }

    #[test]
    fn mouse_ownership_rejects_missing_sink_unexpected_flags_and_other_targets() {
        let window = std::ptr::without_provenance_mut(1);
        let device = RAWINPUTDEVICE {
            usUsagePage: 1,
            usUsage: 2,
            dwFlags: RIDEV_INPUTSINK,
            hwndTarget: window,
        };
        for flags in [0, RIDEV_DEVNOTIFY, RIDEV_REMOVE, 0x1000, 0x8000_0100, 0x130] {
            assert!(!owns_mouse_registration(
                &RAWINPUTDEVICE {
                    dwFlags: flags,
                    ..device
                },
                window
            ));
        }
        assert!(!owns_mouse_registration(
            &device,
            std::ptr::without_provenance_mut(2)
        ));
        assert!(!owns_mouse_registration(
            &RAWINPUTDEVICE {
                hwndTarget: ptr::null_mut(),
                ..device
            },
            window
        ));
        assert!(!owns_mouse_registration(
            &RAWINPUTDEVICE {
                hwndTarget: ptr::null_mut(),
                ..device
            },
            ptr::null_mut()
        ));
        assert!(!owns_mouse_registration(
            &RAWINPUTDEVICE {
                usUsage: 6,
                ..device
            },
            window
        ));
        assert!(!owns_mouse_registration(
            &RAWINPUTDEVICE {
                usUsagePage: 2,
                ..device
            },
            window
        ));
    }

    #[test]
    fn local_cursor_coordinates_floor_and_stay_within_the_virtual_desktop() {
        let desktop = VirtualDesktop::new(-100, -200, 1_000, 800).expect("valid desktop");

        assert_eq!(
            local_cursor_coordinates(Point::new(-99.1, -199.1), desktop),
            Ok((0, 0))
        );
        assert_eq!(
            local_cursor_coordinates(Point::new(900.0, -200.0), desktop),
            Err(NativeCaptureError::Stopped(StopReason::InvalidInput))
        );
        assert_eq!(
            local_cursor_coordinates(Point::new(f64::NAN, -200.0), desktop),
            Err(NativeCaptureError::Stopped(StopReason::InvalidInput))
        );
    }

    #[test]
    fn only_a_clip_narrower_than_the_virtual_desktop_confines() {
        let desktop = VirtualDesktop::new(-2560, -113, 7680, 1766).expect("valid desktop");
        let clip = |left, top, right, bottom| RECT {
            left,
            top,
            right,
            bottom,
        };

        assert!(!confines(clip(-2560, -113, 5120, 1653), desktop));
        assert!(confines(clip(1, 1, 2559, 1439), desktop));
        assert!(confines(clip(-2560, -113, 5119, 1653), desktop));
        assert!(confines(clip(-2560, -112, 5120, 1653), desktop));
    }

    #[test]
    fn device_arrival_replays_do_not_end_capture() {
        assert!(!device_change_is_loss(GIDC_ARRIVAL as usize));
        assert!(device_change_is_loss(GIDC_REMOVAL as usize));
    }

    #[test]
    fn only_pointer_speed_changes_reread_the_pointer_settings() {
        assert!(is_pointer_setting(SPI_SETMOUSE as usize));
        assert!(is_pointer_setting(SPI_SETMOUSESPEED as usize));
        assert!(!is_pointer_setting(SPI_SETDOUBLECLICKTIME as usize));
        assert!(!is_pointer_setting(0));
    }

    #[test]
    fn capture_failure_stops_input_immediately_but_allows_the_session_close() {
        let (mut state, mut consumer) = callback_fixture();
        state
            .lease
            .renew(1, Duration::ZERO, MAX_SUPPRESSION_TTL)
            .unwrap();
        assert!(state.remote());
        let mut wake_attempted = false;
        propagate_capture_stop(&state.shared, &mut wake_attempted);
        assert!(!state.shared.revocation.is_stopping());

        state.shared.stop.stop(StopReason::NativeFailure);
        propagate_capture_stop(&state.shared, &mut wake_attempted);

        assert!(!state.remote());
        assert_eq!(consumer.try_pop().unwrap_err(), StopReason::NativeFailure);
        assert!(state.shared.revocation.is_stopping());
        assert!(!state.shared.revocation.is_revoked());
        // Repeated native-loop passes cannot cut short the transport's close grace.
        propagate_capture_stop(&state.shared, &mut wake_attempted);
        assert!(!state.shared.revocation.is_revoked());
        assert!(!wake_attempted);
        state.shared.revocation.revoke();
        assert!(state.shared.revocation.is_revoked());
    }

    #[test]
    fn a_requested_stop_leaves_the_session_signal_to_the_next_session() {
        let (state, _consumer) = callback_fixture();
        state.shared.stop.stop(StopReason::Requested);
        let mut wake_attempted = false;
        propagate_capture_stop(&state.shared, &mut wake_attempted);
        propagate_capture_stop(&state.shared, &mut wake_attempted);
        assert!(!state.shared.revocation.is_stopping());
        assert!(state.shared.revocation.origin().is_none());
        assert!(!wake_attempted);
    }

    #[test]
    fn injected_callback_input_never_takes_back() {
        let floor = monhop_core::SharedFloor::new();
        let receiving = floor
            .transition(floor.snapshot(), monhop_core::FloorState::Receiving)
            .unwrap();
        let gate = TakeBackGate::new(floor);
        gate.open_injection(receiving.generation);
        let (mut state, mut consumer) = callback_fixture_with(Some(gate.clone()));

        for (flags, marker) in [(0x10, 0), (0x02, 0), (0, MONHOP_INJECTED_MARKER)] {
            assert!(is_injected_keyboard(flags, marker));
            assert!(!state.keyboard(WM_KEYDOWN, 0x41, 0x1e, flags, marker));
        }
        for (flags, marker) in [(0x01, 0), (0x02, 0), (0, MONHOP_INJECTED_MARKER)] {
            assert!(is_injected_mouse(flags, marker));
            assert!(!state.decoded(decode_mouse(WM_LBUTTONDOWN, flags, marker, 0, 0, 0)));
        }
        assert!(!is_injected_keyboard(0, 0) && !is_injected_mouse(0, 0));
        let mut marked = raw_motion(true, 0);
        marked.data.mouse = windows_sys::Win32::UI::Input::RAWMOUSE {
            ulExtraInformation: MONHOP_INJECTED_MARKER as u32,
            lLastX: 40,
            ..Default::default()
        };
        for raw in [marked, raw_motion(false, 0)] {
            state.raw_mouse(&raw);
        }
        assert_eq!(gate.take_triggered(), None);
        assert_eq!(gate.floor().snapshot(), receiving);
        assert!(consumer.try_pop().unwrap().is_none());

        state.raw_mouse(&raw_motion(true, 0));
        assert!(
            gate.take_triggered().is_some(),
            "physical relative motion past the threshold takes back"
        );
    }

    fn receiving_gate_holding_injected_input() -> TakeBackGate {
        let floor = monhop_core::SharedFloor::new();
        let receiving = floor
            .transition(floor.snapshot(), FloorState::Receiving)
            .unwrap();
        let gate = TakeBackGate::new(floor);
        gate.open_injection(receiving.generation);
        gate.note_injected_press();
        gate
    }

    fn physical_move(x: i32) -> DecodedInput {
        decode_mouse(WM_MOUSEMOVE, 0, 0, 0, x, 100)
    }

    #[test]
    fn hook_withholds_the_movement_that_takes_back_while_injected_input_is_down() {
        let gate = receiving_gate_holding_injected_input();
        let (mut state, mut consumer) = callback_fixture_with(Some(gate.clone()));
        let at = |x| move || Some(Point::new(x, 100.0));
        assert!(
            !state.hook_mouse(physical_move(904), at(900.0), false),
            "sub-threshold travel is delivered"
        );
        assert_eq!(gate.take_triggered(), None);
        assert!(
            state.hook_mouse(physical_move(907), at(904.0), false),
            "the movement that takes back is withheld before delivery"
        );
        assert!(gate.take_triggered().is_some());
        assert!(state.hook_mouse(
            physical_move(908),
            || panic!("the cursor is read only while take-back can fire"),
            false
        ));
        assert_eq!(state.shared.stop.reason(), None);
        let positions = std::iter::from_fn(|| consumer.try_pop().unwrap())
            .filter(|event| matches!(event, CaptureEvent::AbsoluteMotion { .. }))
            .count();
        assert_eq!(positions, 3, "hook positions still reach local routing");
    }

    #[test]
    fn injected_travel_between_physical_moves_never_takes_back() {
        let gate = receiving_gate_holding_injected_input();
        let (mut state, _consumer) = callback_fixture_with(Some(gate.clone()));
        assert!(!state.hook_mouse(physical_move(100), || Some(Point::new(99.0, 100.0)), false));
        // The peer's injected motion moved the cursor 800 units before the next physical nudge.
        assert!(!state.hook_mouse(physical_move(901), || Some(Point::new(900.0, 100.0)), false));
        assert!(!state.hook_mouse(physical_move(902), || None, false));
        assert_eq!(gate.take_triggered(), None);
    }

    #[test]
    fn route_barriers_carry_the_floor_generation() {
        let gate = TakeBackGate::new(monhop_core::SharedFloor::new());
        let (mut state, mut consumer) = callback_fixture_with(Some(gate.clone()));
        state.publish_route(1, true).unwrap();
        let barrier = consumer.try_pop_tagged().unwrap().unwrap();
        assert!(matches!(barrier.event, CaptureEvent::RouteChanged { .. }));
        assert_eq!(barrier.floor_generation, gate.floor().snapshot().generation);

        let (mut ungated, mut consumer) = callback_fixture();
        ungated.publish_route(1, true).unwrap();
        assert_eq!(
            consumer.try_pop_tagged().unwrap().unwrap().floor_generation,
            0
        );
    }

    #[test]
    fn callbacks_observe_session_stop_before_the_next_worker_iteration() {
        let (mut state, mut consumer) = callback_fixture();
        state.publish_route(1, true).unwrap();
        consumer.try_pop().unwrap();
        state
            .lease
            .renew(1, Duration::ZERO, MAX_SUPPRESSION_TTL)
            .unwrap();
        assert!(state.keyboard(WM_KEYDOWN, 0xa2, 0x1d, 0, 0));
        consumer.try_pop().unwrap();

        state.shared.revocation.request_stop();
        assert!(!state.shared.stop.is_stopped());
        assert!(!state.event(CaptureEvent::AbsoluteMotion { x: 12, y: 34 }));
        assert_eq!(state.shared.stop.reason(), Some(StopReason::Requested));
        assert_eq!(consumer.try_pop().unwrap_err(), StopReason::Requested);
        // The release of an already-suppressed press still drains locally after the stop.
        assert!(state.keyboard(WM_KEYUP, 0xa2, 0x1d, 0x80, 0));
        assert!(!state.physical.has_suppressed_presses());
        assert!(!state.shared.revocation.is_revoked());
    }

    #[test]
    fn pending_control_observes_session_stop_before_applying_a_route() {
        let (state, _consumer) = callback_fixture();
        state.shared.revocation.request_stop();
        let _guard = install_callback(state);
        assert_eq!(
            apply_control_with(
                1,
                CaptureCommand::ActivateRemote {
                    deadline: MAX_SUPPRESSION_TTL
                },
                |_| panic!("stopped control must not place the cursor"),
                |_| panic!("stopped control must not transfer input"),
            ),
            ControlCompletion::Failed
        );
        with_callback(|state| {
            assert_eq!(state.shared.stop.reason(), Some(StopReason::Requested));
            assert!(!state.route_remote);
            assert!(!state.remote());
            false
        });
    }

    struct CallbackGuard;
    impl Drop for CallbackGuard {
        fn drop(&mut self) {
            clear_callback();
        }
    }

    fn install_callback(state: CallbackState) -> CallbackGuard {
        CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(state.shared.stop.clone()));
        CALLBACK.with(|slot| *slot.borrow_mut() = Some(state));
        CallbackGuard
    }

    fn remote_callback() -> (CallbackState, CaptureConsumer) {
        let (mut state, mut consumer) = callback_fixture();
        state
            .renew_until(MAX_SUPPRESSION_TTL, Duration::ZERO)
            .unwrap();
        state.publish_route(1, true).unwrap();
        consumer.try_pop().unwrap();
        (state, consumer)
    }

    #[test]
    fn fast_physical_motion_during_cursor_placement_precedes_the_route_barrier() {
        let (state, mut consumer) = remote_callback();
        let stop = state.shared.stop.clone();
        let _guard = install_callback(state);
        assert_eq!(
            apply_control_with(
                2,
                CaptureCommand::LocalAt(Point::new(20.0, 30.0)),
                |_| {
                    assert_eq!(CALLBACK_SITE.get(), None);
                    for x in [3, -500, -2400, -2560] {
                        assert!(with_callback(
                            |state| state.event(CaptureEvent::AbsoluteMotion { x, y: 300 })
                        ));
                    }
                    Ok(())
                },
                |_| panic!("no held input")
            ),
            ControlCompletion::Applied
        );
        for x in [3, -500, -2400, -2560] {
            let event = consumer.try_pop_tagged().unwrap().unwrap();
            assert_eq!(event.event, CaptureEvent::AbsoluteMotion { x, y: 300 });
            assert_eq!(event.routing_revision, 1);
            assert!(event.remote);
        }
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::RouteChanged {
                remote: false,
                revision: 2
            })
        );
        assert!(!with_callback(
            |state| state.event(CaptureEvent::AbsoluteMotion { x: 21, y: 30 })
        ));
        let event = consumer.try_pop_tagged().unwrap().unwrap();
        assert_eq!(event.routing_revision, 2);
        assert!(!event.remote);
        assert_eq!(stop.reason(), None);
        assert_eq!(CALLBACK_FAILURE.get(), None);
    }

    #[test]
    fn physical_release_during_local_restore_balances_the_injected_press() {
        for down in [
            CaptureEvent::Button {
                button: MouseButton::Left,
                pressed: true,
                at: Duration::ZERO,
            },
            CaptureEvent::Key {
                usage: monhop_core::HidUsage(0xe0),
                pressed: true,
                repeat: false,
                modifiers: monhop_core::ModifierState(1),
            },
        ] {
            let (mut state, mut consumer) = remote_callback();
            assert!(state.event(down));
            consumer.try_pop().unwrap();
            let stop = state.shared.stop.clone();
            let _guard = install_callback(state);
            let mut effects = Vec::new();
            assert_eq!(
                apply_control_with(
                    2,
                    CaptureCommand::LocalAt(Point::new(20.0, 30.0)),
                    |_| Ok(()),
                    |effect| {
                        assert_eq!(CALLBACK_SITE.get(), None);
                        effects.push(effect);
                        if effects.len() == 1 {
                            let up = match down {
                                CaptureEvent::Button { button, at, .. } => CaptureEvent::Button {
                                    button,
                                    pressed: false,
                                    at,
                                },
                                CaptureEvent::Key { usage, .. } => CaptureEvent::Key {
                                    usage,
                                    pressed: false,
                                    repeat: false,
                                    modifiers: monhop_core::ModifierState(0),
                                },
                                _ => unreachable!(),
                            };
                            assert!(with_callback(|state| state.event(up)));
                        }
                        Ok(())
                    }
                ),
                ControlCompletion::Applied
            );
            assert_eq!(effects.len(), 2);
            assert!(matches!(
                effects[0],
                LocalTransfer::Key { pressed: true, .. }
                    | LocalTransfer::Button { pressed: true, .. }
            ));
            assert!(matches!(
                effects[1],
                LocalTransfer::Key { pressed: false, .. }
                    | LocalTransfer::Button { pressed: false, .. }
            ));
            let up = consumer.try_pop_tagged().unwrap().unwrap();
            assert_eq!(up.routing_revision, 1);
            assert!(up.remote);
            assert_eq!(
                consumer.try_pop().unwrap(),
                Some(CaptureEvent::RouteChanged {
                    remote: false,
                    revision: 2
                })
            );
            with_callback(|state| {
                assert_eq!(state.physical.release_injected_plan().iter().len(), 0);
                assert_eq!(state.physical.handoff_plan(false).iter().len(), 0);
                assert!(!state.physical.has_suppressed_presses());
                false
            });
            assert_eq!(stop.reason(), None);
        }
    }

    #[test]
    fn remote_handoff_replans_physical_presses_before_publishing_its_barrier() {
        let (mut state, mut consumer) = callback_fixture();
        assert!(!state.event(CaptureEvent::Button {
            button: MouseButton::Left,
            pressed: true,
            at: Duration::ZERO,
        }));
        consumer.try_pop().unwrap();
        let _guard = install_callback(state);
        let mut effects = Vec::new();
        assert_eq!(
            apply_control_with(
                1,
                CaptureCommand::ActivateRemote {
                    deadline: MAX_SUPPRESSION_TTL
                },
                |_| panic!("no cursor placement"),
                |effect| {
                    assert_eq!(CALLBACK_SITE.get(), None);
                    effects.push(effect);
                    if effects.len() == 1 {
                        assert!(!with_callback(|state| state.event(CaptureEvent::Button {
                            button: MouseButton::Left,
                            pressed: false,
                            at: Duration::ZERO,
                        })));
                        assert!(!with_callback(|state| state.event(CaptureEvent::Button {
                            button: MouseButton::Right,
                            pressed: true,
                            at: Duration::ZERO,
                        })));
                    }
                    Ok(())
                }
            ),
            ControlCompletion::Applied
        );
        assert_eq!(
            effects,
            vec![
                LocalTransfer::Button {
                    button: MouseButton::Left,
                    pressed: false
                },
                LocalTransfer::Button {
                    button: MouseButton::Left,
                    pressed: false
                },
                LocalTransfer::Button {
                    button: MouseButton::Right,
                    pressed: false
                }
            ]
        );
        for _ in 0..2 {
            let event = consumer.try_pop_tagged().unwrap().unwrap();
            assert_eq!(event.routing_revision, 0);
            assert!(!event.remote);
        }
        assert_eq!(
            consumer.try_pop().unwrap(),
            Some(CaptureEvent::RouteChanged {
                remote: true,
                revision: 1
            })
        );
        assert!(with_callback(|state| state.event(CaptureEvent::Button {
            button: MouseButton::Right,
            pressed: false,
            at: Duration::ZERO,
        })));
    }

    #[test]
    fn release_and_repress_during_native_send_cannot_leave_a_local_button_down() {
        for inject_first in [false, true] {
            let (mut state, _consumer) = callback_fixture();
            assert!(!state.event(CaptureEvent::Button {
                button: MouseButton::Left,
                pressed: true,
                at: Duration::ZERO,
            }));
            let _guard = install_callback(state);
            let mut local_down = true;
            let mut sends = 0;
            assert_eq!(
                apply_control_with(
                    1,
                    CaptureCommand::ActivateRemote {
                        deadline: MAX_SUPPRESSION_TTL
                    },
                    |_| panic!("no cursor placement"),
                    |effect| {
                        assert_eq!(
                            effect,
                            LocalTransfer::Button {
                                button: MouseButton::Left,
                                pressed: false
                            }
                        );
                        sends += 1;
                        if inject_first {
                            local_down = false;
                        }
                        if sends == 1 {
                            for pressed in [false, true] {
                                let suppressed = with_callback(|state| {
                                    state.event(CaptureEvent::Button {
                                        button: MouseButton::Left,
                                        pressed,
                                        at: Duration::ZERO,
                                    })
                                });
                                if !suppressed {
                                    local_down = pressed;
                                }
                            }
                        }
                        if !inject_first {
                            local_down = false;
                        }
                        Ok(())
                    }
                ),
                ControlCompletion::Applied
            );
            assert_eq!(sends, 2);
            assert!(
                !local_down,
                "the local application must receive a release after the racing press"
            );
            assert!(with_callback(|state| state.event(CaptureEvent::Button {
                button: MouseButton::Left,
                pressed: false,
                at: Duration::ZERO,
            })));
        }
    }

    #[test]
    fn failed_release_retry_retains_the_obligation_to_release_local_input() {
        let (mut state, _consumer) = callback_fixture();
        assert!(!state.event(CaptureEvent::Button {
            button: MouseButton::Left,
            pressed: true,
            at: Duration::ZERO,
        }));
        let _guard = install_callback(state);
        let mut sends = 0;
        assert_eq!(
            apply_control_with(
                1,
                CaptureCommand::ActivateRemote {
                    deadline: MAX_SUPPRESSION_TTL
                },
                |_| panic!("no cursor placement"),
                |_| {
                    sends += 1;
                    if sends == 1 {
                        for pressed in [false, true] {
                            with_callback(|state| {
                                state.event(CaptureEvent::Button {
                                    button: MouseButton::Left,
                                    pressed,
                                    at: Duration::ZERO,
                                })
                            });
                        }
                        Ok(())
                    } else {
                        Err(NativeCaptureError::StartFailed)
                    }
                }
            ),
            ControlCompletion::Failed
        );
        with_callback(|state| {
            assert!(!state.route_remote);
            assert!(!state.remote());
            assert_eq!(
                state
                    .physical
                    .release_injected_plan()
                    .iter()
                    .collect::<Vec<_>>(),
                vec![LocalTransfer::Button {
                    button: MouseButton::Left,
                    pressed: false
                }]
            );
            false
        });
    }

    #[test]
    fn stop_compensation_retries_a_physical_repress_after_the_injected_release() {
        let (mut state, _consumer) = remote_callback();
        assert!(state.event(CaptureEvent::Button {
            button: MouseButton::Left,
            pressed: true,
            at: Duration::ZERO,
        }));
        let signal = state.shared.revocation.clone();
        let _guard = install_callback(state);
        let mut local_down = false;
        let mut sends = 0;
        assert_eq!(
            apply_control_with(
                2,
                CaptureCommand::LocalAt(Point::new(20.0, 30.0)),
                |_| Ok(()),
                |effect| {
                    sends += 1;
                    local_down = matches!(effect, LocalTransfer::Button { pressed: true, .. });
                    signal.request_stop();
                    if sends == 2 {
                        for pressed in [false, true] {
                            if !with_callback(|state| {
                                state.event(CaptureEvent::Button {
                                    button: MouseButton::Left,
                                    pressed,
                                    at: Duration::ZERO,
                                })
                            }) {
                                local_down = pressed;
                            }
                        }
                    }
                    Ok(())
                }
            ),
            ControlCompletion::Failed
        );
        assert_eq!(sends, 3);
        assert!(!local_down);
        with_callback(|state| {
            assert_eq!(state.physical.release_injected_plan().iter().len(), 0);
            assert!(!state.remote());
            false
        });
    }

    #[test]
    fn stop_during_cursor_placement_cannot_publish_a_new_route() {
        let (state, _consumer) = remote_callback();
        let signal = state.shared.revocation.clone();
        let _guard = install_callback(state);
        assert_eq!(
            apply_control_with(
                2,
                CaptureCommand::LocalAt(Point::new(20.0, 30.0)),
                |_| {
                    signal.request_stop();
                    Ok(())
                },
                |_| panic!("stopped control must not transfer input")
            ),
            ControlCompletion::Failed
        );
        with_callback(|state| {
            assert!(state.route_remote);
            assert!(!state.remote());
            assert_eq!(state.shared.stop.reason(), Some(StopReason::Requested));
            false
        });
    }

    #[test]
    fn stop_during_transfer_balances_down_and_retains_failed_cleanup() {
        for fail_compensation in [false, true] {
            let (mut state, _consumer) = remote_callback();
            assert!(state.event(CaptureEvent::Button {
                button: MouseButton::Left,
                pressed: true,
                at: Duration::ZERO,
            }));
            let signal = state.shared.revocation.clone();
            let _guard = install_callback(state);
            let mut sent = 0;
            assert_eq!(
                apply_control_with(
                    2,
                    CaptureCommand::LocalAt(Point::new(20.0, 30.0)),
                    |_| Ok(()),
                    |effect| {
                        sent += 1;
                        signal.request_stop();
                        if sent == 2 {
                            assert_eq!(
                                effect,
                                LocalTransfer::Button {
                                    button: MouseButton::Left,
                                    pressed: false
                                }
                            );
                            if fail_compensation {
                                return Err(NativeCaptureError::StartFailed);
                            }
                        }
                        Ok(())
                    }
                ),
                ControlCompletion::Failed
            );
            assert_eq!(sent, 2);
            with_callback(|state| {
                assert!(state.route_remote);
                assert!(!state.remote());
                assert_eq!(
                    state.physical.release_injected_plan().iter().len(),
                    usize::from(fail_compensation)
                );
                false
            });
        }
    }

    #[test]
    fn hard_revocation_wakes_observers_before_held_input_finishes_draining() {
        struct Notify(mpsc::SyncSender<()>);
        impl std::task::Wake for Notify {
            fn wake(self: Arc<Self>) {
                let _ = self.0.try_send(());
            }
        }
        let (mut state, mut consumer) = callback_fixture();
        state.publish_route(1, true).unwrap();
        consumer.try_pop().unwrap();
        state
            .lease
            .renew(1, Duration::ZERO, MAX_SUPPRESSION_TTL)
            .unwrap();
        assert!(state.keyboard(WM_KEYDOWN, 0xa2, 0x1d, 0, 0));
        let (tx, rx) = mpsc::sync_channel(1);
        let waker = std::task::Waker::from(Arc::new(Notify(tx)));
        assert!(
            state
                .shared
                .revocation
                .poll_revoked(&mut std::task::Context::from_waker(&waker))
                .is_pending()
        );

        state.shared.stop.stop(StopReason::NativeFailure);
        state.shared.revocation.mark_revoked_without_wake();
        let mut wake_attempted = false;
        propagate_capture_stop(&state.shared, &mut wake_attempted);
        rx.recv_timeout(Duration::from_secs(1))
            .expect("hard stop must wake without waiting for release");
        assert!(wake_attempted);
        assert!(state.physical.has_suppressed_presses());
        assert!(state.keyboard(WM_KEYUP, 0xa2, 0x1d, 0x80, 0));
        assert!(!state.physical.has_suppressed_presses());
    }

    #[test]
    fn callback_reentry_stops_capture_and_records_the_first_cause() {
        let (state, _consumer) = callback_fixture();
        let stop = state.shared.stop.clone();
        CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(stop.clone()));
        CALLBACK.with(|slot| *slot.borrow_mut() = Some(state));
        assert!(!with_callback(|_| with_callback(|_| true)));
        assert_eq!(stop.reason(), Some(StopReason::NativeFailure));
        assert_eq!(
            CALLBACK_FAILURE.get(),
            Some(CallbackFailure::ReentrantCallback)
        );
        let first_origin = stop.origin().unwrap();
        latch_failure(CallbackFailure::PowerBroadcast(4));
        assert_eq!(
            CALLBACK_FAILURE.get(),
            Some(CallbackFailure::ReentrantCallback)
        );
        assert_eq!(stop.origin(), Some(first_origin));
        clear_callback();
        assert_eq!(CALLBACK_FAILURE.get(), None);
    }

    #[test]
    fn callback_panics_stop_capture_without_crossing_the_native_boundary() {
        let (state, _consumer) = callback_fixture();
        let stop = state.shared.stop.clone();
        CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(stop.clone()));
        CALLBACK.with(|slot| *slot.borrow_mut() = Some(state));
        assert!(!with_callback(|_| panic!(
            "simulated native callback failure"
        )));
        assert_eq!(stop.reason(), Some(StopReason::NativeFailure));
        assert_eq!(
            CALLBACK_FAILURE.get(),
            Some(CallbackFailure::CallbackPanicked)
        );
        clear_callback();
    }

    #[test]
    fn callback_failure_origin_names_the_trigger_instead_of_the_shared_latch() {
        let stop = CaptureStop::default();
        CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(stop.clone()));
        let expected_line = line!() + 1;
        latch_failure(CallbackFailure::DisplayChanged);
        assert_eq!(stop.origin().unwrap().line(), expected_line);
        assert_eq!(stop.reason(), Some(StopReason::DisplaysChanged));
        clear_callback_stop();
    }

    const START_DISPLAYS: u8 = 1;
    const OTHER_DISPLAYS: u8 = 2;
    const LOOP_PASS: Duration = Duration::from_millis(MESSAGE_WAIT_MS as u64);
    /// A read that lands on the loop's next pass.
    const FAST_READ: Duration = LOOP_PASS;
    /// The slowest enumeration the PC measured during a monitor flap.
    const SLOW_READ: Duration = Duration::from_millis(545);
    /// When scripted displays change: after even a slow start read has landed.
    const CHANGE_AT: Duration = Duration::from_secs(1);
    /// Long enough for every script to settle or stop.
    const SCRIPT_SPAN: Duration = Duration::from_secs(10);
    const TEST_WAIT: Duration = Duration::from_secs(5);

    struct DrivenWatch {
        stop: CaptureStop,
        stopped_at: Option<Duration>,
        failure: Option<CallbackFailure>,
        requests: usize,
        unsettled: bool,
    }

    /// Runs the loop's display step every pass, as `run` does until capture stops. A read asked at
    /// `asked` finishes `latency(asked)` later and answers `displays(finished)`; asking for a
    /// second read while one is in flight fails the test.
    fn drive_display_watch(
        notice_at: impl Fn(Duration) -> bool,
        latency: impl Fn(Duration) -> Duration,
        displays: impl Fn(Duration) -> Option<u8>,
    ) -> DrivenWatch {
        let stop = CaptureStop::default();
        CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(stop.clone()));
        let mut watch = DisplayWatch::new();
        let origin = Instant::now();
        let mut elapsed = Duration::ZERO;
        let mut in_flight: Option<(Duration, Option<u8>)> = None;
        let mut requests = 0;
        let mut stopped_at = None;
        while elapsed <= SCRIPT_SPAN && stopped_at.is_none() {
            if notice_at(elapsed) {
                DISPLAY_CHANGE_SEEN.set(true);
            }
            let landed = match in_flight {
                Some((finished, read)) if finished <= elapsed => {
                    in_flight = None;
                    Some((read, origin + finished))
                }
                _ => None,
            };
            watch_displays(&mut watch, origin + elapsed, landed, || {
                assert!(in_flight.is_none(), "a second read while one is in flight");
                requests += 1;
                let finished = elapsed + latency(elapsed);
                in_flight = Some((finished, displays(finished)));
                true
            });
            if stop.is_stopped() {
                stopped_at = Some(elapsed);
            }
            elapsed += LOOP_PASS;
        }
        assert!(!DISPLAY_CHANGE_SEEN.get(), "the loop consumes every notice");
        let failure = CALLBACK_FAILURE.get();
        clear_callback_stop();
        DrivenWatch {
            stop,
            stopped_at,
            failure,
            requests,
            unsettled: watch.settle.is_unsettled(),
        }
    }

    fn notice_at_change(elapsed: Duration) -> bool {
        elapsed == CHANGE_AT
    }

    /// The start displays until `CHANGE_AT`, then `after`.
    fn change_to(after: Option<u8>) -> impl Fn(Duration) -> Option<u8> {
        move |at| {
            if at < CHANGE_AT {
                Some(START_DISPLAYS)
            } else {
                after
            }
        }
    }

    fn assert_never_stopped(driven: &DrivenWatch) {
        assert_eq!(driven.stop.reason(), None);
        assert_eq!(driven.failure, None);
        assert!(!driven.unsettled, "the suspicion clears");
    }

    /// Stopped by the first read to finish at or past the limit, which is at most one poll and
    /// one read late.
    fn assert_stopped_at_the_limit(
        driven: &DrivenWatch,
        suspected_at: Duration,
        latency: Duration,
    ) {
        assert_eq!(driven.stop.reason(), Some(StopReason::DisplaysChanged));
        assert_eq!(driven.failure, Some(CallbackFailure::DisplayChanged));
        let held = driven.stopped_at.expect("capture stopped") - suspected_at;
        assert!(held >= DISPLAY_SETTLE_LIMIT, "{held:?}");
        assert!(
            held <= DISPLAY_SETTLE_LIMIT + DISPLAY_SETTLE_POLL + latency,
            "{held:?}"
        );
    }

    #[test]
    fn a_display_change_whose_rereads_match_never_stops_capture() {
        // Notices closer together than the steady time keep the suspicion open through the burst.
        let notice_every = DISPLAY_STEADY_FOR - LOOP_PASS * 10;
        let burst_end = CHANGE_AT + DISPLAY_SETTLE_LIMIT - DISPLAY_SETTLE_POLL * 5;
        for latency in [FAST_READ, SLOW_READ] {
            let driven = drive_display_watch(
                |at| {
                    (CHANGE_AT..burst_end).contains(&at)
                        && (at - CHANGE_AT)
                            .as_millis()
                            .is_multiple_of(notice_every.as_millis())
                },
                |_| latency,
                |_| Some(START_DISPLAYS),
            );
            assert_never_stopped(&driven);
            assert!(driven.requests > 1, "{latency:?}");
        }
    }

    #[test]
    fn a_display_flap_that_returns_inside_the_settle_window_never_stops_capture() {
        let back_at = CHANGE_AT + DISPLAY_SETTLE_LIMIT - DISPLAY_SETTLE_POLL * 5;
        for latency in [FAST_READ, SLOW_READ] {
            let driven = drive_display_watch(
                notice_at_change,
                |_| latency,
                |at| {
                    Some(if (CHANGE_AT..back_at).contains(&at) {
                        OTHER_DISPLAYS
                    } else {
                        START_DISPLAYS
                    })
                },
            );
            assert_never_stopped(&driven);
        }
    }

    #[test]
    fn displays_that_stay_different_stop_capture_as_displays_changed_at_the_limit() {
        for latency in [FAST_READ, SLOW_READ] {
            let driven = drive_display_watch(
                notice_at_change,
                |_| latency,
                change_to(Some(OTHER_DISPLAYS)),
            );
            assert_stopped_at_the_limit(&driven, CHANGE_AT, latency);
        }
    }

    #[test]
    fn displays_that_stay_unreadable_stop_capture_as_displays_changed_at_the_limit() {
        for latency in [FAST_READ, SLOW_READ] {
            let driven = drive_display_watch(notice_at_change, |_| latency, change_to(None));
            assert_stopped_at_the_limit(&driven, CHANGE_AT, latency);
        }
    }

    #[test]
    fn a_reread_that_never_answers_stops_capture_at_the_limit() {
        let never = SCRIPT_SPAN * 2;
        let driven = drive_display_watch(
            notice_at_change,
            |asked| if asked < CHANGE_AT { FAST_READ } else { never },
            change_to(Some(OTHER_DISPLAYS)),
        );
        assert_stopped_at_the_limit(&driven, CHANGE_AT, Duration::ZERO);
        assert_eq!(driven.requests, 2);
    }

    #[test]
    fn a_notice_before_the_start_read_lands_waits_for_it_and_matching_rereads_continue() {
        let driven = drive_display_watch(
            |at| at == LOOP_PASS,
            |_| SLOW_READ,
            |_| Some(START_DISPLAYS),
        );
        assert_never_stopped(&driven);
        assert!(driven.requests > 1);
    }

    #[test]
    fn a_notice_before_the_start_read_lands_is_judged_against_it_and_a_held_change_stops() {
        let notice = LOOP_PASS;
        let driven = drive_display_watch(
            |at| at == notice,
            |_| SLOW_READ,
            |at| {
                Some(if at <= SLOW_READ {
                    START_DISPLAYS
                } else {
                    OTHER_DISPLAYS
                })
            },
        );
        assert_stopped_at_the_limit(&driven, notice, SLOW_READ);
    }

    #[test]
    fn a_notice_after_an_unreadable_start_read_stops_capture_at_once() {
        let driven = drive_display_watch(notice_at_change, |_| FAST_READ, |_| None);
        assert_eq!(driven.stop.reason(), Some(StopReason::DisplaysChanged));
        assert_eq!(driven.failure, Some(CallbackFailure::DisplayChanged));
        assert_eq!(driven.stopped_at, Some(CHANGE_AT));
        assert_eq!(
            driven.requests, 1,
            "nothing is reread without start displays"
        );
    }

    #[test]
    fn a_notice_waiting_on_a_start_read_that_fails_stops_capture_when_it_lands() {
        let driven = drive_display_watch(|at| at == LOOP_PASS, |_| SLOW_READ, |_| None);
        assert_eq!(driven.stop.reason(), Some(StopReason::DisplaysChanged));
        assert_eq!(driven.stopped_at, Some(SLOW_READ));
        assert_eq!(driven.requests, 1);
    }

    #[test]
    fn a_display_reader_that_cannot_read_leaves_an_unreadable_start() {
        let stop = CaptureStop::default();
        CALLBACK_STOP.with(|slot| *slot.borrow_mut() = Some(stop.clone()));
        let mut watch = DisplayWatch::<u8>::new();
        let origin = Instant::now();
        watch_displays(&mut watch, origin, None, || false);
        assert!(!stop.is_stopped());
        DISPLAY_CHANGE_SEEN.set(true);
        watch_displays(&mut watch, origin + CHANGE_AT, None, || {
            panic!("no read is asked after an unreadable start")
        });
        assert_eq!(stop.reason(), Some(StopReason::DisplaysChanged));
        clear_callback_stop();
    }

    #[test]
    fn no_second_display_read_is_requested_while_one_is_in_flight() {
        let mut watch = DisplayWatch::<u8>::new();
        let origin = Instant::now();
        assert!(watch.start_read(origin), "the start read");
        assert!(!watch.start_read(origin + SLOW_READ - LOOP_PASS));
        assert_eq!(
            watch.read_landed(Some(START_DISPLAYS), origin + SLOW_READ),
            ReadLanded::StartKnown
        );
        let suspected = origin + CHANGE_AT;
        assert!(watch.suspect(suspected));
        assert!(watch.start_read(suspected));
        let mut now = suspected;
        while now < suspected + SLOW_READ {
            now += LOOP_PASS;
            assert!(!watch.start_read(now), "{:?}", now - suspected);
            assert_eq!(watch.decide_without_read(now), None);
        }
        assert_eq!(
            watch.read_landed(Some(OTHER_DISPLAYS), now),
            ReadLanded::Reread(DisplayVerdict::Unsettled)
        );
        assert!(
            watch.start_read(now),
            "a read slower than the poll is followed at once"
        );
    }

    #[test]
    fn displays_are_reread_only_while_unsettled_and_at_most_once_per_poll() {
        let steady = drive_display_watch(|_| false, |_| FAST_READ, |_| Some(START_DISPLAYS));
        assert_eq!(steady.requests, 1, "only the start read");

        let held = drive_display_watch(
            notice_at_change,
            |_| FAST_READ,
            change_to(Some(OTHER_DISPLAYS)),
        );
        assert_eq!(held.stop.reason(), Some(StopReason::DisplaysChanged));
        let most = 2 + DISPLAY_SETTLE_LIMIT.as_millis() / DISPLAY_SETTLE_POLL.as_millis();
        assert!(held.requests as u128 <= most, "{}", held.requests);
    }

    fn wait_for<T>(mut ready: impl FnMut() -> Option<T>) -> T {
        let waited = Instant::now();
        loop {
            if let Some(value) = ready() {
                return value;
            }
            assert!(waited.elapsed() < TEST_WAIT, "timed out");
            thread::sleep(LOOP_PASS);
        }
    }

    #[test]
    fn the_display_reader_reads_on_its_own_thread_and_an_idle_drop_joins_it() {
        let alive = Arc::new(());
        let held = alive.clone();
        let mut reader = DisplayReader::spawn(move || {
            let _held = &held;
            (thread::current().name() == Some(DISPLAY_READER_NAME)).then_some(START_DISPLAYS)
        })
        .expect("the reader starts");
        assert_eq!(reader.take(), None, "nothing was asked");
        let asked = Instant::now();
        assert!(reader.request());
        let (read, finished) = wait_for(|| reader.take());
        assert_eq!(read, Some(START_DISPLAYS), "read on the reader thread");
        assert!(finished >= asked);
        drop(reader);
        assert_eq!(Arc::strong_count(&alive), 1, "the idle helper was joined");
    }

    #[test]
    fn dropping_the_display_reader_mid_read_never_waits_and_the_helper_exits_after_it() {
        let (reading, read_started) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        let released = Mutex::new(released);
        let alive = Arc::new(());
        let held = alive.clone();
        let mut reader = DisplayReader::spawn(move || {
            let _held = &held;
            let _ = reading.send(());
            let _ = released.lock().map(|gate| gate.recv());
            Some(START_DISPLAYS)
        })
        .expect("the reader starts");
        assert!(reader.request());
        read_started
            .recv_timeout(TEST_WAIT)
            .expect("the read starts");
        let (dropped, drop_done) = mpsc::channel();
        thread::spawn(move || {
            drop(reader);
            let _ = dropped.send(());
        });
        let drop_waited = drop_done.recv_timeout(TEST_WAIT).is_err();
        release.send(()).expect("the read is still waiting");
        assert!(!drop_waited, "dropping the reader waited for its read");
        wait_for(|| (Arc::strong_count(&alive) == 1).then_some(()));
    }

    #[test]
    fn capture_stop_preserves_hard_revocation() {
        let (state, _consumer) = callback_fixture();
        state.shared.stop.stop(StopReason::NativeFailure);
        state.shared.revocation.mark_revoked_without_wake();
        propagate_capture_stop(&state.shared, &mut false);
        assert!(state.shared.revocation.is_revoked());
    }

    #[test]
    fn startup_preflight_reports_an_unavailable_desktop() {
        assert_eq!(startup_environment_error(true), None);
        assert_eq!(
            startup_environment_error(false),
            Some(NativeCaptureError::DesktopUnavailable)
        );
    }

    #[test]
    fn existing_stop_reason_wins_without_latching_a_later_environment_failure() {
        let stop = CaptureStop::default();
        stop.stop(StopReason::InvalidInput);
        let environment_checked = std::cell::Cell::new(false);

        let error = startup_completion_error(
            stop.reason(),
            || {
                environment_checked.set(true);
                startup_environment_error(false)
            },
            || stop.reason(),
        );

        assert_eq!(
            error,
            Some(NativeCaptureError::Stopped(StopReason::InvalidInput))
        );
        assert_eq!(stop.reason(), Some(StopReason::InvalidInput));
        assert!(!environment_checked.get());
    }
}
