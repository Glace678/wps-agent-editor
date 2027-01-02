use super::*;
use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{Duration, Instant},
};

/// Per-`(provider_id, protocol, api, model, credential_fingerprint)` bitmask of
/// optional request features that a remote gateway rejected with HTTP 400,
/// cached in memory with a bounded LRU and per-flag TTL so subsequent turns
/// skip rejected fields without permanently disabling features or leaking
/// across accounts or protocol switches.
pub(super) const FEAT_STREAM_OPTIONS: u32 = 1 << 0;
pub(super) const FEAT_REASONING_EFFORT: u32 = 1 << 1;
pub(super) const FEAT_THINKING: u32 = 1 << 2;
const FEAT_ENABLE_THINKING: u32 = 1 << 3;
const FEAT_REASONING_OBJECT: u32 = 1 << 4;
const FEAT_PROMPT_CACHE_KEY: u32 = 1 << 5;
pub(super) const FEAT_CACHE_CONTROL: u32 = 1 << 6;
pub(super) const FEAT_DEVELOPER_ROLE: u32 = 1 << 7;
pub(super) const FEAT_OUTPUT_CONFIG: u32 = 1 << 8;
const FEAT_REASONING_CONTENT: u32 = 1 << 9;
pub(super) const MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES: usize = 256;
pub(super) const UNSUPPORTED_FEATURE_TTL: Duration = Duration::from_secs(15 * 60);
const LOCAL_CREDENTIAL_FINGERPRINT: &str = "local";
pub(super) const MAX_400_DOWNGRADE_ATTEMPTS: usize = 5;

const RFC3986_UNRESERVED_ENCODE_SET: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'.')
        .remove(b'_')
        .remove(b'~');

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct UnsupportedFeatureKey {
    pub(super) provider_id: String,
    pub(super) protocol: ProviderProtocol,
    pub(super) api: String,
    pub(super) model: String,
    pub(super) credential_fingerprint: String,
}

#[derive(Debug, Clone)]
struct UnsupportedFeatureEntry {
    flag_expirations: [Option<Instant>; 32],
    last_used_seq: u64,
}

impl UnsupportedFeatureEntry {
    fn new(last_used_seq: u64) -> Self {
        Self {
            flag_expirations: [None; 32],
            last_used_seq,
        }
    }

    fn record_flags(&mut self, flags: u32, expires_at: Instant) {
        for (bit, slot) in self.flag_expirations.iter_mut().enumerate() {
            if flags & (1u32 << bit) != 0 {
                *slot = Some(expires_at);
            }
        }
    }

    fn prune_and_active_flags(&mut self, now: Instant) -> u32 {
        let mut active = 0u32;
        for (bit, slot) in self.flag_expirations.iter_mut().enumerate() {
            if let Some(expires_at) = *slot {
                if expires_at > now {
                    active |= 1u32 << bit;
                } else {
                    *slot = None;
                }
            }
        }
        active
    }
}

pub(super) struct UnsupportedFeatureLruCache {
    capacity: usize,
    entries: HashMap<UnsupportedFeatureKey, UnsupportedFeatureEntry>,
    clock_seq: u64,
}

impl UnsupportedFeatureLruCache {
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: HashMap::new(),
            clock_seq: 0,
        }
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries.len()
    }

    fn next_seq(&mut self) -> u64 {
        self.clock_seq = self.clock_seq.wrapping_add(1);
        self.clock_seq
    }

    pub(super) fn get_at(&mut self, key: &UnsupportedFeatureKey, now: Instant) -> u32 {
        let Some(entry) = self.entries.get_mut(key) else {
            return 0;
        };
        let active = entry.prune_and_active_flags(now);
        if active == 0 {
            self.entries.remove(key);
            return 0;
        }
        let seq = self.next_seq();
        if let Some(entry) = self.entries.get_mut(key) {
            entry.last_used_seq = seq;
        }
        active
    }

    pub(super) fn record_at(
        &mut self,
        key: UnsupportedFeatureKey,
        flags: u32,
        now: Instant,
        ttl: Duration,
    ) {
        if flags == 0 || self.capacity == 0 {
            return;
        }
        let expires_at = now + ttl;
        if self.entries.contains_key(&key) {
            let seq = self.next_seq();
            if let Some(entry) = self.entries.get_mut(&key) {
                entry.prune_and_active_flags(now);
                entry.record_flags(flags, expires_at);
                entry.last_used_seq = seq;
            }
            return;
        }
        if self.entries.len() >= self.capacity {
            // Reclaim any already-expired entries before evicting a live one.
            self.entries
                .retain(|_, entry| entry.prune_and_active_flags(now) != 0);
        }
        if self.entries.len() >= self.capacity {
            if let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used_seq)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&lru_key);
            }
        }
        let seq = self.next_seq();
        let mut entry = UnsupportedFeatureEntry::new(seq);
        entry.record_flags(flags, expires_at);
        self.entries.insert(key, entry);
    }

    pub(super) fn invalidate_provider(&mut self, provider_id: &str) {
        self.entries.retain(|key, _| key.provider_id != provider_id);
    }
}

type UnsupportedFeatureCache = parking_lot::Mutex<UnsupportedFeatureLruCache>;

fn unsupported_features_cache() -> &'static UnsupportedFeatureCache {
    static CACHE: OnceLock<UnsupportedFeatureCache> = OnceLock::new();
    CACHE.get_or_init(|| {
        parking_lot::Mutex::new(UnsupportedFeatureLruCache::new(
            MAX_UNSUPPORTED_FEATURE_CACHE_ENTRIES,
        ))
    })
}

/// Computes a non-secret, one-way credential fingerprint for scoping downgrade
/// cache entries across API key or account switches. Local providers without an
/// API key share the `"local"` scope. Raw API keys are never stored or logged.
pub(super) fn credential_fingerprint(credential: Option<&str>) -> String {
    let Some(key) = credential.map(str::trim).filter(|k| !k.is_empty()) else {
        return LOCAL_CREDENTIAL_FINGERPRINT.to_owned();
    };
    let mut digest = Sha256::new();
    digest.update(b"office-agentic-downgrade-cred-v1\0");
    digest.update(key.as_bytes());
    let full = hex::encode(digest.finalize());
    full[..32].to_owned()
}

pub(super) fn unsupported_feature_cache_key(
    provider: &ResolvedProvider,
    model: &str,
    credential_fingerprint: &str,
) -> UnsupportedFeatureKey {
    UnsupportedFeatureKey {
        provider_id: provider.id.clone(),
        protocol: provider.protocol.clone(),
        api: provider.api.clone(),
        model: model.to_owned(),
        credential_fingerprint: credential_fingerprint.to_owned(),
    }
}

pub(super) fn cached_unsupported_features(
    provider: &ResolvedProvider,
    model: &str,
    credential_fingerprint: &str,
) -> u32 {
    let key = unsupported_feature_cache_key(provider, model, credential_fingerprint);
    unsupported_features_cache()
        .lock()
        .get_at(&key, Instant::now())
}

pub(super) fn record_unsupported_features(
    provider: &ResolvedProvider,
    model: &str,
    credential_fingerprint: &str,
    flags: u32,
) {
    if flags == 0 {
        return;
    }
    let key = unsupported_feature_cache_key(provider, model, credential_fingerprint);
    unsupported_features_cache().lock().record_at(
        key,
        flags,
        Instant::now(),
        UNSUPPORTED_FEATURE_TTL,
    );
}

/// Clears all cached unsupported-feature downgrade flags for `provider_id`.
/// Called when credentials or custom provider definitions are updated or removed.
pub(crate) fn invalidate_unsupported_features_for_provider(provider_id: &str) {
    unsupported_features_cache()
        .lock()
        .invalidate_provider(provider_id);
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

async fn fetch_api_key_cancellable(
    store: &ProviderStore,
    provider_id: &str,
    cancellation: &CancellationToken,
) -> AppResult<String> {
    if cancellation.is_cancelled() {
        return Err(cancelled_error());
    }
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err(cancelled_error()),
        result = store.api_key(provider_id) => result,
    }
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
    let api_key = if provider.is_local {
        None
    } else {
        Some(fetch_api_key_cancellable(store, &provider.id, context.cancellation).await?)
    };
    let cred_fp = credential_fingerprint(api_key.as_deref());
    let mut unsupported = cached_unsupported_features(provider, model, &cred_fp);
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
        if let Some(key) = api_key.as_deref() {
            request = request.bearer_auth(key);
        }
        match send_provider_payload(request, context.cancellation, Some(&observe)).await {
            Ok(value) => {
                payload = Some(value);
                break;
            }
            Err(error) => {
                let rejected = detect_rejected_openai_features(&error, &body, unsupported);
                if !rejected.is_empty() {
                    let mask = rejected.all();
                    log::warn!(
                        "provider {} model {} rejected optional field(s) (mask {mask:#x}, persistent {:#x}, transient {:#x}) with HTTP 400; downgrading and retrying: {error}",
                        provider.id,
                        model,
                        rejected.persistent,
                        rejected.transient
                    );
                    unsupported |= mask;
                    if rejected.persistent != 0 {
                        record_unsupported_features(provider, model, &cred_fp, rejected.persistent);
                    }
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
        ProviderPayload::Events { events, saw_done } => parse_openai_events(events, saw_done)?,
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
        // Anchor a single breakpoint on the first static system message where
        // cumulative tokens reach Anthropic's minimum cache threshold, matching
        // `anthropic_request_body_with_flags`, so trailing synthesis or
        // continuation system messages do not shift the cached prefix.
        let mut cumulative_system_tokens = 0usize;
        for (message, entry) in messages.iter().zip(outbound.iter_mut()) {
            if message.role != "system"
                || entry["role"] != "system"
                || message.content.trim().is_empty()
            {
                continue;
            }
            cumulative_system_tokens =
                cumulative_system_tokens.saturating_add(estimate_tokens(&message.content));
            if cumulative_system_tokens < ANTHROPIC_SYSTEM_CACHE_MIN_TOKENS {
                continue;
            }
            if let Some(block) = entry["content"].as_array_mut().and_then(|blocks| {
                blocks
                    .iter_mut()
                    .find(|block| is_cache_control_eligible_block(block))
            }) {
                block["cache_control"] = ephemeral_cache_control();
                break;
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
            if let Some(block) = outbound[idx]["content"].as_array_mut().and_then(|blocks| {
                blocks
                    .iter_mut()
                    .rev()
                    .find(|block| is_cache_control_eligible_block(block))
            }) {
                block["cache_control"] = ephemeral_cache_control();
            }
        }
    }

    outbound
}

/// Builds the Anthropic Messages request body.
///
/// Caching policy: each non-empty system message is emitted as its own text
/// block and one breakpoint anchors the static system prefix at the first
/// block where cumulative tokens reach Anthropic's minimum cache threshold
/// (~1024 tokens), leaving trailing synthesis/delegation system blocks
/// uncached so the leading static prefix stays byte-identical across turns.
/// A rolling 2-message window anchors the conversation tail. Consecutive
/// messages with the same wire role are coalesced so Anthropic never rejects
/// the request with a role-alternation 400.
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
    let allow_cache_control = unsupported & FEAT_CACHE_CONTROL == 0;
    let mut system_blocks: Vec<Value> = Vec::new();
    let mut cumulative_system_tokens = 0usize;
    let mut placed_system_breakpoint = false;
    for message in messages
        .iter()
        .filter(|message| message.role == "system" && !message.content.trim().is_empty())
    {
        cumulative_system_tokens =
            cumulative_system_tokens.saturating_add(estimate_tokens(&message.content));
        let mut block = json!({
            "type": "text",
            "text": message.content
        });
        if allow_cache_control
            && !placed_system_breakpoint
            && cumulative_system_tokens >= ANTHROPIC_SYSTEM_CACHE_MIN_TOKENS
        {
            block["cache_control"] = ephemeral_cache_control();
            placed_system_breakpoint = true;
        }
        system_blocks.push(block);
    }
    let mut conversation: Vec<Value> = Vec::new();
    for message in messages
        .iter()
        .filter(|message| message.role != "system" && !message.content.trim().is_empty())
    {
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
    if !system_blocks.is_empty() {
        body["system"] = Value::Array(system_blocks);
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
    let api_key = fetch_api_key_cancellable(store, &provider.id, context.cancellation).await?;
    let observe = |event_name: &str, value: &Value| {
        if let (Some(observer), Some(delta)) =
            (context.on_delta, anthropic_event_delta(event_name, value))
        {
            observer(delta)?;
        }
        Ok(())
    };
    let cred_fp = credential_fingerprint(Some(api_key.as_str()));
    let mut unsupported = cached_unsupported_features(provider, model, &cred_fp);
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
                if !rejected.is_empty() {
                    let mask = rejected.all();
                    log::warn!(
                        "anthropic provider {} model {} rejected optional field(s) (mask {mask:#x}, persistent {:#x}, transient {:#x}) with HTTP 400; downgrading and retrying: {error}",
                        provider.id,
                        model,
                        rejected.persistent,
                        rejected.transient
                    );
                    unsupported |= mask;
                    if rejected.persistent != 0 {
                        record_unsupported_features(provider, model, &cred_fp, rejected.persistent);
                    }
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
        ProviderPayload::Events { events, .. } => parse_anthropic_events(events)?,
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
    let api_key = fetch_api_key_cancellable(store, &provider.id, context.cancellation).await?;
    let observe = |_: &str, value: &Value| {
        if let Some(observer) = context.on_delta {
            let delta = google_text(value);
            if !delta.is_empty() {
                observer(&delta)?;
            }
        }
        Ok(())
    };
    let cred_fp = credential_fingerprint(Some(api_key.as_str()));
    let mut unsupported = cached_unsupported_features(provider, model, &cred_fp);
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
                record_unsupported_features(provider, model, &cred_fp, FEAT_THINKING);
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
        ProviderPayload::Events { events, .. } => parse_google_events(events)?,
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
                "none" => return Some(json!({ "thinkingBudget": 0 })),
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

pub(in crate::agents) fn prompt_cache_key(
    provider_id: &str,
    model: &str,
    conversation_id: &str,
) -> String {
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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct RejectedFeatures {
    /// Genuine capability downgrades that should be persisted in the shared
    /// downgrade cache for the TTL window.
    pub(super) persistent: u32,
    /// Single-turn request-shape downgrades (such as empty-block or block-count
    /// limit errors on `cache_control`) that should retry once without the
    /// feature for this turn without poisoning the shared cache.
    pub(super) transient: u32,
}

impl RejectedFeatures {
    pub(super) fn all(self) -> u32 {
        self.persistent | self.transient
    }

    pub(super) fn is_empty(self) -> bool {
        self.all() == 0
    }
}

/// Returns `true` when an HTTP 400 error mentioning `cache_control` reflects a
/// per-request shape or placement error (empty text block, block-count/breakpoint
/// limit, or disallowed block placement such as on thinking blocks) rather than
/// a gateway that does not support `cache_control` at all.
fn is_transient_cache_control_error(lower: &str) -> bool {
    let is_empty_block = lower.contains("empty text")
        || lower.contains("empty content")
        || lower.contains("empty block")
        || lower.contains("non-empty")
        || lower.contains("blank text");
    let is_block_limit = lower.contains("maximum of")
        || lower.contains("at most")
        || lower.contains("too many")
        || lower.contains("block limit")
        || lower.contains("blocks with cache_control")
        || lower.contains("cache_control blocks")
        || lower.contains("breakpoint")
        || (lower.contains("exceed") && lower.contains("block"))
        || (lower.contains("limit") && lower.contains("block"));
    let is_block_placement = lower.contains("cannot be set on")
        || lower.contains("cannot be set for")
        || lower.contains("cannot be applied to")
        || lower.contains("not allowed on")
        || lower.contains("not supported on")
        || lower.contains("cannot have cache_control")
        || lower.contains("only allowed on")
        || lower.contains("only valid on")
        || lower.contains("must be placed on")
        || lower.contains("invalid block")
        || lower.contains("thinking block")
        || lower.contains("redacted_thinking");
    is_empty_block || is_block_limit || is_block_placement
}

/// Returns `true` when an HTTP 400 message describes a per-request parameter
/// value constraint or block-shape validation error rather than a gateway that
/// permanently lacks support for the feature.
fn is_request_constraint_error(lower: &str) -> bool {
    lower.contains("budget_tokens")
        || lower.contains("max_tokens")
        || lower.contains("must be greater than")
        || lower.contains("must be less than")
        || lower.contains("must be at least")
        || lower.contains("must be at most")
        || lower.contains("must be between")
        || lower.contains("should be greater than")
        || lower.contains("should be less than")
        || lower.contains("cannot be greater than")
        || lower.contains("cannot be less than")
        || lower.contains("cannot exceed")
        || lower.contains("cannot be set on")
        || lower.contains("cannot be set for")
        || lower.contains("cannot be applied to")
        || lower.contains("not allowed on")
        || lower.contains("not supported on")
        || lower.contains("out of range")
        || lower.contains("when thinking is enabled")
        || lower.contains("while thinking is enabled")
        || lower.contains("invalid block")
        || lower.contains("thinking block")
        || lower.contains("redacted_thinking")
        || lower.contains("must start with")
        || lower.contains("unsupported value")
        || lower.contains("invalid value")
        || lower.contains("supported values")
        || lower.contains("valid values")
        || lower.contains("allowed values")
        || lower.contains("expected one of")
        || (!lower.contains("role must be one of")
            && !mentions_identifier(lower, "role")
            && lower.contains("must be one of"))
}

/// Returns `true` when an HTTP 400 message explicitly signals an unsupported or
/// unrecognized request field/parameter rather than a bare substring mention.
fn has_unsupported_feature_signal(lower: &str) -> bool {
    lower.contains("unknown field")
        || lower.contains("unknown parameter")
        || lower.contains("unknown property")
        || lower.contains("unknown key")
        || lower.contains("unknown argument")
        || lower.contains("unknown option")
        || lower.contains("unrecognized field")
        || lower.contains("unrecognized parameter")
        || lower.contains("unrecognized request argument")
        || lower.contains("unrecognized key")
        || lower.contains("unrecognized property")
        || lower.contains("unexpected field")
        || lower.contains("unexpected parameter")
        || lower.contains("unexpected keyword argument")
        || lower.contains("unexpected property")
        || lower.contains("unexpected key")
        || lower.contains("unsupported parameter")
        || lower.contains("unsupported field")
        || lower.contains("unsupported property")
        || lower.contains("unsupported option")
        || lower.contains("unsupported feature")
        || lower.contains("unsupported role")
        || lower.contains("is not supported")
        || lower.contains("not supported")
        || lower.contains("does not support")
        || lower.contains("doesn't support")
        || lower.contains("extra inputs are not permitted")
        || lower.contains("extra fields not permitted")
        || lower.contains("additional properties are not allowed")
        || lower.contains("additionalproperties")
        || lower.contains("no such field")
        || lower.contains("not a valid parameter")
}

/// Returns `true` when an HTTP 400 message signals that a message role (such as
/// `"developer"`) is not accepted by the gateway.
fn has_unsupported_role_signal(lower: &str) -> bool {
    has_unsupported_feature_signal(lower)
        || lower.contains("invalid role")
        || lower.contains("unknown role")
        || lower.contains("not a valid role")
        || lower.contains("role must be one of")
        || lower.contains("is not one of")
}

/// Returns `true` when `ident` appears in `lower` as a standalone identifier
/// (not immediately preceded or followed by an ASCII alphanumeric or `_`),
/// preventing `reasoning_effort`/`reasoning_content` from matching `reasoning`
/// or `enable_thinking`/`thinking_budget` from matching `thinking`.
fn mentions_identifier(lower: &str, ident: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut start = 0;
    while let Some(rel) = lower[start..].find(ident) {
        let idx = start + rel;
        let end = idx + ident.len();
        let prev_is_ident = idx > 0 && {
            let b = bytes[idx - 1];
            b.is_ascii_alphanumeric() || b == b'_'
        };
        let next_is_ident = end < bytes.len() && {
            let b = bytes[end];
            b.is_ascii_alphanumeric() || b == b'_'
        };
        if !prev_is_ident && !next_is_ident {
            return true;
        }
        start = idx + 1;
    }
    false
}

pub(super) fn detect_rejected_openai_features(
    error: &AppError,
    body: &Value,
    already_disabled: u32,
) -> RejectedFeatures {
    if !is_http_400(error) {
        return RejectedFeatures::default();
    }
    let lower = error.message.to_ascii_lowercase();
    let mut persistent = 0u32;
    let mut transient = 0u32;
    let is_constraint = is_request_constraint_error(&lower);
    let can_persist = !is_constraint && has_unsupported_feature_signal(&lower);

    if can_persist
        && body.get("stream_options").is_some()
        && mentions_identifier(&lower, "stream_options")
    {
        persistent |= FEAT_STREAM_OPTIONS;
    }
    if can_persist
        && body.get("reasoning_effort").is_some()
        && mentions_identifier(&lower, "reasoning_effort")
    {
        persistent |= FEAT_REASONING_EFFORT;
    }
    if can_persist
        && (body.get("enable_thinking").is_some() || body.get("thinking_budget").is_some())
        && (mentions_identifier(&lower, "enable_thinking")
            || mentions_identifier(&lower, "thinking_budget"))
    {
        persistent |= FEAT_ENABLE_THINKING;
    }
    if can_persist && body.get("thinking").is_some() && mentions_identifier(&lower, "thinking") {
        persistent |= FEAT_THINKING;
    }
    if can_persist && body.get("reasoning").is_some() && mentions_identifier(&lower, "reasoning") {
        persistent |= FEAT_REASONING_OBJECT;
    }
    if can_persist
        && body.get("prompt_cache_key").is_some()
        && mentions_identifier(&lower, "prompt_cache_key")
    {
        persistent |= FEAT_PROMPT_CACHE_KEY;
    }
    let has_cache_control = body["messages"].as_array().is_some_and(|msgs| {
        msgs.iter().any(|m| {
            m["content"]
                .as_array()
                .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()))
        })
    });
    if has_cache_control && mentions_identifier(&lower, "cache_control") {
        if is_transient_cache_control_error(&lower) {
            transient |= FEAT_CACHE_CONTROL;
        } else if can_persist {
            persistent |= FEAT_CACHE_CONTROL;
        }
    }
    let has_developer = body["messages"]
        .as_array()
        .is_some_and(|msgs| msgs.iter().any(|m| m["role"] == "developer"));
    if !is_constraint
        && has_developer
        && mentions_identifier(&lower, "developer")
        && has_unsupported_role_signal(&lower)
    {
        persistent |= FEAT_DEVELOPER_ROLE;
    }
    let has_reasoning_content = body["messages"]
        .as_array()
        .is_some_and(|msgs| msgs.iter().any(|m| m.get("reasoning_content").is_some()));
    if can_persist && has_reasoning_content && mentions_identifier(&lower, "reasoning_content") {
        persistent |= FEAT_REASONING_CONTENT;
    }

    RejectedFeatures {
        persistent: persistent & !already_disabled,
        transient: transient & !already_disabled,
    }
}

pub(super) fn detect_rejected_anthropic_features(
    error: &AppError,
    body: &Value,
    already_disabled: u32,
) -> RejectedFeatures {
    if !is_http_400(error) {
        return RejectedFeatures::default();
    }
    let lower = error.message.to_ascii_lowercase();
    let mut persistent = 0u32;
    let mut transient = 0u32;
    let is_constraint = is_request_constraint_error(&lower);
    let can_persist = !is_constraint && has_unsupported_feature_signal(&lower);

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
    if has_cache_control && mentions_identifier(&lower, "cache_control") {
        if is_transient_cache_control_error(&lower) {
            transient |= FEAT_CACHE_CONTROL;
        } else if can_persist {
            persistent |= FEAT_CACHE_CONTROL;
        }
    }
    if can_persist
        && body.get("output_config").is_some()
        && (mentions_identifier(&lower, "output_config") || mentions_identifier(&lower, "effort"))
    {
        persistent |= FEAT_OUTPUT_CONFIG;
    }
    if can_persist && body.get("thinking").is_some() && mentions_identifier(&lower, "thinking") {
        persistent |= FEAT_THINKING;
    }
    RejectedFeatures {
        persistent: persistent & !already_disabled,
        transient: transient & !already_disabled,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn openrouter_provider() -> ResolvedProvider {
        ResolvedProvider {
            id: "openrouter".into(),
            api: "https://openrouter.ai/api/v1".into(),
            protocol: ProviderProtocol::OpenaiCompatible,
            is_local: false,
        }
    }

    fn system_cache_control_indices(body: &Value) -> Vec<usize> {
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .filter_map(|(idx, entry)| {
                let is_system = entry["role"] == "system";
                let has_cache = entry["content"]
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|b| b.get("cache_control").is_some()));
                (is_system && has_cache).then_some(idx)
            })
            .collect()
    }

    #[test]
    fn openrouter_system_breakpoint_stays_anchored_when_synthesis_or_continuation_added() {
        let openrouter = openrouter_provider();
        let doc_protocol = "Document protocol rule. ".repeat(90);
        let agent_prompt = "Role-specific analysis guidance. ".repeat(90);
        let synthesis_directive =
            "This is a synthesis pass. Return prose only and do not emit any tool block.";
        let continuation_directive =
            "Continue from the prior tool output without repeating completed sections.";

        let work_messages = vec![
            ProviderMessage::new("system", doc_protocol.clone()),
            ProviderMessage::new("system", agent_prompt.clone()),
            ProviderMessage::new("user", "draft section 1"),
            ProviderMessage::new("assistant", "drafted"),
            ProviderMessage::new("user", "refine section 1"),
        ];
        let synthesis_messages = vec![
            ProviderMessage::new("system", doc_protocol.clone()),
            ProviderMessage::new("system", agent_prompt.clone()),
            ProviderMessage::new("system", synthesis_directive),
            ProviderMessage::new("user", "synthesize contributions"),
        ];
        let continuation_messages = vec![
            ProviderMessage::new("system", doc_protocol),
            ProviderMessage::new("system", agent_prompt),
            ProviderMessage::new("system", continuation_directive),
            ProviderMessage::new("user", "continue drafting"),
        ];

        let work_body = openai_request_body(
            &openrouter,
            "anthropic/claude-sonnet-4.6",
            &None,
            &work_messages,
            "conv-or-1",
            0,
        );
        let synthesis_body = openai_request_body(
            &openrouter,
            "anthropic/claude-sonnet-4.6",
            &None,
            &synthesis_messages,
            "conv-or-1",
            0,
        );
        let continuation_body = openai_request_body(
            &openrouter,
            "anthropic/claude-sonnet-4.6",
            &None,
            &continuation_messages,
            "conv-or-1",
            0,
        );

        assert_eq!(system_cache_control_indices(&work_body), vec![1]);
        assert_eq!(system_cache_control_indices(&synthesis_body), vec![1]);
        assert_eq!(system_cache_control_indices(&continuation_body), vec![1]);

        let work_out = work_body["messages"].as_array().unwrap();
        let synthesis_out = synthesis_body["messages"].as_array().unwrap();
        let continuation_out = continuation_body["messages"].as_array().unwrap();
        assert_eq!(work_out[0], synthesis_out[0]);
        assert_eq!(work_out[1], synthesis_out[1]);
        assert_eq!(work_out[0], continuation_out[0]);
        assert_eq!(work_out[1], continuation_out[1]);
        assert!(synthesis_out[2]["content"][0]
            .get("cache_control")
            .is_none());
        assert!(continuation_out[2]["content"][0]
            .get("cache_control")
            .is_none());

        // Rolling 2-turn conversation tail breakpoints remain intact.
        assert!(work_out[2]["content"][0].get("cache_control").is_none());
        assert_eq!(
            work_out[3]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(
            work_out[4]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn openrouter_system_breakpoint_places_marker_on_trailing_message_when_it_crosses_threshold() {
        let openrouter = openrouter_provider();
        let short_prefix = "Short static instruction. ".repeat(40);
        let trailing_crossing = "Extended system policy rule. ".repeat(140);

        let messages = vec![
            ProviderMessage::new("system", short_prefix),
            ProviderMessage::new("system", "   \n\t "),
            ProviderMessage::new("system", trailing_crossing),
            ProviderMessage::new("user", "hello"),
        ];

        let body = openai_request_body(
            &openrouter,
            "anthropic/claude-sonnet-4.6",
            &None,
            &messages,
            "conv-or-2",
            0,
        );
        assert_eq!(system_cache_control_indices(&body), vec![2]);
        let out = body["messages"].as_array().unwrap();
        assert!(out[0]["content"][0].get("cache_control").is_none());
        assert!(out[1]["content"][0].get("cache_control").is_none());
        assert_eq!(out[2]["content"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn openrouter_non_claude_requests_do_not_attach_cache_control() {
        let openrouter = openrouter_provider();
        let messages = vec![
            ProviderMessage::new("system", "Static system prompt. ".repeat(250)),
            ProviderMessage::new("user", "hello"),
        ];

        let body = openai_request_body(
            &openrouter,
            "openai/gpt-5",
            &None,
            &messages,
            "conv-or-3",
            0,
        );
        let out = body["messages"].as_array().unwrap();
        assert!(out[0]["content"].is_string());
        assert!(out[1]["content"].is_string());
    }

    #[test]
    fn enum_value_400_errors_do_not_persist_disable_features_while_preserving_field_and_role_downgrades(
    ) {
        let err_400 = |msg: &str| {
            AppError::new(
                codes::PROVIDER_HTTP_ERROR,
                format!("Provider returned HTTP 400 Bad Request: {msg}"),
            )
            .with_details(json!({ "status": 400 }))
        };

        let openai_body = json!({
            "model": "gpt-5",
            "reasoning_effort": "none",
            "messages": [
                { "role": "developer", "content": "rules" },
                { "role": "user", "content": "hello" }
            ]
        });
        let openai_xhigh_body = json!({
            "model": "gpt-5",
            "reasoning_effort": "xhigh",
            "messages": [
                { "role": "user", "content": "hello" }
            ]
        });
        let anthropic_effort_body = json!({
            "model": "claude-sonnet-4-6",
            "max_tokens": 4096,
            "output_config": { "effort": "max" },
            "messages": [{ "role": "user", "content": "hello" }]
        });
        let anthropic_adaptive_body = json!({
            "model": "claude-sonnet-4-6",
            "max_tokens": 4096,
            "thinking": { "type": "adaptive" },
            "messages": [{ "role": "user", "content": "hello" }]
        });

        // OpenAI reasoning_effort enum-value HTTP 400s must not poison the persistent cache.
        for msg in [
            "Unsupported value: 'none' is not supported for 'reasoning_effort'. Supported values are: 'low', 'medium', 'high'.",
            "Invalid value 'none' for reasoning_effort: model does not support this value.",
            "reasoning_effort: 'none' is not supported; valid values are ['low', 'medium', 'high']",
            "reasoning_effort: 'none' is not supported; allowed values are low, medium, high",
            "reasoning_effort: 'none' is not supported; expected one of ['low', 'medium', 'high']",
            "reasoning_effort: 'none' does not support this level; must be one of ['low', 'medium', 'high']",
        ] {
            let rejected = detect_rejected_openai_features(&err_400(msg), &openai_body, 0);
            assert_eq!(
                rejected.persistent, 0,
                "expected no persistent downgrade for OpenAI reasoning_effort='none' error: {msg}"
            );
            assert_eq!(rejected.transient, 0);
        }

        for msg in [
            "Unsupported value: 'xhigh' is not supported for 'reasoning_effort'. Supported values are: 'low', 'medium', 'high'.",
            "reasoning_effort: invalid value 'xhigh'; must be one of ['low', 'medium', 'high']",
        ] {
            let rejected = detect_rejected_openai_features(&err_400(msg), &openai_xhigh_body, 0);
            assert_eq!(
                rejected.persistent, 0,
                "expected no persistent downgrade for OpenAI reasoning_effort='xhigh' error: {msg}"
            );
            assert_eq!(rejected.transient, 0);
        }

        // Anthropic output_config.effort='max' and thinking.type='adaptive' enum-value 400s
        // must not persistently disable FEAT_OUTPUT_CONFIG or FEAT_THINKING.
        for msg in [
            "output_config.effort: unsupported value 'max' (model does not support max effort)",
            "output_config.effort: invalid value 'max'; supported values are low, medium, high",
            "effort: 'max' is not supported; must be one of ['low', 'medium', 'high']",
        ] {
            let rejected =
                detect_rejected_anthropic_features(&err_400(msg), &anthropic_effort_body, 0);
            assert_eq!(
                rejected.persistent, 0,
                "expected no persistent downgrade for Anthropic output_config.effort='max' error: {msg}"
            );
            assert_eq!(rejected.transient, 0);
        }

        for msg in [
            "thinking.type: unsupported value 'adaptive' (does not support adaptive thinking)",
            "thinking.type: invalid value 'adaptive'; allowed values are ['enabled', 'disabled']",
            "thinking.type: 'adaptive' is not supported; expected one of ['enabled', 'disabled']",
            "thinking.type: 'adaptive' is not supported; must be one of ['enabled', 'disabled']",
        ] {
            let rejected =
                detect_rejected_anthropic_features(&err_400(msg), &anthropic_adaptive_body, 0);
            assert_eq!(
                rejected.persistent, 0,
                "expected no persistent downgrade for Anthropic thinking.type='adaptive' error: {msg}"
            );
            assert_eq!(rejected.transient, 0);
        }

        // Genuine unsupported-field errors must still produce persistent feature downgrades.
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
            detect_rejected_anthropic_features(
                &err_400("thinking: Extra inputs are not permitted"),
                &anthropic_adaptive_body,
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
                &anthropic_effort_body,
                0
            ),
            RejectedFeatures {
                persistent: FEAT_OUTPUT_CONFIG,
                transient: 0,
            }
        );

        // Developer role rejection using `role must be one of` must still downgrade to system role.
        assert_eq!(
            detect_rejected_openai_features(
                &err_400("messages[0].role: developer role must be one of ['system', 'user', 'assistant']"),
                &openai_body,
                0
            ),
            RejectedFeatures {
                persistent: FEAT_DEVELOPER_ROLE,
                transient: 0,
            }
        );
    }
}

#[cfg(test)]
mod cancellation_tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    };

    fn unused_tcp_listener() -> (std::net::TcpListener, String) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        (listener, format!("http://{addr}/v1"))
    }

    fn assert_no_downstream_connection(listener: &std::net::TcpListener) {
        match listener.accept() {
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {}
            Ok(_) => panic!("expected no downstream network request after cancellation"),
            Err(err) => panic!("unexpected listener error: {err}"),
        }
    }

    fn cloud_provider(id: &str, api: String, protocol: ProviderProtocol) -> ResolvedProvider {
        ResolvedProvider {
            id: id.to_owned(),
            api,
            protocol,
            is_local: false,
        }
    }

    async fn run_provider_completion(
        store: &ProviderStore,
        provider: &ResolvedProvider,
        cancellation: &CancellationToken,
    ) -> AppResult<ProviderCompletion> {
        let messages = [ProviderMessage::new("user", "hello")];
        let context = CompletionContext {
            conversation_id: "cancel-test-conv",
            cancellation,
            on_delta: None,
        };
        match provider.protocol {
            ProviderProtocol::Openai | ProviderProtocol::OpenaiCompatible => {
                complete_openai(store, provider, "test-model", &None, &messages, &context).await
            }
            ProviderProtocol::Anthropic => {
                complete_anthropic(store, provider, "test-model", &None, &messages, &context).await
            }
            ProviderProtocol::Google => {
                complete_google(store, provider, "test-model", &None, &messages, &context).await
            }
            _ => unreachable!(),
        }
    }

    async fn assert_pre_cancelled_entrypoint(id: &str, protocol: ProviderProtocol) {
        let temp = tempfile::tempdir().unwrap();
        let keyring_calls = Arc::new(AtomicUsize::new(0));
        let keyring_calls_hook = Arc::clone(&keyring_calls);
        let store =
            ProviderStore::new_for_test_with_get_hook(temp.path().to_path_buf(), move |_| {
                keyring_calls_hook.fetch_add(1, Ordering::SeqCst);
            })
            .unwrap();
        let (listener, base_url) = unused_tcp_listener();
        let provider = cloud_provider(id, base_url, protocol);
        let cancellation = CancellationToken::new();
        cancellation.cancel();

        let started = Instant::now();
        let error = run_provider_completion(&store, &provider, &cancellation)
            .await
            .expect_err("pre-cancelled completion should return cancelled error");
        let elapsed = started.elapsed();

        assert_eq!(error.code, codes::CANCELLED);
        assert!(
            elapsed < Duration::from_millis(10),
            "expected cancellation within 10ms for {id}, took {elapsed:?}"
        );
        assert_eq!(
            keyring_calls.load(Ordering::SeqCst),
            0,
            "pre-cancelled {id} must not invoke blocking keyring lookup"
        );
        assert_no_downstream_connection(&listener);
    }

    async fn assert_mid_blocking_cancel_entrypoint(id: &str, protocol: ProviderProtocol) {
        let temp = tempfile::tempdir().unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));

        let store = Arc::new(
            ProviderStore::new_for_test_with_get_hook(temp.path().to_path_buf(), move |_| {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = release_rx.lock().unwrap().recv();
            })
            .unwrap(),
        );
        let (listener, base_url) = unused_tcp_listener();
        let provider = cloud_provider(id, base_url, protocol);
        let cancellation = CancellationToken::new();

        let task_store = Arc::clone(&store);
        let task_provider = provider.clone();
        let task_cancel = cancellation.clone();
        let handle = tokio::spawn(async move {
            run_provider_completion(&task_store, &task_provider, &task_cancel).await
        });

        // Wait until the blocking keyring lookup is actively stalled inside spawn_blocking.
        tokio::time::timeout(Duration::from_secs(2), entered_rx)
            .await
            .expect("timed out waiting for keyring lookup to enter blocking hook")
            .expect("entered channel dropped unexpectedly");

        let cancel_started = Instant::now();
        cancellation.cancel();
        let error = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("completion hung after cancellation")
            .expect("completion task panicked")
            .expect_err("cancelled completion should return cancelled error");
        let elapsed = cancel_started.elapsed();

        assert_eq!(error.code, codes::CANCELLED);
        assert!(
            elapsed < Duration::from_millis(10),
            "expected mid-blocking cancellation within 10ms for {id}, took {elapsed:?}"
        );
        assert_no_downstream_connection(&listener);

        // Unblock the background spawn_blocking thread so test cleanup exits cleanly.
        let _ = release_tx.send(());
    }

    #[tokio::test]
    async fn complete_openai_pre_cancelled_returns_immediately_without_network() {
        assert_pre_cancelled_entrypoint("openai", ProviderProtocol::Openai).await;
    }

    #[tokio::test]
    async fn complete_anthropic_pre_cancelled_returns_immediately_without_network() {
        assert_pre_cancelled_entrypoint("anthropic", ProviderProtocol::Anthropic).await;
    }

    #[tokio::test]
    async fn complete_google_pre_cancelled_returns_immediately_without_network() {
        assert_pre_cancelled_entrypoint("google", ProviderProtocol::Google).await;
    }

    #[tokio::test]
    async fn complete_openai_cancels_while_api_key_lookup_is_blocked() {
        assert_mid_blocking_cancel_entrypoint("openai", ProviderProtocol::Openai).await;
    }

    #[tokio::test]
    async fn complete_anthropic_cancels_while_api_key_lookup_is_blocked() {
        assert_mid_blocking_cancel_entrypoint("anthropic", ProviderProtocol::Anthropic).await;
    }

    #[tokio::test]
    async fn complete_google_cancels_while_api_key_lookup_is_blocked() {
        assert_mid_blocking_cancel_entrypoint("google", ProviderProtocol::Google).await;
    }

    #[tokio::test]
    async fn fetch_api_key_cancellable_returns_configured_key_when_uncancelled() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new_for_test(temp.path().to_path_buf()).unwrap();
        store.set_api_key("openai", "sk-test-12345").await.unwrap();

        let key = fetch_api_key_cancellable(&store, "openai", &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(key, "sk-test-12345");
    }
}
