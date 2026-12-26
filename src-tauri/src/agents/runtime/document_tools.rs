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
#[allow(dead_code)]
pub(super) async fn await_document_result(
    receiver: oneshot::Receiver<AppResult<Value>>,
    cancellation: &CancellationToken,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    let (_tx, rx) = watch::channel(false);
    await_document_result_with_approval(receiver, cancellation, rx).await
}

/// Waits for the renderer's document result while honoring human confirmation
/// pauses signalled over `approval_rx`. When `*approval_rx.borrow()` is `true`,
/// the 30s `DOCUMENT_ANSWER_TIMEOUT` and 30s `DOCUMENT_GRACE` timers are
/// suspended so long human reviews never time out, while `cancellation` and
/// incoming renderer results remain active.
pub(super) async fn await_document_result_with_approval(
    receiver: oneshot::Receiver<AppResult<Value>>,
    cancellation: &CancellationToken,
    approval_rx: watch::Receiver<bool>,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    await_document_result_with_timeouts(
        receiver,
        cancellation,
        approval_rx,
        AgentRuntime::DOCUMENT_ANSWER_TIMEOUT,
        AgentRuntime::DOCUMENT_GRACE,
    )
    .await
}

async fn await_document_result_with_timeouts(
    mut receiver: oneshot::Receiver<AppResult<Value>>,
    cancellation: &CancellationToken,
    mut approval_rx: watch::Receiver<bool>,
    answer_timeout_duration: std::time::Duration,
    grace_duration: std::time::Duration,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    if cancellation.is_cancelled() {
        return Err(DocumentResultFailure::Cancelled);
    }
    let mut answer_timeout = Box::pin(tokio::time::sleep(answer_timeout_duration));
    let mut grace: Option<BoxPinSleep> = None;
    loop {
        if *approval_rx.borrow() {
            tokio::select! {
                biased;
                _ = cancellation.cancelled() => return Err(DocumentResultFailure::Cancelled),
                received = &mut receiver => {
                    return match received {
                        Ok(result) => Ok(result),
                        Err(_) => Err(DocumentResultFailure::ChannelClosed),
                    }
                }
                changed = approval_rx.changed() => {
                    if changed.is_ok() && !*approval_rx.borrow() {
                        answer_timeout = Box::pin(tokio::time::sleep(answer_timeout_duration));
                        grace = None;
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
                changed = approval_rx.changed() => {
                    if changed.is_ok() && *approval_rx.borrow() {
                        grace = None;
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
                changed = approval_rx.changed() => {
                    if changed.is_ok() && *approval_rx.borrow() {
                        continue;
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
        ensure_json_size(&result, MAX_DOCUMENT_RESULT_BYTES, "Document result")?;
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

    pub(super) fn set_document_awaiting_approval(
        &self,
        run_id: &str,
        operation_id: Option<&str>,
        window_label: &str,
        awaiting: bool,
    ) -> bool {
        let commands = self.pending_documents.lock();
        let mut updated = false;
        for pending in commands.values() {
            if pending.run_id != run_id || pending.window_label != window_label {
                continue;
            }
            if let Some(op_id) = operation_id {
                if pending.operation_id != op_id {
                    continue;
                }
            }
            pending.approval_tx.send_replace(awaiting);
            updated = true;
        }
        updated
    }

    fn register_pending_document(
        &self,
        request_id: String,
        run_id: &str,
        window_label: &str,
        operation_id: String,
    ) -> (
        oneshot::Receiver<AppResult<Value>>,
        watch::Receiver<bool>,
        PendingDocumentGuard<'_>,
    ) {
        let (sender, receiver) = oneshot::channel();
        let (approval_tx, approval_rx) = watch::channel(false);
        self.pending_documents.lock().insert(
            request_id.clone(),
            PendingDocumentCommand {
                run_id: run_id.to_owned(),
                window_label: window_label.to_owned(),
                operation_id,
                sender,
                approval_tx,
            },
        );
        let guard = PendingDocumentGuard {
            pending_documents: &self.pending_documents,
            request_id,
        };
        (receiver, approval_rx, guard)
    }

    pub(super) async fn execute_document_tool(
        &self,
        window: &WebviewWindow,
        run_id: &str,
        agent: &AgentConfig,
        call: &ParsedToolCall,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        // Queue behind any other agent's tool call on this document so
        // concurrent edits cannot interleave or lose updates (wps_06 C3).
        let _document_guard = self
            .acquire_document_lock(window.label(), cancellation)
            .await?;

        let operation_id = Uuid::new_v4().to_string();
        let command = build_document_command(call, run_id, agent, &operation_id)?;
        let mut prepared =
            AgentCollaborationEvent::new(run_id, "document-operation-prepared").for_agent(agent);
        prepared.operation_id = Some(operation_id.clone());
        prepared.action = Some(call.tool.clone());
        prepared.phase = Some("prepared".to_owned());
        self.emit_event(window, &prepared)?;

        let request_id = Uuid::new_v4().to_string();
        let (receiver, approval_rx, _pending_guard) = self.register_pending_document(
            request_id.clone(),
            run_id,
            window.label(),
            operation_id.clone(),
        );

        window
            .emit_to(
                window.label(),
                "lw:agent-command",
                json!({ "requestId": request_id, "command": command }),
            )
            .map_err(AppError::from)?;

        let result = await_document_result_with_approval(receiver, cancellation, approval_rx).await;
        drop(_pending_guard);

        match result {
            Ok(Ok(result)) => {
                let success = result
                    .get("success")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let rejected_by_user = result
                    .get("rejectedByUser")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let mut event = AgentCollaborationEvent::new(
                    run_id,
                    if success {
                        "document-operation-applied"
                    } else {
                        "document-operation-rejected"
                    },
                )
                .for_agent(agent);
                event.operation_id = Some(operation_id);
                event.action = Some(call.tool.clone());
                event.phase = Some(
                    if success {
                        "applied"
                    } else if rejected_by_user {
                        "rejected-by-user"
                    } else {
                        "rejected"
                    }
                    .to_owned(),
                );
                event.result = Some(result.clone());
                self.emit_event(window, &event)?;
                Ok(result)
            }
            Ok(Err(error)) => {
                let mut event = AgentCollaborationEvent::new(run_id, "document-operation-rejected")
                    .for_agent(agent);
                event.operation_id = Some(operation_id);
                event.action = Some(call.tool.clone());
                event.phase = Some("rejected".to_owned());
                event.error = Some(error.message.clone());
                self.emit_event(window, &event)?;
                Err(error)
            }
            Err(DocumentResultFailure::Cancelled) => Err(provider::cancelled_error()),
            Err(DocumentResultFailure::ChannelClosed) => {
                let error = AppError::new(
                    codes::DOCUMENT_REQUEST_EXPIRED,
                    "The document result channel closed before a result arrived",
                );
                let mut event = AgentCollaborationEvent::new(run_id, "document-operation-rejected")
                    .for_agent(agent);
                event.operation_id = Some(operation_id);
                event.action = Some(call.tool.clone());
                event.phase = Some("rejected".to_owned());
                event.error = Some(error.message.clone());
                self.emit_event(window, &event)?;
                Err(error)
            }
            Err(DocumentResultFailure::TimedOut) => {
                // wps_06 B1: the renderer applies an edit before answering, so
                // a timeout cannot be reported as a clean failure: the model
                // would retry the same edit and apply it twice. Record the
                // unknown outcome and hand back an explicit no-retry result.
                log::warn!(
                    "document command {operation_id} for run {run_id} was not answered within \
                     the timeout plus grace window; edit outcome is unknown"
                );
                let mut event = AgentCollaborationEvent::new(run_id, "document-operation-rejected")
                    .for_agent(agent);
                event.operation_id = Some(operation_id);
                event.action = Some(call.tool.clone());
                event.phase = Some("unknown".to_owned());
                event.error = Some(
                    "The document editor did not confirm the operation; the outcome is unknown"
                        .to_owned(),
                );
                self.emit_event(window, &event)?;
                Ok(json!({
                    "success": false,
                    "outcomeUnknown": true,
                    "error": "The document editor did not confirm the operation in time; the edit may already have been applied. Do NOT repeat the same edit. Use a read-only tool to inspect the current document state before taking any further action."
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::task::{Context, Poll};

    #[tokio::test]
    async fn dropping_awaiting_document_futures_cleans_up_pending_documents() {
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        for i in 0..10 {
            let request_id = format!("req-drop-{i}");
            let fut = async {
                let (receiver, approval_rx, _pending_guard) = runtime.register_pending_document(
                    request_id.clone(),
                    "run-1",
                    "main",
                    format!("op-drop-{i}"),
                );
                assert!(runtime.pending_documents.lock().contains_key(&request_id));
                let _ =
                    await_document_result_with_approval(receiver, &cancellation, approval_rx).await;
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

        let (receiver, approval_rx, pending_guard) = runtime.register_pending_document(
            request_id.clone(),
            "run-1",
            "main",
            "op-accepted".to_owned(),
        );
        runtime
            .accept_document_result(&request_id, "main", json!({ "success": true }))
            .unwrap();
        assert!(runtime.pending_documents.lock().is_empty());

        let result = await_document_result_with_approval(receiver, &cancellation, approval_rx)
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
    async fn paused_approval_wait_exceeding_timeout_and_grace_does_not_time_out() {
        let runtime = Arc::new(AgentRuntime::default());
        let cancellation = CancellationToken::new();
        let request_id = "req-approval-long".to_owned();
        let operation_id = "op-approval-long".to_owned();

        // First confirm unpaused wait DOES time out after answer_timeout + grace.
        let (_tx_unpaused, rx_unpaused) = oneshot::channel();
        let (_approval_tx_unpaused, approval_rx_unpaused) = watch::channel(false);
        let unpaused = await_document_result_with_timeouts(
            rx_unpaused,
            &cancellation,
            approval_rx_unpaused,
            std::time::Duration::from_millis(15),
            std::time::Duration::from_millis(15),
        )
        .await;
        assert!(matches!(unpaused, Err(DocumentResultFailure::TimedOut)));

        // Now verify a paused approval wait survives well past answer_timeout + grace.
        let (receiver, approval_rx, _pending_guard) = runtime.register_pending_document(
            request_id.clone(),
            "run-approval",
            "main",
            operation_id.clone(),
        );

        let updated = runtime.set_document_awaiting_approval(
            "run-approval",
            Some(&operation_id),
            "main",
            true,
        );
        assert!(
            updated,
            "matching pending document should enter paused approval state"
        );

        let wait_handle = tokio::spawn({
            let cancellation = cancellation.clone();
            async move {
                await_document_result_with_timeouts(
                    receiver,
                    &cancellation,
                    approval_rx,
                    std::time::Duration::from_millis(15),
                    std::time::Duration::from_millis(15),
                )
                .await
            }
        });

        tokio::time::sleep(std::time::Duration::from_millis(90)).await;
        assert!(
            !wait_handle.is_finished(),
            "paused human confirmation wait must not time out after 3x timeout+grace"
        );

        runtime
            .accept_document_result(
                &request_id,
                "main",
                json!({ "success": true, "operationId": operation_id }),
            )
            .unwrap();

        let result = wait_handle.await.unwrap().unwrap().unwrap();
        assert_eq!(result["success"], json!(true));
        assert!(runtime.pending_documents.lock().is_empty());
    }

    #[tokio::test]
    async fn cancelling_paused_approval_cleans_up_pending_entry_and_releases_document_lock() {
        let runtime = Arc::new(AgentRuntime::default());
        let cancellation = CancellationToken::new();
        let request_id = "req-approval-cancel".to_owned();
        let operation_id = "op-approval-cancel".to_owned();

        let wait_task = tokio::spawn({
            let runtime = Arc::clone(&runtime);
            let cancellation = cancellation.clone();
            let request_id = request_id.clone();
            let operation_id = operation_id.clone();
            async move {
                let _lock_guard = runtime
                    .acquire_document_lock("main", &cancellation)
                    .await
                    .unwrap();
                let (receiver, approval_rx, _pending_guard) = runtime.register_pending_document(
                    request_id,
                    "run-cancel-approval",
                    "main",
                    operation_id.clone(),
                );
                assert!(runtime.set_document_awaiting_approval(
                    "run-cancel-approval",
                    Some(&operation_id),
                    "main",
                    true,
                ));
                await_document_result_with_timeouts(
                    receiver,
                    &cancellation,
                    approval_rx,
                    std::time::Duration::from_millis(15),
                    std::time::Duration::from_millis(15),
                )
                .await
            }
        });

        // Wait until the task acquires the lock and registers the paused approval.
        for _ in 0..50 {
            if runtime.pending_documents.lock().contains_key(&request_id) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        assert!(runtime.pending_documents.lock().contains_key(&request_id));

        // Sleep past timeout+grace while paused, then cancel.
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        cancellation.cancel();

        let outcome = wait_task.await.unwrap();
        assert!(matches!(outcome, Err(DocumentResultFailure::Cancelled)));
        assert!(
            runtime.pending_documents.lock().is_empty(),
            "pending_documents must be empty after cancelling a paused approval"
        );

        // Verify the document lock was cleanly released and can be acquired immediately.
        let fresh_cancel = CancellationToken::new();
        let reacquired = runtime.acquire_document_lock("main", &fresh_cancel).await;
        assert!(
            reacquired.is_ok(),
            "document lock must be released on cancel"
        );
    }
}
