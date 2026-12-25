use super::*;

pub(super) fn prepare_cache() -> &'static Mutex<PrepareCache> {
    static CACHE: OnceLock<Mutex<PrepareCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(PrepareCache::default()))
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
