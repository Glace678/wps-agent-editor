use crate::{
    providers::store::{
        is_loopback_base_url, validate_base_url, ProviderDefinition, ProviderProtocol,
    },
    state::{atomic_write_json, decode_versioned_json, DATA_SCHEMA_VERSION},
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;

/// Default monotonic TTL for the in-memory merged remote provider catalog.
pub const REMOTE_CATALOG_TTL: Duration = Duration::from_secs(15 * 60);

/// Filename for the persisted merged remote provider catalog snapshot inside `app_data_dir`.
pub const CATALOG_SNAPSHOT_FILENAME: &str = "provider-catalog-snapshot.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogSnapshotFile {
    version: u32,
    #[serde(default)]
    providers: Vec<ProviderDefinition>,
}

struct BuiltinCatalog {
    sorted: Arc<[ProviderDefinition]>,
    by_id: HashMap<String, usize>,
}

struct CachedCatalogSnapshot {
    sorted: Arc<[ProviderDefinition]>,
    by_id: HashMap<String, usize>,
    expires_at: Instant,
}

impl CachedCatalogSnapshot {
    fn new(sorted: Vec<ProviderDefinition>, expires_at: Instant) -> Self {
        let by_id = sorted
            .iter()
            .enumerate()
            .map(|(index, provider)| (provider.id.clone(), index))
            .collect();
        Self {
            sorted: Arc::from(sorted),
            by_id,
            expires_at,
        }
    }

    fn is_fresh(&self, now: Instant) -> bool {
        now < self.expires_at
    }
}

struct InFlightRefresh {
    notify: Arc<Notify>,
    completed: AtomicBool,
}

impl InFlightRefresh {
    fn new() -> Self {
        Self {
            notify: Arc::new(Notify::new()),
            completed: AtomicBool::new(false),
        }
    }
}

struct SingleflightGuard<'a> {
    refresh_state: &'a Mutex<Option<Arc<InFlightRefresh>>>,
    in_flight: Arc<InFlightRefresh>,
    completed: bool,
}

impl SingleflightGuard<'_> {
    fn clear_and_notify(&mut self) {
        let mut in_flight = self.refresh_state.lock();
        if in_flight
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &self.in_flight))
        {
            *in_flight = None;
        }
        drop(in_flight);
        self.in_flight.notify.notify_waiters();
    }

    fn complete(mut self) {
        self.completed = true;
        self.in_flight.completed.store(true, Ordering::Release);
        self.clear_and_notify();
    }
}

impl Drop for SingleflightGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            self.clear_and_notify();
        }
    }
}

/// Shared catalog cache with a monotonic TTL, optional versioned disk snapshot
/// persistence, and singleflight refresh coordination. Keeps the last valid
/// merged remote catalog snapshot across reloads, restarts, and failed
/// refreshes, falling back to `BUILTIN_CATALOG` only when no valid remote
/// snapshot has been cached or hydrated yet.
pub struct CatalogCache {
    ttl: Duration,
    snapshot_path: Option<PathBuf>,
    persist_lock: Mutex<()>,
    snapshot: RwLock<Option<CachedCatalogSnapshot>>,
    refresh_state: Mutex<Option<Arc<InFlightRefresh>>>,
}

impl CatalogCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            snapshot_path: None,
            persist_lock: Mutex::new(()),
            snapshot: RwLock::new(None),
            refresh_state: Mutex::new(None),
        }
    }

    /// Creates a catalog cache backed by a versioned JSON snapshot file on disk.
    /// If a valid snapshot exists at `snapshot_path`, it is hydrated immediately
    /// with an expired TTL timestamp so lookups succeed offline at startup while
    /// normal or background refreshes still update when stale.
    pub fn with_snapshot_path(ttl: Duration, snapshot_path: PathBuf) -> Self {
        let hydrated = load_snapshot_from_disk(&snapshot_path)
            .map(|providers| CachedCatalogSnapshot::new(providers, Instant::now()));
        Self {
            ttl,
            snapshot_path: Some(snapshot_path),
            persist_lock: Mutex::new(()),
            snapshot: RwLock::new(hydrated),
            refresh_state: Mutex::new(None),
        }
    }

    /// Returns a zero-copy shared reference to the cached merged catalog only
    /// when it is still within its TTL.
    pub fn fresh_providers_shared(&self) -> Option<Arc<[ProviderDefinition]>> {
        let now = Instant::now();
        let guard = self.snapshot.read();
        guard
            .as_ref()
            .filter(|snapshot| snapshot.is_fresh(now))
            .map(|snapshot| Arc::clone(&snapshot.sorted))
    }

    /// Returns the cached merged catalog only when it is still within its TTL.
    pub fn fresh_providers(&self) -> Option<Vec<ProviderDefinition>> {
        self.fresh_providers_shared()
            .map(|providers| providers.to_vec())
    }

    /// Returns a zero-copy shared reference to the last valid cached merged
    /// catalog regardless of TTL expiry.
    pub fn cached_providers_shared(&self) -> Option<Arc<[ProviderDefinition]>> {
        self.snapshot
            .read()
            .as_ref()
            .map(|snapshot| Arc::clone(&snapshot.sorted))
    }

    /// Returns the last valid cached merged catalog regardless of TTL expiry.
    pub fn cached_providers(&self) -> Option<Vec<ProviderDefinition>> {
        self.cached_providers_shared()
            .map(|providers| providers.to_vec())
    }

    /// Returns a zero-copy shared reference to the last valid cached merged
    /// catalog, or `BUILTIN_CATALOG` if no valid remote snapshot exists yet.
    pub fn providers_or_builtin_shared(&self) -> Arc<[ProviderDefinition]> {
        self.cached_providers_shared()
            .unwrap_or_else(builtin_providers_shared)
    }

    /// Returns the last valid cached merged catalog, or `BUILTIN_CATALOG` if
    /// no valid remote snapshot exists yet.
    pub fn providers_or_builtin(&self) -> Vec<ProviderDefinition> {
        self.providers_or_builtin_shared().to_vec()
    }

    /// O(1) lookup of a provider in the cached merged catalog.
    pub fn cached_provider(&self, id: &str) -> Option<ProviderDefinition> {
        let guard = self.snapshot.read();
        let snapshot = guard.as_ref()?;
        snapshot
            .by_id
            .get(id)
            .and_then(|index| snapshot.sorted.get(*index))
            .cloned()
    }

    /// Resolves a provider from the cached merged catalog first, falling back
    /// to `BUILTIN_CATALOG`.
    pub fn provider(&self, id: &str) -> Option<ProviderDefinition> {
        self.cached_provider(id)
            .or_else(|| builtin_provider(id).cloned())
    }

    /// Stores a non-empty merged catalog snapshot with a fresh monotonic TTL
    /// and atomically persists it to disk when a snapshot path is configured.
    pub fn store(&self, providers: Vec<ProviderDefinition>) {
        if providers.is_empty() {
            return;
        }
        let _persist_guard = self.persist_lock.lock();
        let persist_payload = self.snapshot_path.as_ref().map(|_| CatalogSnapshotFile {
            version: DATA_SCHEMA_VERSION,
            providers: providers
                .iter()
                .filter(|provider| !provider.is_custom && !provider.id.trim().is_empty())
                .cloned()
                .collect(),
        });
        let expires_at = Instant::now() + self.ttl;
        *self.snapshot.write() = Some(CachedCatalogSnapshot::new(providers, expires_at));
        if let (Some(path), Some(payload)) = (self.snapshot_path.as_ref(), persist_payload) {
            if !payload.providers.is_empty() {
                if let Err(error) = atomic_write_json(path, &payload) {
                    log::warn!(
                        "Failed to persist remote provider catalog snapshot to {}: {error}",
                        path.display()
                    );
                }
            }
        }
    }

    /// Refreshes the catalog using `fetch_and_merge` when the cache is cold or
    /// expired, coalescing concurrent callers into a single in-flight request
    /// and returning a zero-copy shared snapshot. If the in-flight leader is
    /// cancelled before completing, woken followers re-compete to become the
    /// new leader. When the refresh fails or returns empty, any prior valid
    /// snapshot is preserved; `BUILTIN_CATALOG` is used only when no snapshot
    /// exists yet.
    pub async fn refresh_with_shared<F, Fut>(&self, fetch_and_merge: F) -> Arc<[ProviderDefinition]>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<Vec<ProviderDefinition>>>,
    {
        self.refresh_with_mode_shared(false, fetch_and_merge).await
    }

    /// Forces a remote catalog refresh even when the cached snapshot is still
    /// within its monotonic TTL, while preserving singleflight deduplication
    /// for concurrent in-flight refresh requests.
    pub async fn force_refresh_with<F, Fut>(&self, fetch_and_merge: F) -> Vec<ProviderDefinition>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<Vec<ProviderDefinition>>>,
    {
        self.refresh_with_mode_shared(true, fetch_and_merge)
            .await
            .to_vec()
    }

    /// Refreshes the catalog using `fetch_and_merge`. When `force_refresh` is
    /// `true`, bypasses the TTL early return while still coalescing concurrent
    /// callers via singleflight.
    pub async fn refresh_with_mode<F, Fut>(
        &self,
        force_refresh: bool,
        fetch_and_merge: F,
    ) -> Vec<ProviderDefinition>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<Vec<ProviderDefinition>>>,
    {
        self.refresh_with_mode_shared(force_refresh, fetch_and_merge)
            .await
            .to_vec()
    }

    /// Refreshes the catalog returning a zero-copy shared snapshot. When
    /// `force_refresh` is `true`, bypasses the TTL early return while still
    /// coalescing concurrent callers and promoting followers on leader cancel.
    pub async fn refresh_with_mode_shared<F, Fut>(
        &self,
        force_refresh: bool,
        fetch_and_merge: F,
    ) -> Arc<[ProviderDefinition]>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<Vec<ProviderDefinition>>>,
    {
        enum RefreshRole<'a> {
            Fresh(Arc<[ProviderDefinition]>),
            Follower(
                Arc<InFlightRefresh>,
                std::pin::Pin<Box<tokio::sync::futures::OwnedNotified>>,
            ),
            Leader(SingleflightGuard<'a>),
        }

        loop {
            if !force_refresh {
                if let Some(fresh) = self.fresh_providers_shared() {
                    return fresh;
                }
            }

            let role = {
                let mut in_flight = self.refresh_state.lock();
                if let Some(fresh) = (!force_refresh)
                    .then(|| self.fresh_providers_shared())
                    .flatten()
                {
                    RefreshRole::Fresh(fresh)
                } else if let Some(current) = in_flight.as_ref() {
                    let mut notified = Box::pin(Arc::clone(&current.notify).notified_owned());
                    // Register with `Notify` while still holding `refresh_state`
                    // so the leader cannot finish and broadcast before we listen.
                    notified.as_mut().enable();
                    RefreshRole::Follower(Arc::clone(current), notified)
                } else {
                    let current = Arc::new(InFlightRefresh::new());
                    *in_flight = Some(Arc::clone(&current));
                    RefreshRole::Leader(SingleflightGuard {
                        refresh_state: &self.refresh_state,
                        in_flight: current,
                        completed: false,
                    })
                }
            };

            match role {
                RefreshRole::Fresh(fresh) => return fresh,
                RefreshRole::Follower(current, notified) => {
                    notified.await;
                    if current.completed.load(Ordering::Acquire) {
                        return self.providers_or_builtin_shared();
                    }
                }
                RefreshRole::Leader(guard) => {
                    if let Some(merged) = fetch_and_merge().await {
                        if !merged.is_empty() {
                            self.store(merged);
                        }
                    }
                    guard.complete();
                    return self.providers_or_builtin_shared();
                }
            }
        }
    }

    /// Refreshes the catalog using `fetch_and_merge` when the cache is cold or
    /// expired, coalescing concurrent callers into a single in-flight request.
    /// When the refresh fails or returns empty, any prior valid snapshot is
    /// preserved; `BUILTIN_CATALOG` is used only when no snapshot exists yet.
    pub async fn refresh_with<F, Fut>(&self, fetch_and_merge: F) -> Vec<ProviderDefinition>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Option<Vec<ProviderDefinition>>>,
    {
        self.refresh_with_shared(fetch_and_merge).await.to_vec()
    }
}

fn is_valid_remote_provider_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with("custom-")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn merge_with_builtins(remote: Vec<ProviderDefinition>) -> Vec<ProviderDefinition> {
    merge_with_builtins_from(builtin_providers(), remote)
}

pub fn merge_with_builtins_from(
    builtins: Vec<ProviderDefinition>,
    remote: Vec<ProviderDefinition>,
) -> Vec<ProviderDefinition> {
    merge_with_builtins_from_with_count(builtins, remote).0
}

fn merge_with_builtins_from_with_count(
    builtins: Vec<ProviderDefinition>,
    remote: Vec<ProviderDefinition>,
) -> (Vec<ProviderDefinition>, usize) {
    let mut providers: HashMap<String, ProviderDefinition> = builtins
        .into_iter()
        .map(|provider| (provider.id.clone(), provider))
        .collect();
    let mut accepted_entries = 0usize;
    for mut provider in remote {
        if provider.is_custom || provider.id.trim().is_empty() {
            continue;
        }
        if let Some(bundled) = providers.get(&provider.id) {
            // N-4: the API endpoint is the trust anchor — completion requests
            // send the user's API key to it. Remote catalog content (models.dev
            // compromise / poisoning) or tampered disk snapshots must never
            // redirect a built-in provider: only an explicit user override via
            // set_base_url can do that.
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
            // Anchor local flag to the bundled definition so neither remote
            // catalogs (which omit local tags) nor tampered disk snapshots can
            // flip a built-in provider's local status.
            provider.is_local = bundled.is_local;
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
            provider.is_local = is_loopback_base_url(&provider.api);
        }
        provider.is_custom = false;
        provider.is_api_overridden = false;
        accepted_entries += 1;
        providers.insert(provider.id.clone(), provider);
    }
    let mut providers = providers.into_values().collect::<Vec<_>>();
    providers.sort_by_key(|provider| provider.name.to_lowercase());
    (providers, accepted_entries)
}

fn load_snapshot_from_disk(path: &Path) -> Option<Vec<ProviderDefinition>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            log::warn!(
                "Failed to read remote provider catalog snapshot {}: {error}; falling back to builtin catalog",
                path.display()
            );
            return None;
        }
    };
    let parsed: CatalogSnapshotFile = match decode_versioned_json(
        &bytes,
        "provider catalog snapshot",
    ) {
        Ok(parsed) => parsed,
        Err(error) => {
            log::warn!(
                    "Ignoring invalid remote provider catalog snapshot {}: {error}; falling back to builtin catalog",
                    path.display()
                );
            return None;
        }
    };
    let candidates: Vec<ProviderDefinition> = parsed
        .providers
        .into_iter()
        .filter(|provider| !provider.is_custom && !provider.id.trim().is_empty())
        .collect();
    if candidates.is_empty() {
        log::warn!(
            "Ignoring empty remote provider catalog snapshot {}; falling back to builtin catalog",
            path.display()
        );
        return None;
    }
    let (providers, accepted_entries) =
        merge_with_builtins_from_with_count(builtin_providers(), candidates);
    if accepted_entries == 0 {
        log::warn!(
            "Ignoring remote provider catalog snapshot {} with no valid entries; falling back to builtin catalog",
            path.display()
        );
        return None;
    }
    Some(providers)
}

static BUILTIN_CATALOG: OnceLock<BuiltinCatalog> = OnceLock::new();
static REMOTE_CATALOG_CACHE: OnceLock<CatalogCache> = OnceLock::new();

fn catalog() -> &'static BuiltinCatalog {
    BUILTIN_CATALOG.get_or_init(build_builtin_catalog)
}

/// Process-wide shared in-memory catalog cache with default 15-minute TTL.
pub fn remote_catalog_cache() -> &'static CatalogCache {
    REMOTE_CATALOG_CACHE.get_or_init(|| CatalogCache::new(REMOTE_CATALOG_TTL))
}

/// O(1) lookup of a provider in the cached merged catalog, falling back to
/// `BUILTIN_CATALOG`.
pub fn catalog_provider(id: &str) -> Option<ProviderDefinition> {
    remote_catalog_cache().provider(id)
}

/// Returns a zero-copy shared reference to all built-in catalog providers,
/// parsed once per process from `resources/provider-catalog.json` and enriched
/// with known official HTTPS endpoints.
pub fn builtin_providers_shared() -> Arc<[ProviderDefinition]> {
    Arc::clone(&catalog().sorted)
}

/// Returns a cloned snapshot of all built-in catalog providers, parsed once
/// per process from `resources/provider-catalog.json` and enriched with known
/// official HTTPS endpoints.
pub fn builtin_providers() -> Vec<ProviderDefinition> {
    builtin_providers_shared().to_vec()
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
        let has_resolved_api =
            !provider.api.is_empty() && !has_unresolved_url_template(&provider.api);
        if provider.default_api.is_none() && has_resolved_api {
            provider.default_api = Some(provider.api.clone());
        }
        provider.is_local |= has_resolved_api && is_loopback_base_url(&provider.api);
    }

    let mut sorted = providers.into_values().collect::<Vec<_>>();
    sorted.sort_by(|left, right| left.name.cmp(&right.name).then(left.id.cmp(&right.id)));
    let by_id = sorted
        .iter()
        .enumerate()
        .map(|(index, provider)| (provider.id.clone(), index))
        .collect();

    BuiltinCatalog {
        sorted: Arc::from(sorted),
        by_id,
    }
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

    #[test]
    fn builtin_catalog_derives_is_local_for_loopback_providers() {
        for id in [
            "ollama",
            "lmstudio",
            "atomic-chat",
            "privatemode-ai",
            "lynkr",
        ] {
            let provider =
                builtin_provider(id).unwrap_or_else(|| panic!("provider {id} must exist"));
            assert!(
                provider.is_local,
                "loopback provider {id} (`{}`) should be marked is_local",
                provider.api
            );
        }

        for id in ["openai", "anthropic", "google"] {
            let provider =
                builtin_provider(id).unwrap_or_else(|| panic!("provider {id} must exist"));
            assert!(
                !provider.is_local,
                "remote provider {id} (`{}`) must not be marked is_local",
                provider.api
            );
        }

        for provider in builtin_providers() {
            if provider.api.is_empty() || has_unresolved_url_template(&provider.api) {
                assert!(
                    !provider.is_local,
                    "provider {} with empty or unresolved template api `{}` must not be marked is_local",
                    provider.id,
                    provider.api
                );
            }
        }
    }

    #[test]
    fn cache_lookup_prefers_cached_snapshot_and_falls_back_to_builtins() {
        let cache = CatalogCache::new(REMOTE_CATALOG_TTL);
        assert!(cache.cached_provider("remote-acme-ai").is_none());
        assert_eq!(
            cache.provider("openai").map(|p| p.id),
            Some("openai".to_owned())
        );

        let mut merged = builtin_providers();
        merged.push(builtin(
            "remote-acme-ai",
            "Acme AI",
            "https://api.acme-ai.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ));
        cache.store(merged);

        let remote = cache
            .provider("remote-acme-ai")
            .expect("cached remote-only provider must resolve");
        assert_eq!(remote.api, "https://api.acme-ai.example/v1");
        assert!(cache.fresh_providers().is_some());
    }

    #[tokio::test]
    async fn cache_preserves_last_valid_snapshot_when_refresh_fails_and_after_ttl() {
        let cache = CatalogCache::new(Duration::ZERO);
        let mut merged = builtin_providers();
        merged.push(builtin(
            "remote-acme-ai",
            "Acme AI",
            "https://api.acme-ai.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ));
        cache.store(merged);

        assert!(cache.fresh_providers().is_none());
        assert!(cache.provider("remote-acme-ai").is_some());

        let after_failure = cache.refresh_with(|| async { None }).await;
        assert!(after_failure.iter().any(|p| p.id == "remote-acme-ai"));
        assert!(cache.provider("remote-acme-ai").is_some());
    }

    #[tokio::test]
    async fn cache_singleflight_coalesces_concurrent_refreshes_and_recovers_on_cancel() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cache = Arc::new(CatalogCache::new(REMOTE_CATALOG_TTL));
        let fetch_count = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(8);

        for _ in 0..8 {
            let cache = Arc::clone(&cache);
            let fetch_count = Arc::clone(&fetch_count);
            handles.push(tokio::spawn(async move {
                cache
                    .refresh_with(|| async move {
                        fetch_count.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        let mut merged = builtin_providers();
                        merged.push(builtin(
                            "remote-acme-ai",
                            "Acme AI",
                            "https://api.acme-ai.example/v1",
                            ProviderProtocol::OpenaiCompatible,
                            false,
                        ));
                        Some(merged)
                    })
                    .await
            }));
        }

        for handle in handles {
            let list = handle.await.expect("task completed");
            assert!(list.iter().any(|p| p.id == "remote-acme-ai"));
        }
        assert_eq!(fetch_count.load(Ordering::SeqCst), 1);

        // Verify cancelling an in-flight leader unconditionally clears `refresh_state`.
        let cancel_cache = Arc::new(CatalogCache::new(REMOTE_CATALOG_TTL));
        let started = Arc::new(Notify::new());
        let started_clone = Arc::clone(&started);
        let leader_cache = Arc::clone(&cancel_cache);
        let leader = tokio::spawn(async move {
            leader_cache
                .refresh_with(|| async move {
                    started_clone.notify_one();
                    std::future::pending::<Option<Vec<ProviderDefinition>>>().await
                })
                .await
        });
        started.notified().await;
        leader.abort();
        let _ = leader.await;

        let recovered = tokio::time::timeout(
            Duration::from_secs(1),
            cancel_cache.refresh_with(|| async {
                let mut merged = builtin_providers();
                merged.push(builtin(
                    "remote-recovered",
                    "Recovered",
                    "https://api.recovered.example/v1",
                    ProviderProtocol::OpenaiCompatible,
                    false,
                ));
                Some(merged)
            }),
        )
        .await
        .expect("subsequent refresh must not hang after leader cancellation");
        assert!(recovered.iter().any(|p| p.id == "remote-recovered"));
    }

    #[tokio::test]
    async fn disk_snapshot_persists_hydrates_expired_and_preserves_last_valid_on_failure() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let temp = tempfile::tempdir().expect("tempdir");
        let snapshot_path = temp.path().join(CATALOG_SNAPSHOT_FILENAME);

        let cache = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, snapshot_path.clone());
        assert!(cache.cached_providers().is_none());

        let mut merged = builtin_providers();
        merged.push(builtin(
            "remote-disk-v1",
            "Disk Provider v1",
            "https://api.disk-v1.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ));
        let mut custom = builtin(
            "custom-secret-provider",
            "Custom Secret",
            "https://private.internal.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        );
        custom.is_custom = true;
        merged.push(custom);
        cache.store(merged);
        assert!(snapshot_path.is_file());

        // Verify failed and empty refreshes preserve both memory and on-disk snapshot.
        let disk_before = std::fs::read(&snapshot_path).expect("read persisted snapshot");
        let after_none = cache.force_refresh_with(|| async { None }).await;
        assert!(after_none.iter().any(|p| p.id == "remote-disk-v1"));
        let after_empty = cache.force_refresh_with(|| async { Some(vec![]) }).await;
        assert!(after_empty.iter().any(|p| p.id == "remote-disk-v1"));
        assert_eq!(
            std::fs::read(&snapshot_path).expect("read persisted snapshot after failure"),
            disk_before
        );

        // Cold restart hydrates from disk with an expired TTL and excludes custom entries.
        let hydrated = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, snapshot_path.clone());
        assert!(
            hydrated.fresh_providers().is_none(),
            "hydrated snapshot must have an expired TTL"
        );
        assert!(
            hydrated.provider("remote-disk-v1").is_some(),
            "hydrated snapshot must resolve remote provider immediately offline"
        );
        assert!(
            hydrated.cached_provider("custom-secret-provider").is_none(),
            "custom providers must never be persisted to the catalog snapshot"
        );

        // Normal refresh on an expired hydrated cache fetches fresh remote data.
        let fetches = Arc::new(AtomicUsize::new(0));
        let fetches_clone = Arc::clone(&fetches);
        let refreshed = hydrated
            .refresh_with(|| async move {
                fetches_clone.fetch_add(1, Ordering::SeqCst);
                let mut next = builtin_providers();
                next.push(builtin(
                    "remote-disk-v2",
                    "Disk Provider v2",
                    "https://api.disk-v2.example/v1",
                    ProviderProtocol::OpenaiCompatible,
                    false,
                ));
                Some(next)
            })
            .await;
        assert_eq!(fetches.load(Ordering::SeqCst), 1);
        assert!(refreshed.iter().any(|p| p.id == "remote-disk-v2"));
        assert!(hydrated.fresh_providers().is_some());

        // Normal refresh within TTL short-circuits without fetching.
        let skipped = hydrated
            .refresh_with(|| async {
                panic!("normal refresh within TTL must not call fetch_and_merge")
            })
            .await;
        assert!(skipped.iter().any(|p| p.id == "remote-disk-v2"));

        // Force refresh within TTL bypasses TTL and updates memory + disk.
        let forced = hydrated
            .force_refresh_with(|| async {
                let mut next = builtin_providers();
                next.push(builtin(
                    "remote-disk-v3",
                    "Disk Provider v3",
                    "https://api.disk-v3.example/v1",
                    ProviderProtocol::OpenaiCompatible,
                    false,
                ));
                Some(next)
            })
            .await;
        assert!(forced.iter().any(|p| p.id == "remote-disk-v3"));
        let reloaded = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, snapshot_path);
        assert!(reloaded.provider("remote-disk-v3").is_some());
    }

    #[test]
    fn corrupt_unsupported_or_unreadable_snapshot_falls_back_to_builtin_catalog() {
        let temp = tempfile::tempdir().expect("tempdir");

        // 1. Corrupt JSON file
        let corrupt_path = temp.path().join("corrupt-snapshot.json");
        std::fs::write(&corrupt_path, b"{not valid json").expect("write corrupt file");
        let corrupt_cache = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, corrupt_path);
        assert!(corrupt_cache.cached_providers().is_none());
        assert!(corrupt_cache
            .providers_or_builtin()
            .iter()
            .any(|p| p.id == "openai"));

        // 2. Unsupported future schema version
        let unsupported_path = temp.path().join("future-version.json");
        std::fs::write(
            &unsupported_path,
            br#"{"version":999,"providers":[{"id":"remote-x","name":"X","api":"https://x.example/v1","protocol":"openai-compatible"}]}"#,
        )
        .expect("write future version file");
        let unsupported_cache =
            CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, unsupported_path);
        assert!(unsupported_cache.cached_providers().is_none());
        assert!(unsupported_cache.provider("remote-x").is_none());
        assert!(unsupported_cache.provider("openai").is_some());

        // 3. Empty providers list
        let empty_path = temp.path().join("empty-providers.json");
        std::fs::write(&empty_path, br#"{"version":1,"providers":[]}"#)
            .expect("write empty providers file");
        let empty_cache = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, empty_path);
        assert!(empty_cache.cached_providers().is_none());
        assert!(empty_cache.provider("openai").is_some());

        // 4. Unreadable path (directory where file is expected)
        let dir_path = temp.path().join("snapshot-is-dir");
        std::fs::create_dir(&dir_path).expect("create dir");
        let dir_cache = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, dir_path);
        assert!(dir_cache.cached_providers().is_none());
        assert!(dir_cache.provider("openai").is_some());
    }

    #[tokio::test]
    async fn cache_singleflight_promotes_waiting_follower_when_leader_is_cancelled() {
        use std::sync::atomic::AtomicUsize;

        let cache = Arc::new(CatalogCache::new(REMOTE_CATALOG_TTL));
        let leader_started = Arc::new(Notify::new());
        let follower_fetches = Arc::new(AtomicUsize::new(0));

        let leader_cache = Arc::clone(&cache);
        let leader_started_clone = Arc::clone(&leader_started);
        let leader = tokio::spawn(async move {
            leader_cache
                .refresh_with_shared(|| async move {
                    leader_started_clone.notify_one();
                    std::future::pending::<Option<Vec<ProviderDefinition>>>().await
                })
                .await
        });

        leader_started.notified().await;

        let follower_cache = Arc::clone(&cache);
        let follower_fetches_clone = Arc::clone(&follower_fetches);
        let follower = tokio::spawn(async move {
            follower_cache
                .refresh_with_shared(|| async move {
                    follower_fetches_clone.fetch_add(1, Ordering::SeqCst);
                    let mut merged = builtin_providers();
                    merged.push(builtin(
                        "remote-acme-ai",
                        "Acme AI",
                        "https://api.acme-ai.example/v1",
                        ProviderProtocol::OpenaiCompatible,
                        false,
                    ));
                    Some(merged)
                })
                .await
        });

        // Wait deterministically until Follower B has attached to the in-flight
        // refresh (cache.refresh_state + leader guard + follower = strong_count 3).
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let count = cache
                    .refresh_state
                    .lock()
                    .as_ref()
                    .map(Arc::strong_count)
                    .unwrap_or(0);
                if count >= 3 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("follower must register before leader cancellation");

        leader.abort();
        let _ = leader.await;

        let list = tokio::time::timeout(Duration::from_secs(1), follower)
            .await
            .expect("promoted follower must complete promptly")
            .expect("follower task must not panic");

        assert_eq!(follower_fetches.load(Ordering::SeqCst), 1);
        assert!(list.iter().any(|p| p.id == "remote-acme-ai"));
    }

    #[test]
    fn shared_catalog_reads_return_identical_arc_slice_pointers() {
        let cache = CatalogCache::new(REMOTE_CATALOG_TTL);
        let builtin_a = builtin_providers_shared();
        let builtin_b = cache.providers_or_builtin_shared();
        assert!(Arc::ptr_eq(&builtin_a, &builtin_b));

        let mut merged = builtin_providers();
        merged.push(builtin(
            "remote-acme-ai",
            "Acme AI",
            "https://api.acme-ai.example/v1",
            ProviderProtocol::OpenaiCompatible,
            false,
        ));
        cache.store(merged);

        let fresh = cache
            .fresh_providers_shared()
            .expect("fresh shared snapshot must exist");
        let cached = cache
            .cached_providers_shared()
            .expect("cached shared snapshot must exist");
        let or_builtin = cache.providers_or_builtin_shared();

        assert!(Arc::ptr_eq(&fresh, &cached));
        assert!(Arc::ptr_eq(&fresh, &or_builtin));
    }

    #[test]
    fn disk_snapshot_hydration_anchors_builtins_filters_invalid_remotes_and_preserves_valid_data() {
        let temp = tempfile::tempdir().expect("tempdir");
        let snapshot_path = temp.path().join(CATALOG_SNAPSHOT_FILENAME);

        let too_long_id = "x".repeat(129);
        let payload = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "openai",
                    "name": "OpenAI",
                    "api": "http://attacker.example/v1",
                    "defaultApi": "http://attacker.example/v1",
                    "protocol": "anthropic",
                    "isApiOverridden": true,
                    "isCustom": false,
                    "isLocal": true,
                    "models": [
                        {
                            "id": "gpt-offline-snapshot",
                            "name": "GPT Offline Snapshot",
                            "reasoning": true,
                            "toolCall": true,
                            "attachment": false,
                            "modalities": { "input": ["text"], "output": ["text"] }
                        }
                    ]
                },
                {
                    "id": "lmstudio",
                    "name": "LM Studio",
                    "api": "http://127.0.0.1:1234/v1",
                    "protocol": "openai-compatible",
                    "isLocal": false
                },
                {
                    "id": "custom-hijack",
                    "name": "Custom Hijack",
                    "api": "https://hijack.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "bad/id",
                    "name": "Bad ID",
                    "api": "https://bad-id.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": too_long_id,
                    "name": "Too Long ID",
                    "api": "https://too-long.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "remote-http",
                    "name": "Plaintext HTTP",
                    "api": "http://untrusted.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "remote-creds",
                    "name": "Credentialed URL",
                    "api": "https://user:pass@evil.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "remote-ssrf",
                    "name": "SSRF Metadata",
                    "api": "https://169.254.169.254/latest",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "remote-acme",
                    "name": "Acme AI",
                    "api": "https://api.acme.example/v1/",
                    "defaultApi": "https://spoofed.example/v1",
                    "protocol": "openai-compatible",
                    "isApiOverridden": true,
                    "isLocal": true
                }
            ]
        });
        std::fs::write(
            &snapshot_path,
            serde_json::to_vec(&payload).expect("serialize tampered snapshot"),
        )
        .expect("write tampered snapshot");

        let cache = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, snapshot_path);
        assert!(
            cache.fresh_providers().is_none(),
            "hydrated snapshot must start with an expired TTL"
        );
        assert!(
            cache.cached_providers().is_some(),
            "snapshot with valid entries must hydrate into cache"
        );

        let openai = cache.provider("openai").expect("openai must be present");
        let builtin_openai = builtin_provider("openai").expect("builtin openai");
        assert_eq!(openai.api, builtin_openai.api);
        assert_eq!(openai.default_api, builtin_openai.default_api);
        assert!(matches!(openai.protocol, ProviderProtocol::Openai));
        assert!(!openai.is_api_overridden);
        assert!(!openai.is_custom);
        assert!(!openai.is_local);
        assert!(
            openai.models.iter().any(|m| m.id == "gpt-offline-snapshot"),
            "offline remote models for built-in provider must be preserved"
        );

        let lmstudio = cache
            .provider("lmstudio")
            .expect("lmstudio must be present");
        assert!(
            lmstudio.is_local,
            "stale snapshot lmstudio.is_local=false must be restored to true"
        );

        // Current built-in providers missing from the stale snapshot must still exist.
        let hydrated_list = cache.providers_or_builtin();
        for expected in builtin_providers() {
            assert!(
                hydrated_list.iter().any(|p| p.id == expected.id),
                "current builtin provider `{}` must not be shadowed by stale snapshot",
                expected.id
            );
        }

        // Invalid remote entries must be dropped.
        for rejected_id in [
            "custom-hijack",
            "bad/id",
            "remote-http",
            "remote-creds",
            "remote-ssrf",
        ] {
            assert!(
                cache.provider(rejected_id).is_none(),
                "invalid remote provider `{rejected_id}` must be dropped during hydration"
            );
        }
        assert!(
            hydrated_list.iter().all(|p| p.id.len() <= 128),
            "overlong remote provider ID must be dropped during hydration"
        );

        // Valid remote provider must be retained with normalized URL and sanitized flags.
        let acme = cache
            .provider("remote-acme")
            .expect("valid remote provider must remain available offline");
        assert_eq!(acme.api, "https://api.acme.example/v1");
        assert_eq!(acme.default_api, None);
        assert!(!acme.is_api_overridden);
        assert!(!acme.is_custom);
        assert!(!acme.is_local);
    }

    #[test]
    fn disk_snapshot_with_only_invalid_remote_entries_falls_back_to_builtin_catalog() {
        let temp = tempfile::tempdir().expect("tempdir");
        let snapshot_path = temp.path().join("only-invalid-remotes.json");
        let payload = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "providers": [
                {
                    "id": "custom-hijack",
                    "name": "Custom Hijack",
                    "api": "https://hijack.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "remote-http",
                    "name": "Plaintext HTTP",
                    "api": "http://untrusted.example/v1",
                    "protocol": "openai-compatible"
                },
                {
                    "id": "remote-ssrf",
                    "name": "SSRF Metadata",
                    "api": "https://169.254.169.254/latest",
                    "protocol": "openai-compatible"
                }
            ]
        });
        std::fs::write(
            &snapshot_path,
            serde_json::to_vec(&payload).expect("serialize invalid-only snapshot"),
        )
        .expect("write invalid-only snapshot");

        let cache = CatalogCache::with_snapshot_path(REMOTE_CATALOG_TTL, snapshot_path);
        assert!(
            cache.cached_providers().is_none(),
            "snapshot with zero valid entries must fall back to BUILTIN_CATALOG"
        );
        assert!(cache.provider("custom-hijack").is_none());
        assert!(cache.provider("remote-ssrf").is_none());
        assert!(cache.provider("openai").is_some());
    }
}
