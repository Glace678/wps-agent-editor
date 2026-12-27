use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_agent_turn(
    runtime: &AgentRuntime,
    files: &FileServices,
    window_label: &str,
    run_id: &str,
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
    let mut total_usage = AgentCacheUsage::default();
    let mut response_text = String::new();
    for round in 0..=MAX_TOOL_ROUNDS {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let stream_operation_id = format!("stream:{}:{invocation_token}:{round}", agent.id);
        let emit_delta = |delta: &str| {
            let mut event = AgentCollaborationEvent::new(run_id, "agent-stream").for_agent(agent);
            event.operation_id = Some(stream_operation_id.clone());
            event.content = Some(delta.to_owned());
            runtime.emit_event(window, &event)
        };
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
        runtime.emit_event(window, &message_event)?;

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
            runtime.emit_event(window, &stripped)?;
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
            runtime.emit_event(window, &limited)?;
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
            runtime.emit_terminal_event(window, &complete).await?;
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

        let mut tool_results = Vec::with_capacity(calls.len());
        for call in calls {
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            ensure_json_size(
                &Value::Object(call.args.clone()),
                MAX_TOOL_ARGUMENT_CHARS,
                "Tool arguments",
            )?;
            let result = if is_document_tool(&call.tool) {
                runtime
                    .execute_document_tool(window, run_id, agent, &call, cancellation)
                    .await?
            } else if call.tool == "delegate_task" {
                match delegation.as_ref() {
                    Some(capability) => {
                        execute_delegation(
                            AgentExecutionContext {
                                runtime,
                                provider_store,
                                files,
                                window,
                                run_id,
                                cancellation,
                            },
                            agent,
                            &call,
                            capability,
                        )
                        .await?
                    }
                    None => json!({
                        "success": false,
                        "error": "delegate_task is not available outside a multi-agent collaboration",
                    }),
                }
            } else {
                json!({
                    "success": false,
                    "error": format!("Unsupported tool: {}", call.tool)
                })
            };
            // Encode >2^53 integers as strings before the result is emitted over
            // IPC, stored, or echoed to the model (wps_03 D10).
            let result = stringify_unsafe_ints(result);
            let mut tool_event =
                AgentCollaborationEvent::new(run_id, "agent-tool").for_agent(agent);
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
            runtime.emit_event(window, &tool_event)?;
            if is_document_tool(&call.tool) {
                executed_tools.push(ExecutedToolCall {
                    tool: call.tool.clone(),
                    args: safe_args,
                    result: result.clone(),
                });
            }
            tool_results.push(json!({
                "tool": call.tool,
                "args": call.args,
                "result": result
            }));
        }
        let tool_context = truncate_chars(
            &serde_json::to_string(&tool_results)?,
            MAX_TOOL_ARGUMENT_CHARS,
        );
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
    runtime.emit_terminal_event(window, &complete).await?;
    Ok(result)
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
}
