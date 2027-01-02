use super::*;
use std::sync::mpsc::RecvTimeoutError;
use std::thread::JoinHandle;

pub(super) const COALESCE_WINDOW: Duration = Duration::from_millis(8);
pub(super) const MAX_COALESCE_BYTES: usize = 16 * 1024;
pub(super) const READER_JOIN_TIMEOUT: Duration = Duration::from_millis(500);

pub(super) fn join_readers_with_timeout(mut readers: Vec<JoinHandle<()>>, timeout: Duration) {
    if readers.is_empty() {
        return;
    }
    let deadline = Instant::now() + timeout;
    loop {
        let mut idx = 0;
        while idx < readers.len() {
            if readers[idx].is_finished() {
                let handle = readers.swap_remove(idx);
                let _ = handle.join();
            } else {
                idx += 1;
            }
        }
        if readers.is_empty() {
            return;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            log::warn!(
                "timed out waiting {}ms for {} debugger reader thread(s) to drain before exit",
                timeout.as_millis(),
                readers.len()
            );
            return;
        };
        std::thread::sleep(remaining.min(Duration::from_millis(5)));
    }
}

pub(super) fn abort_session_from_reader(session: &DebugSession) {
    if !session.stopping.swap(true, Ordering::SeqCst) {
        if let DebugControl::Node(sender) = &session.control {
            let _ = sender.try_send(NodeRequest::Stop);
        }
        let _ = terminate_child(session);
        session.child_exit.notify_stopped();
    }
    remove_session(session);
}

fn fail_monitor_session(session: &DebugSession, readers: Vec<JoinHandle<()>>) {
    emit_event(
        session,
        json!({ "event": "error", "messageKey": "debugger.monitorFailed" }),
    );
    session.stopping.store(true, Ordering::SeqCst);
    let code = terminate_child(session);
    join_readers_with_timeout(readers, READER_JOIN_TIMEOUT);
    session.child_exit.mark_readers_drained();
    emit_exit_once(session, code);
    remove_session(session);
}

pub(super) fn spawn_output_reader(
    session: Arc<DebugSession>,
    mut reader: impl Read + Send + 'static,
    kind: &'static str,
) -> Option<JoinHandle<()>> {
    let session_id = session.id.clone();
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
    let pump_session_id = session_id.clone();
    if let Err(spawn_error) = std::thread::Builder::new()
        .name(format!("debug-{kind}-pump-{session_id}"))
        .spawn(move || {
            let mut bytes = [0_u8; 8192];
            loop {
                match reader.read(&mut bytes) {
                    Ok(0) => {
                        log::debug!(
                            "debug {kind} reader reached EOF for session {pump_session_id}"
                        );
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        log::warn!(
                            "debug {kind} reader failed for session {pump_session_id}: {error}"
                        );
                        break;
                    }
                    Ok(count) => {
                        if tx.send(bytes[..count].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        })
    {
        log::error!(
            "failed to start debug {kind} pump thread for session {session_id}: {spawn_error}"
        );
        return None;
    }

    // wps_10 D1: a failed spawn used to be discarded via `.ok()`.
    match std::thread::Builder::new()
        .name(format!("debug-{kind}-{session_id}"))
        .spawn(move || {
            let mut decoder = OutputUtf8::default();
            let mut channel_closed = false;
            let mut over_limit = false;

            let append_chunk = |chunk: &[u8],
                                decoder: &mut OutputUtf8,
                                batch: &mut String,
                                limit_hit: &mut bool,
                                already_over: &mut bool| {
                let count = chunk.len();
                let previous = session.output_bytes.fetch_add(count, Ordering::Relaxed);
                if previous >= OUTPUT_LIMIT_BYTES {
                    log::warn!(
                        "debug {kind} output limit reached, ending reader for session {}",
                        session.id
                    );
                    *already_over = true;
                    return;
                }
                let keep = count.min(OUTPUT_LIMIT_BYTES - previous);
                decoder.append(&chunk[..keep], batch);
                if keep < count {
                    decoder.finish(batch);
                    *limit_hit = true;
                }
            };

            while let Ok(first) = rx.recv() {
                let mut batch = String::new();
                let mut already_over = false;
                let mut eof = false;

                append_chunk(
                    &first,
                    &mut decoder,
                    &mut batch,
                    &mut over_limit,
                    &mut already_over,
                );

                if !already_over && !over_limit {
                    let deadline = Instant::now() + COALESCE_WINDOW;
                    while batch.len() < MAX_COALESCE_BYTES {
                        let Some(remaining) = deadline.checked_duration_since(Instant::now())
                        else {
                            break;
                        };
                        match rx.recv_timeout(remaining) {
                            Ok(chunk) => {
                                append_chunk(
                                    &chunk,
                                    &mut decoder,
                                    &mut batch,
                                    &mut over_limit,
                                    &mut already_over,
                                );
                                if already_over || over_limit {
                                    break;
                                }
                            }
                            Err(RecvTimeoutError::Timeout) => break,
                            Err(RecvTimeoutError::Disconnected) => {
                                eof = true;
                                break;
                            }
                        }
                    }
                }

                if !batch.is_empty()
                    && !emit_event(
                        &session,
                        json!({ "event": "output", "kind": kind, "text": batch }),
                    )
                {
                    log::warn!(
                        "debug {kind} reader stopping after event channel send failure for session {}",
                        session.id
                    );
                    channel_closed = true;
                    abort_session_from_reader(&session);
                    break;
                }

                if over_limit {
                    let _ = emit_event(
                        &session,
                        json!({ "event": "error", "messageKey": "debugger.outputLimit" }),
                    );
                    if !session.stopping.swap(true, Ordering::SeqCst) {
                        let _ = terminate_child(&session);
                    }
                    break;
                }

                if already_over || eof {
                    break;
                }
            }

            if !channel_closed && !over_limit {
                let mut tail = String::new();
                decoder.finish(&mut tail);
                if !tail.is_empty()
                    && !emit_event(
                        &session,
                        json!({ "event": "output", "kind": kind, "text": tail }),
                    )
                {
                    log::warn!(
                        "debug {kind} reader failed to flush trailing output for session {}",
                        session.id
                    );
                    abort_session_from_reader(&session);
                }
            }
        }) {
        Ok(handle) => Some(handle),
        Err(spawn_error) => {
            log::error!(
                "failed to start debug {kind} reader thread for session {session_id}: {spawn_error}"
            );
            None
        }
    }
}

#[cfg(unix)]
fn wait_for_child_exit_blocking(pid: u32) -> std::io::Result<()> {
    let id = pid as libc::id_t;
    loop {
        let mut siginfo: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                id,
                &mut siginfo as *mut libc::siginfo_t,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if rc == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINTR) => continue,
            // ECHILD means the child was already reaped (e.g. by terminate_child).
            Some(libc::ECHILD) => return Ok(()),
            _ => return Err(error),
        }
    }
}

#[cfg(windows)]
struct OwnedChildHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for OwnedChildHandle {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn duplicate_child_handle(child: &Child) -> std::io::Result<OwnedChildHandle> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let mut dup: HANDLE = 0;
    let ok = unsafe {
        let process = GetCurrentProcess();
        DuplicateHandle(
            process,
            child.as_raw_handle() as HANDLE,
            process,
            &mut dup,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(OwnedChildHandle(dup))
}

#[cfg(windows)]
fn wait_for_child_handle_blocking(handle: OwnedChildHandle) -> std::io::Result<()> {
    use windows_sys::Win32::Foundation::WAIT_FAILED;
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};

    let result = unsafe { WaitForSingleObject(handle.0, INFINITE) };
    if result == WAIT_FAILED {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Spawn a dedicated OS-blocking waiter that signals `on_exit` once the debug
/// child terminates without reaping it (preserving PID-reuse safety).
pub(super) fn spawn_child_exit_waiter(
    session: Arc<DebugSession>,
    on_exit: impl FnOnce(std::io::Result<()>) + Send + 'static,
) -> std::io::Result<()> {
    let session_id = session.id.clone();
    #[cfg(unix)]
    {
        {
            let guard = session.child.lock();
            if guard.exited {
                drop(guard);
                on_exit(Ok(()));
                return Ok(());
            }
        }
        let pid = session.pid;
        std::thread::Builder::new()
            .name(format!("debug-child-wait-{session_id}"))
            .spawn(move || {
                let result = wait_for_child_exit_blocking(pid);
                on_exit(result);
            })?;
        Ok(())
    }
    #[cfg(windows)]
    {
        let dup_handle = {
            let guard = session.child.lock();
            if guard.exited {
                drop(guard);
                on_exit(Ok(()));
                return Ok(());
            }
            duplicate_child_handle(&guard.child)?
        };
        std::thread::Builder::new()
            .name(format!("debug-child-wait-{session_id}"))
            .spawn(move || {
                let result = wait_for_child_handle_blocking(dup_handle);
                on_exit(result);
            })?;
        Ok(())
    }
}

pub(super) fn spawn_child_monitor(
    session: Arc<DebugSession>,
    readers: Vec<JoinHandle<()>>,
) -> Option<JoinHandle<()>> {
    spawn_child_monitor_with_max_age(session, readers, MAX_SESSION_AGE)
}

pub(super) fn spawn_child_monitor_with_max_age(
    session: Arc<DebugSession>,
    readers: Vec<JoinHandle<()>>,
    max_age: Duration,
) -> Option<JoinHandle<()>> {
    let session_id = session.id.clone();
    let attach_notifier = session.child_exit.clone();
    attach_notifier.mark_monitor_attached();
    // wps_10 D1: monitor spawn failures must not be swallowed.
    match std::thread::Builder::new()
        .name(format!("debug-monitor-{session_id}"))
        .spawn(move || {
            let deadline = session.started + max_age;
            let notifier = session.child_exit.clone();
            let waiter_notifier = notifier.clone();
            if let Err(error) = spawn_child_exit_waiter(session.clone(), move |result| match result
            {
                Ok(()) => waiter_notifier.notify_exited(),
                Err(wait_error) => waiter_notifier.notify_error(wait_error.to_string()),
            }) {
                log::error!(
                    "failed to start debug child exit waiter for session {}: {error}",
                    session.id
                );
                fail_monitor_session(&session, readers);
                return;
            }

            loop {
                match try_reap_child(&session) {
                    Ok(Some(code)) => {
                        join_readers_with_timeout(readers, READER_JOIN_TIMEOUT);
                        notifier.mark_readers_drained();
                        emit_exit_once(&session, code);
                        remove_session(&session);
                        return;
                    }
                    Ok(None) => {}
                    Err(error) => {
                        // wps_10 D1: keep the OS error in the backend log.
                        log::warn!(
                            "debug child try_wait failed for session {}: {error}",
                            session.id
                        );
                        // wps_10 D2: raw error text no longer crosses into the UI;
                        // it resolves a stable messageKey client-side.
                        fail_monitor_session(&session, readers);
                        return;
                    }
                }
                if Instant::now() >= deadline {
                    emit_event(
                        &session,
                        json!({ "event": "error", "messageKey": "debugger.sessionExpired" }),
                    );
                    let code = if !session.stopping.swap(true, Ordering::SeqCst) {
                        terminate_child(&session)
                    } else {
                        try_reap_child(&session).ok().flatten().flatten()
                    };
                    join_readers_with_timeout(readers, READER_JOIN_TIMEOUT);
                    notifier.mark_readers_drained();
                    emit_exit_once(&session, code);
                    remove_session(&session);
                    return;
                }
                let mut state = notifier.state.lock();
                if let Some(wait_error) = state.wait_error.take() {
                    drop(state);
                    log::warn!(
                        "debug child exit wait failed for session {}: {wait_error}",
                        session.id
                    );
                    fail_monitor_session(&session, readers);
                    return;
                }
                if !state.exited && !state.stopped {
                    notifier.condvar.wait_until(&mut state, deadline);
                } else {
                    // Clear latches before looping so if the child is still
                    // finalizing we wait on the next event rather than spinning.
                    state.exited = false;
                    state.stopped = false;
                }
            }
        }) {
        Ok(handle) => Some(handle),
        Err(spawn_error) => {
            attach_notifier.clear_monitor_attached();
            log::error!(
                "failed to start debug child monitor thread for session {session_id}: {spawn_error}"
            );
            None
        }
    }
}

pub(super) fn program_output(lines: &[String]) -> String {
    lines
        .iter()
        .filter(|line| parse_pdb_frame(line).is_none() && !line.trim().starts_with("->"))
        .cloned()
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn frame_value(frame: &PdbFrame) -> Value {
    json!({
        "index": 0,
        "name": frame.name,
        "file": frame.file,
        "line": frame.line,
        "column": 1,
    })
}

pub(super) fn breakpoint_key(file: &str, line: u32) -> String {
    let path = if cfg!(windows) {
        file.to_ascii_lowercase()
    } else {
        file.to_owned()
    };
    format!("{path}:{line}")
}

pub(super) fn write_line(stdin: &Arc<Mutex<ChildStdin>>, line: &str) -> AppResult<()> {
    let mut stdin = stdin.lock();
    writeln!(stdin, "{line}")?;
    stdin.flush()?;
    Ok(())
}

/// Send a debug-session frame after rewriting integers outside the JavaScript
/// safe-integer range into decimal strings. Returns `false` if the IPC channel
/// is closed or fails so reader loops can stop immediately.
pub(super) fn emit_event(session: &DebugSession, event: Value) -> bool {
    emit_raw(&session.events, &session.id, &session.window_label, event)
}

pub(super) fn emit_raw(
    events: &Channel<Value>,
    session_id: &str,
    window_label: &str,
    mut event: Value,
) -> bool {
    if let Some(object) = event.as_object_mut() {
        object.insert("sessionId".into(), Value::String(session_id.to_owned()));
        object.insert("windowLabel".into(), Value::String(window_label.to_owned()));
    }
    let sanitized = crate::serde_util::stringify_unsafe_ints(event);
    match events.send(sanitized) {
        Ok(()) => true,
        Err(error) => {
            log::warn!("failed to send debug event for session {session_id}: {error}");
            false
        }
    }
}

pub(super) fn emit_exit_once(session: &DebugSession, code: Option<i32>) -> bool {
    if !session.exit_emitted.swap(true, Ordering::SeqCst) {
        emit_event(session, json!({ "event": "exit", "code": code }))
    } else {
        true
    }
}

pub(super) fn remove_session(session: &DebugSession) {
    let key = session_key(&session.window_label, &session.id);
    let mut active = sessions().lock();
    if active
        .get(&key)
        .is_some_and(|candidate| std::ptr::eq(Arc::as_ptr(candidate), session))
    {
        active.remove(&key);
    }
}
