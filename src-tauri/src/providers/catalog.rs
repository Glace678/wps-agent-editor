use crate::providers::store::{is_loopback_base_url, ProviderDefinition, ProviderProtocol};
use parking_lot::{Mutex, RwLock};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};
use tokio::sync::Notify;

/// Default monotonic TTL for the in-memory merged remote provider catalog.
pub const REMOTE_CATALOG_TTL: Duration = Duration::from_secs(15 * 60);

struct BuiltinCatalog {
    sorted: Vec<ProviderDefinition>,
    by_id: HashMap<String, usize>,
}

struct CachedCatalogSnapshot {
    sorted: Vec<ProviderDefinition>,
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
            sorted,
            by_id,
            expires_at,
        }
    }

    fn is_fresh(&self, now: Instant) -> bool {
        now < self.expires_at
    }
}

struct SingleflightGuard<'a> {
    refresh_state: &'a Mutex<Option<Arc<Notify>>>,
    notify: Arc<Notify>,
    completed: bool,
}

impl SingleflightGuard<'_> {
    fn clear_and_notify(&mut self) {
        let mut in_flight = self.refresh_state.lock();
        if in_flight
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &self.notify))
        {
            *in_flight = None;
        }
        drop(in_flight);
        self.notify.notify_waiters();
    }

    fn complete(mut self) {
        self.completed = true;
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

/// Shared in-memory catalog cache with a monotonic TTL and singleflight refresh
/// coordination. Keeps the last valid merged remote catalog snapshot across
/// reloads and failed refreshes, falling back to `BUILTIN_CATALOG` only when
/// no valid remote snapshot has been cached yet.
pub struct CatalogCache {
    ttl: Duration,
    snapshot: RwLock<Option<CachedCatalogSnapshot>>,
    refresh_state: Mutex<Option<Arc<Notify>>>,
}

impl CatalogCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            snapshot: RwLock::new(None),
            refresh_state: Mutex::new(None),
        }
    }

    /// Returns the cached merged catalog only when it is still within its TTL.
    pub fn fresh_providers(&self) -> Option<Vec<ProviderDefinition>> {
        let now = Instant::now();
        let guard = self.snapshot.read();
        guard
            .as_ref()
            .filter(|snapshot| snapshot.is_fresh(now))
            .map(|snapshot| snapshot.sorted.clone())
    }

    /// Returns the last valid cached merged catalog regardless of TTL expiry.
    pub fn cached_providers(&self) -> Option<Vec<ProviderDefinition>> {
        self.snapshot
            .read()
            .as_ref()
            .map(|snapshot| snapshot.sorted.clone())
    }

    /// Returns the last valid cached merged catalog, or `BUILTIN_CATALOG` if
    /// no valid remote snapshot exists yet.
    pub fn providers_or_builtin(&self) -> Vec<ProviderDefinition> {
        self.cached_providers().unwrap_or_else(builtin_providers)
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

    /// Stores a non-empty merged catalog snapshot with a fresh monotonic TTL.
    pub fn store(&self, providers: Vec<ProviderDefinition>) {
        if providers.is_empty() {
            return;
        }
        let expires_at = Instant::now() + self.ttl;
        *self.snapshot.write() = Some(CachedCatalogSnapshot::new(providers, expires_at));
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
        if let Some(fresh) = self.fresh_providers() {
            return fresh;
        }

        enum RefreshRole<'a> {
            Fresh(Vec<ProviderDefinition>),
            Follower(std::pin::Pin<Box<tokio::sync::futures::OwnedNotified>>),
            Leader(SingleflightGuard<'a>),
        }

        let role = {
            let mut in_flight = self.refresh_state.lock();
            if let Some(fresh) = self.fresh_providers() {
                RefreshRole::Fresh(fresh)
            } else if let Some(notify) = in_flight.as_ref() {
                let mut notified = Box::pin(Arc::clone(notify).notified_owned());
                // Register with `Notify` while still holding `refresh_state`
                // so the leader cannot finish and broadcast before we listen.
                notified.as_mut().enable();
                RefreshRole::Follower(notified)
            } else {
                let notify = Arc::new(Notify::new());
                *in_flight = Some(Arc::clone(&notify));
                RefreshRole::Leader(SingleflightGuard {
                    refresh_state: &self.refresh_state,
                    notify,
                    completed: false,
                })
            }
        };

        match role {
            RefreshRole::Fresh(fresh) => fresh,
            RefreshRole::Follower(notified) => {
                notified.await;
                self.providers_or_builtin()
            }
            RefreshRole::Leader(guard) => {
                if let Some(merged) = fetch_and_merge().await {
                    if !merged.is_empty() {
                        self.store(merged);
                    }
                }
                guard.complete();
                self.providers_or_builtin()
            }
        }
    }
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
}
