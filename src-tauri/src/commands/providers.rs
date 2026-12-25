use crate::{
    error::{AppError, AppResult},
    providers::{
        catalog::{builtin_provider, builtin_providers},
        store::{
            validate_base_url, AuthStatus, CustomProviderConfig, ProviderDefinition, ProviderModel,
            ProviderProtocol,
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
    let mut providers = if force_refresh.unwrap_or(false) {
        match fetch_models_dev(&state.providers.client).await {
            Ok(providers) if !providers.is_empty() => merge_with_builtins(providers),
            _ => builtin_providers(),
        }
    } else {
        builtin_providers()
    };
    providers.extend(
        state
            .providers
            .custom_list()
            .into_iter()
            .map(custom_definition),
    );
    for provider in &mut providers {
        apply_base_url_override(provider, state.providers.base_url(&provider.id));
    }
    Ok(providers)
}

#[tauri::command]
pub async fn providers_get(
    provider_id: String,
    state: State<'_, AppState>,
) -> AppResult<Option<ProviderDefinition>> {
    let mut provider = if let Some(custom) = state.providers.custom_get(&provider_id) {
        Some(custom_definition(custom))
    } else {
        builtin_provider(&provider_id).cloned()
    };
    if let Some(ref mut definition) = provider {
        apply_base_url_override(definition, state.providers.base_url(&definition.id));
    }
    Ok(provider)
}

#[tauri::command]
pub async fn providers_detect_ollama(
    base_url: Option<String>,
    state: State<'_, AppState>,
) -> AppResult<ProviderDefinition> {
    let base_url = validate_base_url(base_url.as_deref().unwrap_or("http://127.0.0.1:11434/v1"))?;
    let root = base_url.strip_suffix("/v1").unwrap_or(&base_url);
    let response = state
        .providers
        .client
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
        .set_base_url(&input.provider_id, &input.base_url)?;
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
    state.providers.custom_save(provider)
}

#[tauri::command]
pub async fn providers_custom_delete(id: String, state: State<'_, AppState>) -> AppResult<bool> {
    state.providers.custom_delete(&id)
}

#[tauri::command]
pub async fn providers_custom_test(
    input: CustomProviderTestInput,
    state: State<'_, AppState>,
) -> AppResult<CustomProviderTestResult> {
    // D3: an empty key used to be sent as an empty Bearer and surface as a
    // misleading 401 "unauthorized". Report the actual problem so the UI can
    // point the user at the API-key field.
    if input.api_key.trim().is_empty() {
        return Ok(CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some("missing-api-key"),
        });
    }
    // wps_03 D3: validation failures (malformed URL, embedded credentials,
    // non-HTTPS URL) must land in the result payload so the UI can highlight
    // the URL field, instead of propagating as a generic command error.
    let base_url = match validate_base_url(&input.base_url) {
        Ok(base_url) => base_url,
        Err(_) => {
            return Ok(CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("invalid-base-url"),
            })
        }
    };
    let protocol = resolve_test_protocol(&base_url, input.protocol.as_ref());
    let (url, request) = match protocol {
        ProviderProtocol::Anthropic => {
            let root = base_url.trim_end_matches('/');
            let url = if root.ends_with("/v1") {
                format!("{root}/models")
            } else {
                format!("{root}/v1/models")
            };
            let request = state
                .providers
                .client
                .get(&url)
                .header("x-api-key", input.api_key.trim())
                .header("anthropic-version", "2023-06-01");
            (url, request)
        }
        ProviderProtocol::Google => {
            let root = base_url.trim_end_matches('/');
            let url = if root.ends_with("/v1") || root.ends_with("/v1beta") {
                format!("{root}/models")
            } else {
                format!("{root}/v1beta/models")
            };
            let request = state
                .providers
                .client
                .get(&url)
                .header("x-goog-api-key", input.api_key.trim());
            (url, request)
        }
        _ => {
            let url = format!("{}/models", base_url.trim_end_matches('/'));
            let request = state
                .providers
                .client
                .get(&url)
                .bearer_auth(input.api_key.trim());
            (url, request)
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
            return Ok(CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("connection-failed"),
            })
        }
    };
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Ok(CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some("unauthorized"),
        });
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
        return Ok(CustomProviderTestResult {
            success: false,
            models: vec![],
            error: Some(error_code),
        });
    }
    let value = match crate::agents::provider::read_bounded_json(response).await {
        Ok(value) => value,
        Err(_) => {
            return Ok(CustomProviderTestResult {
                success: false,
                models: vec![],
                error: Some("connection-failed"),
            })
        }
    };
    let models = parse_test_models(&protocol, &value);
    let success = !models.is_empty();
    Ok(CustomProviderTestResult {
        success,
        models,
        error: (!success).then_some("no-models"),
    })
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
        is_local: false,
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
    let payload: HashMap<String, Value> = serde_json::from_value(catalog).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_PROVIDER_RESPONSE,
            format!("models.dev catalog returned invalid JSON: {error}"),
        )
    })?;
    let mut providers = Vec::with_capacity(payload.len());
    for (id, provider) in payload {
        let api = provider["api"].as_str().unwrap_or_default();
        if api.is_empty() {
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

fn merge_with_builtins(remote: Vec<ProviderDefinition>) -> Vec<ProviderDefinition> {
    let mut providers: HashMap<String, ProviderDefinition> = builtin_providers()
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
            if provider.models.is_empty() {
                provider.models.clone_from(&bundled.models);
            }
            // models.dev does not tag local providers; without this, refreshing the
            // catalog would overwrite the bundled `is_local: true` (e.g. Ollama)
            // with `false` and desync the local-provider UX. Keep the most-local flag.
            provider.is_local |= bundled.is_local;
        } else {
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
    let default_api = provider
        .default_api
        .get_or_insert_with(|| provider.api.clone())
        .clone();
    if let Some(override_url) = override_url {
        provider.api = override_url;
        provider.is_api_overridden = true;
    } else {
        provider.api = default_api;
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
}
