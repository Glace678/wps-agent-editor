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

#[tokio::test]
async fn finish_run_and_drain_flushes_terminal_events_before_returning() {
    use tauri::ipc::InvokeResponseBody;

    let runtime = AgentRuntime::default();
    let received = Arc::new(Mutex::new(Vec::<String>::new()));
    let received_for_channel = Arc::clone(&received);
    let channel = Channel::new(move |body| {
        if let InvokeResponseBody::Json(payload) = body {
            let parsed: Value = serde_json::from_str(&payload).unwrap();
            if let Some(event_type) = parsed.get("type").and_then(Value::as_str) {
                received_for_channel.lock().push(event_type.to_owned());
            }
        }
        Ok(())
    });

    let (run_id, _) = runtime.begin_run("run-drain", "main", channel).unwrap();
    {
        let runs = runtime.active_runs.lock();
        let run = runs.get(&run_id).expect("active run should exist");
        let mut stream = AgentCollaborationEvent::new(&run_id, "agent-stream");
        stream.agent_id = Some("agent-1".to_owned());
        stream.content = Some("partial".to_owned());
        run.outbound.try_send(stream).unwrap();

        let mut complete = AgentCollaborationEvent::new(&run_id, "agent-complete");
        complete.agent_id = Some("agent-1".to_owned());
        run.outbound.try_send(complete).unwrap();
    }

    runtime.finish_run_and_drain(&run_id).await;

    assert_eq!(
        received.lock().as_slice(),
        &["agent-stream".to_owned(), "agent-complete".to_owned()]
    );
    assert!(runtime.forwarders.lock().get(&run_id).is_none());
    assert!(runtime
        .begin_run("run-drain", "main", Channel::new(|_| Ok(())))
        .is_ok());
    runtime.finish_run("run-drain");
}

#[tokio::test]
async fn finish_run_and_drain_aborts_stalled_forwarder_after_timeout_and_releases_run_id() {
    use std::time::Instant;

    let runtime = AgentRuntime::default();
    let (run_id, _) = runtime
        .begin_run("run-timeout", "main", Channel::new(|_| Ok(())))
        .unwrap();
    // Hold an extra sender clone so the forwarder's receiver never observes
    // closure and stays blocked until the drain timeout aborts it.
    let _stalled_sender = runtime
        .active_runs
        .lock()
        .get(&run_id)
        .expect("active run should exist")
        .outbound
        .clone();

    let started = Instant::now();
    runtime
        .finish_run_and_drain_with_timeout(&run_id, Duration::from_millis(50))
        .await;
    let elapsed = started.elapsed();

    assert!(
        elapsed < Duration::from_secs(1),
        "finish_run_and_drain should abort stalled forwarder promptly, took {elapsed:?}"
    );
    assert!(runtime.forwarders.lock().get(&run_id).is_none());
    assert!(runtime
        .begin_run("run-timeout", "main", Channel::new(|_| Ok(())))
        .is_ok());
    runtime.finish_run("run-timeout");
}

#[tokio::test]
async fn finish_run_and_drain_handles_closed_channel_and_cancel_window_cleans_forwarders() {
    use std::time::Instant;

    let runtime = AgentRuntime::default();
    let closed_channel = Channel::new(|_| {
        Err(tauri::Error::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "renderer closed",
        )))
    });
    let (run_id, _) = runtime
        .begin_run("run-closed-channel", "main", closed_channel)
        .unwrap();
    {
        let runs = runtime.active_runs.lock();
        let run = runs.get(&run_id).expect("active run should exist");
        run.outbound
            .try_send(AgentCollaborationEvent::new(&run_id, "agent-complete"))
            .unwrap();
    }

    let started = Instant::now();
    runtime
        .finish_run_and_drain_with_timeout(&run_id, Duration::from_secs(2))
        .await;
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "closed channel should allow forwarder to exit without waiting for timeout"
    );
    assert!(runtime
        .begin_run("run-closed-channel", "main", Channel::new(|_| Ok(())))
        .is_ok());
    assert_eq!(runtime.cancel_window("main"), 1);
    assert!(runtime.forwarders.lock().is_empty());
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
