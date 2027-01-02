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
    let was_measured = usage.measured;
    let prev_prompt_tokens = usage.prompt_tokens;
    let prev_cache_read_tokens = usage.cache_read_tokens;
    let prev_cache_write_tokens = usage.cache_write_tokens;
    usage.measured |= incoming.measured;
    usage.prompt_tokens = usage.prompt_tokens.max(incoming.prompt_tokens);
    usage.cache_read_tokens = usage.cache_read_tokens.max(incoming.cache_read_tokens);
    usage.cache_write_tokens = usage.cache_write_tokens.max(incoming.cache_write_tokens);
    usage.completion_tokens = usage.completion_tokens.max(incoming.completion_tokens);
    usage.reasoning_tokens = usage.reasoning_tokens.max(incoming.reasoning_tokens);
    let prompt_or_cache_changed = usage.prompt_tokens != prev_prompt_tokens
        || usage.cache_read_tokens != prev_cache_read_tokens
        || usage.cache_write_tokens != prev_cache_write_tokens;
    if usage.measured {
        if let Some(miss) = explicit_miss.filter(|&miss| miss > 0 || !was_measured) {
            usage.cache_miss_tokens = if prompt_or_cache_changed || !was_measured {
                miss
            } else {
                usage.cache_miss_tokens.max(miss)
            };
        } else if !was_measured || prompt_or_cache_changed {
            usage.cache_miss_tokens = usage
                .prompt_tokens
                .saturating_sub(usage.cache_read_tokens)
                .saturating_sub(usage.cache_write_tokens);
        }
    }
    let computed_total = usage.prompt_tokens.saturating_add(usage.completion_tokens);
    usage.total_tokens = usage
        .total_tokens
        .max(computed_total)
        .max(explicit_total.unwrap_or(0));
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
    let measured = prompt > 0;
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
            .filter(|&total| total > 0)
            .unwrap_or_else(|| prompt.saturating_add(completion).saturating_add(reasoning)),
        hit_rate: 0.0,
    };
    usage.refresh_hit_rate();
    usage
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_openai_stream_usage_preserves_monotonic_total_and_explicit_cache_miss() {
        let mut usage = AgentCacheUsage {
            requests: 1,
            ..AgentCacheUsage::default()
        };
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_hit_tokens": 1000,
                "prompt_cache_miss_tokens": 200,
                "total_tokens": 1200
            }),
        );
        assert!(usage.measured);
        assert_eq!(usage.prompt_tokens, 1000);
        assert_eq!(usage.cache_read_tokens, 1000);
        assert_eq!(usage.cache_miss_tokens, 200);
        assert_eq!(usage.total_tokens, 1200);
        assert!((usage.hit_rate - (1000.0 / 1200.0)).abs() < 1e-9);

        // Chunk 2 sends completion delta and a smaller chunk-local total_tokens
        // without repeating prompt_cache_miss_tokens.
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "completion_tokens": 50,
                "total_tokens": 50
            }),
        );
        assert_eq!(usage.completion_tokens, 50);
        assert_eq!(usage.total_tokens, 1200);
        assert_eq!(usage.cache_miss_tokens, 200);
        assert!((usage.hit_rate - (1000.0 / 1200.0)).abs() < 1e-9);

        // Chunk 3 repeats identical prompt and cache counts without
        // prompt_cache_miss_tokens; earlier explicit miss count must stay intact.
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_hit_tokens": 1000,
                "completion_tokens": 50
            }),
        );
        assert_eq!(usage.total_tokens, 1200);
        assert_eq!(usage.cache_miss_tokens, 200);
        assert!((usage.hit_rate - (1000.0 / 1200.0)).abs() < 1e-9);
    }

    #[test]
    fn google_usage_falls_back_to_component_sum_when_total_token_count_is_zero() {
        let usage = google_usage(Some(&json!({
            "promptTokenCount": 600,
            "candidatesTokenCount": 300,
            "thoughtsTokenCount": 100,
            "totalTokenCount": 0
        })));
        assert_eq!(usage.prompt_tokens, 600);
        assert_eq!(usage.completion_tokens, 300);
        assert_eq!(usage.reasoning_tokens, 100);
        assert_eq!(usage.total_tokens, 1000);

        let all_zero = google_usage(Some(&json!({
            "promptTokenCount": 0,
            "candidatesTokenCount": 0,
            "thoughtsTokenCount": 0,
            "totalTokenCount": 0
        })));
        assert_eq!(all_zero.total_tokens, 0);
    }

    #[test]
    fn merge_openai_stream_usage_ignores_trailing_zero_explicit_cache_miss() {
        let mut usage = AgentCacheUsage {
            requests: 1,
            ..AgentCacheUsage::default()
        };
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_hit_tokens": 800,
                "prompt_cache_miss_tokens": 200
            }),
        );
        assert!(usage.measured);
        assert_eq!(usage.cache_miss_tokens, 200);
        assert!((usage.hit_rate - 0.8).abs() < 1e-9);

        // Trailing chunk carries protobuf/Go default zero for
        // prompt_cache_miss_tokens alongside completion_tokens.
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "completion_tokens": 50,
                "prompt_cache_miss_tokens": 0
            }),
        );
        assert_eq!(usage.completion_tokens, 50);
        assert_eq!(usage.cache_miss_tokens, 200);
        assert!((usage.hit_rate - 0.8).abs() < 1e-9);
    }

    #[test]
    fn merge_openai_stream_usage_keeps_monotonic_totals_on_smaller_trailing_chunk() {
        let mut usage = AgentCacheUsage {
            requests: 1,
            ..AgentCacheUsage::default()
        };
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_hit_tokens": 800,
                "prompt_cache_miss_tokens": 200,
                "completion_tokens": 120,
                "completion_tokens_details": { "reasoning_tokens": 60 }
            }),
        );

        // Trailing chunk emits smaller chunk-local counters.
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "prompt_tokens": 100,
                "prompt_cache_hit_tokens": 50,
                "prompt_cache_miss_tokens": 10,
                "completion_tokens": 5,
                "completion_tokens_details": { "reasoning_tokens": 2 }
            }),
        );
        assert_eq!(usage.prompt_tokens, 1000);
        assert_eq!(usage.cache_read_tokens, 800);
        assert_eq!(usage.cache_miss_tokens, 200);
        assert_eq!(usage.completion_tokens, 120);
        assert_eq!(usage.reasoning_tokens, 60);
        assert!((usage.hit_rate - 0.8).abs() < 1e-9);
    }

    #[test]
    fn merge_openai_stream_usage_records_initial_full_cache_hit_with_zero_miss() {
        let mut usage = AgentCacheUsage {
            requests: 1,
            ..AgentCacheUsage::default()
        };
        merge_openai_stream_usage(
            &mut usage,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_hit_tokens": 1000,
                "prompt_cache_miss_tokens": 0
            }),
        );
        assert!(usage.measured);
        assert_eq!(usage.prompt_tokens, 1000);
        assert_eq!(usage.cache_read_tokens, 1000);
        assert_eq!(usage.cache_miss_tokens, 0);
        assert!((usage.hit_rate - 1.0).abs() < 1e-9);

        // Also verify that when cache_read_tokens later settles upward from an
        // initial pre-cache miss chunk, a trailing zero explicit miss recomputes
        // to 0 instead of latching the stale miss count.
        let mut settled = AgentCacheUsage {
            requests: 1,
            ..AgentCacheUsage::default()
        };
        merge_openai_stream_usage(
            &mut settled,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_miss_tokens": 1000
            }),
        );
        assert_eq!(settled.cache_miss_tokens, 1000);
        merge_openai_stream_usage(
            &mut settled,
            &json!({
                "prompt_tokens": 1000,
                "prompt_cache_hit_tokens": 1000,
                "prompt_cache_miss_tokens": 0
            }),
        );
        assert_eq!(settled.cache_read_tokens, 1000);
        assert_eq!(settled.cache_miss_tokens, 0);
        assert!((settled.hit_rate - 1.0).abs() < 1e-9);
    }
}
