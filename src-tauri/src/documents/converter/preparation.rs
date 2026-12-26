use super::*;

pub(super) fn prepare_cache() -> &'static Mutex<PrepareCache> {
    static CACHE: OnceLock<Mutex<PrepareCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(PrepareCache::default()))
}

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
