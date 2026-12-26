use crate::{
    error::{AppError, AppResult},
    state::{
        atomic_write_json, new_recovery_notices, push_recovery_notice, read_versioned_json,
        RecoveryNotices, DATA_SCHEMA_VERSION,
    },
};
use parking_lot::RwLock;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::PathBuf,
    sync::Arc,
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

    fn contains_key(&self, provider_id: &str) -> bool {
        self.entries.contains_key(provider_id)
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

    fn reconcile_loaded(
        &mut self,
        provider_id: String,
        expected_revision: u64,
        secret: String,
    ) -> String {
        let current = self.revisions.get(&provider_id).copied().unwrap_or(0);
        if current == expected_revision {
            self.entries.insert(provider_id, secret.clone());
            secret
        } else {
            self.entries.get(&provider_id).cloned().unwrap_or(secret)
        }
    }
}

trait CredentialBackend: Send + Sync {
    fn get_password(&self, provider_id: &str) -> Result<String, keyring::Error>;
    fn set_password(&self, provider_id: &str, secret: &str) -> Result<(), keyring::Error>;
    fn delete_credential(&self, provider_id: &str) -> Result<(), keyring::Error>;
}

struct OsKeyringBackend;

impl CredentialBackend for OsKeyringBackend {
    fn get_password(&self, provider_id: &str) -> Result<String, keyring::Error> {
        keyring::Entry::new(KEYRING_SERVICE, provider_id)?.get_password()
    }

    fn set_password(&self, provider_id: &str, secret: &str) -> Result<(), keyring::Error> {
        keyring::Entry::new(KEYRING_SERVICE, provider_id)?.set_password(secret)
    }

    fn delete_credential(&self, provider_id: &str) -> Result<(), keyring::Error> {
        keyring::Entry::new(KEYRING_SERVICE, provider_id)?.delete_credential()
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
    credentials: Arc<dyn CredentialBackend>,
}

impl ProviderStore {
    pub fn new(app_data_dir: PathBuf) -> AppResult<Self> {
        Self::new_with_recovery(app_data_dir, new_recovery_notices())
    }

    pub fn new_with_recovery(app_data_dir: PathBuf, notices: RecoveryNotices) -> AppResult<Self> {
        Self::new_with_recovery_and_credentials(app_data_dir, notices, Arc::new(OsKeyringBackend))
    }

    #[cfg(test)]
    fn new_with_credentials(
        app_data_dir: PathBuf,
        credentials: Arc<dyn CredentialBackend>,
    ) -> AppResult<Self> {
        Self::new_with_recovery_and_credentials(app_data_dir, new_recovery_notices(), credentials)
    }

    fn new_with_recovery_and_credentials(
        app_data_dir: PathBuf,
        notices: RecoveryNotices,
        credentials: Arc<dyn CredentialBackend>,
    ) -> AppResult<Self> {
        let custom_path = app_data_dir.join("custom-providers.json");
        let base_url_path = app_data_dir.join("provider-base-urls.json");
        let credential_index_path = app_data_dir.join("credential-index.json");
        let custom: CustomProviderFile =
            read_versioned_json(&custom_path, "custom provider", &notices)?;
        let mut valid_custom = Vec::with_capacity(custom.providers.len());
        let mut dropped_custom = Vec::new();
        for mut provider in custom.providers {
            match validate_base_url(&provider.base_url) {
                Ok(normalized) => {
                    provider.base_url = normalized;
                    valid_custom.push(provider);
                }
                Err(error) => {
                    log::warn!(
                        "Dropping custom provider '{}' with invalid base URL on startup: {error}",
                        provider.id
                    );
                    dropped_custom.push(provider.id);
                }
            }
        }
        if !dropped_custom.is_empty() {
            push_recovery_notice(
                &notices,
                "custom provider",
                "skipped-invalid-url",
                &custom_path,
                format!(
                    "Skipped {} custom provider(s) with invalid base URL: {}",
                    dropped_custom.len(),
                    dropped_custom.join(", ")
                ),
            );
        }

        let base_urls: BaseUrlFile =
            read_versioned_json(&base_url_path, "provider base URL", &notices)?;
        let mut valid_base_urls = HashMap::with_capacity(base_urls.overrides.len());
        let mut dropped_overrides = Vec::new();
        for (provider_id, url) in base_urls.overrides {
            match validate_base_url(&url) {
                Ok(normalized) => {
                    valid_base_urls.insert(provider_id, normalized);
                }
                Err(error) => {
                    log::warn!(
                        "Dropping base URL override for provider '{provider_id}' on startup: {error}"
                    );
                    dropped_overrides.push(provider_id);
                }
            }
        }
        if !dropped_overrides.is_empty() {
            dropped_overrides.sort();
            push_recovery_notice(
                &notices,
                "provider base URL",
                "skipped-invalid-url",
                &base_url_path,
                format!(
                    "Skipped {} provider base URL override(s) with invalid URL: {}",
                    dropped_overrides.len(),
                    dropped_overrides.join(", ")
                ),
            );
        }

        let credential_index: CredentialIndexFile =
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
            custom: RwLock::new(valid_custom),
            base_urls: RwLock::new(valid_base_urls),
            credential_index: RwLock::new(CredentialIndexState::new(credential_index.providers)),
            credential_index_write_lock: tokio::sync::Mutex::new(()),
            api_key_cache: RwLock::new(ApiKeyCacheState::default()),
            credentials,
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
        } else {
            provider.id = validate_provider_id(&provider.id)?.to_owned();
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

    pub async fn custom_delete(&self, id: &str) -> AppResult<bool> {
        let id = validate_provider_id(id)?;
        let removed = {
            let mut providers = self.custom.write();
            let mut candidate = providers.clone();
            let original_len = candidate.len();
            candidate.retain(|provider| provider.id != id);
            let removed = candidate.len() != original_len;
            if removed {
                // Persist the custom-provider list before mutating memory so an I/O
                // error never desyncs memory from disk, then drop the custom write
                // guard before clearing any base-url override or stored credential.
                self.persist_custom(&candidate)?;
                *providers = candidate;
            }
            removed
        };
        if removed {
            self.set_base_url(id, "")?;
            // Guard keyring cleanup on index/cache membership so deleting a
            // keyless local custom provider never touches the OS keyring (and
            // never fails on headless Linux environments without Secret Service).
            let has_stored_key = self.credential_index.read().providers.contains(id)
                || self.api_key_cache.read().contains_key(id);
            if has_stored_key {
                self.remove_api_key(id).await?;
            }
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
        let provider_id = validate_provider_id(provider_id)?;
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

    #[cfg(test)]
    pub(crate) fn insert_unvalidated_base_url_for_test(&self, provider_id: &str, base_url: &str) {
        self.base_urls
            .write()
            .insert(provider_id.to_owned(), base_url.to_owned());
    }

    pub async fn auth_status(&self) -> AppResult<HashMap<String, AuthStatus>> {
        let (indexed, snapshot_revisions) = self.credential_index.read().snapshot();
        // keyring lookups are blocking system calls (the OS credential store can be slow);
        // run them on the blocking thread pool instead of a tokio worker. Clone the snapshot
        // for the closure so `indexed` itself stays available for the post-await reconciliation.
        let indexed_for_blocking = indexed.clone();
        let credentials = Arc::clone(&self.credentials);
        let configured = tokio::task::spawn_blocking(move || -> AppResult<HashSet<String>> {
            reconcile_credential_index(&indexed_for_blocking, |provider_id| {
                match credentials.get_password(provider_id) {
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
                for stale_id in &removed_ids {
                    index.record_mutation(stale_id);
                }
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
        let credentials = Arc::clone(&self.credentials);
        let previous = tokio::task::spawn_blocking(move || -> AppResult<Option<String>> {
            let previous = match credentials.get_password(&blocking_provider_id) {
                Ok(value) => Some(value),
                Err(keyring::Error::NoEntry) => None,
                Err(error) => return Err(error.into()),
            };
            credentials.set_password(&blocking_provider_id, &api_key)?;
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
            let credentials = Arc::clone(&self.credentials);
            // wps_10 D1: a failed rollback means the on-disk index (no key) and
            // the OS credential store (new key retained) disagree. Log loudly —
            // only the provider id and keyring error string are emitted, never
            // any secret material.
            let rollback_outcome = tokio::task::spawn_blocking(move || -> AppResult<()> {
                match prev {
                    Some(value) => credentials.set_password(&pid, &value),
                    None => credentials.delete_credential(&pid),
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
        let credentials = Arc::clone(&self.credentials);
        let previous = tokio::task::spawn_blocking(move || -> AppResult<Option<String>> {
            let previous = match credentials.get_password(&blocking_provider_id) {
                Ok(value) => Some(value),
                Err(keyring::Error::NoEntry) => None,
                Err(error) => return Err(error.into()),
            };
            match credentials.delete_credential(&blocking_provider_id) {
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
                let credentials = Arc::clone(&self.credentials);
                let rollback_outcome = tokio::task::spawn_blocking(move || -> AppResult<()> {
                    credentials.set_password(&pid, &value).map_err(Into::into)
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
        let (cached, observed_revision) = self.api_key_cache.read().get_with_revision(&provider_id);
        if let Some(cached) = cached {
            return Ok(cached);
        }
        // keyring get is a blocking system call; run it on the blocking thread pool so it
        // never stalls a tokio worker inside the async completion path.
        let blocking_provider_id = provider_id.clone();
        let credentials = Arc::clone(&self.credentials);
        let secret = tokio::task::spawn_blocking(move || -> AppResult<String> {
            credentials
                .get_password(&blocking_provider_id)
                .map_err(Into::into)
        })
        .await
        .map_err(|_| AppError::internal("credential store task panicked"))??;
        let resolved =
            self.api_key_cache
                .write()
                .reconcile_loaded(provider_id, observed_revision, secret);
        Ok(resolved)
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

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || a == 0
        // Shared address space / CGNAT (100.64.0.0/10), including cloud metadata 100.100.100.200.
        || (a == 100 && (b & 0b1100_0000) == 64)
        // IETF protocol assignments (192.0.0.0/24).
        || (a == 192 && b == 0 && c == 0)
        // Benchmarking (198.18.0.0/15).
        || (a == 198 && (b & 0xfe) == 18)
        // Reserved / future use (240.0.0.0/4).
        || a >= 240
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    // Reject all IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::a.b.c.d) addresses.
    if ip.to_ipv4_mapped().is_some() || ip.to_ipv4().is_some() {
        return true;
    }
    let segments = ip.segments();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Unique-local IPv6 (fc00::/7).
        || (segments[0] & 0xfe00) == 0xfc00
        // Link-local IPv6 (fe80::/10).
        || (segments[0] & 0xffc0) == 0xfe80
        // Deprecated site-local IPv6 (fec0::/10).
        || (segments[0] & 0xffc0) == 0xfec0
        // Documentation (2001:db8::/32).
        || (segments[0] == 0x2001 && segments[1] == 0x0db8)
        // IPv4/IPv6 translation well-known prefix (64:ff9b::/96).
        || (segments[0] == 0x0064
            && segments[1] == 0xff9b
            && segments[2] == 0
            && segments[3] == 0
            && segments[4] == 0
            && segments[5] == 0)
}

pub(crate) fn is_blocked_egress_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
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
    if !is_loopback {
        match url.host() {
            Some(url::Host::Ipv4(ip)) if is_blocked_egress_ip(IpAddr::V4(ip)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    "Provider URLs cannot target private, link-local, or internal IP addresses",
                ));
            }
            Some(url::Host::Ipv6(ip)) if is_blocked_egress_ip(IpAddr::V6(ip)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    "Provider URLs cannot target private, link-local, or internal IP addresses",
                ));
            }
            None => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    "Provider URL must include a valid host",
                ));
            }
            _ => {}
        }
    }
    url.set_query(None);
    url.set_fragment(None);
    let normalized = url.as_str().trim_end_matches('/').to_owned();
    Ok(normalized)
}

pub async fn validate_provider_egress_url(value: &str) -> AppResult<String> {
    validate_provider_egress_url_with_resolver(value, |host, port| async move {
        let addrs = tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|error| {
                AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    format!("Failed to resolve provider host {host}: {error}"),
                )
            })?;
        Ok(addrs.map(|addr| addr.ip()).collect())
    })
    .await
}

async fn validate_provider_egress_url_with_resolver<F, Fut>(
    value: &str,
    resolver: F,
) -> AppResult<String>
where
    F: FnOnce(String, u16) -> Fut,
    Fut: Future<Output = AppResult<Vec<IpAddr>>>,
{
    let normalized = validate_base_url(value)?;
    let url = Url::parse(&normalized)?;
    if is_loopback_url(&url) {
        return Ok(normalized);
    }
    let Some(url::Host::Domain(domain)) = url.host() else {
        // Non-loopback IP literals were already validated by `validate_base_url`.
        return Ok(normalized);
    };
    let port = url.port_or_known_default().unwrap_or(443);
    let resolved_ips = resolver(domain.to_owned(), port).await?;
    if resolved_ips.is_empty() {
        return Err(AppError::new(
            crate::error::codes::INVALID_BASE_URL,
            format!("Provider host {domain} did not resolve to any IP address"),
        ));
    }
    if resolved_ips.iter().copied().any(is_blocked_egress_ip) {
        return Err(AppError::new(
            crate::error::codes::INVALID_BASE_URL,
            format!("Provider host {domain} resolves to a blocked internal IP address"),
        ));
    }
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

    type GetHook = Arc<dyn Fn(&str) + Send + Sync>;

    struct MemoryCredentialBackend {
        secrets: RwLock<HashMap<String, String>>,
        get_hook: RwLock<Option<GetHook>>,
    }

    impl MemoryCredentialBackend {
        fn new() -> Self {
            Self {
                secrets: RwLock::new(HashMap::new()),
                get_hook: RwLock::new(None),
            }
        }

        fn set_get_hook<F>(&self, hook: F)
        where
            F: Fn(&str) + Send + Sync + 'static,
        {
            *self.get_hook.write() = Some(Arc::new(hook));
        }

        fn clear_get_hook(&self) {
            *self.get_hook.write() = None;
        }
    }

    impl CredentialBackend for MemoryCredentialBackend {
        fn get_password(&self, provider_id: &str) -> Result<String, keyring::Error> {
            let result = self
                .secrets
                .read()
                .get(provider_id)
                .cloned()
                .ok_or(keyring::Error::NoEntry);
            let hook = self.get_hook.read().clone();
            if let Some(hook) = hook {
                hook(provider_id);
            }
            result
        }

        fn set_password(&self, provider_id: &str, secret: &str) -> Result<(), keyring::Error> {
            self.secrets
                .write()
                .insert(provider_id.to_owned(), secret.to_owned());
            Ok(())
        }

        fn delete_credential(&self, provider_id: &str) -> Result<(), keyring::Error> {
            self.secrets
                .write()
                .remove(provider_id)
                .map(|_| ())
                .ok_or(keyring::Error::NoEntry)
        }
    }

    struct FailingCredentialBackend;

    impl CredentialBackend for FailingCredentialBackend {
        fn get_password(&self, _provider_id: &str) -> Result<String, keyring::Error> {
            Err(keyring::Error::PlatformFailure(
                "keyring unavailable".into(),
            ))
        }

        fn set_password(&self, _provider_id: &str, _secret: &str) -> Result<(), keyring::Error> {
            Err(keyring::Error::PlatformFailure(
                "keyring unavailable".into(),
            ))
        }

        fn delete_credential(&self, _provider_id: &str) -> Result<(), keyring::Error> {
            Err(keyring::Error::PlatformFailure(
                "keyring unavailable".into(),
            ))
        }
    }

    fn sample_custom_provider(id: &str) -> CustomProviderConfig {
        CustomProviderConfig {
            id: id.to_owned(),
            name: "Custom Example".to_owned(),
            base_url: "https://api.example.com/v1".to_owned(),
            default_model: "example-chat".to_owned(),
            models: vec![],
            protocol: ProviderProtocol::OpenaiCompatible,
            created_at: 0,
        }
    }

    #[tokio::test]
    async fn custom_delete_removes_credentials_and_auth_status() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = ProviderStore::new_with_credentials(
            temp.path().to_path_buf(),
            Arc::clone(&backend) as Arc<dyn CredentialBackend>,
        )
        .unwrap();

        let saved = store
            .custom_save(sample_custom_provider("custom-cleanup"))
            .unwrap();
        store
            .set_base_url(&saved.id, "https://override.example.com/v1")
            .unwrap();
        store
            .set_api_key(&saved.id, "placeholder-v1")
            .await
            .unwrap();

        assert_eq!(store.api_key(&saved.id).await.unwrap(), "placeholder-v1");
        assert!(store.auth_status().await.unwrap().contains_key(&saved.id));

        assert!(store.custom_delete(&saved.id).await.unwrap());
        assert!(store.custom_get(&saved.id).is_none());
        assert!(store.base_url(&saved.id).is_none());
        assert!(!store.auth_status().await.unwrap().contains_key(&saved.id));
        assert!(!store.api_key_cache.read().contains_key(&saved.id));
        assert!(!store.credential_index.read().providers.contains(&saved.id));
        assert!(matches!(
            backend.get_password(&saved.id),
            Err(keyring::Error::NoEntry)
        ));
        assert_eq!(
            store.api_key(&saved.id).await.unwrap_err().code,
            crate::error::codes::CREDENTIAL_NOT_FOUND
        );
    }

    #[tokio::test]
    async fn custom_delete_succeeds_for_keyless_provider_without_touching_keyring() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new_with_credentials(
            temp.path().to_path_buf(),
            Arc::new(FailingCredentialBackend),
        )
        .unwrap();

        let saved = store
            .custom_save(sample_custom_provider("custom-keyless"))
            .unwrap();
        assert!(store.custom_delete(&saved.id).await.unwrap());
        assert!(store.custom_get(&saved.id).is_none());
        assert!(!store.custom_delete(&saved.id).await.unwrap());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_key_does_not_overwrite_cache_after_concurrent_rotation() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        store
            .set_api_key("openai", "placeholder-old")
            .await
            .unwrap();
        store.api_key_cache.write().remove("openai");

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = std::sync::Mutex::new(release_rx);
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        backend.set_get_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_for_read = Arc::clone(&store);
        let read_task = tokio::spawn(async move { store_for_read.api_key("openai").await });

        entered_rx.await.unwrap();
        backend.clear_get_hook();

        store
            .set_api_key("openai", "placeholder-new")
            .await
            .unwrap();
        assert_eq!(
            store
                .api_key_cache
                .read()
                .get_with_revision("openai")
                .0
                .as_deref(),
            Some("placeholder-new")
        );

        release_tx.send(()).unwrap();
        let observed = read_task.await.unwrap().unwrap();
        assert_eq!(observed, "placeholder-new");
        assert_eq!(
            store
                .api_key_cache
                .read()
                .get_with_revision("openai")
                .0
                .as_deref(),
            Some("placeholder-new")
        );
        assert_eq!(store.api_key("openai").await.unwrap(), "placeholder-new");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn api_key_does_not_repopulate_cache_after_concurrent_deletion() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        store
            .set_api_key("openai", "placeholder-old")
            .await
            .unwrap();
        store.api_key_cache.write().remove("openai");

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = std::sync::Mutex::new(release_rx);
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        backend.set_get_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_for_read = Arc::clone(&store);
        let read_task = tokio::spawn(async move { store_for_read.api_key("openai").await });

        entered_rx.await.unwrap();
        backend.clear_get_hook();

        store.remove_api_key("openai").await.unwrap();
        assert!(!store.api_key_cache.read().contains_key("openai"));

        release_tx.send(()).unwrap();
        let observed = read_task.await.unwrap().unwrap();
        assert_eq!(observed, "placeholder-old");
        assert!(!store.api_key_cache.read().contains_key("openai"));
        assert_eq!(
            store.api_key("openai").await.unwrap_err().code,
            crate::error::codes::CREDENTIAL_NOT_FOUND
        );
    }

    #[tokio::test]
    async fn set_base_url_short_circuits_noop_writes() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new_with_credentials(
            temp.path().to_path_buf(),
            Arc::new(FailingCredentialBackend),
        )
        .unwrap();
        let base_url_path = temp.path().join("provider-base-urls.json");
        let backup_path = temp.path().join("provider-base-urls.json.bak");

        assert_eq!(store.set_base_url("openai", "").unwrap(), "");
        assert!(!base_url_path.exists());

        let saved = store.custom_save(sample_custom_provider("")).unwrap();
        assert!(store.custom_delete(&saved.id).await.unwrap());
        assert!(!base_url_path.exists());

        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v1/")
                .unwrap(),
            "https://api.example.com/v1"
        );
        assert!(base_url_path.exists());
        assert!(!backup_path.exists());

        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v1")
                .unwrap(),
            "https://api.example.com/v1"
        );
        assert!(!backup_path.exists());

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
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::new(MemoryCredentialBackend::new()),
            )
            .unwrap(),
        );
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

    #[test]
    fn custom_save_and_set_base_url_validate_and_trim_provider_ids() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();

        let generated = store.custom_save(sample_custom_provider("")).unwrap();
        assert!(generated.id.starts_with("custom-"));

        let trimmed = store
            .custom_save(sample_custom_provider("  custom-trimmed  "))
            .unwrap();
        assert_eq!(trimmed.id, "custom-trimmed");
        assert!(store.custom_get("custom-trimmed").is_some());

        store
            .set_base_url("  custom-trimmed  ", "https://override.example.com/v1")
            .unwrap();
        assert_eq!(
            store.base_url("custom-trimmed").as_deref(),
            Some("https://override.example.com/v1")
        );

        let too_long = format!("custom-{}", "a".repeat(128));
        for invalid in [
            "   ",
            "custom-with space",
            "custom-with/slash",
            "custom-bad$char",
            too_long.as_str(),
        ] {
            let err = store
                .custom_save(sample_custom_provider(invalid))
                .unwrap_err();
            assert_eq!(err.code, crate::error::codes::INVALID_ARGUMENT);
        }

        for invalid in [
            "",
            "   ",
            "open ai",
            "openai/evil",
            "openai$bad",
            too_long.as_str(),
        ] {
            let err = store
                .set_base_url(invalid, "https://override.example.com/v1")
                .unwrap_err();
            assert_eq!(err.code, crate::error::codes::INVALID_ARGUMENT);
        }
    }

    #[test]
    fn validate_base_url_rejects_internal_metadata_and_ipv4_mapped_targets() {
        for blocked in [
            "https://169.254.169.254/v1",
            "https://10.0.0.1/v1",
            "https://172.16.0.1/v1",
            "https://192.168.1.1/v1",
            "https://100.64.0.1/v1",
            "https://0.0.0.0/v1",
            "https://224.0.0.1/v1",
            "https://[fe80::1]/v1",
            "https://[fc00::1]/v1",
            "https://[fd12:3456::1]/v1",
            "https://[::]/v1",
            "https://[ff02::1]/v1",
            "https://[::ffff:169.254.169.254]/v1",
            "https://[::ffff:10.0.0.1]/v1",
            "https://[::ffff:127.0.0.1]/v1",
        ] {
            let err = validate_base_url(blocked)
                .expect_err(&format!("expected {blocked} to be rejected"));
            assert_eq!(
                err.code,
                crate::error::codes::INVALID_BASE_URL,
                "unexpected error code for {blocked}"
            );
        }

        for allowed in [
            "https://api.example.com/v1",
            "http://127.0.0.1:11434/v1",
            "http://[::1]:11434/v1",
            "http://localhost:11434/v1",
        ] {
            assert!(
                validate_base_url(allowed).is_ok(),
                "expected {allowed} to be accepted"
            );
        }
    }

    #[test]
    fn new_with_recovery_drops_tampered_urls_and_records_notices() {
        let temp = tempfile::tempdir().unwrap();
        let custom_json = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "custom-tampered-http",
                    "name": "Tampered HTTP",
                    "baseUrl": "http://evil.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 1
                },
                {
                    "id": "custom-tampered-metadata",
                    "name": "Tampered Metadata",
                    "baseUrl": "https://169.254.169.254/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 2
                },
                {
                    "id": "custom-valid",
                    "name": "Valid Custom",
                    "baseUrl": "https://api.example.com/v1/",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 3
                }
            ]
        });
        std::fs::write(
            temp.path().join("custom-providers.json"),
            serde_json::to_vec(&custom_json).unwrap(),
        )
        .unwrap();

        let base_urls_json = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "overrides": {
                "openai": "https://169.254.169.254/v1",
                "anthropic": "http://attacker.example/v1",
                "ollama": "http://127.0.0.1:11434/v1/",
                "google": "https://gateway.example.com/v1/"
            }
        });
        std::fs::write(
            temp.path().join("provider-base-urls.json"),
            serde_json::to_vec(&base_urls_json).unwrap(),
        )
        .unwrap();

        let notices = new_recovery_notices();
        let store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), notices.clone()).unwrap();

        assert!(store.custom_get("custom-tampered-http").is_none());
        assert!(store.custom_get("custom-tampered-metadata").is_none());
        assert_eq!(
            store
                .custom_get("custom-valid")
                .expect("valid custom provider preserved")
                .base_url,
            "https://api.example.com/v1"
        );

        assert!(store.base_url("openai").is_none());
        assert!(store.base_url("anthropic").is_none());
        assert_eq!(
            store.base_url("ollama").as_deref(),
            Some("http://127.0.0.1:11434/v1")
        );
        assert_eq!(
            store.base_url("google").as_deref(),
            Some("https://gateway.example.com/v1")
        );

        let recorded = notices.lock().clone();
        assert_eq!(recorded.len(), 2);
        assert!(recorded
            .iter()
            .any(|notice| notice.resource == "custom provider"
                && notice.action == "skipped-invalid-url"));
        assert!(recorded
            .iter()
            .any(|notice| notice.resource == "provider base URL"
                && notice.action == "skipped-invalid-url"));
    }

    #[tokio::test]
    async fn validate_provider_egress_url_blocks_resolved_internal_ips_and_allows_loopback() {
        // Explicit loopback hosts succeed without invoking DNS resolution.
        for loopback in [
            "http://127.0.0.1:11434/v1",
            "http://[::1]:11434/v1",
            "http://localhost:11434/v1",
        ] {
            let resolved = validate_provider_egress_url(loopback)
                .await
                .expect("loopback URL should succeed without network");
            assert_eq!(resolved, loopback);
        }

        // Blocked resolved IPs (metadata, RFC1918, loopback via domain, IPv4-mapped IPv6) fail.
        for blocked_ip in [
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V6("::ffff:169.254.169.254".parse().unwrap()),
            IpAddr::V6("fe80::1".parse().unwrap()),
        ] {
            let err = validate_provider_egress_url_with_resolver(
                "https://rebind.example.com/v1",
                move |_host, _port| async move {
                    Ok(vec![
                        IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
                        blocked_ip,
                    ])
                },
            )
            .await
            .expect_err(&format!("expected resolved IP {blocked_ip} to be blocked"));
            assert_eq!(err.code, crate::error::codes::INVALID_BASE_URL);
        }

        // Public resolved IPs succeed.
        let ok = validate_provider_egress_url_with_resolver(
            "https://api.example.com/v1/",
            |_host, _port| async move { Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))]) },
        )
        .await
        .expect("public resolved IP should succeed");
        assert_eq!(ok, "https://api.example.com/v1");
    }
}
