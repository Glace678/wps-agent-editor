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
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};

pub(crate) const DATA_SCHEMA_VERSION: u32 = 1;
const MAX_VERSIONED_JSON_BYTES: usize = 32 * 1024 * 1024;
pub(crate) const RECOVERY_NOTICES_EVENT: &str = "app:recovery-notices";

type RecoveryNoticeListener = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone, Default)]
pub(crate) struct RecoveryNotices {
    entries: Arc<parking_lot::Mutex<Vec<RecoveryNotice>>>,
    listener: Arc<parking_lot::Mutex<Option<RecoveryNoticeListener>>>,
}

impl std::fmt::Debug for RecoveryNotices {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecoveryNotices")
            .field("entries", &*self.entries.lock())
            .finish()
    }
}

impl RecoveryNotices {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn with_listener(listener: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            entries: Arc::new(parking_lot::Mutex::new(Vec::new())),
            listener: Arc::new(parking_lot::Mutex::new(Some(Arc::new(listener)))),
        }
    }

    pub(crate) fn lock(&self) -> parking_lot::MutexGuard<'_, Vec<RecoveryNotice>> {
        self.entries.lock()
    }

    pub(crate) fn take(&self) -> Vec<RecoveryNotice> {
        std::mem::take(&mut *self.entries.lock())
    }

    fn notify(&self) {
        let listener = self.listener.lock().clone();
        if let Some(callback) = listener {
            callback();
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
    pub providers: ProviderStore,
    pub language: RwLock<String>,
    pub theme: RwLock<String>,
    recovery_notices: RecoveryNotices,
    startup_files: parking_lot::Mutex<StartupFileQueue>,
    pub current_files:
        parking_lot::Mutex<HashMap<String, HashMap<String, crate::files::models::GrantedPath>>>,
    pub(crate) window_guard: parking_lot::Mutex<crate::window_guard::WindowGuard>,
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
        let recovery_notices = RecoveryNotices::with_listener(move || {
            for window in app_handle.webview_windows().values() {
                if let Err(error) = window.emit_to(window.label(), RECOVERY_NOTICES_EVENT, ()) {
                    log::warn!(
                        "Failed to emit {RECOVERY_NOTICES_EVENT} to window '{}': {error}",
                        window.label()
                    );
                }
            }
        });
        Self::new_with_dirs_and_notices(app_data_dir, home_dir, recovery_notices)
    }

    fn new_with_dirs(app_data_dir: PathBuf, home_dir: PathBuf) -> AppResult<Self> {
        Self::new_with_dirs_and_notices(app_data_dir, home_dir, new_recovery_notices())
    }

    fn new_with_dirs_and_notices(
        app_data_dir: PathBuf,
        home_dir: PathBuf,
        recovery_notices: RecoveryNotices,
    ) -> AppResult<Self> {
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
            providers: ProviderStore::new_with_recovery(app_data_dir, recovery_notices.clone())?,
            language: RwLock::new("zh-CN".to_owned()),
            theme: RwLock::new("system".to_owned()),
            recovery_notices,
            startup_files: parking_lot::Mutex::new(StartupFileQueue::default()),
            current_files: parking_lot::Mutex::new(HashMap::new()),
            window_guard: parking_lot::Mutex::new(crate::window_guard::WindowGuard::default()),
        })
    }

    #[cfg(test)]
    pub(crate) fn for_test(app_data_dir: PathBuf, home_dir: PathBuf) -> AppResult<Self> {
        std::fs::create_dir_all(&app_data_dir)?;
        Self::new_with_dirs(app_data_dir, home_dir)
    }

    /// Atomically replaces the set of open files tracked for `window_label`.
    /// Passing an empty list removes the window entry so closing the last tab
    /// immediately unblocks other windows.
    pub fn set_window_open_files(
        &self,
        window_label: &str,
        files: Vec<crate::files::models::GrantedPath>,
    ) {
        let mut current = self.current_files.lock();
        if files.is_empty() {
            current.remove(window_label);
            return;
        }
        let mut open_map = HashMap::with_capacity(files.len());
        for granted in files {
            let key = simplified_canonical_key(Path::new(&granted.path));
            open_map.insert(key, granted);
        }
        current.insert(window_label.to_owned(), open_map);
    }

    /// Compatibility helper for `documents_set_current_file`: merges `Some(file)`
    /// into the window's open-file set without dropping background tabs, or
    /// clears the window's entry on `None`.
    pub fn set_window_current_file(
        &self,
        window_label: &str,
        file: Option<crate::files::models::GrantedPath>,
    ) {
        let mut current = self.current_files.lock();
        if let Some(granted) = file {
            let key = simplified_canonical_key(Path::new(&granted.path));
            current
                .entry(window_label.to_owned())
                .or_default()
                .insert(key, granted);
        } else {
            current.remove(window_label);
        }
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
            open_files.values().any(|granted| {
                let open_path = Path::new(&granted.path);
                let open_key = simplified_canonical_key(open_path);
                let open_raw = crate::files::path_key(dunce::simplified(open_path));
                open_key == target_key || open_raw == target_key || open_key == raw_key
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
        self.recovery_notices.take()
    }

    /// Tears down runtime processes (PTY and debugger sessions), in-flight
    /// agent runs, and active directory searches bound to a window's current
    /// WebView document (used on reload and page-load start), while preserving
    /// file access grants, startup/current file state, and document locks
    /// needed after the page finishes reloading.
    pub fn cleanup_window_runtime(&self, window_label: &str) {
        crate::process::terminal::kill_window(window_label);
        crate::process::debugger::stop_window(window_label);
        self.agent_runtime.cancel_window_runs(window_label);
        self.files.cancel_window_search(window_label);
    }

    pub fn revoke_window(&self, window_label: &str) {
        crate::process::terminal::kill_window(window_label);
        crate::process::debugger::stop_window(window_label);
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
            let removed = current.remove(window_label);
            let remaining_keys: HashSet<String> = current
                .values()
                .flat_map(|files| files.values())
                .map(|granted| simplified_canonical_key(Path::new(&granted.path)))
                .collect();
            let has_remaining = current.values().any(|files| !files.is_empty());
            (removed, remaining_keys, has_remaining)
        };
        self.window_guard.lock().take_close_allowed(window_label);

        let has_remaining_windows =
            has_remaining_grants || has_remaining_startup_files || has_remaining_current_files;
        if !has_remaining_windows {
            crate::documents::converter::clear_prepare_cache();
            crate::documents::fonts::clear_font_bytes_cache();
            self.agent_runtime.clear_attachment_cache();
            return;
        }

        for path in unshared_paths {
            let key = simplified_canonical_key(&path);
            if !remaining_current_file_keys.contains(&key) {
                crate::documents::converter::evict_prepare_cache_path(&path);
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
                }
            }
        }
    }

    /// Reclaims Rust `PrepareCache` and `FontBytesCache` when `window_label`
    /// goes idle or hidden. Clears global caches when no other visible window
    /// actively holds grants, startup files, or open documents; otherwise
    /// preserves shared caches and evicts only `PrepareCache` paths exclusive
    /// to `window_label`. Never revokes file access grants.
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
                    for granted in tabs.values() {
                        active_keys.insert(simplified_canonical_key(Path::new(&granted.path)));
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
            return;
        }

        for path in unshared_paths {
            let key = simplified_canonical_key(&path);
            if !active_other_current_keys.contains(&key) {
                crate::documents::converter::evict_prepare_cache_path(&path);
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
            }
        }
    }
}

fn simplified_canonical_key(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    crate::files::path_key(dunce::simplified(&canonical))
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
    RecoveryNotices::new()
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
    fn late_recovery_notices_trigger_listener_and_deduplicate() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let temp = tempfile::tempdir().unwrap();
        let app_data_dir = temp.path().join("app-data");
        std::fs::create_dir_all(&app_data_dir).unwrap();

        let notify_count = Arc::new(AtomicUsize::new(0));
        let notify_counter = Arc::clone(&notify_count);
        let notices = RecoveryNotices::with_listener(move || {
            notify_counter.fetch_add(1, Ordering::SeqCst);
        });

        let state = AppState::new_with_dirs_and_notices(
            app_data_dir.clone(),
            temp.path().to_path_buf(),
            notices.clone(),
        )
        .unwrap();

        // Simulate mount-time initial drain returning empty.
        assert!(state.take_recovery_notices().is_empty());
        assert_eq!(notify_count.load(Ordering::SeqCst), 0);

        // Simulate late recovery notice written after mount (t07 scenario: corrupt session file).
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
        push_recovery_notice(&notices, "recent files", "quarantined", &dup_path, "first");
        push_recovery_notice(&notices, "recent files", "quarantined", &dup_path, "second");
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
}
