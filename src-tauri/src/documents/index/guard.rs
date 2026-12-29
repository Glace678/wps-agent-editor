use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use crate::{
    error::codes,
    files::{access::AccessRegistry, path_locks},
};

use super::{DocVersionKey, IndexError, IndexResult};

/// Resolves `path` strictly through `AccessRegistry::resolve` with read-only
/// file semantics (`write = false`, `expect_directory = Some(false)`). Never
/// falls back to path-based grant lookup.
pub fn resolve_authorized_path(
    access: &AccessRegistry,
    owner: &str,
    path: &str,
    grant_id: &str,
    expected_version: Option<&DocVersionKey>,
) -> IndexResult<PathBuf> {
    if grant_id.trim().is_empty() {
        return Err(IndexError::unauthorized(
            "A valid file access grant_id is required to access document indexes",
        ));
    }
    match access.resolve(owner, path, grant_id, false, Some(false)) {
        Ok(canonical) => Ok(canonical),
        Err(error) => {
            if error.code == codes::NOT_FOUND || error.code == codes::IO_ERROR {
                let grant_valid_for_missing = access
                    .resolve_allow_missing(owner, path, grant_id, false, Some(false))
                    .is_ok();
                if !grant_valid_for_missing {
                    return Err(IndexError::unauthorized(error.message));
                }
                if let Some(expected) = expected_version {
                    return Err(IndexError::stale_version(
                        "Document no longer exists on disk",
                        expected.clone(),
                        None,
                    ));
                }
                return Err(IndexError::not_found(error.message));
            }
            Err(IndexError::unauthorized(error.message))
        }
    }
}

/// Reads lightweight `(len, modified_nanos)` stat metadata for a file on disk.
pub fn read_disk_fingerprint(path: &Path) -> std::io::Result<(u64, u128)> {
    let metadata = std::fs::metadata(path)?;
    let modified_nanos = metadata
        .modified()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    Ok((metadata.len(), modified_nanos))
}

/// Acquires `PATH_LOCKS` for `canonical_path`, re-verifies that `grant_id` is
/// still active for `owner`, and reads the current disk stat fingerprint
/// `(len, modified_nanos)` while holding the lock.
pub async fn lock_and_verify_disk(
    access: &AccessRegistry,
    owner: &str,
    grant_id: &str,
    canonical_path: &Path,
    expected_version: Option<&DocVersionKey>,
) -> IndexResult<(tokio::sync::OwnedMutexGuard<()>, u64, u128)> {
    let path_lock = path_locks::path_lock(canonical_path);
    let guard = path_lock.lock_owned().await;
    access
        .ensure_grant_active(owner, grant_id, canonical_path, false, Some(false))
        .map_err(|error| IndexError::unauthorized(error.message))?;
    let (file_len, modified_nanos) = read_disk_fingerprint(canonical_path).map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            if let Some(expected) = expected_version {
                return IndexError::stale_version(
                    "Document was deleted or moved before index read",
                    expected.clone(),
                    None,
                );
            }
            return IndexError::not_found(format!(
                "Document {} was not found: {error}",
                canonical_path.display()
            ));
        }
        if let Some(expected) = expected_version {
            return IndexError::stale_version(
                format!(
                    "Failed to stat document {}: {error}",
                    canonical_path.display()
                ),
                expected.clone(),
                None,
            );
        }
        IndexError::not_found(format!(
            "Failed to inspect document {}: {error}",
            canonical_path.display()
        ))
    })?;
    Ok((guard, file_len, modified_nanos))
}

/// Verifies that `expected` matches `current` under the composite version
/// contract, returning `IndexError::StaleVersion` on any mismatch.
pub fn verify_version_fresh(expected: &DocVersionKey, current: &DocVersionKey) -> IndexResult<()> {
    if expected.matches_version(current) {
        return Ok(());
    }
    Err(IndexError::stale_version(
        "Document index version is stale",
        expected.clone(),
        Some(current.clone()),
    ))
}
