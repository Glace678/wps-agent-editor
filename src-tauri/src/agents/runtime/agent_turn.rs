use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_agent_turn(
    runtime: &AgentRuntime,
    files: &FileServices,
    window_label: &str,
    run_id: &str,
    instance_id: u64,
    cancellation: &CancellationToken,
    agent: &AgentConfig,
    messages: Vec<ChatMessage>,
    conversation_id: &str,
    allow_document_tools: bool,
    delegation: Option<&DelegationCapability<'_>>,
) -> AppResult<(String, Vec<ProviderMessage>)> {
    let messages = portable_chat_context(messages);
    validate_agent(agent)?;
    validate_messages(&messages)?;
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    // Unique per invocation: a peer can be delegated to more than once, and the
    // UI merges stream frames by operation id, so streams must not be shared
    // across separate invocations of the same agent.
    let invocation_token = Uuid::new_v4().simple().to_string()[..8].to_owned();
    // Agents already at the depth limit execute as leaves: the delegation tool
    // is neither advertised nor accepted for them.
    let delegation_protocol = match delegation {
        Some(capability) if capability.chain.len() < MAX_DELEGATION_DEPTH => Some(
            delegation_protocol_text(capability.peers, &agent.id, capability.chain.len()),
        ),
        _ => None,
    };
    let mut provider_messages = build_provider_messages(
        runtime,
        files,
        window_label,
        agent,
        messages,
        conversation_id,
        delegation_protocol.as_deref(),
        cancellation,
    )
    .await?;
    if !allow_document_tools {
        // Keep `[DOCUMENT_PROTOCOL, agent.system_prompt]` byte-identical at the
        // front of the prompt so synthesis passes reuse the warm prefix cache.
        let insert_index = provider_messages
            .iter()
            .take_while(|message| message.role == "system")
            .count();
        provider_messages.insert(
            insert_index,
            ProviderMessage::new(
                "system",
                "This is a synthesis pass. Return prose only and do not emit any tool block.",
            ),
        );
    }
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }

    runtime.emit_event_for_window(
        window_label,
        instance_id,
        &AgentCollaborationEvent::new(run_id, "agent-start").for_agent(agent),
    )?;
    Ok((invocation_token, provider_messages))
}

pub async fn run_agent_chat(
    context: AgentExecutionContext<'_>,
    input: AgentChatInput<'_>,
) -> AppResult<AgentTaskResult> {
    let AgentExecutionContext {
        runtime,
        provider_store,
        files,
        window,
        run_id,
        instance_id,
        cancellation,
    } = context;
    let AgentChatInput {
        agent,
        messages,
        conversation_id,
        allow_document_tools,
        delegation,
    } = input;
    let (invocation_token, mut provider_messages) = prepare_agent_turn(
        runtime,
        files,
        window.label(),
        run_id,
        instance_id,
        cancellation,
        agent,
        messages,
        &conversation_id,
        allow_document_tools,
        delegation.as_ref(),
    )
    .await?;
    let invocation_token = invocation_token.as_str();

    let mut executed_tools = Vec::new();
    let mut run_read_cache = RunReadCache::default();
    let mut total_usage = AgentCacheUsage::default();
    let mut response_text = String::new();
    for round in 0..=MAX_TOOL_ROUNDS {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let stream_operation_id = format!("stream:{}:{invocation_token}:{round}", agent.id);
        let emitter = runtime.prepare_stream_emitter(
            window.label(),
            run_id,
            instance_id,
            agent,
            stream_operation_id,
        )?;
        let emit_delta = |delta: &str| emitter.emit_delta(delta);
        let response = provider::complete_streaming(
            provider_store,
            agent,
            &provider_messages,
            &conversation_id,
            cancellation,
            Some(&emit_delta),
        )
        .await?;
        total_usage.add_assign(&response.usage);
        let round_reasoning = response.reasoning_content;
        response_text = response.text;

        let mut message_event =
            AgentCollaborationEvent::new(run_id, "agent-message").for_agent(agent);
        // wps_06 E1: tie the message to this invocation+round, like the stream
        // frames, so two concurrent delegations to the same peer cannot have
        // their messages collapse onto one event in the UI.
        message_event.operation_id =
            Some(format!("message:{}:{invocation_token}:{round}", agent.id));
        message_event.content = Some(response_text.clone());
        message_event.cache_usage = Some(response.usage);
        runtime.emit_event(window, instance_id, &message_event)?;

        let calls = parse_tool_calls(&response_text)?;
        if calls.is_empty() {
            break;
        }
        if !allow_document_tools {
            let prose = resolve_disabled_tools_response(&response_text)?;
            response_text = prose;
            let mut stripped =
                AgentCollaborationEvent::new(run_id, "agent-message").for_agent(agent);
            stripped.operation_id =
                Some(format!("message:{}:{invocation_token}:stripped", agent.id));
            stripped.content = Some(response_text.clone());
            runtime.emit_event(window, instance_id, &stripped)?;
            break;
        }
        if round == MAX_TOOL_ROUNDS {
            // C2: another error here discarded the answer that was already
            // streamed to the user and marked the whole message failed.
            // Deliver the prose of the final round with a limit notice.
            let prose = strip_tool_blocks(&response_text).trim().to_owned();
            response_text =
                format!("{prose}\n\n(Reached the tool-round limit of {MAX_TOOL_ROUNDS} rounds.)");
            let mut limited =
                AgentCollaborationEvent::new(run_id, "agent-message").for_agent(agent);
            limited.operation_id = Some(format!("message:{}:{invocation_token}:limit", agent.id));
            limited.content = Some(response_text.clone());
            runtime.emit_event(window, instance_id, &limited)?;
            let result = AgentTaskResult::from_agent(
                agent,
                invocation_token.to_owned(),
                response_text.clone(),
                executed_tools,
                total_usage.clone(),
            );
            let mut complete =
                AgentCollaborationEvent::new(run_id, "agent-complete").for_agent(agent);
            complete.operation_id = Some(format!("complete:{}:{invocation_token}", agent.id));
            complete.content = Some(response_text);
            complete.cache_usage = Some(total_usage);
            runtime
                .emit_terminal_event(window, instance_id, &complete)
                .await?;
            return Ok(result);
        }
        if calls.len() > MAX_TOOLS_PER_ROUND
            || executed_tools.len().saturating_add(calls.len()) > MAX_EXECUTED_TOOLS
        {
            return Err(AppError::new(
                codes::TOOL_CALL_LIMIT,
                "Agent emitted too many document tool calls",
            ));
        }

        let mut executor = LiveToolRoundExecutor {
            runtime,
            provider_store,
            files,
            window,
            run_id,
            instance_id,
            cancellation,
            agent,
            delegation: delegation.as_ref(),
            round,
            run_read_cache: &mut run_read_cache,
        };
        let round_outcome = execute_tool_round(
            window.label(),
            run_id,
            agent,
            cancellation,
            calls,
            &mut executor,
        )
        .await?;
        executed_tools.extend(round_outcome.executed_doc_tools);
        let tool_context = build_tool_context(&round_outcome.tool_entries, MAX_TOOL_CONTEXT_CHARS)?;
        provider_messages.push(ProviderMessage {
            role: "assistant".to_owned(),
            content: response_text.clone(),
            reasoning_content: round_reasoning,
        });
        provider_messages.push(ProviderMessage::new(
            "user",
            format!(
                "The host executed your requested tools. Continue from these authoritative results and do not claim anything beyond them:\n{tool_context}"
            ),
        ));
        enforce_provider_request_budget(&mut provider_messages, MAX_REQUEST_CHARS);
    }

    let result = AgentTaskResult::from_agent(
        agent,
        invocation_token.to_owned(),
        response_text.clone(),
        executed_tools,
        total_usage.clone(),
    );
    let mut complete = AgentCollaborationEvent::new(run_id, "agent-complete").for_agent(agent);
    // wps_06 E1: invocation-level identity for the completion event too.
    complete.operation_id = Some(format!("complete:{}:{invocation_token}", agent.id));
    complete.content = Some(response_text);
    complete.cache_usage = Some(total_usage);
    runtime
        .emit_terminal_event(window, instance_id, &complete)
        .await?;
    Ok(result)
}

struct ToolRoundOutcome {
    tool_entries: Vec<ToolContextEntry>,
    executed_doc_tools: Vec<ExecutedToolCall>,
    #[cfg_attr(not(test), allow(dead_code))]
    ledger: coordinated_edit::ExecutionLedger,
    #[cfg_attr(not(test), allow(dead_code))]
    aborted_index: Option<usize>,
}

trait ToolRoundExecutor {
    async fn execute_tool(
        &mut self,
        call: &ParsedToolCall,
        is_doc_tool: bool,
        is_write_doc_tool: bool,
    ) -> AppResult<Value>;

    fn emit_event(&mut self, event: &AgentCollaborationEvent) -> AppResult<()>;
}

struct LiveToolRoundExecutor<'a> {
    runtime: &'a AgentRuntime,
    provider_store: &'a ProviderStore,
    files: &'a FileServices,
    window: &'a WebviewWindow,
    run_id: &'a str,
    instance_id: u64,
    cancellation: &'a CancellationToken,
    agent: &'a AgentConfig,
    delegation: Option<&'a DelegationCapability<'a>>,
    round: usize,
    run_read_cache: &'a mut RunReadCache,
}

impl ToolRoundExecutor for LiveToolRoundExecutor<'_> {
    async fn execute_tool(
        &mut self,
        call: &ParsedToolCall,
        is_doc_tool: bool,
        is_write_doc_tool: bool,
    ) -> AppResult<Value> {
        if call.tool == "read_document" {
            match self.run_read_cache.lookup(&call.args) {
                ReadCacheLookup::Hit(cached) => Ok(cached),
                ReadCacheLookup::StaleVersion { current_version } => Ok(json!({
                    "success": false,
                    "errorCode": "STALE_VERSION",
                    "error": "STALE_VERSION",
                    "currentVersion": current_version,
                })),
                ReadCacheLookup::Miss => {
                    let outcome = self
                        .runtime
                        .execute_document_tool(
                            self.window,
                            self.run_id,
                            self.instance_id,
                            self.agent,
                            call,
                            self.cancellation,
                        )
                        .await;
                    if let Ok(ref live_result) = outcome {
                        self.run_read_cache.record_read_result(
                            &call.args,
                            live_result,
                            self.round + 1,
                        );
                    }
                    outcome
                }
            }
        } else if is_doc_tool {
            let outcome = self
                .runtime
                .execute_document_tool(
                    self.window,
                    self.run_id,
                    self.instance_id,
                    self.agent,
                    call,
                    self.cancellation,
                )
                .await;
            if is_write_doc_tool {
                self.run_read_cache.invalidate();
            }
            outcome
        } else if is_reference_tool(&call.tool) {
            reference_tools::execute_reference_tool(
                self.runtime,
                self.files,
                self.window,
                call,
                self.cancellation,
            )
            .await
        } else if call.tool == "delegate_task" {
            match self.delegation {
                Some(capability) => {
                    execute_delegation(
                        AgentExecutionContext {
                            runtime: self.runtime,
                            provider_store: self.provider_store,
                            files: self.files,
                            window: self.window,
                            run_id: self.run_id,
                            instance_id: self.instance_id,
                            cancellation: self.cancellation,
                        },
                        self.agent,
                        call,
                        capability,
                    )
                    .await
                }
                None => Ok(json!({
                    "success": false,
                    "error": "delegate_task is not available outside a multi-agent collaboration",
                })),
            }
        } else {
            Ok(json!({
                "success": false,
                "error": format!("Unsupported tool: {}", call.tool)
            }))
        }
    }

    fn emit_event(&mut self, event: &AgentCollaborationEvent) -> AppResult<()> {
        self.runtime
            .emit_event(self.window, self.instance_id, event)
    }
}

fn tool_call_target_path_label(call: &ParsedToolCall, window_label: &str) -> String {
    call.args
        .get("targetPath")
        .or_else(|| call.args.get("path"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("active:{window_label}"))
}

fn record_remaining_writes_skipped(
    ledger: &mut coordinated_edit::ExecutionLedger,
    window_label: &str,
    current_call: Option<&ParsedToolCall>,
    remaining_calls: impl Iterator<Item = ParsedToolCall>,
    error_code: Option<&str>,
    error_message: Option<&str>,
) {
    let mut push_skipped = |call: &ParsedToolCall| {
        if document_tools::is_document_write_tool(&call.tool) {
            let rem_path = tool_call_target_path_label(call, window_label);
            ledger.push_entry(coordinated_edit::FileExecutionEntry {
                path_key: rem_path.clone(),
                path: rem_path,
                role: coordinated_edit::FileRole::WriteTarget,
                status: coordinated_edit::FileExecutionStatus::Skipped,
                base_revision: None,
                new_revision: None,
                rollback_token: None,
                error_code: error_code.map(str::to_owned),
                error_message: error_message.map(str::to_owned),
                post_commit_warnings: Vec::new(),
            });
        }
    };
    if let Some(call) = current_call {
        push_skipped(call);
    }
    for remaining_call in remaining_calls {
        push_skipped(&remaining_call);
    }
    ledger.recompute_partial_success();
}

fn should_abort_round_on_write_result(result: &Value) -> bool {
    if result.get("success").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if result.get("outcomeUnknown").and_then(Value::as_bool) == Some(true)
        || result.get("rejectedByUser").and_then(Value::as_bool) == Some(true)
        || result.get("stale").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    if matches!(
        result.get("errorCode").and_then(Value::as_str),
        Some(
            coordinated_edit::ERR_REVISION_CONFLICT
                | "STALE_DOCUMENT_TARGET"
                | coordinated_edit::ERR_READ_ONLY_PRESENTATION
        )
    ) {
        return true;
    }
    matches!(
        result.get("error").and_then(Value::as_str),
        Some("STALE_DOCUMENT_TARGET")
    )
}

async fn execute_tool_round<E: ToolRoundExecutor>(
    window_label: &str,
    run_id: &str,
    agent: &AgentConfig,
    cancellation: &CancellationToken,
    calls: Vec<ParsedToolCall>,
    executor: &mut E,
) -> AppResult<ToolRoundOutcome> {
    let mut tool_entries = Vec::with_capacity(calls.len());
    let mut executed_doc_tools = Vec::new();
    let mut round_ledger = coordinated_edit::ExecutionLedger::new(run_id);
    let mut round_aborted_index: Option<usize> = None;
    let total_calls = calls.len();
    let mut calls_iter = calls.into_iter().enumerate();
    while let Some((call_idx, call)) = calls_iter.next() {
        if cancellation.is_cancelled() {
            record_remaining_writes_skipped(
                &mut round_ledger,
                window_label,
                Some(&call),
                calls_iter.by_ref().map(|(_, remaining)| remaining),
                Some(coordinated_edit::ERR_CANCELLED),
                Some("Operation was cancelled"),
            );
            if round_ledger.has_applied_writes() {
                let mut ledger_event =
                    AgentCollaborationEvent::new(run_id, "document-execution-ledger")
                        .for_agent(agent);
                ledger_event.result = Some(round_ledger.to_value());
                let _ = executor.emit_event(&ledger_event);
            }
            return Err(provider::cancelled_error());
        }
        ensure_json_size(
            &Value::Object(call.args.clone()),
            MAX_TOOL_ARGUMENT_CHARS,
            "Tool arguments",
        )?;
        let is_doc_tool = is_document_tool(&call.tool);
        let is_write_doc_tool = document_tools::is_document_write_tool(&call.tool);
        let target_path_label = tool_call_target_path_label(&call, window_label);

        let tool_outcome = executor
            .execute_tool(&call, is_doc_tool, is_write_doc_tool)
            .await;

        let result = match tool_outcome {
            Ok(val) => {
                if is_doc_tool {
                    record_doc_tool_result_in_ledger(
                        &mut round_ledger,
                        &target_path_label,
                        is_write_doc_tool,
                        &val,
                    );
                }
                if is_write_doc_tool && should_abort_round_on_write_result(&val) {
                    record_remaining_writes_skipped(
                        &mut round_ledger,
                        window_label,
                        None,
                        calls_iter.by_ref().map(|(_, remaining)| remaining),
                        None,
                        Some("Skipped due to earlier target failure in round"),
                    );
                    round_aborted_index = Some(call_idx);
                }
                val
            }
            Err(error) => {
                if error.code == codes::CANCELLED {
                    record_remaining_writes_skipped(
                        &mut round_ledger,
                        window_label,
                        Some(&call),
                        calls_iter.by_ref().map(|(_, remaining)| remaining),
                        Some(coordinated_edit::ERR_CANCELLED),
                        Some("Operation was cancelled"),
                    );
                    if round_ledger.has_applied_writes() {
                        let mut ledger_event =
                            AgentCollaborationEvent::new(run_id, "document-execution-ledger")
                                .for_agent(agent);
                        ledger_event.result = Some(round_ledger.to_value());
                        let _ = executor.emit_event(&ledger_event);
                    }
                    return Err(error);
                }
                if is_doc_tool && is_recoverable_doc_tool_error(&error) {
                    let error_code = map_app_error_to_ledger_code(&error);
                    let entry_idx = round_ledger.push_entry(coordinated_edit::FileExecutionEntry {
                        path_key: target_path_label.clone(),
                        path: target_path_label.clone(),
                        role: if is_write_doc_tool {
                            coordinated_edit::FileRole::WriteTarget
                        } else {
                            coordinated_edit::FileRole::ReadOnlySource
                        },
                        status: coordinated_edit::FileExecutionStatus::Planned,
                        base_revision: None,
                        new_revision: None,
                        rollback_token: None,
                        error_code: None,
                        error_message: None,
                        post_commit_warnings: Vec::new(),
                    });
                    round_ledger.mark_failed(entry_idx, error_code, error.message.clone());
                    // Mark all remaining unexecuted write calls in this round as skipped
                    // so the ledger transparently reports partialSuccess without losing prior state.
                    record_remaining_writes_skipped(
                        &mut round_ledger,
                        window_label,
                        None,
                        calls_iter.by_ref().map(|(_, remaining)| remaining),
                        None,
                        Some("Skipped due to earlier target failure in round"),
                    );
                    round_aborted_index = Some(call_idx);
                    json!({
                        "success": false,
                        "changed": false,
                        "errorCode": error_code,
                        "error": error.message,
                        "partialSuccess": round_ledger.partial_success,
                        "executionLedger": round_ledger.to_value(),
                    })
                } else {
                    return Err(error);
                }
            }
        };
        // Encode >2^53 integers as strings before the result is emitted over
        // IPC, stored, or echoed to the model (wps_03 D10).
        let result = stringify_unsafe_ints(result);
        let mut tool_event = AgentCollaborationEvent::new(run_id, "agent-tool").for_agent(agent);
        tool_event.tool = Some(call.tool.clone());
        // wps_03 D10: sanitize args at the IPC choke point as well, so
        // integers above the JS safe range survive as strings in the UI.
        // The same safe copy rides along in the command result.
        let safe_args = stringify_unsafe_ints(Value::Object(call.args.clone()))
            .as_object()
            .expect("stringify_unsafe_ints preserves object shape")
            .clone();
        tool_event.args = Some(safe_args.clone());
        tool_event.result = Some(result.clone());
        executor.emit_event(&tool_event)?;
        let args_summary = summarize_tool_args(&safe_args, MAX_TOOL_ARGS_SUMMARY_CHARS);
        if is_doc_tool {
            executed_doc_tools.push(ExecutedToolCall {
                tool: call.tool.clone(),
                args: safe_args,
                result: result.clone(),
            });
        }
        tool_entries.push(ToolContextEntry {
            index: call_idx + 1,
            tool: call.tool,
            args_summary,
            result,
        });
        if round_aborted_index.is_some() {
            break;
        }
    }
    if total_calls > 1 && round_ledger.partial_success {
        let mut ledger_event =
            AgentCollaborationEvent::new(run_id, "document-execution-ledger").for_agent(agent);
        ledger_event.result = Some(round_ledger.to_value());
        executor.emit_event(&ledger_event)?;
    }
    Ok(ToolRoundOutcome {
        tool_entries,
        executed_doc_tools,
        ledger: round_ledger,
        aborted_index: round_aborted_index,
    })
}

fn is_recoverable_doc_tool_error(error: &AppError) -> bool {
    matches!(
        error.code.as_str(),
        codes::ACCESS_DENIED
            | codes::PERMISSION_DENIED
            | codes::DOCUMENT_REQUEST_EXPIRED
            | codes::NOT_FOUND
            | codes::UNSUPPORTED
    )
}

fn map_app_error_to_ledger_code(error: &AppError) -> &'static str {
    match error.code.as_str() {
        codes::ACCESS_DENIED | codes::PERMISSION_DENIED => coordinated_edit::ERR_ACCESS_DENIED,
        codes::CANCELLED => coordinated_edit::ERR_CANCELLED,
        codes::UNSUPPORTED => coordinated_edit::ERR_UNSUPPORTED_INACTIVE_FORMAT,
        _ => coordinated_edit::ERR_IO_FAILURE,
    }
}

fn record_doc_tool_result_in_ledger(
    ledger: &mut coordinated_edit::ExecutionLedger,
    target_path: &str,
    is_write_tool: bool,
    result: &Value,
) {
    let role = if is_write_tool {
        coordinated_edit::FileRole::WriteTarget
    } else {
        coordinated_edit::FileRole::ReadOnlySource
    };
    let success = result
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let base_revision = result.get("baseRevision").and_then(|v| {
        v.as_u64()
            .map(|n| n.to_string())
            .or_else(|| v.as_str().map(str::to_owned))
    });
    let new_revision = result.get("revision").and_then(|v| {
        v.as_u64()
            .map(|n| n.to_string())
            .or_else(|| v.as_str().map(str::to_owned))
    });
    let rollback_token = result
        .get("rollbackToken")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let error_code = result
        .get("errorCode")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            if !success {
                result.get("error").and_then(Value::as_str).map(|err| {
                    if err.contains("READ_ONLY_PRESENTATION") {
                        coordinated_edit::ERR_READ_ONLY_PRESENTATION.to_owned()
                    } else if err.to_ascii_lowercase().contains("revision conflict") {
                        coordinated_edit::ERR_REVISION_CONFLICT.to_owned()
                    } else {
                        err.to_owned()
                    }
                })
            } else {
                None
            }
        });
    let error_message = if !success {
        result
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned)
    } else {
        None
    };

    let status = if !is_write_tool {
        if success {
            coordinated_edit::FileExecutionStatus::Planned
        } else {
            coordinated_edit::FileExecutionStatus::Failed
        }
    } else if success {
        coordinated_edit::FileExecutionStatus::Applied
    } else {
        coordinated_edit::FileExecutionStatus::Failed
    };

    ledger.push_entry(coordinated_edit::FileExecutionEntry {
        path_key: target_path.to_owned(),
        path: target_path.to_owned(),
        role,
        status,
        base_revision,
        new_revision,
        rollback_token,
        error_code,
        error_message,
        post_commit_warnings: Vec::new(),
    });
}

struct ToolContextEntry {
    index: usize,
    tool: String,
    args_summary: Option<Value>,
    result: Value,
}

const TOOL_ARGS_SUMMARY_KEYS: &[&str] = &[
    "agentId",
    "mode",
    "sectionHeading",
    "grantId",
    "parentGrantId",
    "relativePath",
    "targetPath",
    "sheet",
    "range",
    "startRow",
    "endRow",
    "startCol",
    "maxCols",
    "maxRows",
    "startBlock",
    "endBlock",
    "startPage",
    "endPage",
    "startSlide",
    "endSlide",
    "blockIndex",
    "tableIndex",
    "page",
    "row",
    "col",
    "ref",
    "position",
    "afterBlock",
    "beforeBlock",
    "operation",
    "search",
    "searchText",
    "filePath",
];

const PRESERVED_RESULT_CONTROL_KEYS: &[&str] = &[
    "success",
    "error",
    "code",
    "errorCode",
    "deduplicated",
    "docVersion",
    "currentVersion",
    "refRound",
    "partialSuccess",
    "rollbackToken",
    "executionLedger",
    "agentId",
    "agentName",
    "providerId",
    "model",
    "revision",
    "source",
    "dirty",
    "dirtyWarning",
    "truncated",
    "cacheHit",
    "blockCount",
    "totalBlocks",
    "totalPages",
    "totalSheets",
    "totalSlides",
    "sheet",
    "activeSheet",
    "returnedRange",
    "totalUsedRange",
    "nextRowRange",
    "nextColRange",
    "docVersion",
];

const MAX_READ_CACHE_SUMMARY_CHARS: usize = 240;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DocVersionKey {
    document_generation: Option<u64>,
    revision: Option<u64>,
    file_len: Option<u64>,
    modified_nanos: Option<String>,
    raw_key: Option<String>,
}

impl DocVersionKey {
    fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::String(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return None;
                }
                Some(Self {
                    document_generation: None,
                    revision: None,
                    file_len: None,
                    modified_nanos: None,
                    raw_key: Some(trimmed.to_owned()),
                })
            }
            Value::Object(map) => {
                let document_generation = map.get("documentGeneration").and_then(Value::as_u64);
                let revision = map.get("revision").and_then(Value::as_u64);
                let file_len = map.get("fileLen").and_then(Value::as_u64);
                let modified_nanos = map.get("modifiedNanos").and_then(|raw| match raw {
                    Value::String(text) => {
                        let trimmed = text.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.to_owned())
                        }
                    }
                    Value::Number(num) => num.as_u64().map(|n| n.to_string()),
                    _ => None,
                });
                if document_generation.is_none()
                    && revision.is_none()
                    && file_len.is_none()
                    && modified_nanos.is_none()
                {
                    return None;
                }
                Some(Self {
                    document_generation,
                    revision,
                    file_len,
                    modified_nanos,
                    raw_key: None,
                })
            }
            _ => None,
        }
    }

    fn from_tool_result(result: &Value) -> Option<(Self, Value)> {
        if let Some(doc_version) = result.get("docVersion") {
            if let Some(key) = Self::from_value(doc_version) {
                return Some((key, doc_version.clone()));
            }
        }
        if let Some(revision) = result.get("revision").and_then(Value::as_u64) {
            let synthetic = json!({ "revision": revision });
            let key = Self {
                document_generation: None,
                revision: Some(revision),
                file_len: None,
                modified_nanos: None,
                raw_key: None,
            };
            return Some((key, synthetic));
        }
        None
    }

    fn matches_expected(&self, expected: &Self) -> bool {
        if expected.raw_key.is_some() || self.raw_key.is_some() {
            return self.raw_key == expected.raw_key;
        }
        if expected.document_generation.is_some()
            && self.document_generation != expected.document_generation
        {
            return false;
        }
        if expected.revision.is_some() && self.revision != expected.revision {
            return false;
        }
        if expected.file_len.is_some() && self.file_len != expected.file_len {
            return false;
        }
        if expected.modified_nanos.is_some() && self.modified_nanos != expected.modified_nanos {
            return false;
        }
        true
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CanonicalReadQuery(String);

fn canonicalize_json_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted: std::collections::BTreeMap<String, Value> =
                std::collections::BTreeMap::new();
            for (k, v) in map {
                if v.is_null() {
                    continue;
                }
                sorted.insert(k.clone(), canonicalize_json_value(v));
            }
            let mut out = Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_json_value).collect()),
        other => other.clone(),
    }
}

impl CanonicalReadQuery {
    fn from_args(args: &Map<String, Value>) -> Self {
        let mut normalized = Map::new();
        let mode = args
            .get("mode")
            .and_then(Value::as_str)
            .filter(|m| !m.trim().is_empty())
            .unwrap_or("slice");
        normalized.insert("mode".to_owned(), Value::String(mode.to_owned()));
        for (key, value) in args {
            if key == "expectedVersion" || key == "mode" || value.is_null() {
                continue;
            }
            normalized.insert(key.clone(), value.clone());
        }
        let canonical = canonicalize_json_value(&Value::Object(normalized));
        Self(serde_json::to_string(&canonical).unwrap_or_default())
    }
}

#[derive(Debug, Clone)]
struct ReadSummaryRef {
    doc_version: Value,
    summary: String,
    ref_round: usize,
}

enum ReadCacheLookup {
    Hit(Value),
    StaleVersion { current_version: Value },
    Miss,
}

fn summarize_read_result(result: &Value) -> String {
    if let Some(content) = result.get("content").and_then(Value::as_str) {
        let first_line = content.lines().next().unwrap_or("").trim();
        let total_chars = content.chars().count();
        let prefix = if first_line.is_empty() {
            format!("Previously read ({total_chars} chars)")
        } else {
            format!("{first_line} ({total_chars} chars)")
        };
        return truncate_chars(&prefix, MAX_READ_CACHE_SUMMARY_CHARS);
    }
    "Previously read document slice (unchanged)".to_owned()
}

#[derive(Default)]
struct RunReadCache {
    current_doc_version: Option<(DocVersionKey, Value)>,
    entries: HashMap<(DocVersionKey, CanonicalReadQuery), ReadSummaryRef>,
}

impl RunReadCache {
    fn lookup(&self, args: &Map<String, Value>) -> ReadCacheLookup {
        let Some((current_key, current_val)) = &self.current_doc_version else {
            return ReadCacheLookup::Miss;
        };
        if let Some(expected_raw) = args.get("expectedVersion").filter(|v| !v.is_null()) {
            let Some(expected_key) = DocVersionKey::from_value(expected_raw) else {
                return ReadCacheLookup::Miss;
            };
            if !current_key.matches_expected(&expected_key) {
                return ReadCacheLookup::StaleVersion {
                    current_version: current_val.clone(),
                };
            }
        }
        let query = CanonicalReadQuery::from_args(args);
        if let Some(entry) = self.entries.get(&(current_key.clone(), query)) {
            return ReadCacheLookup::Hit(json!({
                "success": true,
                "deduplicated": true,
                "docVersion": entry.doc_version,
                "summary": entry.summary,
                "refRound": entry.ref_round,
            }));
        }
        ReadCacheLookup::Miss
    }

    fn record_read_result(
        &mut self,
        args: &Map<String, Value>,
        result: &Value,
        round_one_based: usize,
    ) {
        if result.get("errorCode").and_then(Value::as_str) == Some("STALE_VERSION") {
            self.entries.clear();
            if let Some(current_val) = result.get("currentVersion") {
                if let Some(key) = DocVersionKey::from_value(current_val) {
                    self.current_doc_version = Some((key, current_val.clone()));
                }
            }
            return;
        }
        let succeeded = result
            .get("success")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !succeeded {
            return;
        }
        let Some((version_key, version_val)) = DocVersionKey::from_tool_result(result) else {
            return;
        };
        let version_changed = self
            .current_doc_version
            .as_ref()
            .is_some_and(|(prev_key, _)| prev_key != &version_key);
        if version_changed {
            self.entries.clear();
        }
        self.current_doc_version = Some((version_key.clone(), version_val.clone()));
        let query = CanonicalReadQuery::from_args(args);
        self.entries.insert(
            (version_key, query),
            ReadSummaryRef {
                doc_version: version_val,
                summary: summarize_read_result(result),
                ref_round: round_one_based,
            },
        );
    }

    fn invalidate(&mut self) {
        self.current_doc_version = None;
        self.entries.clear();
    }
}

const PREFERRED_RESULT_PAYLOAD_KEYS: &[&str] = &["content", "text", "blocks", "rows", "response"];

fn json_serialized_chars<T: serde::Serialize>(value: &T) -> AppResult<usize> {
    Ok(serde_json::to_string(value)?.chars().count())
}

fn truncate_string_for_json_budget(value: &str, max_json_chars: usize) -> String {
    if max_json_chars < 2 {
        return String::new();
    }
    if serde_json::to_string(value)
        .map(|serialized| serialized.chars().count() <= max_json_chars)
        .unwrap_or(false)
    {
        return value.to_owned();
    }
    let boundaries: Vec<usize> = value
        .char_indices()
        .map(|(byte_idx, _)| byte_idx)
        .chain(std::iter::once(value.len()))
        .collect();
    let mut lo = 0usize;
    let mut hi = boundaries.len().saturating_sub(1);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let candidate = &value[..boundaries[mid]];
        let serialized_chars = serde_json::to_string(candidate)
            .map(|serialized| serialized.chars().count())
            .unwrap_or(usize::MAX);
        if serialized_chars <= max_json_chars {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    value[..boundaries[lo]].to_owned()
}

fn summarize_tool_args(args: &Map<String, Value>, max_chars: usize) -> Option<Value> {
    if args.is_empty() || max_chars < 2 {
        return None;
    }
    let per_field_string_cap = (max_chars / 2).clamp(16, 96);
    let mut summary = Map::new();
    for &key in TOOL_ARGS_SUMMARY_KEYS {
        let Some(value) = args.get(key) else {
            continue;
        };
        let compact = match value {
            Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
            Value::String(text) => {
                Value::String(truncate_string_for_json_budget(text, per_field_string_cap))
            }
            _ => continue,
        };
        summary.insert(key.to_owned(), compact);
    }
    if summary.is_empty() {
        return None;
    }
    let serialized = serde_json::to_string(&summary).ok()?;
    if serialized.chars().count() <= max_chars {
        return Some(Value::Object(summary));
    }
    Some(Value::String(truncate_string_for_json_budget(
        &serialized,
        max_chars,
    )))
}

fn build_tool_context_entry_object(
    entry: &ToolContextEntry,
    include_args_summary: bool,
    result: Value,
) -> Value {
    let mut obj = Map::new();
    obj.insert("callIndex".to_owned(), json!(entry.index));
    obj.insert("tool".to_owned(), Value::String(entry.tool.clone()));
    if include_args_summary {
        if let Some(summary) = &entry.args_summary {
            obj.insert("argsSummary".to_owned(), summary.clone());
        }
    }
    obj.insert("result".to_owned(), result);
    Value::Object(obj)
}

fn entry_shell_chars(entry: &ToolContextEntry, include_args_summary: bool) -> AppResult<usize> {
    let shell = build_tool_context_entry_object(entry, include_args_summary, Value::Null);
    // Subtract 4 chars for `"null"` placeholder in `"result":null`.
    Ok(json_serialized_chars(&shell)?.saturating_sub(4))
}

fn build_tool_context(entries: &[ToolContextEntry], max_chars: usize) -> AppResult<String> {
    if entries.is_empty() {
        return Ok("[]".to_owned());
    }

    let array_overhead = 2usize.saturating_add(entries.len().saturating_sub(1));
    let mut include_args_summary = true;
    let shell_chars: Vec<usize> = entries
        .iter()
        .map(|entry| entry_shell_chars(entry, true))
        .collect::<AppResult<Vec<_>>>()?;
    let mut total_overhead = array_overhead.saturating_add(shell_chars.iter().sum::<usize>());
    let mut available = max_chars.saturating_sub(total_overhead);

    let min_result_total = entries.len().saturating_mul(MIN_TOOL_RESULT_BUDGET_CHARS);
    if available < min_result_total {
        let stripped_shells: Vec<usize> = entries
            .iter()
            .map(|entry| entry_shell_chars(entry, false))
            .collect::<AppResult<Vec<_>>>()?;
        let stripped_overhead =
            array_overhead.saturating_add(stripped_shells.iter().sum::<usize>());
        let stripped_available = max_chars.saturating_sub(stripped_overhead);
        if stripped_available > available {
            include_args_summary = false;
            total_overhead = stripped_overhead;
            available = stripped_available;
        }
    }

    let orig_result_chars: Vec<usize> = entries
        .iter()
        .map(|entry| json_serialized_chars(&entry.result))
        .collect::<AppResult<Vec<_>>>()?;
    let total_orig_chars: usize = orig_result_chars.iter().sum();

    if total_overhead.saturating_add(total_orig_chars) <= max_chars {
        let items: Vec<Value> = entries
            .iter()
            .map(|entry| {
                build_tool_context_entry_object(entry, include_args_summary, entry.result.clone())
            })
            .collect();
        return Ok(serde_json::to_string(&items)?);
    }

    // Max-Min Fair Share: satisfy smaller tool results in full first and roll
    // their unused quota into larger results.
    let mut order: Vec<usize> = (0..entries.len()).collect();
    order.sort_by_key(|&idx| orig_result_chars[idx]);
    let mut quotas = vec![0usize; entries.len()];
    let mut remaining = available;
    let mut remaining_count = entries.len();
    for idx in order {
        let fair_share = remaining / remaining_count;
        if orig_result_chars[idx] <= fair_share {
            quotas[idx] = orig_result_chars[idx];
            remaining = remaining.saturating_sub(orig_result_chars[idx]);
        } else {
            quotas[idx] = fair_share;
            remaining = remaining.saturating_sub(fair_share);
        }
        remaining_count -= 1;
    }

    let mut items = Vec::with_capacity(entries.len());
    for (idx, entry) in entries.iter().enumerate() {
        let bounded_result = if orig_result_chars[idx] <= quotas[idx] {
            entry.result.clone()
        } else {
            truncate_tool_result_value(&entry.result, quotas[idx])?
        };
        items.push(build_tool_context_entry_object(
            entry,
            include_args_summary,
            bounded_result,
        ));
    }

    let serialized = serde_json::to_string(&items)?;
    if serialized.chars().count() <= max_chars {
        return Ok(serialized);
    }
    // Hard post-serialization budget guard: pop trailing degraded entries
    // until the serialized JSON array fits within `max_chars`.
    while !items.is_empty() {
        items.pop();
        let candidate = serde_json::to_string(&items)?;
        if candidate.chars().count() <= max_chars {
            return Ok(candidate);
        }
    }
    Ok("[]".to_owned())
}

fn truncate_array_for_json_budget(arr: &[Value], max_json_chars: usize) -> AppResult<Vec<Value>> {
    if max_json_chars < 2 || arr.is_empty() {
        return Ok(Vec::new());
    }
    let mut lo = 0usize;
    let mut hi = arr.len();
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let serialized_chars = json_serialized_chars(&&arr[..mid])?;
        if serialized_chars <= max_json_chars {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    Ok(arr[..lo].to_vec())
}

fn build_degraded_tool_result_summary(
    value: &Value,
    original_serialized: &str,
    original_chars: usize,
    max_chars: usize,
) -> AppResult<Value> {
    let mut summary = Map::new();
    let success_val = match value.get("success") {
        Some(Value::Bool(flag)) => Value::Bool(*flag),
        _ => Value::Null,
    };
    summary.insert("success".to_owned(), success_val);
    if let Some(error_val) = value.get("error") {
        if !error_val.is_null() {
            summary.insert("error".to_owned(), error_val.clone());
        }
    }
    summary.insert("truncated".to_owned(), Value::Bool(true));
    summary.insert("originalChars".to_owned(), json!(original_chars));

    // If `error` itself is huge (whether string, object, or array), trim it
    // into a bounded string preview so metadata + preview fit within `max_chars`.
    if json_serialized_chars(&summary)? > max_chars {
        if let Some(err_val) = summary.get("error").cloned() {
            let err_text = match err_val {
                Value::String(text) => text,
                other => serde_json::to_string(&other).unwrap_or_default(),
            };
            summary.insert("error".to_owned(), Value::String(String::new()));
            let base = json_serialized_chars(&summary)?;
            let err_budget = max_chars.saturating_sub(base).saturating_add(2);
            summary.insert(
                "error".to_owned(),
                Value::String(truncate_string_for_json_budget(&err_text, err_budget)),
            );
        }
    }

    summary.insert("preview".to_owned(), Value::String(String::new()));
    let base_chars = json_serialized_chars(&summary)?;
    if base_chars <= max_chars {
        let preview_budget = (max_chars - base_chars).saturating_add(2);
        let preview = truncate_string_for_json_budget(original_serialized, preview_budget);
        summary.insert("preview".to_owned(), Value::String(preview));
    } else {
        summary.remove("preview");
    }

    Ok(Value::Object(summary))
}

fn truncate_tool_result_value(value: &Value, max_chars: usize) -> AppResult<Value> {
    let original_serialized = serde_json::to_string(value)?;
    let original_chars = original_serialized.chars().count();
    if original_chars <= max_chars {
        return Ok(value.clone());
    }

    if let Value::Object(map) = value {
        let mut obj = map.clone();
        obj.insert("truncated".to_owned(), Value::Bool(true));
        obj.insert("originalChars".to_owned(), json!(original_chars));

        let mut candidates: Vec<(String, usize, bool)> = Vec::new();
        for (key, val) in &obj {
            if key == "truncated"
                || key == "originalChars"
                || PRESERVED_RESULT_CONTROL_KEYS.contains(&key.as_str())
            {
                continue;
            }
            let size = json_serialized_chars(val)?;
            let is_preferred = PREFERRED_RESULT_PAYLOAD_KEYS.contains(&key.as_str());
            candidates.push((key.clone(), size, is_preferred));
        }
        candidates.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| right.2.cmp(&left.2)));

        for (key, _, _) in candidates {
            let current_chars = json_serialized_chars(&obj)?;
            if current_chars <= max_chars {
                break;
            }
            let excess = current_chars - max_chars;
            let Some(current_val) = obj.get(&key) else {
                continue;
            };
            let field_chars = json_serialized_chars(current_val)?;
            let target_field_chars = field_chars.saturating_sub(excess);
            match obj.get_mut(&key) {
                Some(Value::String(text)) => {
                    *text = truncate_string_for_json_budget(text, target_field_chars);
                }
                Some(Value::Array(items)) => {
                    *items = truncate_array_for_json_budget(items, target_field_chars)?;
                }
                _ => {
                    // Unknown nested objects fall through to the controlled
                    // degraded summary if trimming payload strings/arrays is
                    // not enough to meet the quota.
                }
            }
        }

        if json_serialized_chars(&obj)? <= max_chars {
            return Ok(Value::Object(obj));
        }
    }

    build_degraded_tool_result_summary(value, &original_serialized, original_chars, max_chars)
}

fn resolve_disabled_tools_response(response_text: &str) -> AppResult<String> {
    let prose = strip_tool_blocks(response_text).trim().to_owned();
    if prose.is_empty() {
        return Err(AppError::new(
            codes::TOOLS_DISABLED,
            "Document tools are disabled during final synthesis",
        ));
    }
    Ok(prose)
}

fn provider_message_chars(message: &ProviderMessage) -> usize {
    message.content.chars().count().saturating_add(
        message
            .reasoning_content
            .as_deref()
            .map_or(0, |reasoning| reasoning.chars().count()),
    )
}

const REQUEST_BUDGET_LOW_WATERMARK_NUM: usize = 65;
const REQUEST_BUDGET_LOW_WATERMARK_DEN: usize = 100;

fn enforce_provider_request_budget(messages: &mut Vec<ProviderMessage>, max_chars: usize) {
    let mut total_chars: usize = messages.iter().map(provider_message_chars).sum();
    if total_chars <= max_chars {
        return;
    }

    let low_watermark_chars = (max_chars.saturating_mul(REQUEST_BUDGET_LOW_WATERMARK_NUM)
        / REQUEST_BUDGET_LOW_WATERMARK_DEN)
        .max(1)
        .min(max_chars);

    // 1. Preserve the opening user request and all system prompts while
    // dropping the oldest intermediate tool rounds before the latest pair
    // down to the 65% low watermark so subsequent appended tool rounds keep
    // a byte-identical prefix for LLM prompt caching.
    while total_chars > low_watermark_chars {
        let protected_start = messages.len().saturating_sub(2);
        let first_user_idx = messages[..protected_start]
            .iter()
            .position(|message| message.role == "user");
        let search_from = first_user_idx.map_or(0, |idx| idx + 1);
        let Some(relative_drop) = messages
            .get(search_from..protected_start)
            .and_then(|slice| slice.iter().position(|message| message.role != "system"))
        else {
            break;
        };
        let drop_index = search_from + relative_drop;
        let removed = messages.remove(drop_index);
        total_chars = total_chars.saturating_sub(provider_message_chars(&removed));
        // If we dropped an intermediate assistant turn and its paired tool-result
        // user turn is also before the protected tail, drop it together when still
        // above the low watermark to keep alternating rounds compact.
        if total_chars > low_watermark_chars && removed.role == "assistant" {
            let protected_start = messages.len().saturating_sub(2);
            if drop_index < protected_start && messages[drop_index].role == "user" {
                let paired = messages.remove(drop_index);
                total_chars = total_chars.saturating_sub(provider_message_chars(&paired));
            }
        }
    }

    // Never leave an assistant turn as the first non-system message (Anthropic
    // and Gemini reject conversations that do not start with a user turn).
    while let Some(first_non_system) = messages.iter().position(|message| message.role != "system")
    {
        if messages[first_non_system].role != "assistant" {
            break;
        }
        let has_later_user = messages[first_non_system + 1..]
            .iter()
            .any(|message| message.role == "user");
        if !has_later_user {
            break;
        }
        let removed = messages.remove(first_non_system);
        total_chars = total_chars.saturating_sub(provider_message_chars(&removed));
    }

    if total_chars <= max_chars {
        return;
    }

    // 2. If still over budget after pruning intermediate rounds, trim the
    // latest assistant turn (reasoning first, then content), then any earlier
    // opening user prompt, and finally the latest user tool-result turn.
    let protected_start = messages.len().saturating_sub(2);
    for message in messages.iter_mut().skip(protected_start) {
        if total_chars <= max_chars {
            break;
        }
        if message.role != "assistant" {
            continue;
        }
        trim_message_to_budget(message, &mut total_chars, max_chars);
    }

    if total_chars > max_chars {
        for message in messages.iter_mut().take(protected_start) {
            if total_chars <= max_chars {
                break;
            }
            if message.role == "system" {
                continue;
            }
            trim_message_to_budget(message, &mut total_chars, max_chars);
        }
    }

    if total_chars > max_chars {
        for message in messages.iter_mut().skip(protected_start) {
            if total_chars <= max_chars {
                break;
            }
            if message.role == "system" {
                continue;
            }
            trim_message_to_budget(message, &mut total_chars, max_chars);
        }
    }

    // Drop any non-system message that was trimmed to empty/whitespace, while
    // keeping a non-empty fallback for the last remaining user turn so the
    // conversation never becomes empty (e.g. if system prompts alone exceed
    // max_chars). Then re-enforce the no-leading-assistant invariant.
    let mut remaining_users = messages
        .iter()
        .filter(|message| message.role == "user")
        .count();
    let mut idx = 0usize;
    while idx < messages.len() {
        let is_empty_non_system = messages[idx].role != "system"
            && messages[idx].content.trim().is_empty()
            && messages[idx].reasoning_content.is_none();
        if !is_empty_non_system {
            idx += 1;
            continue;
        }
        if messages[idx].role == "user" && remaining_users <= 1 {
            messages[idx].content = "[truncated]".to_owned();
            idx += 1;
            continue;
        }
        if messages[idx].role == "user" {
            remaining_users = remaining_users.saturating_sub(1);
        }
        messages.remove(idx);
    }
    while let Some(first_non_system) = messages.iter().position(|message| message.role != "system")
    {
        if messages[first_non_system].role != "assistant" {
            break;
        }
        let has_later_user = messages[first_non_system + 1..]
            .iter()
            .any(|message| message.role == "user");
        if !has_later_user {
            break;
        }
        messages.remove(first_non_system);
    }
}

fn trim_message_to_budget(
    message: &mut ProviderMessage,
    total_chars: &mut usize,
    max_chars: usize,
) {
    if let Some(reasoning) = message.reasoning_content.as_deref() {
        let len = reasoning.chars().count();
        let excess = total_chars.saturating_sub(max_chars);
        let keep = len.saturating_sub(excess);
        if keep == 0 {
            message.reasoning_content = None;
        } else {
            message.reasoning_content = Some(truncate_chars(reasoning, keep));
        }
        *total_chars = total_chars.saturating_sub(len - keep);
    }
    if *total_chars > max_chars {
        let len = message.content.chars().count();
        let excess = total_chars.saturating_sub(max_chars);
        let keep = len.saturating_sub(excess);
        message.content = truncate_chars(&message.content, keep);
        *total_chars = total_chars.saturating_sub(len - keep);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_tools_response_strips_stray_tool_blocks_when_prose_exists() {
        let response = "Final synthesized answer.\n\n```tool\n{\"tool\":\"read_document\",\"args\":{}}\n```\n\nClosing note.";
        let prose = resolve_disabled_tools_response(response).expect("prose should be preserved");
        assert_eq!(prose, "Final synthesized answer.\n\n\nClosing note.");
        assert!(!prose.contains("```tool"));
        assert!(!prose.contains("read_document"));
    }

    #[test]
    fn disabled_tools_response_errors_when_only_tool_block_present() {
        let response = "  \n```tool\n{\"tool\":\"read_document\",\"args\":{}}\n```\n  ";
        let error = resolve_disabled_tools_response(response)
            .expect_err("tool-only response should return TOOLS_DISABLED");
        assert_eq!(error.code, codes::TOOLS_DISABLED);
    }

    #[test]
    fn provider_request_budget_caps_multi_round_growth_and_preserves_opening_user_and_latest_tool()
    {
        let mut messages = vec![
            ProviderMessage::new("system", DOCUMENT_PROTOCOL),
            ProviderMessage::new("system", "You are a helpful document specialist."),
            ProviderMessage::new("user", "Review and update the quarterly report."),
        ];
        let large_assistant = "a".repeat(80 * 1024);
        let large_tool_result = "t".repeat(60 * 1024);
        for round in 0..MAX_TOOL_ROUNDS {
            messages.push(ProviderMessage {
                role: "assistant".to_owned(),
                content: format!("round-{round}:{large_assistant}"),
                reasoning_content: Some("r".repeat(16 * 1024)),
            });
            messages.push(ProviderMessage::new(
                "user",
                format!("tool-round-{round}:{large_tool_result}"),
            ));
        }
        let expected_latest_tool = messages.last().unwrap().content.clone();
        let before_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert!(
            before_chars > MAX_REQUEST_CHARS,
            "test fixture should exceed MAX_REQUEST_CHARS before budget enforcement"
        );

        enforce_provider_request_budget(&mut messages, MAX_REQUEST_CHARS);

        let after_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert!(
            after_chars <= MAX_REQUEST_CHARS,
            "total chars {after_chars} exceeded MAX_REQUEST_CHARS ({MAX_REQUEST_CHARS})"
        );
        assert_eq!(messages[0].role, "system");
        assert_eq!(messages[0].content, DOCUMENT_PROTOCOL);
        assert_eq!(messages[1].role, "system");
        assert_eq!(
            messages[1].content,
            "You are a helpful document specialist."
        );
        // Opening user prompt must be preserved and first non-system turn must
        // stay `user` so Anthropic/Gemini never reject with a role-order 400.
        let first_non_system = messages
            .iter()
            .find(|message| message.role != "system")
            .expect("must retain at least one non-system message");
        assert_eq!(first_non_system.role, "user");
        assert_eq!(
            first_non_system.content,
            "Review and update the quarterly report."
        );
        assert_eq!(messages.last().unwrap().content, expected_latest_tool);
    }

    #[test]
    fn provider_request_budget_never_leaves_leading_assistant_message() {
        // Large opening user message followed by intermediate rounds and latest pair.
        let mut messages = vec![
            ProviderMessage::new("system", "sys-prompt"),
            ProviderMessage::new("user", "u".repeat(300)),
            ProviderMessage::new("assistant", "a".repeat(200)),
            ProviderMessage::new("user", "t0".repeat(50)),
            ProviderMessage {
                role: "assistant".to_owned(),
                content: "b".repeat(200),
                reasoning_content: Some("r".repeat(100)),
            },
            ProviderMessage::new("user", "t".repeat(150)),
        ];

        enforce_provider_request_budget(&mut messages, 200);

        let after_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert!(after_chars <= 200);
        assert_eq!(messages[0].role, "system");
        assert_eq!(messages[0].content, "sys-prompt");
        let first_non_system = messages
            .iter()
            .find(|message| message.role != "system")
            .expect("must retain at least one non-system message");
        assert_eq!(
            first_non_system.role, "user",
            "first non-system message must be user for Anthropic/Gemini compatibility"
        );
        assert_eq!(messages.last().unwrap().content, "t".repeat(150));
    }

    #[test]
    fn provider_request_budget_truncates_latest_pair_when_still_over_limit() {
        let mut messages = vec![
            ProviderMessage::new("system", "sys-prompt"),
            ProviderMessage::new("user", "old-user-message"),
            ProviderMessage {
                role: "assistant".to_owned(),
                content: "a".repeat(200),
                reasoning_content: Some("r".repeat(100)),
            },
            ProviderMessage::new("user", "t".repeat(150)),
        ];

        enforce_provider_request_budget(&mut messages, 200);

        let after_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert!(after_chars <= 200);
        assert_eq!(messages[0].role, "system");
        assert_eq!(messages[0].content, "sys-prompt");
        let first_non_system = messages
            .iter()
            .find(|message| message.role != "system")
            .expect("must retain at least one non-system message");
        assert_eq!(first_non_system.role, "user");
        assert_eq!(first_non_system.content, "old-user-message");
        assert_eq!(messages.last().unwrap().content, "t".repeat(150));
    }

    #[test]
    fn provider_request_budget_leaves_messages_under_limit_untouched() {
        let original = vec![
            ProviderMessage::new("system", "sys-prompt"),
            ProviderMessage::new("user", "opening request"),
            ProviderMessage::new("assistant", "tool call 1"),
            ProviderMessage::new("user", "tool result 1"),
            ProviderMessage::new("assistant", "tool call 2"),
            ProviderMessage::new("user", "tool result 2"),
        ];
        let mut messages = original.clone();
        let total_chars: usize = messages.iter().map(provider_message_chars).sum();

        enforce_provider_request_budget(&mut messages, total_chars);

        assert_eq!(messages.len(), original.len());
        for (actual, expected) in messages.iter().zip(original.iter()) {
            assert_eq!(actual.role, expected.role);
            assert_eq!(actual.content, expected.content);
            assert_eq!(actual.reasoning_content, expected.reasoning_content);
        }
    }

    #[test]
    fn provider_request_budget_hysteresis_pins_prefix_across_subsequent_rounds() {
        let max_chars = 1_000usize;
        let low_watermark =
            max_chars * REQUEST_BUDGET_LOW_WATERMARK_NUM / REQUEST_BUDGET_LOW_WATERMARK_DEN;
        let mut messages = vec![
            ProviderMessage::new("system", "sys-prompt"),
            ProviderMessage::new("user", "opening request"),
        ];

        // Append tool rounds of 100 chars each (50 assistant + 50 user) until
        // crossing max_chars to trigger the first hysteresis compaction.
        let mut round = 0usize;
        loop {
            messages.push(ProviderMessage::new(
                "assistant",
                format!("a{round:02}:{}", "x".repeat(46)),
            ));
            messages.push(ProviderMessage::new(
                "user",
                format!("u{round:02}:{}", "y".repeat(46)),
            ));
            round += 1;
            let current_chars: usize = messages.iter().map(provider_message_chars).sum();
            enforce_provider_request_budget(&mut messages, max_chars);
            if current_chars > max_chars {
                break;
            }
        }

        let after_first_prune: usize = messages.iter().map(provider_message_chars).sum();
        assert!(
            after_first_prune <= low_watermark,
            "first prune should trim to <= {low_watermark}, got {after_first_prune}"
        );
        let pinned_prefix = messages.clone();

        // Subsequent appended tool rounds must keep the pruned prefix
        // byte-identical until total_chars exceeds max_chars again.
        let mut stable_rounds = 0usize;
        for _ in 0..3 {
            messages.push(ProviderMessage::new(
                "assistant",
                format!("a{round:02}:{}", "x".repeat(46)),
            ));
            messages.push(ProviderMessage::new(
                "user",
                format!("u{round:02}:{}", "y".repeat(46)),
            ));
            round += 1;
            let pre_chars: usize = messages.iter().map(provider_message_chars).sum();
            assert!(
                pre_chars <= max_chars,
                "expected subsequent round to stay within max_chars headroom"
            );
            enforce_provider_request_budget(&mut messages, max_chars);
            for (actual, expected) in messages.iter().zip(pinned_prefix.iter()) {
                assert_eq!(actual.role, expected.role);
                assert_eq!(actual.content, expected.content);
                assert_eq!(actual.reasoning_content, expected.reasoning_content);
            }
            stable_rounds += 1;
        }
        assert_eq!(stable_rounds, 3);
    }

    #[test]
    fn provider_request_budget_preserves_protected_messages_above_low_watermark() {
        let max_chars = 1_000usize;
        let low_watermark =
            max_chars * REQUEST_BUDGET_LOW_WATERMARK_NUM / REQUEST_BUDGET_LOW_WATERMARK_DEN;
        // System prompts + opening user + protected 2-message tail = 800 chars,
        // which is above the 650-char low watermark but below max_chars (1000).
        let sys_1 = "S".repeat(150);
        let sys_2 = "P".repeat(150);
        let opening_user = "U".repeat(200);
        let latest_assistant = "A".repeat(150);
        let latest_user = "T".repeat(150);
        let mut messages = vec![
            ProviderMessage::new("system", sys_1.clone()),
            ProviderMessage::new("system", sys_2.clone()),
            ProviderMessage::new("user", opening_user.clone()),
            // Intermediate tool round pushes total to 1100 > max_chars.
            ProviderMessage::new("assistant", "i".repeat(150)),
            ProviderMessage::new("user", "r".repeat(150)),
            ProviderMessage::new("assistant", latest_assistant.clone()),
            ProviderMessage::new("user", latest_user.clone()),
        ];

        enforce_provider_request_budget(&mut messages, max_chars);

        let after_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert!(after_chars > low_watermark);
        assert!(after_chars <= max_chars);
        assert_eq!(messages.len(), 5);
        assert_eq!(messages[0].role, "system");
        assert_eq!(messages[0].content, sys_1);
        assert_eq!(messages[1].role, "system");
        assert_eq!(messages[1].content, sys_2);
        assert_eq!(messages[2].role, "user");
        assert_eq!(messages[2].content, opening_user);
        assert_eq!(messages[3].role, "assistant");
        assert_eq!(messages[3].content, latest_assistant);
        assert_eq!(messages[4].role, "user");
        assert_eq!(messages[4].content, latest_user);
    }

    #[test]
    fn provider_request_budget_prunes_empty_protected_assistant_at_555k_chars() {
        // Reproduce a 555,000-character over-budget multi-round payload where
        // trimming the protected assistant turn (25,000 chars < 30,712 excess)
        // reduces its content to empty and reasoning_content to None.
        let mut messages = vec![
            ProviderMessage::new("system", "S".repeat(130_000)),
            ProviderMessage::new("user", "U".repeat(200_000)),
            ProviderMessage {
                role: "assistant".to_owned(),
                content: "A".repeat(20_000),
                reasoning_content: Some("R".repeat(5_000)),
            },
            ProviderMessage::new("user", "T".repeat(200_000)),
        ];
        let before_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert_eq!(before_chars, 555_000);
        assert!(before_chars > MAX_REQUEST_CHARS);

        enforce_provider_request_budget(&mut messages, MAX_REQUEST_CHARS);

        let after_chars: usize = messages.iter().map(provider_message_chars).sum();
        assert!(
            after_chars <= MAX_REQUEST_CHARS,
            "total chars {after_chars} exceeded MAX_REQUEST_CHARS ({MAX_REQUEST_CHARS})"
        );
        assert!(
            !messages
                .iter()
                .any(|message| message.role != "system" && message.content.trim().is_empty()),
            "budget trimming must never leave an empty non-system message"
        );
        assert!(
            !messages.iter().any(|message| message.role == "assistant"),
            "protected assistant trimmed to empty should be pruned"
        );
        let first_non_system = messages
            .iter()
            .find(|message| message.role != "system")
            .expect("must retain at least one non-system message");
        assert_eq!(first_non_system.role, "user");
    }

    #[test]
    fn provider_request_budget_keeps_non_empty_user_fallback_when_system_exceeds_budget() {
        let mut messages = vec![
            ProviderMessage::new("system", "S".repeat(300)),
            ProviderMessage::new("user", "opening request"),
            ProviderMessage {
                role: "assistant".to_owned(),
                content: "assistant tool call".to_owned(),
                reasoning_content: Some("thinking".to_owned()),
            },
            ProviderMessage::new("user", "latest tool result"),
        ];

        enforce_provider_request_budget(&mut messages, 200);

        let non_system: Vec<&ProviderMessage> = messages
            .iter()
            .filter(|message| message.role != "system")
            .collect();
        assert_eq!(non_system.len(), 1);
        assert_eq!(non_system[0].role, "user");
        assert!(
            !non_system[0].content.trim().is_empty(),
            "last remaining user turn must keep a non-empty fallback"
        );
    }

    #[test]
    fn tool_context_large_insert_text_omits_full_args_and_preserves_success() {
        let mut args = Map::new();
        args.insert("text".to_owned(), Value::String("a".repeat(65_518)));
        args.insert("position".to_owned(), Value::String("end".to_owned()));

        let entries = vec![ToolContextEntry {
            index: 1,
            tool: "insert_text".to_owned(),
            args_summary: summarize_tool_args(&args, MAX_TOOL_ARGS_SUMMARY_CHARS),
            result: json!({ "success": true }),
        }];

        let context = build_tool_context(&entries, MAX_TOOL_CONTEXT_CHARS)
            .expect("build_tool_context should succeed");
        assert!(
            context.chars().count() < 512,
            "expected compact tool context without echoed 64 KiB args, got {} chars",
            context.chars().count()
        );
        assert!(!context.contains(&"a".repeat(128)));

        let parsed: Vec<Value> =
            serde_json::from_str(&context).expect("tool_context must be valid JSON array");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["callIndex"], 1);
        assert_eq!(parsed[0]["tool"], "insert_text");
        assert_eq!(parsed[0]["argsSummary"]["position"], "end");
        assert_eq!(parsed[0]["result"]["success"], true);
    }

    #[test]
    fn tool_context_large_read_document_and_replace_text_preserves_both_with_fair_share() {
        // Case 1: 80 KiB read_document + replace_text fits completely under 128 KiB.
        let mut read_args = Map::new();
        read_args.insert("startBlock".to_owned(), json!(1));
        read_args.insert("endBlock".to_owned(), json!(200));
        let mut replace_args = Map::new();
        replace_args.insert("blockIndex".to_owned(), json!(12));
        replace_args.insert("search".to_owned(), json!("old paragraph"));
        replace_args.insert("replace".to_owned(), json!("new paragraph"));

        let entries_80k = vec![
            ToolContextEntry {
                index: 1,
                tool: "read_document".to_owned(),
                args_summary: summarize_tool_args(&read_args, MAX_TOOL_ARGS_SUMMARY_CHARS),
                result: json!({
                    "success": true,
                    "revision": 7,
                    "totalBlocks": 200,
                    "content": "r".repeat(80 * 1024),
                }),
            },
            ToolContextEntry {
                index: 2,
                tool: "replace_text".to_owned(),
                args_summary: summarize_tool_args(&replace_args, MAX_TOOL_ARGS_SUMMARY_CHARS),
                result: json!({ "success": true }),
            },
        ];

        let context_80k = build_tool_context(&entries_80k, MAX_TOOL_CONTEXT_CHARS)
            .expect("80 KiB read_document + replace_text should succeed");
        assert!(context_80k.chars().count() <= MAX_TOOL_CONTEXT_CHARS);
        let parsed_80k: Vec<Value> =
            serde_json::from_str(&context_80k).expect("80 KiB context must be valid JSON");
        assert_eq!(parsed_80k.len(), 2);
        assert_eq!(parsed_80k[0]["tool"], "read_document");
        assert_eq!(parsed_80k[0]["result"]["success"], true);
        assert_eq!(parsed_80k[1]["tool"], "replace_text");
        assert_eq!(parsed_80k[1]["result"]["success"], true);

        // Case 2: 256 KiB read_document + replace_text triggers fair-share truncation
        // only on read_document while keeping replace_text intact.
        let entries_256k = vec![
            ToolContextEntry {
                index: 1,
                tool: "read_document".to_owned(),
                args_summary: summarize_tool_args(&read_args, MAX_TOOL_ARGS_SUMMARY_CHARS),
                result: json!({
                    "success": true,
                    "revision": 42,
                    "totalBlocks": 500,
                    "content": "d".repeat(256 * 1024),
                }),
            },
            ToolContextEntry {
                index: 2,
                tool: "replace_text".to_owned(),
                args_summary: summarize_tool_args(&replace_args, MAX_TOOL_ARGS_SUMMARY_CHARS),
                result: json!({ "success": true }),
            },
        ];

        let context_256k = build_tool_context(&entries_256k, MAX_TOOL_CONTEXT_CHARS)
            .expect("256 KiB read_document + replace_text should succeed");
        assert!(
            context_256k.chars().count() <= MAX_TOOL_CONTEXT_CHARS,
            "context length {} exceeded MAX_TOOL_CONTEXT_CHARS {}",
            context_256k.chars().count(),
            MAX_TOOL_CONTEXT_CHARS
        );
        let parsed_256k: Vec<Value> =
            serde_json::from_str(&context_256k).expect("256 KiB context must be valid JSON");
        assert_eq!(parsed_256k.len(), 2);
        assert_eq!(parsed_256k[0]["tool"], "read_document");
        assert_eq!(parsed_256k[0]["result"]["success"], true);
        assert_eq!(parsed_256k[0]["result"]["revision"], 42);
        assert_eq!(parsed_256k[0]["result"]["totalBlocks"], 500);
        assert_eq!(parsed_256k[0]["result"]["truncated"], true);
        assert!(
            parsed_256k[0]["result"]["originalChars"]
                .as_u64()
                .unwrap_or(0)
                > MAX_TOOL_CONTEXT_CHARS as u64
        );
        assert_eq!(parsed_256k[1]["tool"], "replace_text");
        assert_eq!(parsed_256k[1]["result"]["success"], true);
        assert!(parsed_256k[1]["result"].get("truncated").is_none());

        // Case 3: large blocks array in read_document is trimmed by element boundary.
        let blocks: Vec<Value> = (1..=400)
            .map(|idx| json!({ "index": idx, "text": format!("block-{idx}-{}", "b".repeat(500)) }))
            .collect();
        let entries_blocks = vec![
            ToolContextEntry {
                index: 1,
                tool: "read_document".to_owned(),
                args_summary: summarize_tool_args(&read_args, MAX_TOOL_ARGS_SUMMARY_CHARS),
                result: json!({
                    "success": true,
                    "blockCount": 400,
                    "blocks": blocks,
                }),
            },
            ToolContextEntry {
                index: 2,
                tool: "replace_text".to_owned(),
                args_summary: None,
                result: json!({ "success": true }),
            },
        ];
        let context_blocks = build_tool_context(&entries_blocks, MAX_TOOL_CONTEXT_CHARS)
            .expect("blocks read_document should succeed");
        assert!(context_blocks.chars().count() <= MAX_TOOL_CONTEXT_CHARS);
        let parsed_blocks: Vec<Value> =
            serde_json::from_str(&context_blocks).expect("blocks context must be valid JSON");
        assert_eq!(parsed_blocks.len(), 2);
        assert_eq!(parsed_blocks[0]["result"]["truncated"], true);
        assert_eq!(parsed_blocks[0]["result"]["blockCount"], 400);
        let kept_blocks = parsed_blocks[0]["result"]["blocks"]
            .as_array()
            .expect("blocks should remain a valid JSON array");
        assert!(!kept_blocks.is_empty() && kept_blocks.len() < 400);
        assert_eq!(parsed_blocks[1]["tool"], "replace_text");
        assert_eq!(parsed_blocks[1]["result"]["success"], true);
    }

    #[test]
    fn tool_context_five_and_eight_delegate_tasks_preserve_all_peers_fairly() {
        let make_delegation_entries =
            |count: usize, response_chars: usize| -> Vec<ToolContextEntry> {
                (1..=count)
                    .map(|idx| {
                        let peer_id = format!("peer-{idx}");
                        let mut args = Map::new();
                        args.insert("agentId".to_owned(), Value::String(peer_id.clone()));
                        args.insert("task".to_owned(), Value::String("t".repeat(2 * 1024)));
                        ToolContextEntry {
                            index: idx,
                            tool: "delegate_task".to_owned(),
                            args_summary: summarize_tool_args(&args, MAX_TOOL_ARGS_SUMMARY_CHARS),
                            result: json!({
                                "success": true,
                                "agentId": peer_id,
                                "agentName": format!("Peer {idx}"),
                                "providerId": "openai",
                                "model": "gpt-4o",
                                "response": format!("reply-{idx}:{}", "x".repeat(response_chars)),
                            }),
                        }
                    })
                    .collect()
            };

        // 5 delegate_task calls (2 KiB task + 14 KiB response each) fit within 128 KiB.
        let five_entries = make_delegation_entries(5, 14 * 1024);
        let five_context = build_tool_context(&five_entries, MAX_TOOL_CONTEXT_CHARS)
            .expect("5 delegate_task context should succeed");
        assert!(five_context.chars().count() <= MAX_TOOL_CONTEXT_CHARS);
        let five_parsed: Vec<Value> =
            serde_json::from_str(&five_context).expect("5 delegate_task must be valid JSON");
        assert_eq!(five_parsed.len(), 5);
        for (idx, item) in five_parsed.iter().enumerate() {
            let expected_peer = format!("peer-{}", idx + 1);
            assert_eq!(item["callIndex"], idx + 1);
            assert_eq!(item["tool"], "delegate_task");
            assert_eq!(item["argsSummary"]["agentId"], expected_peer);
            assert_eq!(item["result"]["agentId"], expected_peer);
            assert_eq!(item["result"]["success"], true);
            assert!(item["result"].get("truncated").is_none());
        }

        // 8 delegate_task calls (MAX_TOOLS_PER_ROUND) with 24 KiB responses each
        // exceed 128 KiB and must be fairly truncated per peer without dropping any peer.
        let eight_entries = make_delegation_entries(MAX_TOOLS_PER_ROUND, 24 * 1024);
        let eight_context = build_tool_context(&eight_entries, MAX_TOOL_CONTEXT_CHARS)
            .expect("8 delegate_task context should succeed");
        assert!(eight_context.chars().count() <= MAX_TOOL_CONTEXT_CHARS);
        let eight_parsed: Vec<Value> =
            serde_json::from_str(&eight_context).expect("8 delegate_task must be valid JSON");
        assert_eq!(eight_parsed.len(), MAX_TOOLS_PER_ROUND);
        for (idx, item) in eight_parsed.iter().enumerate() {
            let expected_peer = format!("peer-{}", idx + 1);
            assert_eq!(item["callIndex"], idx + 1);
            assert_eq!(item["tool"], "delegate_task");
            assert_eq!(item["result"]["agentId"], expected_peer);
            assert_eq!(item["result"]["agentName"], format!("Peer {}", idx + 1));
            assert_eq!(item["result"]["success"], true);
            assert_eq!(item["result"]["truncated"], true);
            assert!(item["result"]["originalChars"].as_u64().unwrap_or(0) > 24 * 1024);
            let resp = item["result"]["response"]
                .as_str()
                .expect("response should remain a string");
            assert!(resp.starts_with(&format!("reply-{}:", idx + 1)));
            assert!(resp.chars().count() > 10 * 1024);
        }
    }

    #[test]
    fn tool_context_handles_multibyte_chinese_and_deeply_nested_objects_without_panic() {
        // Multi-byte Chinese + JSON-escaped characters in payload.
        let chinese_payload = "第一段中文内容\n包含\"引号\"与\\反斜杠；".repeat(500);
        let entries_utf8 = vec![ToolContextEntry {
            index: 1,
            tool: "read_document".to_owned(),
            args_summary: None,
            result: json!({
                "success": true,
                "sheet": "财务报表",
                "content": chinese_payload,
            }),
        }];
        let utf8_context =
            build_tool_context(&entries_utf8, 1024).expect("UTF-8 truncation should succeed");
        assert!(
            utf8_context.chars().count() <= 1024,
            "UTF-8 context {} exceeded 1024 chars",
            utf8_context.chars().count()
        );
        let utf8_parsed: Vec<Value> =
            serde_json::from_str(&utf8_context).expect("UTF-8 context must be valid JSON");
        assert_eq!(utf8_parsed.len(), 1);
        assert_eq!(utf8_parsed[0]["result"]["success"], true);
        assert_eq!(utf8_parsed[0]["result"]["sheet"], "财务报表");
        assert_eq!(utf8_parsed[0]["result"]["truncated"], true);
        assert!(utf8_parsed[0]["result"]["content"]
            .as_str()
            .unwrap_or("")
            .starts_with("第一段中文内容"));

        // Unknown deeply nested object triggers controlled degraded summary.
        let nested_entries = vec![ToolContextEntry {
            index: 1,
            tool: "read_document".to_owned(),
            args_summary: None,
            result: json!({
                "success": false,
                "error": "解析失败：结构超出限制",
                "deep": {
                    "level1": {
                        "level2": {
                            "blob": "嵌套中文数据".repeat(2000)
                        }
                    }
                }
            }),
        }];
        let nested_context =
            build_tool_context(&nested_entries, 512).expect("nested fallback should succeed");
        assert!(
            nested_context.chars().count() <= 512,
            "nested fallback {} exceeded 512 chars",
            nested_context.chars().count()
        );
        let nested_parsed: Vec<Value> =
            serde_json::from_str(&nested_context).expect("nested fallback must be valid JSON");
        assert_eq!(nested_parsed.len(), 1);
        assert_eq!(nested_parsed[0]["result"]["success"], false);
        assert_eq!(
            nested_parsed[0]["result"]["error"],
            "解析失败：结构超出限制"
        );
        assert_eq!(nested_parsed[0]["result"]["truncated"], true);
        assert!(
            nested_parsed[0]["result"]["originalChars"]
                .as_u64()
                .unwrap_or(0)
                > 10_000
        );
        assert!(nested_parsed[0]["result"]["preview"]
            .as_str()
            .is_some_and(|preview| !preview.is_empty()));
    }

    #[test]
    fn run_read_cache_deduplicates_across_rounds_and_invalidates_on_write_or_version_change() {
        let mut cache = RunReadCache::default();
        let query_round_1: Map<String, Value> =
            serde_json::from_value(json!({ "startBlock": 1, "endBlock": 20 })).unwrap();
        let query_round_3: Map<String, Value> = serde_json::from_value(json!({
            "mode": "slice",
            "endBlock": 20,
            "startBlock": 1
        }))
        .unwrap();

        // Round 1: cold miss -> IPC executes and populates cache.
        assert!(matches!(
            cache.lookup(&query_round_1),
            ReadCacheLookup::Miss
        ));
        let round_1_result = json!({
            "success": true,
            "docVersion": { "documentGeneration": 2, "revision": 5 },
            "content": "[Word Document: 120 blocks]\nP1: Executive Summary\nP2: Details...",
        });
        cache.record_read_result(&query_round_1, &round_1_result, 1);

        // Round 3: identical semantic query (with default mode + reordered keys) hits cache without IPC.
        let hit = match cache.lookup(&query_round_3) {
            ReadCacheLookup::Hit(value) => value,
            _ => panic!("expected round 3 identical read_document to hit run_read_cache"),
        };
        assert_eq!(hit["success"], true);
        assert_eq!(hit["deduplicated"], true);
        assert_eq!(hit["refRound"], 1);
        assert_eq!(hit["docVersion"]["documentGeneration"], 2);
        assert_eq!(hit["docVersion"]["revision"], 5);
        assert!(hit["summary"]
            .as_str()
            .is_some_and(|s| s.contains("[Word Document: 120 blocks]")));

        // Expected version mismatch must fail closed with STALE_VERSION instead of returning cached hit.
        let stale_query: Map<String, Value> = serde_json::from_value(json!({
            "startBlock": 1,
            "endBlock": 20,
            "expectedVersion": { "documentGeneration": 2, "revision": 4 }
        }))
        .unwrap();
        match cache.lookup(&stale_query) {
            ReadCacheLookup::StaleVersion { current_version } => {
                assert_eq!(current_version["revision"], 5);
            }
            _ => panic!("expected stale expectedVersion to return StaleVersion"),
        }

        // Write operation invalidates cache -> Round 4 must miss and re-read.
        cache.invalidate();
        assert!(matches!(
            cache.lookup(&query_round_3),
            ReadCacheLookup::Miss
        ));

        // Recording a read with a newer docVersion also invalidates older version entries.
        let v6_result = json!({
            "success": true,
            "docVersion": { "documentGeneration": 2, "revision": 6 },
            "content": "[Word Document: 121 blocks]\nP1: Updated Summary",
        });
        cache.record_read_result(&query_round_1, &v6_result, 4);
        let outline_query: Map<String, Value> =
            serde_json::from_value(json!({ "mode": "outline" })).unwrap();
        let v7_result = json!({
            "success": true,
            "docVersion": { "documentGeneration": 2, "revision": 7 },
            "content": "[Word Outline]",
        });
        cache.record_read_result(&outline_query, &v7_result, 5);
        // Earlier revision-6 slice entry was cleared when docVersion advanced to 7.
        assert!(matches!(
            cache.lookup(&query_round_1),
            ReadCacheLookup::Miss
        ));
        assert!(matches!(
            cache.lookup(&outline_query),
            ReadCacheLookup::Hit(_)
        ));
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

    fn make_write_call(target_path: &str) -> ParsedToolCall {
        let mut args = Map::new();
        args.insert(
            "targetPath".to_owned(),
            Value::String(target_path.to_owned()),
        );
        args.insert("search".to_owned(), Value::String("old".to_owned()));
        args.insert("replace".to_owned(), Value::String("new".to_owned()));
        ParsedToolCall {
            tool: "replace_text".to_owned(),
            args,
        }
    }

    fn make_read_call(target_path: &str) -> ParsedToolCall {
        let mut args = Map::new();
        args.insert(
            "targetPath".to_owned(),
            Value::String(target_path.to_owned()),
        );
        ParsedToolCall {
            tool: "read_document".to_owned(),
            args,
        }
    }

    struct MockToolRoundExecutor<F> {
        handler: F,
        executed_targets: Vec<String>,
        emitted_events: Vec<AgentCollaborationEvent>,
    }

    impl<F> MockToolRoundExecutor<F>
    where
        F: FnMut(&ParsedToolCall, bool, bool) -> AppResult<Value>,
    {
        fn new(handler: F) -> Self {
            Self {
                handler,
                executed_targets: Vec::new(),
                emitted_events: Vec::new(),
            }
        }

        fn ledger_events(&self) -> Vec<&Value> {
            self.emitted_events
                .iter()
                .filter(|event| event.event_type == "document-execution-ledger")
                .filter_map(|event| event.result.as_ref())
                .collect()
        }
    }

    impl<F> ToolRoundExecutor for MockToolRoundExecutor<F>
    where
        F: FnMut(&ParsedToolCall, bool, bool) -> AppResult<Value>,
    {
        async fn execute_tool(
            &mut self,
            call: &ParsedToolCall,
            is_doc_tool: bool,
            is_write_doc_tool: bool,
        ) -> AppResult<Value> {
            let target = tool_call_target_path_label(call, "main");
            self.executed_targets.push(target);
            (self.handler)(call, is_doc_tool, is_write_doc_tool)
        }

        fn emit_event(&mut self, event: &AgentCollaborationEvent) -> AppResult<()> {
            self.emitted_events.push(event.clone());
            Ok(())
        }
    }

    #[tokio::test]
    async fn cancel_before_second_write_drains_remaining_writes_and_sets_partial_success() {
        let agent = test_agent();
        let cancellation = CancellationToken::new();
        let cancel_handle = cancellation.clone();
        let mut executor = MockToolRoundExecutor::new(move |call, _, _| {
            let target = tool_call_target_path_label(call, "main");
            if target == "doc-1.docx" {
                cancel_handle.cancel();
                Ok(json!({ "success": true, "revision": 2 }))
            } else {
                panic!("unexpected execution of cancelled write {target}");
            }
        });

        let calls = vec![
            make_write_call("doc-1.docx"),
            make_write_call("doc-2.docx"),
            make_read_call("ref.docx"),
            make_write_call("doc-3.docx"),
        ];
        let err = execute_tool_round(
            "main",
            "run-cancel-pre",
            &agent,
            &cancellation,
            calls,
            &mut executor,
        )
        .await
        .err()
        .expect("round should return CANCELLED error");
        assert_eq!(err.code, codes::CANCELLED);
        assert_eq!(executor.executed_targets, vec!["doc-1.docx"]);

        let ledgers = executor.ledger_events();
        assert_eq!(
            ledgers.len(),
            1,
            "expected one document-execution-ledger event"
        );
        let ledger = ledgers[0];
        assert_eq!(ledger["partialSuccess"], true);
        let entries = ledger["entries"]
            .as_array()
            .expect("ledger entries must be an array");
        assert_eq!(
            entries.len(),
            3,
            "read-only call should not be recorded as skipped write"
        );
        assert_eq!(entries[0]["path"], "doc-1.docx");
        assert_eq!(entries[0]["status"], "applied");
        assert_eq!(entries[1]["path"], "doc-2.docx");
        assert_eq!(entries[1]["status"], "skipped");
        assert_eq!(entries[1]["errorCode"], coordinated_edit::ERR_CANCELLED);
        assert_eq!(entries[2]["path"], "doc-3.docx");
        assert_eq!(entries[2]["status"], "skipped");
        assert_eq!(entries[2]["errorCode"], coordinated_edit::ERR_CANCELLED);
    }

    #[tokio::test]
    async fn cancel_during_second_write_records_current_and_remaining_writes_skipped() {
        let agent = test_agent();
        let cancellation = CancellationToken::new();
        let mut executor = MockToolRoundExecutor::new(|call, _, _| {
            let target = tool_call_target_path_label(call, "main");
            match target.as_str() {
                "doc-1.docx" => Ok(json!({ "success": true, "revision": 2 })),
                "doc-2.docx" => Err(provider::cancelled_error()),
                other => panic!("unexpected execution of remaining write {other}"),
            }
        });

        let calls = vec![
            make_write_call("doc-1.docx"),
            make_write_call("doc-2.docx"),
            make_write_call("doc-3.docx"),
        ];
        let err = execute_tool_round(
            "main",
            "run-cancel-mid",
            &agent,
            &cancellation,
            calls,
            &mut executor,
        )
        .await
        .err()
        .expect("round should return CANCELLED error");
        assert_eq!(err.code, codes::CANCELLED);
        assert_eq!(executor.executed_targets, vec!["doc-1.docx", "doc-2.docx"]);

        let ledgers = executor.ledger_events();
        assert_eq!(
            ledgers.len(),
            1,
            "expected one document-execution-ledger event"
        );
        let ledger = ledgers[0];
        assert_eq!(ledger["partialSuccess"], true);
        let entries = ledger["entries"]
            .as_array()
            .expect("ledger entries must be an array");
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["path"], "doc-1.docx");
        assert_eq!(entries[0]["status"], "applied");
        assert_eq!(entries[1]["path"], "doc-2.docx");
        assert_eq!(entries[1]["status"], "skipped");
        assert_eq!(entries[1]["errorCode"], coordinated_edit::ERR_CANCELLED);
        assert_eq!(entries[2]["path"], "doc-3.docx");
        assert_eq!(entries[2]["status"], "skipped");
        assert_eq!(entries[2]["errorCode"], coordinated_edit::ERR_CANCELLED);
    }

    #[tokio::test]
    async fn outcome_unknown_and_rejected_by_user_abort_remaining_writes_in_round() {
        let agent = test_agent();
        let cancellation = CancellationToken::new();

        for (case_name, failure_result) in [
            (
                "outcomeUnknown",
                json!({ "success": false, "outcomeUnknown": true, "error": "timed out" }),
            ),
            (
                "rejectedByUser",
                json!({ "success": false, "changed": false, "rejectedByUser": true }),
            ),
        ] {
            let mut executor = MockToolRoundExecutor::new(|call, _, _| {
                let target = tool_call_target_path_label(call, "main");
                if target == "doc-1.docx" {
                    Ok(failure_result.clone())
                } else {
                    panic!("{case_name}: write_2 ({target}) should not be executed after abort");
                }
            });

            let calls = vec![make_write_call("doc-1.docx"), make_write_call("doc-2.docx")];
            let outcome = execute_tool_round(
                "main",
                "run-abort-1",
                &agent,
                &cancellation,
                calls,
                &mut executor,
            )
            .await
            .expect("structured write abort should return round outcome for model recovery");
            assert_eq!(executor.executed_targets, vec!["doc-1.docx"], "{case_name}");
            assert_eq!(outcome.aborted_index, Some(0), "{case_name}");
            assert_eq!(outcome.ledger.entries.len(), 2, "{case_name}");
            assert_eq!(
                outcome.ledger.entries[0].status,
                coordinated_edit::FileExecutionStatus::Failed,
                "{case_name}"
            );
            assert_eq!(outcome.ledger.entries[1].path, "doc-2.docx", "{case_name}");
            assert_eq!(
                outcome.ledger.entries[1].status,
                coordinated_edit::FileExecutionStatus::Skipped,
                "{case_name}"
            );
        }
    }

    #[tokio::test]
    async fn revision_conflict_stale_and_read_only_presentation_abort_remaining_writes_in_round() {
        let agent = test_agent();
        let cancellation = CancellationToken::new();

        let cases = [
            (
                "REVISION_CONFLICT",
                json!({ "success": false, "errorCode": "REVISION_CONFLICT", "error": "conflict" }),
            ),
            (
                "stale_bool",
                json!({ "success": false, "stale": true, "error": "target changed" }),
            ),
            (
                "READ_ONLY_PRESENTATION",
                json!({ "success": false, "errorCode": "READ_ONLY_PRESENTATION", "error": "read only" }),
            ),
            (
                "STALE_DOCUMENT_TARGET_code",
                json!({ "success": false, "errorCode": "STALE_DOCUMENT_TARGET" }),
            ),
            (
                "STALE_DOCUMENT_TARGET_error",
                json!({ "success": false, "error": "STALE_DOCUMENT_TARGET" }),
            ),
        ];

        for (case_name, failure_result) in cases {
            let mut executor = MockToolRoundExecutor::new(|call, _, _| {
                let target = tool_call_target_path_label(call, "main");
                match target.as_str() {
                    "doc-0.docx" => Ok(json!({ "success": true, "revision": 2 })),
                    "doc-1.docx" => Ok(failure_result.clone()),
                    other => panic!("{case_name}: remaining write {other} must not execute"),
                }
            });

            let calls = vec![
                make_write_call("doc-0.docx"),
                make_write_call("doc-1.docx"),
                make_write_call("doc-2.docx"),
            ];
            let outcome = execute_tool_round(
                "main",
                "run-abort-2",
                &agent,
                &cancellation,
                calls,
                &mut executor,
            )
            .await
            .expect("structured write abort should return round outcome");
            assert_eq!(
                executor.executed_targets,
                vec!["doc-0.docx", "doc-1.docx"],
                "{case_name}"
            );
            assert_eq!(outcome.aborted_index, Some(1), "{case_name}");
            assert!(outcome.ledger.partial_success, "{case_name}");
            assert_eq!(outcome.ledger.entries.len(), 3, "{case_name}");
            assert_eq!(
                outcome.ledger.entries[0].status,
                coordinated_edit::FileExecutionStatus::Applied,
                "{case_name}"
            );
            assert_eq!(
                outcome.ledger.entries[1].status,
                coordinated_edit::FileExecutionStatus::Failed,
                "{case_name}"
            );
            assert_eq!(outcome.ledger.entries[2].path, "doc-2.docx", "{case_name}");
            assert_eq!(
                outcome.ledger.entries[2].status,
                coordinated_edit::FileExecutionStatus::Skipped,
                "{case_name}"
            );
            let ledgers = executor.ledger_events();
            assert_eq!(
                ledgers.len(),
                1,
                "{case_name}: should emit ledger on partialSuccess"
            );
            assert_eq!(ledgers[0]["partialSuccess"], true, "{case_name}");
        }
    }

    #[tokio::test]
    async fn non_critical_write_miss_and_readonly_failure_do_not_abort_remaining_writes() {
        let agent = test_agent();
        let cancellation = CancellationToken::new();
        let mut executor = MockToolRoundExecutor::new(|call, _, _| {
            if call.tool == "read_document" {
                Ok(json!({ "success": false, "stale": true, "errorCode": "STALE_DOCUMENT_TARGET" }))
            } else {
                let target = tool_call_target_path_label(call, "main");
                if target == "doc-1.docx" {
                    Ok(
                        json!({ "success": false, "errorCode": "MATCH_NOT_FOUND", "error": "no match" }),
                    )
                } else {
                    Ok(json!({ "success": true, "revision": 3 }))
                }
            }
        });

        let calls = vec![
            make_read_call("ref.docx"),
            make_write_call("doc-1.docx"),
            make_write_call("doc-2.docx"),
        ];
        let outcome = execute_tool_round(
            "main",
            "run-no-abort",
            &agent,
            &cancellation,
            calls,
            &mut executor,
        )
        .await
        .expect("non-critical failures should allow remaining writes to execute");
        assert_eq!(outcome.aborted_index, None);
        assert_eq!(
            executor.executed_targets,
            vec!["ref.docx", "doc-1.docx", "doc-2.docx"]
        );
        assert_eq!(
            outcome.ledger.entries[1].status,
            coordinated_edit::FileExecutionStatus::Failed
        );
        assert_eq!(
            outcome.ledger.entries[2].status,
            coordinated_edit::FileExecutionStatus::Applied
        );
    }
}
