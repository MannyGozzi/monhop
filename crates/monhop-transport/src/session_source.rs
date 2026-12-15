//! Source-side input routing with explicit transport and native effects.
//!
//! This controller is transport- and platform-free. Its caller must already have authenticated
//! the peer, obtained explicit sharing authorization, and normalized capture into the logical
//! coordinate spaces documented by [`NormalizedInput`]. The route tag assigned by the native hook
//! thread is authoritative: an event keeps that classification until its FIFO barrier is consumed.
//! The controller does not defer a cross-route event backlog. Its fixed key/button ledger records
//! held state synchronously, and any unexpected tag or unbound barrier fails closed.
//!
//! The negotiated base epoch carries peer-health control traffic for the whole session. Activation
//! epochs carry only activation, input, and release messages. Keeping those sequence spaces apart
//! lets a Ping race an activation without becoming an input-epoch violation.

use std::{
    fmt,
    sync::atomic::{AtomicBool, AtomicI8, Ordering},
    time::Duration,
};

use monhop_core::{
    DeviceId, DisplayId, Edge, EdgeTransition, FloorOwner, FloorPeer, FloorSnapshot, FloorState,
    HidUsage, LogicalRect, MAX_GROUP_PEERS, ModifierState, MouseButton, Platform, Point,
    PointerGesture, PointerOwnership, PointerTarget, SharedFloor, SystemGesture, Topology,
    TransitionAcknowledgement,
    clicks::{ClickCounter, SINGLE_CLICK},
    pointer_speed,
};
use monhop_protocol::{
    Button, DeclineReason, Frame, Key, MAX_LOGICAL_ORIGIN_ABS, Message, Motion, RateLimiter,
    SequenceGate, SessionEpoch,
};

use crate::session_clock::millis_u64;
use crate::session_health::{
    BARRIER_RESEND_AFTER, HOLD_LIMIT, HealthError, PeerHealth, RETREAT_AFTER, hold_stats,
};
use crate::session_pacer::MotionPacer;
use crate::session_quality::{LinkMonitor, LinkQuality, PathSample, TierChange};
use crate::session_startup::ReadyControl;

/// Off until the app applies the saved switch, so no activation asks for it before it decides.
static CONTROL_AS_COMMAND: AtomicBool = AtomicBool::new(false);

/// Whether this computer's keyboard asks a computer of the other platform it controls to translate
/// its modifiers (Ctrl as Command on a Mac, Command as Ctrl on Windows), from the next time the
/// pointer enters it.
pub fn set_control_as_command(enabled: bool) {
    CONTROL_AS_COMMAND.store(enabled, Ordering::Release);
}

/// Same until the app applies the saved step.
static POINTER_SPEED: AtomicI8 = AtomicI8::new(monhop_core::pointer_speed::SAME);

/// How fast this computer's pointer moves on the computers it controls, in steps either side of
/// Same, from the next motion it sends.
pub fn set_pointer_speed(step: i8) {
    use monhop_core::pointer_speed::{MAX_STEP, MIN_STEP};
    POINTER_SPEED.store(step.clamp(MIN_STEP, MAX_STEP), Ordering::Release);
}

/// Maximum effects produced by one controller call.
///
/// At most eight held modifiers and five held mouse buttons transfer at a route barrier. The
/// remaining slots hold required native control effects. Exceeding this bound fails closed.
pub const MAX_SOURCE_EFFECTS: usize = 16;

/// Logical px the pointer must move off the edge a crossing entered through to cross it again.
pub const ENTRY_GUARD_DISTANCE: f64 = 24.0;

/// Outward travel from a push's first record that carries the pointer over a linked edge, in the
/// controlling mouse's own units: three times a bump's 50, and below the 157 to 184 that logged
/// deliberate pushes gave up at under 250.
pub const PUSH_THROUGH_DISTANCE: f64 = 150.0;

/// A push that pauses this long starts over, so separate touches never add up.
pub const PUSH_THROUGH_RESET: Duration = Duration::from_millis(100);

/// Motion pushes only while its recent heading's outward part is at least this many times its
/// sideways part, within about 27 degrees of straight out: slides and corner throws lean further.
pub const PUSH_THROUGH_DIRECTNESS: f64 = 2.0;

/// Motion this long ago weighs 1/e as much in a push's recent heading: a decaying sum needs no
/// buffer, and 20 ms spans about 20 reports of a 1000 Hz mouse or one or two trackpad records.
pub const PUSH_THROUGH_RECENT: Duration = Duration::from_millis(20);

/// A push episode that ran this long gets one summary log line when it ends, for tuning.
pub const PUSH_THROUGH_LOGGED: Duration = Duration::from_millis(50);

/// A platform event converted into source-controller units.
///
/// `AbsoluteMotion` is a topology logical position. `RelativeMotion` is a delta in the capturing
/// mouse's own units, Windows raw counts or Mac points, which move as they are on this computer;
/// on another, each moves `gain` logical units (DIPs, one Mac point each). A Windows mouse driving
/// another computer sends logical DIPs, so its edge pushes count DIPs as a Mac's count points. Adapters convert
/// physical desktop pixels before constructing this type. Scroll is in signed wheel detents:
/// positive horizontal is right and positive vertical is up. Windows adapters divide 120-unit
/// detents, while macOS adapters divide 40-point detents after their horizontal inversion; both
/// preserve fractional values. A `Button` keeps the capture clock reading it was stamped with
/// when captured. Gestures are forwarded only while remote and never count as pointer motion.
#[derive(Clone, Copy, PartialEq)]
pub enum NormalizedInput {
    Key {
        usage: HidUsage,
        pressed: bool,
        repeat: bool,
        modifiers: ModifierState,
    },
    Button {
        button: MouseButton,
        pressed: bool,
        at: Duration,
    },
    AbsoluteMotion(Point),
    RelativeMotion {
        delta: Point,
        gain: f64,
    },
    Scroll {
        horizontal: f64,
        vertical: f64,
    },
    Gesture(PointerGesture),
    SystemGesture(SystemGesture),
    /// Native-capture FIFO barrier for a new route.
    RouteChanged {
        remote: bool,
        revision: u64,
    },
}

impl fmt::Debug for NormalizedInput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Self::Key { .. } => "Key",
            Self::Button { .. } => "Button",
            Self::AbsoluteMotion(_) => "AbsoluteMotion",
            Self::RelativeMotion { .. } => "RelativeMotion",
            Self::Scroll { .. } => "Scroll",
            Self::Gesture(_) => "Gesture",
            Self::SystemGesture(_) => "SystemGesture",
            Self::RouteChanged { .. } => "RouteChanged",
        };
        write!(formatter, "NormalizedInput::{name}([redacted])")
    }
}

impl NormalizedInput {
    /// Relative motion in units that are already logical, as a Mac's points are.
    pub const fn relative(delta: Point) -> Self {
        Self::RelativeMotion { delta, gain: 1.0 }
    }

    fn is_valid(self) -> bool {
        match self {
            Self::Key { usage, .. } => usage.is_valid(),
            Self::Button { .. } => true,
            Self::AbsoluteMotion(point) => valid_point(point),
            Self::RelativeMotion { delta, gain } => {
                valid_point(delta) && gain.is_finite() && gain >= 0.0
            }
            Self::Scroll {
                horizontal,
                vertical,
            } => {
                horizontal.is_finite()
                    && vertical.is_finite()
                    && horizontal.abs() <= 1_000_000.0
                    && vertical.abs() <= 1_000_000.0
            }
            Self::Gesture(gesture) => gesture.validate().is_ok(),
            Self::SystemGesture(_) => true,
            Self::RouteChanged { revision, .. } => revision != 0,
        }
    }
}

/// A normalized event with the native capture route that admitted it.
#[derive(Clone, Copy, PartialEq)]
pub struct TaggedInput {
    pub event: NormalizedInput,
    pub routing_revision: u64,
    pub remote: bool,
    pub floor_generation: u64,
}

impl fmt::Debug for TaggedInput {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("TaggedInput([redacted])")
    }
}

/// Required work for the authenticated transport owner or native capture owner.
#[derive(Clone, PartialEq)]
pub enum SourceEffect {
    /// Send this already-sequenced frame on the authenticated reliable stream.
    RemoteFrame(Frame),
    /// Atomically release locally delivered input, acquire remote suppression, and enqueue the
    /// remote route barrier. Bind the synchronously returned native ticket with
    /// [`SourceController::bind_capture_route`] before draining the capture queue.
    ActivateRemote { request: RouteRequest },
    /// Atomically release remote suppression, place the local cursor, restore native-owned held
    /// modifiers/buttons, and enqueue the local route barrier after receiver `ReleaseAck`.
    RestoreLocalAt {
        request: RouteRequest,
        display: DisplayId,
        position: Point,
    },
}

impl fmt::Debug for SourceEffect {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RemoteFrame(_) => formatter.write_str("SourceEffect::RemoteFrame([redacted])"),
            Self::ActivateRemote { request } => formatter
                .debug_struct("SourceEffect::ActivateRemote")
                .field("request", request)
                .finish(),
            Self::RestoreLocalAt { .. } => {
                formatter.write_str("SourceEffect::RestoreLocalAt([redacted])")
            }
        }
    }
}

/// Fixed-capacity effects from one controller call.
#[derive(Clone, PartialEq)]
pub struct SourceEffects {
    effects: [Option<SourceEffect>; MAX_SOURCE_EFFECTS],
    len: usize,
}

impl Default for SourceEffects {
    fn default() -> Self {
        Self {
            effects: std::array::from_fn(|_| None),
            len: 0,
        }
    }
}

impl SourceEffects {
    fn push(&mut self, effect: SourceEffect) -> Result<(), ()> {
        if self.len == MAX_SOURCE_EFFECTS {
            return Err(());
        }
        self.effects[self.len] = Some(effect);
        self.len += 1;
        Ok(())
    }

    pub fn iter(&self) -> impl ExactSizeIterator<Item = &SourceEffect> {
        self.effects[..self.len].iter().map(|effect| {
            effect
                .as_ref()
                .expect("effects below length are initialized")
        })
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

impl fmt::Debug for SourceEffects {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("SourceEffects([redacted])")
    }
}

/// Result from one controller operation.
#[derive(Debug, PartialEq)]
pub struct SourceOutcome {
    pub effects: SourceEffects,
    pub failure: Option<SourceFailure>,
    /// The floor and the remote capture route, still held for this computer, for the controller
    /// of `handover.to()`'s peer to take with [`SourceController::accept_handover`]. From
    /// `accept_handover` itself it is the refused handover coming back: nothing took it, so the
    /// caller restores local input at its return position and then frees its claim.
    pub handover: Option<Handover>,
}

/// The pointer leaving one peer's display straight for a third peer's, after the first peer
/// acknowledged its release. Native capture stays remote throughout.
///
/// Move-only: exactly one controller takes it, or exactly one orphan restore completes it.
#[derive(PartialEq)]
pub struct Handover {
    to: PointerTarget,
    entry: Point,
    to_edge: Edge,
    /// Motion since the crossing, in the entered display's units.
    carried: Point,
    at_button: Option<Point>,
    return_target: PointerTarget,
    return_position: Point,
    /// Returning for the peer that handed over.
    claim: FloorSnapshot,
    /// The free floor generation the trip began from.
    claimed_from: u64,
    route_revision: u64,
}

impl Handover {
    /// The third peer's display the pointer enters.
    pub fn to(&self) -> PointerTarget {
        self.to
    }

    /// The local display and position input returns to if no controller takes the handover.
    pub fn return_at(&self) -> (PointerTarget, Point) {
        (self.return_target, self.return_position)
    }

    /// The Returning floor the handover still holds.
    pub fn claim(&self) -> FloorSnapshot {
        self.claim
    }

    /// The remote capture route that stays in place.
    pub fn route_revision(&self) -> u64 {
        self.route_revision
    }
}

impl fmt::Debug for Handover {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Handover([redacted])")
    }
}

/// Construction failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceConfigError {
    UnknownLocalDisplay,
    LocalDisplayBelongsToAnotherMachine,
    Ownership,
    UnknownPeer,
}

/// A sticky source-controller failure. No variant includes input values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceFailure {
    ClockRegression,
    PeerHealth(HealthError),
    InvalidCapturedInput,
    InvalidKeyState,
    RouteMismatch,
    UnexpectedRouteBarrier,
    InvalidActivationAcknowledgement,
    InvalidReleaseAcknowledgement,
    InvalidRemoteFrame,
    RateLimited,
    NativeControl,
    Topology,
    Ownership,
    ProtocolEpochExhausted,
    SequenceExhausted,
    RouteRequestExhausted,
    EffectCapacityExceeded,
    /// The peer's link ended while the rest of the group runs on.
    LinkEnded,
}

/// Observable source routing mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceMode {
    Local,
    AwaitActivationAcknowledgement,
    AwaitRemoteCaptureBarrier,
    Remote,
    AwaitRemoteReleaseAcknowledgement,
    AwaitLocalCaptureBarrier,
    Failed,
}

/// An opaque request identity for one source-issued native route command.
///
/// It is not a capture ticket. Native suppression renewals can advance their tickets without a
/// route change, so the runtime must bind the actual returned ticket before reading capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RouteRequest(u64);

impl RouteRequest {
    pub const fn get(self) -> u64 {
        self.0
    }
}

/// The stable route's destination coordinate convention for a platform adapter.
///
/// This is read-only. It is `None` while a route change is awaiting a peer acknowledgement or a
/// native FIFO barrier, so an adapter cannot classify a pending route as active.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MotionTarget {
    pub target: PointerTarget,
    pub platform: Platform,
    pub scale_factor: f64,
}

impl MotionTarget {
    /// Target units per logical unit (a DIP, which is one Mac point): a Windows display's pixels
    /// at its scale.
    pub fn per_logical_unit(&self) -> f64 {
        match self.platform {
            Platform::Windows => self.scale_factor,
            Platform::MacOs => 1.0,
        }
    }
}

/// Pure source routing controller.
pub struct SourceController {
    floor: SharedFloor,
    floor_claim: Option<FloorSnapshot>,
    free_generation: u64,
    rebase_pointer: bool,
    /// This computer's own trip ended at a verified cursor, so its release needs no fresh poll.
    anchored_return: bool,
    enabled: bool,
    /// Native capture refuses suppression while input held since its start is down.
    capture_ready: bool,
    take_back: bool,
    declined: Option<(DisplayId, DisplayId, Option<Duration>, Duration)>,
    /// The decline logged for this streak, which ends on an acknowledgement or a pressure pause.
    decline_logged: Option<(DisplayId, DeclineReason)>,
    /// Display and edge the last crossing entered through, so sensor noise cannot bounce it back.
    entry_guard: Option<(DisplayId, Edge)>,
    /// One push per axis, so a corner's two linked edges push independently.
    edge_pushes: [Option<EdgePush>; 2],
    /// Where the hand has been heading, from relative motion.
    recent_motion: RecentMotion,
    peer_offset: Point,
    topology: Topology,
    /// The one machine this controller's link reaches; seams onto any other are not its own.
    peer: Option<DeviceId>,
    slot: FloorPeer,
    /// Third peers whose controllers can take a handover right now.
    reachable: [Option<DeviceId>; MAX_GROUP_PEERS],
    /// Set by the release acknowledgement that completes a handover, taken by `outcome`.
    handover: Option<Handover>,
    ownership: PointerOwnership,
    home: PointerTarget,
    state: State,
    base_epoch: SessionEpoch,
    input_epoch: SessionEpoch,
    outbound_input_sequence: u64,
    outbound_control_sequence: u64,
    inbound_input_epoch: Option<SessionEpoch>,
    inbound_input_sequence: Option<u64>,
    /// Newer than the last heartbeat counts and gaps are fine: an earlier build sends them as
    /// datagrams, possibly out of order, and a replaced one leaves a gap.
    inbound_heartbeats: SequenceGate,
    capture_route: CaptureRoute,
    next_route_request: u64,
    failed_route_request: Option<RouteRequest>,
    keys: [KeyState; 256],
    buttons: [ButtonState; 5],
    /// Numbers forwarded presses at the tracked peer cursor with this user's double-click interval.
    clicks: ClickCounter,
    health: PeerHealth,
    /// The link's quality, from this controller's challenges and the runtime's path samples.
    quality: LinkMonitor,
    logged_hopping: bool,
    /// Motion waiting for its slot while the link is degraded or bad.
    pacer: MotionPacer,
    remote_limiter: RateLimiter,
    last_now: Duration,
    remote_target: Option<PointerTarget>,
    failure: Option<SourceFailure>,
    /// Set while the peer has been silent past the retreat point and its barrier is unacknowledged.
    held_since: Option<Duration>,
    /// ReleaseAll frames the receiver still owes an acknowledgement for; the hold's barrier is
    /// the last of them, so the hold ends only once the count reaches zero.
    release_acks_pending: u32,
    hold_pong_seen: bool,
    barrier_sent_at: Duration,
    holds: u32,
    held_max: Duration,
    /// Read as the pointer enters the peer, so a change applies from the next crossing.
    control_as_command: &'static AtomicBool,
    /// Read once per motion record, so a change applies from the next one.
    pointer_speed: &'static AtomicI8,
    /// Asked before each crossing: a program confining the cursor owns it.
    pointer_confined: fn() -> bool,
    /// A held crossing was logged since the last crossing the cursor was free for.
    confinement_logged: bool,
}

#[derive(Clone, Copy)]
enum State {
    Local {
        target: PointerTarget,
        cursor: Option<Point>,
    },
    AwaitActivation {
        target: PointerTarget,
        entry: Point,
        return_target: PointerTarget,
        return_position: Point,
        ownership_epoch: u64,
        capture_already_remote: bool,
        /// Motion since the handover began, in `target`'s units, which carries on from `entry`
        /// once it lands.
        carried: Point,
        /// `carried` when a button first changed in flight between the other computer's
        /// displays, where that change lands.
        at_button: Option<Point>,
        /// Taken over from another peer's controller: the receiver holds nothing of this
        /// computer's yet, so its acknowledgement transfers held input as a fresh crossing does.
        handover: bool,
    },
    AwaitRemoteBarrier {
        target: PointerTarget,
        position: Point,
        /// Motion since the handover began, in `target`'s units, which moves the pointer on from
        /// `position` once the route is remote.
        carried: Point,
        return_target: PointerTarget,
        return_position: Point,
        request: RouteRequest,
        ticket: Option<u64>,
    },
    Remote {
        target: PointerTarget,
        position: Point,
        return_target: PointerTarget,
        return_position: Point,
    },
    AwaitReleaseAcknowledgement {
        local: PointerTarget,
        local_position: Point,
        /// Motion since an edge return began, which the restore moves on from `local_position`;
        /// `None` for a return that lands exactly where it was sent. During a handover it is in
        /// the handover display's units instead.
        carried: Option<Point>,
        ownership_epoch: Option<u64>,
        /// The acknowledgement hands the pointer to a third peer instead of restoring locally;
        /// `local` and `local_position` stay the restore point if it cannot.
        handover: Option<HandoverTarget>,
    },
    AwaitLocalBarrier {
        local: PointerTarget,
        position: Point,
        request: RouteRequest,
        ticket: Option<u64>,
    },
    Failed,
}

#[derive(Clone, Copy)]
struct HandoverTarget {
    to: PointerTarget,
    entry: Point,
    to_edge: Edge,
    at_button: Option<Point>,
}

/// Outward push held against one linked edge: a run of pushing motion, arriving included, whose
/// travel counts from its first record.
#[derive(Clone, Copy)]
struct EdgePush {
    display: DisplayId,
    edge: Edge,
    /// When the run began and last pushed; unset until pushing motion starts one.
    run: Option<(Duration, Duration)>,
    /// Outward relative travel this run, in the controlling mouse's own units.
    travel: f64,
    /// Depth past the edge line that absolute samples gained this run.
    reach: f64,
    /// The last absolute sample, which the next one's step is measured from.
    sample: Option<Point>,
    /// Where the absolute samples have been heading.
    heading: RecentMotion,
    /// Outward records this run that leaned too far sideways to push, for the episode log.
    off_axis: u32,
    /// The run reached the full push since it was last armed; it crossed if the pointer landed.
    reached: bool,
}

impl EdgePush {
    fn new(display: DisplayId, edge: Edge) -> Self {
        Self {
            display,
            edge,
            run: None,
            travel: 0.0,
            reach: 0.0,
            sample: None,
            heading: RecentMotion::default(),
            off_axis: 0,
            reached: false,
        }
    }

    /// Pushing motion at `now` extends the run, or starts it over after a pause; yields the run
    /// that pause ended.
    fn moved_out(&mut self, now: Duration) -> Option<EdgePush> {
        if let Some((started, last)) = self.run
            && now.saturating_sub(last) < PUSH_THROUGH_RESET
        {
            self.run = Some((started, now));
            return None;
        }
        let ended = self.run.is_some().then_some(*self);
        self.rearm();
        self.off_axis = 0;
        self.run = Some((now, now));
        ended
    }

    /// Travel counts from here again.
    fn rearm(&mut self) {
        self.travel = 0.0;
        self.reach = 0.0;
        self.reached = false;
    }

    fn live(&self, now: Duration) -> bool {
        self.run
            .is_some_and(|(_, last)| now.saturating_sub(last) < PUSH_THROUGH_RESET)
    }

    fn through(&self) -> bool {
        self.counted() >= PUSH_THROUGH_DISTANCE
    }

    /// How far past the full push a record adding `step` carried it: all of that record's travel
    /// when a wall or a decline held an earlier full push.
    fn beyond(&self, step: f64) -> f64 {
        (self.counted() - PUSH_THROUGH_DISTANCE).min(step)
    }

    /// An absolute sample and its relative half measure the same step, so the larger counts.
    fn counted(&self) -> f64 {
        self.travel.max(self.reach)
    }
}

/// Why a push episode ended, as its summary log line gives it.
#[derive(Clone, Copy, Debug)]
enum PushEnd {
    Crossed,
    Pause,
    Inward,
    Cleared,
}

/// Motion summed with older motion fading over PUSH_THROUGH_RECENT.
#[derive(Clone, Copy, Default)]
struct RecentMotion {
    sum: Point,
    at: Duration,
}

impl RecentMotion {
    /// Adds `delta` at `now`; yields the faded sum.
    fn add(&mut self, delta: Point, now: Duration) -> Point {
        let age = now.saturating_sub(self.at).as_secs_f64();
        let fade = (-age / PUSH_THROUGH_RECENT.as_secs_f64()).exp();
        self.sum = Point::new(self.sum.x * fade + delta.x, self.sum.y * fade + delta.y);
        self.at = now;
        self.sum
    }
}

/// One relative motion record: the controlling mouse's own units, the logical units each moves on
/// another computer, and the pointer speed it moves there at.
#[derive(Clone, Copy)]
struct Relative {
    delta: Point,
    gain: f64,
    speed: f64,
}

#[derive(Clone, Copy)]
struct CaptureRoute {
    remote: bool,
    revision: u64,
    /// This controller issued the route, so only it may restore it. A route adopted from another
    /// peer's controller is tracked for tagging and revisions alone.
    owned: bool,
}

#[derive(Clone, Copy, Default)]
struct KeyState {
    physical: bool,
    remote: bool,
}

#[derive(Clone, Copy, Default)]
struct ButtonState {
    physical: bool,
    remote: bool,
    /// Sent with the remote press and repeated on its release, so the peer sees one multi-click.
    remote_clicks: u8,
}

fn heartbeat_gate(epoch: SessionEpoch, last: Option<u64>) -> SequenceGate {
    let mut gate = SequenceGate::default();
    gate.activate_epoch(epoch).expect("fresh heartbeat gate");
    gate.seed_heartbeat(last);
    gate
}

impl SourceController {
    /// Creates a controller after core topology validation and authenticated session setup.
    ///
    /// The first remote activation uses `session_epoch + 1`, matching the receiver's v2 anchored
    /// activation rule. `session_epoch` itself remains the control Ping/Pong epoch forever.
    /// `next_control_sequence` is the first unused sequence after the authenticated handshake.
    pub fn new(
        topology: Topology,
        local_machine: DeviceId,
        local_display: DisplayId,
        session_epoch: SessionEpoch,
        next_control_sequence: u64,
        now: Duration,
    ) -> Result<Self, SourceConfigError> {
        let display = topology
            .display(local_display)
            .map_err(|_| SourceConfigError::UnknownLocalDisplay)?;
        if display.machine != local_machine {
            return Err(SourceConfigError::LocalDisplayBelongsToAnotherMachine);
        }
        let home = PointerTarget::new(local_machine, local_display);
        let ownership =
            PointerOwnership::new(local_machine, home).map_err(|_| SourceConfigError::Ownership)?;
        // A pairwise topology names its peer; a group's must be named with `with_peer`.
        let peer = {
            let mut others = topology
                .displays()
                .map(|display| display.machine)
                .filter(|machine| *machine != local_machine);
            others
                .next()
                .filter(|first| others.all(|machine| machine == *first))
        };
        Ok(Self {
            floor: SharedFloor::new(),
            floor_claim: None,
            free_generation: 1,
            rebase_pointer: false,
            anchored_return: false,
            enabled: true,
            capture_ready: true,
            take_back: false,
            declined: None,
            decline_logged: None,
            entry_guard: None,
            edge_pushes: [None; 2],
            recent_motion: RecentMotion::default(),
            peer_offset: Point::default(),
            topology,
            peer,
            slot: FloorPeer::SOLE,
            reachable: [None; MAX_GROUP_PEERS],
            handover: None,
            ownership,
            home,
            state: State::Local {
                target: home,
                cursor: None,
            },
            base_epoch: session_epoch,
            input_epoch: session_epoch,
            outbound_input_sequence: 0,
            outbound_control_sequence: next_control_sequence,
            inbound_input_epoch: None,
            inbound_input_sequence: None,
            inbound_heartbeats: heartbeat_gate(session_epoch, next_control_sequence.checked_sub(1)),
            capture_route: CaptureRoute {
                remote: false,
                revision: 0,
                owned: true,
            },
            next_route_request: 1,
            failed_route_request: None,
            keys: [KeyState::default(); 256],
            buttons: [ButtonState::default(); 5],
            clicks: ClickCounter::default(),
            health: PeerHealth::new(now),
            quality: LinkMonitor::default(),
            logged_hopping: false,
            pacer: MotionPacer::default(),
            remote_limiter: RateLimiter::new(20_000).expect("bounded remote control rate"),
            last_now: now,
            remote_target: None,
            failure: None,
            held_since: None,
            release_acks_pending: 0,
            hold_pong_seen: false,
            barrier_sent_at: Duration::ZERO,
            holds: 0,
            held_max: Duration::ZERO,
            control_as_command: &CONTROL_AS_COMMAND,
            pointer_speed: &POINTER_SPEED,
            pointer_confined: || false,
            confinement_logged: false,
        })
    }

    /// Both directional controllers share the same owner-tagged floor.
    pub fn with_floor(mut self, floor: SharedFloor, enabled: bool) -> Self {
        self.free_generation = floor.snapshot().generation;
        self.floor = floor;
        self.enabled = enabled;
        self
    }

    /// Reads the keyboard switch from `switch` instead of the app's [`set_control_as_command`].
    pub fn with_control_as_command(mut self, switch: &'static AtomicBool) -> Self {
        self.control_as_command = switch;
        self
    }

    /// Reads the pointer speed from `step` instead of the app's [`set_pointer_speed`].
    pub fn with_pointer_speed(mut self, step: &'static AtomicI8) -> Self {
        self.pointer_speed = step;
        self
    }

    /// Asks `confined` before each crossing whether a program holds the cursor; unset, none does.
    pub fn with_pointer_confinement(mut self, confined: fn() -> bool) -> Self {
        self.pointer_confined = confined;
        self
    }

    /// Names the one peer of a group topology this controller's link reaches, and the floor slot
    /// that peer holds the floor under.
    pub fn with_peer(mut self, peer: DeviceId, slot: FloorPeer) -> Result<Self, SourceConfigError> {
        let known = self
            .topology
            .displays()
            .any(|display| display.machine == peer);
        if peer == self.home.machine || !known || slot == FloorPeer::NONE {
            return Err(SourceConfigError::UnknownPeer);
        }
        self.peer = Some(peer);
        self.slot = slot;
        Ok(self)
    }

    /// The third peers whose controllers can take a handover now; every other seam between two
    /// peers stays a wall.
    pub fn set_reachable(&mut self, peers: &[DeviceId]) {
        self.reachable = [None; MAX_GROUP_PEERS];
        for (slot, peer) in self.reachable.iter_mut().zip(peers) {
            *slot = Some(*peer);
        }
    }

    /// Starts a controller that joins a running group from the group's physical ledger and its
    /// current capture route, which another controller issued.
    pub fn seed_from_group(
        &mut self,
        keys: &[HidUsage],
        buttons: &[MouseButton],
        route: (bool, u64),
        capture_ready: bool,
    ) -> Result<(), SourceFailure> {
        if let Some(failure) = self.failure {
            return Err(failure);
        }
        if !matches!(self.state, State::Local { .. }) || self.floor_claim.is_some() {
            return Err(SourceFailure::Ownership);
        }
        let (remote, revision) = route;
        if (remote && revision == 0) || revision < self.capture_route.revision {
            return Err(SourceFailure::RouteMismatch);
        }
        if keys.iter().any(|usage| !usage.is_valid()) {
            return Err(SourceFailure::InvalidKeyState);
        }
        for state in &mut self.keys {
            state.physical = false;
        }
        for state in &mut self.buttons {
            state.physical = false;
        }
        for usage in keys {
            self.keys[usize::from(usage.0)].physical = true;
        }
        for button in buttons {
            self.buttons[button.index()].physical = true;
        }
        self.capture_route = CaptureRoute {
            remote,
            revision,
            owned: false,
        };
        self.capture_ready = capture_ready;
        Ok(())
    }

    pub fn floor_generation(&self) -> u64 {
        self.floor.snapshot().generation
    }

    pub fn set_peer_offset(&mut self, offset: Point) {
        self.peer_offset = offset;
    }

    /// This computer's user setting, read once per session.
    pub fn set_double_click_interval(&mut self, interval: Duration) {
        self.clicks = ClickCounter::new(interval);
    }

    /// Input seen during readiness updates only the physical ledger.
    pub(crate) fn inherit_bookkeeping(&mut self, earlier: &Self) {
        self.keys = earlier.keys;
        self.buttons = earlier.buttons;
        self.capture_ready = earlier.capture_ready;
    }

    /// Every seam is a wall until native capture can suppress; local tracking continues meanwhile.
    pub fn set_capture_ready(&mut self, ready: bool) {
        self.capture_ready = ready;
    }

    pub(crate) fn bookkeeping(&mut self, record: TaggedInput) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        match record.event {
            NormalizedInput::Key { .. } | NormalizedInput::Button { .. } => {
                self.apply_local(record.event, self.last_now, &mut effects)
            }
            _ => {}
        }
        self.outcome(effects)
    }

    fn local_crossing_allowed(&mut self) -> bool {
        let floor = self.floor.snapshot();
        if floor.state != FloorState::Free {
            return false;
        }
        if floor.generation != self.free_generation {
            self.free_generation = floor.generation;
            self.rebase_pointer = true;
        }
        self.enabled && !self.rebase_pointer
    }

    /// A handover in flight whose captured relative motion the pointer carries on with.
    fn carries_pending_motion(&self) -> bool {
        matches!(
            self.state,
            State::AwaitActivation {
                capture_already_remote: false,
                ..
            } | State::AwaitActivation { handover: true, .. }
                | State::AwaitRemoteBarrier { .. }
                | State::AwaitReleaseAcknowledgement {
                    carried: Some(_),
                    ..
                }
        )
    }

    /// Captured under this computer's own floor, from the free floor it last left to its claim.
    fn claimed_generation(&self, generation: u64) -> bool {
        self.floor_claim
            .is_some_and(|claim| (self.free_generation..=claim.generation).contains(&generation))
    }

    fn release_floor(&mut self) {
        let anchored = std::mem::take(&mut self.anchored_return);
        if let Some(owned) = self.floor_claim.take() {
            match self.floor.transition(owned, FloorState::Free) {
                // No inbound claim came between, so the pointer needs no rebase from a poll.
                Ok(free) if anchored => self.free_generation = free.generation,
                Ok(_) => {}
                Err(_) => {
                    self.floor.release(FloorOwner::Outbound, owned.generation);
                }
            }
        }
    }

    pub(crate) fn after_startup(
        topology: Topology,
        source: DeviceId,
        initial_display: DisplayId,
        mut control: ReadyControl,
    ) -> Result<Self, SourceFailure> {
        control
            .health
            .check(control.now)
            .map_err(SourceFailure::PeerHealth)?;
        let mut controller = Self::new(
            topology,
            source,
            initial_display,
            control.epoch,
            control.next_outgoing,
            control.now,
        )
        .map_err(|_| SourceFailure::Topology)?;
        controller.finish_startup(control)?;
        Ok(controller)
    }

    pub(crate) fn finish_startup(&mut self, control: ReadyControl) -> Result<(), SourceFailure> {
        self.outbound_control_sequence = control.next_heartbeat_out;
        self.inbound_heartbeats = heartbeat_gate(control.epoch, control.last_heartbeat_in);
        self.health = control.health;
        self.remote_limiter = control.limiter;
        self.last_now = control.now;
        Ok(())
    }

    pub fn mode(&self) -> SourceMode {
        match self.state {
            State::Local { .. } => SourceMode::Local,
            State::AwaitActivation { .. } => SourceMode::AwaitActivationAcknowledgement,
            State::AwaitRemoteBarrier { .. } => SourceMode::AwaitRemoteCaptureBarrier,
            State::Remote { .. } => SourceMode::Remote,
            State::AwaitReleaseAcknowledgement { .. } => {
                SourceMode::AwaitRemoteReleaseAcknowledgement
            }
            State::AwaitLocalBarrier { .. } => SourceMode::AwaitLocalCaptureBarrier,
            State::Failed => SourceMode::Failed,
        }
    }

    pub fn failure(&self) -> Option<SourceFailure> {
        self.failure
    }

    /// When the current hold began: input is local and the session waits for the link.
    pub fn held_since(&self) -> Option<Duration> {
        self.held_since
    }

    /// How many holds this session survived and the longest one, including one still running.
    pub fn hold_stats(&self, now: Duration) -> (u32, Duration) {
        hold_stats(self.holds, self.held_max, self.held_since, now)
    }

    /// Returns the remaining fresh-peer time available for native suppression.
    ///
    /// The runtime must grant a lease shorter than this value, with its own scheduling margin. A
    /// received input frame or Ping does not refresh this budget. Only a validated `Pong` does.
    /// An error does not emit cleanup effects because this query is intended for the native lease
    /// owner; it must decline renewal and let the bounded lease expire, while the next controller
    /// operation emits the normal fail-closed cleanup effects. A remote route another controller
    /// issued or took over is never renewed here: its lease is that controller's to keep.
    pub fn suppression_budget(&mut self, now: Duration) -> Result<Duration, SourceFailure> {
        if let Some(failure) = self.failure {
            return Err(failure);
        }
        if now < self.last_now {
            return Err(SourceFailure::ClockRegression);
        }
        self.last_now = now;
        if self.held_since.is_some() {
            return Err(SourceFailure::PeerHealth(HealthError::DeadlineExpired));
        }
        if self.capture_route.remote && !self.capture_route.owned {
            return Err(SourceFailure::Ownership);
        }
        self.health
            .remaining(now)
            .map_err(SourceFailure::PeerHealth)
    }

    pub fn capture_route(&self) -> (bool, u64) {
        (self.capture_route.remote, self.capture_route.revision)
    }

    /// Whether the current capture route is this controller's: the initial local one, one it
    /// issued, or one it took over by handover. Only then may it renew or restore that route.
    pub fn owns_capture_route(&self) -> bool {
        self.capture_route.owned
    }

    /// Returns the display relative motion lands on, the active one or the one a hop between the
    /// other computer's displays is landing on, and its logical scale; `None` while a route
    /// change is pending.
    pub fn motion_target(&self) -> Option<MotionTarget> {
        let target = match self.state {
            State::Local { target, .. }
            | State::Remote { target, .. }
            | State::AwaitActivation {
                target,
                capture_already_remote: true,
                ..
            } => target,
            State::AwaitActivation { .. }
            | State::AwaitRemoteBarrier { .. }
            | State::AwaitReleaseAcknowledgement { .. }
            | State::AwaitLocalBarrier { .. }
            | State::Failed => return None,
        };
        self.motion_target_for(target)
    }

    fn motion_target_for(&self, target: PointerTarget) -> Option<MotionTarget> {
        let display = self.topology.display(target.display).ok()?;
        let platform = self
            .topology
            .machine_for_display(target.display)
            .ok()?
            .platform;
        Some(MotionTarget {
            target,
            platform,
            scale_factor: display.scale_factor,
        })
    }

    /// Binds a source route request to the actual ticket returned by native control.
    ///
    /// Call synchronously after native command submission and before reading another capture
    /// record. Lease renewals can advance native ticket values independently, so this ticket must
    /// never be inferred from the request identity.
    pub fn bind_capture_route(
        &mut self,
        request: RouteRequest,
        ticket: u64,
        now: Duration,
    ) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() && self.failed_route_request != Some(request) {
            return self.outcome(effects);
        }
        if !self.observe_time(now, &mut effects) {
            return self.outcome(effects);
        }
        if ticket == 0 || ticket <= self.capture_route.revision {
            self.fail(SourceFailure::RouteMismatch, &mut effects);
            return self.outcome(effects);
        }
        let mut accepted = false;
        match &mut self.state {
            State::AwaitRemoteBarrier {
                request: expected,
                ticket: expected_ticket,
                ..
            }
            | State::AwaitLocalBarrier {
                request: expected,
                ticket: expected_ticket,
                ..
            } if *expected == request && expected_ticket.is_none() => {
                *expected_ticket = Some(ticket);
                accepted = true;
            }
            State::Failed if self.failed_route_request == Some(request) => {
                self.failed_route_request = None;
                accepted = true;
            }
            _ => {}
        }
        if !accepted {
            self.fail(SourceFailure::RouteMismatch, &mut effects);
        }
        self.outcome(effects)
    }

    /// Records that native control rejected a requested route change.
    pub fn fail_capture_route_submission(
        &mut self,
        request: RouteRequest,
        now: Duration,
    ) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() && self.failed_route_request != Some(request) {
            return self.outcome(effects);
        }
        if self.observe_time(now, &mut effects) {
            self.fail(SourceFailure::NativeControl, &mut effects);
        }
        self.outcome(effects)
    }

    /// Native capture refused the activation because it cannot suppress yet: the peer that already
    /// acknowledged is released and the pointer stays home, as after a decline.
    pub fn refuse_capture_activation(
        &mut self,
        request: RouteRequest,
        now: Duration,
    ) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() || !self.observe_time(now, &mut effects) {
            return self.outcome(effects);
        }
        match self.state {
            State::AwaitRemoteBarrier {
                target,
                return_target,
                return_position,
                request: expected,
                ticket: None,
                ..
            } if expected == request => {
                self.capture_ready = false;
                self.take_back = false;
                self.declined = Some((return_target.display, target.display, Some(now), now));
                log::info!("return: this computer's capture could not take over input yet");
                self.begin_return_to(return_target, return_position, None, None, &mut effects);
            }
            _ => self.fail(SourceFailure::NativeControl, &mut effects),
        }
        self.outcome(effects)
    }

    /// Applies one capture event in native FIFO order.
    pub fn on_captured(&mut self, record: TaggedInput, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() {
            return self.outcome(effects);
        }
        if !self.observe_time(now, &mut effects)
            || !self.check_health(now, &mut effects)
            || !record.event.is_valid()
        {
            if self.failure.is_none() {
                self.fail(SourceFailure::InvalidCapturedInput, &mut effects);
            }
            return self.outcome(effects);
        }
        if let NormalizedInput::RouteChanged { remote, revision } = record.event {
            if record.remote != remote || record.routing_revision != revision {
                self.fail(SourceFailure::RouteMismatch, &mut effects);
            } else {
                self.on_route_changed(remote, revision, &mut effects);
            }
            return self.outcome(effects);
        }
        if record.remote != self.capture_route.remote
            || record.routing_revision != self.capture_route.revision
        {
            self.fail(SourceFailure::RouteMismatch, &mut effects);
            return self.outcome(effects);
        }
        if matches!(
            record.event,
            NormalizedInput::AbsoluteMotion(_) | NormalizedInput::RelativeMotion { .. }
        ) {
            let floor = self.floor.snapshot();
            let permitted = if self.carries_pending_motion() {
                matches!(record.event, NormalizedInput::RelativeMotion { .. })
                    && self.claimed_generation(record.floor_generation)
            } else if self.capture_route.remote {
                floor.state == FloorState::Sending && record.floor_generation == floor.generation
            } else {
                self.local_crossing_allowed() && record.floor_generation == self.free_generation
            };
            if !permitted {
                return self.outcome(effects);
            }
        }
        if self.capture_route.remote {
            self.apply_remote(record.event, now, &mut effects);
        } else {
            self.apply_local(record.event, now, &mut effects);
        }
        self.outcome(effects)
    }

    /// Applies an authenticated, decoded frame from the paired receiver.
    pub fn on_remote_frame(&mut self, frame: &Frame, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() {
            return self.outcome(effects);
        }
        if !self.observe_time(now, &mut effects) || !self.check_health(now, &mut effects) {
            return self.outcome(effects);
        }
        if self.failure.is_some() {
            return self.outcome(effects);
        }
        if self.remote_limiter.allow_at(millis_u64(now)).is_err() {
            self.fail(SourceFailure::RateLimited, &mut effects);
            return self.outcome(effects);
        }
        match frame.message {
            // An earlier build's datagrams may arrive out of order and a replaced heartbeat leaves a
            // gap: a stale one is dropped, never answered or trusted.
            Message::Ping(token) => {
                if self.inbound_heartbeats.accept_heartbeat(frame).is_ok() {
                    self.push_control(Message::Pong(token), &mut effects);
                }
                return self.outcome(effects);
            }
            Message::Pong(token) => {
                if self.inbound_heartbeats.accept_heartbeat(frame).is_ok() {
                    self.on_pong(token, now, &mut effects);
                }
                return self.outcome(effects);
            }
            // The receiver acknowledges every ReleaseAll in order; outside the ordinary return
            // path each one is a barrier acknowledgement.
            Message::ReleaseAck
                if self.release_acks_pending > 0
                    && !matches!(self.state, State::AwaitReleaseAcknowledgement { .. }) =>
            {
                // The receiver may never have been activated for this epoch: the barrier ack
                // is then the first frame of the epoch and opens it.
                let epoch_open = self.inbound_input_epoch == Some(self.input_epoch)
                    || self.activate_input_epoch(frame.epoch);
                if frame.epoch != self.input_epoch
                    || !epoch_open
                    || !self.accept_input_sequence(frame.sequence)
                {
                    self.fail(SourceFailure::InvalidReleaseAcknowledgement, &mut effects);
                } else {
                    self.release_acks_pending -= 1;
                    self.try_resume(now);
                }
                return self.outcome(effects);
            }
            _ => {}
        }
        if matches!(frame.message, Message::TakeBack) {
            // A take-back may precede an activation acknowledgement in the response epoch.
            let previous_reanchor = matches!(
                self.state,
                State::AwaitActivation {
                    capture_already_remote: true,
                    ..
                }
            ) && self.inbound_input_epoch == Some(frame.epoch)
                && frame.epoch < self.input_epoch;
            let accepted = if previous_reanchor {
                let fresh = self
                    .inbound_input_sequence
                    .is_none_or(|last| frame.sequence > last);
                if fresh {
                    self.inbound_input_sequence = Some(frame.sequence);
                }
                fresh
            } else {
                let opened = self.inbound_input_epoch == Some(frame.epoch)
                    || (matches!(self.state, State::AwaitActivation { .. })
                        && frame.epoch == self.input_epoch
                        && self.activate_input_epoch(frame.epoch));
                frame.epoch == self.input_epoch
                    && opened
                    && self.accept_input_sequence(frame.sequence)
            };
            if !accepted && !self.late_take_back(frame.epoch) {
                self.fail(SourceFailure::InvalidRemoteFrame, &mut effects);
            } else if accepted
                && !matches!(
                    self.state,
                    State::Local { .. }
                        | State::AwaitLocalBarrier { .. }
                        | State::AwaitReleaseAcknowledgement { .. }
                )
            {
                self.take_back = true;
            }
            return self.outcome(effects);
        }
        if self.held_since.is_some() {
            // Anything else while held is from before the barrier and proves nothing.
            return self.outcome(effects);
        }
        match self.state {
            State::AwaitActivation {
                target,
                entry,
                return_target,
                return_position,
                ownership_epoch,
                capture_already_remote,
                carried,
                at_button,
                handover,
            } => {
                let decline = match frame.message {
                    Message::ActivationDeclined { display_id, reason }
                        if display_id == target.display =>
                    {
                        Some(reason)
                    }
                    _ => None,
                };
                let valid = frame.epoch == self.input_epoch
                    && (decline.is_some()
                        || matches!(frame.message, Message::ActivationAck(display) if display == target.display))
                    && (self.inbound_input_epoch == Some(frame.epoch)
                        || self.activate_input_epoch(frame.epoch))
                    && self.accept_input_sequence(frame.sequence);
                if !valid {
                    self.fail(
                        SourceFailure::InvalidActivationAcknowledgement,
                        &mut effects,
                    );
                    return self.outcome(effects);
                }
                if let Some(reason) = decline {
                    if !self.recover_ownership_at(return_target) {
                        self.fail(SourceFailure::Ownership, &mut effects);
                        return self.outcome(effects);
                    }
                    self.remote_target = None;
                    self.clear_remote_delivery();
                    self.take_back = false;
                    self.entry_guard = None;
                    for push in self.edge_pushes.iter_mut().flatten() {
                        push.rearm();
                    }
                    self.declined = Some((return_target.display, target.display, Some(now), now));
                    // A pressed seam retries every DECLINE_RETRY_AFTER: one line per streak.
                    if self.decline_logged != Some((target.display, reason)) {
                        self.decline_logged = Some((target.display, reason));
                        if handover {
                            log::info!("return: the handover was declined ({reason:?})");
                        } else if capture_already_remote {
                            log::info!("return: the other computer declined control ({reason:?})");
                        } else {
                            log::info!("crossing declined by the other computer ({reason:?})");
                        }
                    }
                    if capture_already_remote {
                        if let Some(owned) = self.floor_claim {
                            match self.floor.transition(owned, FloorState::Returning) {
                                Ok(returning) => self.floor_claim = Some(returning),
                                Err(_) => {
                                    self.fail(SourceFailure::Ownership, &mut effects);
                                    return self.outcome(effects);
                                }
                            }
                        }
                        self.push_input(Message::ReleaseAll, &mut effects);
                        self.state = State::AwaitReleaseAcknowledgement {
                            local: return_target,
                            local_position: return_position,
                            carried: None,
                            ownership_epoch: None,
                            handover: None,
                        };
                    } else {
                        self.state = State::Local {
                            target: return_target,
                            cursor: Some(return_position),
                        };
                        self.anchored_return = true;
                        self.release_floor();
                    }
                    return self.outcome(effects);
                }
                self.decline_logged = None;
                self.landed();
                if !capture_already_remote {
                    let Some(owned) = self.floor_claim else {
                        self.fail(SourceFailure::Ownership, &mut effects);
                        return self.outcome(effects);
                    };
                    match self.floor.transition(owned, FloorState::Sending) {
                        Ok(sending) => self.floor_claim = Some(sending),
                        Err(_) => {
                            self.fail(SourceFailure::Ownership, &mut effects);
                            return self.outcome(effects);
                        }
                    }
                }
                if self
                    .ownership
                    .acknowledge_transition(TransitionAcknowledgement {
                        target,
                        epoch: ownership_epoch,
                    })
                    .is_err()
                {
                    self.fail(SourceFailure::Ownership, &mut effects);
                    return self.outcome(effects);
                }
                self.remote_target = Some(target);
                if capture_already_remote {
                    let Ok(display) = self.topology.display(target.display) else {
                        self.fail(SourceFailure::Topology, &mut effects);
                        return self.outcome(effects);
                    };
                    let bounds = display.bounds();
                    let landed = |by: Point| {
                        bounds.clamp_half_open(Point::new(entry.x + by.x, entry.y + by.y))
                    };
                    let changed = landed(at_button.unwrap_or(carried));
                    let position = landed(carried);
                    // Buttons changed in flight land where the hand was then; it moves on after.
                    if changed != entry {
                        let sent = self.peer_point(target.display, changed);
                        self.push_input(Message::Motion(Motion::Absolute(sent)), &mut effects);
                    }
                    if handover {
                        // As at a fresh crossing, only modifiers and buttons follow the pointer
                        // onto another computer: with both motions, at most 15 effects of
                        // MAX_SOURCE_EFFECTS, so held ordinary keys cannot all fit as well.
                        self.transfer_to_remote(&mut effects);
                    } else {
                        self.synchronize_reanchored_remote_input(&mut effects);
                    }
                    if self.failure.is_none() && position != changed {
                        let sent = self.peer_point(target.display, position);
                        self.push_input(Message::Motion(Motion::Absolute(sent)), &mut effects);
                    }
                    if self.failure.is_none() {
                        self.state = State::Remote {
                            target,
                            position,
                            return_target,
                            return_position,
                        };
                    }
                } else {
                    let Some(request) = self.allocate_route_request(&mut effects) else {
                        return self.outcome(effects);
                    };
                    if !self.push_effect(SourceEffect::ActivateRemote { request }, &mut effects) {
                        return self.outcome(effects);
                    }
                    self.state = State::AwaitRemoteBarrier {
                        target,
                        position: entry,
                        carried,
                        return_target,
                        return_position,
                        request,
                        ticket: None,
                    };
                }
            }
            State::AwaitReleaseAcknowledgement { .. } => {
                if frame.epoch != self.input_epoch
                    || !matches!(frame.message, Message::ReleaseAck)
                    || !self.accept_input_sequence(frame.sequence)
                {
                    self.fail(SourceFailure::InvalidReleaseAcknowledgement, &mut effects);
                } else {
                    self.complete_remote_release(&mut effects);
                }
            }
            _ => self.fail(SourceFailure::InvalidRemoteFrame, &mut effects),
        }
        self.outcome(effects)
    }

    /// Once held or home, a TakeBack the stall delayed past a reanchor is stale, not hostile. It
    /// is ignored when its epoch is neither older than the last one opened nor one never begun.
    fn late_take_back(&self, epoch: SessionEpoch) -> bool {
        (self.held_since.is_some()
            || matches!(
                self.state,
                State::Local { .. } | State::AwaitLocalBarrier { .. }
            ))
            && epoch <= self.input_epoch
            && self
                .inbound_input_epoch
                .is_none_or(|opened| epoch >= opened)
    }

    /// Sends `ReleaseAll` and waits for the receiver's post-delivery `ReleaseAck`.
    ///
    /// Native local routing remains disabled until that acknowledgement has been accepted.
    pub fn request_local(&mut self, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() {
            return self.outcome(effects);
        }
        if !self.observe_time(now, &mut effects) || !self.check_health(now, &mut effects) {
            return self.outcome(effects);
        }
        let (local, local_position) = match self.state {
            State::Remote {
                return_target,
                return_position,
                ..
            } => (return_target, return_position),
            _ => return self.outcome(effects),
        };
        log::info!("return: requested on this computer");
        self.begin_return_to(local, local_position, None, None, &mut effects);
        self.outcome(effects)
    }

    /// Takes the floor and remote capture route another peer's controller handed over, and asks
    /// this peer to activate at the entry. Refused, the handover comes back in the outcome.
    pub fn accept_handover(&mut self, handover: Handover, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        let checked = self.failure.is_none()
            && self.observe_time(now, &mut effects)
            && self.check_health(now, &mut effects);
        // A peer already past the retreat point would only hand the pointer straight home.
        let acceptable = checked
            && self.failure.is_none()
            && self.enabled
            && self.capture_ready
            && self.held_since.is_none()
            && now.saturating_sub(self.health.last_response()) < RETREAT_AFTER
            && matches!(self.state, State::Local { .. })
            && self.floor_claim.is_none()
            && self.peer == Some(handover.to.machine)
            && self.is_peer_display(handover.to.display)
            && handover.return_target.machine == self.home.machine
            && self.is_home_display(handover.return_target.display)
            && handover.route_revision != 0
            && handover.route_revision >= self.capture_route.revision;
        let taken = acceptable
            .then(|| self.floor.hand_over(handover.claim, self.slot).ok())
            .flatten();
        let Some(sending) = taken else {
            if self.failure.is_none() {
                log::info!("handover: this computer's link could not take the pointer");
            }
            self.handover = Some(handover);
            return self.outcome(effects);
        };
        self.floor_claim = Some(sending);
        self.free_generation = handover.claimed_from;
        self.rebase_pointer = false;
        self.capture_route = CaptureRoute {
            remote: true,
            revision: handover.route_revision,
            owned: true,
        };
        self.take_back = false;
        self.declined = None;
        self.state = State::Local {
            target: handover.return_target,
            cursor: Some(handover.return_position),
        };
        self.begin_remote_activation(
            handover.to,
            handover.entry,
            handover.to_edge,
            handover.return_target,
            handover.return_position,
            true,
            &mut effects,
        );
        if let State::AwaitActivation {
            carried,
            at_button,
            handover: taken_over,
            ..
        } = &mut self.state
        {
            *carried = handover.carried;
            *at_button = handover.at_button;
            *taken_over = true;
        }
        self.outcome(effects)
    }

    /// Adopts a capture route barrier another peer's controller issued. It only tags records and
    /// advances revisions: this controller never restores a route it did not issue.
    pub fn observe_foreign_route(
        &mut self,
        remote: bool,
        revision: u64,
        now: Duration,
    ) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() || !self.observe_time(now, &mut effects) {
            return self.outcome(effects);
        }
        if !matches!(self.state, State::Local { .. }) || revision <= self.capture_route.revision {
            self.fail(SourceFailure::UnexpectedRouteBarrier, &mut effects);
        } else {
            self.capture_route = CaptureRoute {
                remote,
                revision,
                owned: false,
            };
        }
        self.outcome(effects)
    }

    /// The link to this peer is gone: fails with [`SourceFailure::LinkEnded`]. Its frames go
    /// nowhere; a local restore it yields is the caller's to complete before freeing the floor.
    pub fn abandon(&mut self, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_none() {
            self.last_now = self.last_now.max(now);
            self.fail(SourceFailure::LinkEnded, &mut effects);
        }
        self.outcome(effects)
    }

    /// Opens an ownership transition and yields its epoch; a refusal fails the session.
    fn begin_ownership_transition(
        &mut self,
        target: PointerTarget,
        effects: &mut SourceEffects,
    ) -> Option<u64> {
        match self.ownership.begin_transition(target) {
            Ok(monhop_core::OwnershipCommand::BeginTransition { epoch, .. }) => Some(epoch),
            _ => {
                self.fail(SourceFailure::Ownership, effects);
                None
            }
        }
    }

    /// `entry_guard` is the home edge an edge return lands on; every other return leaves none.
    /// With `handover` the acknowledgement hands the pointer on instead of restoring it.
    fn begin_return_to(
        &mut self,
        local: PointerTarget,
        local_position: Point,
        entry_guard: Option<(DisplayId, Edge)>,
        handover: Option<HandoverTarget>,
        effects: &mut SourceEffects,
    ) {
        if let Some(owned) = self.floor_claim {
            match self.floor.transition(owned, FloorState::Returning) {
                Ok(returning) => self.floor_claim = Some(returning),
                Err(_) => {
                    self.fail(SourceFailure::Ownership, effects);
                    return;
                }
            }
        }
        let Some(ownership_epoch) = self.begin_ownership_transition(local, effects) else {
            return;
        };
        self.push_input(Message::ReleaseAll, effects);
        if self.failure.is_none() {
            self.entry_guard = entry_guard;
            self.landed();
            self.state = State::AwaitReleaseAcknowledgement {
                local,
                local_position,
                carried: (entry_guard.is_some() || handover.is_some()).then(Point::default),
                ownership_epoch: Some(ownership_epoch),
                handover,
            };
        }
    }

    /// Drives the base-epoch health challenge independently of pointer activation epochs.
    pub fn tick(&mut self, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() {
            return self.outcome(effects);
        }
        if !self.observe_time(now, &mut effects) {
            return self.outcome(effects);
        }
        let change = self.quality.tick(now);
        self.note_quality(change);
        self.note_hopping();
        if let Some(since) = self.held_since {
            if now.saturating_sub(since) >= HOLD_LIMIT {
                let failure = SourceFailure::PeerHealth(HealthError::DeadlineExpired);
                self.fail(failure, &mut effects);
                return self.outcome(effects);
            }
            if self.release_acks_pending == 0
                && now.saturating_sub(self.barrier_sent_at) >= BARRIER_RESEND_AFTER
            {
                self.send_hold_barrier(now, &mut effects);
                if self.failure.is_some() {
                    return self.outcome(effects);
                }
            }
            match self.health.poll_while_held(now) {
                Ok(Some(token)) => self.challenge(token, now, &mut effects),
                Ok(None) => {}
                Err(error) => self.fail(SourceFailure::PeerHealth(error), &mut effects),
            }
            return self.outcome(effects);
        }
        if self.should_retreat(now) {
            self.hold(now, &mut effects);
            return self.outcome(effects);
        }
        match self.health.poll(now) {
            Ok(Some(token)) => self.challenge(token, now, &mut effects),
            Ok(None) => {}
            Err(HealthError::DeadlineExpired) => self.hold(now, &mut effects),
            Err(error) => self.fail(SourceFailure::PeerHealth(error), &mut effects),
        }
        if self.failure.is_none()
            && let Some(position) = self
                .pacer
                .due(self.quality.quality().motion_interval(), now)
        {
            self.send_input(Message::Motion(Motion::Absolute(position)), &mut effects);
        }
        self.outcome(effects)
    }

    fn challenge(&mut self, token: u64, now: Duration, effects: &mut SourceEffects) {
        self.quality.challenge_sent(token, now);
        self.push_control(Message::Ping(token), effects);
    }

    /// Quinn's path counters for this link, which the runtime reads every
    /// [`PATH_SAMPLE_INTERVAL`](crate::session_quality::PATH_SAMPLE_INTERVAL).
    pub fn observe_path(&mut self, sample: PathSample, now: Duration) {
        let change = self.quality.path(sample, now.max(self.last_now));
        self.note_quality(change);
    }

    pub fn link_quality(&self) -> LinkQuality {
        self.quality.quality()
    }

    /// How long trouble on the link has kept arriving; zero once it reads clean.
    pub fn unsteady_for(&self) -> Duration {
        self.quality.unsteady_for()
    }

    /// The link keeps dropping out on a regular beat, as a radio leaving its channel does.
    pub fn radio_hopping(&self) -> bool {
        self.quality.radio_hopping()
    }

    fn note_quality(&self, change: Option<TierChange>) {
        let Some(TierChange { from, to, summary }) = change else {
            return;
        };
        let pace = match to.motion_interval().as_millis() {
            0 => "each as it comes".to_owned(),
            interval => format!("at most one every {interval} ms"),
        };
        log::info!(
            "link quality for slot {}: {from} -> {to}, sending motion {pace} ({summary})",
            self.slot.get()
        );
    }

    fn note_hopping(&mut self) {
        let hopping = self.quality.radio_hopping();
        if hopping != self.logged_hopping {
            self.logged_hopping = hopping;
            log::info!(
                "link for slot {}: regular radio absences {}",
                self.slot.get(),
                if hopping { "started" } else { "ended" }
            );
        }
    }

    fn on_pong(&mut self, token: u64, now: Duration, effects: &mut SourceEffects) {
        let answered = if self.held_since.is_some() {
            match self.health.receive_pong_while_held(token, now) {
                Ok(fresh) => {
                    if fresh {
                        self.hold_pong_seen = true;
                        self.try_resume(now);
                    }
                    true
                }
                Err(error) => {
                    self.fail(SourceFailure::PeerHealth(error), effects);
                    false
                }
            }
        } else if let Err(error) = self.health.receive_pong(token, now) {
            self.fail(SourceFailure::PeerHealth(error), effects);
            false
        } else {
            true
        };
        if answered {
            let change = self.quality.reply(token, now);
            self.note_quality(change);
        }
    }

    /// Remote input that has heard nothing fresh for RETREAT_AFTER comes home while the native
    /// lease is still valid, so a stall can never end in a terminal lease expiry.
    fn should_retreat(&self, now: Duration) -> bool {
        (self.remote_may_hold() || self.native_may_be_remote())
            && now.saturating_sub(self.health.last_response()) >= RETREAT_AFTER
    }

    /// The peer went silent: release everything it may hold, bring the pointer home, send the
    /// barrier, and wait for the link instead of ending the session.
    fn hold(&mut self, now: Duration, effects: &mut SourceEffects) {
        if let Err(error) = self.health.hold(now) {
            self.fail(SourceFailure::PeerHealth(error), effects);
            return;
        }
        let change = self.quality.held(now);
        self.note_quality(change);
        log::warn!(
            "source held: no fresh reply for {} ms (mode {:?}, capture route remote={}); input returns local",
            now.saturating_sub(self.health.last_response()).as_millis(),
            self.mode(),
            self.capture_route.remote
        );
        let restore_pending = matches!(self.state, State::AwaitLocalBarrier { .. });
        let native_may_be_remote = self.native_may_be_remote();
        let restore = self.failure_restore_target();
        // A ReleaseAll the ordinary return path already sent is acknowledged before the barrier.
        let owed = u32::from(matches!(
            self.state,
            State::AwaitReleaseAcknowledgement { .. }
        ));
        if !self.recover_ownership_at(restore.0) {
            self.fail(SourceFailure::Ownership, effects);
            return;
        }
        self.release_acks_pending = self.release_acks_pending.saturating_add(owed);
        self.send_hold_barrier(now, effects);
        if self.failure.is_some() {
            return;
        }
        self.remote_target = None;
        self.clear_remote_delivery();
        if restore_pending {
            // The native restore already in flight completes the return.
        } else if native_may_be_remote {
            let Some(request) = self.allocate_route_request(effects) else {
                return;
            };
            if !self.push_effect(
                SourceEffect::RestoreLocalAt {
                    request,
                    display: restore.0.display,
                    position: restore.1,
                },
                effects,
            ) {
                return;
            }
            self.state = State::AwaitLocalBarrier {
                local: restore.0,
                position: restore.1,
                request,
                ticket: None,
            };
        } else {
            self.state = State::Local {
                target: restore.0,
                cursor: Some(restore.1),
            };
        }
        self.held_since = Some(now);
        self.end_pushes(PushEnd::Cleared, |_| true);
        self.hold_pong_seen = false;
        self.holds = self.holds.saturating_add(1);
    }

    fn send_hold_barrier(&mut self, now: Duration, effects: &mut SourceEffects) {
        self.push_input(Message::ReleaseAll, effects);
        if self.failure.is_none() {
            self.release_acks_pending = self.release_acks_pending.saturating_add(1);
            self.barrier_sent_at = now;
        }
    }

    /// Ownership records the retreat as a timeout and settles on the restore target at once, so
    /// the next seam crossing after the hold can begin a transition.
    fn recover_ownership_at(&mut self, target: PointerTarget) -> bool {
        let Ok(plan) = self.ownership.on_timeout() else {
            return false;
        };
        if self.ownership.complete_recovery(plan.epoch).is_err() {
            return false;
        }
        match self.ownership.begin_transition(target) {
            Ok(monhop_core::OwnershipCommand::BeginTransition { epoch, .. }) => self
                .ownership
                .acknowledge_transition(TransitionAcknowledgement { target, epoch })
                .is_ok(),
            Err(monhop_core::OwnershipError::SameTarget) => true,
            _ => false,
        }
    }

    /// The hold ends once the receiver has consumed the barrier and answered a challenge sent
    /// after the hold began: both directions are proven, in order.
    fn try_resume(&mut self, now: Duration) {
        let Some(since) = self.held_since else {
            return;
        };
        if self.release_acks_pending > 0 || !self.hold_pong_seen {
            return;
        }
        if let Err(error) = self.health.resume(now) {
            self.failure.get_or_insert(SourceFailure::PeerHealth(error));
            return;
        }
        let held = now.saturating_sub(since);
        self.held_max = self.held_max.max(held);
        self.held_since = None;
        self.hold_pong_seen = false;
        log::info!("source resumed after {} ms", held.as_millis());
    }

    fn remote_may_hold(&self) -> bool {
        self.remote_target.is_some()
            || matches!(
                self.state,
                State::AwaitActivation { .. }
                    | State::AwaitRemoteBarrier { .. }
                    | State::Remote { .. }
                    | State::AwaitReleaseAcknowledgement { .. }
            )
    }

    fn native_may_be_remote(&self) -> bool {
        (self.capture_route.remote && self.capture_route.owned)
            || matches!(
                self.state,
                State::AwaitRemoteBarrier { .. }
                    | State::Remote { .. }
                    | State::AwaitReleaseAcknowledgement { .. }
                    | State::AwaitLocalBarrier { .. }
            )
    }

    fn on_route_changed(&mut self, remote: bool, revision: u64, effects: &mut SourceEffects) {
        match self.state {
            State::AwaitRemoteBarrier {
                target,
                position,
                carried,
                return_target,
                return_position,
                ticket: Some(expected),
                ..
            } if remote && revision == expected => {
                self.capture_route = CaptureRoute {
                    remote,
                    revision,
                    owned: true,
                };
                // Held input lands where the handover entered; the hand's motion since moves on.
                self.transfer_to_remote(effects);
                let landed = self.carried_on(target.display, position, carried);
                if self.failure.is_none() {
                    self.state = State::Remote {
                        target,
                        position: landed,
                        return_target,
                        return_position,
                    };
                }
                if self.failure.is_none() && landed != position {
                    let sent = self.peer_point(target.display, landed);
                    self.push_input(Message::Motion(Motion::Absolute(sent)), effects);
                }
            }
            State::AwaitLocalBarrier {
                local,
                position,
                ticket: Some(expected),
                ..
            } if !remote && revision == expected => {
                self.capture_route = CaptureRoute {
                    remote,
                    revision,
                    owned: true,
                };
                // The native restore placed the cursor at `position` before this barrier.
                self.anchored_return = true;
                self.state = State::Local {
                    target: local,
                    cursor: Some(position),
                };
            }
            _ => self.fail(SourceFailure::UnexpectedRouteBarrier, effects),
        }
    }

    fn apply_local(&mut self, input: NormalizedInput, now: Duration, effects: &mut SourceEffects) {
        match input {
            NormalizedInput::Key {
                usage,
                pressed,
                repeat,
                modifiers,
            } => match self.update_key(usage, pressed, repeat, modifiers) {
                Some(_) => {}
                None => self.fail(SourceFailure::InvalidKeyState, effects),
            },
            NormalizedInput::Button {
                button, pressed, ..
            } => {
                self.update_button(button, pressed);
            }
            NormalizedInput::AbsoluteMotion(current) => {
                self.apply_local_motion(current, now, effects)
            }
            NormalizedInput::RelativeMotion { delta, gain } => {
                let motion = self.relative(delta, gain);
                if !self.carry_pending(motion) {
                    self.apply_local_relative(motion, now, effects)
                }
            }
            NormalizedInput::Scroll { .. }
            | NormalizedInput::Gesture(_)
            | NormalizedInput::SystemGesture(_) => {}
            NormalizedInput::RouteChanged { .. } => {
                unreachable!("route records are dispatched first")
            }
        }
    }

    fn apply_remote(&mut self, input: NormalizedInput, now: Duration, effects: &mut SourceEffects) {
        let forwarding = matches!(self.state, State::Remote { .. });
        match input {
            NormalizedInput::Key {
                usage,
                pressed,
                repeat,
                modifiers,
            } => {
                let Some(change) = self.update_key(usage, pressed, repeat, modifiers) else {
                    self.fail(SourceFailure::InvalidKeyState, effects);
                    return;
                };
                if !forwarding {
                    return;
                }
                let index = usize::from(usage.0);
                if pressed && !change.was_physical {
                    self.keys[index].remote = true;
                    let modifiers = self.remote_modifiers();
                    self.push_input(
                        Message::Key(Key {
                            usage,
                            is_down: true,
                            repeat: false,
                            modifiers,
                        }),
                        effects,
                    );
                } else if pressed && self.keys[index].remote && repeat {
                    self.push_input(
                        Message::Key(Key {
                            usage,
                            is_down: true,
                            repeat: true,
                            modifiers: self.remote_modifiers(),
                        }),
                        effects,
                    );
                } else if !pressed && change.was_remote {
                    self.keys[index].remote = false;
                    let modifiers = self.remote_modifiers();
                    self.push_input(
                        Message::Key(Key {
                            usage,
                            is_down: false,
                            repeat: false,
                            modifiers,
                        }),
                        effects,
                    );
                }
            }
            NormalizedInput::Button {
                button,
                pressed,
                at,
            } => {
                let change = self.update_button(button, pressed);
                if change.was_physical != pressed {
                    match &mut self.state {
                        State::AwaitActivation {
                            capture_already_remote: true,
                            carried,
                            at_button,
                            ..
                        }
                        | State::AwaitReleaseAcknowledgement {
                            carried: Some(carried),
                            handover: Some(HandoverTarget { at_button, .. }),
                            ..
                        } => {
                            at_button.get_or_insert(*carried);
                        }
                        _ => {}
                    }
                }
                let State::Remote { position, .. } = self.state else {
                    return;
                };
                let index = button.index();
                if pressed && !change.was_physical {
                    let click_count = self.clicks.press(button, position, at);
                    self.buttons[index].remote = true;
                    self.buttons[index].remote_clicks = click_count;
                    self.push_input(
                        Message::Button(Button {
                            button,
                            is_down: true,
                            click_count,
                        }),
                        effects,
                    );
                } else if !pressed && change.was_remote {
                    self.buttons[index].remote = false;
                    self.push_input(
                        Message::Button(Button {
                            button,
                            is_down: false,
                            click_count: self.buttons[index].remote_clicks,
                        }),
                        effects,
                    );
                }
            }
            NormalizedInput::RelativeMotion { delta, gain } => {
                let motion = self.relative(delta, gain);
                if forwarding {
                    self.apply_remote_motion(motion, now, effects)
                } else {
                    self.carry_pending(motion);
                }
            }
            NormalizedInput::Scroll {
                horizontal,
                vertical,
            } if forwarding && (horizontal != 0.0 || vertical != 0.0) => self.push_input(
                Message::Scroll(monhop_protocol::Scroll {
                    horizontal,
                    vertical,
                }),
                effects,
            ),
            NormalizedInput::Gesture(gesture) if forwarding => {
                self.push_input(Message::Gesture(gesture), effects)
            }
            NormalizedInput::SystemGesture(gesture) if forwarding => {
                self.push_input(Message::SystemGesture(gesture), effects)
            }
            NormalizedInput::AbsoluteMotion(_)
            | NormalizedInput::Scroll { .. }
            | NormalizedInput::Gesture(_)
            | NormalizedInput::SystemGesture(_) => {}
            NormalizedInput::RouteChanged { .. } => {
                unreachable!("route records are dispatched first")
            }
        }
    }

    /// Local input is anchored on an in-use display. A sample outside every in-use display (a
    /// display the layout marks not in use, or space past a clamped edge) counts as past the
    /// nearest edge of the display the pointer left, at the pointer's lateral position: a linked
    /// edge there is pushed through to the other computer, any other edge keeps input local.
    fn apply_local_motion(&mut self, current: Point, now: Duration, effects: &mut SourceEffects) {
        let State::Local { target, cursor } = self.state else {
            return;
        };
        // The raw sample, not the pinned cursor: the OS cursor may be on a display not in use.
        let guarded = self.guarded_entry_edge(target.display, current);
        if let Some((from, to, _, last)) = self.declined {
            let pressing = self.topology.display(from).is_ok_and(|display| {
                self.topology.links().iter().any(|link| {
                    link.from_display == from
                        && link.to_display == to
                        && at_physical_edge(display, current, link.from_edge)
                })
            });
            if !pressing {
                self.declined = Some((from, to, None, last));
                self.decline_logged = None;
            }
        }
        let local_target = match self.local_target_at(current) {
            Ok(target) => target,
            Err(()) => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        if let Some(current_target) =
            local_target.filter(|current_target| *current_target != target)
        {
            self.adopt_local_target(current_target, current, effects);
            return;
        }
        let (previous, anchor) = match local_target {
            Some(_) => (cursor, current),
            None => {
                let edge = self
                    .inside_display(target.display, current)
                    .unwrap_or(current);
                (Some(edge), edge)
            }
        };
        let transition = match previous {
            Some(previous) => {
                let current = self.held_at_entry_edge(target.display, current, guarded);
                match self
                    .topology
                    .transition_for_motion(target.display, previous, current)
                {
                    Ok(value) => value,
                    Err(_) => {
                        self.fail(SourceFailure::Topology, effects);
                        return;
                    }
                }
            }
            None => None,
        };
        // Reaching another of this computer's displays is no handoff, so it takes no push.
        if let Some(transition) = transition.filter(|found| self.is_home_display(found.to_display))
        {
            self.begin_edge_transition(target, transition, effects);
            return;
        }
        self.state = State::Local {
            target,
            cursor: Some(anchor),
        };
        let ours = |transition: &EdgeTransition| self.is_ours(transition.to_display);
        let (edge, transition) = match self.linked_edge(target.display, anchor, None, guarded, ours)
        {
            Ok(Some(found)) if !self.is_home_display(found.1.to_display) => found,
            Ok(_) => {
                let touching = self.touching(target.display, anchor);
                for (slot, touching) in touching.into_iter().enumerate() {
                    let why = if touching {
                        PushEnd::Cleared
                    } else {
                        PushEnd::Inward
                    };
                    self.end_push_in(slot, why);
                }
                return;
            }
            Err(()) => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        let Ok(display) = self.topology.display(target.display) else {
            self.fail(SourceFailure::Topology, effects);
            return;
        };
        // Measured from the last anchor, the step that reaches the edge can start the push.
        let bounds = display.bounds();
        if let Some(beyond) = self.push_to(target.display, edge, bounds, cursor, current, now) {
            // Positions are this computer's own units: a Windows pixel is 1/scale of a DIP.
            let gain = self.logical_scale(target.display).recip();
            let transition = self.carried_into(transition, beyond, gain, self.pointer_speed());
            self.begin_edge_transition(target, transition, effects);
        }
    }

    /// A polled OS pointer position is local input like a hook sample, taken only while input is
    /// routed locally on a settled display; in every other state it is ignored.
    pub fn observe_pointer(&mut self, point: Point, now: Duration) -> SourceOutcome {
        let mut effects = SourceEffects::default();
        if self.failure.is_some() || !point.is_finite() {
            return self.outcome(effects);
        }
        if !self.observe_time(now, &mut effects) || !self.check_health(now, &mut effects) {
            return self.outcome(effects);
        }
        if !self.capture_route.remote && matches!(self.state, State::Local { .. }) {
            let allowed = self.local_crossing_allowed();
            if self.floor.snapshot().state == FloorState::Free && self.rebase_pointer {
                // Only a fresh native poll rearms crossings after the inbound half lets go.
                if let Ok(Some(target)) = self.local_target_at(point) {
                    if let State::Local { target: old, .. } = self.state {
                        if old != target {
                            self.adopt_local_target(target, point, &mut effects);
                        } else {
                            self.state = State::Local {
                                target,
                                cursor: Some(point),
                            };
                        }
                    }
                } else if let State::Local { target, .. } = self.state {
                    self.state = State::Local {
                        target,
                        cursor: self.inside_display(target.display, point),
                    };
                }
                self.rebase_pointer = false;
                self.end_pushes(PushEnd::Cleared, |_| true);
            } else if allowed {
                self.apply_local_motion(point, now, &mut effects);
            }
        }
        self.outcome(effects)
    }

    /// Resolves only in-use displays hosted by this machine, using half-open bounds. Remote
    /// displays commonly reuse logical origins, so considering them here would silently
    /// misclassify a local absolute sample. Overlapping local displays are rejected, not guessed.
    fn local_target_at(&self, point: Point) -> Result<Option<PointerTarget>, ()> {
        let mut found = None;
        for display in self
            .topology
            .displays()
            .filter(|display| display.machine == self.home.machine && display.in_use)
        {
            if !display.bounds().contains_half_open(point) {
                continue;
            }
            if found.is_some() {
                return Err(());
            }
            found = Some(PointerTarget::new(self.home.machine, display.id));
        }
        Ok(found)
    }

    fn adopt_local_target(
        &mut self,
        target: PointerTarget,
        cursor: Point,
        effects: &mut SourceEffects,
    ) {
        let Some(ownership_epoch) = self.begin_ownership_transition(target, effects) else {
            return;
        };
        if self
            .ownership
            .acknowledge_transition(TransitionAcknowledgement {
                target,
                epoch: ownership_epoch,
            })
            .is_err()
        {
            self.fail(SourceFailure::Ownership, effects);
            return;
        }
        self.end_pushes(PushEnd::Cleared, |_| true);
        self.state = State::Local {
            target,
            cursor: Some(cursor),
        };
    }

    fn begin_edge_transition(
        &mut self,
        from: PointerTarget,
        transition: EdgeTransition,
        effects: &mut SourceEffects,
    ) {
        let machine = match self.topology.machine_for_display(transition.to_display) {
            Ok(machine) => machine.id,
            Err(_) => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        let target = PointerTarget::new(machine, transition.to_display);
        if target.machine == from.machine {
            self.adopt_local_target(target, transition.entry_point, effects);
            return;
        }
        let return_position = match self.inside_display(from.display, transition.crossing_point) {
            Some(position) => position,
            None => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        // The other computer cannot take input while the link is down, capture that cannot
        // suppress yet cannot hand input over, and another peer's display is its controller's to
        // cross onto: each way the seam is a wall.
        if self.held_since.is_some() || !self.capture_ready || self.peer != Some(target.machine) {
            self.state = State::Local {
                target: from,
                cursor: Some(return_position),
            };
            return;
        }
        if !self.local_crossing_allowed() {
            return;
        }
        // A program confining the cursor, as a game's mouse-look does, owns it: the seam is a
        // wall, and pushing against it starts over.
        if (self.pointer_confined)() {
            if !self.confinement_logged {
                log::info!("crossing held: a program confines the pointer");
                self.confinement_logged = true;
            }
            self.edge_pushes = [None; 2];
            self.state = State::Local {
                target: from,
                cursor: Some(return_position),
            };
            return;
        }
        self.confinement_logged = false;
        if let Some((from_id, to_id, since, last)) = self.declined
            && from_id == from.display
            && to_id == target.display
        {
            let retry = monhop_core::capture::DECLINE_RETRY_AFTER;
            let since = if self.last_now.saturating_sub(last) > retry {
                self.last_now
            } else {
                since.unwrap_or(self.last_now)
            };
            self.declined = Some((from_id, to_id, Some(since), self.last_now));
            if self.last_now.saturating_sub(since) < retry {
                return;
            }
        }
        let snapshot = self.floor.snapshot();
        match self
            .floor
            .claim(snapshot, FloorState::Requesting, self.slot)
        {
            Ok(requesting) => self.floor_claim = Some(requesting),
            Err(_) => return,
        }
        self.declined = None;
        self.begin_remote_activation(
            target,
            transition.entry_point,
            transition.to_edge,
            from,
            return_position,
            false,
            effects,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn begin_remote_activation(
        &mut self,
        target: PointerTarget,
        entry: Point,
        to_edge: Edge,
        return_target: PointerTarget,
        return_position: Point,
        capture_already_remote: bool,
        effects: &mut SourceEffects,
    ) {
        let Some(ownership_epoch) = self.begin_ownership_transition(target, effects) else {
            return;
        };
        let Some(next_epoch) = self.next_input_epoch() else {
            self.fail(SourceFailure::ProtocolEpochExhausted, effects);
            return;
        };
        // Waiting motion belongs to the epoch it was tracked in.
        if !self.flush_motion(effects) {
            return;
        }
        self.input_epoch = next_epoch;
        self.outbound_input_sequence = 0;
        self.entry_guard = Some((target.display, to_edge));
        // A local push outlives the request, so pushing on through a prompt decline retries
        // without starting over.
        if capture_already_remote {
            self.end_pushes(PushEnd::Cleared, |_| true);
        }
        self.state = State::AwaitActivation {
            target,
            entry,
            return_target,
            return_position,
            ownership_epoch,
            capture_already_remote,
            carried: Point::default(),
            at_button: None,
            handover: false,
        };
        self.push_input(
            Message::ActivateDisplayAt {
                display_id: target.display,
                position: self.peer_point(target.display, entry),
                control_as_command: self.asks_translation(target.display),
            },
            effects,
        );
    }

    fn apply_local_relative(
        &mut self,
        motion: Relative,
        now: Duration,
        effects: &mut SourceEffects,
    ) {
        // On this computer's own displays the mouse's units move as they are.
        let delta = motion.delta;
        self.recent_motion.add(delta, now);
        let State::Local {
            target,
            cursor: Some(anchor),
        } = self.state
        else {
            return;
        };
        // Past an edge the anchor stays on its line, so only the delta shows motion back inward.
        self.end_pushes(PushEnd::Inward, |push| {
            push.display == target.display && outward(push.edge, delta) < 0.0
        });
        let guarded = self.guarded_entry_edge(target.display, anchor);
        let ours = |transition: &EdgeTransition| self.is_ours(transition.to_display);
        let (edge, transition) =
            match self.linked_edge(target.display, anchor, Some(delta), guarded, ours) {
                Ok(Some(found)) => found,
                Ok(None) => return,
                Err(()) => {
                    self.fail(SourceFailure::Topology, effects);
                    return;
                }
            };
        if self.is_home_display(transition.to_display) {
            self.begin_edge_transition(target, transition, effects);
        } else if let Some(beyond) = self.push_by(target.display, edge, delta, now) {
            let transition = self.carried_into(transition, beyond, motion.gain, motion.speed);
            self.begin_edge_transition(target, transition, effects);
        }
    }

    /// The linked edge `anchor` rests on, trying first the one the heading goes straight through,
    /// then those already pushed against, with the transition its link gives there; `toward`
    /// keeps only edges that motion leaves through and `onto` only the transitions it accepts.
    fn linked_edge(
        &self,
        display_id: DisplayId,
        anchor: Point,
        toward: Option<Point>,
        guarded: Option<Edge>,
        onto: impl Fn(&EdgeTransition) -> bool,
    ) -> Result<Option<(Edge, EdgeTransition)>, ()> {
        let display = self.topology.display(display_id).map_err(|_| ())?;
        let bounds = display.bounds();
        let order = [Edge::Right, Edge::Left, Edge::Bottom, Edge::Top];
        // Motion heading straight through an edge tries it before the ones already pushed against.
        let straight = toward.and_then(|_| {
            order
                .into_iter()
                .find(|edge| pushes(*edge, self.recent_motion.sum))
        });
        let pushed = self
            .edge_pushes
            .iter()
            .flatten()
            .filter(|push| push.display == display_id)
            .map(|push| push.edge);
        for edge in straight.into_iter().chain(pushed).chain(order) {
            if guarded == Some(edge)
                || toward.is_some_and(|delta| outward(edge, delta) <= 0.0)
                || !at_physical_edge(display, anchor, edge)
            {
                continue;
            }
            let hysteresis = self
                .topology
                .links()
                .iter()
                .filter(|link| link.from_display == display_id && link.from_edge == edge)
                .map(|link| link.hysteresis)
                .fold(None, |largest: Option<f64>, value| {
                    Some(largest.map_or(value, |previous| previous.max(value)))
                });
            let Some(hysteresis) = hysteresis else {
                continue;
            };
            let projected = project_past_edge(bounds, anchor, edge, hysteresis);
            if let Some(transition) = self
                .topology
                .transition_for_motion(display_id, anchor, projected)
                .map_err(|_| ())?
                .filter(&onto)
            {
                return Ok(Some((edge, transition)));
            }
        }
        Ok(None)
    }

    fn is_home_display(&self, display_id: DisplayId) -> bool {
        self.is_display_of(self.home.machine, display_id)
    }

    fn is_peer_display(&self, display_id: DisplayId) -> bool {
        self.peer
            .is_some_and(|peer| self.is_display_of(peer, display_id))
    }

    /// This computer's or its own peer's: every display of a pairwise topology.
    fn is_ours(&self, display_id: DisplayId) -> bool {
        self.is_home_display(display_id) || self.is_peer_display(display_id)
    }

    /// A third peer's display whose controller can take the pointer over from this one's peer.
    fn may_hand_over_to(&self, display_id: DisplayId) -> bool {
        self.topology.display(display_id).is_ok_and(|display| {
            display.machine != self.home.machine
                && Some(display.machine) != self.peer
                && self.reachable.contains(&Some(display.machine))
        })
    }

    fn is_display_of(&self, machine: DeviceId, display_id: DisplayId) -> bool {
        self.topology
            .display(display_id)
            .is_ok_and(|display| display.machine == machine)
    }

    /// Per push slot, whether it holds a push on `display_id` whose edge `at` still touches.
    fn touching(&self, display_id: DisplayId, at: Point) -> [bool; 2] {
        let display = self.topology.display(display_id).ok();
        self.edge_pushes.map(|slot| {
            slot.is_some_and(|push| {
                push.display == display_id
                    && display.is_some_and(|display| at_physical_edge(display, at, push.edge))
            })
        })
    }

    fn current_push(&self, display: DisplayId, edge: Edge) -> Option<EdgePush> {
        self.edge_pushes[axis(edge)].filter(|push| push.display == display && push.edge == edge)
    }

    /// Keeps `push` as its axis's push, ending whichever other push held that axis.
    fn keep_push(&mut self, push: EdgePush) {
        if let Some(other) = self.edge_pushes[axis(push.edge)].replace(push)
            && (other.display, other.edge) != (push.display, push.edge)
        {
            self.log_push(other, PushEnd::Cleared);
        }
    }

    /// The pointer landed on the other computer or on another of its displays, or began its return
    /// home: a push that reached the full push crossed, and the heading starts over.
    fn landed(&mut self) {
        self.end_pushes(PushEnd::Crossed, |_| true);
        self.recent_motion = RecentMotion::default();
    }

    /// Ends each push `ends` picks, for `why` unless it paused first; only a push that reached
    /// the full push can end crossed.
    fn end_pushes(&mut self, why: PushEnd, ends: impl Fn(&EdgePush) -> bool) {
        for slot in 0..self.edge_pushes.len() {
            if self.edge_pushes[slot].is_some_and(|push| ends(&push)) {
                self.end_push_in(slot, why);
            }
        }
    }

    fn end_push_in(&mut self, slot: usize, why: PushEnd) {
        if let Some(push) = self.edge_pushes[slot].take() {
            self.log_push(push, why);
        }
    }

    /// One line per push episode that ran PUSH_THROUGH_LOGGED, to tune the push from real use.
    fn log_push(&self, push: EdgePush, why: PushEnd) {
        let Some((started, last)) = push.run else {
            return;
        };
        let ran = last.saturating_sub(started);
        if ran < PUSH_THROUGH_LOGGED {
            return;
        }
        let end = match why {
            PushEnd::Crossed if push.reached => PushEnd::Crossed,
            _ if self.last_now.saturating_sub(last) >= PUSH_THROUGH_RESET => PushEnd::Pause,
            PushEnd::Crossed => PushEnd::Cleared,
            why => why,
        };
        let homeward = || {
            self.topology.links().iter().any(|link| {
                link.from_display == push.display
                    && link.from_edge == push.edge
                    && self.is_home_display(link.to_display)
            })
        };
        let edge = if self.is_home_display(push.display) {
            "seam-out"
        } else if homeward() {
            "seam-back"
        } else {
            "handover"
        };
        let platform = self
            .home_platform()
            .map_or(String::from("unknown"), |platform| format!("{platform:?}"));
        log::info!(
            "push-through: edge={edge} platform={platform} run_ms={} travel={:.1} off_axis={} \
             end={end:?}",
            ran.as_millis(),
            push.counted(),
            push.off_axis,
        );
    }

    fn home_platform(&self) -> Option<Platform> {
        self.platform_of(self.home.display)
    }

    fn platform_of(&self, display: DisplayId) -> Option<Platform> {
        self.topology
            .machine_for_display(display)
            .ok()
            .map(|machine| machine.platform)
    }

    /// The keyboard switch, asked only of a computer of the other platform: an earlier receiver
    /// translates for any source that asks.
    fn asks_translation(&self, display: DisplayId) -> bool {
        let target = self.platform_of(display);
        self.control_as_command.load(Ordering::Acquire)
            && target.is_some()
            && target != self.home_platform()
    }

    /// A relative record with the pointer speed it moves at, read once for it.
    fn relative(&self, delta: Point, gain: f64) -> Relative {
        Relative {
            delta,
            gain,
            speed: self.pointer_speed(),
        }
    }

    fn pointer_speed(&self) -> f64 {
        pointer_speed::factor(self.pointer_speed.load(Ordering::Acquire))
    }

    /// `display`'s units per logical unit; 1 for a display the topology does not know.
    fn logical_scale(&self, display: DisplayId) -> f64 {
        self.topology
            .display(display)
            .ok()
            .and_then(|found| self.motion_target_for(PointerTarget::new(found.machine, display)))
            .map_or(1.0, |target| target.per_logical_unit())
    }

    /// Units the pointer moves on `display` per unit the controlling mouse moved: its own units
    /// on this computer, and `gain` logical units at `speed` on another.
    fn travel_on(&self, display: DisplayId, gain: f64, speed: f64) -> f64 {
        if self.is_home_display(display) {
            1.0
        } else {
            gain * self.logical_scale(display) * speed
        }
    }

    /// `transition` entering `beyond` controlling-mouse units further in, converted as relative
    /// motion onto its display is, so travel past the full push is not lost at the seam.
    fn carried_into(
        &self,
        mut transition: EdgeTransition,
        beyond: f64,
        gain: f64,
        speed: f64,
    ) -> EdgeTransition {
        let by = beyond * self.travel_on(transition.to_display, gain, speed);
        let entry = transition.entry_point;
        let carried = match transition.to_edge {
            Edge::Left => Point::new(entry.x + by, entry.y),
            Edge::Right => Point::new(entry.x - by, entry.y),
            Edge::Top => Point::new(entry.x, entry.y + by),
            Edge::Bottom => Point::new(entry.x, entry.y - by),
        };
        // Only the inward axis moves, and no further than the display's last pixel.
        if by > 0.0
            && let Some(inside) = self.inside_display(transition.to_display, carried)
        {
            transition.entry_point = match transition.to_edge {
                Edge::Left | Edge::Right => Point::new(inside.x, entry.y),
                Edge::Top | Edge::Bottom => Point::new(entry.x, inside.y),
            };
        }
        transition
    }

    /// Adds relative motion captured mid-handover to what the pointer carries on with once it
    /// lands, in the landing display's units; false when no handover carries motion.
    fn carry_pending(&mut self, motion: Relative) -> bool {
        let onto = match self.state {
            State::AwaitActivation { target, .. } | State::AwaitRemoteBarrier { target, .. } => {
                target.display
            }
            State::AwaitReleaseAcknowledgement {
                carried: Some(_),
                handover: Some(handover),
                ..
            } => handover.to.display,
            State::AwaitReleaseAcknowledgement {
                local,
                carried: Some(_),
                ..
            } => local.display,
            _ => return false,
        };
        let moved = scaled(
            motion.delta,
            self.travel_on(onto, motion.gain, motion.speed),
        );
        if let State::AwaitActivation { carried, .. }
        | State::AwaitRemoteBarrier { carried, .. }
        | State::AwaitReleaseAcknowledgement {
            carried: Some(carried),
            ..
        } = &mut self.state
        {
            *carried = Point::new(carried.x + moved.x, carried.y + moved.y);
        }
        true
    }

    /// `position` moved on by `carried`, kept inside `display` as the carry past a push is.
    fn carried_on(&self, display: DisplayId, position: Point, carried: Point) -> Point {
        if carried == Point::default() {
            return position;
        }
        let moved = Point::new(position.x + carried.x, position.y + carried.y);
        self.inside_display(display, moved).unwrap_or(position)
    }

    /// Adds the outward part of `delta`, in the controlling mouse's own units, to the push on
    /// `edge` while the hand's recent motion heads through it. Once it is through, yields how far
    /// past the full push this delta went. Other motion neither extends nor counts.
    fn push_by(
        &mut self,
        display: DisplayId,
        edge: Edge,
        delta: Point,
        now: Duration,
    ) -> Option<f64> {
        let mut push = self
            .current_push(display, edge)
            .unwrap_or(EdgePush::new(display, edge));
        let out = outward(edge, delta);
        let pushing = out > 0.0 && pushes(edge, self.recent_motion.sum);
        if pushing {
            if let Some(ended) = push.moved_out(now) {
                self.log_push(ended, PushEnd::Cleared);
            }
            push.travel += out;
        } else if out > 0.0 && push.live(now) {
            push.off_axis += 1;
        }
        let through = pushing && push.through();
        push.reached |= through;
        self.keep_push(push);
        through.then(|| push.beyond(out))
    }

    /// Records an absolute sample `to` on or past `edge`, stepping from the push's last sample or
    /// else from `from`. Once it pushes through, yields how far past the full push this step went.
    fn push_to(
        &mut self,
        display: DisplayId,
        edge: Edge,
        bounds: LogicalRect,
        from: Option<Point>,
        to: Point,
        now: Duration,
    ) -> Option<f64> {
        let depth = |point: Point| (-distance_inside(bounds, point, edge)).max(0.0);
        let mut push = self
            .current_push(display, edge)
            .unwrap_or(EdgePush::new(display, edge));
        let last = push.sample.replace(to);
        let pushing = match last.or(from) {
            // With nothing to measure from, reaching the edge is arrival.
            None => true,
            Some(from) => {
                let step = Point::new(to.x - from.x, to.y - from.y);
                let heading = push.heading.add(step, now);
                outward(edge, step) > 0.0 && pushes(edge, heading)
            }
        };
        let gained = last.map_or(0.0, |last| depth(to) - depth(last));
        if pushing {
            if let Some(ended) = push.moved_out(now) {
                self.log_push(ended, PushEnd::Cleared);
            }
            push.reach += gained;
        } else {
            // Depth given back stops counting, so a wiggle past the edge never adds up.
            push.reach = (push.reach + gained.min(0.0)).max(0.0);
        }
        let through = pushing && push.through();
        push.reached |= through;
        self.keep_push(push);
        through.then(|| push.beyond(gained))
    }

    /// The entry edge `position` may not cross yet. The guard is dropped for good once the pointer
    /// is on another display or has been its release distance from that edge line, on either side.
    fn guarded_entry_edge(&mut self, display_id: DisplayId, position: Point) -> Option<Edge> {
        let (guarded, edge) = self.entry_guard?;
        let holding = guarded == display_id
            && self.topology.display(display_id).is_ok_and(|display| {
                let bounds = display.bounds();
                distance_inside(bounds, position, edge).abs() < release_distance(bounds, edge)
            });
        if !holding {
            self.entry_guard = None;
        }
        holding.then_some(edge)
    }

    /// Stops `point` on a guarded edge line, so only motion through the other edges can cross.
    fn held_at_entry_edge(
        &self,
        display_id: DisplayId,
        point: Point,
        guarded: Option<Edge>,
    ) -> Point {
        let (Some(edge), Ok(display)) = (guarded, self.topology.display(display_id)) else {
            return point;
        };
        let bounds = display.bounds();
        match edge {
            Edge::Left => Point::new(point.x.max(bounds.origin.x), point.y),
            Edge::Right => Point::new(point.x.min(bounds.max_x()), point.y),
            Edge::Top => Point::new(point.x, point.y.max(bounds.origin.y)),
            Edge::Bottom => Point::new(point.x, point.y.min(bounds.max_y())),
        }
    }

    fn inside_display(&self, display_id: DisplayId, point: Point) -> Option<Point> {
        let display = self.topology.display(display_id).ok()?;
        let bounds = display.bounds();
        // A local native cursor never reaches the half-open logical maximum. Preserve a position
        // that its OS can restore: the last physical pixel, expressed in topology coordinates.
        let max_x = bounds.max_x() - bounds.size.width / f64::from(display.native_size.width);
        let max_y = bounds.max_y() - bounds.size.height / f64::from(display.native_size.height);
        Some(Point::new(
            point.x.clamp(bounds.origin.x, max_x),
            point.y.clamp(bounds.origin.y, max_y),
        ))
    }

    /// The modelled pointer moves on across the controlled computer's own display boundaries, as
    /// its OS would, and stops at the seam home, which only a push carries it over.
    fn apply_remote_motion(
        &mut self,
        motion: Relative,
        now: Duration,
        effects: &mut SourceEffects,
    ) {
        let State::Remote {
            target,
            position,
            return_target,
            return_position,
        } = self.state
        else {
            return;
        };
        // The heading and the push follow the hand, so a pointer that cannot move still pushes.
        let delta = motion.delta;
        self.recent_motion.add(delta, now);
        let display = match self.topology.display(target.display) {
            Ok(display) => display,
            Err(_) => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        let bounds = display.bounds();
        let units = motion.gain * self.logical_scale(target.display);
        let moved = scaled(delta, units * motion.speed);
        let desired = Point::new(position.x + moved.x, position.y + moved.y);
        if !desired.is_finite() {
            self.fail(SourceFailure::InvalidCapturedInput, effects);
            return;
        }
        let guarded = self.guarded_entry_edge(target.display, position);
        let desired = self.held_at_entry_edge(target.display, desired, guarded);
        let next = bounds.clamp_half_open(desired);
        let stopped = Point::new(desired.x - next.x, desired.y - next.y);
        let heading = self.recent_motion.sum;
        let within =
            |transition: &EdgeTransition| self.is_display_of(target.machine, transition.to_display);
        let beyond = |transition: &EdgeTransition| {
            self.is_home_display(transition.to_display)
                || self.may_hand_over_to(transition.to_display)
        };
        // Motion stopped at a boundary with another of the controlled computer's displays goes on
        // at once, unless the hand heads straight home, or on to a third peer, through a seam
        // there, which takes a push.
        let (onward, seam, home) = match (
            self.linked_edge(target.display, next, Some(stopped), guarded, within),
            self.linked_edge(target.display, position, Some(delta), guarded, beyond),
            self.linked_edge(target.display, position, Some(heading), guarded, beyond),
        ) {
            (Ok(onward), Ok(seam), Ok(home)) => (onward, seam, home),
            _ => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        let homeward = home.is_some_and(|(edge, _)| pushes(edge, heading));
        if let Some((edge, transition)) = onward.filter(|_| !homeward) {
            self.apply_remote_edge(target, return_target, return_position, transition, effects);
            if let State::AwaitActivation { carried, .. } = &mut self.state {
                *carried = past_edge(bounds, desired, edge);
            }
            return;
        }
        if let Some((edge, transition)) = seam
            && let Some(beyond) = self.push_by(target.display, edge, delta, now)
        {
            let transition = self.carried_into(transition, beyond, motion.gain, motion.speed);
            self.apply_remote_edge(target, return_target, return_position, transition, effects);
            return;
        }
        let touching = self.touching(target.display, next);
        for (slot, touching) in touching.into_iter().enumerate() {
            if !touching {
                self.end_push_in(slot, PushEnd::Inward);
            }
        }
        self.state = State::Remote {
            target,
            position: next,
            return_target,
            return_position,
        };
        // The receiver gets the tracked position itself: a relative echo re-added to its own
        // anchor can round one ulp past the edge this side just clamped to.
        if next != position {
            let sent = self.peer_point(target.display, next);
            self.push_input(Message::Motion(Motion::Absolute(sent)), effects);
        }
    }

    fn apply_remote_edge(
        &mut self,
        from: PointerTarget,
        return_target: PointerTarget,
        return_position: Point,
        transition: EdgeTransition,
        effects: &mut SourceEffects,
    ) {
        let machine = match self.topology.machine_for_display(transition.to_display) {
            Ok(machine) => machine.id,
            Err(_) => {
                self.fail(SourceFailure::Topology, effects);
                return;
            }
        };
        let target = PointerTarget::new(machine, transition.to_display);
        if target.machine == self.home.machine {
            // The landing display's name shows a return onto a screen the person cannot see.
            let onto = self
                .topology
                .display(target.display)
                .map_or("an unknown display", |display| display.name.as_str());
            log::info!("return: the pointer crossed back over the edge onto {onto}");
            self.begin_return_to(
                target,
                transition.entry_point,
                Some((target.display, transition.to_edge)),
                None,
                effects,
            );
        } else if target.machine == from.machine {
            self.begin_remote_activation(
                target,
                transition.entry_point,
                transition.to_edge,
                return_target,
                return_position,
                true,
                effects,
            );
        } else if self.may_hand_over_to(target.display)
            && self.floor_claim.is_some()
            && self.capture_route.remote
            && self.capture_route.owned
        {
            log::info!("handover: the pointer crossed on to another computer");
            // Released here and acknowledged, the pointer goes on without coming home between.
            self.begin_return_to(
                return_target,
                return_position,
                None,
                Some(HandoverTarget {
                    to: target,
                    entry: transition.entry_point,
                    to_edge: transition.to_edge,
                    at_button: None,
                }),
                effects,
            );
        } else {
            self.fail(SourceFailure::Topology, effects);
        }
    }

    fn transfer_to_remote(&mut self, effects: &mut SourceEffects) {
        self.clicks.reset();
        for index in 0xe0..=0xe7 {
            if self.keys[index].physical && !self.keys[index].remote {
                self.keys[index].remote = true;
                let modifiers = self.remote_modifiers();
                self.push_input(
                    Message::Key(Key {
                        usage: HidUsage(index as u16),
                        is_down: true,
                        repeat: false,
                        modifiers,
                    }),
                    effects,
                );
                if self.failure.is_some() {
                    return;
                }
            }
        }
        for index in 0..self.buttons.len() {
            if self.buttons[index].physical && !self.buttons[index].remote {
                self.buttons[index].remote = true;
                self.buttons[index].remote_clicks = SINGLE_CLICK;
                self.push_input(
                    Message::Button(Button {
                        button: button_from_index(index),
                        is_down: true,
                        click_count: SINGLE_CLICK,
                    }),
                    effects,
                );
                if self.failure.is_some() {
                    return;
                }
            }
        }
    }

    /// Applies only changes that arrived while a same-peer display activation was in flight.
    ///
    /// The receiver deliberately preserves its existing pressed state across this activation.
    /// Releases must therefore be sent in the new epoch, while already-delivered held input is
    /// left untouched. A bounded preflight turns an unrepresentable batch into one fail-closed
    /// cleanup path before any partial release is emitted.
    fn synchronize_reanchored_remote_input(&mut self, effects: &mut SourceEffects) {
        self.clicks.reset();
        let key_changes = self
            .keys
            .iter()
            .filter(|state| state.remote != state.physical)
            .count();
        let button_changes = self
            .buttons
            .iter()
            .filter(|state| state.remote != state.physical)
            .count();
        let waiting_motion = usize::from(self.pacer.has_waiting());
        if key_changes + button_changes + waiting_motion > MAX_SOURCE_EFFECTS - effects.len {
            self.fail(SourceFailure::EffectCapacityExceeded, effects);
            return;
        }

        // Release ordinary keys before modifiers, then use post-event modifier state for every
        // modifier release. That matches the receiver's strict post-event mask validation.
        for index in 0..self.keys.len() {
            if (0xe0..=0xe7).contains(&index)
                || !self.keys[index].remote
                || self.keys[index].physical
            {
                continue;
            }
            self.keys[index].remote = false;
            self.push_input(
                Message::Key(Key {
                    usage: HidUsage(index as u16),
                    is_down: false,
                    repeat: false,
                    modifiers: self.remote_modifiers(),
                }),
                effects,
            );
        }
        for index in 0xe0..=0xe7 {
            if !self.keys[index].remote || self.keys[index].physical {
                continue;
            }
            self.keys[index].remote = false;
            self.push_input(
                Message::Key(Key {
                    usage: HidUsage(index as u16),
                    is_down: false,
                    repeat: false,
                    modifiers: self.remote_modifiers(),
                }),
                effects,
            );
        }
        for index in 0..self.buttons.len() {
            if !self.buttons[index].remote || self.buttons[index].physical {
                continue;
            }
            self.buttons[index].remote = false;
            self.push_input(
                Message::Button(Button {
                    button: button_from_index(index),
                    is_down: false,
                    click_count: self.buttons[index].remote_clicks,
                }),
                effects,
            );
        }

        // A new press while the previous remote route was awaiting its acknowledgement is still
        // a fresh remote press. Add modifiers first so each subsequent key reports the receiver's
        // actual delivered modifier state.
        for index in 0xe0..=0xe7 {
            if !self.keys[index].physical || self.keys[index].remote {
                continue;
            }
            self.keys[index].remote = true;
            self.push_input(
                Message::Key(Key {
                    usage: HidUsage(index as u16),
                    is_down: true,
                    repeat: false,
                    modifiers: self.remote_modifiers(),
                }),
                effects,
            );
        }
        for index in 0..self.keys.len() {
            if (0xe0..=0xe7).contains(&index)
                || !self.keys[index].physical
                || self.keys[index].remote
            {
                continue;
            }
            self.keys[index].remote = true;
            self.push_input(
                Message::Key(Key {
                    usage: HidUsage(index as u16),
                    is_down: true,
                    repeat: false,
                    modifiers: self.remote_modifiers(),
                }),
                effects,
            );
        }
        for index in 0..self.buttons.len() {
            if !self.buttons[index].physical || self.buttons[index].remote {
                continue;
            }
            self.buttons[index].remote = true;
            self.buttons[index].remote_clicks = SINGLE_CLICK;
            self.push_input(
                Message::Button(Button {
                    button: button_from_index(index),
                    is_down: true,
                    click_count: SINGLE_CLICK,
                }),
                effects,
            );
        }
    }

    fn complete_remote_release(&mut self, effects: &mut SourceEffects) {
        let State::AwaitReleaseAcknowledgement {
            local,
            local_position,
            carried,
            ownership_epoch,
            handover,
        } = self.state
        else {
            self.fail(SourceFailure::InvalidReleaseAcknowledgement, effects);
            return;
        };
        if let Some(epoch) = ownership_epoch
            && self
                .ownership
                .acknowledge_transition(TransitionAcknowledgement {
                    target: local,
                    epoch,
                })
                .is_err()
        {
            self.fail(SourceFailure::Ownership, effects);
            return;
        }
        self.remote_target = None;
        self.clear_remote_delivery();
        if let Some(target) = handover {
            let Some(claim) = self.floor_claim.take() else {
                self.fail(SourceFailure::Ownership, effects);
                return;
            };
            // The floor and the remote route pass on as they are; the restore is not this
            // controller's any more, so local input comes back only when the floor comes home.
            self.handover = Some(Handover {
                to: target.to,
                entry: target.entry,
                to_edge: target.to_edge,
                carried: carried.unwrap_or_default(),
                at_button: target.at_button,
                return_target: local,
                return_position: local_position,
                claim,
                claimed_from: self.free_generation,
                route_revision: self.capture_route.revision,
            });
            self.capture_route.owned = false;
            self.rebase_pointer = true;
            self.state = State::Local {
                target: local,
                cursor: None,
            };
            return;
        }
        let local_position =
            self.carried_on(local.display, local_position, carried.unwrap_or_default());
        if self.capture_route.remote {
            let Some(request) = self.allocate_route_request(effects) else {
                return;
            };
            if !self.push_effect(
                SourceEffect::RestoreLocalAt {
                    request,
                    display: local.display,
                    position: local_position,
                },
                effects,
            ) {
                return;
            }
            self.state = State::AwaitLocalBarrier {
                local,
                position: local_position,
                request,
                ticket: None,
            };
        } else {
            self.state = State::Local {
                target: local,
                cursor: Some(local_position),
            };
        }
    }

    fn clear_remote_delivery(&mut self) {
        for state in &mut self.keys {
            state.remote = false;
        }
        for state in &mut self.buttons {
            state.remote = false;
        }
    }

    fn update_key(
        &mut self,
        usage: HidUsage,
        pressed: bool,
        repeat: bool,
        modifiers: ModifierState,
    ) -> Option<KeyChange> {
        if !usage.is_valid() {
            return None;
        }
        let index = usize::from(usage.0);
        let state = &mut self.keys[index];
        let change = KeyChange {
            was_physical: state.physical,
            was_remote: state.remote,
        };
        if pressed {
            if state.physical {
                if !repeat {
                    return None;
                }
            } else {
                if repeat {
                    return None;
                }
                state.physical = true;
            }
        } else if repeat {
            return None;
        } else if state.physical {
            state.physical = false;
        } else {
            return Some(KeyChange {
                was_physical: false,
                was_remote: false,
            });
        }
        (self.physical_modifiers() == modifiers).then_some(change)
    }

    fn update_button(&mut self, button: MouseButton, pressed: bool) -> ButtonChange {
        let state = &mut self.buttons[button.index()];
        let change = ButtonChange {
            was_physical: state.physical,
            was_remote: state.remote,
        };
        state.physical = pressed;
        change
    }

    fn physical_modifiers(&self) -> ModifierState {
        let mut mask = 0;
        for index in 0xe0..=0xe7 {
            if self.keys[index].physical {
                mask |= modifier_mask(index as u16);
            }
        }
        ModifierState(mask)
    }

    fn remote_modifiers(&self) -> ModifierState {
        let mut mask = 0;
        for index in 0xe0..=0xe7 {
            if self.keys[index].remote {
                mask |= modifier_mask(index as u16);
            }
        }
        ModifierState(mask)
    }

    fn observe_time(&mut self, now: Duration, effects: &mut SourceEffects) -> bool {
        if now < self.last_now {
            self.fail(SourceFailure::ClockRegression, effects);
            return false;
        }
        self.last_now = now;
        true
    }

    fn check_health(&mut self, now: Duration, effects: &mut SourceEffects) -> bool {
        if self.held_since.is_some() {
            return true;
        }
        match self.health.check(now) {
            Ok(()) => true,
            Err(HealthError::DeadlineExpired) => {
                self.hold(now, effects);
                self.failure.is_none()
            }
            Err(error) => {
                self.fail(SourceFailure::PeerHealth(error), effects);
                false
            }
        }
    }

    fn activate_input_epoch(&mut self, epoch: SessionEpoch) -> bool {
        if self
            .inbound_input_epoch
            .is_some_and(|active| epoch <= active)
        {
            return false;
        }
        self.inbound_input_epoch = Some(epoch);
        self.inbound_input_sequence = None;
        true
    }

    fn accept_input_sequence(&mut self, sequence: u64) -> bool {
        if self.inbound_input_epoch != Some(self.input_epoch)
            || self
                .inbound_input_sequence
                .is_some_and(|last| sequence <= last)
        {
            return false;
        }
        self.inbound_input_sequence = Some(sequence);
        true
    }

    fn next_input_epoch(&self) -> Option<SessionEpoch> {
        self.input_epoch
            .get()
            .checked_add(1)
            .and_then(|value| SessionEpoch::new(value).ok())
    }

    fn allocate_route_request(&mut self, effects: &mut SourceEffects) -> Option<RouteRequest> {
        let Some(request) = advance_counter(&mut self.next_route_request) else {
            self.fail(SourceFailure::RouteRequestExhausted, effects);
            return None;
        };
        Some(RouteRequest(request))
    }

    /// `point` in the other computer's own coordinates, inside `display` as its receiver checks it.
    /// A point held one ulp inside a far edge can round onto that edge when translated.
    fn peer_point(&self, display: DisplayId, point: Point) -> Point {
        let offset = self.peer_offset;
        let translated = Point::new(point.x - offset.x, point.y - offset.y);
        let Ok(display) = self.topology.display(display) else {
            return translated;
        };
        let bounds = display.bounds();
        LogicalRect {
            origin: Point::new(bounds.origin.x - offset.x, bounds.origin.y - offset.y),
            size: bounds.size,
        }
        .clamp_half_open(translated)
    }

    /// Absolute motion waits for its slot while the link is degraded; any other input first sends
    /// the motion waiting before it, so nothing overtakes the motion that preceded it.
    fn push_input(&mut self, message: Message, effects: &mut SourceEffects) {
        if let Message::Motion(Motion::Absolute(position)) = message {
            let interval = self.quality.quality().motion_interval();
            if let Some(position) = self.pacer.offer(position, interval, self.last_now) {
                self.send_input(Message::Motion(Motion::Absolute(position)), effects);
            }
            return;
        }
        if self.flush_motion(effects) {
            self.send_input(message, effects);
        }
    }

    /// False when sending the waiting motion failed the controller.
    fn flush_motion(&mut self, effects: &mut SourceEffects) -> bool {
        let Some(position) = self.pacer.flush(self.last_now) else {
            return true;
        };
        self.send_input(Message::Motion(Motion::Absolute(position)), effects);
        self.failure.is_none()
    }

    fn send_input(&mut self, message: Message, effects: &mut SourceEffects) {
        let Some(sequence) = advance_counter(&mut self.outbound_input_sequence) else {
            self.fail(SourceFailure::SequenceExhausted, effects);
            return;
        };
        self.push_effect(
            SourceEffect::RemoteFrame(Frame::new(self.input_epoch, sequence, message)),
            effects,
        );
    }

    fn push_control(&mut self, message: Message, effects: &mut SourceEffects) {
        let Some(sequence) = advance_counter(&mut self.outbound_control_sequence) else {
            self.fail(SourceFailure::SequenceExhausted, effects);
            return;
        };
        self.push_effect(
            SourceEffect::RemoteFrame(Frame::new(self.base_epoch, sequence, message)),
            effects,
        );
    }

    fn push_effect(&mut self, effect: SourceEffect, effects: &mut SourceEffects) -> bool {
        if effects.push(effect).is_err() {
            self.fail(SourceFailure::EffectCapacityExceeded, effects);
            return false;
        }
        true
    }

    fn fail(&mut self, failure: SourceFailure, effects: &mut SourceEffects) {
        if self.failure.is_some() {
            return;
        }
        let remote_may_hold = self.remote_may_hold();
        let native_may_be_remote = self.native_may_be_remote();
        let restore = self.failure_restore_target();
        log::warn!(
            "source controller failed: {failure:?} (mode {:?}, capture route remote={})",
            self.mode(),
            self.capture_route.remote
        );
        self.failure = Some(failure);
        self.state = State::Failed;
        self.entry_guard = None;
        self.pacer.discard();
        self.end_pushes(PushEnd::Cleared, |_| true);
        let _ = self.ownership.on_timeout();
        if remote_may_hold {
            let sequence = self.outbound_input_sequence;
            if let Some(next) = sequence.checked_add(1) {
                self.outbound_input_sequence = next;
                let _ = effects.push(SourceEffect::RemoteFrame(Frame::new(
                    self.input_epoch,
                    sequence,
                    Message::ReleaseAll,
                )));
            }
        }
        self.remote_target = None;
        self.clear_remote_delivery();
        if native_may_be_remote {
            let request = self.next_route_request;
            if let Some(next) = request.checked_add(1) {
                self.next_route_request = next;
                self.failed_route_request = Some(RouteRequest(request));
                let _ = effects.push(SourceEffect::RestoreLocalAt {
                    request: RouteRequest(request),
                    display: restore.0.display,
                    position: restore.1,
                });
            }
        }
    }

    fn failure_restore_target(&self) -> (PointerTarget, Point) {
        match self.state {
            State::Local { target, cursor } => (
                target,
                cursor.unwrap_or_else(|| self.display_origin(target)),
            ),
            State::AwaitActivation {
                return_target,
                return_position,
                ..
            }
            | State::AwaitRemoteBarrier {
                return_target,
                return_position,
                ..
            }
            | State::Remote {
                return_target,
                return_position,
                ..
            } => (return_target, return_position),
            State::AwaitReleaseAcknowledgement {
                local,
                local_position,
                ..
            } => (local, local_position),
            State::AwaitLocalBarrier {
                local, position, ..
            } => (local, position),
            State::Failed => (self.home, self.display_origin(self.home)),
        }
    }

    fn display_origin(&self, target: PointerTarget) -> Point {
        self.topology
            .display(target.display)
            .map(|display| display.origin)
            .unwrap_or_default()
    }

    fn outcome(&mut self, mut effects: SourceEffects) -> SourceOutcome {
        if self.failure.is_none() {
            if self.take_back {
                if let State::Remote {
                    return_target,
                    return_position,
                    ..
                } = self.state
                {
                    self.take_back = false;
                    log::info!("return: the other computer took control back");
                    self.begin_return_to(return_target, return_position, None, None, &mut effects);
                } else if matches!(self.state, State::Local { .. }) {
                    self.take_back = false;
                }
            }
            if matches!(self.state, State::Local { .. }) && self.release_acks_pending == 0 {
                self.release_floor();
            }
        }
        // Motion is untracked while the floor is held, so an anchor is fresh only within its call.
        self.anchored_return = false;
        SourceOutcome {
            effects,
            failure: self.failure,
            handover: self.handover.take(),
        }
    }
}

#[derive(Clone, Copy)]
struct KeyChange {
    was_physical: bool,
    was_remote: bool,
}

#[derive(Clone, Copy)]
struct ButtonChange {
    was_physical: bool,
    was_remote: bool,
}

fn scaled(point: Point, by: f64) -> Point {
    Point::new(point.x * by, point.y * by)
}

fn valid_point(point: Point) -> bool {
    point.is_finite()
        && point.x.abs() <= MAX_LOGICAL_ORIGIN_ABS
        && point.y.abs() <= MAX_LOGICAL_ORIGIN_ABS
}

/// Yields the value to use and advances the counter, leaving it untouched once exhausted.
fn advance_counter(counter: &mut u64) -> Option<u64> {
    let current = *counter;
    *counter = current.checked_add(1)?;
    Some(current)
}

/// `delta` along `edge`'s outward normal; positive leaves the display through it.
fn outward(edge: Edge, delta: Point) -> f64 {
    match edge {
        Edge::Left => -delta.x,
        Edge::Right => delta.x,
        Edge::Top => -delta.y,
        Edge::Bottom => delta.y,
    }
}

/// Index of the push slot for `edge`'s axis.
fn axis(edge: Edge) -> usize {
    match edge {
        Edge::Left | Edge::Right => 0,
        Edge::Top | Edge::Bottom => 1,
    }
}

/// `heading` pushes through `edge`: outward, and straight enough to be no slide or corner throw.
fn pushes(edge: Edge, heading: Point) -> bool {
    let sideways = match edge {
        Edge::Left | Edge::Right => heading.y,
        Edge::Top | Edge::Bottom => heading.x,
    };
    let out = outward(edge, heading);
    out > 0.0 && out >= PUSH_THROUGH_DIRECTNESS * sideways.abs()
}

fn at_physical_edge(display: &monhop_core::Display, point: Point, edge: Edge) -> bool {
    let bounds = display.bounds();
    let x_step = bounds.size.width / f64::from(display.native_size.width);
    let y_step = bounds.size.height / f64::from(display.native_size.height);
    match edge {
        Edge::Left => point.x <= bounds.origin.x + x_step,
        Edge::Right => point.x >= bounds.max_x() - x_step,
        Edge::Top => point.y <= bounds.origin.y + y_step,
        Edge::Bottom => point.y >= bounds.max_y() - y_step,
    }
}

/// Perpendicular distance from `edge`'s line into the display; negative past it.
fn distance_inside(bounds: monhop_core::LogicalRect, point: Point, edge: Edge) -> f64 {
    match edge {
        Edge::Left => point.x - bounds.origin.x,
        Edge::Right => bounds.max_x() - point.x,
        Edge::Top => point.y - bounds.origin.y,
        Edge::Bottom => bounds.max_y() - point.y,
    }
}

/// How far `point` lies past `edge`'s line, as motion out through it.
fn past_edge(bounds: monhop_core::LogicalRect, point: Point, edge: Edge) -> Point {
    let depth = (-distance_inside(bounds, point, edge)).max(0.0);
    match edge {
        Edge::Left => Point::new(-depth, 0.0),
        Edge::Right => Point::new(depth, 0.0),
        Edge::Top => Point::new(0.0, -depth),
        Edge::Bottom => Point::new(0.0, depth),
    }
}

/// Half the display's depth when that is shorter, or a shallow display could never release.
fn release_distance(bounds: monhop_core::LogicalRect, edge: Edge) -> f64 {
    let depth = match edge {
        Edge::Left | Edge::Right => bounds.size.width,
        Edge::Top | Edge::Bottom => bounds.size.height,
    };
    ENTRY_GUARD_DISTANCE.min(depth / 2.0)
}

fn project_past_edge(
    bounds: monhop_core::LogicalRect,
    anchor: Point,
    edge: Edge,
    hysteresis: f64,
) -> Point {
    let beyond = hysteresis + 1.0;
    match edge {
        Edge::Left => Point::new(bounds.origin.x - beyond, anchor.y),
        Edge::Right => Point::new(bounds.max_x() + beyond, anchor.y),
        Edge::Top => Point::new(anchor.x, bounds.origin.y - beyond),
        Edge::Bottom => Point::new(anchor.x, bounds.max_y() + beyond),
    }
}

fn modifier_mask(usage: u16) -> u8 {
    match usage {
        0xe0 => ModifierState::LEFT_CONTROL,
        0xe1 => ModifierState::LEFT_SHIFT,
        0xe2 => ModifierState::LEFT_ALT,
        0xe3 => ModifierState::LEFT_META,
        0xe4 => ModifierState::RIGHT_CONTROL,
        0xe5 => ModifierState::RIGHT_SHIFT,
        0xe6 => ModifierState::RIGHT_ALT,
        0xe7 => ModifierState::RIGHT_META,
        _ => 0,
    }
}

fn button_from_index(index: usize) -> MouseButton {
    MouseButton::from_index(index).expect("five fixed button slots")
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use monhop_core::{Display, LogicalSize, Machine, NativeSize, Platform};

    fn topology() -> Topology {
        Topology::new(
            vec![Machine::new(DeviceId([1; 16]), Platform::Windows)],
            vec![Display::new(
                DisplayId(1),
                DeviceId([1; 16]),
                "fixture".into(),
                NativeSize::new(100, 100),
                LogicalSize::new(100.0, 100.0),
                Point::default(),
                1.0,
                None,
                true,
            )],
            Vec::new(),
        )
        .unwrap()
    }
    fn control(now: Duration) -> ReadyControl {
        let mut health = PeerHealth::new(Duration::ZERO);
        health.poll(Duration::ZERO).unwrap();
        health.receive_pong(1, Duration::ZERO).unwrap();
        health.poll(Duration::from_millis(30)).unwrap();
        ReadyControl {
            epoch: SessionEpoch::new(3).unwrap(),
            next_incoming: 7,
            next_outgoing: 9,
            next_heartbeat_out: 9,
            last_heartbeat_in: Some(6),
            health,
            limiter: RateLimiter::new(2).unwrap(),
            now,
        }
    }

    #[test]
    fn source_continuation_keeps_pending_challenge_sequences_and_rate_credit() {
        let now = Duration::from_millis(31);
        let mut source = SourceController::after_startup(
            topology(),
            DeviceId([1; 16]),
            DisplayId(1),
            control(now),
        )
        .unwrap();
        let epoch = SessionEpoch::new(3).unwrap();
        assert!(
            source
                .on_remote_frame(&Frame::new(epoch, 7, Message::Pong(2)), now)
                .failure
                .is_none()
        );
        let outcome = source.on_remote_frame(&Frame::new(epoch, 8, Message::Ping(55)), now);
        assert!(outcome.failure.is_none());
        assert!(outcome.effects.iter().any(|effect| matches!(effect, SourceEffect::RemoteFrame(frame) if frame.sequence == 9 && frame.message == Message::Pong(55))));
        assert_eq!(
            source
                .on_remote_frame(&Frame::new(epoch, 9, Message::Ping(56)), now)
                .failure,
            Some(SourceFailure::RateLimited)
        );
    }

    #[test]
    fn only_a_computer_of_the_other_platform_is_asked_to_translate_the_keyboard() {
        static ON: AtomicBool = AtomicBool::new(true);
        static OFF: AtomicBool = AtomicBool::new(false);
        let display = |id: u64, machine: DeviceId| {
            Display::new(
                DisplayId(id),
                machine,
                format!("fixture-{id}"),
                NativeSize::new(100, 100),
                LogicalSize::new(100.0, 100.0),
                Point::default(),
                1.0,
                None,
                true,
            )
        };
        let (home, peer) = (DeviceId([1; 16]), DeviceId([2; 16]));
        for local in [Platform::Windows, Platform::MacOs] {
            for (other, switch, asked) in [
                (Platform::Windows, &ON, local != Platform::Windows),
                (Platform::MacOs, &ON, local != Platform::MacOs),
                (Platform::Windows, &OFF, false),
                (Platform::MacOs, &OFF, false),
            ] {
                let topology = Topology::new(
                    vec![Machine::new(home, local), Machine::new(peer, other)],
                    vec![display(1, home), display(2, peer)],
                    Vec::new(),
                )
                .unwrap();
                let source = SourceController::new(
                    topology,
                    home,
                    DisplayId(1),
                    SessionEpoch::new(3).unwrap(),
                    3,
                    Duration::ZERO,
                )
                .unwrap()
                .with_control_as_command(switch);
                assert_eq!(
                    source.asks_translation(DisplayId(2)),
                    asked,
                    "{local:?} keyboard on {other:?}"
                );
            }
        }
    }

    #[test]
    fn source_continuation_cannot_refresh_expired_health_or_replay_a_heartbeat() {
        assert!(matches!(
            SourceController::after_startup(
                topology(),
                DeviceId([1; 16]),
                DisplayId(1),
                control(crate::session_health::PEER_LIVENESS)
            ),
            Err(SourceFailure::PeerHealth(HealthError::DeadlineExpired))
        ));
        let now = Duration::from_millis(31);
        let mut source = SourceController::after_startup(
            topology(),
            DeviceId([1; 16]),
            DisplayId(1),
            control(now),
        )
        .unwrap();
        let epoch = SessionEpoch::new(3).unwrap();
        let replay = source.on_remote_frame(&Frame::new(epoch, 6, Message::Pong(2)), now);
        assert_eq!(replay.failure, None);
        assert!(replay.effects.is_empty());
        let deadline = now + crate::session_health::PEER_LIVENESS;
        let held = source.tick(deadline);
        assert_eq!(held.failure, None);
        assert_eq!(source.held_since(), Some(deadline));
        assert!(held.effects.iter().any(|effect| matches!(
            effect,
            SourceEffect::RemoteFrame(Frame {
                message: Message::ReleaseAll,
                ..
            })
        )));
    }
}
