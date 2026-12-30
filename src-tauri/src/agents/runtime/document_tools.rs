use super::*;
use tauri::Manager;

/// Computes the serialization key for `AgentRuntime::document_locks`.
/// Uses the window's normalized canonical active document path (`doc:<path_key>`)
/// so multiple windows editing the same physical document serialize, falling
/// back to `win:<window_label>` for untitled drafts without a registered path.
pub(super) fn document_lock_key_for_path(
    window_label: &str,
    active_path_key: Option<&str>,
) -> String {
    match active_path_key.map(str::trim).filter(|key| !key.is_empty()) {
        Some(path_key) => format!("doc:{path_key}"),
        None => format!("win:{window_label}"),
    }
}

/// Resolves `(lock_key, active_path_key)` synchronously from `AppState` so no
/// `AppState::current_files` lock is ever held across an `.await`.
pub(super) fn resolve_document_lock_key(
    state: Option<&crate::state::AppState>,
    window_label: &str,
) -> (String, Option<String>) {
    let active_path_key =
        state.and_then(|app_state| app_state.active_document_path_key(window_label));
    let lock_key = document_lock_key_for_path(window_label, active_path_key.as_deref());
    (lock_key, active_path_key)
}

pub(super) fn is_document_write_tool(tool: &str) -> bool {
    is_document_tool(tool) && !is_document_readonly_tool(tool)
}

/// Resolved file-access metadata for a document tool call, computed
/// synchronously before acquiring any async lock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum DocumentToolAccessPlan {
    /// Read-only operation (`read_document`) or untitled draft without a
    /// registered file path; does not require `PATH_LOCKS` write locking.
    ReadOnlyOrUntitled,
    /// Write operation targeting a file-backed document with a verified write grant.
    AuthorizedWrite {
        resolved_path: PathBuf,
        path_key: String,
        grant_id: String,
    },
    /// Preflight rejected the write target with a structured tool error
    /// (e.g. `READ_ONLY_PRESENTATION`) without touching disk or editor state.
    StructuredReject { error_code: String, message: String },
}

fn is_read_only_source_arg(args: &Map<String, Value>) -> bool {
    args.get("readOnly").and_then(Value::as_bool) == Some(true)
        || args
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|role| role.eq_ignore_ascii_case("read_only_source"))
}

/// Validates read/write role separation and `AccessRegistry` write grants
/// synchronously before acquiring any async lock or dispatching to the renderer.
pub(super) fn preflight_document_tool_access(
    state: Option<&crate::state::AppState>,
    window_label: &str,
    call: &ParsedToolCall,
) -> AppResult<DocumentToolAccessPlan> {
    let explicit_path = call
        .args
        .get("targetPath")
        .or_else(|| call.args.get("path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit_grant = call
        .args
        .get("grantId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if !is_document_write_tool(&call.tool) {
        // Read-only tool: if an explicit file path is provided, enforce read grant
        // without ever requesting write permission or entering PATH_LOCKS.
        if let (Some(app_state), Some(path)) = (state, explicit_path) {
            let grant_id = explicit_grant.ok_or_else(|| {
                AppError::new(
                    codes::ACCESS_DENIED,
                    "Read target requires an authorized file grant",
                )
            })?;
            app_state
                .files
                .access
                .resolve(window_label, path, grant_id, false, Some(false))?;
        }
        return Ok(DocumentToolAccessPlan::ReadOnlyOrUntitled);
    }

    if is_read_only_source_arg(&call.args) {
        return Err(AppError::new(
            codes::ACCESS_DENIED,
            "Read-only reference source cannot be modified by a write tool",
        ));
    }

    let Some(app_state) = state else {
        return Ok(DocumentToolAccessPlan::ReadOnlyOrUntitled);
    };

    let (target_path, grant_id) = match explicit_path {
        Some(path) => {
            if coordinated_edit::is_presentation_path(Path::new(path)) {
                return Ok(DocumentToolAccessPlan::StructuredReject {
                    error_code: coordinated_edit::ERR_READ_ONLY_PRESENTATION.to_owned(),
                    message: "READ_ONLY_PRESENTATION".to_owned(),
                });
            }
            let grant = explicit_grant.map(str::to_owned).or_else(|| {
                app_state.active_document_grant(window_label).and_then(|g| {
                    (crate::files::path_key(Path::new(&g.path))
                        == crate::files::path_key(Path::new(path)))
                    .then_some(g.grant_id)
                })
            });
            let Some(grant_id) = grant else {
                return Err(AppError::new(
                    codes::ACCESS_DENIED,
                    "Write target does not have an authorized write grant",
                ));
            };
            (path.to_owned(), grant_id)
        }
        None => {
            let Some(active) = app_state.active_document_grant(window_label) else {
                // Untitled draft with no backing file path.
                return Ok(DocumentToolAccessPlan::ReadOnlyOrUntitled);
            };
            if coordinated_edit::is_presentation_path(Path::new(&active.path)) {
                return Ok(DocumentToolAccessPlan::StructuredReject {
                    error_code: coordinated_edit::ERR_READ_ONLY_PRESENTATION.to_owned(),
                    message: "READ_ONLY_PRESENTATION".to_owned(),
                });
            }
            (active.path, active.grant_id)
        }
    };

    let resolved =
        app_state
            .files
            .access
            .resolve(window_label, &target_path, &grant_id, true, Some(false))?;
    if coordinated_edit::is_presentation_path(&resolved) {
        return Ok(DocumentToolAccessPlan::StructuredReject {
            error_code: coordinated_edit::ERR_READ_ONLY_PRESENTATION.to_owned(),
            message: "READ_ONLY_PRESENTATION".to_owned(),
        });
    }
    let key = crate::files::path_key(&resolved);
    Ok(DocumentToolAccessPlan::AuthorizedWrite {
        resolved_path: resolved,
        path_key: key,
        grant_id,
    })
}

/// Re-verifies an already-resolved write grant in memory while holding the
/// document lock so a concurrent revoke/rename cannot slip past preflight.
pub(super) fn verify_document_tool_grant_active(
    state: Option<&crate::state::AppState>,
    window_label: &str,
    plan: &DocumentToolAccessPlan,
) -> AppResult<()> {
    if let (
        Some(app_state),
        DocumentToolAccessPlan::AuthorizedWrite {
            resolved_path,
            grant_id,
            ..
        },
    ) = (state, plan)
    {
        app_state.files.access.ensure_grant_active(
            window_label,
            grant_id,
            resolved_path,
            true,
            Some(false),
        )?;
    }
    Ok(())
}

pub(super) fn should_notify_peer_windows_after_tool(
    tool: &str,
    outcome: &AppResult<Value>,
) -> bool {
    if !is_document_write_tool(tool) {
        return false;
    }
    let Ok(value) = outcome else {
        return false;
    };
    let succeeded = value
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !succeeded {
        return false;
    }
    value.get("changed").and_then(Value::as_bool) != Some(false)
}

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
    /// document (wps_06 C3). Uses weak references and prunes dead entries on
    /// acquisition so opening many documents never grows `document_locks`
    /// without bound.
    pub(super) async fn document_lock(&self, lock_key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.document_locks.lock();
        locks.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = locks.get(lock_key).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(lock_key.to_owned(), Arc::downgrade(&lock));
        lock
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
        lock_key: &str,
        cancellation: &CancellationToken,
    ) -> AppResult<tokio::sync::OwnedMutexGuard<()>> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let lock = self.document_lock(lock_key).await;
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
        let is_write = is_document_write_tool(&call.tool);
        // Phase 1 (Optimistic Preflight): resolve active document lock key and
        // validate read/write role separation & AccessRegistry grant synchronously,
        // dropping all AppState locks before any `.await`.
        let (lock_key, active_path_key, access_plan) = {
            let state = window.try_state::<crate::state::AppState>();
            let access_plan =
                preflight_document_tool_access(state.as_deref(), window.label(), call)?;
            let (mut lock_key, mut active_path_key) =
                resolve_document_lock_key(state.as_deref(), window.label());
            if let DocumentToolAccessPlan::AuthorizedWrite { path_key, .. } = &access_plan {
                lock_key = document_lock_key_for_path(window.label(), Some(path_key.as_str()));
                active_path_key = Some(path_key.clone());
            }
            (lock_key, active_path_key, access_plan)
        };
        if let DocumentToolAccessPlan::StructuredReject {
            error_code,
            message,
        } = access_plan
        {
            return Ok(json!({
                "success": false,
                "changed": false,
                "errorCode": error_code,
                "error": message,
            }));
        }

        let operation_id = Uuid::new_v4().to_string();
        let base_command = build_document_command(call, run_id, agent, &operation_id)?;

        // Read-only document tools do not wait for user confirmation; serialize briefly
        // on `document_locks` and dispatch directly.
        if !is_write {
            let document_guard = self.acquire_document_lock(&lock_key, cancellation).await?;
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            let mut prepared = AgentCollaborationEvent::new(run_id, "document-operation-prepared")
                .for_agent(agent);
            prepared.operation_id = Some(operation_id.clone());
            prepared.action = Some(call.tool.clone());
            prepared.phase = Some("prepared".to_owned());
            self.emit_event(window, instance_id, &prepared)?;

            let result = self
                .dispatch_and_await_document_command(
                    window,
                    run_id,
                    instance_id,
                    &operation_id,
                    base_command,
                    cancellation,
                )
                .await;
            return finalize_document_tool_outcome(
                document_guard,
                result,
                DocumentOperationMeta {
                    run_id,
                    agent,
                    operation_id,
                    action: &call.tool,
                },
                |event| self.emit_event(window, instance_id, event),
                |target| emit_window_cancel(window, target),
            );
        }

        // Write tools use explicit two-phase lock-free approval + post-approval
        // ordered re-lock & re-verification so `document_locks` and `PATH_LOCKS`
        // are NEVER held during user confirmation (up to 600s).
        let mut prepared =
            AgentCollaborationEvent::new(run_id, "document-operation-prepared").for_agent(agent);
        prepared.operation_id = Some(operation_id.clone());
        prepared.action = Some(call.tool.clone());
        prepared.phase = Some("prepared".to_owned());
        self.emit_event(window, instance_id, &prepared)?;

        let preflight_command = with_approval_phase(&base_command, "preflight", false, None);
        let (document_guard, result) = execute_two_phase_document_write(
            self,
            &lock_key,
            cancellation,
            || async {
                self.dispatch_and_await_document_command(
                    window,
                    run_id,
                    instance_id,
                    &operation_id,
                    preflight_command.clone(),
                    cancellation,
                )
                .await
            },
            || {
                let state = window.try_state::<crate::state::AppState>();
                verify_document_tool_grant_active(state.as_deref(), window.label(), &access_plan)
            },
            |approved_base_revision| {
                let commit_command =
                    with_approval_phase(&base_command, "commit", true, approved_base_revision);
                let commit_operation_id = operation_id.clone();
                async move {
                    self.dispatch_and_await_document_command(
                        window,
                        run_id,
                        instance_id,
                        &commit_operation_id,
                        commit_command,
                        cancellation,
                    )
                    .await
                }
            },
        )
        .await;

        let outcome = finalize_document_tool_outcome_with_optional_guard(
            document_guard,
            result,
            DocumentOperationMeta {
                run_id,
                agent,
                operation_id,
                action: &call.tool,
            },
            |event| self.emit_event(window, instance_id, event),
            |target| emit_window_cancel(window, target),
        );
        if should_notify_peer_windows_after_tool(&call.tool, &outcome) {
            if let Some(path_key) = active_path_key.as_deref() {
                if let Some(state) = window.try_state::<crate::state::AppState>() {
                    state.notify_peer_windows_by_path_key(
                        window,
                        path_key,
                        "agent-write",
                        Some(&call.tool),
                    );
                }
            }
        }
        outcome
    }

    async fn dispatch_and_await_document_command(
        &self,
        window: &WebviewWindow,
        run_id: &str,
        instance_id: u64,
        operation_id: &str,
        command: Value,
        cancellation: &CancellationToken,
    ) -> Result<AppResult<Value>, DocumentResultFailure> {
        let request_id = Uuid::new_v4().to_string();
        let (receiver, approval_wait_rx, _pending_guard) = self.register_pending_document(
            request_id.clone(),
            run_id,
            instance_id,
            window.label(),
            operation_id,
        );
        if let Err(error) = window
            .emit_to(
                window.label(),
                "lw:agent-command",
                json!({ "requestId": request_id, "command": command }),
            )
            .map_err(AppError::from)
        {
            return Ok(Err(error));
        }
        let result = await_document_result(receiver, approval_wait_rx, cancellation).await;
        drop(_pending_guard);
        result
    }

    /// Lock-free approval gate for `coordinated_edit_documents`. Dispatches a
    /// `coordinatedEdit` preview/approval command to the renderer while holding
    /// ZERO `document_locks` and ZERO `PATH_LOCKS`, returning `Ok(true)` when
    /// approved or `Ok(false)` / structured rejection details otherwise.
    pub(super) async fn request_coordinated_edit_approval(
        &self,
        window: &WebviewWindow,
        run_id: &str,
        instance_id: u64,
        agent: &AgentConfig,
        plan: &coordinated_edit::PreparedCoordinatedPlan,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let operation_id = Uuid::new_v4().to_string();
        let target_summaries: Vec<Value> = plan
            .ledger
            .entries
            .iter()
            .map(|entry| {
                json!({
                    "path": entry.path,
                    "role": entry.role,
                    "status": entry.status,
                    "baseRevision": entry.base_revision,
                })
            })
            .collect();
        let command = json!({
            "action": "coordinatedEdit",
            "approvalPhase": "preflight",
            "operationId": operation_id,
            "runId": run_id,
            "agentId": agent.id,
            "agentName": agent.name,
            "targets": target_summaries,
        });
        let result = self
            .dispatch_and_await_document_command(
                window,
                run_id,
                instance_id,
                &operation_id,
                command,
                cancellation,
            )
            .await;
        match result {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(error)) => Err(error),
            Err(DocumentResultFailure::Cancelled) => {
                emit_window_cancel(window, CancelTarget::Run(run_id));
                Err(provider::cancelled_error())
            }
            Err(DocumentResultFailure::ChannelClosed) => Err(AppError::new(
                codes::DOCUMENT_REQUEST_EXPIRED,
                "The coordinated edit approval channel closed before a decision arrived",
            )),
            Err(DocumentResultFailure::TimedOut) => {
                emit_window_cancel(window, CancelTarget::Operation(&operation_id));
                Ok(json!({
                    "success": false,
                    "changed": false,
                    "errorCode": "APPROVAL_TIMED_OUT",
                    "error": "Coordinated edit approval timed out before user confirmation",
                }))
            }
        }
    }
}

fn emit_window_cancel(window: &WebviewWindow, target: CancelTarget<'_>) {
    let payload = match target {
        CancelTarget::Run(cancelled_run_id) => json!({ "runId": cancelled_run_id }),
        CancelTarget::Operation(cancelled_op_id) => {
            json!({ "operationId": cancelled_op_id })
        }
    };
    if let Err(error) = window.emit_to(window.label(), "lw:agent-cancel", payload) {
        log::debug!("ignoring lw:agent-cancel emit failure for {target:?}: {error}");
    }
}

fn with_approval_phase(
    base_command: &Value,
    phase: &str,
    approved: bool,
    base_revision: Option<u64>,
) -> Value {
    let mut cloned = base_command.clone();
    if let Some(obj) = cloned.as_object_mut() {
        obj.insert("approvalPhase".to_owned(), Value::String(phase.to_owned()));
        if approved {
            obj.insert("approved".to_owned(), Value::Bool(true));
        }
        if let Some(rev) = base_revision {
            obj.insert("baseRevision".to_owned(), Value::from(rev));
        }
    }
    cloned
}

/// Explicit two-phase lock-free approval + post-approval re-lock & re-verification
/// state machine. Holds ZERO locks during `run_preflight` (including any 600s
/// `ApprovalWaitSignal::Paused` window), acquires `document_locks` only after
/// approval, re-verifies the grant while holding the lock, and runs `run_commit`.
pub(super) async fn execute_two_phase_document_write<PF, PFut, VG, CF, CFut>(
    runtime: &AgentRuntime,
    lock_key: &str,
    cancellation: &CancellationToken,
    run_preflight: PF,
    verify_grant: VG,
    run_commit: CF,
) -> (
    Option<tokio::sync::OwnedMutexGuard<()>>,
    Result<AppResult<Value>, DocumentResultFailure>,
)
where
    PF: FnOnce() -> PFut,
    PFut: std::future::Future<Output = Result<AppResult<Value>, DocumentResultFailure>>,
    VG: FnOnce() -> AppResult<()>,
    CF: FnOnce(Option<u64>) -> CFut,
    CFut: std::future::Future<Output = Result<AppResult<Value>, DocumentResultFailure>>,
{
    let preflight_result = run_preflight().await;
    let approved_base_revision = match &preflight_result {
        Ok(Ok(val))
            if val.get("approvalPendingCommit").and_then(Value::as_bool) == Some(true)
                && val.get("approvalDecision").and_then(Value::as_str) == Some("approved") =>
        {
            val.get("baseRevision").and_then(Value::as_u64)
        }
        _ => {
            // Preflight was rejected, cancelled, timed out, errored, or already
            // completed by a single-phase renderer: return with zero locks held.
            return (None, preflight_result);
        }
    };

    if cancellation.is_cancelled() {
        return (None, Err(DocumentResultFailure::Cancelled));
    }

    // Phase 2: Acquire document lock ONLY after user approval (or auto-apply preflight).
    let document_guard = match runtime.acquire_document_lock(lock_key, cancellation).await {
        Ok(guard) => guard,
        Err(error) => {
            if error.code == codes::CANCELLED {
                return (None, Err(DocumentResultFailure::Cancelled));
            }
            return (None, Ok(Err(error)));
        }
    };
    if cancellation.is_cancelled() {
        drop(document_guard);
        return (None, Err(DocumentResultFailure::Cancelled));
    }

    // In-lock grant re-verification before committing the approved edit.
    if let Err(error) = verify_grant() {
        return (Some(document_guard), Ok(Err(error)));
    }

    let commit_result = run_commit(approved_base_revision).await;
    (Some(document_guard), commit_result)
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
    emit_event: impl FnMut(&AgentCollaborationEvent) -> AppResult<()>,
    emit_cancel: impl FnMut(CancelTarget<'_>),
) -> AppResult<Value> {
    finalize_document_tool_outcome_with_optional_guard(
        Some(document_guard),
        result,
        meta,
        emit_event,
        emit_cancel,
    )
}

fn finalize_document_tool_outcome_with_optional_guard(
    document_guard: Option<tokio::sync::OwnedMutexGuard<()>>,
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

    #[tokio::test]
    async fn cross_window_same_canonical_path_shares_mutex_with_max_concurrency_one() {
        use std::sync::atomic::AtomicUsize;

        let temp = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::for_test(
            temp.path().join("app-data"),
            temp.path().to_path_buf(),
        )
        .unwrap();
        let shared = temp.path().join("shared.docx");
        std::fs::write(&shared, b"docx-content").unwrap();
        let canonical = std::fs::canonicalize(&shared).unwrap();
        // Register window-1 with canonical path and window-2 with a non-normalized
        // equivalent path (`./shared.docx`) to verify normalization unifies keys.
        let non_canonical = temp.path().join(".").join("shared.docx");

        state.set_window_current_file(
            "window-1",
            Some(crate::files::models::GrantedPath {
                path: canonical.to_string_lossy().into_owned(),
                grant_id: "g-1".to_owned(),
            }),
        );
        state.set_window_current_file(
            "window-2",
            Some(crate::files::models::GrantedPath {
                path: non_canonical.to_string_lossy().into_owned(),
                grant_id: "g-2".to_owned(),
            }),
        );

        let (key_1, path_1) = resolve_document_lock_key(Some(&state), "window-1");
        let (key_2, path_2) = resolve_document_lock_key(Some(&state), "window-2");
        assert!(key_1.starts_with("doc:"));
        assert_eq!(key_1, key_2);
        assert_eq!(path_1, path_2);

        // AppState::current_files must not be locked after key resolution.
        assert!(state.current_files.try_lock().is_some());

        let runtime = Arc::new(AgentRuntime::default());
        let lock_1 = runtime.document_lock(&key_1).await;
        let lock_2 = runtime.document_lock(&key_2).await;
        assert!(
            Arc::ptr_eq(&lock_1, &lock_2),
            "different window labels pointing to the same canonical path must share one mutex"
        );
        drop(lock_1);
        drop(lock_2);

        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));

        let run_window = |rt: Arc<AgentRuntime>,
                          key: String,
                          active: Arc<AtomicUsize>,
                          peak: Arc<AtomicUsize>| async move {
            let cancel = CancellationToken::new();
            let _guard = rt.acquire_document_lock(&key, &cancel).await.unwrap();
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(35)).await;
            active.fetch_sub(1, Ordering::SeqCst);
        };

        let t1 = tokio::spawn(run_window(
            Arc::clone(&runtime),
            key_1,
            Arc::clone(&in_flight),
            Arc::clone(&max_in_flight),
        ));
        let t2 = tokio::spawn(run_window(
            Arc::clone(&runtime),
            key_2,
            Arc::clone(&in_flight),
            Arc::clone(&max_in_flight),
        ));
        let (r1, r2) = tokio::join!(t1, t2);
        r1.unwrap();
        r2.unwrap();
        assert_eq!(
            max_in_flight.load(Ordering::SeqCst),
            1,
            "max concurrent document tool executions on the same physical file must be 1"
        );
    }

    #[tokio::test]
    async fn same_filename_in_different_directories_do_not_block_each_other() {
        let temp = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::for_test(
            temp.path().join("app-data"),
            temp.path().to_path_buf(),
        )
        .unwrap();
        let dir_a = temp.path().join("dirA");
        let dir_b = temp.path().join("dirB");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        let doc_a = dir_a.join("doc.docx");
        let doc_b = dir_b.join("doc.docx");
        std::fs::write(&doc_a, b"a").unwrap();
        std::fs::write(&doc_b, b"b").unwrap();

        state.set_window_current_file(
            "window-a",
            Some(crate::files::models::GrantedPath {
                path: doc_a.to_string_lossy().into_owned(),
                grant_id: "ga".to_owned(),
            }),
        );
        state.set_window_current_file(
            "window-b",
            Some(crate::files::models::GrantedPath {
                path: doc_b.to_string_lossy().into_owned(),
                grant_id: "gb".to_owned(),
            }),
        );

        let (key_a, _) = resolve_document_lock_key(Some(&state), "window-a");
        let (key_b, _) = resolve_document_lock_key(Some(&state), "window-b");
        assert_ne!(key_a, key_b);

        let runtime = AgentRuntime::default();
        let cancel_a = CancellationToken::new();
        let cancel_b = CancellationToken::new();
        let _guard_a = runtime
            .acquire_document_lock(&key_a, &cancel_a)
            .await
            .unwrap();
        // Second window pointing to /dirB/doc.docx acquires immediately without blocking.
        let guard_b = tokio::time::timeout(
            Duration::from_millis(100),
            runtime.acquire_document_lock(&key_b, &cancel_b),
        )
        .await
        .expect("different directories with same filename must not block each other")
        .unwrap();
        drop(guard_b);
    }

    #[tokio::test]
    async fn untitled_draft_falls_back_to_window_scoped_lock_key() {
        let temp = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::for_test(
            temp.path().join("app-data"),
            temp.path().to_path_buf(),
        )
        .unwrap();

        let (key_1, path_1) = resolve_document_lock_key(Some(&state), "draft-1");
        let (key_2, path_2) = resolve_document_lock_key(Some(&state), "draft-2");
        assert_eq!(key_1, "win:draft-1");
        assert_eq!(key_2, "win:draft-2");
        assert!(path_1.is_none());
        assert!(path_2.is_none());

        let runtime = AgentRuntime::default();
        let cancel = CancellationToken::new();
        let _guard_1 = runtime
            .acquire_document_lock(&key_1, &cancel)
            .await
            .unwrap();
        let _guard_2 = tokio::time::timeout(
            Duration::from_millis(100),
            runtime.acquire_document_lock(&key_2, &cancel),
        )
        .await
        .expect("different untitled windows must not block each other")
        .unwrap();
    }

    #[tokio::test]
    async fn cancelling_second_window_waiting_for_shared_doc_lock_returns_cancelled_without_leak() {
        let runtime = Arc::new(AgentRuntime::default());
        let shared_key = document_lock_key_for_path("win-1", Some("/ws/shared.docx"));
        let cancel_1 = CancellationToken::new();
        let cancel_2 = CancellationToken::new();

        let guard_1 = runtime
            .acquire_document_lock(&shared_key, &cancel_1)
            .await
            .unwrap();

        let rt_2 = Arc::clone(&runtime);
        let key_2 = shared_key.clone();
        let cancel_2_clone = cancel_2.clone();
        let waiter =
            tokio::spawn(async move { rt_2.acquire_document_lock(&key_2, &cancel_2_clone).await });

        tokio::task::yield_now().await;
        assert!(
            !waiter.is_finished(),
            "second window must wait while first window holds shared document lock"
        );

        // Cancel the waiting second window -> must immediately return cancelled_error().
        cancel_2.cancel();
        let waiter_err = tokio::time::timeout(Duration::from_millis(200), waiter)
            .await
            .expect("cancelled waiter must exit promptly")
            .expect("waiter task should not panic")
            .expect_err("cancelled waiter must return error");
        assert_eq!(waiter_err.code, provider::cancelled_error().code);

        // Release first window's lock -> lock must not be leaked; a third caller acquires immediately.
        drop(guard_1);
        let cancel_3 = CancellationToken::new();
        let guard_3 = tokio::time::timeout(
            Duration::from_millis(200),
            runtime.acquire_document_lock(&shared_key, &cancel_3),
        )
        .await
        .expect("lock must not leak after cancelling a waiter")
        .unwrap();
        drop(guard_3);
    }

    #[tokio::test]
    async fn unused_document_locks_are_pruned_via_weak_references() {
        let runtime = AgentRuntime::default();
        let key_a = document_lock_key_for_path("win-1", Some("/ws/doc-a.docx"));
        let key_b = document_lock_key_for_path("win-2", Some("/ws/doc-b.docx"));
        let cancel = CancellationToken::new();

        {
            let _guard_a = runtime
                .acquire_document_lock(&key_a, &cancel)
                .await
                .unwrap();
            assert!(runtime.document_locks.lock().contains_key(&key_a));
        }

        // Once guard_a is dropped, acquiring another lock prunes the dead weak entry for key_a.
        let _guard_b = runtime
            .acquire_document_lock(&key_b, &cancel)
            .await
            .unwrap();
        {
            let locks = runtime.document_locks.lock();
            assert!(
                !locks.contains_key(&key_a),
                "dead weak document_locks entry must be pruned on subsequent lock acquisition"
            );
            assert!(locks.contains_key(&key_b));
        }
    }

    #[test]
    fn should_notify_peer_windows_only_on_successful_write_tools() {
        assert!(!should_notify_peer_windows_after_tool(
            "read_document",
            &Ok(json!({ "success": true })),
        ));
        assert!(!is_document_write_tool("locate_document"));
        assert!(!should_notify_peer_windows_after_tool(
            "locate_document",
            &Ok(json!({ "success": true })),
        ));
        assert!(!should_notify_peer_windows_after_tool(
            "replace_text",
            &Ok(json!({ "success": false, "outcomeUnknown": true })),
        ));
        assert!(!should_notify_peer_windows_after_tool(
            "replace_text",
            &Ok(json!({ "success": true, "changed": false })),
        ));
        assert!(!should_notify_peer_windows_after_tool(
            "replace_text",
            &Err(provider::cancelled_error()),
        ));
        assert!(should_notify_peer_windows_after_tool(
            "replace_text",
            &Ok(json!({ "success": true })),
        ));
        assert!(should_notify_peer_windows_after_tool(
            "set_cell_value",
            &Ok(json!({ "success": true, "changed": true })),
        ));
    }

    #[test]
    fn preflight_document_tool_access_enforces_role_grants_and_presentation_boundary() {
        use crate::files::access::GrantSource;

        let temp = tempfile::tempdir().unwrap();
        let state = crate::state::AppState::for_test(
            temp.path().join("app-data"),
            temp.path().to_path_buf(),
        )
        .unwrap();

        let doc = temp.path().join("report.md");
        let pptx = temp.path().join("slides.pptx");
        let ro_doc = temp.path().join("reference.md");
        std::fs::write(&doc, "hello").unwrap();
        std::fs::write(&pptx, "slides").unwrap();
        std::fs::write(&ro_doc, "ref").unwrap();

        let write_grant = state
            .files
            .access
            .grant_existing("main", &doc, true, GrantSource::CurrentDocument)
            .unwrap();
        let pptx_grant = state
            .files
            .access
            .grant_existing("main", &pptx, true, GrantSource::CurrentDocument)
            .unwrap();
        let ro_grant = state
            .files
            .access
            .grant_existing("main", &ro_doc, false, GrantSource::CurrentDocument)
            .unwrap();

        // 1. Read-only tool does not require write permission.
        let mut read_args = Map::new();
        read_args.insert("targetPath".to_owned(), json!(ro_doc.to_string_lossy()));
        read_args.insert("grantId".to_owned(), json!(ro_grant.grant_id));
        let read_call = ParsedToolCall {
            tool: "read_document".to_owned(),
            args: read_args,
        };
        assert_eq!(
            preflight_document_tool_access(Some(&state), "main", &read_call).unwrap(),
            DocumentToolAccessPlan::ReadOnlyOrUntitled
        );

        // 2. Write tool targeting a read-only source returns ACCESS_DENIED.
        let mut ro_write_args = Map::new();
        ro_write_args.insert("targetPath".to_owned(), json!(ro_doc.to_string_lossy()));
        ro_write_args.insert("grantId".to_owned(), json!(ro_grant.grant_id));
        ro_write_args.insert("role".to_owned(), json!("read_only_source"));
        let ro_write_call = ParsedToolCall {
            tool: "replace_text".to_owned(),
            args: ro_write_args,
        };
        let err = preflight_document_tool_access(Some(&state), "main", &ro_write_call).unwrap_err();
        assert_eq!(err.code, codes::ACCESS_DENIED);

        // 3. Write tool targeting an unauthorized path returns ACCESS_DENIED.
        let mut unauth_args = Map::new();
        unauth_args.insert("targetPath".to_owned(), json!(doc.to_string_lossy()));
        unauth_args.insert("grantId".to_owned(), json!("invalid-grant"));
        let unauth_call = ParsedToolCall {
            tool: "replace_text".to_owned(),
            args: unauth_args,
        };
        let err = preflight_document_tool_access(Some(&state), "main", &unauth_call).unwrap_err();
        assert_eq!(err.code, codes::ACCESS_DENIED);

        // 4. Write tool targeting .pptx returns StructuredReject(READ_ONLY_PRESENTATION).
        let mut pptx_args = Map::new();
        pptx_args.insert("targetPath".to_owned(), json!(pptx.to_string_lossy()));
        pptx_args.insert("grantId".to_owned(), json!(pptx_grant.grant_id));
        let pptx_call = ParsedToolCall {
            tool: "replace_text".to_owned(),
            args: pptx_args,
        };
        assert_eq!(
            preflight_document_tool_access(Some(&state), "main", &pptx_call).unwrap(),
            DocumentToolAccessPlan::StructuredReject {
                error_code: coordinated_edit::ERR_READ_ONLY_PRESENTATION.to_owned(),
                message: "READ_ONLY_PRESENTATION".to_owned(),
            }
        );

        // 5. Authorized write passes preflight and in-lock verification, then fails if grant revoked.
        let mut ok_args = Map::new();
        ok_args.insert("targetPath".to_owned(), json!(doc.to_string_lossy()));
        ok_args.insert("grantId".to_owned(), json!(write_grant.grant_id));
        let ok_call = ParsedToolCall {
            tool: "replace_text".to_owned(),
            args: ok_args,
        };
        let plan = preflight_document_tool_access(Some(&state), "main", &ok_call).unwrap();
        verify_document_tool_grant_active(Some(&state), "main", &plan).unwrap();

        state.files.access.revoke("main", &write_grant.grant_id);
        let revoked_err =
            verify_document_tool_grant_active(Some(&state), "main", &plan).unwrap_err();
        assert_eq!(revoked_err.code, codes::ACCESS_DENIED);
    }

    #[tokio::test]
    async fn two_phase_approval_wait_holds_zero_locks_and_relocks_with_grant_check_on_commit() {
        let temp = tempfile::tempdir().unwrap();
        let doc = temp.path().join("concurrent.md");
        std::fs::write(&doc, "initial").unwrap();

        let runtime = Arc::new(AgentRuntime::default());
        let lock_key = document_lock_key_for_path("main", Some(&doc.to_string_lossy()));
        let cancel = CancellationToken::new();

        let (preflight_entered_tx, preflight_entered_rx) = oneshot::channel::<()>();
        let (preflight_answer_tx, preflight_answer_rx) = oneshot::channel::<AppResult<Value>>();
        let (approval_tx, approval_rx) = watch::channel(ApprovalWaitSignal::Resumed);
        let (commit_entered_tx, commit_entered_rx) = oneshot::channel::<Option<u64>>();
        let (commit_release_tx, commit_release_rx) = oneshot::channel::<()>();

        let rt_clone = Arc::clone(&runtime);
        let lock_key_clone = lock_key.clone();
        let cancel_clone = cancel.clone();
        let task = tokio::spawn(async move {
            let preflight_cancel = cancel_clone.clone();
            let (guard, result) = execute_two_phase_document_write(
                &rt_clone,
                &lock_key_clone,
                &cancel_clone,
                || async move {
                    let _ = preflight_entered_tx.send(());
                    await_document_result_with_timeouts(
                        preflight_answer_rx,
                        approval_rx,
                        &preflight_cancel,
                        Duration::from_secs(5),
                        Duration::from_secs(5),
                        Duration::from_secs(600),
                    )
                    .await
                },
                || Ok(()),
                |approved_base_rev| async move {
                    let _ = commit_entered_tx.send(approved_base_rev);
                    let _ = commit_release_rx.await;
                    Ok(Ok(json!({
                        "success": true,
                        "changed": true,
                        "revision": 8
                    })))
                },
            )
            .await;
            drop(guard);
            result
        });

        preflight_entered_rx.await.unwrap();
        // Enter Paused approval wait (up to 600s).
        approval_tx.send(ApprovalWaitSignal::Paused).unwrap();
        tokio::task::yield_now().await;

        // Concurrent lock acquisition on BOTH document_locks and PATH_LOCKS MUST succeed immediately!
        let doc_lock = runtime.document_lock(&lock_key).await;
        let doc_guard = tokio::time::timeout(Duration::from_millis(50), doc_lock.lock())
            .await
            .expect("document_locks must NOT be held during approval wait");
        drop(doc_guard);

        let path_mutex = crate::files::path_locks::path_lock(&doc);
        let path_guard = tokio::time::timeout(Duration::from_millis(50), path_mutex.lock())
            .await
            .expect("PATH_LOCKS must NOT be held during approval wait");
        drop(path_guard);

        // User approves -> resume and return approvalPendingCommit.
        approval_tx.send(ApprovalWaitSignal::Resumed).unwrap();
        preflight_answer_tx
            .send(Ok(json!({
                "success": true,
                "approvalDecision": "approved",
                "approvalPendingCommit": true,
                "baseRevision": 7
            })))
            .unwrap();

        // Phase 2 must acquire document_locks and forward baseRevision=7 to commit.
        let seen_rev = commit_entered_rx.await.unwrap();
        assert_eq!(seen_rev, Some(7));
        assert!(
            runtime.document_lock(&lock_key).await.try_lock().is_err(),
            "document_locks must be held while Phase 2 commit executes"
        );

        commit_release_tx.send(()).unwrap();
        let outcome = task.await.unwrap().unwrap().unwrap();
        assert_eq!(outcome["success"], true);

        // Lock must be released immediately after completion.
        assert!(
            runtime.document_lock(&lock_key).await.try_lock().is_ok(),
            "document_locks must be released after Phase 2 commit completes"
        );
    }

    #[tokio::test]
    async fn two_phase_approval_detects_revoked_grant_after_relock_without_committing() {
        let runtime = AgentRuntime::default();
        let lock_key = "doc:/tmp/revoked.md";
        let cancel = CancellationToken::new();
        let commit_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let commit_flag = Arc::clone(&commit_called);

        let (guard, result) = execute_two_phase_document_write(
            &runtime,
            lock_key,
            &cancel,
            || async {
                Ok(Ok(json!({
                    "success": true,
                    "approvalDecision": "approved",
                    "approvalPendingCommit": true,
                    "baseRevision": 3
                })))
            },
            || {
                Err(AppError::new(
                    codes::ACCESS_DENIED,
                    "grant revoked during approval wait",
                ))
            },
            |_rev| async move {
                commit_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(Ok(json!({ "success": true })))
            },
        )
        .await;
        drop(guard);

        assert!(
            !commit_called.load(std::sync::atomic::Ordering::SeqCst),
            "commit must NOT run when in-lock grant re-verification fails"
        );
        let err = result.unwrap().unwrap_err();
        assert_eq!(err.code, codes::ACCESS_DENIED);
        assert!(
            runtime.document_lock(lock_key).await.try_lock().is_ok(),
            "document_locks must be released after grant failure"
        );
    }
}
