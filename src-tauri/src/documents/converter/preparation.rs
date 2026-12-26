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

struct InFlightPrepareGuard {
    key: PrepareCacheKey,
    tx: Option<watch::Sender<InFlightResult>>,
}

impl InFlightPrepareGuard {
    fn complete(mut self, result: AppResult<CachedPreparedDocument>) {
        if let Ok(mut map) = in_flight_prepares().lock() {
            map.remove(&self.key);
        }
        if let Some(tx) = self.tx.take() {
            tx.send_replace(Some(result));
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
    // cache insert and in-flight removal.
    if let Ok(mut guard) = prepare_cache().lock() {
        if let Some(hit) = guard.get(key) {
            return SingleflightSlot::Hit(hit);
        }
    }

    let (tx, rx) = watch::channel(None);
    map.insert(key.clone(), rx);
    SingleflightSlot::Leader(InFlightPrepareGuard {
        key: key.clone(),
        tx: Some(tx),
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
            SingleflightSlot::Follower(mut rx) => match rx.wait_for(Option::is_some).await {
                Ok(value) => {
                    if let Some(result) = value.as_ref() {
                        return result.clone();
                    }
                }
                Err(_) => continue,
            },
            SingleflightSlot::Leader(guard) => break guard,
        }
    };

    let result = work().await;
    if let Ok(ref prepared) = result {
        // Re-verify file metadata after read/conversion so concurrent edits
        // never poison PrepareCache under the pre-read (len, modified_nanos) key.
        let post_key = prepare_cache_key(kind, path).await;
        if post_key.as_ref() == Some(&cache_key) {
            if let Ok(mut cache) = prepare_cache().lock() {
                cache.insert(cache_key, prepared.clone());
            }
        }
    }
    guard.complete(result.clone());
    result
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
