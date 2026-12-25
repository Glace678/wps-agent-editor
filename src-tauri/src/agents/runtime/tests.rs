use super::*;

// `begin_run` creates a Tokio mpsc queue and spawns the event forwarder, so
// the test needs a runtime context (wps_02 D-6).
#[tokio::test]
async fn active_run_ids_are_unique_until_finished() {
    let runtime = AgentRuntime::default();
    let channel = || Channel::new(|_| Ok(()));
    let (run_id, _) = runtime.begin_run("run-1", "main", channel()).unwrap();
    assert_eq!(run_id, "run-1");
    assert_eq!(
        runtime
            .begin_run("run-1", "main", channel())
            .unwrap_err()
            .code,
        "run-already-active"
    );
    runtime.finish_run("run-1");
    assert!(runtime.begin_run("run-1", "main", channel()).is_ok());
}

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

#[test]
fn collaboration_mode_defaults_to_directed() {
    assert!(collaboration_is_directed(None));
    assert!(collaboration_is_directed(Some(CollaborationMode::Directed)));
    assert!(!collaboration_is_directed(Some(
        CollaborationMode::Parallel
    )));
}

#[test]
fn collaboration_request_preserves_mode_and_rejects_unknown_values() {
    for (mode, directed) in [
        (None, true),
        (Some("directed"), true),
        (Some("parallel"), false),
    ] {
        let mut payload = json!({
            "agentIds": ["director", "peer"],
            "task": "Review this document",
            "runId": "collaboration-test",
            "rootAgentId": "director",
        });
        if let Some(mode) = mode {
            payload["mode"] = json!(mode);
        }
        let request: AgentRunTaskRequest = serde_json::from_value(payload).unwrap();
        assert_eq!(request.mode.map(|value| value.as_str()), mode);
        assert_eq!(collaboration_is_directed(request.mode), directed);
    }
    // Unknown modes fail at the deserialization boundary.
    let payload = json!({
        "agentIds": ["director", "peer"],
        "task": "Review this document",
        "runId": "collaboration-test",
        "mode": "roundtable",
    });
    assert!(serde_json::from_value::<AgentRunTaskRequest>(payload).is_err());
}

#[test]
fn delegation_target_resolves_by_id_or_name_and_rejects_bad_targets() {
    let peers = [
        test_agent("doubao", "Doubao"),
        test_agent("gpt", "GPT"),
        test_agent("deepseek", "DeepSeek"),
    ]
    .into_iter()
    .map(|agent| (agent.id.clone(), agent))
    .collect::<HashMap<_, _>>();

    assert_eq!(
        resolve_delegation_target(&peers, "doubao", &[], "gpt")
            .unwrap()
            .id,
        "gpt"
    );
    // Case-insensitive agent name match.
    assert_eq!(
        resolve_delegation_target(&peers, "doubao", &[], "deepseek")
            .unwrap()
            .id,
        "deepseek"
    );
    assert!(resolve_delegation_target(&peers, "doubao", &[], "").is_err());
    assert!(resolve_delegation_target(&peers, "doubao", &[], "claude").is_err());
    assert!(resolve_delegation_target(&peers, "doubao", &[], "doubao").is_err());
    // gpt is an ancestor in this chain → delegating back would cycle.
    let chain = vec!["gpt".to_owned(), "deepseek".to_owned()];
    assert!(resolve_delegation_target(&peers, "gpt", &chain, "doubao").is_ok());
    assert!(resolve_delegation_target(&peers, "deepseek", &chain, "gpt").is_err());
}

#[test]
fn delegation_roster_lists_peers_without_self() {
    let peers = [test_agent("doubao", "Doubao"), test_agent("gpt", "GPT")]
        .into_iter()
        .map(|agent| (agent.id.clone(), agent))
        .collect::<HashMap<_, _>>();
    let protocol = delegation_protocol_text(&peers, "doubao", 0);
    assert!(protocol.contains("delegate_task"));
    assert!(protocol.contains("agentId: \"gpt\""));
    assert!(!protocol.contains("agentId: \"doubao\""));
    assert!(delegation_protocol_text(&peers, "doubao", 2).contains("2 delegation(s)"));
}

#[test]
fn attachment_signature_changes_when_file_size_or_mtime_changes() {
    use crate::agents::models::{AgentAttachment, AttachmentSource};
    use crate::agents::runtime::attachments::attachment_signature;

    let message = ChatMessage {
        role: ChatRole::User,
        content: "summarize".to_owned(),
        attachments: Some(vec![AgentAttachment {
            path: "/tmp/doc.txt".to_owned(),
            grant_id: "grant-1".to_owned(),
            name: "doc.txt".to_owned(),
            source: AttachmentSource::Picker,
        }]),
    };
    let initial = attachment_signature("main", &message, 8192, &[(100, 1_000_000)]);
    let size_changed = attachment_signature("main", &message, 8192, &[(101, 1_000_000)]);
    let mtime_changed = attachment_signature("main", &message, 8192, &[(100, 2_000_000)]);
    assert_ne!(initial, size_changed);
    assert_ne!(initial, mtime_changed);
}

#[test]
fn directed_run_summary_partitions_results_failures_and_skipped() {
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

    let root_result = AgentTaskResult::from_agent(
        &director,
        "inv-director".to_owned(),
        "Final synthesis".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );
    let ok_result = AgentTaskResult::from_agent(
        &peer_ok,
        "inv-peer-ok".to_owned(),
        "Peer OK output".to_owned(),
        Vec::new(),
        AgentCacheUsage::default(),
    );

    let counters = Mutex::new(DelegationCounters::default());
    {
        let mut guard = counters.lock();
        guard.delegations = 2;
        guard
            .results
            .entry(peer_ok.id.clone())
            .or_default()
            .push(ok_result);
        guard
            .failures
            .push((peer_fail.id.clone(), "provider timeout".to_owned()));
    }

    let (results, complete_json) =
        finalize_directed_run_summary(&selected, &director.id, root_result, &counters).unwrap();
    let result_ids: Vec<&str> = results
        .iter()
        .map(|result| result.agent_id.as_str())
        .collect();
    assert_eq!(result_ids, vec!["director", "peer-ok"]);

    let payload: Value = serde_json::from_str(&complete_json).unwrap();
    let payload_result_ids: Vec<&str> = payload["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_result_ids, vec!["director", "peer-ok"]);

    let payload_failures = payload["failures"].as_array().unwrap();
    assert_eq!(payload_failures.len(), 1);
    assert_eq!(payload_failures[0]["agentId"], "peer-fail");
    assert_eq!(payload_failures[0]["error"], "provider timeout");

    let payload_skipped_ids: Vec<&str> = payload["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["agentId"].as_str().unwrap())
        .collect();
    assert_eq!(payload_skipped_ids, vec!["peer-unused"]);
}

#[tokio::test]
async fn delegation_error_records_failure_and_emits_scoped_error_event() {
    use tauri::ipc::InvokeResponseBody;

    let runtime = AgentRuntime::default();
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    let channel = Channel::new(move |body| {
        if let InvokeResponseBody::Json(serialized) = body {
            if let Ok(parsed) = serde_json::from_str::<Value>(&serialized) {
                let _ = tx.send(parsed);
            }
        }
        Ok(())
    });

    let (run_id, _) = runtime
        .begin_run("run-delegate-err", "main", channel)
        .unwrap();
    let target = test_agent("peer-fail", "Peer Fail");
    let counters = Mutex::new(DelegationCounters::default());

    let outcome = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &target,
        &counters,
        Err(AppError::new("provider-error", "upstream 502")),
    )
    .unwrap();
    assert_eq!(
        outcome,
        json!({ "success": false, "error": "upstream 502" })
    );
    assert_eq!(
        counters.lock().failures,
        vec![("peer-fail".to_owned(), "upstream 502".to_owned())]
    );

    let emitted = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("timed out waiting for scoped error event")
        .expect("channel closed before emitting error event");
    assert_eq!(emitted["type"], "error");
    assert_eq!(emitted["runId"], "run-delegate-err");
    assert_eq!(emitted["windowLabel"], "main");
    assert_eq!(emitted["agentId"], "peer-fail");
    assert_eq!(emitted["agentName"], "Peer Fail");
    assert_eq!(emitted["error"], "upstream 502");

    // Cancelled errors propagate without recording a failure or emitting an error event.
    let cancelled = settle_delegation_result(
        &runtime,
        "main",
        &run_id,
        &target,
        &counters,
        Err(provider::cancelled_error()),
    );
    assert_eq!(cancelled.unwrap_err().code, "cancelled");
    assert_eq!(counters.lock().failures.len(), 1);

    runtime.finish_run(&run_id);
    assert!(rx.try_recv().is_err());
}
