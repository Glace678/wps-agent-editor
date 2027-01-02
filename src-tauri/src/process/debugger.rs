mod node_inspector;
use node_inspector::*;
mod python_pdb;
use python_pdb::*;
mod session_output;
use session_output::*;

use crate::{
    error::{codes, AppError, AppResult},
    files::path_key,
    process::{
        dependencies::resolve_executable,
        reaper::{self, MAX_SESSION_AGE, OUTPUT_LIMIT_BYTES},
        OutputUtf8,
    },
};
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, WebviewWindow};
use tempfile::TempDir;
use tungstenite::{client, error::Error as WebSocketError, Message, WebSocket};

const MAX_DEBUG_SOURCE_BYTES: u64 = 10 * 1024 * 1024;
const INSPECTOR_START_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DebugBreakpoint {
    pub file: String,
    pub line: u32,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "kebab-case")]
pub enum DebugCommand {
    Continue,
    StepOver,
    StepInto,
    StepOut,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DebugStartResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub session_id: Option<String>,
}

enum DebugControl {
    Node(tokio::sync::mpsc::Sender<NodeRequest>),
    Python {
        stdin: Arc<Mutex<ChildStdin>>,
        parser: Box<Mutex<PdbParser>>,
    },
}

#[derive(Default)]
struct ChildExitState {
    exited: bool,
    stopped: bool,
    wait_error: Option<String>,
    monitor_attached: bool,
    readers_drained: bool,
}

#[derive(Default)]
struct ChildExitNotifier {
    state: Mutex<ChildExitState>,
    condvar: Condvar,
}

impl ChildExitNotifier {
    fn new() -> Self {
        Self::default()
    }

    fn notify_exited(&self) {
        let mut state = self.state.lock();
        state.exited = true;
        self.condvar.notify_all();
    }

    fn notify_stopped(&self) {
        let mut state = self.state.lock();
        state.stopped = true;
        self.condvar.notify_all();
    }

    fn notify_error(&self, error: String) {
        let mut state = self.state.lock();
        if state.wait_error.is_none() {
            state.wait_error = Some(error);
        }
        self.condvar.notify_all();
    }

    fn mark_monitor_attached(&self) {
        let mut state = self.state.lock();
        state.monitor_attached = true;
        self.condvar.notify_all();
    }

    fn clear_monitor_attached(&self) {
        let mut state = self.state.lock();
        state.monitor_attached = false;
        self.condvar.notify_all();
    }

    fn mark_readers_drained(&self) {
        let mut state = self.state.lock();
        state.readers_drained = true;
        self.condvar.notify_all();
    }

    fn wait_for_readers_drained(&self, timeout: Duration) {
        let mut state = self.state.lock();
        if !state.monitor_attached || state.readers_drained {
            return;
        }
        let deadline = Instant::now() + timeout;
        while state.monitor_attached && !state.readers_drained {
            if self.condvar.wait_until(&mut state, deadline).timed_out() {
                break;
            }
        }
    }
}

struct DebugChild {
    child: Child,
    exited: bool,
    exit_code: Option<i32>,
}

impl DebugChild {
    fn new(child: Child) -> Self {
        Self {
            child,
            exited: false,
            exit_code: None,
        }
    }
}

struct DebugSession {
    id: String,
    window_label: String,
    file_path: PathBuf,
    inspector_path: PathBuf,
    _temp_dir: Option<TempDir>,
    events: Channel<Value>,
    child: Mutex<DebugChild>,
    child_exit: Arc<ChildExitNotifier>,
    pid: u32,
    control: DebugControl,
    /// Monotonic stop latch: once `true`, never reset back to `false`.
    stopping: AtomicBool,
    exit_emitted: AtomicBool,
    output_bytes: Arc<std::sync::atomic::AtomicUsize>,
    started: Instant,
}

enum NodeRequest {
    Command(DebugCommand),
    Evaluate { expression: String, id: String },
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PdbLastCommand {
    Start,
    SetBreak,
    Continue,
    Step,
    Vars,
    Eval,
    None,
}

#[derive(Debug, Clone)]
struct PausedState {
    reason: &'static str,
    frame: PdbFrame,
}

#[derive(Debug, Clone)]
struct PdbFrame {
    file: String,
    line: u32,
    name: String,
}

struct PdbParser {
    buffer: String,
    pending_lines: Vec<String>,
    last_command: PdbLastCommand,
    break_index: usize,
    breakpoints: Vec<DebugBreakpoint>,
    breakpoint_set: HashSet<String>,
    pending_paused: Option<PausedState>,
    pending_eval: Option<String>,
}

impl PdbParser {
    fn new(breakpoints: Vec<DebugBreakpoint>) -> Self {
        Self {
            buffer: String::new(),
            pending_lines: Vec::new(),
            last_command: PdbLastCommand::Start,
            break_index: 0,
            breakpoint_set: breakpoints
                .iter()
                .map(|breakpoint| breakpoint_key(&breakpoint.file, breakpoint.line))
                .collect(),
            breakpoints,
            pending_paused: None,
            pending_eval: None,
        }
    }
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<DebugSession>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<DebugSession>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn window_debug_generations() -> &'static Mutex<HashMap<String, u64>> {
    static GENERATIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    GENERATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn latest_debug_gen(window_label: &str) -> u64 {
    window_debug_generations()
        .lock()
        .get(window_label)
        .copied()
        .unwrap_or(0)
}

fn session_key(window_label: &str, session_id: &str) -> String {
    format!("{window_label}\u{1f}{session_id}")
}

pub fn start(
    window: WebviewWindow,
    events: Channel<Value>,
    session_id: String,
    file_path: PathBuf,
    breakpoints: Vec<DebugBreakpoint>,
    captured_epoch: u64,
) -> AppResult<DebugStartResult> {
    let session_id = normalize_session_id(&session_id)?;
    let metadata = std::fs::metadata(&file_path)?;
    if !metadata.is_file() {
        return Err(AppError::invalid("Debugger accepts files only"));
    }
    if metadata.len() > MAX_DEBUG_SOURCE_BYTES {
        return Err(AppError::new(
            codes::FILE_TOO_LARGE,
            "Debugger source files are limited to 10 MiB",
        ));
    }
    let extension = file_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    // The trusted handle was resolved before this point. Use its portable
    // spelling for child argv and debugger URLs, not to authorize other paths.
    let runtime_path = dunce::simplified(&file_path);
    let allowed_breakpoints = validate_breakpoints(runtime_path, breakpoints)?;

    // Single-session-per-window semantics (product policy; wps_02 D-12): any
    // previous debug session in this window is replaced when a new one starts.
    // The replacement happens only after every validation above has passed, so
    // an invalid request can no longer kill a running session (wps_10 B5).
    let (_, my_gen) = stop_window_and_advance_gen(window.label());

    match extension.as_str() {
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" => start_node(
            window,
            events,
            session_id,
            runtime_path.to_path_buf(),
            allowed_breakpoints,
            captured_epoch,
            my_gen,
        ),
        "py" | "pyw" => start_python(
            window,
            events,
            session_id,
            runtime_path.to_path_buf(),
            allowed_breakpoints,
            captured_epoch,
            my_gen,
        ),
        _ => Ok(start_failure("unsupported")),
    }
}

pub fn stop(window: &WebviewWindow, session_id: &str) -> AppResult<bool> {
    let Some(session) = sessions()
        .lock()
        .remove(&session_key(window.label(), session_id))
    else {
        return Ok(false);
    };
    stop_session(&session);
    Ok(true)
}

fn detach_window_sessions(
    active: &mut HashMap<String, Arc<DebugSession>>,
    window_label: &str,
) -> Vec<Arc<DebugSession>> {
    let keys = active
        .iter()
        .filter_map(|(key, session)| (session.window_label == window_label).then_some(key.clone()))
        .collect::<Vec<_>>();
    keys.into_iter()
        .filter_map(|key| active.remove(&key))
        .collect()
}

fn stop_window_and_advance_gen(window_label: &str) -> (usize, u64) {
    let (removed, next_gen) = {
        let mut active = sessions().lock();
        let next_gen = {
            let mut gens = window_debug_generations().lock();
            let entry = gens.entry(window_label.to_owned()).or_insert(0);
            *entry = entry.saturating_add(1);
            *entry
        };
        let removed = detach_window_sessions(&mut active, window_label);
        (removed, next_gen)
    };
    for session in &removed {
        stop_session(session);
    }
    (removed.len(), next_gen)
}

pub fn stop_window(window_label: &str) -> usize {
    stop_window_and_advance_gen(window_label).0
}

pub fn revoke_window(window_label: &str) -> usize {
    let removed = {
        let mut active = sessions().lock();
        window_debug_generations().lock().remove(window_label);
        detach_window_sessions(&mut active, window_label)
    };
    for session in &removed {
        stop_session(session);
    }
    removed.len()
}

fn register_debug_session(
    session: &Arc<DebugSession>,
    state: &crate::state::AppState,
    captured_epoch: u64,
    my_gen: u64,
) -> AppResult<()> {
    let evicted = {
        let mut active = sessions().lock();
        if !state.is_window_epoch_current(&session.window_label, captured_epoch) {
            return Err(AppError::new(
                codes::CANCELLED,
                "window reloaded or closed during debug startup",
            ));
        }
        if latest_debug_gen(&session.window_label) != my_gen {
            return Err(AppError::new(
                codes::CANCELLED,
                "debug session startup superseded by a newer session",
            ));
        }
        let key = session_key(&session.window_label, &session.id);
        if active.contains_key(&key) {
            return Err(AppError::new(
                codes::SESSION_ALREADY_ACTIVE,
                "A debug session with this id is already active",
            ));
        }
        let mut evicted = Vec::new();
        active.retain(|_, existing| {
            if existing.window_label == session.window_label {
                evicted.push(existing.clone());
                false
            } else {
                true
            }
        });
        active.insert(key, session.clone());
        evicted
    };
    for previous in &evicted {
        stop_session(previous);
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn insert_test_session(window_label: &str, session_id: &str) {
    let session = tests::test_debug_session(window_label, session_id);
    sessions()
        .lock()
        .insert(session_key(window_label, session_id), session);
}

#[cfg(test)]
pub(crate) fn active_session_count_for_window(window_label: &str) -> usize {
    sessions()
        .lock()
        .values()
        .filter(|session| session.window_label == window_label)
        .count()
}

/// Poll `try_wait` while holding `session.child`. Because termination also
/// acquires `session.child` and checks `exited`, sibling threads can never
/// signal a recycled PID and `session.stopping` stays strictly monotonic.
fn try_reap_child(session: &DebugSession) -> std::io::Result<Option<Option<i32>>> {
    let mut guard = session.child.lock();
    if guard.exited {
        return Ok(Some(guard.exit_code));
    }
    match guard.child.try_wait()? {
        Some(status) => {
            guard.exited = true;
            guard.exit_code = status.code();
            session.stopping.store(true, Ordering::SeqCst);
            let exit_code = guard.exit_code;
            drop(guard);
            session.child_exit.notify_exited();
            Ok(Some(exit_code))
        }
        None => Ok(None),
    }
}

/// Signal and reap the debugged child while holding `session.child` so no
/// monitor thread can reap and release `session.pid` concurrently (wps_02 D-11).
fn terminate_child(session: &DebugSession) -> Option<i32> {
    let mut guard = session.child.lock();
    if guard.exited {
        return guard.exit_code;
    }
    match guard.child.try_wait() {
        Ok(Some(status)) => {
            guard.exited = true;
            guard.exit_code = status.code();
            let exit_code = guard.exit_code;
            drop(guard);
            session.child_exit.notify_exited();
            return exit_code;
        }
        Ok(None) => {}
        Err(error) => {
            log::debug!(
                "debug child try_wait before terminate failed for session {}: {error}",
                session.id
            );
        }
    }
    reaper::terminate_process_tree_sync(Some(session.pid));
    let status = match guard.child.kill() {
        Ok(()) => guard.child.wait().ok(),
        Err(error) => {
            log::debug!(
                "debug child kill failed for session {}: {error}",
                session.id
            );
            guard.child.try_wait().ok().flatten()
        }
    };
    if let Some(status) = status {
        guard.exited = true;
        guard.exit_code = status.code();
    }
    let exited = guard.exited;
    let exit_code = guard.exit_code;
    drop(guard);
    if exited {
        session.child_exit.notify_exited();
    }
    exit_code
}

fn try_send_node_request(
    sender: &tokio::sync::mpsc::Sender<NodeRequest>,
    request: NodeRequest,
) -> AppResult<()> {
    sender.try_send(request).map_err(|error| match error {
        tokio::sync::mpsc::error::TrySendError::Full(_) => AppError::new(
            codes::DEBUGGER_BUSY,
            "The Node debugger request queue is full",
        ),
        tokio::sync::mpsc::error::TrySendError::Closed(_) => {
            AppError::new(codes::SESSION_ENDED, "The Node debugger has stopped")
        }
    })
}

fn stop_session(session: &DebugSession) {
    if session.stopping.swap(true, Ordering::SeqCst) {
        return;
    }
    match &session.control {
        DebugControl::Node(sender) => {
            let _ = sender.try_send(NodeRequest::Stop);
        }
        DebugControl::Python { stdin, .. } => {
            let _ = writeln!(stdin.lock(), "quit");
            let _ = stdin.lock().flush();
        }
    }
    let code = terminate_child(session);
    session.child_exit.notify_stopped();
    session
        .child_exit
        .wait_for_readers_drained(READER_JOIN_TIMEOUT);
    emit_exit_once(session, code);
}

fn send_command_to_session(session: &DebugSession, command: DebugCommand) -> AppResult<()> {
    match &session.control {
        DebugControl::Node(sender) => {
            try_send_node_request(sender, NodeRequest::Command(command))?;
        }
        DebugControl::Python { stdin, parser } => {
            let value = match command {
                DebugCommand::Continue => "continue",
                DebugCommand::StepOver => "next",
                DebugCommand::StepInto => "step",
                DebugCommand::StepOut => "return",
            };
            let next_command = if matches!(command, DebugCommand::Continue) {
                PdbLastCommand::Continue
            } else {
                PdbLastCommand::Step
            };
            let cancelled_eval = {
                let mut parser = parser.lock();
                let cancelled = parser.pending_eval.take();
                parser.last_command = next_command;
                cancelled
            };
            if let Some(eval_id) = cancelled_eval {
                emit_event(
                    session,
                    json!({
                        "event": "eval-result",
                        "id": eval_id,
                        "error": "Debug evaluation cancelled",
                    }),
                );
            }
            emit_event(session, json!({ "event": "resumed" }));
            if let Err(error) = write_line(stdin, value) {
                log::warn!(
                    "failed to write python debug command '{value}' for session {}: {error}",
                    session.id
                );
                let mut parser = parser.lock();
                if parser.last_command == next_command {
                    parser.last_command = PdbLastCommand::None;
                }
                return Err(error);
            }
        }
    }
    Ok(())
}

pub fn send_command(
    window: &WebviewWindow,
    session_id: &str,
    command: DebugCommand,
) -> AppResult<()> {
    let session = find_session(window.label(), session_id)
        .ok_or_else(|| AppError::not_found("Debug session was not found"))?;
    send_command_to_session(&session, command)
}

fn evaluate_in_session(session: &DebugSession, expression: String, id: String) -> AppResult<()> {
    let expression = expression.trim().to_owned();
    if expression.is_empty()
        || expression.len() > 16 * 1024
        || expression.contains(['\r', '\n', '\0'])
    {
        return Err(AppError::invalid(
            "Debug expression is empty, invalid, or too large",
        ));
    }
    if id.is_empty() || id.len() > 128 {
        return Err(AppError::invalid("Invalid evaluation id"));
    }
    match &session.control {
        DebugControl::Node(sender) => {
            try_send_node_request(sender, NodeRequest::Evaluate { expression, id })
        }
        DebugControl::Python { stdin, parser } => {
            let previous_last_command = {
                let mut parser = parser.lock();
                if parser.pending_eval.is_some() {
                    return Err(AppError::new(
                        codes::DEBUGGER_BUSY,
                        "A Python evaluation is already pending",
                    ));
                }
                let previous = parser.last_command;
                parser.last_command = PdbLastCommand::Eval;
                parser.pending_eval = Some(id.clone());
                previous
            };
            if let Err(error) = write_line(stdin, &format!("p {expression}")) {
                log::warn!(
                    "failed to write python debug evaluation '{id}' for session {}: {error}",
                    session.id
                );
                let mut parser = parser.lock();
                if parser.pending_eval.as_deref() == Some(id.as_str()) {
                    parser.pending_eval = None;
                }
                if parser.last_command == PdbLastCommand::Eval {
                    parser.last_command = previous_last_command;
                }
                return Err(error);
            }
            Ok(())
        }
    }
}

pub fn evaluate(
    window: &WebviewWindow,
    session_id: &str,
    expression: String,
    id: String,
) -> AppResult<()> {
    let session = find_session(window.label(), session_id)
        .ok_or_else(|| AppError::not_found("Debug session was not found"))?;
    evaluate_in_session(&session, expression, id)
}

fn find_session(window_label: &str, session_id: &str) -> Option<Arc<DebugSession>> {
    sessions()
        .lock()
        .get(&session_key(window_label, session_id))
        .cloned()
}

fn normalize_session_id(value: &str) -> AppResult<String> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err(AppError::invalid("Invalid debug session id"));
    }
    Ok(value.to_owned())
}

fn validate_breakpoints(
    file_path: &Path,
    breakpoints: Vec<DebugBreakpoint>,
) -> AppResult<Vec<DebugBreakpoint>> {
    if breakpoints.len() > 1000 {
        return Err(AppError::invalid("Too many debug breakpoints"));
    }
    let canonical = std::fs::canonicalize(file_path)?;
    let canonical_key = path_key(&canonical);
    let display_key = path_key(dunce::simplified(&canonical));
    // wps_01 N-8: breakpoint.file is renderer-controlled and not covered by a
    // grant of its own, so it must never be canonicalized — doing so turned it
    // into an arbitrary-path existence/type oracle. Accept it only when its
    // plain string already names the debug file in a form we hold, and emit the
    // corresponding display string downstream so events match the open editor.
    let accepted_keys = [path_key(file_path), canonical_key];
    let mut normalized = Vec::new();
    for breakpoint in breakpoints {
        if breakpoint.line == 0 || breakpoint.line > 10_000_000 {
            return Err(AppError::invalid("Invalid breakpoint line"));
        }
        if !accepted_keys.contains(&path_key(Path::new(&breakpoint.file))) {
            return Err(AppError::denied(
                "Breakpoints may only target the granted debug file",
            ));
        }
        normalized.push(DebugBreakpoint {
            file: display_key.clone(),
            line: breakpoint.line,
        });
    }
    Ok(normalized)
}

fn start_failure(error: &'static str) -> DebugStartResult {
    DebugStartResult {
        ok: false,
        kind: None,
        error: Some(error),
        session_id: None,
    }
}

#[cfg(test)]
mod tests;
