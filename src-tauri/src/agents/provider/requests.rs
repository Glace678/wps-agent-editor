use super::*;
use std::{collections::HashMap, sync::OnceLock};

/// Per-`(provider_id, api, model)` bitmask of optional request features that a
/// remote gateway rejected with HTTP 400, cached in memory so subsequent turns
/// skip rejected fields immediately without paying an extra 400 roundtrip.
const FEAT_STREAM_OPTIONS: u32 = 1 << 0;
const FEAT_REASONING_EFFORT: u32 = 1 << 1;
pub(super) const FEAT_THINKING: u32 = 1 << 2;
const FEAT_ENABLE_THINKING: u32 = 1 << 3;
const FEAT_REASONING_OBJECT: u32 = 1 << 4;
const FEAT_PROMPT_CACHE_KEY: u32 = 1 << 5;
const FEAT_CACHE_CONTROL: u32 = 1 << 6;
const FEAT_DEVELOPER_ROLE: u32 = 1 << 7;
const FEAT_OUTPUT_CONFIG: u32 = 1 << 8;
const FEAT_REASONING_CONTENT: u32 = 1 << 9;
const MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES: usize = 256;
const MAX_400_DOWNGRADE_ATTEMPTS: usize = 5;

const RFC3986_UNRESERVED_ENCODE_SET: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'.')
        .remove(b'_')
        .remove(b'~');

type UnsupportedFeatureKey = (String, String, String);
type UnsupportedFeatureCache = parking_lot::Mutex<HashMap<UnsupportedFeatureKey, u32>>;

fn unsupported_features_cache() -> &'static UnsupportedFeatureCache {
    static CACHE: OnceLock<UnsupportedFeatureCache> = OnceLock::new();
    CACHE.get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
}

fn unsupported_feature_cache_key(
    provider: &ResolvedProvider,
    model: &str,
) -> UnsupportedFeatureKey {
    (provider.id.clone(), provider.api.clone(), model.to_owned())
}

pub(super) fn cached_unsupported_features(provider: &ResolvedProvider, model: &str) -> u32 {
    let key = unsupported_feature_cache_key(provider, model);
    unsupported_features_cache()
        .lock()
        .get(&key)
        .copied()
        .unwrap_or(0)
}

pub(super) fn record_unsupported_features(provider: &ResolvedProvider, model: &str, flags: u32) {
    if flags == 0 {
        return;
    }
    let key = unsupported_feature_cache_key(provider, model);
    let mut cache = unsupported_features_cache().lock();
    if cache.len() >= MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES && !cache.contains_key(&key) {
        cache.clear();
    }
    let entry = cache.entry(key).or_insert(0);
    *entry |= flags;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpenAiReasoningDialect {
    OpenAi,
    DeepSeek,
    Qwen,
    OpenRouter,
    MiniMax,
    ThinkingToggle,
}

fn classify_openai_dialect(provider: &ResolvedProvider, model: &str) -> OpenAiReasoningDialect {
    let provider_lower = provider.id.to_ascii_lowercase();
    let api_lower = provider.api.to_ascii_lowercase();
    let model_lower = model.to_ascii_lowercase();

    if provider_lower.contains("openrouter") || api_lower.contains("openrouter.ai") {
        return OpenAiReasoningDialect::OpenRouter;
    }
    let is_alibaba = provider_lower.contains("alibaba")
        || provider_lower.contains("dashscope")
        || api_lower.contains("dashscope");
    if is_alibaba {
        return if model_lower.contains("minimax") {
            OpenAiReasoningDialect::MiniMax
        } else {
            OpenAiReasoningDialect::Qwen
        };
    }
    if provider_lower.contains("deepseek")
        || api_lower.contains("deepseek.com")
        || model_lower.contains("deepseek")
    {
        return OpenAiReasoningDialect::DeepSeek;
    }
    if provider_lower.contains("minimax") || model_lower.contains("minimax") {
        return OpenAiReasoningDialect::MiniMax;
    }
    if provider_lower.contains("qwen")
        || model_lower.contains("qwen")
        || model_lower.contains("qwq")
    {
        return OpenAiReasoningDialect::Qwen;
    }
    if provider_lower.contains("moonshot")
        || provider_lower.contains("kimi")
        || provider_lower.contains("zhipu")
        || provider_lower.contains("volcengine")
        || provider_lower.contains("doubao")
        || model_lower.contains("kimi")
        || model_lower.contains("glm")
        || model_lower.contains("mimo")
    {
        return OpenAiReasoningDialect::ThinkingToggle;
    }
    OpenAiReasoningDialect::OpenAi
}

pub(super) fn is_official_openai_endpoint(provider: &ResolvedProvider) -> bool {
    let is_openai =
        provider.id == "openai" || matches!(provider.protocol, ProviderProtocol::Openai);
    if !is_openai {
        return false;
    }
    url::Url::parse(&provider.api)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|host| host == "api.openai.com")
}

fn is_openrouter_claude(provider: &ResolvedProvider, model: &str) -> bool {
    (provider.id.eq_ignore_ascii_case("openrouter")
        || provider.api.to_ascii_lowercase().contains("openrouter.ai"))
        && model.to_ascii_lowercase().contains("claude")
}

fn provider_accepts_reasoning_content(provider: &ResolvedProvider) -> bool {
    !is_official_openai_endpoint(provider)
}

pub(super) fn openai_request_body(
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    conversation_id: &str,
    unsupported: u32,
) -> Value {
    let outbound_messages = openai_outbound_messages(provider, model, messages, unsupported);
    let mut body = json!({
        "model": model,
        "messages": outbound_messages,
        "stream": true
    });
    if unsupported & FEAT_STREAM_OPTIONS == 0 {
        body["stream_options"] = json!({ "include_usage": true });
    }
    apply_openai_reasoning(&mut body, provider, model, reasoning, unsupported);
    // A stable key routes OpenAI's automatic prefix cache to the same shard
    // across turns of one conversation, and keeps different providers/models
    // from evicting each other.
    if unsupported & FEAT_PROMPT_CACHE_KEY == 0 && provider_supports_prompt_cache_key(provider) {
        body["prompt_cache_key"] =
            Value::String(prompt_cache_key(&provider.id, model, conversation_id));
    }
    body
}

pub(super) async fn complete_openai(
    store: &ProviderStore,
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    context: &CompletionContext<'_>,
) -> AppResult<ProviderCompletion> {
    let url = append_endpoint(&provider.api, "chat/completions");
    let observe = |_: &str, value: &Value| {
        if let Some(observer) = context.on_delta {
            if let Some(delta) = openai_event_delta(value)? {
                observer(&delta)?;
            }
        }
        Ok(())
    };
    let mut unsupported = cached_unsupported_features(provider, model);
    let mut payload = None;
    let mut last_error = None;
    for _attempt in 0..MAX_400_DOWNGRADE_ATTEMPTS {
        let body = openai_request_body(
            provider,
            model,
            reasoning,
            messages,
            context.conversation_id,
            unsupported,
        );
        let mut request = store.client.post(url.clone()).json(&body);
        if !provider.is_local {
            request = request.bearer_auth(store.api_key(&provider.id).await?);
        }
        match send_provider_payload(request, context.cancellation, Some(&observe)).await {
            Ok(value) => {
                payload = Some(value);
                break;
            }
            Err(error) => {
                let rejected = detect_rejected_openai_features(&error, &body, unsupported);
                if rejected != 0 {
                    log::warn!(
                        "provider {} model {} rejected optional field(s) (mask {rejected:#x}) with HTTP 400; downgrading and retrying: {error}",
                        provider.id,
                        model
                    );
                    unsupported |= rejected;
                    record_unsupported_features(provider, model, rejected);
                    last_error = Some(error);
                    continue;
                }
                return Err(error);
            }
        }
    }
    let payload = match payload {
        Some(value) => value,
        None => {
            return Err(last_error.unwrap_or_else(|| {
                AppError::new(
                    codes::PROVIDER_HTTP_ERROR,
                    "Provider rejected the request after optional feature downgrades",
                )
                .with_retryable(false)
            }));
        }
    };
    let (text, reasoning_content, usage) = match payload {
        ProviderPayload::Json(value) => {
            check_provider_error(&value)?;
            let reasoning_content = openai_reasoning_text(&value);
            let finish_reason = value
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str);
            let text = openai_text(&value).ok_or_else(|| {
                let message = if finish_reason == Some("length") && reasoning_content.is_some() {
                    "Model exhausted its output token limit while reasoning and produced no final answer; try lowering reasoning effort or budget"
                } else {
                    "OpenAI-compatible response did not contain assistant text"
                };
                AppError::new(crate::error::codes::INVALID_PROVIDER_RESPONSE, message)
            })?;
            let usage = openai_usage(value.get("usage"));
            (text, reasoning_content, usage)
        }
        ProviderPayload::Events(events) => parse_openai_events(events)?,
    };
    validate_response_text(&text)?;
    Ok(ProviderCompletion {
        text,
        reasoning_content,
        usage,
    })
}

#[cfg(test)]
pub(super) fn openai_messages(
    provider: &ResolvedProvider,
    messages: &[ProviderMessage],
) -> Vec<ProviderMessage> {
    let use_developer = is_official_openai_endpoint(provider);
    let keep_reasoning = provider_accepts_reasoning_content(provider);
    messages
        .iter()
        .map(|message| ProviderMessage {
            role: if use_developer && message.role == "system" {
                "developer".to_owned()
            } else {
                message.role.clone()
            },
            content: message.content.clone(),
            reasoning_content: if keep_reasoning && message.role == "assistant" {
                message.reasoning_content.clone()
            } else {
                None
            },
        })
        .collect()
}

fn openai_outbound_messages(
    provider: &ResolvedProvider,
    model: &str,
    messages: &[ProviderMessage],
    unsupported: u32,
) -> Vec<Value> {
    let use_developer =
        is_official_openai_endpoint(provider) && (unsupported & FEAT_DEVELOPER_ROLE == 0);
    let keep_reasoning =
        provider_accepts_reasoning_content(provider) && (unsupported & FEAT_REASONING_CONTENT == 0);
    let openrouter_cache =
        is_openrouter_claude(provider, model) && (unsupported & FEAT_CACHE_CONTROL == 0);

    let mut outbound = Vec::with_capacity(messages.len());
    for message in messages {
        let role = if use_developer && message.role == "system" {
            "developer"
        } else {
            message.role.as_str()
        };
        let mut entry = if openrouter_cache {
            json!({
                "role": role,
                "content": [{ "type": "text", "text": message.content }]
            })
        } else {
            json!({
                "role": role,
                "content": message.content
            })
        };
        if keep_reasoning && role == "assistant" {
            if let Some(reasoning) = message
                .reasoning_content
                .as_deref()
                .filter(|value| !value.is_empty())
            {
                entry["reasoning_content"] = Value::String(reasoning.to_owned());
            }
        }
        outbound.push(entry);
    }

    if openrouter_cache {
        // Cache the static system prefix when large enough to cross Anthropic's
        // minimum threshold, plus a rolling tail over the last 2 non-system turns.
        let system_tokens: usize = messages
            .iter()
            .filter(|m| m.role == "system")
            .map(|m| estimate_tokens(&m.content))
            .sum();
        if system_tokens >= ANTHROPIC_SYSTEM_CACHE_MIN_TOKENS {
            if let Some(last_system) = outbound
                .iter_mut()
                .rev()
                .find(|entry| entry["role"] == "system")
            {
                if let Some(block) = last_system["content"]
                    .as_array_mut()
                    .and_then(|blocks| blocks.last_mut())
                {
                    block["cache_control"] = ephemeral_cache_control();
                }
            }
        }
        let non_system_indices = outbound
            .iter()
            .enumerate()
            .filter_map(|(idx, entry)| (entry["role"] != "system").then_some(idx))
            .collect::<Vec<_>>();
        let tail_start = non_system_indices
            .len()
            .saturating_sub(ANTHROPIC_CONVERSATION_BREAKPOINTS);
        for &idx in &non_system_indices[tail_start..] {
            if let Some(block) = outbound[idx]["content"]
                .as_array_mut()
                .and_then(|blocks| blocks.last_mut())
            {
                block["cache_control"] = ephemeral_cache_control();
            }
        }
    }

    outbound
}

/// Builds the Anthropic Messages request body.
///
/// Caching policy: one breakpoint anchors the joined system prefix whenever it
/// meets Anthropic's minimum cache threshold (~1024 tokens), and a rolling
/// 2-message window anchors the conversation tail. Consecutive messages with
/// the same wire role are coalesced so Anthropic never rejects the request
/// with a role-alternation 400.
#[cfg(test)]
pub(super) fn anthropic_request_body(
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
) -> Value {
    anthropic_request_body_with_flags(model, reasoning, messages, 0)
}

pub(super) fn anthropic_request_body_with_flags(
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    unsupported: u32,
) -> Value {
    let system = messages
        .iter()
        .filter(|message| message.role == "system")
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut conversation: Vec<Value> = Vec::new();
    for message in messages.iter().filter(|message| message.role != "system") {
        let role = if message.role == "assistant" {
            "assistant"
        } else {
            "user"
        };
        let block = json!({ "type": "text", "text": message.content });
        if let Some(last) = conversation
            .last_mut()
            .filter(|prev| prev["role"].as_str() == Some(role))
        {
            if let Some(blocks) = last.get_mut("content").and_then(Value::as_array_mut) {
                blocks.push(block);
                continue;
            }
        }
        conversation.push(json!({
            "role": role,
            "content": [block]
        }));
    }
    let allow_cache_control = unsupported & FEAT_CACHE_CONTROL == 0;
    if allow_cache_control {
        mark_anthropic_conversation_breakpoints(
            &mut conversation,
            ANTHROPIC_CONVERSATION_BREAKPOINTS,
        );
    }
    let mut body = json!({
        "model": model,
        "max_tokens": 8192,
        "messages": conversation,
        "stream": true
    });
    if !system.trim().is_empty() {
        let mut system_block = json!({
            "type": "text",
            "text": system
        });
        if allow_cache_control && estimate_tokens(&system) >= ANTHROPIC_SYSTEM_CACHE_MIN_TOKENS {
            system_block["cache_control"] = ephemeral_cache_control();
        }
        body["system"] = json!([system_block]);
    }
    apply_anthropic_reasoning(&mut body, reasoning, unsupported);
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
    let api_key = store.api_key(&provider.id).await?;
    let observe = |event_name: &str, value: &Value| {
        if let (Some(observer), Some(delta)) =
            (context.on_delta, anthropic_event_delta(event_name, value))
        {
            observer(delta)?;
        }
        Ok(())
    };
    let mut unsupported = cached_unsupported_features(provider, model);
    let mut payload = None;
    let mut last_error = None;
    for _attempt in 0..MAX_400_DOWNGRADE_ATTEMPTS {
        let body = anthropic_request_body_with_flags(model, reasoning, messages, unsupported);
        let request = store
            .client
            .post(url.clone())
            .header("x-api-key", api_key.as_str())
            .header("anthropic-version", "2023-06-01")
            .json(&body);
        match send_provider_payload(request, context.cancellation, Some(&observe)).await {
            Ok(value) => {
                payload = Some(value);
                break;
            }
            Err(error) => {
                let rejected = detect_rejected_anthropic_features(&error, &body, unsupported);
                if rejected != 0 {
                    log::warn!(
                        "anthropic provider {} model {} rejected optional field(s) (mask {rejected:#x}) with HTTP 400; downgrading and retrying: {error}",
                        provider.id,
                        model
                    );
                    unsupported |= rejected;
                    record_unsupported_features(provider, model, rejected);
                    last_error = Some(error);
                    continue;
                }
                return Err(error);
            }
        }
    }
    let payload = match payload {
        Some(value) => value,
        None => {
            return Err(last_error.unwrap_or_else(|| {
                AppError::new(
                    codes::PROVIDER_HTTP_ERROR,
                    "Anthropic provider rejected the request after optional feature downgrades",
                )
                .with_retryable(false)
            }));
        }
    };
    let (text, usage) = match payload {
        ProviderPayload::Json(value) => {
            check_provider_error(&value)?;
            let text = anthropic_text(&value);
            if text.is_empty() {
                let stop_reason = value
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty());
                let saw_thinking = anthropic_has_thinking_blocks(&value);
                return Err(anthropic_empty_response_error(
                    stop_reason,
                    saw_thinking,
                    false,
                ));
            }
            let usage = anthropic_usage(value.get("usage"));
            (text, usage)
        }
        ProviderPayload::Events(events) => parse_anthropic_events(events)?,
    };
    validate_response_text(&text)?;
    Ok(ProviderCompletion {
        text,
        reasoning_content: None,
        usage,
    })
}

#[cfg(test)]
pub(super) fn google_request_body(
    messages: &[ProviderMessage],
    reasoning: &Option<Value>,
) -> Value {
    google_request_body_with_flags(messages, reasoning, 0)
}

fn google_request_body_with_flags(
    messages: &[ProviderMessage],
    reasoning: &Option<Value>,
    unsupported: u32,
) -> Value {
    let system = messages
        .iter()
        .filter(|message| message.role == "system")
        .map(|message| message.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let mut contents: Vec<Value> = Vec::new();
    for message in messages.iter().filter(|message| message.role != "system") {
        let role = if message.role == "assistant" {
            "model"
        } else {
            "user"
        };
        let part = json!({ "text": message.content });
        if let Some(last) = contents
            .last_mut()
            .filter(|prev| prev["role"].as_str() == Some(role))
        {
            if let Some(parts) = last.get_mut("parts").and_then(Value::as_array_mut) {
                parts.push(part);
                continue;
            }
        }
        contents.push(json!({
            "role": role,
            "parts": [part]
        }));
    }
    let mut body = json!({
        "contents": contents
    });
    if !system.trim().is_empty() {
        body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
    }
    if unsupported & FEAT_THINKING == 0 {
        if let Some(config) = google_thinking_config(reasoning) {
            body["generationConfig"] = json!({ "thinkingConfig": config });
        }
    }
    body
}

pub(super) fn google_stream_url(api: &str, model: &str) -> String {
    let root = api.trim_end_matches('/');
    let versioned = root.ends_with("/v1") || root.ends_with("/v1beta");
    let mut normalized_model = model.trim();
    while let Some(stripped) = normalized_model.strip_prefix("models/") {
        normalized_model = stripped;
    }
    let encoded_model =
        percent_encoding::utf8_percent_encode(normalized_model, RFC3986_UNRESERVED_ENCODE_SET);
    if versioned {
        format!("{root}/models/{encoded_model}:streamGenerateContent?alt=sse")
    } else {
        format!("{root}/v1beta/models/{encoded_model}:streamGenerateContent?alt=sse")
    }
}

pub(super) async fn complete_google(
    store: &ProviderStore,
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    messages: &[ProviderMessage],
    context: &CompletionContext<'_>,
) -> AppResult<ProviderCompletion> {
    let url = google_stream_url(&provider.api, model);
    let api_key = store.api_key(&provider.id).await?;
    let observe = |_: &str, value: &Value| {
        if let Some(observer) = context.on_delta {
            let delta = google_text(value);
            if !delta.is_empty() {
                observer(&delta)?;
            }
        }
        Ok(())
    };
    let mut unsupported = cached_unsupported_features(provider, model);
    let mut payload = None;
    let mut last_error = None;
    for _attempt in 0..2 {
        let body = google_request_body_with_flags(messages, reasoning, unsupported);
        let request = store
            .client
            .post(url.clone())
            .header("x-goog-api-key", api_key.as_str())
            .json(&body);
        match send_provider_payload(request, context.cancellation, Some(&observe)).await {
            Ok(value) => {
                payload = Some(value);
                break;
            }
            Err(error)
                if unsupported & FEAT_THINKING == 0
                    && body.pointer("/generationConfig/thinkingConfig").is_some()
                    && is_http_400(&error)
                    && (error
                        .message
                        .to_ascii_lowercase()
                        .contains("thinkingconfig")
                        || error.message.to_ascii_lowercase().contains("thinkinglevel")
                        || error
                            .message
                            .to_ascii_lowercase()
                            .contains("thinkingbudget")) =>
            {
                log::warn!(
                    "google provider {} model {} rejected thinkingConfig with HTTP 400; retrying without it: {error}",
                    provider.id,
                    model
                );
                unsupported |= FEAT_THINKING;
                record_unsupported_features(provider, model, FEAT_THINKING);
                last_error = Some(error);
            }
            Err(error) => return Err(error),
        }
    }
    let payload = match payload {
        Some(value) => value,
        None => {
            return Err(last_error.unwrap_or_else(|| {
                AppError::new(
                    codes::PROVIDER_HTTP_ERROR,
                    "Google provider rejected the request after optional feature downgrades",
                )
                .with_retryable(false)
            }));
        }
    };
    let (text, usage) = match payload {
        ProviderPayload::Json(value) => {
            check_provider_error(&value)?;
            let text = google_text(&value);
            let usage = google_usage(value.get("usageMetadata"));
            if text.is_empty() {
                let finish_reason = value
                    .pointer("/candidates/0/finishReason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty());
                let block_reason = value
                    .pointer("/promptFeedback/blockReason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty());
                let saw_thought = google_has_thought_parts(&value) || usage.reasoning_tokens > 0;
                return Err(google_empty_response_error(
                    finish_reason,
                    block_reason,
                    saw_thought,
                    false,
                ));
            }
            (text, usage)
        }
        ProviderPayload::Events(events) => parse_google_events(events)?,
    };
    validate_response_text(&text)?;
    Ok(ProviderCompletion {
        text,
        reasoning_content: None,
        usage,
    })
}

fn budget_to_openai_effort(tokens: u64) -> &'static str {
    match tokens {
        0 => "none",
        1..=2048 => "low",
        2049..=8192 => "medium",
        _ => "high",
    }
}

fn valid_effort(value: &Value) -> Option<&str> {
    value.get("value").and_then(Value::as_str).filter(|effort| {
        matches!(
            *effort,
            "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        )
    })
}

fn apply_openai_reasoning(
    body: &mut Value,
    provider: &ResolvedProvider,
    model: &str,
    reasoning: &Option<Value>,
    unsupported: u32,
) {
    let Some(value) = reasoning.as_ref() else {
        return;
    };
    let Some(kind) = value.get("kind").and_then(Value::as_str) else {
        return;
    };
    if kind == "auto" {
        return;
    }

    let dialect = classify_openai_dialect(provider, model);
    match kind {
        "disabled" => match dialect {
            OpenAiReasoningDialect::Qwen => {
                if unsupported & FEAT_ENABLE_THINKING == 0 {
                    body["enable_thinking"] = Value::Bool(false);
                }
            }
            OpenAiReasoningDialect::OpenRouter => {
                if unsupported & FEAT_REASONING_OBJECT == 0 {
                    body["reasoning"] = json!({ "enabled": false });
                }
            }
            OpenAiReasoningDialect::OpenAi => {
                if unsupported & FEAT_REASONING_EFFORT == 0 {
                    body["reasoning_effort"] = Value::String("none".to_owned());
                }
            }
            OpenAiReasoningDialect::DeepSeek
            | OpenAiReasoningDialect::MiniMax
            | OpenAiReasoningDialect::ThinkingToggle => {
                if unsupported & FEAT_THINKING == 0 {
                    body["thinking"] = json!({ "type": "disabled" });
                }
            }
        },
        "enabled" => match dialect {
            OpenAiReasoningDialect::Qwen => {
                if unsupported & FEAT_ENABLE_THINKING == 0 {
                    body["enable_thinking"] = Value::Bool(true);
                }
            }
            OpenAiReasoningDialect::OpenRouter => {
                if unsupported & FEAT_REASONING_OBJECT == 0 {
                    body["reasoning"] = json!({ "enabled": true });
                }
            }
            OpenAiReasoningDialect::MiniMax => {
                if unsupported & FEAT_THINKING == 0 {
                    body["thinking"] = json!({ "type": "adaptive" });
                }
            }
            OpenAiReasoningDialect::OpenAi => {
                if unsupported & FEAT_REASONING_EFFORT == 0 {
                    body["reasoning_effort"] = Value::String("medium".to_owned());
                }
            }
            OpenAiReasoningDialect::DeepSeek | OpenAiReasoningDialect::ThinkingToggle => {
                if unsupported & FEAT_THINKING == 0 {
                    body["thinking"] = json!({ "type": "enabled" });
                }
            }
        },
        "effort" => {
            let Some(effort) = valid_effort(value) else {
                return;
            };
            match dialect {
                OpenAiReasoningDialect::OpenRouter => {
                    if unsupported & FEAT_REASONING_OBJECT == 0 {
                        body["reasoning"] = json!({ "effort": effort });
                    }
                }
                OpenAiReasoningDialect::DeepSeek => {
                    if unsupported & FEAT_REASONING_EFFORT == 0 {
                        body["reasoning_effort"] = Value::String(effort.to_owned());
                    }
                    if unsupported & FEAT_THINKING == 0 {
                        body["thinking"] = json!({
                            "type": if effort == "none" { "disabled" } else { "enabled" }
                        });
                    }
                }
                OpenAiReasoningDialect::Qwen => {
                    if unsupported & FEAT_REASONING_EFFORT == 0 {
                        body["reasoning_effort"] = Value::String(effort.to_owned());
                    }
                    if unsupported & FEAT_ENABLE_THINKING == 0 {
                        body["enable_thinking"] = Value::Bool(effort != "none");
                    }
                }
                OpenAiReasoningDialect::OpenAi
                | OpenAiReasoningDialect::MiniMax
                | OpenAiReasoningDialect::ThinkingToggle => {
                    if unsupported & FEAT_REASONING_EFFORT == 0 {
                        body["reasoning_effort"] = Value::String(effort.to_owned());
                    }
                }
            }
        }
        "budget" => {
            let tokens = uint(value.get("tokens")).unwrap_or(4096).min(262_144);
            match dialect {
                OpenAiReasoningDialect::Qwen => {
                    if unsupported & FEAT_ENABLE_THINKING == 0 {
                        body["enable_thinking"] = Value::Bool(true);
                        body["thinking_budget"] = json!(tokens);
                    }
                }
                OpenAiReasoningDialect::OpenRouter => {
                    if unsupported & FEAT_REASONING_OBJECT == 0 {
                        body["reasoning"] = json!({ "max_tokens": tokens });
                    }
                }
                OpenAiReasoningDialect::OpenAi => {
                    if unsupported & FEAT_REASONING_EFFORT == 0 {
                        body["reasoning_effort"] =
                            Value::String(budget_to_openai_effort(tokens).to_owned());
                    }
                }
                OpenAiReasoningDialect::DeepSeek
                | OpenAiReasoningDialect::MiniMax
                | OpenAiReasoningDialect::ThinkingToggle => {
                    if unsupported & FEAT_THINKING == 0 {
                        body["thinking"] = json!({
                            "type": "enabled",
                            "budget_tokens": tokens
                        });
                    }
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
pub(super) fn openai_reasoning_effort(reasoning: &Option<Value>) -> Option<String> {
    let value = reasoning.as_ref()?;
    match value.get("kind").and_then(Value::as_str)? {
        "enabled" => Some("medium".to_owned()),
        "disabled" => Some("none".to_owned()),
        "effort" => valid_effort(value).map(str::to_owned),
        "budget" => {
            let tokens = uint(value.get("tokens")).unwrap_or(4096).min(262_144);
            Some(budget_to_openai_effort(tokens).to_owned())
        }
        _ => None,
    }
}

fn apply_anthropic_reasoning(body: &mut Value, reasoning: &Option<Value>, unsupported: u32) {
    let Some(value) = reasoning.as_ref() else {
        return;
    };
    match value.get("kind").and_then(Value::as_str) {
        Some("disabled") if unsupported & FEAT_THINKING == 0 => {
            body["thinking"] = json!({ "type": "disabled" });
        }
        Some("enabled") if unsupported & FEAT_THINKING == 0 => {
            body["thinking"] = json!({ "type": "enabled", "budget_tokens": 4096 });
            body["max_tokens"] = json!(8192);
        }
        Some("budget") if unsupported & FEAT_THINKING == 0 => {
            let budget = uint(value.get("tokens"))
                .unwrap_or(4096)
                .clamp(1024, 32_768);
            body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
            body["max_tokens"] = json!(budget.saturating_add(8192));
        }
        Some("effort") => {
            if let Some(raw_effort) = value.get("value").and_then(Value::as_str) {
                if raw_effort == "none" {
                    if unsupported & FEAT_THINKING == 0 {
                        body["thinking"] = json!({ "type": "disabled" });
                    }
                    return;
                }
                let effort = match raw_effort {
                    "minimal" | "low" => "low",
                    "medium" => "medium",
                    "high" => "high",
                    "xhigh" | "max" => "max",
                    _ => return,
                };
                if unsupported & FEAT_THINKING == 0 {
                    body["thinking"] = json!({ "type": "adaptive" });
                }
                if unsupported & FEAT_OUTPUT_CONFIG == 0 {
                    body["output_config"] = json!({ "effort": effort });
                }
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
        "effort" => {
            let level = match valid_effort(value)? {
                "minimal" => "minimal",
                "low" => "low",
                "medium" => "medium",
                "high" | "xhigh" | "max" => "high",
                _ => return None,
            };
            Some(json!({ "thinkingLevel": level }))
        }
        _ => None,
    }
}

pub(super) fn prompt_cache_key(provider_id: &str, model: &str, conversation_id: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"office-agentic-cache-v4\0");
    digest.update(provider_id.as_bytes());
    digest.update(b"\0");
    digest.update(model.as_bytes());
    digest.update(b"\0");
    digest.update(conversation_id.as_bytes());
    hex::encode(digest.finalize())
}

/// True for deployments that document `prompt_cache_key`. An unknown field is a
/// hard 400 on strict OpenAI-compatible servers, so the hint is only sent
/// where it is documented (and never to custom proxy overrides unless known).
pub(super) fn provider_supports_prompt_cache_key(provider: &ResolvedProvider) -> bool {
    is_official_openai_endpoint(provider) || provider.api.contains("opencode.ai")
}

pub(super) fn is_http_400(error: &AppError) -> bool {
    if error.code != codes::PROVIDER_HTTP_ERROR {
        return false;
    }
    if let Some(status) = error
        .details
        .as_ref()
        .and_then(|details| details.get("status"))
        .and_then(Value::as_u64)
    {
        return status == 400;
    }
    error
        .message
        .strip_prefix("Provider returned HTTP ")
        .is_some_and(|rest| {
            rest.strip_prefix("400")
                .is_some_and(|after| after.is_empty() || after.starts_with([' ', ':']))
        })
}

fn detect_rejected_openai_features(error: &AppError, body: &Value, already_disabled: u32) -> u32 {
    if !is_http_400(error) {
        return 0;
    }
    let lower = error.message.to_ascii_lowercase();
    let mut rejected = 0u32;

    if body.get("stream_options").is_some() && lower.contains("stream_options") {
        rejected |= FEAT_STREAM_OPTIONS;
    }
    if body.get("reasoning_effort").is_some() && lower.contains("reasoning_effort") {
        rejected |= FEAT_REASONING_EFFORT;
    }
    if (body.get("enable_thinking").is_some() || body.get("thinking_budget").is_some())
        && (lower.contains("enable_thinking") || lower.contains("thinking_budget"))
    {
        rejected |= FEAT_ENABLE_THINKING;
    }
    if body.get("thinking").is_some() && lower.contains("thinking") {
        rejected |= FEAT_THINKING;
    }
    if body.get("reasoning").is_some() && lower.contains("reasoning") {
        rejected |= FEAT_REASONING_OBJECT;
    }
    if body.get("prompt_cache_key").is_some() && lower.contains("prompt_cache_key") {
        rejected |= FEAT_PROMPT_CACHE_KEY;
    }
    let has_cache_control = body["messages"].as_array().is_some_and(|msgs| {
        msgs.iter().any(|m| {
            m["content"]
                .as_array()
                .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()))
        })
    });
    if has_cache_control && lower.contains("cache_control") {
        rejected |= FEAT_CACHE_CONTROL;
    }
    let has_developer = body["messages"]
        .as_array()
        .is_some_and(|msgs| msgs.iter().any(|m| m["role"] == "developer"));
    if has_developer && lower.contains("developer") {
        rejected |= FEAT_DEVELOPER_ROLE;
    }
    let has_reasoning_content = body["messages"]
        .as_array()
        .is_some_and(|msgs| msgs.iter().any(|m| m.get("reasoning_content").is_some()));
    if has_reasoning_content && lower.contains("reasoning_content") {
        rejected |= FEAT_REASONING_CONTENT;
    }

    rejected & !already_disabled
}

fn detect_rejected_anthropic_features(
    error: &AppError,
    body: &Value,
    already_disabled: u32,
) -> u32 {
    if !is_http_400(error) {
        return 0;
    }
    let lower = error.message.to_ascii_lowercase();
    let mut rejected = 0u32;

    let has_cache_control = body
        .get("system")
        .and_then(Value::as_array)
        .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()))
        || body["messages"].as_array().is_some_and(|msgs| {
            msgs.iter().any(|m| {
                m["content"]
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()))
            })
        });
    if has_cache_control && lower.contains("cache_control") {
        rejected |= FEAT_CACHE_CONTROL;
    }
    if body.get("output_config").is_some()
        && (lower.contains("output_config") || lower.contains("effort"))
    {
        rejected |= FEAT_OUTPUT_CONFIG;
    }
    if body.get("thinking").is_some() && lower.contains("thinking") {
        rejected |= FEAT_THINKING;
    }
    rejected & !already_disabled
}
