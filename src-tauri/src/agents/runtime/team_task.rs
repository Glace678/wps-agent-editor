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

    if collaboration_is_directed(request.mode) {
        return run_directed_agent_task(context, task, selected, root).await;
    }

    let mut start = AgentCollaborationEvent::new(run_id, "run-start");
    start.content = Some(task.clone());
    runtime.emit_event(window, &start)?;
    let mut created = AgentCollaborationEvent::new(run_id, "task-created");
    created.agent_id = Some(root.id.clone());
    created.agent_name = Some(root.name.clone());
    created.content = Some(task.clone());
    runtime.emit_event(window, &created)?;

    let mut futures = FuturesUnordered::new();
    for (index, agent) in selected.iter().cloned().enumerate() {
        let mut assigned = AgentCollaborationEvent::new(run_id, "task-assigned").for_agent(&agent);
        assigned.content = Some(task.clone());
        runtime.emit_event(window, &assigned)?;
        let prompt = format!(
            "Work independently on this shared task from your assigned role. Return a complete contribution; use document tools only when the task requires a real edit.\n\n{task}"
        );
        futures.push(async move {
            let result = run_agent_chat(
                AgentExecutionContext {
                    runtime,
                    provider_store,
                    files,
                    window,
                    run_id,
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
            .await;
            (index, result)
        });
    }

    let mut outcomes = Vec::with_capacity(selected.len());
    while let Some(outcome) = futures.next().await {
        outcomes.push(outcome);
    }

    // wps_06 B2: a single peer failure no longer cancels the whole run and
    // discards finished contributions. Failures (including peers stopped by
    // user cancellation) are recorded and the synthesis runs on whatever
    // succeeded; the shared token is cancelled only by the user's stop action.
    let (completed, failures) = collect_parallel_outcomes(&selected, outcomes);
    let user_cancelled = cancellation.is_cancelled();

    if user_cancelled {
        // Deliver the contributions that finished before the stop instead of
        // dropping them; the missing peers are listed as failures.
        let cancelled_event =
            build_parallel_terminal_event(run_id, "run-cancelled", &completed, &failures)?;
        runtime.emit_event(window, &cancelled_event)?;
        return Ok(completed);
    }

    if completed.is_empty() {
        // Every contributor failed: hand the first real failure back.
        let (agent_id, message) = failures
            .into_iter()
            .next()
            .unwrap_or_else(|| (String::new(), "All Agent tasks failed".to_owned()));
        return Err(AppError::new(
            codes::AGENT_COLLABORATION_FAILED,
            format!("Agent {agent_id} failed: {message}"),
        ));
    }

    let results = completed;
    let context = truncate_chars(
        &results
            .iter()
            .map(|result| {
                format!(
                    "{} ({}/{}):\n{}",
                    result.agent_name, result.provider_id, result.model, result.response
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
        MAX_SHARED_CONTEXT_CHARS,
    );
    for contributor in parallel_handoff_targets(&selected, &results, &root.id) {
        let mut handoff = AgentCollaborationEvent::new(run_id, "handoff");
        handoff.from_agent_id = Some(contributor.id.clone());
        handoff.from_agent_name = Some(contributor.name.clone());
        handoff.to_agent_id = Some(root.id.clone());
        handoff.to_agent_name = Some(root.name.clone());
        handoff.content = Some("Contribution delivered for final synthesis".to_owned());
        runtime.emit_event(window, &handoff)?;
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
    let (results, terminal_event) = finalize_parallel_synthesis(
        run_id,
        &root.id,
        results,
        failures,
        synthesis_result,
        cancellation.is_cancelled(),
    )?;
    runtime.emit_event(window, &terminal_event)?;
    Ok(results)
}

fn team_conversation_id(run_id: &str, agent_id: &str) -> String {
    format!("{run_id}:{agent_id}")
}

fn collect_parallel_outcomes(
    selected: &[AgentConfig],
    outcomes: Vec<(usize, AppResult<AgentTaskResult>)>,
) -> (Vec<AgentTaskResult>, Vec<(String, String)>) {
    let mut results: Vec<Option<AgentTaskResult>> = vec![None; selected.len()];
    let mut failures: Vec<(String, String)> = Vec::new();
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
                failures.push((agent_id, error.message));
            }
        }
    }
    let completed = results.into_iter().flatten().collect();
    (completed, failures)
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
    root_id: &str,
    mut results: Vec<AgentTaskResult>,
    mut failures: Vec<(String, String)>,
    synthesis_result: AppResult<AgentTaskResult>,
    is_cancelled: bool,
) -> AppResult<(Vec<AgentTaskResult>, AgentCollaborationEvent)> {
    match synthesis_result {
        Ok(synthesis) => {
            // wps_06 E2: the synthesis is its own invocation, so append it as a
            // separate per-invocation record instead of folding its usage into the
            // root's work result while replacing the response text.
            results.push(synthesis);
            let complete =
                build_parallel_terminal_event(run_id, "run-complete", &results, &failures)?;
            Ok((results, complete))
        }
        Err(error) if error.code == codes::CANCELLED || is_cancelled => {
            failures.push((root_id.to_owned(), error.message));
            let cancelled =
                build_parallel_terminal_event(run_id, "run-cancelled", &results, &failures)?;
            Ok((results, cancelled))
        }
        Err(error) => Err(error),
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

        let (returned, event) = finalize_parallel_synthesis(
            "run-2",
            &root.id,
            completed,
            Vec::new(),
            Err(cancel_error),
            true,
        )
        .unwrap();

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
    fn synthesis_non_cancelled_error_still_propagates() {
        let root = test_agent("root", "Root");
        let peer_a = test_agent("peer-a", "Peer A");
        let completed = vec![test_result(&peer_a, "peer-a contribution")];
        let provider_error = AppError::new(codes::PROVIDER_ERROR, "upstream 500");

        let err = finalize_parallel_synthesis(
            "run-3",
            &root.id,
            completed,
            Vec::new(),
            Err(provider_error),
            false,
        )
        .unwrap_err();

        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert_eq!(err.message, "upstream 500");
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
}
