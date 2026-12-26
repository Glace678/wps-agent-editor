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

    // Cancelled errors propagate without recording a failure or emitting an error event.
    let cancelled = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &target,
        &counters,
        Err(provider::cancelled_error()),
    );
    assert_eq!(cancelled.unwrap_err().code, "cancelled");
    assert_eq!(counters.lock().failures.len(), 1);

    runtime.finish_run(&run_id).await;
    assert!(rx.try_recv().is_err());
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
