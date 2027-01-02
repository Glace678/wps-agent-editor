use super::*;
use std::sync::mpsc::Receiver;

#[test]
fn inspector_stderr_reads_only_its_remaining_budget_and_one_probe() {
    let mut input = std::io::Cursor::new(b"ordinary stderr without a newline");
    let mut output = Vec::new();
    assert_eq!(
        read_inspector_stderr_line(&mut input, 7, &mut output).unwrap(),
        8
    );
    assert_eq!(output, b"ordinary");
    assert_eq!(input.position(), 8);
}

#[test]
fn extracts_inspector_url() {
    assert_eq!(
        inspector_url("Debugger listening on ws://127.0.0.1:9229/abc"),
        Some("ws://127.0.0.1:9229/abc".into())
    );
    assert_eq!(inspector_url("ordinary stderr"), None);
}

#[test]
fn parses_posix_and_windows_pdb_frames() {
    let unix = parse_pdb_frame("> /tmp/example.py(12)run()").unwrap();
    assert_eq!(unix.file, "/tmp/example.py");
    assert_eq!(unix.line, 12);
    assert_eq!(unix.name, "run");
    let windows = parse_pdb_frame(r"> C:\work\example.py(7)<module>()").unwrap();
    assert_eq!(windows.file, r"C:\work\example.py");
    assert_eq!(windows.line, 7);
    assert_eq!(windows.name, "<module>");
}

#[test]
fn parser_sets_breakpoints_before_continue() {
    let mut parser = PdbParser::new(vec![DebugBreakpoint {
        file: "/tmp/example.py".into(),
        line: 3,
    }]);
    let (commands, events) = handle_pdb_prompt(&mut parser);
    assert_eq!(commands, vec!["break /tmp/example.py:3"]);
    assert!(events.is_empty());
    parser.pending_lines = vec!["Breakpoint 1 at /tmp/example.py:3".into()];
    let (commands, events) = handle_pdb_prompt(&mut parser);
    assert_eq!(commands, vec!["continue"]);
    assert_eq!(events[0]["event"], "breakpoint-verified");
}

#[test]
fn node_frame_mapping_is_one_based() {
    let frames = node_frames(
        Path::new("/tmp/example.js"),
        Path::new("/tmp/example.js"),
        &json!({
            "params": { "callFrames": [{
                "functionName": "main",
                "url": "file:///tmp/example.js",
                "location": { "lineNumber": 4, "columnNumber": 2 }
            }]}
        }),
    );
    assert_eq!(frames[0]["line"], 5);
    assert_eq!(frames[0]["column"], 3);
}

#[test]
fn breakpoint_events_name_the_open_editor_file() -> AppResult<()> {
    let folder = tempfile::tempdir()?;
    let script = folder.path().join("工程 42.js");
    std::fs::write(&script, "console.log(42)")?;
    let canonical = std::fs::canonicalize(&script)?;
    let runtime = dunce::simplified(&canonical);
    let displayed = crate::files::path_string(&canonical)?;
    let allowed = validate_breakpoints(
        runtime,
        vec![DebugBreakpoint {
            file: displayed.clone(),
            line: 1,
        }],
    )?;
    assert_eq!(allowed[0].file, displayed);
    assert_eq!(allowed[0].line, 1);
    Ok(())
}

#[test]
fn typescript_debugging_uses_the_transpile_path() {
    assert!(is_node_transpile_extension("ts"));
    assert!(is_node_transpile_extension("tsx"));
    assert!(is_node_transpile_extension("jsx"));
    assert!(!is_node_transpile_extension("js"));
}

#[test]
fn local_inspector_addr_accepts_ipv4_ipv6_and_localhost_only() {
    let v4 = resolve_local_inspector_addr("ws://127.0.0.1:9229/session").unwrap();
    assert!(v4.ip().is_loopback());
    assert_eq!(v4.port(), 9229);

    let v6 = resolve_local_inspector_addr("ws://[::1]:9229/session").unwrap();
    assert!(v6.ip().is_loopback());
    assert_eq!(v6.port(), 9229);

    let local = resolve_local_inspector_addr("ws://localhost:9229/session").unwrap();
    assert!(local.ip().is_loopback());
    assert_eq!(local.port(), 9229);

    assert_eq!(
        resolve_local_inspector_addr("ws://example.com:9229/session")
            .unwrap_err()
            .code,
        "permission-denied"
    );
    assert_eq!(
        resolve_local_inspector_addr("ws://192.168.1.10:9229/session")
            .unwrap_err()
            .code,
        "permission-denied"
    );
    assert_eq!(
        resolve_local_inspector_addr("http://127.0.0.1:9229/session")
            .unwrap_err()
            .code,
        "permission-denied"
    );
}

pub(super) fn spawn_test_child() -> Child {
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
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    reaper::configure_std_process_group(&mut command);
    let child = command.spawn().unwrap();
    reaper::bind_std_child(&child);
    child
}

pub(super) fn test_debug_session(window_label: &str, id: &str) -> Arc<DebugSession> {
    let child = spawn_test_child();
    let pid = child.id();
    let (sender, _receiver) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    Arc::new(DebugSession {
        id: id.to_owned(),
        window_label: window_label.to_owned(),
        file_path: PathBuf::from("sample.js"),
        inspector_path: PathBuf::from("sample.js"),
        _temp_dir: None,
        events: Channel::new(|_| Ok(())),
        child: Mutex::new(DebugChild::new(child)),
        child_exit: Arc::new(ChildExitNotifier::new()),
        pid,
        control: DebugControl::Node(sender),
        stopping: AtomicBool::new(false),
        exit_emitted: AtomicBool::new(false),
        output_bytes: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        started: Instant::now(),
    })
}

#[test]
fn stopping_flag_stays_monotonic_across_try_reap_and_stop() {
    let session = test_debug_session("test-stop-win", "mono-session");
    assert_eq!(try_reap_child(&session).unwrap(), None);
    assert!(
        !session.stopping.load(Ordering::SeqCst),
        "polling a live child must not toggle stopping"
    );
    stop_session(&session);
    assert!(session.stopping.load(Ordering::SeqCst));
    assert!(
        try_reap_child(&session).unwrap().is_some(),
        "reaped child remains exited without clearing stopping"
    );
    assert!(session.stopping.load(Ordering::SeqCst));
}

#[test]
fn remove_session_only_evicts_matching_arc_instance() {
    let first = test_debug_session("test-evict-win", "reused-id");
    let second = test_debug_session("test-evict-win", "reused-id");
    let key = session_key("test-evict-win", "reused-id");
    sessions().lock().insert(key.clone(), second.clone());

    remove_session(&first);
    let retained = sessions().lock().get(&key).cloned();
    assert!(
        retained
            .as_ref()
            .is_some_and(|entry| Arc::ptr_eq(entry, &second)),
        "dying session must not evict a newer session with the same id"
    );

    remove_session(&second);
    assert!(sessions().lock().get(&key).is_none());
    stop_session(&first);
    stop_session(&second);
}

pub(super) fn capturing_channel() -> (Channel<Value>, Arc<Mutex<Vec<Value>>>) {
    let captured = Arc::new(Mutex::new(Vec::new()));
    let sink = captured.clone();
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(raw) = body {
            if let Ok(value) = serde_json::from_str::<Value>(&raw) {
                sink.lock().push(value);
            }
        }
        Ok(())
    });
    (channel, captured)
}

fn failing_channel() -> (Channel<Value>, Arc<std::sync::atomic::AtomicUsize>) {
    let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = attempts.clone();
    let channel = Channel::new(move |_| {
        counter.fetch_add(1, Ordering::SeqCst);
        Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "webview closed",
        )))
    });
    (channel, attempts)
}

fn spawn_exiting_child() -> Child {
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command.args(["/D", "/C", "exit 0"]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exit 0"]);
        command
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    reaper::configure_std_process_group(&mut command);
    let child = command.spawn().unwrap();
    reaper::bind_std_child(&child);
    child
}

pub(super) fn test_session_with_channel(
    window_label: &str,
    id: &str,
    child: Child,
    events: Channel<Value>,
    control: DebugControl,
) -> Arc<DebugSession> {
    let pid = child.id();
    Arc::new(DebugSession {
        id: id.to_owned(),
        window_label: window_label.to_owned(),
        file_path: PathBuf::from("sample.js"),
        inspector_path: PathBuf::from("sample.js"),
        _temp_dir: None,
        events,
        child: Mutex::new(DebugChild::new(child)),
        child_exit: Arc::new(ChildExitNotifier::new()),
        pid,
        control,
        stopping: AtomicBool::new(false),
        exit_emitted: AtomicBool::new(false),
        output_bytes: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        started: Instant::now(),
    })
}

struct ChunkedReader {
    chunks: std::collections::VecDeque<Vec<u8>>,
}

impl Read for ChunkedReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some(mut front) = self.chunks.pop_front() else {
            return Ok(0);
        };
        let n = front.len().min(buf.len());
        buf[..n].copy_from_slice(&front[..n]);
        if n < front.len() {
            self.chunks.push_front(front.split_off(n));
        }
        Ok(n)
    }
}

struct DelayedTailReader {
    delay: Duration,
    payload: Option<Vec<u8>>,
}

impl Read for DelayedTailReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if let Some(chunk) = self.payload.take() {
            std::thread::sleep(self.delay);
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            return Ok(n);
        }
        Ok(0)
    }
}

struct OpenPipeReader {
    initial: Option<Vec<u8>>,
    release: Receiver<()>,
}

impl Read for OpenPipeReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if let Some(chunk) = self.initial.take() {
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            return Ok(n);
        }
        let _ = self.release.recv();
        Ok(0)
    }
}

#[test]
fn startup_emits_started_before_buffered_python_and_node_output() {
    // 1. Python startup order: immediate buffered stdout + stderr must follow `started`.
    let (py_channel, py_events) = capturing_channel();
    let mut py_child = spawn_exiting_child();
    let py_stdin = Arc::new(Mutex::new(py_child.stdin.take().unwrap()));
    let py_session = test_session_with_channel(
        "test-start-py",
        "py-order",
        py_child,
        py_channel,
        DebugControl::Python {
            stdin: py_stdin,
            parser: Box::new(Mutex::new(PdbParser::new(Vec::new()))),
        },
    );
    let monitor = start_python_io(
        py_session.clone(),
        std::io::Cursor::new(b"> /tmp/a.py(1)<module>()\n(Pdb) ".to_vec()),
        std::io::Cursor::new(b"immediate python stderr\n".to_vec()),
    )
    .expect("monitor handle");
    monitor.join().unwrap();

    let recorded = py_events.lock();
    assert!(
        !recorded.is_empty(),
        "expected python startup events to be emitted"
    );
    assert_eq!(recorded[0]["event"], "started");
    assert_eq!(recorded[0]["kind"], "python");
    assert!(
        recorded
            .iter()
            .skip(1)
            .any(|e| e["event"] == "output" && e["kind"] == "stderr"),
        "expected stderr output after started: {recorded:?}"
    );
    drop(recorded);

    // 2. Node startup order: non-boilerplate stderr arriving before `started`
    //    must be buffered and flushed strictly after `started`, before stdout.
    let (node_channel, node_events) = capturing_channel();
    let node_child = spawn_exiting_child();
    let (node_tx, _node_rx) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    let node_session = test_session_with_channel(
        "test-start-node",
        "node-order",
        node_child,
        node_channel.clone(),
        DebugControl::Node(node_tx),
    );
    let (url_tx, url_rx) = mpsc::sync_channel(1);
    let gate = NodeStderrGate::new();
    let stderr_input = b"early warning before url\nDebugger listening on ws://127.0.0.1:9229/test\nFor help, see: https://nodejs.org\nwarning after url\n".to_vec();
    let stderr_handle = spawn_node_stderr_reader(
        std::io::Cursor::new(stderr_input),
        url_tx,
        node_channel,
        node_session.id.clone(),
        node_session.window_label.clone(),
        node_session.output_bytes.clone(),
        gate.clone(),
    )
    .unwrap();

    let url = url_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(url, "ws://127.0.0.1:9229/test");
    // Wait for stderr reader to finish buffering before `started` is emitted.
    stderr_handle.join().unwrap();
    assert!(
        node_events.lock().is_empty(),
        "no stderr events may be emitted before `started`"
    );

    let started_ok = emit_event(&node_session, json!({ "event": "started", "kind": "node" }));
    assert!(started_ok);
    assert!(gate.flush_or_abort(&node_session, started_ok));
    let stdout_handle = spawn_output_reader(
        node_session.clone(),
        std::io::Cursor::new(b"node stdout line\n".to_vec()),
        "stdout",
    )
    .unwrap();
    stdout_handle.join().unwrap();

    let recorded = node_events.lock();
    assert_eq!(recorded[0]["event"], "started");
    assert_eq!(recorded[0]["kind"], "node");
    let stderr_text: String = recorded
        .iter()
        .skip(1)
        .filter(|e| e["event"] == "output" && e["kind"] == "stderr")
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert!(stderr_text.contains("early warning before url\n"));
    assert!(stderr_text.contains("warning after url\n"));
    assert!(!stderr_text.contains("For help, see:"));
    let stdout_text: String = recorded
        .iter()
        .skip(1)
        .filter(|e| e["event"] == "output" && e["kind"] == "stdout")
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert_eq!(stdout_text, "node stdout line\n");
}

#[test]
fn exit_waits_for_readers_to_drain_final_output_before_eof() {
    let (channel, events) = capturing_channel();
    let child = spawn_exiting_child();
    let (tx, _rx) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    let session = test_session_with_channel(
        "test-exit-drain",
        "drain-session",
        child,
        channel,
        DebugControl::Node(tx),
    );
    let reader = DelayedTailReader {
        delay: Duration::from_millis(60),
        payload: Some(b"final-tail-after-exit\n".to_vec()),
    };
    let reader_handle = spawn_output_reader(session.clone(), reader, "stdout").unwrap();
    let monitor_handle = spawn_child_monitor(session.clone(), vec![reader_handle]).unwrap();
    monitor_handle.join().unwrap();

    let recorded = events.lock();
    assert!(
        recorded.len() >= 2,
        "expected output and exit events, got {recorded:?}"
    );
    assert_eq!(
        recorded.last().unwrap()["event"],
        "exit",
        "exit must be strictly the last event: {recorded:?}"
    );
    let output_text: String = recorded
        .iter()
        .filter(|e| e["event"] == "output")
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert_eq!(output_text, "final-tail-after-exit\n");

    // Also verify bounded timeout does not hang when a reader is wedged.
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let wedged = std::thread::spawn(move || {
        let _ = release_rx.recv();
    });
    let started = Instant::now();
    join_readers_with_timeout(vec![wedged], Duration::from_millis(40));
    assert!(
        started.elapsed() < Duration::from_millis(400),
        "join_readers_with_timeout must respect bounded timeout"
    );
    let _ = release_tx.send(());
}

#[test]
fn rapid_chunks_coalesce_in_output_reader_and_node_stderr_reader() {
    let chunk_count = 200;
    let chunks: Vec<Vec<u8>> = (0..chunk_count)
        .map(|i| format!("chunk-{i:09}\n").into_bytes())
        .collect();
    let expected: String = chunks
        .iter()
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect();
    assert_eq!(expected.len(), chunk_count * 16);

    // 1. spawn_output_reader coalescing
    let (out_channel, out_events) = capturing_channel();
    let out_session = test_session_with_channel(
        "test-coalesce-out",
        "coalesce-out",
        spawn_exiting_child(),
        out_channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let out_reader = ChunkedReader {
        chunks: chunks.clone().into(),
    };
    let out_handle = spawn_output_reader(out_session.clone(), out_reader, "stdout").unwrap();
    out_handle.join().unwrap();

    let out_frames: Vec<Value> = out_events
        .lock()
        .iter()
        .filter(|e| e["event"] == "output")
        .cloned()
        .collect();
    let combined_out: String = out_frames
        .iter()
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert_eq!(combined_out, expected);
    assert!(
        out_frames.len() < 20,
        "expected 200 rapid 16-byte chunks to coalesce into far fewer frames, got {}",
        out_frames.len()
    );

    // 2. Node stderr reader coalescing
    let (err_channel, err_events) = capturing_channel();
    let (url_tx, _url_rx) = mpsc::sync_channel(1);
    let counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let err_reader = ChunkedReader {
        chunks: chunks.into(),
    };
    let err_handle = spawn_node_stderr_reader(
        err_reader,
        url_tx,
        err_channel,
        "coalesce-err".into(),
        "test-coalesce-err".into(),
        counter,
        NodeStderrGate::already_started(),
    )
    .unwrap();
    err_handle.join().unwrap();

    let err_frames: Vec<Value> = err_events
        .lock()
        .iter()
        .filter(|e| e["event"] == "output")
        .cloned()
        .collect();
    let combined_err: String = err_frames
        .iter()
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert_eq!(combined_err, expected);
    assert!(
        err_frames.len() < 20,
        "expected 200 rapid 16-byte stderr lines to coalesce into far fewer frames, got {}",
        err_frames.len()
    );
}

#[test]
fn readers_exit_immediately_after_channel_send_error_while_pipe_stays_open() {
    // 1. spawn_output_reader
    let (channel, attempts) = failing_channel();
    let session = test_session_with_channel(
        "test-send-err-out",
        "send-err-out",
        spawn_exiting_child(),
        channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let pipe = OpenPipeReader {
        initial: Some(b"first output chunk\n".to_vec()),
        release: release_rx,
    };
    let handle = spawn_output_reader(session.clone(), pipe, "stdout").unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while !handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        handle.is_finished(),
        "spawn_output_reader must exit after send error even while pipe remains open"
    );
    handle.join().unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    let _ = release_tx.send(());

    // 2. Node stderr reader
    let (err_channel, err_attempts) = failing_channel();
    let (url_tx, _url_rx) = mpsc::sync_channel(1);
    let (err_release_tx, err_release_rx) = mpsc::channel::<()>();
    let err_pipe = OpenPipeReader {
        initial: Some(b"first stderr line\n".to_vec()),
        release: err_release_rx,
    };
    let err_handle = spawn_node_stderr_reader(
        err_pipe,
        url_tx,
        err_channel,
        "send-err-node".into(),
        "test-send-err-node".into(),
        Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        NodeStderrGate::already_started(),
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while !err_handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        err_handle.is_finished(),
        "node stderr reader must exit after send error even while pipe remains open"
    );
    err_handle.join().unwrap();
    assert_eq!(err_attempts.load(Ordering::SeqCst), 1);
    let _ = err_release_tx.send(());

    // 3. spawn_pdb_reader
    let (pdb_channel, pdb_attempts) = failing_channel();
    let mut pdb_child = spawn_exiting_child();
    let pdb_stdin = Arc::new(Mutex::new(pdb_child.stdin.take().unwrap()));
    let mut parser = PdbParser::new(Vec::new());
    parser.last_command = PdbLastCommand::Continue;
    let pdb_session = test_session_with_channel(
        "test-send-err-pdb",
        "send-err-pdb",
        pdb_child,
        pdb_channel,
        DebugControl::Python {
            stdin: pdb_stdin,
            parser: Box::new(Mutex::new(parser)),
        },
    );
    let (pdb_release_tx, pdb_release_rx) = mpsc::channel::<()>();
    let pdb_pipe = OpenPipeReader {
        initial: Some(b"hello from python\n(Pdb) ".to_vec()),
        release: pdb_release_rx,
    };
    let pdb_handle = spawn_pdb_reader(pdb_session.clone(), pdb_pipe).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while !pdb_handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        pdb_handle.is_finished(),
        "spawn_pdb_reader must exit after send error even while pipe remains open"
    );
    pdb_handle.join().unwrap();
    assert_eq!(pdb_attempts.load(Ordering::SeqCst), 1);
    let _ = pdb_release_tx.send(());
}

#[test]
fn emit_event_and_emit_raw_stringify_unsafe_ints_only() {
    let (channel, events) = capturing_channel();
    let session = test_session_with_channel(
        "test-ints-win",
        "ints-session",
        spawn_exiting_child(),
        channel.clone(),
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );

    let payload = json!({
        "event": "eval-result",
        "id": "eval-1",
        "u64Max": u64::MAX,
        "aboveSafe": 9_007_199_254_740_993u64,
        "maxSafe": 9_007_199_254_740_991u64,
        "safe": 42,
        "nested": { "minI64": i64::MIN, "smallNeg": -7 }
    });

    assert!(emit_event(&session, payload.clone()));
    assert!(emit_raw(&channel, "raw-id", "raw-win", payload));

    let recorded = events.lock();
    assert_eq!(recorded.len(), 2);
    for item in recorded.iter() {
        assert_eq!(item["u64Max"], Value::String(u64::MAX.to_string()));
        assert_eq!(
            item["aboveSafe"],
            Value::String("9007199254740993".to_owned())
        );
        assert_eq!(item["maxSafe"], json!(9_007_199_254_740_991u64));
        assert_eq!(item["safe"], json!(42));
        assert_eq!(
            item["nested"]["minI64"],
            Value::String(i64::MIN.to_string())
        );
        assert_eq!(item["nested"]["smallNeg"], json!(-7));
    }
}

#[test]
fn child_monitor_wakes_immediately_on_explicit_stop() {
    let (channel, events) = capturing_channel();
    let child = spawn_test_child();
    let session = test_session_with_channel(
        "test-monitor-stop",
        "monitor-stop",
        child,
        channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let monitor =
        spawn_child_monitor_with_max_age(session.clone(), Vec::new(), Duration::from_secs(60))
            .unwrap();

    // Child sleeps 5s; monitor must stay parked until stop_session runs.
    std::thread::sleep(Duration::from_millis(40));
    assert!(!monitor.is_finished());

    let started = Instant::now();
    stop_session(&session);
    monitor.join().unwrap();
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "child monitor took too long to exit after stop: {:?}",
        started.elapsed()
    );
    let recorded = events.lock();
    assert!(
        recorded.iter().any(|event| event["event"] == "exit"),
        "expected exit event after stop: {recorded:?}"
    );
}

#[test]
fn child_monitor_expires_session_at_max_age() {
    let (channel, events) = capturing_channel();
    let child = spawn_test_child();
    let session = test_session_with_channel(
        "test-monitor-expiry",
        "monitor-expiry",
        child,
        channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let started = Instant::now();
    let monitor =
        spawn_child_monitor_with_max_age(session.clone(), Vec::new(), Duration::from_millis(60))
            .unwrap();
    monitor.join().unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(45) && elapsed < Duration::from_millis(1000),
        "expected session expiry near 60ms, observed {elapsed:?}"
    );
    let recorded = events.lock();
    assert!(
        recorded.iter().any(|event| {
            event["event"] == "error" && event["messageKey"] == "debugger.sessionExpired"
        }),
        "expected debugger.sessionExpired error event: {recorded:?}"
    );
    assert_eq!(recorded.last().unwrap()["event"], "exit");
}

#[test]
fn node_inspector_handles_paused_commands_evaluate_and_stop() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/session");

    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut ws = tungstenite::accept(stream).unwrap();

        let read_method = |ws: &mut WebSocket<TcpStream>| -> Value {
            loop {
                match ws.read().unwrap() {
                    Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                    Message::Ping(data) => {
                        let _ = ws.send(Message::Pong(data));
                    }
                    other => panic!("unexpected ws message: {other:?}"),
                }
            }
        };

        assert_eq!(read_method(&mut ws)["method"], "Debugger.enable");
        assert_eq!(read_method(&mut ws)["method"], "Runtime.enable");
        assert_eq!(
            read_method(&mut ws)["method"],
            "Runtime.runIfWaitingForDebugger"
        );

        // 1. Startup pause is auto-resumed by the inspector loop.
        ws.send(Message::Text(
            json!({
                "method": "Debugger.paused",
                "params": {
                    "reason": "Break on start",
                    "callFrames": [{
                        "callFrameId": "startup-frame",
                        "functionName": "",
                        "url": "file:///tmp/sample.js",
                        "location": { "lineNumber": 0, "columnNumber": 0 }
                    }]
                }
            })
            .to_string()
            .into(),
        ))
        .unwrap();
        assert_eq!(read_method(&mut ws)["method"], "Debugger.resume");

        // 2. Breakpoint pause emits `paused` and parks idle until commands arrive.
        ws.send(Message::Text(
            json!({
                "method": "Debugger.paused",
                "params": {
                    "reason": "breakpoint",
                    "callFrames": [{
                        "callFrameId": "frame-1",
                        "functionName": "main",
                        "url": "file:///tmp/sample.js",
                        "location": { "lineNumber": 2, "columnNumber": 0 }
                    }]
                }
            })
            .to_string()
            .into(),
        ))
        .unwrap();

        // Expect Evaluate on call frame while paused.
        let eval_req = read_method(&mut ws);
        assert_eq!(eval_req["method"], "Debugger.evaluateOnCallFrame");
        assert_eq!(eval_req["params"]["callFrameId"], "frame-1");
        assert_eq!(eval_req["params"]["expression"], "1 + 1");
        let eval_cmd_id = eval_req["id"].as_u64().unwrap();
        ws.send(Message::Text(
            json!({
                "id": eval_cmd_id,
                "result": { "result": { "type": "number", "value": 2 } }
            })
            .to_string()
            .into(),
        ))
        .unwrap();

        // Expect Continue, StepOver, StepInto, StepOut in order.
        assert_eq!(read_method(&mut ws)["method"], "Debugger.resume");
        assert_eq!(read_method(&mut ws)["method"], "Debugger.stepOver");
        assert_eq!(read_method(&mut ws)["method"], "Debugger.stepInto");
        assert_eq!(read_method(&mut ws)["method"], "Debugger.stepOut");

        // Expect close frame on Stop.
        loop {
            match ws.read() {
                Ok(Message::Close(_)) | Err(WebSocketError::ConnectionClosed) => break,
                Ok(_) => {}
                Err(_) => break,
            }
        }
    });

    let socket = connect_inspector(&ws_url).unwrap();
    let (channel, events) = capturing_channel();
    let (tx, rx) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    let session = test_session_with_channel(
        "test-node-cmd",
        "node-cmd",
        spawn_test_child(),
        channel,
        DebugControl::Node(tx.clone()),
    );
    let loop_handle = spawn_node_loop_with_max_age(
        session.clone(),
        socket,
        rx,
        Vec::new(),
        Vec::new(),
        Duration::from_secs(60),
    )
    .unwrap();

    // Wait for the `paused` event to be emitted.
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if events.lock().iter().any(|e| e["event"] == "paused") {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(events.lock().iter().any(|e| e["event"] == "paused"));

    // Send Evaluate while paused and verify result arrives promptly.
    tx.try_send(NodeRequest::Evaluate {
        expression: "1 + 1".into(),
        id: "eval-1".into(),
    })
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if events
            .lock()
            .iter()
            .any(|e| e["event"] == "eval-result" && e["id"] == "eval-1" && e["result"] == "2")
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(events
        .lock()
        .iter()
        .any(|e| e["event"] == "eval-result" && e["id"] == "eval-1" && e["result"] == "2"));

    // Send stepping commands and then Stop.
    tx.try_send(NodeRequest::Command(DebugCommand::Continue))
        .unwrap();
    tx.try_send(NodeRequest::Command(DebugCommand::StepOver))
        .unwrap();
    tx.try_send(NodeRequest::Command(DebugCommand::StepInto))
        .unwrap();
    tx.try_send(NodeRequest::Command(DebugCommand::StepOut))
        .unwrap();
    tx.try_send(NodeRequest::Stop).unwrap();

    loop_handle.join().unwrap();
    server.join().unwrap();
    stop_session(&session);
}

#[test]
fn node_inspector_handles_child_exit_and_max_age_expiry() {
    // 1. Child exits while inspector socket stays open and idle.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/exit");
    let (hold_tx, hold_rx) = mpsc::channel::<()>();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let _ws = tungstenite::accept(stream).unwrap();
        let _ = hold_rx.recv();
    });

    let socket = connect_inspector(&ws_url).unwrap();
    let (channel, events) = capturing_channel();
    let (tx, rx) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    let session = test_session_with_channel(
        "test-node-exit",
        "node-exit",
        spawn_exiting_child(),
        channel,
        DebugControl::Node(tx),
    );
    let loop_handle = spawn_node_loop_with_max_age(
        session.clone(),
        socket,
        rx,
        Vec::new(),
        Vec::new(),
        Duration::from_secs(60),
    )
    .unwrap();
    loop_handle.join().unwrap();
    let _ = hold_tx.send(());
    server.join().unwrap();
    assert!(
        events.lock().iter().any(|e| e["event"] == "exit"),
        "expected exit event on child exit: {:?}",
        events.lock()
    );

    // 2. MAX_SESSION_AGE expiry while child is alive and socket is idle.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://{addr}/expire");
    let (hold_tx2, hold_rx2) = mpsc::channel::<()>();
    let server2 = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let _ws = tungstenite::accept(stream).unwrap();
        let _ = hold_rx2.recv();
    });

    let socket2 = connect_inspector(&ws_url).unwrap();
    let (channel2, events2) = capturing_channel();
    let (tx2, rx2) = tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY);
    let session2 = test_session_with_channel(
        "test-node-expire",
        "node-expire",
        spawn_test_child(),
        channel2,
        DebugControl::Node(tx2),
    );
    let started = Instant::now();
    let loop_handle2 = spawn_node_loop_with_max_age(
        session2.clone(),
        socket2,
        rx2,
        Vec::new(),
        Vec::new(),
        Duration::from_millis(60),
    )
    .unwrap();
    loop_handle2.join().unwrap();
    let elapsed = started.elapsed();
    let _ = hold_tx2.send(());
    server2.join().unwrap();

    assert!(
        elapsed >= Duration::from_millis(45) && elapsed < Duration::from_millis(1000),
        "expected node session expiry near 60ms, observed {elapsed:?}"
    );
    let recorded2 = events2.lock();
    assert!(
        recorded2
            .iter()
            .any(|e| e["event"] == "error" && e["messageKey"] == "debugger.sessionExpired"),
        "expected debugger.sessionExpired event: {recorded2:?}"
    );
    assert_eq!(recorded2.last().unwrap()["event"], "exit");
}

#[test]
fn python_send_command_clears_pending_eval_and_emits_resumed_before_fast_paused() {
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command.args([
            "/D",
            "/C",
            "set /p cmd1= & echo ^> /tmp/sample.py(4)run() & echo (Pdb)  & set /p cmd2= & echo {'x': '1'} & echo (Pdb)  & ping -n 6 127.0.0.1 >NUL",
        ]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("/bin/sh");
        command.args([
            "-c",
            "read cmd1; printf '> /tmp/sample.py(4)run()\\n(Pdb) '; read cmd2; printf \"{'x': '1'}\\n(Pdb) \"; sleep 5",
        ]);
        command
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    reaper::configure_std_process_group(&mut command);
    let mut child = command.spawn().unwrap();
    reaper::bind_std_child(&child);

    let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
    let stdout = child.stdout.take().unwrap();
    let (channel, events) = capturing_channel();
    let mut parser = PdbParser::new(Vec::new());
    parser.last_command = PdbLastCommand::Eval;
    parser.pending_eval = Some("eval-stale".to_owned());

    let session = test_session_with_channel(
        "test-py-state",
        "py-state",
        child,
        channel,
        DebugControl::Python {
            stdin,
            parser: Box::new(Mutex::new(parser)),
        },
    );
    let reader = spawn_pdb_reader(session.clone(), stdout).unwrap();

    send_command_to_session(&session, DebugCommand::StepOver).unwrap();

    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if events.lock().iter().any(|e| e["event"] == "paused") {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }

    let recorded = events.lock().clone();
    let cancelled_idx = recorded
        .iter()
        .position(|e| {
            e["event"] == "eval-result" && e["id"] == "eval-stale" && e["error"].is_string()
        })
        .expect("expected stale pending_eval to emit a cancelled eval-result");
    let resumed_idx = recorded
        .iter()
        .position(|e| e["event"] == "resumed")
        .expect("expected resumed event");
    let paused_idx = recorded
        .iter()
        .position(|e| e["event"] == "paused")
        .expect("expected paused event from fast breakpoint");
    assert!(
        cancelled_idx < resumed_idx && resumed_idx < paused_idx,
        "expected cancelled eval-result < resumed < paused, got: {recorded:?}"
    );

    // Subsequent evaluate must succeed instead of failing with DEBUGGER_BUSY.
    evaluate_in_session(&session, "1 + 1".into(), "eval-next".into())
        .expect("subsequent evaluate should succeed after pending_eval was cleared");

    stop_session(&session);
    let _ = reader.join();
}

#[test]
fn python_write_failure_rolls_back_pending_eval_and_last_command() {
    let mut child = spawn_exiting_child();
    let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
    let _ = child.wait();

    let (channel, _events) = capturing_channel();
    let mut parser = PdbParser::new(Vec::new());
    parser.last_command = PdbLastCommand::None;
    let session = test_session_with_channel(
        "test-py-rollback",
        "py-rollback",
        child,
        channel,
        DebugControl::Python {
            stdin,
            parser: Box::new(Mutex::new(parser)),
        },
    );

    let first_err = evaluate_in_session(&session, "x + 1".into(), "eval-1".into()).unwrap_err();
    assert_ne!(
        first_err.code,
        codes::DEBUGGER_BUSY,
        "first evaluate should fail on broken stdin, not busy"
    );

    if let DebugControl::Python { parser, .. } = &session.control {
        let guard = parser.lock();
        assert!(
            guard.pending_eval.is_none(),
            "failed evaluate must roll back pending_eval"
        );
        assert_eq!(
            guard.last_command,
            PdbLastCommand::None,
            "failed evaluate must roll back last_command"
        );
    }

    // A second evaluate must not be stuck in DEBUGGER_BUSY.
    let second_err = evaluate_in_session(&session, "x + 2".into(), "eval-2".into()).unwrap_err();
    assert_ne!(
        second_err.code,
        codes::DEBUGGER_BUSY,
        "second evaluate must not be locked out with DEBUGGER_BUSY"
    );

    // A failed send_command must also reset last_command back to None.
    let cmd_err = send_command_to_session(&session, DebugCommand::StepOver).unwrap_err();
    assert_ne!(cmd_err.code, codes::DEBUGGER_BUSY);
    if let DebugControl::Python { parser, .. } = &session.control {
        assert_eq!(
            parser.lock().last_command,
            PdbLastCommand::None,
            "failed send_command must reset last_command to None"
        );
    }
}

#[test]
fn output_reader_channel_close_terminates_child_and_removes_session_without_deadlock() {
    let (channel, attempts) = failing_channel();
    let session = test_session_with_channel(
        "test-chan-close-kill",
        "chan-close-kill",
        spawn_test_child(),
        channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let key = session_key(&session.window_label, &session.id);
    sessions().lock().insert(key.clone(), session.clone());

    let (release_tx, release_rx) = mpsc::channel::<()>();
    let pipe = OpenPipeReader {
        initial: Some(b"trigger channel error\n".to_vec()),
        release: release_rx,
    };
    let reader = spawn_output_reader(session.clone(), pipe, "stdout").unwrap();
    let started = Instant::now();
    let monitor =
        spawn_child_monitor_with_max_age(session.clone(), vec![reader], Duration::from_secs(60))
            .unwrap();
    monitor.join().unwrap();
    let _ = release_tx.send(());

    assert!(
        started.elapsed() < Duration::from_millis(450),
        "reader channel failure with attached monitor must not self-deadlock: {:?}",
        started.elapsed()
    );
    // 1 failed output send from the reader + 1 exit send attempt from the monitor.
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert!(session.stopping.load(Ordering::SeqCst));
    assert!(
        try_reap_child(&session).unwrap().is_some(),
        "real child process must be terminated and reaped when output channel closes"
    );
    assert!(
        sessions().lock().get(&key).is_none(),
        "session must be removed from active table when output channel closes"
    );
}

#[test]
fn child_monitor_wait_error_terminates_child_and_removes_session() {
    let (channel, events) = capturing_channel();
    let session = test_session_with_channel(
        "test-monitor-wait-err",
        "monitor-wait-err",
        spawn_test_child(),
        channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let key = session_key(&session.window_label, &session.id);
    sessions().lock().insert(key.clone(), session.clone());

    let monitor =
        spawn_child_monitor_with_max_age(session.clone(), Vec::new(), Duration::from_secs(60))
            .unwrap();
    std::thread::sleep(Duration::from_millis(20));
    session
        .child_exit
        .notify_error("simulated waitid failure".to_owned());
    monitor.join().unwrap();

    assert!(session.stopping.load(Ordering::SeqCst));
    assert!(
        try_reap_child(&session).unwrap().is_some(),
        "real child process must be terminated and reaped on monitor wait_error"
    );
    assert!(
        sessions().lock().get(&key).is_none(),
        "session must be removed from active table on monitor wait_error"
    );
    let recorded = events.lock();
    assert!(
        recorded
            .iter()
            .any(|e| e["event"] == "error" && e["messageKey"] == "debugger.monitorFailed"),
        "expected debugger.monitorFailed event: {recorded:?}"
    );
    assert_eq!(
        recorded.last().unwrap()["event"],
        "exit",
        "expected exit event after monitorFailed: {recorded:?}"
    );
}

struct StagedCoalesceReader {
    first_sent_tx: Option<mpsc::Sender<()>>,
    stage: u8,
}

impl Read for StagedCoalesceReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.stage {
            0 => {
                self.stage = 1;
                let data = b"coalesced-first\n";
                buf[..data.len()].copy_from_slice(data);
                if let Some(tx) = self.first_sent_tx.take() {
                    let _ = tx.send(());
                }
                Ok(data.len())
            }
            1 => {
                self.stage = 2;
                // Keep the reader inside/beyond the 8ms coalesce window so
                // stop_session must wait for reader drain before emitting exit.
                std::thread::sleep(Duration::from_millis(25));
                let data = b"coalesced-tail\n";
                buf[..data.len()].copy_from_slice(data);
                Ok(data.len())
            }
            _ => Ok(0),
        }
    }
}

#[test]
fn stop_session_waits_for_coalesced_output_before_emitting_exit() {
    let (channel, events) = capturing_channel();
    let session = test_session_with_channel(
        "test-stop-coalesce",
        "stop-coalesce",
        spawn_test_child(),
        channel,
        DebugControl::Node(tokio::sync::mpsc::channel(NODE_REQUEST_QUEUE_CAPACITY).0),
    );
    let (first_tx, first_rx) = mpsc::channel();
    let reader = spawn_output_reader(
        session.clone(),
        StagedCoalesceReader {
            first_sent_tx: Some(first_tx),
            stage: 0,
        },
        "stdout",
    )
    .unwrap();
    let monitor =
        spawn_child_monitor_with_max_age(session.clone(), vec![reader], Duration::from_secs(60))
            .unwrap();

    first_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("reader did not read initial chunk");
    // Call stop_session immediately while the 8ms coalescing reader still has
    // buffered & trailing output in flight.
    stop_session(&session);
    monitor.join().unwrap();

    let recorded = events.lock();
    let exit_idx = recorded
        .iter()
        .position(|e| e["event"] == "exit")
        .expect("expected exit event");
    assert_eq!(
        exit_idx,
        recorded.len() - 1,
        "exit must be strictly the last event after stop_session: {recorded:?}"
    );
    let combined_output: String = recorded
        .iter()
        .filter(|e| e["event"] == "output")
        .filter_map(|e| e["text"].as_str())
        .collect();
    assert_eq!(combined_output, "coalesced-first\ncoalesced-tail\n");
}

#[test]
fn debug_start_fenced_by_cleanup_window_runtime_rolls_back_child_and_leaves_registry_empty() {
    use std::sync::Barrier;

    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(
        crate::state::AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf())
            .unwrap(),
    );
    let label = "dbg-fence-reload-race";
    let captured_epoch = state.current_window_epoch(label).unwrap();
    assert_eq!(captured_epoch, 0);

    let spawned_barrier = Arc::new(Barrier::new(2));
    let release_barrier = Arc::new(Barrier::new(2));

    let worker_state = Arc::clone(&state);
    let worker_spawned = Arc::clone(&spawned_barrier);
    let worker_release = Arc::clone(&release_barrier);
    let worker = std::thread::spawn(move || {
        let (_, my_gen) = stop_window_and_advance_gen(label);
        let session = test_debug_session(label, "dbg-reload-1");
        worker_spawned.wait();
        worker_release.wait();
        let result = register_debug_session(&session, &worker_state, captured_epoch, my_gen);
        if result.is_err() {
            stop_session(&session);
        }
        (result, session)
    });

    spawned_barrier.wait();
    state.cleanup_window_runtime(label);
    release_barrier.wait();

    let (result, session) = worker.join().unwrap();
    let err = result.expect_err("stale debug startup must be rejected after reload");
    assert_eq!(err.code, codes::CANCELLED);
    assert_eq!(active_session_count_for_window(label), 0);
    assert!(session.stopping.load(Ordering::SeqCst));
    assert!(
        session.child.lock().exited,
        "fenced debug child process must be terminated and reaped"
    );
}

#[test]
fn debug_start_fenced_by_revoke_window_rolls_back_child_and_leaves_registry_empty() {
    use std::sync::Barrier;

    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(
        crate::state::AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf())
            .unwrap(),
    );
    let label = "dbg-fence-revoke-race";
    let captured_epoch = state.current_window_epoch(label).unwrap();

    let spawned_barrier = Arc::new(Barrier::new(2));
    let release_barrier = Arc::new(Barrier::new(2));

    let worker_state = Arc::clone(&state);
    let worker_spawned = Arc::clone(&spawned_barrier);
    let worker_release = Arc::clone(&release_barrier);
    let worker = std::thread::spawn(move || {
        let (_, my_gen) = stop_window_and_advance_gen(label);
        let session = test_debug_session(label, "dbg-revoke-1");
        worker_spawned.wait();
        worker_release.wait();
        let result = register_debug_session(&session, &worker_state, captured_epoch, my_gen);
        if result.is_err() {
            stop_session(&session);
        }
        (result, session)
    });

    spawned_barrier.wait();
    state.revoke_window(label);
    release_barrier.wait();

    let (result, session) = worker.join().unwrap();
    let err = result.expect_err("debug startup must be rejected after window destruction");
    assert_eq!(err.code, codes::CANCELLED);
    assert_eq!(active_session_count_for_window(label), 0);
    assert!(session.stopping.load(Ordering::SeqCst));
    assert!(
        session.child.lock().exited,
        "fenced debug child process must be terminated and reaped"
    );
    assert_eq!(
        state.current_window_epoch(label).unwrap_err().code,
        codes::CANCELLED
    );
}

#[test]
fn concurrent_debug_starts_on_same_window_retain_only_latest_generation() {
    use std::sync::Barrier;

    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(
        crate::state::AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf())
            .unwrap(),
    );
    let label = "dbg-fence-concurrent-starts";
    let captured_epoch = state.current_window_epoch(label).unwrap();

    let a_started = Arc::new(Barrier::new(2));
    let b_advanced = Arc::new(Barrier::new(2));

    let state_a = Arc::clone(&state);
    let a_started_worker = Arc::clone(&a_started);
    let b_advanced_a = Arc::clone(&b_advanced);
    let thread_a = std::thread::spawn(move || {
        let (_, gen_a) = stop_window_and_advance_gen(label);
        let session_a = test_debug_session(label, "dbg-A");
        a_started_worker.wait();
        b_advanced_a.wait();
        let result = register_debug_session(&session_a, &state_a, captured_epoch, gen_a);
        if result.is_err() {
            stop_session(&session_a);
        }
        (result, session_a)
    });

    let state_b = Arc::clone(&state);
    let b_advanced_b = Arc::clone(&b_advanced);
    let thread_b = std::thread::spawn(move || {
        a_started.wait();
        let (_, gen_b) = stop_window_and_advance_gen(label);
        let session_b = test_debug_session(label, "dbg-B");
        b_advanced_b.wait();
        let result = register_debug_session(&session_b, &state_b, captured_epoch, gen_b);
        if result.is_err() {
            stop_session(&session_b);
        }
        (result, session_b)
    });

    let (result_a, session_a) = thread_a.join().unwrap();
    let (result_b, session_b) = thread_b.join().unwrap();

    let err_a = result_a.expect_err("older debug generation dbg-A must be rejected");
    assert_eq!(err_a.code, codes::CANCELLED);
    assert!(session_a.stopping.load(Ordering::SeqCst));
    assert!(
        session_a.child.lock().exited,
        "superseded debug child dbg-A must have exited"
    );

    result_b.expect("latest debug generation dbg-B must register successfully");
    assert_eq!(active_session_count_for_window(label), 1);
    assert!(find_session(label, "dbg-B").is_some());
    assert!(find_session(label, "dbg-A").is_none());
    assert!(!session_b.stopping.load(Ordering::SeqCst));

    stop_window(label);
    assert_eq!(active_session_count_for_window(label), 0);
}

#[test]
fn spawn_pdb_reader_aborts_session_and_terminates_child_on_channel_disconnect() {
    let (channel, attempts) = failing_channel();
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command.args(["/D", "/C", "ping -n 31 127.0.0.1 >NUL"]);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "sleep 30"]);
        command
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    reaper::configure_std_process_group(&mut command);
    let mut child = command.spawn().unwrap();
    reaper::bind_std_child(&child);

    let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
    let mut parser = PdbParser::new(Vec::new());
    parser.last_command = PdbLastCommand::Continue;
    let session = test_session_with_channel(
        "test-pdb-chan-close-kill",
        "pdb-chan-close-kill",
        child,
        channel,
        DebugControl::Python {
            stdin,
            parser: Box::new(Mutex::new(parser)),
        },
    );
    let key = session_key(&session.window_label, &session.id);
    sessions().lock().insert(key.clone(), session.clone());

    let (release_tx, release_rx) = mpsc::channel::<()>();
    let stdout_pipe = OpenPipeReader {
        initial: Some(b"hello from python\n(Pdb) ".to_vec()),
        release: release_rx,
    };

    let started = Instant::now();
    let monitor = start_python_io(session.clone(), stdout_pipe, std::io::empty()).unwrap();
    monitor.join().unwrap();
    let _ = release_tx.send(());

    assert!(
        started.elapsed() < Duration::from_secs(2),
        "pdb reader channel disconnect must abort session and wake monitor promptly: {:?}",
        started.elapsed()
    );
    // 1 failed `started` event + 1 failed pdb output event + 1 failed `exit` event from monitor.
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert!(
        session.stopping.load(Ordering::SeqCst),
        "session.stopping must be set when pdb reader encounters channel disconnect"
    );
    assert!(
        try_reap_child(&session).unwrap().is_some(),
        "long-lived child process must be terminated and reaped when pdb channel disconnects"
    );
    assert!(
        sessions().lock().get(&key).is_none(),
        "session must be removed from active sessions table when pdb channel disconnects"
    );
}
