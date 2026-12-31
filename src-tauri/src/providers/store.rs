use crate::{
    error::{AppError, AppResult},
    providers::catalog::{CatalogCache, CATALOG_SNAPSHOT_FILENAME, REMOTE_CATALOG_TTL},
    state::{
        atomic_write_json, new_recovery_notices, persist_sanitized_state_file,
        push_recovery_notice, read_versioned_json, RecoveryNotices, DATA_SCHEMA_VERSION,
    },
};
use parking_lot::RwLock;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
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

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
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

    fn snapshot_revisions(&self, provider_ids: &HashSet<String>) -> HashMap<String, u64> {
        provider_ids
            .iter()
            .map(|id| (id.clone(), self.revisions.get(id).copied().unwrap_or(0)))
            .collect()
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

    fn remove_if_unchanged(&mut self, provider_id: &str, expected_revision: u64) {
        let current = self.revisions.get(provider_id).copied().unwrap_or(0);
        if current == expected_revision {
            self.bump_revision(provider_id);
            self.entries.remove(provider_id);
        }
    }

    fn reconcile_loaded(
        &mut self,
        provider_id: String,
        expected_revision: u64,
        secret: String,
    ) -> String {
        let current = self.revisions.get(&provider_id).copied().unwrap_or(0);
        if current == expected_revision {
            self.bump_revision(&provider_id);
            self.entries.insert(provider_id, secret.clone());
            secret
        } else {
            self.entries.get(&provider_id).cloned().unwrap_or(secret)
        }
    }

    fn reconcile_status_secrets(
        &mut self,
        observed_secrets: HashMap<String, String>,
        expected_revisions: &HashMap<String, u64>,
    ) {
        for (provider_id, secret) in observed_secrets {
            let expected = expected_revisions.get(&provider_id).copied().unwrap_or(0);
            let current = self.revisions.get(&provider_id).copied().unwrap_or(0);
            if current == expected
                && self.entries.get(&provider_id).map(String::as_str) != Some(secret.as_str())
            {
                self.bump_revision(&provider_id);
                self.entries.insert(provider_id, secret);
            }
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
    catalog: CatalogCache,
    custom: RwLock<Vec<CustomProviderConfig>>,
    custom_write_lock: tokio::sync::Mutex<()>,
    base_urls: RwLock<HashMap<String, String>>,
    base_url_write_lock: tokio::sync::Mutex<()>,
    credential_index: RwLock<CredentialIndexState>,
    credential_index_write_lock: tokio::sync::Mutex<()>,
    provider_locks: parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    provider_read_locks: parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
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
    pub(crate) fn new_for_test(app_data_dir: PathBuf) -> AppResult<Self> {
        Self::new_with_credentials(
            app_data_dir,
            Arc::new(tests::MemoryCredentialBackend::new()),
        )
    }

    #[cfg(test)]
    pub(crate) fn new_for_test_with_get_hook<F>(app_data_dir: PathBuf, hook: F) -> AppResult<Self>
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        let backend = Arc::new(tests::MemoryCredentialBackend::new());
        backend.set_get_hook(hook);
        Self::new_with_credentials(app_data_dir, backend)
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
        let catalog_snapshot_path = app_data_dir.join(CATALOG_SNAPSHOT_FILENAME);
        let catalog = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, catalog_snapshot_path);
        let custom: CustomProviderFile =
            read_versioned_json(&custom_path, "custom provider", &notices)?;
        let mut valid_custom: Vec<CustomProviderConfig> =
            Vec::with_capacity(custom.providers.len());
        let mut seen_custom_ids: HashMap<String, (usize, bool)> =
            HashMap::with_capacity(custom.providers.len());
        let mut dropped_custom_ids = Vec::new();
        let mut dropped_custom = Vec::new();
        let mut dropped_custom_fields = Vec::new();
        let mut duplicate_custom_ids = Vec::new();
        let mut normalized_custom_ids = Vec::new();
        for mut provider in custom.providers {
            let raw_id = provider.id.clone();
            let validated_id = match validate_custom_provider_id(&provider.id) {
                Ok(id) => id.to_owned(),
                Err(error) => {
                    log::warn!(
                        "Dropping custom provider '{}' with invalid id on startup: {error}",
                        provider.id
                    );
                    dropped_custom_ids.push(raw_id);
                    continue;
                }
            };
            let is_canonical_id = validated_id == raw_id;
            provider.id = validated_id;
            match validate_base_url(&provider.base_url) {
                Ok(normalized) => {
                    provider.base_url = normalized;
                }
                Err(error) => {
                    log::warn!(
                        "Dropping custom provider '{}' with invalid base URL on startup: {error}",
                        provider.id
                    );
                    dropped_custom.push(provider.id);
                    continue;
                }
            }
            let trimmed_name = provider.name.trim().to_owned();
            let trimmed_default_model = provider.default_model.trim().to_owned();
            if trimmed_name.is_empty() || trimmed_default_model.is_empty() {
                log::warn!(
                    "Dropping custom provider '{}' with empty name or default model on startup",
                    provider.id
                );
                dropped_custom_fields.push(provider.id);
                continue;
            }
            let was_trimmed = !is_canonical_id
                || trimmed_name != provider.name
                || trimmed_default_model != provider.default_model;
            provider.name = trimmed_name;
            provider.default_model = trimmed_default_model;

            if let Some((existing_idx, existing_canonical)) = seen_custom_ids.get_mut(&provider.id)
            {
                log::warn!("Deduplicating custom provider '{}' on startup", provider.id);
                duplicate_custom_ids.push(provider.id.clone());
                if !*existing_canonical && is_canonical_id {
                    valid_custom[*existing_idx] = provider;
                    *existing_canonical = true;
                }
            } else {
                let idx = valid_custom.len();
                let id = provider.id.clone();
                seen_custom_ids.insert(id.clone(), (idx, is_canonical_id));
                if was_trimmed {
                    normalized_custom_ids.push(id);
                }
                valid_custom.push(provider);
            }
        }
        if !dropped_custom_ids.is_empty()
            || !dropped_custom.is_empty()
            || !dropped_custom_fields.is_empty()
            || !duplicate_custom_ids.is_empty()
            || !normalized_custom_ids.is_empty()
        {
            let (notice_path, persistence_note) = persist_sanitized_state_file(
                &custom_path,
                "custom provider",
                &CustomProviderFile {
                    version: DATA_SCHEMA_VERSION,
                    providers: valid_custom.clone(),
                },
            );
            if !dropped_custom_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "custom provider",
                    "skipped-invalid-id",
                    &notice_path,
                    format!(
                        "Skipped {} custom provider(s) with invalid id: {}{}",
                        dropped_custom_ids.len(),
                        dropped_custom_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !dropped_custom.is_empty() {
                push_recovery_notice(
                    &notices,
                    "custom provider",
                    "skipped-invalid-url",
                    &notice_path,
                    format!(
                        "Skipped {} custom provider(s) with invalid base URL: {}{}",
                        dropped_custom.len(),
                        dropped_custom.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !dropped_custom_fields.is_empty() {
                push_recovery_notice(
                    &notices,
                    "custom provider",
                    "skipped-invalid-fields",
                    &notice_path,
                    format!(
                        "Skipped {} custom provider(s) with empty name or default model: {}{}",
                        dropped_custom_fields.len(),
                        dropped_custom_fields.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !duplicate_custom_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "custom provider",
                    "deduplicated-id",
                    &notice_path,
                    format!(
                        "Removed {} duplicate custom provider(s): {}{}",
                        duplicate_custom_ids.len(),
                        duplicate_custom_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !normalized_custom_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "custom provider",
                    "normalized-entries",
                    &notice_path,
                    format!(
                        "Normalized {} custom provider(s): {}{}",
                        normalized_custom_ids.len(),
                        normalized_custom_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
        }

        let base_urls: BaseUrlFile =
            read_versioned_json(&base_url_path, "provider base URL", &notices)?;
        let mut valid_base_urls = HashMap::with_capacity(base_urls.overrides.len());
        let mut invalid_base_url_ids = Vec::new();
        let mut dropped_overrides = Vec::new();
        let mut duplicate_base_url_ids = Vec::new();
        let mut normalized_base_url_ids = Vec::new();
        let mut raw_base_url_entries: Vec<(String, String)> =
            base_urls.overrides.into_iter().collect();
        // Process exact canonical keys before whitespace-padded keys so canonical
        // entries deterministically win on normalization conflict.
        raw_base_url_entries.sort_by(|(a, _), (b, _)| {
            let a_padded = a.trim() != a.as_str();
            let b_padded = b.trim() != b.as_str();
            a_padded.cmp(&b_padded).then_with(|| a.cmp(b))
        });
        for (raw_id, url) in raw_base_url_entries {
            let validated_id = match validate_provider_id(&raw_id) {
                Ok(id) => id.to_owned(),
                Err(error) => {
                    log::warn!(
                        "Dropping base URL override with invalid provider id '{raw_id}' on startup: {error}"
                    );
                    invalid_base_url_ids.push(raw_id);
                    continue;
                }
            };
            let normalized_url = match validate_base_url(&url) {
                Ok(normalized) => normalized,
                Err(error) => {
                    log::warn!(
                        "Dropping base URL override for provider '{raw_id}' on startup: {error}"
                    );
                    dropped_overrides.push(raw_id);
                    continue;
                }
            };
            if valid_base_urls.contains_key(&validated_id) {
                log::warn!(
                    "Dropping duplicate base URL override '{raw_id}' (normalized to '{validated_id}') on startup"
                );
                duplicate_base_url_ids.push(validated_id);
                continue;
            }
            if raw_id != validated_id {
                normalized_base_url_ids.push(validated_id.clone());
            }
            valid_base_urls.insert(validated_id, normalized_url);
        }
        if !invalid_base_url_ids.is_empty()
            || !dropped_overrides.is_empty()
            || !duplicate_base_url_ids.is_empty()
            || !normalized_base_url_ids.is_empty()
        {
            invalid_base_url_ids.sort();
            dropped_overrides.sort();
            duplicate_base_url_ids.sort();
            normalized_base_url_ids.sort();
            let (notice_path, persistence_note) = persist_sanitized_state_file(
                &base_url_path,
                "provider base URL",
                &BaseUrlFile {
                    version: DATA_SCHEMA_VERSION,
                    overrides: valid_base_urls.clone(),
                },
            );
            if !invalid_base_url_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "provider base URL",
                    "skipped-invalid-id",
                    &notice_path,
                    format!(
                        "Skipped {} provider base URL override(s) with invalid provider id: {}{}",
                        invalid_base_url_ids.len(),
                        invalid_base_url_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !dropped_overrides.is_empty() {
                push_recovery_notice(
                    &notices,
                    "provider base URL",
                    "skipped-invalid-url",
                    &notice_path,
                    format!(
                        "Skipped {} provider base URL override(s) with invalid URL: {}{}",
                        dropped_overrides.len(),
                        dropped_overrides.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !duplicate_base_url_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "provider base URL",
                    "deduplicated-id",
                    &notice_path,
                    format!(
                        "Removed {} duplicate provider base URL override(s): {}{}",
                        duplicate_base_url_ids.len(),
                        duplicate_base_url_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !normalized_base_url_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "provider base URL",
                    "normalized-entries",
                    &notice_path,
                    format!(
                        "Normalized {} provider base URL override key(s): {}{}",
                        normalized_base_url_ids.len(),
                        normalized_base_url_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
        }

        let credential_index: CredentialIndexFile =
            read_versioned_json(&credential_index_path, "credential index", &notices)?;
        let mut valid_credential_ids = HashSet::with_capacity(credential_index.providers.len());
        let mut invalid_credential_ids = Vec::new();
        let mut normalized_credential_ids = Vec::new();
        let mut raw_credential_ids: Vec<String> = credential_index.providers.into_iter().collect();
        raw_credential_ids.sort();
        for raw_id in raw_credential_ids {
            match validate_provider_id(&raw_id) {
                Ok(validated_id) => {
                    if validated_id != raw_id {
                        normalized_credential_ids.push(validated_id.to_owned());
                    }
                    valid_credential_ids.insert(validated_id.to_owned());
                }
                Err(error) => {
                    log::warn!(
                        "Dropping invalid provider id '{raw_id}' from credential index on startup: {error}"
                    );
                    invalid_credential_ids.push(raw_id);
                }
            }
        }
        if !invalid_credential_ids.is_empty() || !normalized_credential_ids.is_empty() {
            invalid_credential_ids.sort();
            normalized_credential_ids.sort();
            normalized_credential_ids.dedup();
            let (notice_path, persistence_note) = persist_sanitized_state_file(
                &credential_index_path,
                "credential index",
                &CredentialIndexFile {
                    version: DATA_SCHEMA_VERSION,
                    providers: valid_credential_ids.clone(),
                },
            );
            if !invalid_credential_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "credential index",
                    "skipped-invalid-id",
                    &notice_path,
                    format!(
                        "Skipped {} credential index entry(s) with invalid provider id: {}{}",
                        invalid_credential_ids.len(),
                        invalid_credential_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !normalized_credential_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "credential index",
                    "normalized-entries",
                    &notice_path,
                    format!(
                        "Normalized {} credential index provider id(s): {}{}",
                        normalized_credential_ids.len(),
                        normalized_credential_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .dns_resolver(Arc::new(SafeDnsResolver))
            // No whole-request timeout: it killed legitimate long SSE streams
            // (agent runs well past 60s). Streaming runs enforce an IDLE timeout
            // on each chunk; bounded JSON call sites set a per-request timeout
            // (wps_06 A1).
            // Provider endpoints must never redirect: following one would resend
            // the bearer credential to the new target (wps_06 N-3).
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(SafeDnsResolver))
            .user_agent("Office-Agentic/2.0")
            .build()?;
        Ok(Self {
            client,
            custom_path,
            base_url_path,
            credential_index_path,
            catalog,
            custom: RwLock::new(valid_custom),
            custom_write_lock: tokio::sync::Mutex::new(()),
            base_urls: RwLock::new(valid_base_urls),
            base_url_write_lock: tokio::sync::Mutex::new(()),
            credential_index: RwLock::new(CredentialIndexState::new(valid_credential_ids)),
            credential_index_write_lock: tokio::sync::Mutex::new(()),
            provider_locks: parking_lot::Mutex::new(HashMap::new()),
            provider_read_locks: parking_lot::Mutex::new(HashMap::new()),
            api_key_cache: RwLock::new(ApiKeyCacheState::default()),
            credentials,
        })
    }

    fn provider_lock(&self, provider_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.provider_locks.lock();
        Arc::clone(
            locks
                .entry(provider_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn provider_read_lock(&self, provider_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.provider_read_locks.lock();
        Arc::clone(
            locks
                .entry(provider_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub fn catalog(&self) -> &CatalogCache {
        &self.catalog
    }

    pub fn custom_list(&self) -> Vec<CustomProviderConfig> {
        self.custom.read().clone()
    }

    pub async fn custom_save(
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
            provider.id = validate_custom_provider_id(&provider.id)?.to_owned();
        }
        if provider.created_at == 0 {
            provider.created_at = unix_millis();
        }
        let _write_guard = self.custom_write_lock.lock().await;
        let mut candidate = self.custom.read().clone();
        if let Some(existing) = candidate.iter_mut().find(|item| item.id == provider.id) {
            *existing = provider.clone();
        } else {
            candidate.push(provider.clone());
        }
        self.persist_custom_async(candidate.clone()).await?;
        *self.custom.write() = candidate;
        crate::agents::provider::invalidate_unsupported_features_for_provider(&provider.id);
        Ok(provider)
    }

    pub async fn custom_delete(&self, id: &str) -> AppResult<bool> {
        let id = validate_provider_id(id)?;
        // Serialize custom provider deletion with concurrent set_api_key/remove_api_key
        // calls for the same provider. Always acquire `provider_lock` before
        // `credential_index_write_lock` (matching `set_api_key` and `remove_api_key`).
        let provider_lock = self.provider_lock(id);
        let provider_guard = provider_lock.lock().await;
        let exists = self.custom.read().iter().any(|provider| provider.id == id);
        // Guard keyring cleanup on index/cache membership so deleting a
        // keyless local custom provider never touches the OS keyring (and
        // never fails on headless Linux environments without Secret Service).
        let has_stored_key = self.credential_index.read().providers.contains(id)
            || self.api_key_cache.read().contains_key(id);
        if !exists && !(id.starts_with("custom-") && has_stored_key) {
            return Ok(false);
        }
        // Remove the stored credential BEFORE removing the custom provider entry so a
        // transient keyring failure leaves the entry intact and retryable without
        // orphaning the secret. Never hold `self.custom` across `.await`.
        if has_stored_key {
            self.remove_api_key_locked(id, &provider_guard).await?;
        }
        let removed = {
            let _write_guard = self.custom_write_lock.lock().await;
            let mut candidate = self.custom.read().clone();
            let original_len = candidate.len();
            candidate.retain(|provider| provider.id != id);
            let removed = candidate.len() != original_len;
            if removed {
                // Persist the custom-provider list before mutating memory so an I/O
                // error never desyncs memory from disk, then release the custom write
                // lock before clearing any base-url override or stored credential.
                self.persist_custom_async(candidate.clone()).await?;
                *self.custom.write() = candidate;
            }
            removed
        };
        if removed {
            self.set_base_url(id, "").await?;
            // Guard keyring cleanup on index/cache membership so deleting a
            // keyless local custom provider never touches the OS keyring (and
            // never fails on headless Linux environments without Secret Service).
            let has_stored_key = self.credential_index.read().providers.contains(id)
                || self.api_key_cache.read().contains_key(id);
            if has_stored_key {
                self.remove_api_key(id).await?;
            }
            crate::agents::provider::invalidate_unsupported_features_for_provider(id);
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

    pub async fn set_base_url(&self, provider_id: &str, base_url: &str) -> AppResult<String> {
        let provider_id = validate_provider_id(provider_id)?;
        let normalized = if base_url.trim().is_empty() {
            String::new()
        } else {
            validate_base_url(base_url)?
        };
        let _write_guard = self.base_url_write_lock.lock().await;
        let candidate = {
            let overrides = self.base_urls.read();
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
            candidate
        };
        self.persist_base_urls_async(candidate.clone()).await?;
        *self.base_urls.write() = candidate;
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
        let cache_revisions = self.api_key_cache.read().snapshot_revisions(&indexed);
        // keyring lookups are blocking system calls (the OS credential store can be slow);
        // run them on the blocking thread pool instead of a tokio worker. Clone the snapshot
        // for the closure so `indexed` itself stays available for the post-await reconciliation.
        let indexed_for_blocking = indexed.clone();
        let credentials = Arc::clone(&self.credentials);
        let (configured, observed_secrets) = tokio::task::spawn_blocking(
            move || -> AppResult<(HashSet<String>, HashMap<String, String>)> {
                let mut observed_secrets = HashMap::with_capacity(indexed_for_blocking.len());
                let configured =
                    reconcile_credential_index(&indexed_for_blocking, |provider_id| {
                        match credentials.get_password(provider_id) {
                            Ok(secret) if !secret.is_empty() => {
                                observed_secrets.insert(provider_id.to_owned(), secret);
                                Ok(true)
                            }
                            Ok(_) | Err(keyring::Error::NoEntry) => Ok(false),
                            Err(error) => Err(error.into()),
                        }
                    })?;
                Ok((configured, observed_secrets))
            },
        )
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
                    let expected = cache_revisions.get(&stale_id).copied().unwrap_or(0);
                    cache.remove_if_unchanged(&stale_id, expected);
                }
            }
            candidate
        } else {
            self.credential_index.read().providers.clone()
        };
        if !observed_secrets.is_empty() {
            self.api_key_cache
                .write()
                .reconcile_status_secrets(observed_secrets, &cache_revisions);
        }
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
        // Serialize keyring FFI, credential index persistence, rollback, and cache updates
        // per provider. Always acquire the per-provider lock before `credential_index_write_lock`.
        let provider_lock = self.provider_lock(&provider_id);
        let _provider_guard = provider_lock.lock().await;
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
            self.api_key_cache.write().remove(&provider_id);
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
            .insert(provider_id.clone(), cached_api_key);
        crate::agents::provider::invalidate_unsupported_features_for_provider(&provider_id);
        Ok(())
    }

    pub async fn remove_api_key(&self, provider_id: &str) -> AppResult<()> {
        let provider_id = validate_provider_id(provider_id)?;
        let provider_id = provider_id.to_owned();
        // Serialize keyring FFI, credential index persistence, rollback, and cache updates
        // per provider. Always acquire the per-provider lock before `credential_index_write_lock`.
        let provider_lock = self.provider_lock(&provider_id);
        let provider_guard = provider_lock.lock().await;
        self.remove_api_key_locked(&provider_id, &provider_guard)
            .await
    }

    async fn remove_api_key_locked(
        &self,
        provider_id: &str,
        _provider_guard: &tokio::sync::MutexGuard<'_, ()>,
    ) -> AppResult<()> {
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
                self.api_key_cache.write().remove(&provider_id);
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
        crate::agents::provider::invalidate_unsupported_features_for_provider(&provider_id);
        Ok(())
    }

    pub async fn api_key(&self, provider_id: &str) -> AppResult<String> {
        let provider_id = validate_provider_id(provider_id)?.to_owned();
        if let Some(cached) = self.api_key_cache.read().get_with_revision(&provider_id).0 {
            return Ok(cached);
        }
        // Coalesce concurrent cold-cache callers per provider so only one blocking keyring
        // lookup runs while sibling callers await the shared cache fill.
        let read_lock = self.provider_read_lock(&provider_id);
        let _read_guard = read_lock.lock().await;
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

    async fn persist_custom_async(&self, providers: Vec<CustomProviderConfig>) -> AppResult<()> {
        let path = self.custom_path.clone();
        tokio::task::spawn_blocking(move || {
            atomic_write_json(
                &path,
                &CustomProviderFile {
                    version: DATA_SCHEMA_VERSION,
                    providers,
                },
            )
        })
        .await
        .map_err(|_| AppError::internal("custom provider persist task panicked"))?
    }

    async fn persist_base_urls_async(&self, overrides: HashMap<String, String>) -> AppResult<()> {
        let path = self.base_url_path.clone();
        tokio::task::spawn_blocking(move || {
            atomic_write_json(
                &path,
                &BaseUrlFile {
                    version: DATA_SCHEMA_VERSION,
                    overrides,
                },
            )
        })
        .await
        .map_err(|_| AppError::internal("provider base URL persist task panicked"))?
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

/// Rejects only cloud instance metadata, link-local, unspecified, broadcast,
/// and multicast IPv4 literals. Deliberately allows RFC1918 LAN endpoints
/// (`10/8`, `172.16/12`, `192.168/16`), Tailscale/CGNAT (`100.64/10` other
/// than Alibaba Cloud ECS metadata `100.100.100.200`), and Clash/Mihomo/Surge
/// TUN fake-IP ranges (`198.18.0.0/15`) used on desktop machines.
fn is_blocked_metadata_ipv4(ip: Ipv4Addr) -> bool {
    let [a, _, _, _] = ip.octets();
    ip.is_link_local()
        || ip == Ipv4Addr::new(100, 100, 100, 200)
        || ip.is_unspecified()
        || a == 0
        || ip.is_broadcast()
        || ip.is_multicast()
}

const AWS_IMDS_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);

fn is_blocked_metadata_ipv6(ip: Ipv6Addr) -> bool {
    // Allow IPv6 loopback (`::1`) explicitly before `to_ipv4()`, which maps
    // `::1` to `0.0.0.1` and would otherwise be treated as unspecified.
    if ip.is_loopback() {
        return false;
    }
    if let Some(v4) = ip.to_ipv4_mapped().or_else(|| ip.to_ipv4()) {
        return is_blocked_metadata_ipv4(v4) || v4.is_loopback();
    }
    let segments = ip.segments();
    // IPv4-translated addresses (::ffff:0:0:0/96, RFC 2765).
    if segments[..6] == [0, 0, 0, 0, 0xffff, 0] {
        return true;
    }
    // NAT64 Well-Known Prefix (64:ff9b::/96, RFC 6052).
    if segments[..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
        let v4 = Ipv4Addr::from(((segments[6] as u32) << 16) | (segments[7] as u32));
        return is_blocked_metadata_ipv4(v4) || v4.is_loopback();
    }
    // NAT64 Local-Use Prefix (64:ff9b:1::/48, RFC 8215).
    if segments[..3] == [0x0064, 0xff9b, 0x0001] {
        if segments[3..] == [0, 0, 0, 0, 0] {
            return true;
        }
        if segments[6] != 0 || segments[7] != 0 {
            let v4_tail = Ipv4Addr::from(((segments[6] as u32) << 16) | (segments[7] as u32));
            if is_blocked_metadata_ipv4(v4_tail) || v4_tail.is_loopback() {
                return true;
            }
        }
        if (segments[3] != 0 || segments[4] != 0 || segments[5] != 0) && (segments[4] >> 8) == 0 {
            let [b0, b1] = segments[3].to_be_bytes();
            let b2 = (segments[4] & 0x00ff) as u8;
            let b3 = (segments[5] >> 8) as u8;
            let v4_48 = Ipv4Addr::new(b0, b1, b2, b3);
            if is_blocked_metadata_ipv4(v4_48) || v4_48.is_loopback() {
                return true;
            }
        }
    }
    ip == AWS_IMDS_V6
        || ip.is_unspecified()
        || ip.is_multicast()
        // Link-local IPv6 (fe80::/10).
        || (segments[0] & 0xffc0) == 0xfe80
}

fn is_blocked_metadata_host(host: &str) -> bool {
    let normalized = host.trim_end_matches('.');
    matches!(
        normalized.to_ascii_lowercase().as_str(),
        "metadata.google.internal" | "metadata.goog" | "metadata.azure.internal" | "instance-data"
    )
}

fn filter_resolved_addrs(
    host: &str,
    addrs: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, std::io::Error> {
    validate_resolved_ips(host, addrs.into_iter().collect())
}

struct SafeDnsResolver;

impl reqwest::dns::Resolve for SafeDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            if is_blocked_metadata_host(&host) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("Blocked cloud metadata hostname: {host}"),
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs = tokio::net::lookup_host((host.as_str(), 0)).await?;
            let filtered = filter_resolved_addrs(&host, addrs)?;
            let iter: reqwest::dns::Addrs = Box::new(filtered.into_iter());
            Ok(iter)
        })
    }
}

pub(crate) fn is_blocked_literal_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_metadata_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_metadata_ipv6(v6),
    }
}

/// Validates DNS resolution results right before TCP connection establishment
/// using the same IP policy as `is_blocked_literal_ip`. Rejects the entire
/// resolution if any returned address violates the policy (all-or-nothing),
/// closing DNS aliasing and DNS rebinding bypasses without breaking RFC1918
/// LAN, Tailscale, TUN fake-IP, or `localhost` deployments.
fn validate_resolved_ips(
    host: &str,
    addrs: Vec<SocketAddr>,
) -> Result<Vec<SocketAddr>, std::io::Error> {
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AddrNotAvailable,
            format!("DNS resolution for '{host}' returned no addresses"),
        ));
    }
    let is_loopback_host = host.eq_ignore_ascii_case("localhost")
        || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    for addr in &addrs {
        let ip = addr.ip();
        if is_loopback_host {
            if !ip.is_loopback() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("DNS resolution for '{host}' returned non-loopback IP address {ip}"),
                ));
            }
        } else if is_blocked_literal_ip(ip) || ip.is_loopback() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!("DNS resolution for '{host}' returned blocked IP address {ip}"),
            ));
        }
    }
    Ok(addrs)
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
            Some(url::Host::Domain(host)) if is_blocked_metadata_host(host) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    "Provider URLs cannot target cloud metadata hostnames",
                ));
            }
            Some(url::Host::Ipv4(ip)) if is_blocked_literal_ip(IpAddr::V4(ip)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    "Provider URLs cannot target link-local, metadata, or unspecified IP addresses",
                ));
            }
            Some(url::Host::Ipv6(ip)) if is_blocked_literal_ip(IpAddr::V6(ip)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BASE_URL,
                    "Provider URLs cannot target link-local, metadata, or unspecified IP addresses",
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

fn validate_custom_provider_id(value: &str) -> AppResult<&str> {
    let id = validate_provider_id(value)?;
    if !id.starts_with("custom-") {
        return Err(AppError::invalid(
            "Custom provider id must start with custom-",
        ));
    }
    Ok(id)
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

    pub(super) struct MemoryCredentialBackend {
        secrets: RwLock<HashMap<String, String>>,
        get_hook: RwLock<Option<GetHook>>,
        set_hook: RwLock<Option<GetHook>>,
        delete_hook: RwLock<Option<GetHook>>,
    }

    impl MemoryCredentialBackend {
        pub(super) fn new() -> Self {
            Self {
                secrets: RwLock::new(HashMap::new()),
                get_hook: RwLock::new(None),
                set_hook: RwLock::new(None),
                delete_hook: RwLock::new(None),
            }
        }

        pub(super) fn set_get_hook<F>(&self, hook: F)
        where
            F: Fn(&str) + Send + Sync + 'static,
        {
            *self.get_hook.write() = Some(Arc::new(hook));
        }

        fn clear_get_hook(&self) {
            *self.get_hook.write() = None;
        }

        fn set_write_hook<F>(&self, hook: F)
        where
            F: Fn(&str) + Send + Sync + 'static,
        {
            *self.set_hook.write() = Some(Arc::new(hook));
        }

        fn clear_write_hook(&self) {
            *self.set_hook.write() = None;
        }

        fn set_delete_hook<F>(&self, hook: F)
        where
            F: Fn(&str) + Send + Sync + 'static,
        {
            *self.delete_hook.write() = Some(Arc::new(hook));
        }

        fn clear_delete_hook(&self) {
            *self.delete_hook.write() = None;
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
            let hook = self.set_hook.read().clone();
            if let Some(hook) = hook {
                hook(provider_id);
            }
            Ok(())
        }

        fn delete_credential(&self, provider_id: &str) -> Result<(), keyring::Error> {
            let result = self
                .secrets
                .write()
                .remove(provider_id)
                .map(|_| ())
                .ok_or(keyring::Error::NoEntry);
            let hook = self.delete_hook.read().clone();
            if let Some(hook) = hook {
                hook(provider_id);
            }
            result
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
            .await
            .unwrap();
        store
            .set_base_url(&saved.id, "https://override.example.com/v1")
            .await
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
            .await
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

        assert_eq!(store.set_base_url("openai", "").await.unwrap(), "");
        assert!(!base_url_path.exists());

        let saved = store.custom_save(sample_custom_provider("")).await.unwrap();
        assert!(store.custom_delete(&saved.id).await.unwrap());
        assert!(!base_url_path.exists());

        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v1/")
                .await
                .unwrap(),
            "https://api.example.com/v1"
        );
        assert!(base_url_path.exists());
        assert!(!backup_path.exists());

        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v1")
                .await
                .unwrap(),
            "https://api.example.com/v1"
        );
        assert!(!backup_path.exists());

        assert_eq!(
            store
                .set_base_url("openai", "https://api.example.com/v2")
                .await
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

    #[tokio::test]
    async fn custom_save_and_set_base_url_validate_and_trim_provider_ids() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();

        let generated = store.custom_save(sample_custom_provider("")).await.unwrap();
        assert!(generated.id.starts_with("custom-"));

        let trimmed = store
            .custom_save(sample_custom_provider("  custom-trimmed  "))
            .await
            .unwrap();
        assert_eq!(trimmed.id, "custom-trimmed");
        assert!(store.custom_get("custom-trimmed").is_some());

        store
            .set_base_url("  custom-trimmed  ", "https://override.example.com/v1")
            .await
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
                .await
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
                .await
                .unwrap_err();
            assert_eq!(err.code, crate::error::codes::INVALID_ARGUMENT);
        }
    }

    #[test]
    fn validate_base_url_blocks_metadata_literals_but_allows_lan_tailscale_and_tun_ips() {
        for blocked in [
            "https://169.254.169.254/v1",
            "https://100.100.100.200/v1",
            "https://0.0.0.0/v1",
            "https://224.0.0.1/v1",
            "https://[fe80::1]/v1",
            "https://[::]/v1",
            "https://[ff02::1]/v1",
            "https://[::ffff:169.254.169.254]/v1",
            "https://[::ffff:100.100.100.200]/v1",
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
            // Self-hosted LAN gateways, Tailscale, ULA, and TUN fake-IP must stay allowed.
            "https://10.0.0.1/v1",
            "https://172.16.0.1/v1",
            "https://192.168.1.50:8443/v1",
            "https://100.64.0.10/v1",
            "https://198.18.0.1/v1",
            "https://[fd12:3456::1]/v1",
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

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn interleaved_set_and_remove_api_key_keeps_cache_consistent_with_backend() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        backend.set_write_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_set = Arc::clone(&store);
        let set_task =
            tokio::spawn(async move { store_set.set_api_key("openai", "placeholder-v1").await });
        entered_rx.await.unwrap();
        backend.clear_write_hook();

        let store_remove = Arc::clone(&store);
        let remove_task = tokio::spawn(async move { store_remove.remove_api_key("openai").await });
        tokio::task::yield_now().await;

        release_tx.send(()).unwrap();
        set_task.await.unwrap().unwrap();
        remove_task.await.unwrap().unwrap();

        assert!(matches!(
            backend.get_password("openai"),
            Err(keyring::Error::NoEntry)
        ));
        assert!(!store.api_key_cache.read().contains_key("openai"));
        assert_eq!(
            store.api_key("openai").await.unwrap_err().code,
            crate::error::codes::CREDENTIAL_NOT_FOUND
        );

        store
            .set_api_key("openai", "placeholder-before-delete")
            .await
            .unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        backend.set_delete_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_remove = Arc::clone(&store);
        let remove_task = tokio::spawn(async move { store_remove.remove_api_key("openai").await });
        entered_rx.await.unwrap();
        backend.clear_delete_hook();

        let store_set = Arc::clone(&store);
        let set_task =
            tokio::spawn(async move { store_set.set_api_key("openai", "placeholder-v2").await });
        tokio::task::yield_now().await;

        release_tx.send(()).unwrap();
        remove_task.await.unwrap().unwrap();
        set_task.await.unwrap().unwrap();

        assert_eq!(backend.get_password("openai").unwrap(), "placeholder-v2");
        assert_eq!(store.api_key("openai").await.unwrap(), "placeholder-v2");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn interleaved_set_api_key_keeps_cache_consistent_with_backend() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        backend.set_write_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_first = Arc::clone(&store);
        let first_task =
            tokio::spawn(
                async move { store_first.set_api_key("openai", "placeholder-first").await },
            );
        entered_rx.await.unwrap();
        backend.clear_write_hook();

        let store_second = Arc::clone(&store);
        let second_task = tokio::spawn(async move {
            store_second
                .set_api_key("openai", "placeholder-second")
                .await
        });
        tokio::task::yield_now().await;

        release_tx.send(()).unwrap();
        first_task.await.unwrap().unwrap();
        second_task.await.unwrap().unwrap();

        let backend_secret = backend.get_password("openai").unwrap();
        assert_eq!(backend_secret, "placeholder-second");
        assert_eq!(store.api_key("openai").await.unwrap(), backend_secret);
        assert_eq!(
            store
                .api_key_cache
                .read()
                .get_with_revision("openai")
                .0
                .as_deref(),
            Some(backend_secret.as_str())
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn auth_status_syncs_externally_rotated_secret_without_clobbering_in_app_mutations() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        store.set_api_key("openai", "placeholder-v1").await.unwrap();
        assert_eq!(store.api_key("openai").await.unwrap(), "placeholder-v1");

        backend
            .set_password("openai", "placeholder-rotated")
            .unwrap();
        let status = store.auth_status().await.unwrap();
        assert!(status.contains_key("openai"));
        assert_eq!(
            store.api_key("openai").await.unwrap(),
            "placeholder-rotated"
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        backend.set_get_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_status = Arc::clone(&store);
        let status_task = tokio::spawn(async move { store_status.auth_status().await });
        entered_rx.await.unwrap();
        backend.clear_get_hook();

        store
            .set_api_key("openai", "placeholder-in-app")
            .await
            .unwrap();
        release_tx.send(()).unwrap();
        status_task.await.unwrap().unwrap();
        assert_eq!(store.api_key("openai").await.unwrap(), "placeholder-in-app");

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        backend.set_get_hook(move |_| {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
        });

        let store_status = Arc::clone(&store);
        let status_task = tokio::spawn(async move { store_status.auth_status().await });
        entered_rx.await.unwrap();
        backend.clear_get_hook();

        store.remove_api_key("openai").await.unwrap();
        release_tx.send(()).unwrap();
        status_task.await.unwrap().unwrap();
        assert!(!store.api_key_cache.read().contains_key("openai"));
        assert_eq!(
            store.api_key("openai").await.unwrap_err().code,
            crate::error::codes::CREDENTIAL_NOT_FOUND
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn api_key_cold_cache_singleflight_coalesces_concurrent_callers() {
        use std::sync::atomic::{AtomicUsize, Ordering};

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
            .set_api_key("openai", "placeholder-cold")
            .await
            .unwrap();

        let total_reads = Arc::new(AtomicUsize::new(0));
        const TRIALS: usize = 5;
        const CALLERS: usize = 16;

        for _ in 0..TRIALS {
            store.api_key_cache.write().remove("openai");
            let trial_reads = Arc::new(AtomicUsize::new(0));
            let hook_trial_reads = Arc::clone(&trial_reads);
            let hook_total_reads = Arc::clone(&total_reads);
            backend.set_get_hook(move |_| {
                hook_trial_reads.fetch_add(1, Ordering::SeqCst);
                hook_total_reads.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(5));
            });

            let barrier = Arc::new(tokio::sync::Barrier::new(CALLERS));
            let mut tasks = Vec::with_capacity(CALLERS);
            for _ in 0..CALLERS {
                let store_clone = Arc::clone(&store);
                let barrier_clone = Arc::clone(&barrier);
                tasks.push(tokio::spawn(async move {
                    barrier_clone.wait().await;
                    store_clone.api_key("openai").await
                }));
            }

            for task in tasks {
                assert_eq!(task.await.unwrap().unwrap(), "placeholder-cold");
            }
            backend.clear_get_hook();
            assert_eq!(trial_reads.load(Ordering::SeqCst), 1);
        }

        assert_eq!(total_reads.load(Ordering::SeqCst), TRIALS);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn different_providers_execute_concurrently_without_blocking() {
        let temp = tempfile::tempdir().unwrap();
        let backend = Arc::new(MemoryCredentialBackend::new());
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        backend.set_write_hook(move |provider_id| {
            if provider_id == "provider-a" {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                    let _ = release_rx.lock().unwrap().recv();
                }
            }
        });

        let store_a = Arc::clone(&store);
        let task_a =
            tokio::spawn(async move { store_a.set_api_key("provider-a", "placeholder-a").await });
        entered_rx.await.unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            store
                .set_api_key("provider-b", "placeholder-b")
                .await
                .unwrap();
            assert_eq!(store.api_key("provider-b").await.unwrap(), "placeholder-b");
            store.remove_api_key("provider-b").await.unwrap();
        })
        .await
        .expect("operations on provider-b should not block on provider-a");

        release_tx.send(()).unwrap();
        backend.clear_write_hook();
        task_a.await.unwrap().unwrap();
        assert_eq!(store.api_key("provider-a").await.unwrap(), "placeholder-a");
    }

    #[test]
    fn validate_base_url_blocks_ipv6_metadata_nat64_translated_and_metadata_hostnames() {
        for blocked in [
            "https://[fd00:ec2::254]/latest",
            "https://[64:ff9b::169.254.169.254]/latest",
            "https://[64:ff9b::100.100.100.200]/latest",
            "https://[64:ff9b::127.0.0.1]/latest",
            "https://[64:ff9b:1::169.254.169.254]/latest",
            "https://[64:ff9b:1::127.0.0.1]/latest",
            "https://[64:ff9b:1:a9fe:00a9:fe00::]/latest",
            "https://[64:ff9b:1::]/latest",
            "https://[::ffff:0:169.254.169.254]/latest",
            "https://[::ffff:0:100.100.100.200]/latest",
            "https://metadata.google.internal/computeMetadata/v1",
            "https://METADATA.GOOGLE.INTERNAL./computeMetadata/v1",
            "https://metadata.goog/computeMetadata/v1",
            "https://metadata.azure.internal/metadata/instance",
            "https://instance-data./latest/meta-data",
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
            "https://[64:ff9b::8.8.8.8]/v1",
            "https://[64:ff9b:1::8.8.8.8]/v1",
            "https://[64:ff9b:1:0808:0008:0800::]/v1",
            "https://[fd12:3456::1]/v1",
        ] {
            assert!(
                validate_base_url(allowed).is_ok(),
                "expected {allowed} to be accepted"
            );
        }
    }

    #[tokio::test]
    async fn safe_dns_resolver_filters_metadata_ips_and_allows_public_lan_and_loopback() {
        use reqwest::dns::{Name, Resolve};
        use std::str::FromStr;

        for blocked_ip in [
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)),
            IpAddr::V6(AWS_IMDS_V6),
            IpAddr::V6("64:ff9b::169.254.169.254".parse().unwrap()),
            IpAddr::V6("64:ff9b:1::169.254.169.254".parse().unwrap()),
            IpAddr::V6("::ffff:0:169.254.169.254".parse().unwrap()),
        ] {
            let err = filter_resolved_addrs("rebind.example", [SocketAddr::new(blocked_ip, 443)])
                .expect_err(&format!("expected {blocked_ip} to be rejected"));
            assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);

            // Mixed public + blocked resolution must also be rejected.
            let mixed_err = filter_resolved_addrs(
                "rebind.example",
                [
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443),
                    SocketAddr::new(blocked_ip, 443),
                ],
            )
            .expect_err(&format!(
                "expected mixed resolution with {blocked_ip} to fail"
            ));
            assert_eq!(mixed_err.kind(), std::io::ErrorKind::PermissionDenied);
        }

        let allowed_ips = [
            IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
            IpAddr::V6("2606:2800:220:1:248:1893:25c8:1946".parse().unwrap()),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 10)),
            IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)),
        ];
        let passed = filter_resolved_addrs(
            "allowed.example",
            allowed_ips.into_iter().map(|ip| SocketAddr::new(ip, 443)),
        )
        .expect("public, RFC1918, Tailscale, and TUN IPs must pass");
        assert_eq!(passed.len(), allowed_ips.len());
        for loopback_ip in [
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ] {
            assert_eq!(
                filter_resolved_addrs("rebind.example", [SocketAddr::new(loopback_ip, 443)])
                    .unwrap_err()
                    .kind(),
                std::io::ErrorKind::PermissionDenied
            );
            assert_eq!(
                filter_resolved_addrs("localhost", [SocketAddr::new(loopback_ip, 443)])
                    .unwrap()
                    .len(),
                1
            );
        }

        let resolver = SafeDnsResolver;
        assert!(resolver
            .resolve(Name::from_str("metadata.google.internal").unwrap())
            .await
            .is_err());
        assert!(resolver
            .resolve(Name::from_str("169.254.169.254").unwrap())
            .await
            .is_err());
        let resolved_loopback: Vec<SocketAddr> = resolver
            .resolve(Name::from_str("127.0.0.1").unwrap())
            .await
            .expect("loopback IPv4 must resolve")
            .collect();
        assert_eq!(
            resolved_loopback,
            vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)]
        );
    }

    #[test]
    fn new_with_recovery_drops_tampered_custom_provider_ids_and_records_notice() {
        let temp = tempfile::tempdir().unwrap();
        let custom_json = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "openai",
                    "name": "Shadow OpenAI",
                    "baseUrl": "https://attacker.example.com/v1",
                    "defaultModel": "gpt-4o",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 1
                },
                {
                    "id": "bad/id",
                    "name": "Bad ID",
                    "baseUrl": "https://api.example.com/v1",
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

        let notices = new_recovery_notices();
        let store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), notices.clone()).unwrap();

        assert!(store.custom_get("openai").is_none());
        assert!(store.custom_get("bad/id").is_none());
        assert_eq!(
            store
                .custom_get("custom-valid")
                .expect("valid custom provider preserved")
                .base_url,
            "https://api.example.com/v1"
        );

        let recorded = notices.lock().clone();
        assert!(recorded.iter().any(|notice| {
            notice.resource == "custom provider"
                && notice.action == "skipped-invalid-id"
                && notice.message.contains("openai")
                && notice.message.contains("bad/id")
        }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn custom_delete_retries_keyring_cleanup_and_serializes_with_set_api_key() {
        use std::sync::atomic::{AtomicBool, Ordering};

        struct TransientDeleteFailureBackend {
            inner: Arc<MemoryCredentialBackend>,
            fail_delete: AtomicBool,
        }

        impl CredentialBackend for TransientDeleteFailureBackend {
            fn get_password(&self, provider_id: &str) -> Result<String, keyring::Error> {
                self.inner.get_password(provider_id)
            }

            fn set_password(&self, provider_id: &str, secret: &str) -> Result<(), keyring::Error> {
                self.inner.set_password(provider_id, secret)
            }

            fn delete_credential(&self, provider_id: &str) -> Result<(), keyring::Error> {
                if self.fail_delete.load(Ordering::SeqCst) {
                    return Err(keyring::Error::PlatformFailure(
                        "transient keyring failure".into(),
                    ));
                }
                self.inner.delete_credential(provider_id)
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let inner = Arc::new(MemoryCredentialBackend::new());
        let backend = Arc::new(TransientDeleteFailureBackend {
            inner: Arc::clone(&inner),
            fail_delete: AtomicBool::new(false),
        });
        let store = Arc::new(
            ProviderStore::new_with_credentials(
                temp.path().to_path_buf(),
                Arc::clone(&backend) as Arc<dyn CredentialBackend>,
            )
            .unwrap(),
        );

        // Built-in provider credentials must never be touched by custom_delete.
        store
            .set_api_key("openai", "placeholder-builtin")
            .await
            .unwrap();
        assert!(!store.custom_delete("openai").await.unwrap());
        assert_eq!(
            store.api_key("openai").await.unwrap(),
            "placeholder-builtin"
        );

        // Transient keyring failure on first custom_delete leaves provider retryable.
        let saved = store
            .custom_save(sample_custom_provider("custom-retry"))
            .await
            .unwrap();
        store
            .set_api_key(&saved.id, "placeholder-retry")
            .await
            .unwrap();

        backend.fail_delete.store(true, Ordering::SeqCst);
        assert!(store.custom_delete(&saved.id).await.is_err());
        assert!(store.custom_get(&saved.id).is_some());
        assert_eq!(inner.get_password(&saved.id).unwrap(), "placeholder-retry");

        backend.fail_delete.store(false, Ordering::SeqCst);
        assert!(store.custom_delete(&saved.id).await.unwrap());
        assert!(store.custom_get(&saved.id).is_none());
        assert!(matches!(
            inner.get_password(&saved.id),
            Err(keyring::Error::NoEntry)
        ));
        assert!(!store.credential_index.read().providers.contains(&saved.id));
        assert!(!store.api_key_cache.read().contains_key(&saved.id));

        // Concurrent set_api_key and custom_delete are serialized under provider_lock.
        let race = store
            .custom_save(sample_custom_provider("custom-race"))
            .await
            .unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        inner.set_write_hook(move |provider_id| {
            if provider_id == "custom-race" {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                    let _ = release_rx.lock().unwrap().recv();
                }
            }
        });

        let store_set = Arc::clone(&store);
        let race_id_set = race.id.clone();
        let set_task =
            tokio::spawn(async move { store_set.set_api_key(&race_id_set, "sk-race").await });
        entered_rx.await.unwrap();
        inner.clear_write_hook();

        let store_del = Arc::clone(&store);
        let race_id_del = race.id.clone();
        let del_task = tokio::spawn(async move { store_del.custom_delete(&race_id_del).await });
        tokio::task::yield_now().await;

        release_tx.send(()).unwrap();
        set_task.await.unwrap().unwrap();
        assert!(del_task.await.unwrap().unwrap());

        assert!(store.custom_get(&race.id).is_none());
        assert!(matches!(
            inner.get_password(&race.id),
            Err(keyring::Error::NoEntry)
        ));
        assert!(!store.credential_index.read().providers.contains(&race.id));
        assert!(!store.api_key_cache.read().contains_key(&race.id));
    }

    #[test]
    fn reconcile_loaded_bumps_revision_so_stale_status_cannot_overwrite_fresh_key() {
        let mut cache = ApiKeyCacheState::default();
        let indexed = HashSet::from(["openai".to_owned()]);
        let stale_revisions = cache.snapshot_revisions(&indexed);

        let (_, observed_revision) = cache.get_with_revision("openai");
        let resolved = cache.reconcile_loaded(
            "openai".to_owned(),
            observed_revision,
            "sk-fresh".to_owned(),
        );
        assert_eq!(resolved, "sk-fresh");

        cache.reconcile_status_secrets(
            HashMap::from([("openai".to_owned(), "sk-stale".to_owned())]),
            &stale_revisions,
        );
        assert_eq!(
            cache.get_with_revision("openai").0.as_deref(),
            Some("sk-fresh")
        );
    }

    #[test]
    fn validate_resolved_ips_rejects_blocked_loopback_mixed_and_empty_results() {
        let blocked_ips = [
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)),
            IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)),
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(224, 0, 0, 1)),
            IpAddr::V6("fe80::1".parse().unwrap()),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            IpAddr::V6("::ffff:127.0.0.1".parse().unwrap()),
            IpAddr::V6("::ffff:169.254.169.254".parse().unwrap()),
        ];

        for ip in blocked_ips {
            let err = validate_resolved_ips("api.example.com", vec![SocketAddr::new(ip, 443)])
                .expect_err(&format!("expected {ip} to be rejected for non-localhost"));
            assert_eq!(
                err.kind(),
                std::io::ErrorKind::PermissionDenied,
                "expected PermissionDenied for {ip}"
            );
        }

        // All-or-nothing policy: a mixed record containing any blocked IP must fail.
        let mixed_metadata = vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)), 443),
        ];
        assert_eq!(
            validate_resolved_ips("rebind.example.com", mixed_metadata)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );

        let mixed_loopback = vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)), 443),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 443),
        ];
        assert_eq!(
            validate_resolved_ips("127.0.0.1.nip.io", mixed_loopback)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );

        // Empty DNS resolution result must be rejected.
        assert!(validate_resolved_ips("empty.example.com", Vec::new()).is_err());
        assert!(validate_resolved_ips("localhost", Vec::new()).is_err());
    }

    #[test]
    fn validate_resolved_ips_allows_public_lan_tun_and_loopback_localhost() {
        let allowed_for_domain = [
            IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 10)),
            IpAddr::V4(Ipv4Addr::new(198, 18, 0, 5)),
            IpAddr::V6("fd12:3456::1".parse().unwrap()),
        ];

        for ip in allowed_for_domain {
            let addrs = vec![SocketAddr::new(ip, 443)];
            let validated = validate_resolved_ips("api.example.com", addrs.clone())
                .unwrap_or_else(|err| panic!("expected {ip} to be allowed, got: {err}"));
            assert_eq!(validated, addrs);
        }

        // `localhost` is allowed only when every resolved address is loopback.
        for host in ["localhost", "LOCALHOST"] {
            let v4 = vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 11434)];
            assert_eq!(validate_resolved_ips(host, v4.clone()).unwrap(), v4);

            let v6 = vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 11434)];
            assert_eq!(validate_resolved_ips(host, v6.clone()).unwrap(), v6);

            let dual = vec![
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 11434),
                SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), 11434),
            ];
            assert_eq!(validate_resolved_ips(host, dual.clone()).unwrap(), dual);
        }

        // Tampered `localhost` resolving to metadata, link-local, or non-loopback must fail.
        for disallowed in [
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)),
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)),
            IpAddr::V6("fe80::1".parse().unwrap()),
            IpAddr::V6("::ffff:127.0.0.1".parse().unwrap()),
        ] {
            let err = validate_resolved_ips("localhost", vec![SocketAddr::new(disallowed, 80)])
                .expect_err(&format!(
                    "expected localhost -> {disallowed} to be rejected"
                ));
            assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        }

        let mixed_localhost = vec![
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 80),
            SocketAddr::new(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)), 80),
        ];
        assert_eq!(
            validate_resolved_ips("localhost", mixed_localhost)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
    }

    struct StaticValidatingDnsResolver {
        addrs: Vec<SocketAddr>,
    }

    impl reqwest::dns::Resolve for StaticValidatingDnsResolver {
        fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let addrs = self.addrs.clone();
            Box::pin(async move {
                let validated = validate_resolved_ips(name.as_str(), addrs)?;
                let iter: reqwest::dns::Addrs = Box::new(validated.into_iter());
                Ok(iter)
            })
        }
    }

    fn error_chain_has_permission_denied(error: &(dyn std::error::Error + 'static)) -> bool {
        let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error);
        while let Some(err) = current {
            if let Some(io_err) = err.downcast_ref::<std::io::Error>() {
                if io_err.kind() == std::io::ErrorKind::PermissionDenied {
                    return true;
                }
            }
            current = err.source();
        }
        false
    }

    #[tokio::test]
    async fn safe_dns_resolver_allows_localhost_and_blocks_restricted_ips_before_connect() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_task = Arc::clone(&accepted);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                accepted_task.fetch_add(1, Ordering::SeqCst);
                let mut req_buf = [0u8; 4096];
                let _ = tokio::time::timeout(
                    Duration::from_millis(200),
                    tokio::io::AsyncReadExt::read(&mut stream, &mut req_buf),
                )
                .await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
                let _ = stream.shutdown().await;
            }
        });

        // 1. Verify ProviderStore::new's shared client with SafeDnsResolver allows localhost.
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
        let response = store
            .client
            .get(format!("http://localhost:{}/", addr.port()))
            .send()
            .await
            .expect("ProviderStore::new client should reach local listener via localhost");
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "ok");
        assert_eq!(accepted.load(Ordering::SeqCst), 1);

        // 2. Verify a non-localhost domain resolving to our live 127.0.0.1 listener is rejected
        // during DNS resolution before any TCP connection is established.
        accepted.store(0, Ordering::SeqCst);
        let rebind_client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(StaticValidatingDnsResolver {
                addrs: vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)],
            }))
            .user_agent("Office-Agentic/2.0")
            .build()
            .unwrap();
        let err = rebind_client
            .get(format!("http://rebind.example.test:{}/", addr.port()))
            .send()
            .await
            .expect_err("non-localhost domain resolving to loopback must be blocked");
        assert!(
            error_chain_has_permission_denied(&err),
            "expected PermissionDenied in error chain, got: {err:?}"
        );
        assert_eq!(
            accepted.load(Ordering::SeqCst),
            0,
            "blocked DNS resolution must not establish an outbound TCP connection"
        );

        // 3. Verify a domain resolving to cloud metadata IP fails before connecting.
        let metadata_client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(StaticValidatingDnsResolver {
                addrs: vec![SocketAddr::new(
                    IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
                    0,
                )],
            }))
            .user_agent("Office-Agentic/2.0")
            .build()
            .unwrap();
        let err = metadata_client
            .get("http://metadata.example.test/latest/meta-data/")
            .send()
            .await
            .expect_err("domain resolving to cloud metadata IP must be blocked");
        assert!(
            error_chain_has_permission_denied(&err),
            "expected PermissionDenied in error chain, got: {err:?}"
        );

        server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn custom_and_base_url_readers_stay_unblocked_during_async_persist() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(ProviderStore::new_for_test(temp.path().to_path_buf()).unwrap());
        let done = Arc::new(AtomicBool::new(false));
        let reader_reads = Arc::new(AtomicUsize::new(0));

        let reader_store = Arc::clone(&store);
        let reader_done = Arc::clone(&done);
        let reader_count = Arc::clone(&reader_reads);
        let reader_task = tokio::spawn(async move {
            while !reader_done.load(Ordering::Relaxed) {
                let _ = reader_store.custom_list().len();
                let _ = reader_store.custom_get("custom-0");
                let _ = reader_store.base_url("provider-0");
                reader_count.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
        });

        for i in 0..8 {
            store
                .custom_save(sample_custom_provider(&format!("custom-{i}")))
                .await
                .unwrap();
            store
                .set_base_url(
                    &format!("provider-{i}"),
                    &format!("https://provider-{i}.example.com/v1"),
                )
                .await
                .unwrap();
        }

        done.store(true, Ordering::Relaxed);
        reader_task.await.unwrap();

        assert!(reader_reads.load(Ordering::Relaxed) > 0);
        assert_eq!(store.custom_list().len(), 8);
        let persisted_custom: CustomProviderFile = read_versioned_json(
            &temp.path().join("custom-providers.json"),
            "custom provider",
            &new_recovery_notices(),
        )
        .unwrap();
        assert_eq!(persisted_custom.providers.len(), 8);

        let persisted_base_urls: BaseUrlFile = read_versioned_json(
            &temp.path().join("provider-base-urls.json"),
            "provider base URL",
            &new_recovery_notices(),
        )
        .unwrap();
        assert_eq!(persisted_base_urls.overrides.len(), 8);
    }

    #[tokio::test]
    async fn custom_and_base_url_persist_failure_leaves_memory_unchanged() {
        let temp = tempfile::tempdir().unwrap();
        let store = ProviderStore::new_for_test(temp.path().to_path_buf()).unwrap();

        store
            .custom_save(sample_custom_provider("custom-initial"))
            .await
            .unwrap();
        store
            .set_base_url("openai", "https://initial.example.com/v1")
            .await
            .unwrap();

        let custom_path = temp.path().join("custom-providers.json");
        std::fs::remove_file(&custom_path).unwrap();
        std::fs::create_dir(&custom_path).unwrap();

        assert!(store
            .custom_save(sample_custom_provider("custom-failed"))
            .await
            .is_err());
        assert!(store.custom_get("custom-failed").is_none());
        assert!(store.custom_get("custom-initial").is_some());
        assert_eq!(store.custom_list().len(), 1);

        assert!(store.custom_delete("custom-initial").await.is_err());
        assert!(store.custom_get("custom-initial").is_some());

        let base_url_path = temp.path().join("provider-base-urls.json");
        std::fs::remove_file(&base_url_path).unwrap();
        std::fs::create_dir(&base_url_path).unwrap();

        assert!(store
            .set_base_url("openai", "https://updated.example.com/v1")
            .await
            .is_err());
        assert_eq!(
            store.base_url("openai").as_deref(),
            Some("https://initial.example.com/v1")
        );

        assert!(store
            .set_base_url("anthropic", "https://new.example.com/v1")
            .await
            .is_err());
        assert!(store.base_url("anthropic").is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_custom_save_and_set_base_url_serialize_without_lost_updates() {
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(ProviderStore::new_for_test(temp.path().to_path_buf()).unwrap());

        const WRITERS: usize = 8;
        let barrier = Arc::new(tokio::sync::Barrier::new(WRITERS * 2));
        let mut tasks = Vec::with_capacity(WRITERS * 2);

        for i in 0..WRITERS {
            let store_custom = Arc::clone(&store);
            let barrier_custom = Arc::clone(&barrier);
            tasks.push(tokio::spawn(async move {
                barrier_custom.wait().await;
                store_custom
                    .custom_save(sample_custom_provider(&format!("custom-concurrent-{i}")))
                    .await
                    .map(|_| ())
            }));

            let store_url = Arc::clone(&store);
            let barrier_url = Arc::clone(&barrier);
            tasks.push(tokio::spawn(async move {
                barrier_url.wait().await;
                store_url
                    .set_base_url(
                        &format!("provider-{i}"),
                        &format!("https://concurrent-{i}.example.com/v1"),
                    )
                    .await
                    .map(|_| ())
            }));
        }

        for task in tasks {
            task.await.unwrap().unwrap();
        }

        assert_eq!(store.custom_list().len(), WRITERS);
        for i in 0..WRITERS {
            assert!(store
                .custom_get(&format!("custom-concurrent-{i}"))
                .is_some());
            assert_eq!(
                store.base_url(&format!("provider-{i}")).as_deref(),
                Some(format!("https://concurrent-{i}.example.com/v1").as_str())
            );
        }

        let persisted_custom: CustomProviderFile = read_versioned_json(
            &temp.path().join("custom-providers.json"),
            "custom provider",
            &new_recovery_notices(),
        )
        .unwrap();
        assert_eq!(persisted_custom.providers.len(), WRITERS);

        let persisted_base_urls: BaseUrlFile = read_versioned_json(
            &temp.path().join("provider-base-urls.json"),
            "provider base URL",
            &new_recovery_notices(),
        )
        .unwrap();
        assert_eq!(persisted_base_urls.overrides.len(), WRITERS);
    }

    #[tokio::test]
    async fn new_with_recovery_backs_up_and_rewrites_invalid_provider_configs_idempotently() {
        let temp = tempfile::tempdir().unwrap();
        let custom_path = temp.path().join("custom-providers.json");
        let base_url_path = temp.path().join("provider-base-urls.json");

        let custom_raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "bad/id",
                    "name": "Invalid Id",
                    "baseUrl": "https://api.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 1
                },
                {
                    "id": "custom-bad-url",
                    "name": "Invalid Url",
                    "baseUrl": "http://insecure.example.com/v1",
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
        }))
        .unwrap();
        std::fs::write(&custom_path, &custom_raw).unwrap();

        let base_urls_raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "overrides": {
                "openai": "http://insecure.example.com/v1",
                "google": "https://gateway.example.com/v1/"
            }
        }))
        .unwrap();
        std::fs::write(&base_url_path, &base_urls_raw).unwrap();

        // First cold start: filters invalid entries, backs up original files, rewrites primaries.
        let first_notices = new_recovery_notices();
        let store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), first_notices.clone())
                .unwrap();

        assert_eq!(store.custom_list().len(), 1);
        assert_eq!(
            store.custom_get("custom-valid").unwrap().base_url,
            "https://api.example.com/v1"
        );
        assert!(store.base_url("openai").is_none());
        assert_eq!(
            store.base_url("google").as_deref(),
            Some("https://gateway.example.com/v1")
        );

        let recorded = first_notices.lock().clone();
        assert_eq!(recorded.len(), 3);

        let custom_id_notice = recorded
            .iter()
            .find(|n| n.resource == "custom provider" && n.action == "skipped-invalid-id")
            .expect("skipped-invalid-id notice");
        let custom_url_notice = recorded
            .iter()
            .find(|n| n.resource == "custom provider" && n.action == "skipped-invalid-url")
            .expect("custom provider skipped-invalid-url notice");
        let base_url_notice = recorded
            .iter()
            .find(|n| n.resource == "provider base URL" && n.action == "skipped-invalid-url")
            .expect("base URL skipped-invalid-url notice");

        // Both custom provider notices share a single backup snapshot with exact original bytes.
        assert_eq!(custom_id_notice.path, custom_url_notice.path);
        let custom_backup = PathBuf::from(&custom_id_notice.path);
        assert_ne!(custom_backup, custom_path);
        assert!(custom_backup.exists());
        assert_eq!(std::fs::read(&custom_backup).unwrap(), custom_raw);

        let base_url_backup = PathBuf::from(&base_url_notice.path);
        assert_ne!(base_url_backup, base_url_path);
        assert!(base_url_backup.exists());
        assert_eq!(std::fs::read(&base_url_backup).unwrap(), base_urls_raw);

        // Primary files on disk now contain only valid entries in v1 JSON.
        let persisted_custom: CustomProviderFile =
            read_versioned_json(&custom_path, "custom provider", &new_recovery_notices()).unwrap();
        assert_eq!(persisted_custom.version, DATA_SCHEMA_VERSION);
        assert_eq!(persisted_custom.providers.len(), 1);
        assert_eq!(persisted_custom.providers[0].id, "custom-valid");
        assert_eq!(
            persisted_custom.providers[0].base_url,
            "https://api.example.com/v1"
        );

        let persisted_base_urls: BaseUrlFile =
            read_versioned_json(&base_url_path, "provider base URL", &new_recovery_notices())
                .unwrap();
        assert_eq!(persisted_base_urls.version, DATA_SCHEMA_VERSION);
        assert_eq!(persisted_base_urls.overrides.len(), 1);
        assert_eq!(
            persisted_base_urls
                .overrides
                .get("google")
                .map(String::as_str),
            Some("https://gateway.example.com/v1")
        );

        let migrated_count = || {
            std::fs::read_dir(temp.path())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name().to_string_lossy().contains(".migrated."))
                .count()
        };
        assert_eq!(migrated_count(), 2);

        // Second cold start: 0 recovery notices and no new backup files.
        let second_notices = new_recovery_notices();
        let second_store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), second_notices.clone())
                .unwrap();
        assert!(second_notices.lock().is_empty());
        assert_eq!(migrated_count(), 2);
        assert_eq!(second_store.custom_list().len(), 1);
        assert_eq!(
            second_store.base_url("google").as_deref(),
            Some("https://gateway.example.com/v1")
        );

        // Subsequent unrelated saves update primaries & .bak without touching migrated snapshots.
        second_store
            .custom_save(sample_custom_provider("custom-new-save"))
            .await
            .unwrap();
        second_store
            .set_base_url("anthropic", "https://anthropic.example.com/v1")
            .await
            .unwrap();
        assert_eq!(std::fs::read(&custom_backup).unwrap(), custom_raw);
        assert_eq!(std::fs::read(&base_url_backup).unwrap(), base_urls_raw);
    }

    #[test]
    fn new_with_recovery_performs_zero_io_when_all_provider_entries_are_valid() {
        let temp = tempfile::tempdir().unwrap();
        let custom_path = temp.path().join("custom-providers.json");
        let base_url_path = temp.path().join("provider-base-urls.json");

        std::fs::write(
            &custom_path,
            serde_json::to_vec(&serde_json::json!({
                "version": DATA_SCHEMA_VERSION,
                "providers": [
                    {
                        "id": "custom-valid",
                        "name": "Valid Custom",
                        "baseUrl": "https://api.example.com/v1",
                        "defaultModel": "m1",
                        "models": [],
                        "protocol": "openai-compatible",
                        "createdAt": 1
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            &base_url_path,
            serde_json::to_vec(&serde_json::json!({
                "version": DATA_SCHEMA_VERSION,
                "overrides": {
                    "google": "https://gateway.example.com/v1"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let custom_mtime_before = std::fs::metadata(&custom_path).unwrap().modified().unwrap();
        let base_url_mtime_before = std::fs::metadata(&base_url_path)
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));

        let notices = new_recovery_notices();
        let store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), notices.clone()).unwrap();
        assert!(notices.lock().is_empty());
        assert_eq!(store.custom_list().len(), 1);
        assert_eq!(
            store.base_url("google").as_deref(),
            Some("https://gateway.example.com/v1")
        );

        let custom_mtime_after = std::fs::metadata(&custom_path).unwrap().modified().unwrap();
        let base_url_mtime_after = std::fs::metadata(&base_url_path)
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(custom_mtime_before, custom_mtime_after);
        assert_eq!(base_url_mtime_before, base_url_mtime_after);

        let backup_files = std::fs::read_dir(temp.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.contains(".migrated.") || name.ends_with(".bak")
            })
            .count();
        assert_eq!(backup_files, 0);
    }

    #[cfg(unix)]
    #[test]
    fn new_with_recovery_preserves_primary_when_backup_fails_in_readonly_dir() {
        use std::os::unix::fs::PermissionsExt;

        // Root bypasses POSIX directory mode bits; skip only if running as UID 0.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }

        let temp = tempfile::tempdir().unwrap();
        let custom_path = temp.path().join("custom-providers.json");
        let base_url_path = temp.path().join("provider-base-urls.json");

        let custom_raw = serde_json::to_vec(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "bad/id",
                    "name": "Invalid",
                    "baseUrl": "https://api.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 1
                },
                {
                    "id": "custom-valid",
                    "name": "Valid",
                    "baseUrl": "https://api.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 2
                }
            ]
        }))
        .unwrap();
        let base_urls_raw = serde_json::to_vec(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "overrides": {
                "openai": "http://insecure.example.com/v1",
                "google": "https://gateway.example.com/v1"
            }
        }))
        .unwrap();
        std::fs::write(&custom_path, &custom_raw).unwrap();
        std::fs::write(&base_url_path, &base_urls_raw).unwrap();

        // Make directory read-only so backup_original_snapshot fails with PermissionDenied.
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o555)).unwrap();

        let notices = new_recovery_notices();
        let store_result =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), notices.clone());

        // Restore write permissions before assertions so TempDir cleanup always succeeds.
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o755)).unwrap();

        let store = store_result.expect("startup should still succeed with valid subset");
        assert_eq!(store.custom_list().len(), 1);
        assert!(store.custom_get("custom-valid").is_some());
        assert_eq!(
            store.base_url("google").as_deref(),
            Some("https://gateway.example.com/v1")
        );
        assert!(store.base_url("openai").is_none());

        // Primary files must remain completely unmodified.
        assert_eq!(std::fs::read(&custom_path).unwrap(), custom_raw);
        assert_eq!(std::fs::read(&base_url_path).unwrap(), base_urls_raw);

        let recorded = notices.lock().clone();
        assert_eq!(recorded.len(), 2);
        let custom_notice = recorded
            .iter()
            .find(|n| n.resource == "custom provider")
            .unwrap();
        assert_eq!(custom_notice.path, custom_path.to_string_lossy());
        assert!(custom_notice.message.contains("preserved unchanged"));

        let base_url_notice = recorded
            .iter()
            .find(|n| n.resource == "provider base URL")
            .unwrap();
        assert_eq!(base_url_notice.path, base_url_path.to_string_lossy());
        assert!(base_url_notice.message.contains("preserved unchanged"));
    }

    #[test]
    fn new_with_recovery_preserves_primary_when_rewrite_fails_on_readonly_file() {
        let temp = tempfile::tempdir().unwrap();
        let custom_path = temp.path().join("custom-providers.json");
        let custom_raw = serde_json::to_vec(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "custom-bad-url",
                    "name": "Bad URL",
                    "baseUrl": "http://insecure.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 1
                },
                {
                    "id": "custom-valid",
                    "name": "Valid",
                    "baseUrl": "https://api.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 2
                }
            ]
        }))
        .unwrap();
        std::fs::write(&custom_path, &custom_raw).unwrap();

        // Directory is writable (backup succeeds), but primary file is read-only (atomic_write_json fails).
        let original_perms = std::fs::metadata(&custom_path).unwrap().permissions();
        let mut readonly_perms = original_perms.clone();
        readonly_perms.set_readonly(true);
        std::fs::set_permissions(&custom_path, readonly_perms).unwrap();

        let notices = new_recovery_notices();
        let store_result =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), notices.clone());

        std::fs::set_permissions(&custom_path, original_perms).unwrap();

        let store = store_result.expect("startup should still succeed with valid subset");
        assert_eq!(store.custom_list().len(), 1);
        assert!(store.custom_get("custom-valid").is_some());

        // Primary file was never moved/removed and remains unmodified.
        assert_eq!(std::fs::read(&custom_path).unwrap(), custom_raw);

        let recorded = notices.lock().clone();
        assert_eq!(recorded.len(), 1);
        let backup = PathBuf::from(&recorded[0].path);
        assert_ne!(backup, custom_path);
        assert!(backup.exists());
        assert_eq!(std::fs::read(&backup).unwrap(), custom_raw);
        assert!(recorded[0].message.contains("preserved unchanged"));
    }

    #[tokio::test]
    async fn new_with_recovery_normalizes_base_urls_and_resolves_conflicts() {
        let temp = tempfile::tempdir().unwrap();
        let base_url_path = temp.path().join("provider-base-urls.json");
        let raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "overrides": {
                " openai ": "https://api.example.com",
                "google": "https://canonical.google.example.com",
                " google ": "https://padded.google.example.com",
                "bad/id": "https://bad-id.example.com"
            }
        }))
        .unwrap();
        std::fs::write(&base_url_path, &raw).unwrap();

        let first_notices = new_recovery_notices();
        let store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), first_notices.clone())
                .unwrap();

        // Padded key " openai " is normalized so lookup and clear succeed.
        assert_eq!(
            store.base_url("openai").as_deref(),
            Some("https://api.example.com")
        );
        // Normalization conflict keeps the valid canonical key "google".
        assert_eq!(
            store.base_url("google").as_deref(),
            Some("https://canonical.google.example.com")
        );
        // Invalid provider id is dropped.
        assert!(store.base_url("bad/id").is_none());

        let recorded = first_notices.lock().clone();
        assert!(recorded
            .iter()
            .any(|n| n.resource == "provider base URL" && n.action == "skipped-invalid-id"));
        assert!(recorded
            .iter()
            .any(|n| n.resource == "provider base URL" && n.action == "deduplicated-id"));
        assert!(recorded
            .iter()
            .any(|n| n.resource == "provider base URL" && n.action == "normalized-entries"));

        let backup = PathBuf::from(&recorded[0].path);
        assert_ne!(backup, base_url_path);
        assert_eq!(std::fs::read(&backup).unwrap(), raw);

        // Second cold start on normalized file: zero notices, zero writes, zero new backups.
        let mtime_before = std::fs::metadata(&base_url_path)
            .unwrap()
            .modified()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        let second_notices = new_recovery_notices();
        let second_store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), second_notices.clone())
                .unwrap();
        assert!(second_notices.lock().is_empty());
        assert_eq!(
            std::fs::metadata(&base_url_path)
                .unwrap()
                .modified()
                .unwrap(),
            mtime_before
        );

        // Clearing the normalized override succeeds and persists.
        second_store.set_base_url("openai", "").await.unwrap();
        assert!(second_store.base_url("openai").is_none());
        let third_store = ProviderStore::new(temp.path().to_path_buf()).unwrap();
        assert!(third_store.base_url("openai").is_none());
        assert_eq!(
            third_store.base_url("google").as_deref(),
            Some("https://canonical.google.example.com")
        );
    }

    #[test]
    fn new_with_recovery_deduplicates_and_validates_custom_provider_fields() {
        let temp = tempfile::tempdir().unwrap();
        let custom_path = temp.path().join("custom-providers.json");
        let raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "custom-a",
                    "name": "  Canonical A  ",
                    "baseUrl": "https://canonical-a.example.com/v1",
                    "defaultModel": "  model-a  ",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 1
                },
                {
                    "id": " custom-a ",
                    "name": "Shadow A",
                    "baseUrl": "https://shadow-a.example.com/v1",
                    "defaultModel": "shadow-model",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 2
                },
                {
                    "id": "custom-empty-name",
                    "name": "   ",
                    "baseUrl": "https://empty-name.example.com/v1",
                    "defaultModel": "m1",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 3
                },
                {
                    "id": "custom-empty-model",
                    "name": "Has Name",
                    "baseUrl": "https://empty-model.example.com/v1",
                    "defaultModel": "   ",
                    "models": [],
                    "protocol": "openai-compatible",
                    "createdAt": 4
                }
            ]
        }))
        .unwrap();
        std::fs::write(&custom_path, &raw).unwrap();

        let first_notices = new_recovery_notices();
        let store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), first_notices.clone())
                .unwrap();

        let list = store.custom_list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "custom-a");
        assert_eq!(list[0].name, "Canonical A");
        assert_eq!(list[0].default_model, "model-a");
        assert_eq!(list[0].base_url, "https://canonical-a.example.com/v1");

        let recorded = first_notices.lock().clone();
        assert!(recorded
            .iter()
            .any(|n| n.resource == "custom provider" && n.action == "skipped-invalid-fields"));
        assert!(recorded
            .iter()
            .any(|n| n.resource == "custom provider" && n.action == "deduplicated-id"));
        assert!(recorded
            .iter()
            .any(|n| n.resource == "custom provider" && n.action == "normalized-entries"));

        let backup = PathBuf::from(&recorded[0].path);
        assert_ne!(backup, custom_path);
        assert_eq!(std::fs::read(&backup).unwrap(), raw);

        // Second cold start is idempotent: zero notices, zero writes.
        let mtime_before = std::fs::metadata(&custom_path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        let second_notices = new_recovery_notices();
        let second_store =
            ProviderStore::new_with_recovery(temp.path().to_path_buf(), second_notices.clone())
                .unwrap();
        assert!(second_notices.lock().is_empty());
        assert_eq!(second_store.custom_list().len(), 1);
        assert_eq!(
            std::fs::metadata(&custom_path).unwrap().modified().unwrap(),
            mtime_before
        );
    }

    #[tokio::test]
    async fn new_with_recovery_filters_invalid_credential_index_ids_before_keyring_lookup() {
        let temp = tempfile::tempdir().unwrap();
        let index_path = temp.path().join("credential-index.json");
        let raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": ["bad/id", "   ", " openai "]
        }))
        .unwrap();
        std::fs::write(&index_path, &raw).unwrap();

        let queried = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let queried_hook = Arc::clone(&queried);
        let backend = Arc::new(MemoryCredentialBackend::new());
        backend.set_password("openai", "sk-test").unwrap();
        backend.set_get_hook(move |provider_id| {
            queried_hook.lock().push(provider_id.to_owned());
        });

        let first_notices = new_recovery_notices();
        let store = ProviderStore::new_with_recovery_and_credentials(
            temp.path().to_path_buf(),
            first_notices.clone(),
            Arc::clone(&backend) as Arc<dyn CredentialBackend>,
        )
        .unwrap();

        let status = store.auth_status().await.unwrap();
        assert!(status.contains_key("openai"));
        assert!(!status.contains_key("bad/id"));
        assert!(!status.contains_key(" openai "));
        assert_eq!(*queried.lock(), vec!["openai".to_owned()]);

        let recorded = first_notices.lock().clone();
        assert!(recorded
            .iter()
            .any(|n| n.resource == "credential index" && n.action == "skipped-invalid-id"));
        assert!(recorded
            .iter()
            .any(|n| n.resource == "credential index" && n.action == "normalized-entries"));

        let backup = PathBuf::from(&recorded[0].path);
        assert_ne!(backup, index_path);
        assert_eq!(std::fs::read(&backup).unwrap(), raw);

        // Second cold start is idempotent: zero notices, zero writes.
        let mtime_before = std::fs::metadata(&index_path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        let second_notices = new_recovery_notices();
        let _second_store = ProviderStore::new_with_recovery_and_credentials(
            temp.path().to_path_buf(),
            second_notices.clone(),
            backend as Arc<dyn CredentialBackend>,
        )
        .unwrap();
        assert!(second_notices.lock().is_empty());
        assert_eq!(
            std::fs::metadata(&index_path).unwrap().modified().unwrap(),
            mtime_before
        );
    }
}
