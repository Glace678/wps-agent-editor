use crate::{
    error::{AppError, AppResult},
    state::{
        atomic_write_json, new_recovery_notices, read_versioned_json, RecoveryNotices,
        DATA_SCHEMA_VERSION,
    },
};
use parking_lot::RwLock;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::Duration,
};
use url::Url;
use uuid::Uuid;

const KEYRING_SERVICE: &str = "com.officeagentic.editor.providers";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ProviderModel {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub reasoning: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "kebab-case")]
pub enum ProviderProtocol {
    OpenaiCompatible,
    Openai,
    Anthropic,
    Google,
    Bedrock,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefinition {
    pub id: String,
    pub name: String,
    pub api: String,
    #[serde(default)]
    pub npm: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub doc: Option<String>,
    #[serde(default)]
    pub env: Vec<String>,
    pub protocol: ProviderProtocol,
    #[serde(default)]
    pub models: Vec<ProviderModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub default_api: Option<String>,
    #[serde(default)]
    pub is_api_overridden: bool,
    #[serde(default)]
    pub is_custom: bool,
    #[serde(default)]
    pub is_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderConfig {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub default_model: String,
    #[serde(default)]
    pub models: Vec<ProviderModel>,
    pub protocol: ProviderProtocol,
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomProviderFile {
    version: u32,
    #[serde(default)]
    providers: Vec<CustomProviderConfig>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaseUrlFile {
    version: u32,
    #[serde(default, alias = "providers")]
    overrides: HashMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialIndexFile {
    version: u32,
    #[serde(default)]
    providers: HashSet<String>,
}

impl Default for CustomProviderFile {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            providers: Vec::new(),
        }
    }
}

impl Default for BaseUrlFile {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            overrides: HashMap::new(),
        }
    }
}

impl Default for CredentialIndexFile {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            providers: HashSet::new(),
        }
    }
}

struct CredentialIndexState {
    providers: HashSet<String>,
    revisions: HashMap<String, u64>,
    next_revision: u64,
}

impl CredentialIndexState {
    fn new(providers: HashSet<String>) -> Self {
        Self {
            providers,
            revisions: HashMap::new(),
            next_revision: 0,
        }
    }

    fn snapshot(&self) -> (HashSet<String>, HashMap<String, u64>) {
        let revisions = self
            .providers
            .iter()
            .map(|id| (id.clone(), self.revisions.get(id).copied().unwrap_or(0)))
            .collect();
        (self.providers.clone(), revisions)
    }

    fn record_mutation(&mut self, provider_id: &str) {
        self.next_revision = self.next_revision.wrapping_add(1);
        self.revisions
            .insert(provider_id.to_owned(), self.next_revision);
    }

    fn merged_after_reconcile(
        &self,
        snapshot: &HashSet<String>,
        snapshot_revisions: &HashMap<String, u64>,
        configured: &HashSet<String>,
    ) -> HashSet<String> {
        let mut next = self.providers.clone();
        for stale_id in snapshot.difference(configured) {
            let expected = snapshot_revisions.get(stale_id).copied().unwrap_or(0);
            let current = self.revisions.get(stale_id).copied().unwrap_or(0);
            if current == expected {
                next.remove(stale_id);
            }
        }
        next
    }
}

pub struct ProviderStore {
    pub client: Client,
    custom_path: PathBuf,
    base_url_path: PathBuf,
    credential_index_path: PathBuf,
    custom: RwLock<Vec<CustomProviderConfig>>,
    base_urls: RwLock<HashMap<String, String>>,
    credential_index: RwLock<CredentialIndexState>,
    api_key_cache: RwLock<HashMap<String, String>>,
}

impl ProviderStore {
    pub fn new(app_data_dir: PathBuf) -> AppResult<Self> {
        Self::new_with_recovery(app_data_dir, new_recovery_notices())
    }

    pub fn new_with_recovery(app_data_dir: PathBuf, notices: RecoveryNotices) -> AppResult<Self> {
        let custom_path = app_data_dir.join("custom-providers.json");
        let base_url_path = app_data_dir.join("provider-base-urls.json");
        let credential_index_path = app_data_dir.join("credential-index.json");
        let custom: CustomProviderFile =
            read_versioned_json(&custom_path, "custom provider", &notices)?;
        let base_urls: BaseUrlFile =
            read_versioned_json(&base_url_path, "provider base URL", &notices)?;
        let credentials: CredentialIndexFile =
            read_versioned_json(&credential_index_path, "credential index", &notices)?;
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            // No whole-request timeout: it killed legitimate long SSE streams
            // (agent runs well past 60s). Streaming runs enforce an IDLE timeout
            // on each chunk; bounded JSON call sites set a per-request timeout
            // (wps_06 A1).
            // Provider endpoints must never redirect: following one would resend
            // the bearer credential to the new target (wps_06 N-3).
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("Office-Agentic/2.0")
            .build()?;
        Ok(Self {
            client,
            custom_path,
            base_url_path,
            credential_index_path,
            custom: RwLock::new(custom.providers),
            base_urls: RwLock::new(base_urls.overrides),
            credential_index: RwLock::new(CredentialIndexState::new(credentials.providers)),
            api_key_cache: RwLock::new(HashMap::new()),
        })
    }

    pub fn custom_list(&self) -> Vec<CustomProviderConfig> {
        self.custom.read().clone()
    }

    pub fn custom_save(
        &self,
        mut provider: CustomProviderConfig,
    ) -> AppResult<CustomProviderConfig> {
        provider.name = provider.name.trim().to_owned();
        provider.base_url = validate_base_url(&provider.base_url)?;
        provider.default_model = provider.default_model.trim().to_owned();
        if provider.name.is_empty() || provider.default_model.is_empty() {
            return Err(AppError::invalid(
                "Provider name and default model are required",
            ));
        }
        if provider.id.is_empty() {
            provider.id = format!("custom-{}", Uuid::new_v4());
        }
        if !provider.id.starts_with("custom-") {
            return Err(AppError::invalid(
                "Custom provider id must start with custom-",
            ));
        }
        if provider.created_at == 0 {
            provider.created_at = unix_millis();
        }
        let mut providers = self.custom.write();
        let mut candidate = providers.clone();
        if let Some(existing) = candidate.iter_mut().find(|item| item.id == provider.id) {
            *existing = provider.clone();
        } else {
            candidate.push(provider.clone());
        }
        self.persist_custom(&candidate)?;
        *providers = candidate;
        Ok(provider)
    }

    pub fn custom_delete(&self, id: &str) -> AppResult<bool> {
        let mut providers = self.custom.write();
        let mut candidate = providers.clone();
        let original_len = candidate.len();
        candidate.retain(|provider| provider.id != id);
        let removed = candidate.len() != original_len;
        if removed {
            // Persist the custom-provider list before mutating memory so an I/O
            // error never desyncs memory from disk, then drop the custom write
            // guard before clearing any base-url override.
            self.persist_custom(&candidate)?;
            *providers = candidate;
            drop(providers);
            self.set_base_url(id, "")?;
        }
        Ok(removed)
    }

    pub fn custom_get(&self, id: &str) -> Option<CustomProviderConfig> {
        self.custom
            .read()
            .iter()
            .find(|provider| provider.id == id)
            .cloned()
    }

    pub fn set_base_url(&self, provider_id: &str, base_url: &str) -> AppResult<String> {
        let normalized = if base_url.trim().is_empty() {
            String::new()
        } else {
            validate_base_url(base_url)?
        };
        let mut overrides = self.base_urls.write();
        let mut candidate = overrides.clone();
        if normalized.is_empty() {
            candidate.remove(provider_id);
        } else {
            candidate.insert(provider_id.to_owned(), normalized.clone());
        }
        atomic_write_json(
            &self.base_url_path,
            &BaseUrlFile {
                version: DATA_SCHEMA_VERSION,
                overrides: candidate.clone(),
            },
        )?;
        *overrides = candidate;
        Ok(normalized)
    }

    pub fn base_url(&self, provider_id: &str) -> Option<String> {
        self.base_urls.read().get(provider_id).cloned()
    }

    pub async fn auth_status(&self) -> AppResult<HashMap<String, AuthStatus>> {
        let (indexed, snapshot_revisions) = self.credential_index.read().snapshot();
        // keyring lookups are blocking system calls (the OS credential store can be slow);
        // run them on the blocking thread pool instead of a tokio worker. Clone the snapshot
        // for the closure so `indexed` itself stays available for the post-await reconciliation.
        let indexed_for_blocking = indexed.clone();
        let configured = tokio::task::spawn_blocking(move || -> AppResult<HashSet<String>> {
            reconcile_credential_index(&indexed_for_blocking, |provider_id| {
                let entry = keyring::Entry::new(KEYRING_SERVICE, provider_id)?;
                match entry.get_password() {
                    Ok(secret) => Ok(!secret.is_empty()),
                    Err(keyring::Error::NoEntry) => Ok(false),
                    Err(error) => Err(error.into()),
                }
            })
        })
        .await
        .map_err(|_| AppError::internal("credential store task panicked"))??;
        let current = if configured != indexed {
            let mut index = self.credential_index.write();
            let candidate =
                index.merged_after_reconcile(&indexed, &snapshot_revisions, &configured);
            let removed_ids = index
                .providers
                .difference(&candidate)
                .cloned()
                .collect::<Vec<_>>();
            if candidate != index.providers {
                self.persist_credential_index(&candidate)?;
                index.providers = candidate;
            }
            let current = index.providers.clone();
            drop(index);
            if !removed_ids.is_empty() {
                let mut cache = self.api_key_cache.write();
                for stale_id in removed_ids {
                    cache.remove(&stale_id);
                }
            }
            current
        } else {
            self.credential_index.read().providers.clone()
        };
        Ok(current
            .iter()
            .map(|id| {
                (
                    id.clone(),
                    AuthStatus {
                        configured: true,
                        auth_type: AuthType::Api,
                    },
                )
            })
            .collect())
    }

    pub async fn set_api_key(&self, provider_id: &str, api_key: &str) -> AppResult<()> {
        let provider_id = validate_provider_id(provider_id)?;
        let api_key = api_key.trim();
        if api_key.is_empty() {
            return Err(AppError::invalid("API key cannot be empty"));
        }
        let provider_id = provider_id.to_owned();
        let api_key = api_key.to_owned();
        let cached_api_key = api_key.clone();
        // Blocking keyring FFI on the blocking pool: read the previous secret, then write the
        // new one. We return `previous` so a later index-persist failure can roll the credential
        // back. Clone `provider_id` for the closure so the original stays usable for the index.
        let blocking_provider_id = provider_id.clone();
        let previous = tokio::task::spawn_blocking(move || -> AppResult<Option<String>> {
            let entry = keyring::Entry::new(KEYRING_SERVICE, &blocking_provider_id)?;
            let previous = match entry.get_password() {
                Ok(value) => Some(value),
                Err(keyring::Error::NoEntry) => None,
                Err(error) => return Err(error.into()),
            };
            entry.set_password(&api_key)?;
            Ok(previous)
        })
        .await
        .map_err(|_| AppError::internal("credential store task panicked"))??;

        // Lock scope ends here so the parking_lot write guard (non-Send) is never held across
        // the rollback `await` below. Persist-success commits the index inside the lock; on
        // failure the index is left unchanged and the error is carried out for rollback.
        let rollback: Option<AppError> = {
            let mut index = self.credential_index.write();
            let mut candidate = index.providers.clone();
            candidate.insert(provider_id.to_owned());
            match self.persist_credential_index(&candidate) {
                Ok(()) => {
                    index.providers = candidate;
                    index.record_mutation(&provider_id);
                    None
                }
                Err(error) => Some(error),
            }
        };
        if let Some(error) = rollback {
            self.api_key_cache.write().remove(&provider_id);
            let pid = provider_id.clone();
            let prev = previous.clone();
            // wps_10 D1: a failed rollback means the on-disk index (no key) and
            // the OS credential store (new key retained) disagree. Log loudly —
            // only the provider id and keyring error string are emitted, never
            // any secret material.
            let rollback_outcome = tokio::task::spawn_blocking(move || -> AppResult<()> {
                let entry = keyring::Entry::new(KEYRING_SERVICE, &pid)?;
                match prev {
                    Some(value) => entry.set_password(&value),
                    None => entry.delete_credential(),
                }
                .map_err(Into::into)
            })
            .await
            .map_err(|_| AppError::internal("credential store task panicked"))?;
            if let Err(rollback_error) = rollback_outcome {
                log::error!(
                    "set_api_key index persist failed for provider {provider_id} and credential \
                     rollback also failed; credential store may retain the new key while the \
                     index says unconfigured: {rollback_error}"
                );
                return Err(rollback_error);
            }
            return Err(error);
        }
        self.api_key_cache
            .write()
            .insert(provider_id, cached_api_key);
        Ok(())
    }

    pub async fn remove_api_key(&self, provider_id: &str) -> AppResult<()> {
        let provider_id = validate_provider_id(provider_id)?;
        let provider_id = provider_id.to_owned();
        // Blocking keyring FFI on the blocking pool: read the previous secret (for rollback),
        // then delete it. Clone `provider_id` for the closure so the original stays usable for
        // the credential index update below.
        let blocking_provider_id = provider_id.clone();
        let previous = tokio::task::spawn_blocking(move || -> AppResult<Option<String>> {
            let entry = keyring::Entry::new(KEYRING_SERVICE, &blocking_provider_id)?;
            let previous = match entry.get_password() {
                Ok(value) => Some(value),
                Err(keyring::Error::NoEntry) => None,
                Err(error) => return Err(error.into()),
            };
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(previous),
                Err(error) => Err(error.into()),
            }
        })
        .await
        .map_err(|_| AppError::internal("credential store task panicked"))??;

        // Lock scope ends here so the non-Send write guard is never held across the rollback
        // `await` below. Persist-success commits the index inside the lock; on failure the index
        // is left unchanged and the error is carried out.
        let rollback: Option<AppError> = {
            let mut index = self.credential_index.write();
            let mut candidate = index.providers.clone();
            candidate.remove(&provider_id);
            match self.persist_credential_index(&candidate) {
                Ok(()) => {
                    index.providers = candidate;
                    index.record_mutation(&provider_id);
                    None
                }
                Err(error) => Some(error),
            }
        };
        if let Some(error) = rollback {
            self.api_key_cache.write().remove(&provider_id);
            log::warn!(
                "credential index persist failed for provider {provider_id} after key deletion, \
                 attempting credential rollback: {error}"
            );
            // Roll the credential back if it existed before the delete.
            if let Some(value) = previous {
                let pid = provider_id.clone();
                let rollback_outcome = tokio::task::spawn_blocking(move || -> AppResult<()> {
                    let entry = keyring::Entry::new(KEYRING_SERVICE, &pid)?;
                    entry.set_password(&value).map_err(Into::into)
                })
                .await
                .map_err(|_| AppError::internal("credential store task panicked"))?;
                // wps_10 D1: a failed restore leaves the index claiming a key
                // that the OS store no longer holds; make that visible. Only
                // provider id and keyring error text are logged.
                if let Err(rollback_error) = rollback_outcome {
                    log::error!(
                        "remove_api_key index persist failed for provider {provider_id} and \
                         credential restore also failed; credential is gone but the index still \
                         lists it: {rollback_error}"
                    );
                    return Err(rollback_error);
                }
            } else {
                // There was no previous key to restore: the index (says configured) and the
                // OS store (no entry) now disagree until the next auth_status reconcile.
                log::error!(
                    "remove_api_key index persist failed for provider {provider_id} and no prior \
                     credential existed to restore; index and credential store are inconsistent"
                );
            }
            return Err(error);
        }
        self.api_key_cache.write().remove(&provider_id);
        Ok(())
    }

    pub async fn api_key(&self, provider_id: &str) -> AppResult<String> {
        let provider_id = validate_provider_id(provider_id)?.to_owned();
        if let Some(cached) = self.api_key_cache.read().get(&provider_id).cloned() {
            return Ok(cached);
        }
        // keyring get is a blocking system call; run it on the blocking thread pool so it
        // never stalls a tokio worker inside the async completion path.
        let blocking_provider_id = provider_id.clone();
        let secret = tokio::task::spawn_blocking(move || -> AppResult<String> {
            keyring::Entry::new(KEYRING_SERVICE, &blocking_provider_id)?
                .get_password()
                .map_err(Into::into)
        })
        .await
        .map_err(|_| AppError::internal("credential store task panicked"))??;
        self.api_key_cache
            .write()
            .insert(provider_id, secret.clone());
        Ok(secret)
    }

    fn persist_custom(&self, providers: &[CustomProviderConfig]) -> AppResult<()> {
        atomic_write_json(
            &self.custom_path,
            &CustomProviderFile {
                version: DATA_SCHEMA_VERSION,
                providers: providers.to_vec(),
            },
        )
    }

    fn persist_credential_index(&self, providers: &HashSet<String>) -> AppResult<()> {
        atomic_write_json(
            &self.credential_index_path,
            &CredentialIndexFile {
                version: DATA_SCHEMA_VERSION,
                providers: providers.clone(),
            },
        )
    }
}

fn reconcile_credential_index<F>(
    indexed: &HashSet<String>,
    mut credential_exists: F,
) -> AppResult<HashSet<String>>
where
    F: FnMut(&str) -> AppResult<bool>,
{
    let mut configured = HashSet::with_capacity(indexed.len());
    for provider_id in indexed {
        if credential_exists(provider_id)? {
            configured.insert(provider_id.clone());
        }
    }
    Ok(configured)
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub configured: bool,
    #[serde(rename = "type")]
    pub auth_type: AuthType,
}

/// Credential mechanism advertised by the host (wps_03 D8). Only API keys are
/// issued today, but the closed enum keeps an OAuth future typed on both sides
/// of the IPC boundary instead of as a free-form string.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "kebab-case")]
pub enum AuthType {
    Api,
    Oauth,
}

pub(crate) fn is_loopback_url(url: &Url) -> bool {
    matches!(
        url.host(),
        Some(url::Host::Domain(host)) if host.eq_ignore_ascii_case("localhost")
    ) || matches!(
        url.host(),
        Some(url::Host::Ipv4(ip)) if ip.is_loopback()
    ) || matches!(
        url.host(),
        Some(url::Host::Ipv6(ip)) if ip.is_loopback()
    )
}

pub(crate) fn is_loopback_base_url(value: &str) -> bool {
    Url::parse(value.trim())
        .map(|url| is_loopback_url(&url))
        .unwrap_or(false)
}

pub fn validate_base_url(value: &str) -> AppResult<String> {
    let mut url = Url::parse(value.trim())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(AppError::new(
            crate::error::codes::INVALID_BASE_URL,
            "Provider URLs cannot contain credentials",
        ));
    }
    let is_loopback = is_loopback_url(&url);
    if url.scheme() != "https" && !(url.scheme() == "http" && is_loopback) {
        return Err(AppError::new(
            crate::error::codes::INVALID_BASE_URL,
            "Provider URLs must use HTTPS; HTTP is allowed only for loopback hosts",
        ));
    }
    url.set_query(None);
    url.set_fragment(None);
    let normalized = url.as_str().trim_end_matches('/').to_owned();
    Ok(normalized)
}

fn validate_provider_id(value: &str) -> AppResult<&str> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 128
        || !value.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        })
    {
        return Err(AppError::invalid("Invalid provider id"));
    }
    Ok(value)
}

fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl From<keyring::Error> for AppError {
    fn from(error: keyring::Error) -> Self {
        match error {
            keyring::Error::NoEntry => AppError::new(
                crate::error::codes::CREDENTIAL_NOT_FOUND,
                "No API key is stored",
            ),
            _ => AppError::new(
                crate::error::codes::CREDENTIAL_STORE_FAILED,
                error.to_string(),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_allows_https_or_loopback_http() {
        assert!(validate_base_url("https://api.example.com/v1/").is_ok());
        assert!(validate_base_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(validate_base_url("http://[::1]:11434/v1").is_ok());
        assert!(validate_base_url("http://LOCALHOST:11434/v1").is_ok());
        assert!(validate_base_url("http://[fe80::1]:11434/v1").is_err());
        assert!(validate_base_url("http://api.example.com").is_err());
        assert!(validate_base_url("https://user:secret@api.example.com/v1").is_err());
    }

    #[test]
    fn credential_reconcile_preserves_concurrent_writes() {
        let mut state = CredentialIndexState::new(HashSet::from([
            "present".to_owned(),
            "stale".to_owned(),
            "rewritten".to_owned(),
        ]));
        let (snapshot, snapshot_revisions) = state.snapshot();

        // Simulate concurrent set_api_key calls while auth_status awaits keyring:
        // 1) brand new provider "added" inserted
        // 2) "rewritten" gets a fresh key saved
        state.providers.insert("added".to_owned());
        state.record_mutation("added");
        state.providers.insert("rewritten".to_owned());
        state.record_mutation("rewritten");

        // Reconcile only observed "present" as existing in keyring.
        let configured = HashSet::from(["present".to_owned()]);
        let merged = state.merged_after_reconcile(&snapshot, &snapshot_revisions, &configured);
        assert_eq!(
            merged,
            HashSet::from([
                "present".to_owned(),
                "added".to_owned(),
                "rewritten".to_owned(),
            ])
        );
    }

    #[test]
    fn credential_status_drops_stale_index_entries() {
        let indexed = HashSet::from(["present".to_owned(), "deleted".to_owned()]);
        let configured =
            reconcile_credential_index(&indexed, |provider_id| Ok(provider_id == "present"))
                .unwrap();
        assert_eq!(configured, HashSet::from(["present".to_owned()]));
    }

    #[test]
    fn credential_status_propagates_secure_store_failures() {
        let indexed = HashSet::from(["provider".to_owned()]);
        let error = reconcile_credential_index(&indexed, |_| {
            Err(AppError::new(
                crate::error::codes::CREDENTIAL_STORE_FAILED,
                "unavailable",
            ))
        })
        .unwrap_err();
        assert_eq!(error.code, "credential-store-failed");
    }

    #[test]
    fn custom_provider_store_rejects_unversioned_and_unknown_data() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("custom-providers.json");
        std::fs::write(&path, b"[]").unwrap();
        let notices = new_recovery_notices();
        let recovered: CustomProviderFile =
            read_versioned_json(&path, "custom provider", &notices).unwrap();
        assert!(recovered.providers.is_empty());
        assert_eq!(notices.lock()[0].action, "quarantined");

        std::fs::write(&path, br#"{"version":2,"providers":[]}"#).unwrap();
        assert_eq!(
            read_versioned_json::<CustomProviderFile>(
                &path,
                "custom provider",
                &new_recovery_notices(),
            )
            .err()
            .unwrap()
            .code,
            "unsupported-data-version"
        );
    }

    #[test]
    fn custom_provider_wire_uses_base_url_and_json_number_timestamp() {
        let value = serde_json::json!({
            "id": "custom-example",
            "name": "Example",
            "baseUrl": "https://api.example.com/v1",
            "defaultModel": "example-chat",
            "models": [],
            "protocol": "openai-compatible",
            "createdAt": 1_788_000_000_000_u64,
        });

        let provider: CustomProviderConfig = serde_json::from_value(value).unwrap();
        assert_eq!(provider.base_url, "https://api.example.com/v1");
        assert_eq!(provider.created_at, 1_788_000_000_000);

        let response = serde_json::to_value(provider).unwrap();
        assert_eq!(response["baseUrl"], "https://api.example.com/v1");
        assert!(response.get("baseURL").is_none());
        assert!(response["createdAt"].is_number());
    }
}
