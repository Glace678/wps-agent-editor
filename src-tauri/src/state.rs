use crate::{
    agents::{conversations::ConversationStore, runtime::AgentRuntime, store::AgentStore},
    error::{codes, AppError, AppResult},
    files::FileServices,
    providers::store::ProviderStore,
};
use parking_lot::RwLock;
use serde::{de::DeserializeOwned, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

pub const DOCUMENT_EXTERNAL_CHANGE_EVENT: &str = "document:external-change";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentExternalChangePayload {
    pub path: String,
    pub source_window: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

pub(crate) const DATA_SCHEMA_VERSION: u32 = 1;
const MAX_VERSIONED_JSON_BYTES: usize = 32 * 1024 * 1024;

pub(crate) type RecoveryNoticeNotifier = Arc<dyn Fn() + Send + Sync>;

struct RecoveryNoticeQueue {
    notices: parking_lot::Mutex<Vec<RecoveryNotice>>,
    on_push: Option<RecoveryNoticeNotifier>,
}

#[derive(Clone)]
pub struct RecoveryNotices(Arc<RecoveryNoticeQueue>);

impl RecoveryNotices {
    pub(crate) fn lock(&self) -> parking_lot::MutexGuard<'_, Vec<RecoveryNotice>> {
        self.0.notices.lock()
    }

    fn notify(&self) {
        if let Some(on_push) = &self.0.on_push {
            on_push();
        }
    }
}

fn read_bounded_regular_file(path: &Path, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let meta = std::fs::symlink_metadata(path)?;
    let file_type = meta.file_type();
    if file_type.is_symlink() || !file_type.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!(
                "Refusing to read non-regular or symbolic link state file {}",
                path.display()
            ),
        ));
    }
    if meta.len() > max_bytes as u64 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!(
                "State file {} exceeds maximum allowed size of {max_bytes} bytes",
                path.display()
            ),
        ));
    }

    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }

    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("Refusing to read non-regular state file {}", path.display()),
        ));
    }

    let mut bytes = Vec::new();
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!(
                "State file {} exceeds maximum allowed size of {max_bytes} bytes",
                path.display()
            ),
        ));
    }
    Ok(bytes)
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RecoveryNotice {
    pub resource: String,
    pub action: String,
    pub path: String,
    pub message: String,
}

pub struct AppState {
    pub files: FileServices,
    pub agents: AgentStore,
    pub conversations: ConversationStore,
    pub agent_runtime: AgentRuntime,
    pub document_index: crate::documents::index::DocumentIndexService,
    pub providers: ProviderStore,
    pub language: RwLock<String>,
    pub theme: RwLock<String>,
    recovery_notices: RecoveryNotices,
    startup_files: parking_lot::Mutex<StartupFileQueue>,
    pub current_files:
        parking_lot::Mutex<HashMap<String, HashMap<String, crate::files::models::GrantedPath>>>,
    current_files_seq: parking_lot::Mutex<HashMap<String, u64>>,
    active_files: parking_lot::Mutex<HashMap<String, String>>,
    pub(crate) window_guard: parking_lot::Mutex<crate::window_guard::WindowGuard>,
    window_lifecycle: parking_lot::Mutex<WindowLifecycleFence>,
}

impl AppState {
    pub fn initialize(app: &AppHandle) -> AppResult<Self> {
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|error| {
                AppError::internal(format!("Cannot resolve app data directory: {error}"))
            })?
            .join("v2");
        std::fs::create_dir_all(&app_data_dir)?;
        let home_dir = dirs::home_dir().ok_or_else(|| {
            AppError::not_found("Cannot resolve the current user's home directory")
        })?;
        let app_handle = app.clone();
        let notifier: RecoveryNoticeNotifier = Arc::new(move || {
            crate::commands::app::emit_recovery_notices(&app_handle);
        });
        Self::new_with_dirs(app_data_dir, home_dir, Some(notifier))
    }

    fn new_with_dirs(
        app_data_dir: PathBuf,
        home_dir: PathBuf,
        on_recovery_notice: Option<RecoveryNoticeNotifier>,
    ) -> AppResult<Self> {
        let recovery_notices = match on_recovery_notice {
            Some(notifier) => new_recovery_notices_with_notifier(notifier),
            None => new_recovery_notices(),
        };

        Ok(Self {
            files: FileServices::new_with_recovery(
                app_data_dir.clone(),
                home_dir.clone(),
                recovery_notices.clone(),
            )?,
            agents: AgentStore::new_with_recovery(
                app_data_dir.join("agents.json"),
                recovery_notices.clone(),
            )?,
            conversations: ConversationStore::new_with_recovery(
                app_data_dir.join("conversations"),
                &home_dir,
                recovery_notices.clone(),
            )?,
            agent_runtime: AgentRuntime::default(),
            document_index: crate::documents::index::DocumentIndexService::for_current_tier(
                app_data_dir.join(crate::documents::index::store::DISK_CACHE_SUBDIR),
            ),
            providers: ProviderStore::new_with_recovery(app_data_dir, recovery_notices.clone())?,
            language: RwLock::new("zh-CN".to_owned()),
            theme: RwLock::new("system".to_owned()),
            recovery_notices,
            startup_files: parking_lot::Mutex::new(StartupFileQueue::default()),
            current_files: parking_lot::Mutex::new(HashMap::new()),
            current_files_seq: parking_lot::Mutex::new(HashMap::new()),
            active_files: parking_lot::Mutex::new(HashMap::new()),
            window_guard: parking_lot::Mutex::new(crate::window_guard::WindowGuard::default()),
            window_lifecycle: parking_lot::Mutex::new(WindowLifecycleFence::default()),
        })
    }

    #[cfg(test)]
    pub(crate) fn for_test(app_data_dir: PathBuf, home_dir: PathBuf) -> AppResult<Self> {
        std::fs::create_dir_all(&app_data_dir)?;
        Self::new_with_dirs(app_data_dir, home_dir, None)
    }

    /// Returns `true` when `seq` is strictly older than the highest sequence
    /// number already committed for `window_label`. Unsequenced (`None`) calls
    /// are never considered stale.
    pub fn is_window_files_seq_stale(&self, window_label: &str, seq: Option<u64>) -> bool {
        let Some(incoming) = seq else {
            return false;
        };
        let seq_map = self.current_files_seq.lock();
        matches!(seq_map.get(window_label), Some(&committed) if incoming < committed)
    }

    /// Atomically replaces the set of open files tracked for `window_label`.
    /// Passing an empty list removes the window entry so closing the last tab
    /// immediately unblocks other windows.
    pub fn set_window_open_files(
        &self,
        window_label: &str,
        files: Vec<crate::files::models::GrantedPath>,
    ) {
        let _ = self.set_window_open_files_with_seq(window_label, files, None);
    }

    /// Monotonic-sequence variant of [`Self::set_window_open_files`].
    /// Computes canonical keys outside the `current_files` lock so zero disk
    /// I/O occurs while the mutex is held. Evicts `PrepareCache` entries for
    /// tabs removed from `window_label` that are no longer open in any window,
    /// without revoking file access grants. Returns `false` if `seq` is stale
    /// and the write was silently ignored.
    pub fn set_window_open_files_with_seq(
        &self,
        window_label: &str,
        files: Vec<crate::files::models::GrantedPath>,
        seq: Option<u64>,
    ) -> bool {
        let prepared = if files.is_empty() {
            None
        } else {
            let mut map = HashMap::with_capacity(files.len());
            let mut sole_key = None;
            for granted in files {
                let key = simplified_canonical_key(Path::new(&granted.path));
                sole_key = Some(key.clone());
                map.insert(key, granted);
            }
            Some((map, sole_key))
        };

        let (evict_paths, open_keys, removed_keys) = {
            let mut current = self.current_files.lock();
            if !accept_and_commit_seq(&self.current_files_seq, window_label, seq) {
                return false;
            }
            let mut active = self.active_files.lock();
            let mut open_keys = Vec::new();
            let previous = match prepared {
                Some((map, sole_key)) => {
                    open_keys.extend(map.keys().cloned());
                    if map.len() == 1 {
                        if let Some(key) = sole_key {
                            active.insert(window_label.to_owned(), key);
                        }
                    } else if active
                        .get(window_label)
                        .is_some_and(|key| !map.contains_key(key))
                    {
                        active.remove(window_label);
                    }
                    current.insert(window_label.to_owned(), map)
                }
                None => {
                    active.remove(window_label);
                    current.remove(window_label)
                }
            };
            drop(active);

            let mut evict_paths = Vec::new();
            let mut removed_keys = Vec::new();
            if let Some(old_files) = previous {
                let current_window_tabs = current.get(window_label);
                for (key, granted) in old_files {
                    let still_in_window =
                        current_window_tabs.is_some_and(|tabs| tabs.contains_key(&key));
                    if !still_in_window {
                        removed_keys.push(key.clone());
                    }
                    let still_open = current.values().any(|tabs| tabs.contains_key(&key));
                    if !still_open {
                        evict_paths.push(PathBuf::from(granted.path));
                    }
                }
            }
            (evict_paths, open_keys, removed_keys)
        };

        for path in evict_paths {
            crate::documents::converter::evict_prepare_cache_path(&path);
        }
        if !open_keys.is_empty() {
            self.document_index
                .record_window_paths(window_label, &open_keys);
        }
        if !removed_keys.is_empty() {
            self.document_index
                .release_window_paths(window_label, &removed_keys);
        }
        true
    }

    /// Compatibility helper for `documents_set_current_file`: merges `Some(file)`
    /// into the window's open-file set without dropping background tabs, or
    /// clears the window's entry on `None`.
    pub fn set_window_current_file(
        &self,
        window_label: &str,
        file: Option<crate::files::models::GrantedPath>,
    ) {
        let _ = self.set_window_current_file_with_seq(window_label, file, None);
    }

    /// Monotonic-sequence variant of [`Self::set_window_current_file`].
    /// Computes the canonical key outside the `current_files` lock so zero
    /// disk I/O occurs while the mutex is held. Evicts `PrepareCache` and
    /// releases `DocumentIndex` window references when clearing the window's
    /// tracked files (`None`). Returns `false` if `seq` is stale and the write
    /// was silently ignored.
    pub fn set_window_current_file_with_seq(
        &self,
        window_label: &str,
        file: Option<crate::files::models::GrantedPath>,
        seq: Option<u64>,
    ) -> bool {
        let entry = file.map(|granted| {
            let key = simplified_canonical_key(Path::new(&granted.path));
            (key, granted)
        });

        let (added_key, evict_paths, removed_keys) = {
            let mut current = self.current_files.lock();
            if !accept_and_commit_seq(&self.current_files_seq, window_label, seq) {
                return false;
            }
            let mut active = self.active_files.lock();
            if let Some((key, granted)) = entry {
                active.insert(window_label.to_owned(), key.clone());
                current
                    .entry(window_label.to_owned())
                    .or_default()
                    .insert(key.clone(), granted);
                (Some(key), Vec::new(), Vec::new())
            } else {
                active.remove(window_label);
                let previous = current.remove(window_label);
                drop(active);

                let mut evict_paths = Vec::new();
                let mut removed_keys = Vec::new();
                if let Some(old_files) = previous {
                    for (key, granted) in old_files {
                        removed_keys.push(key.clone());
                        let still_open = current.values().any(|tabs| tabs.contains_key(&key));
                        if !still_open {
                            evict_paths.push(PathBuf::from(granted.path));
                        }
                    }
                }
                (None, evict_paths, removed_keys)
            }
        };

        if let Some(key) = added_key {
            self.document_index
                .record_window_paths(window_label, &[key]);
        }
        for path in evict_paths {
            crate::documents::converter::evict_prepare_cache_path(&path);
        }
        if !removed_keys.is_empty() {
            self.document_index
                .release_window_paths(window_label, &removed_keys);
        }
        true
    }

    /// Atomically migrates `old_path` to `new_granted` (or removes `old_path`
    /// if post-commit granting failed) in `window_label`'s tracked open-file
    /// and active-file state after `files_rename` succeeds, preserving any
    /// other open tabs in that window. Computes path keys outside the lock so
    /// zero disk I/O occurs while `current_files` is locked.
    pub fn migrate_window_renamed_file(
        &self,
        window_label: &str,
        old_path: &Path,
        new_granted: Option<&crate::files::models::GrantedPath>,
    ) -> bool {
        let old_key = simplified_canonical_key(old_path);
        let old_raw = crate::files::path_key(dunce::simplified(old_path));
        let new_entry = new_granted.map(|granted| {
            let new_key = simplified_canonical_key(Path::new(&granted.path));
            (new_key, granted.clone())
        });

        let (removed_keys, added_key) = {
            let mut current = self.current_files.lock();
            let Some(open_files) = current.get_mut(window_label) else {
                return false;
            };
            let matched_keys: Vec<String> = open_files
                .iter()
                .filter_map(|(entry_key, granted)| {
                    let entry_raw =
                        crate::files::path_key(dunce::simplified(Path::new(&granted.path)));
                    if entry_key == &old_key
                        || entry_key == &old_raw
                        || entry_raw == old_key
                        || entry_raw == old_raw
                    {
                        Some(entry_key.clone())
                    } else {
                        None
                    }
                })
                .collect();
            if matched_keys.is_empty() {
                return false;
            }
            for key in &matched_keys {
                open_files.remove(key);
            }
            let mut active = self.active_files.lock();
            let active_matched = active.get(window_label).is_some_and(|active_key| {
                active_key == &old_key
                    || active_key == &old_raw
                    || matched_keys.iter().any(|key| key == active_key)
            });
            let added_key = if let Some((new_key, granted)) = new_entry {
                open_files.insert(new_key.clone(), granted);
                if active_matched {
                    active.insert(window_label.to_owned(), new_key.clone());
                }
                Some(new_key)
            } else {
                if active_matched {
                    active.remove(window_label);
                }
                if open_files.is_empty() {
                    current.remove(window_label);
                }
                None
            };
            let removed_keys: Vec<String> = matched_keys
                .into_iter()
                .filter(|key| added_key.as_deref() != Some(key.as_str()))
                .collect();
            (removed_keys, added_key)
        };

        if let Some(key) = added_key {
            self.document_index
                .record_window_paths(window_label, &[key]);
        }
        if !removed_keys.is_empty() {
            self.document_index
                .release_window_paths(window_label, &removed_keys);
        }
        true
    }

    /// Returns the normalized canonical path key of `window_label`'s active
    /// document, if one is registered. Drops all internal synchronous locks
    /// before returning so callers can safely `.await` afterwards.
    pub fn active_document_path_key(&self, window_label: &str) -> Option<String> {
        if let Some(key) = self.active_files.lock().get(window_label).cloned() {
            if !key.is_empty() {
                return Some(key);
            }
        }
        let current = self.current_files.lock();
        current.get(window_label).and_then(|open_files| {
            if open_files.len() == 1 {
                open_files
                    .keys()
                    .next()
                    .filter(|key| !key.is_empty())
                    .cloned()
            } else {
                None
            }
        })
    }

    /// Returns the `(path, grant_id)` registered for `window_label`'s active
    /// document, dropping all internal locks synchronously before returning so
    /// callers never hold `AppState` locks across `.await`.
    pub fn active_document_grant(
        &self,
        window_label: &str,
    ) -> Option<crate::files::models::GrantedPath> {
        let active_key = self.active_files.lock().get(window_label).cloned();
        let current = self.current_files.lock();
        let open_files = current.get(window_label)?;
        if let Some(key) = active_key.filter(|key| !key.is_empty()) {
            if let Some(granted) = open_files.get(&key) {
                return Some(granted.clone());
            }
        }
        if open_files.len() == 1 {
            return open_files.values().next().cloned();
        }
        None
    }

    /// Returns sorted labels of all other windows that currently have
    /// `path_key` open in any tab, without performing disk I/O under lock.
    pub fn peer_windows_with_path_key(&self, owner: &str, path_key: &str) -> Vec<String> {
        if path_key.is_empty() {
            return Vec::new();
        }
        let current = self.current_files.lock();
        let mut peers = current
            .iter()
            .filter_map(|(other_owner, open_files)| {
                if other_owner == owner {
                    return None;
                }
                let matches = open_files.contains_key(path_key)
                    || open_files.iter().any(|(open_key, granted)| {
                        if open_key == path_key {
                            return true;
                        }
                        let open_raw =
                            crate::files::path_key(dunce::simplified(Path::new(&granted.path)));
                        open_raw == path_key
                    });
                matches.then(|| other_owner.clone())
            })
            .collect::<Vec<_>>();
        drop(current);
        peers.sort();
        peers
    }

    /// Computes the normalized canonical path key for `path` outside the lock
    /// and returns it alongside sorted labels of all other windows that
    /// currently have `path` open in any tab.
    pub fn peer_windows_with_path(&self, owner: &str, path: &Path) -> (String, Vec<String>) {
        let target_key = simplified_canonical_key(path);
        let raw_key = crate::files::path_key(dunce::simplified(path));
        let current = self.current_files.lock();
        let mut peers = current
            .iter()
            .filter_map(|(other_owner, open_files)| {
                if other_owner == owner {
                    return None;
                }
                let matches = open_files.contains_key(&target_key)
                    || open_files.contains_key(&raw_key)
                    || open_files.iter().any(|(open_key, granted)| {
                        if open_key == &target_key || open_key == &raw_key {
                            return true;
                        }
                        let open_raw =
                            crate::files::path_key(dunce::simplified(Path::new(&granted.path)));
                        open_raw == target_key || open_raw == raw_key
                    });
                matches.then(|| other_owner.clone())
            })
            .collect::<Vec<_>>();
        drop(current);
        peers.sort();
        (target_key, peers)
    }

    /// Notifies every peer window that has `path_key` open via targeted
    /// `emit_to` so peer windows can prompt for external change reload/diff
    /// instead of silently overwriting.
    pub fn notify_peer_windows_by_path_key(
        &self,
        window: &WebviewWindow,
        path_key: &str,
        source: &str,
        action: Option<&str>,
    ) -> usize {
        let peers = self.peer_windows_with_path_key(window.label(), path_key);
        emit_external_change_to_peers(
            &peers,
            DocumentExternalChangePayload {
                path: path_key.to_owned(),
                source_window: window.label().to_owned(),
                source: source.to_owned(),
                action: action.map(str::to_owned),
            },
            |peer, payload| {
                window
                    .app_handle()
                    .emit_to(peer, DOCUMENT_EXTERNAL_CHANGE_EVENT, payload)
                    .map_err(|error| error.to_string())
            },
        )
    }

    /// Notifies every peer window that has `path` open via targeted `emit_to`.
    pub fn notify_peer_windows_by_path(
        &self,
        window: &WebviewWindow,
        path: &Path,
        source: &str,
        action: Option<&str>,
    ) -> usize {
        let (path_key, peers) = self.peer_windows_with_path(window.label(), path);
        emit_external_change_to_peers(
            &peers,
            DocumentExternalChangePayload {
                path: path_key,
                source_window: window.label().to_owned(),
                source: source.to_owned(),
                action: action.map(str::to_owned),
            },
            |peer, payload| {
                window
                    .app_handle()
                    .emit_to(peer, DOCUMENT_EXTERNAL_CHANGE_EVENT, payload)
                    .map_err(|error| error.to_string())
            },
        )
    }

    /// Returns `true` when another window currently has `path` open in any tab
    /// (tracked via `documents_set_open_files` / `documents_set_current_file`,
    /// so closing the tab or destroying the window immediately unblocks
    /// mutations instead of leaving stale grant locks behind).
    pub fn is_file_open_in_other_window(&self, owner: &str, path: &Path) -> bool {
        let target_key = simplified_canonical_key(path);
        let raw_key = crate::files::path_key(dunce::simplified(path));
        let current = self.current_files.lock();
        current.iter().any(|(other_owner, open_files)| {
            if other_owner == owner {
                return false;
            }
            open_files.iter().any(|(open_key, granted)| {
                if open_key == &target_key || open_key == &raw_key {
                    return true;
                }
                let open_raw = crate::files::path_key(dunce::simplified(Path::new(&granted.path)));
                open_raw == target_key || open_raw == raw_key
            })
        })
    }

    pub fn enqueue_startup_file(
        &self,
        window_label: impl Into<String>,
        grant: crate::files::models::GrantedPath,
    ) {
        self.startup_files.lock().push(window_label.into(), grant);
    }

    pub fn take_startup_files(&self, window_label: &str) -> Vec<crate::files::models::GrantedPath> {
        self.startup_files.lock().take(window_label)
    }

    pub fn take_recovery_notices(&self) -> Vec<RecoveryNotice> {
        std::mem::take(&mut *self.recovery_notices.lock())
    }

    /// Captures the current monotonic lifecycle epoch for `window_label`.
    /// Returns an explicit error if the window has already been revoked.
    pub fn current_window_epoch(&self, window_label: &str) -> AppResult<u64> {
        let fence = self.window_lifecycle.lock();
        if fence.revoked.contains(window_label) {
            return Err(AppError::new(
                codes::CANCELLED,
                "window reloaded or closed during startup",
            ));
        }
        Ok(fence.epochs.get(window_label).copied().unwrap_or(0))
    }

    /// Returns `true` only when `window_label` has not been revoked and its
    /// current lifecycle epoch still matches `captured_epoch`.
    pub fn is_window_epoch_current(&self, window_label: &str, captured_epoch: u64) -> bool {
        let fence = self.window_lifecycle.lock();
        if fence.revoked.contains(window_label) {
            return false;
        }
        fence.epochs.get(window_label).copied().unwrap_or(0) == captured_epoch
    }

    /// Tears down runtime processes (PTY, debugger, and code runner),
    /// in-flight agent runs, and active directory searches bound to a window's
    /// current WebView document (used on reload and page-load start), while
    /// preserving file access grants, startup/current file state, and document
    /// locks needed after the page finishes reloading.
    pub fn cleanup_window_runtime(&self, window_label: &str) {
        {
            let mut fence = self.window_lifecycle.lock();
            let epoch = fence.epochs.entry(window_label.to_owned()).or_insert(0);
            *epoch = epoch.saturating_add(1);
        }
        crate::process::terminal::kill_window(window_label);
        crate::process::debugger::stop_window(window_label);
        crate::process::runner::cancel_window(window_label);
        self.agent_runtime.cancel_window_runs(window_label);
        self.files.cancel_window_search(window_label);
    }

    pub fn revoke_window(&self, window_label: &str) {
        {
            let mut fence = self.window_lifecycle.lock();
            let epoch = fence.epochs.entry(window_label.to_owned()).or_insert(0);
            *epoch = epoch.saturating_add(1);
            fence.revoked.insert(window_label.to_owned());
        }
        crate::process::terminal::kill_window(window_label);
        crate::process::debugger::stop_window(window_label);
        crate::process::runner::cancel_window(window_label);
        self.agent_runtime.cancel_window(window_label);
        self.files.cancel_window_search(window_label);
        let (unshared_paths, has_remaining_grants) = self
            .files
            .access
            .revoke_owner_and_collect_unshared(window_label);
        let has_remaining_startup_files = {
            let mut startup = self.startup_files.lock();
            startup.discard(window_label);
            !startup.is_empty()
        };
        let (removed_current_files, remaining_current_file_keys, has_remaining_current_files) = {
            let mut current = self.current_files.lock();
            self.current_files_seq.lock().remove(window_label);
            self.active_files.lock().remove(window_label);
            let removed = current.remove(window_label);
            let remaining_keys: HashSet<String> = current
                .values()
                .flat_map(|files| files.keys().cloned())
                .collect();
            let has_remaining = current.values().any(|files| !files.is_empty());
            (removed, remaining_keys, has_remaining)
        };
        self.window_guard.lock().take_close_allowed(window_label);
        self.document_index.revoke_window(window_label);

        let has_remaining_windows =
            has_remaining_grants || has_remaining_startup_files || has_remaining_current_files;
        if !has_remaining_windows {
            crate::documents::converter::clear_prepare_cache();
            crate::documents::fonts::clear_font_bytes_cache();
            self.agent_runtime.clear_attachment_cache();
            self.document_index.clear_memory();
            return;
        }

        for path in unshared_paths {
            let key = simplified_canonical_key(&path);
            if !remaining_current_file_keys.contains(&key) {
                crate::documents::converter::evict_prepare_cache_path(&path);
                self.document_index.evict_memory_for_path(&path);
            }
        }
        if let Some(removed_files) = removed_current_files {
            for current in removed_files.into_values() {
                let current_path = PathBuf::from(&current.path);
                let current_key = simplified_canonical_key(&current_path);
                if !remaining_current_file_keys.contains(&current_key)
                    && !self.files.access.has_any_grant_for_path(&current_path)
                {
                    crate::documents::converter::evict_prepare_cache_path(&current_path);
                    self.document_index.evict_memory_for_path(&current_path);
                }
            }
        }
    }

    /// Reclaims Rust `PrepareCache`, `FontBytesCache`, and `attachment_cache`
    /// when `window_label` goes idle or hidden. Clears global caches when no
    /// other visible window actively holds grants, startup files, or open
    /// documents; otherwise preserves shared caches and evicts only
    /// `PrepareCache` paths exclusive to `window_label`. Never revokes file
    /// access grants.
    pub fn evict_idle_caches(&self, window_label: &str) {
        let occluded = self.window_guard.lock().occluded_windows_snapshot();
        let is_active_other =
            |other_label: &str| other_label != window_label && !occluded.contains(other_label);

        let (unshared_paths, has_active_other_grants) = self
            .files
            .access
            .snapshot_owner_idle_eviction(window_label, |other| !occluded.contains(other));
        let has_active_other_startup = {
            let startup = self.startup_files.lock();
            startup.has_other_window(is_active_other)
        };
        let (caller_current_paths, active_other_current_keys, has_active_other_current) = {
            let current = self.current_files.lock();
            let caller_paths: Vec<PathBuf> = current
                .get(window_label)
                .map(|tabs| {
                    tabs.values()
                        .map(|granted| PathBuf::from(&granted.path))
                        .collect()
                })
                .unwrap_or_default();
            let mut active_keys = HashSet::new();
            let mut has_active = false;
            for (other_label, tabs) in current.iter() {
                if is_active_other(other_label) && !tabs.is_empty() {
                    has_active = true;
                    for key in tabs.keys() {
                        active_keys.insert(key.clone());
                    }
                }
            }
            (caller_paths, active_keys, has_active)
        };

        let has_active_other_windows =
            has_active_other_grants || has_active_other_startup || has_active_other_current;
        if !has_active_other_windows {
            crate::documents::converter::clear_prepare_cache();
            crate::documents::fonts::clear_font_bytes_cache();
            self.agent_runtime.clear_attachment_cache();
            self.document_index.clear_memory();
            return;
        }

        for path in unshared_paths {
            let key = simplified_canonical_key(&path);
            if !active_other_current_keys.contains(&key) {
                crate::documents::converter::evict_prepare_cache_path(&path);
                self.document_index.evict_memory_for_path(&path);
            }
        }
        for current_path in caller_current_paths {
            let current_key = simplified_canonical_key(&current_path);
            if !active_other_current_keys.contains(&current_key)
                && !self.files.access.has_active_other_owner_grant_for_path(
                    window_label,
                    &current_path,
                    |other| !occluded.contains(other),
                )
            {
                crate::documents::converter::evict_prepare_cache_path(&current_path);
                self.document_index.evict_memory_for_path(&current_path);
            }
        }
    }
}

pub(crate) fn emit_external_change_to_peers<F>(
    peers: &[String],
    payload: DocumentExternalChangePayload,
    mut emit: F,
) -> usize
where
    F: FnMut(&str, &DocumentExternalChangePayload) -> Result<(), String>,
{
    let mut notified = 0usize;
    for peer in peers {
        match emit(peer, &payload) {
            Ok(()) => notified += 1,
            Err(error) => {
                log::debug!(
                    "ignoring {DOCUMENT_EXTERNAL_CHANGE_EVENT} emit failure for peer {peer}: {error}"
                );
            }
        }
    }
    notified
}

fn accept_and_commit_seq(
    seq_mutex: &parking_lot::Mutex<HashMap<String, u64>>,
    window_label: &str,
    seq: Option<u64>,
) -> bool {
    let Some(incoming) = seq else {
        return true;
    };
    let mut seq_map = seq_mutex.lock();
    if let Some(&committed) = seq_map.get(window_label) {
        if incoming < committed {
            return false;
        }
    }
    seq_map.insert(window_label.to_owned(), incoming);
    true
}

fn simplified_canonical_key(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    crate::files::path_key(dunce::simplified(&canonical))
}

#[derive(Default)]
struct WindowLifecycleFence {
    epochs: HashMap<String, u64>,
    revoked: HashSet<String>,
}

#[derive(Default)]
struct StartupFileQueue {
    by_window: HashMap<String, VecDeque<crate::files::models::GrantedPath>>,
}

impl StartupFileQueue {
    fn push(&mut self, window_label: String, grant: crate::files::models::GrantedPath) {
        self.by_window
            .entry(window_label)
            .or_default()
            .push_back(grant);
    }

    fn take(&mut self, window_label: &str) -> Vec<crate::files::models::GrantedPath> {
        self.by_window
            .remove(window_label)
            .map(|queue| queue.into_iter().collect())
            .unwrap_or_default()
    }

    fn discard(&mut self, window_label: &str) {
        self.by_window.remove(window_label);
    }

    fn is_empty(&self) -> bool {
        self.by_window.is_empty()
    }

    fn has_other_window(&self, predicate: impl Fn(&str) -> bool) -> bool {
        self.by_window
            .iter()
            .any(|(label, queue)| !queue.is_empty() && predicate(label))
    }
}

pub(crate) fn new_recovery_notices() -> RecoveryNotices {
    RecoveryNotices(Arc::new(RecoveryNoticeQueue {
        notices: parking_lot::Mutex::new(Vec::new()),
        on_push: None,
    }))
}

pub(crate) fn new_recovery_notices_with_notifier(
    notifier: RecoveryNoticeNotifier,
) -> RecoveryNotices {
    RecoveryNotices(Arc::new(RecoveryNoticeQueue {
        notices: parking_lot::Mutex::new(Vec::new()),
        on_push: Some(notifier),
    }))
}

pub(crate) fn read_versioned_json<T>(
    path: &Path,
    resource: &str,
    notices: &RecoveryNotices,
) -> AppResult<T>
where
    T: DeserializeOwned + Default,
{
    read_versioned_json_with_limit(path, resource, notices, MAX_VERSIONED_JSON_BYTES)
}

fn read_versioned_json_with_limit<T>(
    path: &Path,
    resource: &str,
    notices: &RecoveryNotices,
    max_bytes: usize,
) -> AppResult<T>
where
    T: DeserializeOwned + Default,
{
    match read_bounded_regular_file(path, max_bytes) {
        Ok(bytes) => match decode_versioned_json(&bytes, resource) {
            Ok(value) => Ok(value),
            Err(error) if error.code == codes::UNSUPPORTED_DATA_VERSION => Err(error),
            Err(primary_error) => {
                recover_versioned_json_with_limit(path, resource, notices, primary_error, max_bytes)
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // A prior recovery may have quarantined the primary before an interrupted write.
            let backup = backup_path(path);
            match read_bounded_regular_file(&backup, max_bytes) {
                Ok(bytes) => match decode_versioned_json(&bytes, resource) {
                    Ok(value) => {
                        crate::files::atomic::write_atomic(path, &bytes)?;
                        push_recovery_notice(
                            notices,
                            resource,
                            "restored-backup",
                            &backup,
                            format!("Restored missing {resource} from a validated backup"),
                        );
                        Ok(value)
                    }
                    Err(error) if error.code == codes::UNSUPPORTED_DATA_VERSION => Err(error),
                    Err(error) => {
                        let quarantined = quarantine(&backup)?;
                        push_recovery_notice(
                            notices,
                            resource,
                            "quarantined",
                            &quarantined,
                            format!("Isolated damaged backup: {error}"),
                        );
                        Ok(T::default())
                    }
                },
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
                Err(error) => Err(error.into()),
            }
        }
        Err(error) => Err(error.into()),
    }
}

#[derive(serde::Deserialize)]
struct VersionHeader {
    #[serde(default)]
    version: Option<u64>,
}

pub(crate) fn decode_versioned_json<T: DeserializeOwned>(
    bytes: &[u8],
    resource: &str,
) -> AppResult<T> {
    // Validate the envelope version in a lightweight pass without materializing
    // a full `serde_json::Value` DOM tree for potentially large payloads.
    let header: VersionHeader = serde_json::from_slice(bytes)?;
    let version = header
        .version
        .and_then(|version| u32::try_from(version).ok())
        .ok_or_else(|| {
            AppError::new(
                codes::INVALID_DATA,
                format!("{resource} has no valid version"),
            )
        })?;
    ensure_data_version(resource, version)?;
    serde_json::from_slice(bytes).map_err(Into::into)
}

fn recover_versioned_json_with_limit<T: DeserializeOwned + Default>(
    path: &Path,
    resource: &str,
    notices: &RecoveryNotices,
    primary_error: AppError,
    max_bytes: usize,
) -> AppResult<T> {
    let backup = backup_path(path);
    match read_bounded_regular_file(&backup, max_bytes) {
        Ok(bytes) => match decode_versioned_json::<T>(&bytes, resource) {
            Ok(value) => {
                let quarantined = quarantine(path)?;
                crate::files::atomic::write_atomic(path, &bytes)?;
                push_recovery_notice(
                    notices,
                    resource,
                    "restored-backup",
                    &quarantined,
                    format!("Restored {resource} from a validated backup"),
                );
                return Ok(value);
            }
            Err(error) if error.code == codes::UNSUPPORTED_DATA_VERSION => return Err(error),
            Err(error) => {
                let quarantined = quarantine(&backup)?;
                push_recovery_notice(
                    notices,
                    resource,
                    "quarantined",
                    &quarantined,
                    format!("Isolated damaged backup: {error}"),
                );
            }
        },
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        Err(_) => log::debug!("No backup exists for {resource}"),
    }

    let quarantined = quarantine(path)?;
    push_recovery_notice(
        notices,
        resource,
        "quarantined",
        &quarantined,
        format!("Isolated damaged {resource}: {primary_error}"),
    );
    Ok(T::default())
}

/// Hard ceiling on recovery notices held for the lifetime of the process.
/// Damaged-file batches (a directory full of forged .json files) would
/// otherwise grow the list without bound (wps_02 D-9).
const MAX_RECOVERY_NOTICES: usize = 256;

pub(crate) fn push_recovery_notice(
    notices: &RecoveryNotices,
    resource: &str,
    action: &str,
    path: &Path,
    message: impl Into<String>,
) {
    {
        let mut guard = notices.lock();
        let path_text = path.to_string_lossy();
        // The same damaged file can be reported repeatedly during index rebuilds;
        // an identical (resource, action, path) notice carries no new information.
        if guard.iter().any(|notice| {
            notice.resource == resource && notice.action == action && notice.path == path_text
        }) {
            return;
        }
        // Ring eviction: drop the oldest entry once the cap is reached.
        if guard.len() >= MAX_RECOVERY_NOTICES {
            guard.remove(0);
        }
        guard.push(RecoveryNotice {
            resource: resource.to_owned(),
            action: action.to_owned(),
            path: path_text.into_owned(),
            message: message.into(),
        });
    }
    notices.notify();
}

fn backup_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "state.json".to_owned());
    path.with_file_name(format!("{name}.bak"))
}

const MAX_QUARANTINE_ATTEMPTS: u32 = 1024;

fn quarantine_destination_occupied(path: &Path) -> AppResult<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn quarantine(path: &Path) -> AppResult<PathBuf> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    quarantine_with_token(path, timestamp, || {
        uuid::Uuid::new_v4().simple().to_string()
    })
}

fn quarantine_with_token(
    path: &Path,
    timestamp: u128,
    mut next_token: impl FnMut() -> String,
) -> AppResult<PathBuf> {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "state.json".to_owned());
    let mut destination =
        path.with_file_name(format!("{name}.corrupt.{timestamp}.{}", next_token()));
    let mut attempts = 0_u32;
    while quarantine_destination_occupied(&destination)? {
        attempts += 1;
        if attempts >= MAX_QUARANTINE_ATTEMPTS {
            return Err(AppError::internal(format!(
                "Could not allocate an unused quarantine path for {name}"
            )));
        }
        destination = path.with_file_name(format!(
            "{name}.corrupt.{timestamp}.{}.{attempts}",
            next_token()
        ));
    }
    std::fs::rename(path, &destination)?;
    Ok(destination)
}

/// Non-destructively copies `path` to a unique timestamped snapshot using
/// `O_CREAT | O_EXCL` (`create_new(true)`) + `sync_all()` so callers can safely
/// rewrite the primary file afterward without ever risking loss of the original
/// contents or leaving the primary path missing on write failure.
pub(crate) fn backup_original_snapshot(path: &Path) -> AppResult<PathBuf> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    backup_original_snapshot_with_token(path, timestamp, || {
        uuid::Uuid::new_v4().simple().to_string()
    })
}

fn backup_original_snapshot_with_token(
    path: &Path,
    timestamp: u128,
    mut next_token: impl FnMut() -> String,
) -> AppResult<PathBuf> {
    let bytes = read_bounded_regular_file(path, MAX_VERSIONED_JSON_BYTES)?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "state.json".to_owned());

    let mut attempts = 0_u32;
    let (destination, mut file) = loop {
        let candidate = if attempts == 0 {
            path.with_file_name(format!("{name}.migrated.{timestamp}.{}.bak", next_token()))
        } else {
            path.with_file_name(format!(
                "{name}.migrated.{timestamp}.{}.{attempts}.bak",
                next_token()
            ))
        };
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => break (candidate, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                attempts += 1;
                if attempts >= MAX_QUARANTINE_ATTEMPTS {
                    return Err(AppError::internal(format!(
                        "Could not allocate an unused backup snapshot path for {name}"
                    )));
                }
            }
            Err(error) => return Err(error.into()),
        }
    };

    if let Err(error) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&destination);
        return Err(error.into());
    }
    Ok(destination)
}

pub(crate) fn atomic_write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> AppResult<()> {
    atomic_write_json_with_limit(path, value, MAX_VERSIONED_JSON_BYTES)
}

fn atomic_write_json_with_limit<T: Serialize + ?Sized>(
    path: &Path,
    value: &T,
    max_bytes: usize,
) -> AppResult<()> {
    let mut data = serde_json::to_vec_pretty(value)?;
    data.push(b'\n');
    if let Ok(existing) = read_bounded_regular_file(path, max_bytes) {
        if existing == data {
            return Ok(());
        }
        let current = serde_json::from_slice::<VersionHeader>(&existing)
            .ok()
            .and_then(|header| header.version)
            == Some(u64::from(DATA_SCHEMA_VERSION));
        if current {
            crate::files::atomic::write_atomic(&backup_path(path), &existing)?;
        }
    }
    crate::files::atomic::write_atomic(path, &data)
}

pub(crate) fn ensure_data_version(resource: &str, actual: u32) -> AppResult<()> {
    if actual == DATA_SCHEMA_VERSION {
        return Ok(());
    }
    Err(AppError::new(
        codes::UNSUPPORTED_DATA_VERSION,
        format!("Unsupported {resource} data version {actual}; expected {DATA_SCHEMA_VERSION}"),
    )
    .with_details(serde_json::json!({
        "resource": resource,
        "actual": actual,
        "expected": DATA_SCHEMA_VERSION,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::models::GrantedPath;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, Deserialize, Serialize)]
    struct TestFile {
        #[serde(default = "test_version")]
        version: u32,
        #[serde(default)]
        value: String,
    }

    impl Default for TestFile {
        fn default() -> Self {
            Self {
                version: DATA_SCHEMA_VERSION,
                value: String::new(),
            }
        }
    }

    fn test_version() -> u32 {
        DATA_SCHEMA_VERSION
    }

    #[test]
    fn startup_files_are_window_scoped_and_taken_once() {
        let mut queue = StartupFileQueue::default();
        queue.push(
            "main".to_owned(),
            GrantedPath {
                path: "main.txt".to_owned(),
                grant_id: "main-grant".to_owned(),
            },
        );
        queue.push(
            "other".to_owned(),
            GrantedPath {
                path: "other.txt".to_owned(),
                grant_id: "other-grant".to_owned(),
            },
        );

        let main = queue.take("main");
        assert_eq!(main.len(), 1);
        assert_eq!(main[0].grant_id, "main-grant");
        assert!(queue.take("main").is_empty());
        assert_eq!(queue.take("other")[0].grant_id, "other-grant");
    }

    #[test]
    fn damaged_primary_restores_a_valid_backup() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, b"broken").unwrap();
        std::fs::write(backup_path(&path), br#"{"version":1,"value":"backup"}"#).unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.value, "backup");
        assert_eq!(notices.lock()[0].action, "restored-backup");
        assert!(std::fs::read_dir(temp.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt.")));
    }

    #[test]
    fn damaged_primary_and_backup_are_quarantined_to_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, b"broken").unwrap();
        std::fs::write(backup_path(&path), b"also broken").unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.version, DATA_SCHEMA_VERSION);
        assert_eq!(notices.lock()[0].action, "quarantined");
        assert!(!path.exists());
        assert!(!backup_path(&path).exists());
        let clean: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(clean.version, DATA_SCHEMA_VERSION);
    }

    #[test]
    fn missing_primary_recovers_the_remaining_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let data = br#"{"version":1,"value":"survives"}"#;
        std::fs::write(backup_path(&path), data).unwrap();
        let notices = new_recovery_notices();
        let state: TestFile = read_versioned_json(&path, "test", &notices).unwrap();
        assert_eq!(state.value, "survives");
        assert_eq!(std::fs::read(&path).unwrap(), data);
        assert_eq!(notices.lock()[0].action, "restored-backup");
    }

    #[test]
    fn future_schema_is_a_hard_failure() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, br#"{"version":2,"value":"future"}"#).unwrap();
        let notices = new_recovery_notices();
        let error = read_versioned_json::<TestFile>(&path, "test state", &notices).unwrap_err();
        assert_eq!(error.code, codes::UNSUPPORTED_DATA_VERSION);
        assert!(path.exists());
        assert!(notices.lock().is_empty());
    }

    #[test]
    fn missing_primary_quarantines_corrupt_backup_to_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(backup_path(&path), b"{corrupt").unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.version, DATA_SCHEMA_VERSION);
        assert!(value.value.is_empty());
        assert!(!path.exists());
        assert!(!backup_path(&path).exists());
        let recorded = notices.lock();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].action, "quarantined");
        assert_eq!(recorded[0].resource, "test state");
        assert!(std::fs::read_dir(temp.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt.")));
    }

    #[test]
    fn missing_primary_with_future_version_backup_is_hard_failure() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(backup_path(&path), br#"{"version":2,"value":"future"}"#).unwrap();
        let notices = new_recovery_notices();
        let error = read_versioned_json::<TestFile>(&path, "test state", &notices).unwrap_err();
        assert_eq!(error.code, codes::UNSUPPORTED_DATA_VERSION);
        assert!(!path.exists());
        assert!(backup_path(&path).exists());
        assert!(notices.lock().is_empty());
    }

    #[test]
    fn missing_primary_quarantines_versionless_backup_to_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(backup_path(&path), br#"{"value":"missing-version"}"#).unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.version, DATA_SCHEMA_VERSION);
        assert!(value.value.is_empty());
        assert!(!path.exists());
        assert!(!backup_path(&path).exists());
        let recorded = notices.lock();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].action, "quarantined");
        assert_eq!(recorded[0].resource, "test state");
    }

    #[test]
    fn quarantine_generates_unique_paths_for_repeated_calls() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, b"first-corrupt").unwrap();
        let first = quarantine(&path).unwrap();
        std::fs::write(&path, b"second-corrupt").unwrap();
        let second = quarantine(&path).unwrap();

        assert_ne!(first, second);
        assert!(first.to_string_lossy().contains(".corrupt."));
        assert!(second.to_string_lossy().contains(".corrupt."));
        assert_eq!(std::fs::read(&first).unwrap(), b"first-corrupt");
        assert_eq!(std::fs::read(&second).unwrap(), b"second-corrupt");
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn quarantine_skips_dangling_symlink_collision() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, b"corrupt-payload").unwrap();

        let dangling = temp.path().join("state.json.corrupt.12345.tok1");
        std::os::unix::fs::symlink(temp.path().join("nonexistent-target"), &dangling).unwrap();
        assert!(!dangling.exists());
        assert!(std::fs::symlink_metadata(&dangling)
            .unwrap()
            .file_type()
            .is_symlink());

        let mut tokens = ["tok1", "tok2"].into_iter();
        let quarantined =
            quarantine_with_token(&path, 12345, || tokens.next().unwrap().to_owned()).unwrap();

        assert_ne!(quarantined, dangling);
        assert_eq!(
            quarantined,
            temp.path().join("state.json.corrupt.12345.tok2.1")
        );
        assert!(std::fs::symlink_metadata(&dangling)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(std::fs::read(&quarantined).unwrap(), b"corrupt-payload");
        assert!(!path.exists());
    }

    #[test]
    fn backup_original_snapshot_copies_bytes_non_destructively_and_avoids_collisions() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("custom-providers.json");
        let original = br#"{"version":1,"providers":[{"id":"bad/id"}]}"#;
        std::fs::write(&path, original).unwrap();

        let existing = temp
            .path()
            .join("custom-providers.json.migrated.12345.tok1.bak");
        std::fs::write(&existing, b"pre-existing").unwrap();

        let mut tokens = ["tok1", "tok2"].into_iter();
        let snapshot =
            backup_original_snapshot_with_token(&path, 12345, || tokens.next().unwrap().to_owned())
                .unwrap();

        assert_eq!(
            snapshot,
            temp.path()
                .join("custom-providers.json.migrated.12345.tok2.1.bak")
        );
        assert_eq!(std::fs::read(&snapshot).unwrap(), original);
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert_eq!(std::fs::read(&existing).unwrap(), b"pre-existing");
    }

    #[test]
    fn atomic_write_json_skips_disk_writes_when_bytes_unchanged() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        let initial = TestFile {
            version: DATA_SCHEMA_VERSION,
            value: "same".to_owned(),
        };
        atomic_write_json(&path, &initial).unwrap();
        assert!(!backup_path(&path).exists());

        let mtime_before = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));

        atomic_write_json(&path, &initial).unwrap();
        let mtime_after = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(mtime_after, mtime_before);
        assert!(!backup_path(&path).exists());

        let updated = TestFile {
            version: DATA_SCHEMA_VERSION,
            value: "updated".to_owned(),
        };
        atomic_write_json(&path, &updated).unwrap();
        assert!(backup_path(&path).exists());
        let backup: TestFile =
            decode_versioned_json(&std::fs::read(backup_path(&path)).unwrap(), "backup").unwrap();
        assert_eq!(backup.value, "same");
        let primary: TestFile =
            decode_versioned_json(&std::fs::read(&path).unwrap(), "primary").unwrap();
        assert_eq!(primary.value, "updated");
    }

    #[tokio::test]
    async fn revoke_window_preserves_shared_paths_and_clears_all_caches_on_last_window() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();
        crate::documents::fonts::clear_font_bytes_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let build_docx = |text: &str| {
            let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("[Content_Types].xml", opts).unwrap();
            std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        };

        let shared_path = temp.path().join("shared.docx");
        let only_a_path = temp.path().join("only-a.docx");
        let only_b_path = temp.path().join("only-b.docx");
        let shared_bytes = build_docx("shared");
        let only_a_bytes = build_docx("only-a");
        let only_b_bytes = build_docx("only-b");
        tokio::fs::write(&shared_path, &shared_bytes).await.unwrap();
        tokio::fs::write(&only_a_path, &only_a_bytes).await.unwrap();
        tokio::fs::write(&only_b_path, &only_b_bytes).await.unwrap();

        state
            .files
            .access
            .grant_existing(
                "win-a",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        state
            .files
            .access
            .grant_existing(
                "win-a",
                &only_a_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        state
            .files
            .access
            .grant_existing(
                "win-b",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        state
            .files
            .access
            .grant_existing(
                "win-b",
                &only_b_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();

        crate::documents::converter::seed_word_cache(&shared_path, &shared_bytes).await;
        crate::documents::converter::seed_word_cache(&only_a_path, &only_a_bytes).await;
        crate::documents::converter::seed_word_cache(&only_b_path, &only_b_bytes).await;
        crate::documents::fonts::insert_font_bytes_for_test("font-1", vec![5u8; 16 * 1024]);

        assert_eq!(crate::documents::converter::prepare_cache_stats().0, 3);
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats().0, 1);

        state.revoke_window("win-a");
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &only_a_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &only_b_path
        ));
        assert_eq!(crate::documents::converter::prepare_cache_stats().0, 2);
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats().0, 1);

        state.revoke_window("win-b");
        assert_eq!(crate::documents::converter::prepare_cache_stats(), (0, 0));
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats(), (0, 0));
    }

    #[test]
    fn is_file_open_in_other_window_tracks_active_current_files_and_unblocks_on_close() {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let file = temp.path().join("shared.txt");
        std::fs::write(&file, b"hello").unwrap();
        let canonical = std::fs::canonicalize(&file).unwrap();

        assert!(!state.is_file_open_in_other_window("win-a", &file));

        let grant_b = state
            .files
            .access
            .grant_existing(
                "win-b",
                &canonical,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();
        // Merely holding a historical CurrentDocument grant (e.g. after closing a tab)
        // must not lock another window.
        assert!(!state.is_file_open_in_other_window("win-a", &file));

        // Setting the file as active in win-b blocks win-a (but not win-b itself).
        state.set_window_current_file("win-b", Some(grant_b));
        assert!(state.is_file_open_in_other_window("win-a", &file));
        assert!(!state.is_file_open_in_other_window("win-b", &file));

        // Closing the active document in win-b immediately unblocks win-a.
        state.set_window_current_file("win-b", None);
        assert!(!state.is_file_open_in_other_window("win-a", &file));
    }

    #[tokio::test]
    async fn cleanup_window_runtime_clears_target_processes_and_runs_without_revoking_grants_or_other_windows(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let file = temp.path().join("reload-preserve.txt");
        std::fs::write(&file, b"keep-me").unwrap();
        let canonical = std::fs::canonicalize(&file).unwrap();

        let target = "cleanup-runtime-target";
        let other = "cleanup-runtime-other";

        // Seed file access grant, current_file, and startup_file for target window.
        let grant = state
            .files
            .access
            .grant_existing(
                target,
                &canonical,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        state.set_window_current_file(target, Some(grant.clone()));
        state.enqueue_startup_file(target, grant.clone());

        // Seed terminal, debugger, and active agent run for both windows.
        crate::process::terminal::insert_test_session(target, "term-target-1");
        crate::process::terminal::insert_test_session(target, "term-target-2");
        crate::process::terminal::insert_test_session(other, "term-other-1");

        crate::process::debugger::insert_test_session(target, "dbg-target-1");
        crate::process::debugger::insert_test_session(other, "dbg-other-1");

        let target_run = state
            .agent_runtime
            .begin_run(
                "run-cleanup-target",
                target,
                tauri::ipc::Channel::new(|_| Ok(())),
            )
            .unwrap();
        let target_cancel = target_run.cancellation().clone();
        let other_run = state
            .agent_runtime
            .begin_run(
                "run-cleanup-other",
                other,
                tauri::ipc::Channel::new(|_| Ok(())),
            )
            .unwrap();
        let other_cancel = other_run.cancellation().clone();

        assert_eq!(
            crate::process::terminal::active_session_count_for_window(target),
            2
        );
        assert_eq!(
            crate::process::terminal::active_session_count_for_window(other),
            1
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(target),
            1
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(other),
            1
        );

        // First cleanup tears down target's PTY, debugger, and agent run only.
        state.cleanup_window_runtime(target);
        assert_eq!(
            crate::process::terminal::active_session_count_for_window(target),
            0
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(target),
            0
        );
        assert!(target_cancel.is_cancelled());

        // Other window's runtime sessions and agent run remain untouched.
        assert_eq!(
            crate::process::terminal::active_session_count_for_window(other),
            1
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(other),
            1
        );
        assert!(!other_cancel.is_cancelled());

        // File access grant, current_file, and startup_files are preserved for reload.
        assert!(state.files.access.has_any_grant_for_path(&canonical));
        assert!(state.current_files.lock().contains_key(target));
        assert_eq!(state.take_startup_files(target).len(), 1);

        // Second call (simulating app_reload_confirmed followed by PageLoadEvent::Started) is idempotent.
        state.cleanup_window_runtime(target);
        assert_eq!(
            crate::process::terminal::active_session_count_for_window(target),
            0
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(target),
            0
        );
        assert_eq!(
            crate::process::terminal::active_session_count_for_window(other),
            1
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(other),
            1
        );
        assert!(!other_cancel.is_cancelled());

        // Clean up the other window's test sessions so no child processes linger.
        state.cleanup_window_runtime(other);
        assert_eq!(
            crate::process::terminal::active_session_count_for_window(other),
            0
        );
        assert_eq!(
            crate::process::debugger::active_session_count_for_window(other),
            0
        );
        assert!(other_cancel.is_cancelled());
        target_run.finish().await;
        other_run.finish().await;
    }

    #[test]
    fn cleanup_window_runtime_prevents_orphan_accumulation_across_repeated_reloads() {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let window = "cleanup-runtime-reload-loop";

        // Simulate 5 consecutive reload cycles (exceeding MAX_SESSIONS_PER_WINDOW = 4).
        for cycle in 0..5 {
            crate::process::terminal::insert_test_session(window, &format!("term-cycle-{cycle}"));
            crate::process::debugger::insert_test_session(window, &format!("dbg-cycle-{cycle}"));
            assert_eq!(
                crate::process::terminal::active_session_count_for_window(window),
                1
            );
            assert_eq!(
                crate::process::debugger::active_session_count_for_window(window),
                1
            );

            state.cleanup_window_runtime(window);
            assert_eq!(
                crate::process::terminal::active_session_count_for_window(window),
                0
            );
            assert_eq!(
                crate::process::debugger::active_session_count_for_window(window),
                0
            );
        }
    }

    #[test]
    fn read_bounded_regular_file_enforces_size_limit_and_regular_file_checks() {
        let temp = tempfile::tempdir().unwrap();
        let exact = temp.path().join("exact.json");
        std::fs::write(&exact, b"12345678").unwrap();
        assert_eq!(read_bounded_regular_file(&exact, 8).unwrap(), b"12345678");

        let oversized = temp.path().join("oversized.json");
        std::fs::write(&oversized, b"123456789").unwrap();
        let err = read_bounded_regular_file(&oversized, 8).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);

        let missing = temp.path().join("missing.json");
        let missing_err = read_bounded_regular_file(&missing, 8).unwrap_err();
        assert_eq!(missing_err.kind(), std::io::ErrorKind::NotFound);

        let dir = temp.path().join("dir");
        std::fs::create_dir(&dir).unwrap();
        let dir_err = read_bounded_regular_file(&dir, 8).unwrap_err();
        assert_eq!(dir_err.kind(), std::io::ErrorKind::InvalidData);
    }

    #[test]
    fn read_versioned_json_rejects_oversized_primary_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        let payload = format!(r#"{{"version":1,"value":"{}"}}"#, "a".repeat(128));
        std::fs::write(&path, payload.as_bytes()).unwrap();
        let notices = new_recovery_notices();

        let err = read_versioned_json_with_limit::<TestFile>(&path, "test state", &notices, 64)
            .unwrap_err();
        assert_eq!(err.code, codes::IO_ERROR);
        assert!(notices.lock().is_empty());
        assert!(path.exists());
    }

    #[test]
    fn read_versioned_json_rejects_oversized_backup_on_missing_or_corrupt_primary() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        let oversized_backup = format!(r#"{{"version":1,"value":"{}"}}"#, "b".repeat(128));
        std::fs::write(backup_path(&path), oversized_backup.as_bytes()).unwrap();
        let notices = new_recovery_notices();

        // Missing primary -> tries to read oversized .bak -> must reject.
        let err_missing =
            read_versioned_json_with_limit::<TestFile>(&path, "test state", &notices, 64)
                .unwrap_err();
        assert_eq!(err_missing.code, codes::IO_ERROR);
        assert!(notices.lock().is_empty());

        // Corrupt small primary -> recovery tries to read oversized .bak -> must reject.
        std::fs::write(&path, b"{broken").unwrap();
        let err_corrupt =
            read_versioned_json_with_limit::<TestFile>(&path, "test state", &notices, 64)
                .unwrap_err();
        assert_eq!(err_corrupt.code, codes::IO_ERROR);
        assert!(notices.lock().is_empty());
    }

    #[test]
    fn atomic_write_json_skips_backup_read_when_existing_file_exceeds_limit() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        let oversized_existing = format!(r#"{{"version":1,"value":"{}"}}"#, "x".repeat(256));
        std::fs::write(&path, oversized_existing.as_bytes()).unwrap();

        let updated = TestFile {
            version: DATA_SCHEMA_VERSION,
            value: "small".to_owned(),
        };
        atomic_write_json_with_limit(&path, &updated, 64).unwrap();

        // Oversized existing file was not read into a .bak backup, and new value was written.
        assert!(!backup_path(&path).exists());
        let saved: TestFile =
            decode_versioned_json(&std::fs::read(&path).unwrap(), "primary").unwrap();
        assert_eq!(saved.value, "small");
    }

    #[cfg(unix)]
    #[test]
    fn bounded_state_io_rejects_unix_symlinks_on_read_recovery_and_write() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let external = temp.path().join("external.json");
        let external_value = TestFile {
            version: DATA_SCHEMA_VERSION,
            value: "secret".to_owned(),
        };
        let mut external_bytes = serde_json::to_vec_pretty(&external_value).unwrap();
        external_bytes.push(b'\n');
        std::fs::write(&external, &external_bytes).unwrap();

        // 1. Primary symlink is rejected by read_versioned_json.
        let primary_link = temp.path().join("primary-link.json");
        symlink(&external, &primary_link).unwrap();
        let notices = new_recovery_notices();
        let primary_err =
            read_versioned_json::<TestFile>(&primary_link, "test state", &notices).unwrap_err();
        assert_eq!(primary_err.code, codes::IO_ERROR);

        // 2. Backup symlink is rejected when primary is missing or corrupt.
        let state_path = temp.path().join("state.json");
        symlink(&external, backup_path(&state_path)).unwrap();
        let missing_backup_err =
            read_versioned_json::<TestFile>(&state_path, "test state", &notices).unwrap_err();
        assert_eq!(missing_backup_err.code, codes::IO_ERROR);

        std::fs::write(&state_path, b"corrupt").unwrap();
        let recover_backup_err =
            read_versioned_json::<TestFile>(&state_path, "test state", &notices).unwrap_err();
        assert_eq!(recover_backup_err.code, codes::IO_ERROR);

        // 3. atomic_write_json refuses symlink target even when bytes match, without creating .bak.
        let write_err = atomic_write_json(&primary_link, &external_value).unwrap_err();
        assert_eq!(write_err.code, codes::ACCESS_DENIED);
        assert!(!backup_path(&primary_link).exists());
        assert_eq!(std::fs::read(&external).unwrap(), external_bytes);
    }

    #[tokio::test]
    async fn evict_idle_caches_scopes_to_visible_windows_and_preserves_grants() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();
        crate::documents::fonts::clear_font_bytes_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let build_docx = |text: &str| {
            let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("[Content_Types].xml", opts).unwrap();
            std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        };

        let shared_path = temp.path().join("idle-shared.docx");
        let only_a_path = temp.path().join("idle-only-a.docx");
        let only_b_path = temp.path().join("idle-only-b.docx");
        let shared_bytes = build_docx("shared");
        let only_a_bytes = build_docx("only-a");
        let only_b_bytes = build_docx("only-b");
        tokio::fs::write(&shared_path, &shared_bytes).await.unwrap();
        tokio::fs::write(&only_a_path, &only_a_bytes).await.unwrap();
        tokio::fs::write(&only_b_path, &only_b_bytes).await.unwrap();

        let grant_a_shared = state
            .files
            .access
            .grant_existing(
                "win-a",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_a_only = state
            .files
            .access
            .grant_existing(
                "win-a",
                &only_a_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_b_shared = state
            .files
            .access
            .grant_existing(
                "win-b",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_b_only = state
            .files
            .access
            .grant_existing(
                "win-b",
                &only_b_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();

        crate::documents::converter::seed_word_cache(&shared_path, &shared_bytes).await;
        crate::documents::converter::seed_word_cache(&only_a_path, &only_a_bytes).await;
        crate::documents::converter::seed_word_cache(&only_b_path, &only_b_bytes).await;
        crate::documents::fonts::insert_font_bytes_for_test("idle-font-1", vec![7u8; 16 * 1024]);

        // While win-b is visible, win-a idle eviction drops only win-a's unshared path
        // and preserves shared docs, win-b docs, FontBytesCache, and all grants.
        state.evict_idle_caches("win-a");
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &only_a_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &only_b_path
        ));
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats().0, 1);

        // Grants for both windows remain valid after idle eviction.
        assert!(state
            .files
            .access
            .resolve(
                "win-a",
                &grant_a_only.path,
                &grant_a_only.grant_id,
                false,
                Some(false),
            )
            .is_ok());
        assert!(state
            .files
            .access
            .resolve(
                "win-a",
                &grant_a_shared.path,
                &grant_a_shared.grant_id,
                false,
                Some(false),
            )
            .is_ok());
        assert!(state
            .files
            .access
            .resolve(
                "win-b",
                &grant_b_shared.path,
                &grant_b_shared.grant_id,
                false,
                Some(false),
            )
            .is_ok());
        assert!(state
            .files
            .access
            .resolve(
                "win-b",
                &grant_b_only.path,
                &grant_b_only.grant_id,
                false,
                Some(false),
            )
            .is_ok());

        // Once win-b is also occluded, no other visible window requires global caches:
        // both PrepareCache and FontBytesCache clear to zero while grants stay intact.
        state.window_guard.lock().set_window_occluded("win-b", true);
        state.evict_idle_caches("win-a");
        assert_eq!(crate::documents::converter::prepare_cache_stats(), (0, 0));
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats(), (0, 0));
        assert!(state
            .files
            .access
            .resolve(
                "win-b",
                &grant_b_only.path,
                &grant_b_only.grant_id,
                false,
                Some(false),
            )
            .is_ok());
    }

    #[tokio::test]
    async fn evict_idle_caches_clears_global_caches_for_single_window() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();
        crate::documents::fonts::clear_font_bytes_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        writer.start_file("[Content_Types].xml", opts).unwrap();
        std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
        writer.start_file("word/document.xml", opts).unwrap();
        std::io::Write::write_all(
            &mut writer,
            br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>solo</w:t></w:r></w:p></w:body></w:document>"#,
        )
        .unwrap();
        let docx_bytes = writer.finish().unwrap().into_inner();
        let solo_path = temp.path().join("solo.docx");
        tokio::fs::write(&solo_path, &docx_bytes).await.unwrap();

        let grant = state
            .files
            .access
            .grant_existing(
                "main",
                &solo_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        state.set_window_current_file("main", Some(grant.clone()));

        crate::documents::converter::seed_word_cache(&solo_path, &docx_bytes).await;
        crate::documents::fonts::insert_font_bytes_for_test("solo-font", vec![3u8; 8 * 1024]);
        assert_eq!(crate::documents::converter::prepare_cache_stats().0, 1);
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats().0, 1);

        state.evict_idle_caches("main");
        assert_eq!(crate::documents::converter::prepare_cache_stats(), (0, 0));
        assert_eq!(crate::documents::fonts::font_bytes_cache_stats(), (0, 0));
        assert!(state
            .files
            .access
            .resolve("main", &grant.path, &grant.grant_id, false, Some(false))
            .is_ok());
    }

    #[test]
    fn is_file_open_in_other_window_protects_background_tabs_after_switching_active_tab() {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let file_a = temp.path().join("background.txt");
        let file_b = temp.path().join("active.txt");
        std::fs::write(&file_a, b"alpha").unwrap();
        std::fs::write(&file_b, b"beta").unwrap();
        let canonical_a = std::fs::canonicalize(&file_a).unwrap();
        let canonical_b = std::fs::canonicalize(&file_b).unwrap();

        let grant_a = state
            .files
            .access
            .grant_existing(
                "win-b",
                &canonical_a,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();
        let grant_b = state
            .files
            .access
            .grant_existing(
                "win-b",
                &canonical_b,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();

        // Register [file_a, file_b] in win-b and switch active tab to file_b.
        state.set_window_open_files("win-b", vec![grant_a, grant_b.clone()]);
        state.set_window_current_file("win-b", Some(grant_b.clone()));

        assert!(state.is_file_open_in_other_window("win-a", &file_a));
        assert!(state.is_file_open_in_other_window("win-a", &file_b));
        assert!(!state.is_file_open_in_other_window("win-b", &file_a));
        assert!(!state.is_file_open_in_other_window("win-b", &file_b));

        // Closing background tab file_a immediately unblocks win-a for file_a while keeping file_b protected.
        state.set_window_open_files("win-b", vec![grant_b]);
        assert!(!state.is_file_open_in_other_window("win-a", &file_a));
        assert!(state.is_file_open_in_other_window("win-a", &file_b));

        // Closing all tabs in win-b unblocks file_b as well.
        state.set_window_open_files("win-b", Vec::new());
        assert!(!state.is_file_open_in_other_window("win-a", &file_b));
    }

    #[tokio::test]
    async fn revoke_window_clears_background_tabs_and_preserves_cache_for_other_window_background_tab(
    ) {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();
        crate::documents::fonts::clear_font_bytes_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let build_docx = |text: &str| {
            let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("[Content_Types].xml", opts).unwrap();
            std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        };

        let shared_bg = temp.path().join("shared-bg.docx");
        let only_b_bg = temp.path().join("only-b-bg.docx");
        let active_b = temp.path().join("active-b.docx");
        let active_c = temp.path().join("active-c.docx");
        let shared_bytes = build_docx("shared-bg");
        let only_b_bytes = build_docx("only-b-bg");
        let active_b_bytes = build_docx("active-b");
        let active_c_bytes = build_docx("active-c");
        tokio::fs::write(&shared_bg, &shared_bytes).await.unwrap();
        tokio::fs::write(&only_b_bg, &only_b_bytes).await.unwrap();
        tokio::fs::write(&active_b, &active_b_bytes).await.unwrap();
        tokio::fs::write(&active_c, &active_c_bytes).await.unwrap();

        // Register open-tab sets directly (without AccessRegistry grants on win-c)
        // to prove remaining_current_file_keys protects win-c's background tab cache.
        state.set_window_open_files(
            "win-b",
            vec![
                GrantedPath {
                    path: shared_bg.to_string_lossy().into_owned(),
                    grant_id: "g-b-shared".to_owned(),
                },
                GrantedPath {
                    path: only_b_bg.to_string_lossy().into_owned(),
                    grant_id: "g-b-only".to_owned(),
                },
                GrantedPath {
                    path: active_b.to_string_lossy().into_owned(),
                    grant_id: "g-b-active".to_owned(),
                },
            ],
        );
        state.set_window_open_files(
            "win-c",
            vec![
                GrantedPath {
                    path: shared_bg.to_string_lossy().into_owned(),
                    grant_id: "g-c-shared".to_owned(),
                },
                GrantedPath {
                    path: active_c.to_string_lossy().into_owned(),
                    grant_id: "g-c-active".to_owned(),
                },
            ],
        );

        crate::documents::converter::seed_word_cache(&shared_bg, &shared_bytes).await;
        crate::documents::converter::seed_word_cache(&only_b_bg, &only_b_bytes).await;
        crate::documents::converter::seed_word_cache(&active_b, &active_b_bytes).await;
        crate::documents::converter::seed_word_cache(&active_c, &active_c_bytes).await;

        assert!(state.is_file_open_in_other_window("win-a", &only_b_bg));
        assert!(state.is_file_open_in_other_window("win-a", &shared_bg));

        state.revoke_window("win-b");

        // All of win-b's background and active tabs are cleared.
        assert!(!state.is_file_open_in_other_window("win-a", &only_b_bg));
        assert!(!state.is_file_open_in_other_window("win-a", &active_b));
        // shared_bg is still open in win-c's background tab.
        assert!(state.is_file_open_in_other_window("win-a", &shared_bg));
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &only_b_bg
        ));
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &active_b
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_bg
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &active_c
        ));

        state.revoke_window("win-c");
        assert!(!state.is_file_open_in_other_window("win-a", &shared_bg));
        assert_eq!(crate::documents::converter::prepare_cache_stats(), (0, 0));
    }

    #[test]
    fn window_lifecycle_epoch_advances_on_cleanup_and_rejects_after_revoke() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock().blocking_lock();
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        assert_eq!(state.current_window_epoch("main").unwrap(), 0);
        assert_eq!(state.current_window_epoch("document-1").unwrap(), 0);
        assert!(state.is_window_epoch_current("main", 0));

        state.cleanup_window_runtime("main");
        assert!(!state.is_window_epoch_current("main", 0));
        assert_eq!(state.current_window_epoch("main").unwrap(), 1);
        assert!(state.is_window_epoch_current("main", 1));
        // Unrelated windows remain at epoch 0.
        assert_eq!(state.current_window_epoch("document-1").unwrap(), 0);
        assert!(state.is_window_epoch_current("document-1", 0));

        state.revoke_window("main");
        assert!(!state.is_window_epoch_current("main", 1));
        assert!(!state.is_window_epoch_current("main", 2));
        assert_eq!(
            state.current_window_epoch("main").unwrap_err().code,
            codes::CANCELLED
        );
        // Cleanup after revoke must not un-revoke the window.
        state.cleanup_window_runtime("main");
        assert_eq!(
            state.current_window_epoch("main").unwrap_err().code,
            codes::CANCELLED
        );
        assert!(state.is_window_epoch_current("document-1", 0));
    }

    #[test]
    fn emit_external_change_to_peers_notifies_all_peers_and_tolerates_closed_peer_error() {
        let peers = vec!["win-2".to_owned(), "win-3".to_owned(), "win-4".to_owned()];
        let payload = DocumentExternalChangePayload {
            path: "/ws/shared.docx".to_owned(),
            source_window: "win-1".to_owned(),
            source: "agent-write".to_owned(),
            action: Some("replace_text".to_owned()),
        };
        let mut delivered = Vec::new();
        let notified = emit_external_change_to_peers(&peers, payload.clone(), |peer, body| {
            if peer == "win-3" {
                return Err("window closed".to_owned());
            }
            delivered.push((peer.to_owned(), body.clone()));
            Ok(())
        });

        assert_eq!(notified, 2);
        assert_eq!(
            delivered,
            vec![
                ("win-2".to_owned(), payload.clone()),
                ("win-4".to_owned(), payload),
            ]
        );
    }

    #[test]
    fn active_document_path_key_and_peer_window_discovery_track_shared_documents() {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let shared = temp.path().join("shared.docx");
        let other = temp.path().join("other.docx");
        std::fs::write(&shared, b"shared").unwrap();
        std::fs::write(&other, b"other").unwrap();
        let shared_canonical = std::fs::canonicalize(&shared).unwrap();
        let other_canonical = std::fs::canonicalize(&other).unwrap();
        let expected_shared_key = simplified_canonical_key(&shared_canonical);

        // No open files -> None.
        assert_eq!(state.active_document_path_key("win-1"), None);

        // Single file registered via set_window_open_files resolves as active.
        state.set_window_open_files(
            "win-1",
            vec![GrantedPath {
                path: shared_canonical.to_string_lossy().into_owned(),
                grant_id: "g-1".to_owned(),
            }],
        );
        assert_eq!(
            state.active_document_path_key("win-1").as_deref(),
            Some(expected_shared_key.as_str())
        );

        // Multi-tab window with explicit current file tracks the active tab, while
        // still being discovered as a peer for its background tab.
        state.set_window_open_files(
            "win-2",
            vec![
                GrantedPath {
                    path: shared.to_string_lossy().into_owned(),
                    grant_id: "g-2-shared".to_owned(),
                },
                GrantedPath {
                    path: other_canonical.to_string_lossy().into_owned(),
                    grant_id: "g-2-other".to_owned(),
                },
            ],
        );
        state.set_window_current_file(
            "win-2",
            Some(GrantedPath {
                path: other_canonical.to_string_lossy().into_owned(),
                grant_id: "g-2-other".to_owned(),
            }),
        );
        assert_eq!(
            state.active_document_path_key("win-2"),
            Some(simplified_canonical_key(&other_canonical))
        );

        // win-3 has only other.docx open -> must NOT be returned as a peer for shared.docx.
        state.set_window_current_file(
            "win-3",
            Some(GrantedPath {
                path: other_canonical.to_string_lossy().into_owned(),
                grant_id: "g-3-other".to_owned(),
            }),
        );

        let peers_by_key = state.peer_windows_with_path_key("win-1", &expected_shared_key);
        assert_eq!(peers_by_key, vec!["win-2".to_owned()]);

        let (resolved_key, peers_by_path) = state.peer_windows_with_path("win-1", &shared);
        assert_eq!(resolved_key, expected_shared_key);
        assert_eq!(peers_by_path, vec!["win-2".to_owned()]);

        // Closing win-2 removes it from peers and clears active_files.
        state.revoke_window("win-2");
        assert!(state
            .peer_windows_with_path_key("win-1", &expected_shared_key)
            .is_empty());
        assert_eq!(state.active_document_path_key("win-2"), None);
    }

    #[test]
    fn push_recovery_notice_without_notifier_enqueues_and_drains_safely() {
        let temp = tempfile::tempdir().unwrap();
        let app_data_dir = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        std::fs::create_dir_all(&home_dir).unwrap();

        let state = AppState::for_test(app_data_dir, home_dir).unwrap();
        assert!(state.take_recovery_notices().is_empty());

        let corrupt_path = temp.path().join("conv-1.json");
        push_recovery_notice(
            &state.recovery_notices,
            "conversation record",
            "quarantined",
            &corrupt_path,
            "Isolated damaged conversation record",
        );
        // Duplicate notice must not enqueue a second entry.
        push_recovery_notice(
            &state.recovery_notices,
            "conversation record",
            "quarantined",
            &corrupt_path,
            "Isolated damaged conversation record",
        );

        let drained = state.take_recovery_notices();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].resource, "conversation record");
        assert_eq!(drained[0].action, "quarantined");
        assert!(state.take_recovery_notices().is_empty());
    }

    #[test]
    fn push_recovery_notice_invokes_notifier_after_unlock_and_skips_duplicates() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let notifications = Arc::new(AtomicUsize::new(0));
        let notifications_for_cb = Arc::clone(&notifications);
        let holder: Arc<parking_lot::Mutex<Option<RecoveryNotices>>> =
            Arc::new(parking_lot::Mutex::new(None));
        let holder_for_cb = Arc::clone(&holder);

        let notices = new_recovery_notices_with_notifier(Arc::new(move || {
            notifications_for_cb.fetch_add(1, Ordering::SeqCst);
            // Must not deadlock when the callback inspects the queue.
            if let Some(queue) = holder_for_cb.lock().as_ref() {
                assert!(!queue.lock().is_empty());
            }
        }));
        *holder.lock() = Some(notices.clone());

        let first_path = Path::new("/tmp/a.json");
        let second_path = Path::new("/tmp/b.json");
        push_recovery_notice(&notices, "conversation", "quarantined", first_path, "first");
        assert_eq!(notifications.load(Ordering::SeqCst), 1);

        // Deduplicated push must not trigger another notification.
        push_recovery_notice(&notices, "conversation", "quarantined", first_path, "dup");
        assert_eq!(notifications.load(Ordering::SeqCst), 1);

        // Distinct push triggers notification again.
        push_recovery_notice(
            &notices,
            "conversation",
            "quarantined",
            second_path,
            "second",
        );
        assert_eq!(notifications.load(Ordering::SeqCst), 2);
        assert_eq!(notices.lock().len(), 2);
    }

    #[test]
    fn late_recovery_notices_trigger_listener_and_deduplicate() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let temp = tempfile::tempdir().unwrap();
        let app_data_dir = temp.path().join("app-data");
        std::fs::create_dir_all(&app_data_dir).unwrap();

        let notify_count = Arc::new(AtomicUsize::new(0));
        let notify_counter = Arc::clone(&notify_count);
        let notifier: RecoveryNoticeNotifier = Arc::new(move || {
            notify_counter.fetch_add(1, Ordering::SeqCst);
        });

        let state = AppState::new_with_dirs(
            app_data_dir.clone(),
            temp.path().to_path_buf(),
            Some(notifier),
        )
        .unwrap();

        // Simulate mount-time initial drain returning empty.
        assert!(state.take_recovery_notices().is_empty());
        assert_eq!(notify_count.load(Ordering::SeqCst), 0);

        // Simulate late recovery notice written after mount (corrupt session file).
        let session_path = app_data_dir.join("file-session.json");
        std::fs::write(&session_path, b"{corrupt-session").unwrap();
        let _ = state.files.session.load();

        assert_eq!(notify_count.load(Ordering::SeqCst), 1);
        let drained = state.take_recovery_notices();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].resource, "file session");
        assert_eq!(drained[0].action, "quarantined");
        assert!(state.take_recovery_notices().is_empty());

        // Duplicate (resource, action, path) within the queue must not re-notify.
        let dup_path = app_data_dir.join("dup.json.corrupt.1");
        push_recovery_notice(
            &state.recovery_notices,
            "recent files",
            "quarantined",
            &dup_path,
            "first",
        );
        push_recovery_notice(
            &state.recovery_notices,
            "recent files",
            "quarantined",
            &dup_path,
            "second",
        );
        assert_eq!(notify_count.load(Ordering::SeqCst), 2);
        assert_eq!(state.take_recovery_notices().len(), 1);
    }

    #[test]
    fn headless_app_state_recovery_notices_work_without_listener() {
        let temp = tempfile::tempdir().unwrap();
        let app_data_dir = temp.path().join("app-data");
        let state = AppState::for_test(app_data_dir.clone(), temp.path().to_path_buf()).unwrap();
        assert!(state.take_recovery_notices().is_empty());

        let session_path = app_data_dir.join("file-session.json");
        std::fs::write(&session_path, b"{corrupt").unwrap();
        let _ = state.files.session.load();

        let notices = state.take_recovery_notices();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].resource, "file session");
        assert_eq!(notices[0].action, "quarantined");
        assert!(state.take_recovery_notices().is_empty());
    }

    #[tokio::test]
    async fn set_window_open_files_evicts_only_unshared_prepare_cache_and_preserves_grants() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let build_docx = |text: &str| {
            let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("[Content_Types].xml", opts).unwrap();
            std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        };

        let exclusive_path = temp.path().join("tab-exclusive.docx");
        let keep_path = temp.path().join("tab-keep.docx");
        let shared_path = temp.path().join("tab-shared.docx");
        let exclusive_bytes = build_docx("exclusive");
        let keep_bytes = build_docx("keep");
        let shared_bytes = build_docx("shared");
        tokio::fs::write(&exclusive_path, &exclusive_bytes)
            .await
            .unwrap();
        tokio::fs::write(&keep_path, &keep_bytes).await.unwrap();
        tokio::fs::write(&shared_path, &shared_bytes).await.unwrap();

        let grant_a_exclusive = state
            .files
            .access
            .grant_existing(
                "win-a",
                &exclusive_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_a_keep = state
            .files
            .access
            .grant_existing(
                "win-a",
                &keep_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_a_shared = state
            .files
            .access
            .grant_existing(
                "win-a",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_b_shared = state
            .files
            .access
            .grant_existing(
                "win-b",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();

        assert!(state.set_window_open_files_with_seq(
            "win-a",
            vec![
                grant_a_exclusive.clone(),
                grant_a_keep.clone(),
                grant_a_shared.clone(),
            ],
            Some(1),
        ));
        assert!(state.set_window_open_files_with_seq("win-b", vec![grant_b_shared], Some(1)));

        crate::documents::converter::seed_word_cache(&exclusive_path, &exclusive_bytes).await;
        crate::documents::converter::seed_word_cache(&keep_path, &keep_bytes).await;
        crate::documents::converter::seed_word_cache(&shared_path, &shared_bytes).await;

        // Even if win-b is hidden/occluded, its open tab must protect the shared cache entry.
        state.window_guard.lock().set_window_occluded("win-b", true);

        // Close exclusive_path and shared_path in win-a, leaving only keep_path open.
        assert!(state.set_window_open_files_with_seq("win-a", vec![grant_a_keep.clone()], Some(2)));

        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &exclusive_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &keep_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));

        // File access grants for closed tabs must remain intact for quick reopen / AI references.
        assert!(state
            .files
            .access
            .resolve(
                "win-a",
                &grant_a_exclusive.path,
                &grant_a_exclusive.grant_id,
                false,
                Some(false),
            )
            .is_ok());
        assert!(state
            .files
            .access
            .resolve(
                "win-a",
                &grant_a_shared.path,
                &grant_a_shared.grant_id,
                false,
                Some(false),
            )
            .is_ok());

        // Closing the final tab in win-a evicts keep_path while still preserving shared_path for win-b.
        assert!(state.set_window_open_files_with_seq("win-a", Vec::new(), Some(3)));
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &keep_path
        ));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));
        assert!(state
            .files
            .access
            .resolve(
                "win-a",
                &grant_a_keep.path,
                &grant_a_keep.grant_id,
                false,
                Some(false),
            )
            .is_ok());

        // Closing the shared tab in win-b finally evicts shared_path.
        assert!(state.set_window_open_files_with_seq("win-b", Vec::new(), Some(2)));
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));
        assert_eq!(crate::documents::converter::prepare_cache_stats(), (0, 0));
    }

    #[tokio::test]
    async fn set_window_open_files_stale_seq_does_not_evict_prepare_cache() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        writer.start_file("[Content_Types].xml", opts).unwrap();
        std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
        writer.start_file("word/document.xml", opts).unwrap();
        std::io::Write::write_all(
            &mut writer,
            br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>reopened</w:t></w:r></w:p></w:body></w:document>"#,
        )
        .unwrap();
        let docx_bytes = writer.finish().unwrap().into_inner();
        let doc_path = temp.path().join("seq-race.docx");
        tokio::fs::write(&doc_path, &docx_bytes).await.unwrap();

        let grant = GrantedPath {
            path: doc_path.to_string_lossy().into_owned(),
            grant_id: "g-seq".to_owned(),
        };

        // Newer seq=5 opens the file, then an out-of-order stale seq=4 tries to clear tabs.
        assert!(state.set_window_open_files_with_seq("win-a", vec![grant], Some(5)));
        crate::documents::converter::seed_word_cache(&doc_path, &docx_bytes).await;

        assert!(!state.set_window_open_files_with_seq("win-a", Vec::new(), Some(4)));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &doc_path
        ));
        assert!(state.is_file_open_in_other_window("win-b", &doc_path));
    }

    #[tokio::test]
    async fn evict_idle_caches_clears_attachment_cache_only_when_no_other_active_windows() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();
        crate::documents::fonts::clear_font_bytes_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let other_doc = temp.path().join("other-active.txt");
        tokio::fs::write(&other_doc, b"hello").await.unwrap();
        let grant_b = state
            .files
            .access
            .grant_existing(
                "win-b",
                &other_doc,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        state.set_window_open_files("win-b", vec![grant_b]);

        state.agent_runtime.insert_attachment_session_for_test(
            "conv-idle",
            "msg-1",
            &"x".repeat(4096),
        );
        assert!(state.agent_runtime.has_attachment_session("conv-idle"));
        assert!(state.agent_runtime.attachment_cache_stats().1 >= 4096);

        // While win-b is still active/visible, win-a idle eviction must preserve attachment_cache.
        state.evict_idle_caches("win-a");
        assert!(state.agent_runtime.has_attachment_session("conv-idle"));
        assert_eq!(state.agent_runtime.attachment_cache_stats().0, 1);

        // Once win-b is occluded, no other active window remains and attachment_cache is cleared.
        state.window_guard.lock().set_window_occluded("win-b", true);
        state.evict_idle_caches("win-a");
        assert!(!state.agent_runtime.has_attachment_session("conv-idle"));
        assert_eq!(state.agent_runtime.attachment_cache_stats(), (0, 0));
    }

    #[tokio::test]
    async fn set_window_current_file_none_evicts_unshared_index_and_prepare_cache_and_respects_seq()
    {
        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        crate::documents::converter::clear_prepare_cache();

        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();

        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        writer.start_file("[Content_Types].xml", opts).unwrap();
        std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
        writer.start_file("word/document.xml", opts).unwrap();
        std::io::Write::write_all(
            &mut writer,
            br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>shared-doc</w:t></w:r></w:p></w:body></w:document>"#,
        )
        .unwrap();
        let docx_bytes = writer.finish().unwrap().into_inner();
        let shared_path = temp.path().join("shared.docx");
        tokio::fs::write(&shared_path, &docx_bytes).await.unwrap();

        let grant_w1 = state
            .files
            .access
            .grant_existing(
                "win-1",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();
        let grant_w2 = state
            .files
            .access
            .grant_existing(
                "win-2",
                &shared_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();

        assert!(state.set_window_current_file_with_seq("win-1", Some(grant_w1.clone()), Some(1)));
        assert!(state.set_window_current_file_with_seq("win-2", Some(grant_w2.clone()), Some(2)));

        let shared_key = simplified_canonical_key(&shared_path);
        crate::documents::converter::seed_word_cache(&shared_path, &docx_bytes).await;
        state
            .document_index
            .build_or_load(
                &state.files.access,
                "win-1",
                &grant_w1.path,
                &grant_w1.grant_id,
                crate::documents::index::DocumentFormat::Word,
                |_, version| async move {
                    Ok(crate::documents::index::DocumentIndex::new(
                        version,
                        crate::documents::index::DocumentFormat::Word,
                        vec![crate::documents::index::IndexedNode {
                            node_key: "w:p:0".to_owned(),
                            title: "Shared".to_owned(),
                            text: "shared-doc".to_owned(),
                            locator: crate::documents::index::NodeLocator::Word {
                                node_id: Some("n-shared".to_owned()),
                                heading_path: vec![],
                                block_kind: crate::documents::index::WordBlockKind::Paragraph,
                                occurrence: 0,
                                context_hash: "ctx-shared".to_owned(),
                                fallback_block_index: 0,
                            },
                        }],
                    ))
                },
            )
            .await
            .expect("build clean shared index");
        state
            .document_index
            .notify_editor_revision(
                &state.files.access,
                &crate::documents::index::IndexAccessContext {
                    owner: "win-1",
                    path: &grant_w1.path,
                    grant_id: &grant_w1.grant_id,
                    expected_version: None,
                },
                crate::documents::index::store::EditorVersionState {
                    editor_generation: 1,
                    editor_revision: 1,
                    dirty: false,
                },
            )
            .expect("record win-1 clean editor state");
        // Re-populate memory entry from disk snapshot for shared_key.
        state
            .document_index
            .build_or_load(
                &state.files.access,
                "win-2",
                &grant_w2.path,
                &grant_w2.grant_id,
                crate::documents::index::DocumentFormat::Word,
                |_, _| async { panic!("should load clean shared index from disk snapshot") },
            )
            .await
            .expect("promote shared index");

        assert!(state.document_index.contains_memory_path(&shared_key));
        assert!(state
            .document_index
            .contains_window_ref("win-1", &shared_key));
        assert!(state
            .document_index
            .contains_window_ref("win-2", &shared_key));
        assert!(state
            .document_index
            .editor_state("win-1", &shared_key)
            .is_some());

        // Clearing win-1 removes win-1's ref and editor_state while preserving memory & PrepareCache for win-2.
        assert!(state.set_window_current_file_with_seq("win-1", None, Some(2)));
        assert!(!state
            .document_index
            .contains_window_ref("win-1", &shared_key));
        assert!(state
            .document_index
            .editor_state("win-1", &shared_key)
            .is_none());
        assert!(state
            .document_index
            .contains_window_ref("win-2", &shared_key));
        assert!(state.document_index.contains_memory_path(&shared_key));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));

        // Stale seq=1 (< 2) on win-2 must return false and cause no eviction.
        assert!(!state.set_window_current_file_with_seq("win-2", None, Some(1)));
        assert!(state
            .document_index
            .contains_window_ref("win-2", &shared_key));
        assert!(state.document_index.contains_memory_path(&shared_key));
        assert!(crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));

        // Valid seq=3 on win-2 clears the last reference and evicts both DocumentIndex memory and PrepareCache.
        assert!(state.set_window_current_file_with_seq("win-2", None, Some(3)));
        assert!(!state
            .document_index
            .contains_window_ref("win-2", &shared_key));
        assert!(!state.document_index.contains_memory_path(&shared_key));
        assert_eq!(state.document_index.stats().memory_entries, 0);
        assert_eq!(state.document_index.stats().memory_bytes, 0);
        assert!(!crate::documents::converter::prepare_cache_contains_path(
            &shared_path
        ));
    }
}
