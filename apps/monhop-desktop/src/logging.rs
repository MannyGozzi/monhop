//! A bounded event log on disk, for reading back why sharing stopped. Events only: lifecycle,
//! failures, counts and timings. Never key identities, typed text, or pointer positions.
//!
//! One writer thread owns the disk. A thread that logs only queues its line, so a stalled write
//! can never hold up input or a session, whose suppression lease lapses within 120 ms.

use std::{
    fs::{File, OpenOptions},
    io::Write,
    panic::Location,
    path::{Path, PathBuf},
    sync::{
        Mutex, Once, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread::{self, ThreadId},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Three files of this size keep about a day of a reconnect loop and never more than 6 MiB.
const ROTATE_AT: u64 = 2 * 1024 * 1024;
const KEPT_FILES: usize = 3;
const FILE_NAME: &str = "monhop.log";
/// Lines waiting for the writer. Past this a stalled disk costs lines, never a caller's time.
const QUEUED_LINES: usize = 4096;
/// A main-thread panic or an exit waits at most this long for queued lines to reach the disk.
const DRAIN_WAIT: Duration = Duration::from_secs(1);
const QUEUE_RETRY: Duration = Duration::from_millis(1);
/// Workspace crates compile with paths relative to the workspace root; libraries and std do not.
const OWN_SOURCE_ROOTS: [&str; 2] = ["crates", "apps"];

static LOGGER: OnceLock<FileLogger> = OnceLock::new();

enum Entry {
    /// A line, and how many lines a full queue turned away before it was admitted.
    Line { dropped: u64, line: String },
    /// Answered once every entry queued before it is written.
    Drained(SyncSender<()>),
}

struct FileLogger {
    path: PathBuf,
    sink: Mutex<Option<(File, u64)>>,
    queue: OnceLock<SyncSender<Entry>>,
    writer: OnceLock<ThreadId>,
    /// Lines a full queue turned away. Held only across a `try_send`, so the count rides in
    /// exactly the next admitted entry and no caller ever waits on the disk.
    dropped: Mutex<u64>,
    /// Set once `init` succeeded, so `path` never waits behind a disk write.
    active: AtomicBool,
}

/// Opens `<dir>/monhop.log` (creating `dir`) and installs it as the process logger and panic log.
/// Without a writer thread there is no file log: writing in place would stall the caller.
pub fn init(dir: &Path) -> Result<PathBuf, String> {
    static INIT: Mutex<()> = Mutex::new(());
    let _one_at_a_time = lock(&INIT);
    let path = dir.join(FILE_NAME);
    let logger = LOGGER.get_or_init(|| FileLogger::new(path.clone()));
    // Rotation renames the first folder's file, so the log never moves to another one.
    if logger.path != path {
        return Err("log: already writing to another folder".to_owned());
    }
    if logger.active.load(Ordering::Acquire) {
        return Ok(path);
    }
    std::fs::create_dir_all(dir).map_err(|error| format!("log folder: {error}"))?;
    let (file, size) = open(&path)?;
    logger.start_writer(QUEUED_LINES)?;
    *lock(&logger.sink) = Some((file, size));
    logger.active.store(true, Ordering::Release);
    let _ = log::set_logger(logger);
    log::set_max_level(log::LevelFilter::Debug);
    install_panic_hook();
    Ok(path)
}

/// A panic that unwinds into a destructor aborts the process and a GUI app's stderr is unseen,
/// so each panic's location and message reach the log before the default hook runs.
fn install_panic_hook() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if let Some(logger) = LOGGER.get() {
                logger.append_panic(&panic_line(
                    SystemTime::now(),
                    info.location(),
                    info.payload_as_str(),
                ));
            }
            previous(info);
        }));
    });
}

/// Our own panic messages can format runtime values that may hold input, and their location
/// already names the source line, so only library and std messages are written.
fn panic_line(now: SystemTime, location: Option<&Location<'_>>, message: Option<&str>) -> String {
    let message = match location {
        Some(location) if !is_own_source(location.file()) => message.unwrap_or("non-text payload"),
        _ => "message withheld",
    };
    format!(
        "{} ERROR monhop_desktop::panic panicked at {}: {message}\n",
        timestamp(now),
        location.map_or_else(|| "unknown".to_owned(), ToString::to_string),
    )
}

fn is_own_source(file: &str) -> bool {
    OWN_SOURCE_ROOTS.iter().any(|root| {
        file.strip_prefix(root)
            .is_some_and(|rest| rest.starts_with(['/', '\\']))
    })
}

/// The log file's location once `init` succeeded.
pub fn path() -> Option<PathBuf> {
    LOGGER
        .get()
        .filter(|logger| logger.active.load(Ordering::Acquire))
        .map(|logger| logger.path.clone())
}

fn open(path: &Path) -> Result<(File, u64), String> {
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("log file: {error}"))?;
    let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    Ok((file, size))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl FileLogger {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            sink: Mutex::new(None),
            queue: OnceLock::new(),
            writer: OnceLock::new(),
            dropped: Mutex::new(0),
            active: AtomicBool::new(false),
        }
    }

    fn start_writer(&'static self, capacity: usize) -> Result<(), String> {
        if self.queue.get().is_some() {
            return Ok(());
        }
        let (queue, entries) = mpsc::sync_channel(capacity);
        thread::Builder::new()
            .name("monhop-log".into())
            .spawn(move || self.write_queued(entries))
            .map_err(|error| format!("log writer: {error}"))?;
        // A concurrent start that lost the race drops its queue, which ends its writer.
        let _ = self.queue.set(queue);
        Ok(())
    }

    fn write_queued(&self, entries: Receiver<Entry>) {
        let _ = self.writer.set(thread::current().id());
        for entry in entries {
            match entry {
                Entry::Line { dropped, line } => {
                    let mut sink = lock(&self.sink);
                    if dropped > 0 {
                        self.append(&mut sink, &dropped_line(SystemTime::now(), dropped));
                    }
                    self.append(&mut sink, &line);
                }
                Entry::Drained(done) => {
                    let _ = done.try_send(());
                }
            }
        }
    }

    /// Never waits and never touches the disk: a full queue turns the line away, and the next
    /// admitted line carries how many were lost.
    fn submit(&self, line: String) {
        if let Some(queue) = self.queue.get() {
            self.admit(queue, line, true);
        }
    }

    /// Queues `line` with the count of lines turned away before it; a refused line is counted
    /// only when `count_refused`.
    fn admit(&self, queue: &SyncSender<Entry>, line: String, count_refused: bool) -> bool {
        let mut dropped = lock(&self.dropped);
        let admitted = queue
            .try_send(Entry::Line {
                dropped: *dropped,
                line,
            })
            .is_ok();
        if admitted {
            *dropped = 0;
        } else if count_refused {
            *dropped += 1;
        }
        admitted
    }

    /// Waits until every line queued before this call is written, at most `wait`. A count of
    /// turned-away lines no later line carried is written first.
    fn drain(&self, wait: Duration) -> bool {
        let Some(queue) = self.queue.get() else {
            return true;
        };
        if self.on_writer() {
            return false;
        }
        let deadline = Instant::now() + wait;
        while *lock(&self.dropped) > 0 && !self.admit(queue, String::new(), false) {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(QUEUE_RETRY);
        }
        let (done, answered) = mpsc::sync_channel(1);
        send_before(queue, Entry::Drained(done), deadline)
            && answered
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .is_ok()
    }

    fn on_writer(&self) -> bool {
        self.writer.get() == Some(&thread::current().id())
    }

    fn append(&self, sink: &mut Option<(File, u64)>, line: &str) {
        let Some((file, size)) = sink.as_mut() else {
            return;
        };
        if file.write_all(line.as_bytes()).is_err() {
            return;
        }
        *size += line.len() as u64;
        if *size >= ROTATE_AT {
            rotate(&self.path);
            if let Ok(reopened) = open(&self.path) {
                *sink = Some(reopened);
            }
        }
    }

    /// Queues only, so a panic on an input thread never waits. A panic on the main thread ends
    /// the process, so it alone waits for its line to reach the disk, at most `DRAIN_WAIT`.
    fn append_panic(&self, line: &str) {
        let Some(queue) = self.queue.get() else {
            return;
        };
        if thread::current().name() != Some("main") {
            return self.submit(line.to_owned());
        }
        let deadline = Instant::now() + DRAIN_WAIT;
        while !self.admit(queue, line.to_owned(), false) {
            if Instant::now() >= deadline {
                self.admit(queue, line.to_owned(), true);
                return;
            }
            thread::sleep(QUEUE_RETRY);
        }
        self.drain(deadline.saturating_duration_since(Instant::now()));
    }
}

impl log::Log for FileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        // Our crates log at Debug; libraries only when something is wrong.
        if metadata.target().starts_with("monhop") {
            metadata.level() <= log::Level::Debug
        } else {
            metadata.level() <= log::Level::Warn
        }
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let line = format!(
            "{} {:<5} {} {}\n",
            timestamp(SystemTime::now()),
            record.level(),
            record.target(),
            record.args()
        );
        self.submit(line);
    }

    /// Bounded: an exit never waits on a stalled disk for longer than `DRAIN_WAIT`.
    fn flush(&self) {
        self.drain(DRAIN_WAIT);
    }
}

/// Queues `entry`, waiting for room until `deadline`.
fn send_before(queue: &SyncSender<Entry>, mut entry: Entry, deadline: Instant) -> bool {
    loop {
        match queue.try_send(entry) {
            Ok(()) => return true,
            Err(TrySendError::Full(back)) if Instant::now() < deadline => {
                entry = back;
                thread::sleep(QUEUE_RETRY);
            }
            Err(_) => return false,
        }
    }
}

fn dropped_line(now: SystemTime, dropped: u64) -> String {
    format!(
        "{} WARN  monhop_desktop::logging {dropped} earlier log lines were dropped: the disk did not keep up\n",
        timestamp(now)
    )
}

/// monhop.log -> monhop.1.log -> monhop.2.log; the oldest is deleted.
fn rotate(path: &Path) {
    let numbered = |n: usize| path.with_file_name(format!("monhop.{n}.log"));
    let _ = std::fs::remove_file(numbered(KEPT_FILES - 1));
    for n in (1..KEPT_FILES - 1).rev() {
        let _ = std::fs::rename(numbered(n), numbered(n + 1));
    }
    let _ = std::fs::rename(path, numbered(1));
}

/// UTC, millisecond precision, without a date crate.
fn timestamp(now: SystemTime) -> String {
    let since = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    let (year, month, day) = civil_from_days((secs / 86_400) as i64);
    let rest = secs % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60,
        since.subsec_millis()
    )
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn timestamps_are_utc_with_milliseconds() {
        let at = UNIX_EPOCH + Duration::from_millis(1_789_300_000_123);
        assert_eq!(timestamp(at), "2026-09-13T11:46:40.123Z");
        assert_eq!(timestamp(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        assert_eq!(civil_from_days(19_782), (2024, 2, 29));
    }

    #[test]
    fn rotation_keeps_three_bounded_files() {
        let dir = std::env::temp_dir().join(format!("monhop-log-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        for n in 1..=4 {
            std::fs::write(&path, format!("gen {n}")).unwrap();
            rotate(&path);
        }
        assert!(!path.exists());
        assert_eq!(
            std::fs::read_to_string(dir.join("monhop.1.log")).unwrap(),
            "gen 4"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("monhop.2.log")).unwrap(),
            "gen 3"
        );
        assert!(!dir.join("monhop.3.log").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn library_noise_stays_out_and_own_events_get_in() {
        let logger = FileLogger::new(PathBuf::new());
        let own = log::Metadata::builder()
            .level(log::Level::Debug)
            .target("monhop_transport::session_link")
            .build();
        let quiet = log::Metadata::builder()
            .level(log::Level::Info)
            .target("tauri")
            .build();
        let loud = log::Metadata::builder()
            .level(log::Level::Warn)
            .target("tauri")
            .build();
        assert!(log::Log::enabled(&logger, &own));
        assert!(!log::Log::enabled(&logger, &quiet));
        assert!(log::Log::enabled(&logger, &loud));
    }

    #[test]
    fn own_panics_keep_their_location_and_withhold_their_message() {
        let at = UNIX_EPOCH + Duration::from_millis(1_789_300_000_123);
        let location = Location::caller();
        assert!(location.file().starts_with("apps"));
        assert_eq!(
            panic_line(at, Some(location), Some("key 0x04 held")),
            format!(
                "2026-09-13T11:46:40.123Z ERROR monhop_desktop::panic panicked at {location}: message withheld\n"
            )
        );
        assert_eq!(
            panic_line(at, None, Some("key 0x04 held")),
            "2026-09-13T11:46:40.123Z ERROR monhop_desktop::panic panicked at unknown: message withheld\n"
        );
    }

    #[test]
    fn a_panic_on_any_thread_reaches_the_log_through_the_installed_hook() {
        let dir =
            std::env::temp_dir().join(format!("monhop-panic-hook-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = init(&dir).unwrap();
        assert!(std::thread::spawn(|| panic!("from a test")).join().is_err());
        assert!(LOGGER.get().unwrap().drain(Duration::from_secs(5)));
        let logged = std::fs::read_to_string(&path).unwrap();
        // The logger is process-wide, so close its file before removing the folder (Windows).
        *lock(&LOGGER.get().unwrap().sink) = None;
        std::fs::remove_dir_all(&dir).unwrap();
        let expected = format!("ERROR monhop_desktop::panic panicked at {}:", file!());
        assert!(logged.contains(&expected), "{logged}");
        assert!(logged.contains(": message withheld\n"), "{logged}");
    }

    #[test]
    fn only_workspace_paths_count_as_own_source() {
        assert!(is_own_source("crates/monhop-transport/src/session.rs"));
        assert!(is_own_source("apps\\monhop-desktop\\src\\main.rs"));
        assert!(!is_own_source(
            "/Users/runner/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/quinn-0.11.11/src/mutex.rs"
        ));
        assert!(!is_own_source(
            "/rustc/48a229cea/library/core/src/option.rs"
        ));
        assert!(!is_own_source("vendor/tao/src/lib.rs"));
        assert!(!is_own_source("cratesio/src/lib.rs"));
    }

    /// A logger with its own writer and file, leaked as the writer thread needs.
    fn queued_logger(name: &str, capacity: usize) -> (&'static FileLogger, PathBuf) {
        let dir = std::env::temp_dir().join(format!("monhop-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        let logger: &'static FileLogger = Box::leak(Box::new(FileLogger::new(path.clone())));
        *lock(&logger.sink) = Some(open(&path).unwrap());
        logger.start_writer(capacity).unwrap();
        (logger, path)
    }

    /// Holds the sink as a write stuck on the disk would, until the returned thread ends.
    fn stall_disk(logger: &'static FileLogger, stall: Duration) -> std::thread::JoinHandle<()> {
        let (stalled, stall_started) = std::sync::mpsc::channel();
        let disk = std::thread::spawn(move || {
            let _write_in_progress = lock(&logger.sink);
            stalled.send(()).unwrap();
            std::thread::sleep(stall);
        });
        stall_started.recv().unwrap();
        disk
    }

    #[test]
    fn a_panic_off_the_main_thread_never_waits_on_a_stalled_disk() {
        const STALL: Duration = Duration::from_secs(2);
        let (logger, path) = queued_logger("panic-stall-test", 8);
        let disk = stall_disk(logger, STALL);
        let started = Instant::now();
        logger.append_panic("panicked\n");
        let took = started.elapsed();
        disk.join().unwrap();
        assert!(logger.drain(Duration::from_secs(5)));
        let written = close(logger, &path);
        assert!(took < STALL / 4, "the panic waited {took:?} on the disk");
        assert_eq!(written, "panicked\n");
    }

    fn log_line(logger: &FileLogger, n: usize) {
        log::Log::log(
            logger,
            &log::Record::builder()
                .level(log::Level::Info)
                .target("monhop_desktop::test")
                .args(format_args!("line {n}"))
                .build(),
        );
    }

    fn close(logger: &FileLogger, path: &Path) -> String {
        let written = std::fs::read_to_string(path).unwrap();
        // Close the file before removing its folder (Windows).
        *lock(&logger.sink) = None;
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
        written
    }

    fn numbered_lines(written: &str) -> Vec<usize> {
        written
            .lines()
            .filter_map(|line| line.rsplit_once("line ")?.1.parse().ok())
            .collect()
    }

    #[test]
    fn a_stalled_disk_never_holds_up_a_thread_that_logs() {
        const STALL: Duration = Duration::from_secs(2);
        const LINES: usize = 20;
        let (logger, path) = queued_logger("log-stall-test", 8);
        let disk = stall_disk(logger, STALL);
        let started = Instant::now();
        for n in 0..LINES {
            log_line(logger, n);
        }
        let took = started.elapsed();
        disk.join().unwrap();
        assert!(logger.drain(Duration::from_secs(5)));
        log_line(logger, LINES);
        assert!(logger.drain(Duration::from_secs(5)));
        let written = close(logger, &path);
        assert!(
            took < STALL / 4,
            "logging waited {took:?} on the stalled disk"
        );
        let kept = numbered_lines(&written);
        // How many lines the writer frees before it blocks varies, so notes may split the count.
        let dropped: usize = written
            .lines()
            .filter_map(|line| {
                let head = line.split_once(" earlier log lines were dropped")?.0;
                head.rsplit(' ').next()?.parse::<usize>().ok()
            })
            .sum();
        assert!(dropped > 0, "{written}");
        assert_eq!(kept.len() - 1 + dropped, LINES, "{written}");
        assert!(kept.windows(2).all(|pair| pair[0] < pair[1]), "{written}");
        assert_eq!(kept.last(), Some(&LINES));
    }

    #[test]
    fn a_drain_waits_for_every_line_queued_before_it() {
        let (logger, path) = queued_logger("log-drain-test", QUEUED_LINES);
        for n in 0..500 {
            log_line(logger, n);
        }
        assert!(logger.drain(Duration::from_secs(5)));
        let written = close(logger, &path);
        assert_eq!(numbered_lines(&written), (0..500).collect::<Vec<_>>());
    }
}
