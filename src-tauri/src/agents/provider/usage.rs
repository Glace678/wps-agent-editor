use super::*;

pub(super) fn openai_usage(value: Option<&Value>) -> AgentCacheUsage {
    let value = value.unwrap_or(&Value::Null);
    let prompt_tokens = uint(value.get("prompt_tokens")).unwrap_or(0);
    let cache_read_tokens = uint(value.pointer("/prompt_tokens_details/cached_tokens"))
        .or_else(|| uint(value.get("prompt_cache_hit_tokens")))
        .unwrap_or(0);
    let explicit_miss = uint(value.get("prompt_cache_miss_tokens"));
    let measured = value
        .pointer("/prompt_tokens_details/cached_tokens")
        .is_some()
        || value.get("prompt_cache_hit_tokens").is_some()
        || explicit_miss.is_some();
    let mut usage = AgentCacheUsage {
        measured,
        requests: 1,
        prompt_tokens,
        cache_read_tokens,
        cache_miss_tokens: if measured {
            explicit_miss.unwrap_or(prompt_tokens.saturating_sub(cache_read_tokens))
        } else {
            0
        },
        cache_write_tokens: 0,
        completion_tokens: uint(value.get("completion_tokens")).unwrap_or(0),
        // wps_06 F2: o-series reasoning detail (already included in completion).
        reasoning_tokens: value
            .pointer("/completion_tokens_details/reasoning_tokens")
            .and_then(|detail| uint(Some(detail)))
            .unwrap_or(0),
        total_tokens: uint(value.get("total_tokens")).unwrap_or(0),
        hit_rate: 0.0,
    };
    if usage.total_tokens == 0 {
        usage.total_tokens = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    }
    usage.refresh_hit_rate();
    usage
}

/// Merges a usage object carried on an OpenAI streaming chunk into the running
/// totals instead of replacing it (wps_06 F3). Some compatible gateways emit
/// usage on more than one chunk — an earlier chunk carrying cache detail and a
/// later one omitting it — so fields are updated only when the incoming chunk
/// actually reports a (non-zero) value, and `measured` is set-only/never
/// cleared. All chunks of one stream belong to one request, so `requests` is
/// not incremented here.
pub(super) fn merge_openai_stream_usage(usage: &mut AgentCacheUsage, reported: &Value) {
    let incoming = openai_usage(Some(reported));
    usage.measured |= incoming.measured;
    if incoming.prompt_tokens > 0 {
        usage.prompt_tokens = incoming.prompt_tokens;
    }
    if incoming.cache_read_tokens > 0 {
        usage.cache_read_tokens = incoming.cache_read_tokens;
    }
    if incoming.cache_miss_tokens > 0 {
        usage.cache_miss_tokens = incoming.cache_miss_tokens;
    }
    if incoming.completion_tokens > 0 {
        usage.completion_tokens = incoming.completion_tokens;
    }
    if incoming.reasoning_tokens > 0 {
        usage.reasoning_tokens = incoming.reasoning_tokens;
    }
    if incoming.total_tokens > 0 {
        usage.total_tokens = incoming.total_tokens;
    }
    if usage.measured {
        // Derive the miss side from prompt/read when the chunk did not state it.
        usage.cache_miss_tokens = usage
            .cache_miss_tokens
            .max(usage.prompt_tokens.saturating_sub(usage.cache_read_tokens));
    }
    if usage.total_tokens == 0 {
        usage.total_tokens = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    }
    usage.refresh_hit_rate();
}

pub(super) fn anthropic_usage(value: Option<&Value>) -> AgentCacheUsage {
    let value = value.unwrap_or(&Value::Null);
    let input = uint(value.get("input_tokens")).unwrap_or(0);
    let cache_read = uint(value.get("cache_read_input_tokens")).unwrap_or(0);
    let cache_write = uint(value.get("cache_creation_input_tokens")).unwrap_or(0);
    let output = uint(value.get("output_tokens")).unwrap_or(0);
    let measured = value.get("cache_read_input_tokens").is_some()
        || value.get("cache_creation_input_tokens").is_some();
    let prompt = input.saturating_add(cache_read).saturating_add(cache_write);
    let mut usage = AgentCacheUsage {
        measured,
        requests: 1,
        prompt_tokens: prompt,
        cache_read_tokens: cache_read,
        cache_miss_tokens: if measured { input } else { 0 },
        cache_write_tokens: cache_write,
        completion_tokens: output,
        // Anthropic folds thinking tokens into output_tokens with no separate
        // field in this usage shape.
        reasoning_tokens: 0,
        total_tokens: prompt.saturating_add(output),
        hit_rate: 0.0,
    };
    usage.refresh_hit_rate();
    usage
}

pub(super) fn google_usage(value: Option<&Value>) -> AgentCacheUsage {
    let value = value.unwrap_or(&Value::Null);
    let prompt = uint(value.get("promptTokenCount")).unwrap_or(0);
    let cached = uint(value.get("cachedContentTokenCount")).unwrap_or(0);
    let completion = uint(value.get("candidatesTokenCount")).unwrap_or(0);
    // wps_06 F2: thinking tokens are billed but NOT included in
    // candidatesTokenCount; surface them as the reasoning sub-count.
    let reasoning = uint(value.get("thoughtsTokenCount")).unwrap_or(0);
    let measured = value.get("cachedContentTokenCount").is_some();
    let mut usage = AgentCacheUsage {
        measured,
        requests: 1,
        prompt_tokens: prompt,
        cache_read_tokens: cached,
        cache_miss_tokens: if measured {
            prompt.saturating_sub(cached)
        } else {
            0
        },
        cache_write_tokens: 0,
        completion_tokens: completion,
        reasoning_tokens: reasoning,
        total_tokens: uint(value.get("totalTokenCount"))
            .unwrap_or_else(|| prompt.saturating_add(completion).saturating_add(reasoning)),
        hit_rate: 0.0,
    };
    usage.refresh_hit_rate();
    usage
}
