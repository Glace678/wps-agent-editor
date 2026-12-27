use super::*;

/// How the wait for a renderer document result ended (wps_06 B1).
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(super) enum DocumentResultFailure {
    Cancelled,
    ChannelClosed,
    /// Neither the deadline nor the following grace window produced an answer.
    TimedOut,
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
pub(super) async fn await_document_result(
    mut receiver: oneshot::Receiver<AppResult<Value>>,
    cancellation: &CancellationToken,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    if cancellation.is_cancelled() {
        return Err(DocumentResultFailure::Cancelled);
    }
    let mut answer_timeout = Box::pin(tokio::time::sleep(AgentRuntime::DOCUMENT_ANSWER_TIMEOUT));
    let mut grace: Option<BoxPinSleep> = None;
    loop {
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
                _ = &mut answer_timeout => {
                    log::warn!(
                        "document command not answered within {}s; waiting {}s more",
                        AgentRuntime::DOCUMENT_ANSWER_TIMEOUT.as_secs(),
                        AgentRuntime::DOCUMENT_GRACE.as_secs()
                    );
                    grace = Some(Box::pin(tokio::time::sleep(AgentRuntime::DOCUMENT_GRACE)));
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
        window_label: &str,
    ) -> (
        oneshot::Receiver<AppResult<Value>>,
        PendingDocumentGuard<'_>,
    ) {
        let (sender, receiver) = oneshot::channel();
        self.pending_documents.lock().insert(
            request_id.clone(),
            PendingDocumentCommand {
                run_id: run_id.to_owned(),
                window_label: window_label.to_owned(),
                sender,
            },
        );
        let guard = PendingDocumentGuard {
            pending_documents: &self.pending_documents,
            request_id,
        };
        (receiver, guard)
    }

    pub(super) async fn execute_document_tool(
        &self,
        window: &WebviewWindow,
        run_id: &str,
        agent: &AgentConfig,
        call: &ParsedToolCall,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        self.execute_document_tool_with(
            DocumentToolContext {
                window_label: window.label(),
                run_id,
                agent,
                call,
            },
            cancellation,
            |event| self.emit_event(window, event),
            |payload| {
                window
                    .emit_to(window.label(), "lw:agent-command", payload)
                    .map_err(AppError::from)
            },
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
        .await
    }

    async fn execute_document_tool_with(
        &self,
        ctx: DocumentToolContext<'_>,
        cancellation: &CancellationToken,
        mut emit_event: impl FnMut(&AgentCollaborationEvent) -> AppResult<()>,
        mut emit_command: impl FnMut(Value) -> AppResult<()>,
        emit_cancel: impl FnMut(CancelTarget<'_>),
    ) -> AppResult<Value> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        // Queue behind any other agent's tool call on this document so
        // concurrent edits cannot interleave or lose updates (wps_06 C3).
        let document_guard = self
            .acquire_document_lock(ctx.window_label, cancellation)
            .await?;
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }

        let operation_id = Uuid::new_v4().to_string();
        let command = build_document_command(ctx.call, ctx.run_id, ctx.agent, &operation_id)?;
        let mut prepared = AgentCollaborationEvent::new(ctx.run_id, "document-operation-prepared")
            .for_agent(ctx.agent);
        prepared.operation_id = Some(operation_id.clone());
        prepared.action = Some(ctx.call.tool.clone());
        prepared.phase = Some("prepared".to_owned());
        emit_event(&prepared)?;

        let request_id = Uuid::new_v4().to_string();
        let (receiver, _pending_guard) =
            self.register_pending_document(request_id.clone(), ctx.run_id, ctx.window_label);

        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }

        emit_command(build_agent_command_payload(&request_id, command))?;

        let result = await_document_result(receiver, cancellation).await;
        drop(_pending_guard);

        finalize_document_tool_outcome(
            document_guard,
            result,
            DocumentOperationMeta {
                run_id: ctx.run_id,
                agent: ctx.agent,
                operation_id,
                action: &ctx.call.tool,
            },
            emit_event,
            emit_cancel,
        )
    }
}

struct DocumentToolContext<'a> {
    window_label: &'a str,
    run_id: &'a str,
    agent: &'a AgentConfig,
    call: &'a ParsedToolCall,
}

fn build_agent_command_payload(request_id: &str, command: Value) -> Value {
    json!({
        "requestId": request_id,
        "command": stringify_unsafe_ints(command),
    })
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
                let (receiver, _pending_guard) =
                    runtime.register_pending_document(request_id.clone(), "run-1", "main");
                assert!(runtime.pending_documents.lock().contains_key(&request_id));
                let _ = await_document_result(receiver, &cancellation).await;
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

        let (receiver, pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-1", "main");
        runtime
            .accept_document_result(&request_id, "main", json!({ "success": true }))
            .unwrap();
        assert!(runtime.pending_documents.lock().is_empty());

        let result = await_document_result(receiver, &cancellation)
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
            sender.send(Ok(json!({ "success": true }))).unwrap();
            let cancellation = CancellationToken::new();
            cancellation.cancel();

            let result = await_document_result(receiver, &cancellation).await;
            assert!(matches!(result, Err(DocumentResultFailure::Cancelled)));
        }

        // Case 2: Both cancellation and result become ready mid-wait inside the biased select.
        for _ in 0..200 {
            let (sender, receiver) = oneshot::channel();
            let cancellation = CancellationToken::new();

            let mut wait_fut = Box::pin(await_document_result(receiver, &cancellation));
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
    async fn oversized_result_wakes_waiter_immediately_and_cleans_up_pending_entry() {
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let request_id = "req-oversized".to_owned();
        let (receiver, _pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-1", "main");

        let oversized = json!({
            "success": true,
            "content": "x".repeat(MAX_DOCUMENT_RESULT_BYTES + 1),
        });
        let err = runtime
            .accept_document_result(&request_id, "main", oversized)
            .unwrap_err();
        assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);
        assert!(
            runtime.pending_documents.lock().is_empty(),
            "oversized result must remove pending_documents entry"
        );

        let waited = tokio::time::timeout(
            Duration::from_secs(1),
            await_document_result(receiver, &cancellation),
        )
        .await
        .expect("waiter must wake up immediately instead of timing out");
        let waiter_err = waited
            .expect("waiter should receive an explicit error rather than DocumentResultFailure")
            .unwrap_err();
        assert_eq!(waiter_err.code, codes::RESPONSE_TOO_LARGE);
    }

    #[tokio::test]
    async fn oversized_result_from_mismatched_window_preserves_pending_entry() {
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let request_id = "req-wrong-window".to_owned();
        let (receiver, _pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-1", "main");

        let oversized = json!({
            "success": true,
            "content": "x".repeat(MAX_DOCUMENT_RESULT_BYTES + 1),
        });
        let err = runtime
            .accept_document_result(&request_id, "other-window", oversized)
            .unwrap_err();
        assert_eq!(err.code, codes::PERMISSION_DENIED);
        assert!(
            runtime.pending_documents.lock().contains_key(&request_id),
            "mismatched window must not remove valid pending entry"
        );

        runtime
            .accept_document_result(&request_id, "main", json!({ "success": true }))
            .expect("rightful window should still be able to complete the request");
        let result = await_document_result(receiver, &cancellation)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({ "success": true }));
    }

    #[tokio::test]
    async fn oversized_result_after_waiter_dropped_returns_size_error_cleanly() {
        let runtime = AgentRuntime::default();
        let request_id = "req-dropped-waiter".to_owned();
        let (receiver, _pending_guard) =
            runtime.register_pending_document(request_id.clone(), "run-1", "main");
        drop(receiver);

        let oversized = json!({
            "success": true,
            "content": "x".repeat(MAX_DOCUMENT_RESULT_BYTES + 1),
        });
        let err = runtime
            .accept_document_result(&request_id, "main", oversized)
            .unwrap_err();
        assert_eq!(err.code, codes::RESPONSE_TOO_LARGE);
        assert!(runtime.pending_documents.lock().is_empty());
    }

    #[test]
    fn build_agent_command_payload_stringifies_unsafe_integers_recursively() {
        let max_safe = (1i64 << 53) - 1;
        let command = json!({
            "action": "batchEdits",
            "safePositive": max_safe,
            "safeNegative": -max_safe,
            "unsafePositive": 9_007_199_254_740_993u64,
            "edits": [
                {
                    "action": "setCellValue",
                    "value": i64::MAX,
                    "negative": i64::MIN,
                    "row": 0,
                    "col": 1
                }
            ]
        });

        let payload = build_agent_command_payload("req-ints-1", command);
        assert_eq!(payload["requestId"], json!("req-ints-1"));
        assert_eq!(payload["command"]["safePositive"], json!(max_safe));
        assert_eq!(payload["command"]["safeNegative"], json!(-max_safe));
        assert_eq!(
            payload["command"]["unsafePositive"],
            json!("9007199254740993")
        );
        assert_eq!(
            payload["command"]["edits"][0]["value"],
            json!(i64::MAX.to_string())
        );
        assert_eq!(
            payload["command"]["edits"][0]["negative"],
            json!(i64::MIN.to_string())
        );
        assert_eq!(payload["command"]["edits"][0]["row"], json!(0));
        assert_eq!(payload["command"]["edits"][0]["col"], json!(1));
    }

    #[tokio::test]
    async fn execute_document_tool_rejects_post_lock_cancellation_before_emit_command() {
        let runtime = AgentRuntime::default();
        let agent = test_agent();
        let cancellation = CancellationToken::new();
        let call = ParsedToolCall {
            tool: "read_document".to_owned(),
            args: Map::new(),
        };
        let mut emitted_commands = Vec::new();
        let mut emitted_cancels = Vec::new();
        let cancel_handle = cancellation.clone();

        let err = runtime
            .execute_document_tool_with(
                DocumentToolContext {
                    window_label: "main",
                    run_id: "run-cancel-post-lock",
                    agent: &agent,
                    call: &call,
                },
                &cancellation,
                |_event| {
                    // Simulate cancellation arriving after acquire_document_lock
                    // succeeded and before lw:agent-command is emitted.
                    cancel_handle.cancel();
                    Ok(())
                },
                |payload| {
                    emitted_commands.push(payload);
                    Ok(())
                },
                |target| emitted_cancels.push(record_cancel(target)),
            )
            .await
            .unwrap_err();

        assert_eq!(err.code, codes::CANCELLED);
        assert!(
            emitted_commands.is_empty(),
            "lw:agent-command must not be emitted once cancelled"
        );
        assert!(
            emitted_cancels.is_empty(),
            "lw:agent-cancel is unnecessary when lw:agent-command was never emitted"
        );
        assert!(
            runtime.pending_documents.lock().is_empty(),
            "pending_documents must be cleaned up on post-lock cancellation"
        );
        let lock = runtime.document_lock("main").await;
        assert!(
            lock.try_lock().is_ok(),
            "document lock must be released on post-lock cancellation"
        );
    }
}
