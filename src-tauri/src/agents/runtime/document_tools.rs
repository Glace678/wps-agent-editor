use super::*;

/// How the wait for a renderer document result ended (wps_06 B1).
pub(super) enum DocumentResultFailure {
    Cancelled,
    ChannelClosed,
    /// Neither the deadline nor the following grace window produced an answer.
    TimedOut,
}

/// Waits for the renderer's document result. After the first timeout a grace
/// window is granted, because the renderer applies the edit before answering
/// and a slightly late answer is still authoritative (wps_06 B1).
pub(super) async fn await_document_result(
    mut receiver: oneshot::Receiver<AppResult<Value>>,
    cancellation: &CancellationToken,
) -> Result<AppResult<Value>, DocumentResultFailure> {
    let mut answer_timeout = Box::pin(tokio::time::sleep(AgentRuntime::DOCUMENT_ANSWER_TIMEOUT));
    let mut grace: Option<BoxPinSleep> = None;
    loop {
        if let Some(grace_timeout) = grace.as_mut() {
            tokio::select! {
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

    pub(super) async fn execute_document_tool(
        &self,
        window: &WebviewWindow,
        run_id: &str,
        agent: &AgentConfig,
        call: &ParsedToolCall,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        // Queue behind any other agent's tool call on this document so
        // concurrent edits cannot interleave or lose updates (wps_06 C3).
        let lock = self.document_lock(window.label()).await;
        let queued = lock.lock();
        tokio::pin!(queued);
        let document_guard = tokio::select! {
            guard = &mut queued => guard,
            _ = cancellation.cancelled() => return Err(provider::cancelled_error()),
        };

        let operation_id = Uuid::new_v4().to_string();
        let command = build_document_command(call, run_id, agent, &operation_id)?;
        let mut prepared =
            AgentCollaborationEvent::new(run_id, "document-operation-prepared").for_agent(agent);
        prepared.operation_id = Some(operation_id.clone());
        prepared.action = Some(call.tool.clone());
        prepared.phase = Some("prepared".to_owned());
        self.emit_event(window, &prepared)?;

        let request_id = Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        self.pending_documents.lock().insert(
            request_id.clone(),
            PendingDocumentCommand {
                run_id: run_id.to_owned(),
                window_label: window.label().to_owned(),
                sender,
            },
        );

        if let Err(error) = window.emit(
            "lw:agent-command",
            json!({ "requestId": request_id, "command": command }),
        ) {
            self.pending_documents.lock().remove(&request_id);
            return Err(AppError::from(error));
        }

        let result = await_document_result(receiver, cancellation).await;
        self.pending_documents.lock().remove(&request_id);

        finalize_document_tool_outcome(
            document_guard,
            result,
            DocumentOperationMeta {
                run_id,
                agent,
                operation_id,
                action: &call.tool,
            },
            |event| self.emit_event(window, event),
            |target| {
                let payload = match target {
                    CancelTarget::Run(cancelled_run_id) => json!({ "runId": cancelled_run_id }),
                    CancelTarget::Operation(cancelled_op_id) => {
                        json!({ "operationId": cancelled_op_id })
                    }
                };
                if let Err(error) = window.emit("lw:agent-cancel", payload) {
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
    document_guard: tokio::sync::MutexGuard<'_, ()>,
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
        let guard = lock.lock().await;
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
        let guard = lock.lock().await;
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
        let guard = lock.lock().await;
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
        let guard = lock.lock().await;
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
}
