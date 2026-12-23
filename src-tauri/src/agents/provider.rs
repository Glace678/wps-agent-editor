mod requests;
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
        sse_limits::{SseEvent, SseFrames, RESPONSE_HEADERS_TIMEOUT, SSE_IDLE_TIMEOUT},
        store::{ProviderProtocol, ProviderStore},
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
const ANTHROPIC_CACHE_BREAKPOINT_CAP: usize = 4;
/// The stable system prefix is cached on its own breakpoint. Everything the
/// caller still has budget for becomes a rolling window over the conversation
/// tail, so a follow-up turn (or the next tool round) reads the entire history
/// from cache instead of re-billing it as cache misses.
const ANTHROPIC_SYSTEM_BREAKPOINTS: usize = 1;
const ANTHROPIC_CONVERSATION_BREAKPOINTS: usize =
    ANTHROPIC_CACHE_BREAKPOINT_CAP.saturating_sub(ANTHROPIC_SYSTEM_BREAKPOINTS);

fn ephemeral_cache_control() -> Value {
    json!({ "type": "ephemeral" })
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
        // A breakpoint is honoured on the block the prefix ends at; marking the
        // last block of the message is enough for the prefix to be cached.
        if let Some(block) = blocks.last_mut().filter(|block| block.is_object()) {
            block["cache_control"] = ephemeral_cache_control();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug)]
pub struct ProviderCompletion {
    pub text: String,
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
    Events(Vec<(String, Value)>),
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
    let provider = resolve_provider(store, &agent.provider_id)?;
    let model = agent.model.trim();
    if model.is_empty() {
        return Err(AppError::new(
            codes::AGENT_MODEL_REQUIRED,
            format!("Agent {} does not have an explicit model", agent.id),
        ));
    }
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
        ProviderProtocol::Bedrock | ProviderProtocol::Unknown => Err(AppError::new(
            codes::PROVIDER_PROTOCOL_UNSUPPORTED,
            format!(
                "Provider {} uses an unsupported protocol; no fallback request was sent",
                provider.id
            ),
        )),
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
    } else {
        match provider_id {
            "ollama" => ResolvedProvider {
                id: provider_id.to_owned(),
                api: "http://127.0.0.1:11434/v1".to_owned(),
                protocol: ProviderProtocol::OpenaiCompatible,
                is_local: true,
            },
            "openai" => ResolvedProvider {
                id: provider_id.to_owned(),
                api: "https://api.openai.com/v1".to_owned(),
                protocol: ProviderProtocol::Openai,
                is_local: false,
            },
            "anthropic" => ResolvedProvider {
                id: provider_id.to_owned(),
                api: "https://api.anthropic.com".to_owned(),
                protocol: ProviderProtocol::Anthropic,
                is_local: false,
            },
            "google" => ResolvedProvider {
                id: provider_id.to_owned(),
                api: "https://generativelanguage.googleapis.com".to_owned(),
                protocol: ProviderProtocol::Google,
                is_local: false,
            },
            "deepseek" => ResolvedProvider {
                id: provider_id.to_owned(),
                api: "https://api.deepseek.com".to_owned(),
                protocol: ProviderProtocol::OpenaiCompatible,
                is_local: false,
            },
            _ => {
                return Err(AppError::new(
                    codes::UNKNOWN_PROVIDER,
                    format!("Unknown provider: {provider_id}"),
                ))
            }
        }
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
