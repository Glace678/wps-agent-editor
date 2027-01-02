use super::*;
use std::io::{Read, Write};

fn test_agent() -> AgentConfig {
    AgentConfig {
        id: "test".to_owned(),
        name: "Test".to_owned(),
        role: String::new(),
        system_prompt: String::new(),
        provider_id: "ollama".to_owned(),
        model: "test-model".to_owned(),
        reasoning: None,
        color: "#000000".to_owned(),
        enabled: true,
        description: None,
    }
}

fn serve_once(
    response: &'static [u8],
    pause_after_headers_ms: Option<u64>,
) -> std::net::SocketAddr {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        let mut request = Vec::new();
        let mut buffer = [0u8; 4096];
        let mut expected_length = None;
        loop {
            let read = stream.read(&mut buffer).unwrap_or(0);
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            if expected_length.is_none() {
                if let Some(header_end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..header_end]);
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            line.split_once(':').and_then(|(name, value)| {
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                        })
                        .unwrap_or(0);
                    expected_length = Some(header_end + 4 + content_length);
                }
            }
            if expected_length.is_some_and(|length| request.len() >= length) {
                break;
            }
        }
        if let Some(delay) = pause_after_headers_ms {
            let split = response
                .windows(4)
                .position(|part| part == b"\r\n\r\n")
                .map(|index| index + 4)
                .unwrap_or(response.len());
            stream.write_all(&response[..split]).unwrap();
            stream.flush().unwrap();
            std::thread::sleep(std::time::Duration::from_millis(delay));
            let _ = stream.write_all(&response[split..]);
        } else {
            stream.write_all(response).unwrap();
        }
        let _ = stream.flush();
    });
    address
}

#[test]
fn appends_provider_endpoints_without_changing_base() {
    assert_eq!(
        append_endpoint("https://api.example/v1/", "/chat/completions"),
        "https://api.example/v1/chat/completions"
    );
}

#[tokio::test]
async fn consumes_real_openai_compatible_sse_response() {
    let response = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":1,\"total_tokens\":6}}\n\ndata: [DONE]\n\n";
    let address = serve_once(response, None);
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    store
        .set_base_url("ollama", &format!("http://{address}/v1"))
        .await
        .unwrap();
    let result = complete(
        &store,
        &test_agent(),
        &[ProviderMessage::new("user", "hi")],
        "conversation",
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(result.text, "hello");
    assert_eq!(result.usage.total_tokens, 6);
}

#[tokio::test]
async fn retains_last_delta_and_usage_when_provider_ends_without_a_separator() {
    let response = concat!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"🌍\"},\"finish_reason\":\"stop\"}],",
        "\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":1,\"total_tokens\":6}}",
    );
    let address = serve_once(response.as_bytes(), None);
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    store
        .set_base_url("ollama", &format!("http://{address}/v1"))
        .await
        .unwrap();
    let result = complete(
        &store,
        &test_agent(),
        &[ProviderMessage::new("user", "hi")],
        "conversation",
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(result.text, "你好🌍");
    assert_eq!(result.usage.total_tokens, 6);
}

#[tokio::test]
async fn reports_openai_deltas_before_returning_the_completion() {
    let response = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\ndata: [DONE]\n\n";
    let address = serve_once(response, None);
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    store
        .set_base_url("ollama", &format!("http://{address}/v1"))
        .await
        .unwrap();
    let deltas = std::sync::Mutex::new(Vec::new());
    let observe = |delta: &str| {
        deltas.lock().unwrap().push(delta.to_owned());
        Ok(())
    };
    let result = complete_streaming(
        &store,
        &test_agent(),
        &[ProviderMessage::new("user", "hi")],
        "conversation",
        &CancellationToken::new(),
        Some(&observe),
    )
    .await
    .unwrap();
    assert_eq!(result.text, "Hello");
    assert_eq!(*deltas.lock().unwrap(), ["Hel", "lo"]);
}

#[tokio::test]
async fn cancellation_interrupts_an_open_sse_response() {
    let response = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"late\"}}]}\n\ndata: [DONE]\n\n";
    let address = serve_once(response, Some(250));
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    store
        .set_base_url("ollama", &format!("http://{address}/v1"))
        .await
        .unwrap();
    let cancellation = CancellationToken::new();
    let cancel = cancellation.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        cancel.cancel();
    });
    let error = complete(
        &store,
        &test_agent(),
        &[ProviderMessage::new("user", "hi")],
        "conversation",
        &cancellation,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "cancelled");
}

#[test]
fn official_openai_uses_developer_messages_without_changing_compatible_providers() {
    let messages = vec![ProviderMessage::new("system", "rules")];
    let official = ResolvedProvider {
        id: "openai".to_owned(),
        api: "https://api.openai.com/v1".to_owned(),
        protocol: ProviderProtocol::Openai,
        is_local: false,
    };
    let overridden_openai_proxy = ResolvedProvider {
        id: "openai".to_owned(),
        api: "https://proxy.corp.example/v1".to_owned(),
        protocol: ProviderProtocol::Openai,
        is_local: false,
    };
    let compatible = ResolvedProvider {
        id: "ollama".to_owned(),
        api: "http://127.0.0.1:11434/v1".to_owned(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: true,
    };
    assert_eq!(openai_messages(&official, &messages)[0].role, "developer");
    assert_eq!(
        openai_messages(&overridden_openai_proxy, &messages)[0].role,
        "system"
    );
    assert_eq!(openai_messages(&compatible, &messages)[0].role, "system");
}

#[test]
fn extracts_openai_cache_usage() {
    let usage = openai_usage(Some(&json!({
        "prompt_tokens": 100,
        "completion_tokens": 20,
        "total_tokens": 120,
        "prompt_tokens_details": { "cached_tokens": 80 }
    })));
    assert!(usage.measured);
    assert_eq!(usage.cache_read_tokens, 80);
    assert_eq!(usage.cache_miss_tokens, 20);
    assert!((usage.hit_rate - 0.8).abs() < f64::EPSILON);
}

#[test]
fn assembles_openai_sse_deltas_and_final_usage() {
    let (text, reasoning, usage) = parse_openai_events(
        vec![
            (
                "message".to_owned(),
                json!({ "choices": [{ "delta": { "content": "Hel" } }] }),
            ),
            (
                "message".to_owned(),
                json!({ "choices": [{ "delta": { "content": "lo" } }] }),
            ),
            (
                "message".to_owned(),
                json!({
                    "choices": [],
                    "usage": {
                        "prompt_tokens": 10,
                        "completion_tokens": 2,
                        "total_tokens": 12,
                        "prompt_tokens_details": { "cached_tokens": 4 }
                    }
                }),
            ),
        ],
        true,
    )
    .unwrap();
    assert_eq!(text, "Hello");
    assert_eq!(reasoning, None);
    assert_eq!(usage.total_tokens, 12);
    assert_eq!(usage.cache_read_tokens, 4);
}

#[test]
fn assembles_anthropic_sse_and_cache_usage() {
    let (text, usage) = parse_anthropic_events(vec![
        (
            "message_start".to_owned(),
            json!({
                "type": "message_start",
                "message": { "usage": {
                    "input_tokens": 3,
                    "cache_read_input_tokens": 7,
                    "cache_creation_input_tokens": 2
                }}
            }),
        ),
        (
            "content_block_delta".to_owned(),
            json!({
                "type": "content_block_delta",
                "delta": { "type": "text_delta", "text": "answer" }
            }),
        ),
        (
            "message_delta".to_owned(),
            json!({
                "type": "message_delta",
                "usage": { "output_tokens": 4 }
            }),
        ),
        ("message_stop".to_owned(), json!({ "type": "message_stop" })),
    ])
    .unwrap();
    assert_eq!(text, "answer");
    assert_eq!(usage.prompt_tokens, 12);
    assert_eq!(usage.completion_tokens, 4);
    assert!(usage.measured);
    // Hit rate denominator includes cache_write_tokens (7 / (7 + 3 + 2) = 7/12).
    assert!((usage.hit_rate - (7.0 / 12.0)).abs() < 1e-9);
}

#[test]
fn anthropic_body_anchors_the_system_prefix_and_the_conversation_tail() {
    // Realistic static system prompt above Anthropic's 1024-token cache threshold.
    let large_system = "System rule detail. ".repeat(240);
    let messages = vec![
        ProviderMessage::new("system", large_system),
        ProviderMessage::new("user", "first"),
        ProviderMessage::new("assistant", "second"),
        ProviderMessage::new("user", "third"),
        ProviderMessage::new("assistant", "fourth"),
        ProviderMessage::new("user", "fifth"),
    ];
    let body = anthropic_request_body("claude", &None, &messages);

    let system = body["system"].as_array().unwrap();
    assert_eq!(system.len(), 1);
    assert_eq!(system[0]["cache_control"]["type"], "ephemeral");

    let conversation = body["messages"].as_array().unwrap();
    assert_eq!(conversation.len(), 5);
    assert!(conversation
        .iter()
        .all(|message| message["content"][0]["type"] == "text"));
    let breakpoints = conversation
        .iter()
        .filter(|message| message["content"][0]["cache_control"].is_object())
        .count();
    assert_eq!(breakpoints, ANTHROPIC_CONVERSATION_BREAKPOINTS);
    assert!(breakpoints < ANTHROPIC_CACHE_BREAKPOINT_CAP);
    assert!(conversation[0]["content"][0]["cache_control"].is_null());
    assert!(conversation[1]["content"][0]["cache_control"].is_null());
    assert!(conversation[2]["content"][0]["cache_control"].is_null());
    assert!(conversation[3]["content"][0]["cache_control"].is_object());
    assert!(conversation[4]["content"][0]["cache_control"].is_object());
}

#[test]
fn anthropic_body_skips_sub_threshold_system_breakpoint_and_coalesces_roles() {
    let messages = vec![
        ProviderMessage::new("system", "short rules"),
        ProviderMessage::new("user", "first part"),
        ProviderMessage::new("user", "second part"),
        ProviderMessage::new("assistant", "reply 1"),
        ProviderMessage::new("assistant", "reply 2"),
    ];
    let body = anthropic_request_body("claude", &None, &messages);
    assert!(body["system"][0]["cache_control"].is_null());
    let conversation = body["messages"].as_array().unwrap();
    assert_eq!(conversation.len(), 2);
    assert_eq!(conversation[0]["role"], "user");
    assert_eq!(conversation[0]["content"].as_array().unwrap().len(), 2);
    assert_eq!(conversation[1]["role"], "assistant");
    assert_eq!(conversation[1]["content"].as_array().unwrap().len(), 2);
    assert_eq!(
        conversation[1]["content"][1]["cache_control"]["type"],
        "ephemeral"
    );
}

#[test]
fn anthropic_body_marks_every_conversation_turn_below_the_cap() {
    let messages = vec![ProviderMessage::new("user", "only")];
    let body = anthropic_request_body("claude", &None, &messages);
    let conversation = body["messages"].as_array().unwrap();
    assert!(conversation
        .iter()
        .all(|message| message["content"][0]["cache_control"].is_object()));
}

#[test]
fn anthropic_body_omits_an_empty_system_block() {
    let messages = vec![ProviderMessage::new("user", "hi")];
    let body = anthropic_request_body("claude", &None, &messages);
    assert!(body.get("system").is_none());
    assert_eq!(
        body["messages"][0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
}

#[test]
fn prompt_cache_keys_are_stable_and_provider_and_model_scoped() {
    let openai = ResolvedProvider {
        id: "openai".to_owned(),
        api: "https://api.openai.com/v1".to_owned(),
        protocol: ProviderProtocol::Openai,
        is_local: false,
    };
    let gateway = ResolvedProvider {
        id: "gateway".to_owned(),
        api: "https://gateway.example/v1".to_owned(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    assert!(provider_supports_prompt_cache_key(&openai));
    assert!(!provider_supports_prompt_cache_key(&gateway));

    assert_eq!(
        prompt_cache_key("openai", "gpt-5", "conversation"),
        prompt_cache_key("openai", "gpt-5", "conversation")
    );
    assert_ne!(
        prompt_cache_key("openai", "gpt-5", "conversation"),
        prompt_cache_key("openai", "gpt-4o", "conversation")
    );
    assert_ne!(
        prompt_cache_key("openai", "gpt-5", "conversation"),
        prompt_cache_key("anthropic", "gpt-5", "conversation")
    );
    assert_ne!(
        prompt_cache_key("openai", "gpt-5", "conversation"),
        prompt_cache_key("openai", "gpt-5", "other")
    );
}

#[test]
fn provider_error_event_is_not_treated_as_success() {
    let error = parse_google_events(vec![(
        "error".to_owned(),
        json!({ "error": { "message": "rate limited" } }),
    )])
    .unwrap_err();
    assert_eq!(error.code, "provider-error");
}

#[test]
fn rejects_unsupported_reasoning_shape_without_inventing_values() {
    assert!(openai_reasoning_effort(&Some(json!({ "kind": "auto" }))).is_none());
}

#[test]
fn anthropic_event_delta_skips_empty_text_chunks() {
    let start_empty = json!({
        "type": "content_block_start",
        "content_block": { "type": "text", "text": "" }
    });
    assert_eq!(
        anthropic_event_delta("content_block_start", &start_empty),
        None
    );
    let delta_empty = json!({
        "type": "content_block_delta",
        "delta": { "type": "text_delta", "text": "" }
    });
    assert_eq!(
        anthropic_event_delta("content_block_delta", &delta_empty),
        None
    );
    let delta_non_empty = json!({
        "type": "content_block_delta",
        "delta": { "type": "text_delta", "text": "Hello" }
    });
    assert_eq!(
        anthropic_event_delta("content_block_delta", &delta_non_empty),
        Some("Hello")
    );
}

#[test]
fn google_request_body_omits_empty_system_instruction_and_coalesces_roles() {
    let without_system = google_request_body(&[ProviderMessage::new("user", "hi")], &None);
    assert!(without_system.get("systemInstruction").is_none());

    let with_system = google_request_body(
        &[
            ProviderMessage::new("system", "be concise"),
            ProviderMessage::new("user", "part 1"),
            ProviderMessage::new("user", "part 2"),
        ],
        &Some(json!({ "kind": "effort", "value": "high" })),
    );
    assert_eq!(
        with_system.pointer("/systemInstruction/parts/0/text"),
        Some(&json!("be concise"))
    );
    assert_eq!(with_system["contents"].as_array().unwrap().len(), 1);
    assert_eq!(
        with_system["contents"][0]["parts"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        with_system.pointer("/generationConfig/thinkingConfig/thinkingLevel"),
        Some(&json!("high"))
    );
}

#[test]
fn google_text_filters_internal_thought_parts() {
    let payload = json!({
        "candidates": [{
            "content": {
                "parts": [
                    { "thought": true, "text": "```tool\n{\"tool\":\"replace_text\"}\n```" },
                    { "text": "Visible answer" }
                ]
            }
        }]
    });
    assert_eq!(google_text(&payload), "Visible answer");
}

#[test]
fn dispatches_per_dialect_reasoning_and_openrouter_claude_cache() {
    let msgs = vec![
        ProviderMessage::new("system", "Rule text. ".repeat(400)),
        ProviderMessage::new("user", "hello"),
    ];

    let deepseek = ResolvedProvider {
        id: "deepseek".into(),
        api: "https://api.deepseek.com".into(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let ds_body = openai_request_body(
        &deepseek,
        "deepseek-chat",
        &Some(json!({ "kind": "enabled" })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(ds_body["thinking"], json!({ "type": "enabled" }));

    let qwen = ResolvedProvider {
        id: "alibaba-cn".into(),
        api: "https://dashscope.aliyuncs.com/compatible-mode/v1".into(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let qwen_body = openai_request_body(
        &qwen,
        "qwen3.6-plus",
        &Some(json!({ "kind": "budget", "tokens": 8192 })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(qwen_body["enable_thinking"], json!(true));
    assert_eq!(qwen_body["thinking_budget"], json!(8192));

    let openrouter = ResolvedProvider {
        id: "openrouter".into(),
        api: "https://openrouter.ai/api/v1".into(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let or_body = openai_request_body(
        &openrouter,
        "anthropic/claude-sonnet-4.6",
        &Some(json!({ "kind": "effort", "value": "high" })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(or_body["reasoning"], json!({ "effort": "high" }));
    assert_eq!(
        or_body["messages"][0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
    assert_eq!(
        or_body["messages"][1]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );

    let anth = anthropic_request_body(
        "claude-sonnet-4-6",
        &Some(json!({ "kind": "effort", "value": "high" })),
        &msgs,
    );
    assert_eq!(anth["thinking"], json!({ "type": "adaptive" }));
    assert_eq!(anth["output_config"], json!({ "effort": "high" }));

    let anth_budget = anthropic_request_body(
        "claude-haiku-4-5",
        &Some(json!({ "kind": "budget", "tokens": 32_768 })),
        &msgs,
    );
    assert_eq!(anth_budget["thinking"]["budget_tokens"], json!(32_768));
}

#[test]
fn streaming_usage_merge_recomputes_misses_and_extracts_cache_writes() {
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    merge_openai_stream_usage(
        &mut usage,
        &json!({
            "prompt_tokens": 1000,
            "prompt_tokens_details": { "cached_tokens": 0 }
        }),
    );
    assert_eq!(usage.cache_miss_tokens, 1000);
    merge_openai_stream_usage(
        &mut usage,
        &json!({
            "prompt_tokens": 1000,
            "completion_tokens": 50,
            "prompt_tokens_details": { "cached_tokens": 800, "cache_write_tokens": 100 }
        }),
    );
    assert_eq!(usage.cache_read_tokens, 800);
    assert_eq!(usage.cache_write_tokens, 100);
    assert_eq!(usage.cache_miss_tokens, 100);
    assert!((usage.hit_rate - 0.8).abs() < 1e-9);
}

#[test]
fn streaming_usage_merge_sums_split_prompt_and_completion_chunks() {
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    merge_openai_stream_usage(&mut usage, &json!({ "prompt_tokens": 1000 }));
    assert_eq!(usage.prompt_tokens, 1000);
    assert_eq!(usage.total_tokens, 1000);

    merge_openai_stream_usage(&mut usage, &json!({ "completion_tokens": 50 }));
    assert_eq!(usage.prompt_tokens, 1000);
    assert_eq!(usage.completion_tokens, 50);
    assert_eq!(usage.total_tokens, 1050);

    let mut with_initial_total = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    merge_openai_stream_usage(
        &mut with_initial_total,
        &json!({ "prompt_tokens": 1000, "total_tokens": 1000 }),
    );
    assert_eq!(with_initial_total.total_tokens, 1000);
    merge_openai_stream_usage(&mut with_initial_total, &json!({ "completion_tokens": 50 }));
    assert_eq!(with_initial_total.total_tokens, 1050);
}

#[test]
fn streaming_usage_merge_prefers_explicit_total_tokens_and_preserves_across_cache_chunks() {
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    merge_openai_stream_usage(&mut usage, &json!({ "prompt_tokens": 1000 }));
    assert_eq!(usage.total_tokens, 1000);

    merge_openai_stream_usage(
        &mut usage,
        &json!({ "completion_tokens": 50, "total_tokens": 1200 }),
    );
    assert_eq!(usage.prompt_tokens, 1000);
    assert_eq!(usage.completion_tokens, 50);
    assert_eq!(usage.total_tokens, 1200);

    // A trailing cache-detail chunk without `total_tokens` must not clobber
    // an earlier higher explicit `total_tokens`.
    merge_openai_stream_usage(
        &mut usage,
        &json!({ "prompt_tokens_details": { "cached_tokens": 800 } }),
    );
    assert_eq!(usage.cache_read_tokens, 800);
    assert_eq!(usage.total_tokens, 1200);
}

#[test]
fn resolves_builtin_catalog_providers_beyond_initial_five() {
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    for id in [
        "openrouter",
        "xai",
        "groq",
        "mistral",
        "alibaba-cn",
        "zhipuai",
    ] {
        let resolved = resolve_provider(&store, id).unwrap();
        assert_eq!(resolved.id, id);
        assert!(
            resolved.api.starts_with("https://"),
            "id={id} api={}",
            resolved.api
        );
    }
}

#[test]
fn resolves_cached_remote_only_provider_without_unknown_provider_error() {
    use crate::providers::catalog::{builtin, builtin_providers, remote_catalog_cache};

    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();

    let mut merged = builtin_providers();
    merged.push(builtin(
        "remote-acme-ai",
        "Acme AI",
        "https://api.acme-ai.example/v1",
        ProviderProtocol::OpenaiCompatible,
        false,
    ));
    remote_catalog_cache().store(merged);

    let resolved = resolve_provider(&store, "remote-acme-ai")
        .expect("cached remote-only provider must resolve");
    assert_eq!(resolved.id, "remote-acme-ai");
    assert_eq!(resolved.api, "https://api.acme-ai.example/v1");
    assert!(matches!(
        resolved.protocol,
        ProviderProtocol::OpenaiCompatible
    ));

    let missing = resolve_provider(&store, "definitely-missing-provider").unwrap_err();
    assert_eq!(missing.code, codes::UNKNOWN_PROVIDER);
}

#[test]
fn cold_start_resolves_persisted_remote_provider_offline_and_handles_corrupt_snapshot() {
    use crate::providers::catalog::{
        builtin, builtin_provider, builtin_providers, CATALOG_SNAPSHOT_FILENAME,
    };

    let remote_id = "remote-cold-restart-provider";
    assert!(
        builtin_provider(remote_id).is_none(),
        "test fixture provider must not be in BUILTIN_CATALOG"
    );

    let temp = tempfile::tempdir().unwrap();
    let app_data_dir = temp.path().to_path_buf();

    // First session persists a merged catalog snapshot containing a non-builtin provider.
    {
        let first_store = ProviderStore::new_for_test(app_data_dir.clone()).unwrap();
        let mut merged = builtin_providers();
        merged.push(builtin(
            remote_id,
            "Cold Restart Provider",
            "https://api.cold-restart.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ));
        first_store.catalog().store(merged);
        assert!(app_data_dir.join(CATALOG_SNAPSHOT_FILENAME).is_file());
    }

    // Cold restart with a brand new ProviderStore must resolve the remote provider offline.
    let restarted_store = ProviderStore::new_for_test(app_data_dir.clone()).unwrap();
    assert!(
        restarted_store.catalog().fresh_providers().is_none(),
        "cold-start hydrated snapshot must have expired TTL"
    );
    let resolved = resolve_provider(&restarted_store, remote_id)
        .expect("cold-start resolve_provider must succeed offline from persisted snapshot");
    assert_eq!(resolved.id, remote_id);
    assert_eq!(resolved.api, "https://api.cold-restart.example/v1");
    assert!(matches!(
        resolved.protocol,
        ProviderProtocol::OpenaiCompatible
    ));

    // Corrupt snapshot file on disk must not fail startup and must fall back to BUILTIN_CATALOG.
    let corrupt_dir = tempfile::tempdir().unwrap();
    std::fs::write(
        corrupt_dir.path().join(CATALOG_SNAPSHOT_FILENAME),
        b"{truncated-json",
    )
    .unwrap();
    let corrupt_store = ProviderStore::new_for_test(corrupt_dir.path().to_path_buf()).unwrap();
    assert!(corrupt_store.catalog().cached_providers().is_none());
    let builtin_resolved =
        resolve_provider(&corrupt_store, "openai").expect("builtin fallback must resolve");
    assert_eq!(builtin_resolved.id, "openai");
    let unknown_err = resolve_provider(&corrupt_store, remote_id).unwrap_err();
    assert_eq!(unknown_err.code, codes::UNKNOWN_PROVIDER);
}

#[tokio::test]
async fn retries_transient_429_and_downgrades_400_stream_options() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let responses: &[&[u8]] = &[
            b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
            b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: 53\r\nConnection: close\r\n\r\n{\"error\":{\"message\":\"unknown field: stream_options\"}}",
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"recovered\"}}]}\n\ndata: [DONE]\n\n",
        ];
        for reply in responses {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            stream.write_all(reply).unwrap();
            let _ = stream.flush();
        }
    });
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    let url = format!("http://{address}/v1");
    store.set_base_url("ollama", &url).await.unwrap();
    let result = complete(
        &store,
        &test_agent(),
        &[ProviderMessage::new("user", "hi")],
        "conv",
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    handle.join().unwrap();
    assert_eq!(result.text, "recovered");
}

#[test]
fn ignores_null_error_fields_across_provider_payloads() {
    let (openai_text, _, _) = parse_openai_events(
        vec![(
            "message".to_owned(),
            json!({
                "error": null,
                "choices": [{ "delta": { "content": "ok-openai" } }]
            }),
        )],
        true,
    )
    .unwrap();
    assert_eq!(openai_text, "ok-openai");

    let (anthropic_text, _) = parse_anthropic_events(vec![
        (
            "content_block_delta".to_owned(),
            json!({
                "type": "content_block_delta",
                "error": null,
                "delta": { "type": "text_delta", "text": "ok-anthropic" }
            }),
        ),
        ("message_stop".to_owned(), json!({ "type": "message_stop" })),
    ])
    .unwrap();
    assert_eq!(anthropic_text, "ok-anthropic");

    let (google_text, _) = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "error": null,
            "candidates": [{
                "content": { "parts": [{ "text": "ok-google" }] },
                "finishReason": "STOP"
            }]
        }),
    )])
    .unwrap();
    assert_eq!(google_text, "ok-google");

    let non_null_err = check_provider_error(&json!({ "error": "upstream failed" })).unwrap_err();
    assert_eq!(non_null_err.code, "provider-error");
    assert_eq!(non_null_err.message, "upstream failed");
}

#[test]
fn anthropic_stream_usage_gates_cache_miss_tokens_on_measured() {
    let (text, unmeasured) = parse_anthropic_events(vec![
        (
            "message_start".to_owned(),
            json!({
                "type": "message_start",
                "message": { "usage": { "input_tokens": 42 } }
            }),
        ),
        (
            "content_block_delta".to_owned(),
            json!({
                "type": "content_block_delta",
                "delta": { "type": "text_delta", "text": "hello" }
            }),
        ),
        (
            "message_delta".to_owned(),
            json!({
                "type": "message_delta",
                "usage": { "output_tokens": 8 }
            }),
        ),
        ("message_stop".to_owned(), json!({ "type": "message_stop" })),
    ])
    .unwrap();
    assert_eq!(text, "hello");
    assert!(!unmeasured.measured);
    assert_eq!(unmeasured.prompt_tokens, 42);
    assert_eq!(unmeasured.cache_miss_tokens, 0);
    assert_eq!(unmeasured.completion_tokens, 8);
    assert_eq!(unmeasured.total_tokens, 50);
    assert!((unmeasured.hit_rate - 0.0).abs() < f64::EPSILON);

    let (_, measured_later) = parse_anthropic_events(vec![
        (
            "message_start".to_owned(),
            json!({
                "type": "message_start",
                "message": { "usage": { "input_tokens": 15 } }
            }),
        ),
        (
            "content_block_delta".to_owned(),
            json!({
                "type": "content_block_delta",
                "delta": { "type": "text_delta", "text": "world" }
            }),
        ),
        (
            "message_delta".to_owned(),
            json!({
                "type": "message_delta",
                "usage": {
                    "cache_read_input_tokens": 60,
                    "cache_creation_input_tokens": 25,
                    "output_tokens": 10
                }
            }),
        ),
        ("message_stop".to_owned(), json!({ "type": "message_stop" })),
    ])
    .unwrap();
    assert!(measured_later.measured);
    assert_eq!(measured_later.cache_miss_tokens, 15);
    assert_eq!(measured_later.cache_read_tokens, 60);
    assert_eq!(measured_later.cache_write_tokens, 25);
    assert_eq!(measured_later.prompt_tokens, 100);
    assert_eq!(measured_later.completion_tokens, 10);
    assert_eq!(measured_later.total_tokens, 110);
    assert!((measured_later.hit_rate - 0.6).abs() < 1e-9);
}

#[test]
fn google_stream_merges_partial_usage_metadata_chunks() {
    let (text, usage) = parse_google_events(vec![
        (
            "message".to_owned(),
            json!({
                "candidates": [{ "content": { "parts": [{ "text": "Hel" }] } }],
                "usageMetadata": {
                    "promptTokenCount": 100,
                    "cachedContentTokenCount": 60,
                    "thoughtsTokenCount": 20,
                    "totalTokenCount": 120
                }
            }),
        ),
        (
            "message".to_owned(),
            json!({
                "candidates": [{
                    "content": { "parts": [{ "text": "lo" }] },
                    "finishReason": "STOP"
                }],
                "usageMetadata": {
                    "candidatesTokenCount": 30
                }
            }),
        ),
    ])
    .unwrap();
    assert_eq!(text, "Hello");
    assert!(usage.measured);
    assert_eq!(usage.prompt_tokens, 100);
    assert_eq!(usage.cache_read_tokens, 60);
    assert_eq!(usage.cache_miss_tokens, 40);
    assert_eq!(usage.completion_tokens, 30);
    assert_eq!(usage.reasoning_tokens, 20);
    assert_eq!(usage.total_tokens, 150);
    assert!((usage.hit_rate - 0.6).abs() < 1e-9);
}

#[test]
fn parse_retry_after_clamps_huge_floats_and_rejects_invalid_numbers() {
    use reqwest::header::HeaderValue;
    use std::time::Duration;

    let max = Duration::from_secs(15);
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("1e30"))),
        Some(max)
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("18446744073709551616"))),
        Some(max)
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("2.5"))),
        Some(Duration::from_millis(2500))
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("-1"))),
        None
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("-0.5"))),
        None
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("NaN"))),
        None
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("inf"))),
        None
    );
    assert_eq!(
        parse_retry_after(Some(&HeaderValue::from_static("-inf"))),
        None
    );
}

#[test]
fn parse_retry_after_parses_rfc9110_http_dates() {
    use reqwest::header::HeaderValue;
    use std::time::{Duration, UNIX_EPOCH};

    let anchor = UNIX_EPOCH + Duration::from_secs(784_111_777);

    let future_within_cap = HeaderValue::from_static("Sun, 06 Nov 1994 08:49:42 GMT");
    assert_eq!(
        parse_retry_after_at(Some(&future_within_cap), anchor),
        Some(Duration::from_secs(5))
    );

    let future_beyond_cap = HeaderValue::from_static("Sun, 06 Nov 1994 08:51:37 GMT");
    assert_eq!(
        parse_retry_after_at(Some(&future_beyond_cap), anchor),
        Some(Duration::from_secs(15))
    );

    let past = HeaderValue::from_static("Sun, 06 Nov 1994 08:49:00 GMT");
    assert_eq!(
        parse_retry_after_at(Some(&past), anchor),
        Some(Duration::ZERO)
    );

    let pre_epoch = HeaderValue::from_static("Wed, 31 Dec 1969 23:59:59 GMT");
    assert_eq!(
        parse_retry_after_at(Some(&pre_epoch), anchor),
        Some(Duration::ZERO)
    );

    for invalid in [
        "Sun, 31 Feb 1994 08:49:37 GMT",
        "Wed, 29 Feb 2023 00:00:00 GMT",
        "Sun, 06 Nov 1994 24:00:00 GMT",
        "Sun, 06 Nov 1994 08:49:37 UTC",
        "not-a-date",
    ] {
        let header = HeaderValue::from_static(invalid);
        assert_eq!(
            parse_retry_after_at(Some(&header), anchor),
            None,
            "{invalid}"
        );
    }
}

#[tokio::test]
async fn large_502_error_response_returns_provider_http_error() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let body_size = MAX_PROVIDER_BODY_BYTES + 1024;
    let handle = std::thread::spawn(move || {
        let mut body = Vec::with_capacity(body_size);
        let prefix = b"<html><body>upstream gateway overloaded</body></html>";
        body.extend_from_slice(prefix);
        body.resize(body_size, b'x');
        let headers = format!(
            "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html\r\nRetry-After: 0\r\nContent-Length: {body_size}\r\nConnection: close\r\n\r\n"
        );
        for _ in 0..4 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(headers.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        }
    });
    let client = reqwest::Client::new();
    let request = client.post(format!("http://{address}/v1/chat/completions"));
    let error = send_provider_payload(request, &CancellationToken::new(), None)
        .await
        .err()
        .expect("502 should return an error");
    handle.join().unwrap();
    assert_eq!(error.code, codes::PROVIDER_HTTP_ERROR);
    assert!(error.retryable);
    assert_eq!(
        error
            .details
            .as_ref()
            .and_then(|d| d.get("status"))
            .and_then(Value::as_u64),
        Some(502)
    );
    assert!(error.message.contains("502"), "message={}", error.message);
    assert!(
        error.message.contains("upstream gateway overloaded"),
        "message={}",
        error.message
    );
}

#[tokio::test]
async fn mid_stream_sse_drop_maps_to_retryable_transport_error() {
    let response = concat!(
        "HTTP/1.1 200 OK\r\n",
        "Content-Type: text/event-stream\r\n",
        "Transfer-Encoding: chunked\r\n",
        "Connection: close\r\n\r\n",
        "31\r\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n\r\n",
        "20\r\n",
        "data: truncated",
    );
    let address = serve_once(response.as_bytes(), None);
    let client = reqwest::Client::new();
    let request = client.post(format!("http://{address}/v1/chat/completions"));
    let error = send_provider_payload(request, &CancellationToken::new(), None)
        .await
        .err()
        .expect("truncated chunked stream should fail");
    assert_eq!(error.code, codes::HTTP_ERROR);
    assert!(error.retryable);
}

#[test]
fn downgrade_cache_is_scoped_per_model() {
    let google = ResolvedProvider {
        id: "google-model-scope-test".to_owned(),
        api: "https://generativelanguage.googleapis.com".to_owned(),
        protocol: ProviderProtocol::Google,
        is_local: false,
    };
    let cred = credential_fingerprint(Some("google-scope-test-key"));
    assert_eq!(
        cached_unsupported_features(&google, "gemini-2.0-flash", &cred),
        0
    );
    assert_eq!(
        cached_unsupported_features(&google, "gemini-2.5-pro", &cred),
        0
    );

    record_unsupported_features(&google, "gemini-2.0-flash", &cred, FEAT_THINKING);

    assert_eq!(
        cached_unsupported_features(&google, "gemini-2.0-flash", &cred),
        FEAT_THINKING
    );
    assert_eq!(
        cached_unsupported_features(&google, "gemini-2.5-pro", &cred),
        0
    );
}

#[test]
fn is_http_400_requires_exact_400_status_and_ignores_body_substrings() {
    let err_500_with_400_body = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 500 Internal Server Error: upstream returned HTTP 400 Bad Request (400 tokens)",
    )
    .with_details(json!({ "status": 500 }));
    assert!(!is_http_400(&err_500_with_400_body));

    let err_429_with_400_body = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 429 Too Many Requests: limit is 400 requests/min",
    )
    .with_details(json!({ "status": 429 }));
    assert!(!is_http_400(&err_429_with_400_body));

    let err_502_no_details = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 502 Bad Gateway: upstream 400 error",
    );
    assert!(!is_http_400(&err_502_no_details));

    let err_4001_no_details = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 4001: custom code",
    );
    assert!(!is_http_400(&err_4001_no_details));

    let non_http_error = AppError::new(
        codes::PROVIDER_ERROR,
        "Provider returned HTTP 400 Bad Request: wrong code",
    );
    assert!(!is_http_400(&non_http_error));

    let real_400_with_details = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 400 Bad Request: unknown field",
    )
    .with_details(json!({ "status": 400 }));
    assert!(is_http_400(&real_400_with_details));

    let real_400_prefix_only = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 400 Bad Request: unknown field",
    );
    assert!(is_http_400(&real_400_prefix_only));
}

#[tokio::test]
async fn exhausted_downgrade_loop_propagates_last_upstream_error() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let bodies = [
            r#"{"error":{"message":"unknown field: stream_options"}}"#,
            r#"{"error":{"message":"unknown field: reasoning_effort"}}"#,
            r#"{"error":{"message":"unknown field: thinking"}}"#,
            r#"{"error":{"message":"unknown field: prompt_cache_key"}}"#,
            r#"{"error":{"message":"unknown field: reasoning_content (upstream-final-400)"}}"#,
        ];
        for body in bodies {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let reply = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(reply.as_bytes()).unwrap();
            let _ = stream.flush();
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    let provider = ResolvedProvider {
        id: "exhausted-downgrade-test".to_owned(),
        api: format!("http://{address}/v1?proxy=opencode.ai"),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: true,
    };
    let mut assistant = ProviderMessage::new("assistant", "prior");
    assistant.reasoning_content = Some("prior thought".to_owned());
    let messages = vec![
        ProviderMessage::new("user", "hi"),
        assistant,
        ProviderMessage::new("user", "next"),
    ];
    let cancellation = CancellationToken::new();
    let context = CompletionContext {
        conversation_id: "conv",
        cancellation: &cancellation,
        on_delta: None,
    };
    let error = complete_openai(
        &store,
        &provider,
        "deepseek-r1",
        &Some(json!({ "kind": "effort", "value": "high" })),
        &messages,
        &context,
    )
    .await
    .unwrap_err();
    handle.join().unwrap();

    assert_eq!(error.code, codes::PROVIDER_HTTP_ERROR);
    assert!(
        error.message.contains("upstream-final-400"),
        "expected upstream error message, got: {}",
        error.message
    );
}

#[test]
fn google_stream_url_preserves_unreserved_chars_and_strips_models_prefix() {
    let base = "https://generativelanguage.googleapis.com";
    let expected =
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse";
    assert_eq!(google_stream_url(base, "gemini-2.5-pro"), expected);
    assert_eq!(google_stream_url(base, "models/gemini-2.5-pro"), expected);
    assert_eq!(
        google_stream_url(
            "https://generativelanguage.googleapis.com/v1beta/",
            "models/gemini_2.5-pro~preview"
        ),
        "https://generativelanguage.googleapis.com/v1beta/models/gemini_2.5-pro~preview:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        google_stream_url(base, "gemini 2.5/extra?foo=bar"),
        "https://generativelanguage.googleapis.com/v1beta/models/gemini%202.5%2Fextra%3Ffoo%3Dbar:streamGenerateContent?alt=sse"
    );
}

#[test]
fn reasoning_dialects_emit_protocol_valid_payloads() {
    let msgs = vec![ProviderMessage::new("user", "hello")];

    let official_openai = ResolvedProvider {
        id: "openai".to_owned(),
        api: "https://api.openai.com/v1".to_owned(),
        protocol: ProviderProtocol::Openai,
        is_local: false,
    };
    let openai_budget = openai_request_body(
        &official_openai,
        "gpt-5",
        &Some(json!({ "kind": "budget", "tokens": 8192 })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(openai_budget["reasoning_effort"], json!("medium"));
    assert!(openai_budget.get("thinking").is_none());

    let openai_budget_high = openai_request_body(
        &official_openai,
        "gpt-5",
        &Some(json!({ "kind": "budget", "tokens": 16_384 })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(openai_budget_high["reasoning_effort"], json!("high"));
    assert!(openai_budget_high.get("thinking").is_none());

    let openai_budget_low = openai_request_body(
        &official_openai,
        "gpt-5",
        &Some(json!({ "kind": "budget", "tokens": 1024 })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(openai_budget_low["reasoning_effort"], json!("low"));

    let generic_compat = ResolvedProvider {
        id: "custom-gateway".to_owned(),
        api: "https://gateway.example/v1".to_owned(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let compat_enabled = openai_request_body(
        &generic_compat,
        "gpt-5",
        &Some(json!({ "kind": "enabled" })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(compat_enabled["reasoning_effort"], json!("medium"));
    assert!(compat_enabled.get("thinking").is_none());

    let compat_disabled = openai_request_body(
        &generic_compat,
        "gpt-5",
        &Some(json!({ "kind": "disabled" })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(compat_disabled["reasoning_effort"], json!("none"));
    assert!(compat_disabled.get("thinking").is_none());

    let compat_budget = openai_request_body(
        &generic_compat,
        "gpt-5",
        &Some(json!({ "kind": "budget", "tokens": 16_384 })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(compat_budget["reasoning_effort"], json!("high"));
    assert!(compat_budget.get("thinking").is_none());

    let qwq_body = openai_request_body(
        &generic_compat,
        "qwq-32b",
        &Some(json!({ "kind": "budget", "tokens": 4096 })),
        &msgs,
        "conv",
        0,
    );
    assert_eq!(qwq_body["enable_thinking"], json!(true));
    assert_eq!(qwq_body["thinking_budget"], json!(4096));
    assert!(qwq_body.get("thinking").is_none());

    let anth_disabled = anthropic_request_body(
        "claude-sonnet-4-6",
        &Some(json!({ "kind": "disabled" })),
        &msgs,
    );
    assert_eq!(anth_disabled["thinking"], json!({ "type": "disabled" }));

    let anth_disabled_downgraded = anthropic_request_body_with_flags(
        "claude-sonnet-4-6",
        &Some(json!({ "kind": "disabled" })),
        &msgs,
        FEAT_THINKING,
    );
    assert!(anth_disabled_downgraded.get("thinking").is_none());

    let anth_xhigh = anthropic_request_body(
        "claude-opus-4-6",
        &Some(json!({ "kind": "effort", "value": "xhigh" })),
        &msgs,
    );
    assert_eq!(anth_xhigh["thinking"], json!({ "type": "adaptive" }));
    assert_eq!(anth_xhigh["output_config"], json!({ "effort": "max" }));
}

fn count_anthropic_cache_control_blocks(body: &Value) -> usize {
    let system_count = body
        .get("system")
        .and_then(Value::as_array)
        .map(|blocks| {
            blocks
                .iter()
                .filter(|block| block.get("cache_control").is_some())
                .count()
        })
        .unwrap_or(0);
    let message_count = body
        .get("messages")
        .and_then(Value::as_array)
        .map(|messages| {
            messages
                .iter()
                .filter_map(|message| message.get("content").and_then(Value::as_array))
                .flatten()
                .filter(|block| block.get("cache_control").is_some())
                .count()
        })
        .unwrap_or(0);
    system_count + message_count
}

#[test]
fn anthropic_body_preserves_system_prefix_block_and_breakpoint_when_synthesis_added() {
    let static_system = "Static document protocol and agent instructions. ".repeat(110);
    let synthesis_directive =
        "This is a synthesis pass. Return prose only and do not emit any tool block.";

    let work_messages = vec![
        ProviderMessage::new("system", static_system.clone()),
        ProviderMessage::new("user", "draft section 1"),
        ProviderMessage::new("assistant", "done"),
        ProviderMessage::new("user", "review"),
    ];
    let synthesis_messages = vec![
        ProviderMessage::new("system", static_system),
        ProviderMessage::new("system", synthesis_directive),
        ProviderMessage::new("user", "synthesize contributions"),
    ];

    let work_body = anthropic_request_body("claude-sonnet-4-6", &None, &work_messages);
    let synthesis_body = anthropic_request_body("claude-sonnet-4-6", &None, &synthesis_messages);

    let work_system = work_body["system"].as_array().unwrap();
    let synthesis_system = synthesis_body["system"].as_array().unwrap();
    assert_eq!(work_system.len(), 1);
    assert_eq!(synthesis_system.len(), 2);
    assert_eq!(work_system[0], synthesis_system[0]);
    assert_eq!(synthesis_system[0]["cache_control"]["type"], "ephemeral");
    assert_eq!(synthesis_system[1]["text"], synthesis_directive);
    assert!(synthesis_system[1].get("cache_control").is_none());
    assert!(count_anthropic_cache_control_blocks(&work_body) <= ANTHROPIC_CACHE_BREAKPOINT_CAP);
    assert!(
        count_anthropic_cache_control_blocks(&synthesis_body) <= ANTHROPIC_CACHE_BREAKPOINT_CAP
    );
}

#[test]
fn anthropic_body_places_single_breakpoint_at_cumulative_static_prefix_boundary() {
    let doc_protocol = "Document protocol rule. ".repeat(90);
    let agent_prompt = "Role-specific analysis guidance. ".repeat(90);
    let synthesis_directive =
        "This is a synthesis pass. Return prose only and do not emit any tool block.";

    let work_messages = vec![
        ProviderMessage::new("system", doc_protocol.clone()),
        ProviderMessage::new("system", agent_prompt.clone()),
        ProviderMessage::new("user", "work task"),
    ];
    let synthesis_messages = vec![
        ProviderMessage::new("system", doc_protocol),
        ProviderMessage::new("system", agent_prompt),
        ProviderMessage::new("system", synthesis_directive),
        ProviderMessage::new("user", "synthesis task"),
    ];

    let work_body = anthropic_request_body("claude-sonnet-4-6", &None, &work_messages);
    let synthesis_body = anthropic_request_body("claude-sonnet-4-6", &None, &synthesis_messages);

    let work_system = work_body["system"].as_array().unwrap();
    let synthesis_system = synthesis_body["system"].as_array().unwrap();
    assert_eq!(work_system.len(), 2);
    assert_eq!(synthesis_system.len(), 3);
    assert_eq!(work_system[0], synthesis_system[0]);
    assert_eq!(work_system[1], synthesis_system[1]);
    assert!(synthesis_system[0].get("cache_control").is_none());
    assert_eq!(synthesis_system[1]["cache_control"]["type"], "ephemeral");
    assert!(synthesis_system[2].get("cache_control").is_none());
    assert!(
        count_anthropic_cache_control_blocks(&synthesis_body) <= ANTHROPIC_CACHE_BREAKPOINT_CAP
    );
}

#[test]
fn anthropic_body_omits_system_cache_control_when_unsupported_and_skips_blank_system_messages() {
    let static_system = "Static system prompt block. ".repeat(180);
    let messages = vec![
        ProviderMessage::new("system", "   \n\t  "),
        ProviderMessage::new("system", static_system),
        ProviderMessage::new("system", "Trailing synthesis directive."),
        ProviderMessage::new("user", "hello"),
    ];

    let downgraded = anthropic_request_body_with_flags(
        "claude-sonnet-4-6",
        &None,
        &messages,
        FEAT_CACHE_CONTROL,
    );
    let system_blocks = downgraded["system"].as_array().unwrap();
    assert_eq!(system_blocks.len(), 2);
    assert_eq!(count_anthropic_cache_control_blocks(&downgraded), 0);

    let blank_only = vec![
        ProviderMessage::new("system", ""),
        ProviderMessage::new("system", "  \n "),
        ProviderMessage::new("user", "hello"),
    ];
    let blank_body = anthropic_request_body("claude-sonnet-4-6", &None, &blank_only);
    assert!(blank_body.get("system").is_none());
}

#[tokio::test]
async fn permanent_4xx_statuses_are_non_retryable_while_429_and_502_stay_retryable() {
    let client = reqwest::Client::new();

    for (status, reason) in [
        (400u16, "Bad Request"),
        (401, "Unauthorized"),
        (403, "Forbidden"),
        (404, "Not Found"),
        (422, "Unprocessable Entity"),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let body = r#"{"error":{"message":"permanent client failure"}}"#;
            let reply = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            stream.write_all(reply.as_bytes()).unwrap();
            let _ = stream.flush();
        });
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let error = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .err()
            .expect("permanent 4xx should return an error");
        handle.join().unwrap();
        assert_eq!(error.code, codes::PROVIDER_HTTP_ERROR);
        assert!(
            !error.retryable,
            "expected HTTP {status} to be non-retryable"
        );
        assert_eq!(
            error
                .details
                .as_ref()
                .and_then(|d| d.get("status"))
                .and_then(Value::as_u64),
            Some(u64::from(status))
        );
    }

    for (status, reason) in [(429u16, "Too Many Requests"), (502, "Bad Gateway")] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let body = r#"{"error":{"message":"transient upstream failure"}}"#;
            let reply = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nRetry-After: 0\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                stream.write_all(reply.as_bytes()).unwrap();
                let _ = stream.flush();
            }
        });
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let error = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .err()
            .expect("transient status should return an error after retries");
        handle.join().unwrap();
        assert_eq!(error.code, codes::PROVIDER_HTTP_ERROR);
        assert!(error.retryable, "expected HTTP {status} to stay retryable");
        assert_eq!(
            error
                .details
                .as_ref()
                .and_then(|d| d.get("status"))
                .and_then(Value::as_u64),
            Some(u64::from(status))
        );
    }
}

#[test]
fn parse_anthropic_events_reports_stop_reasons_and_thinking_without_leaking_thoughts() {
    let secret = "TOP_SECRET_INTERNAL_THINKING";
    let exhausted = parse_anthropic_events(vec![
        (
            "content_block_start".to_owned(),
            json!({
                "type": "content_block_start",
                "content_block": { "type": "thinking", "thinking": "" }
            }),
        ),
        (
            "content_block_delta".to_owned(),
            json!({
                "type": "content_block_delta",
                "delta": { "type": "thinking_delta", "thinking": secret }
            }),
        ),
        (
            "message_delta".to_owned(),
            json!({
                "type": "message_delta",
                "delta": { "stop_reason": "max_tokens" }
            }),
        ),
    ])
    .unwrap_err();
    assert_eq!(exhausted.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(exhausted.message.contains("max_tokens"));
    assert!(exhausted.message.contains("thinking"));
    assert!(!exhausted.message.contains(secret));

    let redacted_exhausted = parse_anthropic_events(vec![
        (
            "content_block_start".to_owned(),
            json!({
                "type": "content_block_start",
                "content_block": { "type": "redacted_thinking", "data": "opaque" }
            }),
        ),
        (
            "message_delta".to_owned(),
            json!({
                "type": "message_delta",
                "delta": { "stop_reason": "max_tokens" }
            }),
        ),
    ])
    .unwrap_err();
    assert_eq!(redacted_exhausted.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(redacted_exhausted.message.contains("max_tokens"));
    assert!(redacted_exhausted.message.contains("thinking"));

    let refusal = parse_anthropic_events(vec![(
        "message_delta".to_owned(),
        json!({
            "type": "message_delta",
            "delta": { "stop_reason": "refusal" }
        }),
    )])
    .unwrap_err();
    assert_eq!(refusal.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(refusal.message.contains("refusal"));

    let other_reason = parse_anthropic_events(vec![(
        "message_delta".to_owned(),
        json!({
            "type": "message_delta",
            "delta": { "stop_reason": "end_turn" }
        }),
    )])
    .unwrap_err();
    assert_eq!(other_reason.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(other_reason.message.contains("stop_reason: end_turn"));

    let thinking_only = parse_anthropic_events(vec![(
        "content_block_delta".to_owned(),
        json!({
            "type": "content_block_delta",
            "delta": { "type": "thinking_delta", "thinking": secret }
        }),
    )])
    .unwrap_err();
    assert_eq!(thinking_only.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(thinking_only.message.contains("thinking"));
    assert!(!thinking_only.message.contains(secret));

    let missing_reason = parse_anthropic_events(vec![]).unwrap_err();
    assert_eq!(missing_reason.code, codes::INVALID_PROVIDER_RESPONSE);
    assert_eq!(
        missing_reason.message,
        "Anthropic SSE response did not contain assistant text"
    );
}

#[test]
fn parse_google_events_reports_finish_reasons_block_reasons_and_thoughts() {
    let secret = "TOP_SECRET_GEMINI_THOUGHT";
    let blocked = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "promptFeedback": { "blockReason": "SAFETY" }
        }),
    )])
    .unwrap_err();
    assert_eq!(blocked.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(blocked.message.contains("blockReason: SAFETY"));

    let exhausted_with_part = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "candidates": [{
                "content": { "parts": [{ "thought": true, "text": secret }] },
                "finishReason": "MAX_TOKENS"
            }]
        }),
    )])
    .unwrap_err();
    assert_eq!(exhausted_with_part.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(exhausted_with_part.message.contains("MAX_TOKENS"));
    assert!(exhausted_with_part.message.contains("thinking"));
    assert!(!exhausted_with_part.message.contains(secret));

    let exhausted_with_tokens = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "candidates": [{ "finishReason": "MAX_TOKENS" }],
            "usageMetadata": { "thoughtsTokenCount": 512 }
        }),
    )])
    .unwrap_err();
    assert_eq!(exhausted_with_tokens.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(exhausted_with_tokens.message.contains("MAX_TOKENS"));
    assert!(exhausted_with_tokens.message.contains("thinking"));

    let safety = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "candidates": [{ "finishReason": "SAFETY" }]
        }),
    )])
    .unwrap_err();
    assert_eq!(safety.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(safety.message.contains("finishReason: SAFETY"));

    let max_tokens_no_thoughts = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "candidates": [{ "finishReason": "MAX_TOKENS" }]
        }),
    )])
    .unwrap_err();
    assert_eq!(
        max_tokens_no_thoughts.code,
        codes::INVALID_PROVIDER_RESPONSE
    );
    assert!(max_tokens_no_thoughts
        .message
        .contains("finishReason: MAX_TOKENS"));
    assert!(!max_tokens_no_thoughts.message.contains("thinking"));

    let thought_only = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "candidates": [{
                "content": { "parts": [{ "thought": true, "text": secret }] },
                "finishReason": "STOP"
            }]
        }),
    )])
    .unwrap_err();
    assert_eq!(thought_only.code, codes::INVALID_PROVIDER_RESPONSE);
    assert!(thought_only.message.contains("thought"));
    assert!(thought_only.message.contains("STOP"));
    assert!(!thought_only.message.contains(secret));

    let missing_reason = parse_google_events(vec![]).unwrap_err();
    assert_eq!(missing_reason.code, codes::INVALID_PROVIDER_RESPONSE);
    assert_eq!(
        missing_reason.message,
        "Google SSE response did not contain assistant text"
    );
}

#[tokio::test]
async fn complete_anthropic_and_google_json_empty_responses_report_reasons_without_leaks() {
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new_for_test(temp.path().to_path_buf()).unwrap();
    store.set_api_key("anthropic", "test-key").await.unwrap();
    store.set_api_key("google", "test-key").await.unwrap();
    let cancellation = CancellationToken::new();
    let context = CompletionContext {
        conversation_id: "conv",
        cancellation: &cancellation,
        on_delta: None,
    };
    let messages = vec![ProviderMessage::new("user", "hi")];

    let anthropic_cases: &[(&str, &str, Option<&str>)] = &[
        (
            r#"{"content":[{"type":"thinking","thinking":"SECRET_ANTHROPIC_THOUGHT"}],"stop_reason":"max_tokens"}"#,
            "max_tokens",
            Some("SECRET_ANTHROPIC_THOUGHT"),
        ),
        (r#"{"content":[],"stop_reason":"refusal"}"#, "refusal", None),
        (
            r#"{"content":[]}"#,
            "Anthropic response did not contain assistant text",
            None,
        ),
    ];

    for (body, expected_substring, forbidden_substring) in anthropic_cases {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = (*body).to_owned();
        let handle = std::thread::spawn(move || {
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            stream.write_all(reply.as_bytes()).unwrap();
            let _ = stream.flush();
        });
        let provider = ResolvedProvider {
            id: "anthropic".to_owned(),
            api: format!("http://{address}"),
            protocol: ProviderProtocol::Anthropic,
            is_local: false,
        };
        let error = complete_anthropic(
            &store,
            &provider,
            "claude-sonnet-4-6",
            &None,
            &messages,
            &context,
        )
        .await
        .unwrap_err();
        handle.join().unwrap();
        assert_eq!(error.code, codes::INVALID_PROVIDER_RESPONSE);
        assert!(
            error.message.contains(expected_substring),
            "expected `{expected_substring}` in `{}`",
            error.message
        );
        if let Some(secret) = forbidden_substring {
            assert!(!error.message.contains(secret));
        }
    }

    let google_cases: &[(&str, &str, Option<&str>)] = &[
        (
            r#"{"promptFeedback":{"blockReason":"PROHIBITED_CONTENT"}}"#,
            "blockReason: PROHIBITED_CONTENT",
            None,
        ),
        (
            r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"SECRET_GOOGLE_THOUGHT"}]},"finishReason":"MAX_TOKENS"}]}"#,
            "MAX_TOKENS",
            Some("SECRET_GOOGLE_THOUGHT"),
        ),
        (
            r#"{"candidates":[{"finishReason":"SAFETY"}]}"#,
            "finishReason: SAFETY",
            None,
        ),
        (
            r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"SECRET_GOOGLE_THOUGHT"}]}}]}"#,
            "thought",
            Some("SECRET_GOOGLE_THOUGHT"),
        ),
        (
            r#"{"candidates":[]}"#,
            "Google response did not contain assistant text",
            None,
        ),
    ];

    for (body, expected_substring, forbidden_substring) in google_cases {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = (*body).to_owned();
        let handle = std::thread::spawn(move || {
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            stream.write_all(reply.as_bytes()).unwrap();
            let _ = stream.flush();
        });
        let provider = ResolvedProvider {
            id: "google".to_owned(),
            api: format!("http://{address}"),
            protocol: ProviderProtocol::Google,
            is_local: false,
        };
        let error = complete_google(
            &store,
            &provider,
            "gemini-2.5-pro",
            &None,
            &messages,
            &context,
        )
        .await
        .unwrap_err();
        handle.join().unwrap();
        assert_eq!(error.code, codes::INVALID_PROVIDER_RESPONSE);
        assert!(
            error.message.contains(expected_substring),
            "expected `{expected_substring}` in `{}`",
            error.message
        );
        if let Some(secret) = forbidden_substring {
            assert!(!error.message.contains(secret));
        }
    }
}

#[tokio::test]
async fn sse_in_stream_error_fails_fast_without_waiting_for_eof() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf);
        let initial = concat!(
            "HTTP/1.1 200 OK\r\n",
            "Content-Type: text/event-stream\r\n",
            "Connection: close\r\n\r\n",
            "data: {\"error\":{\"message\":\"upstream overloaded\"}}\n\n",
        );
        stream.write_all(initial.as_bytes()).unwrap();
        stream.flush().unwrap();
        for _ in 0..200 {
            if server_stop.load(Ordering::Relaxed) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
            if stream.write_all(b": keep-alive\n\n").is_err() || stream.flush().is_err() {
                break;
            }
        }
    });

    let observed = std::sync::Mutex::new(Vec::new());
    let observer = |event: &str, value: &Value| -> AppResult<()> {
        observed
            .lock()
            .unwrap()
            .push((event.to_owned(), value.clone()));
        Ok(())
    };
    let client = reqwest::Client::new();
    let request = client.post(format!("http://{address}/v1/chat/completions"));
    let started = std::time::Instant::now();
    let error = send_provider_payload(request, &CancellationToken::new(), Some(&observer))
        .await
        .err()
        .expect("in-stream provider error should fail fast");
    let elapsed = started.elapsed();
    stop.store(true, Ordering::Relaxed);
    handle.join().unwrap();

    assert_eq!(error.code, codes::PROVIDER_ERROR);
    assert_eq!(error.message, "upstream overloaded");
    assert!(
        observed.lock().unwrap().is_empty(),
        "observer must not be called for error frames"
    );
    assert!(
        elapsed < std::time::Duration::from_secs(2),
        "expected fail-fast abort, took {elapsed:?}"
    );
}

#[tokio::test]
async fn sse_explicit_error_event_without_nested_error_field_fails_fast() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    for (frame, expected_message) in [
        (
            "event: error\ndata: {\"message\":\"rate limit exceeded\"}\n\n",
            "rate limit exceeded",
        ),
        (
            "event: error\ndata: {}\n\n",
            "Provider reported an error event",
        ),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let initial = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{frame}"
            );
            stream.write_all(initial.as_bytes()).unwrap();
            stream.flush().unwrap();
            for _ in 0..200 {
                if server_stop.load(Ordering::Relaxed) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
                if stream.write_all(b": keep-alive\n\n").is_err() || stream.flush().is_err() {
                    break;
                }
            }
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let started = std::time::Instant::now();
        let error = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .err()
            .expect("explicit event: error frame should fail fast");
        let elapsed = started.elapsed();
        stop.store(true, Ordering::Relaxed);
        handle.join().unwrap();

        assert_eq!(error.code, codes::PROVIDER_ERROR);
        assert_eq!(error.message, expected_message);
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "expected fail-fast abort, took {elapsed:?}"
        );
    }
}

#[tokio::test]
async fn sse_keepalive_and_empty_frames_time_out_after_idle_window() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let server_stop = Arc::clone(&stop);
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf);
        let headers =
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
        stream.write_all(headers.as_bytes()).unwrap();
        stream.flush().unwrap();
        for index in 0..200 {
            if server_stop.load(Ordering::Relaxed) {
                break;
            }
            let chunk: &[u8] = if index % 2 == 0 {
                b": keep-alive\n\n"
            } else {
                b"data:\n\n"
            };
            if stream.write_all(chunk).is_err() || stream.flush().is_err() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    });

    let client = reqwest::Client::new();
    let request = client.post(format!("http://{address}/v1/chat/completions"));
    let idle_window = std::time::Duration::from_millis(120);
    let started = std::time::Instant::now();
    let error = send_provider_payload_with_sse_idle_timeout(
        request,
        &CancellationToken::new(),
        None,
        idle_window,
    )
    .await
    .err()
    .expect("keepalive-only SSE stream should time out");
    let elapsed = started.elapsed();
    stop.store(true, Ordering::Relaxed);
    handle.join().unwrap();

    assert_eq!(error.code, codes::PROVIDER_TIMEOUT);
    assert!(error.retryable);
    assert!(
        error.message.contains("without producing events"),
        "expected stalled-without-events detail, got: {}",
        error.message
    );
    assert!(
        elapsed >= idle_window && elapsed < std::time::Duration::from_secs(2),
        "expected timeout near {idle_window:?}, took {elapsed:?}"
    );
}

#[tokio::test]
async fn sse_interleaved_keepalives_complete_and_reset_idle_deadline_on_substantive_events() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf);
        let headers =
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
        stream.write_all(headers.as_bytes()).unwrap();
        stream.flush().unwrap();

        let steps: &[(&[u8], u64)] = &[
            (b": keep-alive\n\n", 80),
            (
                b"data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n",
                50,
            ),
            (b": keep-alive\n\ndata:\n\n", 50),
            (
                b"data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n",
                50,
            ),
            (b": keep-alive\n\n", 50),
            (
                b"data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\n",
                30,
            ),
            (b"data: [DONE]\n\n", 0),
        ];
        for (payload, pause_ms) in steps {
            stream.write_all(payload).unwrap();
            stream.flush().unwrap();
            if *pause_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(*pause_ms));
            }
        }
    });

    let client = reqwest::Client::new();
    let request = client.post(format!("http://{address}/v1/chat/completions"));
    let idle_window = std::time::Duration::from_millis(240);
    let started = std::time::Instant::now();
    let payload = send_provider_payload_with_sse_idle_timeout(
        request,
        &CancellationToken::new(),
        None,
        idle_window,
    )
    .await
    .expect("interleaved keepalives with periodic substantive events should succeed");
    let elapsed = started.elapsed();
    handle.join().unwrap();

    assert!(
        elapsed > idle_window,
        "test stream should span longer than one idle window ({idle_window:?}), took {elapsed:?}"
    );
    let ProviderPayload::Events { events, saw_done } = payload else {
        panic!("expected SSE events payload");
    };
    let (text, _, _) = parse_openai_events(events, saw_done).unwrap();
    assert_eq!(text, "Hello!");
}

#[test]
fn openai_usage_ignores_null_missing_and_negative_cache_fields_but_measures_zero() {
    for payload in [
        json!({
            "prompt_tokens": 1000,
            "completion_tokens": 50,
            "prompt_tokens_details": { "cached_tokens": null, "cache_write_tokens": null },
            "prompt_cache_miss_tokens": null
        }),
        json!({
            "prompt_tokens": 1000,
            "completion_tokens": 50
        }),
        json!({
            "prompt_tokens": 1000,
            "completion_tokens": 50,
            "prompt_tokens_details": { "cached_tokens": -5, "cache_write_tokens": -1 },
            "prompt_cache_miss_tokens": -10
        }),
    ] {
        let usage = openai_usage(Some(&payload));
        assert!(!usage.measured, "payload should stay unmeasured: {payload}");
        assert_eq!(usage.cache_read_tokens, 0);
        assert_eq!(usage.cache_write_tokens, 0);
        assert_eq!(usage.cache_miss_tokens, 0);
        assert!((usage.hit_rate - 0.0).abs() < f64::EPSILON);
    }

    let zero_cached = openai_usage(Some(&json!({
        "prompt_tokens": 1000,
        "completion_tokens": 50,
        "prompt_tokens_details": { "cached_tokens": 0 }
    })));
    assert!(zero_cached.measured);
    assert_eq!(zero_cached.cache_read_tokens, 0);
    assert_eq!(zero_cached.cache_miss_tokens, 1000);
    assert!((zero_cached.hit_rate - 0.0).abs() < f64::EPSILON);

    let fallback_hit = openai_usage(Some(&json!({
        "prompt_tokens": 1000,
        "completion_tokens": 50,
        "prompt_tokens_details": { "cached_tokens": null },
        "prompt_cache_hit_tokens": 600
    })));
    assert!(fallback_hit.measured);
    assert_eq!(fallback_hit.cache_read_tokens, 600);
    assert_eq!(fallback_hit.cache_miss_tokens, 400);
    assert!((fallback_hit.hit_rate - 0.6).abs() < 1e-9);
}

#[test]
fn anthropic_usage_ignores_null_missing_and_negative_cache_fields_but_measures_zero() {
    for payload in [
        json!({
            "input_tokens": 500,
            "output_tokens": 40,
            "cache_read_input_tokens": null,
            "cache_creation_input_tokens": null
        }),
        json!({
            "input_tokens": 500,
            "output_tokens": 40
        }),
        json!({
            "input_tokens": 500,
            "output_tokens": 40,
            "cache_read_input_tokens": -1,
            "cache_creation_input_tokens": -2
        }),
    ] {
        let usage = anthropic_usage(Some(&payload));
        assert!(!usage.measured, "payload should stay unmeasured: {payload}");
        assert_eq!(usage.prompt_tokens, 500);
        assert_eq!(usage.cache_read_tokens, 0);
        assert_eq!(usage.cache_write_tokens, 0);
        assert_eq!(usage.cache_miss_tokens, 0);
        assert!((usage.hit_rate - 0.0).abs() < f64::EPSILON);
    }

    let zero_read = anthropic_usage(Some(&json!({
        "input_tokens": 500,
        "output_tokens": 40,
        "cache_read_input_tokens": 0
    })));
    assert!(zero_read.measured);
    assert_eq!(zero_read.cache_read_tokens, 0);
    assert_eq!(zero_read.cache_miss_tokens, 500);
    assert!((zero_read.hit_rate - 0.0).abs() < f64::EPSILON);
}

#[test]
fn google_usage_measures_zero_hit_turns_when_prompt_tokens_present_and_ignores_empty_payloads() {
    for payload in [
        json!({
            "promptTokenCount": 800,
            "candidatesTokenCount": 60,
            "cachedContentTokenCount": null
        }),
        json!({
            "promptTokenCount": 800,
            "candidatesTokenCount": 60
        }),
        json!({
            "promptTokenCount": 800,
            "candidatesTokenCount": 60,
            "cachedContentTokenCount": -3
        }),
        json!({
            "promptTokenCount": 800,
            "candidatesTokenCount": 60,
            "cachedContentTokenCount": 0
        }),
    ] {
        let usage = google_usage(Some(&payload));
        assert!(
            usage.measured,
            "payload with promptTokenCount > 0 should be measured: {payload}"
        );
        assert_eq!(usage.prompt_tokens, 800);
        assert_eq!(usage.cache_read_tokens, 0);
        assert_eq!(usage.cache_miss_tokens, 800);
        assert!((usage.hit_rate - 0.0).abs() < f64::EPSILON);
    }

    for empty_payload in [
        json!({}),
        json!({ "candidatesTokenCount": 60 }),
        json!({ "promptTokenCount": 0, "candidatesTokenCount": 60 }),
        json!({ "promptTokenCount": 0, "cachedContentTokenCount": 0 }),
    ] {
        let usage = google_usage(Some(&empty_payload));
        assert!(
            !usage.measured,
            "payload without promptTokenCount > 0 must remain unmeasured: {empty_payload}"
        );
        assert_eq!(usage.cache_read_tokens, 0);
        assert_eq!(usage.cache_miss_tokens, 0);
        assert!((usage.hit_rate - 0.0).abs() < f64::EPSILON);
    }
}

#[test]
fn google_two_turn_zero_hit_then_cached_reports_accurate_cumulative_hit_rate() {
    // Non-streaming two-turn Gemini sequence:
    // Turn 1: 10,000 prompt tokens, no cachedContentTokenCount (zero-hit miss)
    // Turn 2: 12,000 prompt tokens, 9,500 cachedContentTokenCount
    let turn1 = google_usage(Some(&json!({
        "promptTokenCount": 10_000,
        "candidatesTokenCount": 200
    })));
    assert!(turn1.measured);
    assert_eq!(turn1.cache_read_tokens, 0);
    assert_eq!(turn1.cache_miss_tokens, 10_000);
    assert!((turn1.hit_rate - 0.0).abs() < f64::EPSILON);

    let turn2 = google_usage(Some(&json!({
        "promptTokenCount": 12_000,
        "cachedContentTokenCount": 9_500,
        "candidatesTokenCount": 250
    })));
    assert!(turn2.measured);
    assert_eq!(turn2.cache_read_tokens, 9_500);
    assert_eq!(turn2.cache_miss_tokens, 2_500);

    let mut non_stream_total = AgentCacheUsage::default();
    non_stream_total.add_assign(&turn1);
    non_stream_total.add_assign(&turn2);
    assert!(non_stream_total.measured);
    assert_eq!(non_stream_total.cache_read_tokens, 9_500);
    assert_eq!(non_stream_total.cache_miss_tokens, 12_500);
    assert!((non_stream_total.hit_rate - (9_500.0 / 22_000.0)).abs() < 1e-9);
    assert_eq!(
        format!("{:.2}%", non_stream_total.hit_rate * 100.0),
        "43.18%"
    );

    // Streaming two-turn Gemini sequence via parse_google_events / merge_google_stream_usage
    let (_, stream_turn1) = parse_google_events(vec![(
        String::new(),
        json!({
            "candidates": [{
                "content": { "parts": [{ "text": "Turn 1 answer" }] },
                "finishReason": "STOP"
            }],
            "usageMetadata": {
                "promptTokenCount": 10_000,
                "candidatesTokenCount": 200
            }
        }),
    )])
    .unwrap();
    assert!(stream_turn1.measured);
    assert_eq!(stream_turn1.cache_read_tokens, 0);
    assert_eq!(stream_turn1.cache_miss_tokens, 10_000);

    let (_, stream_turn2) = parse_google_events(vec![
        (
            String::new(),
            json!({
                "candidates": [{ "content": { "parts": [{ "text": "Turn 2 " }] } }],
                "usageMetadata": {
                    "promptTokenCount": 12_000
                }
            }),
        ),
        (
            String::new(),
            json!({
                "candidates": [{
                    "content": { "parts": [{ "text": "answer" }] },
                    "finishReason": "STOP"
                }],
                "usageMetadata": {
                    "promptTokenCount": 12_000,
                    "cachedContentTokenCount": 9_500,
                    "candidatesTokenCount": 250
                }
            }),
        ),
    ])
    .unwrap();
    assert!(stream_turn2.measured);
    assert_eq!(stream_turn2.cache_read_tokens, 9_500);
    assert_eq!(stream_turn2.cache_miss_tokens, 2_500);

    let mut stream_total = AgentCacheUsage::default();
    stream_total.add_assign(&stream_turn1);
    stream_total.add_assign(&stream_turn2);
    assert!(stream_total.measured);
    assert_eq!(stream_total.cache_read_tokens, 9_500);
    assert_eq!(stream_total.cache_miss_tokens, 12_500);
    assert!((stream_total.hit_rate - (9_500.0 / 22_000.0)).abs() < 1e-9);
    assert_eq!(format!("{:.2}%", stream_total.hit_rate * 100.0), "43.18%");

    // Streaming with empty / zero promptTokenCount must remain unmeasured
    let (_, empty_stream_usage) = parse_google_events(vec![(
        String::new(),
        json!({
            "candidates": [{
                "content": { "parts": [{ "text": "ok" }] },
                "finishReason": "STOP"
            }],
            "usageMetadata": {
                "promptTokenCount": 0,
                "candidatesTokenCount": 5
            }
        }),
    )])
    .unwrap();
    assert!(!empty_stream_usage.measured);
    assert_eq!(empty_stream_usage.cache_read_tokens, 0);
    assert_eq!(empty_stream_usage.cache_miss_tokens, 0);
}

#[test]
fn streaming_usage_merge_does_not_latch_measured_on_null_cache_chunks() {
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    merge_openai_stream_usage(
        &mut usage,
        &json!({
            "prompt_tokens": 1000,
            "prompt_tokens_details": { "cached_tokens": null }
        }),
    );
    assert!(!usage.measured);
    assert_eq!(usage.prompt_tokens, 1000);
    assert_eq!(usage.cache_miss_tokens, 0);
    assert!((usage.hit_rate - 0.0).abs() < f64::EPSILON);

    merge_openai_stream_usage(
        &mut usage,
        &json!({
            "prompt_tokens": 1000,
            "completion_tokens": 50,
            "prompt_tokens_details": { "cached_tokens": 800 }
        }),
    );
    assert!(usage.measured);
    assert_eq!(usage.cache_read_tokens, 800);
    assert_eq!(usage.cache_miss_tokens, 200);
    assert!((usage.hit_rate - 0.8).abs() < 1e-9);
}

#[test]
fn anthropic_breakpoints_skip_empty_and_whitespace_text_blocks() {
    let messages = vec![
        ProviderMessage::new("user", "real prompt"),
        ProviderMessage::new("user", ""),
        ProviderMessage::new("user", "   \n\t  "),
        ProviderMessage::new("assistant", "   "),
    ];
    let body = anthropic_request_body("claude-sonnet-4-6", &None, &messages);
    let conversation = body["messages"].as_array().unwrap();
    assert_eq!(conversation.len(), 1);

    let user_blocks = conversation[0]["content"].as_array().unwrap();
    assert_eq!(user_blocks.len(), 1);
    assert_eq!(user_blocks[0]["text"], "real prompt");
    assert_eq!(user_blocks[0]["cache_control"]["type"], "ephemeral");

    let mut raw = vec![
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "hello" },
                { "type": "text", "text": "" }
            ]
        }),
        json!({
            "role": "assistant",
            "content": [
                { "type": "text", "text": "" },
                { "type": "text", "text": "\t\n " }
            ]
        }),
    ];
    mark_anthropic_conversation_breakpoints(&mut raw, ANTHROPIC_CONVERSATION_BREAKPOINTS);
    assert_eq!(raw[0]["content"][0]["cache_control"]["type"], "ephemeral");
    assert!(raw[0]["content"][1].get("cache_control").is_none());
    assert!(raw[1]["content"][0].get("cache_control").is_none());
    assert!(raw[1]["content"][1].get("cache_control").is_none());
}

#[test]
fn anthropic_request_body_omits_empty_non_system_text_blocks_and_merges_adjacent_roles() {
    let messages = vec![
        ProviderMessage::new("system", "system rules"),
        ProviderMessage::new("user", "opening user request"),
        ProviderMessage::new("assistant", ""),
        ProviderMessage::new("user", "latest tool result"),
        ProviderMessage::new("assistant", "   \n\t "),
        ProviderMessage::new("assistant", "non-empty assistant reply"),
        ProviderMessage::new("user", ""),
    ];
    let body = anthropic_request_body("claude-sonnet-4-6", &None, &messages);
    let conversation = body["messages"].as_array().unwrap();

    // Adjacent non-empty user messages (separated only by an empty assistant
    // message) merge into one user message, followed by the non-empty assistant.
    assert_eq!(conversation.len(), 2);
    assert_eq!(conversation[0]["role"], "user");
    let user_blocks = conversation[0]["content"].as_array().unwrap();
    assert_eq!(user_blocks.len(), 2);
    assert_eq!(user_blocks[0]["text"], "opening user request");
    assert_eq!(user_blocks[1]["text"], "latest tool result");
    assert_eq!(user_blocks[1]["cache_control"]["type"], "ephemeral");

    assert_eq!(conversation[1]["role"], "assistant");
    let assistant_blocks = conversation[1]["content"].as_array().unwrap();
    assert_eq!(assistant_blocks.len(), 1);
    assert_eq!(assistant_blocks[0]["text"], "non-empty assistant reply");
    assert_eq!(assistant_blocks[0]["cache_control"]["type"], "ephemeral");

    // Zero empty or whitespace-only text blocks may appear anywhere in messages.
    for msg in conversation {
        for block in msg["content"].as_array().unwrap() {
            assert_eq!(block["type"], "text");
            assert!(
                !block["text"].as_str().unwrap_or_default().trim().is_empty(),
                "Anthropic request must never contain an empty text block: {block}"
            );
        }
    }
}

#[test]
fn openrouter_claude_breakpoints_skip_empty_and_whitespace_text_blocks() {
    let openrouter = ResolvedProvider {
        id: "openrouter".into(),
        api: "https://openrouter.ai/api/v1".into(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let msgs = vec![
        ProviderMessage::new("system", "Rule text. ".repeat(400)),
        ProviderMessage::new("system", "   \n "),
        ProviderMessage::new("user", "hello"),
        ProviderMessage::new("assistant", ""),
    ];
    let body = openai_request_body(
        &openrouter,
        "anthropic/claude-sonnet-4.6",
        &None,
        &msgs,
        "conv",
        0,
    );
    let out = body["messages"].as_array().unwrap();
    assert_eq!(out[0]["content"][0]["cache_control"]["type"], "ephemeral");
    assert!(out[1]["content"][0].get("cache_control").is_none());
    assert_eq!(out[2]["content"][0]["cache_control"]["type"], "ephemeral");
    assert!(out[3]["content"][0].get("cache_control").is_none());
}

#[test]
fn downgrade_cache_scopes_by_credential_fingerprint_and_invalidates_by_provider() {
    let provider = ResolvedProvider {
        id: "anthropic-cred-scope-test".to_owned(),
        api: "https://api.anthropic.com".to_owned(),
        protocol: ProviderProtocol::Anthropic,
        is_local: false,
    };
    let other_provider = ResolvedProvider {
        id: "anthropic-cred-scope-other".to_owned(),
        api: "https://api.anthropic.com".to_owned(),
        protocol: ProviderProtocol::Anthropic,
        is_local: false,
    };
    let secret_a = "test-key-account-alpha";
    let secret_b = "test-key-account-beta";
    let fp_a = credential_fingerprint(Some(secret_a));
    let fp_b = credential_fingerprint(Some(secret_b));

    assert_ne!(fp_a, fp_b);
    assert!(!fp_a.contains(secret_a));
    assert!(!fp_b.contains(secret_b));
    assert_eq!(credential_fingerprint(None), "local");
    assert_eq!(credential_fingerprint(Some("   ")), "local");

    record_unsupported_features(&provider, "claude-sonnet-4-6", &fp_a, FEAT_CACHE_CONTROL);
    record_unsupported_features(
        &other_provider,
        "claude-sonnet-4-6",
        &fp_a,
        FEAT_CACHE_CONTROL,
    );

    assert_eq!(
        cached_unsupported_features(&provider, "claude-sonnet-4-6", &fp_a),
        FEAT_CACHE_CONTROL
    );
    assert_eq!(
        cached_unsupported_features(&provider, "claude-sonnet-4-6", &fp_b),
        0
    );

    invalidate_unsupported_features_for_provider(&provider.id);
    assert_eq!(
        cached_unsupported_features(&provider, "claude-sonnet-4-6", &fp_a),
        0
    );
    assert_eq!(
        cached_unsupported_features(&other_provider, "claude-sonnet-4-6", &fp_a),
        FEAT_CACHE_CONTROL
    );
    invalidate_unsupported_features_for_provider(&other_provider.id);
}

#[test]
fn downgrade_cache_lru_evicts_only_single_least_recently_used_entry() {
    use std::time::Instant;

    let mut cache = UnsupportedFeatureLruCache::new(MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES);
    let now = Instant::now();
    let make_key = |idx: usize| UnsupportedFeatureKey {
        provider_id: "anthropic".to_owned(),
        protocol: ProviderProtocol::Anthropic,
        api: "https://api.anthropic.com".to_owned(),
        model: format!("model-{idx}"),
        credential_fingerprint: "fp".to_owned(),
    };

    for idx in 0..MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES {
        cache.record_at(
            make_key(idx),
            FEAT_CACHE_CONTROL,
            now,
            UNSUPPORTED_FEATURE_TTL,
        );
    }
    assert_eq!(cache.len(), MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES);

    assert_eq!(cache.get_at(&make_key(0), now), FEAT_CACHE_CONTROL);

    cache.record_at(
        make_key(MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES),
        FEAT_THINKING,
        now,
        UNSUPPORTED_FEATURE_TTL,
    );
    assert_eq!(cache.len(), MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES);
    assert_eq!(cache.get_at(&make_key(0), now), FEAT_CACHE_CONTROL);
    assert_eq!(cache.get_at(&make_key(1), now), 0);
    for idx in 2..MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES {
        assert_eq!(
            cache.get_at(&make_key(idx), now),
            FEAT_CACHE_CONTROL,
            "prior key {idx} should still be retained"
        );
    }
    assert_eq!(
        cache.get_at(&make_key(MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES), now),
        FEAT_THINKING
    );
}

#[test]
fn downgrade_cache_expires_flags_lazily_after_ttl() {
    use std::time::{Duration, Instant};

    let mut cache = UnsupportedFeatureLruCache::new(MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES);
    let t0 = Instant::now();
    let key = UnsupportedFeatureKey {
        provider_id: "anthropic".to_owned(),
        protocol: ProviderProtocol::Anthropic,
        api: "https://api.anthropic.com".to_owned(),
        model: "claude-sonnet-4-6".to_owned(),
        credential_fingerprint: "fp-ttl".to_owned(),
    };

    cache.record_at(key.clone(), FEAT_CACHE_CONTROL, t0, UNSUPPORTED_FEATURE_TTL);
    assert_eq!(
        cache.get_at(&key, t0 + Duration::from_secs(14 * 60 + 59)),
        FEAT_CACHE_CONTROL
    );

    let t10 = t0 + Duration::from_secs(10 * 60);
    cache.record_at(key.clone(), FEAT_THINKING, t10, UNSUPPORTED_FEATURE_TTL);

    let t15 = t0 + UNSUPPORTED_FEATURE_TTL + Duration::from_secs(1);
    assert_eq!(cache.get_at(&key, t15), FEAT_THINKING);
    assert_eq!(cache.len(), 1);

    let t25 = t10 + UNSUPPORTED_FEATURE_TTL + Duration::from_secs(1);
    assert_eq!(cache.get_at(&key, t25), 0);
    assert_eq!(cache.len(), 0);
}

#[test]
fn detect_rejected_features_distinguishes_transient_and_persistent_cache_control_errors() {
    let anth_body = anthropic_request_body(
        "claude-sonnet-4-6",
        &None,
        &[ProviderMessage::new("user", "hello")],
    );
    let openrouter = ResolvedProvider {
        id: "openrouter".into(),
        api: "https://openrouter.ai/api/v1".into(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let or_body = openai_request_body(
        &openrouter,
        "anthropic/claude-sonnet-4.6",
        &None,
        &[ProviderMessage::new("user", "hello")],
        "conv",
        0,
    );

    let empty_block_err = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 400 Bad Request: messages.1.content.0: cache_control cannot be set for empty text blocks",
    )
    .with_details(json!({ "status": 400 }));
    assert_eq!(
        detect_rejected_anthropic_features(&empty_block_err, &anth_body, 0),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(&empty_block_err, &or_body, 0),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );

    let block_limit_err = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 400 Bad Request: A maximum of 4 blocks with cache_control may be provided. Found 5.",
    )
    .with_details(json!({ "status": 400 }));
    assert_eq!(
        detect_rejected_anthropic_features(&block_limit_err, &anth_body, 0),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(&block_limit_err, &or_body, 0),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );

    let unsupported_field_err = AppError::new(
        codes::PROVIDER_HTTP_ERROR,
        "Provider returned HTTP 400 Bad Request: unknown field: cache_control",
    )
    .with_details(json!({ "status": 400 }));
    assert_eq!(
        detect_rejected_anthropic_features(&unsupported_field_err, &anth_body, 0),
        RejectedFeatures {
            persistent: FEAT_CACHE_CONTROL,
            transient: 0,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(&unsupported_field_err, &or_body, 0),
        RejectedFeatures {
            persistent: FEAT_CACHE_CONTROL,
            transient: 0,
        }
    );
}

fn read_http_request_body(stream: &mut std::net::TcpStream) -> Value {
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(2)))
        .unwrap();
    let mut request = Vec::new();
    let mut buffer = [0u8; 4096];
    let mut header_end = None;
    let mut expected_length = None;
    loop {
        let read = stream.read(&mut buffer).unwrap_or(0);
        if read == 0 {
            break;
        }
        request.extend_from_slice(&buffer[..read]);
        if header_end.is_none() {
            if let Some(pos) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let headers = String::from_utf8_lossy(&request[..pos]);
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        line.split_once(':').and_then(|(name, value)| {
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())
                                .flatten()
                        })
                    })
                    .unwrap_or(0);
                expected_length = Some(pos + 4 + content_length);
            }
        }
        if expected_length.is_some_and(|length| request.len() >= length) {
            break;
        }
    }
    let body_start = header_end.unwrap_or(request.len());
    serde_json::from_slice(&request[body_start..]).unwrap()
}

fn body_has_cache_control(body: &Value) -> bool {
    body.get("system")
        .and_then(Value::as_array)
        .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()))
        || body["messages"].as_array().is_some_and(|msgs| {
            msgs.iter().any(|m| {
                m["content"]
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()))
            })
        })
}

fn body_has_empty_text_with_cache_control(body: &Value) -> bool {
    body["messages"].as_array().is_some_and(|msgs| {
        msgs.iter().any(|m| {
            m["content"].as_array().is_some_and(|blocks| {
                blocks.iter().any(|b| {
                    b.get("cache_control").is_some()
                        && b.get("type").and_then(Value::as_str) == Some("text")
                        && b.get("text")
                            .and_then(Value::as_str)
                            .is_none_or(|t| t.trim().is_empty())
                })
            })
        })
    })
}

#[tokio::test]
async fn probe_r3_five_trial_twenty_turn_ab_preserves_cache_hits() {
    const TRIALS: usize = 5;
    const TURNS: usize = 20;
    const PREFIX_TOKENS: u64 = 20_000;

    let total_expected_requests = TRIALS * TURNS;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        for _ in 0..total_expected_requests {
            let (mut stream, _) = listener.accept().unwrap();
            let req_body = read_http_request_body(&mut stream);
            if body_has_empty_text_with_cache_control(&req_body) {
                let err = r#"{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.1: cache_control cannot be set for empty text blocks"}}"#;
                let reply = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    err.len(),
                    err
                );
                stream.write_all(reply.as_bytes()).unwrap();
                let _ = stream.flush();
                continue;
            }
            let has_cc = body_has_cache_control(&req_body);
            let msg_count = req_body["messages"].as_array().map_or(0, Vec::len);
            let (cache_read, cache_create, input) = if !has_cc {
                (0u64, 0u64, PREFIX_TOKENS)
            } else if msg_count == 1 {
                (0u64, PREFIX_TOKENS, 100u64)
            } else {
                (PREFIX_TOKENS, 0u64, 100u64)
            };
            let ok = format!(
                r#"{{"id":"msg","type":"message","role":"assistant","content":[{{"type":"text","text":"ok"}}],"usage":{{"input_tokens":{input},"cache_creation_input_tokens":{cache_create},"cache_read_input_tokens":{cache_read},"output_tokens":10}}}}"#
            );
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                ok.len(),
                ok
            );
            stream.write_all(reply.as_bytes()).unwrap();
            let _ = stream.flush();
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    let provider_id = "anthropic-probe-r3-ab";
    let provider = ResolvedProvider {
        id: provider_id.to_owned(),
        api: format!("http://{address}"),
        protocol: ProviderProtocol::Anthropic,
        is_local: false,
    };
    let large_system = "Static system prompt instruction block. ".repeat(300);
    let cancellation = CancellationToken::new();
    let context = CompletionContext {
        conversation_id: "probe-r3",
        cancellation: &cancellation,
        on_delta: None,
    };

    let mut treatment_hits_t3_20 = 0usize;
    let mut treatment_total_t3_20 = 0usize;
    let mut treatment_wasted_tokens = 0u64;

    for trial in 0..TRIALS {
        let cred_fp = credential_fingerprint(Some(&format!("test-key-trial-{trial}")));
        let mut history = vec![ProviderMessage::new("system", large_system.clone())];

        for turn in 1..=TURNS {
            history.push(ProviderMessage::new("user", format!("turn {turn} prompt")));
            if turn == 2 {
                history.push(ProviderMessage::new("user", ""));
            }

            let mut unsupported =
                cached_unsupported_features(&provider, "claude-sonnet-4-6", &cred_fp);
            let mut completion_usage = None;
            for _attempt in 0..MAX_400_DOWNGRADE_ATTEMPTS {
                let body = anthropic_request_body_with_flags(
                    "claude-sonnet-4-6",
                    &None,
                    &history,
                    unsupported,
                );
                let req = store
                    .client
                    .post(format!("{}/v1/messages", provider.api))
                    .header("x-api-key", format!("test-key-trial-{trial}"))
                    .header("anthropic-version", "2023-06-01")
                    .json(&body);
                match send_provider_payload(req, context.cancellation, None).await {
                    Ok(ProviderPayload::Json(val)) => {
                        completion_usage = Some(anthropic_usage(val.get("usage")));
                        break;
                    }
                    Ok(ProviderPayload::Events { .. }) => unreachable!(),
                    Err(err) => {
                        let rejected = detect_rejected_anthropic_features(&err, &body, unsupported);
                        assert!(
                            !rejected.is_empty(),
                            "unexpected non-downgrade error: {err}"
                        );
                        unsupported |= rejected.all();
                        if rejected.persistent != 0 {
                            record_unsupported_features(
                                &provider,
                                "claude-sonnet-4-6",
                                &cred_fp,
                                rejected.persistent,
                            );
                        }
                    }
                }
            }
            let usage = completion_usage.expect("turn should succeed");
            if turn >= 3 {
                treatment_total_t3_20 += 1;
                if usage.cache_read_tokens == PREFIX_TOKENS {
                    treatment_hits_t3_20 += 1;
                } else {
                    treatment_wasted_tokens += PREFIX_TOKENS;
                }
            } else if turn == 2 && usage.cache_read_tokens != PREFIX_TOKENS {
                treatment_wasted_tokens += PREFIX_TOKENS;
            }
            history.push(ProviderMessage::new("assistant", format!("reply {turn}")));
        }
    }
    server.join().unwrap();
    invalidate_unsupported_features_for_provider(provider_id);

    assert_eq!(treatment_total_t3_20, TRIALS * (TURNS - 2));
    assert_eq!(treatment_hits_t3_20, treatment_total_t3_20);
    assert_eq!(treatment_wasted_tokens, 0);
}

#[tokio::test]
async fn transient_cache_control_400_retries_once_without_poisoning_shared_cache() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let (mut s1, _) = listener.accept().unwrap();
        let req1 = read_http_request_body(&mut s1);
        assert!(body_has_cache_control(&req1));
        let err = r#"{"error":{"message":"A maximum of 4 blocks with cache_control may be provided. Found 5."}}"#;
        let r1 = format!(
            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            err.len(),
            err
        );
        s1.write_all(r1.as_bytes()).unwrap();
        let _ = s1.flush();

        let (mut s2, _) = listener.accept().unwrap();
        let req2 = read_http_request_body(&mut s2);
        assert!(!body_has_cache_control(&req2));
        let ok = r#"{"choices":[{"message":{"content":"recovered-turn-1"}}]}"#;
        let r2 = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ok.len(),
            ok
        );
        s2.write_all(r2.as_bytes()).unwrap();
        let _ = s2.flush();

        let (mut s3, _) = listener.accept().unwrap();
        let req3 = read_http_request_body(&mut s3);
        assert!(body_has_cache_control(&req3));
        let ok2 = r#"{"choices":[{"message":{"content":"turn-2-with-cache"}}]}"#;
        let r3 = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            ok2.len(),
            ok2
        );
        s3.write_all(r3.as_bytes()).unwrap();
        let _ = s3.flush();
    });

    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    let provider = ResolvedProvider {
        id: "openrouter-transient-400-test".to_owned(),
        api: format!("http://{address}/v1?proxy=openrouter.ai"),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: true,
    };
    let cancellation = CancellationToken::new();
    let context = CompletionContext {
        conversation_id: "transient-400",
        cancellation: &cancellation,
        on_delta: None,
    };
    let messages = vec![ProviderMessage::new("user", "hello")];

    let turn1 = complete_openai(
        &store,
        &provider,
        "anthropic/claude-sonnet-4.6",
        &None,
        &messages,
        &context,
    )
    .await
    .unwrap();
    assert_eq!(turn1.text, "recovered-turn-1");
    assert_eq!(
        cached_unsupported_features(&provider, "anthropic/claude-sonnet-4.6", "local")
            & FEAT_CACHE_CONTROL,
        0
    );

    let turn2 = complete_openai(
        &store,
        &provider,
        "anthropic/claude-sonnet-4.6",
        &None,
        &messages,
        &context,
    )
    .await
    .unwrap();
    assert_eq!(turn2.text, "turn-2-with-cache");
    server.join().unwrap();
    invalidate_unsupported_features_for_provider(&provider.id);
}

#[test]
fn downgrade_cache_separates_identical_entries_across_protocols() {
    let provider_id = "custom-protocol-isolation-test";
    let api = "https://proxy.example.com/v1";
    let model = "claude-sonnet-4-6";
    let cred_fp = credential_fingerprint(Some("test-key-protocol-isolation"));

    let openai_provider = ResolvedProvider {
        id: provider_id.to_owned(),
        api: api.to_owned(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let anthropic_provider = ResolvedProvider {
        id: provider_id.to_owned(),
        api: api.to_owned(),
        protocol: ProviderProtocol::Anthropic,
        is_local: false,
    };

    assert_ne!(
        unsupported_feature_cache_key(&openai_provider, model, &cred_fp),
        unsupported_feature_cache_key(&anthropic_provider, model, &cred_fp)
    );

    invalidate_unsupported_features_for_provider(provider_id);
    record_unsupported_features(
        &openai_provider,
        model,
        &cred_fp,
        FEAT_THINKING | FEAT_CACHE_CONTROL,
    );

    assert_eq!(
        cached_unsupported_features(&openai_provider, model, &cred_fp),
        FEAT_THINKING | FEAT_CACHE_CONTROL
    );
    assert_eq!(
        cached_unsupported_features(&anthropic_provider, model, &cred_fp),
        0,
        "switching protocol must not inherit prior protocol downgrade flags"
    );

    record_unsupported_features(&anthropic_provider, model, &cred_fp, FEAT_THINKING);
    assert_eq!(
        cached_unsupported_features(&anthropic_provider, model, &cred_fp),
        FEAT_THINKING
    );
    assert_eq!(
        cached_unsupported_features(&openai_provider, model, &cred_fp),
        FEAT_THINKING | FEAT_CACHE_CONTROL
    );

    invalidate_unsupported_features_for_provider(provider_id);
}

#[tokio::test]
async fn custom_save_and_keyless_custom_delete_invalidate_downgrade_cache() {
    use crate::providers::store::CustomProviderConfig;

    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();

    let custom_id = "custom-cache-invalidation-test";
    let other_id = "custom-cache-invalidation-other";
    let api = "http://127.0.0.1:11434/v1";
    let model = "claude-sonnet-4-6";

    let saved = store
        .custom_save(CustomProviderConfig {
            id: custom_id.to_owned(),
            name: "Local Proxy".to_owned(),
            base_url: api.to_owned(),
            default_model: model.to_owned(),
            models: Vec::new(),
            protocol: ProviderProtocol::OpenaiCompatible,
            created_at: 1,
        })
        .await
        .unwrap();

    let openai_resolved = ResolvedProvider {
        id: saved.id.clone(),
        api: saved.base_url.clone(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: true,
    };
    let other_resolved = ResolvedProvider {
        id: other_id.to_owned(),
        api: api.to_owned(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: true,
    };

    invalidate_unsupported_features_for_provider(custom_id);
    invalidate_unsupported_features_for_provider(other_id);

    record_unsupported_features(
        &openai_resolved,
        model,
        "local",
        FEAT_THINKING | FEAT_CACHE_CONTROL,
    );
    record_unsupported_features(&other_resolved, model, "local", FEAT_CACHE_CONTROL);
    assert_eq!(
        cached_unsupported_features(&openai_resolved, model, "local"),
        FEAT_THINKING | FEAT_CACHE_CONTROL
    );

    // Editing the custom provider (e.g. changing protocol) must clear cached flags.
    let mut updated = saved.clone();
    updated.protocol = ProviderProtocol::Anthropic;
    store.custom_save(updated).await.unwrap();
    assert_eq!(
        cached_unsupported_features(&openai_resolved, model, "local"),
        0,
        "custom_save must invalidate cached downgrade flags for the saved provider"
    );
    assert_eq!(
        cached_unsupported_features(&other_resolved, model, "local"),
        FEAT_CACHE_CONTROL,
        "custom_save must not affect other providers"
    );

    // Re-populate cache for the keyless custom provider and delete it.
    let anthropic_resolved = ResolvedProvider {
        id: saved.id.clone(),
        api: saved.base_url.clone(),
        protocol: ProviderProtocol::Anthropic,
        is_local: true,
    };
    record_unsupported_features(
        &anthropic_resolved,
        model,
        "local",
        FEAT_THINKING | FEAT_CACHE_CONTROL,
    );
    assert_eq!(
        cached_unsupported_features(&anthropic_resolved, model, "local"),
        FEAT_THINKING | FEAT_CACHE_CONTROL
    );

    assert!(store.custom_delete(&saved.id).await.unwrap());
    assert_eq!(
        cached_unsupported_features(&anthropic_resolved, model, "local"),
        0,
        "keyless custom_delete must invalidate cached downgrade flags"
    );
    assert_eq!(
        cached_unsupported_features(&other_resolved, model, "local"),
        FEAT_CACHE_CONTROL,
        "custom_delete must not affect other providers"
    );

    invalidate_unsupported_features_for_provider(other_id);
}

#[test]
fn detect_rejected_features_tightens_400_classifiers_and_blocks_validation_poisoning() {
    let anth_body = json!({
        "model": "claude-sonnet-4-6",
        "max_tokens": 4096,
        "system": [{ "type": "text", "text": "sys", "cache_control": { "type": "ephemeral" } }],
        "thinking": { "type": "enabled", "budget_tokens": 8192 },
        "output_config": { "effort": "high" },
        "messages": [{ "role": "user", "content": [{ "type": "text", "text": "hello", "cache_control": { "type": "ephemeral" } }] }]
    });
    let openai_body = json!({
        "model": "claude-sonnet-4-6",
        "stream": true,
        "stream_options": { "include_usage": true },
        "reasoning_effort": "high",
        "thinking": { "type": "enabled", "budget_tokens": 4096 },
        "reasoning": { "effort": "high" },
        "prompt_cache_key": "conv-1",
        "messages": [
            { "role": "developer", "content": "rules" },
            { "role": "assistant", "content": "prev", "reasoning_content": "thought" },
            { "role": "user", "content": [{ "type": "text", "text": "hi", "cache_control": { "type": "ephemeral" } }] }
        ]
    });

    let err_400 = |msg: &str| {
        AppError::new(
            codes::PROVIDER_HTTP_ERROR,
            format!("Provider returned HTTP 400 Bad Request: {msg}"),
        )
        .with_details(json!({ "status": 400 }))
    };

    // Genuine unsupported-parameter errors must still classify as persistent.
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("thinking: Extra inputs are not permitted"),
            &anth_body,
            0
        ),
        RejectedFeatures {
            persistent: FEAT_THINKING,
            transient: 0,
        }
    );
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("unsupported parameter: output_config"),
            &anth_body,
            0
        ),
        RejectedFeatures {
            persistent: FEAT_OUTPUT_CONFIG,
            transient: 0,
        }
    );
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("unrecognized key: cache_control"),
            &anth_body,
            0
        ),
        RejectedFeatures {
            persistent: FEAT_CACHE_CONTROL,
            transient: 0,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("unknown parameter: stream_options"),
            &openai_body,
            0
        ),
        RejectedFeatures {
            persistent: FEAT_STREAM_OPTIONS,
            transient: 0,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("unsupported field: reasoning_effort"),
            &openai_body,
            0
        ),
        RejectedFeatures {
            persistent: FEAT_REASONING_EFFORT,
            transient: 0,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("invalid role: 'developer' is not one of ['system', 'user', 'assistant']"),
            &openai_body,
            0
        ),
        RejectedFeatures {
            persistent: FEAT_DEVELOPER_ROLE,
            transient: 0,
        }
    );

    // Request-level parameter validation errors must never produce persistent downgrades.
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("max_tokens must be greater than thinking.budget_tokens"),
            &anth_body,
            0
        ),
        RejectedFeatures::default()
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("max_tokens must be greater than thinking.budget_tokens"),
            &openai_body,
            0
        ),
        RejectedFeatures::default()
    );
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("thinking.budget_tokens: Input should be greater than or equal to 1024"),
            &anth_body,
            0
        ),
        RejectedFeatures::default()
    );
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("temperature may only be set to 1 when thinking is enabled"),
            &anth_body,
            0
        ),
        RejectedFeatures::default()
    );

    // Block-placement cache_control errors (even when mentioning "thinking" or "not supported on")
    // must classify as transient FEAT_CACHE_CONTROL only — never persistent and never FEAT_THINKING.
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("messages.1.content.0: cache_control cannot be set on thinking blocks"),
            &anth_body,
            0
        ),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("cache_control is not supported on thinking blocks"),
            &anth_body,
            0
        ),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("messages.1.content.0: cache_control cannot be set on thinking blocks"),
            &openai_body,
            0
        ),
        RejectedFeatures {
            persistent: 0,
            transient: FEAT_CACHE_CONTROL,
        }
    );

    // Bare substring mentions without unsupported-feature signals must be ignored.
    assert_eq!(
        detect_rejected_anthropic_features(
            &err_400("best effort request validation failed"),
            &anth_body,
            0
        ),
        RejectedFeatures::default()
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("please contact the developer with request id 12345"),
            &openai_body,
            0
        ),
        RejectedFeatures::default()
    );
    assert_eq!(
        detect_rejected_openai_features(
            &err_400("thinking took too long before cancellation"),
            &openai_body,
            0
        ),
        RejectedFeatures::default()
    );
}

#[test]
fn openrouter_claude_places_system_cache_breakpoint_on_first_threshold_static_prefix() {
    let openrouter = ResolvedProvider {
        id: "openrouter".into(),
        api: "https://openrouter.ai/api/v1".into(),
        protocol: ProviderProtocol::OpenaiCompatible,
        is_local: false,
    };
    let static_prefix = "Static rule text. ".repeat(300);
    assert!(estimate_tokens(&static_prefix) >= ANTHROPIC_SYSTEM_CACHE_MIN_TOKENS);
    let msgs = vec![
        ProviderMessage::new("system", static_prefix),
        ProviderMessage::new("system", "Volatile collaboration instruction for turn 5"),
        ProviderMessage::new("system", "Volatile compaction marker #12"),
        ProviderMessage::new("user", "hello"),
    ];

    let body = openai_request_body(
        &openrouter,
        "anthropic/claude-sonnet-4.6",
        &None,
        &msgs,
        "conv",
        0,
    );

    assert_eq!(
        body["messages"][0]["content"][0]["cache_control"],
        json!({ "type": "ephemeral" })
    );
    assert!(body["messages"][1]["content"][0]
        .get("cache_control")
        .is_none());
    assert!(body["messages"][2]["content"][0]
        .get("cache_control")
        .is_none());
}

#[test]
fn google_effort_none_maps_to_zero_thinking_budget() {
    let msgs = vec![ProviderMessage::new("user", "hello")];
    let body = google_request_body(&msgs, &Some(json!({ "kind": "effort", "value": "none" })));
    assert_eq!(
        body["generationConfig"]["thinkingConfig"],
        json!({ "thinkingBudget": 0 })
    );
}

#[test]
fn check_provider_error_marks_transient_errors_retryable_and_permanent_errors_non_retryable() {
    let transient_cases = [
        // Anthropic
        json!({
            "type": "error",
            "error": { "type": "overloaded_error", "message": "Overloaded" }
        }),
        json!({
            "type": "error",
            "error": { "type": "rate_limit_error", "message": "Rate limit exceeded" }
        }),
        json!({
            "type": "error",
            "error": { "type": "api_error", "message": "Internal server error" }
        }),
        // OpenAI-compatible
        json!({
            "error": { "type": "server_error", "message": "The server had an error processing your request" }
        }),
        json!({
            "error": { "code": "rate_limit_exceeded", "message": "Rate limit reached for model" }
        }),
        json!({
            "error": { "code": "service_unavailable", "message": "Upstream temporarily unavailable" }
        }),
        json!({
            "error": { "code": "overloaded", "message": "Model overloaded" }
        }),
        json!({
            "error": { "type": "timeout", "message": "Upstream request timed out" }
        }),
        json!({
            "error": { "code": 529, "message": "Site is overloaded" }
        }),
        json!({
            "error": { "code": "429", "message": "Too many requests" }
        }),
        // Google
        json!({
            "error": { "code": 503, "status": "UNAVAILABLE", "message": "The service is currently unavailable." }
        }),
        json!({
            "error": { "code": 429, "status": "RESOURCE_EXHAUSTED", "message": "Quota exceeded for quota metric" }
        }),
        json!({
            "error": { "status": "DEADLINE_EXCEEDED", "message": "Deadline expired before operation could complete." }
        }),
        json!({
            "error": { "status": "INTERNAL", "message": "Internal error encountered." }
        }),
        json!({
            "error": { "status": "ABORTED", "message": "Operation aborted." }
        }),
    ];

    for payload in transient_cases {
        let err = check_provider_error(&payload)
            .expect_err("transient provider error payload must return Err");
        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert!(
            err.retryable,
            "expected transient payload to be retryable: {payload}"
        );
    }

    let permanent_cases = [
        json!({
            "type": "error",
            "error": { "type": "invalid_request_error", "message": "max_tokens: must be positive" }
        }),
        json!({
            "type": "error",
            "error": { "type": "authentication_error", "message": "invalid x-api-key" }
        }),
        json!({
            "error": { "code": 400, "status": "INVALID_ARGUMENT", "message": "Request contains an invalid argument." }
        }),
        json!({
            "error": { "code": 403, "status": "PERMISSION_DENIED", "message": "API key not valid." }
        }),
        json!({
            "error": { "code": "insufficient_quota", "message": "You exceeded your current quota." }
        }),
        json!({
            "error": { "type": "unknown_custom_error", "code": "custom_code", "status": "CUSTOM", "message": "Opaque error" }
        }),
        json!({ "error": "plain string error without structured fields" }),
    ];

    for payload in permanent_cases {
        let err = check_provider_error(&payload)
            .expect_err("permanent provider error payload must return Err");
        assert_eq!(err.code, codes::PROVIDER_ERROR);
        assert!(
            !err.retryable,
            "expected permanent payload to be non-retryable: {payload}"
        );
    }
}

#[tokio::test]
async fn sse_mid_stream_provider_errors_classify_transient_vs_permanent_retryable() {
    let cases: &[(&str, bool, &str)] = &[
        // Anthropic mid-stream overloaded_error
        (
            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
            true,
            "Overloaded",
        ),
        // Anthropic mid-stream rate_limit_error
        (
            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Rate limit\"}}\n\n",
            true,
            "Rate limit",
        ),
        // OpenAI-compatible mid-stream server_error / rate_limit_exceeded
        (
            "data: {\"error\":{\"type\":\"server_error\",\"code\":\"rate_limit_exceeded\",\"message\":\"Too many requests\"}}\n\n",
            true,
            "Too many requests",
        ),
        // Google mid-stream UNAVAILABLE / RESOURCE_EXHAUSTED
        (
            "data: {\"error\":{\"code\":503,\"status\":\"UNAVAILABLE\",\"message\":\"Model is overloaded\"}}\n\n",
            true,
            "Model is overloaded",
        ),
        (
            "data: {\"error\":{\"code\":429,\"status\":\"RESOURCE_EXHAUSTED\",\"message\":\"Resource exhausted\"}}\n\n",
            true,
            "Resource exhausted",
        ),
        // Explicit event: error without nested error object but with top-level transient field
        (
            "event: error\ndata: {\"type\":\"overloaded_error\",\"message\":\"Gateway overloaded\"}\n\n",
            true,
            "Gateway overloaded",
        ),
        (
            "event: error\ndata: {\"code\":\"rate_limit_exceeded\",\"message\":\"Slow down\"}\n\n",
            true,
            "Slow down",
        ),
        (
            "event: error\ndata: {\"status\":\"UNAVAILABLE\",\"message\":\"Try again later\"}\n\n",
            true,
            "Try again later",
        ),
        // Permanent errors must remain retryable = false
        (
            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Bad prompt\"}}\n\n",
            false,
            "Bad prompt",
        ),
        (
            "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"Invalid API key\"}}\n\n",
            false,
            "Invalid API key",
        ),
        (
            "data: {\"error\":{\"code\":400,\"status\":\"INVALID_ARGUMENT\",\"message\":\"Invalid argument\"}}\n\n",
            false,
            "Invalid argument",
        ),
        (
            "data: {\"error\":{\"code\":403,\"status\":\"PERMISSION_DENIED\",\"message\":\"Permission denied\"}}\n\n",
            false,
            "Permission denied",
        ),
        // Empty and non-JSON event: error frames must remain retryable = false
        (
            "event: error\ndata:\n\n",
            false,
            "Provider reported an error event",
        ),
        (
            "event: error\ndata: upstream plain text failure\n\n",
            false,
            "upstream plain text failure",
        ),
    ];

    for &(frame, expected_retryable, expected_message) in cases {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{frame}"
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let error = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .err()
            .expect("mid-stream SSE error frame must fail");
        handle.join().unwrap();

        assert_eq!(error.code, codes::PROVIDER_ERROR);
        assert_eq!(error.message, expected_message);
        assert_eq!(
            error.retryable, expected_retryable,
            "unexpected retryable flag for SSE frame: {frame:?}"
        );
    }
}
