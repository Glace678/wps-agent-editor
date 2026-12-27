use super::*;

pub(super) fn openai_event_delta(value: &Value) -> AppResult<Option<String>> {
    let content = value
        .pointer("/choices/0/delta/content")
        .or_else(|| value.pointer("/choices/0/message/content"));
    let Some(content) = content else {
        return Ok(None);
    };
    let mut delta = String::new();
    append_content(&mut delta, content)?;
    Ok((!delta.is_empty()).then_some(delta))
}

pub(super) fn anthropic_event_delta<'a>(event_name: &str, value: &'a Value) -> Option<&'a str> {
    let event_type = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or(event_name);
    match event_type {
        "content_block_start"
            if value.pointer("/content_block/type").and_then(Value::as_str) == Some("text") =>
        {
            value
                .pointer("/content_block/text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
        }
        "content_block_delta"
            if value.pointer("/delta/type").and_then(Value::as_str) == Some("text_delta") =>
        {
            value
                .pointer("/delta/text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
        }
        _ => None,
    }
}

pub(super) fn parse_openai_events(
    events: Vec<(String, Value)>,
) -> AppResult<(String, Option<String>, AgentCacheUsage)> {
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut finish_reason: Option<String> = None;
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    for (_, value) in events {
        check_provider_error(&value)?;
        if let Some(content) = value.pointer("/choices/0/delta/content") {
            append_content(&mut text, content)?;
        } else if let Some(content) = value.pointer("/choices/0/message/content") {
            append_content(&mut text, content)?;
        }
        if let Some(delta_reasoning) = value
            .pointer("/choices/0/delta/reasoning_content")
            .or_else(|| value.pointer("/choices/0/delta/reasoning"))
            .or_else(|| value.pointer("/choices/0/message/reasoning_content"))
            .and_then(Value::as_str)
        {
            if reasoning.len().saturating_add(delta_reasoning.len()) <= MAX_RESPONSE_TEXT_BYTES {
                reasoning.push_str(delta_reasoning);
            }
        }
        if let Some(reason) = value
            .pointer("/choices/0/finish_reason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty())
        {
            finish_reason = Some(reason.to_owned());
        }
        if let Some(reported) = value.get("usage") {
            // wps_06 F3: merge field-by-field; a later partial usage chunk must
            // not erase cache numbers or the measured flag from an earlier one.
            merge_openai_stream_usage(&mut usage, reported);
        }
        validate_response_text(&text)?;
    }
    if text.is_empty() {
        let message = if finish_reason.as_deref() == Some("length") && !reasoning.is_empty() {
            "Model exhausted its output token limit while reasoning and produced no final answer; try lowering reasoning effort or budget"
        } else {
            "OpenAI-compatible SSE response did not contain assistant text"
        };
        return Err(AppError::new(
            crate::error::codes::INVALID_PROVIDER_RESPONSE,
            message,
        ));
    }
    Ok((text, (!reasoning.is_empty()).then_some(reasoning), usage))
}

pub(super) fn anthropic_has_thinking_blocks(value: &Value) -> bool {
    value["content"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|block| {
            matches!(
                block.get("type").and_then(Value::as_str),
                Some("thinking" | "redacted_thinking")
            )
        })
}

pub(super) fn anthropic_empty_response_error(
    stop_reason: Option<&str>,
    saw_thinking: bool,
    is_sse: bool,
) -> AppError {
    let prefix = if is_sse {
        "Anthropic SSE response"
    } else {
        "Anthropic response"
    };
    let message = match stop_reason {
        Some("max_tokens") if saw_thinking => {
            "Anthropic model exhausted its output token limit while thinking (stop_reason: max_tokens) and produced no final answer; try lowering reasoning effort or budget".to_owned()
        }
        Some("refusal") => {
            format!("{prefix} was refused by the model (stop_reason: refusal)")
        }
        Some(reason) => {
            format!("{prefix} did not contain assistant text (stop_reason: {reason})")
        }
        None if saw_thinking => {
            format!("{prefix} contained only thinking blocks and no assistant text; try lowering reasoning effort or budget")
        }
        None => format!("{prefix} did not contain assistant text"),
    };
    AppError::new(crate::error::codes::INVALID_PROVIDER_RESPONSE, message)
}

pub(super) fn google_has_thought_parts(value: &Value) -> bool {
    value["candidates"]
        .as_array()
        .and_then(|candidates| candidates.first())
        .and_then(|candidate| candidate["content"]["parts"].as_array())
        .into_iter()
        .flatten()
        .any(|part| part.get("thought").and_then(Value::as_bool) == Some(true))
}

pub(super) fn google_empty_response_error(
    finish_reason: Option<&str>,
    block_reason: Option<&str>,
    saw_thought: bool,
    is_sse: bool,
) -> AppError {
    let prefix = if is_sse {
        "Google SSE response"
    } else {
        "Google response"
    };
    let message = if let Some(reason) = block_reason {
        format!("{prefix} was blocked before generating text (blockReason: {reason})")
    } else if finish_reason == Some("MAX_TOKENS") && saw_thought {
        "Google model exhausted its output token limit while thinking (finishReason: MAX_TOKENS) and produced no final answer; try lowering reasoning effort or budget".to_owned()
    } else if let Some(reason) = finish_reason {
        if saw_thought && reason == "STOP" {
            format!("{prefix} contained only internal thought parts and no assistant text (finishReason: {reason}); try lowering reasoning effort or budget")
        } else {
            format!("{prefix} did not contain assistant text (finishReason: {reason})")
        }
    } else if saw_thought {
        format!("{prefix} contained only internal thought parts and no assistant text; try lowering reasoning effort or budget")
    } else {
        format!("{prefix} did not contain assistant text")
    };
    AppError::new(crate::error::codes::INVALID_PROVIDER_RESPONSE, message)
}

pub(super) fn parse_anthropic_events(
    events: Vec<(String, Value)>,
) -> AppResult<(String, AgentCacheUsage)> {
    let mut text = String::new();
    let mut uncached_input = 0u64;
    let mut stop_reason: Option<String> = None;
    let mut saw_thinking = false;
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    for (event_name, value) in events {
        check_provider_error(&value)?;
        let event_type = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(&event_name);
        match event_type {
            "content_block_start" => {
                match value.pointer("/content_block/type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(delta) =
                            value.pointer("/content_block/text").and_then(Value::as_str)
                        {
                            text.push_str(delta);
                        }
                    }
                    Some("thinking" | "redacted_thinking") => {
                        saw_thinking = true;
                    }
                    _ => {}
                }
            }
            "content_block_delta" => match value.pointer("/delta/type").and_then(Value::as_str) {
                Some("text_delta") => {
                    if let Some(delta) = value.pointer("/delta/text").and_then(Value::as_str) {
                        text.push_str(delta);
                    }
                }
                Some("thinking_delta") => {
                    saw_thinking = true;
                }
                _ => {}
            },
            "message_start" => {
                if let Some(reported) = value.pointer("/message/usage") {
                    merge_anthropic_stream_usage(&mut usage, &mut uncached_input, reported);
                }
            }
            "message_delta" => {
                if let Some(reason) = value
                    .pointer("/delta/stop_reason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty())
                {
                    stop_reason = Some(reason.to_owned());
                }
                if let Some(reported) = value.get("usage") {
                    merge_anthropic_stream_usage(&mut usage, &mut uncached_input, reported);
                }
            }
            _ => {}
        }
        validate_response_text(&text)?;
    }
    if text.is_empty() {
        return Err(anthropic_empty_response_error(
            stop_reason.as_deref(),
            saw_thinking,
            true,
        ));
    }
    usage.refresh_hit_rate();
    Ok((text, usage))
}

pub(super) fn parse_google_events(
    events: Vec<(String, Value)>,
) -> AppResult<(String, AgentCacheUsage)> {
    let mut text = String::new();
    let mut finish_reason: Option<String> = None;
    let mut block_reason: Option<String> = None;
    let mut saw_thought_parts = false;
    let mut usage = AgentCacheUsage {
        requests: 1,
        ..AgentCacheUsage::default()
    };
    for (_, value) in events {
        check_provider_error(&value)?;
        if google_has_thought_parts(&value) {
            saw_thought_parts = true;
        }
        text.push_str(&google_text(&value));
        if let Some(reason) = value
            .pointer("/candidates/0/finishReason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty())
        {
            finish_reason = Some(reason.to_owned());
        }
        if let Some(reason) = value
            .pointer("/promptFeedback/blockReason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty())
        {
            block_reason = Some(reason.to_owned());
        }
        if let Some(reported) = value.get("usageMetadata") {
            merge_google_stream_usage(&mut usage, reported);
        }
        validate_response_text(&text)?;
    }
    if text.is_empty() {
        let saw_thought = saw_thought_parts || usage.reasoning_tokens > 0;
        return Err(google_empty_response_error(
            finish_reason.as_deref(),
            block_reason.as_deref(),
            saw_thought,
            true,
        ));
    }
    Ok((text, usage))
}

fn merge_google_stream_usage(usage: &mut AgentCacheUsage, value: &Value) {
    if let Some(prompt) = uint(value.get("promptTokenCount")) {
        if prompt > 0 {
            usage.prompt_tokens = prompt;
        }
    }
    if let Some(cached) = uint(value.get("cachedContentTokenCount")) {
        usage.cache_read_tokens = cached;
    }
    if let Some(completion) = uint(value.get("candidatesTokenCount")) {
        usage.completion_tokens = completion;
    }
    if let Some(reasoning) = uint(value.get("thoughtsTokenCount")) {
        usage.reasoning_tokens = reasoning;
    }
    if usage.prompt_tokens > 0 {
        usage.measured = true;
        usage.cache_miss_tokens = usage.prompt_tokens.saturating_sub(usage.cache_read_tokens);
    }
    let computed_total = usage
        .prompt_tokens
        .saturating_add(usage.completion_tokens)
        .saturating_add(usage.reasoning_tokens);
    if let Some(total) = uint(value.get("totalTokenCount")) {
        usage.total_tokens = total;
    } else {
        usage.total_tokens = usage.total_tokens.max(computed_total);
    }
    usage.requests = 1;
    usage.refresh_hit_rate();
}

fn merge_anthropic_stream_usage(
    usage: &mut AgentCacheUsage,
    uncached_input: &mut u64,
    value: &Value,
) {
    if let Some(input) = uint(value.get("input_tokens")) {
        *uncached_input = input;
    }
    if let Some(cache_read) = uint(value.get("cache_read_input_tokens")) {
        usage.cache_read_tokens = cache_read;
        usage.measured = true;
    }
    if let Some(cache_write) = uint(value.get("cache_creation_input_tokens")) {
        usage.cache_write_tokens = cache_write;
        usage.measured = true;
    }
    if let Some(output) = uint(value.get("output_tokens")) {
        usage.completion_tokens = output;
    }
    usage.cache_miss_tokens = if usage.measured { *uncached_input } else { 0 };
    usage.prompt_tokens = (*uncached_input)
        .saturating_add(usage.cache_read_tokens)
        .saturating_add(usage.cache_write_tokens);
    usage.total_tokens = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    usage.requests = 1;
    usage.refresh_hit_rate();
}

fn append_content(output: &mut String, value: &Value) -> AppResult<()> {
    if let Some(text) = value.as_str() {
        output.push_str(text);
        return Ok(());
    }
    if let Some(parts) = value.as_array() {
        for part in parts {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                output.push_str(text);
            }
        }
        return Ok(());
    }
    if value.is_null() {
        return Ok(());
    }
    Err(AppError::new(
        crate::error::codes::INVALID_PROVIDER_RESPONSE,
        "Provider returned an unsupported assistant content shape",
    ))
}

pub(super) fn anthropic_text(value: &Value) -> String {
    value["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| {
            (block["type"] == "text")
                .then(|| block["text"].as_str())
                .flatten()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Extracts only user-visible answer text from Gemini candidates, filtering out
/// Gemini 2.5/3 internal reasoning summaries marked with `"thought": true` so
/// chain-of-thought never leaks into the reply or triggers accidental tool calls.
pub(super) fn google_text(value: &Value) -> String {
    value["candidates"]
        .as_array()
        .and_then(|candidates| candidates.first())
        .and_then(|candidate| candidate["content"]["parts"].as_array())
        .into_iter()
        .flatten()
        .filter(|part| part.get("thought").and_then(Value::as_bool) != Some(true))
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("")
}

pub(super) fn check_provider_error(value: &Value) -> AppResult<()> {
    if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| error.as_str())
            .unwrap_or("Provider reported an unspecified error");
        return Err(AppError::new(
            crate::error::codes::PROVIDER_ERROR,
            truncate_chars(message, 2048),
        ));
    }
    Ok(())
}

pub(super) fn provider_error_message(body: &[u8]) -> String {
    if let Ok(value) = serde_json::from_slice::<Value>(body) {
        for candidate in [
            value.pointer("/error/message"),
            value.pointer("/error/status"),
            value.get("message"),
        ] {
            if let Some(message) = candidate.and_then(Value::as_str) {
                return truncate_chars(message, 2048);
            }
        }
    }
    truncate_chars(&String::from_utf8_lossy(body), 2048)
}

pub(super) fn openai_text(value: &Value) -> Option<String> {
    let content = value.pointer("/choices/0/message/content")?;
    if let Some(text) = content.as_str() {
        return (!text.is_empty()).then(|| text.to_owned());
    }
    content.as_array().and_then(|parts| {
        let joined = parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        (!joined.is_empty()).then_some(joined)
    })
}

pub(super) fn openai_reasoning_text(value: &Value) -> Option<String> {
    value
        .pointer("/choices/0/message/reasoning_content")
        .or_else(|| value.pointer("/choices/0/message/reasoning"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(|text| truncate_chars(text, MAX_RESPONSE_TEXT_BYTES))
}
