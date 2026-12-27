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
    .await;

    let (results, terminal_event) = finalize_directed_run_for_window(
        runtime,
        window.label(),
        run_id,
        &selected,
        &root,
        root_result,
        &counters,
        context.cancellation.is_cancelled(),
    )?;
    runtime.emit_terminal_event(window, &terminal_event).await?;
    Ok(results)
}

/// Settles the director's outcome against the shared cancellation token:
/// normal completion emits `run-complete`, cancellation (whether reported by
/// `root_result` or observed on the token) preserves completed peer results in
/// `run-cancelled`, and non-cancelled director errors preserve earlier peer
/// failure diagnostics before propagating.
pub(super) fn finalize_directed_run(
    run_id: &str,
    selected: &[AgentConfig],
    root_id: &str,
    root_result: AppResult<AgentTaskResult>,
    counters: &Mutex<DelegationCounters>,
    is_cancelled: bool,
) -> AppResult<(Vec<AgentTaskResult>, AgentCollaborationEvent)> {
    match root_result {
        Ok(result) => {
            let (results, content) =
                finalize_directed_run_summary(selected, root_id, result, counters)?;
            let event_type = if is_cancelled {
                "run-cancelled"
            } else {
                "run-complete"
            };
            let mut event = AgentCollaborationEvent::new(run_id, event_type);
            event.content = Some(content);
            Ok((results, event))
        }
        Err(error) if error.code == codes::CANCELLED || is_cancelled => {
            let (results, content) = collect_directed_run_summary(
                selected,
                root_id,
                None,
                counters,
                Some(error.message),
            )?;
            let mut event = AgentCollaborationEvent::new(run_id, "run-cancelled");
            event.content = Some(content);
            Ok((results, event))
        }
        Err(mut error) => {
            let director_error_message = error.message.clone();
            let peer_failures = counters.lock().failures.clone();
            if !peer_failures.is_empty() {
                let peer_summary = peer_failures
                    .iter()
                    .map(|(agent_id, message)| format!("{agent_id}: {message}"))
                    .collect::<Vec<_>>()
                    .join("; ");
                error.message =
                    format!("{director_error_message} (earlier peer failures: {peer_summary})");
                let peer_failures_json = peer_failures
                    .iter()
                    .map(|(agent_id, message)| {
                        json!({
                            "agentId": agent_id,
                            "error": truncate_chars(message, 1024),
                        })
                    })
                    .collect::<Vec<_>>();
                let mut detail_map = Map::new();
                detail_map.insert("directorError".to_owned(), json!(director_error_message));
                detail_map.insert("peerFailures".to_owned(), Value::Array(peer_failures_json));
                if let Some(existing_details) = error.details.take() {
                    detail_map.insert("causeDetails".to_owned(), existing_details);
                }
                error = error.with_details(Value::Object(detail_map));
            }
            Err(error)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_directed_run_for_window(
    runtime: &AgentRuntime,
    window_label: &str,
    run_id: &str,
    selected: &[AgentConfig],
    root: &AgentConfig,
    root_result: AppResult<AgentTaskResult>,
    counters: &Mutex<DelegationCounters>,
    is_cancelled: bool,
) -> AppResult<(Vec<AgentTaskResult>, AgentCollaborationEvent)> {
    let director_error_message = root_result
        .as_ref()
        .err()
        .map(|error| error.message.clone());
    match finalize_directed_run(
        run_id,
        selected,
        &root.id,
        root_result,
        counters,
        is_cancelled,
    ) {
        Ok(outcome) => Ok(outcome),
        Err(error) => {
            let mut scoped_event = AgentCollaborationEvent::new(run_id, "error").for_agent(root);
            scoped_event.error = Some(error.message.clone());
            let root_failure = director_error_message.unwrap_or_else(|| error.message.clone());
            if let Ok((_, content)) =
                collect_directed_run_summary(selected, &root.id, None, counters, Some(root_failure))
            {
                scoped_event.content = Some(content);
            }
            if let Err(emit_error) = runtime.emit_event_for_window(window_label, &scoped_event) {
                log::warn!(
                    "Failed to emit scoped director error event for agent {} in run {run_id}: {}",
                    root.id,
                    emit_error.message
                );
            }
            Err(error)
        }
    }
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
    collect_directed_run_summary(selected, root_id, Some(root_result), counters, None)
}

fn collect_directed_run_summary(
    selected: &[AgentConfig],
    root_id: &str,
    root_result: Option<AgentTaskResult>,
    counters: &Mutex<DelegationCounters>,
    root_failure: Option<String>,
) -> AppResult<(Vec<AgentTaskResult>, String)> {
    let (recorded, mut failures) = {
        let counters = counters.lock();
        (counters.results.clone(), counters.failures.clone())
    };
    if let Some(message) = root_failure {
        failures.push((root_id.to_owned(), message));
    }
    let mut results = Vec::with_capacity(selected.len());
    if let Some(root_result) = root_result {
        results.push(root_result);
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::InvokeResponseBody;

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

    fn capturing_channel() -> (Channel<AgentCollaborationEvent>, Arc<Mutex<Vec<Value>>>) {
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
        (channel, delivered)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn directed_failure_preserves_peer_failures_and_emits_scoped_error() {
        let runtime = AgentRuntime::default();
        let (channel, delivered) = capturing_channel();
        let (run_id, _) = runtime.begin_run("run-dir-fail", "main", channel).unwrap();

        let director = test_agent("director", "Director");
        let peer_ok = test_agent("peer-ok", "Peer OK");
        let peer_fail = test_agent("peer-fail", "Peer Fail");
        let peer_unused = test_agent("peer-unused", "Peer Unused");
        let selected = vec![
            director.clone(),
            peer_ok.clone(),
            peer_fail.clone(),
            peer_unused.clone(),
        ];

        let counters = Mutex::new(DelegationCounters::default());
        {
            let mut guard = counters.lock();
            guard
                .results
                .entry(peer_ok.id.clone())
                .or_default()
                .push(test_result(&peer_ok, "Peer OK document edit"));
            guard
                .failures
                .push((peer_fail.id.clone(), "HTTP 502 Bad Gateway".to_owned()));
        }

        let err = finalize_directed_run_for_window(
            &runtime,
            "main",
            &run_id,
            &selected,
            &director,
            Err(AppError::new(
                codes::PROVIDER_ERROR,
                "HTTP 429 rate limit exceeded",
            )),
            &counters,
            false,
        )
        .unwrap_err();

        runtime.finish_run(&run_id).await;

        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert!(err.message.contains("HTTP 429 rate limit exceeded"));
        assert!(err.message.contains("peer-fail"));
        assert!(err.message.contains("HTTP 502 Bad Gateway"));

        let details = err.details.as_ref().expect("details should be populated");
        assert_eq!(details["directorError"], "HTTP 429 rate limit exceeded");
        let peer_failures = details["peerFailures"].as_array().unwrap();
        assert_eq!(peer_failures.len(), 1);
        assert_eq!(peer_failures[0]["agentId"], "peer-fail");
        assert_eq!(peer_failures[0]["error"], "HTTP 502 Bad Gateway");

        let frames = delivered.lock().clone();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["type"], "error");
        assert_eq!(frames[0]["agentId"], "director");
        assert_eq!(frames[0]["agentName"], "Director");
        assert!(frames[0]["error"]
            .as_str()
            .unwrap()
            .contains("HTTP 429 rate limit exceeded"));
        assert!(frames[0]["error"].as_str().unwrap().contains("peer-fail"));

        let content: Value = serde_json::from_str(frames[0]["content"].as_str().unwrap()).unwrap();
        let results = content["results"].as_array().unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["agentId"], "peer-ok");
        assert_eq!(results[0]["response"], "Peer OK document edit");

        let skipped: Vec<&str> = content["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["agentId"].as_str().unwrap())
            .collect();
        assert_eq!(skipped, vec!["peer-unused"]);

        let failures = content["failures"].as_array().unwrap();
        assert_eq!(failures.len(), 2);
        assert_eq!(failures[0]["agentId"], "peer-fail");
        assert_eq!(failures[0]["error"], "HTTP 502 Bad Gateway");
        assert_eq!(failures[1]["agentId"], "director");
        assert_eq!(failures[1]["error"], "HTTP 429 rate limit exceeded");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn directed_failure_without_peer_failures_keeps_message_unchanged_and_emits_diagnostics()
    {
        let runtime = AgentRuntime::default();
        let (channel, delivered) = capturing_channel();
        let (run_id, _) = runtime
            .begin_run("run-dir-empty-fail", "main", channel)
            .unwrap();

        let director = test_agent("director", "Director");
        let peer_ok = test_agent("peer-ok", "Peer OK");
        let peer_unused = test_agent("peer-unused", "Peer Unused");
        let selected = vec![director.clone(), peer_ok.clone(), peer_unused.clone()];

        let counters = Mutex::new(DelegationCounters::default());
        counters
            .lock()
            .results
            .entry(peer_ok.id.clone())
            .or_default()
            .push(test_result(&peer_ok, "Peer OK completed"));

        let err = finalize_directed_run_for_window(
            &runtime,
            "main",
            &run_id,
            &selected,
            &director,
            Err(AppError::new(codes::PROVIDER_ERROR, "upstream 500")),
            &counters,
            false,
        )
        .unwrap_err();

        runtime.finish_run(&run_id).await;

        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert_eq!(err.message, "upstream 500");
        assert!(err.details.is_none());

        let frames = delivered.lock().clone();
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["type"], "error");
        assert_eq!(frames[0]["agentId"], "director");
        assert_eq!(frames[0]["agentName"], "Director");
        assert_eq!(frames[0]["error"], "upstream 500");

        let content: Value = serde_json::from_str(frames[0]["content"].as_str().unwrap()).unwrap();
        let results = content["results"].as_array().unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["agentId"], "peer-ok");
        let skipped: Vec<&str> = content["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["agentId"].as_str().unwrap())
            .collect();
        assert_eq!(skipped, vec!["peer-unused"]);
        let failures = content["failures"].as_array().unwrap();
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0]["agentId"], "director");
        assert_eq!(failures[0]["error"], "upstream 500");
    }

    #[test]
    fn directed_failure_ignores_closed_channel_and_preserves_cause_details() {
        let runtime = AgentRuntime::default();
        let director = test_agent("director", "Director");
        let peer_fail = test_agent("peer-fail", "Peer Fail");
        let selected = vec![director.clone(), peer_fail.clone()];

        let counters = Mutex::new(DelegationCounters::default());
        counters
            .lock()
            .failures
            .push((peer_fail.id.clone(), "peer timeout".to_owned()));

        let root_err = AppError::new(codes::PROVIDER_ERROR, "director 503")
            .with_details(json!({ "status": 503 }));

        // No active run registered in `runtime`, simulating a closed/reloaded window channel.
        let err = finalize_directed_run_for_window(
            &runtime,
            "main",
            "run-expired",
            &selected,
            &director,
            Err(root_err),
            &counters,
            false,
        )
        .unwrap_err();

        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert!(err.message.contains("director 503"));
        assert!(err.message.contains("peer-fail"));
        let details = err.details.as_ref().expect("details should be populated");
        assert_eq!(details["directorError"], "director 503");
        assert_eq!(details["causeDetails"]["status"], 503);
        assert_eq!(details["peerFailures"][0]["agentId"], "peer-fail");
    }
}
