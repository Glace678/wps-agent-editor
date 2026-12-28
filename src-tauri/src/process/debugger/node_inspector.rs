use super::*;
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc::{RecvTimeoutError, SyncSender};
use std::thread::JoinHandle;

pub(super) const NODE_REQUEST_QUEUE_CAPACITY: usize = 64;
pub(super) const MAX_PENDING_NODE_EVALUATIONS: usize = 32;
pub(super) const NODE_EVALUATION_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const ESBUILD_TRANSPILE_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const ESBUILD_STDERR_LIMIT_BYTES: usize = 64 * 1024;
const ESBUILD_POLL_INTERVAL: Duration = Duration::from_millis(25);
const ESBUILD_STDERR_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

struct PendingNodeEvaluations {
    entries: HashMap<u64, (String, Instant)>,
    max_in_flight: usize,
    timeout: Duration,
}

impl PendingNodeEvaluations {
    fn new(max_in_flight: usize, timeout: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            max_in_flight,
            timeout,
        }
    }

    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn is_full(&self) -> bool {
        self.entries.len() >= self.max_in_flight
    }

    fn insert(&mut self, command_id: u64, eval_id: String, now: Instant) -> bool {
        if self.is_full() {
            return false;
        }
        self.entries.insert(command_id, (eval_id, now));
        true
    }

    fn remove(&mut self, command_id: u64) -> Option<String> {
        self.entries.remove(&command_id).map(|(eval_id, _)| eval_id)
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.entries
            .values()
            .map(|(_, started_at)| *started_at + self.timeout)
            .min()
    }

    fn evict_expired(&mut self, now: Instant) -> Vec<String> {
        if self.entries.is_empty() {
            return Vec::new();
        }
        let timeout = self.timeout;
        let mut expired = Vec::new();
        self.entries.retain(|_, (eval_id, started_at)| {
            if now.saturating_duration_since(*started_at) >= timeout {
                expired.push(eval_id.clone());
                false
            } else {
                true
            }
        });
        expired
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

fn evict_and_emit_expired_evaluations(
    session: &DebugSession,
    pending_evaluations: &mut PendingNodeEvaluations,
    now: Instant,
) -> usize {
    let expired = pending_evaluations.evict_expired(now);
    let count = expired.len();
    for eval_id in expired {
        let _ = emit_event(
            session,
            json!({
                "event": "eval-result",
                "id": eval_id,
                "error": "Debug evaluation timed out",
            }),
        );
    }
    count
}

#[derive(Default)]
struct PreStartBuffer {
    started: bool,
    aborted: bool,
    pending: String,
}

#[derive(Clone, Default)]
pub(super) struct NodeStderrGate {
    inner: Arc<Mutex<PreStartBuffer>>,
}

enum StderrDelivery {
    Buffered,
    Aborted,
    EmitNow,
}

impl NodeStderrGate {
    pub(super) fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub(super) fn already_started() -> Self {
        Self {
            inner: Arc::new(Mutex::new(PreStartBuffer {
                started: true,
                aborted: false,
                pending: String::new(),
            })),
        }
    }

    pub(super) fn abort(&self) {
        let mut state = self.inner.lock();
        state.aborted = true;
        state.pending.clear();
    }

    pub(super) fn flush_or_abort(&self, session: &DebugSession, started_ok: bool) -> bool {
        let mut state = self.inner.lock();
        if !started_ok {
            state.aborted = true;
            state.pending.clear();
            return false;
        }
        let buffered = std::mem::take(&mut state.pending);
        if !buffered.is_empty()
            && !emit_event(
                session,
                json!({ "event": "output", "kind": "stderr", "text": buffered }),
            )
        {
            log::warn!(
                "node debug stderr pre-start flush failed for session {}",
                session.id
            );
            state.aborted = true;
            return false;
        }
        state.started = true;
        true
    }

    fn deliver(&self, text: &str) -> StderrDelivery {
        let mut state = self.inner.lock();
        if state.aborted {
            return StderrDelivery::Aborted;
        }
        if !state.started {
            state.pending.push_str(text);
            return StderrDelivery::Buffered;
        }
        StderrDelivery::EmitNow
    }
}

enum StderrItem {
    Line(String),
    LimitReached,
}

pub(super) fn spawn_node_stderr_reader(
    stderr: impl Read + Send + 'static,
    url_sender: SyncSender<String>,
    url_events: Channel<Value>,
    url_id: String,
    url_label: String,
    stderr_counter: Arc<AtomicUsize>,
    gate: NodeStderrGate,
) -> AppResult<JoinHandle<()>> {
    let (tx, rx) = mpsc::sync_channel::<StderrItem>(16);
    let pump_id = url_id.clone();
    std::thread::Builder::new()
        .name(format!("node-debug-stderr-pump-{pump_id}"))
        .spawn(move || {
            let mut sent_url = false;
            let mut reader = BufReader::new(stderr);
            let mut line = Vec::new();
            loop {
                line.clear();
                // Bound the read itself, not only the bytes counted after it:
                // read_until would otherwise wait and grow until a newline.
                let remaining =
                    OUTPUT_LIMIT_BYTES.saturating_sub(stderr_counter.load(Ordering::Relaxed));
                match read_inspector_stderr_line(&mut reader, remaining, &mut line) {
                    // wps_10 D1: reader death must be traceable, like terminal.rs.
                    Ok(0) => {
                        log::debug!("node debug stderr reader reached EOF for session {pump_id}");
                        break;
                    }
                    Err(error) => {
                        log::warn!(
                            "node debug stderr reader failed for session {pump_id}: {error}"
                        );
                        break;
                    }
                    Ok(_) => {
                        let previous = stderr_counter.fetch_add(line.len(), Ordering::Relaxed);
                        if previous >= OUTPUT_LIMIT_BYTES {
                            let _ = tx.send(StderrItem::LimitReached);
                            break;
                        }
                        let keep = line.len().min(OUTPUT_LIMIT_BYTES - previous);
                        let text = String::from_utf8_lossy(&line[..keep]);
                        let trimmed = text.trim_end_matches(['\n', '\r']);
                        if let Some(url) = inspector_url(trimmed) {
                            if !sent_url {
                                // wps_10 D1: a send failure means the starter dropped the
                                // receiver; the session would wait for a URL that never
                                // arrives. Only the channel error is logged, never stderr text.
                                if let Err(error) = url_sender.send(url) {
                                    log::error!(
                                        "could not deliver inspector URL to starter for session {pump_id}: {error}"
                                    );
                                }
                                sent_url = true;
                            }
                            continue;
                        }
                        if !is_inspector_boilerplate(trimmed)
                            && tx.send(StderrItem::Line(format!("{trimmed}\n"))).is_err()
                        {
                            break;
                        }
                    }
                }
            }
        })
        .map_err(|error| AppError::internal(error.to_string()))?;

    let stderr_id = url_id.clone();
    std::thread::Builder::new()
        .name(format!("node-debug-stderr-{stderr_id}"))
        .spawn(move || {
            while let Ok(first) = rx.recv() {
                let mut batch = String::new();
                let mut limit_reached = false;
                let mut eof = false;

                match first {
                    StderrItem::Line(line) => batch.push_str(&line),
                    StderrItem::LimitReached => limit_reached = true,
                }

                if !limit_reached {
                    let deadline = Instant::now() + COALESCE_WINDOW;
                    while batch.len() < MAX_COALESCE_BYTES {
                        let Some(remaining) = deadline.checked_duration_since(Instant::now())
                        else {
                            break;
                        };
                        match rx.recv_timeout(remaining) {
                            Ok(StderrItem::Line(line)) => batch.push_str(&line),
                            Ok(StderrItem::LimitReached) => {
                                limit_reached = true;
                                break;
                            }
                            Err(RecvTimeoutError::Timeout) => break,
                            Err(RecvTimeoutError::Disconnected) => {
                                eof = true;
                                break;
                            }
                        }
                    }
                }

                if !batch.is_empty() {
                    match gate.deliver(&batch) {
                        StderrDelivery::Buffered => {}
                        StderrDelivery::Aborted => break,
                        StderrDelivery::EmitNow => {
                            if !emit_raw(
                                &url_events,
                                &url_id,
                                &url_label,
                                json!({ "event": "output", "kind": "stderr", "text": batch }),
                            ) {
                                log::warn!(
                                    "node debug stderr reader stopping after event channel send failure for session {stderr_id}"
                                );
                                break;
                            }
                        }
                    }
                }

                if limit_reached {
                    // wps_09 A-4: match terminal.rs and announce the
                    // truncation instead of stopping the reader silently.
                    let notice = "[stderr output limit reached; further output is discarded]\n";
                    if matches!(gate.deliver(notice), StderrDelivery::EmitNow)
                        && !emit_raw(
                            &url_events,
                            &url_id,
                            &url_label,
                            json!({
                                "event": "output",
                                "kind": "stderr",
                                "text": notice,
                            }),
                        )
                    {
                        log::warn!(
                            "node debug stderr reader failed to send output limit notice for session {stderr_id}"
                        );
                    }
                    break;
                }

                if eof {
                    break;
                }
            }
        })
        .map_err(|error| AppError::internal(error.to_string()))
}

fn run_bounded_transpile(
    command: &mut Command,
    timeout: Duration,
    stderr_limit: usize,
) -> AppResult<()> {
    reaper::configure_std_process_group(command);
    let mut child = command
        .spawn()
        .map_err(|error| AppError::new(codes::DEBUG_TRANSPILE_FAILED, error.to_string()))?;
    let pid = child.id();
    reaper::bind_std_child(&child);

    let (stderr_tx, stderr_rx) = mpsc::sync_channel::<Vec<u8>>(1);
    if let Some(mut reader) = child.stderr.take() {
        let _ = std::thread::Builder::new()
            .name("esbuild-stderr".to_owned())
            .spawn(move || {
                let mut kept = Vec::new();
                let mut buffer = [0_u8; 4096];
                loop {
                    match reader.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(count) => {
                            let remaining = stderr_limit.saturating_sub(kept.len());
                            if remaining > 0 {
                                kept.extend_from_slice(&buffer[..count.min(remaining)]);
                            }
                        }
                    }
                }
                let _ = stderr_tx.send(kept);
            });
    } else {
        let _ = stderr_tx.send(Vec::new());
    }

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    // Terminate the entire process tree before reaping so the PID
                    // cannot be recycled before signaling.
                    reaper::terminate_process_tree_sync(Some(pid));
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(AppError::new(
                        codes::DEBUG_TRANSPILE_FAILED,
                        format!(
                            "TypeScript transpilation timed out after {} seconds",
                            timeout.as_secs()
                        ),
                    ));
                }
                std::thread::sleep(ESBUILD_POLL_INTERVAL.min(deadline - now));
            }
            Err(error) => {
                reaper::terminate_process_tree_sync(Some(pid));
                let _ = child.kill();
                let _ = child.wait();
                break Err(AppError::new(
                    codes::DEBUG_TRANSPILE_FAILED,
                    error.to_string(),
                ));
            }
        }
    }?;

    if !status.success() {
        let stderr_bytes = stderr_rx
            .recv_timeout(ESBUILD_STDERR_DRAIN_TIMEOUT)
            .unwrap_or_default();
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        return Err(AppError::new(
            codes::DEBUG_TRANSPILE_FAILED,
            stderr.chars().take(8 * 1024).collect::<String>(),
        ));
    }
    Ok(())
}

struct UnregisteredNodeChild<'a> {
    child: Option<Child>,
    pid: u32,
    session_id: &'a str,
    stderr_gate: Option<NodeStderrGate>,
}

impl<'a> UnregisteredNodeChild<'a> {
    fn new(child: Child, pid: u32, session_id: &'a str) -> Self {
        Self {
            child: Some(child),
            pid,
            session_id,
            stderr_gate: None,
        }
    }

    fn child_mut(&mut self) -> &mut Child {
        self.child
            .as_mut()
            .expect("UnregisteredNodeChild must hold a Child until into_child")
    }

    fn set_stderr_gate(&mut self, stderr_gate: NodeStderrGate) {
        self.stderr_gate = Some(stderr_gate);
    }

    fn into_child(mut self) -> Child {
        self.stderr_gate = None;
        self.child
            .take()
            .expect("UnregisteredNodeChild must hold a Child until into_child")
    }
}

impl Drop for UnregisteredNodeChild<'_> {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        if let Some(stderr_gate) = self.stderr_gate.take() {
            stderr_gate.abort();
        }
        reaper::terminate_process_tree_sync(Some(self.pid));
        if let Err(kill_error) = child.kill() {
            log::debug!(
                "child kill during unregistered node cleanup failed for session {}: {kill_error}",
                self.session_id
            );
        }
        let _ = child.wait();
    }
}

pub(super) fn start_node(
    window: WebviewWindow,
    events: Channel<Value>,
    id: String,
    file_path: PathBuf,
    breakpoints: Vec<DebugBreakpoint>,
) -> AppResult<DebugStartResult> {
    let extension = file_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let Some(executable) = resolve_executable("node") else {
        return Ok(start_failure("dependency-missing"));
    };

    let needs_transpiler = is_node_transpile_extension(&extension);
    let (inspector_path, temp_dir) = if needs_transpiler {
        let esbuild = crate::process::runner::bundled_esbuild_path();
        if !esbuild.is_file() {
            return Ok(start_failure("dependency-missing"));
        }
        let temp_dir = tempfile::tempdir()?;
        let compiled = temp_dir.path().join("program.cjs");
        let mut esbuild_cmd = Command::new(&esbuild);
        esbuild_cmd
            .arg(&file_path)
            .arg("--bundle")
            .arg("--platform=node")
            .arg("--format=cjs")
            .arg("--sourcemap=inline")
            .arg("--log-level=warning")
            .arg(format!("--outfile={}", compiled.to_string_lossy()))
            .current_dir(file_path.parent().unwrap_or_else(|| Path::new(".")))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        run_bounded_transpile(
            &mut esbuild_cmd,
            ESBUILD_TRANSPILE_TIMEOUT,
            ESBUILD_STDERR_LIMIT_BYTES,
        )?;
        (compiled, Some(temp_dir))
    } else {
        (file_path.clone(), None)
    };

    let mut command = Command::new(executable);
    let enriched_path = crate::process::env::enriched_path();
    if !enriched_path.is_empty() {
        command.env("PATH", enriched_path);
    }
    command
        .arg("--enable-source-maps")
        .arg("--inspect-brk=0")
        .arg(&inspector_path)
        .current_dir(file_path.parent().unwrap_or_else(|| Path::new(".")))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    reaper::configure_std_process_group(&mut command);
    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(start_failure("dependency-missing"));
        }
        Err(error) => return Err(AppError::new(codes::DEBUG_START_FAILED, error.to_string())),
    };
    let pid = child.id();
    reaper::bind_std_child(&child);
    let mut unregistered = UnregisteredNodeChild::new(child, pid, &id);
    let stdout = unregistered
        .child_mut()
        .stdout
        .take()
        .ok_or_else(|| AppError::internal("Node debugger stdout was not captured"))?;
    let stderr = unregistered
        .child_mut()
        .stderr
        .take()
        .ok_or_else(|| AppError::internal("Node debugger stderr was not captured"))?;
    let label = window.label().to_owned();
    let (url_sender, url_receiver) = mpsc::sync_channel(1);
    let url_events = events.clone();
    let url_id = id.clone();
    let url_label = label.clone();
    // Shared with the DebugSession built below so the stderr reader's byte
    // counting feeds the same cumulative OUTPUT_LIMIT_BYTES budget as the
    // stdout reader.
    let output_bytes = Arc::new(AtomicUsize::new(0));
    let stderr_counter = output_bytes.clone();
    let stderr_gate = NodeStderrGate::new();
    unregistered.set_stderr_gate(stderr_gate.clone());
    let stderr_handle = spawn_node_stderr_reader(
        stderr,
        url_sender,
        url_events,
        url_id,
        url_label,
        stderr_counter,
        stderr_gate.clone(),
    )?;
    let ws_url = match url_receiver.recv_timeout(INSPECTOR_START_TIMEOUT) {
        Ok(url) => url,
        Err(error) => {
            // wps_10 D1: previously this timeout carried no cause at all.
            log::warn!("inspector URL not received within start timeout for session {id}: {error}");
            return Ok(start_failure("failed"));
        }
    };
    let socket = match connect_inspector(&ws_url) {
        Ok(socket) => socket,
        Err(error) => {
            log::warn!("inspector connection failed for session {id}: {error}");
            return Err(error);
        }
    };

    let child = Mutex::new(DebugChild::new(unregistered.into_child()));
    let (sender, receiver) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    let session = Arc::new(DebugSession {
        id: id.clone(),
        window_label: label.clone(),
        file_path: file_path.clone(),
        inspector_path,
        _temp_dir: temp_dir,
        events,
        child,
        child_exit: Arc::new(ChildExitNotifier::new()),
        pid,
        control: DebugControl::Node(sender),
        stopping: AtomicBool::new(false),
        exit_emitted: AtomicBool::new(false),
        output_bytes,
        started: Instant::now(),
    });
    // P8: duplicate check + insert happen under one lock. Two concurrent
    // starts for the same window+id cannot both register; the loser rolls its
    // child back instead of becoming an orphaned session.
    let inserted = {
        let mut active = sessions().lock();
        match active.entry(session_key(&label, &id)) {
            std::collections::hash_map::Entry::Occupied(_) => Err(AppError::new(
                codes::SESSION_ALREADY_ACTIVE,
                "A debug session with this id is already active",
            )),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(session.clone());
                Ok(())
            }
        }
    };
    if let Err(error) = inserted {
        stderr_gate.abort();
        stop_session(&session);
        return Err(error);
    }
    let started_ok = emit_event(&session, json!({ "event": "started", "kind": "node" }));
    stderr_gate.flush_or_abort(&session, started_ok);
    let mut readers = vec![stderr_handle];
    if let Some(stdout_handle) = spawn_output_reader(session.clone(), stdout, "stdout") {
        readers.push(stdout_handle);
    }
    spawn_node_loop(session.clone(), socket, receiver, breakpoints, readers);
    Ok(DebugStartResult {
        ok: true,
        kind: Some("node"),
        error: None,
        session_id: Some(id),
    })
}

pub(super) enum InspectorStream {
    Blocking(TcpStream),
    Async(Arc<tokio::net::TcpStream>),
    Closed,
}

impl InspectorStream {
    fn switch_to_async(&mut self) -> std::io::Result<Arc<tokio::net::TcpStream>> {
        let previous = std::mem::replace(self, InspectorStream::Closed);
        match previous {
            InspectorStream::Blocking(stream) => {
                stream.set_read_timeout(None)?;
                stream.set_write_timeout(None)?;
                stream.set_nonblocking(true)?;
                let async_stream = Arc::new(tokio::net::TcpStream::from_std(stream)?);
                *self = InspectorStream::Async(async_stream.clone());
                Ok(async_stream)
            }
            InspectorStream::Async(stream) => {
                *self = InspectorStream::Async(stream.clone());
                Ok(stream)
            }
            InspectorStream::Closed => Err(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "inspector stream is closed",
            )),
        }
    }
}

impl Read for InspectorStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            InspectorStream::Blocking(stream) => stream.read(buf),
            InspectorStream::Async(stream) => stream.try_read(buf),
            InspectorStream::Closed => Err(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "inspector stream is closed",
            )),
        }
    }
}

impl Write for InspectorStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            InspectorStream::Blocking(stream) => stream.write(buf),
            InspectorStream::Async(stream) => stream.try_write(buf),
            InspectorStream::Closed => Err(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "inspector stream is closed",
            )),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            InspectorStream::Blocking(stream) => stream.flush(),
            InspectorStream::Async(_) | InspectorStream::Closed => Ok(()),
        }
    }
}

const INSPECTOR_WRITE_TIMEOUT: Duration = Duration::from_secs(3);

fn spawn_node_loop(
    session: Arc<DebugSession>,
    socket: WebSocket<InspectorStream>,
    receiver: tokio::sync::mpsc::Receiver<NodeRequest>,
    breakpoints: Vec<DebugBreakpoint>,
    readers: Vec<JoinHandle<()>>,
) {
    let _ = spawn_node_loop_with_max_age(
        session,
        socket,
        receiver,
        breakpoints,
        readers,
        MAX_SESSION_AGE,
    );
}

fn teardown_node_init_failure(session: &Arc<DebugSession>, readers: Vec<JoinHandle<()>>) {
    emit_event(
        session,
        json!({ "event": "error", "messageKey": "debugger.initFailed" }),
    );
    session.stopping.store(true, Ordering::SeqCst);
    let code = terminate_child(session);
    join_readers_with_timeout(readers, READER_JOIN_TIMEOUT);
    emit_exit_once(session, code);
    remove_session(session);
}

pub(super) fn spawn_node_loop_with_max_age(
    session: Arc<DebugSession>,
    mut socket: WebSocket<InspectorStream>,
    mut receiver: tokio::sync::mpsc::Receiver<NodeRequest>,
    breakpoints: Vec<DebugBreakpoint>,
    readers: Vec<JoinHandle<()>>,
    max_age: Duration,
) -> Option<JoinHandle<()>> {
    let session_id = session.id.clone();
    match std::thread::Builder::new()
        .name(format!("node-inspector-{session_id}"))
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_io()
                .enable_time()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    log::error!(
                        "failed to start node inspector async runtime for session {}: {error}",
                        session.id
                    );
                    teardown_node_init_failure(&session, readers);
                    return;
                }
            };

            runtime.block_on(async move {
                let async_stream = match socket.get_mut().switch_to_async() {
                    Ok(stream) => stream,
                    Err(error) => {
                        log::error!(
                            "failed to switch node inspector socket to async for session {}: {error}",
                            session.id
                        );
                        teardown_node_init_failure(&session, readers);
                        return;
                    }
                };

                let mut command_id = 0_u64;
                let mut pending_evaluations = PendingNodeEvaluations::new(
                    MAX_PENDING_NODE_EVALUATIONS,
                    NODE_EVALUATION_TIMEOUT,
                );
                let mut pending_breakpoints: HashMap<u64, (String, u32)> = HashMap::new();
                let mut top_call_frame: Option<String> = None;
                let mut startup_pause = true;
                if send_cdp_async(
                    &mut socket,
                    &async_stream,
                    &mut command_id,
                    "Debugger.enable",
                    json!({}),
                )
                .await
                .is_err()
                    || send_cdp_async(
                        &mut socket,
                        &async_stream,
                        &mut command_id,
                        "Runtime.enable",
                        json!({}),
                    )
                    .await
                    .is_err()
                {
                    teardown_node_init_failure(&session, readers);
                    return;
                }
                let file_url = url::Url::from_file_path(&session.inspector_path)
                    .ok()
                    .map(|url| url.to_string())
                    .unwrap_or_else(|| session.file_path.to_string_lossy().into_owned());
                for breakpoint in &breakpoints {
                    if let Ok(id) = send_cdp_async(
                        &mut socket,
                        &async_stream,
                        &mut command_id,
                        "Debugger.setBreakpointByUrl",
                        json!({ "lineNumber": breakpoint.line.saturating_sub(1), "url": file_url }),
                    )
                    .await
                    {
                        pending_breakpoints
                            .insert(id, (breakpoint.file.clone(), breakpoint.line));
                    }
                }
                let _ = send_cdp_async(
                    &mut socket,
                    &async_stream,
                    &mut command_id,
                    "Runtime.runIfWaitingForDebugger",
                    json!({}),
                )
                .await;

                let (child_exit_tx, mut child_exit_rx) =
                    tokio::sync::oneshot::channel::<std::io::Result<()>>();
                let mut child_waiter_done = false;
                if let Err(error) = spawn_child_exit_waiter(session.clone(), move |result| {
                    let _ = child_exit_tx.send(result);
                }) {
                    log::error!(
                        "failed to start node child exit waiter for session {}: {error}",
                        session.id
                    );
                    child_waiter_done = true;
                }

                let expiry_deadline =
                    tokio::time::Instant::from_std(session.started + max_age);
                let expiry_sleep = tokio::time::sleep_until(expiry_deadline);
                tokio::pin!(expiry_sleep);

                'main: loop {
                    if !pending_evaluations.is_empty() {
                        evict_and_emit_expired_evaluations(
                            &session,
                            &mut pending_evaluations,
                            Instant::now(),
                        );
                    }

                    // Drain any already-buffered WebSocket frames until the
                    // non-blocking stream returns WouldBlock so Tokio's
                    // edge-triggered readability readiness is properly armed.
                    loop {
                        match socket.read() {
                            Ok(Message::Text(text)) => {
                                let Ok(message) = serde_json::from_str::<Value>(&text) else {
                                    continue;
                                };
                                if let Some(id) = message.get("id").and_then(Value::as_u64) {
                                    if let Some(eval_id) = pending_evaluations.remove(id) {
                                        emit_node_evaluation(&session, &eval_id, &message);
                                    }
                                    if let Some((file, requested_line)) =
                                        pending_breakpoints.remove(&id)
                                    {
                                        let line = message
                                            .pointer("/result/locations/0/lineNumber")
                                            .or_else(|| {
                                                message.pointer("/result/actualLocation/lineNumber")
                                            })
                                            .and_then(Value::as_u64)
                                            .map(|line| line + 1)
                                            .unwrap_or(u64::from(requested_line));
                                        emit_event(
                                            &session,
                                            json!({
                                                "event": "breakpoint-verified",
                                                "file": file,
                                                "line": line
                                            }),
                                        );
                                    }
                                    continue;
                                }
                                match message.get("method").and_then(Value::as_str) {
                                    Some("Debugger.paused") => {
                                        let frames = node_frames(
                                            &session.file_path,
                                            &session.inspector_path,
                                            &message,
                                        );
                                        top_call_frame = message
                                            .pointer("/params/callFrames/0/callFrameId")
                                            .and_then(Value::as_str)
                                            .map(ToOwned::to_owned);
                                        if startup_pause {
                                            startup_pause = false;
                                            let _ = send_cdp_async(
                                                &mut socket,
                                                &async_stream,
                                                &mut command_id,
                                                "Debugger.resume",
                                                json!({}),
                                            )
                                            .await;
                                        } else {
                                            let reason = message
                                                .pointer("/params/reason")
                                                .and_then(Value::as_str)
                                                .unwrap_or("breakpoint");
                                            emit_event(
                                                &session,
                                                json!({
                                                    "event": "paused",
                                                    "reason": reason,
                                                    "frames": frames,
                                                    "variables": []
                                                }),
                                            );
                                        }
                                    }
                                    Some("Debugger.resumed") => {
                                        top_call_frame = None;
                                        emit_event(&session, json!({ "event": "resumed" }));
                                    }
                                    Some("Runtime.exceptionThrown") => {
                                        let text = message
                                            .pointer(
                                                "/params/exceptionDetails/exception/description",
                                            )
                                            .or_else(|| {
                                                message.pointer("/params/exceptionDetails/text")
                                            })
                                            .and_then(Value::as_str)
                                            .unwrap_or("Uncaught exception");
                                        emit_event(
                                            &session,
                                            json!({
                                                "event": "output",
                                                "kind": "stderr",
                                                "text": format!("{text}\n")
                                            }),
                                        );
                                    }
                                    _ => {}
                                }
                            }
                            Ok(Message::Ping(value)) => {
                                let _ = send_ws_message(
                                    &mut socket,
                                    &async_stream,
                                    Message::Pong(value),
                                )
                                .await;
                            }
                            Ok(Message::Close(_)) => {
                                log::debug!(
                                    "node inspector socket closed for session {}",
                                    session.id
                                );
                                break 'main;
                            }
                            Ok(_) => {}
                            Err(WebSocketError::Io(error))
                                if error.kind() == std::io::ErrorKind::Interrupted =>
                            {
                                continue;
                            }
                            Err(WebSocketError::Io(error))
                                if matches!(
                                    error.kind(),
                                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                                ) =>
                            {
                                break;
                            }
                            Err(
                                WebSocketError::ConnectionClosed | WebSocketError::AlreadyClosed,
                            ) => {
                                break 'main;
                            }
                            Err(error) => {
                                // wps_10 D1: keep the cause in the backend log even when
                                // the session is stopping and the UI is not notified.
                                log::warn!(
                                    "node inspector socket failed for session {}: {error}",
                                    session.id
                                );
                                if !session.stopping.load(Ordering::SeqCst) {
                                    // wps_10 D2: surface a stable message key to the UI;
                                    // the raw transport error stays in the backend log.
                                    emit_event(
                                        &session,
                                        json!({
                                            "event": "error",
                                            "messageKey": "debugger.connectionLost"
                                        }),
                                    );
                                }
                                break 'main;
                            }
                        }
                    }

                    let eval_deadline = pending_evaluations
                        .next_deadline()
                        .map(tokio::time::Instant::from_std);

                    tokio::select! {
                        biased;
                        request = receiver.recv() => {
                            match request {
                                Some(NodeRequest::Stop) | None => {
                                    let _ = close_ws_async(&mut socket, &async_stream).await;
                                    return;
                                }
                                Some(NodeRequest::Command(command)) => {
                                    let method = match command {
                                        DebugCommand::Continue => "Debugger.resume",
                                        DebugCommand::StepOver => "Debugger.stepOver",
                                        DebugCommand::StepInto => "Debugger.stepInto",
                                        DebugCommand::StepOut => "Debugger.stepOut",
                                    };
                                    let _ = send_cdp_async(
                                        &mut socket,
                                        &async_stream,
                                        &mut command_id,
                                        method,
                                        json!({}),
                                    )
                                    .await;
                                }
                                Some(NodeRequest::Evaluate { expression, id }) => {
                                    let now = Instant::now();
                                    evict_and_emit_expired_evaluations(
                                        &session,
                                        &mut pending_evaluations,
                                        now,
                                    );
                                    if pending_evaluations.is_full() {
                                        let _ = emit_event(
                                            &session,
                                            json!({
                                                "event": "eval-result",
                                                "id": id,
                                                "error": "Too many pending debug evaluations",
                                            }),
                                        );
                                        continue;
                                    }
                                    let (method, params) = if let Some(frame) = &top_call_frame {
                                        (
                                            "Debugger.evaluateOnCallFrame",
                                            json!({
                                                "callFrameId": frame,
                                                "expression": expression,
                                                "silent": true
                                            }),
                                        )
                                    } else {
                                        (
                                            "Runtime.evaluate",
                                            json!({
                                                "expression": expression,
                                                "includeCommandLineAPI": true,
                                                "silent": true
                                            }),
                                        )
                                    };
                                    match send_cdp_async(
                                        &mut socket,
                                        &async_stream,
                                        &mut command_id,
                                        method,
                                        params,
                                    )
                                    .await
                                    {
                                        Ok(command_id) => {
                                            let _ = pending_evaluations.insert(command_id, id, now);
                                        }
                                        Err(error) => {
                                            let _ = emit_event(
                                                &session,
                                                json!({
                                                    "event": "eval-result",
                                                    "id": id,
                                                    "error": error.to_string()
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                        }
                        child_result = &mut child_exit_rx, if !child_waiter_done => {
                            child_waiter_done = true;
                            if let Ok(Err(error)) = child_result {
                                log::warn!(
                                    "node debug child exit wait failed for session {}: {error}",
                                    session.id
                                );
                            }
                            if let Ok(Some(code)) = try_reap_child(&session) {
                                join_readers_with_timeout(readers, READER_JOIN_TIMEOUT);
                                emit_exit_once(&session, code);
                                remove_session(&session);
                                return;
                            }
                        }
                        _ = async {
                            if let Some(deadline) = eval_deadline {
                                tokio::time::sleep_until(deadline).await;
                            }
                        }, if eval_deadline.is_some() => {
                            evict_and_emit_expired_evaluations(
                                &session,
                                &mut pending_evaluations,
                                Instant::now(),
                            );
                        }
                        _ = &mut expiry_sleep => {
                            emit_event(
                                &session,
                                json!({
                                    "event": "error",
                                    "messageKey": "debugger.sessionExpired"
                                }),
                            );
                            if !session.stopping.swap(true, Ordering::SeqCst) {
                                let _ = terminate_child(&session);
                            }
                            break 'main;
                        }
                        readable = async_stream.readable() => {
                            if let Err(error) = readable {
                                log::warn!(
                                    "node inspector socket wait failed for session {}: {error}",
                                    session.id
                                );
                                if !session.stopping.load(Ordering::SeqCst) {
                                    emit_event(
                                        &session,
                                        json!({
                                            "event": "error",
                                            "messageKey": "debugger.connectionLost"
                                        }),
                                    );
                                }
                                break 'main;
                            }
                        }
                    }
                }

                let code = if !session.stopping.swap(true, Ordering::SeqCst) {
                    terminate_child(&session)
                } else {
                    try_reap_child(&session).ok().flatten().flatten()
                };
                join_readers_with_timeout(readers, READER_JOIN_TIMEOUT);
                emit_exit_once(&session, code);
                remove_session(&session);
            });
        }) {
        Ok(handle) => Some(handle),
        Err(error) => {
            // wps_10 D1: spawn failure used to vanish here.
            log::error!(
                "failed to start node inspector loop thread for session {session_id}: {error}"
            );
            None
        }
    }
}

pub(super) fn resolve_local_inspector_addr(url: &str) -> AppResult<std::net::SocketAddr> {
    let parsed = url::Url::parse(url)?;
    if parsed.scheme() != "ws" {
        return Err(AppError::denied("Node Inspector must use a local ws URL"));
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| AppError::invalid("Inspector URL has no port"))?;
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) if ip.is_loopback() => Ok(std::net::SocketAddr::from((ip, port))),
        Some(url::Host::Ipv6(ip)) if ip.is_loopback() => Ok(std::net::SocketAddr::from((ip, port))),
        Some(url::Host::Domain(host)) if host.eq_ignore_ascii_case("localhost") => (host, port)
            .to_socket_addrs()?
            .next()
            .ok_or_else(|| AppError::not_found("Cannot resolve Node Inspector address")),
        Some(_) => Err(AppError::denied("Node Inspector is not local")),
        None => Err(AppError::invalid("Inspector URL has no host")),
    }
}

pub(super) fn connect_inspector(url: &str) -> AppResult<WebSocket<InspectorStream>> {
    let address = resolve_local_inspector_addr(url)?;
    let stream = TcpStream::connect_timeout(&address, Duration::from_secs(3))?;
    // Handshake-only timeouts; cleared when switching to event-driven async I/O.
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    stream.set_write_timeout(Some(Duration::from_secs(3)))?;
    let (socket, _) = client(url, InspectorStream::Blocking(stream))
        .map_err(|error| AppError::new(codes::INSPECTOR_CONNECTION_FAILED, error.to_string()))?;
    Ok(socket)
}

async fn flush_ws_async(
    socket: &mut WebSocket<InspectorStream>,
    stream: &tokio::net::TcpStream,
) -> Result<(), WebSocketError> {
    loop {
        match socket.flush() {
            Ok(()) => return Ok(()),
            Err(WebSocketError::Io(error)) if error.kind() == std::io::ErrorKind::Interrupted => {
                continue;
            }
            Err(WebSocketError::Io(error)) if error.kind() == std::io::ErrorKind::WouldBlock => {
                tokio::time::timeout(INSPECTOR_WRITE_TIMEOUT, stream.writable())
                    .await
                    .map_err(|_| {
                        WebSocketError::Io(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "node inspector socket write timed out",
                        ))
                    })?
                    .map_err(WebSocketError::Io)?;
            }
            Err(error) => return Err(error),
        }
    }
}

async fn send_ws_message(
    socket: &mut WebSocket<InspectorStream>,
    stream: &tokio::net::TcpStream,
    mut message: Message,
) -> Result<(), WebSocketError> {
    loop {
        match socket.write(message) {
            Ok(()) => return flush_ws_async(socket, stream).await,
            Err(WebSocketError::WriteBufferFull(unsent)) => {
                flush_ws_async(socket, stream).await?;
                message = *unsent;
            }
            Err(WebSocketError::Io(error))
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                return flush_ws_async(socket, stream).await;
            }
            Err(error) => return Err(error),
        }
    }
}

async fn close_ws_async(
    socket: &mut WebSocket<InspectorStream>,
    stream: &tokio::net::TcpStream,
) -> Result<(), WebSocketError> {
    match socket.close(None) {
        Ok(()) => flush_ws_async(socket, stream).await,
        Err(WebSocketError::Io(error))
            if matches!(
                error.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
            ) =>
        {
            flush_ws_async(socket, stream).await
        }
        Err(error) => Err(error),
    }
}

async fn send_cdp_async(
    socket: &mut WebSocket<InspectorStream>,
    stream: &tokio::net::TcpStream,
    command_id: &mut u64,
    method: &str,
    params: Value,
) -> Result<u64, WebSocketError> {
    *command_id += 1;
    let id = *command_id;
    send_ws_message(
        socket,
        stream,
        Message::Text(
            json!({ "id": id, "method": method, "params": params })
                .to_string()
                .into(),
        ),
    )
    .await?;
    Ok(id)
}

fn emit_node_evaluation(session: &DebugSession, id: &str, message: &Value) {
    if let Some(error) = message
        .pointer("/error/message")
        .or_else(|| message.pointer("/result/exceptionDetails/exception/description"))
        .or_else(|| message.pointer("/result/exceptionDetails/text"))
        .and_then(Value::as_str)
    {
        emit_event(
            session,
            json!({ "event": "eval-result", "id": id, "error": error }),
        );
        return;
    }
    let value = message
        .pointer("/result/result")
        .map(cdp_remote_value)
        .unwrap_or_else(|| "undefined".into());
    emit_event(
        session,
        json!({ "event": "eval-result", "id": id, "result": value }),
    );
}

fn cdp_remote_value(value: &Value) -> String {
    value
        .get("value")
        .map(|value| match value {
            Value::String(value) => value.clone(),
            value => value.to_string(),
        })
        .or_else(|| {
            value
                .get("unserializableValue")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .or_else(|| {
            value
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| "undefined".into())
}

pub(super) fn node_frames(
    original_file: &Path,
    inspector_file: &Path,
    message: &Value,
) -> Vec<Value> {
    message
        .pointer("/params/callFrames")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, frame)| {
            let raw_url = frame.get("url").and_then(Value::as_str).unwrap_or_default();
            let resolved = url::Url::parse(raw_url)
                .ok()
                .and_then(|url| url.to_file_path().ok());
            let file = if raw_url.is_empty()
                || resolved.as_deref().is_some_and(|path| path == inspector_file)
            {
                original_file.to_string_lossy().into_owned()
            } else {
                resolved
                    .map(|path| path.to_string_lossy().into_owned())
                    .unwrap_or_else(|| raw_url.to_owned())
            };
            json!({
                "index": index,
                "name": frame.get("functionName").and_then(Value::as_str).filter(|name| !name.is_empty()).unwrap_or("(anonymous)"),
                "file": file,
                "line": frame.pointer("/location/lineNumber").and_then(Value::as_u64).unwrap_or(0) + 1,
                "column": frame.pointer("/location/columnNumber").and_then(Value::as_u64).unwrap_or(0) + 1,
            })
        })
        .collect()
}

pub(super) fn is_node_transpile_extension(extension: &str) -> bool {
    matches!(extension, "ts" | "tsx" | "jsx")
}

pub(super) fn read_inspector_stderr_line(
    reader: &mut impl BufRead,
    remaining: usize,
    line: &mut Vec<u8>,
) -> std::io::Result<usize> {
    // A byte beyond the cap distinguishes exact exhaustion from EOF.
    reader
        .take(remaining.saturating_add(1) as u64)
        .read_until(b'\n', line)
}

pub(super) fn inspector_url(line: &str) -> Option<String> {
    let start = line.find("ws://")?;
    let value = line[start..]
        .split_whitespace()
        .next()?
        .trim_end_matches(&['.', ',', ')', ']'][..]);
    url::Url::parse(value).ok()?;
    Some(value.to_owned())
}

fn is_inspector_boilerplate(line: &str) -> bool {
    line.starts_with("Debugger listening on")
        || line.starts_with("For help, see:")
        || line == "Debugger attached."
        || line.starts_with("Waiting for the debugger to disconnect")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_node_request_channel_rejects_full_and_disconnected_senders() {
        let (sender, receiver) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
        for index in 0..NODE_REQUEST_QUEUE_CAPACITY {
            try_send_node_request(
                &sender,
                NodeRequest::Evaluate {
                    expression: format!("1 + {index}"),
                    id: format!("eval-{index}"),
                },
            )
            .expect("queue should accept requests up to capacity");
        }

        let cmd_error =
            try_send_node_request(&sender, NodeRequest::Command(DebugCommand::Continue))
                .unwrap_err();
        assert_eq!(cmd_error.code, codes::DEBUGGER_BUSY);

        let eval_error = try_send_node_request(
            &sender,
            NodeRequest::Evaluate {
                expression: "42".into(),
                id: "eval-overflow".into(),
            },
        )
        .unwrap_err();
        assert_eq!(eval_error.code, codes::DEBUGGER_BUSY);

        drop(receiver);
        let ended_error =
            try_send_node_request(&sender, NodeRequest::Command(DebugCommand::StepOver))
                .unwrap_err();
        assert_eq!(ended_error.code, codes::SESSION_ENDED);
    }

    #[test]
    fn stop_session_terminates_child_even_when_node_channel_is_full() {
        let (sender, _receiver) = tokio::sync::mpsc::channel(1);
        sender
            .try_send(NodeRequest::Command(DebugCommand::Continue))
            .expect("fill bounded channel");
        let (channel, events) = super::super::tests::capturing_channel();
        let session = super::super::tests::test_session_with_channel(
            "test-node-full-stop",
            "full-stop-session",
            super::super::tests::spawn_test_child(),
            channel,
            DebugControl::Node(sender),
        );

        stop_session(&session);
        assert!(session.stopping.load(Ordering::SeqCst));
        assert!(
            try_reap_child(&session).unwrap().is_some(),
            "stop_session must still terminate the child when the request channel is full"
        );
        assert!(
            events.lock().iter().any(|event| event["event"] == "exit"),
            "stop_session must still emit an exit event when the request channel is full"
        );
    }

    #[test]
    fn pending_evaluations_enforces_in_flight_cap() {
        let mut pending =
            PendingNodeEvaluations::new(MAX_PENDING_NODE_EVALUATIONS, NODE_EVALUATION_TIMEOUT);
        let now = Instant::now();

        for i in 0..MAX_PENDING_NODE_EVALUATIONS {
            assert!(pending.insert(i as u64, format!("eval-{i}"), now));
        }
        assert!(pending.is_full());
        assert_eq!(pending.len(), MAX_PENDING_NODE_EVALUATIONS);
        assert!(!pending.insert(
            MAX_PENDING_NODE_EVALUATIONS as u64,
            "eval-overflow".into(),
            now
        ));
        assert_eq!(pending.len(), MAX_PENDING_NODE_EVALUATIONS);

        assert_eq!(pending.remove(0), Some("eval-0".into()));
        assert!(!pending.is_full());
        assert!(pending.insert(
            MAX_PENDING_NODE_EVALUATIONS as u64,
            "eval-after-free".into(),
            now
        ));
        assert_eq!(pending.len(), MAX_PENDING_NODE_EVALUATIONS);
    }

    #[test]
    fn pending_evaluations_evicts_timed_out_entries_and_emits_error_events() {
        let (sender, _receiver) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
        let (channel, events) = super::super::tests::capturing_channel();
        let session = super::super::tests::test_session_with_channel(
            "test-node-eval-timeout",
            "eval-timeout-session",
            super::super::tests::spawn_test_child(),
            channel,
            DebugControl::Node(sender),
        );

        let mut pending =
            PendingNodeEvaluations::new(MAX_PENDING_NODE_EVALUATIONS, NODE_EVALUATION_TIMEOUT);
        let base = Instant::now();
        assert_eq!(pending.next_deadline(), None);
        assert!(pending.insert(1, "stale-1".into(), base));
        assert!(pending.insert(2, "stale-2".into(), base));
        assert!(pending.insert(3, "fresh-3".into(), base + Duration::from_secs(20)));
        assert_eq!(
            pending.next_deadline(),
            Some(base + NODE_EVALUATION_TIMEOUT)
        );

        let evicted = evict_and_emit_expired_evaluations(
            &session,
            &mut pending,
            base + NODE_EVALUATION_TIMEOUT,
        );
        assert_eq!(evicted, 2);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending.remove(3), Some("fresh-3".into()));

        let recorded = events.lock();
        let mut timed_out_ids: Vec<&str> = recorded
            .iter()
            .filter(|event| event["event"] == "eval-result" && event["error"].is_string())
            .filter_map(|event| event["id"].as_str())
            .collect();
        timed_out_ids.sort_unstable();
        assert_eq!(timed_out_ids, vec!["stale-1", "stale-2"]);
        drop(recorded);

        stop_session(&session);
    }

    #[test]
    fn run_bounded_transpile_kills_hung_process_tree_on_timeout() {
        let mut command = if cfg!(windows) {
            let mut cmd = Command::new("cmd");
            cmd.args(["/C", "ping -n 30 127.0.0.1 >nul"]);
            cmd
        } else {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "sleep 30 & wait"]);
            cmd
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let started = Instant::now();
        let error = run_bounded_transpile(
            &mut command,
            Duration::from_millis(150),
            ESBUILD_STDERR_LIMIT_BYTES,
        )
        .unwrap_err();
        assert_eq!(error.code, codes::DEBUG_TRANSPILE_FAILED);
        assert!(
            error.message.contains("timed out"),
            "unexpected timeout error message: {}",
            error.message
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "hung transpile must terminate promptly after timeout"
        );
    }

    #[test]
    fn run_bounded_transpile_caps_oversized_stderr() {
        let mut command = if cfg!(windows) {
            let mut cmd = Command::new("powershell");
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::Error.Write('x' * 4096); exit 1",
            ]);
            cmd
        } else {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "head -c 4096 /dev/zero | tr '\\0' 'x' >&2; exit 1"]);
            cmd
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let stderr_cap = 256;
        let error =
            run_bounded_transpile(&mut command, Duration::from_secs(5), stderr_cap).unwrap_err();
        assert_eq!(error.code, codes::DEBUG_TRANSPILE_FAILED);
        assert_eq!(error.message.len(), stderr_cap);
        assert!(error.message.bytes().all(|b| b == b'x'));
    }

    #[test]
    fn unregistered_node_child_drop_terminates_and_reaps_child_and_aborts_gate() {
        #[cfg(windows)]
        let mut command = {
            let mut command = Command::new("cmd.exe");
            command.args(["/D", "/C", "ping -n 6 127.0.0.1 >NUL"]);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "sleep 5"]);
            command
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        reaper::configure_std_process_group(&mut command);
        let child = command.spawn().unwrap();
        let pid = child.id();
        reaper::bind_std_child(&child);

        let stderr_gate = NodeStderrGate::new();
        let mut guard = UnregisteredNodeChild::new(child, pid, "unregistered-drop-test");
        guard.set_stderr_gate(stderr_gate.clone());
        let mut stdout = guard.child_mut().stdout.take().expect("piped stdout");

        let started = Instant::now();
        drop(guard);

        assert!(
            matches!(stderr_gate.deliver("late"), StderrDelivery::Aborted),
            "dropping UnregisteredNodeChild must abort its stderr gate"
        );
        let mut buf = [0_u8; 16];
        assert_eq!(
            stdout.read(&mut buf).unwrap(),
            0,
            "child stdout must hit EOF once UnregisteredNodeChild terminates the child"
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "child must be terminated immediately rather than sleeping to completion"
        );
        #[cfg(unix)]
        {
            let mut status: libc::c_int = 0;
            let rc = unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) };
            assert_eq!(
                rc, -1,
                "child must already be reaped by UnregisteredNodeChild::drop"
            );
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ECHILD)
            );
        }
    }

    #[test]
    fn unregistered_node_child_into_child_transfers_ownership_without_killing() {
        let child = super::super::tests::spawn_test_child();
        let pid = child.id();
        let stderr_gate = NodeStderrGate::new();
        let mut guard = UnregisteredNodeChild::new(child, pid, "unregistered-transfer-test");
        guard.set_stderr_gate(stderr_gate.clone());

        let mut transferred = guard.into_child();
        assert!(
            matches!(stderr_gate.deliver("buffered"), StderrDelivery::Buffered),
            "into_child must not abort the stderr gate"
        );
        assert!(
            transferred.try_wait().unwrap().is_none(),
            "into_child must leave the child running"
        );

        reaper::terminate_process_tree_sync(Some(pid));
        let _ = transferred.kill();
        let _ = transferred.wait();
    }

    #[test]
    fn teardown_node_init_failure_emits_events_joins_readers_and_removes_session() {
        let (sender, _receiver) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
        let (channel, events) = super::super::tests::capturing_channel();
        let session = super::super::tests::test_session_with_channel(
            "test-node-init-teardown",
            "init-teardown-session",
            super::super::tests::spawn_test_child(),
            channel,
            DebugControl::Node(sender),
        );
        sessions().lock().insert(
            session_key(&session.window_label, &session.id),
            session.clone(),
        );

        let reader_finished = Arc::new(AtomicBool::new(false));
        let reader_finished_flag = reader_finished.clone();
        let reader_session = session.clone();
        let reader = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            emit_event(
                &reader_session,
                json!({ "event": "output", "kind": "stderr", "text": "drained\n" }),
            );
            reader_finished_flag.store(true, Ordering::SeqCst);
        });

        teardown_node_init_failure(&session, vec![reader]);

        assert!(session.stopping.load(Ordering::SeqCst));
        assert!(reader_finished.load(Ordering::SeqCst));
        assert!(
            try_reap_child(&session).unwrap().is_some(),
            "teardown_node_init_failure must terminate and reap the child"
        );
        assert!(
            find_session(&session.window_label, &session.id).is_none(),
            "teardown_node_init_failure must remove the session from the active table"
        );

        let recorded = events.lock();
        let event_names: Vec<&str> = recorded
            .iter()
            .filter_map(|event| event["event"].as_str())
            .collect();
        assert_eq!(
            event_names,
            vec!["error", "output", "exit"],
            "teardown must emit initFailed error, drain readers, then emit exit"
        );
        assert_eq!(recorded[0]["messageKey"], "debugger.initFailed");
    }
}
