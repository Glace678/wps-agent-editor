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

#[derive(Default)]
struct ApiKeyCacheState {
    entries: HashMap<String, String>,
    revisions: HashMap<String, u64>,
    next_revision: u64,
}

impl ApiKeyCacheState {
    fn get_with_revision(&self, provider_id: &str) -> (Option<String>, u64) {
        let cached = self.entries.get(provider_id).cloned();
        let revision = self.revisions.get(provider_id).copied().unwrap_or(0);
        (cached, revision)
    }

    fn bump_revision(&mut self, provider_id: &str) {
        self.next_revision = self.next_revision.wrapping_add(1);
        self.revisions
            .insert(provider_id.to_owned(), self.next_revision);
    }

    fn insert(&mut self, provider_id: String, secret: String) {
        self.bump_revision(&provider_id);
        self.entries.insert(provider_id, secret);
    }

    fn remove(&mut self, provider_id: &str) {
        self.bump_revision(provider_id);
        self.entries.remove(provider_id);
    }

    fn insert_if_revision_matches(
        &mut self,
        provider_id: String,
        expected_revision: u64,
        secret: String,
    ) -> bool {
        let current = self.revisions.get(&provider_id).copied().unwrap_or(0);
        if current == expected_revision {
            self.entries.insert(provider_id, secret);
            true
        } else {
            false
        }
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
    credential_index_write_lock: tokio::sync::Mutex<()>,
    api_key_cache: RwLock<ApiKeyCacheState>,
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
            credential_index_write_lock: tokio::sync::Mutex::new(()),
            api_key_cache: RwLock::new(ApiKeyCacheState::default()),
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
        if normalized.is_empty() {
            if !overrides.contains_key(provider_id) {
                return Ok(normalized);
            }
        } else if overrides.get(provider_id).map(String::as_str) == Some(normalized.as_str()) {
            return Ok(normalized);
        }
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
            let _write_guard = self.credential_index_write_lock.lock().await;
            let (candidate, removed_ids, needs_persist) = {
                let index = self.credential_index.read();
                let candidate =
                    index.merged_after_reconcile(&indexed, &snapshot_revisions, &configured);
                let removed_ids = index
                    .providers
                    .difference(&candidate)
                    .cloned()
                    .collect::<Vec<_>>();
                let needs_persist = candidate != index.providers;
                (candidate, removed_ids, needs_persist)
            };
            if needs_persist {
                self.persist_credential_index_async(candidate.clone())
                    .await?;
                let mut index = self.credential_index.write();
                index.providers = candidate.clone();
            }
            drop(_write_guard);
            if !removed_ids.is_empty() {
                let mut cache = self.api_key_cache.write();
                for stale_id in removed_ids {
                    cache.remove(&stale_id);
                }
            }
            candidate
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

        // Serialize index writes across async tasks without holding `credential_index`
        // across blocking disk flushes or the rollback `await` below. Persist-success
        // commits the index under a brief write lock; on failure the index is left
        // unchanged and the error is carried out for rollback.
        let rollback: Option<AppError> = {
            let _write_guard = self.credential_index_write_lock.lock().await;
            let mut candidate = self.credential_index.read().providers.clone();
            candidate.insert(provider_id.clone());
            match self.persist_credential_index_async(candidate.clone()).await {
                Ok(()) => {
                    let mut index = self.credential_index.write();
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

        // Serialize index writes across async tasks without holding `credential_index`
        // across blocking disk flushes or the rollback `await` below. Persist-success
        // commits the index under a brief write lock; on failure the index is left
        // unchanged and the error is carried out.
        let rollback: Option<AppError> = {
            let _write_guard = self.credential_index_write_lock.lock().await;
            let mut candidate = self.credential_index.read().providers.clone();
            candidate.remove(&provider_id);
            match self.persist_credential_index_async(candidate.clone()).await {
                Ok(()) => {
                    let mut index = self.credential_index.write();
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
        self.api_key_with_loader(provider_id, |blocking_provider_id| {
            keyring::Entry::new(KEYRING_SERVICE, &blocking_provider_id)?
                .get_password()
                .map_err(Into::into)
        })
        .await
    }

    async fn api_key_with_loader<F>(&self, provider_id: &str, loader: F) -> AppResult<String>
    where
        F: FnOnce(String) -> AppResult<String> + Send + 'static,
    {
        let provider_id = validate_provider_id(provider_id)?.to_owned();
        let (cached, observed_revision) = self.api_key_cache.read().get_with_revision(&provider_id);
        if let Some(cached) = cached {
            return Ok(cached);
        }
        // keyring get is a blocking system call; run it on the blocking thread pool so it
        // never stalls a tokio worker inside the async completion path.
        let blocking_provider_id = provider_id.clone();
        let secret = tokio::task::spawn_blocking(move || loader(blocking_provider_id))
            .await
            .map_err(|_| AppError::internal("credential store task panicked"))??;
        self.api_key_cache.write().insert_if_revision_matches(
            provider_id,
            observed_revision,
            secret.clone(),
        );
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

    async fn persist_credential_index_async(&self, providers: HashSet<String>) -> AppResult<()> {
        let path = self.credential_index_path.clone();
        tokio::task::spawn_blocking(move || {
            atomic_write_json(
                &path,
                &CredentialIndexFile {
                    version: DATA_SCHEMA_VERSION,
                    providers,
                },
            )
        })
        .await
        .map_err(|_| AppError::internal("credential index persist task panicked"))?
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

pub fn validate_base_url(value: &str) -> AppResult<String> {
    let mut url = Url::parse(value.trim())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(AppError::new(
            crate::error::codes::INVALID_BASE_URL,
            "Provider URLs cannot contain credentials",
        ));
    }
    let is_loopback = matches!(
        url.host(),
        Some(url::Host::Domain(host)) if host.eq_ignore_ascii_case("localhost")
    ) || matches!(
        url.host(),
        Some(url::Host::Ipv4(ip)) if ip.is_loopback()
    ) || matches!(
        url.host(),
        Some(url::Host::Ipv6(ip)) if ip.is_loopback()
    );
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

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_key_does_not_overwrite_concurrent_set_api_key() {
        let temp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(ProviderStore::new(temp.path().to_path_buf()).unwrap());

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();

        let store_for_read = std::sync::Arc::clone(&store);
        let read_task = tokio::spawn(async move {
            store_for_read
                .api_key_with_loader("openai", move |_| {
                    let _ = entered_tx.send(());
                    release_rx.recv().unwrap();
                    Ok("sk-old".to_owned())
                })
                .await
        });

        entered_rx.await.unwrap();
        store
            .api_key_cache
            .write()
            .insert("openai".to_owned(), "sk-new".to_owned());
        release_tx.send(()).unwrap();

        let in_flight_result = read_task.await.unwrap().unwrap();
        assert_eq!(in_flight_result, "sk-old");

        let cached_after = store
            .api_key_with_loader("openai", |_| panic!("expected cache hit with sk-new"))
            .await
            .unwrap();
        assert_eq!(cached_after, "sk-new");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_key_does_not_resurrect_concurrent_remove_api_key() {
        let temp = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(ProviderStore::new(temp.path().to_path_buf()).unwrap());

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();

        let store_for_read = std::sync::Arc::clone(&store);
        let read_task = tokio::spawn(async move {
            store_for_read
                .api_key_with_loader("openai", move |_| {
                    let _ = entered_tx.send(());
                    release_rx.recv().unwrap();
                    Ok("sk-old".to_owned())
                })
                .await
        });

        entered_rx.await.unwrap();
        store.api_key_cache.write().remove("openai");
        release_tx.send(()).unwrap();

        let in_flight_result = read_task.await.unwrap().unwrap();
        assert_eq!(in_flight_result, "sk-old");

        assert!(store
            .api_key_cache
            .read()
            .get_with_revision("openai")
            .0
            .is_none());
        let after_remove = store
            .api_key_with_loader("openai", |_| {
                Err(AppError::new(
                    crate::error::codes::CREDENTIAL_NOT_FOUND,
                    "No API key is stored",
                ))
            })
            .await
            .unwrap_err();
        assert_eq!(after_remove.code, crate::error::codes::CREDENTIAL_NOT_FOUND);
    }

    #[test]
    fn set_base_url_short_circuits_noop_writes() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
        let base_url_path = temp.path().join("provider-base-urls.json");
        let backup_path = temp.path().join("provider-base-urls.json.bak");

        // Clearing a non-existent override must not touch disk.
        assert_eq!(store.set_base_url("openai", "").unwrap(), "");
        assert!(!base_url_path.exists());

        // Deleting a custom provider with no base URL override must not touch provider-base-urls.json.
        let saved = store
            .custom_save(CustomProviderConfig {
                id: String::new(),
                name: "Test".to_owned(),
                base_url: "https://api.example.com/v1".to_owned(),
                default_model: "model-1".to_owned(),
                models: Vec::new(),
                protocol: ProviderProtocol::OpenaiCompatible,
                created_at: 0,
            })
            .unwrap();
        assert!(store.custom_delete(&saved.id).unwrap());
        assert!(!base_url_path.exists());

        // First real override creates the file (without a backup yet).
        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v1/")
                .unwrap(),
            "https://api.example.com/v1"
        );
        assert!(base_url_path.exists());
        assert!(!backup_path.exists());

        // Writing the same normalized URL again is a no-op and must not invoke atomic_write_json
        // (which would create provider-base-urls.json.bak).
        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v1")
                .unwrap(),
            "https://api.example.com/v1"
        );
        assert!(!backup_path.exists());

        // Writing a different URL does persist and creates the backup.
        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v2")
                .unwrap(),
            "https://api.example.com/v2"
        );
        assert!(backup_path.exists());
        assert_eq!(
            store.base_url("openai").as_deref(),
            Some("https://api.example.com/v2")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn credential_index_readers_stay_unblocked_during_async_persist() {
        use std::sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Arc,
        };

        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(ProviderStore::new(temp.path().to_path_buf()).unwrap());
        let done = Arc::new(AtomicBool::new(false));
        let reader_reads = Arc::new(AtomicUsize::new(0));

        let reader_store = Arc::clone(&store);
        let reader_done = Arc::clone(&done);
        let reader_count = Arc::clone(&reader_reads);
        let reader_task = tokio::spawn(async move {
            while !reader_done.load(Ordering::Relaxed) {
                let _ = reader_store.credential_index.read().providers.len();
                reader_count.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
        });

        for i in 0..8 {
            let provider_id = format!("provider-{i}");
            let _write_guard = store.credential_index_write_lock.lock().await;
            let mut candidate = store.credential_index.read().providers.clone();
            candidate.insert(provider_id.clone());
            store
                .persist_credential_index_async(candidate.clone())
                .await
                .unwrap();
            let mut index = store.credential_index.write();
            index.providers = candidate;
            index.record_mutation(&provider_id);
        }

        done.store(true, Ordering::Relaxed);
        reader_task.await.unwrap();

        assert!(reader_reads.load(Ordering::Relaxed) > 0);
        let persisted: CredentialIndexFile = read_versioned_json(
            &temp.path().join("credential-index.json"),
            "credential index",
            &new_recovery_notices(),
        )
        .unwrap();
        assert_eq!(persisted.providers.len(), 8);
        assert_eq!(store.credential_index.read().providers, persisted.providers);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "paired A/B latency benchmark; run with -- --ignored --nocapture"]
    async fn bench_credential_persist_and_noop_base_url_ab() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use std::time::Instant;

        fn percentile(sorted: &[f64], p: f64) -> f64 {
            let idx = ((sorted.len().saturating_sub(1)) as f64 * p).round() as usize;
            sorted[idx.min(sorted.len().saturating_sub(1))]
        }

        const ITERATIONS: usize = 7;
        const WRITES_PER_ITER: usize = 8;

        let mut base_reader_p95 = Vec::with_capacity(ITERATIONS);
        let mut fixed_reader_p95 = Vec::with_capacity(ITERATIONS);
        let mut base_timer_max_jitter = Vec::with_capacity(ITERATIONS);
        let mut fixed_timer_max_jitter = Vec::with_capacity(ITERATIONS);
        let mut base_noop_url_ms = Vec::with_capacity(ITERATIONS);
        let mut fixed_noop_url_ms = Vec::with_capacity(ITERATIONS);

        for iter in 0..ITERATIONS {
            let temp = tempfile::tempdir().unwrap();
            let store = Arc::new(ProviderStore::new(temp.path().to_path_buf()).unwrap());

            // Baseline: hold credential_index.write() across synchronous atomic_write_json on Tokio worker.
            {
                let done = Arc::new(AtomicBool::new(false));
                let reader_store = Arc::clone(&store);
                let reader_done = Arc::clone(&done);
                let reader_handle = tokio::spawn(async move {
                    let mut samples = Vec::new();
                    while !reader_done.load(Ordering::Relaxed) {
                        let t0 = Instant::now();
                        let _ = reader_store.credential_index.read().providers.len();
                        samples.push(t0.elapsed().as_secs_f64() * 1000.0);
                        tokio::time::sleep(Duration::from_millis(1)).await;
                    }
                    samples
                });

                let timer_done = Arc::clone(&done);
                let timer_handle = tokio::spawn(async move {
                    let mut max_jitter_ms = 0.0_f64;
                    while !timer_done.load(Ordering::Relaxed) {
                        let t0 = Instant::now();
                        tokio::time::sleep(Duration::from_millis(1)).await;
                        let jitter = (t0.elapsed().as_secs_f64() * 1000.0 - 1.0).max(0.0);
                        if jitter > max_jitter_ms {
                            max_jitter_ms = jitter;
                        }
                    }
                    max_jitter_ms
                });

                for i in 0..WRITES_PER_ITER {
                    let mut index = store.credential_index.write();
                    let mut candidate = index.providers.clone();
                    candidate.insert(format!("base-{iter}-{i}"));
                    atomic_write_json(
                        &store.credential_index_path,
                        &CredentialIndexFile {
                            version: DATA_SCHEMA_VERSION,
                            providers: candidate.clone(),
                        },
                    )
                    .unwrap();
                    index.providers = candidate;
                }

                done.store(true, Ordering::Relaxed);
                let mut reader_samples = reader_handle.await.unwrap();
                let jitter_ms = timer_handle.await.unwrap();
                reader_samples.sort_by(|a, b| a.total_cmp(b));
                base_reader_p95.push(percentile(&reader_samples, 0.95));
                base_timer_max_jitter.push(jitter_ms);
            }

            // Fixed: serialize via credential_index_write_lock and offload atomic_write_json via spawn_blocking.
            {
                let done = Arc::new(AtomicBool::new(false));
                let reader_store = Arc::clone(&store);
                let reader_done = Arc::clone(&done);
                let reader_handle = tokio::spawn(async move {
                    let mut samples = Vec::new();
                    while !reader_done.load(Ordering::Relaxed) {
                        let t0 = Instant::now();
                        let _ = reader_store.credential_index.read().providers.len();
                        samples.push(t0.elapsed().as_secs_f64() * 1000.0);
                        tokio::time::sleep(Duration::from_millis(1)).await;
                    }
                    samples
                });

                let timer_done = Arc::clone(&done);
                let timer_handle = tokio::spawn(async move {
                    let mut max_jitter_ms = 0.0_f64;
                    while !timer_done.load(Ordering::Relaxed) {
                        let t0 = Instant::now();
                        tokio::time::sleep(Duration::from_millis(1)).await;
                        let jitter = (t0.elapsed().as_secs_f64() * 1000.0 - 1.0).max(0.0);
                        if jitter > max_jitter_ms {
                            max_jitter_ms = jitter;
                        }
                    }
                    max_jitter_ms
                });

                for i in 0..WRITES_PER_ITER {
                    let _write_guard = store.credential_index_write_lock.lock().await;
                    let mut candidate = store.credential_index.read().providers.clone();
                    candidate.insert(format!("fixed-{iter}-{i}"));
                    store
                        .persist_credential_index_async(candidate.clone())
                        .await
                        .unwrap();
                    let mut index = store.credential_index.write();
                    index.providers = candidate;
                }

                done.store(true, Ordering::Relaxed);
                let mut reader_samples = reader_handle.await.unwrap();
                let jitter_ms = timer_handle.await.unwrap();
                reader_samples.sort_by(|a, b| a.total_cmp(b));
                fixed_reader_p95.push(percentile(&reader_samples, 0.95));
                fixed_timer_max_jitter.push(jitter_ms);
            }

            // No-op set_base_url: baseline unconditional disk write vs fixed short-circuit.
            let t0 = Instant::now();
            atomic_write_json(
                &store.base_url_path,
                &BaseUrlFile {
                    version: DATA_SCHEMA_VERSION,
                    overrides: HashMap::new(),
                },
            )
            .unwrap();
            base_noop_url_ms.push(t0.elapsed().as_secs_f64() * 1000.0);

            let t1 = Instant::now();
            store.set_base_url("missing-provider", "").unwrap();
            fixed_noop_url_ms.push(t1.elapsed().as_secs_f64() * 1000.0);
        }

        for series in [
            &mut base_reader_p95,
            &mut fixed_reader_p95,
            &mut base_timer_max_jitter,
            &mut fixed_timer_max_jitter,
            &mut base_noop_url_ms,
            &mut fixed_noop_url_ms,
        ] {
            series.sort_by(|a, b| a.total_cmp(b));
        }

        println!(
            "A/B Benchmark ({ITERATIONS} paired runs):\n\
             - Concurrent reader p95: baseline median={:.4}ms (p95={:.4}ms) vs fixed median={:.4}ms (p95={:.4}ms)\n\
             - Tokio 1ms timer max jitter: baseline median={:.4}ms (p95={:.4}ms) vs fixed median={:.4}ms (p95={:.4}ms)\n\
             - No-op set_base_url: baseline median={:.4}ms (p95={:.4}ms) vs fixed median={:.4}ms (p95={:.4}ms)",
            percentile(&base_reader_p95, 0.50),
            percentile(&base_reader_p95, 0.95),
            percentile(&fixed_reader_p95, 0.50),
            percentile(&fixed_reader_p95, 0.95),
            percentile(&base_timer_max_jitter, 0.50),
            percentile(&base_timer_max_jitter, 0.95),
            percentile(&fixed_timer_max_jitter, 0.50),
            percentile(&fixed_timer_max_jitter, 0.95),
            percentile(&base_noop_url_ms, 0.50),
            percentile(&base_noop_url_ms, 0.95),
            percentile(&fixed_noop_url_ms, 0.50),
            percentile(&fixed_noop_url_ms, 0.95),
        );

        assert!(percentile(&fixed_reader_p95, 0.50) < 1.0);
        assert!(percentile(&fixed_noop_url_ms, 0.50) < 1.0);
    }
}
