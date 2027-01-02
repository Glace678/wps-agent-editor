use super::*;

pub async fn run_multi_agent_task(
    context: AgentExecutionContext<'_>,
    agent_store: &AgentStore,
    request: AgentRunTaskRequest,
) -> AppResult<Vec<AgentTaskResult>> {
    let AgentExecutionContext {
        runtime,
        provider_store,
        files,
        window,
        run_id,
        instance_id,
        cancellation,
    } = context;
    let task = request.task.trim().to_owned();
    if task.is_empty() || task.chars().count() > MAX_TASK_CHARS {
        return Err(AppError::invalid(format!(
            "Task must contain between 1 and {MAX_TASK_CHARS} characters"
        )));
    }
    let all_agents = agent_store.list();
    let mut selected = Vec::new();
    for id in request.agent_ids {
        let id = id.trim();
        if id.is_empty() || selected.iter().any(|agent: &AgentConfig| agent.id == id) {
            continue;
        }
        let agent = all_agents
            .iter()
            .find(|agent| agent.id == id && agent.enabled)
            .cloned()
            .ok_or_else(|| {
                AppError::new(
                    codes::AGENT_UNAVAILABLE,
                    format!("Agent {id} is missing or disabled"),
                )
            })?;
        validate_agent(&agent)?;
        selected.push(agent);
    }
    if selected.len() < 2 {
        return Err(AppError::invalid(
            "Multi-agent tasks require at least two distinct enabled Agents",
        ));
    }
    let is_directed = collaboration_is_directed(request.mode);
    if !is_directed {
        validate_parallel_roster(&selected)?;
    }
    let root_id = request
        .root_agent_id
        .as_deref()
        .unwrap_or(&selected[0].id)
        .trim()
        .to_owned();
    let root = selected
        .iter()
        .find(|agent| agent.id == root_id)
        .cloned()
        .ok_or_else(|| AppError::invalid("rootAgentId must identify a selected Agent"))?;

    if is_directed {
        return run_directed_agent_task(context, task, selected, root).await;
    }

    let mut start = AgentCollaborationEvent::new(run_id, "run-start");
    start.content = Some(task.clone());
    runtime.emit_event(window, instance_id, &start)?;
    let mut created = AgentCollaborationEvent::new(run_id, "task-created");
    created.agent_id = Some(root.id.clone());
    created.agent_name = Some(root.name.clone());
    created.content = Some(task.clone());
    runtime.emit_event(window, instance_id, &created)?;

    let outcomes = execute_parallel_peers(
        runtime,
        window.label(),
        run_id,
        instance_id,
        &task,
        &selected,
        cancellation,
        MAX_PARALLEL_CONCURRENCY,
        |agent, prompt| async move {
            run_agent_chat(
                AgentExecutionContext {
                    runtime,
                    provider_store,
                    files,
                    window,
                    run_id,
                    instance_id,
                    cancellation,
                },
                AgentChatInput {
                    agent: &agent,
                    messages: vec![ChatMessage {
                        role: ChatRole::User,
                        content: prompt,
                        attachments: None,
                    }],
                    conversation_id: team_conversation_id(run_id, &agent.id),
                    allow_document_tools: true,
                    delegation: None,
                },
            )
            .await
        },
    )
    .await;

    // wps_06 B2: a single peer failure no longer cancels the whole run and
    // discards finished contributions. Failures (including peers stopped by
    // user cancellation) are recorded and the synthesis runs on whatever
    // succeeded; the shared token is cancelled only by the user's stop action.
    let (completed, detailed_failures) = collect_parallel_outcomes_detailed(&selected, outcomes);
    let failures: Vec<(String, String)> = detailed_failures
        .iter()
        .map(|failure| (failure.agent_id.clone(), failure.message.clone()))
        .collect();
    let user_cancelled = cancellation.is_cancelled();

    if user_cancelled {
        return emit_parallel_cancelled_outcome(
            runtime,
            window.label(),
            run_id,
            instance_id,
            completed,
            &failures,
        )
        .await;
    }

    if completed.is_empty() {
        let finalized = finalize_all_parallel_peers_failed(run_id, &detailed_failures);
        return emit_finalized_run_outcome(runtime, window.label(), run_id, instance_id, finalized)
            .await;
    }

    let results = completed;
    let context = build_fair_synthesis_context(&results, MAX_SHARED_CONTEXT_CHARS);
    for contributor in parallel_handoff_targets(&selected, &results, &root.id) {
        let mut handoff = AgentCollaborationEvent::new(run_id, "handoff");
        handoff.from_agent_id = Some(contributor.id.clone());
        handoff.from_agent_name = Some(contributor.name.clone());
        handoff.to_agent_id = Some(root.id.clone());
        handoff.to_agent_name = Some(root.name.clone());
        handoff.content = Some("Contribution delivered for final synthesis".to_owned());
        runtime.emit_event(window, instance_id, &handoff)?;
    }
    let synthesis_prompt = format!(
        "You are the lead Agent. Synthesize the independent contributions below into one accurate final answer for the original task. Resolve disagreements explicitly, do not invent evidence, and do not edit the document in this pass.\n\nOriginal task:\n{task}\n\nContributions:\n{context}"
    );
    let synthesis_result = run_agent_chat(
        AgentExecutionContext {
            runtime,
            provider_store,
            files,
            window,
            run_id,
            instance_id,
            cancellation,
        },
        AgentChatInput {
            agent: &root,
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: synthesis_prompt,
                attachments: None,
            }],
            conversation_id: team_conversation_id(run_id, &root.id),
            allow_document_tools: false,
            delegation: None,
        },
    )
    .await;
    let finalized = finalize_parallel_synthesis(
        run_id,
        &root,
        results,
        failures,
        synthesis_result,
        cancellation.is_cancelled(),
    )?;
    emit_finalized_run_outcome(runtime, window.label(), run_id, instance_id, finalized).await
}

const SYNTHESIS_TRUNCATION_MARKER: &str = "\n[... truncated for synthesis budget ...]";

fn allocate_synthesis_budgets(response_lengths: &[usize], total_budget: usize) -> Vec<usize> {
    let count = response_lengths.len();
    if count == 0 {
        return Vec::new();
    }
    let mut allocations = vec![None; count];
    let mut remaining_budget = total_budget;
    let mut unassigned = count;

    while unassigned > 0 {
        let fair_share = remaining_budget / unassigned;
        let mut newly_assigned = false;

        for (index, &len) in response_lengths.iter().enumerate() {
            if allocations[index].is_none() && len <= fair_share {
                allocations[index] = Some(len);
                remaining_budget = remaining_budget.saturating_sub(len);
                unassigned -= 1;
                newly_assigned = true;
            }
        }

        if !newly_assigned {
            let base = remaining_budget / unassigned;
            let mut extra = remaining_budget % unassigned;
            for slot in &mut allocations {
                if slot.is_none() {
                    let share = base + usize::from(extra > 0);
                    extra = extra.saturating_sub(1);
                    *slot = Some(share);
                }
            }
            break;
        }
    }

    allocations
        .into_iter()
        .map(Option::unwrap_or_default)
        .collect()
}

fn build_fair_synthesis_context(results: &[AgentTaskResult], max_total_chars: usize) -> String {
    if results.is_empty() || max_total_chars == 0 {
        return String::new();
    }

    let headers: Vec<String> = results
        .iter()
        .map(|result| {
            format!(
                "{} ({}/{}):\n",
                result.agent_name, result.provider_id, result.model
            )
        })
        .collect();
    let separator_chars = results.len().saturating_sub(1).saturating_mul(2);
    let total_overhead = headers.iter().fold(separator_chars, |acc, header| {
        acc.saturating_add(header.chars().count())
    });
    let response_budget = max_total_chars.saturating_sub(total_overhead);
    let response_lengths: Vec<usize> = results
        .iter()
        .map(|result| result.response.chars().count())
        .collect();
    let budgets = allocate_synthesis_budgets(&response_lengths, response_budget);
    let marker_chars = SYNTHESIS_TRUNCATION_MARKER.chars().count();

    let sections: Vec<String> = results
        .iter()
        .zip(headers.iter())
        .zip(response_lengths.iter().copied())
        .zip(budgets.iter().copied())
        .map(|(((result, header), response_len), budget)| {
            if response_len <= budget {
                format!("{header}{}", result.response)
            } else if budget >= marker_chars {
                let kept = truncate_chars(&result.response, budget.saturating_sub(marker_chars));
                format!("{header}{kept}{SYNTHESIS_TRUNCATION_MARKER}")
            } else {
                let marker = truncate_chars(SYNTHESIS_TRUNCATION_MARKER, budget);
                format!("{header}{marker}")
            }
        })
        .collect();

    let joined = sections.join("\n\n");
    if total_overhead > max_total_chars {
        truncate_chars(&joined, max_total_chars)
    } else {
        joined
    }
}

fn team_conversation_id(run_id: &str, agent_id: &str) -> String {
    format!("{run_id}:{agent_id}")
}

fn validate_parallel_roster(selected: &[AgentConfig]) -> AppResult<()> {
    if selected.len() < 2 {
        return Err(AppError::invalid(
            "Multi-agent tasks require at least two distinct enabled Agents",
        ));
    }
    if selected.len() > MAX_PARALLEL_AGENTS {
        return Err(AppError::invalid(format!(
            "Parallel multi-agent tasks support at most {MAX_PARALLEL_AGENTS} Agents"
        )));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn execute_parallel_peers<F, Fut>(
    runtime: &AgentRuntime,
    window_label: &str,
    run_id: &str,
    instance_id: u64,
    task: &str,
    selected: &[AgentConfig],
    cancellation: &CancellationToken,
    max_concurrency: usize,
    run_peer: F,
) -> Vec<(usize, AppResult<AgentTaskResult>)>
where
    F: Fn(AgentConfig, String) -> Fut + Copy,
    Fut: std::future::Future<Output = AppResult<AgentTaskResult>>,
{
    let concurrency = max_concurrency.max(1);
    let active_peers = selected.len().min(concurrency).max(1);
    runtime.set_stream_peer_count(run_id, instance_id, active_peers);

    let semaphore = Arc::new(tokio::sync::Semaphore::new(concurrency));
    let mut futures = FuturesUnordered::new();
    for (index, agent) in selected.iter().cloned().enumerate() {
        let semaphore = Arc::clone(&semaphore);
        let task = task.to_owned();
        futures.push(async move {
            let _permit = tokio::select! {
                biased;
                _ = cancellation.cancelled() => {
                    return (index, Err(provider::cancelled_error()));
                }
                permit = semaphore.acquire_owned() => {
                    match permit {
                        Ok(permit) => permit,
                        Err(_) => return (index, Err(provider::cancelled_error())),
                    }
                }
            };
            let mut assigned =
                AgentCollaborationEvent::new(run_id, "task-assigned").for_agent(&agent);
            assigned.content = Some(task.clone());
            if let Err(error) = runtime.emit_event_for_window(window_label, instance_id, &assigned)
            {
                return (index, Err(error));
            }
            let prompt = format!(
                "Work independently on this shared task from your assigned role. Return a complete contribution; use document tools only when the task requires a real edit.\n\n{task}"
            );
            let result = run_peer(agent, prompt).await;
            (index, result)
        });
    }

    let mut outcomes = Vec::with_capacity(selected.len());
    while let Some((index, result)) = futures.next().await {
        if let Err(ref error) = result {
            if error.code != codes::CANCELLED && !cancellation.is_cancelled() {
                let agent = &selected[index];
                let mut event = AgentCollaborationEvent::new(run_id, "error").for_agent(agent);
                event.error = Some(error.message.clone());
                if let Err(emit_error) =
                    runtime.emit_event_for_window(window_label, instance_id, &event)
                {
                    log::warn!(
                        "Failed to emit scoped peer error event for agent {} in run {run_id}: {}",
                        agent.id,
                        emit_error.message
                    );
                }
            }
        }
        outcomes.push((index, result));
    }

    runtime.set_stream_peer_count(run_id, instance_id, 1);
    outcomes
}

const MAX_PEER_FAILURE_SUMMARY_CHARS: usize = 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct ParallelPeerFailure {
    agent_id: String,
    code: String,
    message: String,
}

fn collect_parallel_outcomes_detailed(
    selected: &[AgentConfig],
    outcomes: Vec<(usize, AppResult<AgentTaskResult>)>,
) -> (Vec<AgentTaskResult>, Vec<ParallelPeerFailure>) {
    let mut results: Vec<Option<AgentTaskResult>> = vec![None; selected.len()];
    let mut failures: Vec<Option<ParallelPeerFailure>> = vec![None; selected.len()];
    for (index, result) in outcomes {
        match result {
            Ok(result) => results[index] = Some(result),
            Err(error) => {
                let agent_id = selected[index].id.clone();
                if error.code != codes::CANCELLED {
                    log::warn!(
                        "agent {agent_id} failed during parallel run: {}",
                        error.message
                    );
                }
                failures[index] = Some(ParallelPeerFailure {
                    agent_id,
                    code: error.code,
                    message: error.message,
                });
            }
        }
    }
    let completed = results.into_iter().flatten().collect();
    let ordered_failures = failures.into_iter().flatten().collect();
    (completed, ordered_failures)
}

#[cfg(test)]
fn collect_parallel_outcomes(
    selected: &[AgentConfig],
    outcomes: Vec<(usize, AppResult<AgentTaskResult>)>,
) -> (Vec<AgentTaskResult>, Vec<(String, String)>) {
    let (completed, failures) = collect_parallel_outcomes_detailed(selected, outcomes);
    let pairs = failures
        .into_iter()
        .map(|failure| (failure.agent_id, failure.message))
        .collect();
    (completed, pairs)
}

async fn emit_parallel_cancelled_outcome(
    runtime: &AgentRuntime,
    window_label: &str,
    run_id: &str,
    instance_id: u64,
    completed: Vec<AgentTaskResult>,
    failures: &[(String, String)],
) -> AppResult<Vec<AgentTaskResult>> {
    // Deliver the contributions that finished before the stop instead of
    // dropping them; the missing peers are listed as failures.
    // Do NOT reuse `emit_finalized_run_outcome` here: it converts an emit
    // failure into `Err(emit_error)`, which would discard `completed` when
    // cancellation races with window disconnect or send timeout.
    match build_parallel_terminal_event(run_id, "run-cancelled", &completed, failures) {
        Ok(cancelled_event) => {
            if let Err(emit_error) = runtime
                .emit_terminal_event_for_window(window_label, instance_id, &cancelled_event)
                .await
            {
                log::warn!(
                    "Failed to emit run-cancelled event for run {run_id}: {}",
                    emit_error.message
                );
            }
        }
        Err(build_error) => {
            log::warn!(
                "Failed to build run-cancelled event for run {run_id}: {}",
                build_error.message
            );
        }
    }
    Ok(completed)
}

fn finalize_all_parallel_peers_failed(
    run_id: &str,
    failures: &[ParallelPeerFailure],
) -> FinalizedRunOutcome {
    let peer_failures_json: Vec<Value> = failures
        .iter()
        .map(|failure| {
            let truncated = truncate_chars(&failure.message, MAX_PEER_FAILURE_SUMMARY_CHARS);
            json!({
                "agentId": failure.agent_id,
                "code": failure.code,
                "message": truncated,
                "error": truncated,
            })
        })
        .collect();
    let summary = failures
        .iter()
        .map(|failure| {
            let truncated = truncate_chars(&failure.message, MAX_PEER_FAILURE_SUMMARY_CHARS);
            format!("{} [{}]: {}", failure.agent_id, failure.code, truncated)
        })
        .collect::<Vec<_>>()
        .join("; ");
    let error_message = if summary.is_empty() {
        "All Agent tasks failed".to_owned()
    } else {
        format!("All Agent tasks failed: {summary}")
    };
    let details = json!({
        "peerFailures": peer_failures_json,
    });
    let error = AppError::new(codes::AGENT_COLLABORATION_FAILED, error_message)
        .with_details(details.clone());

    let failure_pairs: Vec<(String, String)> = failures
        .iter()
        .map(|failure| (failure.agent_id.clone(), failure.message.clone()))
        .collect();
    let mut terminal_event = AgentCollaborationEvent::new(run_id, "error");
    terminal_event.error = Some(error.message.clone());
    terminal_event.result = Some(json!({
        "code": error.code,
        "details": details,
    }));
    if let Ok(content) = build_run_complete_content(&[], &[], &failure_pairs) {
        terminal_event.content = Some(content);
    }

    FinalizedRunOutcome {
        result: Err(error),
        terminal_event,
    }
}

fn parallel_handoff_targets<'a>(
    selected: &'a [AgentConfig],
    results: &[AgentTaskResult],
    root_id: &str,
) -> Vec<&'a AgentConfig> {
    let succeeded_ids: HashSet<&str> = results
        .iter()
        .map(|result| result.agent_id.as_str())
        .collect();
    selected
        .iter()
        .filter(|agent| agent.id != root_id && succeeded_ids.contains(agent.id.as_str()))
        .collect()
}

fn build_parallel_terminal_event(
    run_id: &str,
    event_type: &str,
    results: &[AgentTaskResult],
    failures: &[(String, String)],
) -> AppResult<AgentCollaborationEvent> {
    let mut event = AgentCollaborationEvent::new(run_id, event_type);
    event.content = Some(build_run_complete_content(results, &[], failures)?);
    Ok(event)
}

fn finalize_parallel_synthesis(
    run_id: &str,
    root: &AgentConfig,
    mut results: Vec<AgentTaskResult>,
    mut failures: Vec<(String, String)>,
    synthesis_result: AppResult<AgentTaskResult>,
    is_cancelled: bool,
) -> AppResult<FinalizedRunOutcome> {
    match synthesis_result {
        Ok(synthesis) => {
            // wps_06 E2: the synthesis is its own invocation, so append it as a
            // separate per-invocation record instead of folding its usage into the
            // root's work result while replacing the response text.
            results.push(synthesis);
            let event_type = if is_cancelled {
                "run-cancelled"
            } else {
                "run-complete"
            };
            let terminal_event =
                build_parallel_terminal_event(run_id, event_type, &results, &failures)?;
            Ok(FinalizedRunOutcome {
                result: Ok(results),
                terminal_event,
            })
        }
        Err(error) if error.code == codes::CANCELLED || is_cancelled => {
            failures.push((root.id.clone(), error.message));
            let cancelled =
                build_parallel_terminal_event(run_id, "run-cancelled", &results, &failures)?;
            Ok(FinalizedRunOutcome {
                result: Ok(results),
                terminal_event: cancelled,
            })
        }
        Err(mut error) => {
            let synthesis_error_message = error.message.clone();
            let mut all_failures = failures.clone();
            all_failures.push((root.id.clone(), synthesis_error_message.clone()));

            if !failures.is_empty() {
                let peer_summary = failures
                    .iter()
                    .map(|(agent_id, message)| format!("{agent_id}: {message}"))
                    .collect::<Vec<_>>()
                    .join("; ");
                error.message =
                    format!("{synthesis_error_message} (earlier peer failures: {peer_summary})");
                let peer_failures_json = failures
                    .iter()
                    .map(|(agent_id, message)| {
                        json!({
                            "agentId": agent_id,
                            "error": truncate_chars(message, 1024),
                        })
                    })
                    .collect::<Vec<_>>();
                let mut detail_map = Map::new();
                detail_map.insert("synthesisError".to_owned(), json!(synthesis_error_message));
                detail_map.insert("peerFailures".to_owned(), Value::Array(peer_failures_json));
                if let Some(existing_details) = error.details.take() {
                    detail_map.insert("causeDetails".to_owned(), existing_details);
                }
                error = error.with_details(Value::Object(detail_map));
            }

            let mut terminal_event = AgentCollaborationEvent::new(run_id, "error").for_agent(root);
            terminal_event.error = Some(error.message.clone());
            if let Ok(content) = build_run_complete_content(&results, &[], &all_failures) {
                terminal_event.content = Some(content);
            }
            Ok(FinalizedRunOutcome {
                result: Err(error),
                terminal_event,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn test_result(agent: &AgentConfig, response: &str) -> AgentTaskResult {
        AgentTaskResult::from_agent(
            agent,
            format!("inv-{}", agent.id),
            response.to_owned(),
            Vec::new(),
            AgentCacheUsage::default(),
        )
    }

    #[test]
    fn parallel_handoff_targets_only_include_succeeded_non_root_peers() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let peer_b = test_agent("peer-b", "Peer B");
        let selected = vec![root.clone(), peer_a.clone(), peer_b.clone()];
        let results = vec![
            test_result(&root, "root contribution"),
            test_result(&peer_a, "peer-a contribution"),
        ];

        let targets = parallel_handoff_targets(&selected, &results, &root.id);
        let target_ids: Vec<&str> = targets.iter().map(|agent| agent.id.as_str()).collect();
        assert_eq!(target_ids, vec!["peer-a"]);
        assert!(!target_ids.contains(&"peer-b"));
        assert!(!target_ids.contains(&"root"));
    }

    #[test]
    fn parallel_cancellation_records_cancelled_peers_in_failures() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let peer_b = test_agent("peer-b", "Peer B");
        let selected = vec![root.clone(), peer_a.clone(), peer_b.clone()];

        let cancel_error = provider::cancelled_error();
        let cancel_message = cancel_error.message.clone();
        let (completed, failures) = collect_parallel_outcomes(
            &selected,
            vec![
                (0, Ok(test_result(&root, "root contribution"))),
                (1, Ok(test_result(&peer_a, "peer-a contribution"))),
                (2, Err(cancel_error)),
            ],
        );

        assert_eq!(completed.len(), 2);
        assert_eq!(
            failures,
            vec![("peer-b".to_owned(), cancel_message.clone())]
        );

        let event =
            build_parallel_terminal_event("run-1", "run-cancelled", &completed, &failures).unwrap();
        assert_eq!(event.event_type, "run-cancelled");
        let payload: Value = serde_json::from_str(event.content.as_deref().unwrap()).unwrap();
        let failure_entries = payload["failures"].as_array().unwrap();
        assert_eq!(failure_entries.len(), 1);
        assert_eq!(failure_entries[0]["agentId"], "peer-b");
        assert_eq!(failure_entries[0]["error"], cancel_message);
        assert_eq!(payload["results"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn synthesis_cancellation_preserves_completed_peer_results() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let completed = vec![
            test_result(&root, "root contribution"),
            test_result(&peer_a, "peer-a contribution"),
        ];
        let cancel_error = provider::cancelled_error();
        let cancel_message = cancel_error.message.clone();

        let finalized = finalize_parallel_synthesis(
            "run-2",
            &root,
            completed,
            Vec::new(),
            Err(cancel_error),
            true,
        )
        .unwrap();
        let returned = finalized.result.unwrap();
        let event = finalized.terminal_event;

        assert_eq!(event.event_type, "run-cancelled");
        assert_eq!(returned.len(), 2);
        assert_eq!(returned[0].agent_id, "root");
        assert_eq!(returned[1].agent_id, "peer-a");

        let payload: Value = serde_json::from_str(event.content.as_deref().unwrap()).unwrap();
        assert_eq!(payload["results"].as_array().unwrap().len(), 2);
        let failure_entries = payload["failures"].as_array().unwrap();
        assert_eq!(failure_entries.len(), 1);
        assert_eq!(failure_entries[0]["agentId"], "root");
        assert_eq!(failure_entries[0]["error"], cancel_message);
    }

    #[test]
    fn synthesis_ok_while_cancelled_emits_run_cancelled() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let completed = vec![test_result(&peer_a, "peer-a contribution")];
        let synthesis = test_result(&root, "final synthesis right as cancel fired");

        let finalized = finalize_parallel_synthesis(
            "run-2-ok-cancel",
            &root,
            completed,
            Vec::new(),
            Ok(synthesis),
            true,
        )
        .unwrap();
        let returned = finalized.result.unwrap();
        let event = finalized.terminal_event;

        assert_eq!(event.event_type, "run-cancelled");
        assert_eq!(returned.len(), 2);
        assert_eq!(returned[0].agent_id, "peer-a");
        assert_eq!(returned[1].agent_id, "root");

        let payload: Value = serde_json::from_str(event.content.as_deref().unwrap()).unwrap();
        assert_eq!(payload["results"].as_array().unwrap().len(), 2);
        assert!(payload["failures"].as_array().unwrap().is_empty());
    }

    #[test]
    fn synthesis_non_cancelled_error_still_propagates() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let completed = vec![test_result(&peer_a, "peer-a contribution")];
        let provider_error = AppError::new(codes::PROVIDER_ERROR, "upstream 500");

        let finalized = finalize_parallel_synthesis(
            "run-3",
            &root,
            completed,
            Vec::new(),
            Err(provider_error),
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

    #[test]
    fn team_conversation_id_unifies_work_and_synthesis_prompt_cache_keys() {
        let root = test_agent("root", "Root");
        let peer = test_agent("peer-a", "Peer A");
        let run_id = "run-cache-1";

        let work_conversation_id = team_conversation_id(run_id, &root.id);
        let synthesis_conversation_id = team_conversation_id(run_id, &root.id);
        let peer_conversation_id = team_conversation_id(run_id, &peer.id);

        assert_eq!(work_conversation_id, "run-cache-1:root");
        assert_eq!(work_conversation_id, synthesis_conversation_id);
        assert_eq!(
            provider::prompt_cache_key("openai", "gpt-5", &work_conversation_id),
            provider::prompt_cache_key("openai", "gpt-5", &synthesis_conversation_id)
        );
        assert_ne!(
            provider::prompt_cache_key("openai", "gpt-5", &work_conversation_id),
            provider::prompt_cache_key("openai", "gpt-5", &peer_conversation_id)
        );
    }

    #[test]
    fn parallel_roster_validation_enforces_min_and_max_bounds() {
        let one = vec![test_agent("a1", "A1")];
        assert_eq!(
            validate_parallel_roster(&one).unwrap_err().code,
            codes::INVALID_ARGUMENT
        );

        let at_max: Vec<AgentConfig> = (0..MAX_PARALLEL_AGENTS)
            .map(|i| test_agent(&format!("a{i}"), &format!("Agent {i}")))
            .collect();
        assert!(validate_parallel_roster(&at_max).is_ok());

        let over_max: Vec<AgentConfig> = (0..=MAX_PARALLEL_AGENTS)
            .map(|i| test_agent(&format!("a{i}"), &format!("Agent {i}")))
            .collect();
        let err = validate_parallel_roster(&over_max).unwrap_err();
        assert_eq!(err.code, codes::INVALID_ARGUMENT);
        assert!(err.message.contains(&MAX_PARALLEL_AGENTS.to_string()));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn parallel_peers_enforce_semaphore_concurrency_and_lazy_assignment() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tauri::ipc::InvokeResponseBody;

        let runtime = AgentRuntime::default();
        let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
        let delivered_clone = Arc::clone(&delivered);
        let channel = Channel::new(move |body| {
            let parsed = match body {
                InvokeResponseBody::Json(json) => serde_json::from_str(&json).unwrap(),
                InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes).unwrap(),
            };
            delivered_clone.lock().push(parsed);
            Ok(())
        });

        let run = runtime
            .begin_run("run-parallel-sem", "main", channel)
            .unwrap();
        let selected: Vec<AgentConfig> = (0..10)
            .map(|i| test_agent(&format!("peer-{i}"), &format!("Peer {i}")))
            .collect();

        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak_in_flight = Arc::new(AtomicUsize::new(0));
        let wave_counter = Arc::new(AtomicUsize::new(0));
        let first_wave_barrier = Arc::new(tokio::sync::Barrier::new(MAX_PARALLEL_CONCURRENCY));
        let wave_release = Arc::new(tokio::sync::Notify::new());
        let assigned_during_first_wave = Arc::new(AtomicUsize::new(0));
        let in_flight_ref = &in_flight;
        let peak_ref = &peak_in_flight;
        let wave_counter_ref = &wave_counter;
        let barrier_ref = &first_wave_barrier;
        let release_ref = &wave_release;
        let delivered_ref = &delivered;
        let assigned_wave_ref = &assigned_during_first_wave;

        let outcomes = execute_parallel_peers(
            &runtime,
            "main",
            run.run_id(),
            run.instance_id(),
            "shared task",
            &selected,
            run.cancellation(),
            MAX_PARALLEL_CONCURRENCY,
            |agent, _prompt| async move {
                let current = in_flight_ref.fetch_add(1, Ordering::SeqCst) + 1;
                peak_ref.fetch_max(current, Ordering::SeqCst);
                if wave_counter_ref.fetch_add(1, Ordering::SeqCst) < MAX_PARALLEL_CONCURRENCY {
                    let wait_res = barrier_ref.wait().await;
                    if wait_res.is_leader() {
                        // Give the forwarder a moment to deliver any queued frames while
                        // all MAX_PARALLEL_CONCURRENCY permits are held.
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        let count = delivered_ref
                            .lock()
                            .iter()
                            .filter(|frame| frame["type"] == "task-assigned")
                            .count();
                        assigned_wave_ref.store(count, Ordering::SeqCst);
                        release_ref.notify_waiters();
                    } else {
                        release_ref.notified().await;
                    }
                } else {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                in_flight_ref.fetch_sub(1, Ordering::SeqCst);
                Ok(test_result(&agent, "done"))
            },
        )
        .await;

        run.finish().await;

        assert_eq!(outcomes.len(), 10);
        assert!(outcomes.iter().all(|(_, res)| res.is_ok()));
        assert_eq!(
            peak_in_flight.load(Ordering::SeqCst),
            MAX_PARALLEL_CONCURRENCY
        );
        assert!(
            assigned_during_first_wave.load(Ordering::SeqCst) <= MAX_PARALLEL_CONCURRENCY,
            "expected lazy task-assigned emission (<= {MAX_PARALLEL_CONCURRENCY} during first wave), got {}",
            assigned_during_first_wave.load(Ordering::SeqCst)
        );

        let frames = delivered.lock().clone();
        let assigned_count = frames
            .iter()
            .filter(|frame| frame["type"] == "task-assigned")
            .count();
        assert_eq!(assigned_count, 10);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn parallel_peer_failure_emits_scoped_error_without_cancelling_siblings() {
        use tauri::ipc::InvokeResponseBody;

        let runtime = AgentRuntime::default();
        let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
        let delivered_clone = Arc::clone(&delivered);
        let channel = Channel::new(move |body| {
            let parsed = match body {
                InvokeResponseBody::Json(json) => serde_json::from_str(&json).unwrap(),
                InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes).unwrap(),
            };
            delivered_clone.lock().push(parsed);
            Ok(())
        });

        let run = runtime.begin_run("run-peer-err", "main", channel).unwrap();
        let selected = vec![
            test_agent("peer-ok", "Peer OK"),
            test_agent("peer-fail", "Peer Fail"),
            test_agent("peer-cancel", "Peer Cancel"),
        ];

        let outcomes = execute_parallel_peers(
            &runtime,
            "main",
            run.run_id(),
            run.instance_id(),
            "shared task",
            &selected,
            run.cancellation(),
            MAX_PARALLEL_CONCURRENCY,
            |agent, _prompt| async move {
                match agent.id.as_str() {
                    "peer-fail" => Err(AppError::new(codes::PROVIDER_ERROR, "upstream 502")),
                    "peer-cancel" => Err(provider::cancelled_error()),
                    _ => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        Ok(test_result(&agent, "healthy output"))
                    }
                }
            },
        )
        .await;

        run.finish().await;

        let (completed, failures) = collect_parallel_outcomes(&selected, outcomes);
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].agent_id, "peer-ok");
        assert_eq!(failures.len(), 2);

        let frames = delivered.lock().clone();
        let error_frames: Vec<&Value> = frames
            .iter()
            .filter(|frame| frame["type"] == "error")
            .collect();
        // Only the non-cancelled failure emits a scoped error event.
        assert_eq!(error_frames.len(), 1);
        assert_eq!(error_frames[0]["agentId"], "peer-fail");
        assert_eq!(error_frames[0]["agentName"], "Peer Fail");
        assert_eq!(error_frames[0]["error"], "upstream 502");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn synthesis_failure_preserves_peer_failures_and_emits_scoped_error() {
        use tauri::ipc::InvokeResponseBody;

        let runtime = AgentRuntime::default();
        let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
        let delivered_clone = Arc::clone(&delivered);
        let channel = Channel::new(move |body| {
            let parsed = match body {
                InvokeResponseBody::Json(json) => serde_json::from_str(&json).unwrap(),
                InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes).unwrap(),
            };
            delivered_clone.lock().push(parsed);
            Ok(())
        });

        let run = runtime.begin_run("run-synth-err", "main", channel).unwrap();
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let completed = vec![test_result(&peer_a, "peer-a contribution")];
        let earlier_failures = vec![("peer-b".to_owned(), "provider timeout".to_owned())];
        let synthesis_err = AppError::new(codes::PROVIDER_ERROR, "synthesis 503");

        let finalized = finalize_parallel_synthesis(
            run.run_id(),
            &root,
            completed,
            earlier_failures,
            Err(synthesis_err),
            false,
        )
        .unwrap();
        let err = emit_finalized_run_outcome(
            &runtime,
            "main",
            run.run_id(),
            run.instance_id(),
            finalized,
        )
        .await
        .unwrap_err();

        assert!(
            runtime.has_emitted_run_terminal_event(run.run_id(), run.instance_id()),
            "blocking terminal error emission must record run_terminal_emitted"
        );
        // Simulate agents_run_task fallback handler: must NOT emit a second error frame.
        runtime
            .emit_fallback_error_for_window("main", run.run_id(), run.instance_id(), &err)
            .await;

        run.finish().await;

        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert!(err.message.contains("synthesis 503"));
        assert!(err.message.contains("peer-b"));
        assert!(err.message.contains("provider timeout"));
        let details = err.details.as_ref().expect("details should be populated");
        assert_eq!(details["synthesisError"], "synthesis 503");
        let peer_failures = details["peerFailures"].as_array().unwrap();
        assert_eq!(peer_failures.len(), 1);
        assert_eq!(peer_failures[0]["agentId"], "peer-b");
        assert_eq!(peer_failures[0]["error"], "provider timeout");

        let frames = delivered.lock().clone();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["type"], "error");
        assert_eq!(frames[0]["agentId"], "root");
        assert_eq!(frames[0]["agentName"], "Root");
        assert!(frames[0]["error"]
            .as_str()
            .unwrap()
            .contains("synthesis 503"));
        assert!(frames[0]["error"].as_str().unwrap().contains("peer-b"));
        let content: Value = serde_json::from_str(frames[0]["content"].as_str().unwrap()).unwrap();
        let event_results = content["results"].as_array().unwrap();
        assert_eq!(event_results.len(), 1);
        assert_eq!(event_results[0]["agentId"], "peer-a");
        assert_eq!(event_results[0]["response"], "peer-a contribution");
        let event_failures = content["failures"].as_array().unwrap();
        assert_eq!(event_failures.len(), 2);
        assert_eq!(event_failures[0]["agentId"], "peer-b");
        assert_eq!(event_failures[1]["agentId"], "root");
    }

    #[test]
    fn fair_synthesis_context_prevents_starvation_and_reallocates_surplus() {
        let peer_1 = test_agent("peer-1", "Peer 1");
        let peer_2 = test_agent("peer-2", "Peer 2");
        let peer_3 = test_agent("peer-3", "Peer 3");

        let long_response = "A".repeat(70_000);
        let peer_2_response = format!("PEER2_START_{}_PEER2_END", "b".repeat(478));
        let peer_3_response = format!("PEER3_START_{}_PEER3_END", "c".repeat(478));
        assert_eq!(peer_2_response.chars().count(), 500);
        assert_eq!(peer_3_response.chars().count(), 500);

        let results = vec![
            test_result(&peer_1, &long_response),
            test_result(&peer_2, &peer_2_response),
            test_result(&peer_3, &peer_3_response),
        ];

        let context = build_fair_synthesis_context(&results, MAX_SHARED_CONTEXT_CHARS);

        assert!(
            context.chars().count() <= MAX_SHARED_CONTEXT_CHARS,
            "context exceeded MAX_SHARED_CONTEXT_CHARS: {}",
            context.chars().count()
        );
        assert!(
            context.contains(&peer_2_response),
            "Peer 2 short contribution must be preserved 100%"
        );
        assert!(
            context.contains(&peer_3_response),
            "Peer 3 short contribution must be preserved 100%"
        );
        assert!(
            context.contains(SYNTHESIS_TRUNCATION_MARKER),
            "Oversized Peer 1 contribution must carry explicit truncation marker"
        );
        let sections: Vec<&str> = context.split("\n\n").collect();
        assert_eq!(sections.len(), 3);
        // Peer 1 should absorb the unused surplus from Peer 2 and Peer 3 (> 60_000 chars).
        assert!(
            sections[0].chars().count() > 60_000,
            "Peer 1 should absorb reclaimed surplus, got {} chars",
            sections[0].chars().count()
        );
        assert!(!sections[1].contains(SYNTHESIS_TRUNCATION_MARKER));
        assert!(!sections[2].contains(SYNTHESIS_TRUNCATION_MARKER));
    }

    #[test]
    fn fair_synthesis_context_splits_equally_when_all_peers_exceed_quota() {
        let peers: Vec<AgentConfig> = (1..=4)
            .map(|idx| test_agent(&format!("peer-{idx}"), &format!("Peer {idx}")))
            .collect();
        let results: Vec<AgentTaskResult> = peers
            .iter()
            .enumerate()
            .map(|(idx, agent)| {
                let marker = format!("PEER_{}_UNIQUE_", idx + 1);
                let filler_char = (b'a' + idx as u8) as char;
                let body = format!(
                    "{marker}{}",
                    filler_char
                        .to_string()
                        .repeat(40_000 - marker.chars().count())
                );
                test_result(agent, &body)
            })
            .collect();

        let context = build_fair_synthesis_context(&results, MAX_SHARED_CONTEXT_CHARS);
        assert!(context.chars().count() <= MAX_SHARED_CONTEXT_CHARS);

        let sections: Vec<&str> = context.split("\n\n").collect();
        assert_eq!(sections.len(), 4);
        let expected_quarter = MAX_SHARED_CONTEXT_CHARS / 4;
        for (idx, section) in sections.iter().enumerate() {
            let marker = format!("PEER_{}_UNIQUE_", idx + 1);
            assert!(
                section.contains(&marker),
                "Peer {} content missing from synthesis context",
                idx + 1
            );
            assert!(
                section.contains(SYNTHESIS_TRUNCATION_MARKER),
                "Peer {} should carry truncation marker",
                idx + 1
            );
            let len = section.chars().count();
            assert!(
                len.abs_diff(expected_quarter) <= 64,
                "Peer {} expected ~{expected_quarter} chars, got {len}",
                idx + 1
            );
        }
    }

    #[test]
    fn fair_synthesis_context_handles_utf8_and_max_parallel_overhead_safely() {
        let cjk_peer_1 = test_agent("cjk-1", "中文成员甲");
        let cjk_peer_2 = test_agent("cjk-2", "中文成员乙");
        let results = vec![
            test_result(&cjk_peer_1, &"汉".repeat(500)),
            test_result(&cjk_peer_2, &"字".repeat(50)),
        ];
        let context = build_fair_synthesis_context(&results, 200);
        assert!(context.chars().count() <= 200);
        assert!(context.contains(&"字".repeat(50)));
        assert!(context.contains(SYNTHESIS_TRUNCATION_MARKER));

        // 16 peers (MAX_PARALLEL_AGENTS) with tight budget where header overhead exceeds budget.
        let many_results: Vec<AgentTaskResult> = (0..MAX_PARALLEL_AGENTS)
            .map(|idx| {
                let agent = test_agent(
                    &format!("agent-{idx}"),
                    &format!("VeryLongAgentNameWith中文-{idx}"),
                );
                test_result(&agent, &"x".repeat(100))
            })
            .collect();
        let tight = build_fair_synthesis_context(&many_results, 64);
        assert!(tight.chars().count() <= 64);
    }

    #[test]
    fn synthesis_success_respects_is_cancelled_flag() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");

        let cancelled = finalize_parallel_synthesis(
            "run-cancel-race",
            &root,
            vec![test_result(&peer_a, "peer-a contribution")],
            Vec::new(),
            Ok(test_result(&root, "synthesized answer")),
            true,
        )
        .unwrap();
        assert_eq!(cancelled.terminal_event.event_type, "run-cancelled");
        assert_eq!(cancelled.result.unwrap().len(), 2);

        let complete = finalize_parallel_synthesis(
            "run-complete-ok",
            &root,
            vec![test_result(&peer_a, "peer-a contribution")],
            Vec::new(),
            Ok(test_result(&root, "synthesized answer")),
            false,
        )
        .unwrap();
        assert_eq!(complete.terminal_event.event_type, "run-complete");
        assert_eq!(complete.result.unwrap().len(), 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn all_parallel_peers_failed_aggregates_peer_failures_in_selected_order() {
        use tauri::ipc::InvokeResponseBody;

        let runtime = AgentRuntime::default();
        let delivered = Arc::new(Mutex::new(Vec::<Value>::new()));
        let delivered_clone = Arc::clone(&delivered);
        let channel = Channel::new(move |body| {
            let parsed = match body {
                InvokeResponseBody::Json(json) => serde_json::from_str(&json).unwrap(),
                InvokeResponseBody::Raw(bytes) => serde_json::from_slice(&bytes).unwrap(),
            };
            delivered_clone.lock().push(parsed);
            Ok(())
        });

        let run = runtime
            .begin_run("run-all-peers-failed", "main", channel)
            .unwrap();
        let selected = vec![
            test_agent("peer-alpha", "Peer Alpha"),
            test_agent("peer-beta", "Peer Beta"),
            test_agent("peer-gamma", "Peer Gamma"),
        ];
        let oversized_beta_message = format!("BETA_PREFIX_{}", "x".repeat(2048));
        let oversized_beta_ref = oversized_beta_message.as_str();

        let outcomes = execute_parallel_peers(
            &runtime,
            "main",
            run.run_id(),
            run.instance_id(),
            "shared task",
            &selected,
            run.cancellation(),
            MAX_PARALLEL_CONCURRENCY,
            |agent, _prompt| async move {
                match agent.id.as_str() {
                    // Complete intentionally out of selected order: gamma -> alpha -> beta.
                    "peer-gamma" => Err(AppError::new(
                        codes::PROVIDER_TIMEOUT,
                        "gamma request timed out",
                    )),
                    "peer-alpha" => {
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        Err(AppError::new(codes::PROVIDER_ERROR, "alpha upstream 502"))
                    }
                    _ => {
                        tokio::time::sleep(Duration::from_millis(30)).await;
                        Err(AppError::new(
                            codes::PROVIDER_HTTP_ERROR,
                            oversized_beta_ref.to_owned(),
                        ))
                    }
                }
            },
        )
        .await;

        let (completed, detailed_failures) =
            collect_parallel_outcomes_detailed(&selected, outcomes);
        assert!(completed.is_empty());
        assert_eq!(detailed_failures.len(), 3);

        let finalized = finalize_all_parallel_peers_failed(run.run_id(), &detailed_failures);
        let err = emit_finalized_run_outcome(
            &runtime,
            "main",
            run.run_id(),
            run.instance_id(),
            finalized,
        )
        .await
        .unwrap_err();

        assert!(
            runtime.has_emitted_run_terminal_event(run.run_id(), run.instance_id()),
            "all-peers-failed terminal error emission must record run_terminal_emitted"
        );
        // Simulate agents_run_task fallback handler: must NOT emit a second run-level error.
        runtime
            .emit_fallback_error_for_window("main", run.run_id(), run.instance_id(), &err)
            .await;

        run.finish().await;

        // Verify returned AppError carries deterministic selected-order peerFailures.
        assert_eq!(err.code, codes::AGENT_COLLABORATION_FAILED);
        let details = err.details.as_ref().expect("details should be populated");
        let peer_failures = details["peerFailures"].as_array().unwrap();
        assert_eq!(peer_failures.len(), 3);

        assert_eq!(peer_failures[0]["agentId"], "peer-alpha");
        assert_eq!(peer_failures[0]["code"], codes::PROVIDER_ERROR);
        assert_eq!(peer_failures[0]["message"], "alpha upstream 502");

        assert_eq!(peer_failures[1]["agentId"], "peer-beta");
        assert_eq!(peer_failures[1]["code"], codes::PROVIDER_HTTP_ERROR);
        let beta_reported = peer_failures[1]["message"].as_str().unwrap();
        assert!(beta_reported.starts_with("BETA_PREFIX_"));
        assert_eq!(
            beta_reported.chars().count(),
            MAX_PEER_FAILURE_SUMMARY_CHARS
        );

        assert_eq!(peer_failures[2]["agentId"], "peer-gamma");
        assert_eq!(peer_failures[2]["code"], codes::PROVIDER_TIMEOUT);
        assert_eq!(peer_failures[2]["message"], "gamma request timed out");

        // Verify error summary order matches selected order.
        let alpha_pos = err.message.find("peer-alpha").unwrap();
        let beta_pos = err.message.find("peer-beta").unwrap();
        let gamma_pos = err.message.find("peer-gamma").unwrap();
        assert!(alpha_pos < beta_pos && beta_pos < gamma_pos);

        // Verify emitted run-level terminal error frame carries structured details.peerFailures.
        let frames = delivered.lock().clone();
        let run_level_errors: Vec<&Value> = frames
            .iter()
            .filter(|frame| frame["type"] == "error" && frame.get("agentId").is_none())
            .collect();
        assert_eq!(
            run_level_errors.len(),
            1,
            "expected exactly one run-level terminal error event"
        );
        let terminal = run_level_errors[0];
        assert_eq!(terminal["error"], err.message);
        let event_peer_failures = terminal["result"]["details"]["peerFailures"]
            .as_array()
            .unwrap();
        assert_eq!(event_peer_failures, peer_failures);

        let content: Value = serde_json::from_str(terminal["content"].as_str().unwrap()).unwrap();
        let content_failures = content["failures"].as_array().unwrap();
        assert_eq!(content_failures.len(), 3);
        assert_eq!(content_failures[0]["agentId"], "peer-alpha");
        assert_eq!(content_failures[1]["agentId"], "peer-beta");
        assert_eq!(content_failures[2]["agentId"], "peer-gamma");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn user_cancelled_preserves_completed_contributions_when_terminal_emit_disconnects() {
        let runtime = AgentRuntime::default();
        let channel = Channel::new(|_body| Ok(()));
        let run = runtime
            .begin_run("run-cancel-disconnect", "main", channel)
            .unwrap();
        let run_id = run.run_id().to_owned();
        let instance_id = run.instance_id();

        let peer_done = test_agent("peer-done", "Peer Done");
        let peer_cancelled = test_agent("peer-cancelled", "Peer Cancelled");
        let completed = vec![test_result(&peer_done, "finished contribution before stop")];
        let failures = vec![(
            peer_cancelled.id.clone(),
            provider::cancelled_error().message,
        )];

        // Simulate window disconnect / run expiration before emitting run-cancelled.
        run.finish().await;

        let preserved = emit_parallel_cancelled_outcome(
            &runtime,
            "main",
            &run_id,
            instance_id,
            completed,
            &failures,
        )
        .await
        .expect("cancel disconnect must preserve completed contributions instead of returning AGENT_RUN_EXPIRED");

        assert_eq!(preserved.len(), 1);
        assert_eq!(preserved[0].agent_id, "peer-done");
        assert_eq!(preserved[0].response, "finished contribution before stop");

        // Edge case: empty completed list on cancel disconnect still returns Ok(vec![]).
        let preserved_empty = emit_parallel_cancelled_outcome(
            &runtime,
            "main",
            &run_id,
            instance_id,
            Vec::new(),
            &failures,
        )
        .await
        .expect("cancel disconnect with empty completed list must return Ok(vec![])");
        assert!(preserved_empty.is_empty());
    }
}
