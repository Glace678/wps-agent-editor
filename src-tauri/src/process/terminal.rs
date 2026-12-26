use crate::{
    error::{codes, AppError, AppResult},
    process::{
        reaper::{self, MAX_SESSION_AGE, OUTPUT_LIMIT_BYTES},
        OutputUtf8,
    },
};
use parking_lot::Mutex;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, SyncSender},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, WebviewWindow};

const MAX_SESSIONS_GLOBAL: usize = 16;
const MAX_SESSIONS_PER_WINDOW: usize = 4;
const MIN_COLS: u16 = 10;
const MAX_COLS: u16 = 1000;
const MAX_WRITE_BYTES: usize = 256 * 1024;
/// Writes waiting behind a stuck writer before `write` fails fast with
/// `pty-write-busy` (backpressure; wps_02 D-6).
const MAX_PENDING_WRITES: usize = 4;
/// Total time a write may take before the caller gets `pty-write-timeout`
/// (wps_02 D-5).
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const REAPER_INTERVAL: Duration = Duration::from_secs(60);
/// Output coalescing window/buffer used across platforms (wps_02 D-6).
const COALESCE_WINDOW: Duration = Duration::from_millis(8);
const MAX_COALESCE_BYTES: usize = 64 * 1024;
#[cfg(not(unix))]
const RAW_READ_QUEUE_CAPACITY: usize = 16;
const OUTPUT_LIMIT_NOTICE: &str =
    "\r\n[terminal output limit reached; further output is discarded, session stays active]\r\n";

type PtyChild = Box<dyn Child + Send + Sync>;

/// One queued terminal write with a private reply channel.
struct WriteRequest {
    bytes: Vec<u8>,
    reply: mpsc::Sender<std::io::Result<()>>,
}

struct TerminalSession {
    id: String,
    window_label: String,
    cwd: PathBuf,
    master: Mutex<Box<dyn MasterPty + Send>>,
    /// Bounded channel into the per-session writer thread; never a lock held
    /// across a blocking PTY write.
    write_requests: SyncSender<WriteRequest>,
    child: Mutex<PtyChild>,
    pid: Option<u32>,
    /// File recording this session's process-group leader, so the group can be
    /// killed at next startup if our process died without reaping it (wps_02 D-3).
    orphan_marker: Option<PathBuf>,
    output_bytes: AtomicUsize,
    stopping: AtomicBool,
    started: Instant,
    events: Channel<TerminalEvent>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct TerminalStartResult {
    pub started: bool,
    pub cwd: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalEvent {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<i32>,
    session_id: String,
    window_label: String,
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<TerminalSession>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<TerminalSession>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key(window_label: &str, session_id: &str) -> String {
    format!("{window_label}\u{1f}{session_id}")
}

// --- Orphan-session markers (Unix; wps_02 D-3) -----------------------------
// portable_pty cannot install PR_SET_PDEATHSIG for us, so a session whose
// parent process crashes would otherwise keep running under init. Each live
// session records its group leader on disk; the file is removed on every
// explicit teardown. Markers left behind are reaped at the next startup.

fn orphan_dir(window: &WebviewWindow) -> Option<PathBuf> {
    use tauri::Manager;
    let dir = window
        .app_handle()
        .path()
        .app_data_dir()
        .ok()?
        .join("terminal-pids");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn orphan_marker_filename(label: &str, id: &str, pid: Option<u32>, nonce: &str) -> String {
    let pid_tag = pid.unwrap_or(0);
    format!("{label}__{id}__{pid_tag}__{nonce}.json")
}

fn orphan_marker_path(
    window: &WebviewWindow,
    label: &str,
    id: &str,
    pid: Option<u32>,
) -> Option<PathBuf> {
    // label/id are restricted to filename-safe characters at validation time.
    // Include pid + unique nonce so a dying reader thread from an earlier
    // incarnation with the same session id cannot unlink the new session's marker.
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    Some(orphan_dir(window)?.join(orphan_marker_filename(label, id, pid, &nonce)))
}

#[cfg(unix)]
fn marker_group(value: &serde_json::Value) -> Option<i32> {
    let group = value.get("pgid")?.as_i64()?;
    if !(2..=i64::from(i32::MAX)).contains(&group) {
        return None;
    }
    Some(group as i32)
}

// Match the recorded process incarnation, not just a potentially recycled PID.
// Keep the numeric id out of any shell and use the system ps on both Unix targets.
#[cfg(unix)]
fn group_start_stamp(group: i32) -> Option<String> {
    if group <= 1 || unsafe { libc::getpgid(group) } != group {
        return None;
    }
    let output = std::process::Command::new("/bin/ps")
        .args(["-p", &group.to_string(), "-o", "lstart="])
        .env("LC_ALL", "C")
        .output();
    let output = match output {
        Ok(output) if output.status.success() => output,
        _ => return None,
    };
    let stamp = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (!stamp.is_empty()).then_some(stamp)
}

#[cfg(unix)]
fn record_orphan_marker(marker: &std::path::Path, group_leader: i32) {
    if let Some(started) = group_start_stamp(group_leader) {
        let payload = serde_json::json!({ "pgid": group_leader, "started": started });
        if let Err(error) = std::fs::write(marker, payload.to_string()) {
            log::debug!("Could not persist terminal process marker: {error}");
        }
    }
}

#[cfg(unix)]
fn reap_recorded_group(path: &std::path::Path) {
    let Ok(content) = std::fs::read(path) else {
        return;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&content) else {
        return;
    };
    let Some(group) = marker_group(&value) else {
        return;
    };
    let Some(expected) = value.get("started").and_then(|stamp| stamp.as_str()) else {
        return;
    };
    if group_start_stamp(group).as_deref() == Some(expected) {
        // Only a positive, validated group leader can reach the group signal.
        unsafe { libc::kill(-group, libc::SIGKILL) };
    }
}

fn clear_orphan_marker(session: &TerminalSession) {
    if let Some(marker) = &session.orphan_marker {
        let _ = std::fs::remove_file(marker);
    }
}

/// Kill process groups left by a crashed previous instance and clear their
/// markers. Called once during startup setup. Best effort only.
pub fn reap_orphan_sessions(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Ok(data_dir) = app.path().app_data_dir() else {
        return;
    };
    let dir = data_dir.join("terminal-pids");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        #[cfg(unix)]
        reap_recorded_group(&path);
        if let Err(error) = std::fs::remove_file(&path) {
            log::debug!("Could not remove stale terminal marker: {error}");
        }
    }
}

fn shell_command() -> PathBuf {
    if cfg!(windows) {
        std::env::var_os("COMSPEC")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("cmd.exe"))
    } else {
        std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| PathBuf::from("/bin/sh"))
    }
}

pub fn start(
    window: WebviewWindow,
    events: Channel<TerminalEvent>,
    requested_id: String,
    cwd: PathBuf,
    cols: u16,
    rows: u16,
) -> AppResult<TerminalStartResult> {
    let id = normalize_session_id(&requested_id)?;
    let label = window.label().to_owned();
    let session_key = key(&label, &id);

    let metadata = std::fs::metadata(&cwd)?;
    if !metadata.is_dir() {
        return Err(AppError::invalid(
            "Terminal working directory is not a directory",
        ));
    }
    // Host grants resolve to Windows verbatim (`\\?\`) paths; cmd.exe rejects
    // verbatim working directories and falls back to C:\Windows.
    let cwd = dunce::simplified(&cwd).to_path_buf();

    // Open the PTY and spawn the shell before touching the registry. If a
    // concurrent start for the same key wins the race below, the freshly
    // spawned child is rolled back here (review report P8: the previous
    // check-then-act allowed two spawns and an orphaned session).
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: rows.clamp(2, 500),
            cols: cols.clamp(MIN_COLS, MAX_COLS),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| AppError::new(codes::PTY_ERROR, error.to_string()))?;
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| AppError::new(codes::PTY_ERROR, error.to_string()))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| AppError::new(codes::PTY_ERROR, error.to_string()))?;
    // Dedicated writer thread owns the blocking PTY writer. Callers queue
    // bounded requests and time out instead of holding an IPC thread inside a
    // blocking write forever (wps_02 D-5/D-6). Started before the child is
    // spawned so a thread-creation failure needs no child cleanup.
    let (write_sender, write_receiver) = mpsc::sync_channel::<WriteRequest>(MAX_PENDING_WRITES);
    let writer_started = std::thread::Builder::new()
        .name("pty-writer".to_owned())
        .spawn(move || {
            let mut writer = writer;
            while let Ok(request) = write_receiver.recv() {
                let outcome = writer
                    .write_all(&request.bytes)
                    .and_then(|_| writer.flush());
                let _ = request.reply.send(outcome);
            }
        });
    if let Err(error) = writer_started {
        return Err(AppError::internal(format!(
            "Failed to start terminal writer thread: {error}"
        )));
    }
    let mut command = CommandBuilder::new(shell_command());
    command.cwd(&cwd);
    command.env("TERM", "xterm-256color");
    if cfg!(windows) {
        command.env("PROMPT", "$P$G");
    }
    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| AppError::new(codes::PTY_ERROR, error.to_string()))?;
    let pid = child.process_id();
    // portable_pty exposes the group-leader pid on MasterPty on Unix (the method is
    // absent from the trait on Windows, where job-object binding is used).
    #[cfg(unix)]
    let group_leader = pair.master.process_group_leader();
    drop(pair.slave);

    // Capture the raw master fd for the reader thread's poll() before the
    // master is moved into the session (Unix).
    #[cfg(unix)]
    let reader_fd = pair.master.as_raw_fd().unwrap_or_default();
    let orphan_marker = orphan_marker_path(&window, &label, &id, pid);
    let session = Arc::new(TerminalSession {
        id,
        window_label: label.clone(),
        cwd,
        master: Mutex::new(pair.master),
        write_requests: write_sender,
        child: Mutex::new(child),
        pid,
        orphan_marker,
        output_bytes: AtomicUsize::new(0),
        stopping: AtomicBool::new(false),
        started: Instant::now(),
        events,
    });

    // One critical section: duplicate check, quota check and the insert all
    // happen under the same lock. The loser of a same-key race never reaches
    // the registry, so it cannot occupy the 16-session quota until the 8 h
    // reaper comes along.
    let inserted = {
        let mut active = sessions().lock();
        if active.contains_key(&session_key) {
            Err(AppError::new(
                codes::SESSION_ALREADY_ACTIVE,
                "A terminal session with this id is already active",
            ))
        } else if active.len() >= MAX_SESSIONS_GLOBAL
            || active
                .values()
                .filter(|existing| existing.window_label == label)
                .count()
                >= MAX_SESSIONS_PER_WINDOW
        {
            Err(AppError::new(
                codes::SESSION_LIMIT,
                "Too many terminal sessions are active",
            ))
        } else {
            active.insert(session_key, session.clone());
            Ok(())
        }
    };
    if let Err(error) = inserted {
        // Roll back the spawned child; the reader thread was never started and
        // nothing was registered, so no quota is leaked.
        stop_session(&session);
        return Err(error);
    }
    // Parent-death binding (wps_02 D-3). Windows: assign into the kill-on-close
    // job. Unix: record the group leader so a crashed instance is reaped next startup.
    #[cfg(windows)]
    if let Some(pid) = session.pid {
        reaper::bind_pid(pid);
    }
    #[cfg(unix)]
    if let (Some(marker), Some(group)) = (&session.orphan_marker, group_leader) {
        record_orphan_marker(marker, group);
    }
    #[cfg(unix)]
    let spawn_result = spawn_reader(session.clone(), reader, reader_fd);
    #[cfg(not(unix))]
    let spawn_result = spawn_reader(session.clone(), reader);
    if let Err(error) = spawn_result {
        // Thread creation failed (rlimit/thread exhaustion): roll the registered
        // session back so the quota slot is not held until the 8 h reaper and no
        // output-less zombie session remains (wps_02 D-10).
        remove_session_if_same(&session);
        stop_session(&session);
        log::error!(
            "Failed to start PTY reader thread for session {}: {error}",
            session.id
        );
        return Err(AppError::internal(format!(
            "Failed to start terminal reader: {error}"
        )));
    }
    ensure_reaper();
    Ok(start_result(&session))
}

pub fn write(window: &WebviewWindow, session_id: &str, data: String) -> AppResult<()> {
    if data.contains('\0') || data.len() > MAX_WRITE_BYTES {
        return Err(AppError::invalid("Terminal input is invalid or too large"));
    }
    let session = get(window.label(), session_id)?;
    if session.stopping.load(Ordering::SeqCst) {
        return Err(AppError::new(
            codes::SESSION_ENDED,
            "The terminal session has ended",
        ));
    }
    send_write_request(&session.write_requests, data.into_bytes(), WRITE_TIMEOUT)
    // The stuck-write window: a timed-out request may still complete when the
    // child resumes; later requests queue behind it until the queue reports
    // busy. Stopping the session kills the child and unblocks the writer.
}

fn send_write_request(
    write_requests: &SyncSender<WriteRequest>,
    bytes: Vec<u8>,
    timeout: Duration,
) -> AppResult<()> {
    let (reply, outcome) = mpsc::channel();
    // Bounded enqueue: when a previous write is stuck and the queue is full,
    // fail fast with `pty-write-busy` instead of piling up pending writes.
    write_requests
        .try_send(WriteRequest { bytes, reply })
        .map_err(|_| {
            AppError::new(
                codes::PTY_WRITE_BUSY,
                "The terminal is not accepting input right now",
            )
        })?;
    match outcome.recv_timeout(timeout) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(error.into()),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(AppError::new(
            codes::PTY_WRITE_TIMEOUT,
            "The terminal did not accept the input in time",
        )),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(AppError::internal(
            "The terminal writer thread stopped unexpectedly",
        )),
    }
}

pub fn resize(window: &WebviewWindow, session_id: &str, cols: u16, rows: u16) -> AppResult<()> {
    let session = get(window.label(), session_id)?;
    let result = session
        .master
        .lock()
        .resize(PtySize {
            rows: rows.clamp(2, 500),
            cols: cols.clamp(MIN_COLS, MAX_COLS),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| AppError::new(codes::PTY_ERROR, error.to_string()));
    result
}

pub fn kill(window_label: &str, session_id: &str) -> AppResult<bool> {
    let Some(session) = sessions().lock().remove(&key(window_label, session_id)) else {
        return Ok(false);
    };
    stop_session(&session);
    Ok(true)
}

pub fn kill_window(window_label: &str) -> usize {
    let removed = {
        let mut active = sessions().lock();
        let keys = active
            .iter()
            .filter_map(|(key, session)| {
                (session.window_label == window_label).then_some(key.clone())
            })
            .collect::<Vec<_>>();
        keys.into_iter()
            .filter_map(|key| active.remove(&key))
            .collect::<Vec<_>>()
    };
    for session in &removed {
        stop_session(session);
    }
    removed.len()
}

fn get(window_label: &str, session_id: &str) -> AppResult<Arc<TerminalSession>> {
    sessions()
        .lock()
        .get(&key(window_label, session_id))
        .cloned()
        .ok_or_else(|| AppError::not_found("Terminal session was not found"))
}

fn normalize_session_id(requested: &str) -> AppResult<String> {
    let id = requested.trim();
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|value| value.is_ascii_alphanumeric() || matches!(value, '-' | '_'))
    {
        return Err(AppError::invalid("Invalid terminal session id"));
    }
    Ok(id.to_owned())
}

fn start_result(session: &TerminalSession) -> TerminalStartResult {
    TerminalStartResult {
        started: true,
        cwd: session.cwd.to_string_lossy().into_owned(),
        session_id: session.id.clone(),
    }
}

struct OutputCoalescer<'a> {
    output_bytes: &'a AtomicUsize,
    decoder: OutputUtf8,
    batch: String,
    deadline: Option<Instant>,
    over_limit: bool,
    // The 4 MiB notice fires once; over-limit bytes are drained and
    // discarded while the session itself stays alive (wps_10 B2).
    limit_notice_sent: bool,
    channel_closed: bool,
}

impl<'a> OutputCoalescer<'a> {
    fn new(output_bytes: &'a AtomicUsize) -> Self {
        Self {
            output_bytes,
            decoder: OutputUtf8::default(),
            batch: String::new(),
            deadline: None,
            over_limit: false,
            limit_notice_sent: false,
            channel_closed: false,
        }
    }

    fn push(&mut self, bytes: &[u8], now: Instant) {
        if bytes.is_empty() {
            return;
        }
        let previous = self.output_bytes.fetch_add(bytes.len(), Ordering::Relaxed);
        let keep = if previous >= OUTPUT_LIMIT_BYTES {
            0
        } else {
            bytes.len().min(OUTPUT_LIMIT_BYTES - previous)
        };
        self.decoder.append(&bytes[..keep], &mut self.batch);
        if keep < bytes.len() {
            self.over_limit = true;
        }
        if self.deadline.is_none() {
            self.deadline = Some(now + COALESCE_WINDOW);
        }
    }

    fn can_coalesce_more(&self) -> bool {
        !self.over_limit && self.batch.len() < MAX_COALESCE_BYTES
    }

    fn remaining_window(&self, now: Instant) -> Option<Duration> {
        self.deadline
            .map(|deadline| deadline.saturating_duration_since(now))
    }

    fn flush(&mut self, emit: &mut impl FnMut(&str) -> bool) -> bool {
        if self.channel_closed {
            return false;
        }
        if self.over_limit && !self.limit_notice_sent {
            self.decoder.finish(&mut self.batch);
        }
        if !self.batch.is_empty() {
            let sent = emit(&self.batch);
            self.batch.clear();
            if !sent {
                self.channel_closed = true;
                self.deadline = None;
                return false;
            }
        }
        if self.over_limit && !self.limit_notice_sent {
            let sent = emit(OUTPUT_LIMIT_NOTICE);
            self.limit_notice_sent = true;
            if !sent {
                self.channel_closed = true;
                self.deadline = None;
                return false;
            }
        }
        self.deadline = None;
        true
    }

    fn finish(&mut self, emit: &mut impl FnMut(&str) -> bool) -> bool {
        if self.channel_closed {
            return false;
        }
        self.decoder.finish(&mut self.batch);
        if !self.batch.is_empty() {
            let sent = emit(&self.batch);
            self.batch.clear();
            if !sent {
                self.channel_closed = true;
                self.deadline = None;
                return false;
            }
        }
        if self.over_limit && !self.limit_notice_sent {
            let sent = emit(OUTPUT_LIMIT_NOTICE);
            self.limit_notice_sent = true;
            if !sent {
                self.channel_closed = true;
                self.deadline = None;
                return false;
            }
        }
        self.deadline = None;
        true
    }
}

#[cfg(any(not(unix), test))]
fn drain_coalesced_channel(
    rx: mpsc::Receiver<Vec<u8>>,
    output_bytes: &AtomicUsize,
    stopping: &AtomicBool,
    mut emit: impl FnMut(&str) -> bool,
) {
    let mut coalescer = OutputCoalescer::new(output_bytes);
    'read: loop {
        let first = loop {
            if stopping.load(Ordering::SeqCst) {
                break 'read;
            }
            match rx.recv_timeout(Duration::from_millis(250)) {
                Ok(chunk) => break chunk,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break 'read,
            }
        };
        coalescer.push(&first, Instant::now());

        let mut eof = false;
        'coalesce: while coalescer.can_coalesce_more() {
            if stopping.load(Ordering::SeqCst) {
                break 'coalesce;
            }
            let Some(remaining) = coalescer.remaining_window(Instant::now()) else {
                break 'coalesce;
            };
            if remaining.is_zero() {
                break 'coalesce;
            }
            match rx.recv_timeout(remaining) {
                Ok(extra) => coalescer.push(&extra, Instant::now()),
                Err(mpsc::RecvTimeoutError::Timeout) => break 'coalesce,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    eof = true;
                    break 'coalesce;
                }
            }
        }

        if !coalescer.flush(&mut emit) {
            break 'read;
        }
        if eof {
            break 'read;
        }
    }
    // Drop the receiver before finish/cleanup so a blocked raw reader thread
    // unblocks immediately instead of waiting on a full sync_channel.
    drop(rx);
    coalescer.finish(&mut emit);
}

#[cfg(unix)]
fn spawn_reader(
    session: Arc<TerminalSession>,
    mut reader: Box<dyn Read + Send>,
    reader_fd: i32,
) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name(format!("pty-reader-{}", session.id))
        .spawn(move || {
            let mut buffer = [0_u8; 8192];
            let mut coalescer = OutputCoalescer::new(&session.output_bytes);
            'read: loop {
                // Unix: poll with a bounded timeout so an idle, stopping session
                // exits promptly instead of sitting in a blocking read.
                let mut can_read = false;
                while !can_read {
                    match wait_readable(reader_fd, 250, &session.stopping) {
                        Ok(true) => can_read = true,
                        Ok(false) => {
                            if session.stopping.load(Ordering::SeqCst) {
                                break 'read;
                            }
                        }
                        // wps_10 D1: a poll failure kills the reader thread;
                        // previously the session died silently.
                        Err(error) => {
                            log::warn!(
                                "PTY reader poll failed, ending reader for session {}: {error}",
                                session.id
                            );
                            break 'read;
                        }
                    }
                }
                let count = match reader.read(&mut buffer) {
                    // wps_10 D1: reader-thread death must leave a trace. EOF is
                    // the normal child-exit path (debug level); a read error is
                    // unexpected and warned. Both still reap and emit_exit below.
                    Ok(0) => {
                        log::debug!("PTY reader reached EOF for session {}", session.id);
                        break 'read;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        log::warn!(
                            "PTY reader read failed, ending reader for session {}: {error}",
                            session.id
                        );
                        break 'read;
                    }
                    Ok(count) => count,
                };
                coalescer.push(&buffer[..count], Instant::now());
                let mut eof = false;

                // Coalesce further bytes that are already queued, within a short
                // window, so high-throughput output emits one event instead of
                // one per read (wps_02 D-6).
                'coalesce: while coalescer.can_coalesce_more() {
                    let Some(remaining) = coalescer.remaining_window(Instant::now()) else {
                        break 'coalesce;
                    };
                    if remaining.is_zero() {
                        break 'coalesce;
                    }
                    let timeout = remaining.as_millis().min(i32::MAX as u128) as i32;
                    match wait_readable(reader_fd, timeout.saturating_add(1), &session.stopping) {
                        Ok(true) => {}
                        _ => break 'coalesce,
                    }
                    match reader.read(&mut buffer) {
                        Ok(0) => {
                            eof = true;
                            break 'coalesce;
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {
                            continue 'coalesce;
                        }
                        Err(error) => {
                            log::debug!(
                                "PTY output coalescing ended on read error for session {}: {error}",
                                session.id
                            );
                            break 'coalesce;
                        }
                        Ok(extra) => {
                            coalescer.push(&buffer[..extra], Instant::now());
                        }
                    }
                }

                if !coalescer.flush(&mut |text| emit_output(&session, text)) {
                    break 'read;
                }
                if eof {
                    break 'read;
                }
            }
            coalescer.finish(&mut |text| emit_output(&session, text));
            let code = terminate_session_child(&session);
            remove_session_if_same(&session);
            clear_orphan_marker(&session);
            let _ = emit_exit(&session, code);
        })?;
    Ok(())
}

#[cfg(not(unix))]
fn spawn_reader(
    session: Arc<TerminalSession>,
    mut reader: Box<dyn Read + Send>,
) -> std::io::Result<()> {
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(RAW_READ_QUEUE_CAPACITY);
    let raw_session = session.clone();
    std::thread::Builder::new()
        .name(format!("pty-raw-reader-{}", raw_session.id))
        .spawn(move || {
            let mut buffer = [0_u8; 8192];
            loop {
                if raw_session.stopping.load(Ordering::SeqCst) {
                    break;
                }
                let count = match reader.read(&mut buffer) {
                    Ok(0) => {
                        log::debug!("PTY reader reached EOF for session {}", raw_session.id);
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        log::warn!(
                            "PTY reader read failed, ending reader for session {}: {error}",
                            raw_session.id
                        );
                        break;
                    }
                    Ok(count) => count,
                };
                if tx.send(buffer[..count].to_vec()).is_err() {
                    break;
                }
            }
        })?;
    std::thread::Builder::new()
        .name(format!("pty-reader-{}", session.id))
        .spawn(move || {
            drain_coalesced_channel(rx, &session.output_bytes, &session.stopping, |text| {
                emit_output(&session, text)
            });
            let code = terminate_session_child(&session);
            remove_session_if_same(&session);
            clear_orphan_marker(&session);
            let _ = emit_exit(&session, code);
        })?;
    Ok(())
}

/// Poll `fd` for input. Returns true when readable, false on timeout.
#[cfg(unix)]
fn wait_readable(fd: i32, timeout_ms: i32, stopping: &AtomicBool) -> std::io::Result<bool> {
    if stopping.load(Ordering::SeqCst) {
        return Ok(false);
    }
    let mut pollfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let ready = unsafe { libc::poll(&mut pollfd as *mut _, 1, timeout_ms) };
    if ready < 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EINTR) {
            return Ok(false);
        }
        return Err(error);
    }
    if pollfd.revents & libc::POLLNVAL != 0 {
        return Err(std::io::Error::from_raw_os_error(libc::EBADF));
    }
    // A hung-up peer can leave no queued bytes. Reading then reports EOF
    // (or the PTY's platform-specific error) and lets the reader reap.
    Ok(ready > 0 && pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0)
}

fn ensure_reaper() {
    static REAPER: OnceLock<()> = OnceLock::new();
    REAPER.get_or_init(|| {
        std::thread::Builder::new()
            .name("pty-session-reaper".into())
            .spawn(|| loop {
                std::thread::sleep(REAPER_INTERVAL);
                let expired = {
                    let mut active = sessions().lock();
                    let keys = active
                        .iter()
                        .filter(|(_, session)| session.started.elapsed() >= MAX_SESSION_AGE)
                        .map(|(key, _)| key.clone())
                        .collect::<Vec<_>>();
                    keys.into_iter()
                        .filter_map(|key| active.remove(&key))
                        .collect::<Vec<_>>()
                };
                for session in expired {
                    let _ = emit_output(&session, "\r\n[terminal session expired]\r\n");
                    stop_session(&session);
                }
            })
            .expect("failed to start PTY session reaper");
    });
}

fn remove_session_if_same(session: &Arc<TerminalSession>) {
    let session_key = key(&session.window_label, &session.id);
    let mut active = sessions().lock();
    if active
        .get(&session_key)
        .is_some_and(|candidate| Arc::ptr_eq(candidate, session))
    {
        active.remove(&session_key);
    }
}

fn stop_session(session: &TerminalSession) {
    terminate_session_child(session);
    clear_orphan_marker(session);
}

fn terminate_session_child(session: &TerminalSession) -> Option<u32> {
    let mut child = session.child.lock();
    let first = !session.stopping.swap(true, Ordering::SeqCst);
    match child.try_wait() {
        Ok(Some(status)) => return Some(status.exit_code()),
        Err(error) => log::debug!("PTY exit status not ready: {error}"),
        Ok(None) => {}
    }
    if first {
        reaper::terminate_process_tree_sync(session.pid);
    }
    if let Err(error) = child.kill() {
        log::debug!("Could not stop PTY child: {error}");
        return match child.try_wait() {
            Ok(status) => status.map(|status| status.exit_code()),
            Err(error) => {
                log::warn!("Could not query PTY exit status: {error}");
                None
            }
        };
    }
    match child.wait() {
        Ok(status) => Some(status.exit_code()),
        Err(error) => {
            log::warn!("Could not reap PTY child: {error}");
            None
        }
    }
}

fn emit_output(session: &TerminalSession, text: &str) -> bool {
    if let Err(error) = session.events.send(TerminalEvent {
        kind: "output",
        text: Some(text.to_owned()),
        code: None,
        session_id: session.id.clone(),
        window_label: session.window_label.clone(),
    }) {
        log::debug!(
            "Failed to send terminal output event for session {}: {error}",
            session.id
        );
        return false;
    }
    true
}

fn emit_exit(session: &TerminalSession, code: Option<u32>) -> bool {
    if let Err(error) = session.events.send(TerminalEvent {
        kind: "exit",
        text: None,
        code: code.and_then(|value| i32::try_from(value).ok()),
        session_id: session.id.clone(),
        window_label: session.window_label.clone(),
    }) {
        log::debug!(
            "Failed to send terminal exit event for session {}: {error}",
            session.id
        );
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn orphan_marker_accepts_only_specific_positive_groups() {
        for group in [-9_i64, -1, 0, 1, i64::MAX] {
            assert_eq!(marker_group(&serde_json::json!({ "pgid": group })), None);
        }
        assert_eq!(marker_group(&serde_json::json!({ "pgid": 42 })), Some(42));
    }

    #[test]
    fn validates_session_ids() {
        assert_eq!(normalize_session_id("term_1-a").unwrap(), "term_1-a");
        assert!(normalize_session_id("../bad").is_err());
        assert!(normalize_session_id("").is_err());
    }

    #[test]
    fn registry_key_is_window_scoped() {
        assert_ne!(key("main", "default"), key("second", "default"));
    }

    #[test]
    fn orphan_marker_filenames_include_pid_and_nonce() {
        let first = orphan_marker_filename("main", "term-1", Some(100), "aaa");
        let second = orphan_marker_filename("main", "term-1", Some(100), "bbb");
        assert_ne!(first, second);
        assert!(first.ends_with(".json"));
        assert!(first.contains("__100__aaa"));
    }

    #[test]
    fn shell_is_platform_appropriate() {
        let shell = shell_command();
        assert!(!shell.as_os_str().is_empty());
        if !cfg!(windows) {
            assert!(shell.is_absolute());
        }
    }

    #[test]
    fn coalescer_flushes_when_batch_reaches_64kib_limit() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(32);
        let output_bytes = AtomicUsize::new(0);
        let stopping = AtomicBool::new(false);
        let emitted = Arc::new(Mutex::new(Vec::<String>::new()));
        let emitted_clone = emitted.clone();

        // Pre-enqueue all 9 chunks of 8 KiB (72 KiB total) before starting the
        // worker so OS scheduler preemption between sends cannot split the first
        // 64 KiB batch under heavy CI load.
        for _ in 0..9 {
            tx.send(vec![b'a'; 8 * 1024]).unwrap();
        }
        drop(tx);

        let worker = std::thread::spawn(move || {
            drain_coalesced_channel(rx, &output_bytes, &stopping, |text| {
                emitted_clone.lock().push(text.to_owned());
                true
            });
        });
        worker.join().unwrap();

        let batches = emitted.lock();
        assert!(
            batches.len() >= 2,
            "expected at least 2 batches, got {}",
            batches.len()
        );
        assert_eq!(batches[0].len(), MAX_COALESCE_BYTES);
        let total: usize = batches.iter().map(String::len).sum();
        assert_eq!(total, 9 * 8 * 1024);
    }

    #[test]
    fn coalescer_flushes_after_8ms_window_while_stream_stays_open() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
        let output_bytes = AtomicUsize::new(0);
        let stopping = AtomicBool::new(false);
        let (flushed_tx, flushed_rx) = mpsc::channel::<String>();

        // Pre-enqueue both chunks before starting the worker while keeping `tx`
        // open so both chunks are guaranteed to coalesce into a single 8 ms batch.
        tx.send(b"hello ".to_vec()).unwrap();
        tx.send(b"world".to_vec()).unwrap();

        let worker = std::thread::spawn(move || {
            drain_coalesced_channel(rx, &output_bytes, &stopping, |text| {
                let _ = flushed_tx.send(text.to_owned());
                true
            });
        });

        // Keep `tx` open: the coalescer must flush after COALESCE_WINDOW (8 ms)
        // without waiting for EOF.
        let batch = flushed_rx
            .recv_timeout(Duration::from_millis(500))
            .expect("expected 8 ms coalescing window flush");
        assert_eq!(batch, "hello world");

        drop(tx);
        worker.join().unwrap();
    }

    #[test]
    fn coalescer_enforces_4mib_output_limit_and_emits_notice_once() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);
        let output_bytes = AtomicUsize::new(0);
        let stopping = AtomicBool::new(false);
        let emitted = Arc::new(Mutex::new(Vec::<String>::new()));
        let emitted_clone = emitted.clone();

        let worker = std::thread::spawn(move || {
            drain_coalesced_channel(rx, &output_bytes, &stopping, |text| {
                emitted_clone.lock().push(text.to_owned());
                true
            });
        });

        let chunk = vec![b'x'; 64 * 1024];
        // Feed 4 MiB + 256 KiB.
        for _ in 0..((OUTPUT_LIMIT_BYTES / (64 * 1024)) + 4) {
            tx.send(chunk.clone()).unwrap();
        }
        drop(tx);
        worker.join().unwrap();

        let batches = emitted.lock();
        let notice_count = batches
            .iter()
            .filter(|batch| batch.as_str() == OUTPUT_LIMIT_NOTICE)
            .count();
        assert_eq!(notice_count, 1, "limit notice must fire exactly once");
        let payload_bytes: usize = batches
            .iter()
            .filter(|batch| batch.as_str() != OUTPUT_LIMIT_NOTICE)
            .map(String::len)
            .sum();
        assert_eq!(payload_bytes, OUTPUT_LIMIT_BYTES);
    }

    #[test]
    fn coalescer_exits_early_when_sink_fails_and_skips_tail_emit() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(1);
        let output_bytes = AtomicUsize::new(0);
        let stopping = AtomicBool::new(false);
        let emit_calls = Arc::new(AtomicUsize::new(0));
        let emit_calls_clone = emit_calls.clone();

        let worker = std::thread::spawn(move || {
            drain_coalesced_channel(rx, &output_bytes, &stopping, |_text| {
                emit_calls_clone.fetch_add(1, Ordering::SeqCst);
                false
            });
        });

        // Include a valid prefix plus an incomplete UTF-8 lead byte so
        // OutputUtf8::finish would produce a tail if it were not skipped.
        let mut chunk = vec![b'a'; MAX_COALESCE_BYTES];
        chunk.push(0xe4);
        tx.send(chunk).unwrap();

        worker.join().unwrap();
        // Only the failed flush should have been attempted; the trailing UTF-8
        // byte must NOT trigger a second emit call.
        assert_eq!(emit_calls.load(Ordering::SeqCst), 1);
        // Dropping `rx` on exit must disconnect the sender so a raw reader
        // thread unblocks immediately.
        assert!(tx.send(b"more".to_vec()).is_err());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn slow_write_timeout_in_spawn_blocking_does_not_block_tokio_worker() {
        let (tx, _rx) = mpsc::sync_channel::<WriteRequest>(MAX_PENDING_WRITES);
        let write_task = tokio::task::spawn_blocking(move || {
            send_write_request(&tx, b"ls\n".to_vec(), Duration::from_millis(200))
        });

        // On a single-threaded Tokio runtime, if the write blocked the worker
        // thread, this timer task could not complete before the 200 ms timeout.
        let started = Instant::now();
        let other_task = tokio::spawn(async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            42_u32
        });
        let value = other_task.await.unwrap();
        assert_eq!(value, 42);
        assert!(
            started.elapsed() < Duration::from_millis(150),
            "Tokio worker was blocked for {:?}",
            started.elapsed()
        );

        let err = write_task.await.unwrap().unwrap_err();
        assert_eq!(err.code, codes::PTY_WRITE_TIMEOUT);
    }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn reader_poll_wakes_after_peer_hangs_up_without_output() {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let mut fds = [-1; 2];
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    // A successful pipe transfers ownership of its two distinct descriptors.
    let reader = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let writer = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    let stopping = AtomicBool::new(false);
    assert!(!wait_readable(reader.as_raw_fd(), 0, &stopping).unwrap());
    drop(writer);
    // On Linux the read end of an empty pipe reports only POLLHUP.
    assert!(wait_readable(reader.as_raw_fd(), 0, &stopping).unwrap());
    assert_eq!(std::fs::File::from(reader).read(&mut [0]).unwrap(), 0);
}
