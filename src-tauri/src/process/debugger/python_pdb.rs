use super::*;

pub(super) fn start_python(
    window: WebviewWindow,
    events: Channel<Value>,
    id: String,
    file_path: PathBuf,
    breakpoints: Vec<DebugBreakpoint>,
) -> AppResult<DebugStartResult> {
    let candidates: &[&str] = if cfg!(windows) {
        &["python", "py"]
    } else {
        &["python3", "python"]
    };
    let Some((name, executable)) = candidates
        .iter()
        .find_map(|name| resolve_executable(name).map(|path| (*name, path)))
    else {
        return Ok(start_failure("dependency-missing"));
    };
    let mut command = Command::new(executable);
    let enriched_path = crate::process::env::enriched_path();
    if !enriched_path.is_empty() {
        command.env("PATH", enriched_path);
    }
    if cfg!(windows) && name == "py" {
        command.arg("-3");
    }
    command
        .args(["-u", "-m", "pdb"])
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .arg(&file_path)
        .current_dir(file_path.parent().unwrap_or_else(|| Path::new(".")))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    reaper::configure_std_process_group(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(start_failure("dependency-missing"));
        }
        Err(error) => return Err(AppError::new(codes::DEBUG_START_FAILED, error.to_string())),
    };
    let pid = child.id();
    reaper::bind_std_child(&child);
    let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or_else(|| {
        AppError::internal("Python debugger stdin was not captured")
    })?));
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::internal("Python debugger stdout was not captured"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::internal("Python debugger stderr was not captured"))?;
    let label = window.label().to_owned();
    let session = Arc::new(DebugSession {
        id: id.clone(),
        window_label: label.clone(),
        inspector_path: file_path.clone(),
        file_path,
        _temp_dir: None,
        events,
        child: Mutex::new(DebugChild::new(child)),
        child_exit: Arc::new(ChildExitNotifier::new()),
        pid,
        control: DebugControl::Python {
            stdin,
            parser: Box::new(Mutex::new(PdbParser::new(breakpoints))),
        },
        stopping: AtomicBool::new(false),
        exit_emitted: AtomicBool::new(false),
        output_bytes: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        started: Instant::now(),
    });
    // P8: duplicate check + insert under one lock; loser rolls back its child.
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
        stop_session(&session);
        return Err(error);
    }
    let _ = start_python_io(session, stdout, stderr);
    Ok(DebugStartResult {
        ok: true,
        kind: Some("python"),
        error: None,
        session_id: Some(id),
    })
}

pub(super) fn start_python_io(
    session: Arc<DebugSession>,
    stdout: impl Read + Send + 'static,
    stderr: impl Read + Send + 'static,
) -> Option<std::thread::JoinHandle<()>> {
    emit_event(&session, json!({ "event": "started", "kind": "python" }));
    let mut readers = Vec::new();
    if let Some(handle) = spawn_pdb_reader(session.clone(), stdout) {
        readers.push(handle);
    }
    if let Some(handle) = spawn_output_reader(session.clone(), stderr, "stderr") {
        readers.push(handle);
    }
    spawn_child_monitor(session, readers)
}

pub(super) fn spawn_pdb_reader(
    session: Arc<DebugSession>,
    mut stdout: impl Read + Send + 'static,
) -> Option<std::thread::JoinHandle<()>> {
    let session_id = session.id.clone();
    // wps_10 D1: previously `.ok()` silently swallowed a failed thread spawn.
    match std::thread::Builder::new()
        .name(format!("pdb-reader-{session_id}"))
        .spawn(move || {
            let mut bytes = [0_u8; 4096];
            let mut decoder = OutputUtf8::default();
            loop {
                match stdout.read(&mut bytes) {
                    Ok(0) => {
                        log::debug!("pdb reader reached EOF for session {}", session.id);
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        log::warn!("pdb reader failed for session {}: {error}", session.id);
                        break;
                    }
                    Ok(count) => {
                        let previous = session.output_bytes.fetch_add(count, Ordering::Relaxed);
                        if previous >= OUTPUT_LIMIT_BYTES {
                            if !session.stopping.swap(true, Ordering::SeqCst) {
                                let _ = terminate_child(&session);
                            }
                            break;
                        }
                        let keep = count.min(OUTPUT_LIMIT_BYTES - previous);
                        let mut text = String::new();
                        decoder.append(&bytes[..keep], &mut text);
                        if !process_pdb_chunk(&session, &text) {
                            log::warn!(
                                "pdb reader stopping after event channel send failure for session {}",
                                session.id
                            );
                            if keep < count && !session.stopping.swap(true, Ordering::SeqCst) {
                                let _ = terminate_child(&session);
                            }
                            break;
                        }
                        if keep < count {
                            let _ = emit_event(
                                &session,
                                json!({ "event": "error", "messageKey": "debugger.outputLimit" }),
                            );
                            if !session.stopping.swap(true, Ordering::SeqCst) {
                                let _ = terminate_child(&session);
                            }
                            break;
                        }
                    }
                }
            }
        }) {
        Ok(handle) => Some(handle),
        Err(error) => {
            log::error!("failed to start pdb reader thread for session {session_id}: {error}");
            None
        }
    }
}

fn process_pdb_chunk(session: &Arc<DebugSession>, text: &str) -> bool {
    let DebugControl::Python { stdin, parser } = &session.control else {
        return true;
    };
    let mut commands = Vec::new();
    let mut events = Vec::new();
    {
        let mut parser = parser.lock();
        parser.buffer.push_str(text);
        while let Some(index) = parser.buffer.find("(Pdb) ") {
            let prefix = parser.buffer[..index].to_owned();
            parser.buffer.drain(..index + "(Pdb) ".len());
            parser.pending_lines.extend(
                prefix
                    .lines()
                    .filter(|line| !line.is_empty())
                    .map(ToOwned::to_owned),
            );
            let (next_commands, next_events) = handle_pdb_prompt(&mut parser);
            commands.extend(next_commands);
            events.extend(next_events);
        }
    }
    for command in commands {
        if write_line(stdin, &command).is_err() {
            break;
        }
    }
    for event in events {
        let sent = if event.get("event").and_then(Value::as_str) == Some("exit") {
            let code = event
                .get("code")
                .and_then(Value::as_i64)
                .map(|code| code as i32);
            emit_exit_once(session, code)
        } else {
            emit_event(session, event)
        };
        if !sent {
            return false;
        }
    }
    true
}

pub(super) fn handle_pdb_prompt(parser: &mut PdbParser) -> (Vec<String>, Vec<Value>) {
    let raw = std::mem::take(&mut parser.pending_lines);
    let mut commands = Vec::new();
    let mut events = Vec::new();
    match parser.last_command {
        PdbLastCommand::Start => {
            parser.break_index = 0;
            if let Some(first) = parser.breakpoints.first() {
                parser.last_command = PdbLastCommand::SetBreak;
                commands.push(format!("break {}:{}", first.file, first.line));
            } else {
                parser.last_command = PdbLastCommand::Continue;
                commands.push("continue".into());
            }
        }
        PdbLastCommand::SetBreak => {
            if let Some(current) = parser.breakpoints.get(parser.break_index) {
                if !raw.iter().any(|line| line.contains("Error in argument")) {
                    events.push(json!({
                        "event": "breakpoint-verified",
                        "file": current.file,
                        "line": current.line,
                    }));
                }
            }
            parser.break_index += 1;
            if let Some(next) = parser.breakpoints.get(parser.break_index) {
                commands.push(format!("break {}:{}", next.file, next.line));
            } else {
                parser.last_command = PdbLastCommand::Continue;
                commands.push("continue".into());
            }
        }
        PdbLastCommand::Vars => {
            let paused = parser.pending_paused.take();
            parser.last_command = PdbLastCommand::None;
            if let Some(paused) = paused {
                let body = program_output(&raw)
                    .trim()
                    .chars()
                    .take(8000)
                    .collect::<String>();
                let variables = if body.is_empty() {
                    Vec::new()
                } else {
                    vec![json!({ "name": "locals", "value": body })]
                };
                events.push(json!({
                    "event": "paused",
                    "reason": paused.reason,
                    "frames": [frame_value(&paused.frame)],
                    "variables": variables,
                }));
            }
        }
        PdbLastCommand::Eval => {
            let id = parser.pending_eval.take().unwrap_or_default();
            parser.last_command = PdbLastCommand::None;
            let body = program_output(&raw).trim().to_owned();
            if body.starts_with("***") {
                events.push(json!({ "event": "eval-result", "id": id, "error": body }));
            } else {
                events.push(json!({
                    "event": "eval-result",
                    "id": id,
                    "result": if body.is_empty() { "(no value)" } else { &body },
                }));
            }
        }
        PdbLastCommand::Continue | PdbLastCommand::Step => {
            let output = program_output(&raw);
            if !output.trim().is_empty() {
                events.push(json!({
                    "event": "output",
                    "kind": "stdout",
                    "text": format!("{}\n", output.trim_end()),
                }));
            }
            if raw.iter().any(|line| line.contains("The program finished")) {
                events.push(json!({ "event": "exit", "code": 0 }));
                commands.push("quit".into());
                parser.last_command = PdbLastCommand::None;
            } else if let Some(frame) = pdb_current_frame(&raw) {
                let reason = if parser.last_command == PdbLastCommand::Continue {
                    if parser
                        .breakpoint_set
                        .contains(&breakpoint_key(&frame.file, frame.line))
                    {
                        "breakpoint"
                    } else {
                        "exception"
                    }
                } else {
                    "step"
                };
                parser.pending_paused = Some(PausedState { reason, frame });
                parser.last_command = PdbLastCommand::Vars;
                commands.push(
                    "p {k: repr(v) for k, v in list(locals().items()) if not k.startswith('__')}"
                        .into(),
                );
            }
        }
        PdbLastCommand::None => {}
    }
    (commands, events)
}

fn pdb_current_frame(lines: &[String]) -> Option<PdbFrame> {
    lines.iter().find_map(|line| parse_pdb_frame(line))
}

pub(super) fn parse_pdb_frame(line: &str) -> Option<PdbFrame> {
    let value = line.trim().strip_prefix('>')?.trim();
    let close = value.find(')')?;
    let open = value[..close].rfind('(')?;
    let file = value[..open].trim();
    let line = value[open + 1..close].parse().ok()?;
    let name = value[close + 1..]
        .trim()
        .trim_end_matches("()")
        .trim()
        .to_owned();
    Some(PdbFrame {
        file: file.to_owned(),
        line,
        name: if name.is_empty() {
            "<module>".into()
        } else {
            name
        },
    })
}
