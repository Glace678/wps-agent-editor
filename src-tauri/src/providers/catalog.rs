use crate::providers::store::{ProviderDefinition, ProviderProtocol};
use std::{collections::HashMap, sync::OnceLock};

struct BuiltinCatalog {
    sorted: Vec<ProviderDefinition>,
    by_id: HashMap<String, usize>,
}

static BUILTIN_CATALOG: OnceLock<BuiltinCatalog> = OnceLock::new();

fn catalog() -> &'static BuiltinCatalog {
    BUILTIN_CATALOG.get_or_init(build_builtin_catalog)
}

/// Returns a cloned snapshot of all built-in catalog providers, parsed once
/// per process from `resources/provider-catalog.json` and enriched with known
/// official HTTPS endpoints.
pub fn builtin_providers() -> Vec<ProviderDefinition> {
    catalog().sorted.clone()
}

/// O(1) lookup of a built-in provider definition by id without cloning or
/// re-parsing the full catalog.
pub fn builtin_provider(id: &str) -> Option<&'static ProviderDefinition> {
    let catalog = catalog();
    catalog
        .by_id
        .get(id)
        .and_then(|index| catalog.sorted.get(*index))
}

/// True when a catalog endpoint contains an unresolved `${ENV_VAR}` template
/// placeholder that must be configured by the user before sending requests.
pub fn has_unresolved_url_template(api: &str) -> bool {
    api.contains("${")
}

fn build_builtin_catalog() -> BuiltinCatalog {
    let snapshot = serde_json::from_str::<Vec<ProviderDefinition>>(include_str!(
        "../../resources/provider-catalog.json"
    ));
    let mut providers: HashMap<String, ProviderDefinition> = snapshot
        .unwrap_or_default()
        .into_iter()
        .map(|provider| (provider.id.clone(), provider))
        .collect();

    for fallback in fallback_providers() {
        providers
            .entry(fallback.id.clone())
            .and_modify(|provider| {
                if provider.api.is_empty() {
                    provider.api.clone_from(&fallback.api);
                }
                if provider.default_api.is_none() && !provider.api.is_empty() {
                    provider.default_api = Some(provider.api.clone());
                }
                if provider.env.is_empty() {
                    provider.env.clone_from(&fallback.env);
                }
                if matches!(provider.protocol, ProviderProtocol::Unknown) {
                    provider.protocol = fallback.protocol.clone();
                }
                provider.is_local |= fallback.is_local;
            })
            .or_insert(fallback);
    }

    for provider in providers.values_mut() {
        if provider.default_api.is_none()
            && !provider.api.is_empty()
            && !has_unresolved_url_template(&provider.api)
        {
            provider.default_api = Some(provider.api.clone());
        }
    }

    let mut sorted = providers.into_values().collect::<Vec<_>>();
    sorted.sort_by(|left, right| left.name.cmp(&right.name).then(left.id.cmp(&right.id)));
    let by_id = sorted
        .iter()
        .enumerate()
        .map(|(index, provider)| (provider.id.clone(), index))
        .collect();

    BuiltinCatalog { sorted, by_id }
}

fn fallback_providers() -> Vec<ProviderDefinition> {
    vec![
        builtin(
            "ollama",
            "Ollama",
            "http://127.0.0.1:11434/v1",
            ProviderProtocol::OpenaiCompatible,
            true,
        ),
        builtin(
            "openai",
            "OpenAI",
            "https://api.openai.com/v1",
            ProviderProtocol::Openai,
            false,
        ),
        builtin(
            "anthropic",
            "Anthropic",
            "https://api.anthropic.com",
            ProviderProtocol::Anthropic,
            false,
        ),
        builtin(
            "google",
            "Google",
            "https://generativelanguage.googleapis.com",
            ProviderProtocol::Google,
            false,
        ),
        builtin(
            "deepseek",
            "DeepSeek",
            "https://api.deepseek.com",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "xai",
            "xAI",
            "https://api.x.ai/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "groq",
            "Groq",
            "https://api.groq.com/openai/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "mistral",
            "Mistral",
            "https://api.mistral.ai/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "togetherai",
            "Together AI",
            "https://api.together.xyz/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "perplexity",
            "Perplexity",
            "https://api.perplexity.ai",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "deepinfra",
            "Deep Infra",
            "https://api.deepinfra.com/v1/openai",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "cerebras",
            "Cerebras",
            "https://api.cerebras.ai/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "cohere",
            "Cohere",
            "https://api.cohere.ai/compatibility/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "venice",
            "Venice AI",
            "https://api.venice.ai/api/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "aihubmix",
            "AIHubMix",
            "https://aihubmix.com/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "vercel",
            "Vercel AI Gateway",
            "https://ai-gateway.vercel.sh/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
        builtin(
            "v0",
            "v0",
            "https://api.v0.dev/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ),
    ]
}

pub(crate) fn builtin(
    id: &str,
    name: &str,
    api: &str,
    protocol: ProviderProtocol,
    is_local: bool,
) -> ProviderDefinition {
    ProviderDefinition {
        id: id.into(),
        name: name.into(),
        api: api.into(),
        npm: String::new(),
        doc: None,
        env: vec![],
        protocol,
        models: vec![],
        default_model: None,
        default_api: Some(api.into()),
        is_api_overridden: false,
        is_custom: false,
        is_local,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_resolves_major_builtin_and_fallback_providers() {
        for (id, expected_prefix) in [
            ("openai", "https://api.openai.com/v1"),
            ("anthropic", "https://api.anthropic.com"),
            ("google", "https://generativelanguage.googleapis.com"),
            ("deepseek", "https://api.deepseek.com"),
            ("openrouter", "https://openrouter.ai/"),
            ("xai", "https://api.x.ai/v1"),
            ("groq", "https://api.groq.com/openai/v1"),
            ("mistral", "https://api.mistral.ai/v1"),
            ("togetherai", "https://api.together.xyz/v1"),
            ("perplexity", "https://api.perplexity.ai"),
            ("deepinfra", "https://api.deepinfra.com/v1/openai"),
            ("cerebras", "https://api.cerebras.ai/v1"),
            ("cohere", "https://api.cohere.ai/compatibility/v1"),
            ("venice", "https://api.venice.ai/api/v1"),
            ("aihubmix", "https://aihubmix.com/v1"),
        ] {
            let provider =
                builtin_provider(id).unwrap_or_else(|| panic!("provider {id} must exist"));
            assert!(
                provider.api.starts_with(expected_prefix),
                "provider {id} api `{}` should start with `{expected_prefix}`",
                provider.api
            );
        }
    }

    #[test]
    fn detects_unresolved_template_urls() {
        assert!(has_unresolved_url_template(
            "https://${DATABRICKS_HOST}/ai-gateway/mlflow/v1"
        ));
        assert!(!has_unresolved_url_template("https://api.openai.com/v1"));
    }
}
