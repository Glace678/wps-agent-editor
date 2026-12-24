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
