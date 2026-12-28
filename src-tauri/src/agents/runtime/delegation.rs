use super::*;

/// Executes one `delegate_task` tool call by spawning a nested Agent run.
/// Recoverable failures are returned as `success:false` tool results so the
/// caller can adapt; cancellation is the only propagated error.
pub(super) async fn execute_delegation(
    context: AgentExecutionContext<'_>,
    caller: &AgentConfig,
    call: &ParsedToolCall,
    capability: &DelegationCapability<'_>,
) -> AppResult<Value> {
    let AgentExecutionContext {
        runtime,
        window,
        run_id,
        instance_id,
        ..
    } = context;
    let fail = |message: &str| json!({ "success": false, "error": message });

    if capability.chain.len() >= MAX_DELEGATION_DEPTH {
        return Ok(fail(&format!(
            "Delegation depth limit of {MAX_DELEGATION_DEPTH} reached; complete the task directly."
        )));
    }
    let raw_target = call
        .args
        .get("agentId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let task = match required_string(&call.args, "task", true) {
        Ok(task) => truncate_chars(&task, MAX_DELEGATION_TASK_CHARS),
        Err(_) => {
            return Ok(fail(
                "delegate_task requires a non-empty string argument 'task'",
            ))
        }
    };
    let target = match resolve_delegation_target(
        capability.peers,
        &caller.id,
        &capability.chain,
        raw_target,
    ) {
        Ok(target) => target.clone(),
        Err(error) => return Ok(fail(&error.message)),
    };

    {
        let mut counters = capability.counters.lock();
        if counters.delegations >= MAX_DELEGATIONS_PER_RUN {
            return Ok(fail(&format!(
                "The collaboration reached its {MAX_DELEGATIONS_PER_RUN}-delegation limit; finish with the results you already have."
            )));
        }
        counters.delegations += 1;
    }

    let mut delegated = AgentCollaborationEvent::new(run_id, "agent-delegated");
    delegated.from_agent_id = Some(caller.id.clone());
    delegated.from_agent_name = Some(caller.name.clone());
    delegated.to_agent_id = Some(target.id.clone());
    delegated.to_agent_name = Some(target.name.clone());
    delegated.content = Some(task.clone());
    runtime.emit_event(window, instance_id, &delegated)?;

    let child_prompt = format!(
        "Your peer Agent \"{from}\" ({provider}/{model}) delegated a sub-task to you within a larger collaboration. Complete it from your assigned role; use document tools only when the sub-task requires a real edit. Return your result as your final reply.\n\nSub-task:\n{task}",
        from = caller.name,
        provider = caller.provider_id,
        model = caller.model,
    );
    let mut child_chain = capability.chain.clone();
    child_chain.push(caller.id.clone());
    let child_capability = DelegationCapability {
        peers: capability.peers,
        chain: child_chain.clone(),
        counters: Arc::clone(&capability.counters),
    };
    // Box::pin breaks the run_agent_chat -> execute_delegation -> run_agent_chat
    // async-future size recursion.
    let child_result = Box::pin(run_agent_chat(
        context,
        AgentChatInput {
            agent: &target,
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: child_prompt,
                attachments: None,
            }],
            conversation_id: delegated_conversation_id(run_id, &target.id),
            allow_document_tools: true,
            // A chain that reaches the depth limit becomes a leaf invocation.
            delegation: (child_chain.len() < MAX_DELEGATION_DEPTH).then_some(child_capability),
        },
    ))
    .await;

    settle_delegation_result(
        runtime,
        window.label(),
        run_id,
        instance_id,
        &target,
        &capability.counters,
        child_result,
        context.cancellation.is_cancelled(),
    )
}

/// Settles one child delegation outcome: records completed results, propagates
/// cancellation, or records non-cancelled failures and emits a scoped `"error"`
/// event before returning a recoverable `success:false` tool result.
#[allow(clippy::too_many_arguments)]
pub(super) fn settle_delegation_result(
    runtime: &AgentRuntime,
    window_label: &str,
    run_id: &str,
    instance_id: u64,
    target: &AgentConfig,
    counters: &Mutex<DelegationCounters>,
    child_result: AppResult<AgentTaskResult>,
    is_cancelled: bool,
) -> AppResult<Value> {
    match child_result {
        Ok(result) => {
            // wps_06 E2: record every invocation separately instead of
            // merging sums with the last response.
            counters
                .lock()
                .results
                .entry(result.agent_id.clone())
                .or_default()
                .push(result.clone());
            if is_cancelled {
                return Err(provider::cancelled_error());
            }
            let response = truncate_chars(&result.response, MAX_DELEGATION_RESULT_CHARS);
            Ok(json!({
                "success": true,
                "agentId": result.agent_id,
                "agentName": result.agent_name,
                "providerId": result.provider_id,
                "model": result.model,
                "response": response,
            }))
        }
        Err(error) if error.code == codes::CANCELLED || is_cancelled => {
            let cancelled = provider::cancelled_error();
            let reason = if error.code == codes::CANCELLED {
                error.message
            } else {
                cancelled.message.clone()
            };
            counters.lock().failures.push((target.id.clone(), reason));
            Err(cancelled)
        }
        Err(error) => {
            counters
                .lock()
                .failures
                .push((target.id.clone(), error.message.clone()));
            let mut event = AgentCollaborationEvent::new(run_id, "error").for_agent(target);
            event.error = Some(error.message.clone());
            runtime.emit_event_for_window(window_label, instance_id, &event)?;
            Ok(json!({ "success": false, "error": error.message }))
        }
    }
}

/// Resolves and validates a delegate_task target: known peer, not self, and no
/// ancestor in the current chain (cycle prevention).
pub(super) fn resolve_delegation_target<'a>(
    peers: &'a HashMap<String, AgentConfig>,
    caller_id: &str,
    chain: &[String],
    raw: &str,
) -> AppResult<&'a AgentConfig> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(AppError::invalid(
            "delegate_task requires an 'agentId' argument identifying a peer Agent",
        ));
    }
    let target = peers
        .get(raw)
        .or_else(|| {
            peers.values().find(|agent| {
                agent.id.eq_ignore_ascii_case(raw) || agent.name.eq_ignore_ascii_case(raw)
            })
        })
        .ok_or_else(|| {
            AppError::invalid(format!(
                "Unknown peer Agent '{raw}'. Delegate only to a peer agentId from the roster."
            ))
        })?;
    if target.id == caller_id {
        return Err(AppError::invalid(
            "An Agent cannot delegate a sub-task to itself.",
        ));
    }
    if chain.iter().any(|id| id == &target.id) {
        return Err(AppError::invalid(format!(
            "Delegating to {} would create a delegation cycle; choose a peer that has not delegated in this chain.",
            target.name
        )));
    }
    Ok(target)
}

/// Builds the delegation protocol system message, including the concrete peer
/// roster so models never have to guess agent ids.
pub(super) fn delegation_protocol_text(
    peers: &HashMap<String, AgentConfig>,
    self_id: &str,
    depth: usize,
) -> String {
    let mut roster = String::new();
    let mut entries = peers
        .values()
        .filter(|agent| agent.id != self_id)
        .collect::<Vec<_>>();
    entries.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.id.cmp(&right.id))
    });
    for agent in entries {
        let safe = |value: &str| value.replace('"', "'").replace('\n', " ");
        roster.push_str(&format!(
            "- agentId: \"{}\", name: \"{}\", role: \"{}\", model: {}/{}\n",
            safe(&agent.id),
            safe(&agent.name),
            safe(&agent.role),
            agent.provider_id,
            agent.model,
        ));
    }
    let roster = truncate_chars(&roster, MAX_PEER_ROSTER_CHARS);
    let mut protocol = format!("{DELEGATION_PROTOCOL_HEADER}{roster}");
    if depth > 0 {
        protocol.push_str(&format!(
            "\nYou are {depth} delegation(s) below the director; the maximum chain depth is {MAX_DELEGATION_DEPTH}.\n"
        ));
    }
    protocol
}

fn delegated_conversation_id(run_id: &str, target_agent_id: &str) -> String {
    format!("{run_id}:delegate:{target_agent_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delegated_conversation_id_and_prompt_cache_key_stay_stable_across_repeated_delegations() {
        let run_id = "run-delegate-1";
        let target_id = "reviewer";
        let other_target_id = "editor";

        let first_conversation_id = delegated_conversation_id(run_id, target_id);
        let second_conversation_id = delegated_conversation_id(run_id, target_id);
        let other_target_conversation_id = delegated_conversation_id(run_id, other_target_id);
        let other_run_conversation_id = delegated_conversation_id("run-delegate-2", target_id);

        assert_eq!(first_conversation_id, "run-delegate-1:delegate:reviewer");
        assert_eq!(first_conversation_id, second_conversation_id);
        assert_eq!(
            provider::prompt_cache_key("openai", "gpt-5", &first_conversation_id),
            provider::prompt_cache_key("openai", "gpt-5", &second_conversation_id)
        );
        assert_ne!(
            provider::prompt_cache_key("openai", "gpt-5", &first_conversation_id),
            provider::prompt_cache_key("openai", "gpt-5", &other_target_conversation_id)
        );
        assert_ne!(
            provider::prompt_cache_key("openai", "gpt-5", &first_conversation_id),
            provider::prompt_cache_key("openai", "gpt-5", &other_run_conversation_id)
        );
    }
}
