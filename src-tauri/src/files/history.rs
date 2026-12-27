use std::{
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use sha1::{Digest, Sha1};

use crate::{
    error::{AppError, AppResult},
    state::{
        atomic_write_json, new_recovery_notices, push_recovery_notice, read_versioned_json,
        RecoveryNotice, RecoveryNotices, DATA_SCHEMA_VERSION,
    },
};

use super::{
    atomic::{write_atomic, write_atomic_from_reader},
    models::{FileVersion, HistoryIndexEntry},
    path_key,
};

const MAX_VERSIONS: usize = 10;
const MAX_SNAPSHOT_SIZE: u64 = 50 * 1024 * 1024;
const MIN_SNAPSHOT_INTERVAL_MS: u64 = 5 * 60 * 1000;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryIndexFile {
    version: u32,
    #[serde(default)]
    entries: Vec<HistoryIndexEntry>,
}

impl Default for HistoryIndexFile {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            entries: Vec::new(),
        }
    }
}

struct PendingSnapshot {
    done: tokio::sync::watch::Receiver<bool>,
}

impl PendingSnapshot {
    fn is_done(&self) -> bool {
        *self.done.borrow()
    }
}

struct PendingSnapshotGuard {
    pending_snapshots: Arc<parking_lot::Mutex<HashMap<String, Vec<PendingSnapshot>>>>,
    key: String,
    done_tx: tokio::sync::watch::Sender<bool>,
}

impl Drop for PendingSnapshotGuard {
    fn drop(&mut self) {
        let _ = self.done_tx.send(true);
        let mut pending = self.pending_snapshots.lock();
        if let Some(entries) = pending.get_mut(&self.key) {
            entries.retain(|entry| !entry.is_done());
            if entries.is_empty() {
                pending.remove(&self.key);
            }
        }
    }
}

struct PreparedSnapshot {
    directory: PathBuf,
    index: Vec<HistoryIndexEntry>,
    entry: HistoryIndexEntry,
}

impl PreparedSnapshot {
    fn discard(self) {
        let snapshot_path = self.directory.join(&self.entry.id);
        if let Err(error) = std::fs::remove_file(&snapshot_path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "failed to remove uncommitted history snapshot {} in {}: {error}",
                    self.entry.id,
                    self.directory.display()
                );
            }
        }
    }
}

#[derive(Clone)]
pub struct HistoryStore {
    root: PathBuf,
    // Serializes history mutations. A std mutex is correct here: every lock
    // site is inside `spawn_blocking` (below), never on an async runtime
    // thread, so blocking-IO contention cannot stall async workers
    // (wps_02 D-8).
    lock: Arc<parking_lot::Mutex<()>>,
    /// Tracks detached background open-time snapshots per canonical path key
    /// via shared completion barriers so all concurrent saves, listings,
    /// restores, renames, and deletes wait for in-flight snapshots to finish.
    pending_snapshots: Arc<parking_lot::Mutex<HashMap<String, Vec<PendingSnapshot>>>>,
    notices: RecoveryNotices,
}

impl HistoryStore {
    pub fn new(root: PathBuf) -> Self {
        Self::new_with_recovery(root, new_recovery_notices())
    }

    pub fn new_with_recovery(root: PathBuf, notices: RecoveryNotices) -> Self {
        Self {
            root,
            lock: Arc::new(parking_lot::Mutex::new(())),
            pending_snapshots: Arc::new(parking_lot::Mutex::new(HashMap::new())),
            notices,
        }
    }

    /// Schedules a non-forced snapshot off the `files_open` critical path while
    /// tracking its handle per path so `write_with_snapshot`, `list`, `restore`,
    /// `move_history`, and `delete_history` observe strict happens-before order.
    pub fn snapshot_background(&self, path: &Path) {
        let key = path_key(path);
        let done_tx = {
            let mut pending = self.pending_snapshots.lock();
            pending.retain(|_, entries| {
                entries.retain(|entry| !entry.is_done());
                !entries.is_empty()
            });
            if pending
                .get(&key)
                .is_some_and(|entries| entries.iter().any(|entry| !entry.is_done()))
            {
                return;
            }
            let (done_tx, done_rx) = tokio::sync::watch::channel(false);
            pending
                .entry(key.clone())
                .or_default()
                .push(PendingSnapshot { done: done_rx });
            done_tx
        };
        let guard = PendingSnapshotGuard {
            pending_snapshots: Arc::clone(&self.pending_snapshots),
            key,
            done_tx,
        };
        let this = self.clone();
        let path_owned = path.to_owned();
        tokio::spawn(async move {
            let _guard = guard;
            let _ = this.snapshot(&path_owned, false).await;
        });
    }

    async fn drain_pending(&self, path: &Path) {
        let key = path_key(path);
        loop {
            let waiters: Vec<tokio::sync::watch::Receiver<bool>> = {
                let pending = self.pending_snapshots.lock();
                pending
                    .get(&key)
                    .map(|entries| {
                        entries
                            .iter()
                            .filter(|entry| !entry.is_done())
                            .map(|entry| entry.done.clone())
                            .collect()
                    })
                    .unwrap_or_default()
            };
            if waiters.is_empty() {
                break;
            }
            for mut waiter in waiters {
                let _ = waiter.wait_for(|done| *done).await;
            }
        }
    }

    pub async fn snapshot(&self, path: &Path, force: bool) -> AppResult<bool> {
        let this = self.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.snapshot_unlocked(&path, force).map(|(saved, _)| saved)
        })
        .await
        .map_err(|error| AppError::internal(format!("History snapshot task failed: {error}")))?
    }

    pub async fn write_with_snapshot(&self, path: &Path, data: &[u8]) -> AppResult<Option<String>> {
        self.drain_pending(path).await;
        run_blocking(|| {
            let _guard = self.lock.lock();
            let history_warning = match self.snapshot_unlocked(path, false) {
                Ok((_, notices)) => notices
                    .into_iter()
                    .rev()
                    .find(|notice| notice.resource == "file history index")
                    .map(|notice| {
                        log::warn!(
                            "History index recovered while saving {}: {}",
                            path.display(),
                            notice.message
                        );
                        format!(
                            "Local version history index was recovered: {}",
                            notice.message
                        )
                    }),
                Err(error) => {
                    log::warn!(
                        "Failed to capture pre-write history snapshot for {}: {error}",
                        path.display()
                    );
                    Some(format!(
                        "Local version history could not be saved: {}",
                        error.message
                    ))
                }
            };
            write_atomic(path, data)?;
            Ok(history_warning)
        })
    }

    pub async fn list(&self, path: &Path) -> AppResult<Vec<FileVersion>> {
        self.drain_pending(path).await;
        let this = self.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.list_blocking(&path)
        })
        .await
        .map_err(|error| AppError::internal(format!("History list task failed: {error}")))?
    }

    pub async fn restore(&self, path: &Path, version_id: &str) -> AppResult<bool> {
        self.drain_pending(path).await;
        let this = self.clone();
        let path = path.to_owned();
        let version_id = version_id.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.restore_blocking(&path, &version_id)
        })
        .await
        .map_err(|error| AppError::internal(format!("History restore task failed: {error}")))?
    }

    pub async fn move_history(&self, old_path: &Path, new_path: &Path) -> AppResult<()> {
        self.drain_pending(old_path).await;
        self.drain_pending(new_path).await;
        let this = self.clone();
        let old_path = old_path.to_owned();
        let new_path = new_path.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.move_history_blocking(&old_path, &new_path)
        })
        .await
        .map_err(|error| AppError::internal(format!("History move task failed: {error}")))?
    }

    pub async fn delete_history(&self, path: &Path) -> AppResult<()> {
        self.drain_pending(path).await;
        let this = self.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.delete_history_blocking(&path)
        })
        .await
        .map_err(|error| AppError::internal(format!("History delete task failed: {error}")))?
    }

    fn list_blocking(&self, path: &Path) -> AppResult<Vec<FileVersion>> {
        let directory = self.directory_for(path);
        let (entries, _) = self.read_index(&directory)?;
        Ok(entries
            .into_iter()
            .filter(|entry| directory.join(&entry.id).is_file())
            .map(|entry| FileVersion {
                id: entry.id,
                saved_at: entry.saved_at,
                size: entry.size,
            })
            .collect())
    }

    fn restore_blocking(&self, path: &Path, version_id: &str) -> AppResult<bool> {
        if !valid_version_id(version_id) {
            return Ok(false);
        }
        let directory = self.directory_for(path);
        let snapshot = directory.join(version_id);
        let Some((mut snapshot_file, _, _)) = open_snapshot_candidate(&snapshot)? else {
            return Ok(false);
        };
        // Stage the pre-restore backup without mutating `index.json` or pruning
        // old snapshots until `write_atomic_from_reader` has committed and
        // `snapshot_file` is closed. This prevents losing `version_id` on write
        // failure and avoids deleting an open file handle on Windows.
        let (prepared_backup, _) = self.prepare_snapshot(path, true)?;
        let write_result = write_atomic_from_reader(path, &mut snapshot_file, MAX_SNAPSHOT_SIZE);
        drop(snapshot_file);
        match write_result {
            Ok(Some(_)) => {
                if let Some(prepared) = prepared_backup {
                    self.commit_snapshot(prepared, true)?;
                }
                Ok(true)
            }
            Ok(None) => {
                if let Some(prepared) = prepared_backup {
                    prepared.discard();
                }
                Ok(false)
            }
            Err(error) => {
                if let Some(prepared) = prepared_backup {
                    prepared.discard();
                }
                Err(error)
            }
        }
    }

    fn move_history_blocking(&self, old_path: &Path, new_path: &Path) -> AppResult<()> {
        let old_directory = self.directory_for(old_path);
        let new_directory = self.directory_for(new_path);
        if old_directory == new_directory {
            return Ok(());
        }
        if new_directory.exists() {
            match std::fs::remove_dir_all(&new_directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        if !old_directory.exists() {
            return Ok(());
        }
        if let Some(parent) = new_directory.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(&old_directory, &new_directory)?;
        Ok(())
    }

    fn delete_history_blocking(&self, path: &Path) -> AppResult<()> {
        let directory = self.directory_for(path);
        match std::fs::remove_dir_all(directory) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn snapshot_unlocked(
        &self,
        path: &Path,
        force: bool,
    ) -> AppResult<(bool, Vec<RecoveryNotice>)> {
        let (prepared, notices) = self.prepare_snapshot(path, force)?;
        let Some(prepared) = prepared else {
            return Ok((false, notices));
        };
        self.commit_snapshot(prepared, false)?;
        Ok((true, notices))
    }

    fn prepare_snapshot(
        &self,
        path: &Path,
        force: bool,
    ) -> AppResult<(Option<PreparedSnapshot>, Vec<RecoveryNotice>)> {
        let Some((mut source_file, declared_len, source_mtime_ms)) = open_snapshot_candidate(path)?
        else {
            return Ok((None, Vec::new()));
        };
        let directory = self.directory_for(path);
        let (index, notices) = self.read_index(&directory)?;
        if let Some(latest) = index.first() {
            let latest_path = directory.join(&latest.id);
            if latest_path.is_file() {
                if !force && now_ms().saturating_sub(latest.saved_at) < MIN_SNAPSHOT_INTERVAL_MS {
                    return Ok((None, notices));
                }
                // Size + mtime alone can collide on coarse filesystems or
                // after an external same-size edit restores the timestamp.
                // A forced snapshot (including before Restore) must not drop
                // distinct data. Stream-compare bytes in fixed 64 KiB chunks
                // without loading either file into RAM.
                if latest.source_mtime_ms == source_mtime_ms && latest.size == declared_len {
                    match files_equal_streaming(&mut source_file, &latest_path, MAX_SNAPSHOT_SIZE)?
                    {
                        StreamCompare::Equal | StreamCompare::SourceTooLarge => {
                            return Ok((None, notices));
                        }
                        StreamCompare::Different => {
                            source_file.seek(SeekFrom::Start(0))?;
                        }
                    }
                }
            }
        }

        std::fs::create_dir_all(&directory)?;
        let mut saved_at = now_ms();
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .filter(|value| {
                value
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric())
            })
            .map(|value| format!(".{}", value.to_lowercase()))
            .unwrap_or_default();
        let mut id = format!("{saved_at}{extension}");
        while directory.join(&id).exists() {
            saved_at = saved_at.saturating_add(1);
            id = format!("{saved_at}{extension}");
        }

        let Some(actual_len) =
            write_atomic_from_reader(&directory.join(&id), &mut source_file, MAX_SNAPSHOT_SIZE)?
        else {
            return Ok((None, notices));
        };
        Ok((
            Some(PreparedSnapshot {
                directory,
                index,
                entry: HistoryIndexEntry {
                    id,
                    saved_at,
                    size: actual_len,
                    source_mtime_ms,
                },
            }),
            notices,
        ))
    }

    fn commit_snapshot(
        &self,
        mut prepared: PreparedSnapshot,
        preserve_on_index_failure: bool,
    ) -> AppResult<()> {
        let new_id = prepared.entry.id.clone();
        let staged_path = prepared.directory.join(&new_id);
        prepared.index.insert(0, prepared.entry);
        let removed = prepared
            .index
            .split_off(prepared.index.len().min(MAX_VERSIONS));
        if let Err(error) = self.write_index(&prepared.directory, &prepared.index) {
            if preserve_on_index_failure {
                log::warn!(
                    "failed to update history index in {} after restore; preserving pre-restore backup snapshot {} at {}: {error}",
                    prepared.directory.display(),
                    new_id,
                    staged_path.display()
                );
                return Ok(());
            }
            // wps_10 B4: the index on disk still describes the old version set,
            // so the snapshot written above is referenced nowhere and would be
            // an uncollectable orphan. Remove it before propagating.
            if let Err(remove_error) = std::fs::remove_file(&staged_path) {
                log::warn!(
                    "failed to remove orphaned snapshot {} in {} after index write failure: {remove_error}",
                    new_id,
                    prepared.directory.display()
                );
            }
            return Err(error);
        }
        for entry in removed {
            let entry_path = prepared.directory.join(&entry.id);
            // wps_10 D1: the index no longer references this snapshot; a delete
            // failure leaves an orphaned version file, so record it.
            if let Err(error) = std::fs::remove_file(&entry_path) {
                log::warn!(
                    "failed to delete pruned history snapshot {} in {}: {error}",
                    entry.id,
                    prepared.directory.display()
                );
            }
        }
        Ok(())
    }

    fn directory_for(&self, path: &Path) -> PathBuf {
        self.root.join(history_hash(&path_key(path)))
    }

    fn read_index(
        &self,
        directory: &Path,
    ) -> AppResult<(Vec<HistoryIndexEntry>, Vec<RecoveryNotice>)> {
        let path = directory.join("index.json");
        let local_notices = new_recovery_notices();
        let result: AppResult<HistoryIndexFile> =
            read_versioned_json(&path, "file history index", &local_notices);
        let captured = std::mem::take(&mut *local_notices.lock());
        for notice in &captured {
            push_recovery_notice(
                &self.notices,
                &notice.resource,
                &notice.action,
                Path::new(&notice.path),
                notice.message.clone(),
            );
        }
        let file = result?;
        let entries = file
            .entries
            .into_iter()
            .filter(|entry| valid_version_id(&entry.id))
            .take(MAX_VERSIONS)
            .collect();
        Ok((entries, captured))
    }

    fn write_index(&self, directory: &Path, entries: &[HistoryIndexEntry]) -> AppResult<()> {
        atomic_write_json(
            &directory.join("index.json"),
            &HistoryIndexFile {
                version: DATA_SCHEMA_VERSION,
                entries: entries.to_vec(),
            },
        )
    }
}

enum StreamCompare {
    Equal,
    Different,
    SourceTooLarge,
}

fn open_snapshot_candidate(path: &Path) -> AppResult<Option<(std::fs::File, u64, u64)>> {
    // Retain a regular-file and size precheck so obviously ineligible files
    // do not enter an unbounded or unnecessary read. Revalidate the open
    // handle so the actual byte count is enforced in case the file grows.
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.len() > MAX_SNAPSHOT_SIZE {
        return Ok(None);
    }
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_SNAPSHOT_SIZE {
        return Ok(None);
    }
    Ok(Some((
        file,
        metadata.len(),
        system_time_ms(metadata.modified().ok()),
    )))
}

fn read_chunk_exact_or_eof(file: &mut std::fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(filled)
}

fn files_equal_streaming(
    source: &mut std::fs::File,
    latest_path: &Path,
    max_bytes: u64,
) -> AppResult<StreamCompare> {
    let Some((mut latest_file, _, _)) = open_snapshot_candidate(latest_path)? else {
        return Ok(StreamCompare::Different);
    };
    let mut source_buf = vec![0_u8; STREAM_CHUNK_BYTES];
    let mut latest_buf = vec![0_u8; STREAM_CHUNK_BYTES];
    let mut total_source: u64 = 0;
    loop {
        let source_read = read_chunk_exact_or_eof(source, &mut source_buf)?;
        total_source = total_source.saturating_add(source_read as u64);
        if total_source > max_bytes {
            return Ok(StreamCompare::SourceTooLarge);
        }
        let latest_read = read_chunk_exact_or_eof(&mut latest_file, &mut latest_buf)?;
        if source_read != latest_read || source_buf[..source_read] != latest_buf[..latest_read] {
            return Ok(StreamCompare::Different);
        }
        if source_read == 0 {
            return Ok(StreamCompare::Equal);
        }
    }
}

fn run_blocking<F, R>(f: F) -> R
where
    F: FnOnce() -> R,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(f)
        }
        _ => f(),
    }
}

fn history_hash(value: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(value.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn valid_version_id(value: &str) -> bool {
    let mut parts = value.split('.');
    let timestamp = parts.next().unwrap_or_default();
    let extension = parts.next();
    !timestamp.is_empty()
        && timestamp
            .chars()
            .all(|character| character.is_ascii_digit())
        && parts.next().is_none()
        && extension
            .map(|value| {
                !value.is_empty()
                    && value
                        .chars()
                        .all(|character| character.is_ascii_alphanumeric())
            })
            .unwrap_or(true)
}

fn now_ms() -> u64 {
    system_time_ms(Some(SystemTime::now()))
}

fn system_time_ms(time: Option<SystemTime>) -> u64 {
    time.and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().try_into().unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn restore_backups_same_size_edits_with_the_same_mtime() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("document.txt");
        let store = HistoryStore::new(temp.path().join("history"));
        let timestamp = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        for content in [b"version 1", b"version 2"] {
            std::fs::write(&document, content).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&document)
                .unwrap()
                .set_times(std::fs::FileTimes::new().set_modified(timestamp))
                .unwrap();
            if content == b"version 1" {
                assert!(store.snapshot(&document, true).await.unwrap());
            }
        }
        let first = store.list(&document).await.unwrap().remove(0);
        assert!(store.restore(&document, &first.id).await.unwrap());
        assert_eq!(std::fs::read(&document).unwrap(), b"version 1");
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(
            std::fs::read(store.directory_for(&document).join(&versions[0].id)).unwrap(),
            b"version 2",
        );
    }

    #[tokio::test]
    async fn oversized_history_copy_does_not_replace_current_document() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("document.txt");
        let store = HistoryStore::new(temp.path().join("history"));
        std::fs::write(&document, b"keep current data").unwrap();
        assert!(store.snapshot(&document, true).await.unwrap());
        let version = store.list(&document).await.unwrap().remove(0);
        std::fs::File::options()
            .write(true)
            .open(store.directory_for(&document).join(&version.id))
            .unwrap()
            .set_len(MAX_SNAPSHOT_SIZE + 1)
            .unwrap();
        assert!(!store.restore(&document, &version.id).await.unwrap());
        assert_eq!(std::fs::read(&document).unwrap(), b"keep current data");
    }

    #[tokio::test]
    async fn history_index_writes_and_requires_a_versioned_envelope() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("document.txt");
        std::fs::write(&document, b"first version").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));
        assert!(store.snapshot(&document, true).await.unwrap());

        let index_path = store.directory_for(&document).join("index.json");
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
        assert_eq!(value["version"], DATA_SCHEMA_VERSION);
        assert_eq!(value["entries"].as_array().unwrap().len(), 1);

        std::fs::write(&index_path, br#"{"version":2,"entries":[]}"#).unwrap();
        assert_eq!(
            store.list(&document).await.unwrap_err().code,
            "unsupported-data-version"
        );
    }

    #[tokio::test]
    async fn background_snapshot_is_drained_before_history_list_and_write() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("background.txt");
        std::fs::write(&document, b"initial contents").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));
        store.snapshot_background(&document);
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(
            std::fs::read(store.directory_for(&document).join(&versions[0].id)).unwrap(),
            b"initial contents"
        );
    }

    #[tokio::test]
    async fn streaming_snapshot_comparison_dedups_identical_and_captures_mid_file_diffs() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("multi-chunk.bin");
        let store = HistoryStore::new(temp.path().join("history"));
        let timestamp = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);

        // Multi-chunk file (> 3 * 64 KiB) to exercise chunked streaming comparison.
        let mut payload = vec![0xAB_u8; STREAM_CHUNK_BYTES * 3 + 123];
        std::fs::write(&document, &payload).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&document)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(timestamp))
            .unwrap();

        assert!(store.snapshot(&document, true).await.unwrap());
        // Forced snapshot with identical bytes and same mtime must be deduplicated.
        assert!(!store.snapshot(&document, true).await.unwrap());
        assert_eq!(store.list(&document).await.unwrap().len(), 1);

        // Mutate a single byte in the third chunk while keeping identical size and mtime.
        payload[STREAM_CHUNK_BYTES * 2 + 17] ^= 0xFF;
        std::fs::write(&document, &payload).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&document)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(timestamp))
            .unwrap();

        assert!(store.snapshot(&document, true).await.unwrap());
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(
            std::fs::read(store.directory_for(&document).join(&versions[0].id)).unwrap(),
            payload
        );
    }

    #[tokio::test]
    async fn restore_oldest_snapshot_at_max_versions_prunes_cleanly_after_close() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("full-history.txt");
        let store = HistoryStore::new(temp.path().join("history"));
        for idx in 0..MAX_VERSIONS {
            std::fs::write(&document, format!("version-{idx}")).unwrap();
            assert!(store.snapshot(&document, true).await.unwrap());
        }
        std::fs::write(&document, "current-unsaved").unwrap();
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), MAX_VERSIONS);
        let oldest = versions.last().unwrap().clone();
        let oldest_path = store.directory_for(&document).join(&oldest.id);
        assert!(oldest_path.exists());

        assert!(store.restore(&document, &oldest.id).await.unwrap());
        assert_eq!(std::fs::read_to_string(&document).unwrap(), "version-0");
        assert!(
            !oldest_path.exists(),
            "pruned oldest snapshot must be deleted after restore handle closes"
        );
    }

    #[tokio::test]
    async fn concurrent_drain_pending_callers_share_completion_barrier() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("concurrent.txt");
        std::fs::write(&document, b"initial-before-save").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        // Hold `store.lock` on a dedicated blocking thread so the spawned
        // background snapshot cannot finish yet without holding a sync mutex
        // across `.await`.
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let lock_clone = Arc::clone(&store.lock);
        let holder = std::thread::spawn(move || {
            let _guard = lock_clone.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv();
        });
        locked_rx.recv().unwrap();
        store.snapshot_background(&document);

        // First waiter enters `drain_pending` and must not remove the barrier
        // before the background snapshot completes.
        let store_first = store.clone();
        let doc_first = document.clone();
        let first_waiter = tokio::spawn(async move {
            store_first.drain_pending(&doc_first).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;

        // Second concurrent caller must ALSO wait for the same in-flight snapshot.
        let mut second_waiter = Box::pin(store.drain_pending(&document));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), &mut second_waiter)
                .await
                .is_err(),
            "second concurrent drain_pending caller must wait for in-flight snapshot"
        );

        // Once the lock is released, the background snapshot completes and wakes both waiters.
        let _ = release_tx.send(());
        holder.join().unwrap();
        first_waiter.await.unwrap();
        second_waiter.await;

        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(
            std::fs::read(store.directory_for(&document).join(&versions[0].id)).unwrap(),
            b"initial-before-save"
        );
        assert!(
            store.pending_snapshots.lock().is_empty(),
            "completed background snapshot entries must be cleaned up"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_write_failure_at_max_versions_preserves_oldest_snapshot_and_leaves_no_temps() {
        use std::os::unix::fs::PermissionsExt;

        // Skip only if running as root where 0o555 does not block file creation.
        if unsafe { libc::geteuid() == 0 } {
            return;
        }

        struct RestoreDirMode {
            dir: PathBuf,
        }
        impl Drop for RestoreDirMode {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o755));
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let doc_dir = temp.path().join("docs");
        std::fs::create_dir_all(&doc_dir).unwrap();
        let document = doc_dir.join("full-history.txt");
        let store = HistoryStore::new(temp.path().join("history"));

        for idx in 0..MAX_VERSIONS {
            std::fs::write(&document, format!("version-{idx}")).unwrap();
            assert!(store.snapshot(&document, true).await.unwrap());
        }
        std::fs::write(&document, "current-unsaved").unwrap();

        let versions_before = store.list(&document).await.unwrap();
        assert_eq!(versions_before.len(), MAX_VERSIONS);
        let oldest = versions_before.last().unwrap().clone();
        let history_dir = store.directory_for(&document);
        let oldest_path = history_dir.join(&oldest.id);
        assert!(oldest_path.exists());
        let history_file_count_before = std::fs::read_dir(&history_dir).unwrap().count();

        // Make the document's parent directory read-only so reading `document`
        // for the pre-restore backup succeeds while atomic replacement fails.
        std::fs::set_permissions(&doc_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let mode_guard = RestoreDirMode {
            dir: doc_dir.clone(),
        };

        let result = store.restore(&document, &oldest.id).await;
        drop(mode_guard);

        assert!(
            result.is_err(),
            "restore must fail when target parent directory is read-only"
        );
        assert!(
            oldest_path.exists(),
            "failed restore must not delete the oldest snapshot being restored"
        );
        let versions_after = store.list(&document).await.unwrap();
        assert_eq!(versions_after.len(), MAX_VERSIONS);
        assert!(
            versions_after.iter().any(|entry| entry.id == oldest.id),
            "failed restore must keep the target version in index.json"
        );
        assert_eq!(
            std::fs::read_to_string(&document).unwrap(),
            "current-unsaved"
        );

        // Verify zero leaked `.wae.*.tmp` files and zero orphaned backup files.
        for dir in [&doc_dir, &history_dir] {
            for entry in std::fs::read_dir(dir).unwrap() {
                let name = entry.unwrap().file_name().to_string_lossy().into_owned();
                assert!(
                    !(name.starts_with(".wae.") && name.ends_with(".tmp")),
                    "unexpected leaked temp file {name} in {}",
                    dir.display()
                );
            }
        }
        let history_file_count_after = std::fs::read_dir(&history_dir).unwrap().count();
        assert_eq!(
            history_file_count_after, history_file_count_before,
            "failed restore must not leave orphaned backup files in history dir"
        );

        // Retrying restore after permissions are restored must now succeed and prune cleanly.
        assert!(store.restore(&document, &oldest.id).await.unwrap());
        assert_eq!(std::fs::read_to_string(&document).unwrap(), "version-0");
        assert!(!oldest_path.exists());
    }

    #[tokio::test]
    async fn move_history_replaces_stale_target_directory_and_cleans_source() {
        let temp = tempfile::tempdir().unwrap();
        let old_doc = temp.path().join("old.txt");
        let new_doc = temp.path().join("new.txt");
        let store = HistoryStore::new(temp.path().join("history"));

        std::fs::write(&old_doc, b"old-doc-v1").unwrap();
        assert!(store.snapshot(&old_doc, true).await.unwrap());

        std::fs::write(&new_doc, b"stale-new-doc-v1").unwrap();
        assert!(store.snapshot(&new_doc, true).await.unwrap());

        let old_dir = store.directory_for(&old_doc);
        let new_dir = store.directory_for(&new_doc);
        assert!(old_dir.exists());
        assert!(new_dir.exists());

        store.move_history(&old_doc, &new_doc).await.unwrap();

        assert!(
            !old_dir.exists(),
            "old history directory must not be abandoned on disk"
        );
        assert!(new_dir.exists());
        let versions = store.list(&new_doc).await.unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(
            std::fs::read(new_dir.join(&versions[0].id)).unwrap(),
            b"old-doc-v1",
            "new path must receive old path's history instead of stale target history"
        );

        // Moving a path without history onto a path with stale history must also clear stale data.
        let no_history_doc = temp.path().join("fresh.txt");
        store.move_history(&no_history_doc, &new_doc).await.unwrap();
        assert!(!new_dir.exists());
        assert!(store.list(&new_doc).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn write_with_snapshot_records_snapshot_without_warning_when_history_is_healthy() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("healthy.txt");
        std::fs::write(&document, b"before save").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        let warning = store
            .write_with_snapshot(&document, b"after save")
            .await
            .unwrap();

        assert!(warning.is_none(), "healthy save must not return a warning");
        assert_eq!(std::fs::read(&document).unwrap(), b"after save");
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(
            std::fs::read(store.directory_for(&document).join(&versions[0].id)).unwrap(),
            b"before save"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_with_snapshot_succeeds_with_warning_when_history_dir_is_read_only() {
        use std::os::unix::fs::PermissionsExt;

        // Skip only if running as root where 0o555 does not block writes.
        if unsafe { libc::geteuid() == 0 } {
            return;
        }

        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("readonly-history.txt");
        std::fs::write(&document, b"initial content").unwrap();
        let history_root = temp.path().join("history");
        std::fs::create_dir_all(&history_root).unwrap();
        std::fs::set_permissions(&history_root, std::fs::Permissions::from_mode(0o555)).unwrap();

        let store = HistoryStore::new(history_root.clone());
        let result = store
            .write_with_snapshot(&document, b"updated content")
            .await;

        std::fs::set_permissions(&history_root, std::fs::Permissions::from_mode(0o755)).unwrap();

        let warning = result.expect("document save must succeed when history dir is read-only");
        assert!(
            warning.is_some(),
            "read-only history dir must return a snapshot warning"
        );
        assert_eq!(std::fs::read(&document).unwrap(), b"updated content");
    }

    #[tokio::test]
    async fn write_with_snapshot_succeeds_with_warning_when_history_root_is_unwritable() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("blocked-history.txt");
        std::fs::write(&document, b"original").unwrap();
        let history_root = temp.path().join("history-as-file");
        std::fs::write(&history_root, b"not a directory").unwrap();

        let store = HistoryStore::new(history_root);
        let warning = store
            .write_with_snapshot(&document, b"new contents")
            .await
            .expect("document save must succeed when history root cannot be created");

        assert!(
            warning.is_some(),
            "unwritable history root must return a snapshot warning"
        );
        assert_eq!(std::fs::read(&document).unwrap(), b"new contents");
    }

    #[tokio::test]
    async fn write_with_snapshot_succeeds_with_warning_when_index_json_is_corrupt() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("corrupt-index.txt");
        std::fs::write(&document, b"v1").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));
        let doc_history_dir = store.directory_for(&document);
        std::fs::create_dir_all(&doc_history_dir).unwrap();

        std::fs::write(doc_history_dir.join("index.json"), b"{corrupt json").unwrap();
        let warning = store
            .write_with_snapshot(&document, b"v2")
            .await
            .expect("document save must succeed when index.json is invalid JSON");
        assert!(
            warning.is_some(),
            "corrupt index.json must return a warning"
        );
        assert_eq!(std::fs::read(&document).unwrap(), b"v2");

        std::fs::write(
            doc_history_dir.join("index.json"),
            br#"{"version":2,"entries":[]}"#,
        )
        .unwrap();
        let warning = store
            .write_with_snapshot(&document, b"v3")
            .await
            .expect("document save must succeed when index.json has unsupported schema version");
        assert!(
            warning.is_some(),
            "unsupported index.json version must return a warning"
        );
        assert_eq!(std::fs::read(&document).unwrap(), b"v3");
    }

    #[tokio::test]
    async fn write_with_snapshot_propagates_error_when_target_is_unwritable() {
        let temp = tempfile::tempdir().unwrap();
        let target_dir = temp.path().join("target-is-directory");
        std::fs::create_dir_all(&target_dir).unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        let error = store
            .write_with_snapshot(&target_dir, b"cannot overwrite directory")
            .await
            .expect_err("write_atomic error must still be propagated");
        assert!(!error.message.is_empty());
    }

    #[tokio::test]
    async fn restore_preserves_pre_restore_backup_and_returns_ok_true_when_index_write_fails() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("restore-index-fail.txt");
        let store = HistoryStore::new(temp.path().join("history"));

        std::fs::write(&document, b"version-1").unwrap();
        assert!(store.snapshot(&document, true).await.unwrap());
        let first = store.list(&document).await.unwrap().remove(0);

        // Overwrite document with unsaved pre-restore content.
        std::fs::write(&document, b"unsaved-pre-restore-content").unwrap();

        let history_dir = store.directory_for(&document);
        let index_backup_blocker = history_dir.join("index.json.bak");
        // Block `atomic_write_json` when updating `index.json`: `read_index` does not touch
        // `index.json.bak` while `index.json` is valid, so `prepare_snapshot` and
        // `write_atomic_from_reader` succeed before `write_index` fails trying to replace the dir.
        std::fs::create_dir_all(&index_backup_blocker).unwrap();

        let restored = store
            .restore(&document, &first.id)
            .await
            .expect("restore must return Ok(true) after overwriting the target document");
        assert!(restored);
        assert_eq!(std::fs::read(&document).unwrap(), b"version-1");

        // The staged pre-restore backup file must be preserved on disk instead of deleted.
        let mut preserved_backups = Vec::new();
        for entry in std::fs::read_dir(&history_dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.path().is_file() && valid_version_id(&name) && name != first.id {
                preserved_backups.push((name, std::fs::read(entry.path()).unwrap()));
            }
        }
        assert_eq!(
            preserved_backups.len(),
            1,
            "pre-restore backup file must be preserved when post-write index update fails"
        );
        assert_eq!(preserved_backups[0].1, b"unsaved-pre-restore-content");

        // Pre-write snapshot must still clean up its orphaned staged file and propagate Err.
        std::fs::write(&document, b"pre-write-snapshot-content").unwrap();
        let before_count = std::fs::read_dir(&history_dir).unwrap().count();
        assert!(
            store.snapshot(&document, true).await.is_err(),
            "pre-write snapshot must still propagate index write errors"
        );
        let after_count = std::fs::read_dir(&history_dir).unwrap().count();
        assert_eq!(
            after_count, before_count,
            "pre-write snapshot must still remove its orphaned file when index write fails"
        );
    }

    #[tokio::test]
    async fn write_with_snapshot_reports_recovery_warning_on_duplicate_and_concurrent_drain() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("recovery-warning.txt");
        let notices = new_recovery_notices();
        let store = HistoryStore::new_with_recovery(temp.path().join("history"), notices.clone());

        std::fs::write(&document, b"v1").unwrap();
        assert!(store.snapshot(&document, true).await.unwrap());
        let history_dir = store.directory_for(&document);
        let index_path = history_dir.join("index.json");
        let index_bak_path = history_dir.join("index.json.bak");

        // Trigger backup restoration twice without draining global notices so the second call hits
        // deduplication on identical `(resource, action, path)`.
        std::fs::copy(&index_path, &index_bak_path).unwrap();
        std::fs::remove_file(&index_path).unwrap();
        let first_warning = store.write_with_snapshot(&document, b"v2").await.unwrap();
        assert!(
            first_warning
                .as_deref()
                .is_some_and(|msg| msg.contains("Local version history index was recovered:")),
            "first recovery must return a history warning"
        );
        assert_eq!(notices.lock().len(), 1);

        std::fs::copy(&index_path, &index_bak_path).unwrap();
        std::fs::remove_file(&index_path).unwrap();
        let duplicate_warning = store.write_with_snapshot(&document, b"v3").await.unwrap();
        assert!(
            duplicate_warning
                .as_deref()
                .is_some_and(|msg| msg.contains("Local version history index was recovered:")),
            "repeated recovery with identical notice key must still return a history warning"
        );
        assert_eq!(
            notices.lock().len(),
            1,
            "global recovery notices must remain deduplicated"
        );

        // Concurrent draining of global notices must never suppress per-call warning detection.
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_drainer = Arc::clone(&stop);
        let notices_drainer = Arc::clone(&notices);
        let drainer = std::thread::spawn(move || {
            while !stop_drainer.load(std::sync::atomic::Ordering::Relaxed) {
                notices_drainer.lock().clear();
                std::thread::yield_now();
            }
        });

        for idx in 0..8 {
            std::fs::write(&index_path, b"{corrupt").unwrap();
            let warning = store
                .write_with_snapshot(&document, format!("concurrent-{idx}").as_bytes())
                .await
                .unwrap();
            assert!(
                warning
                    .as_deref()
                    .is_some_and(|msg| msg.contains("Local version history index was recovered:")),
                "concurrent notice draining must not suppress recovery warning on iteration {idx}"
            );
        }

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        drainer.join().unwrap();
    }
}
