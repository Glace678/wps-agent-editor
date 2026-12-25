use std::{
    path::{Path, PathBuf},
    time::SystemTime,
};

use parking_lot::RwLock;
use tokio::sync::Mutex;

use crate::{
    error::AppResult,
    state::{
        atomic_write_json, new_recovery_notices, read_versioned_json, RecoveryNotices,
        DATA_SCHEMA_VERSION,
    },
};

use super::{models::StoredRecentFile, path_key};

const MAX_RECENT: usize = 20;

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentFileStore {
    version: u32,
    #[serde(default)]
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

pub struct RecentStore {
    store_path: PathBuf,
    lock: Mutex<()>,
    cache: RwLock<Option<CachedRecent>>,
    notices: RecoveryNotices,
}

impl RecentStore {
    pub fn new(store_path: PathBuf) -> Self {
        Self::new_with_recovery(store_path, new_recovery_notices())
    }

    pub fn new_with_recovery(store_path: PathBuf, notices: RecoveryNotices) -> Self {
        Self {
            store_path,
            lock: Mutex::new(()),
            cache: RwLock::new(None),
            notices,
        }
    }

    pub async fn list(&self) -> AppResult<Vec<StoredRecentFile>> {
        let current_stamp = file_stamp(&self.store_path);
        if let Some(cached) = self.cache.read().as_ref() {
            if cached.stamp == current_stamp {
                return Ok(cached.entries.clone());
            }
        }
        let _guard = self.lock.lock().await;
        self.read_unlocked()
    }

    pub async fn add(&self, path: &Path, writable: bool) -> AppResult<Vec<StoredRecentFile>> {
        let _guard = self.lock.lock().await;
        let mut entries = self.read_unlocked()?;
        let key = path_key(path);
        entries.retain(|entry| path_key(Path::new(&entry.path)) != key);
        entries.insert(
            0,
            StoredRecentFile {
                path: path.to_string_lossy().into_owned(),
                name: path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                opened_at: now_ms(),
                writable,
            },
        );
        entries.truncate(MAX_RECENT);
        self.write_unlocked(&entries)?;
        Ok(entries)
    }

    pub async fn remove(&self, path: &Path) -> AppResult<Vec<StoredRecentFile>> {
        let _guard = self.lock.lock().await;
        let key = path_key(path);
        let mut entries = self.read_unlocked()?;
        entries.retain(|entry| path_key(Path::new(&entry.path)) != key);
        self.write_unlocked(&entries)?;
        Ok(entries)
    }

    pub async fn rename(
        &self,
        old_path: &Path,
        new_path: &Path,
    ) -> AppResult<Vec<StoredRecentFile>> {
        let _guard = self.lock.lock().await;
        let old_key = path_key(old_path);
        let mut entries = self.read_unlocked()?;
        for entry in &mut entries {
            if path_key(Path::new(&entry.path)) == old_key {
                entry.path = new_path.to_string_lossy().into_owned();
                entry.name = new_path
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
            }
        }
        self.write_unlocked(&entries)?;
        Ok(entries)
    }

    fn read_unlocked(&self) -> AppResult<Vec<StoredRecentFile>> {
        let current_stamp = file_stamp(&self.store_path);
        if let Some(cached) = self.cache.read().as_ref() {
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
        *self.cache.write() = Some(CachedRecent {
            stamp: post_stamp,
            entries: entries.clone(),
        });
        Ok(entries)
    }

    fn write_unlocked(&self, entries: &[StoredRecentFile]) -> AppResult<()> {
        atomic_write_json(
            &self.store_path,
            &RecentFileStore {
                version: DATA_SCHEMA_VERSION,
                entries: entries.to_vec(),
            },
        )?;
        *self.cache.write() = Some(CachedRecent {
            stamp: file_stamp(&self.store_path),
            entries: entries.to_vec(),
        });
        Ok(())
    }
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
}
