//! Runtime for an explicitly enabled, authenticated input session.

use crate::session_actor::ActorFailure;
#[cfg(any(windows, target_os = "macos"))]
pub use crate::session_runtime::run_session;
use crate::{
    session_clock::{micros_u64, millis_u64},
    session_handshake::NegotiatedSession,
    session_health::STREAM_STALL_LIMIT,
    session_outbox::{Outbox, Refusal},
    session_quality::{LinkQuality, PathSample},
    session_wire::{FrameReader, FrameWriter, decode_datagram},
};
use monhop_core::{
    DeviceId, DisplayId, RevocationSignal, capture::StopReason, capture_physical::HeldInput,
};
use monhop_protocol::{Frame, FrameScope, Message};
use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
    },
    time::Duration,
};

pub(crate) const SESSION_QUEUE_CAPACITY: usize = 512;
pub(crate) const DISPLAY_CHECK_INTERVAL: Duration = Duration::from_millis(30);
pub const SESSION_POLL_INTERVAL: Duration = Duration::from_millis(1);

#[derive(Clone, Default)]
pub struct SessionProgress(Arc<ProgressState>);
#[derive(Default)]
struct ProgressState {
    started: AtomicBool,
    sent: AtomicU64,
    received: AtomicU64,
    rtt_us: AtomicU64,
    display: AtomicU64,
    route: AtomicU64,
    half: AtomicU64,
    /// The peer went silent past the deadline; input is local until the link proves itself.
    held: AtomicBool,
    /// The source controller's [`LinkQuality`] code and how long trouble has kept arriving.
    quality: AtomicU8,
    unsteady_ms: AtomicU64,
    radio_hopping: AtomicBool,
    /// Presses held since capture started, which keep the pointer from crossing until released.
    blocking: std::sync::Mutex<Vec<HeldInput>>,
    /// The user ended this session (pause, switch, quit): its close tells the peer it was no failure.
    deliberate: AtomicBool,
    receiver: std::sync::Mutex<Option<crate::session_actor::ReceiverStats>>,
    link: std::sync::Mutex<Option<LinkStats>>,
}

/// How the QUIC connection ended, as seen locally; peer-supplied text is classified, never shown.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LinkClose {
    #[default]
    Open,
    PeerEnded,
    /// The other computer's session ended on its own, not by its user; its Home says why.
    PeerFailed,
    PeerRevoked,
    /// The other computer's own displays changed; its layout resyncs, nothing failed.
    PeerDisplaysChanged,
    /// The other computer changed who can control which computer; its link resyncs, nothing
    /// failed.
    PeerControlChanged,
    PeerClosed,
    IdleTimeout,
    Local,
    Transport,
}

/// Transport facts at the end of a session for the drop line; counts and timings only.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LinkStats {
    pub session_millis: u64,
    /// Longest pause between two loop iterations: a stalled runtime thread shows here.
    pub max_tick_gap_micros: u64,
    pub queued_frames: u64,
    pub written_frames: u64,
    pub rtt_micros: u64,
    pub lost_packets: u64,
    pub sent_packets: u64,
    pub received_datagrams: u64,
    pub congestion_events: u64,
    /// Silences the session survived by holding instead of ending, and the longest one.
    pub holds: u64,
    pub held_max_millis: u64,
    pub close: LinkClose,
    /// Where the session's revocation signal was first revoked, when it was.
    pub revoked_at: Option<&'static std::panic::Location<'static>>,
}
#[derive(Clone, Copy, Default, Debug)]
pub struct SessionDiagnostics {
    pub sent_events: u64,
    pub received_events: u64,
    pub round_trip_micros: u64,
    pub active_display: Option<DisplayId>,
    pub active_is_local: Option<bool>,
    pub active_half: Option<SessionHalf>,
    /// True while the session waits for the other computer to answer again.
    pub held: bool,
    /// The link's tier as the source controller judges it now.
    pub link_quality: LinkQuality,
    /// How long trouble on the link has kept arriving; a healthy tier can still show this.
    pub unsteady_millis: u64,
    /// The link keeps dropping out on a regular beat, as a radio leaving its channel does.
    pub radio_hopping: bool,
    /// Receiving-side load at the end of a destination session.
    pub receiver: Option<crate::session_actor::ReceiverStats>,
    /// Transport facts at the end of the session.
    pub link: Option<LinkStats>,
}
impl SessionProgress {
    pub fn is_started(&self) -> bool {
        self.0.started.load(Ordering::Acquire)
    }
    pub(crate) fn mark_started(&self) {
        self.0.started.store(true, Ordering::Release);
    }
    pub fn is_held(&self) -> bool {
        self.0.held.load(Ordering::Acquire)
    }
    /// Marks the session as ended on purpose so its close reason tells the peer it was no drop.
    pub fn end_deliberately(&self) {
        self.0.deliberate.store(true, Ordering::Release);
    }
    pub(crate) fn ended_deliberately(&self) -> bool {
        self.0.deliberate.load(Ordering::Acquire)
    }
    pub(crate) fn hold(&self, held: bool) {
        self.0.held.store(held, Ordering::Release);
    }
    pub(crate) fn link_quality(&self, quality: LinkQuality, unsteady: Duration, hopping: bool) {
        self.0.quality.store(quality.code(), Ordering::Relaxed);
        self.0
            .unsteady_ms
            .store(millis_u64(unsteady), Ordering::Relaxed);
        self.0.radio_hopping.store(hopping, Ordering::Relaxed);
    }
    /// Empty while nothing keeps the pointer from crossing to another computer.
    pub fn blocking_presses(&self) -> Vec<HeldInput> {
        self.0
            .blocking
            .lock()
            .map(|presses| presses.clone())
            .unwrap_or_default()
    }
    pub(crate) fn block(&self, presses: &[HeldInput]) {
        if let Ok(mut blocking) = self.0.blocking.lock()
            && blocking.as_slice() != presses
        {
            blocking.clear();
            blocking.extend_from_slice(presses);
        }
    }
    pub(crate) fn record_receiver(&self, stats: crate::session_actor::ReceiverStats) {
        if let Ok(mut slot) = self.0.receiver.lock() {
            *slot = Some(stats);
        }
    }
    pub(crate) fn record_link(&self, stats: LinkStats) {
        if let Ok(mut slot) = self.0.link.lock() {
            *slot = Some(stats);
        }
    }
    pub fn diagnostics(&self) -> SessionDiagnostics {
        let route = self.0.route.load(Ordering::Acquire);
        SessionDiagnostics {
            sent_events: self.0.sent.load(Ordering::Relaxed),
            received_events: self.0.received.load(Ordering::Relaxed),
            round_trip_micros: self.0.rtt_us.load(Ordering::Relaxed),
            active_display: (route != 0).then(|| DisplayId(self.0.display.load(Ordering::Relaxed))),
            active_is_local: match route {
                1 => Some(true),
                2 => Some(false),
                _ => None,
            },
            active_half: match self.0.half.load(Ordering::Acquire) {
                1 => Some(SessionHalf::Outbound),
                2 => Some(SessionHalf::Inbound),
                _ => None,
            },
            held: self.0.held.load(Ordering::Acquire),
            link_quality: LinkQuality::from_code(self.0.quality.load(Ordering::Relaxed)),
            unsteady_millis: self.0.unsteady_ms.load(Ordering::Relaxed),
            radio_hopping: self.0.radio_hopping.load(Ordering::Relaxed),
            receiver: self.0.receiver.lock().ok().and_then(|slot| *slot),
            link: self.0.link.lock().ok().and_then(|slot| *slot),
        }
    }
    pub(crate) fn active_half(&self, half: Option<SessionHalf>) {
        self.0.half.store(
            match half {
                Some(SessionHalf::Outbound) => 1,
                Some(SessionHalf::Inbound) => 2,
                None => 0,
            },
            Ordering::Release,
        );
    }
    pub(crate) fn route(&self, display: Option<DisplayId>, local: bool) {
        self.0.route.store(0, Ordering::Release);
        if let Some(display) = display {
            self.0.display.store(display.0, Ordering::Relaxed);
            self.0
                .route
                .store(if local { 1 } else { 2 }, Ordering::Release);
        }
    }
    pub(crate) fn received(&self, frame: &Frame) {
        if is_input(frame) {
            self.0.received.fetch_add(1, Ordering::Relaxed);
        }
    }
}
fn is_input(frame: &Frame) -> bool {
    matches!(
        frame.message,
        Message::Key(_)
            | Message::Button(_)
            | Message::Motion(_)
            | Message::Scroll(_)
            | Message::Gesture(_)
            | Message::SystemGesture(_)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionFailure {
    Revoked,
    Wire,
    QueueFull,
    UnexpectedStream,
    Destination,
    /// The receiving actor stopped; the code names the native step (1-17) or receiver rule
    /// (20-34) that failed, never any input.
    DestinationActor(crate::session_actor::ActorFailure, u8),
    Source,
    /// The source controller refused to continue; the reason names the check, never any input.
    SourceController(crate::session_source::SourceFailure),
    Native,
    NativeStartup,
    Startup(SessionStartupFailure),
    NativeCaptureStartup(NativeCaptureStartupFailure),
    NativeCleanup,
    InvalidLayout,
    LocalDisplaysChanged,
}

/// Whether a fresh native display snapshot still has the geometry the session started on.
pub fn check_local_displays(
    expected: &monhop_protocol::DisplayTopology,
    current: &monhop_protocol::DisplayTopology,
) -> Result<(), SessionFailure> {
    if expected.same_geometry(current) {
        Ok(())
    } else {
        Err(SessionFailure::LocalDisplaysChanged)
    }
}

/// One strict read, for checks made before input flows: a read that differs or failed is a change.
/// A running destination's watch settles its rereads instead, so a flap that clears in time keeps
/// the session.
pub(crate) fn check_read_displays<E>(
    expected: &monhop_protocol::DisplayTopology,
    current: Result<monhop_protocol::DisplayTopology, E>,
) -> Result<(), SessionFailure> {
    match DisplayCheck::of(expected, current) {
        DisplayCheck::Same => Ok(()),
        DisplayCheck::Different { .. } | DisplayCheck::Unreadable => {
            Err(SessionFailure::LocalDisplaysChanged)
        }
    }
}

/// A fresh display read compared with the displays the session started on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DisplayCheck {
    Same,
    Different {
        expected: DisplaySummary,
        observed: DisplaySummary,
    },
    Unreadable,
}

impl DisplayCheck {
    pub(crate) fn of<E>(
        expected: &monhop_protocol::DisplayTopology,
        current: Result<monhop_protocol::DisplayTopology, E>,
    ) -> Self {
        match current {
            Err(_) => Self::Unreadable,
            Ok(current) if check_local_displays(expected, &current).is_ok() => Self::Same,
            Ok(current) => Self::Different {
                expected: DisplaySummary::of(expected),
                observed: DisplaySummary::of(&current),
            },
        }
    }

    pub(crate) const fn read(&self) -> monhop_core::display_settle::DisplayRead {
        use monhop_core::display_settle::DisplayRead;
        match self {
            Self::Same => DisplayRead::Same,
            Self::Different { .. } => DisplayRead::Different,
            Self::Unreadable => DisplayRead::Unreadable,
        }
    }
}

/// "2 displays #1a2b3c4d" for log lines: a count and an order-blind digest of the geometry
/// `same_geometry` compares, never a name or monitor identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DisplaySummary {
    count: usize,
    digest: u32,
}

impl DisplaySummary {
    pub(crate) fn of(topology: &monhop_protocol::DisplayTopology) -> Self {
        use std::hash::{DefaultHasher, Hasher};
        let mut displays = topology.displays().iter().collect::<Vec<_>>();
        displays.sort_by_key(|display| display.id.0);
        let mut hasher = DefaultHasher::new();
        for display in displays {
            hasher.write_u64(display.id.0);
            hasher.write_u32(display.native_width);
            hasher.write_u32(display.native_height);
            for value in [
                display.logical_origin.x,
                display.logical_origin.y,
                display.logical_size.x,
                display.logical_size.y,
            ] {
                hasher.write_u64(value.to_bits());
            }
            hasher.write_u32(display.scale_factor.to_bits());
            hasher.write_u8(u8::from(display.is_primary));
        }
        Self {
            count: topology.displays().len(),
            digest: hasher.finish() as u32,
        }
    }
}

impl std::fmt::Display for DisplaySummary {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let noun = if self.count == 1 {
            "display"
        } else {
            "displays"
        };
        write!(formatter, "{} {noun} #{:08x}", self.count, self.digest)
    }
}

/// A bounded failure observed during session startup before input delivery begins.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionStartupFailure {
    PeerHealth(StartupPeerHealthFailure),
    Deadline,
    Sequence,
    UnexpectedMessage,
    RateLimited,
    NotReady,
    DisplayUnavailable,
    CaptureTaskUnavailable,
    CaptureWorkerUnavailable,
    RevocationWatchUnavailable,
    NativeOwnershipUnavailable,
    ReceiverUnavailable,
    CaptureEnded,
    CaptureStopped(monhop_core::capture::StopReason),
}

/// A peer-health condition observed while establishing an input session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartupPeerHealthFailure {
    ClockRegression,
    DeadlineExpired,
    UnexpectedResponse,
    TokenExhausted,
}

/// A redacted native source-capture construction result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeCaptureStartupFailure {
    AlreadyActive,
    DesktopUnavailable,
    InvalidDuration,
    StartFailed,
    StartupTimeout,
    CleanupPending,
    ControlPending,
    ControlFailed,
    WorkerPanicked,
    Stopped(monhop_core::capture::StopReason),
    WindowsOperation { operation: &'static str, code: u32 },
    Platform,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionHalf {
    Outbound,
    Inbound,
}

/// Scopes bind directions to device identity, never to who dialed the connection.
#[derive(Clone, Copy, Debug)]
pub struct SessionScopes {
    pub outbound: FrameScope,
    pub inbound: FrameScope,
}
impl SessionScopes {
    pub fn new(local: DeviceId, peer: DeviceId) -> Result<Self, SessionFailure> {
        if local == peer {
            return Err(SessionFailure::Destination);
        }
        let lower = local < peer;
        Ok(Self {
            outbound: if lower {
                FrameScope::LowerControlsHigher
            } else {
                FrameScope::HigherControlsLower
            },
            inbound: if lower {
                FrameScope::HigherControlsLower
            } else {
                FrameScope::LowerControlsHigher
            },
        })
    }
    pub fn validate(&self, frame: &Frame) -> Result<(), SessionFailure> {
        if frame.scope == FrameScope::Connection {
            if matches!(frame.message, Message::Disconnect(_) | Message::Error(_)) {
                return Ok(());
            }
        } else if (frame.scope == self.outbound || frame.scope == self.inbound)
            && !matches!(
                frame.message,
                Message::Hello(_) | Message::SessionSetup(_) | Message::DisplayTopology(_)
            )
        {
            return Ok(());
        }
        Err(SessionFailure::UnexpectedStream)
    }
}

/// One peer link driven by one loop: the reader and writer halves of the same connection.
pub(crate) struct SessionIo {
    // Declared first so it drops first: the connection closes before the control stream drops.
    link: LinkIo,
    reader: LinkReader,
}

impl SessionIo {
    pub(crate) fn new(session: NegotiatedSession, progress: SessionProgress) -> Self {
        let (reader, link) = LinkIo::split(session, progress);
        Self { link, reader }
    }
    pub(crate) fn send_outbound(&self, frame: Frame) -> Result<(), SessionFailure> {
        self.link.send_outbound(frame)
    }
    pub(crate) fn send_inbound(&self, frame: Frame) -> Result<(), SessionFailure> {
        self.link.send_inbound(frame)
    }
    pub(crate) async fn next_frame(&mut self) -> Result<Frame, SessionFailure> {
        self.reader.next_frame().await
    }
    pub(crate) fn link_stats(
        &self,
        session_millis: u64,
        max_tick_gap_micros: u64,
        holds: (u64, u64),
        revocation: &RevocationSignal,
    ) -> LinkStats {
        self.link
            .link_stats(session_millis, max_tick_gap_micros, holds, revocation)
    }
    pub(crate) fn close_after(
        &self,
        result: &Result<(), SessionFailure>,
        deliberate: bool,
        control_change: bool,
    ) {
        self.link.close_after(result, deliberate, control_change);
    }
    pub(crate) fn check(&self) -> Result<(), SessionFailure> {
        self.link.check()
    }
    pub(crate) fn path_sample(&self) -> PathSample {
        self.link.path_sample()
    }
}

/// The receiving half of one peer link: its ordered control stream, plus the heartbeat datagrams
/// an earlier build still sends.
pub(crate) struct LinkReader {
    scopes: SessionScopes,
    connection: quinn::Connection,
    reader: FrameReader,
    recv: quinn::RecvStream,
}

impl LinkReader {
    /// The next frame from the ordered stream or an earlier build's heartbeat datagram. A peer
    /// that opens a bidirectional stream ends the link; unidirectional streams belong to their own
    /// acceptor. A closed or lost connection surfaces as Wire on every arm.
    pub(crate) async fn next_frame(&mut self) -> Result<Frame, SessionFailure> {
        let frame = tokio::select! {
            biased;
            frame = self.reader.read_frame(&mut self.recv) => frame.map_err(|_| SessionFailure::Wire),
            datagram = self.connection.read_datagram() => match datagram {
                Ok(bytes) => decode_datagram(&bytes).map_err(|_| SessionFailure::UnexpectedStream),
                Err(_) => Err(SessionFailure::Wire),
            },
            event = self.connection.accept_bi() => Err(peer_event(event)),
        }?;
        self.scopes.validate(&frame)?;
        Ok(frame)
    }
}

/// The sending half of one peer link, which owns the connection: dropping it closes the link.
/// Every frame, heartbeats included, goes out in order on the control stream, so a heartbeat is
/// heard only once the input queued before it was. The writer waits for the peer's stream credit
/// with no deadline: the session's hold judges a stalled link.
pub(crate) struct LinkIo {
    scopes: SessionScopes,
    connection: quinn::Connection,
    /// The peer address this link is bound to; any other path ends the link.
    remote: SocketAddr,
    outbox: Arc<Outbox>,
    writer: tokio::task::JoinHandle<Result<(), SessionFailure>>,
    progress: SessionProgress,
    queued: AtomicU64,
    written: Arc<AtomicU64>,
}

impl LinkIo {
    /// Binds the link to the connection's current peer address and starts its writer task on the
    /// current runtime.
    pub(crate) fn split(
        session: NegotiatedSession,
        progress: SessionProgress,
    ) -> (LinkReader, Self) {
        let scopes = SessionScopes {
            outbound: session.outbound_scope(),
            inbound: session.inbound_scope(),
        };
        let connection = session.connection;
        let remote = connection.remote_address();
        let writer_connection = connection.clone();
        let mut send = session.control_streams.send;
        let outbox = Arc::new(Outbox::new(SESSION_QUEUE_CAPACITY));
        let writer_outbox = Arc::clone(&outbox);
        let writer_progress = progress.clone();
        let written = Arc::new(AtomicU64::new(0));
        let writer_written = written.clone();
        let writer = tokio::spawn(async move {
            let mut encoder = FrameWriter::default();
            loop {
                let frame = writer_outbox.next().await;
                if encoder
                    .write_awaiting_credit(&writer_connection, &mut send, &frame)
                    .await
                    .is_err()
                {
                    writer_outbox.close();
                    return Err(SessionFailure::Wire);
                }
                writer_outbox.written();
                writer_written.fetch_add(1, Ordering::Relaxed);
                if is_input(&frame) {
                    writer_progress.0.sent.fetch_add(1, Ordering::Relaxed);
                }
            }
        });
        let reader = LinkReader {
            scopes,
            connection: connection.clone(),
            reader: session.control_streams.reader,
            recv: session.control_streams.recv,
        };
        let link = Self {
            scopes,
            connection,
            remote,
            outbox,
            writer,
            progress,
            queued: AtomicU64::new(0),
            written,
        };
        (reader, link)
    }
    fn send(&self, frame: Frame) -> Result<(), SessionFailure> {
        if let Err(refusal) = self.outbox.push(frame) {
            log::warn!("session wire refused a frame: {refusal:?}");
            return Err(refusal_failure(refusal));
        }
        self.queued.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
    pub(crate) fn send_outbound(&self, frame: Frame) -> Result<(), SessionFailure> {
        self.send(frame.with_scope(self.scopes.outbound))
    }
    pub(crate) fn send_inbound(&self, frame: Frame) -> Result<(), SessionFailure> {
        self.send(frame.with_scope(self.scopes.inbound))
    }
    pub(crate) fn link_stats(
        &self,
        session_millis: u64,
        max_tick_gap_micros: u64,
        holds: (u64, u64),
        revocation: &RevocationSignal,
    ) -> LinkStats {
        let stats = self.connection.stats();
        LinkStats {
            session_millis,
            max_tick_gap_micros,
            holds: holds.0,
            held_max_millis: holds.1,
            revoked_at: revocation.origin(),
            queued_frames: self.queued.load(Ordering::Relaxed),
            written_frames: self.written.load(Ordering::Relaxed),
            rtt_micros: micros_u64(stats.path.rtt),
            lost_packets: stats.path.lost_packets,
            sent_packets: stats.path.sent_packets,
            received_datagrams: stats.udp_rx.datagrams,
            congestion_events: stats.path.congestion_events,
            close: classify_close(self.connection.close_reason()),
        }
    }
    pub(crate) fn path_sample(&self) -> PathSample {
        let path = self.connection.stats().path;
        PathSample {
            rtt: path.rtt,
            lost_packets: path.lost_packets,
            sent_packets: path.sent_packets,
        }
    }
    pub(crate) fn close_after(
        &self,
        result: &Result<(), SessionFailure>,
        deliberate: bool,
        control_change: bool,
    ) {
        self.connection.close(
            0_u32.into(),
            close_reason(result, deliberate, control_change),
        );
    }
    pub(crate) fn check(&self) -> Result<(), SessionFailure> {
        self.progress
            .0
            .rtt_us
            .store(micros_u64(self.connection.rtt()), Ordering::Relaxed);
        if let Some(refusal @ Refusal::Full) = self.outbox.refused() {
            log::warn!("session wire ended: the peer left {SESSION_QUEUE_CAPACITY} frames queued");
            return Err(refusal_failure(refusal));
        }
        let waited = self
            .outbox
            .waiting_since()
            .map(|since| since.elapsed())
            .filter(|waited| *waited >= STREAM_STALL_LIMIT);
        if let Some(waited) = waited {
            log::warn!(
                "session wire ended: the stream accepted no queued frame for {} ms",
                waited.as_millis()
            );
            Err(SessionFailure::Wire)
        } else if self.writer.is_finished() || self.connection.close_reason().is_some() {
            log::warn!(
                "session wire ended: writer finished={}, close reason {:?}",
                self.writer.is_finished(),
                self.connection.close_reason()
            );
            Err(SessionFailure::Wire)
        } else if self.connection.remote_address() != self.remote {
            log::warn!("session wire ended: the peer's address changed");
            Err(SessionFailure::Wire)
        } else {
            Ok(())
        }
    }
}

fn refusal_failure(refusal: Refusal) -> SessionFailure {
    match refusal {
        Refusal::Full => SessionFailure::QueueFull,
        Refusal::Closed => SessionFailure::Wire,
    }
}

pub(crate) const SESSION_ENDED_REASON: &[u8] = b"input session ended";
pub(crate) const SESSION_FAILED_REASON: &[u8] = b"input session failed";
pub(crate) const NETWORK_REVOKED_REASON: &[u8] = b"network revoked";
pub(crate) const DISPLAYS_CHANGED_REASON: &[u8] = b"displays changed";
pub(crate) const CONTROL_CHANGED_REASON: &[u8] = b"control changed";

/// A user's stop closes as ended and the peer records no drop; a display change or a control-flip
/// stop closes as such so the peer resyncs instead of reporting a failure. Any other end, native
/// stops included, failed.
pub(crate) fn close_reason(
    result: &Result<(), SessionFailure>,
    deliberate: bool,
    control_change: bool,
) -> &'static [u8] {
    match result {
        Ok(()) => SESSION_ENDED_REASON,
        Err(SessionFailure::Revoked) if deliberate && control_change => CONTROL_CHANGED_REASON,
        Err(SessionFailure::Revoked) if deliberate => SESSION_ENDED_REASON,
        Err(SessionFailure::LocalDisplaysChanged) => DISPLAYS_CHANGED_REASON,
        Err(_) => SESSION_FAILED_REASON,
    }
}

fn classify_close(reason: Option<quinn::ConnectionError>) -> LinkClose {
    match reason {
        None => LinkClose::Open,
        Some(quinn::ConnectionError::ApplicationClosed(close)) => match close.reason.as_ref() {
            SESSION_ENDED_REASON => LinkClose::PeerEnded,
            SESSION_FAILED_REASON => LinkClose::PeerFailed,
            NETWORK_REVOKED_REASON => LinkClose::PeerRevoked,
            DISPLAYS_CHANGED_REASON => LinkClose::PeerDisplaysChanged,
            CONTROL_CHANGED_REASON => LinkClose::PeerControlChanged,
            _ => LinkClose::PeerClosed,
        },
        Some(quinn::ConnectionError::TimedOut) => LinkClose::IdleTimeout,
        Some(quinn::ConnectionError::LocallyClosed) => LinkClose::Local,
        Some(_) => LinkClose::Transport,
    }
}

/// A closed connection surfaces on the stream acceptors too; only a real new stream is unexpected.
fn peer_event<T>(result: Result<T, quinn::ConnectionError>) -> SessionFailure {
    match result {
        Ok(_) => SessionFailure::UnexpectedStream,
        Err(_) => SessionFailure::Wire,
    }
}

/// Longest pause between loop iterations, so a stalled runtime thread is visible on the drop line.
pub(crate) struct TickGap {
    last: Duration,
    max: Duration,
}

impl TickGap {
    pub(crate) fn new(now: Duration) -> Self {
        Self {
            last: now,
            max: Duration::ZERO,
        }
    }
    pub(crate) fn observe(&mut self, now: Duration) {
        self.max = self.max.max(now.saturating_sub(self.last));
        self.last = now;
    }
    /// Counts the pause still running at `now`, so a stall that ends the session is on its line.
    pub(crate) fn max_micros_at(&self, now: Duration) -> u64 {
        micros_u64(self.max.max(now.saturating_sub(self.last)))
    }
}

impl Drop for LinkIo {
    fn drop(&mut self) {
        log::debug!(
            "closing session connection (peer close reason before ours: {:?})",
            self.connection.close_reason()
        );
        self.connection.close(0_u32.into(), SESSION_ENDED_REASON);
        self.writer.abort();
    }
}

pub(crate) fn destination_failure(reason: ActorFailure) -> SessionFailure {
    if reason == ActorFailure::LocalDisplaysChanged {
        return SessionFailure::LocalDisplaysChanged;
    }
    let detail = match reason {
        ActorFailure::Receiver => crate::session_actor::last_receiver_failure(),
        _ => crate::session_native::last_destination_step(),
    };
    SessionFailure::DestinationActor(reason, detail)
}

fn displays_changed(capture: Option<StopReason>, destination: Option<ActorFailure>) -> bool {
    capture == Some(StopReason::DisplaysChanged)
        || destination == Some(ActorFailure::LocalDisplaysChanged)
}

/// Why the coordinator must stop now. A display change outranks the revocation the platform marks
/// alongside it; only a user's own stop outranks the display change.
pub(crate) fn worker_end(
    stopping: bool,
    deliberate: bool,
    capture: Option<StopReason>,
    capture_finished: bool,
    destination: Option<ActorFailure>,
) -> Option<SessionFailure> {
    let changed = displays_changed(capture, destination);
    if stopping && (deliberate || !changed) {
        return Some(SessionFailure::Revoked);
    }
    if changed {
        return Some(SessionFailure::LocalDisplaysChanged);
    }
    if let Some(reason) = destination {
        return Some(destination_failure(reason));
    }
    (capture_finished || capture.is_some()).then_some(SessionFailure::Native)
}

/// Reclassifies an end whose display change was recorded after the loop saw its revocation or
/// native stop.
pub(crate) fn settle_end(
    result: Result<(), SessionFailure>,
    deliberate: bool,
    capture: Option<StopReason>,
    destination: Option<ActorFailure>,
) -> Result<(), SessionFailure> {
    match result {
        Err(_) if !deliberate && displays_changed(capture, destination) => {
            Err(SessionFailure::LocalDisplaysChanged)
        }
        other => other,
    }
}

pub(crate) fn session_millis(started_at: Option<Duration>, now: Duration) -> u64 {
    started_at.map_or(0, |started| millis_u64(now.saturating_sub(started)))
}

#[cfg(test)]
mod close_tests {
    use super::*;

    #[test]
    fn a_pause_still_running_when_the_session_ends_counts_as_its_longest() {
        let ms = Duration::from_millis;
        let mut gaps = TickGap::new(ms(0));
        gaps.observe(ms(5));
        gaps.observe(ms(9));
        assert_eq!(gaps.max_micros_at(ms(10)), 5_000);
        assert_eq!(gaps.max_micros_at(ms(18_009)), 18_000_000);
    }

    fn closed(reason: &[u8]) -> Option<quinn::ConnectionError> {
        Some(quinn::ConnectionError::ApplicationClosed(
            quinn::ApplicationClose {
                error_code: 0_u32.into(),
                reason: reason.to_vec().into(),
            },
        ))
    }

    #[test]
    fn a_failed_close_is_told_apart_from_an_ended_one() {
        assert_eq!(classify_close(None), LinkClose::Open);
        assert_eq!(
            classify_close(closed(SESSION_ENDED_REASON)),
            LinkClose::PeerEnded
        );
        assert_eq!(
            classify_close(closed(SESSION_FAILED_REASON)),
            LinkClose::PeerFailed
        );
        assert_eq!(
            classify_close(closed(NETWORK_REVOKED_REASON)),
            LinkClose::PeerRevoked
        );
        assert_eq!(
            classify_close(closed(DISPLAYS_CHANGED_REASON)),
            LinkClose::PeerDisplaysChanged
        );
        assert_eq!(
            classify_close(closed(CONTROL_CHANGED_REASON)),
            LinkClose::PeerControlChanged
        );
        assert_eq!(
            classify_close(closed(b"anything else")),
            LinkClose::PeerClosed
        );
    }

    #[test]
    fn a_display_change_end_reaches_the_peer_as_a_display_change() {
        let changed = Err(SessionFailure::LocalDisplaysChanged);
        for deliberate in [false, true] {
            assert_eq!(
                classify_close(closed(close_reason(&changed, deliberate, false))),
                LinkClose::PeerDisplaysChanged
            );
        }
        assert_eq!(
            classify_close(closed(close_reason(
                &Err(SessionFailure::Native),
                false,
                false
            ))),
            LinkClose::PeerFailed
        );
        assert_eq!(
            classify_close(closed(close_reason(
                &Err(SessionFailure::Revoked),
                true,
                false
            ))),
            LinkClose::PeerEnded
        );
    }

    #[test]
    fn a_control_change_stop_closes_with_its_own_reason() {
        let revoked = Err(SessionFailure::Revoked);
        assert_eq!(close_reason(&revoked, true, true), CONTROL_CHANGED_REASON);
        assert_eq!(close_reason(&revoked, true, false), SESSION_ENDED_REASON);
        // A non-deliberate end never reads as a control change, whatever the flag says.
        assert_eq!(close_reason(&revoked, false, true), SESSION_FAILED_REASON);
        assert_eq!(
            classify_close(closed(close_reason(&revoked, true, true))),
            LinkClose::PeerControlChanged
        );
    }

    fn fixture_display(id: u64, x: f64, name: &str) -> monhop_protocol::DisplayDescription {
        monhop_protocol::DisplayDescription {
            id: DisplayId(id),
            name: name.into(),
            native_width: 100,
            native_height: 100,
            logical_origin: monhop_core::Point::new(x, 0.0),
            logical_size: monhop_core::Point::new(100.0, 100.0),
            scale_factor: 1.0,
            is_primary: id == 1,
            monitor: None,
        }
    }

    fn fixture_topology(
        displays: Vec<monhop_protocol::DisplayDescription>,
    ) -> monhop_protocol::DisplayTopology {
        monhop_protocol::DisplayTopology::new(displays).unwrap()
    }

    #[test]
    fn a_reread_names_how_it_differs_and_the_strict_check_admits_only_a_match() {
        let one = fixture_topology(vec![fixture_display(1, 0.0, "fixture")]);
        let two = fixture_topology(vec![
            fixture_display(1, 0.0, "fixture"),
            fixture_display(2, 100.0, "fixture"),
        ]);
        let unreadable = || Err::<monhop_protocol::DisplayTopology, ()>(());
        assert_eq!(
            DisplayCheck::of(&one, Ok::<_, ()>(one.clone())),
            DisplayCheck::Same
        );
        assert_eq!(
            DisplayCheck::of(&one, unreadable()),
            DisplayCheck::Unreadable
        );
        assert_eq!(
            DisplayCheck::of(&one, Ok::<_, ()>(two.clone())),
            DisplayCheck::Different {
                expected: DisplaySummary::of(&one),
                observed: DisplaySummary::of(&two),
            }
        );

        assert_eq!(check_read_displays(&one, Ok::<_, ()>(one.clone())), Ok(()));
        for strict in [
            check_read_displays(&one, unreadable()),
            check_read_displays(&one, Ok::<_, ()>(two)),
        ] {
            assert_eq!(strict, Err(SessionFailure::LocalDisplaysChanged));
        }
    }

    #[test]
    fn a_display_summary_counts_and_digests_geometry_without_names_or_order() {
        let pair = fixture_topology(vec![
            fixture_display(1, 0.0, "Studio Display"),
            fixture_display(2, 100.0, "Studio Display"),
        ]);
        let reordered_and_renamed = fixture_topology(vec![
            fixture_display(2, 100.0, "Other"),
            fixture_display(1, 0.0, "Other"),
        ]);
        let moved = fixture_topology(vec![
            fixture_display(1, 0.0, "Studio Display"),
            fixture_display(2, 200.0, "Studio Display"),
        ]);
        let summary = DisplaySummary::of(&pair);
        assert_eq!(summary, DisplaySummary::of(&reordered_and_renamed));
        assert_ne!(summary, DisplaySummary::of(&moved));
        let text = summary.to_string();
        assert!(text.starts_with("2 displays #"), "{text}");
        assert_eq!(text.len(), "2 displays #".len() + 8, "{text}");
        assert!(!text.contains("Studio"));
        let single = fixture_topology(vec![fixture_display(1, 0.0, "fixture")]);
        assert!(
            DisplaySummary::of(&single)
                .to_string()
                .starts_with("1 display #")
        );
    }

    /// The platform records the capture stop and marks the revocation; the loop may see either
    /// first, and both orders must end as a display change.
    #[test]
    fn a_capture_display_change_outranks_its_revocation_in_both_orders() {
        use monhop_core::capture::CaptureStop;
        let ends = |cancel: &RevocationSignal, stop: &CaptureStop| {
            worker_end(cancel.is_stopping(), false, stop.reason(), false, None)
        };

        let (cancel, stop) = (RevocationSignal::default(), CaptureStop::new());
        stop.stop(StopReason::DisplaysChanged);
        cancel.mark_revoked_without_wake();
        assert_eq!(
            ends(&cancel, &stop),
            Some(SessionFailure::LocalDisplaysChanged)
        );

        let (cancel, stop) = (RevocationSignal::default(), CaptureStop::new());
        cancel.mark_revoked_without_wake();
        let seen = ends(&cancel, &stop).expect("revocation ends the loop");
        assert_eq!(seen, SessionFailure::Revoked);
        stop.stop(StopReason::DisplaysChanged);
        assert_eq!(
            settle_end(Err(seen), false, stop.reason(), None),
            Err(SessionFailure::LocalDisplaysChanged)
        );
    }

    #[test]
    fn a_destination_display_change_outranks_revocation_and_a_user_stop_outranks_both() {
        let watchdog = Some(ActorFailure::LocalDisplaysChanged);
        assert_eq!(
            worker_end(true, false, None, false, watchdog),
            Some(SessionFailure::LocalDisplaysChanged)
        );
        assert_eq!(
            settle_end(Err(SessionFailure::Revoked), false, None, watchdog),
            Err(SessionFailure::LocalDisplaysChanged)
        );
        let captured = Some(StopReason::DisplaysChanged);
        assert_eq!(
            worker_end(true, true, captured, true, None),
            Some(SessionFailure::Revoked)
        );
        assert_eq!(
            settle_end(Err(SessionFailure::Revoked), true, captured, None),
            Err(SessionFailure::Revoked)
        );
        assert_eq!(
            worker_end(false, false, Some(StopReason::NativeFailure), true, None),
            Some(SessionFailure::Native)
        );
        assert_eq!(worker_end(false, false, None, false, None), None);
        assert_eq!(settle_end(Ok(()), false, captured, None), Ok(()));
    }

    #[test]
    fn a_session_ends_deliberately_only_once_its_owner_says_so() {
        let progress = SessionProgress::default();
        assert!(!progress.ended_deliberately());
        progress.end_deliberately();
        assert!(progress.ended_deliberately());
        assert!(progress.clone().ended_deliberately());
    }
}

#[cfg(test)]
mod link_tests {
    use super::*;
    use crate::{
        crypto::{DeviceIdentity, LOCAL_TLS_SERVER_NAME, SecureQuicConfig, VerifiedPeer},
        session_handshake::{HandshakeConfig, negotiate},
    };
    use monhop_core::{Platform, Point};
    use monhop_protocol::{
        Capabilities, ControlPermissions, DisplayDescription, DisplayTopology, Motion,
        SessionPurpose,
    };
    use std::net::Ipv4Addr;
    use tokio::time::timeout;

    const NETWORK_TIMEOUT: Duration = Duration::from_secs(5);
    /// Far longer than a loopback delivery: a frame that has not arrived by then never will.
    const QUIET: Duration = Duration::from_millis(200);

    // A hub runs each link's reader in its own task.
    const _: () = {
        const fn movable<T: Send + 'static>() {}
        movable::<LinkReader>();
        movable::<LinkIo>();
    };

    pub(super) struct Pair {
        pub(super) client: NegotiatedSession,
        pub(super) server: NegotiatedSession,
        pub(super) _endpoints: [quinn::Endpoint; 2],
    }

    fn pin(identity: &DeviceIdentity) -> VerifiedPeer {
        VerifiedPeer::from_certificate_der(
            identity.certificate_der(),
            &identity.fingerprint().full_hex(),
        )
        .expect("generated identity has a full matching pin")
    }

    fn displays(id: u64) -> DisplayTopology {
        DisplayTopology::new(vec![DisplayDescription {
            id: DisplayId(id),
            name: "fixture".into(),
            native_width: 100,
            native_height: 100,
            logical_origin: Point::default(),
            logical_size: Point::new(100.0, 100.0),
            scale_factor: 1.0,
            is_primary: true,
            monitor: None,
        }])
        .expect("fixture topology is valid")
    }

    fn share_config<'a>(
        identity: &'a DeviceIdentity,
        peer: &'a VerifiedPeer,
        (local, remote): (Platform, Platform),
        topology: &'a DisplayTopology,
    ) -> HandshakeConfig<'a> {
        let features =
            Capabilities::new(Capabilities::RELATIVE_MOTION | Capabilities::DISPLAY_TOPOLOGY)
                .expect("fixture capabilities are known");
        HandshakeConfig::new(
            identity,
            peer,
            local,
            remote,
            features,
            features,
            topology,
            ControlPermissions::BOTH,
            SessionPurpose::Share,
        )
        .expect("share handshake configuration")
    }

    pub(super) async fn negotiated_pair() -> Pair {
        let client_identity = DeviceIdentity::generate().expect("client identity");
        let server_identity = DeviceIdentity::generate().expect("server identity");
        let (client_pin, server_pin) = (pin(&client_identity), pin(&server_identity));
        let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
        let listener = quinn::Endpoint::server(
            SecureQuicConfig::server(&server_identity, &client_pin)
                .expect("server TLS configuration"),
            loopback,
        )
        .expect("loopback server endpoint");
        let mut dialer = quinn::Endpoint::client(loopback).expect("loopback client endpoint");
        dialer.set_default_client_config(
            SecureQuicConfig::client(&client_identity, &server_pin)
                .expect("client TLS configuration"),
        );
        let connecting = dialer
            .connect(
                listener.local_addr().expect("server address"),
                LOCAL_TLS_SERVER_NAME,
            )
            .expect("loopback connection");
        let (client_connection, server_connection) = tokio::join!(
            async { connecting.await.expect("client TLS connection") },
            async {
                listener
                    .accept()
                    .await
                    .expect("incoming connection")
                    .await
                    .expect("server TLS connection")
            },
        );
        let (client_displays, server_displays) = (displays(1), displays(2));
        let (client, server) = tokio::join!(
            negotiate(
                client_connection,
                share_config(
                    &client_identity,
                    &server_pin,
                    (Platform::Windows, Platform::MacOs),
                    &client_displays,
                ),
            ),
            negotiate(
                server_connection,
                share_config(
                    &server_identity,
                    &client_pin,
                    (Platform::MacOs, Platform::Windows),
                    &server_displays,
                ),
            ),
        );
        Pair {
            client: client.expect("client share session"),
            server: server.expect("server share session"),
            _endpoints: [dialer, listener],
        }
    }

    #[tokio::test]
    async fn control_frames_flow_both_ways_and_a_closed_peer_still_ends_the_link() {
        timeout(NETWORK_TIMEOUT, async {
            let pair = negotiated_pair().await;
            let epoch = pair.client.initial_epoch;
            let client_outbound = pair.client.outbound_scope();
            let mut client = SessionIo::new(pair.client, SessionProgress::default());
            let mut server = SessionIo::new(pair.server, SessionProgress::default());

            client
                .send_outbound(Frame::new(epoch, 3, Message::SessionReady))
                .expect("queue a control frame");
            client
                .send_outbound(Frame::new(epoch, 4, Message::Ping(7)))
                .expect("queue a heartbeat");
            let mut received = Vec::new();
            for _ in 0..2 {
                let frame = server.next_frame().await.expect("frame reaches the peer");
                assert_eq!(frame.scope, client_outbound);
                received.push(frame.message);
            }
            assert!(received.contains(&Message::SessionReady));
            assert!(received.contains(&Message::Ping(7)));

            server
                .send_inbound(Frame::new(epoch, 3, Message::ReleaseAck))
                .expect("queue a reply");
            assert_eq!(
                client
                    .next_frame()
                    .await
                    .expect("reply reaches the peer")
                    .message,
                Message::ReleaseAck
            );

            drop(client);
            assert_eq!(server.next_frame().await, Err(SessionFailure::Wire));
            assert_eq!(server.check(), Err(SessionFailure::Wire));
            let stats = server.link_stats(0, 0, (0, 0), &RevocationSignal::default());
            assert_eq!(stats.close, LinkClose::PeerEnded);
        })
        .await
        .expect("loopback test exceeded five seconds");
    }

    #[tokio::test]
    async fn a_unidirectional_stream_is_left_to_its_own_acceptor() {
        timeout(NETWORK_TIMEOUT, async {
            let pair = negotiated_pair().await;
            let epoch = pair.client.initial_epoch;
            let client_connection = pair.client.connection.clone();
            let server_connection = pair.server.connection.clone();
            server_connection.set_max_concurrent_uni_streams(1_u32.into());
            let client = SessionIo::new(pair.client, SessionProgress::default());
            let mut server = SessionIo::new(pair.server, SessionProgress::default());

            let mut uni = client_connection
                .open_uni()
                .await
                .expect("granted credit opens a stream");
            uni.write_all(b"clipboard").await.expect("write the stream");
            uni.finish().expect("finish the stream");
            uni.stopped()
                .await
                .expect("the peer received the whole stream");
            assert!(
                timeout(QUIET, server.next_frame()).await.is_err(),
                "the input loop neither ends nor yields on a unidirectional stream"
            );

            client
                .send_outbound(Frame::new(epoch, 3, Message::SessionReady))
                .expect("queue a control frame");
            assert_eq!(
                server
                    .next_frame()
                    .await
                    .expect("control still flows")
                    .message,
                Message::SessionReady
            );
            let mut accepted = server_connection
                .accept_uni()
                .await
                .expect("the stream still waits for its own acceptor");
            assert_eq!(
                accepted.read_to_end(64).await.expect("read the stream"),
                b"clipboard"
            );
            assert_eq!(server.check(), Ok(()));
        })
        .await
        .expect("loopback test exceeded five seconds");
    }

    #[tokio::test]
    async fn a_link_whose_remote_address_changes_fails_its_check() {
        timeout(NETWORK_TIMEOUT, async {
            let pair = negotiated_pair().await;
            let (_reader, mut link) = LinkIo::split(pair.server, SessionProgress::default());
            assert_eq!(link.check(), Ok(()));

            let bound = link.remote;
            link.remote = SocketAddr::new(bound.ip(), bound.port().wrapping_add(1));
            assert_eq!(link.check(), Err(SessionFailure::Wire));
            assert!(
                link.connection.close_reason().is_none(),
                "only the address binding failed"
            );
        })
        .await
        .expect("loopback test exceeded five seconds");
    }

    /// Long enough for 1000 Hz motion to use up the peer's stream credit and then outlast a 60 ms
    /// write deadline, and still under `PEER_LIVENESS`.
    const STALL: Duration = Duration::from_millis(450);
    /// Inside `STALL` and after the stream credit runs out, whatever credit the stall began with.
    const BLOCKED: [u64; 6] = [350, 365, 380, 395, 410, 425];

    /// The source half of a link: one input sequence, as a source controller numbers frames, and
    /// what its peer must receive.
    struct Sender {
        link: LinkIo,
        _reader: LinkReader,
        epoch: monhop_protocol::SessionEpoch,
        sequence: u64,
        motions: u64,
        last_motion: Option<Point>,
        /// Each discrete frame in order, with the last position sent before it.
        discrete: Vec<(Message, Option<Point>)>,
    }

    impl Sender {
        fn new(session: NegotiatedSession) -> Self {
            let epoch = session.initial_epoch;
            let (reader, link) = LinkIo::split(session, SessionProgress::default());
            Self {
                link,
                _reader: reader,
                epoch,
                sequence: 0,
                motions: 0,
                last_motion: None,
                discrete: Vec::new(),
            }
        }

        fn send(&mut self, message: Message) -> Result<(), SessionFailure> {
            self.sequence += 1;
            match &message {
                Message::Motion(Motion::Absolute(point)) => {
                    self.motions += 1;
                    self.last_motion = Some(*point);
                }
                Message::SessionReady => {}
                other => self.discrete.push((other.clone(), self.last_motion)),
            }
            self.link
                .send_outbound(Frame::new(self.epoch, self.sequence, message))
        }

        /// One absolute position per millisecond for `length`, caught up after a late wake, each
        /// scheduled frame right after its millisecond's motion; the link stays up throughout.
        async fn move_for(&mut self, length: Duration, schedule: &[(u64, Message)]) {
            let started = tokio::time::Instant::now();
            let total = millis_u64(length);
            let mut sent = 0;
            while sent < total {
                let due = millis_u64(started.elapsed()).min(total);
                while sent < due {
                    let next = Point::new(self.motions as f64 + 1.0, 7.0);
                    let accepted = self.send(Message::Motion(Motion::Absolute(next)));
                    assert_eq!(accepted, Ok(()), "motion refused at {sent} ms");
                    for (_, message) in schedule.iter().filter(|(at, _)| *at == sent) {
                        let accepted = self.send(message.clone());
                        assert_eq!(accepted, Ok(()), "a frame refused at {sent} ms");
                    }
                    sent += 1;
                }
                assert_eq!(self.link.check(), Ok(()), "the link ended at {sent} ms");
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }
    }

    async fn read_until_marker(
        streams: &mut crate::session_handshake::ControlStreams,
    ) -> Vec<Frame> {
        let mut frames = Vec::new();
        loop {
            let frame = streams
                .reader
                .read_frame(&mut streams.recv)
                .await
                .expect("read a stream frame");
            if frame.message == Message::SessionReady {
                return frames;
            }
            frames.push(frame);
        }
    }

    fn key(is_down: bool) -> Message {
        Message::Key(monhop_protocol::Key {
            usage: monhop_core::HidUsage(0x04),
            is_down,
            repeat: false,
            modifiers: monhop_core::ModifierState::default(),
        })
    }

    fn button(is_down: bool) -> Message {
        Message::Button(monhop_protocol::Button {
            button: monhop_core::MouseButton::Left,
            is_down,
            click_count: 1,
        })
    }

    fn scroll() -> Message {
        Message::Scroll(monhop_protocol::Scroll {
            horizontal: 0.0,
            vertical: 1.0,
        })
    }

    /// A peer that stops taking the input stream while 1000 Hz motion is aimed at it: the link
    /// survives, and once the stream moves again every discrete frame and heartbeat arrives in
    /// order behind the latest position sent before it.
    #[tokio::test]
    async fn a_stall_under_the_limit_coalesces_motion_and_keeps_every_discrete_frame() {
        timeout(Duration::from_secs(10), async {
            let pair = negotiated_pair().await;
            let mut sender = Sender::new(pair.client);
            let mut server = pair.server;
            let schedule = [
                (BLOCKED[0], button(true)),
                (BLOCKED[1], key(true)),
                (BLOCKED[2], Message::Ping(9)),
                (BLOCKED[3], key(false)),
                (BLOCKED[4], button(false)),
                (BLOCKED[5], scroll()),
            ];
            let source = async {
                sender.move_for(Duration::from_millis(100), &[]).await;
                assert_eq!(sender.send(Message::SessionReady), Ok(()));
                sender
                    .move_for(STALL + Duration::from_millis(150), &schedule)
                    .await;
                assert_eq!(sender.send(Message::SessionReady), Ok(()));
            };
            let peer = async {
                let streams = &mut server.control_streams;
                let mut received = read_until_marker(streams).await;
                tokio::time::sleep(STALL).await;
                received.extend(read_until_marker(streams).await);
                received
            };
            let ((), received) = tokio::join!(source, peer);

            assert!(
                received
                    .windows(2)
                    .all(|two| two[0].sequence < two[1].sequence),
                "frames arrived out of order"
            );
            let mut last_motion = None;
            let mut discrete = Vec::new();
            for frame in &received {
                match &frame.message {
                    Message::Motion(Motion::Absolute(point)) => last_motion = Some(*point),
                    other => discrete.push((other.clone(), last_motion)),
                }
            }
            assert_eq!(
                discrete, sender.discrete,
                "discrete frames or their positions changed"
            );
            assert_eq!(
                last_motion, sender.last_motion,
                "motion did not resume at the latest"
            );
            let motions = received.len() - discrete.len();
            assert!(
                (motions as u64) < sender.motions,
                "motion never coalesced, so the stream never backed up: {motions} of {}",
                sender.motions
            );
            assert_eq!(sender.link.check(), Ok(()));
            assert!(server.connection.close_reason().is_none());
        })
        .await
        .expect("loopback test exceeded ten seconds");
    }

    /// A peer that never takes the stream again ends the link once the queued frame has waited
    /// `STREAM_STALL_LIMIT`, never sooner; motion meanwhile neither fails nor piles up.
    #[tokio::test]
    async fn a_stream_stalled_past_the_limit_ends_the_link() {
        use crate::session_health::STREAM_STALL_LIMIT;
        timeout(STREAM_STALL_LIMIT + Duration::from_secs(5), async {
            let pair = negotiated_pair().await;
            let mut sender = Sender::new(pair.client);
            let mut server = pair.server;
            sender.move_for(Duration::from_millis(100), &[]).await;
            assert_eq!(sender.send(Message::SessionReady), Ok(()));
            read_until_marker(&mut server.control_streams).await;
            let stalled = tokio::time::Instant::now();
            // Motion coalesces to one frame per wake, about 64 a second on Windows' timer, so only
            // frames that never merge use up the credit at once.
            for _ in 0..super::stall_tests::SCROLL_BURST {
                assert_eq!(sender.send(scroll()), Ok(()));
            }
            let mut sent = 0;
            let ended = 'moving: loop {
                let due = millis_u64(stalled.elapsed());
                while sent < due {
                    let next = Point::new(sender.motions as f64 + 1.0, 7.0);
                    if let Err(failure) = sender.send(Message::Motion(Motion::Absolute(next))) {
                        break 'moving (failure, stalled.elapsed());
                    }
                    sent += 1;
                }
                if let Err(failure) = sender.link.check() {
                    break (failure, stalled.elapsed());
                }
                assert!(
                    stalled.elapsed() < STREAM_STALL_LIMIT + Duration::from_millis(1_500),
                    "the stalled stream never ended the link"
                );
                tokio::time::sleep(Duration::from_millis(1)).await;
            };
            assert_eq!(ended.0, SessionFailure::Wire);
            assert!(
                ended.1 >= STREAM_STALL_LIMIT,
                "the link ended {:?} into a stall the limit allows",
                ended.1
            );

            sender.link.close_after(&Err(ended.0), false, false);
            drop(sender);
            let closed = timeout(QUIET, server.connection.closed()).await;
            assert_eq!(classify_close(closed.ok()), LinkClose::PeerFailed);
        })
        .await
        .expect("the stalled-link test overran");
    }

    /// Discrete frames are never coalesced, so a peer that stops taking them fills the queue: the
    /// link refuses the next one instead of growing, and keeps refusing until it is closed.
    #[tokio::test]
    async fn an_overflowing_stream_queue_ends_the_link_cleanly() {
        timeout(NETWORK_TIMEOUT, async {
            let pair = negotiated_pair().await;
            let mut sender = Sender::new(pair.client);
            let mut server = pair.server;
            assert_eq!(sender.send(Message::SessionReady), Ok(()));
            read_until_marker(&mut server.control_streams).await;
            let mut accepted = 0;
            let refused = 'filling: loop {
                for _ in 0..4 {
                    match sender.send(scroll()) {
                        Ok(()) => accepted += 1,
                        Err(failure) => break 'filling failure,
                    }
                }
                assert_eq!(
                    sender.link.check(),
                    Ok(()),
                    "the link ended after {accepted}"
                );
                tokio::time::sleep(Duration::from_millis(1)).await;
            };
            assert_eq!(refused, SessionFailure::QueueFull);
            assert!(
                accepted >= SESSION_QUEUE_CAPACITY,
                "refused after {accepted}"
            );
            assert_eq!(sender.send(key(true)), Err(SessionFailure::QueueFull));
            assert_eq!(sender.link.check(), Err(SessionFailure::QueueFull));

            sender.link.close_after(&Err(refused), false, false);
            drop(sender);
            let closed = timeout(QUIET, server.connection.closed()).await;
            assert_eq!(classify_close(closed.ok()), LinkClose::PeerFailed);
        })
        .await
        .expect("loopback test exceeded five seconds");
    }
}

#[cfg(test)]
mod stall_tests;
