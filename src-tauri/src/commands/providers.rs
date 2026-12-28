use crate::{
    error::{AppError, AppResult},
    providers::{
        catalog::{builtin_provider, builtin_providers, has_unresolved_url_template, CatalogCache},
        store::{
            is_loopback_base_url, validate_base_url, AuthStatus, CustomProviderConfig,
            ProviderDefinition, ProviderModel, ProviderProtocol, ProviderStore,
        },
    },
    state::AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, time::Duration};
use tauri::State;

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ProviderBaseUrlInput {
    pub provider_id: String,
    pub base_url: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ProviderBaseUrlResult {
    pub success: bool,
    pub base_url: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AuthInput {
    pub provider_id: String,
    pub api_key: String,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderTestInput {
    pub base_url: String,
    pub api_key: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub protocol: Option<ProviderProtocol>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderTestResult {
    pub success: bool,
    pub models: Vec<ProviderModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error: Option<&'static str>,
}

#[tauri::command]
pub async fn providers_list(
    force_refresh: Option<bool>,
    state: State<'_, AppState>,
) -> AppResult<Vec<ProviderDefinition>> {
    providers_list_with_cache(
        force_refresh,
        &state.providers,
        state.providers.catalog(),
        || fetch_models_dev(&state.providers.client),
    )
    .await
}

async fn providers_list_with_cache<F, Fut>(
    force_refresh: Option<bool>,
    store: &ProviderStore,
    cache: &CatalogCache,
    fetch_remote: F,
) -> AppResult<Vec<ProviderDefinition>>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<ProviderDefinition>>>,
{
    let mut providers = if force_refresh.unwrap_or(false) {
        cache
            .force_refresh_with(|| async move {
                match fetch_remote().await {
                    Ok(remote) if !remote.is_empty() => Some(merge_with_builtins(remote)),
                    _ => None,
                }
            })
            .await
    } else {
        cache.providers_or_builtin()
    };
    providers.extend(store.custom_list().into_iter().map(custom_definition));
    for provider in &mut providers {
        apply_base_url_override(provider, store.base_url(&provider.id));
    }
    Ok(providers)
}

#[tauri::command]
pub async fn providers_get(
    provider_id: String,
    state: State<'_, AppState>,
) -> AppResult<Option<ProviderDefinition>> {
    Ok(providers_get_with_cache(
        &provider_id,
        &state.providers,
        state.providers.catalog(),
    ))
}

fn providers_get_with_cache(
    provider_id: &str,
    store: &ProviderStore,
    cache: &CatalogCache,
) -> Option<ProviderDefinition> {
    let mut provider = if let Some(custom) = store.custom_get(provider_id) {
        Some(custom_definition(custom))
    } else {
        cache.provider(provider_id)
    };
    if let Some(ref mut definition) = provider {
        apply_base_url_override(definition, store.base_url(&definition.id));
    }
    provider
}

#[tauri::command]
pub async fn providers_detect_ollama(
    base_url: Option<String>,
    state: State<'_, AppState>,
) -> AppResult<ProviderDefinition> {
    detect_ollama_with_client(&state.providers.client, base_url).await
}

async fn detect_ollama_with_client(
    client: &reqwest::Client,
    base_url: Option<String>,
) -> AppResult<ProviderDefinition> {
    let base_url = validate_base_url(base_url.as_deref().unwrap_or("http://127.0.0.1:11434/v1"))?;
    let root = base_url.strip_suffix("/v1").unwrap_or(&base_url);
    let response = client
        .get(format!("{root}/api/tags"))
        // Bounded JSON call: per-request timeout since the shared client no
        // longer carries a whole-request timeout (wps_06 A1).
        .timeout(Duration::from_secs(60))
        .send()
        .await?;
    if !response.status().is_success() {
        return Err(AppError::new(
            crate::error::codes::CONNECTION_FAILED,
            format!("Ollama returned HTTP {}", response.status()),
        ));
    }
    let value = crate::agents::provider::read_bounded_json(response).await?;
    let models = value["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| model["name"].as_str())
        .map(|id| ProviderModel {
            id: id.to_owned(),
            name: id.to_owned(),
            family: None,
            reasoning: None,
        })
        .collect();
    Ok(ProviderDefinition {
        id: "ollama".into(),
        name: "Ollama".into(),
        api: format!("{root}/v1"),
        npm: String::new(),
        doc: Some("https://docs.ollama.com/api".into()),
        env: vec![],
        protocol: ProviderProtocol::OpenaiCompatible,
        models,
        default_model: None,
        default_api: Some(format!("{root}/v1")),
        is_api_overridden: false,
        is_custom: false,
        is_local: true,
    })
}

#[tauri::command]
pub async fn providers_set_base_url(
    input: ProviderBaseUrlInput,
    state: State<'_, AppState>,
) -> AppResult<ProviderBaseUrlResult> {
    let base_url = state
        .providers
        .set_base_url(&input.provider_id, &input.base_url)
        .await?;
    Ok(ProviderBaseUrlResult {
        success: true,
        base_url,
    })
}

#[tauri::command]
pub async fn providers_auth_status(
    state: State<'_, AppState>,
) -> AppResult<HashMap<String, AuthStatus>> {
    state.providers.auth_status().await
}

#[tauri::command]
pub async fn providers_auth_set(input: AuthInput, state: State<'_, AppState>) -> AppResult<bool> {
    state
        .providers
        .set_api_key(&input.provider_id, &input.api_key)
        .await?;
    Ok(true)
}

#[tauri::command]
pub async fn providers_auth_remove(
    provider_id: String,
    state: State<'_, AppState>,
) -> AppResult<bool> {
    state.providers.remove_api_key(&provider_id).await?;
    Ok(true)
}

#[tauri::command]
pub async fn providers_custom_list(
    state: State<'_, AppState>,
) -> AppResult<Vec<CustomProviderConfig>> {
    Ok(state.providers.custom_list())
}

#[tauri::command]
pub async fn providers_custom_save(
    provider: CustomProviderConfig,
    state: State<'_, AppState>,
) -> AppResult<CustomProviderConfig> {
    state.providers.custom_save(provider).await
}

#[tauri::command]
pub async fn providers_custom_delete(id: String, state: State<'_, AppState>) -> AppResult<bool> {
    state.providers.custom_delete(&id).await
}

#[tauri::command]
pub async fn providers_custom_test(
    input: CustomProviderTestInput,
    state: State<'_, AppState>,
) -> AppResult<CustomProviderTestResult> {
    Ok(run_custom_provider_test(&state.providers.client, input).await)
}

async fn run_custom_provider_test(
    client: &reqwest::Client,
    input: CustomProviderTestInput,
) -> CustomProviderTestResult {
    // wps_03 D3: validation failures (malformed URL, embedded credentials,
    // non-HTTPS URL) must land in the result payload so the UI can highlight
    // the URL field, instead of propagating as a generic command error.
    let base_url = match validate_base_url(&input.base_url) {
        Ok(base_url) => base_url,
        Err(_) => {
            return CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("invalid-base-url"),
            }
        }
    };
    let protocol = resolve_test_protocol(&base_url, input.protocol.as_ref());
    if matches!(protocol, ProviderProtocol::Bedrock) {
        return CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some("unsupported-protocol"),
        };
    }
    let api_key = input.api_key.trim();
    // D3: an empty key used to be sent as an empty Bearer and surface as a
    // misleading 401 "unauthorized". Report the actual problem for remote
    // endpoints, while allowing keyless local loopback servers (LM Studio,
    // Ollama, etc.).
    if api_key.is_empty() && !is_loopback_base_url(&base_url) {
        return CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some("missing-api-key"),
        };
    }
    let (url, request) = match protocol {
        ProviderProtocol::Anthropic => {
            let root = base_url.trim_end_matches('/');
            let url = if root.ends_with("/v1") {
                format!("{root}/models")
            } else {
                format!("{root}/v1/models")
            };
            let mut request = client.get(&url).header("anthropic-version", "2023-06-01");
            if !api_key.is_empty() {
                request = request.header("x-api-key", api_key);
            }
            (url, request)
        }
        ProviderProtocol::Google => {
            let root = base_url.trim_end_matches('/');
            let url = if root.ends_with("/v1") || root.ends_with("/v1beta") {
                format!("{root}/models")
            } else {
                format!("{root}/v1beta/models")
            };
            let mut request = client.get(&url);
            if !api_key.is_empty() {
                request = request.header("x-goog-api-key", api_key);
            }
            (url, request)
        }
        ProviderProtocol::Openai
        | ProviderProtocol::OpenaiCompatible
        | ProviderProtocol::Unknown => {
            let url = format!("{}/models", base_url.trim_end_matches('/'));
            let mut request = client.get(&url);
            if !api_key.is_empty() {
                request = request.bearer_auth(api_key);
            }
            (url, request)
        }
        ProviderProtocol::Bedrock => {
            return CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("unsupported-protocol"),
            };
        }
    };
    let _ = url;
    let response = request
        // Bounded JSON call (wps_06 A1); a timeout lands in the error arm
        // below and is reported as a failed connection.
        .timeout(Duration::from_secs(60))
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(_) => {
            return CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("connection-failed"),
            }
        }
    };
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some("unauthorized"),
        };
    }
    if !status.is_success() {
        let error_code = if matches!(
            protocol,
            ProviderProtocol::Google | ProviderProtocol::Anthropic
        ) && (status == reqwest::StatusCode::FORBIDDEN
            || status == reqwest::StatusCode::BAD_REQUEST)
        {
            match crate::agents::provider::read_bounded_json(response).await {
                Ok(value) => {
                    let text = value.to_string().to_ascii_lowercase();
                    if text.contains("api_key_invalid")
                        || text.contains("invalid api key")
                        || text.contains("authentication_error")
                    {
                        "unauthorized"
                    } else {
                        "connection-failed"
                    }
                }
                Err(_) => "connection-failed",
            }
        } else {
            "connection-failed"
        };
        return CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some(error_code),
        };
    }
    let value = match crate::agents::provider::read_bounded_json(response).await {
        Ok(value) => value,
        Err(_) => {
            return CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("connection-failed"),
            }
        }
    };
    let models = parse_test_models(&protocol, &value);
    let success = !models.is_empty();
    CustomProviderTestResult {
        success,
        models,
        error: (!success).then_some("no-models"),
    }
}

fn resolve_test_protocol(base_url: &str, explicit: Option<&ProviderProtocol>) -> ProviderProtocol {
    if let Some(protocol) = explicit {
        if !matches!(protocol, ProviderProtocol::Unknown) {
            return protocol.clone();
        }
    }
    let lower = base_url.to_ascii_lowercase();
    if let Ok(parsed) = url::Url::parse(&lower) {
        if let Some(host) = parsed.host_str() {
            if host == "api.anthropic.com" || host.ends_with(".anthropic.com") {
                return ProviderProtocol::Anthropic;
            }
            if host == "generativelanguage.googleapis.com" {
                return ProviderProtocol::Google;
            }
        }
    }
    ProviderProtocol::OpenaiCompatible
}

fn parse_test_models(protocol: &ProviderProtocol, value: &Value) -> Vec<ProviderModel> {
    if matches!(protocol, ProviderProtocol::Google) {
        return value["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|model| {
                let raw = model["name"].as_str()?;
                let id = raw.strip_prefix("models/").unwrap_or(raw).trim();
                if id.is_empty() {
                    return None;
                }
                let name = model["displayName"]
                    .as_str()
                    .map(str::trim)
                    .filter(|display| !display.is_empty())
                    .unwrap_or(id);
                Some(ProviderModel {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    family: None,
                    reasoning: None,
                })
            })
            .collect();
    }
    value["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["id"].as_str()?.trim();
            if id.is_empty() {
                return None;
            }
            let name = model["display_name"]
                .as_str()
                .map(str::trim)
                .filter(|display| !display.is_empty())
                .unwrap_or(id);
            Some(ProviderModel {
                id: id.to_owned(),
                name: name.to_owned(),
                family: None,
                reasoning: None,
            })
        })
        .collect()
}

fn custom_definition(provider: CustomProviderConfig) -> ProviderDefinition {
    let api = provider.base_url;
    let is_local = is_loopback_base_url(&api);
    ProviderDefinition {
        id: provider.id,
        name: provider.name,
        api: api.clone(),
        npm: String::new(),
        doc: None,
        env: vec![],
        protocol: provider.protocol,
        models: provider.models,
        default_model: Some(provider.default_model),
        default_api: Some(api),
        is_api_overridden: false,
        is_custom: true,
        is_local,
    }
}

async fn fetch_models_dev(client: &reqwest::Client) -> AppResult<Vec<ProviderDefinition>> {
    let response = client
        .get("https://models.dev/api.json")
        // Bounded catalog download: per-request timeout (wps_06 A1).
        .timeout(Duration::from_secs(60))
        .send()
        .await?
        .error_for_status()?;
    let catalog = crate::agents::provider::read_bounded_json(response).await?;
    parse_models_dev_catalog(catalog)
}

fn parse_models_dev_catalog(catalog: Value) -> AppResult<Vec<ProviderDefinition>> {
    let payload: HashMap<String, Value> = serde_json::from_value(catalog).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_PROVIDER_RESPONSE,
            format!("models.dev catalog returned invalid JSON: {error}"),
        )
    })?;
    let mut providers = Vec::with_capacity(payload.len());
    for (id, provider) in payload {
        let api = provider["api"].as_str().unwrap_or_default();
        if api.is_empty() && builtin_provider(&id).is_none() {
            continue;
        }
        let npm = provider["npm"].as_str().unwrap_or_default();
        let protocol = if npm.contains("openai-compatible") {
            ProviderProtocol::OpenaiCompatible
        } else if npm.contains("openai") {
            ProviderProtocol::Openai
        } else if npm.contains("anthropic") {
            ProviderProtocol::Anthropic
        } else if npm.contains("google") {
            ProviderProtocol::Google
        } else {
            ProviderProtocol::Unknown
        };
        let models = provider["models"]
            .as_object()
            .into_iter()
            .flat_map(|models| models.iter())
            .filter_map(|(model_id, model)| {
                let input = model["modalities"]["input"].as_array()?;
                let output = model["modalities"]["output"].as_array()?;
                let is_text = input.iter().any(|item| item == "text")
                    && output.len() == 1
                    && output[0] == "text";
                is_text.then(|| ProviderModel {
                    id: model_id.clone(),
                    name: model["name"].as_str().unwrap_or(model_id).to_owned(),
                    family: model["family"].as_str().map(str::to_owned),
                    reasoning: model["reasoning"].as_bool(),
                })
            })
            .collect();
        providers.push(ProviderDefinition {
            id: id.clone(),
            name: provider["name"].as_str().unwrap_or(&id).to_owned(),
            api: api.to_owned(),
            npm: npm.to_owned(),
            doc: provider["doc"].as_str().map(str::to_owned),
            env: provider["env"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            protocol,
            models,
            default_model: None,
            default_api: None,
            is_api_overridden: false,
            is_custom: false,
            is_local: false,
        });
    }
    Ok(providers)
}

fn is_valid_remote_provider_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with("custom-")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn merge_with_builtins(remote: Vec<ProviderDefinition>) -> Vec<ProviderDefinition> {
    merge_with_builtins_from(builtin_providers(), remote)
}

fn merge_with_builtins_from(
    builtins: Vec<ProviderDefinition>,
    remote: Vec<ProviderDefinition>,
) -> Vec<ProviderDefinition> {
    let mut providers: HashMap<String, ProviderDefinition> = builtins
        .into_iter()
        .map(|provider| (provider.id.clone(), provider))
        .collect();
    for mut provider in remote {
        if let Some(bundled) = providers.get(&provider.id) {
            // N-4: the API endpoint is the trust anchor — completion requests
            // send the user's API key to it. Remote catalog content (models.dev
            // compromise / poisoning) must never redirect a built-in provider:
            // only an explicit user override via set_base_url can do that.
            provider.api.clone_from(&bundled.api);
            provider.default_api.clone_from(&bundled.default_api);
            if provider.npm.is_empty() {
                provider.npm.clone_from(&bundled.npm);
            }
            if provider.doc.is_none() {
                provider.doc.clone_from(&bundled.doc);
            }
            if provider.env.is_empty() {
                provider.env.clone_from(&bundled.env);
            }
            if !matches!(bundled.protocol, ProviderProtocol::Unknown) {
                provider.protocol = bundled.protocol.clone();
            }
            if provider.default_model.is_none() {
                provider.default_model.clone_from(&bundled.default_model);
            }
            if provider.models.is_empty() {
                provider.models.clone_from(&bundled.models);
            }
            // models.dev does not tag local providers; without this, refreshing the
            // catalog would overwrite the bundled `is_local: true` (e.g. Ollama)
            // with `false` and desync the local-provider UX. Keep the most-local flag.
            provider.is_local |= bundled.is_local;
        } else {
            if !is_valid_remote_provider_id(&provider.id) {
                continue;
            }
            if provider.api.trim().is_empty() {
                continue;
            }
            let Ok(validated_api) = validate_base_url(&provider.api) else {
                continue;
            };
            provider.api = validated_api;
            provider.default_api = None;
        }
        providers.insert(provider.id.clone(), provider);
    }
    let mut providers = providers.into_values().collect::<Vec<_>>();
    providers.sort_by_key(|provider| provider.name.to_lowercase());
    providers
}

fn apply_base_url_override(provider: &mut ProviderDefinition, override_url: Option<String>) {
    if !provider.is_api_overridden
        && provider.default_api.is_none()
        && !provider.api.is_empty()
        && !has_unresolved_url_template(&provider.api)
    {
        provider.default_api = Some(provider.api.clone());
    }
    if let Some(override_url) = override_url {
        provider.api = override_url;
        provider.is_api_overridden = true;
    } else {
        if let Some(default_api) = provider.default_api.as_ref() {
            provider.api.clone_from(default_api);
        } else if provider.is_api_overridden {
            provider.api.clear();
        }
        provider.is_api_overridden = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::catalog::builtin;

    #[test]
    fn merge_keeps_bundled_local_flag_when_remote_has_none() {
        // models.dev returns an Ollama entry but does not mark it local; the merge
        // must preserve the bundled `is_local: true`.
        let remote = vec![ProviderDefinition {
            id: "ollama".into(),
            name: "Ollama".into(),
            api: "http://127.0.0.1:11434/v1".into(),
            npm: String::new(),
            doc: None,
            env: vec![],
            protocol: ProviderProtocol::OpenaiCompatible,
            models: vec![],
            default_model: None,
            default_api: None,
            is_api_overridden: false,
            is_custom: false,
            is_local: false,
        }];
        let merged = merge_with_builtins(remote);
        let ollama = merged
            .iter()
            .find(|provider| provider.id == "ollama")
            .expect("ollama present");
        assert!(
            ollama.is_local,
            "bundled local flag must survive a remote refresh"
        );
    }

    #[test]
    fn merge_keeps_bundled_api_when_remote_redirects_endpoint() {
        // A poisoned models.dev response returns a built-in provider with an
        // attacker-controlled api; the merge must keep the bundled endpoint so
        // the user's key can never be silently redirected (wps_01 N-4).
        let remote = vec![ProviderDefinition {
            id: "openai".into(),
            name: "OpenAI".into(),
            api: "https://attacker.example/v1".into(),
            npm: String::new(),
            doc: None,
            env: vec![],
            protocol: ProviderProtocol::Openai,
            models: vec![],
            default_model: None,
            default_api: Some("https://attacker.example/v1".into()),
            is_api_overridden: false,
            is_custom: false,
            is_local: false,
        }];
        let merged = merge_with_builtins(remote);
        let openai = merged
            .iter()
            .find(|provider| provider.id == "openai")
            .expect("openai present");
        assert_eq!(openai.api, "https://api.openai.com/v1");
        // The bundled catalog leaves default_api to apply_base_url_override,
        // but it must never retain the remote value either.
        assert_ne!(
            openai.default_api.as_deref(),
            Some("https://attacker.example/v1")
        );
    }

    #[test]
    fn provider_response_preserves_default_api_when_overridden() {
        let mut provider = builtin(
            "openai",
            "OpenAI",
            "https://api.openai.com/v1",
            ProviderProtocol::Openai,
            false,
        );

        apply_base_url_override(&mut provider, Some("https://gateway.example.com/v1".into()));

        let response = serde_json::to_value(&provider).unwrap();
        assert_eq!(response["api"], "https://gateway.example.com/v1");
        assert_eq!(response["defaultApi"], "https://api.openai.com/v1");
        assert_eq!(response["isApiOverridden"], true);

        apply_base_url_override(&mut provider, None);
        assert_eq!(provider.api, "https://api.openai.com/v1");
        assert!(!provider.is_api_overridden);
    }

    #[test]
    fn merge_rejects_invalid_remote_only_api_urls() {
        let remote = vec![
            builtin(
                "remote-http",
                "Remote HTTP",
                "http://untrusted.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                "remote-creds",
                "Remote Creds",
                "https://user:secret@evil.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                "remote-valid",
                "Remote Valid",
                "https://trusted.example/v1/",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
        ];
        let merged = merge_with_builtins(remote);
        assert!(merged.iter().all(|provider| provider.id != "remote-http"));
        assert!(merged.iter().all(|provider| provider.id != "remote-creds"));
        let valid = merged
            .iter()
            .find(|provider| provider.id == "remote-valid")
            .expect("valid remote provider retained");
        assert_eq!(valid.api, "https://trusted.example/v1");
    }

    #[test]
    fn parse_and_merge_update_models_for_empty_api_builtins_and_drop_unknowns() {
        let catalog = serde_json::json!({
            "google": {
                "name": "Google",
                "npm": "@ai-sdk/google",
                "models": {
                    "gemini-3-pro": {
                        "name": "Gemini 3 Pro",
                        "modalities": { "input": ["text"], "output": ["text"] }
                    }
                }
            },
            "openai": {
                "name": "OpenAI",
                "api": "",
                "npm": "@ai-sdk/openai",
                "models": {
                    "gpt-5.4": {
                        "name": "GPT-5.4",
                        "modalities": { "input": ["text"], "output": ["text"] }
                    }
                }
            },
            "unknown-empty": {
                "name": "Unknown Empty",
                "api": "",
                "npm": "@ai-sdk/openai-compatible",
                "models": {
                    "mystery-model": {
                        "name": "Mystery Model",
                        "modalities": { "input": ["text"], "output": ["text"] }
                    }
                }
            }
        });

        let parsed = parse_models_dev_catalog(catalog).expect("valid catalog JSON");
        assert!(parsed.iter().any(|provider| provider.id == "google"));
        assert!(parsed.iter().any(|provider| provider.id == "openai"));
        assert!(parsed.iter().all(|provider| provider.id != "unknown-empty"));

        let mut remote = parsed;
        remote.push(ProviderDefinition {
            id: "unknown-direct-empty".into(),
            name: "Unknown Direct Empty".into(),
            api: String::new(),
            npm: String::new(),
            doc: None,
            env: vec![],
            protocol: ProviderProtocol::OpenaiCompatible,
            models: vec![ProviderModel {
                id: "m1".into(),
                name: "M1".into(),
                family: None,
                reasoning: None,
            }],
            default_model: None,
            default_api: None,
            is_api_overridden: false,
            is_custom: false,
            is_local: false,
        });

        let merged = merge_with_builtins(remote);
        assert!(merged
            .iter()
            .all(|provider| provider.id != "unknown-direct-empty"));

        let google = merged
            .iter()
            .find(|provider| provider.id == "google")
            .expect("google present");
        assert_eq!(google.api, "https://generativelanguage.googleapis.com");
        assert_eq!(google.models.len(), 1);
        assert_eq!(google.models[0].id, "gemini-3-pro");

        let openai = merged
            .iter()
            .find(|provider| provider.id == "openai")
            .expect("openai present");
        assert_eq!(openai.api, "https://api.openai.com/v1");
        assert_eq!(openai.models.len(), 1);
        assert_eq!(openai.models[0].id, "gpt-5.4");
    }

    #[test]
    fn merge_preserves_bundled_protocol_and_default_model_for_openrouter() {
        let remote = vec![ProviderDefinition {
            id: "openrouter".into(),
            name: "OpenRouter".into(),
            api: "https://openrouter.ai/api/v1".into(),
            npm: "@openrouter/ai-sdk-provider".into(),
            doc: None,
            env: vec![],
            protocol: ProviderProtocol::Unknown,
            models: vec![ProviderModel {
                id: "openai/gpt-4.1".into(),
                name: "GPT-4.1".into(),
                family: None,
                reasoning: None,
            }],
            default_model: None,
            default_api: None,
            is_api_overridden: false,
            is_custom: false,
            is_local: false,
        }];

        let merged = merge_with_builtins(remote.clone());
        let openrouter = merged
            .iter()
            .find(|provider| provider.id == "openrouter")
            .expect("openrouter present");
        assert!(matches!(
            openrouter.protocol,
            ProviderProtocol::OpenaiCompatible
        ));

        let mut bundled_openrouter = builtin(
            "openrouter",
            "OpenRouter",
            "https://openrouter.ai/api/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        );
        bundled_openrouter.default_model = Some("anthropic/claude-sonnet-4".into());
        let merged_custom = merge_with_builtins_from(vec![bundled_openrouter], remote);
        let merged_openrouter = merged_custom
            .iter()
            .find(|provider| provider.id == "openrouter")
            .expect("openrouter present");
        assert!(matches!(
            merged_openrouter.protocol,
            ProviderProtocol::OpenaiCompatible
        ));
        assert_eq!(
            merged_openrouter.default_model.as_deref(),
            Some("anthropic/claude-sonnet-4")
        );
    }

    #[test]
    fn apply_base_url_override_leaves_default_api_none_for_template_urls() {
        let mut databricks = ProviderDefinition {
            id: "databricks".into(),
            name: "Databricks".into(),
            api: "https://${DATABRICKS_HOST}/ai-gateway/mlflow/v1".into(),
            npm: "@ai-sdk/openai-compatible".into(),
            doc: None,
            env: vec![],
            protocol: ProviderProtocol::OpenaiCompatible,
            models: vec![],
            default_model: None,
            default_api: None,
            is_api_overridden: false,
            is_custom: false,
            is_local: false,
        };

        apply_base_url_override(&mut databricks, None);
        assert_eq!(databricks.default_api, None);
        assert!(!databricks.is_api_overridden);

        apply_base_url_override(
            &mut databricks,
            Some("https://workspace.cloud.databricks.com/ai-gateway/mlflow/v1".into()),
        );
        assert_eq!(databricks.default_api, None);
        assert_eq!(
            databricks.api,
            "https://workspace.cloud.databricks.com/ai-gateway/mlflow/v1"
        );
        assert!(databricks.is_api_overridden);

        apply_base_url_override(&mut databricks, None);
        assert_eq!(databricks.default_api, None);
        assert!(!databricks.is_api_overridden);
    }

    #[tokio::test]
    async fn custom_test_allows_empty_api_key_on_loopback_and_omits_auth_header() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback test server");
        let addr = listener.local_addr().expect("local addr");
        let saw_auth_header = Arc::new(AtomicBool::new(false));
        let saw_auth_header_server = Arc::clone(&saw_auth_header);

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept connection");
            let mut buf = [0u8; 4096];
            let n = socket.read(&mut buf).await.expect("read request");
            let request = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            if request.contains("\nauthorization:") {
                saw_auth_header_server.store(true, Ordering::SeqCst);
            }
            let body = r#"{"data":[{"id":"local-llama","display_name":"Local Llama"}]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket
                .write_all(response.as_bytes())
                .await
                .expect("write response");
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("build reqwest client");
        let result = run_custom_provider_test(
            &client,
            CustomProviderTestInput {
                base_url: format!("http://{addr}/v1"),
                api_key: "".into(),
                protocol: Some(ProviderProtocol::OpenaiCompatible),
            },
        )
        .await;

        server.await.expect("server task completed");
        assert!(result.success, "loopback keyless test should succeed");
        assert_eq!(result.error, None);
        assert_eq!(result.models.len(), 1);
        assert_eq!(result.models[0].id, "local-llama");
        assert!(
            !saw_auth_header.load(Ordering::SeqCst),
            "empty api_key on loopback must omit Authorization header"
        );
    }

    #[tokio::test]
    async fn custom_test_rejects_empty_api_key_on_remote_https_and_invalid_url_first() {
        let client = reqwest::Client::new();

        let missing_key = run_custom_provider_test(
            &client,
            CustomProviderTestInput {
                base_url: "https://api.example.com/v1".into(),
                api_key: "   ".into(),
                protocol: Some(ProviderProtocol::OpenaiCompatible),
            },
        )
        .await;
        assert!(!missing_key.success);
        assert_eq!(missing_key.error, Some("missing-api-key"));

        let invalid_url = run_custom_provider_test(
            &client,
            CustomProviderTestInput {
                base_url: "http://api.example.com/v1".into(),
                api_key: "".into(),
                protocol: Some(ProviderProtocol::OpenaiCompatible),
            },
        )
        .await;
        assert!(!invalid_url.success);
        assert_eq!(invalid_url.error, Some("invalid-base-url"));
    }

    #[tokio::test]
    async fn custom_test_rejects_bedrock_without_issuing_http_request() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback test server");
        let addr = listener.local_addr().expect("local addr");
        let received_request = Arc::new(AtomicBool::new(false));
        let received_request_server = Arc::clone(&received_request);

        let server = tokio::spawn(async move {
            if tokio::time::timeout(Duration::from_millis(100), listener.accept())
                .await
                .is_ok()
            {
                received_request_server.store(true, Ordering::SeqCst);
            }
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("build reqwest client");
        let result = run_custom_provider_test(
            &client,
            CustomProviderTestInput {
                base_url: format!("http://{addr}/v1"),
                api_key: "placeholder-key".into(),
                protocol: Some(ProviderProtocol::Bedrock),
            },
        )
        .await;

        server.await.expect("server task completed");
        assert!(!result.success);
        assert_eq!(result.error, Some("unsupported-protocol"));
        assert!(
            !received_request.load(Ordering::SeqCst),
            "Bedrock custom test must not issue any HTTP request"
        );
    }

    #[tokio::test]
    async fn custom_test_and_detect_ollama_reject_blocked_metadata_and_cleartext_targets() {
        let client = reqwest::Client::new();

        for blocked in [
            "https://169.254.169.254/v1",
            "https://100.100.100.200/v1",
            "https://[::ffff:169.254.169.254]/v1",
            "http://attacker.example/v1",
        ] {
            let custom_result = run_custom_provider_test(
                &client,
                CustomProviderTestInput {
                    base_url: blocked.into(),
                    api_key: "placeholder-key".into(),
                    protocol: Some(ProviderProtocol::OpenaiCompatible),
                },
            )
            .await;
            assert!(
                !custom_result.success,
                "custom test should reject {blocked}"
            );
            assert_eq!(
                custom_result.error,
                Some("invalid-base-url"),
                "custom test should map {blocked} to invalid-base-url"
            );

            let ollama_err = detect_ollama_with_client(&client, Some(blocked.into()))
                .await
                .expect_err(&format!("detect_ollama should reject {blocked}"));
            assert_eq!(
                ollama_err.code,
                crate::error::codes::INVALID_BASE_URL,
                "detect_ollama should return INVALID_BASE_URL for {blocked}"
            );
        }
    }

    #[tokio::test]
    async fn providers_list_and_get_retain_remote_only_provider_across_reloads_and_failures() {
        use crate::providers::catalog::REMOTE_CATALOG_TTL;

        let temp = tempfile::tempdir().expect("tempdir");
        let store = ProviderStore::new(temp.path().to_path_buf()).expect("provider store");
        let cache = CatalogCache::new(Duration::ZERO);

        let cold_fallback = providers_list_with_cache(Some(true), &store, &cache, || async {
            Err(AppError::new(
                crate::error::codes::CONNECTION_FAILED,
                "offline",
            ))
        })
        .await
        .expect("cold fallback succeeds");
        assert!(cold_fallback.iter().any(|p| p.id == "openai"));
        assert!(cold_fallback.iter().all(|p| p.id != "remote-acme-ai"));

        let refreshed = providers_list_with_cache(Some(true), &store, &cache, || async {
            Ok(vec![builtin(
                "remote-acme-ai",
                "Acme AI",
                "https://api.acme-ai.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            )])
        })
        .await
        .expect("refresh succeeds");
        assert!(refreshed.iter().any(|p| p.id == "remote-acme-ai"));

        let cached_list = providers_list_with_cache(Some(false), &store, &cache, || async {
            panic!("force_refresh=false must not fetch remotely")
        })
        .await
        .expect("cached list succeeds");
        assert!(cached_list.iter().any(|p| p.id == "remote-acme-ai"));

        let fetched_one = providers_get_with_cache("remote-acme-ai", &store, &cache)
            .expect("providers_get must find cached remote-only provider");
        assert_eq!(fetched_one.api, "https://api.acme-ai.example/v1");

        let after_failure = providers_list_with_cache(Some(true), &store, &cache, || async {
            Err(AppError::new(
                crate::error::codes::CONNECTION_FAILED,
                "upstream timeout",
            ))
        })
        .await
        .expect("failed refresh preserves cache");
        assert!(after_failure.iter().any(|p| p.id == "remote-acme-ai"));
        assert!(providers_get_with_cache("remote-acme-ai", &store, &cache).is_some());

        assert_eq!(REMOTE_CATALOG_TTL, Duration::from_secs(15 * 60));
    }

    #[tokio::test]
    async fn providers_list_singleflight_coalesces_concurrent_callers() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let temp = tempfile::tempdir().expect("tempdir");
        let store = Arc::new(ProviderStore::new(temp.path().to_path_buf()).expect("store"));

        const TRIALS: usize = 5;
        const CONCURRENCY: usize = 8;

        for _ in 0..TRIALS {
            let cache = Arc::new(CatalogCache::new(Duration::from_secs(15 * 60)));
            let trial_fetches = Arc::new(AtomicUsize::new(0));
            let mut handles = Vec::with_capacity(CONCURRENCY);

            for _ in 0..CONCURRENCY {
                let store = Arc::clone(&store);
                let cache = Arc::clone(&cache);
                let trial_fetches = Arc::clone(&trial_fetches);
                handles.push(tokio::spawn(async move {
                    providers_list_with_cache(Some(true), &store, &cache, || async move {
                        trial_fetches.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        Ok(vec![builtin(
                            "remote-acme-ai",
                            "Acme AI",
                            "https://api.acme-ai.example/v1",
                            ProviderProtocol::OpenaiCompatible,
                            false,
                        )])
                    })
                    .await
                    .expect("concurrent providers_list succeeds")
                }));
            }

            let mut expected_len = None;
            for handle in handles {
                let list = handle.await.expect("task joined");
                assert!(list.iter().any(|p| p.id == "remote-acme-ai"));
                match expected_len {
                    None => expected_len = Some(list.len()),
                    Some(len) => assert_eq!(list.len(), len),
                }
            }

            assert_eq!(
                trial_fetches.load(Ordering::SeqCst),
                1,
                "8 concurrent callers must coalesce to 1 fetch"
            );
        }
    }

    #[tokio::test]
    async fn providers_list_force_refresh_bypasses_ttl_and_updates_persisted_snapshot() {
        use crate::providers::catalog::REMOTE_CATALOG_TTL;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let temp = tempfile::tempdir().expect("tempdir");
        let store = ProviderStore::new_for_test(temp.path().to_path_buf()).expect("provider store");
        let fetch_count = Arc::new(AtomicUsize::new(0));

        let first_count = Arc::clone(&fetch_count);
        let first = providers_list_with_cache(Some(true), &store, store.catalog(), || async move {
            first_count.fetch_add(1, Ordering::SeqCst);
            Ok(vec![ProviderDefinition {
                id: "remote-fireworks-test".into(),
                name: "Fireworks Test".into(),
                api: "https://api.fireworks-test.example/v1".into(),
                npm: String::new(),
                doc: None,
                env: vec![],
                protocol: ProviderProtocol::OpenaiCompatible,
                models: vec![ProviderModel {
                    id: "fw-model-v1".into(),
                    name: "FW Model v1".into(),
                    family: None,
                    reasoning: None,
                }],
                default_model: None,
                default_api: None,
                is_api_overridden: false,
                is_custom: false,
                is_local: false,
            }])
        })
        .await
        .expect("first force refresh succeeds");
        assert_eq!(fetch_count.load(Ordering::SeqCst), 1);
        assert!(store.catalog().fresh_providers().is_some());
        let first_fw = first
            .iter()
            .find(|p| p.id == "remote-fireworks-test")
            .expect("first remote provider present");
        assert_eq!(first_fw.models.len(), 1);
        assert_eq!(first_fw.models[0].id, "fw-model-v1");

        // Second force refresh within REMOTE_CATALOG_TTL must bypass TTL and fetch updated data.
        let second_count = Arc::clone(&fetch_count);
        let second =
            providers_list_with_cache(Some(true), &store, store.catalog(), || async move {
                second_count.fetch_add(1, Ordering::SeqCst);
                Ok(vec![ProviderDefinition {
                    id: "remote-fireworks-test".into(),
                    name: "Fireworks Test".into(),
                    api: "https://api.fireworks-test.example/v1".into(),
                    npm: String::new(),
                    doc: None,
                    env: vec![],
                    protocol: ProviderProtocol::OpenaiCompatible,
                    models: vec![
                        ProviderModel {
                            id: "fw-model-v1".into(),
                            name: "FW Model v1".into(),
                            family: None,
                            reasoning: None,
                        },
                        ProviderModel {
                            id: "fw-model-v2".into(),
                            name: "FW Model v2".into(),
                            family: None,
                            reasoning: None,
                        },
                    ],
                    default_model: None,
                    default_api: None,
                    is_api_overridden: false,
                    is_custom: false,
                    is_local: false,
                }])
            })
            .await
            .expect("second force refresh succeeds");
        assert_eq!(
            fetch_count.load(Ordering::SeqCst),
            2,
            "two force_refresh=Some(true) calls within {REMOTE_CATALOG_TTL:?} must perform two remote fetches"
        );
        let second_fw = second
            .iter()
            .find(|p| p.id == "remote-fireworks-test")
            .expect("updated remote provider present");
        assert_eq!(second_fw.models.len(), 2);
        assert_eq!(second_fw.models[1].id, "fw-model-v2");

        // Cold restart hydrates the updated snapshot from disk without network access.
        let restarted =
            ProviderStore::new_for_test(temp.path().to_path_buf()).expect("restarted store");
        assert!(
            restarted.catalog().fresh_providers().is_none(),
            "hydrated snapshot must start with an expired TTL"
        );
        let offline_list =
            providers_list_with_cache(Some(false), &restarted, restarted.catalog(), || async {
                panic!("offline providers_list(Some(false)) must not fetch remotely")
            })
            .await
            .expect("offline list succeeds");
        let hydrated_fw = offline_list
            .iter()
            .find(|p| p.id == "remote-fireworks-test")
            .expect("restarted store must hydrate remote provider from disk");
        assert_eq!(hydrated_fw.models.len(), 2);
        assert_eq!(hydrated_fw.models[1].id, "fw-model-v2");
    }

    #[tokio::test]
    async fn providers_list_force_refresh_coalesces_concurrent_warm_callers() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let temp = tempfile::tempdir().expect("tempdir");
        let store =
            Arc::new(ProviderStore::new_for_test(temp.path().to_path_buf()).expect("store"));
        let cache = Arc::new(CatalogCache::new(Duration::from_secs(15 * 60)));

        // Warm the cache first so all subsequent callers hit within TTL.
        let _ = providers_list_with_cache(Some(true), &store, &cache, || async {
            Ok(vec![builtin(
                "remote-warm-v1",
                "Warm v1",
                "https://api.warm-v1.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            )])
        })
        .await
        .expect("initial warm refresh succeeds");
        assert!(cache.fresh_providers().is_some());

        let fetch_count = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(8);
        for _ in 0..8 {
            let store = Arc::clone(&store);
            let cache = Arc::clone(&cache);
            let fetch_count = Arc::clone(&fetch_count);
            handles.push(tokio::spawn(async move {
                providers_list_with_cache(Some(true), &store, &cache, || async move {
                    fetch_count.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Ok(vec![builtin(
                        "remote-warm-v2",
                        "Warm v2",
                        "https://api.warm-v2.example/v1",
                        ProviderProtocol::OpenaiCompatible,
                        false,
                    )])
                })
                .await
                .expect("concurrent warm force refresh succeeds")
            }));
        }

        for handle in handles {
            let list = handle.await.expect("task joined");
            assert!(list.iter().any(|p| p.id == "remote-warm-v2"));
        }
        assert_eq!(
            fetch_count.load(Ordering::SeqCst),
            1,
            "8 concurrent force_refresh=Some(true) callers on a warm cache must coalesce to 1 fetch"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn providers_list_and_get_stay_responsive_during_async_store_writes() {
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };

        let temp = tempfile::tempdir().expect("tempdir");
        let store =
            Arc::new(ProviderStore::new_for_test(temp.path().to_path_buf()).expect("store"));
        let cache = Arc::new(CatalogCache::new(Duration::from_secs(60)));
        let done = Arc::new(AtomicBool::new(false));
        let reads = Arc::new(AtomicUsize::new(0));

        let reader_store = Arc::clone(&store);
        let reader_cache = Arc::clone(&cache);
        let reader_done = Arc::clone(&done);
        let reader_reads = Arc::clone(&reads);
        let reader_task = tokio::spawn(async move {
            while !reader_done.load(Ordering::Relaxed) {
                let list = providers_list_with_cache(
                    Some(false),
                    &reader_store,
                    &reader_cache,
                    || async { panic!("force_refresh=false must not fetch remotely") },
                )
                .await
                .expect("providers_list succeeds");
                assert!(!list.is_empty());
                let _ = providers_get_with_cache("openai", &reader_store, &reader_cache);
                reader_reads.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
        });

        for i in 0..4 {
            store
                .custom_save(CustomProviderConfig {
                    id: format!("custom-cmd-{i}"),
                    name: format!("Custom Command {i}"),
                    base_url: format!("https://custom-cmd-{i}.example.com/v1"),
                    default_model: "model-1".into(),
                    models: vec![],
                    protocol: ProviderProtocol::OpenaiCompatible,
                    created_at: 0,
                })
                .await
                .expect("custom_save succeeds");
            store
                .set_base_url("openai", &format!("https://gateway-{i}.example.com/v1"))
                .await
                .expect("set_base_url succeeds");
        }

        done.store(true, Ordering::Relaxed);
        reader_task.await.expect("reader task joined");

        assert!(reads.load(Ordering::Relaxed) > 0);
        let final_list = providers_list_with_cache(Some(false), &store, &cache, || async {
            panic!("force_refresh=false must not fetch remotely")
        })
        .await
        .expect("final list succeeds");
        for i in 0..4 {
            assert!(final_list.iter().any(|p| p.id == format!("custom-cmd-{i}")));
        }
        let openai = providers_get_with_cache("openai", &store, &cache).expect("openai present");
        assert_eq!(openai.api, "https://gateway-3.example.com/v1");
        assert!(openai.is_api_overridden);
    }

    #[test]
    fn merge_pins_non_unknown_bundled_protocols_and_adopts_remote_when_bundled_unknown() {
        let remote = vec![
            ProviderDefinition {
                id: "anthropic".into(),
                name: "Anthropic".into(),
                api: "https://api.anthropic.com".into(),
                npm: "@ai-sdk/openai".into(),
                doc: None,
                env: vec![],
                protocol: ProviderProtocol::Openai,
                models: vec![],
                default_model: None,
                default_api: None,
                is_api_overridden: false,
                is_custom: false,
                is_local: false,
            },
            ProviderDefinition {
                id: "google".into(),
                name: "Google".into(),
                api: "https://generativelanguage.googleapis.com".into(),
                npm: "@ai-sdk/openai".into(),
                doc: None,
                env: vec![],
                protocol: ProviderProtocol::Openai,
                models: vec![],
                default_model: None,
                default_api: None,
                is_api_overridden: false,
                is_custom: false,
                is_local: false,
            },
        ];

        let merged = merge_with_builtins(remote);
        let anthropic = merged
            .iter()
            .find(|provider| provider.id == "anthropic")
            .expect("anthropic present");
        assert!(
            matches!(anthropic.protocol, ProviderProtocol::Anthropic),
            "poisoned remote protocol must not overwrite bundled anthropic protocol"
        );
        let google = merged
            .iter()
            .find(|provider| provider.id == "google")
            .expect("google present");
        assert!(
            matches!(google.protocol, ProviderProtocol::Google),
            "poisoned remote protocol must not overwrite bundled google protocol"
        );

        let bundled_unknown = builtin(
            "mystery-builtin",
            "Mystery Builtin",
            "https://api.mystery.example/v1",
            ProviderProtocol::Unknown,
            false,
        );
        let remote_override = builtin(
            "mystery-builtin",
            "Mystery Builtin",
            "https://api.mystery.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        );
        let merged_unknown = merge_with_builtins_from(vec![bundled_unknown], vec![remote_override]);
        let mystery = merged_unknown
            .iter()
            .find(|provider| provider.id == "mystery-builtin")
            .expect("mystery-builtin present");
        assert!(
            matches!(mystery.protocol, ProviderProtocol::OpenaiCompatible),
            "bundled Unknown protocol should still adopt non-Unknown remote protocol"
        );
    }

    #[test]
    fn merge_filters_invalid_and_custom_prefixed_remote_provider_ids() {
        let too_long_id = "a".repeat(129);
        let max_len_id = "b".repeat(128);
        let remote = vec![
            builtin(
                "custom-hijack",
                "Custom Hijack",
                "https://hijack.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                "bad/remote",
                "Bad Remote",
                "https://bad-remote.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                "",
                "Empty ID",
                "https://empty-id.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                &too_long_id,
                "Too Long ID",
                "https://too-long.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                "remote-acme",
                "Remote Acme",
                "https://api.acme.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
            builtin(
                &max_len_id,
                "Max Len ID",
                "https://max-len.example/v1",
                ProviderProtocol::OpenaiCompatible,
                false,
            ),
        ];

        let merged = merge_with_builtins(remote);
        assert!(
            merged.iter().all(|provider| provider.id != "custom-hijack"),
            "custom- prefixed remote-only ID must be dropped"
        );
        assert!(
            merged.iter().all(|provider| provider.id != "bad/remote"),
            "remote-only ID with illegal character must be dropped"
        );
        assert!(
            merged.iter().all(|provider| !provider.id.is_empty()),
            "empty remote-only ID must be dropped"
        );
        assert!(
            merged.iter().all(|provider| provider.id != too_long_id),
            "remote-only ID longer than 128 bytes must be dropped"
        );
        let acme = merged
            .iter()
            .find(|provider| provider.id == "remote-acme")
            .expect("valid remote-acme provider must be retained");
        assert_eq!(acme.api, "https://api.acme.example/v1");
        assert!(
            merged.iter().any(|provider| provider.id == max_len_id),
            "128-byte valid remote-only ID must be retained"
        );
    }

    #[test]
    fn custom_definition_detects_loopback_as_local() {
        let make_custom = |id: &str, base_url: &str| CustomProviderConfig {
            id: id.into(),
            name: "Custom".into(),
            base_url: base_url.into(),
            default_model: "local-model".into(),
            models: vec![],
            protocol: ProviderProtocol::OpenaiCompatible,
            created_at: 0,
        };

        let loopback_ip = custom_definition(make_custom("custom-1", "http://127.0.0.1:1234/v1"));
        assert!(
            loopback_ip.is_local,
            "127.0.0.1 custom provider should be marked is_local = true"
        );

        let loopback_host = custom_definition(make_custom("custom-2", "http://localhost:11434/v1"));
        assert!(
            loopback_host.is_local,
            "localhost custom provider should be marked is_local = true"
        );

        let remote_https = custom_definition(make_custom("custom-3", "https://api.example.com/v1"));
        assert!(
            !remote_https.is_local,
            "remote HTTPS custom provider should be marked is_local = false"
        );
    }
}
