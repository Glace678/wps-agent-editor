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

#[tokio::test]
async fn begin_run_enforces_max_active_runs_cap() {
    let runtime = AgentRuntime::default();
    let channel = || Channel::new(|_| Ok(()));

    for index in 0..MAX_ACTIVE_RUNS {
        let id = format!("run-cap-{index}");
        assert!(runtime.begin_run(&id, "main", channel()).is_ok());
    }

    let err = runtime
        .begin_run("run-cap-overflow", "main", channel())
        .unwrap_err();
    assert_eq!(err.code, codes::SESSION_LIMIT);

    // Finishing one run immediately restores a slot.
    runtime.finish_run("run-cap-0").await;
    assert!(runtime
        .begin_run("run-cap-overflow", "main", channel())
        .is_ok());

    for index in 1..MAX_ACTIVE_RUNS {
        runtime.finish_run(&format!("run-cap-{index}")).await;
    }
    runtime.finish_run("run-cap-overflow").await;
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
        .await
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

    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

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

    let mut message = AgentCollaborationEvent::new(&run_id, "agent-message");
    message.agent_id = Some("agent-1".to_owned());
    message.content = Some(expected_stream.clone());
    runtime
        .emit_event_for_window("main", &message)
        .expect("control event must not fail with EVENT_BACKPRESSURE after stream burst");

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

    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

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

#[tokio::test]
async fn cancel_run_drops_pending_documents_lock_before_notify_and_emit() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let runtime = Arc::new(AgentRuntime::default());
    let (run_id, cancellation) = runtime
        .begin_run("run-cancel", "main", Channel::new(|_| Ok(())))
        .unwrap();

    let (tx_target, rx_target) = oneshot::channel();
    let (tx_other, mut rx_other) = oneshot::channel();
    {
        let mut pending = runtime.pending_documents.lock();
        pending.insert(
            "req-target".to_owned(),
            PendingDocumentCommand {
                run_id: run_id.clone(),
                window_label: "main".to_owned(),
                sender: tx_target,
            },
        );
        pending.insert(
            "req-other".to_owned(),
            PendingDocumentCommand {
                run_id: "run-other".to_owned(),
                window_label: "main".to_owned(),
                sender: tx_other,
            },
        );
    }

    let notify_lock_free = Arc::new(AtomicBool::new(false));
    let runtime_for_notify = Arc::clone(&runtime);
    let notify_flag = Arc::clone(&notify_lock_free);
    let waiter = tokio::spawn(async move {
        let result = rx_target
            .await
            .expect("oneshot should receive cancellation");
        assert!(result.is_err());
        notify_flag.store(
            runtime_for_notify.pending_documents.try_lock().is_some(),
            Ordering::SeqCst,
        );
    });

    let mut emit_lock_free = false;
    let cancelled = runtime
        .cancel_run_with_emitter(&run_id, "main", || {
            emit_lock_free = runtime.pending_documents.try_lock().is_some();
            Ok(())
        })
        .unwrap();

    waiter.await.unwrap();

    assert!(cancelled);
    assert!(cancellation.is_cancelled());
    assert!(emit_lock_free);
    assert!(notify_lock_free.load(Ordering::SeqCst));
    assert!(runtime.pending_documents.lock().contains_key("req-other"));
    assert!(!runtime.pending_documents.lock().contains_key("req-target"));
    assert!(rx_other.try_recv().is_err());
    runtime.finish_run(&run_id).await;
}

#[tokio::test]
async fn finish_run_aborts_stalled_forwarder_and_cancel_window_cleans_up() {
    let runtime = AgentRuntime::default();
    let (run_id, cancellation) = runtime
        .begin_run("run-window-cleanup", "main", Channel::new(|_| Ok(())))
        .unwrap();
    assert_eq!(runtime.cancel_window("main"), 1);
    assert!(cancellation.is_cancelled());
    assert!(runtime
        .begin_run(&run_id, "main", Channel::new(|_| Ok(())))
        .is_ok());

    // Hold an extra control_tx clone so the forwarder cannot observe disconnect
    // and must be aborted by `finish_run_with_timeout`.
    let _held_tx = runtime
        .active_runs
        .lock()
        .get(&run_id)
        .expect("run should exist")
        .control_tx
        .clone();
    let started = std::time::Instant::now();
    runtime
        .finish_run_with_timeout(&run_id, Duration::from_millis(50))
        .await;
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(runtime
        .begin_run(&run_id, "main", Channel::new(|_| Ok(())))
        .is_ok());
    runtime.finish_run(&run_id).await;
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

    let attachments = vec![AgentAttachment {
        path: "/tmp/doc.txt".to_owned(),
        grant_id: "grant-1".to_owned(),
        name: "doc.txt".to_owned(),
        source: AttachmentSource::Picker,
    }];
    let resolved_paths = vec![PathBuf::from("/tmp/doc.txt")];
    let display_names = vec!["doc.txt".to_owned()];
    let initial = attachment_signature(
        "main",
        &attachments,
        &resolved_paths,
        &display_names,
        8192,
        &[(100, 1_000_000)],
    );
    let size_changed = attachment_signature(
        "main",
        &attachments,
        &resolved_paths,
        &display_names,
        8192,
        &[(101, 1_000_000)],
    );
    let mtime_changed = attachment_signature(
        "main",
        &attachments,
        &resolved_paths,
        &display_names,
        8192,
        &[(100, 2_000_000)],
    );
    assert_ne!(initial, size_changed);
    assert_ne!(initial, mtime_changed);
}

#[test]
fn directed_run_summary_partitions_results_failures_and_skipped() {
    let director = test_agent("director", "Director");
    let peer_ok = test_agent("peer-ok", "Peer OK");
    let peer_fail = test_agent("peer-fail", "Peer Fail");
    let peer_unused = test_agent("peer-unused", "Peer Unused");
    let selected = vec![
        director.clone(),
        peer_ok.clone(),
        peer_fail.clone(),
        peer_unused.clone(),
    ];

    let root_result = AgentTaskResult::from_agent(
        &director,
        "inv-director".to_owned(),
        "Final synthesis".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let ok_result = AgentTaskResult::from_agent(
        &peer_ok,
        "inv-peer-ok".to_owned(),
        "Peer OK output".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );

    let counters = Mutex::new(DelegationCounters::default());
    {
        let mut guard = counters.lock();
        guard.delegations = 2;
        guard
            .results
            .entry(peer_ok.id.clone())
            .or_default()
            .push(ok_result);
        guard
            .failures
            .push((peer_fail.id.clone(), "provider timeout".to_owned()));
    }

    let (results, complete_json) =
        finalize_directed_run_summary(&selected, &director.id, root_result, &counters).unwrap();
    let result_ids: Vec<&str> = results
        .iter()
        .map(|result| result.agent_id.as_str())
        .collect();
    assert_eq!(result_ids, vec!["director", "peer-ok"]);

    let payload: Value = serde_json::from_str(&complete_json).unwrap();
    let payload_result_ids: Vec<&str> = payload["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_result_ids, vec!["director", "peer-ok"]);

    let payload_failures = payload["failures"].as_array().unwrap();
    assert_eq!(payload_failures.len(), 1);
    assert_eq!(payload_failures[0]["agentId"], "peer-fail");
    assert_eq!(payload_failures[0]["error"], "provider timeout");

    let payload_skipped_ids: Vec<&str> = payload["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_skipped_ids, vec!["peer-unused"]);
}

#[tokio::test]
async fn delegation_error_records_failure_and_emits_scoped_error_event() {
    use tauri::ipc::InvokeResponseBody;

    let runtime = AgentRuntime::default();
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    let channel = Channel::new(move |body| {
        if let InvokeResponseBody::Json(serialized) = body {
            if let Ok(parsed) = serde_json::from_str::<Value>(&serialized) {
                let _ = tx.send(parsed);
            }
        }
        Ok(())
    });

    let (run_id, _) = runtime
        .begin_run("run-delegate-err", "main", channel)
        .unwrap();
    let target = test_agent("peer-fail", "Peer Fail");
    let counters = Mutex::new(DelegationCounters::default());

    let outcome = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &target,
        &counters,
        Err(AppError::new(codes::PROVIDER_ERROR, "upstream 502")),
        false,
    )
    .unwrap();
    assert_eq!(
        outcome,
        json!({ "success": false, "error": "upstream 502" })
    );
    assert_eq!(
        counters.lock().failures,
        vec![("peer-fail".to_owned(), "upstream 502".to_owned())]
    );

    let emitted = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("timed out waiting for scoped error event")
        .expect("channel closed before emitting error event");
    assert_eq!(emitted["type"], "error");
    assert_eq!(emitted["runId"], "run-delegate-err");
    assert_eq!(emitted["windowLabel"], "main");
    assert_eq!(emitted["agentId"], "peer-fail");
    assert_eq!(emitted["agentName"], "Peer Fail");
    assert_eq!(emitted["error"], "upstream 502");

    // Cancelled errors record the cancellation in counters.failures (so the
    // interrupted peer is not misclassified as skipped) without emitting a
    // scoped error event, and still propagate cancelled.
    let cancel_message = provider::cancelled_error().message;
    let cancelled = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &target,
        &counters,
        Err(provider::cancelled_error()),
        false,
    );
    assert_eq!(cancelled.unwrap_err().code, codes::CANCELLED);
    assert_eq!(counters.lock().failures.len(), 2);
    assert_eq!(
        counters.lock().failures[1],
        ("peer-fail".to_owned(), cancel_message.clone())
    );

    // Non-cancelled errors racing with cancellation record the cancellation
    // reason (not the raced transport error) without emitting a scoped error
    // event, and propagate cancelled.
    let raced_err = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &target,
        &counters,
        Err(AppError::new(codes::PROVIDER_ERROR, "socket closed")),
        true,
    );
    assert_eq!(raced_err.unwrap_err().code, codes::CANCELLED);
    assert_eq!(counters.lock().failures.len(), 3);
    assert_eq!(
        counters.lock().failures[2],
        ("peer-fail".to_owned(), cancel_message)
    );

    // A peer result finishing right as cancellation fires is still preserved in
    // counters.results while propagating cancelled to skip extra agent-tool events.
    let completed_peer = test_agent("peer-ok", "Peer OK");
    let completed_result = AgentTaskResult::from_agent(
        &completed_peer,
        "inv-peer-ok".to_owned(),
        "Completed right before cancel".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let raced_ok = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &completed_peer,
        &counters,
        Ok(completed_result),
        true,
    );
    assert_eq!(raced_ok.unwrap_err().code, codes::CANCELLED);
    assert_eq!(
        counters
            .lock()
            .results
            .get("peer-ok")
            .map(Vec::len)
            .unwrap_or(0),
        1
    );
    assert_eq!(counters.lock().failures.len(), 3);

    runtime.finish_run(&run_id).await;
    assert!(rx.try_recv().is_err());
}

#[test]
fn directed_cancellation_preserves_completed_peers_and_records_root_failure() {
    let director = test_agent("director", "Director");
    let peer_ok = test_agent("peer-ok", "Peer OK");
    let peer_unused = test_agent("peer-unused", "Peer Unused");
    let selected = vec![director.clone(), peer_ok.clone(), peer_unused.clone()];

    let ok_result = AgentTaskResult::from_agent(
        &peer_ok,
        "inv-peer-ok".to_owned(),
        "Peer OK output".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let counters = Mutex::new(DelegationCounters::default());
    counters
        .lock()
        .results
        .entry(peer_ok.id.clone())
        .or_default()
        .push(ok_result);

    let cancel_error = provider::cancelled_error();
    let cancel_message = cancel_error.message.clone();
    let finalized = finalize_directed_run(
        "run-dir-cancel",
        &selected,
        &director.id,
        Err(cancel_error),
        &counters,
        true,
    )
    .unwrap();
    let results = finalized.result.unwrap();
    let event = finalized.terminal_event;

    assert_eq!(event.event_type, "run-cancelled");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].agent_id, "peer-ok");

    let payload: Value = serde_json::from_str(event.content.as_deref().unwrap()).unwrap();
    let payload_results = payload["results"].as_array().unwrap();
    assert_eq!(payload_results.len(), 1);
    assert_eq!(payload_results[0]["agentId"], "peer-ok");
    assert_eq!(payload_results[0]["response"], "Peer OK output");

    let payload_failures = payload["failures"].as_array().unwrap();
    assert_eq!(payload_failures.len(), 1);
    assert_eq!(payload_failures[0]["agentId"], "director");
    assert_eq!(payload_failures[0]["error"], cancel_message);

    let payload_skipped: Vec<&str> = payload["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_skipped, vec!["peer-unused"]);
}

#[test]
fn directed_cancellation_with_zero_completed_peers_returns_empty_results() {
    let director = test_agent("director", "Director");
    let peer_a = test_agent("peer-a", "Peer A");
    let selected = vec![director.clone(), peer_a.clone()];
    let counters = Mutex::new(DelegationCounters::default());

    let finalized = finalize_directed_run(
        "run-dir-cancel-empty",
        &selected,
        &director.id,
        Err(AppError::new(codes::PROVIDER_ERROR, "stream aborted")),
        &counters,
        true,
    )
    .unwrap();
    let results = finalized.result.unwrap();
    let event = finalized.terminal_event;

    assert_eq!(event.event_type, "run-cancelled");
    assert!(results.is_empty());

    let payload: Value = serde_json::from_str(event.content.as_deref().unwrap()).unwrap();
    assert!(payload["results"].as_array().unwrap().is_empty());
    let payload_failures = payload["failures"].as_array().unwrap();
    assert_eq!(payload_failures.len(), 1);
    assert_eq!(payload_failures[0]["agentId"], "director");
    assert_eq!(payload_failures[0]["error"], "stream aborted");
    let payload_skipped: Vec<&str> = payload["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_skipped, vec!["peer-a"]);
}

#[test]
fn directed_cancellation_after_root_completion_preserves_root_and_peers() {
    let director = test_agent("director", "Director");
    let peer_ok = test_agent("peer-ok", "Peer OK");
    let peer_unused = test_agent("peer-unused", "Peer Unused");
    let selected = vec![director.clone(), peer_ok.clone(), peer_unused.clone()];

    let root_result = AgentTaskResult::from_agent(
        &director,
        "inv-director".to_owned(),
        "Director final output".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let ok_result = AgentTaskResult::from_agent(
        &peer_ok,
        "inv-peer-ok".to_owned(),
        "Peer OK output".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let counters = Mutex::new(DelegationCounters::default());
    counters
        .lock()
        .results
        .entry(peer_ok.id.clone())
        .or_default()
        .push(ok_result);

    let finalized = finalize_directed_run(
        "run-dir-cancel-after-root",
        &selected,
        &director.id,
        Ok(root_result),
        &counters,
        true,
    )
    .unwrap();
    let results = finalized.result.unwrap();
    let event = finalized.terminal_event;

    assert_eq!(event.event_type, "run-cancelled");
    let result_ids: Vec<&str> = results
        .iter()
        .map(|result| result.agent_id.as_str())
        .collect();
    assert_eq!(result_ids, vec!["director", "peer-ok"]);

    let payload: Value = serde_json::from_str(event.content.as_deref().unwrap()).unwrap();
    let payload_result_ids: Vec<&str> = payload["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_result_ids, vec!["director", "peer-ok"]);
    assert!(payload["failures"].as_array().unwrap().is_empty());
    let payload_skipped: Vec<&str> = payload["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_skipped, vec!["peer-unused"]);
}

#[test]
fn directed_non_cancelled_error_still_propagates() {
    let director = test_agent("director", "Director");
    let peer_ok = test_agent("peer-ok", "Peer OK");
    let selected = vec![director.clone(), peer_ok.clone()];
    let counters = Mutex::new(DelegationCounters::default());

    let finalized = finalize_directed_run(
        "run-dir-err",
        &selected,
        &director.id,
        Err(AppError::new(codes::PROVIDER_ERROR, "upstream 500")),
        &counters,
        false,
    )
    .unwrap();
    let err = finalized.result.unwrap_err();

    assert_eq!(err.code, codes::PROVIDER_ERROR);
    assert_eq!(err.message, "upstream 500");
    assert_eq!(finalized.terminal_event.event_type, "error");
    assert_eq!(
        finalized.terminal_event.error.as_deref(),
        Some("upstream 500")
    );
}

#[tokio::test]
async fn directed_cancellation_classifies_active_peer_as_failure_not_skipped() {
    let runtime = AgentRuntime::default();
    let (run_id, _) = runtime
        .begin_run(
            "run-dir-cancel-active-peer",
            "main",
            Channel::new(|_| Ok(())),
        )
        .unwrap();

    let director = test_agent("director", "Director");
    let peer_a = test_agent("peer_a", "Peer A");
    let peer_b = test_agent("peer_b", "Peer B");
    let selected = vec![director.clone(), peer_a.clone(), peer_b.clone()];
    let counters = Mutex::new(DelegationCounters::default());

    let cancel_err = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &peer_a,
        &counters,
        Err(provider::cancelled_error()),
        true,
    )
    .unwrap_err();
    assert_eq!(cancel_err.code, codes::CANCELLED);

    let finalized = finalize_directed_run(
        &run_id,
        &selected,
        &director.id,
        Err(provider::cancelled_error()),
        &counters,
        true,
    )
    .unwrap();
    let results = finalized.result.unwrap();
    assert!(results.is_empty());
    assert_eq!(finalized.terminal_event.event_type, "run-cancelled");

    let payload: Value =
        serde_json::from_str(finalized.terminal_event.content.as_deref().unwrap()).unwrap();
    let failure_ids: Vec<&str> = payload["failures"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(failure_ids, vec!["peer_a", "director"]);

    let skipped_ids: Vec<&str> = payload["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(skipped_ids, vec!["peer_b"]);

    runtime.finish_run(&run_id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn directed_non_cancelled_failure_preserves_completed_peers_and_emits_single_terminal_error()
{
    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let channel = Channel::new(move |body| {
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let (run_id, _) = runtime
        .begin_run("run-dir-non-cancel-err", "main", channel)
        .unwrap();

    let director = test_agent("director", "Director");
    let peer_ok = test_agent("peer-ok", "Peer OK");
    let peer_fail = test_agent("peer-fail", "Peer Fail");
    let peer_unused = test_agent("peer-unused", "Peer Unused");
    let selected = vec![
        director.clone(),
        peer_ok.clone(),
        peer_fail.clone(),
        peer_unused.clone(),
    ];

    let ok_result = AgentTaskResult::from_agent(
        &peer_ok,
        "inv-peer-ok".to_owned(),
        "Completed peer summary".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let counters = Mutex::new(DelegationCounters::default());
    {
        let mut guard = counters.lock();
        guard
            .results
            .entry(peer_ok.id.clone())
            .or_default()
            .push(ok_result);
        guard
            .failures
            .push((peer_fail.id.clone(), "peer timeout".to_owned()));
    }

    let finalized = finalize_directed_run(
        &run_id,
        &selected,
        &director.id,
        Err(AppError::new(
            codes::PROVIDER_ERROR,
            "director synthesis 500",
        )),
        &counters,
        false,
    )
    .unwrap();
    let err = emit_finalized_run_outcome(&runtime, "main", &run_id, finalized)
        .await
        .unwrap_err();
    assert_eq!(err.code, codes::PROVIDER_ERROR);
    assert_eq!(err.message, "director synthesis 500");
    assert!(runtime.has_emitted_run_terminal_event(&run_id));

    // Simulate agents_run_task fallback handler: must NOT emit a duplicate error event.
    runtime
        .emit_fallback_error_for_window("main", &run_id, &err)
        .await;
    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    assert_eq!(frames.len(), 1, "expected exactly one terminal error event");
    assert_eq!(frames[0]["type"], "error");
    assert_eq!(frames[0]["error"], "director synthesis 500");

    let content: Value = serde_json::from_str(frames[0]["content"].as_str().unwrap()).unwrap();
    let payload_results = content["results"].as_array().unwrap();
    assert_eq!(payload_results.len(), 1);
    assert_eq!(payload_results[0]["agentId"], "peer-ok");
    assert_eq!(payload_results[0]["response"], "Completed peer summary");

    let payload_failures = content["failures"].as_array().unwrap();
    assert_eq!(payload_failures.len(), 2);
    assert_eq!(payload_failures[0]["agentId"], "peer-fail");
    assert_eq!(payload_failures[0]["error"], "peer timeout");
    assert_eq!(payload_failures[1]["agentId"], "director");
    assert_eq!(payload_failures[1]["error"], "director synthesis 500");

    let payload_skipped: Vec<&str> = content["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_skipped, vec!["peer-unused"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fallback_error_emits_when_no_prior_run_terminal_event_was_sent() {
    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let channel = Channel::new(move |body| {
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let (run_id, _) = runtime
        .begin_run("run-fallback-err", "main", channel)
        .unwrap();
    // Emitting a per-agent completion must NOT suppress run-level fallback errors.
    let agent_done = AgentCollaborationEvent::new(&run_id, "agent-complete");
    runtime
        .emit_terminal_event_for_window("main", &agent_done)
        .await
        .unwrap();
    assert!(!runtime.has_emitted_run_terminal_event(&run_id));

    let err = AppError::new(codes::AGENT_COLLABORATION_FAILED, "all peers failed");
    runtime
        .emit_fallback_error_for_window("main", &run_id, &err)
        .await;
    assert!(runtime.has_emitted_run_terminal_event(&run_id));
    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["type"], "agent-complete");
    assert_eq!(frames[1]["type"], "error");
    assert_eq!(frames[1]["error"], "all peers failed");
}

fn build_batch_command(edits: Value) -> AppResult<Value> {
    let agent = test_agent("editor-agent", "Editor Agent");
    build_document_command(
        &ParsedToolCall {
            tool: "batch_edits".to_owned(),
            args: serde_json::from_value(json!({ "edits": edits })).unwrap(),
        },
        "run-batch",
        &agent,
        "op-batch",
    )
}

#[test]
fn batch_edits_rejects_disallowed_code_actions_and_nested_batches() {
    let disallowed_cases = [
        json!({ "tool": "insert_code_text", "args": { "text": "let x = 1;" } }),
        json!({ "action": "insertCodeText", "text": "let x = 1;" }),
        json!({ "tool": "replace_code_range", "args": { "line": 1, "column": 1, "endLine": 1, "endColumn": 5, "text": "x" } }),
        json!({ "action": "replaceCodeRange", "line": 1, "column": 1, "endLine": 1, "endColumn": 5, "text": "x" }),
        json!({ "tool": "delete_code_range", "args": { "line": 1, "column": 1, "endLine": 1, "endColumn": 5 } }),
        json!({ "action": "deleteCodeRange", "line": 1, "column": 1, "endLine": 1, "endColumn": 5 }),
        json!({ "tool": "batch_edits", "args": { "edits": [{ "tool": "insert_text", "args": { "text": "nested" } }] } }),
        json!({ "action": "batchEdits", "edits": [{ "action": "insertText", "text": "nested" }] }),
        json!({ "tool": "run_code", "args": { "code": "1+1" } }),
        json!({ "action": "replaceText", "tool": "insert_text", "search": "a", "replace": "b" }),
        json!({ "tool": "insert_text", "args": "not-an-object" }),
    ];

    for bad_entry in disallowed_cases {
        let err = build_batch_command(json!([bad_entry]))
            .expect_err("disallowed or malformed batch_edits sub-command must be rejected");
        assert_eq!(err.code, codes::INVALID_ARGUMENT);
    }
}

#[test]
fn batch_edits_enforces_single_and_cumulative_set_cells_caps_and_scalar_validation() {
    let make_cells = |count: usize| -> Vec<Value> {
        (0..count)
            .map(|idx| json!({ "row": idx / 20, "col": idx % 20, "value": idx }))
            .collect()
    };

    // Single nested set_cells exceeding MAX_SET_CELLS (501 entries) is rejected.
    let err = build_batch_command(json!([
        { "tool": "set_cells", "args": { "sheet": "Sheet1", "cells": make_cells(501) } }
    ]))
    .expect_err("nested set_cells with 501 entries must be rejected");
    assert_eq!(err.code, codes::INVALID_ARGUMENT);

    // Multiple nested set_cells whose cumulative count exceeds MAX_SET_CELLS (300 + 201 = 501) is rejected.
    let err = build_batch_command(json!([
        { "tool": "set_cells", "args": { "sheet": "Sheet1", "cells": make_cells(300) } },
        { "action": "setCells", "sheet": "Sheet1", "cells": make_cells(201) }
    ]))
    .expect_err("cumulative set_cells exceeding 500 entries must be rejected");
    assert_eq!(err.code, codes::INVALID_ARGUMENT);

    // Nested set_cells (500) + set_cell_value (1) = 501 is rejected.
    let err = build_batch_command(json!([
        { "tool": "set_cells", "args": { "sheet": "Sheet1", "cells": make_cells(500) } },
        { "tool": "set_cell_value", "args": { "sheet": "Sheet1", "ref": "Z1", "value": "overflow" } }
    ]))
    .expect_err("cumulative set_cells + set_cell_value exceeding 500 entries must be rejected");
    assert_eq!(err.code, codes::INVALID_ARGUMENT);

    // Exact boundary (250 + 249 + 1 = 500) succeeds.
    let ok = build_batch_command(json!([
        { "tool": "set_cells", "args": { "sheet": "Sheet1", "cells": make_cells(250) } },
        { "action": "setCells", "sheet": "Sheet1", "cells": make_cells(249) },
        { "action": "setCellValue", "sheet": "Sheet1", "ref": "A1", "value": "boundary" }
    ]))
    .expect("cumulative cell count equal to 500 must be allowed");
    assert_eq!(ok["edits"].as_array().unwrap().len(), 3);

    // Oversized cell scalar in nested set_cells and set_cell_value is rejected with TOOL_ARGUMENT_TOO_LARGE.
    let oversized = "x".repeat(MAX_TOOL_ARGUMENT_CHARS + 1);
    for bad_scalar_batch in [
        json!([{ "tool": "set_cells", "args": { "cells": [{ "ref": "A1", "value": oversized }] } }]),
        json!([{ "action": "setCellValue", "ref": "A1", "value": oversized }]),
    ] {
        let err = build_batch_command(bad_scalar_batch)
            .expect_err("oversized nested cell scalar must be rejected");
        assert_eq!(err.code, codes::TOOL_ARGUMENT_TOO_LARGE);
    }

    // Non-scalar (nested object or array) cell values are rejected.
    for non_scalar_batch in [
        json!([{ "tool": "set_cells", "args": { "cells": [{ "ref": "A1", "value": { "nested": 1 } }] } }]),
        json!([{ "tool": "set_cells", "args": { "cells": [{ "ref": "A1", "value": [1, 2, 3] }] } }]),
        json!([{ "action": "setCellValue", "ref": "A1", "value": { "nested": true } }]),
        json!([{ "action": "setCellValue", "ref": "A1", "value": ["a", "b"] }]),
    ] {
        let err = build_batch_command(non_scalar_batch)
            .expect_err("non-scalar nested cell value must be rejected");
        assert_eq!(err.code, codes::INVALID_ARGUMENT);
    }
}

#[test]
fn batch_edits_normalizes_mixed_tool_args_and_flat_action_formats() {
    let command = build_batch_command(json!([
        {
            "tool": "insert_text",
            "args": {
                "text": "Header",
                "position": "start",
                "unexpectedArg": "drop-me"
            }
        },
        {
            "action": "replaceText",
            "search": "old",
            "replace": "new",
            "all": true,
            "extraTopField": 999
        },
        {
            "tool": "set_cell_value",
            "args": {
                "sheet": "Summary",
                "ref": "B2",
                "value": 42,
                "allowOverwriteFormula": true,
                "stray": "remove"
            }
        },
        {
            "action": "setCells",
            "sheet": "Summary",
            "cells": [
                { "ref": "C2", "value": "Total", "extraCellProp": "strip" }
            ],
            "strayTop": true
        }
    ]))
    .expect("valid mixed batch_edits must succeed");

    assert_eq!(command["action"], "batchEdits");
    assert_eq!(command["operationId"], "op-batch");
    assert_eq!(command["runId"], "run-batch");
    assert_eq!(command["agentId"], "editor-agent");
    assert_eq!(command["agentName"], "Editor Agent");

    let edits = command["edits"].as_array().expect("edits array");
    assert_eq!(edits.len(), 4);

    assert_eq!(edits[0]["action"], "insertText");
    assert_eq!(edits[0]["text"], "Header");
    assert_eq!(edits[0]["position"], "start");
    assert!(edits[0].get("unexpectedArg").is_none());

    assert_eq!(edits[1]["action"], "replaceText");
    assert_eq!(edits[1]["search"], "old");
    assert_eq!(edits[1]["replace"], "new");
    assert_eq!(edits[1]["all"], true);
    assert!(edits[1].get("extraTopField").is_none());

    assert_eq!(edits[2]["action"], "setCellValue");
    assert_eq!(edits[2]["sheet"], "Summary");
    assert_eq!(edits[2]["ref"], "B2");
    assert_eq!(edits[2]["value"], 42);
    assert_eq!(edits[2]["allowOverwriteFormula"], true);
    assert!(edits[2].get("stray").is_none());

    assert_eq!(edits[3]["action"], "setCells");
    assert_eq!(edits[3]["sheet"], "Summary");
    assert!(edits[3].get("strayTop").is_none());
    let cells = edits[3]["cells"].as_array().expect("cells array");
    assert_eq!(cells.len(), 1);
    assert_eq!(cells[0]["ref"], "C2");
    assert_eq!(cells[0]["value"], "Total");
    assert!(cells[0].get("extraCellProp").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_events_wait_across_brief_stall_and_deliver_in_order() {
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

    let (run_id, _) = runtime
        .begin_run("run-terminal-brief-stall", "main", channel)
        .unwrap();

    // First frame enters the stalled IPC callback.
    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    // Fill all 128 control queue slots while the forwarder is blocked.
    for index in 0..CONTROL_QUEUE_CAPACITY {
        let mut doc_event = AgentCollaborationEvent::new(&run_id, "document-cursor-moved");
        doc_event.message = Some(format!("cursor-{index}"));
        runtime.emit_event_for_window("main", &doc_event).unwrap();
    }

    // Non-terminal emission remains non-blocking and fails immediately.
    let overflow_non_terminal = AgentCollaborationEvent::new(&run_id, "document-cursor-moved");
    assert_eq!(
        runtime
            .emit_event_for_window("main", &overflow_non_terminal)
            .unwrap_err()
            .code,
        codes::EVENT_BACKPRESSURE
    );

    // Unblock the channel after a brief pause while terminal events await slots.
    let gate_release = Arc::clone(&gate);
    let unblocker = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (lock, cvar) = &*gate_release;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    });

    let terminal_error = AppError::internal("transient stall error");
    runtime
        .emit_error_for_window("main", &run_id, &terminal_error)
        .await
        .expect("error terminal event should wait across brief stall");
    runtime
        .emit_cancelled_for_window("main", &run_id)
        .await
        .expect("run-cancelled terminal event should wait across brief stall");
    let complete = AgentCollaborationEvent::new(&run_id, "run-complete");
    runtime
        .emit_terminal_event_for_window("main", &complete)
        .await
        .expect("run-complete terminal event should wait across brief stall");

    unblocker.await.unwrap();
    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    assert_eq!(frames.len(), 1 + CONTROL_QUEUE_CAPACITY + 3);
    let tail_types: Vec<&str> = frames[frames.len() - 3..]
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(tail_types, vec!["error", "run-cancelled", "run-complete"]);
    assert_eq!(
        frames[frames.len() - 3]
            .get("error")
            .and_then(Value::as_str),
        Some("transient stall error")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_event_times_out_on_permanent_stall_and_finish_run_aborts_cleanly() {
    let runtime = AgentRuntime::default();
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let gate_clone = Arc::clone(&gate);
    let stalled_notify = Arc::new(tokio::sync::Notify::new());
    let stalled_notify_clone = Arc::clone(&stalled_notify);
    let first_event = Arc::new(std::sync::atomic::AtomicBool::new(true));

    let channel = Channel::new(move |_| {
        if first_event.swap(false, std::sync::atomic::Ordering::SeqCst) {
            stalled_notify_clone.notify_one();
            let (lock, cvar) = &*gate_clone;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = cvar.wait(released).unwrap();
            }
        }
        Ok(())
    });

    let (run_id, _) = runtime
        .begin_run("run-terminal-permanent-stall", "main", channel)
        .unwrap();

    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    for _ in 0..CONTROL_QUEUE_CAPACITY {
        let doc_event = AgentCollaborationEvent::new(&run_id, "document-cursor-moved");
        runtime.emit_event_for_window("main", &doc_event).unwrap();
    }

    let complete = AgentCollaborationEvent::new(&run_id, "run-complete");
    let send_started = std::time::Instant::now();
    let err = runtime
        .emit_terminal_event_for_window_with_timeout("main", &complete, Duration::from_millis(60))
        .await
        .expect_err("terminal event should time out on permanently stalled channel");
    assert_eq!(err.code, codes::EVENT_BACKPRESSURE);
    assert!(send_started.elapsed() >= Duration::from_millis(50));
    assert!(send_started.elapsed() < Duration::from_secs(1));

    let finish_started = std::time::Instant::now();
    runtime
        .finish_run_with_timeout(&run_id, Duration::from_millis(60))
        .await;
    assert!(finish_started.elapsed() < Duration::from_secs(1));

    // Release the test condvar gate after finish_run returns so the aborted
    // worker callback exits cleanly during test teardown.
    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_event_returns_expired_immediately_when_channel_disconnects() {
    let runtime = AgentRuntime::default();
    let channel = Channel::new(|_| {
        Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "webview channel closed",
        )))
    });

    let (run_id, cancellation) = runtime
        .begin_run("run-terminal-disconnect", "main", channel)
        .unwrap();

    let control_tx = runtime
        .active_runs
        .lock()
        .get(&run_id)
        .expect("run should exist")
        .control_tx
        .clone();

    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime.emit_event_for_window("main", &start).unwrap();

    tokio::time::timeout(Duration::from_secs(1), cancellation.cancelled())
        .await
        .expect("forwarder should cancel run on Channel::send error");
    tokio::time::timeout(Duration::from_secs(1), control_tx.closed())
        .await
        .expect("forwarder should drop control_rx after exiting");

    let complete = AgentCollaborationEvent::new(&run_id, "run-complete");
    let started = std::time::Instant::now();
    let err = runtime
        .emit_terminal_event_for_window_with_timeout("main", &complete, Duration::from_secs(5))
        .await
        .expect_err("terminal event should fail immediately when channel is disconnected");
    assert_eq!(err.code, codes::AGENT_RUN_EXPIRED);
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "disconnected channel should not wait for send timeout; elapsed={:?}",
        started.elapsed()
    );

    runtime.finish_run(&run_id).await;
}

#[test]
fn evict_attachment_session_and_clear_attachment_cache_drop_entries() {
    let runtime = AgentRuntime::default();
    runtime.insert_attachment_session_for_test("conv-a", "msg-1", &"a".repeat(4096));
    runtime.insert_attachment_session_for_test("conv-b", "msg-2", &"b".repeat(8192));
    assert_eq!(runtime.attachment_cache_stats().0, 2);
    assert!(runtime.attachment_cache_stats().1 >= 4096 + 8192);

    // Whitespace-only or unknown ids do not affect cached sessions.
    runtime.evict_attachment_session("   ");
    runtime.evict_attachment_session("conv-missing");
    assert_eq!(runtime.attachment_cache_stats().0, 2);

    // Trimmed id evicts only the target conversation and releases its bytes.
    runtime.evict_attachment_session(" conv-a ");
    assert!(!runtime.has_attachment_session("conv-a"));
    assert!(runtime.has_attachment_session("conv-b"));
    assert_eq!(runtime.attachment_cache_stats(), (1, "msg-2".len() + 8192));

    // clear_attachment_cache drops all remaining sessions and resets total bytes to zero.
    runtime.clear_attachment_cache();
    assert!(!runtime.has_attachment_session("conv-b"));
    assert_eq!(runtime.attachment_cache_stats(), (0, 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pre_cancelled_agent_turn_skips_attachments_and_emits_no_agent_start() {
    let temp = tempfile::tempdir().unwrap();
    let files = FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
    let owner = "main";

    let mut attachments = Vec::new();
    for idx in 1..=3 {
        let name = format!("doc-{idx}.txt");
        let path = temp.path().join(&name);
        std::fs::write(&path, format!("attachment body {idx}")).unwrap();
        let granted = files
            .access
            .grant_existing(
                owner,
                &path,
                false,
                crate::files::access::GrantSource::Attachment,
            )
            .unwrap();
        attachments.push(super::super::models::AgentAttachment {
            path: granted.path,
            grant_id: granted.grant_id,
            name,
            source: super::super::models::AttachmentSource::Picker,
        });
    }

    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let channel = Channel::new(move |body| {
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let (run_id, cancellation) = runtime
        .begin_run("run-pre-cancelled", owner, channel)
        .unwrap();
    cancellation.cancel();

    let agent = test_agent("agent-1", "Writer");
    let message = ChatMessage {
        role: ChatRole::User,
        content: "summarize attachments".to_owned(),
        attachments: Some(attachments),
    };

    let error = agent_turn::prepare_agent_turn(
        &runtime,
        &files,
        owner,
        &run_id,
        &cancellation,
        &agent,
        vec![message],
        "conv-pre-cancelled-turn",
        true,
        None,
    )
    .await
    .unwrap_err();

    assert_eq!(error.code, codes::CANCELLED);
    runtime.finish_run(&run_id).await;

    let frames = delivered.lock().clone();
    assert!(
        frames.is_empty(),
        "pre-cancelled turn must not emit agent-start or any other event, got: {frames:?}"
    );
    assert!(
        runtime
            .attachment_cache
            .lock()
            .get("conv-pre-cancelled-turn")
            .is_none(),
        "pre-cancelled turn must not extract or cache attachments"
    );
}

#[tokio::test]
async fn cancel_window_runs_clears_active_runs_pending_docs_and_unblocks_document_lock() {
    let runtime = Arc::new(AgentRuntime::default());
    let (run_id, cancellation) = runtime
        .begin_run("run-reload-active", "main", Channel::new(|_| Ok(())))
        .unwrap();

    let (tx, rx) = oneshot::channel();
    runtime.pending_documents.lock().insert(
        "req-reload-1".to_owned(),
        PendingDocumentCommand {
            run_id: run_id.clone(),
            window_label: "main".to_owned(),
            sender: tx,
        },
    );

    // Simulate an in-flight document tool holding document_locks["main"] while
    // awaiting the renderer answer or cancellation.
    let doc_lock = runtime.document_lock("main").await;
    let doc_guard = doc_lock.clone().lock_owned().await;
    let tool_cancel = cancellation.clone();
    let tool_task = tokio::spawn(async move {
        let _guard = doc_guard;
        document_tools::await_document_result(rx, &tool_cancel).await
    });

    // Trigger reload cancellation for "main".
    assert_eq!(runtime.cancel_window_runs("main"), 1);

    // Active run and pending document entries must be cleared immediately and
    // the cancellation token must be cancelled.
    assert!(runtime.active_runs.lock().is_empty());
    assert!(cancellation.is_cancelled());
    assert!(runtime.pending_documents.lock().is_empty());

    // The in-flight document tool exits promptly without waiting on
    // DOCUMENT_ANSWER_TIMEOUT or DOCUMENT_GRACE.
    let tool_outcome = tokio::time::timeout(Duration::from_secs(1), tool_task)
        .await
        .expect("in-flight document tool should exit immediately on reload")
        .expect("tool task should not panic");
    assert!(
        matches!(
            tool_outcome,
            Err(document_tools::DocumentResultFailure::Cancelled)
        ) || matches!(&tool_outcome, Ok(Err(err)) if err.code == codes::CANCELLED),
        "expected cancelled outcome, got {tool_outcome:?}"
    );

    // Subsequent document_locks acquisition succeeds immediately after reload.
    let next_lock = runtime.document_lock("main").await;
    let acquired = tokio::time::timeout(Duration::from_millis(200), next_lock.lock_owned()).await;
    assert!(
        acquired.is_ok(),
        "post-reload document_locks acquisition should succeed immediately"
    );

    // Idempotent when called again on an idle window.
    assert_eq!(runtime.cancel_window_runs("main"), 0);
}

#[tokio::test]
async fn cancel_window_runs_preserves_document_lock_entry_while_cancel_window_removes_it() {
    let runtime = AgentRuntime::default();
    let (run_id, _) = runtime
        .begin_run("run-lock-entry", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let original_lock = runtime.document_lock("main").await;
    assert!(runtime.document_locks.lock().contains_key("main"));

    // Reload keeps the per-window serialization lock entry intact.
    assert_eq!(runtime.cancel_window_runs("main"), 1);
    assert!(runtime.document_locks.lock().contains_key("main"));
    let lock_after_reload = runtime.document_lock("main").await;
    assert!(Arc::ptr_eq(&original_lock, &lock_after_reload));

    // Re-running on the surviving window label and then destroying the window
    // removes the document_locks entry.
    let _ = runtime
        .begin_run(&run_id, "main", Channel::new(|_| Ok(())))
        .unwrap();
    assert_eq!(runtime.cancel_window("main"), 1);
    assert!(!runtime.document_locks.lock().contains_key("main"));
}
