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
                    conversation_id: format!("{run_id}:{}:work", agent.id),
                    allow_document_tools: true,
                    delegation: None,
                },
            )
            .await;
            (index, result)
        });
    }

    let mut results: Vec<Option<AgentTaskResult>> = vec![None; selected.len()];
    // wps_06 B2: a single peer failure no longer cancels the whole run and
    // discards finished contributions. Failures are recorded and the
    // synthesis runs on whatever succeeded; the shared token is cancelled
    // only by the user's stop action.
    let mut failures: Vec<(String, String)> = Vec::new();
    while let Some((index, result)) = futures.next().await {
        match result {
            Ok(result) => results[index] = Some(result),
            Err(error) => {
                if error.code == "cancelled" {
                    // Peer futures only see cancellations through the shared
                    // token, which peer failures no longer trigger, so this
                    // is the user's stop propagating to in-flight peers.
                    continue;
                }
                let agent_id = selected[index].id.clone();
                log::warn!(
                    "agent {agent_id} failed during parallel run: {}",
                    error.message
                );
                failures.push((agent_id, error.message));
            }
        }
    }

    let user_cancelled = cancellation.is_cancelled();
    let completed = results.into_iter().flatten().collect::<Vec<_>>();

    if user_cancelled {
        // Deliver the contributions that finished before the stop instead of
        // dropping them; the missing peers are listed as failures.
        let mut cancelled_event = AgentCollaborationEvent::new(run_id, "run-cancelled");
        cancelled_event.content = Some(build_run_complete_content(&completed, &[], &failures)?);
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

    let mut results = completed;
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
    for contributor in selected.iter().filter(|agent| agent.id != root.id) {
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
    let synthesis = run_agent_chat(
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
            conversation_id: format!("{run_id}:{}:synthesis", root.id),
            allow_document_tools: false,
            delegation: None,
        },
    )
    .await?;
    // wps_06 E2: the synthesis is its own invocation, so append it as a
    // separate per-invocation record instead of folding its usage into the
    // root's work result while replacing the response text.
    results.push(synthesis);

    let mut complete = AgentCollaborationEvent::new(run_id, "run-complete");
    complete.content = Some(build_run_complete_content(&results, &[], &failures)?);
    runtime.emit_event(window, &complete)?;
    Ok(results)
}
