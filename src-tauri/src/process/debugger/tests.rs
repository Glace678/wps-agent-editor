use super::*;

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

fn spawn_test_child() -> Child {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        Command::new("cmd.exe")
            .args(["/D", "/C", "ping -n 6 127.0.0.1 >NUL"])
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }
    #[cfg(not(windows))]
    {
        Command::new("/bin/sh")
            .args(["-c", "sleep 5"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }
}

fn test_debug_session(window_label: &str, id: &str) -> Arc<DebugSession> {
    let child = spawn_test_child();
    let pid = child.id();
    let (sender, _receiver) = mpsc::channel();
    Arc::new(DebugSession {
        id: id.to_owned(),
        window_label: window_label.to_owned(),
        file_path: PathBuf::from("sample.js"),
        inspector_path: PathBuf::from("sample.js"),
        _temp_dir: None,
        events: Channel::new(|_| Ok(())),
        child: Mutex::new(DebugChild::new(child)),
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
        retained.as_ref().is_some_and(|entry| Arc::ptr_eq(entry, &second)),
        "dying session must not evict a newer session with the same id"
    );

    remove_session(&second);
    assert!(sessions().lock().get(&key).is_none());
    stop_session(&first);
    stop_session(&second);
}
