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
    runtime.finish_run("run-1");
    assert!(runtime.begin_run("run-1", "main", channel()).is_ok());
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

fn register_undrained_run(
    runtime: &AgentRuntime,
    run_id: &str,
    window_label: &str,
) -> (
    mpsc::Receiver<AgentCollaborationEvent>,
    Arc<std::sync::atomic::AtomicUsize>,
) {
    let (outbound, receiver) = mpsc::channel(OUTBOUND_QUEUE_CAPACITY);
    let dropped_stream_chars = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    runtime.active_runs.lock().insert(
        run_id.to_owned(),
        ActiveRun {
            window_label: window_label.to_owned(),
            cancellation: CancellationToken::new(),
            outbound,
            dropped_stream_chars: dropped_stream_chars.clone(),
        },
    );
    (receiver, dropped_stream_chars)
}

#[test]
fn stream_burst_does_not_starve_lifecycle_events() {
    let runtime = AgentRuntime::default();
    let (mut receiver, dropped_stream_chars) =
        register_undrained_run(&runtime, "run-flood", "main");

    let burst_count = OUTBOUND_QUEUE_CAPACITY + 16;
    let stream_cap = OUTBOUND_QUEUE_CAPACITY - LIFECYCLE_QUEUE_RESERVE;
    let mut expected_dropped_bytes = 0usize;
    for index in 0..burst_count {
        let content = format!("tok-{index:02}");
        if index >= stream_cap {
            expected_dropped_bytes += content.len();
        }
        let mut delta = AgentCollaborationEvent::new("run-flood", "agent-stream");
        delta.agent_id = Some("agent-1".to_owned());
        delta.operation_id = Some("stream:agent-1:0:0".to_owned());
        delta.content = Some(content);
        runtime
            .emit_event_for_window_label("main", &delta)
            .expect("agent-stream deltas should never fail due to backpressure");
    }

    assert_eq!(
        dropped_stream_chars.load(std::sync::atomic::Ordering::Relaxed),
        expected_dropped_bytes,
        "excess stream deltas beyond the stream cap should be counted accurately as dropped"
    );

    let mut message = AgentCollaborationEvent::new("run-flood", "agent-message");
    message.agent_id = Some("agent-1".to_owned());
    message.content = Some("final response".to_owned());
    runtime
        .emit_event_for_window_label("main", &message)
        .expect("agent-message must still enqueue after a stream burst");

    let mut complete = AgentCollaborationEvent::new("run-flood", "agent-complete");
    complete.agent_id = Some("agent-1".to_owned());
    complete.content = Some("final response".to_owned());
    runtime
        .emit_event_for_window_label("main", &complete)
        .expect("agent-complete must still enqueue after a stream burst");

    let mut drained = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        drained.push(event);
    }
    assert_eq!(drained.len(), stream_cap + 2);
    assert!(drained[..stream_cap]
        .iter()
        .all(|event| event.event_type == "agent-stream"));
    assert_eq!(drained[stream_cap].event_type, "agent-message");
    assert_eq!(drained[stream_cap + 1].event_type, "agent-complete");
}

#[test]
fn lifecycle_events_still_fail_with_backpressure_when_reserved_slots_fill() {
    let runtime = AgentRuntime::default();
    let (_receiver, _dropped) = register_undrained_run(&runtime, "run-full", "main");

    for _ in 0..OUTBOUND_QUEUE_CAPACITY {
        let event = AgentCollaborationEvent::new("run-full", "agent-tool");
        runtime
            .emit_event_for_window_label("main", &event)
            .expect("lifecycle events should enqueue until queue capacity is exhausted");
    }

    let overflow = AgentCollaborationEvent::new("run-full", "agent-message");
    let err = runtime
        .emit_event_for_window_label("main", &overflow)
        .expect_err("lifecycle event must fail with EVENT_BACKPRESSURE once queue is full");
    assert_eq!(err.code, codes::EVENT_BACKPRESSURE);
}

#[test]
fn closed_outbound_channel_returns_run_expired_even_for_stream_events() {
    let runtime = AgentRuntime::default();
    let (receiver, dropped_stream_chars) = register_undrained_run(&runtime, "run-closed", "main");
    drop(receiver);

    let mut stream = AgentCollaborationEvent::new("run-closed", "agent-stream");
    stream.content = Some("chunk".to_owned());
    let err = runtime
        .emit_event_for_window_label("main", &stream)
        .expect_err("stream event on closed channel must return AGENT_RUN_EXPIRED");
    assert_eq!(err.code, codes::AGENT_RUN_EXPIRED);
    assert_eq!(
        dropped_stream_chars.load(std::sync::atomic::Ordering::Relaxed),
        0
    );
}

#[tokio::test]
async fn event_forwarder_coalesces_streams_and_preserves_lifecycle_order() {
    let runtime = AgentRuntime::default();
    let (receiver, _dropped) = register_undrained_run(&runtime, "run-order", "main");

    for chunk in ["Hel", "lo ", "world"] {
        let mut delta = AgentCollaborationEvent::new("run-order", "agent-stream");
        delta.agent_id = Some("agent-1".to_owned());
        delta.operation_id = Some("stream:agent-1:0:0".to_owned());
        delta.content = Some(chunk.to_owned());
        runtime.emit_event_for_window_label("main", &delta).unwrap();
    }
    let mut message = AgentCollaborationEvent::new("run-order", "agent-message");
    message.agent_id = Some("agent-1".to_owned());
    message.content = Some("Hello world".to_owned());
    runtime
        .emit_event_for_window_label("main", &message)
        .unwrap();

    let mut complete = AgentCollaborationEvent::new("run-order", "agent-complete");
    complete.agent_id = Some("agent-1".to_owned());
    complete.content = Some("Hello world".to_owned());
    runtime
        .emit_event_for_window_label("main", &complete)
        .unwrap();

    // Finish run so the forwarder exits once all queued items are drained.
    runtime.finish_run("run-order");

    let forwarded = Arc::new(Mutex::new(Vec::<Value>::new()));
    let forwarded_clone = forwarded.clone();
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));
    let channel = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(raw) = body {
            let event: Value = serde_json::from_str(&raw).unwrap();
            let is_complete = event["type"].as_str() == Some("agent-complete");
            forwarded_clone.lock().push(event);
            if is_complete {
                if let Some(tx) = done_tx.lock().take() {
                    let _ = tx.send(());
                }
            }
        }
        Ok(())
    });

    spawn_event_forwarder(channel, receiver);
    tokio::time::timeout(Duration::from_secs(5), done_rx)
        .await
        .expect("forwarder should deliver agent-complete")
        .expect("done channel should be signaled");

    let events = forwarded.lock();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["type"].as_str(), Some("agent-stream"));
    assert_eq!(events[0]["content"].as_str(), Some("Hello world"));
    assert_eq!(events[1]["type"].as_str(), Some("agent-message"));
    assert_eq!(events[2]["type"].as_str(), Some("agent-complete"));
}
