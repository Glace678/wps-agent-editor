use super::*;

/// How the wait for a renderer document result ended (wps_06 B1).
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(super) enum DocumentResultFailure {
    Cancelled,
    ChannelClosed,
    /// Neither the deadline nor the following grace window produced an answer.
    TimedOut,
}

/// Strictly typed pause/resume signal for a pending document command waiting
/// on user confirmation in the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ApprovalWaitSignal {
    /// Renderer is awaiting user approval; execution timeout is suspended
    /// under `DOCUMENT_APPROVAL_WAIT_CEILING`.
    Paused,
    /// User approved, rejected, or hit a conflict; execution timeout restarts
    /// immediately from a fresh `DOCUMENT_ANSWER_TIMEOUT`.
    Resumed,
}

pub(super) fn approval_wait_signal_for_document_event(
    event_type: &str,
    phase: Option<&str>,
) -> Option<ApprovalWaitSignal> {
    match event_type {
        "approval-required" => Some(ApprovalWaitSignal::Paused),
        "run-paused" => match phase {
            Some("resumed") => Some(ApprovalWaitSignal::Resumed),
            _ => Some(ApprovalWaitSignal::Paused),
        },
        "operation-prepared" | "operation-applied" | "operation-rejected" | "conflict"
        | "run-cancelled" => Some(ApprovalWaitSignal::Resumed),
        _ => None,
    }
}

/// RAII guard that removes a pending document request on every exit path,
/// including future drops, cancellations, and early errors.
struct PendingDocumentGuard<'a> {
    pending_documents: &'a Mutex<HashMap<String, PendingDocumentCommand>>,
    request_id: String,
}

impl Drop for PendingDocumentGuard<'_> {
    fn drop(&mut self) {
        self.pending_documents.lock().remove(&self.request_id);
    }
}

/// Waits for the renderer's document result. After the first timeout a grace
/// window is granted, because the renderer applies the edit before answering
/// and a slightly late answer is still authoritative (wps_06 B1).
///
/// When the renderer signals `ApprovalWaitSignal::Paused`, the execution
/// deadline is suspended (up to `DOCUMENT_APPROVAL_WAIT_CEILING`) so users can
/// inspect diff previews without premature timeouts. As soon as the renderer
/// signals `ApprovalWaitSignal::Resumed` (approval, rejection, or conflict),
/// `DOCUMENT_ANSWER_TIMEOUT` restarts immediately from zero so a subsequent
/// renderer hang cannot leak `document_locks`.
pub(super) async fn await_document_result(
    receiver: oneshot::Receiver<AppResult<Value>>,
    approval_wait: watch::Receiver<ApprovalWaitSignal>,
    cancellation: &CancellationToken,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    await_document_result_with_timeouts(
        receiver,
        approval_wait,
        cancellation,
        AgentRuntime::DOCUMENT_ANSWER_TIMEOUT,
        AgentRuntime::DOCUMENT_GRACE,
        AgentRuntime::DOCUMENT_APPROVAL_WAIT_CEILING,
    )
    .await
}

pub(super) async fn await_document_result_with_timeouts(
    mut receiver: oneshot::Receiver<AppResult<Value>>,
    mut approval_wait: watch::Receiver<ApprovalWaitSignal>,
    cancellation: &CancellationToken,
    answer_timeout_duration: Duration,
    grace_duration: Duration,
    approval_ceiling_duration: Duration,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    if cancellation.is_cancelled() {
        return Err(DocumentResultFailure::Cancelled);
    }
    let mut answer_timeout = Box::pin(tokio::time::sleep(answer_timeout_duration));
    let mut grace: Option<BoxPinSleep> = None;
    let mut remaining_approval_ceiling = approval_ceiling_duration;
    let mut watch_closed = false;

    loop {
        if !watch_closed && *approval_wait.borrow_and_update() == ApprovalWaitSignal::Paused {
            if remaining_approval_ceiling.is_zero() {
                return Err(DocumentResultFailure::TimedOut);
            }
            let mut pause_started = tokio::time::Instant::now();
            let mut ceiling_sleep = Box::pin(tokio::time::sleep(remaining_approval_ceiling));
            loop {
                tokio::select! {
                    biased;
                    _ = cancellation.cancelled() => return Err(DocumentResultFailure::Cancelled),
                    received = &mut receiver => {
                        return match received {
                            Ok(result) => Ok(result),
                            Err(_) => Err(DocumentResultFailure::ChannelClosed),
                        }
                    }
                    changed = approval_wait.changed() => {
                        let elapsed = pause_started.elapsed();
                        remaining_approval_ceiling = remaining_approval_ceiling.saturating_sub(elapsed);
                        pause_started = tokio::time::Instant::now();
                        match changed {
                            Ok(()) => {
                                if *approval_wait.borrow_and_update() == ApprovalWaitSignal::Resumed {
                                    // Reset execution timer immediately upon approval/resume.
                                    answer_timeout = Box::pin(tokio::time::sleep(answer_timeout_duration));
                                    grace = None;
                                    break;
                                }
                            }
                            Err(_) => {
                                watch_closed = true;
                                answer_timeout = Box::pin(tokio::time::sleep(answer_timeout_duration));
                                grace = None;
                                break;
                            }
                        }
                    }
                    _ = &mut ceiling_sleep => {
                        log::warn!(
                            "document approval wait exceeded {}s ceiling; releasing document lock",
                            approval_ceiling_duration.as_secs()
                        );
                        return Err(DocumentResultFailure::TimedOut);
                    }
                }
            }
            continue;
        }
        if let Some(grace_timeout) = grace.as_mut() {
            tokio::select! {
                biased;
                _ = cancellation.cancelled() => return Err(DocumentResultFailure::Cancelled),
                received = &mut receiver => {
                    return match received {
                        Ok(result) => Ok(result),
                        Err(_) => Err(DocumentResultFailure::ChannelClosed),
                    }
                }
                changed = approval_wait.changed(), if !watch_closed => {
                    if changed.is_err() {
                        watch_closed = true;
                    }
                }
                _ = grace_timeout => return Err(DocumentResultFailure::TimedOut),
            }
        } else {
            tokio::select! {
                biased;
                _ = cancellation.cancelled() => return Err(DocumentResultFailure::Cancelled),
                received = &mut receiver => {
                    return match received {
                        Ok(result) => Ok(result),
                        Err(_) => Err(DocumentResultFailure::ChannelClosed),
                    }
                }
                changed = approval_wait.changed(), if !watch_closed => {
                    if changed.is_err() {
                        watch_closed = true;
                    }
                }
                _ = &mut answer_timeout => {
                    log::warn!(
                        "document command not answered within {}s; waiting {}s more",
                        answer_timeout_duration.as_secs(),
                        grace_duration.as_secs()
                    );
                    grace = Some(Box::pin(tokio::time::sleep(grace_duration)));
                }
            }
        }
    }
}

type BoxPinSleep = std::pin::Pin<Box<tokio::time::Sleep>>;

impl AgentRuntime {
    pub fn accept_document_result(
        &self,
        request_id: &str,
        window_label: &str,
        result: Value,
    ) -> AppResult<()> {
        let mut commands = self.pending_documents.lock();
        let Some(expected_window) = commands
            .get(request_id)
            .map(|pending| pending.window_label.as_str())
        else {
            // wps_06 B1: typically a renderer answer arriving after the timeout
            // plus grace window. The edit may have applied, so this is logged.
            log::warn!(
                "renderer answered document request {request_id} after it expired; the edit may have been applied"
            );
            return Err(AppError::new(
                codes::DOCUMENT_REQUEST_EXPIRED,
                "The Agent document request is unknown or has expired",
            ));
        };
        if expected_window != window_label {
            return Err(AppError::denied(
                "Document result came from a different window",
            ));
        }
        let pending = commands
            .remove(request_id)
            .ok_or_else(|| AppError::internal("Document result registry changed unexpectedly"))?;
        drop(commands);
        if let Err(size_err) =
            ensure_json_size(&result, MAX_DOCUMENT_RESULT_BYTES, "Document result")
        {
            let _ = pending.sender.send(Err(size_err.clone()));
            return Err(size_err);
        }
        pending.sender.send(Ok(result)).map_err(|_| {
            AppError::new(
                codes::DOCUMENT_REQUEST_EXPIRED,
                "The Agent document request is no longer waiting for a result",
            )
        })
    }

    /// Serialization primitive shared by every agent editing the same
    /// document (wps_06 C3).
    pub(super) async fn document_lock(&self, window_label: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.document_locks
            .lock()
            .entry(window_label.to_owned())
            .or_default()
            .clone()
    }

    /// Time the renderer is given to execute and confirm a document command.
    pub(super) const DOCUMENT_ANSWER_TIMEOUT: std::time::Duration =
        std::time::Duration::from_secs(30);
    /// Extra wait after the first deadline: the renderer applies the edit
    /// before answering, so a slightly late answer must still be accepted
    /// rather than judged a failure (wps_06 B1).
    pub(super) const DOCUMENT_GRACE: std::time::Duration = std::time::Duration::from_secs(30);
    /// Hard upper bound on how long a document command may remain paused
    /// awaiting user confirmation before timing out and releasing `document_locks`.
    pub(super) const DOCUMENT_APPROVAL_WAIT_CEILING: std::time::Duration =
        std::time::Duration::from_secs(600);

    pub(super) fn set_pending_approval_wait(
        &self,
        run_id: &str,
        window_label: &str,
        operation_id: Option<&str>,
        signal: ApprovalWaitSignal,
    ) -> usize {
        let commands = self.pending_documents.lock();
        let mut updated = 0usize;
        for pending in commands.values() {
            if pending.run_id != run_id || pending.window_label != window_label {
                continue;
            }
            if let Some(op_id) = operation_id {
                if !op_id.is_empty() && pending.operation_id != op_id {
                    continue;
                }
            }
            let _ = pending.approval_wait_tx.send(signal);
            updated += 1;
        }
        updated
    }

    async fn acquire_document_lock(
        &self,
        window_label: &str,
        cancellation: &CancellationToken,
    ) -> AppResult<tokio::sync::OwnedMutexGuard<()>> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let lock = self.document_lock(window_label).await;
        let queued = lock.lock_owned();
        tokio::pin!(queued);
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => Err(provider::cancelled_error()),
            guard = &mut queued => Ok(guard),
        }
    }

    fn register_pending_document(
        &self,
        request_id: String,
        run_id: &str,
        instance_id: u64,
        window_label: &str,
        operation_id: &str,
    ) -> (
        oneshot::Receiver<AppResult<Value>>,
        watch::Receiver<ApprovalWaitSignal>,
        PendingDocumentGuard<'_>,
    ) {
        let (sender, receiver) = oneshot::channel();
        let (approval_wait_tx, approval_wait_rx) = watch::channel(ApprovalWaitSignal::Resumed);
        self.pending_documents.lock().insert(
            request_id.clone(),
            PendingDocumentCommand {
                run_id: run_id.to_owned(),
                instance_id,
                window_label: window_label.to_owned(),
                operation_id: operation_id.to_owned(),
                sender,
                approval_wait_tx,
            },
        );
        let guard = PendingDocumentGuard {
            pending_documents: &self.pending_documents,
            request_id,
        };
        (receiver, approval_wait_rx, guard)
    }

    pub(super) async fn execute_document_tool(
        &self,
        window: &WebviewWindow,
        run_id: &str,
        instance_id: u64,
        agent: &AgentConfig,
        call: &ParsedToolCall,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        // Queue behind any other agent's tool call on this document so
        // concurrent edits cannot interleave or lose updates (wps_06 C3).
        let document_guard = self
            .acquire_document_lock(window.label(), cancellation)
            .await?;
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }

        let operation_id = Uuid::new_v4().to_string();
        let command = build_document_command(call, run_id, agent, &operation_id)?;
        let mut prepared =
            AgentCollaborationEvent::new(run_id, "document-operation-prepared").for_agent(agent);
        prepared.operation_id = Some(operation_id.clone());
        prepared.action = Some(call.tool.clone());
        prepared.phase = Some("prepared".to_owned());
        self.emit_event(window, instance_id, &prepared)?;

        let request_id = Uuid::new_v4().to_string();
        let (receiver, approval_wait_rx, _pending_guard) = self.register_pending_document(
            request_id.clone(),
            run_id,
            instance_id,
            window.label(),
            &operation_id,
        );

        window
            .emit_to(
                window.label(),
                "lw:agent-command",
                json!({ "requestId": request_id, "command": command }),
            )
            .map_err(AppError::from)?;

        let result = await_document_result(receiver, approval_wait_rx, cancellation).await;
        drop(_pending_guard);

        finalize_document_tool_outcome(
            document_guard,
            result,
            DocumentOperationMeta {
                run_id,
                agent,
                operation_id,
                action: &call.tool,
            },
            |event| self.emit_event(window, instance_id, event),
            |target| {
                let payload = match target {
                    CancelTarget::Run(cancelled_run_id) => json!({ "runId": cancelled_run_id }),
                    CancelTarget::Operation(cancelled_op_id) => {
                        json!({ "operationId": cancelled_op_id })
                    }
                };
                if let Err(error) = window.emit_to(window.label(), "lw:agent-cancel", payload) {
                    log::debug!("ignoring lw:agent-cancel emit failure for {target:?}: {error}");
                }
            },
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CancelTarget<'a> {
    Run(&'a str),
    Operation(&'a str),
}

struct DocumentOperationMeta<'a> {
    run_id: &'a str,
    agent: &'a AgentConfig,
    operation_id: String,
    action: &'a str,
}

fn finalize_document_tool_outcome(
    document_guard: tokio::sync::OwnedMutexGuard<()>,
    result: Result<AppResult<Value>, DocumentResultFailure>,
    meta: DocumentOperationMeta<'_>,
    mut emit_event: impl FnMut(&AgentCollaborationEvent) -> AppResult<()>,
    mut emit_cancel: impl FnMut(CancelTarget<'_>),
) -> AppResult<Value> {
    let outcome = match result {
        Ok(Ok(result)) => {
            let success = result
                .get("success")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut event = AgentCollaborationEvent::new(
                meta.run_id,
                if success {
                    "document-operation-applied"
                } else {
                    "document-operation-rejected"
                },
            )
            .for_agent(meta.agent);
            event.operation_id = Some(meta.operation_id);
            event.action = Some(meta.action.to_owned());
            event.phase = Some(if success { "applied" } else { "rejected" }.to_owned());
            event.result = Some(result.clone());
            emit_event(&event)?;
            Ok(result)
        }
        Ok(Err(error)) => {
            let mut event =
                AgentCollaborationEvent::new(meta.run_id, "document-operation-rejected")
                    .for_agent(meta.agent);
            event.operation_id = Some(meta.operation_id);
            event.action = Some(meta.action.to_owned());
            event.phase = Some("rejected".to_owned());
            event.error = Some(error.message.clone());
            emit_event(&event)?;
            Err(error)
        }
        Err(DocumentResultFailure::Cancelled) => {
            emit_cancel(CancelTarget::Run(meta.run_id));
            Err(provider::cancelled_error())
        }
        Err(DocumentResultFailure::ChannelClosed) => {
            let error = AppError::new(
                codes::DOCUMENT_REQUEST_EXPIRED,
                "The document result channel closed before a result arrived",
            );
            let mut event =
                AgentCollaborationEvent::new(meta.run_id, "document-operation-rejected")
                    .for_agent(meta.agent);
            event.operation_id = Some(meta.operation_id);
            event.action = Some(meta.action.to_owned());
            event.phase = Some("rejected".to_owned());
            event.error = Some(error.message.clone());
            emit_event(&event)?;
            Err(error)
        }
        Err(DocumentResultFailure::TimedOut) => {
            // wps_06 B1: the renderer applies an edit before answering, so
            // a timeout cannot be reported as a clean failure: the model
            // would retry the same edit and apply it twice. Fence only this
            // timed-out operation before releasing the document lock (without
            // cancelling the run itself, so subsequent recovery tool calls
            // such as read_document can proceed), then record the unknown
            // outcome and hand back an explicit no-retry result.
            log::warn!(
                "document command {} for run {} was not answered within \
                 the timeout plus grace window; edit outcome is unknown",
                meta.operation_id,
                meta.run_id
            );
            emit_cancel(CancelTarget::Operation(&meta.operation_id));
            let mut event =
                AgentCollaborationEvent::new(meta.run_id, "document-operation-rejected")
                    .for_agent(meta.agent);
            event.operation_id = Some(meta.operation_id);
            event.action = Some(meta.action.to_owned());
            event.phase = Some("unknown".to_owned());
            event.error = Some(
                "The document editor did not confirm the operation; the outcome is unknown"
                    .to_owned(),
            );
            emit_event(&event)?;
            Ok(json!({
                "success": false,
                "outcomeUnknown": true,
                "error": "The document editor did not confirm the operation in time; the edit may already have been applied. Do NOT repeat the same edit. Use a read-only tool to inspect the current document state before taking any further action."
            }))
        }
    };
    drop(document_guard);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::task::{Context, Poll};

    #[derive(Debug, PartialEq, Eq)]
    enum RecordedCancel {
        Run(String),
        Operation(String),
    }

    fn record_cancel(target: CancelTarget<'_>) -> RecordedCancel {
        match target {
            CancelTarget::Run(id) => RecordedCancel::Run(id.to_owned()),
            CancelTarget::Operation(id) => RecordedCancel::Operation(id.to_owned()),
        }
    }

    fn test_agent() -> AgentConfig {
        AgentConfig {
            id: "writer".to_owned(),
            name: "Writer".to_owned(),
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

    #[tokio::test]
    async fn timeout_emits_operation_cancel_before_releasing_document_lock() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let mut emitted_events = Vec::new();
        let mut cancels = Vec::new();
        let mut lock_held_during_cancel = false;

        let outcome = finalize_document_tool_outcome(
            guard,
            Err(DocumentResultFailure::TimedOut),
            DocumentOperationMeta {
                run_id: "run-timeout-1",
                agent: &agent,
                operation_id: "op-1".to_owned(),
                action: "replace_text",
            },
            |event| {
                emitted_events.push(event.clone());
                Ok(())
            },
            |target| {
                lock_held_during_cancel = lock.try_lock().is_err();
                cancels.push(record_cancel(target));
            },
        )
        .expect("timeout should return outcomeUnknown tool result");

        assert_eq!(cancels, vec![RecordedCancel::Operation("op-1".to_owned())]);
        assert!(
            lock_held_during_cancel,
            "document lock must still be held when lw:agent-cancel is emitted"
        );
        assert!(
            lock.try_lock().is_ok(),
            "document lock must be released after finalize_document_tool_outcome returns"
        );
        assert_eq!(outcome["success"], json!(false));
        assert_eq!(outcome["outcomeUnknown"], json!(true));
        assert_eq!(emitted_events.len(), 1);
        assert_eq!(emitted_events[0].event_type, "document-operation-rejected");
        assert_eq!(emitted_events[0].phase.as_deref(), Some("unknown"));
    }

    #[tokio::test]
    async fn timeout_still_emits_operation_cancel_before_lock_release_if_event_emit_fails() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let mut cancels = Vec::new();
        let mut lock_held_during_cancel = false;

        let result = finalize_document_tool_outcome(
            guard,
            Err(DocumentResultFailure::TimedOut),
            DocumentOperationMeta {
                run_id: "run-timeout-err",
                agent: &agent,
                operation_id: "op-2".to_owned(),
                action: "insert_text",
            },
            |_| Err(AppError::new(codes::EVENT_BACKPRESSURE, "channel full")),
            |target| {
                lock_held_during_cancel = lock.try_lock().is_err();
                cancels.push(record_cancel(target));
            },
        );

        assert!(result.is_err());
        assert_eq!(cancels, vec![RecordedCancel::Operation("op-2".to_owned())]);
        assert!(lock_held_during_cancel);
        assert!(lock.try_lock().is_ok());
    }

    #[tokio::test]
    async fn cancelled_emits_run_cancel_before_releasing_document_lock() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let mut cancels = Vec::new();
        let mut lock_held_during_cancel = false;

        let err = finalize_document_tool_outcome(
            guard,
            Err(DocumentResultFailure::Cancelled),
            DocumentOperationMeta {
                run_id: "run-cancel-1",
                agent: &agent,
                operation_id: "op-3".to_owned(),
                action: "delete_block",
            },
            |_| Ok(()),
            |target| {
                lock_held_during_cancel = lock.try_lock().is_err();
                cancels.push(record_cancel(target));
            },
        )
        .unwrap_err();

        assert_eq!(err.code, provider::cancelled_error().code);
        assert_eq!(
            cancels,
            vec![RecordedCancel::Run("run-cancel-1".to_owned())]
        );
        assert!(lock_held_during_cancel);
        assert!(lock.try_lock().is_ok());
    }

    #[tokio::test]
    async fn applied_result_does_not_emit_cancel() {
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let mut cancels = Vec::new();

        let outcome = finalize_document_tool_outcome(
            guard,
            Ok(Ok(json!({ "success": true }))),
            DocumentOperationMeta {
                run_id: "run-ok-1",
                agent: &agent,
                operation_id: "op-4".to_owned(),
                action: "read_document",
            },
            |_| Ok(()),
            |target| cancels.push(record_cancel(target)),
        )
        .expect("applied result should succeed");

        assert_eq!(outcome["success"], json!(true));
        assert!(cancels.is_empty());
        assert!(lock.try_lock().is_ok());
    }

    #[tokio::test]
    async fn dropping_awaiting_document_futures_cleans_up_pending_documents() {
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        for i in 0..10 {
            let request_id = format!("req-drop-{i}");
            let fut = async {
                let (receiver, approval_wait_rx, _pending_guard) = runtime
                    .register_pending_document(
                        request_id.clone(),
                        "run-1",
                        1,
                        "main",
                        &format!("op-drop-{i}"),
                    );
                assert!(runtime.pending_documents.lock().contains_key(&request_id));
                let _ = await_document_result(receiver, approval_wait_rx, &cancellation).await;
            };
            let mut fut = Box::pin(fut);
            let waker = futures_util::task::noop_waker();
            let mut cx = Context::from_waker(&waker);
            assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending));
            assert_eq!(runtime.pending_documents.lock().len(), 1);
            drop(fut);
            assert!(
                runtime.pending_documents.lock().is_empty(),
                "pending_documents leaked entry after dropping awaiting future #{i}"
            );
        }

        // Late renderer replies for a dropped request cleanly return DOCUMENT_REQUEST_EXPIRED.
        let late = runtime.accept_document_result("req-drop-0", "main", json!({ "success": true }));
        assert_eq!(late.unwrap_err().code, codes::DOCUMENT_REQUEST_EXPIRED);
    }

    #[tokio::test]
    async fn pending_document_guard_drop_is_idempotent_after_accept_document_result() {
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let request_id = "req-accepted".to_owned();

        let (receiver, approval_wait_rx, pending_guard) = runtime.register_pending_document(
            request_id.clone(),
            "run-1",
            1,
            "main",
            "op-accepted",
        );
        runtime
            .accept_document_result(&request_id, "main", json!({ "success": true }))
            .unwrap();
        assert!(runtime.pending_documents.lock().is_empty());

        let result = await_document_result(receiver, approval_wait_rx, &cancellation)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({ "success": true }));

        drop(pending_guard);
        assert!(runtime.pending_documents.lock().is_empty());
    }

    #[tokio::test]
    async fn pre_cancelled_document_lock_never_acquires_lock() {
        let runtime = AgentRuntime::default();
        let mut false_acquisitions = 0usize;

        for _ in 0..200 {
            let cancellation = CancellationToken::new();
            cancellation.cancel();
            match runtime.acquire_document_lock("main", &cancellation).await {
                Ok(_guard) => false_acquisitions += 1,
                Err(err) => assert_eq!(err.code, codes::CANCELLED),
            }
        }

        assert_eq!(
            false_acquisitions, 0,
            "pre-cancelled token falsely acquired document_lock {false_acquisitions}/200 times"
        );
    }

    #[tokio::test]
    async fn biased_document_lock_prefers_cancellation_over_simultaneous_release() {
        let runtime = AgentRuntime::default();
        let mut false_acquisitions = 0usize;

        for _ in 0..200 {
            let lock = runtime.document_lock("main").await;
            let holder = lock.lock_owned().await;
            let cancellation = CancellationToken::new();

            let mut acquire_fut = Box::pin(runtime.acquire_document_lock("main", &cancellation));
            let waker = futures_util::task::noop_waker();
            let mut cx = Context::from_waker(&waker);
            assert!(matches!(acquire_fut.as_mut().poll(&mut cx), Poll::Pending));

            // Make both branches ready before the next poll.
            drop(holder);
            cancellation.cancel();

            match acquire_fut.await {
                Ok(_guard) => false_acquisitions += 1,
                Err(err) => assert_eq!(err.code, codes::CANCELLED),
            }
        }

        assert_eq!(
            false_acquisitions, 0,
            "simultaneous lock release and cancellation acquired lock {false_acquisitions}/200 times"
        );
    }

    #[tokio::test]
    async fn await_document_result_deterministically_cancels_when_pre_cancelled_or_racing_result() {
        // Case 1: Pre-cancelled token with an already-ready oneshot result.
        for _ in 0..200 {
            let (sender, receiver) = oneshot::channel();
            let (_wait_tx, wait_rx) = watch::channel(ApprovalWaitSignal::Resumed);
            sender.send(Ok(json!({ "success": true }))).unwrap();
            let cancellation = CancellationToken::new();
            cancellation.cancel();

            let result = await_document_result(receiver, wait_rx, &cancellation).await;
            assert!(matches!(result, Err(DocumentResultFailure::Cancelled)));
        }

        // Case 2: Both cancellation and result become ready mid-wait inside the biased select.
        for _ in 0..200 {
            let (sender, receiver) = oneshot::channel();
            let (_wait_tx, wait_rx) = watch::channel(ApprovalWaitSignal::Resumed);
            let cancellation = CancellationToken::new();

            let mut wait_fut = Box::pin(await_document_result(receiver, wait_rx, &cancellation));
            let waker = futures_util::task::noop_waker();
            let mut cx = Context::from_waker(&waker);
            assert!(matches!(wait_fut.as_mut().poll(&mut cx), Poll::Pending));

            sender.send(Ok(json!({ "success": true }))).unwrap();
            cancellation.cancel();

            let result = wait_fut.await;
            assert!(matches!(result, Err(DocumentResultFailure::Cancelled)));
        }
    }

    #[tokio::test]
    async fn approval_pause_suspends_timeout_and_resume_restarts_timeout_and_releases_lock() {
        let runtime = AgentRuntime::default();
        let lock = runtime.document_lock("main").await;
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let cancellation = CancellationToken::new();

        let (receiver, approval_wait_rx, _pending_guard) = runtime.register_pending_document(
            "req-pause-1".to_owned(),
            "run-pause",
            1,
            "main",
            "op-pause-1",
        );

        assert_eq!(
            runtime.set_pending_approval_wait(
                "run-pause",
                "main",
                Some("op-pause-1"),
                ApprovalWaitSignal::Paused,
            ),
            1
        );

        let wait_task = tokio::spawn({
            let cancel = cancellation.clone();
            async move {
                await_document_result_with_timeouts(
                    receiver,
                    approval_wait_rx,
                    &cancel,
                    Duration::from_millis(40),
                    Duration::from_millis(30),
                    Duration::from_secs(5),
                )
                .await
            }
        });

        // Stay paused well beyond answer_timeout + grace (70ms).
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            !wait_task.is_finished(),
            "answer timeout must stay suspended while awaiting user approval"
        );

        // User approves -> resume signal immediately restarts the execution timeout.
        assert_eq!(
            runtime.set_pending_approval_wait(
                "run-pause",
                "main",
                Some("op-pause-1"),
                ApprovalWaitSignal::Resumed,
            ),
            1
        );

        let wait_result = wait_task.await.unwrap();
        assert!(matches!(wait_result, Err(DocumentResultFailure::TimedOut)));

        let mut cancels = Vec::new();
        let outcome = finalize_document_tool_outcome(
            guard,
            wait_result,
            DocumentOperationMeta {
                run_id: "run-pause",
                agent: &agent,
                operation_id: "op-pause-1".to_owned(),
                action: "replace_text",
            },
            |_| Ok(()),
            |target| cancels.push(record_cancel(target)),
        )
        .expect("timeout after approval should return outcomeUnknown");
        assert_eq!(outcome["outcomeUnknown"], json!(true));
        assert_eq!(
            cancels,
            vec![RecordedCancel::Operation("op-pause-1".to_owned())]
        );
        assert!(
            lock.try_lock().is_ok(),
            "document_lock must be released after post-approval timeout"
        );
    }

    #[tokio::test]
    async fn approval_pause_ceiling_times_out_and_releases_lock() {
        let runtime = AgentRuntime::default();
        let lock = runtime.document_lock("main").await;
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let cancellation = CancellationToken::new();

        let (receiver, approval_wait_rx, _pending_guard) = runtime.register_pending_document(
            "req-ceiling-1".to_owned(),
            "run-ceiling",
            1,
            "main",
            "op-ceiling-1",
        );
        runtime.set_pending_approval_wait(
            "run-ceiling",
            "main",
            Some("op-ceiling-1"),
            ApprovalWaitSignal::Paused,
        );

        let wait_result = await_document_result_with_timeouts(
            receiver,
            approval_wait_rx,
            &cancellation,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_millis(50),
        )
        .await;
        assert!(matches!(wait_result, Err(DocumentResultFailure::TimedOut)));

        let _ = finalize_document_tool_outcome(
            guard,
            wait_result,
            DocumentOperationMeta {
                run_id: "run-ceiling",
                agent: &agent,
                operation_id: "op-ceiling-1".to_owned(),
                action: "replace_text",
            },
            |_| Ok(()),
            |_| {},
        )
        .unwrap();
        assert!(
            lock.try_lock().is_ok(),
            "document_lock must be released when approval wait ceiling expires"
        );
    }

    #[tokio::test]
    async fn cancellation_while_paused_immediately_releases_lock() {
        let runtime = AgentRuntime::default();
        let lock = runtime.document_lock("main").await;
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let cancellation = CancellationToken::new();

        let (receiver, approval_wait_rx, _pending_guard) = runtime.register_pending_document(
            "req-pause-cancel".to_owned(),
            "run-pause-cancel",
            1,
            "main",
            "op-pause-cancel",
        );
        runtime.set_pending_approval_wait(
            "run-pause-cancel",
            "main",
            Some("op-pause-cancel"),
            ApprovalWaitSignal::Paused,
        );

        let cancel_clone = cancellation.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            cancel_clone.cancel();
        });

        let wait_result = await_document_result_with_timeouts(
            receiver,
            approval_wait_rx,
            &cancellation,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(60),
        )
        .await;
        assert!(matches!(wait_result, Err(DocumentResultFailure::Cancelled)));

        let err = finalize_document_tool_outcome(
            guard,
            wait_result,
            DocumentOperationMeta {
                run_id: "run-pause-cancel",
                agent: &agent,
                operation_id: "op-pause-cancel".to_owned(),
                action: "insert_text",
            },
            |_| Ok(()),
            |_| {},
        )
        .unwrap_err();
        assert_eq!(err.code, codes::CANCELLED);
        assert!(
            lock.try_lock().is_ok(),
            "document_lock must be released immediately on cancellation during pause"
        );
    }

    #[tokio::test]
    async fn user_rejection_during_pause_returns_structured_result_and_releases_lock() {
        let runtime = AgentRuntime::default();
        let lock = runtime.document_lock("main").await;
        let guard = lock.clone().lock_owned().await;
        let agent = test_agent();
        let cancellation = CancellationToken::new();

        let (receiver, approval_wait_rx, _pending_guard) = runtime.register_pending_document(
            "req-reject-1".to_owned(),
            "run-reject",
            1,
            "main",
            "op-reject-1",
        );
        runtime.set_pending_approval_wait(
            "run-reject",
            "main",
            Some("op-reject-1"),
            ApprovalWaitSignal::Paused,
        );

        runtime
            .accept_document_result(
                "req-reject-1",
                "main",
                json!({ "success": false, "changed": false, "rejectedByUser": true }),
            )
            .unwrap();

        let wait_result = await_document_result_with_timeouts(
            receiver,
            approval_wait_rx,
            &cancellation,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(60),
        )
        .await;

        let mut cancels = Vec::new();
        let mut emitted = Vec::new();
        let outcome = finalize_document_tool_outcome(
            guard,
            wait_result,
            DocumentOperationMeta {
                run_id: "run-reject",
                agent: &agent,
                operation_id: "op-reject-1".to_owned(),
                action: "replace_text",
            },
            |event| {
                emitted.push(event.clone());
                Ok(())
            },
            |target| cancels.push(record_cancel(target)),
        )
        .expect("user rejection should return structured JSON result to agent");

        assert_eq!(outcome["success"], json!(false));
        assert_eq!(outcome["changed"], json!(false));
        assert_eq!(outcome["rejectedByUser"], json!(true));
        assert!(cancels.is_empty());
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].event_type, "document-operation-rejected");
        assert!(
            lock.try_lock().is_ok(),
            "document_lock must be released after user rejection"
        );
    }

    #[tokio::test]
    async fn oversized_document_result_notifies_waiter_and_releases_document_lock_immediately() {
        let runtime = Arc::new(AgentRuntime::default());
        let cancellation = CancellationToken::new();
        let request_id = "req-big".to_owned();

        let document_guard = runtime
            .acquire_document_lock("main", &cancellation)
            .await
            .expect("first caller should acquire document lock");
        let (receiver, approval_wait, pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-big-1", 1, "main", "op-1");

        let runtime_second = Arc::clone(&runtime);
        let second_cancel = CancellationToken::new();
        let second_waiter = tokio::spawn(async move {
            let _guard = runtime_second
                .acquire_document_lock("main", &second_cancel)
                .await
                .expect("second caller should acquire lock after oversized failure");
        });
        tokio::task::yield_now().await;
        assert!(
            !second_waiter.is_finished(),
            "second caller must wait while first caller holds document_guard"
        );

        let oversized = json!({
            "success": true,
            "content": "x".repeat(MAX_DOCUMENT_RESULT_BYTES + 1024),
        });
        let accept_err = runtime
            .accept_document_result(&request_id, "main", oversized)
            .expect_err("oversized document result must be rejected");
        assert_eq!(accept_err.code, codes::RESPONSE_TOO_LARGE);
        assert!(
            runtime.pending_documents.lock().is_empty(),
            "pending_documents must be cleared immediately on oversized result"
        );

        let awaited = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            await_document_result(receiver, approval_wait, &cancellation),
        )
        .await
        .expect("await_document_result should resolve immediately without timing out");
        drop(pending_guard);

        let waiter_err = match awaited {
            Ok(Err(err)) => err,
            other => panic!("expected Ok(Err(RESPONSE_TOO_LARGE)), got {other:?}"),
        };
        assert_eq!(waiter_err.code, codes::RESPONSE_TOO_LARGE);
        assert_eq!(waiter_err.message, accept_err.message);

        let agent = test_agent();
        let mut emitted_events = Vec::new();
        let mut cancels = Vec::new();
        let final_err = finalize_document_tool_outcome(
            document_guard,
            Ok(Err(waiter_err)),
            DocumentOperationMeta {
                run_id: "run-big-1",
                agent: &agent,
                operation_id: "op-big-1".to_owned(),
                action: "read_document",
            },
            |event| {
                emitted_events.push(event.clone());
                Ok(())
            },
            |target| cancels.push(record_cancel(target)),
        )
        .expect_err("finalize_document_tool_outcome should propagate RESPONSE_TOO_LARGE");

        assert_eq!(final_err.code, codes::RESPONSE_TOO_LARGE);
        assert!(cancels.is_empty());
        assert_eq!(emitted_events.len(), 1);
        assert_eq!(emitted_events[0].event_type, "document-operation-rejected");
        assert_eq!(emitted_events[0].phase.as_deref(), Some("rejected"));

        tokio::time::timeout(std::time::Duration::from_secs(1), second_waiter)
            .await
            .expect("second concurrent caller should acquire document_guard immediately")
            .expect("second waiter task should not panic");
    }

    #[tokio::test]
    async fn cross_window_oversized_document_result_is_denied_without_removing_pending_entry() {
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let request_id = "req-cross-window-big".to_owned();

        let (receiver, approval_wait, _pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-cw-1", 1, "main", "op-cw");

        let oversized = json!({
            "success": true,
            "content": "x".repeat(MAX_DOCUMENT_RESULT_BYTES + 1024),
        });
        let denied = runtime
            .accept_document_result(&request_id, "other-window", oversized)
            .expect_err("cross-window oversized result must be denied");
        assert_eq!(denied.code, codes::PERMISSION_DENIED);
        assert!(
            runtime.pending_documents.lock().contains_key(&request_id),
            "pending_documents entry must remain intact after cross-window oversized attempt"
        );

        runtime
            .accept_document_result(&request_id, "main", json!({ "success": true }))
            .expect("legitimate window should still be able to complete the pending request");
        let received = await_document_result(receiver, approval_wait, &cancellation)
            .await
            .expect("waiter should receive legitimate result")
            .expect("legitimate result should succeed");
        assert_eq!(received, json!({ "success": true }));
    }

    #[tokio::test]
    async fn oversized_document_result_after_dropped_receiver_still_returns_response_too_large() {
        let runtime = AgentRuntime::default();
        let request_id = "req-big-dropped-rx".to_owned();

        let (receiver, _approval_wait, _pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-rx-1", 1, "main", "op-rx");
        drop(receiver);

        let oversized = json!({
            "success": true,
            "content": "x".repeat(MAX_DOCUMENT_RESULT_BYTES + 1024),
        });
        let err = runtime
            .accept_document_result(&request_id, "main", oversized)
            .expect_err("oversized result should still return RESPONSE_TOO_LARGE");
        assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);
        assert!(runtime.pending_documents.lock().is_empty());
    }
}
