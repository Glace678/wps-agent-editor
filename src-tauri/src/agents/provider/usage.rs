use super::*;

pub(super) fn openai_usage(value: Option<&Value>) -> AgentCacheUsage {
    let value = value.unwrap_or(&Value::Null);
    let prompt_tokens = uint(value.get("prompt_tokens"))
        .or_else(|| uint(value.get("input_tokens")))
        .unwrap_or(0);
    let cache_read = uint(value.pointer("/prompt_tokens_details/cached_tokens"))
        .or_else(|| uint(value.pointer("/input_tokens_details/cached_tokens")))
        .or_else(|| uint(value.get("prompt_cache_hit_tokens")))
        .or_else(|| uint(value.get("cache_read_input_tokens")));
    let cache_write = uint(value.pointer("/prompt_tokens_details/cache_write_tokens"))
        .or_else(|| uint(value.get("cache_creation_input_tokens")))
        .or_else(|| uint(value.get("prompt_cache_creation_tokens")));
    let explicit_miss = uint(value.get("prompt_cache_miss_tokens"));
    let measured = cache_read.is_some() || cache_write.is_some() || explicit_miss.is_some();
    let cache_read_tokens = cache_read.unwrap_or(0);
    let cache_write_tokens = cache_write.unwrap_or(0);
    let completion_tokens = uint(value.get("completion_tokens"))
        .or_else(|| uint(value.get("output_tokens")))
        .unwrap_or(0);
    let mut usage = AgentCacheUsage {
        measured,
        requests: 1,
        prompt_tokens,
        cache_read_tokens,
        cache_miss_tokens: if measured {
            explicit_miss.unwrap_or_else(|| {
                prompt_tokens
                    .saturating_sub(cache_read_tokens)
                    .saturating_sub(cache_write_tokens)
            })
        } else {
            0
        },
        cache_write_tokens,
        completion_tokens,
        // wps_06 F2: o-series reasoning detail (already included in completion).
        reasoning_tokens: value
            .pointer("/completion_tokens_details/reasoning_tokens")
            .or_else(|| value.pointer("/output_tokens_details/reasoning_tokens"))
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
/// usage on more than one chunk — an earlier chunk carrying prompt totals
/// before cache detail settles, or a later one omitting cache detail — so
/// fields are updated without latching stale pre-cache miss counts, and
/// `measured` is set-only/never cleared. All chunks of one stream belong to
/// one request, so `requests` is not incremented here.
pub(super) fn merge_openai_stream_usage(usage: &mut AgentCacheUsage, reported: &Value) {
    let incoming = openai_usage(Some(reported));
    let explicit_miss = uint(reported.get("prompt_cache_miss_tokens"));
    let explicit_total = uint(reported.get("total_tokens"));
    usage.measured |= incoming.measured;
    if incoming.prompt_tokens > 0 {
        usage.prompt_tokens = incoming.prompt_tokens;
    }
    if incoming.cache_read_tokens > 0 {
        usage.cache_read_tokens = incoming.cache_read_tokens;
    }
    if incoming.cache_write_tokens > 0 {
        usage.cache_write_tokens = incoming.cache_write_tokens;
    }
    if incoming.completion_tokens > 0 {
        usage.completion_tokens = incoming.completion_tokens;
    }
    if incoming.reasoning_tokens > 0 {
        usage.reasoning_tokens = incoming.reasoning_tokens;
    }
    if usage.measured {
        usage.cache_miss_tokens = explicit_miss.unwrap_or_else(|| {
            usage
                .prompt_tokens
                .saturating_sub(usage.cache_read_tokens)
                .saturating_sub(usage.cache_write_tokens)
        });
    }
    let computed_total = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    match explicit_total {
        Some(total) if total > 0 => usage.total_tokens = total,
        _ => usage.total_tokens = usage.total_tokens.max(computed_total),
    }
    usage.refresh_hit_rate();
}

pub(super) fn anthropic_usage(value: Option<&Value>) -> AgentCacheUsage {
    let value = value.unwrap_or(&Value::Null);
    let input = uint(value.get("input_tokens")).unwrap_or(0);
    let cache_read = uint(value.get("cache_read_input_tokens"));
    let cache_write = uint(value.get("cache_creation_input_tokens"));
    let output = uint(value.get("output_tokens")).unwrap_or(0);
    let measured = cache_read.is_some() || cache_write.is_some();
    let cache_read_tokens = cache_read.unwrap_or(0);
    let cache_write_tokens = cache_write.unwrap_or(0);
    let prompt = input
        .saturating_add(cache_read_tokens)
        .saturating_add(cache_write_tokens);
    let mut usage = AgentCacheUsage {
        measured,
        requests: 1,
        prompt_tokens: prompt,
        cache_read_tokens,
        cache_miss_tokens: if measured { input } else { 0 },
        cache_write_tokens,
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
    let cached = uint(value.get("cachedContentTokenCount"));
    let completion = uint(value.get("candidatesTokenCount")).unwrap_or(0);
    // wps_06 F2: thinking tokens are billed but NOT included in
    // candidatesTokenCount; surface them as the reasoning sub-count.
    let reasoning = uint(value.get("thoughtsTokenCount")).unwrap_or(0);
    let measured = cached.is_some();
    let cached_tokens = cached.unwrap_or(0);
    let mut usage = AgentCacheUsage {
        measured,
        requests: 1,
        prompt_tokens: prompt,
        cache_read_tokens: cached_tokens,
        cache_miss_tokens: if measured {
            prompt.saturating_sub(cached_tokens)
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
