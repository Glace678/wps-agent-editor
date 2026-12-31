use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};

use parking_lot::Mutex;

use crate::{
    error::{AppError, AppResult},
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
        let raw_path = path.to_path_buf();
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let normalized_path = stored_recent_path(&raw_path)?;
            let name = Path::new(&normalized_path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            let key = recent_path_key(&raw_path);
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
        let raw_path = path.to_path_buf();
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let key = recent_path_key(&raw_path);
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
        let old_path = old_path.to_path_buf();
        let new_path = new_path.to_path_buf();
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let old_key = recent_path_key(&old_path);
            let normalized_new_path = stored_recent_path(&new_path)?;
            let new_name = Path::new(&normalized_new_path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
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
        let entries = deduplicate_loaded_entries(file.entries);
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

fn normalize_recent_path(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return dunce::simplified(&canonical).to_path_buf();
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if !parent.as_os_str().is_empty() && !name.is_empty() && name != "." && name != ".." {
            if let Ok(canonical_parent) = std::fs::canonicalize(parent) {
                return dunce::simplified(&canonical_parent.join(name)).to_path_buf();
            }
        }
    }
    dunce::simplified(path).to_path_buf()
}

fn stored_recent_path(path: &Path) -> AppResult<String> {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return path_string(&canonical);
    }
    path_string(path)
}

fn recent_path_key(path: &Path) -> String {
    path_key(&normalize_recent_path(path))
}

fn deduplicate_loaded_entries(entries: Vec<StoredRecentFile>) -> Vec<StoredRecentFile> {
    let mut deduped: Vec<StoredRecentFile> = Vec::with_capacity(entries.len().min(MAX_RECENT));
    let mut index_by_key: HashMap<String, usize> = HashMap::with_capacity(entries.len());

    for mut entry in entries {
        let key = recent_path_key(Path::new(&entry.path));
        if let Ok(normalized) = stored_recent_path(Path::new(&entry.path)) {
            entry.path = normalized;
        }
        if let Some(&existing_idx) = index_by_key.get(&key) {
            if entry.opened_at > deduped[existing_idx].opened_at {
                deduped[existing_idx] = entry;
            }
        } else {
            let idx = deduped.len();
            index_by_key.insert(key, idx);
            deduped.push(entry);
        }
    }

    deduped.truncate(MAX_RECENT);
    deduped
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

    #[cfg(unix)]
    #[tokio::test]
    async fn recent_store_removes_and_deduplicates_symlinked_legacy_entries_across_cold_starts() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_docs = temp.path().join("real_docs");
        std::fs::create_dir_all(&real_docs).unwrap();
        let real_file = real_docs.join("report.docx");
        std::fs::write(&real_file, b"report").unwrap();

        let link_docs = temp.path().join("link_docs");
        symlink(&real_docs, &link_docs).unwrap();
        let link_file = link_docs.join("report.docx");
        let canonical_file = std::fs::canonicalize(&real_file).unwrap();

        let store_path = temp.path().join("recent-files.json");
        let seed_legacy = |opened_at: u64| {
            let legacy = serde_json::json!({
                "version": DATA_SCHEMA_VERSION,
                "entries": [{
                    "path": link_file.to_string_lossy(),
                    "name": "report.docx",
                    "openedAt": opened_at,
                    "writable": true
                }]
            });
            std::fs::write(&store_path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        };

        // 验收 1：预置 link_docs/report.docx，调用 remove(canonical_path) 后条目数为 0，落盘与二次冷启动后仍为 0。
        seed_legacy(100);
        let store = RecentStore::new(store_path.clone());
        let after_remove = store.remove(&canonical_file).await.unwrap();
        assert!(after_remove.is_empty());

        let persisted: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&store_path).unwrap()).unwrap();
        assert_eq!(persisted["version"], DATA_SCHEMA_VERSION);
        assert!(persisted["entries"].as_array().unwrap().is_empty());

        let reloaded_store = RecentStore::new(store_path.clone());
        assert!(reloaded_store.list().await.unwrap().is_empty());

        // 验收 2：预置 link_docs/report.docx 后调用 add(canonical_path) 及交替打开，条目数始终保持为 1。
        seed_legacy(100);
        let store = RecentStore::new(store_path.clone());
        let after_add = store.add(&canonical_file, true).await.unwrap();
        assert_eq!(after_add.len(), 1);
        assert_eq!(after_add[0].path, path_string(&canonical_file).unwrap());

        let after_link_add = store.add(&link_file, false).await.unwrap();
        assert_eq!(after_link_add.len(), 1);
        assert_eq!(
            after_link_add[0].path,
            path_string(&canonical_file).unwrap()
        );
        assert!(!after_link_add[0].writable);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recent_store_deduplicates_duplicate_symlink_and_real_entries_on_cold_start_keeping_latest_timestamp(
    ) {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_docs = temp.path().join("real_docs");
        std::fs::create_dir_all(&real_docs).unwrap();
        let real_file = real_docs.join("report.docx");
        std::fs::write(&real_file, b"report").unwrap();
        let other_file = real_docs.join("other.docx");
        std::fs::write(&other_file, b"other").unwrap();

        let link_docs = temp.path().join("link_docs");
        symlink(&real_docs, &link_docs).unwrap();
        let link_file = link_docs.join("report.docx");
        let canonical_file = std::fs::canonicalize(&real_file).unwrap();
        let canonical_other = std::fs::canonicalize(&other_file).unwrap();

        let store_path = temp.path().join("recent-files.json");
        let legacy = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "entries": [
                {
                    "path": link_file.to_string_lossy(),
                    "name": "report.docx",
                    "openedAt": 100,
                    "writable": false
                },
                {
                    "path": canonical_other.to_string_lossy(),
                    "name": "other.docx",
                    "openedAt": 150,
                    "writable": true
                },
                {
                    "path": canonical_file.to_string_lossy(),
                    "name": "report.docx",
                    "openedAt": 250,
                    "writable": true
                }
            ]
        });
        std::fs::write(&store_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let store = RecentStore::new(store_path);
        let entries = store.list().await.unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, path_string(&canonical_file).unwrap());
        assert_eq!(entries[0].opened_at, 250);
        assert!(entries[0].writable);
        assert_eq!(entries[1].path, path_string(&canonical_other).unwrap());
        assert_eq!(entries[1].opened_at, 150);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recent_store_renames_legacy_symlink_entry_without_leaving_zombie_entry() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_docs = temp.path().join("real_docs");
        std::fs::create_dir_all(&real_docs).unwrap();
        let old_real = real_docs.join("before.docx");
        std::fs::write(&old_real, b"content").unwrap();

        let link_docs = temp.path().join("link_docs");
        symlink(&real_docs, &link_docs).unwrap();
        let old_link = link_docs.join("before.docx");
        let canonical_old = std::fs::canonicalize(&old_real).unwrap();

        let store_path = temp.path().join("recent-files.json");
        let legacy = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "entries": [{
                "path": old_link.to_string_lossy(),
                "name": "before.docx",
                "openedAt": 100,
                "writable": true
            }]
        });
        std::fs::write(&store_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        // 模拟磁盘重命名先于 RecentStore::rename 执行（此时旧文件已不存在，但父目录仍在）。
        let new_real = real_docs.join("after.docx");
        std::fs::rename(&old_real, &new_real).unwrap();
        let canonical_new = std::fs::canonicalize(&new_real).unwrap();

        let store = RecentStore::new(store_path.clone());
        let entries = store.rename(&canonical_old, &canonical_new).await.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, path_string(&canonical_new).unwrap());
        assert_eq!(entries[0].name, "after.docx");

        let reloaded = RecentStore::new(store_path).list().await.unwrap();
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].path, path_string(&canonical_new).unwrap());
    }

    #[tokio::test]
    async fn recent_store_removes_missing_file_entries_even_when_file_or_parent_is_deleted() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = workspace.join("deleted.docx");
        std::fs::write(&file, b"gone").unwrap();
        let canonical_file = std::fs::canonicalize(&file).unwrap();

        let store_path = temp.path().join("recent-files.json");
        let store = RecentStore::new(store_path.clone());
        store.add(&canonical_file, true).await.unwrap();

        // 删除物理文件后，仍可正常列出与移除。
        std::fs::remove_file(&file).unwrap();
        let listed = RecentStore::new(store_path.clone()).list().await.unwrap();
        assert_eq!(listed.len(), 1);

        let after_remove = RecentStore::new(store_path.clone())
            .remove(&canonical_file)
            .await
            .unwrap();
        assert!(after_remove.is_empty());

        // 连父目录也一起删除时，回退词法键仍能正常加载与移除。
        let missing_dir = temp.path().join("vanished_dir");
        let missing_file = missing_dir.join("ghost.docx");
        let legacy = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "entries": [{
                "path": missing_file.to_string_lossy(),
                "name": "ghost.docx",
                "openedAt": 42,
                "writable": false
            }]
        });
        std::fs::write(&store_path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let store_missing = RecentStore::new(store_path.clone());
        assert_eq!(store_missing.list().await.unwrap().len(), 1);
        assert!(store_missing
            .remove(&missing_file)
            .await
            .unwrap()
            .is_empty());
        assert!(RecentStore::new(store_path)
            .list()
            .await
            .unwrap()
            .is_empty());
    }
}
