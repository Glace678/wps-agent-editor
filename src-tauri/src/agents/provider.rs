mod requests;
pub(crate) use requests::invalidate_unsupported_features_for_provider;
#[cfg(test)]
pub(super) use requests::prompt_cache_key;
use requests::*;
mod transport;
use transport::*;
mod responses;
use responses::*;
mod usage;
use usage::*;

use crate::{
    error::{codes, AppError, AppResult},
    providers::{
        catalog::{catalog_provider, has_unresolved_url_template},
        sse_limits::{SseEvent, SseFrames, RESPONSE_HEADERS_TIMEOUT, SSE_IDLE_TIMEOUT},
        store::{validate_base_url, ProviderProtocol, ProviderStore},
    },
};
use futures_util::StreamExt;
use reqwest::{
    header::{CONTENT_LENGTH, CONTENT_TYPE},
    RequestBuilder, Response,
};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::{models::AgentCacheUsage, store::AgentConfig};

pub(crate) const MAX_PROVIDER_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_RESPONSE_TEXT_BYTES: usize = 1024 * 1024;
const MAX_SSE_EVENTS: usize = 16_384;

/// Anthropic rejects a request with more than four explicit `cache_control`
/// breakpoints across `system`, `messages`, and `tools`.
#[cfg(test)]
const ANTHROPIC_CACHE_BREAKPOINT_CAP: usize = 4;
/// Minimum estimated token size before placing a dedicated breakpoint on the
/// `system` block (Anthropic skips sub-1024-token breakpoints silently).
const ANTHROPIC_SYSTEM_CACHE_MIN_TOKENS: usize = 1024;
/// Rolling tail breakpoints over the conversation history: marking the last 2
/// messages anchors both the prior settled turn and the new turn without
/// paying redundant write overhead on older intermediate assistant turns.
const ANTHROPIC_CONVERSATION_BREAKPOINTS: usize = 2;

fn ephemeral_cache_control() -> Value {
    json!({ "type": "ephemeral" })
}

/// Fast heuristic token estimate (UTF-8 ASCII ~4 chars/token, CJK/non-ASCII ~1
/// char/token) used only to decide whether a static system block is large
/// enough to merit its own Anthropic/OpenRouter prompt-cache breakpoint.
pub(super) fn estimate_tokens(text: &str) -> usize {
    let mut ascii_bytes = 0usize;
    let mut non_ascii_chars = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii_bytes += 1;
        } else {
            non_ascii_chars += 1;
        }
    }
    ascii_bytes.div_ceil(4).saturating_add(non_ascii_chars)
}

/// Returns `true` if a content block can legally carry Anthropic's
/// `cache_control` breakpoint. Anthropic rejects `cache_control` on empty or
/// whitespace-only text blocks with HTTP 400.
pub(super) fn is_cache_control_eligible_block(block: &Value) -> bool {
    let Some(obj) = block.as_object() else {
        return false;
    };
    if obj.get("type").and_then(Value::as_str) == Some("text") || obj.contains_key("text") {
        return obj
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|text| !text.trim().is_empty());
    }
    true
}

/// Marks the trailing `count` Anthropic conversation entries with a cache
/// breakpoint. A breakpoint caches the whole request prefix up to and including
/// that block, which is what makes the next request's identical prefix a read.
fn mark_anthropic_conversation_breakpoints(messages: &mut [Value], count: usize) {
    let start = messages.len().saturating_sub(count.min(messages.len()));
    for message in messages.iter_mut().skip(start) {
        let Some(blocks) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        // A breakpoint is honoured on the block the prefix ends at; pick the
        // last eligible non-empty block so empty/whitespace text blocks never
        // trigger an Anthropic HTTP 400.
        if let Some(block) = blocks
            .iter_mut()
            .rev()
            .find(|block| is_cache_control_eligible_block(block))
        {
            block["cache_control"] = ephemeral_cache_control();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_content: Option<String>,
}

impl ProviderMessage {
    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            reasoning_content: None,
        }
    }
}

#[derive(Debug)]
pub struct ProviderCompletion {
    pub text: String,
    pub reasoning_content: Option<String>,
    pub usage: AgentCacheUsage,
}

#[derive(Debug, Clone)]
struct ResolvedProvider {
    id: String,
    api: String,
    protocol: ProviderProtocol,
    is_local: bool,
}

enum ProviderPayload {
    Json(Value),
    Events {
        events: Vec<(String, Value)>,
        saw_done: bool,
    },
}

type DeltaObserver<'a> = dyn Fn(&str) -> AppResult<()> + Send + Sync + 'a;
type EventObserver<'a> = dyn Fn(&str, &Value) -> AppResult<()> + Send + Sync + 'a;

struct CompletionContext<'a> {
    conversation_id: &'a str,
    cancellation: &'a CancellationToken,
    on_delta: Option<&'a DeltaObserver<'a>>,
}

pub async fn complete(
    store: &ProviderStore,
    agent: &AgentConfig,
    messages: &[ProviderMessage],
    conversation_id: &str,
    cancellation: &CancellationToken,
) -> AppResult<ProviderCompletion> {
    complete_streaming(store, agent, messages, conversation_id, cancellation, None).await
}

/// Completes a provider request while reporting text deltas as each bounded
/// SSE frame arrives. The callback is deliberately synchronous: it only
/// forwards a small frame to Tauri's IPC channel and never blocks the network
/// stream on renderer work.
pub async fn complete_streaming(
    store: &ProviderStore,
    agent: &AgentConfig,
    messages: &[ProviderMessage],
    conversation_id: &str,
    cancellation: &CancellationToken,
    on_delta: Option<&DeltaObserver<'_>>,
) -> AppResult<ProviderCompletion> {
    if cancellation.is_cancelled() {
        return Err(cancelled_error());
    }
    let mut provider = resolve_provider(store, &agent.provider_id)?;
    let model = agent.model.trim();
    if model.is_empty() {
        return Err(AppError::new(
            codes::AGENT_MODEL_REQUIRED,
            format!("Agent {} does not have an explicit model", agent.id),
        ));
    }
    if matches!(
        provider.protocol,
        ProviderProtocol::Bedrock | ProviderProtocol::Unknown
    ) {
        return Err(AppError::new(
            codes::PROVIDER_PROTOCOL_UNSUPPORTED,
            format!(
                "Provider {} uses an unsupported protocol; no fallback request was sent",
                provider.id
            ),
        ));
    }
    if provider.api.trim().is_empty() || has_unresolved_url_template(&provider.api) {
        return Err(AppError::new(
            codes::INVALID_BASE_URL,
            format!(
                "Provider {} requires a configured base URL before sending requests",
                provider.id
            ),
        ));
    }
    provider.api = validate_base_url(&provider.api)?;
    let context = CompletionContext {
        conversation_id,
        cancellation,
        on_delta,
    };
    match provider.protocol {
        ProviderProtocol::Openai | ProviderProtocol::OpenaiCompatible => {
            complete_openai(
                store,
                &provider,
                model,
                &agent.reasoning,
                messages,
                &context,
            )
            .await
        }
        ProviderProtocol::Anthropic => {
            complete_anthropic(
                store,
                &provider,
                model,
                &agent.reasoning,
                messages,
                &context,
            )
            .await
        }
        ProviderProtocol::Google => {
            complete_google(
                store,
                &provider,
                model,
                &agent.reasoning,
                messages,
                &context,
            )
            .await
        }
        ProviderProtocol::Bedrock | ProviderProtocol::Unknown => unreachable!(),
    }
}

fn resolve_provider(store: &ProviderStore, provider_id: &str) -> AppResult<ResolvedProvider> {
    let provider_id = provider_id.trim();
    if provider_id.is_empty() {
        return Err(AppError::invalid("Agent provider id is required"));
    }
    let mut provider = if let Some(custom) = store.custom_get(provider_id) {
        ResolvedProvider {
            id: custom.id,
            api: custom.base_url,
            protocol: custom.protocol,
            is_local: false,
        }
    } else if let Some(catalog) = store
        .catalog()
        .cached_provider(provider_id)
        .or_else(|| catalog_provider(provider_id))
    {
        ResolvedProvider {
            id: catalog.id,
            api: catalog.api,
            protocol: catalog.protocol,
            is_local: catalog.is_local,
        }
    } else {
        return Err(AppError::new(
            codes::UNKNOWN_PROVIDER,
            format!("Unknown provider: {provider_id}"),
        ));
    };
    if let Some(overridden) = store.base_url(&provider.id) {
        provider.api = overridden;
    }
    Ok(provider)
}

/// Reads a JSON response body with a hard byte cap for the provider
/// discovery / custom-test / catalog paths that have no agent-run cancellation
/// token. It rejects an over-large declared `Content-Length` up front, then
/// accumulates the streamed body chunk by chunk and hard-rejects once the
/// cumulative bytes exceed the cap, before any deserialization happens.
pub(crate) async fn read_bounded_json(response: Response) -> AppResult<Value> {
    if response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > MAX_PROVIDER_BODY_BYTES)
    {
        return Err(AppError::new(
            codes::RESPONSE_TOO_LARGE,
            "Provider response exceeded the 2 MiB limit",
        ));
    }
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        if body.len().saturating_add(chunk.len()) > MAX_PROVIDER_BODY_BYTES {
            return Err(AppError::new(
                codes::RESPONSE_TOO_LARGE,
                "Provider response exceeded the 2 MiB limit",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|error| {
        AppError::new(
            codes::INVALID_PROVIDER_RESPONSE,
            format!("Provider returned invalid JSON: {error}"),
        )
    })
}

fn append_endpoint(base: &str, endpoint: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        endpoint.trim_start_matches('/')
    )
}

fn uint(value: Option<&Value>) -> Option<u64> {
    value.and_then(|value| {
        value.as_u64().or_else(|| {
            value
                .as_f64()
                .filter(|number| *number >= 0.0)
                .map(|n| n as u64)
        })
    })
}

fn validate_response_text(text: &str) -> AppResult<()> {
    if text.len() > MAX_RESPONSE_TEXT_BYTES {
        return Err(AppError::new(
            codes::RESPONSE_TOO_LARGE,
            "Assistant text exceeded the 1 MiB limit",
        ));
    }
    Ok(())
}

fn truncate_chars(value: &str, maximum: usize) -> String {
    value.chars().take(maximum).collect()
}

pub fn cancelled_error() -> AppError {
    AppError::new(codes::CANCELLED, "Agent run was cancelled")
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod egress_validation_tests {
    use super::*;

    fn agent_for_provider(provider_id: &str) -> AgentConfig {
        AgentConfig {
            id: "test-agent".to_owned(),
            name: "Test Agent".to_owned(),
            role: String::new(),
            system_prompt: String::new(),
            provider_id: provider_id.to_owned(),
            model: "test-model".to_owned(),
            reasoning: None,
            color: "#000000".to_owned(),
            enabled: true,
            description: None,
        }
    }

    #[tokio::test]
    async fn complete_streaming_rejects_blocked_persisted_url_before_dispatch_or_keyring() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();

        for blocked_url in [
            "https://169.254.169.254/v1",
            "https://100.100.100.200/v1",
            "https://[::ffff:169.254.169.254]/v1",
            "http://attacker.example/v1",
        ] {
            store.insert_unvalidated_base_url_for_test("openai", blocked_url);
            let error = complete_streaming(
                &store,
                &agent_for_provider("openai"),
                &[ProviderMessage::new("user", "hello")],
                "conv-1",
                &CancellationToken::new(),
                None,
            )
            .await
            .expect_err(&format!("expected {blocked_url} to be rejected"));
            assert_eq!(
                error.code,
                codes::INVALID_BASE_URL,
                "expected INVALID_BASE_URL before keyring/HTTP dispatch for {blocked_url}"
            );
        }
    }
}
