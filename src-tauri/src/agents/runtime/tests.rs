use super::*;

// `begin_run` creates a Tokio mpsc queue and spawns the event forwarder, so
// the test needs a runtime context (wps_02 D-6).
#[tokio::test]
async fn active_run_ids_are_unique_until_finished() {
    let runtime = AgentRuntime::default();
    let channel = || Channel::new(|_| Ok(()));
    let (run_id, _) = runtime.begin_run("run-1", "main", channel()).unwrap();
    assert_eq!(run_id, "run-1");
    assert_eq!(
        runtime
            .begin_run("run-1", "main", channel())
            .unwrap_err()
            .code,
        "run-already-active"
    );
    runtime.finish_run("run-1").await;
    assert!(runtime.begin_run("run-1", "main", channel()).is_ok());
}

fn decode_channel_event(body: tauri::ipc::InvokeResponseBody) -> Value {
    match body {
        tauri::ipc::InvokeResponseBody::Json(json) => {
            serde_json::from_str(&json).expect("valid JSON event payload")
        }
        tauri::ipc::InvokeResponseBody::Raw(bytes) => {
            serde_json::from_slice(&bytes).expect("valid raw JSON event payload")
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn finish_run_drains_queued_events_and_terminal_frame_before_returning() {
    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let channel = Channel::new(move |body| {
        // Simulate IPC serialization/dispatch latency so an unawaited forwarder
        // would still be in-flight when finish_run returns.
        std::thread::sleep(Duration::from_millis(5));
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let (run_id, _) = runtime.begin_run("run-drain", "main", channel).unwrap();
    let mut start = AgentCollaborationEvent::new(&run_id, "agent-start");
    start.agent_id = Some("agent-1".to_owned());
    runtime.emit_event_for_window("main", &start).unwrap();

    let mut delta = AgentCollaborationEvent::new(&run_id, "agent-stream");
    delta.agent_id = Some("agent-1".to_owned());
    delta.operation_id = Some("stream:agent-1:op1".to_owned());
    delta.content = Some("partial".to_owned());
    runtime.emit_event_for_window("main", &delta).unwrap();

    let terminal_error = AppError::internal("provider failed");
    runtime
        .emit_error_for_window("main", &run_id, &terminal_error)
        .unwrap();

    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    let types: Vec<&str> = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(types, vec!["agent-start", "agent-stream", "error"]);
    assert_eq!(
        frames[2].get("error").and_then(Value::as_str),
        Some("provider failed")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn channel_send_failure_cancels_active_run_promptly() {
    let runtime = AgentRuntime::default();
    let channel = Channel::new(|_| {
        Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "webview channel closed",
        )))
    });

    let (run_id, cancellation) = runtime
        .begin_run("run-disconnect", "main", channel)
        .unwrap();
    assert!(!cancellation.is_cancelled());

    let event = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &event).unwrap();

    tokio::time::timeout(Duration::from_secs(1), cancellation.cancelled())
        .await
        .expect("forwarder should cancel active run promptly on Channel::send error");
    assert!(cancellation.is_cancelled());

    runtime.finish_run(&run_id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stream_burst_coalesces_without_control_backpressure_and_preserves_order() {
    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let gate_clone = Arc::clone(&gate);
    let stalled_notify = Arc::new(tokio::sync::Notify::new());
    let stalled_notify_clone = Arc::clone(&stalled_notify);
    let first_event = Arc::new(std::sync::atomic::AtomicBool::new(true));

    let channel = Channel::new(move |body| {
        if first_event.swap(false, std::sync::atomic::Ordering::SeqCst) {
            stalled_notify_clone.notify_one();
            let (lock, cvar) = &*gate_clone;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = cvar.wait(released).unwrap();
            }
        }
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let (run_id, _) = runtime.begin_run("run-burst", "main", channel).unwrap();

    // Emit one initial control event to stall the forwarder inside `events.send`.
    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    // Emit > 64 stream deltas while the consumer is stalled.
    let mut expected_stream = String::new();
    for index in 0..200 {
        let chunk = format!("t{index}-");
        expected_stream.push_str(&chunk);
        let mut delta = AgentCollaborationEvent::new(&run_id, "agent-stream");
        delta.agent_id = Some("agent-1".to_owned());
        delta.operation_id = Some("stream:agent-1:round0".to_owned());
        delta.content = Some(chunk);
        runtime.emit_event_for_window("main", &delta).unwrap();
    }

    // Emit a control event after the burst: must succeed without EVENT_BACKPRESSURE.
    let mut message = AgentCollaborationEvent::new(&run_id, "agent-message");
    message.agent_id = Some("agent-1".to_owned());
    message.content = Some(expected_stream.clone());
    runtime
        .emit_event_for_window("main", &message)
        .expect("control event must not fail with EVENT_BACKPRESSURE after stream burst");

    // Release the stalled consumer and await full drain.
    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    let types: Vec<&str> = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(types, vec!["agent-start", "agent-stream", "agent-message"]);
    assert_eq!(
        frames[1].get("content").and_then(Value::as_str),
        Some(expected_stream.as_str())
    );
    assert_eq!(
        frames[2].get("content").and_then(Value::as_str),
        Some(expected_stream.as_str())
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stream_buffer_cap_bounds_memory_and_accounts_dropped_chars() {
    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let gate_clone = Arc::clone(&gate);
    let stalled_notify = Arc::new(tokio::sync::Notify::new());
    let stalled_notify_clone = Arc::clone(&stalled_notify);
    let first_event = Arc::new(std::sync::atomic::AtomicBool::new(true));

    let channel = Channel::new(move |body| {
        if first_event.swap(false, std::sync::atomic::Ordering::SeqCst) {
            stalled_notify_clone.notify_one();
            let (lock, cvar) = &*gate_clone;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = cvar.wait(released).unwrap();
            }
        }
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let (run_id, _) = runtime.begin_run("run-cap", "main", channel).unwrap();

    // Stall the forwarder on the first event so subsequent stream deltas accumulate.
    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    // Push 80 KiB of stream deltas (exceeding the 64 KiB cap by 16 KiB).
    let chunk = "a".repeat(1024);
    for _ in 0..80 {
        let mut delta = AgentCollaborationEvent::new(&run_id, "agent-stream");
        delta.agent_id = Some("agent-1".to_owned());
        delta.operation_id = Some("stream:agent-1:cap".to_owned());
        delta.content = Some(chunk.clone());
        runtime.emit_event_for_window("main", &delta).unwrap();
    }

    let (buffered, dropped) = {
        let runs = runtime.active_runs.lock();
        let active = runs.get(&run_id).expect("run should still be active");
        (
            active.stream_buffer.buffered_bytes(),
            active.stream_buffer.dropped_chars(),
        )
    };
    assert!(
        buffered <= MAX_STREAM_BUFFER_BYTES,
        "buffered bytes {buffered} exceeded cap {MAX_STREAM_BUFFER_BYTES}"
    );
    assert_eq!(buffered, MAX_STREAM_BUFFER_BYTES);
    assert_eq!(dropped, 16 * 1024);

    // Release the consumer and verify finish_run completes cleanly.
    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    assert_eq!(frames.len(), 2);
    assert_eq!(
        frames[1]
            .get("content")
            .and_then(Value::as_str)
            .map(str::len),
        Some(MAX_STREAM_BUFFER_BYTES)
    );
}

fn test_agent(id: &str, name: &str) -> AgentConfig {
    AgentConfig {
        id: id.to_owned(),
        name: name.to_owned(),
        role: String::new(),
        system_prompt: String::new(),
        provider_id: "openai".to_owned(),
        model: "gpt-test".to_owned(),
        reasoning: None,
        color: String::new(),
        enabled: true,
        description: None,
    }
}

#[test]
fn collaboration_mode_defaults_to_directed() {
    assert!(collaboration_is_directed(None));
    assert!(collaboration_is_directed(Some(CollaborationMode::Directed)));
    assert!(!collaboration_is_directed(Some(
        CollaborationMode::Parallel
    )));
}

#[test]
fn collaboration_request_preserves_mode_and_rejects_unknown_values() {
    for (mode, directed) in [
        (None, true),
        (Some("directed"), true),
        (Some("parallel"), false),
    ] {
        let mut payload = json!({
            "agentIds": ["director", "peer"],
            "task": "Review this document",
            "runId": "collaboration-test",
            "rootAgentId": "director",
        });
        if let Some(mode) = mode {
            payload["mode"] = json!(mode);
        }
        let request: AgentRunTaskRequest = serde_json::from_value(payload).unwrap();
        assert_eq!(request.mode.map(|value| value.as_str()), mode);
        assert_eq!(collaboration_is_directed(request.mode), directed);
    }
    // Unknown modes fail at the deserialization boundary.
    let payload = json!({
        "agentIds": ["director", "peer"],
        "task": "Review this document",
        "runId": "collaboration-test",
        "mode": "roundtable",
    });
    assert!(serde_json::from_value::<AgentRunTaskRequest>(payload).is_err());
}

#[test]
fn delegation_target_resolves_by_id_or_name_and_rejects_bad_targets() {
    let peers = [
        test_agent("doubao", "Doubao"),
        test_agent("gpt", "GPT"),
        test_agent("deepseek", "DeepSeek"),
    ]
    .into_iter()
    .map(|agent| (agent.id.clone(), agent))
    .collect::<HashMap<_, _>>();

    assert_eq!(
        resolve_delegation_target(&peers, "doubao", &[], "gpt")
            .unwrap()
            .id,
        "gpt"
    );
    // Case-insensitive agent name match.
    assert_eq!(
        resolve_delegation_target(&peers, "doubao", &[], "deepseek")
            .unwrap()
            .id,
        "deepseek"
    );
    assert!(resolve_delegation_target(&peers, "doubao", &[], "").is_err());
    assert!(resolve_delegation_target(&peers, "doubao", &[], "claude").is_err());
    assert!(resolve_delegation_target(&peers, "doubao", &[], "doubao").is_err());
    // gpt is an ancestor in this chain → delegating back would cycle.
    let chain = vec!["gpt".to_owned(), "deepseek".to_owned()];
    assert!(resolve_delegation_target(&peers, "gpt", &chain, "doubao").is_ok());
    assert!(resolve_delegation_target(&peers, "deepseek", &chain, "gpt").is_err());
}

#[test]
fn delegation_roster_lists_peers_without_self() {
    let peers = [test_agent("doubao", "Doubao"), test_agent("gpt", "GPT")]
        .into_iter()
        .map(|agent| (agent.id.clone(), agent))
        .collect::<HashMap<_, _>>();
    let protocol = delegation_protocol_text(&peers, "doubao", 0);
    assert!(protocol.contains("delegate_task"));
    assert!(protocol.contains("agentId: \"gpt\""));
    assert!(!protocol.contains("agentId: \"doubao\""));
    assert!(delegation_protocol_text(&peers, "doubao", 2).contains("2 delegation(s)"));
}

#[test]
fn attachment_signature_changes_when_file_size_or_mtime_changes() {
    use crate::agents::models::{AgentAttachment, AttachmentSource};
    use crate::agents::runtime::attachments::attachment_signature;

    let message = ChatMessage {
        role: ChatRole::User,
        content: "summarize".to_owned(),
        attachments: Some(vec![AgentAttachment {
            path: "/tmp/doc.txt".to_owned(),
            grant_id: "grant-1".to_owned(),
            name: "doc.txt".to_owned(),
            source: AttachmentSource::Picker,
        }]),
    };
    let initial = attachment_signature("main", &message, 8192, &[(100, 1_000_000)]);
    let size_changed = attachment_signature("main", &message, 8192, &[(101, 1_000_000)]);
    let mtime_changed = attachment_signature("main", &message, 8192, &[(100, 2_000_000)]);
    assert_ne!(initial, size_changed);
    assert_ne!(initial, mtime_changed);
}
