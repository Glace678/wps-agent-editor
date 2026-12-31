use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use parking_lot::Mutex;

use crate::{
    error::{AppError, AppResult},
    serde_util::deserialize_null_default,
    state::{
        atomic_write_json, new_recovery_notices, read_versioned_json, RecoveryNotices,
        DATA_SCHEMA_VERSION,
    },
};

use super::{models::StoredRecentFile, path_key, path_string};

const MAX_RECENT: usize = 20;

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentFileStore {
    version: u32,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    entries: Vec<StoredRecentFile>,
}

impl Default for RecentFileStore {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            entries: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

struct CachedRecent {
    stamp: Option<FileStamp>,
    entries: Vec<StoredRecentFile>,
}

#[derive(Clone)]
pub struct RecentStore {
    store_path: Arc<PathBuf>,
    // Serializes recent-files I/O and cache updates. Every lock acquisition
    // runs inside `tokio::task::spawn_blocking`, never on an async runtime
    // thread, so blocking disk I/O cannot stall Tokio workers.
    state: Arc<Mutex<Option<CachedRecent>>>,
    notices: RecoveryNotices,
}

impl RecentStore {
    pub fn new(store_path: PathBuf) -> Self {
        Self::new_with_recovery(store_path, new_recovery_notices())
    }

    pub fn new_with_recovery(store_path: PathBuf, notices: RecoveryNotices) -> Self {
        Self {
            store_path: Arc::new(store_path),
            state: Arc::new(Mutex::new(None)),
            notices,
        }
    }

    pub async fn list(&self) -> AppResult<Vec<StoredRecentFile>> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || this.list_sync())
            .await
            .map_err(|error| {
                AppError::internal(format!("Recent files list task failed: {error}"))
            })?
    }

    pub(crate) fn list_sync(&self) -> AppResult<Vec<StoredRecentFile>> {
        let mut cache = self.state.lock();
        self.read_unlocked(&mut cache)
    }

    pub async fn add(&self, path: &Path, writable: bool) -> AppResult<Vec<StoredRecentFile>> {
        let normalized_path = path_string(path)?;
        let name = Path::new(&normalized_path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let key = recent_path_key(Path::new(&normalized_path));
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut cache = this.state.lock();
            let mut entries = this.read_unlocked(&mut cache)?;
            entries.retain(|entry| recent_path_key(Path::new(&entry.path)) != key);
            entries.insert(
                0,
                StoredRecentFile {
                    path: normalized_path,
                    name,
                    opened_at: now_ms(),
                    writable,
                },
            );
            entries.truncate(MAX_RECENT);
            this.write_unlocked(&mut cache, &entries)?;
            Ok(entries)
        })
        .await
        .map_err(|error| AppError::internal(format!("Recent files add task failed: {error}")))?
    }

    pub async fn remove(&self, path: &Path) -> AppResult<Vec<StoredRecentFile>> {
        let key = recent_path_key(path);
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut cache = this.state.lock();
            let mut entries = this.read_unlocked(&mut cache)?;
            entries.retain(|entry| recent_path_key(Path::new(&entry.path)) != key);
            this.write_unlocked(&mut cache, &entries)?;
            Ok(entries)
        })
        .await
        .map_err(|error| AppError::internal(format!("Recent files remove task failed: {error}")))?
    }

    pub async fn rename(
        &self,
        old_path: &Path,
        new_path: &Path,
    ) -> AppResult<Vec<StoredRecentFile>> {
        let old_key = recent_path_key(old_path);
        let normalized_new_path = path_string(new_path)?;
        let new_name = Path::new(&normalized_new_path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut cache = this.state.lock();
            let mut entries = this.read_unlocked(&mut cache)?;
            for entry in &mut entries {
                if recent_path_key(Path::new(&entry.path)) == old_key {
                    entry.path = normalized_new_path.clone();
                    entry.name = new_name.clone();
                }
            }
            let mut seen = HashSet::with_capacity(entries.len());
            entries.retain(|entry| seen.insert(recent_path_key(Path::new(&entry.path))));
            this.write_unlocked(&mut cache, &entries)?;
            Ok(entries)
        })
        .await
        .map_err(|error| AppError::internal(format!("Recent files rename task failed: {error}")))?
    }

    fn read_unlocked(&self, cache: &mut Option<CachedRecent>) -> AppResult<Vec<StoredRecentFile>> {
        let current_stamp = file_stamp(&self.store_path);
        if let Some(cached) = cache.as_ref() {
            if cached.stamp == current_stamp {
                return Ok(cached.entries.clone());
            }
        }
        let file: RecentFileStore =
            read_versioned_json(&self.store_path, "recent files", &self.notices)?;
        let entries: Vec<StoredRecentFile> = file.entries.into_iter().take(MAX_RECENT).collect();
        // Refresh the stamp after read_versioned_json because recovery may have
        // quarantined a corrupt file or restored a backup.
        let post_stamp = file_stamp(&self.store_path);
        *cache = Some(CachedRecent {
            stamp: post_stamp,
            entries: entries.clone(),
        });
        Ok(entries)
    }

    fn write_unlocked(
        &self,
        cache: &mut Option<CachedRecent>,
        entries: &[StoredRecentFile],
    ) -> AppResult<()> {
        atomic_write_json(
            &self.store_path,
            &RecentFileStore {
                version: DATA_SCHEMA_VERSION,
                entries: entries.to_vec(),
            },
        )?;
        *cache = Some(CachedRecent {
            stamp: file_stamp(&self.store_path),
            entries: entries.to_vec(),
        });
        Ok(())
    }
}

fn recent_path_key(path: &Path) -> String {
    path_key(dunce::simplified(path))
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = std::fs::metadata(path).ok()?;
    Some(FileStamp {
        len: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn recent_store_writes_and_requires_a_versioned_envelope() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("recent-files.json");
        let store = RecentStore::new(path.clone());
        store
            .add(&temp.path().join("document.txt"), true)
            .await
            .unwrap();

        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["version"], DATA_SCHEMA_VERSION);
        assert_eq!(value["entries"].as_array().unwrap().len(), 1);
        assert_eq!(value["entries"][0]["writable"], true);

        std::fs::write(&path, b"[]").unwrap();
        assert!(store.list().await.unwrap().is_empty());
        std::fs::write(&path, br#"{"version":2,"entries":[]}"#).unwrap();
        assert_eq!(
            store.list().await.unwrap_err().code,
            "unsupported-data-version"
        );
    }

    #[tokio::test]
    async fn recent_store_deduplicates_on_add_and_updates_on_rename_and_remove() {
        let temp = tempfile::tempdir().unwrap();
        let store = RecentStore::new(temp.path().join("recent-files.json"));
        let first = temp.path().join("first.txt");
        let second = temp.path().join("second.txt");
        let renamed = temp.path().join("renamed.txt");

        store.add(&first, false).await.unwrap();
        store.add(&second, true).await.unwrap();
        let entries = store.add(&first, true).await.unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, path_string(&first).unwrap());
        assert!(entries[0].writable);
        assert_eq!(entries[1].path, path_string(&second).unwrap());

        let entries = store.rename(&first, &renamed).await.unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, path_string(&renamed).unwrap());
        assert_eq!(entries[0].name, "renamed.txt");

        // Renaming onto an already-listed path deduplicates instead of leaving two entries.
        let entries = store.rename(&renamed, &second).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, path_string(&second).unwrap());
        assert_eq!(entries[0].name, "second.txt");

        let entries = store.remove(&second).await.unwrap();
        assert!(entries.is_empty());
        assert!(store.list().await.unwrap().is_empty());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn recent_store_concurrent_async_calls_do_not_stall_runtime() {
        let temp = tempfile::tempdir().unwrap();
        let store = RecentStore::new(temp.path().join("recent-files.json"));

        let mut tasks = Vec::new();
        for index in 0..8 {
            let store = store.clone();
            let file_path = temp.path().join(format!("doc-{index}.txt"));
            tasks.push(tokio::spawn(async move {
                store.add(&file_path, true).await.unwrap();
                store.list().await.unwrap()
            }));
        }

        // Verify a lightweight async timer makes progress on the single-threaded
        // Tokio runtime while concurrent RecentStore disk I/O runs on spawn_blocking.
        let timer = tokio::spawn(async {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            true
        });

        assert!(timer.await.unwrap());
        for task in tasks {
            let list = task.await.unwrap();
            assert!(!list.is_empty());
        }

        let final_entries = store.list().await.unwrap();
        assert_eq!(final_entries.len(), 8);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn recent_store_normalizes_and_deduplicates_windows_verbatim_paths() {
        let temp = tempfile::tempdir().unwrap();
        let store_path = temp.path().join("recent-files.json");
        let store = RecentStore::new(store_path.clone());

        let verbatim = Path::new(r"\\?\C:\workspace\document.txt");
        let simplified = Path::new(r"C:\workspace\document.txt");
        let renamed_verbatim = Path::new(r"\\?\C:\workspace\renamed.txt");

        // Seed a legacy entry with a verbatim prefix to verify clean deduplication.
        let legacy = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "entries": [{
                "path": r"\\?\C:\workspace\document.txt",
                "name": "document.txt",
                "openedAt": 1,
                "writable": false
            }]
        });
        std::fs::write(&store_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let entries = store.add(simplified, true).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, r"C:\workspace\document.txt");
        assert!(entries[0].writable);

        let entries = store.add(verbatim, true).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, r"C:\workspace\document.txt");

        let entries = store.rename(verbatim, renamed_verbatim).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, r"C:\workspace\renamed.txt");
        assert_eq!(entries[0].name, "renamed.txt");

        let entries = store.remove(renamed_verbatim).await.unwrap();
        assert!(entries.is_empty());
    }

    fn has_quarantined_file(dir: &std::path::Path) -> bool {
        std::fs::read_dir(dir).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".corrupt.")
        })
    }

    #[tokio::test]
    async fn recent_store_loads_explicit_null_default_fields_without_quarantine() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("recent-files.json");
        let notices = new_recovery_notices();
        let store = RecentStore::new_with_recovery(path.clone(), notices.clone());

        let doc_path = temp.path().join("doc.md").to_string_lossy().into_owned();
        let payload = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "entries": [
                {
                    "path": doc_path,
                    "name": "doc.md",
                    "openedAt": 1234,
                    "writable": null
                }
            ]
        });
        std::fs::write(&path, serde_json::to_vec(&payload).unwrap()).unwrap();

        let entries = store.list().await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, doc_path);
        assert!(!entries[0].writable);
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));

        // Top-level entries: null also resolves to empty list without quarantine.
        std::fs::write(&path, br#"{"version":1,"entries":null}"#).unwrap();
        let store_null = RecentStore::new_with_recovery(path.clone(), notices.clone());
        assert!(store_null.list().await.unwrap().is_empty());
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));
    }

    #[tokio::test]
    async fn recent_store_still_quarantines_invalid_non_null_types() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("recent-files.json");
        let notices = new_recovery_notices();
        let store = RecentStore::new_with_recovery(path.clone(), notices.clone());

        std::fs::write(&path, br#"{"version":1,"entries":"broken"}"#).unwrap();

        assert!(store.list().await.unwrap().is_empty());
        assert_eq!(notices.lock().len(), 1);
        assert_eq!(notices.lock()[0].action, "quarantined");
        assert!(!path.exists());
        assert!(has_quarantined_file(temp.path()));
    }
}
