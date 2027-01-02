use super::*;

// `begin_run` creates a Tokio mpsc queue and spawns the event forwarder, so
// the test needs a runtime context (wps_02 D-6).
#[tokio::test]
async fn active_run_ids_are_unique_until_finished() {
    let runtime = AgentRuntime::default();
    let channel = || Channel::new(|_| Ok(()));
    let run = runtime.begin_run("run-1", "main", channel()).unwrap();
    assert_eq!(run.run_id(), "run-1");
    assert_eq!(
        runtime
            .begin_run("run-1", "main", channel())
            .err()
            .expect("duplicate run id should fail")
            .code,
        "run-already-active"
    );
    run.finish().await;
    let run_again = runtime.begin_run("run-1", "main", channel()).unwrap();
    run_again.finish().await;
}

#[tokio::test]
async fn begin_run_enforces_max_active_runs_cap() {
    let runtime = AgentRuntime::default();
    let channel = || Channel::new(|_| Ok(()));

    let mut guards = Vec::with_capacity(MAX_ACTIVE_RUNS);
    for index in 0..MAX_ACTIVE_RUNS {
        let id = format!("run-cap-{index}");
        guards.push(runtime.begin_run(&id, "main", channel()).unwrap());
    }

    let err = runtime
        .begin_run("run-cap-overflow", "main", channel())
        .err()
        .expect("exceeding MAX_ACTIVE_RUNS should fail");
    assert_eq!(err.code, codes::SESSION_LIMIT);

    // Finishing one run immediately restores a slot.
    let first = guards.remove(0);
    first.finish().await;
    let overflow = runtime
        .begin_run("run-cap-overflow", "main", channel())
        .unwrap();

    for guard in guards {
        guard.finish().await;
    }
    overflow.finish().await;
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

    let run = runtime.begin_run("run-drain", "main", channel).unwrap();
    let mut start = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    start.agent_id = Some("agent-1".to_owned());
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();

    let mut delta = AgentCollaborationEvent::new(run.run_id(), "agent-stream");
    delta.agent_id = Some("agent-1".to_owned());
    delta.operation_id = Some("stream:agent-1:op1".to_owned());
    delta.content = Some("partial".to_owned());
    runtime
        .emit_event_for_window("main", run.instance_id(), &delta)
        .unwrap();

    let terminal_error = AppError::internal("provider failed");
    runtime
        .emit_error_for_window("main", run.run_id(), run.instance_id(), &terminal_error)
        .await
        .unwrap();

    run.finish().await;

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

    let run = runtime
        .begin_run("run-disconnect", "main", channel)
        .unwrap();
    let cancellation = run.cancellation().clone();
    assert!(!cancellation.is_cancelled());

    let event = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &event)
        .unwrap();

    tokio::time::timeout(Duration::from_secs(1), cancellation.cancelled())
        .await
        .expect("forwarder should cancel active run promptly on Channel::send error");
    assert!(cancellation.is_cancelled());

    run.finish().await;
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

    let run = runtime.begin_run("run-burst", "main", channel).unwrap();

    let start = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    let mut expected_stream = String::new();
    for index in 0..200 {
        let chunk = format!("t{index}-");
        expected_stream.push_str(&chunk);
        let mut delta = AgentCollaborationEvent::new(run.run_id(), "agent-stream");
        delta.agent_id = Some("agent-1".to_owned());
        delta.operation_id = Some("stream:agent-1:round0".to_owned());
        delta.content = Some(chunk);
        runtime
            .emit_event_for_window("main", run.instance_id(), &delta)
            .unwrap();
    }

    let mut message = AgentCollaborationEvent::new(run.run_id(), "agent-message");
    message.agent_id = Some("agent-1".to_owned());
    message.content = Some(expected_stream.clone());
    runtime
        .emit_event_for_window("main", run.instance_id(), &message)
        .expect("control event must not fail with EVENT_BACKPRESSURE after stream burst");

    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
    run.finish().await;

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

    let run = runtime.begin_run("run-cap", "main", channel).unwrap();

    let start = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    let chunk = "a".repeat(1024);
    for _ in 0..80 {
        let mut delta = AgentCollaborationEvent::new(run.run_id(), "agent-stream");
        delta.agent_id = Some("agent-1".to_owned());
        delta.operation_id = Some("stream:agent-1:cap".to_owned());
        delta.content = Some(chunk.clone());
        runtime
            .emit_event_for_window("main", run.instance_id(), &delta)
            .unwrap();
    }

    let (buffered, dropped) = {
        let runs = runtime.active_runs.lock();
        let active = runs.get(run.run_id()).expect("run should still be active");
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
    run.finish().await;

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
    let run = runtime
        .begin_run("run-cancel", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let cancellation = run.cancellation().clone();

    let (tx_target, rx_target) = oneshot::channel();
    let (tx_other, mut rx_other) = oneshot::channel();
    {
        let mut pending = runtime.pending_documents.lock();
        let (wait_tx_target, _wait_rx_target) =
            watch::channel(document_tools::ApprovalWaitSignal::Resumed);
        let (wait_tx_other, _wait_rx_other) =
            watch::channel(document_tools::ApprovalWaitSignal::Resumed);
        pending.insert(
            "req-target".to_owned(),
            PendingDocumentCommand {
                run_id: run.run_id().to_owned(),
                instance_id: run.instance_id(),
                window_label: "main".to_owned(),
                operation_id: "op-target".to_owned(),
                sender: tx_target,
                approval_wait_tx: wait_tx_target,
            },
        );
        pending.insert(
            "req-other".to_owned(),
            PendingDocumentCommand {
                run_id: "run-other".to_owned(),
                instance_id: run.instance_id() + 100,
                window_label: "main".to_owned(),
                operation_id: "op-other".to_owned(),
                sender: tx_other,
                approval_wait_tx: wait_tx_other,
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
        .cancel_run_with_emitter(run.run_id(), "main", || {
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
    run.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_during_completing_and_stream_buffer_drain_returns_already_finished() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let runtime = Arc::new(AgentRuntime::default());
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let gate_clone = Arc::clone(&gate);
    let stalled_notify = Arc::new(tokio::sync::Notify::new());
    let stalled_notify_clone = Arc::clone(&stalled_notify);
    let first_event = Arc::new(AtomicBool::new(true));

    let channel = Channel::new(move |body| {
        if first_event.swap(false, Ordering::SeqCst) {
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

    let run = runtime
        .begin_run("run-cancel-completing-race", "main", channel)
        .unwrap();
    let run_id = run.run_id().to_owned();
    let cancellation = run.cancellation().clone();

    // Stall the forwarder on the initial event so subsequent stream deltas stay
    // buffered in `StreamBuffer` until the gate is released.
    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    let mut delta = AgentCollaborationEvent::new(&run_id, "agent-stream");
    delta.agent_id = Some("agent-1".to_owned());
    delta.operation_id = Some("stream:agent-1:tok-1:0".to_owned());
    delta.content = Some("buffered-final-chunk".to_owned());
    runtime
        .emit_event_for_window("main", run.instance_id(), &delta)
        .unwrap();

    let mut complete = AgentCollaborationEvent::new(&run_id, "agent-complete");
    complete.agent_id = Some("agent-1".to_owned());
    complete.content = Some("buffered-final-chunk".to_owned());
    runtime
        .emit_terminal_event_for_window("main", run.instance_id(), &complete)
        .await
        .unwrap();

    // Model `run_agent_chat` returning `Ok(result)`: mark completing before
    // `run.finish().await` starts draining `StreamBuffer`.
    run.mark_completing();

    // Cross-window cancel must still be rejected even while completing.
    let cross_window = runtime.cancel_run_with_emitter(&run_id, "other-window", || {
        unreachable!("cross-window cancel must not emit")
    });
    assert!(cross_window.is_err());

    // Owning-window cancel after `Ok(result)` and before `StreamBuffer` drains
    // must return `Ok(false)` (mapping to `already_finished: Some(true)`).
    let emitted_before_finish = AtomicBool::new(false);
    let cancelled_before_finish = runtime
        .cancel_run_with_emitter(&run_id, "main", || {
            emitted_before_finish.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
    assert!(!cancelled_before_finish);
    assert_eq!((!cancelled_before_finish).then_some(true), Some(true));
    assert!(!emitted_before_finish.load(Ordering::SeqCst));
    assert!(!cancellation.is_cancelled());

    // Concurrently call `cancel_run_with_emitter` while `run.finish().await` is
    // actively waiting for `StreamBuffer` / forwarder drain to finish.
    let runtime_for_cancel = Arc::clone(&runtime);
    let run_id_for_cancel = run_id.clone();
    let gate_for_release = Arc::clone(&gate);
    let cancel_task = tokio::spawn(async move {
        tokio::task::yield_now().await;
        let emitted_during_finish = AtomicBool::new(false);
        let cancelled_during_finish = runtime_for_cancel
            .cancel_run_with_emitter(&run_id_for_cancel, "main", || {
                emitted_during_finish.store(true, Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
        assert!(!cancelled_during_finish);
        assert_eq!((!cancelled_during_finish).then_some(true), Some(true));
        assert!(!emitted_during_finish.load(Ordering::SeqCst));

        // Release the stalled channel so `run.finish().await` completes drain.
        let (lock, cvar) = &*gate_for_release;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    });

    run.finish().await;
    cancel_task.await.unwrap();

    assert!(!cancellation.is_cancelled());
    let frames = delivered.lock().clone();
    let types: Vec<&str> = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(types, vec!["agent-start", "agent-stream", "agent-complete"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_after_run_terminal_emitted_returns_already_finished_without_emitting_cancel() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let runtime = AgentRuntime::default();
    let run = runtime
        .begin_run(
            "run-cancel-after-terminal",
            "main",
            Channel::new(|_| Ok(())),
        )
        .unwrap();
    let run_id = run.run_id().to_owned();
    let cancellation = run.cancellation().clone();

    // Case 1: Explicitly verify `run_terminal_emitted == true` blocks cancel even
    // when `completing` is still `false`.
    {
        let mut runs = runtime.active_runs.lock();
        let active = runs.get_mut(&run_id).expect("active run should exist");
        active.run_terminal_emitted = true;
        assert!(!active.completing);
    }

    // Cross-window cancel must still be denied.
    let cross_window = runtime.cancel_run_with_emitter(&run_id, "other-window", || {
        unreachable!("cross-window cancel must not emit")
    });
    assert!(cross_window.is_err());

    let emitted = AtomicBool::new(false);
    let cancelled = runtime
        .cancel_run_with_emitter(&run_id, "main", || {
            emitted.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
    assert!(!cancelled);
    assert!(!emitted.load(Ordering::SeqCst));
    assert!(!cancellation.is_cancelled());

    run.finish().await;

    // Case 2: Emitting a per-agent `agent-complete` event must NOT mark the
    // whole run completing or terminal, so cancellation remains allowed.
    let multi_run = runtime
        .begin_run(
            "run-cancel-after-agent-complete",
            "main",
            Channel::new(|_| Ok(())),
        )
        .unwrap();
    let agent_done = AgentCollaborationEvent::new(multi_run.run_id(), "agent-complete");
    runtime
        .emit_terminal_event_for_window("main", multi_run.instance_id(), &agent_done)
        .await
        .unwrap();
    let emitted_multi = AtomicBool::new(false);
    let cancelled_multi = runtime
        .cancel_run_with_emitter(multi_run.run_id(), "main", || {
            emitted_multi.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
    assert!(cancelled_multi);
    assert!(emitted_multi.load(Ordering::SeqCst));
    assert!(multi_run.cancellation().is_cancelled());

    multi_run.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_during_fallback_error_async_send_is_rejected_and_emits_single_terminal_error() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let runtime = Arc::new(AgentRuntime::default());
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let gate_clone = Arc::clone(&gate);
    struct ReleaseGateOnDrop(Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>);
    impl Drop for ReleaseGateOnDrop {
        fn drop(&mut self) {
            let (lock, cvar) = &*self.0;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
    }
    let _release_gate = ReleaseGateOnDrop(Arc::clone(&gate));
    let stalled_notify = Arc::new(tokio::sync::Notify::new());
    let stalled_notify_clone = Arc::clone(&stalled_notify);
    let first_event = Arc::new(AtomicBool::new(true));

    let channel = Channel::new(move |body| {
        if first_event.swap(false, Ordering::SeqCst) {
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

    let run = runtime
        .begin_run("run-fallback-cancel-race", "main", channel)
        .unwrap();
    let run_id = run.run_id().to_owned();
    let instance_id = run.instance_id();
    let cancellation = run.cancellation().clone();

    // Stall the forwarder on the first event, then fill the control queue so
    // `emit_fallback_error_for_window` suspends on `control_tx.send_timeout`.
    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime
        .emit_event_for_window("main", instance_id, &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    for _ in 0..CONTROL_QUEUE_CAPACITY {
        let doc_event = AgentCollaborationEvent::new(&run_id, "document-cursor-moved");
        runtime
            .emit_event_for_window("main", instance_id, &doc_event)
            .unwrap();
    }

    let runtime_for_emit = Arc::clone(&runtime);
    let run_id_for_emit = run_id.clone();
    let fallback_task = tokio::spawn(async move {
        let err = AppError::internal("provider crashed");
        runtime_for_emit
            .emit_fallback_error_for_window("main", &run_id_for_emit, instance_id, &err)
            .await;
    });

    // Wait until `emit_fallback_error_for_window` has entered its async send.
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        !fallback_task.is_finished(),
        "fallback error emit should still be awaiting control queue capacity"
    );

    // Concurrent cancel during fallback error emission must be rejected and
    // must NOT emit `lw:agent-cancel` or trigger cancellation.
    let cancel_emitted = AtomicBool::new(false);
    let cancelled = runtime
        .cancel_run_with_emitter(&run_id, "main", || {
            cancel_emitted.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
    assert!(!cancelled);
    assert!(!cancel_emitted.load(Ordering::SeqCst));
    assert!(!cancellation.is_cancelled());

    // Release the stalled channel so fallback error enqueues and drains cleanly.
    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }

    fallback_task.await.unwrap();
    assert!(runtime.has_emitted_run_terminal_event(&run_id, instance_id));
    run.finish().await;

    let frames = delivered.lock().clone();
    let terminal_types: Vec<&str> = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .filter(|event_type| matches!(*event_type, "error" | "run-cancelled" | "run-complete"))
        .collect();
    assert_eq!(terminal_types, vec!["error"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_during_run_complete_async_send_is_rejected() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let runtime = Arc::new(AgentRuntime::default());
    let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let gate_clone = Arc::clone(&gate);
    struct ReleaseGateOnDrop(Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>);
    impl Drop for ReleaseGateOnDrop {
        fn drop(&mut self) {
            let (lock, cvar) = &*self.0;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
    }
    let _release_gate = ReleaseGateOnDrop(Arc::clone(&gate));
    let stalled_notify = Arc::new(tokio::sync::Notify::new());
    let stalled_notify_clone = Arc::clone(&stalled_notify);
    let first_event = Arc::new(AtomicBool::new(true));

    let channel = Channel::new(move |_| {
        if first_event.swap(false, Ordering::SeqCst) {
            stalled_notify_clone.notify_one();
            let (lock, cvar) = &*gate_clone;
            let mut released = lock.lock().unwrap();
            while !*released {
                released = cvar.wait(released).unwrap();
            }
        }
        Ok(())
    });

    let run = runtime
        .begin_run("run-complete-cancel-race", "main", channel)
        .unwrap();
    let run_id = run.run_id().to_owned();
    let instance_id = run.instance_id();
    let cancellation = run.cancellation().clone();

    let start = AgentCollaborationEvent::new(&run_id, "agent-start");
    runtime
        .emit_event_for_window("main", instance_id, &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    for _ in 0..CONTROL_QUEUE_CAPACITY {
        let doc_event = AgentCollaborationEvent::new(&run_id, "document-cursor-moved");
        runtime
            .emit_event_for_window("main", instance_id, &doc_event)
            .unwrap();
    }

    let runtime_for_emit = Arc::clone(&runtime);
    let run_id_for_emit = run_id.clone();
    let emit_task = tokio::spawn(async move {
        let complete = AgentCollaborationEvent::new(&run_id_for_emit, "run-complete");
        runtime_for_emit
            .emit_terminal_event_for_window("main", instance_id, &complete)
            .await
    });

    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        !emit_task.is_finished(),
        "run-complete emit should still be awaiting control queue capacity"
    );

    let cancel_emitted = AtomicBool::new(false);
    let cancelled = runtime
        .cancel_run_with_emitter(&run_id, "main", || {
            cancel_emitted.store(true, Ordering::SeqCst);
            Ok(())
        })
        .unwrap();
    assert!(!cancelled);
    assert!(!cancel_emitted.load(Ordering::SeqCst));
    assert!(!cancellation.is_cancelled());

    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }

    emit_task.await.unwrap().unwrap();
    run.finish().await;
}

#[tokio::test]
async fn finish_run_aborts_stalled_forwarder_and_cancel_window_cleans_up() {
    let runtime = AgentRuntime::default();
    let first_run = runtime
        .begin_run("run-window-cleanup", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let run_id = first_run.run_id().to_owned();
    let cancellation = first_run.cancellation().clone();
    assert_eq!(runtime.cancel_window("main"), 1);
    assert!(cancellation.is_cancelled());
    drop(first_run);
    let second_run = runtime
        .begin_run(&run_id, "main", Channel::new(|_| Ok(())))
        .unwrap();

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
    second_run
        .finish_with_timeout(Duration::from_millis(50))
        .await;
    assert!(started.elapsed() < Duration::from_secs(1));
    let third_run = runtime
        .begin_run(&run_id, "main", Channel::new(|_| Ok(())))
        .unwrap();
    third_run.finish().await;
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

    let run = runtime
        .begin_run("run-delegate-err", "main", channel)
        .unwrap();
    let target = test_agent("peer-fail", "Peer Fail");
    let counters = Mutex::new(DelegationCounters::default());

    let outcome = settle_delegation_result(
        &runtime,
        "main",
        run.run_id(),
        run.instance_id(),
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
        run.run_id(),
        run.instance_id(),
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
        run.run_id(),
        run.instance_id(),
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
        run.run_id(),
        run.instance_id(),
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

    run.finish().await;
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
    let run = runtime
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
        run.run_id(),
        run.instance_id(),
        &peer_a,
        &counters,
        Err(provider::cancelled_error()),
        true,
    )
    .unwrap_err();
    assert_eq!(cancel_err.code, codes::CANCELLED);

    let finalized = finalize_directed_run(
        run.run_id(),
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

    run.finish().await;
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

    let run = runtime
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
        run.run_id(),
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
    let err =
        emit_finalized_run_outcome(&runtime, "main", run.run_id(), run.instance_id(), finalized)
            .await
            .unwrap_err();
    assert_eq!(err.code, codes::PROVIDER_ERROR);
    assert_eq!(
        err.message,
        "director synthesis 500 (earlier peer failures: peer-fail: peer timeout)"
    );
    assert!(runtime.has_emitted_run_terminal_event(run.run_id(), run.instance_id()));

    // Simulate agents_run_task fallback handler: must NOT emit a duplicate error event.
    runtime
        .emit_fallback_error_for_window("main", run.run_id(), run.instance_id(), &err)
        .await;
    run.finish().await;

    let frames = delivered.lock().clone();
    assert_eq!(frames.len(), 1, "expected exactly one terminal error event");
    assert_eq!(frames[0]["type"], "error");
    assert_eq!(
        frames[0]["error"],
        "director synthesis 500 (earlier peer failures: peer-fail: peer timeout)"
    );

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

    let run = runtime
        .begin_run("run-fallback-err", "main", channel)
        .unwrap();
    // Emitting a per-agent completion must NOT suppress run-level fallback errors.
    let agent_done = AgentCollaborationEvent::new(run.run_id(), "agent-complete");
    runtime
        .emit_terminal_event_for_window("main", run.instance_id(), &agent_done)
        .await
        .unwrap();
    assert!(!runtime.has_emitted_run_terminal_event(run.run_id(), run.instance_id()));

    let err = AppError::new(codes::AGENT_COLLABORATION_FAILED, "all peers failed");
    runtime
        .emit_fallback_error_for_window("main", run.run_id(), run.instance_id(), &err)
        .await;
    assert!(runtime.has_emitted_run_terminal_event(run.run_id(), run.instance_id()));
    run.finish().await;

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

    let run = runtime
        .begin_run("run-terminal-brief-stall", "main", channel)
        .unwrap();

    // First frame enters the stalled IPC callback.
    let start = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    // Fill all 128 control queue slots while the forwarder is blocked.
    for index in 0..CONTROL_QUEUE_CAPACITY {
        let mut doc_event = AgentCollaborationEvent::new(run.run_id(), "document-cursor-moved");
        doc_event.message = Some(format!("cursor-{index}"));
        runtime
            .emit_event_for_window("main", run.instance_id(), &doc_event)
            .unwrap();
    }

    // Non-terminal emission remains non-blocking and fails immediately.
    let overflow_non_terminal = AgentCollaborationEvent::new(run.run_id(), "document-cursor-moved");
    assert_eq!(
        runtime
            .emit_event_for_window("main", run.instance_id(), &overflow_non_terminal)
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
        .emit_error_for_window("main", run.run_id(), run.instance_id(), &terminal_error)
        .await
        .expect("error terminal event should wait across brief stall");
    runtime
        .emit_cancelled_for_window("main", run.run_id(), run.instance_id())
        .await
        .expect("run-cancelled terminal event should wait across brief stall");
    let complete = AgentCollaborationEvent::new(run.run_id(), "run-complete");
    runtime
        .emit_terminal_event_for_window("main", run.instance_id(), &complete)
        .await
        .expect("run-complete terminal event should wait across brief stall");

    unblocker.await.unwrap();
    run.finish().await;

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

    let run = runtime
        .begin_run("run-terminal-permanent-stall", "main", channel)
        .unwrap();

    let start = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    for _ in 0..CONTROL_QUEUE_CAPACITY {
        let doc_event = AgentCollaborationEvent::new(run.run_id(), "document-cursor-moved");
        runtime
            .emit_event_for_window("main", run.instance_id(), &doc_event)
            .unwrap();
    }

    let complete = AgentCollaborationEvent::new(run.run_id(), "run-complete");
    let send_started = std::time::Instant::now();
    let err = runtime
        .emit_terminal_event_for_window_with_timeout(
            "main",
            run.instance_id(),
            &complete,
            Duration::from_millis(60),
        )
        .await
        .expect_err("terminal event should time out on permanently stalled channel");
    assert_eq!(err.code, codes::EVENT_BACKPRESSURE);
    assert!(send_started.elapsed() >= Duration::from_millis(50));
    assert!(send_started.elapsed() < Duration::from_secs(1));

    let finish_started = std::time::Instant::now();
    run.finish_with_timeout(Duration::from_millis(60)).await;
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

    let run = runtime
        .begin_run("run-terminal-disconnect", "main", channel)
        .unwrap();
    let cancellation = run.cancellation().clone();

    let control_tx = runtime
        .active_runs
        .lock()
        .get(run.run_id())
        .expect("run should exist")
        .control_tx
        .clone();

    let start = AgentCollaborationEvent::new(run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", run.instance_id(), &start)
        .unwrap();

    tokio::time::timeout(Duration::from_secs(1), cancellation.cancelled())
        .await
        .expect("forwarder should cancel run on Channel::send error");
    tokio::time::timeout(Duration::from_secs(1), control_tx.closed())
        .await
        .expect("forwarder should drop control_rx after exiting");

    let complete = AgentCollaborationEvent::new(run.run_id(), "run-complete");
    let started = std::time::Instant::now();
    let err = runtime
        .emit_terminal_event_for_window_with_timeout(
            "main",
            run.instance_id(),
            &complete,
            Duration::from_secs(5),
        )
        .await
        .expect_err("terminal event should fail immediately when channel is disconnected");
    assert_eq!(err.code, codes::AGENT_RUN_EXPIRED);
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "disconnected channel should not wait for send timeout; elapsed={:?}",
        started.elapsed()
    );

    run.finish().await;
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

    let run = runtime
        .begin_run("run-pre-cancelled", owner, channel)
        .unwrap();
    run.cancellation().cancel();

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
        run.run_id(),
        run.instance_id(),
        run.cancellation(),
        &agent,
        vec![message],
        "conv-pre-cancelled-turn",
        true,
        None,
    )
    .await
    .unwrap_err();

    assert_eq!(error.code, codes::CANCELLED);
    run.finish().await;

    let frames = delivered.lock().clone();
    assert!(
        frames.is_empty(),
        "pre-cancelled turn must not emit agent-start or any other event, got: {frames:?}"
    );
    assert!(
        runtime
            .attachment_cache
            .lock()
            .get(&(owner.to_owned(), "conv-pre-cancelled-turn".to_owned()))
            .is_none(),
        "pre-cancelled turn must not extract or cache attachments"
    );
}

#[tokio::test]
async fn cancel_window_runs_clears_active_runs_pending_docs_and_unblocks_document_lock() {
    let runtime = Arc::new(AgentRuntime::default());
    let run = runtime
        .begin_run("run-reload-active", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let cancellation = run.cancellation().clone();

    let (tx, rx) = oneshot::channel();
    let (wait_tx, wait_rx) = watch::channel(document_tools::ApprovalWaitSignal::Resumed);
    runtime.pending_documents.lock().insert(
        "req-reload-1".to_owned(),
        PendingDocumentCommand {
            run_id: run.run_id().to_owned(),
            instance_id: run.instance_id(),
            window_label: "main".to_owned(),
            operation_id: "op-reload-1".to_owned(),
            sender: tx,
            approval_wait_tx: wait_tx,
        },
    );

    // Simulate an in-flight document tool holding document_locks["main"] while
    // awaiting the renderer answer or cancellation.
    let doc_lock = runtime.document_lock("main").await;
    let doc_guard = doc_lock.clone().lock_owned().await;
    let tool_cancel = cancellation.clone();
    let tool_task = tokio::spawn(async move {
        let _guard = doc_guard;
        document_tools::await_document_result(rx, wait_rx, &tool_cancel).await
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
async fn cancel_all_runs_cancels_every_window_and_unblocks_pending_documents() {
    let runtime = Arc::new(AgentRuntime::default());
    let run_a = runtime
        .begin_run("run-quit-a", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let run_b = runtime
        .begin_run("run-quit-b", "doc-1", Channel::new(|_| Ok(())))
        .unwrap();
    let cancel_a = run_a.cancellation().clone();
    let cancel_b = run_b.cancellation().clone();

    let (tx, rx) = oneshot::channel();
    let (wait_tx, _wait_rx) = watch::channel(document_tools::ApprovalWaitSignal::Resumed);
    runtime.pending_documents.lock().insert(
        "req-quit-all".to_owned(),
        PendingDocumentCommand {
            run_id: run_a.run_id().to_owned(),
            instance_id: run_a.instance_id(),
            window_label: "main".to_owned(),
            operation_id: "op-quit-all".to_owned(),
            sender: tx,
            approval_wait_tx: wait_tx,
        },
    );

    assert_eq!(runtime.cancel_all_runs(), 2);
    assert!(runtime.active_runs.lock().is_empty());
    assert!(runtime.pending_documents.lock().is_empty());
    assert!(cancel_a.is_cancelled());
    assert!(cancel_b.is_cancelled());
    let doc_result = rx.await.expect("pending document channel resolved");
    assert!(matches!(doc_result, Err(err) if err.code == codes::CANCELLED));
    assert_eq!(runtime.cancel_all_runs(), 0);
}

#[tokio::test]
async fn cancel_window_runs_preserves_document_lock_entry_while_cancel_window_removes_it() {
    let runtime = AgentRuntime::default();
    let first_run = runtime
        .begin_run("run-lock-entry", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let run_id = first_run.run_id().to_owned();
    let original_lock = runtime.document_lock("main").await;
    assert!(runtime.document_locks.lock().contains_key("main"));

    // Reload keeps the per-window serialization lock entry intact.
    assert_eq!(runtime.cancel_window_runs("main"), 1);
    assert!(runtime.document_locks.lock().contains_key("main"));
    let lock_after_reload = runtime.document_lock("main").await;
    assert!(Arc::ptr_eq(&original_lock, &lock_after_reload));

    // Re-running on the surviving window label and then destroying the window
    // removes the document_locks entry.
    let _second_run = runtime
        .begin_run(&run_id, "main", Channel::new(|_| Ok(())))
        .unwrap();
    assert_eq!(runtime.cancel_window("main"), 1);
    assert!(!runtime.document_locks.lock().contains_key("main"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_window_runs_then_same_run_id_reentry_isolates_old_instance() {
    let runtime = AgentRuntime::default();
    let old_delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let old_delivered_clone = Arc::clone(&old_delivered);
    let old_channel = Channel::new(move |body| {
        old_delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let new_delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let new_delivered_clone = Arc::clone(&new_delivered);
    let new_channel = Channel::new(move |body| {
        new_delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let old_run = runtime
        .begin_run("run-shared", "main", old_channel)
        .unwrap();
    let old_instance_id = old_run.instance_id();

    // Window reload removes old_run from active_runs while old task is still winding down.
    assert_eq!(runtime.cancel_window_runs("main"), 1);
    assert!(old_run.cancellation().is_cancelled());

    // New run starts immediately reusing the exact same run_id.
    let new_run = runtime
        .begin_run("run-shared", "main", new_channel)
        .unwrap();
    let new_instance_id = new_run.instance_id();
    assert!(new_instance_id > old_instance_id);

    // Register a pending document command owned by new_run.
    let (new_doc_tx, mut new_doc_rx) = oneshot::channel();
    let (new_wait_tx, _new_wait_rx) = watch::channel(document_tools::ApprovalWaitSignal::Resumed);
    runtime.pending_documents.lock().insert(
        "req-new-run".to_owned(),
        PendingDocumentCommand {
            run_id: new_run.run_id().to_owned(),
            instance_id: new_instance_id,
            window_label: "main".to_owned(),
            operation_id: "op-new-run".to_owned(),
            sender: new_doc_tx,
            approval_wait_tx: new_wait_tx,
        },
    );

    // Old task wind-down calls must all fail as AGENT_RUN_EXPIRED or be no-ops.
    let stale_cancel_err = runtime
        .emit_cancelled_for_window("main", old_run.run_id(), old_instance_id)
        .await
        .expect_err("stale instance emit_cancelled must return AGENT_RUN_EXPIRED");
    assert_eq!(stale_cancel_err.code, codes::AGENT_RUN_EXPIRED);

    let stale_error_err = runtime
        .emit_error_for_window(
            "main",
            old_run.run_id(),
            old_instance_id,
            &AppError::internal("old task error"),
        )
        .await
        .expect_err("stale instance emit_error must return AGENT_RUN_EXPIRED");
    assert_eq!(stale_error_err.code, codes::AGENT_RUN_EXPIRED);

    let stale_event = AgentCollaborationEvent::new(old_run.run_id(), "agent-start");
    let stale_event_err = runtime
        .emit_event_for_window("main", old_instance_id, &stale_event)
        .expect_err("stale instance emit_event must return AGENT_RUN_EXPIRED");
    assert_eq!(stale_event_err.code, codes::AGENT_RUN_EXPIRED);

    // Both explicit finish_run and dropping old_run must not touch new_run.
    runtime.finish_run(old_run.run_id(), old_instance_id).await;
    drop(old_run);

    // Verify new_run's ActiveRun and pending_documents remain intact.
    {
        let runs = runtime.active_runs.lock();
        let active = runs
            .get("run-shared")
            .expect("new_run must still be active after old instance cleanup");
        assert_eq!(active.instance_id, new_instance_id);
        assert!(!active.cancellation.is_cancelled());
    }
    assert!(
        runtime.pending_documents.lock().contains_key("req-new-run"),
        "new_run pending_documents entry must not be evicted by old instance"
    );
    assert!(
        new_doc_rx.try_recv().is_err(),
        "new_run pending document waiter must not be cancelled by old instance"
    );

    // Verify new_run can continue emitting events and finishes cleanly.
    let new_start = AgentCollaborationEvent::new(new_run.run_id(), "agent-start");
    runtime
        .emit_event_for_window("main", new_instance_id, &new_start)
        .unwrap();
    let new_complete = AgentCollaborationEvent::new(new_run.run_id(), "run-complete");
    runtime
        .emit_terminal_event_for_window("main", new_instance_id, &new_complete)
        .await
        .unwrap();
    new_run.finish().await;

    let frames = new_delivered.lock().clone();
    let types: Vec<&str> = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(types, vec!["agent-start", "run-complete"]);
    assert!(old_delivered.lock().is_empty());
}

#[tokio::test]
async fn active_run_guard_drop_without_finish_reclaims_slot_and_pending_docs() {
    use std::future::Future;
    use std::task::{Context, Poll};

    let runtime = AgentRuntime::default();
    let other_run = runtime
        .begin_run("run-other", "main", Channel::new(|_| Ok(())))
        .unwrap();
    let (other_doc_tx, mut other_doc_rx) = oneshot::channel();
    let (other_wait_tx, _other_wait_rx) =
        watch::channel(document_tools::ApprovalWaitSignal::Resumed);
    runtime.pending_documents.lock().insert(
        "req-other".to_owned(),
        PendingDocumentCommand {
            run_id: other_run.run_id().to_owned(),
            instance_id: other_run.instance_id(),
            window_label: "main".to_owned(),
            operation_id: "op-other-run".to_owned(),
            sender: other_doc_tx,
            approval_wait_tx: other_wait_tx,
        },
    );

    // Simulate an async command future holding ActiveRunGuard dropped mid-await.
    let (dropped_doc_tx, mut dropped_doc_rx) = oneshot::channel();
    let (dropped_wait_tx, _dropped_wait_rx) =
        watch::channel(document_tools::ApprovalWaitSignal::Resumed);
    let dropped_cancellation = Arc::new(Mutex::new(None::<CancellationToken>));
    let dropped_cancellation_clone = Arc::clone(&dropped_cancellation);
    let fut = async {
        let guard = runtime
            .begin_run("run-dropped", "main", Channel::new(|_| Ok(())))
            .unwrap();
        *dropped_cancellation_clone.lock() = Some(guard.cancellation().clone());
        runtime.pending_documents.lock().insert(
            "req-dropped".to_owned(),
            PendingDocumentCommand {
                run_id: guard.run_id().to_owned(),
                instance_id: guard.instance_id(),
                window_label: "main".to_owned(),
                operation_id: "op-dropped-run".to_owned(),
                sender: dropped_doc_tx,
                approval_wait_tx: dropped_wait_tx,
            },
        );
        std::future::pending::<()>().await;
        guard.finish().await;
    };
    let mut fut = Box::pin(fut);
    let waker = futures_util::task::noop_waker();
    let mut cx = Context::from_waker(&waker);
    assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending));
    assert!(runtime.active_runs.lock().contains_key("run-dropped"));
    assert!(runtime.pending_documents.lock().contains_key("req-dropped"));

    // Drop the future without reaching guard.finish().await.
    drop(fut);

    assert!(
        !runtime.active_runs.lock().contains_key("run-dropped"),
        "dropped ActiveRunGuard must immediately release its active_runs slot"
    );
    assert!(
        !runtime.pending_documents.lock().contains_key("req-dropped"),
        "dropped ActiveRunGuard must immediately remove its pending_documents entries"
    );
    assert!(
        dropped_cancellation
            .lock()
            .as_ref()
            .expect("cancellation token should be captured")
            .is_cancelled(),
        "dropped ActiveRunGuard must cancel its run token"
    );
    let doc_result = dropped_doc_rx
        .try_recv()
        .expect("dropped ActiveRunGuard must cancel pending document waiter");
    assert_eq!(doc_result.unwrap_err().code, codes::CANCELLED);

    // The slot is immediately reusable.
    let reused = runtime
        .begin_run("run-dropped", "main", Channel::new(|_| Ok(())))
        .unwrap();
    reused.finish().await;

    // The unrelated active run and its pending document remain untouched.
    assert!(runtime.active_runs.lock().contains_key("run-other"));
    assert!(!other_run.cancellation().is_cancelled());
    assert!(runtime.pending_documents.lock().contains_key("req-other"));
    assert!(other_doc_rx.try_recv().is_err());

    other_run.finish().await;
}

fn sample_document_event(run_id: &str, event_type: &str) -> AgentDocumentEvent {
    AgentDocumentEvent {
        event_type: event_type.to_owned(),
        run_id: run_id.to_owned(),
        timestamp: Some(1_700_000_000_000),
        operation_id: Some("op-doc-1".to_owned()),
        agent_id: Some("agent-1".to_owned()),
        agent_name: Some("Writer".to_owned()),
        document_id: Some("doc-1".to_owned()),
        engine: Some("superdoc".to_owned()),
        revision: Some(2),
        base_revision: Some(1),
        position: None,
        range: None,
        phase: None,
        message: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forward_document_event_rejects_oversized_payloads_before_enqueueing() {
    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let channel = Channel::new(move |body| {
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let guard = runtime
        .begin_run("run-doc-event-cap", "main", channel)
        .unwrap();
    let run_id = guard.run_id().to_owned();

    // Case 1: Oversized position
    let mut oversized_position = sample_document_event(&run_id, "cursor-moved");
    oversized_position.position = Some(json!({ "blob": "p".repeat(MAX_DOCUMENT_EVENT_BYTES + 1) }));
    let err = runtime
        .forward_document_event_for_window(oversized_position, "main")
        .expect_err("oversized position should be rejected");
    assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);

    // Case 2: Oversized range
    let mut oversized_range = sample_document_event(&run_id, "selection-changed");
    oversized_range.range = Some(json!({ "blob": "r".repeat(MAX_DOCUMENT_EVENT_BYTES + 1) }));
    let err = runtime
        .forward_document_event_for_window(oversized_range, "main")
        .expect_err("oversized range should be rejected");
    assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);

    // Case 3: Oversized message
    let mut oversized_message = sample_document_event(&run_id, "conflict");
    oversized_message.message = Some("m".repeat(MAX_DOCUMENT_EVENT_BYTES + 1));
    let err = runtime
        .forward_document_event_for_window(oversized_message, "main")
        .expect_err("oversized message should be rejected");
    assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);

    // Case 4: Individual fields each under limit, but combined serialized event exceeds limit
    let half = MAX_DOCUMENT_EVENT_BYTES / 2;
    let mut oversized_combined = sample_document_event(&run_id, "selection-changed");
    oversized_combined.position = Some(json!({ "p": "a".repeat(half) }));
    oversized_combined.range = Some(json!({ "r": "b".repeat(half) }));
    oversized_combined.message = Some("c".repeat(1024));
    let err = runtime
        .forward_document_event_for_window(oversized_combined, "main")
        .expect_err("combined oversized event should be rejected");
    assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);

    // Window ownership and unknown event_type errors remain deterministic even with oversized fields.
    let mut wrong_window = sample_document_event(&run_id, "cursor-moved");
    wrong_window.message = Some("x".repeat(MAX_DOCUMENT_EVENT_BYTES + 1));
    let err = runtime
        .forward_document_event_for_window(wrong_window, "other-window")
        .expect_err("wrong window should return denied");
    assert_eq!(err.code, AppError::denied("").code);

    let mut unknown_type = sample_document_event(&run_id, "not-a-real-event");
    unknown_type.message = Some("x".repeat(MAX_DOCUMENT_EVENT_BYTES + 1));
    let err = runtime
        .forward_document_event_for_window(unknown_type, "main")
        .expect_err("unknown event type should return invalid");
    assert_eq!(err.code, AppError::invalid("").code);

    guard.finish().await;
    assert!(
        delivered.lock().is_empty(),
        "rejected document events must emit zero frames"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forward_document_event_stringifies_unsafe_ints_over_channel() {
    use crate::serde_util::MAX_SAFE_JS_INTEGER;

    let runtime = AgentRuntime::default();
    let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
    let delivered_clone = Arc::clone(&delivered);
    let channel = Channel::new(move |body| {
        delivered_clone.lock().push(decode_channel_event(body));
        Ok(())
    });

    let guard = runtime
        .begin_run("run-doc-event-ints", "main", channel)
        .unwrap();
    let run_id = guard.run_id().to_owned();

    let mut event = sample_document_event(&run_id, "selection-changed");
    event.position = Some(json!({
        "safe": 42,
        "maxSafe": MAX_SAFE_JS_INTEGER as u64,
        "minSafe": -(MAX_SAFE_JS_INTEGER as i64),
        "unsafePos": 9_007_199_254_740_993u64,
        "unsafeNeg": -9_007_199_254_740_993i64,
    }));
    event.range = Some(json!({
        "start": 9_007_199_254_740_992u64,
        "end": 9_007_199_254_740_993u64,
        "offset": 12,
    }));
    event.message = Some("selection updated".to_owned());

    runtime
        .forward_document_event_for_window(event, "main")
        .expect("valid document event should be forwarded");

    guard.finish().await;

    let frames = delivered.lock().clone();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["type"], json!("document-selection-changed"));
    assert_eq!(frames[0]["windowLabel"], json!("main"));
    assert_eq!(frames[0]["position"]["safe"], json!(42));
    assert_eq!(
        frames[0]["position"]["maxSafe"],
        json!(MAX_SAFE_JS_INTEGER as u64)
    );
    assert_eq!(
        frames[0]["position"]["minSafe"],
        json!(-(MAX_SAFE_JS_INTEGER as i64))
    );
    assert_eq!(
        frames[0]["position"]["unsafePos"],
        json!("9007199254740993")
    );
    assert_eq!(
        frames[0]["position"]["unsafeNeg"],
        json!("-9007199254740993")
    );
    assert_eq!(frames[0]["range"]["start"], json!("9007199254740992"));
    assert_eq!(frames[0]["range"]["end"], json!("9007199254740993"));
    assert_eq!(frames[0]["range"]["offset"], json!(12));
    assert_eq!(frames[0]["message"], json!("selection updated"));
}

#[tokio::test]
async fn prepare_stream_emitter_rejects_wrong_window_and_missing_run() {
    let runtime = AgentRuntime::default();
    let agent = test_agent("agent-1", "Writer");

    let missing_err = runtime
        .prepare_stream_emitter(
            "main",
            "run-missing",
            1,
            &agent,
            "stream:agent-1:0".to_owned(),
        )
        .err()
        .expect("missing run should fail");
    assert_eq!(missing_err.code, codes::AGENT_RUN_EXPIRED);

    let guard = runtime
        .begin_run("run-owner", "window-a", Channel::new(|_| Ok(())))
        .unwrap();

    let wrong_window_err = runtime
        .prepare_stream_emitter(
            "window-b",
            guard.run_id(),
            guard.instance_id(),
            &agent,
            "stream:agent-1:0".to_owned(),
        )
        .err()
        .expect("non-owning window should be denied");
    assert_eq!(wrong_window_err.code, codes::PERMISSION_DENIED);

    guard.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stream_delta_emitter_returns_expired_when_control_channel_closes() {
    let runtime = AgentRuntime::default();
    let agent = test_agent("agent-1", "Writer");
    let channel = Channel::new(|_| {
        Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "webview disconnected",
        )))
    });
    let guard = runtime
        .begin_run("run-emitter-closed", "main", channel)
        .unwrap();
    let run_id = guard.run_id().to_owned();
    let instance_id = guard.instance_id();
    let cancellation = guard.cancellation().clone();
    let emitter = runtime
        .prepare_stream_emitter(
            "main",
            &run_id,
            instance_id,
            &agent,
            "stream:agent-1:0".to_owned(),
        )
        .unwrap();

    // Trigger forwarder exit via a control frame on the failing channel.
    let start = AgentCollaborationEvent::new(&run_id, "agent-start").for_agent(&agent);
    runtime
        .emit_event_for_window("main", instance_id, &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), cancellation.cancelled())
        .await
        .expect("forwarder should exit and cancel run on channel error");

    // Wait briefly for the forwarder task to drop control_rx after cancelling.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    loop {
        if let Err(err) = emitter.emit_delta("late-token") {
            assert_eq!(err.code, codes::AGENT_RUN_EXPIRED);
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "emitter.emit_delta should return AGENT_RUN_EXPIRED after forwarder exits"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    drop(emitter);
    guard.finish().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stream_delta_emitter_coalesces_burst_with_expected_payload_and_order() {
    let runtime = AgentRuntime::default();
    let agent = test_agent("agent-1", "Writer");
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

    let guard = runtime
        .begin_run("run-emitter-burst", "main", channel)
        .unwrap();
    let run_id = guard.run_id().to_owned();
    let instance_id = guard.instance_id();

    let start = AgentCollaborationEvent::new(&run_id, "agent-start").for_agent(&agent);
    runtime
        .emit_event_for_window("main", instance_id, &start)
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), stalled_notify.notified())
        .await
        .expect("forwarder should enter stalled Channel::send");

    let emitter = runtime
        .prepare_stream_emitter(
            "main",
            &run_id,
            instance_id,
            &agent,
            "stream:agent-1:round0".to_owned(),
        )
        .unwrap();

    let mut expected_stream = String::new();
    for index in 0..200 {
        let chunk = format!("d{index}-");
        expected_stream.push_str(&chunk);
        emitter.emit_delta(&chunk).unwrap();
    }
    drop(emitter);

    // 1 seq for agent-start + 1 seq for all 200 coalesced stream deltas = 2.
    {
        let runs = runtime.active_runs.lock();
        let active = runs.get(&run_id).expect("run should still be active");
        assert_eq!(active.stream_buffer.current_seq(), 2);
    }

    let mut message = AgentCollaborationEvent::new(&run_id, "agent-message").for_agent(&agent);
    message.content = Some(expected_stream.clone());
    runtime
        .emit_event_for_window("main", instance_id, &message)
        .unwrap();

    {
        let (lock, cvar) = &*gate;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
    guard.finish().await;

    let frames = delivered.lock().clone();
    let types: Vec<&str> = frames
        .iter()
        .filter_map(|frame| frame.get("type").and_then(Value::as_str))
        .collect();
    assert_eq!(types, vec!["agent-start", "agent-stream", "agent-message"]);
    assert_eq!(
        frames[1].get("runId").and_then(Value::as_str),
        Some("run-emitter-burst")
    );
    assert_eq!(
        frames[1].get("windowLabel").and_then(Value::as_str),
        Some("main")
    );
    assert_eq!(
        frames[1].get("agentId").and_then(Value::as_str),
        Some("agent-1")
    );
    assert_eq!(
        frames[1].get("agentName").and_then(Value::as_str),
        Some("Writer")
    );
    assert_eq!(
        frames[1].get("providerId").and_then(Value::as_str),
        Some("openai")
    );
    assert_eq!(
        frames[1].get("model").and_then(Value::as_str),
        Some("gpt-test")
    );
    assert_eq!(
        frames[1].get("operationId").and_then(Value::as_str),
        Some("stream:agent-1:round0")
    );
    assert_eq!(
        frames[1].get("content").and_then(Value::as_str),
        Some(expected_stream.as_str())
    );
}

#[tokio::test]
async fn reference_tools_reduce_cross_file_injection_over_50_percent_and_hit_parse_cache() {
    use crate::agents::runtime::reference_tools::{
        LocalWhitelistReferenceProvider, ReadOnlyReferenceProvider, ReferenceReadRequest,
    };
    use crate::files::access::GrantSource;
    use crate::state::AppState;
    use std::io::Write;
    use std::sync::atomic::AtomicBool;
    use std::time::Instant;
    use zip::write::SimpleFileOptions;

    assert!(is_reference_tool("list_open_documents"));
    assert!(is_reference_tool("read_reference_document"));
    assert!(!is_document_tool("list_open_documents"));
    assert!(!is_document_tool("read_reference_document"));
    assert!(DOCUMENT_PROTOCOL.contains("list_open_documents"));
    assert!(DOCUMENT_PROTOCOL.contains("read_reference_document"));

    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("app-data");
    let home_dir = temp.path().join("home");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir_all(&home_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();

    // 1. Construct a 15-page >= 40,000-char PDF contract.
    let pdf_pages: Vec<String> = (1..=15)
        .map(|page| {
            let marker = if page == 12 {
                "PENALTY_CLAUSE_P12_LIQUIDATED_DAMAGES_5PCT"
            } else if page == 14 {
                "GOVERNING_LAW_P14_ARBITRATION"
            } else {
                "STANDARD_COMMERCIAL_PROVISION"
            };
            format!(
                "Page {page} {marker} {}",
                "Clause body text for enterprise software agreement. ".repeat(60)
            )
        })
        .collect();
    let mut pdf_objects: Vec<String> = Vec::new();
    pdf_objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_owned());
    let kids: Vec<String> = (0..pdf_pages.len())
        .map(|idx| format!("{} 0 R", 4 + idx * 2))
        .collect();
    pdf_objects.push(format!(
        "2 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
        kids.join(" "),
        pdf_pages.len()
    ));
    pdf_objects.push(
        "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_owned(),
    );
    for (idx, text) in pdf_pages.iter().enumerate() {
        let page_obj = 4 + idx * 2;
        let content_obj = page_obj + 1;
        let stream = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET\n");
        pdf_objects.push(format!(
            "{page_obj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_obj} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n"
        ));
        pdf_objects.push(format!(
            "{content_obj} 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
            stream.len(),
            stream
        ));
    }
    let mut pdf_bytes = Vec::new();
    pdf_bytes.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets = Vec::with_capacity(pdf_objects.len());
    for obj in &pdf_objects {
        offsets.push(pdf_bytes.len());
        pdf_bytes.extend_from_slice(obj.as_bytes());
    }
    let xref_offset = pdf_bytes.len();
    pdf_bytes.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", pdf_objects.len() + 1).as_bytes(),
    );
    for offset in offsets {
        pdf_bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    pdf_bytes.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            pdf_objects.len() + 1
        )
        .as_bytes(),
    );
    let pdf_path = workspace.join("master-contract.pdf");
    std::fs::write(&pdf_path, &pdf_bytes).unwrap();

    // 2. Construct a 4-sheet (80 rows each) Excel pricing workbook.
    let mut xlsx_buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut xlsx_buf);
        let options = SimpleFileOptions::default();
        let sheet_defs = [
            ("Overview", "OV"),
            ("Hardware", "HW"),
            ("Services", "SV"),
            ("Summary", "SUMMARY_TOTAL"),
        ];
        let mut wb_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>"#,
        );
        let mut rels_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
        );
        for (idx, (name, _)) in sheet_defs.iter().enumerate() {
            let num = idx + 1;
            wb_xml.push_str(&format!(
                r#"<sheet name="{name}" sheetId="{num}" r:id="rId{num}"/>"#
            ));
            rels_xml.push_str(&format!(
                r#"<Relationship Id="rId{num}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{num}.xml"/>"#
            ));
        }
        wb_xml.push_str("</sheets></workbook>");
        rels_xml.push_str("</Relationships>");
        zip.start_file("xl/workbook.xml", options).unwrap();
        zip.write_all(wb_xml.as_bytes()).unwrap();
        zip.start_file("xl/_rels/workbook.xml.rels", options)
            .unwrap();
        zip.write_all(rels_xml.as_bytes()).unwrap();
        for (idx, (name, tag)) in sheet_defs.iter().enumerate() {
            let num = idx + 1;
            let mut s_xml = String::from(
                r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
            );
            for row in 1..=80usize {
                s_xml.push_str(&format!(
                    r#"<row r="{row}"><c r="A{row}" t="inlineStr"><is><t>{name}-LINE-{row}</t></is></c><c r="B{row}" t="inlineStr"><is><t>{tag}_R{row}_AMOUNT_125000_CNY_DESCRIPTION_BLOCK</t></is></c></row>"#
                ));
            }
            s_xml.push_str("</sheetData></worksheet>");
            zip.start_file(format!("xl/worksheets/sheet{num}.xml"), options)
                .unwrap();
            zip.write_all(s_xml.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }
    let xlsx_path = workspace.join("pricing-detail.xlsx");
    std::fs::write(&xlsx_path, xlsx_buf.into_inner()).unwrap();

    // 3. Active Word document placeholder.
    let active_docx_path = workspace.join("response-letter.docx");
    std::fs::write(&active_docx_path, b"placeholder").unwrap();

    // Measure baseline 3-turn cross-file attachment injection (each turn injects
    // up to MAX_ATTACHMENT_CHARS_PER_FILE per file for PDF + XLSX).
    let baseline_pdf_per_turn = attachments::extract_pdf_attachment_text(
        &pdf_path,
        MAX_ATTACHMENT_CHARS_PER_FILE,
        &AtomicBool::new(false),
    )
    .unwrap()
    .chars()
    .count();
    let baseline_xlsx_per_turn = attachments::extract_zipped_document_text(
        &xlsx_path,
        "xlsx",
        MAX_ATTACHMENT_CHARS_PER_FILE,
    )
    .unwrap()
    .chars()
    .count();
    let baseline_3_turn_chars = (baseline_pdf_per_turn + baseline_xlsx_per_turn) * 3;
    assert!(
        baseline_3_turn_chars > 100_000,
        "expected >100k baseline chars across 3 turns, got {baseline_3_turn_chars}"
    );

    // Set up AppState with 3 open tabs (active = response-letter.docx).
    let state = AppState::for_test(app_data, home_dir).unwrap();
    let pdf_grant = state
        .files
        .access
        .grant_existing("main", &pdf_path, false, GrantSource::CurrentDocument)
        .unwrap();
    let xlsx_grant = state
        .files
        .access
        .grant_existing("main", &xlsx_path, false, GrantSource::CurrentDocument)
        .unwrap();
    let docx_grant = state
        .files
        .access
        .grant_existing(
            "main",
            &active_docx_path,
            true,
            GrantSource::CurrentDocument,
        )
        .unwrap();
    state.set_window_open_files(
        "main",
        vec![pdf_grant.clone(), xlsx_grant.clone(), docx_grant.clone()],
    );
    state.set_window_current_file("main", Some(docx_grant.clone()));

    let provider =
        LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
    let cancel = CancellationToken::new();

    let mut total_ref_chars = 0usize;
    let mut secondary_latencies_ms = Vec::new();

    // Turn 1: discover open tabs + read PDF page 12 + XLSX Summary rows 55..65
    let list_json = provider.list_sources("main").unwrap().to_json_value();
    total_ref_chars += serde_json::to_string(&list_json).unwrap().chars().count();
    let docs = list_json["documents"].as_array().unwrap();
    assert_eq!(docs.len(), 3);
    assert!(docs
        .iter()
        .any(|d| d["name"] == "response-letter.docx" && d["isActive"] == true));

    let t1_pdf = provider
        .read_slice(
            "main",
            &ReferenceReadRequest {
                grant_id: Some(pdf_grant.grant_id.clone()),
                start_page: Some(12),
                end_page: Some(12),
                ..ReferenceReadRequest::default()
            },
            &cancel,
        )
        .await
        .unwrap();
    assert_eq!(t1_pdf["cacheHit"], false);
    assert!(t1_pdf["content"]
        .as_str()
        .unwrap()
        .contains("PENALTY_CLAUSE_P12_LIQUIDATED_DAMAGES_5PCT"));
    total_ref_chars += serde_json::to_string(&t1_pdf).unwrap().chars().count();

    let t1_xlsx = provider
        .read_slice(
            "main",
            &ReferenceReadRequest {
                grant_id: Some(xlsx_grant.grant_id.clone()),
                sheet: Some("Summary".to_owned()),
                start_row: Some(55),
                max_rows: Some(10),
                ..ReferenceReadRequest::default()
            },
            &cancel,
        )
        .await
        .unwrap();
    assert_eq!(t1_xlsx["cacheHit"], false);
    assert!(t1_xlsx["content"]
        .as_str()
        .unwrap()
        .contains("SUMMARY_TOTAL_R60"));
    total_ref_chars += serde_json::to_string(&t1_xlsx).unwrap().chars().count();

    // Turn 2: secondary slices on PDF page 14 and XLSX Services rows 40..49 (cache hits)
    let start = Instant::now();
    let t2_pdf = provider
        .read_slice(
            "main",
            &ReferenceReadRequest {
                grant_id: Some(pdf_grant.grant_id.clone()),
                start_page: Some(14),
                end_page: Some(14),
                ..ReferenceReadRequest::default()
            },
            &cancel,
        )
        .await
        .unwrap();
    secondary_latencies_ms.push(start.elapsed().as_secs_f64() * 1000.0);
    assert_eq!(t2_pdf["cacheHit"], true);
    assert!(t2_pdf["content"]
        .as_str()
        .unwrap()
        .contains("GOVERNING_LAW_P14_ARBITRATION"));
    total_ref_chars += serde_json::to_string(&t2_pdf).unwrap().chars().count();

    let start = Instant::now();
    let t2_xlsx = provider
        .read_slice(
            "main",
            &ReferenceReadRequest {
                grant_id: Some(xlsx_grant.grant_id.clone()),
                sheet: Some("Services".to_owned()),
                start_row: Some(40),
                max_rows: Some(10),
                ..ReferenceReadRequest::default()
            },
            &cancel,
        )
        .await
        .unwrap();
    secondary_latencies_ms.push(start.elapsed().as_secs_f64() * 1000.0);
    assert_eq!(t2_xlsx["cacheHit"], true);
    assert!(t2_xlsx["content"].as_str().unwrap().contains("SV_R45"));
    total_ref_chars += serde_json::to_string(&t2_xlsx).unwrap().chars().count();

    // Turn 3: keyword search across cached PDF & XLSX (cache hits)
    let start = Instant::now();
    let t3_pdf = provider
        .read_slice(
            "main",
            &ReferenceReadRequest {
                grant_id: Some(pdf_grant.grant_id.clone()),
                search: Some("PENALTY_CLAUSE_P12".to_owned()),
                ..ReferenceReadRequest::default()
            },
            &cancel,
        )
        .await
        .unwrap();
    secondary_latencies_ms.push(start.elapsed().as_secs_f64() * 1000.0);
    assert_eq!(t3_pdf["cacheHit"], true);
    total_ref_chars += serde_json::to_string(&t3_pdf).unwrap().chars().count();

    let start = Instant::now();
    let t3_xlsx = provider
        .read_slice(
            "main",
            &ReferenceReadRequest {
                grant_id: Some(xlsx_grant.grant_id.clone()),
                search: Some("SUMMARY_TOTAL_R60".to_owned()),
                ..ReferenceReadRequest::default()
            },
            &cancel,
        )
        .await
        .unwrap();
    secondary_latencies_ms.push(start.elapsed().as_secs_f64() * 1000.0);
    assert_eq!(t3_xlsx["cacheHit"], true);
    total_ref_chars += serde_json::to_string(&t3_xlsx).unwrap().chars().count();

    // Verify >= 50% reduction in total injected characters.
    let reduction_ratio = 1.0 - (total_ref_chars as f64 / baseline_3_turn_chars as f64);
    assert!(
        reduction_ratio >= 0.50,
        "expected >= 50% char reduction, got {:.1}% (ref={total_ref_chars}, baseline={baseline_3_turn_chars})",
        reduction_ratio * 100.0
    );

    // Verify each file was parsed exactly once (4/4 secondary slices hit cache).
    assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 2);

    // Verify secondary cached slice latency <= 50ms.
    for latency_ms in &secondary_latencies_ms {
        assert!(
            *latency_ms <= 50.0,
            "expected secondary cached slice <= 50ms, got {latency_ms:.2}ms"
        );
    }
}
