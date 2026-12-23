use super::*;

pub(super) fn spawn_output_reader(
    session: Arc<DebugSession>,
    mut reader: impl Read + Send + 'static,
    kind: &'static str,
) {
    let session_id = session.id.clone();
    // wps_10 D1: a failed spawn used to be discarded via `.ok()`.
    if let Err(spawn_error) = std::thread::Builder::new()
        .name(format!("debug-{kind}-{session_id}"))
        .spawn(move || {
            let mut bytes = [0_u8; 8192];
            let mut decoder = OutputUtf8::default();
            loop {
                let count = match reader.read(&mut bytes) {
                    Ok(0) => {
                        log::debug!("debug {kind} reader reached EOF for session {}", session.id);
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        log::warn!(
                            "debug {kind} reader failed for session {}: {error}",
                            session.id
                        );
                        break;
                    }
                    Ok(count) => count,
                };
                let previous = session.output_bytes.fetch_add(count, Ordering::Relaxed);
                if previous >= OUTPUT_LIMIT_BYTES {
                    log::warn!(
                        "debug {kind} output limit reached, ending reader for session {}",
                        session.id
                    );
                    break;
                }
                let keep = count.min(OUTPUT_LIMIT_BYTES - previous);
                let mut text = String::new();
                decoder.append(&bytes[..keep], &mut text);
                if keep < count {
                    decoder.finish(&mut text);
                }
                if !text.is_empty() {
                    emit_event(
                        &session,
                        json!({ "event": "output", "kind": kind, "text": text }),
                    );
                }
                if keep < count {
                    emit_event(
                        &session,
                        json!({ "event": "error", "messageKey": "debugger.outputLimit" }),
                    );
                    if !session.stopping.swap(true, Ordering::SeqCst) {
                        reaper::terminate_process_tree_sync(Some(session.pid));
                    }
                    break;
                }
            }
            let mut tail = String::new();
            decoder.finish(&mut tail);
            if !tail.is_empty() {
                emit_event(
                    &session,
                    json!({ "event": "output", "kind": kind, "text": tail }),
                );
            }
        })
    {
        log::error!(
            "failed to start debug {kind} reader thread for session {session_id}: {spawn_error}"
        );
    }
}

pub(super) fn spawn_child_monitor(session: Arc<DebugSession>) {
    let session_id = session.id.clone();
    // wps_10 D1: monitor spawn failures must not be swallowed.
    if let Err(spawn_error) = std::thread::Builder::new()
        .name(format!("debug-monitor-{session_id}"))
        .spawn(move || loop {
            // See the inspector thread's reap site: stop sibling signaling
            // before the kernel can recycle the PID (wps_02 D-11).
            session.stopping.store(true, Ordering::SeqCst);
            match session.child.lock().try_wait() {
                Ok(Some(status)) => {
                    emit_exit_once(&session, status.code());
                    remove_session(&session);
                    return;
                }
                Ok(None) => {
                    session.stopping.store(false, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(error) => {
                    // wps_10 D1: keep the OS error in the backend log.
                    log::warn!(
                        "debug child try_wait failed for session {}: {error}",
                        session.id
                    );
                    // wps_10 D2: raw error text no longer crosses into the UI;
                    // it resolves a stable messageKey client-side.
                    emit_event(
                        &session,
                        json!({ "event": "error", "messageKey": "debugger.monitorFailed" }),
                    );
                    remove_session(&session);
                    return;
                }
            }
            if session.started.elapsed() >= MAX_SESSION_AGE {
                emit_event(
                    &session,
                    json!({ "event": "error", "messageKey": "debugger.sessionExpired" }),
                );
                if !session.stopping.swap(true, Ordering::SeqCst) {
                    reaper::terminate_process_tree_sync(Some(session.pid));
                    if let Err(error) = session.child.lock().kill() {
                        log::debug!(
                            "kill after debug session expiry failed for session {}: {error}",
                            session.id
                        );
                    }
                }
            }
        })
    {
        log::error!(
            "failed to start debug child monitor thread for session {session_id}: {spawn_error}"
        );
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

/// Send a debug-session frame. Send failures (webview gone/stalled) are
/// intentionally ignored: the event rate is inherently bounded — every frame
/// is charged against the 4 MiB session output cap and reader buffers are at
/// least 4 KiB, so at most ~1024 frames can ever be produced per session —
/// and the session reaps at MAX_SESSION_AGE (wps_02 D-6, dev-only surface).
pub(super) fn emit_event(session: &DebugSession, mut event: Value) {
    if let Some(object) = event.as_object_mut() {
        object.insert("sessionId".into(), Value::String(session.id.clone()));
        object.insert(
            "windowLabel".into(),
            Value::String(session.window_label.clone()),
        );
    }
    let _ = session.events.send(event);
}

pub(super) fn emit_raw(
    events: &Channel<Value>,
    session_id: &str,
    window_label: &str,
    mut event: Value,
) {
    if let Some(object) = event.as_object_mut() {
        object.insert("sessionId".into(), Value::String(session_id.to_owned()));
        object.insert("windowLabel".into(), Value::String(window_label.to_owned()));
    }
    let _ = events.send(event);
}

pub(super) fn emit_exit_once(session: &DebugSession, code: Option<i32>) {
    if !session.exit_emitted.swap(true, Ordering::SeqCst) {
        emit_event(session, json!({ "event": "exit", "code": code }));
    }
}

pub(super) fn remove_session(session: &DebugSession) {
    let key = session_key(&session.window_label, &session.id);
    let mut active = sessions().lock();
    if active
        .get(&key)
        .is_some_and(|candidate| candidate.id == session.id)
    {
        active.remove(&key);
    }
}
