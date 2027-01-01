use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use sha1::{Digest, Sha1};
use uuid::Uuid;

use crate::{
    error::{AppError, AppResult},
    state::{
        atomic_write_json, new_recovery_notices, read_versioned_json, RecoveryNotices,
        DATA_SCHEMA_VERSION,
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
const MAX_PENDING_BACKGROUND_SNAPSHOTS: usize = 64;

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreOutcome {
    pub restored: bool,
    pub history_warning: Option<String>,
}

enum CommitIndexFailurePolicy {
    RemoveOrphan,
    PreserveBackup,
}

struct BackgroundSnapshotJob {
    path: PathBuf,
    guard: PendingSnapshotGuard,
}

#[derive(Default)]
struct BackgroundSnapshotQueue {
    jobs: VecDeque<BackgroundSnapshotJob>,
    worker_active: bool,
}

struct BackgroundWorkerGuard {
    background_queue: Arc<parking_lot::Mutex<BackgroundSnapshotQueue>>,
    active: bool,
}

impl BackgroundWorkerGuard {
    fn new(background_queue: Arc<parking_lot::Mutex<BackgroundSnapshotQueue>>) -> Self {
        Self {
            background_queue,
            active: true,
        }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for BackgroundWorkerGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        // Abnormal exit (panic or task cancellation): reset `worker_active`
        // and drain remaining queued jobs outside the lock so every
        // `PendingSnapshotGuard` wakes its `drain_pending` waiters.
        let remaining_jobs: Vec<BackgroundSnapshotJob> = {
            let mut queue = self.background_queue.lock();
            queue.worker_active = false;
            queue.jobs.drain(..).collect()
        };
        drop(remaining_jobs);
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
    /// Bounded FIFO queue and single-worker coordination state for background
    /// open-time snapshots. Lock order: always lock `background_queue` before
    /// `pending_snapshots`, never the reverse.
    background_queue: Arc<parking_lot::Mutex<BackgroundSnapshotQueue>>,
    notices: RecoveryNotices,
    #[cfg(test)]
    active_background_snapshots: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    peak_background_snapshots: Arc<std::sync::atomic::AtomicUsize>,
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
            background_queue: Arc::new(parking_lot::Mutex::new(BackgroundSnapshotQueue::default())),
            notices,
            #[cfg(test)]
            active_background_snapshots: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            peak_background_snapshots: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }
    }

    /// Schedules a non-forced snapshot off the `files_open` critical path onto
    /// a bounded single-concurrency FIFO queue while tracking its barrier per
    /// path so `write_with_snapshot`, `list`, `restore`, `move_history`, and
    /// `delete_history` observe strict happens-before order.
    pub fn snapshot_background(&self, path: &Path) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            log::debug!(
                "Skipping background history snapshot for {}: no active Tokio runtime",
                path.display()
            );
            return;
        };

        let key = path_key(path);
        let should_spawn = {
            let mut queue = self.background_queue.lock();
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
            if queue.jobs.len() >= MAX_PENDING_BACKGROUND_SNAPSHOTS {
                log::debug!(
                    "Skipping background history snapshot for {}: pending queue full ({})",
                    path.display(),
                    MAX_PENDING_BACKGROUND_SNAPSHOTS
                );
                return;
            }
            let (done_tx, done_rx) = tokio::sync::watch::channel(false);
            pending
                .entry(key.clone())
                .or_default()
                .push(PendingSnapshot { done: done_rx });
            drop(pending);

            let guard = PendingSnapshotGuard {
                pending_snapshots: Arc::clone(&self.pending_snapshots),
                key,
                done_tx,
            };
            queue.jobs.push_back(BackgroundSnapshotJob {
                path: path.to_owned(),
                guard,
            });
            let should_spawn = !queue.worker_active;
            if should_spawn {
                queue.worker_active = true;
            }
            should_spawn
        };

        if should_spawn {
            let this = self.clone();
            handle.spawn(async move {
                this.run_background_snapshot_worker().await;
            });
        }
    }

    async fn run_background_snapshot_worker(self) {
        let mut worker_guard = BackgroundWorkerGuard::new(Arc::clone(&self.background_queue));
        loop {
            let next_job = {
                let mut queue = self.background_queue.lock();
                match queue.jobs.pop_front() {
                    Some(job) => Some(job),
                    None => {
                        queue.worker_active = false;
                        worker_guard.disarm();
                        None
                    }
                }
            };
            let Some(job) = next_job else {
                break;
            };
            let _pending_guard = job.guard;
            #[cfg(test)]
            let _active_guard = {
                use std::sync::atomic::Ordering;
                let active = self
                    .active_background_snapshots
                    .fetch_add(1, Ordering::SeqCst)
                    + 1;
                self.peak_background_snapshots
                    .fetch_max(active, Ordering::SeqCst);
                struct ActiveGuard(Arc<std::sync::atomic::AtomicUsize>);
                impl Drop for ActiveGuard {
                    fn drop(&mut self) {
                        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    }
                }
                ActiveGuard(Arc::clone(&self.active_background_snapshots))
            };
            let _ = self.snapshot(&job.path, false).await;
        }
    }

    /// Waits for all in-flight background snapshots targeting `path` to finish.
    pub async fn drain_pending_snapshots_for_path(&self, path: &Path) {
        self.drain_pending(path).await;
    }

    #[cfg(test)]
    pub(crate) fn lock_for_test(&self) -> Arc<parking_lot::Mutex<()>> {
        Arc::clone(&self.lock)
    }

    #[cfg(test)]
    pub(crate) fn directory_for_test(&self, path: &Path) -> PathBuf {
        self.directory_for(path)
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
            this.snapshot_unlocked(&path, force)
        })
        .await
        .map_err(|error| AppError::internal(format!("History snapshot task failed: {error}")))?
    }

    pub async fn write_with_snapshot(&self, path: &Path, data: &[u8]) -> AppResult<Option<String>> {
        self.drain_pending(path).await;
        self.write_with_snapshot_after_drain(path, data.to_vec())
            .await
    }

    pub async fn write_with_snapshot_owned(
        &self,
        path: &Path,
        data: Vec<u8>,
    ) -> AppResult<Option<String>> {
        self.drain_pending(path).await;
        self.write_with_snapshot_after_drain(path, data).await
    }

    /// Writes `data` atomically after capturing a guaranteed pre-write snapshot
    /// (bypassing `MIN_SNAPSHOT_INTERVAL_MS`), returning `(snapshot_version_id,
    /// history_warning)` so callers such as coordinated multi-document edits
    /// always receive a deterministic `rollbackToken` for `HistoryStore::restore`.
    pub async fn write_with_forced_snapshot_owned(
        &self,
        path: &Path,
        data: Vec<u8>,
    ) -> AppResult<(Option<String>, Option<String>)> {
        self.drain_pending(path).await;
        let this = self.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.write_with_forced_snapshot_blocking(&path, &data)
        })
        .await
        .map_err(|error| AppError::internal(format!("History write task failed: {error}")))?
    }

    fn write_with_forced_snapshot_blocking(
        &self,
        path: &Path,
        data: &[u8],
    ) -> AppResult<(Option<String>, Option<String>)> {
        let mut prepared_snapshot: Option<PreparedSnapshot> = None;
        let mut reused_snapshot_id: Option<String> = None;
        let mut history_warning = match self.prepare_snapshot(path, true) {
            Ok(Some(prepared)) => {
                prepared_snapshot = Some(prepared);
                None
            }
            Ok(None) => {
                // Content is identical to the latest existing snapshot; reuse its ID as rollback token.
                let directory = self.directory_for(path);
                if let Ok(entries) = self.read_index(&directory) {
                    reused_snapshot_id = entries
                        .first()
                        .filter(|entry| directory.join(&entry.id).is_file())
                        .map(|entry| entry.id.clone());
                }
                None
            }
            Err(error) => {
                log::warn!(
                    "Failed to capture forced pre-write snapshot for {}: {error}",
                    path.display()
                );
                Some(format!(
                    "Local version history could not be saved: {}",
                    error.message
                ))
            }
        };
        // Primary commit point: atomic write to disk. Discard the staged snapshot
        // on failure so `index.json` is never mutated and old versions are never pruned.
        if let Err(error) = write_atomic(path, data) {
            if let Some(prepared) = prepared_snapshot {
                prepared.discard();
            }
            return Err(error);
        }
        let snapshot_version_id = if let Some(prepared) = prepared_snapshot {
            let id = prepared.entry.id.clone();
            match self.commit_snapshot(prepared, CommitIndexFailurePolicy::RemoveOrphan) {
                Ok(()) => Some(id),
                Err(error) => {
                    log::warn!(
                        "Failed to commit forced pre-write snapshot for {}: {error}",
                        path.display()
                    );
                    history_warning = Some(format!(
                        "Local version history could not be saved: {}",
                        error.message
                    ));
                    None
                }
            }
        } else {
            reused_snapshot_id
        };
        Ok((snapshot_version_id, history_warning))
    }

    async fn write_with_snapshot_after_drain(
        &self,
        path: &Path,
        data: Vec<u8>,
    ) -> AppResult<Option<String>> {
        let this = self.clone();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let _guard = this.lock.lock();
            this.write_with_snapshot_blocking(&path, &data)
        })
        .await
        .map_err(|error| AppError::internal(format!("History write task failed: {error}")))?
    }

    fn write_with_snapshot_blocking(&self, path: &Path, data: &[u8]) -> AppResult<Option<String>> {
        let prev_notice = self.notices.lock().last().map(|notice| {
            (
                notice.resource.clone(),
                notice.action.clone(),
                notice.path.clone(),
            )
        });
        let mut prepared_snapshot: Option<PreparedSnapshot> = None;
        let mut history_warning = match self.prepare_snapshot(path, false) {
            Ok(prepared) => {
                prepared_snapshot = prepared;
                let guard = self.notices.lock();
                guard
                    .last()
                    .filter(|notice| {
                        notice.resource == "file history index"
                            && match prev_notice.as_ref() {
                                None => true,
                                Some((resource, action, path)) => {
                                    resource != &notice.resource
                                        || action != &notice.action
                                        || path != &notice.path
                                }
                            }
                    })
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
                    })
            }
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
        // Primary commit point: atomic write to disk. Discard the staged snapshot
        // on failure so `index.json` is never mutated and old versions are never pruned.
        if let Err(error) = write_atomic(path, data) {
            if let Some(prepared) = prepared_snapshot {
                prepared.discard();
            }
            return Err(error);
        }
        if let Some(prepared) = prepared_snapshot {
            if let Err(error) =
                self.commit_snapshot(prepared, CommitIndexFailurePolicy::RemoveOrphan)
            {
                log::warn!(
                    "Failed to commit pre-write history snapshot for {}: {error}",
                    path.display()
                );
                history_warning = Some(format!(
                    "Local version history could not be saved: {}",
                    error.message
                ));
            }
        }
        Ok(history_warning)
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

    pub async fn restore(&self, path: &Path, version_id: &str) -> AppResult<RestoreOutcome> {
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
        let entries = self.read_index(&directory)?;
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

    fn restore_blocking(&self, path: &Path, version_id: &str) -> AppResult<RestoreOutcome> {
        if !valid_version_id(version_id) {
            return Ok(RestoreOutcome {
                restored: false,
                history_warning: None,
            });
        }
        let directory = self.directory_for(path);
        let snapshot = directory.join(version_id);
        let Some((mut snapshot_file, _, _)) = open_snapshot_candidate(&snapshot)? else {
            return Ok(RestoreOutcome {
                restored: false,
                history_warning: None,
            });
        };
        // Stage the pre-restore backup without mutating `index.json` or pruning
        // old snapshots until `write_atomic_from_reader` has committed and
        // `snapshot_file` is closed. This prevents losing `version_id` on write
        // failure and avoids deleting an open file handle on Windows.
        let prepared_backup = self.prepare_snapshot(path, true)?;
        let write_result = write_atomic_from_reader(path, &mut snapshot_file, MAX_SNAPSHOT_SIZE);
        drop(snapshot_file);
        match write_result {
            Ok(Some(_)) => {
                let history_warning = if let Some(prepared) = prepared_backup {
                    let backup_id = prepared.entry.id.clone();
                    match self.commit_snapshot(prepared, CommitIndexFailurePolicy::PreserveBackup) {
                        Ok(()) => None,
                        Err(error) => Some(format!(
                            "Document restored, but local version history index could not be updated (backup preserved as {backup_id}): {}",
                            error.message
                        )),
                    }
                } else {
                    None
                };
                Ok(RestoreOutcome {
                    restored: true,
                    history_warning,
                })
            }
            Ok(None) => {
                if let Some(prepared) = prepared_backup {
                    prepared.discard();
                }
                Ok(RestoreOutcome {
                    restored: false,
                    history_warning: None,
                })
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
        if !old_directory.exists() {
            return Ok(());
        }
        if let Some(parent) = new_directory.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let backup_directory = if new_directory.exists() {
            let backup_name = format!(
                ".{}.move-bak-{}",
                new_directory
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("history"),
                Uuid::new_v4()
            );
            let backup = new_directory.with_file_name(backup_name);
            std::fs::rename(&new_directory, &backup)?;
            Some(backup)
        } else {
            None
        };
        if let Err(error) = move_directory_with_exdev_fallback(&old_directory, &new_directory) {
            if let Some(backup) = backup_directory {
                if let Err(rollback_error) = std::fs::rename(&backup, &new_directory) {
                    log::warn!(
                        "failed to roll back history backup {} to {}: {rollback_error}",
                        backup.display(),
                        new_directory.display()
                    );
                }
            }
            return Err(error.into());
        }
        if let Some(backup) = backup_directory {
            if let Err(cleanup_error) = std::fs::remove_dir_all(&backup) {
                if cleanup_error.kind() != std::io::ErrorKind::NotFound {
                    log::warn!(
                        "failed to remove temporary history move backup {}: {cleanup_error}",
                        backup.display()
                    );
                }
            }
        }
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

    fn snapshot_unlocked(&self, path: &Path, force: bool) -> AppResult<bool> {
        let Some(prepared) = self.prepare_snapshot(path, force)? else {
            return Ok(false);
        };
        self.commit_snapshot(prepared, CommitIndexFailurePolicy::RemoveOrphan)?;
        Ok(true)
    }

    fn prepare_snapshot(&self, path: &Path, force: bool) -> AppResult<Option<PreparedSnapshot>> {
        let Some((mut source_file, declared_len, source_mtime_ms)) = open_snapshot_candidate(path)?
        else {
            return Ok(None);
        };
        let directory = self.directory_for(path);
        let index = self.read_index(&directory)?;
        if let Some(latest) = index.first() {
            let latest_path = directory.join(&latest.id);
            if latest_path.is_file() {
                if !force && now_ms().saturating_sub(latest.saved_at) < MIN_SNAPSHOT_INTERVAL_MS {
                    return Ok(None);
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
                            return Ok(None);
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
            return Ok(None);
        };
        Ok(Some(PreparedSnapshot {
            directory,
            index,
            entry: HistoryIndexEntry {
                id,
                saved_at,
                size: actual_len,
                source_mtime_ms,
            },
        }))
    }

    fn commit_snapshot(
        &self,
        mut prepared: PreparedSnapshot,
        failure_policy: CommitIndexFailurePolicy,
    ) -> AppResult<()> {
        let new_id = prepared.entry.id.clone();
        prepared.index.insert(0, prepared.entry);
        let removed = prepared
            .index
            .split_off(prepared.index.len().min(MAX_VERSIONS));
        if let Err(error) = self.write_index(&prepared.directory, &prepared.index) {
            match failure_policy {
                CommitIndexFailurePolicy::RemoveOrphan => {
                    // wps_10 B4: the index on disk still describes the old version set,
                    // so the snapshot written above is referenced nowhere and would be
                    // an uncollectable orphan. Remove it before propagating.
                    if let Err(remove_error) =
                        std::fs::remove_file(prepared.directory.join(&new_id))
                    {
                        log::warn!(
                            "failed to remove orphaned snapshot {} in {} after index write failure: {remove_error}",
                            new_id,
                            prepared.directory.display()
                        );
                    }
                }
                CommitIndexFailurePolicy::PreserveBackup => {
                    log::warn!(
                        "failed to update history index after restore; preserving pre-restore backup {} in {}: {error}",
                        new_id,
                        prepared.directory.display()
                    );
                }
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
        // While holding `self.lock`, sweep any crash-orphaned snapshot files
        // not referenced by the committed `index.json` (preserving `new_id`,
        // all other indexed entries, and index metadata files).
        sweep_orphaned_snapshots(&prepared.directory, &prepared.index);
        Ok(())
    }

    fn directory_for(&self, path: &Path) -> PathBuf {
        self.root.join(history_hash(&path_key(path)))
    }

    fn read_index(&self, directory: &Path) -> AppResult<Vec<HistoryIndexEntry>> {
        let path = directory.join("index.json");
        let file: HistoryIndexFile =
            read_versioned_json(&path, "file history index", &self.notices)?;
        Ok(file
            .entries
            .into_iter()
            .filter(|entry| valid_version_id(&entry.id))
            .take(MAX_VERSIONS)
            .collect())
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

fn is_cross_device_error(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::EXDEV)
    }
    #[cfg(windows)]
    {
        const ERROR_NOT_SAME_DEVICE: i32 = 17;
        error.raw_os_error() == Some(ERROR_NOT_SAME_DEVICE)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = error;
        false
    }
}

fn copy_dir_recursive(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(destination)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let source_path = entry.path();
        let dest_path = destination.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&source_path, &dest_path)?;
        } else if file_type.is_file() {
            std::fs::copy(&source_path, &dest_path)?;
        }
    }
    Ok(())
}

fn move_directory_with_exdev_fallback(source: &Path, destination: &Path) -> std::io::Result<()> {
    match std::fs::rename(source, destination) {
        Ok(()) => Ok(()),
        Err(error) if is_cross_device_error(&error) => {
            let stage_name = format!(
                ".{}.move-stage-{}",
                destination
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("history"),
                Uuid::new_v4()
            );
            let stage_dir = destination.with_file_name(stage_name);
            if let Err(copy_error) = copy_dir_recursive(source, &stage_dir) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(copy_error);
            }
            if let Err(rename_error) = std::fs::rename(&stage_dir, destination) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(rename_error);
            }
            if let Err(remove_error) = std::fs::remove_dir_all(source) {
                if remove_error.kind() != std::io::ErrorKind::NotFound {
                    log::warn!(
                        "failed to remove source history directory {} after cross-device copy: {remove_error}",
                        source.display()
                    );
                }
            }
            Ok(())
        }
        Err(error) => Err(error),
    }
}

fn sweep_orphaned_snapshots(directory: &Path, indexed: &[HistoryIndexEntry]) {
    let indexed_ids: HashSet<&str> = indexed.iter().map(|entry| entry.id.as_str()).collect();
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => {
            log::warn!(
                "failed to scan history directory {} for orphaned snapshots: {error}",
                directory.display()
            );
            return;
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !valid_version_id(name) || indexed_ids.contains(name) {
            continue;
        }
        if !entry.file_type().is_ok_and(|file_type| file_type.is_file()) {
            continue;
        }
        if let Err(error) = std::fs::remove_file(entry.path()) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "failed to remove orphaned history snapshot {} in {}: {error}",
                    name,
                    directory.display()
                );
            }
        }
    }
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
        let outcome = store.restore(&document, &first.id).await.unwrap();
        assert!(outcome.restored);
        assert!(outcome.history_warning.is_none());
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
        let outcome = store.restore(&document, &version.id).await.unwrap();
        assert!(!outcome.restored);
        assert!(outcome.history_warning.is_none());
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

        let outcome = store.restore(&document, &oldest.id).await.unwrap();
        assert!(outcome.restored);
        assert!(outcome.history_warning.is_none());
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
        let retry_outcome = store.restore(&document, &oldest.id).await.unwrap();
        assert!(retry_outcome.restored);
        assert!(retry_outcome.history_warning.is_none());
        assert_eq!(std::fs::read_to_string(&document).unwrap(), "version-0");
        assert!(!oldest_path.exists());
    }

    #[tokio::test]
    async fn restore_preserves_backup_and_returns_warning_when_index_write_fails() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("document.txt");
        let store = HistoryStore::new(temp.path().join("history"));

        std::fs::write(&document, b"version 1").unwrap();
        assert!(store.snapshot(&document, true).await.unwrap());
        let first = store.list(&document).await.unwrap().remove(0);

        std::fs::write(&document, b"version 2 unsaved edits").unwrap();

        // Replace `index.json.bak` with a directory so reading `index.json` and
        // staging the pre-restore backup succeed, while `write_index` fails
        // inside `atomic_write_json` after the target document is overwritten.
        let history_dir = store.directory_for(&document);
        let index_backup_path = history_dir.join("index.json.bak");
        if index_backup_path.is_file() {
            std::fs::remove_file(&index_backup_path).unwrap();
        }
        std::fs::create_dir(&index_backup_path).unwrap();

        let outcome = store.restore(&document, &first.id).await.unwrap();
        assert!(
            outcome.restored,
            "restore must report restored=true after overwriting target document"
        );
        assert!(
            outcome.history_warning.is_some(),
            "post-write index failure must return a non-fatal history warning"
        );
        assert_eq!(
            std::fs::read(&document).unwrap(),
            b"version 1",
            "target document must contain the restored historical version"
        );

        let preserved_backups: Vec<PathBuf> = std::fs::read_dir(&history_dir)
            .unwrap()
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| {
                path.is_file()
                    && path.file_name().and_then(|name| name.to_str()) != Some("index.json")
                    && path.file_name().and_then(|name| name.to_str()) != Some(first.id.as_str())
            })
            .collect();
        assert_eq!(
            preserved_backups.len(),
            1,
            "pre-restore backup blob must be preserved on disk when write_index fails"
        );
        assert_eq!(
            std::fs::read(&preserved_backups[0]).unwrap(),
            b"version 2 unsaved edits",
            "preserved backup blob must retain the pre-restore document contents"
        );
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

        // Moving a path without history onto a path with existing history must preserve target history.
        let no_history_doc = temp.path().join("fresh.txt");
        store.move_history(&no_history_doc, &new_doc).await.unwrap();
        assert!(
            new_dir.exists(),
            "missing source history must preserve existing target history directory"
        );
        let preserved_versions = store.list(&new_doc).await.unwrap();
        assert_eq!(preserved_versions.len(), 1);
        assert_eq!(
            std::fs::read(new_dir.join(&preserved_versions[0].id)).unwrap(),
            b"old-doc-v1",
        );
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

    async fn wait_for_worker_idle(store: &HistoryStore) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let worker_active = store.background_queue.lock().worker_active;
            if !worker_active {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "background snapshot worker did not become idle in time"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }

    async fn wait_for_active_worker_with_empty_queue(store: &HistoryStore) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            {
                let queue = store.background_queue.lock();
                if queue.worker_active && queue.jobs.is_empty() {
                    return;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "background snapshot worker did not dequeue first job in time"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn background_snapshot_burst_limits_concurrency_to_single_worker() {
        let temp = tempfile::tempdir().unwrap();
        let store = HistoryStore::new(temp.path().join("history"));
        let mut documents = Vec::with_capacity(100);
        for idx in 0..100 {
            let document = temp.path().join(format!("burst-{idx:03}.txt"));
            std::fs::write(&document, format!("payload-{idx}")).unwrap();
            documents.push(document);
        }

        for document in &documents {
            store.snapshot_background(document);
        }
        for document in &documents {
            store.drain_pending(document).await;
        }
        wait_for_worker_idle(&store).await;

        assert_eq!(
            store
                .peak_background_snapshots
                .load(std::sync::atomic::Ordering::SeqCst),
            1,
            "background snapshot worker must never exceed single concurrency"
        );
        assert!(store.pending_snapshots.lock().is_empty());
        assert!(store.background_queue.lock().jobs.is_empty());
        assert!(!store.background_queue.lock().worker_active);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn background_snapshot_queue_overflow_skips_without_dangling_barriers() {
        let temp = tempfile::tempdir().unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        let active_doc = temp.path().join("active.txt");
        std::fs::write(&active_doc, b"active-content").unwrap();

        let mut queued_docs = Vec::with_capacity(MAX_PENDING_BACKGROUND_SNAPSHOTS);
        for idx in 0..MAX_PENDING_BACKGROUND_SNAPSHOTS {
            let doc = temp.path().join(format!("queued-{idx:02}.txt"));
            std::fs::write(&doc, format!("queued-{idx}")).unwrap();
            queued_docs.push(doc);
        }

        let overflow_doc = temp.path().join("overflow-1.txt");
        std::fs::write(&overflow_doc, b"overflow-original").unwrap();
        let overflow_doc_2 = temp.path().join("overflow-2.txt");
        std::fs::write(&overflow_doc_2, b"overflow-original-2").unwrap();

        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let lock_clone = Arc::clone(&store.lock);
        let holder = std::thread::spawn(move || {
            let _guard = lock_clone.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv();
        });
        locked_rx.recv().unwrap();

        store.snapshot_background(&active_doc);
        wait_for_active_worker_with_empty_queue(&store).await;

        for doc in &queued_docs {
            store.snapshot_background(doc);
        }
        assert_eq!(
            store.background_queue.lock().jobs.len(),
            MAX_PENDING_BACKGROUND_SNAPSHOTS
        );

        // Submissions beyond queue capacity must degrade safely without
        // registering an unresolved barrier in `pending_snapshots`.
        store.snapshot_background(&overflow_doc);
        store.snapshot_background(&overflow_doc_2);
        assert_eq!(
            store.background_queue.lock().jobs.len(),
            MAX_PENDING_BACKGROUND_SNAPSHOTS
        );
        assert!(!store
            .pending_snapshots
            .lock()
            .contains_key(&path_key(&overflow_doc)));
        assert!(!store
            .pending_snapshots
            .lock()
            .contains_key(&path_key(&overflow_doc_2)));
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(100),
                store.drain_pending(&overflow_doc),
            )
            .await
            .is_ok(),
            "drain_pending on overflow-skipped path must not hang"
        );

        let _ = release_tx.send(());
        holder.join().unwrap();

        store.drain_pending(&active_doc).await;
        for doc in &queued_docs {
            store.drain_pending(doc).await;
        }
        wait_for_worker_idle(&store).await;

        assert_eq!(store.list(&active_doc).await.unwrap().len(), 1);
        assert_eq!(
            store
                .list(&queued_docs[MAX_PENDING_BACKGROUND_SNAPSHOTS - 1])
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            store.list(&overflow_doc).await.unwrap().is_empty(),
            "overflow-skipped path should not have a background snapshot"
        );

        // Saving the skipped document still captures its pre-write snapshot.
        let warning = store
            .write_with_snapshot(&overflow_doc, b"saved-after-skip")
            .await
            .unwrap();
        assert!(warning.is_none());
        let overflow_versions = store.list(&overflow_doc).await.unwrap();
        assert_eq!(overflow_versions.len(), 1);
        assert_eq!(
            std::fs::read(
                store
                    .directory_for(&overflow_doc)
                    .join(&overflow_versions[0].id)
            )
            .unwrap(),
            b"overflow-original"
        );
        assert!(store.pending_snapshots.lock().is_empty());
        assert!(store.background_queue.lock().jobs.is_empty());
        assert!(!store.background_queue.lock().worker_active);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn queued_background_snapshots_complete_before_history_operations() {
        let temp = tempfile::tempdir().unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        let blocker_doc = temp.path().join("blocker.txt");
        let doc_write = temp.path().join("write.txt");
        let doc_list = temp.path().join("list.txt");
        let doc_restore = temp.path().join("restore.txt");
        let doc_move_old = temp.path().join("move-old.txt");
        let doc_move_new = temp.path().join("move-new.txt");
        let doc_delete = temp.path().join("delete.txt");

        std::fs::write(&blocker_doc, b"blocker").unwrap();
        std::fs::write(&doc_write, b"write-before").unwrap();
        std::fs::write(&doc_list, b"list-before").unwrap();
        std::fs::write(&doc_restore, b"restore-v1").unwrap();
        std::fs::write(&doc_move_old, b"move-before").unwrap();
        std::fs::write(&doc_delete, b"delete-before").unwrap();

        assert!(store.snapshot(&doc_restore, true).await.unwrap());
        let restore_v1_id = store.list(&doc_restore).await.unwrap().remove(0).id;
        std::fs::write(&doc_restore, b"restore-v2").unwrap();

        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let lock_clone = Arc::clone(&store.lock);
        let holder = std::thread::spawn(move || {
            let _guard = lock_clone.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv();
        });
        locked_rx.recv().unwrap();

        store.snapshot_background(&blocker_doc);
        wait_for_active_worker_with_empty_queue(&store).await;

        store.snapshot_background(&doc_write);
        store.snapshot_background(&doc_list);
        store.snapshot_background(&doc_restore);
        store.snapshot_background(&doc_move_old);
        store.snapshot_background(&doc_delete);

        let s_write = store.clone();
        let p_write = doc_write.clone();
        let write_task =
            tokio::spawn(
                async move { s_write.write_with_snapshot(&p_write, b"write-after").await },
            );

        let s_list = store.clone();
        let p_list = doc_list.clone();
        let list_task = tokio::spawn(async move { s_list.list(&p_list).await });

        let s_restore = store.clone();
        let p_restore = doc_restore.clone();
        let v1_id = restore_v1_id.clone();
        let restore_task = tokio::spawn(async move { s_restore.restore(&p_restore, &v1_id).await });

        let s_move = store.clone();
        let p_move_old = doc_move_old.clone();
        let p_move_new = doc_move_new.clone();
        let move_task =
            tokio::spawn(async move { s_move.move_history(&p_move_old, &p_move_new).await });

        let s_delete = store.clone();
        let p_delete = doc_delete.clone();
        let delete_task = tokio::spawn(async move { s_delete.delete_history(&p_delete).await });

        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let _ = release_tx.send(());
        holder.join().unwrap();

        assert!(write_task.await.unwrap().unwrap().is_none());
        let list_versions = list_task.await.unwrap().unwrap();
        assert!(restore_task.await.unwrap().unwrap().restored);
        move_task.await.unwrap().unwrap();
        delete_task.await.unwrap().unwrap();
        wait_for_worker_idle(&store).await;

        assert_eq!(std::fs::read(&doc_write).unwrap(), b"write-after");
        let write_versions = store.list(&doc_write).await.unwrap();
        assert_eq!(write_versions.len(), 1);
        assert_eq!(
            std::fs::read(store.directory_for(&doc_write).join(&write_versions[0].id)).unwrap(),
            b"write-before"
        );

        assert_eq!(list_versions.len(), 1);
        assert_eq!(
            std::fs::read(store.directory_for(&doc_list).join(&list_versions[0].id)).unwrap(),
            b"list-before"
        );

        assert_eq!(std::fs::read(&doc_restore).unwrap(), b"restore-v1");
        assert_eq!(store.list(&doc_restore).await.unwrap().len(), 2);

        assert!(store.list(&doc_move_old).await.unwrap().is_empty());
        let moved_versions = store.list(&doc_move_new).await.unwrap();
        assert_eq!(moved_versions.len(), 1);
        assert_eq!(
            std::fs::read(
                store
                    .directory_for(&doc_move_new)
                    .join(&moved_versions[0].id)
            )
            .unwrap(),
            b"move-before"
        );

        assert!(
            store.list(&doc_delete).await.unwrap().is_empty(),
            "delete_history must drain queued snapshot before deleting history"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropping_history_store_leaves_no_dangling_background_worker() {
        let temp = tempfile::tempdir().unwrap();
        let store = HistoryStore::new(temp.path().join("history"));
        let weak_queue = Arc::downgrade(&store.background_queue);
        let weak_pending = Arc::downgrade(&store.pending_snapshots);
        let weak_lock = Arc::downgrade(&store.lock);

        for idx in 0..3 {
            let doc = temp.path().join(format!("drop-{idx}.txt"));
            std::fs::write(&doc, format!("content-{idx}")).unwrap();
            store.snapshot_background(&doc);
        }
        drop(store);

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while weak_queue.strong_count() > 0
            || weak_pending.strong_count() > 0
            || weak_lock.strong_count() > 0
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "background worker did not exit after HistoryStore was dropped"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn snapshot_background_without_tokio_runtime_does_not_panic_or_leak_barriers() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("no-runtime.txt");
        std::fs::write(&document, b"plain sync context").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        store.snapshot_background(&document);

        assert!(store.pending_snapshots.lock().is_empty());
        assert!(store.background_queue.lock().jobs.is_empty());
        assert!(!store.background_queue.lock().worker_active);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn write_with_snapshot_owned_records_snapshot_and_writes_file() {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("owned.txt");
        std::fs::write(&document, b"before owned save").unwrap();
        let store = HistoryStore::new(temp.path().join("history"));

        let warning = store
            .write_with_snapshot_owned(&document, b"after owned save".to_vec())
            .await
            .unwrap();

        assert!(warning.is_none());
        assert_eq!(std::fs::read(&document).unwrap(), b"after owned save");
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(
            std::fs::read(store.directory_for(&document).join(&versions[0].id)).unwrap(),
            b"before owned save"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_with_snapshot_failure_at_max_versions_preserves_oldest_snapshot_and_cleans_staged(
    ) {
        use std::os::unix::fs::PermissionsExt;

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
        std::fs::write(&document, "current-before-failed-save").unwrap();

        // Backdate the latest index entry so non-forced `write_with_snapshot`
        // actually stages a pre-write snapshot instead of skipping due to
        // `MIN_SNAPSHOT_INTERVAL_MS`.
        let history_dir = store.directory_for(&document);
        let mut entries = store.read_index(&history_dir).unwrap();
        entries[0].saved_at = entries[0]
            .saved_at
            .saturating_sub(MIN_SNAPSHOT_INTERVAL_MS + 1_000);
        store.write_index(&history_dir, &entries).unwrap();

        let versions_before = store.list(&document).await.unwrap();
        assert_eq!(versions_before.len(), MAX_VERSIONS);
        let oldest = versions_before.last().unwrap().clone();
        let oldest_path = history_dir.join(&oldest.id);
        assert!(oldest_path.exists());
        let history_file_count_before = std::fs::read_dir(&history_dir).unwrap().count();

        std::fs::set_permissions(&doc_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let mode_guard = RestoreDirMode {
            dir: doc_dir.clone(),
        };

        let result = store.write_with_snapshot(&document, b"new-unsaved").await;
        drop(mode_guard);

        assert!(
            result.is_err(),
            "write_with_snapshot must propagate write_atomic failure"
        );
        assert!(
            oldest_path.exists(),
            "failed write_with_snapshot must not prune the oldest snapshot"
        );
        let versions_after = store.list(&document).await.unwrap();
        assert_eq!(versions_after.len(), MAX_VERSIONS);
        assert!(
            versions_after.iter().any(|entry| entry.id == oldest.id),
            "failed write_with_snapshot must keep oldest version in index.json"
        );
        assert_eq!(
            std::fs::read_to_string(&document).unwrap(),
            "current-before-failed-save"
        );
        let history_file_count_after = std::fs::read_dir(&history_dir).unwrap().count();
        assert_eq!(
            history_file_count_after, history_file_count_before,
            "failed write_with_snapshot must discard staged snapshot file"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_with_forced_snapshot_failure_at_max_versions_preserves_oldest_snapshot() {
        use std::os::unix::fs::PermissionsExt;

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
        let document = doc_dir.join("forced-full-history.txt");
        let store = HistoryStore::new(temp.path().join("history"));

        for idx in 0..MAX_VERSIONS {
            std::fs::write(&document, format!("forced-version-{idx}")).unwrap();
            assert!(store.snapshot(&document, true).await.unwrap());
        }
        std::fs::write(&document, "current-before-failed-forced-save").unwrap();

        let versions_before = store.list(&document).await.unwrap();
        assert_eq!(versions_before.len(), MAX_VERSIONS);
        let oldest = versions_before.last().unwrap().clone();
        let history_dir = store.directory_for(&document);
        let oldest_path = history_dir.join(&oldest.id);
        assert!(oldest_path.exists());
        let history_file_count_before = std::fs::read_dir(&history_dir).unwrap().count();

        std::fs::set_permissions(&doc_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let mode_guard = RestoreDirMode {
            dir: doc_dir.clone(),
        };

        let result = store
            .write_with_forced_snapshot_owned(&document, b"forced-new-unsaved".to_vec())
            .await;
        drop(mode_guard);

        assert!(
            result.is_err(),
            "write_with_forced_snapshot_owned must propagate write_atomic failure"
        );
        assert!(
            oldest_path.exists(),
            "failed forced write must not prune the oldest snapshot"
        );
        let versions_after = store.list(&document).await.unwrap();
        assert_eq!(versions_after.len(), MAX_VERSIONS);
        assert!(
            versions_after.iter().any(|entry| entry.id == oldest.id),
            "failed forced write must keep oldest version in index.json"
        );
        assert_eq!(
            std::fs::read_to_string(&document).unwrap(),
            "current-before-failed-forced-save"
        );
        let history_file_count_after = std::fs::read_dir(&history_dir).unwrap().count();
        assert_eq!(
            history_file_count_after, history_file_count_before,
            "failed forced write must discard staged snapshot file"
        );
    }

    #[tokio::test]
    async fn commit_snapshot_sweeps_unindexed_orphan_snapshots_while_preserving_indexed_and_metadata(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let document = temp.path().join("orphan-cleanup.txt");
        let store = HistoryStore::new(temp.path().join("history"));

        std::fs::write(&document, b"version-1").unwrap();
        assert!(store.snapshot(&document, true).await.unwrap());
        let history_dir = store.directory_for(&document);
        let first_id = store.list(&document).await.unwrap().remove(0).id;

        // Simulate a crash-orphaned snapshot file and an index metadata backup.
        let orphan_path = history_dir.join("1600000000000.txt");
        std::fs::write(&orphan_path, b"stale-crash-orphan").unwrap();
        let backup_meta_path = history_dir.join("index.json.bak");
        std::fs::write(&backup_meta_path, b"{}").unwrap();

        std::fs::write(&document, b"version-2").unwrap();
        assert!(store.snapshot(&document, true).await.unwrap());

        assert!(
            !orphan_path.exists(),
            "unindexed orphan snapshot must be swept during commit_snapshot"
        );
        assert!(
            backup_meta_path.exists(),
            "index metadata files must not be removed by orphan sweep"
        );
        assert!(
            history_dir.join(&first_id).exists(),
            "previously indexed snapshot must be preserved"
        );
        let versions = store.list(&document).await.unwrap();
        assert_eq!(versions.len(), 2);
        assert!(
            history_dir.join(&versions[0].id).exists(),
            "newly committed snapshot must be preserved"
        );
    }
}
