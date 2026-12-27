use super::*;
use std::{collections::HashMap, future::Future};
use tokio::sync::watch;

type InFlightResult = Option<AppResult<CachedPreparedDocument>>;
type InFlightPrepareMap = HashMap<PrepareCacheKey, watch::Receiver<InFlightResult>>;

pub(super) fn prepare_cache() -> &'static Mutex<PrepareCache> {
    static CACHE: OnceLock<Mutex<PrepareCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(PrepareCache::default()))
}

fn in_flight_prepares() -> &'static Mutex<InFlightPrepareMap> {
    static IN_FLIGHT: OnceLock<Mutex<InFlightPrepareMap>> = OnceLock::new();
    IN_FLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Evicts all `PrepareCache` entries associated with `path` across every
/// `DocumentKind` (`Word`, `Presentation`, `Spreadsheet`).
pub fn evict_prepare_cache_path(path: &Path) {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Ok(mut guard) = prepare_cache().lock() {
        guard.evict_path_all_kinds(&canonical);
        if canonical != path {
            guard.evict_path_all_kinds(path);
        }
    }
}

pub fn clear_prepare_cache() {
    if let Ok(mut guard) = prepare_cache().lock() {
        guard.clear();
    }
}

#[cfg(test)]
static IN_FLIGHT_FOLLOWER_COUNT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[cfg(test)]
pub(super) fn in_flight_follower_count() -> usize {
    IN_FLIGHT_FOLLOWER_COUNT.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(test)]
pub(crate) fn global_cache_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
pub(crate) fn prepare_cache_stats() -> (usize, usize) {
    prepare_cache()
        .lock()
        .map(|guard| (guard.entries.len(), guard.total_bytes))
        .unwrap_or((0, 0))
}

#[cfg(test)]
pub(crate) fn prepare_cache_contains_path(path: &Path) -> bool {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let canonical_key = crate::files::path_key(&canonical);
    let raw_key = crate::files::path_key(path);
    prepare_cache()
        .lock()
        .map(|guard| {
            guard.entries.iter().any(|(key, _)| {
                let entry_key = crate::files::path_key(&key.path);
                entry_key == canonical_key || entry_key == raw_key
            })
        })
        .unwrap_or(false)
}

#[cfg(test)]
pub(crate) fn cached_bytes_for_path(path: &Path) -> usize {
    let raw_key = crate::files::path_key(path);
    let canonical = std::fs::canonicalize(path).ok();
    let canonical_key = canonical.as_deref().map(crate::files::path_key);
    let Ok(guard) = prepare_cache().lock() else {
        return 0;
    };
    guard
        .entries
        .iter()
        .filter(|(k, _)| {
            let entry_key = crate::files::path_key(&k.path);
            entry_key == raw_key || canonical_key.as_deref() == Some(entry_key.as_str())
        })
        .map(|(_, v)| v.byte_len())
        .sum()
}

struct InFlightPrepareGuard {
    key: PrepareCacheKey,
    tx: Option<watch::Sender<InFlightResult>>,
    epoch_snapshot: PrepareCacheEpochSnapshot,
}

impl InFlightPrepareGuard {
    /// Removes this key from the in-flight map and delivers the result to any
    /// waiting followers. When `result` is `Ok(doc)` and `doc` is not cached,
    /// checks `tx.receiver_count()` under the in-flight lock so uncacheable
    /// single-caller loads stay `PreparedPayload::Owned` with zero `Arc::from`
    /// copy.
    fn finish(
        mut self,
        result: AppResult<CachedPreparedDocument>,
        cache_if_ok: Option<PrepareCacheKey>,
    ) -> AppResult<CachedPreparedDocument> {
        let mut map = in_flight_prepares()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.remove(&self.key);
        let tx = self.tx.take();
        let has_followers = tx
            .as_ref()
            .is_some_and(|sender| sender.receiver_count() > 0);
        drop(map);

        match result {
            Ok(doc) => {
                let budget = PrepareCacheBudget::for_tier(current_memory_tier());
                let cacheable = cache_if_ok.is_some() && budget.can_cache_entry(doc.byte_len());
                if !cacheable && cache_if_ok.is_some() {
                    if let Ok(mut cache) = prepare_cache().lock() {
                        cache.evict_path(self.key.kind, &self.key.path);
                    }
                }
                let final_doc = if cacheable || has_followers {
                    let shared = doc.into_shared();
                    if cacheable {
                        if let Some(cache_key) = cache_if_ok {
                            if let Ok(mut cache) = prepare_cache().lock() {
                                if cache.matches_epoch(&cache_key.path, self.epoch_snapshot) {
                                    cache.insert(cache_key, shared.clone());
                                }
                            }
                        }
                    }
                    if has_followers {
                        if let Some(sender) = tx {
                            sender.send_replace(Some(Ok(shared.clone())));
                        }
                    }
                    shared
                } else {
                    doc
                };
                Ok(final_doc)
            }
            Err(error) => {
                if has_followers {
                    if let Some(sender) = tx {
                        sender.send_replace(Some(Err(error.clone())));
                    }
                }
                Err(error)
            }
        }
    }
}

impl Drop for InFlightPrepareGuard {
    fn drop(&mut self) {
        if self.tx.take().is_some() {
            if let Ok(mut map) = in_flight_prepares().lock() {
                map.remove(&self.key);
            }
        }
    }
}

enum SingleflightSlot {
    Hit(CachedPreparedDocument),
    Follower(watch::Receiver<InFlightResult>),
    Leader(InFlightPrepareGuard),
}

fn acquire_singleflight_slot(key: &PrepareCacheKey) -> SingleflightSlot {
    if let Ok(mut guard) = prepare_cache().lock() {
        if let Some(hit) = guard.get(key) {
            return SingleflightSlot::Hit(hit);
        }
    }

    let mut map = in_flight_prepares()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(rx) = map.get(key) {
        return SingleflightSlot::Follower(rx.clone());
    }

    // Re-check PrepareCache while holding the in-flight lock (strict lock order:
    // in_flight_prepares -> prepare_cache) to close the window between a leader's
    // cache insert and in-flight removal, and snapshot the invalidation epochs.
    let epoch_snapshot = {
        let mut guard = prepare_cache()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(hit) = guard.get(key) {
            return SingleflightSlot::Hit(hit);
        }
        guard.epoch_snapshot(&key.path)
    };

    let (tx, rx) = watch::channel(None);
    map.insert(key.clone(), rx);
    SingleflightSlot::Leader(InFlightPrepareGuard {
        key: key.clone(),
        tx: Some(tx),
        epoch_snapshot,
    })
}

pub(super) async fn prepare_cached<F, Fut>(
    kind: DocumentKind,
    path: &Path,
    work: F,
) -> AppResult<CachedPreparedDocument>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<CachedPreparedDocument>>,
{
    let Some(cache_key) = prepare_cache_key(kind, path).await else {
        return work().await;
    };

    let guard = loop {
        match acquire_singleflight_slot(&cache_key) {
            SingleflightSlot::Hit(hit) => return Ok(hit),
            SingleflightSlot::Follower(mut rx) => {
                #[cfg(test)]
                struct FollowerCountGuard;
                #[cfg(test)]
                impl Drop for FollowerCountGuard {
                    fn drop(&mut self) {
                        IN_FLIGHT_FOLLOWER_COUNT.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    }
                }
                #[cfg(test)]
                let _follower_guard = {
                    IN_FLIGHT_FOLLOWER_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    FollowerCountGuard
                };
                match rx.wait_for(Option::is_some).await {
                    Ok(value) => {
                        if let Some(result) = value.as_ref() {
                            return result.clone();
                        }
                    }
                    Err(_) => continue,
                }
            }
            SingleflightSlot::Leader(guard) => break guard,
        }
    };

    let result = work().await;
    let cache_if_ok = if result.is_ok() {
        // Re-verify file metadata after read/conversion so concurrent edits
        // never poison PrepareCache under the pre-read (len, modified_nanos) key.
        let post_key = prepare_cache_key(kind, path).await;
        if post_key.as_ref() == Some(&cache_key) {
            Some(cache_key)
        } else {
            None
        }
    } else {
        None
    };
    guard.finish(result, cache_if_ok)
}

pub(super) async fn prepare_cache_key(kind: DocumentKind, path: &Path) -> Option<PrepareCacheKey> {
    let metadata = tokio::fs::metadata(path).await.ok()?;
    if !metadata.is_file() {
        return None;
    }
    let modified = metadata.modified().ok()?;
    let modified_nanos = match modified.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i128,
        Err(err) => -(err.duration().as_nanos() as i128),
    };
    let canonical = tokio::fs::canonicalize(path)
        .await
        .unwrap_or_else(|_| path.to_path_buf());
    Some(PrepareCacheKey {
        kind,
        path: canonical,
        len: metadata.len(),
        modified_nanos,
    })
}

pub(super) async fn normalize_word(data: Vec<u8>) -> AppResult<word::WordNormalization> {
    tokio::task::spawn_blocking(move || word::normalize_package(data))
        .await
        .map_err(|error| AppError::internal(format!("Word normalizer task failed: {error}")))?
}
