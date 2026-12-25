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
        let _document_guard = tokio::select! {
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

        if let Err(error) = window.emit_to(
            window.label(),
            "lw:agent-command",
            json!({ "requestId": request_id, "command": command }),
        ) {
            self.pending_documents.lock().remove(&request_id);
            return Err(AppError::from(error));
        }

        let result = await_document_result(receiver, cancellation).await;
        self.pending_documents.lock().remove(&request_id);

        match result {
            Ok(Ok(result)) => {
                let success = result
                    .get("success")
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
                event.phase = Some(if success { "applied" } else { "rejected" }.to_owned());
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
