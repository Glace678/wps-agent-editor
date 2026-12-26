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
        "data: {\"choices\":[{\"delta\":{\"content\":\"🌍\"}}],",
        "\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":1,\"total_tokens\":6}}",
    );
    let address = serve_once(response.as_bytes(), None);
    let temp = tempfile::tempdir().unwrap();
    let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
    store
        .set_base_url("ollama", &format!("http://{address}/v1"))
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
    let (text, reasoning, usage) = parse_openai_events(vec![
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
    ])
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
    store.set_base_url("ollama", &url).unwrap();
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
    let (openai_text, _, _) = parse_openai_events(vec![(
        "message".to_owned(),
        json!({
            "error": null,
            "choices": [{ "delta": { "content": "ok-openai" } }]
        }),
    )])
    .unwrap();
    assert_eq!(openai_text, "ok-openai");

    let (anthropic_text, _) = parse_anthropic_events(vec![(
        "content_block_delta".to_owned(),
        json!({
            "type": "content_block_delta",
            "error": null,
            "delta": { "type": "text_delta", "text": "ok-anthropic" }
        }),
    )])
    .unwrap();
    assert_eq!(anthropic_text, "ok-anthropic");

    let (google_text, _) = parse_google_events(vec![(
        "message".to_owned(),
        json!({
            "error": null,
            "candidates": [{ "content": { "parts": [{ "text": "ok-google" }] } }]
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
                "candidates": [{ "content": { "parts": [{ "text": "lo" }] } }],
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
    assert_eq!(cached_unsupported_features(&google, "gemini-2.0-flash"), 0);
    assert_eq!(cached_unsupported_features(&google, "gemini-2.5-pro"), 0);

    record_unsupported_features(&google, "gemini-2.0-flash", FEAT_THINKING);

    assert_eq!(
        cached_unsupported_features(&google, "gemini-2.0-flash"),
        FEAT_THINKING
    );
    assert_eq!(cached_unsupported_features(&google, "gemini-2.5-pro"), 0);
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
                40,
            ),
            (b": keep-alive\n\ndata:\n\n", 40),
            (
                b"data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}\n\n",
                40,
            ),
            (b": keep-alive\n\n", 40),
            (
                b"data: {\"choices\":[{\"delta\":{\"content\":\"!\"}}]}\n\n",
                20,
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
    let idle_window = std::time::Duration::from_millis(180);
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
    let ProviderPayload::Events(events) = payload else {
        panic!("expected SSE events payload");
    };
    let (text, _, _) = parse_openai_events(events).unwrap();
    assert_eq!(text, "Hello!");
}
