use super::*;

pub(super) async fn complete_openai(
    store: &ProviderStore,
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    context: &CompletionContext<'_>,
) -> AppResult<ProviderCompletion> {
    let url = append_endpoint(&provider.api, "chat/completions");
    let outbound_messages = openai_messages(provider, messages);
    let mut body = json!({
        "model": model,
        "messages": outbound_messages,
        "stream": true
    });
    if let Some(effort) = openai_reasoning_effort(reasoning) {
        body["reasoning_effort"] = Value::String(effort);
    }
    // A stable key routes OpenAI's automatic prefix cache to the same shard
    // across turns of one conversation, and keeps different providers from
    // evicting each other. Strict OpenAI-compatible deployments 400 on unknown
    // fields, so the hint is only sent where it is documented.
    if provider_supports_prompt_cache_key(provider) {
        body["prompt_cache_key"] =
            Value::String(prompt_cache_key(&provider.id, context.conversation_id));
    }
    let observe = |_: &str, value: &Value| {
        if let Some(observer) = context.on_delta {
            if let Some(delta) = openai_event_delta(value)? {
                observer(&delta)?;
            }
        }
        Ok(())
    };
    // wps_06 A2: some strict OpenAI-compatible gateways reject the
    // `stream_options` argument with HTTP 400. Try with it (needed so a final
    // usage frame is emitted), and on a 400 naming the field, retry the request
    // once without it.
    let mut payload = None;
    for include_stream_options in [true, false] {
        let mut retry_body = body.clone();
        if include_stream_options {
            retry_body["stream_options"] = json!({ "include_usage": true });
        }
        let mut request = store.client.post(url.clone()).json(&retry_body);
        if !provider.is_local {
            request = request.bearer_auth(store.api_key(&provider.id).await?);
        }
        match send_provider_payload(request, context.cancellation, Some(&observe)).await {
            Ok(value) => {
                payload = Some(value);
                break;
            }
            Err(error) if include_stream_options && error_rejects_stream_options(&error) => {
                log::warn!(
                    "provider rejected stream_options with HTTP 400; retrying without it: {error}"
                );
            }
            Err(error) => return Err(error),
        }
    }
    let payload =
        payload.expect("the request loop either sets a payload or returns the last error");
    let (text, usage) = match payload {
        ProviderPayload::Json(value) => {
            check_provider_error(&value)?;
            let text = openai_text(&value).ok_or_else(|| {
                AppError::new(
                    crate::error::codes::INVALID_PROVIDER_RESPONSE,
                    "OpenAI-compatible response did not contain assistant text",
                )
            })?;
            let usage = openai_usage(value.get("usage"));
            (text, usage)
        }
        ProviderPayload::Events(events) => parse_openai_events(events)?,
    };
    validate_response_text(&text)?;
    Ok(ProviderCompletion { text, usage })
}

pub(super) fn openai_messages(
    provider: &ResolvedProvider,
    messages: &[ProviderMessage],
) -> Vec<ProviderMessage> {
    messages
        .iter()
        .map(|message| ProviderMessage {
            role: if provider.id == "openai" && message.role == "system" {
                "developer".to_owned()
            } else {
                message.role.clone()
            },
            content: message.content.clone(),
        })
        .collect()
}

/// Builds the Anthropic Messages request body.
///
/// Caching policy: one breakpoint anchors the joined system prefix, and a
/// rolling window anchors the conversation tail. Together they mean the next
/// turn of the same conversation (and the next tool round) re-sends a prefix
/// that is already resident, so only the newly appended tokens are billed as
/// cache misses instead of the whole history.
pub(super) fn anthropic_request_body(
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
) -> Value {
    let system = messages
        .iter()
        .filter(|message| message.role == "system")
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut conversation = messages
        .iter()
        .filter(|message| message.role != "system")
        .map(|message| {
            json!({
                "role": if message.role == "assistant" { "assistant" } else { "user" },
                "content": [{ "type": "text", "text": message.content }]
            })
        })
        .collect::<Vec<_>>();
    mark_anthropic_conversation_breakpoints(&mut conversation, ANTHROPIC_CONVERSATION_BREAKPOINTS);
    let mut body = json!({
        "model": model,
        "max_tokens": 8192,
        "messages": conversation,
        "stream": true
    });
    if !system.trim().is_empty() {
        body["system"] = json!([{
            "type": "text",
            "text": system,
            "cache_control": ephemeral_cache_control()
        }]);
    }
    apply_anthropic_reasoning(&mut body, reasoning);
    body
}

pub(super) async fn complete_anthropic(
    store: &ProviderStore,
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    context: &CompletionContext<'_>,
) -> AppResult<ProviderCompletion> {
    let url = if provider.api.trim_end_matches('/').ends_with("/v1") {
        append_endpoint(&provider.api, "messages")
    } else {
        append_endpoint(&provider.api, "v1/messages")
    };
    let body = anthropic_request_body(model, reasoning, messages);
    let api_key = store.api_key(&provider.id).await?;
    let request = store
        .client
        .post(url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&body);
    let observe = |event_name: &str, value: &Value| {
        if let (Some(observer), Some(delta)) =
            (context.on_delta, anthropic_event_delta(event_name, value))
        {
            observer(delta)?;
        }
        Ok(())
    };
    let payload = send_provider_payload(request, context.cancellation, Some(&observe)).await?;
    let (text, usage) = match payload {
        ProviderPayload::Json(value) => {
            check_provider_error(&value)?;
            let text = anthropic_text(&value);
            let usage = anthropic_usage(value.get("usage"));
            (text, usage)
        }
        ProviderPayload::Events(events) => parse_anthropic_events(events)?,
    };
    if text.is_empty() {
        return Err(AppError::new(
            crate::error::codes::INVALID_PROVIDER_RESPONSE,
            "Anthropic response did not contain assistant text",
        ));
    }
    validate_response_text(&text)?;
    Ok(ProviderCompletion { text, usage })
}

pub(super) fn google_request_body(
    messages: &[ProviderMessage],
    reasoning: &Option<Value>,
) -> Value {
    let system = messages
        .iter()
        .filter(|message| message.role == "system")
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let contents = messages
        .iter()
        .filter(|message| message.role != "system")
        .map(|message| {
            json!({
                "role": if message.role == "assistant" { "model" } else { "user" },
                "parts": [{ "text": message.content }]
            })
        })
        .collect::<Vec<_>>();
    let mut body = json!({
        "contents": contents
    });
    if !system.trim().is_empty() {
        body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
    }
    if let Some(config) = google_thinking_config(reasoning) {
        body["generationConfig"] = json!({ "thinkingConfig": config });
    }
    body
}

pub(super) async fn complete_google(
    store: &ProviderStore,
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    context: &CompletionContext<'_>,
) -> AppResult<ProviderCompletion> {
    let root = provider.api.trim_end_matches('/');
    let versioned = root.ends_with("/v1") || root.ends_with("/v1beta");
    let encoded_model =
        percent_encoding::utf8_percent_encode(model, percent_encoding::NON_ALPHANUMERIC);
    let url = if versioned {
        format!("{root}/models/{encoded_model}:streamGenerateContent?alt=sse")
    } else {
        format!("{root}/v1beta/models/{encoded_model}:streamGenerateContent?alt=sse")
    };
    let body = google_request_body(messages, reasoning);
    let api_key = store.api_key(&provider.id).await?;
    let request = store
        .client
        .post(url)
        .header("x-goog-api-key", api_key)
        .json(&body);
    let observe = |_: &str, value: &Value| {
        if let Some(observer) = context.on_delta {
            let delta = google_text(value);
            if !delta.is_empty() {
                observer(&delta)?;
            }
        }
        Ok(())
    };
    let payload = send_provider_payload(request, context.cancellation, Some(&observe)).await?;
    let (text, usage) = match payload {
        ProviderPayload::Json(value) => {
            check_provider_error(&value)?;
            let text = google_text(&value);
            let usage = google_usage(value.get("usageMetadata"));
            (text, usage)
        }
        ProviderPayload::Events(events) => parse_google_events(events)?,
    };
    if text.is_empty() {
        return Err(AppError::new(
            crate::error::codes::INVALID_PROVIDER_RESPONSE,
            "Google response did not contain assistant text",
        ));
    }
    validate_response_text(&text)?;
    Ok(ProviderCompletion { text, usage })
}

pub(super) fn openai_reasoning_effort(reasoning: &Option<Value>) -> Option<String> {
    let value = reasoning.as_ref()?;
    match value.get("kind").and_then(Value::as_str)? {
        "enabled" => Some("medium".to_owned()),
        "disabled" => Some("none".to_owned()),
        "effort" => value
            .get("value")
            .and_then(Value::as_str)
            .filter(|effort| {
                matches!(
                    *effort,
                    "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
                )
            })
            .map(str::to_owned),
        _ => None,
    }
}

fn apply_anthropic_reasoning(body: &mut Value, reasoning: &Option<Value>) {
    let Some(value) = reasoning.as_ref() else {
        return;
    };
    match value.get("kind").and_then(Value::as_str) {
        Some("enabled") => {
            body["thinking"] = json!({ "type": "enabled", "budget_tokens": 4096 });
            body["max_tokens"] = json!(8192);
        }
        Some("budget") => {
            let budget = uint(value.get("tokens"))
                .unwrap_or(4096)
                .clamp(1024, 16_000);
            body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
            body["max_tokens"] = json!(budget.saturating_add(8192));
        }
        Some("effort") => {
            if let Some(effort) = value
                .get("value")
                .and_then(Value::as_str)
                .filter(|effort| matches!(*effort, "low" | "medium" | "high" | "max"))
            {
                body["output_config"] = json!({ "effort": effort });
            }
        }
        _ => {}
    }
}

fn google_thinking_config(reasoning: &Option<Value>) -> Option<Value> {
    let value = reasoning.as_ref()?;
    match value.get("kind").and_then(Value::as_str)? {
        "enabled" => Some(json!({ "thinkingBudget": -1 })),
        "disabled" => Some(json!({ "thinkingBudget": 0 })),
        "budget" => Some(json!({
            "thinkingBudget": uint(value.get("tokens")).unwrap_or(4096).min(32_768)
        })),
        _ => None,
    }
}

pub(super) fn prompt_cache_key(provider_id: &str, conversation_id: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"office-agentic-cache-v3\0");
    digest.update(provider_id.as_bytes());
    digest.update(b"\0");
    digest.update(conversation_id.as_bytes());
    hex::encode(digest.finalize())
}

/// True for deployments that document `prompt_cache_key`. An unknown field is a
/// hard 400 on strict OpenAI-compatible servers, so the hint is never sent
/// speculatively.
pub(super) fn provider_supports_prompt_cache_key(provider: &ResolvedProvider) -> bool {
    matches!(provider.protocol, ProviderProtocol::Openai) || provider.api.contains("opencode.ai")
}

/// Whether a failed provider request was a 400 specifically rejecting the
/// `stream_options` argument, which justifies the fieldless retry (wps_06 A2).
fn error_rejects_stream_options(error: &AppError) -> bool {
    use crate::error::codes;
    if error.code != codes::PROVIDER_HTTP_ERROR || !error.message.contains("400") {
        return false;
    }
    error
        .message
        .to_ascii_lowercase()
        .contains("stream_options")
}
