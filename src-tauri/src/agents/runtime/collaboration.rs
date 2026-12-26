use super::*;

/// Whether the run uses director-led orchestration. Missing values default to
/// the directed mode; unknown values are now rejected earlier at request
/// deserialization (wps_03 D9).
pub(super) fn collaboration_is_directed(mode: Option<CollaborationMode>) -> bool {
    mode.unwrap_or_default() == CollaborationMode::Directed
}

/// Director-led collaboration: the root Agent plans and delegates sub-tasks to
/// peers through `delegate_task` tool calls. Peers may themselves delegate up
/// to `MAX_DELEGATION_DEPTH` hops; every result flows back as a tool result so
/// the director remains the single owner of the final answer.
pub(super) async fn run_directed_agent_task(
    context: AgentExecutionContext<'_>,
    task: String,
    selected: Vec<AgentConfig>,
    root: AgentConfig,
) -> AppResult<Vec<AgentTaskResult>> {
    let AgentExecutionContext {
        runtime,
        window,
        run_id,
        ..
    } = context;

    let peers: HashMap<String, AgentConfig> = selected
        .iter()
        .map(|agent| (agent.id.clone(), agent.clone()))
        .collect();
    let counters = Arc::new(Mutex::new(DelegationCounters::default()));

    let mut start = AgentCollaborationEvent::new(run_id, "run-start");
    start.content = Some(task.clone());
    runtime.emit_event(window, &start)?;
    let mut created = AgentCollaborationEvent::new(run_id, "task-created").for_agent(&root);
    created.content = Some(task.clone());
    runtime.emit_event(window, &created)?;

    let director_prompt = format!(
        "You are the director Agent of a {peer_count}-Agent collaboration. Plan the task, delegate sub-tasks to the peer Agents best suited for them (repeated and follow-up delegations are allowed), wait for the returned results, and then write the final answer yourself. You may also use document tools directly. Never fabricate a peer result; only use results returned by delegate_task.\n\nOriginal task:\n{task}",
        peer_count = selected.len(),
    );
    let root_result = run_agent_chat(
        context,
        AgentChatInput {
            agent: &root,
            messages: vec![ChatMessage {
                role: ChatRole::User,
                content: director_prompt,
                attachments: None,
            }],
            conversation_id: format!("{run_id}:{}:director", root.id),
            allow_document_tools: true,
            delegation: Some(DelegationCapability {
                peers: &peers,
                chain: Vec::new(),
                counters: Arc::clone(&counters),
            }),
        },
    )
    .await?;

    if context.cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }

    let (results, complete_content) =
        finalize_directed_run_summary(&selected, &root.id, root_result, &counters)?;

    let mut complete = AgentCollaborationEvent::new(run_id, "run-complete");
    complete.content = Some(complete_content);
    runtime.emit_terminal_event(window, &complete).await?;
    Ok(results)
}

/// Partitions directed collaboration peers into completed `results`, recorded
/// `failures`, and uninvoked `skipped` peers, returning the ordered results and
/// serialized `run-complete` payload.
pub(super) fn finalize_directed_run_summary(
    selected: &[AgentConfig],
    root_id: &str,
    root_result: AgentTaskResult,
    counters: &Mutex<DelegationCounters>,
) -> AppResult<(Vec<AgentTaskResult>, String)> {
    let (recorded, failures) = {
        let counters = counters.lock();
        (counters.results.clone(), counters.failures.clone())
    };
    let mut results = Vec::with_capacity(selected.len());
    results.push(root_result);
    for agent in selected.iter().filter(|agent| agent.id != root_id) {
        if let Some(invocations) = recorded.get(&agent.id) {
            // One returned record per invocation; duplicate agent ids are
            // expected and accurate (wps_06 E2).
            results.extend(invocations.iter().cloned());
        }
    }
    let failed_ids = failures
        .iter()
        .map(|(agent_id, _)| agent_id.as_str())
        .collect::<HashSet<_>>();
    let skipped = selected
        .iter()
        .filter(|agent| {
            agent.id != root_id
                && !recorded.contains_key(&agent.id)
                && !failed_ids.contains(agent.id.as_str())
        })
        .collect::<Vec<_>>();

    let content = build_run_complete_content(&results, &skipped, &failures)?;
    Ok((results, content))
}

/// Builds the diagnostic JSON carried by `run-complete`: one entry per
/// invocation (with a per-agent invocation ordinal, since one agent may be
/// delegated to several times) plus the selected agents that never took part
/// (wps_06 E2).
pub(super) fn build_run_complete_content(
    results: &[AgentTaskResult],
    skipped: &[&AgentConfig],
    failures: &[(String, String)],
) -> AppResult<String> {
    let mut invocation_counts: HashMap<String, u64> = HashMap::new();
    let payload_results = results
        .iter()
        .map(|result| {
            let invocation = invocation_counts
                .entry(result.agent_id.clone())
                .and_modify(|count| *count += 1)
                .or_insert(1);
            json!({
                "agentId": result.agent_id,
                "invocation": invocation,
                "response": truncate_chars(&result.response, 4096)
            })
        })
        .collect::<Vec<_>>();
    let payload_skipped = skipped
        .iter()
        .map(|agent| json!({ "agentId": agent.id, "agentName": agent.name }))
        .collect::<Vec<_>>();
    // wps_06 B2: contributors that errored during the run, so the UI can
    // distinguish them from agents that were never invoked (skipped).
    let payload_failures = failures
        .iter()
        .map(|(agent_id, message)| {
            json!({ "agentId": agent_id, "error": truncate_chars(message, 1024) })
        })
        .collect::<Vec<_>>();
    Ok(serde_json::to_string(&json!({
        "results": payload_results,
        "skipped": payload_skipped,
        "failures": payload_failures
    }))?)
}
