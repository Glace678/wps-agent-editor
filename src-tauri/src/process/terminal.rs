use crate::{
    error::{codes, AppError, AppResult},
    process::{
        reaper::{self, MAX_SESSION_AGE, OUTPUT_LIMIT_BYTES},
        OutputUtf8,
    },
};
use parking_lot::{Condvar, Mutex};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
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

#[cfg(unix)]
struct WakePipe {
    read_fd: std::os::fd::OwnedFd,
    write_fd: std::os::fd::OwnedFd,
}

#[cfg(unix)]
impl WakePipe {
    fn new() -> std::io::Result<Self> {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

        let mut fds = [-1_i32; 2];
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        // Wrap both descriptors immediately so any subsequent error closes them.
        let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
        for fd in [read_fd.as_raw_fd(), write_fd.as_raw_fd()] {
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
            if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0
            {
                return Err(std::io::Error::last_os_error());
            }
            let status = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if status < 0
                || unsafe { libc::fcntl(fd, libc::F_SETFL, status | libc::O_NONBLOCK) } < 0
            {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(Self { read_fd, write_fd })
    }

    fn read_fd(&self) -> i32 {
        use std::os::fd::AsRawFd;
        self.read_fd.as_raw_fd()
    }

    fn wake(&self) {
        use std::os::fd::AsRawFd;
        let byte = [1_u8];
        loop {
            let written =
                unsafe { libc::write(self.write_fd.as_raw_fd(), byte.as_ptr().cast(), byte.len()) };
            if written >= 0 {
                return;
            }
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            // EAGAIN/EWOULDBLOCK means the pipe already has unread wakeup bytes.
            return;
        }
    }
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
    #[cfg(unix)]
    wake_pipe: WakePipe,
    #[cfg(not(unix))]
    reader_wake: Mutex<Option<SyncSender<Vec<u8>>>>,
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

fn reaper_condvar() -> &'static Condvar {
    static REAPER_CONDVAR: OnceLock<Condvar> = OnceLock::new();
    REAPER_CONDVAR.get_or_init(Condvar::new)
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

fn shell_args_for_platform(shell: &Path, is_macos: bool) -> Vec<&'static str> {
    if !is_macos {
        return Vec::new();
    }
    let Some(name) = shell.file_name().and_then(|value| value.to_str()) else {
        return Vec::new();
    };
    if matches!(
        name.to_ascii_lowercase().as_str(),
        "zsh" | "bash" | "fish" | "sh" | "ksh" | "dash"
    ) {
        vec!["-l"]
    } else {
        Vec::new()
    }
}

pub fn start(
    window: WebviewWindow,
    events: Channel<TerminalEvent>,
    requested_id: String,
    cwd: PathBuf,
    cols: u16,
    rows: u16,
    captured_epoch: u64,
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

    #[cfg(unix)]
    let wake_pipe =
        WakePipe::new().map_err(|error| AppError::new(codes::PTY_ERROR, error.to_string()))?;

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
    let shell = shell_command();
    let mut command = CommandBuilder::new(&shell);
    for arg in shell_args_for_platform(&shell, cfg!(target_os = "macos")) {
        command.arg(arg);
    }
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
        #[cfg(unix)]
        wake_pipe,
        #[cfg(not(unix))]
        reader_wake: Mutex::new(None),
        started: Instant::now(),
        events,
    });

    // One critical section: lifecycle epoch fence, duplicate check, quota check
    // and the insert all happen under the same lock. A stale/revoked window or
    // loser of a same-key race never reaches the registry, so no child or quota
    // slot is leaked.
    {
        use tauri::Manager;
        let state = window.state::<crate::state::AppState>();
        register_session_or_rollback(session_key, &session, state.inner(), captured_epoch)?;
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

fn register_session_or_rollback(
    session_key: String,
    session: &Arc<TerminalSession>,
    state: &crate::state::AppState,
    captured_epoch: u64,
) -> AppResult<()> {
    let inserted = {
        let mut active = sessions().lock();
        if !state.is_window_epoch_current(&session.window_label, captured_epoch) {
            Err(AppError::new(
                codes::CANCELLED,
                "window reloaded or closed during terminal startup",
            ))
        } else if active.contains_key(&session_key) {
            Err(AppError::new(
                codes::SESSION_ALREADY_ACTIVE,
                "A terminal session with this id is already active",
            ))
        } else if active.len() >= MAX_SESSIONS_GLOBAL
            || active
                .values()
                .filter(|existing| existing.window_label == session.window_label)
                .count()
                >= MAX_SESSIONS_PER_WINDOW
        {
            Err(AppError::new(
                codes::SESSION_LIMIT,
                "Too many terminal sessions are active",
            ))
        } else {
            active.insert(session_key, session.clone());
            reaper_condvar().notify_one();
            Ok(())
        }
    };
    if let Err(error) = inserted {
        // Roll back the spawned child; the reader thread was never started and
        // nothing was registered, so no quota is leaked.
        stop_session(session);
        return Err(error);
    }
    Ok(())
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
    let Some(session) = ({
        let mut active = sessions().lock();
        let removed = active.remove(&key(window_label, session_id));
        if removed.is_some() && active.is_empty() {
            reaper_condvar().notify_one();
        }
        removed
    }) else {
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
        let removed = keys
            .into_iter()
            .filter_map(|key| active.remove(&key))
            .collect::<Vec<_>>();
        if !removed.is_empty() && active.is_empty() {
            reaper_condvar().notify_one();
        }
        removed
    };
    for session in &removed {
        stop_session(session);
    }
    removed.len()
}

#[cfg(test)]
fn build_test_session(window_label: &str, session_id: &str) -> Arc<TerminalSession> {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("failed to open test PTY");
    #[cfg(windows)]
    let command = {
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.args(["/D", "/C", "ping -n 6 127.0.0.1 >NUL"]);
        cmd
    };
    #[cfg(not(windows))]
    let command = {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "sleep 5"]);
        cmd
    };
    let child = pair
        .slave
        .spawn_command(command)
        .expect("failed to spawn test PTY child");
    drop(pair.slave);
    let pid = child.process_id();
    let (write_requests, _write_rx) = mpsc::sync_channel(1);
    Arc::new(TerminalSession {
        id: session_id.to_owned(),
        window_label: window_label.to_owned(),
        cwd: std::env::temp_dir(),
        master: Mutex::new(pair.master),
        write_requests,
        child: Mutex::new(child),
        pid,
        orphan_marker: None,
        output_bytes: AtomicUsize::new(0),
        stopping: AtomicBool::new(false),
        #[cfg(unix)]
        wake_pipe: WakePipe::new().expect("failed to create test wake pipe"),
        #[cfg(not(unix))]
        reader_wake: Mutex::new(None),
        started: Instant::now(),
        events: Channel::new(|_| Ok(())),
    })
}

#[cfg(test)]
pub(crate) fn insert_test_session(window_label: &str, session_id: &str) {
    let session = build_test_session(window_label, session_id);
    sessions()
        .lock()
        .insert(key(window_label, session_id), session);
}

#[cfg(test)]
pub(crate) fn active_session_count_for_window(window_label: &str) -> usize {
    sessions()
        .lock()
        .values()
        .filter(|session| session.window_label == window_label)
        .count()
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
            match rx.recv() {
                // Empty chunks act as explicit stop/wake control signals.
                Ok(chunk) if chunk.is_empty() => continue,
                Ok(chunk) => break chunk,
                Err(_) => break 'read,
            }
        };
        if stopping.load(Ordering::SeqCst) {
            break 'read;
        }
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
                Ok(extra) if extra.is_empty() => {
                    if stopping.load(Ordering::SeqCst) {
                        break 'coalesce;
                    }
                }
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
            let wake_fd = session.wake_pipe.read_fd();
            'read: loop {
                // Unix: block indefinitely in poll() over both the PTY master
                // fd and the per-session wakeup pipe so idle terminals incur
                // zero periodic wakeups while stopping still wakes immediately.
                let mut can_read = false;
                while !can_read {
                    match wait_readable(reader_fd, wake_fd, -1, &session.stopping) {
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
                    match wait_readable(
                        reader_fd,
                        wake_fd,
                        timeout.saturating_add(1),
                        &session.stopping,
                    ) {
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
            finish_reader_session(&session);
        })?;
    Ok(())
}

#[cfg(not(unix))]
fn spawn_reader(
    session: Arc<TerminalSession>,
    mut reader: Box<dyn Read + Send>,
) -> std::io::Result<()> {
    struct ClearReaderWake(Arc<TerminalSession>);
    impl Drop for ClearReaderWake {
        fn drop(&mut self) {
            self.0.reader_wake.lock().take();
        }
    }

    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(RAW_READ_QUEUE_CAPACITY);
    *session.reader_wake.lock() = Some(tx.clone());
    let raw_session = session.clone();
    std::thread::Builder::new()
        .name(format!("pty-raw-reader-{}", raw_session.id))
        .spawn(move || {
            let _clear_on_exit = ClearReaderWake(raw_session.clone());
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
            finish_reader_session(&session);
        })?;
    Ok(())
}

fn finish_reader_session(session: &Arc<TerminalSession>) {
    let code = terminate_session_child(session);
    remove_session_if_same(session);
    clear_orphan_marker(session);
    let _ = emit_exit(session, code);
}

/// Poll `fd` and `wake_fd` for input. Returns true when `fd` is readable/hung up,
/// false on timeout, signal interrupt, or stop wakeup.
#[cfg(unix)]
fn wait_readable(
    fd: i32,
    wake_fd: i32,
    timeout_ms: i32,
    stopping: &AtomicBool,
) -> std::io::Result<bool> {
    if stopping.load(Ordering::SeqCst) {
        return Ok(false);
    }
    let mut pollfds = [
        libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: wake_fd,
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    let ready = unsafe {
        libc::poll(
            pollfds.as_mut_ptr(),
            pollfds.len() as libc::nfds_t,
            timeout_ms,
        )
    };
    if ready < 0 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EINTR) {
            return Ok(false);
        }
        return Err(error);
    }
    if pollfds[0].revents & libc::POLLNVAL != 0 {
        return Err(std::io::Error::from_raw_os_error(libc::EBADF));
    }
    if pollfds[1].revents != 0 || stopping.load(Ordering::SeqCst) {
        return Ok(false);
    }
    // A hung-up peer can leave no queued bytes. Reading then reports EOF
    // (or the PTY's platform-specific error) and lets the reader reap.
    Ok(ready > 0 && pollfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0)
}

fn wait_and_collect_expired<T>(
    active_sessions: &Mutex<HashMap<String, T>>,
    condvar: &Condvar,
    max_age: Duration,
    started_of: impl Fn(&T) -> Instant,
) -> Vec<T> {
    let mut active = active_sessions.lock();
    loop {
        let now = Instant::now();
        let expired_keys = active
            .iter()
            .filter(|(_, session)| now.saturating_duration_since(started_of(session)) >= max_age)
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        if !expired_keys.is_empty() {
            return expired_keys
                .into_iter()
                .filter_map(|key| active.remove(&key))
                .collect();
        }
        match active
            .values()
            .map(|session| started_of(session) + max_age)
            .min()
        {
            None => {
                // Park indefinitely while no PTY sessions are active.
                condvar.wait(&mut active);
            }
            Some(deadline) => {
                // Sleep until the earliest session reaches MAX_SESSION_AGE or
                // the session map changes.
                condvar.wait_until(&mut active, deadline);
            }
        }
    }
}

fn ensure_reaper() {
    static REAPER: OnceLock<()> = OnceLock::new();
    REAPER.get_or_init(|| {
        std::thread::Builder::new()
            .name("pty-session-reaper".into())
            .spawn(|| loop {
                let expired = wait_and_collect_expired(
                    sessions(),
                    reaper_condvar(),
                    MAX_SESSION_AGE,
                    |session| session.started,
                );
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
        if active.is_empty() {
            reaper_condvar().notify_one();
        }
    }
}

fn stop_session(session: &TerminalSession) {
    terminate_session_child(session);
    clear_orphan_marker(session);
}

fn terminate_session_child(session: &TerminalSession) -> Option<u32> {
    let mut child = session.child.lock();
    let first = !session.stopping.swap(true, Ordering::SeqCst);
    #[cfg(unix)]
    session.wake_pipe.wake();
    #[cfg(not(unix))]
    if let Some(tx) = session.reader_wake.lock().take() {
        let _ = tx.try_send(Vec::new());
    }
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

    #[test]
    fn coalescer_blocks_when_idle_and_wakes_immediately_on_stop_signal() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(4);
        let output_bytes = AtomicUsize::new(0);
        let stopping = Arc::new(AtomicBool::new(false));
        let worker_stopping = stopping.clone();

        let worker = std::thread::spawn(move || {
            drain_coalesced_channel(rx, &output_bytes, &worker_stopping, |_text| true);
        });

        // While idle and open, the worker must stay parked in `rx.recv()`.
        std::thread::sleep(Duration::from_millis(40));
        assert!(!worker.is_finished());

        let wake_started = Instant::now();
        stopping.store(true, Ordering::SeqCst);
        tx.send(Vec::new()).unwrap();
        worker.join().unwrap();
        assert!(
            wake_started.elapsed() < Duration::from_millis(200),
            "coalescer took too long to wake on stop: {:?}",
            wake_started.elapsed()
        );
        // Keep sender alive until after join to prove stop did not rely on EOF.
        drop(tx);
    }

    #[test]
    fn reaper_parks_when_empty_wakes_on_insert_and_reaps_at_max_age() {
        let active = Arc::new(Mutex::new(HashMap::<String, Instant>::new()));
        let condvar = Arc::new(Condvar::new());
        let max_age = Duration::from_millis(60);

        let reaper_active = active.clone();
        let reaper_condvar = condvar.clone();
        let reaper = std::thread::spawn(move || {
            wait_and_collect_expired(&reaper_active, &reaper_condvar, max_age, |started| *started)
        });

        // With an empty map, the reaper must remain parked indefinitely.
        std::thread::sleep(Duration::from_millis(40));
        assert!(!reaper.is_finished());

        let inserted_at = Instant::now();
        active.lock().insert("sess-1".to_owned(), inserted_at);
        condvar.notify_one();

        let expired = reaper.join().unwrap();
        let elapsed = inserted_at.elapsed();
        assert_eq!(expired.len(), 1);
        assert!(active.lock().is_empty());
        assert!(
            elapsed >= Duration::from_millis(45) && elapsed < Duration::from_millis(500),
            "expected expiry near {max_age:?}, observed {elapsed:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_wait_readable_blocks_indefinitely_and_wakes_on_wake_pipe() {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

        let mut fds = [-1_i32; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let reader = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let _writer = unsafe { OwnedFd::from_raw_fd(fds[1]) };
        let wake_pipe = Arc::new(WakePipe::new().unwrap());
        let stopping = Arc::new(AtomicBool::new(false));

        let reader_fd = reader.as_raw_fd();
        let wake_fd = wake_pipe.read_fd();
        let worker_stopping = stopping.clone();
        let worker = std::thread::spawn(move || {
            wait_readable(reader_fd, wake_fd, -1, &worker_stopping).unwrap()
        });

        // Must stay blocked in poll() with timeout = -1 while idle.
        std::thread::sleep(Duration::from_millis(40));
        assert!(!worker.is_finished());

        let wake_started = Instant::now();
        stopping.store(true, Ordering::SeqCst);
        wake_pipe.wake();
        assert!(!worker.join().unwrap());
        assert!(
            wake_started.elapsed() < Duration::from_millis(200),
            "wait_readable took too long to wake from pipe: {:?}",
            wake_started.elapsed()
        );
    }

    #[test]
    fn shell_args_for_platform_uses_login_flag_only_for_supported_macos_shells() {
        for shell in [
            "/bin/zsh",
            "/opt/homebrew/bin/fish",
            "/bin/bash",
            "/bin/sh",
            "/bin/ksh",
            "/bin/dash",
        ] {
            assert_eq!(
                shell_args_for_platform(Path::new(shell), true),
                vec!["-l"],
                "expected macOS login flag for {shell}"
            );
            assert!(
                shell_args_for_platform(Path::new(shell), false).is_empty(),
                "expected no login flag on non-macOS for {shell}"
            );
        }

        for non_posix in ["/usr/local/bin/nu", "/usr/bin/pwsh", "cmd.exe"] {
            assert!(
                shell_args_for_platform(Path::new(non_posix), true).is_empty(),
                "expected no -l flag on macOS for {non_posix}"
            );
            assert!(
                shell_args_for_platform(Path::new(non_posix), false).is_empty(),
                "expected no -l flag on non-macOS for {non_posix}"
            );
        }
    }

    #[test]
    fn start_fenced_by_cleanup_window_runtime_rolls_back_child_and_leaves_registry_empty() {
        use std::sync::Barrier;

        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(
            crate::state::AppState::for_test(
                temp.path().join("app-data"),
                temp.path().to_path_buf(),
            )
            .unwrap(),
        );
        let label = "term-fence-reload-race";
        let session_id = "term-reload-1";
        let captured_epoch = state.current_window_epoch(label).unwrap();
        assert_eq!(captured_epoch, 0);

        let spawned_barrier = Arc::new(Barrier::new(2));
        let release_barrier = Arc::new(Barrier::new(2));

        let worker_state = Arc::clone(&state);
        let worker_spawned = Arc::clone(&spawned_barrier);
        let worker_release = Arc::clone(&release_barrier);
        let worker = std::thread::spawn(move || {
            let session = build_test_session(label, session_id);
            worker_spawned.wait();
            worker_release.wait();
            let result = register_session_or_rollback(
                key(label, session_id),
                &session,
                &worker_state,
                captured_epoch,
            );
            (result, session)
        });

        spawned_barrier.wait();
        state.cleanup_window_runtime(label);
        release_barrier.wait();

        let (result, session) = worker.join().unwrap();
        let err = result.expect_err("stale terminal startup must be rejected after reload");
        assert_eq!(err.code, codes::CANCELLED);
        assert_eq!(
            err.message,
            "window reloaded or closed during terminal startup"
        );
        assert_eq!(active_session_count_for_window(label), 0);
        assert!(session.stopping.load(Ordering::SeqCst));
        assert!(
            session.child.lock().try_wait().unwrap().is_some(),
            "fenced terminal child process must be terminated and reaped"
        );
    }

    #[test]
    fn start_fenced_by_revoke_window_rolls_back_child_and_preserves_quota() {
        use std::sync::Barrier;

        let _cache_guard = crate::documents::converter::global_cache_test_lock().blocking_lock();
        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(
            crate::state::AppState::for_test(
                temp.path().join("app-data"),
                temp.path().to_path_buf(),
            )
            .unwrap(),
        );
        let label = "term-fence-revoke-race";
        let session_id = "term-revoke-1";
        let captured_epoch = state.current_window_epoch(label).unwrap();

        let spawned_barrier = Arc::new(Barrier::new(2));
        let release_barrier = Arc::new(Barrier::new(2));

        let worker_state = Arc::clone(&state);
        let worker_spawned = Arc::clone(&spawned_barrier);
        let worker_release = Arc::clone(&release_barrier);
        let worker = std::thread::spawn(move || {
            let session = build_test_session(label, session_id);
            worker_spawned.wait();
            worker_release.wait();
            let result = register_session_or_rollback(
                key(label, session_id),
                &session,
                &worker_state,
                captured_epoch,
            );
            (result, session)
        });

        spawned_barrier.wait();
        state.revoke_window(label);
        release_barrier.wait();

        let (result, session) = worker.join().unwrap();
        let err = result.expect_err("terminal startup must be rejected after window destruction");
        assert_eq!(err.code, codes::CANCELLED);
        assert_eq!(active_session_count_for_window(label), 0);
        assert!(session.stopping.load(Ordering::SeqCst));
        assert!(
            session.child.lock().try_wait().unwrap().is_some(),
            "fenced terminal child process must be terminated and reaped"
        );
        assert_eq!(
            state.current_window_epoch(label).unwrap_err().code,
            codes::CANCELLED
        );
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
    let wake_pipe = WakePipe::new().unwrap();
    assert!(!wait_readable(reader.as_raw_fd(), wake_pipe.read_fd(), 0, &stopping).unwrap());
    drop(writer);
    // On Linux the read end of an empty pipe reports only POLLHUP.
    assert!(wait_readable(reader.as_raw_fd(), wake_pipe.read_fd(), 0, &stopping).unwrap());
    assert_eq!(std::fs::File::from(reader).read(&mut [0]).unwrap(), 0);
}
