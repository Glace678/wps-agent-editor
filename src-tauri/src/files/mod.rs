pub mod access;
pub(crate) mod atomic;
pub mod dialogs;
pub mod history;
pub mod models;
pub mod operations;
pub(crate) mod path_locks;
pub mod recent;
pub mod session;

use crate::{
    error::{codes, AppError, AppResult},
    state::{new_recovery_notices, RecoveryNotices},
};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    ffi::OsStr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        mpsc, Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

/// Caps global concurrent directory searches so rapid searches across windows
/// cannot saturate Tokio's blocking pool or starve `files_list`/`files_get_home`.
pub const MAX_CONCURRENT_FILE_SEARCHES: usize = 2;

/// Upper bound on deduplicated directory keys tracked by `FileServices`.
/// Oldest entries are evicted in FIFO order so long-lived sessions stay O(1) in memory.
const MAX_SWEPT_DIRS: usize = 256;

/// Caps concurrent background directory temp sweeps to match `MAX_CONCURRENT_FILE_SEARCHES`
/// and prevent OS thread storms when expanding deep directory trees.
const MAX_CONCURRENT_DIR_SWEEPS: usize = 2;

/// Bounded queue depth for pending background directory temp sweeps.
const MAX_PENDING_DIR_SWEEPS: usize = 128;

type DirSweepJob = (PathBuf, SystemTime);
#[cfg(test)]
type DirSweepWorkerFn = Arc<dyn Fn(&Path, SystemTime) + Send + Sync>;

struct BoundedSweptDirs {
    entries: HashSet<String>,
    order: VecDeque<String>,
    max_entries: usize,
}

impl BoundedSweptDirs {
    fn new(max_entries: usize) -> Self {
        Self {
            entries: HashSet::new(),
            order: VecDeque::new(),
            max_entries,
        }
    }

    fn insert(&mut self, key: String) -> bool {
        if self.entries.contains(&key) {
            return false;
        }
        if self.max_entries == 0 {
            return true;
        }
        while self.entries.len() >= self.max_entries {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
        self.entries.insert(key.clone());
        self.order.push_back(key);
        true
    }

    fn remove(&mut self, key: &str) {
        if self.entries.remove(key) {
            if let Some(pos) = self.order.iter().rposition(|existing| existing == key) {
                self.order.remove(pos);
            }
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn contains(&self, key: &str) -> bool {
        self.entries.contains(key)
    }
}

struct DirSweepPool {
    sender: mpsc::SyncSender<DirSweepJob>,
    receiver: Arc<Mutex<mpsc::Receiver<DirSweepJob>>>,
    spawn_lock: Mutex<usize>,
    spawned_workers: AtomicUsize,
    max_workers: usize,
    #[cfg(test)]
    worker_fn: DirSweepWorkerFn,
}

impl DirSweepPool {
    fn new(max_workers: usize, queue_capacity: usize) -> Self {
        #[cfg(test)]
        {
            Self::with_worker_fn(
                max_workers,
                queue_capacity,
                Arc::new(sweep_stale_temp_files_in_dir),
            )
        }
        #[cfg(not(test))]
        {
            let (sender, receiver) = mpsc::sync_channel(queue_capacity);
            Self {
                sender,
                receiver: Arc::new(Mutex::new(receiver)),
                spawn_lock: Mutex::new(0),
                spawned_workers: AtomicUsize::new(0),
                max_workers,
            }
        }
    }

    #[cfg(test)]
    fn with_worker_fn(
        max_workers: usize,
        queue_capacity: usize,
        worker_fn: DirSweepWorkerFn,
    ) -> Self {
        let (sender, receiver) = mpsc::sync_channel(queue_capacity);
        Self {
            sender,
            receiver: Arc::new(Mutex::new(receiver)),
            spawn_lock: Mutex::new(0),
            spawned_workers: AtomicUsize::new(0),
            max_workers,
            worker_fn,
        }
    }

    fn ensure_worker_spawned(&self) -> bool {
        if self.max_workers == 0 {
            return false;
        }
        if self.spawned_workers.load(Ordering::Acquire) >= self.max_workers {
            return true;
        }
        let mut spawned = self.spawn_lock.lock();
        if *spawned >= self.max_workers {
            return true;
        }
        let worker_idx = *spawned;
        let receiver = Arc::clone(&self.receiver);
        #[cfg(test)]
        let worker_fn = Arc::clone(&self.worker_fn);
        match std::thread::Builder::new()
            .name(format!("wae-dir-temp-sweep-{worker_idx}"))
            .spawn(move || loop {
                let job = {
                    let rx = receiver.lock();
                    rx.recv()
                };
                let Ok((dir, cutoff)) = job else {
                    break;
                };
                #[cfg(test)]
                worker_fn(&dir, cutoff);
                #[cfg(not(test))]
                sweep_stale_temp_files_in_dir(&dir, cutoff);
            }) {
            Ok(_) => {
                *spawned += 1;
                self.spawned_workers.store(*spawned, Ordering::Release);
                true
            }
            Err(error) => {
                log::error!("failed to spawn directory temp sweep worker {worker_idx}: {error}");
                *spawned > 0
            }
        }
    }

    fn try_enqueue(&self, dir: PathBuf, cutoff: SystemTime) -> bool {
        if !self.ensure_worker_spawned() {
            return false;
        }
        match self.sender.try_send((dir, cutoff)) {
            Ok(()) => true,
            Err(mpsc::TrySendError::Full((dropped_dir, _))) => {
                log::debug!(
                    "directory temp sweep queue is full; skipping {}",
                    dropped_dir.display()
                );
                false
            }
            Err(mpsc::TrySendError::Disconnected((dropped_dir, _))) => {
                log::debug!(
                    "directory temp sweep pool disconnected; skipping {}",
                    dropped_dir.display()
                );
                false
            }
        }
    }

    #[cfg(test)]
    fn spawned_worker_count(&self) -> usize {
        self.spawned_workers.load(Ordering::Acquire)
    }
}

pub struct SearchCancellationGuard {
    active_searches: Arc<Mutex<HashMap<String, (u64, CancellationToken)>>>,
    window_label: String,
    request_id: u64,
}

impl Drop for SearchCancellationGuard {
    fn drop(&mut self) {
        let mut active = self.active_searches.lock();
        if active
            .get(&self.window_label)
            .is_some_and(|(id, _)| *id == self.request_id)
        {
            active.remove(&self.window_label);
        }
    }
}

pub struct FileServices {
    pub access: access::AccessRegistry,
    pub history: history::HistoryStore,
    pub recent: recent::RecentStore,
    pub session: session::FileSessionStore,
    home_dir: PathBuf,
    active_searches: Arc<Mutex<HashMap<String, (u64, CancellationToken)>>>,
    next_search_id: AtomicU64,
    search_semaphore: Arc<Semaphore>,
    swept_dirs: Mutex<BoundedSweptDirs>,
    dir_sweep_pool: DirSweepPool,
}

impl FileServices {
    pub fn new(app_data_dir: PathBuf, home_dir: PathBuf) -> AppResult<Self> {
        Self::new_with_recovery(app_data_dir, home_dir, new_recovery_notices())
    }

    pub fn new_with_recovery(
        app_data_dir: PathBuf,
        home_dir: PathBuf,
        notices: RecoveryNotices,
    ) -> AppResult<Self> {
        std::fs::create_dir_all(&app_data_dir)?;
        let history = history::HistoryStore::new_with_recovery(
            app_data_dir.join("file-history"),
            notices.clone(),
        );
        let recent = recent::RecentStore::new_with_recovery(
            app_data_dir.join("recent-files.json"),
            notices.clone(),
        );
        let session = session::FileSessionStore::new_with_recovery(
            app_data_dir.join("file-session.json"),
            notices,
        );
        let (user_sweep_dirs, swept_dir_keys) = collect_persisted_sweep_dirs(&session, &recent);

        // wps_10 B4: a previous instance killed by crash/power loss can leave
        // atomic-write `.wae.<uuid>.tmp` files behind. Sweep off the startup
        // critical path while skipping any file modified within the grace window
        // so concurrent in-process atomic writes are never touched.
        let sweep_root = app_data_dir.clone();
        let sweep_cutoff = temp_sweep_cutoff();
        let _ = std::thread::Builder::new()
            .name("wae-temp-sweep".to_owned())
            .spawn(move || {
                sweep_stale_temp_files(&sweep_root, sweep_cutoff);
                for dir in user_sweep_dirs {
                    sweep_stale_temp_files_in_dir(&dir, sweep_cutoff);
                }
            });
        Ok(Self {
            access: access::AccessRegistry::default(),
            history,
            recent,
            session,
            home_dir,
            active_searches: Arc::new(Mutex::new(HashMap::new())),
            next_search_id: AtomicU64::new(1),
            search_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_FILE_SEARCHES)),
            swept_dirs: Mutex::new(swept_dir_keys),
            dir_sweep_pool: DirSweepPool::new(MAX_CONCURRENT_DIR_SWEEPS, MAX_PENDING_DIR_SWEEPS),
        })
    }

    pub fn home_dir(&self) -> &Path {
        &self.home_dir
    }

    /// Registers a new search for `window_label`, immediately cancelling any
    /// previous in-flight search belonging to the same window.
    pub fn begin_window_search(
        &self,
        window_label: &str,
    ) -> (CancellationToken, SearchCancellationGuard) {
        let request_id = self.next_search_id.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        let previous = self
            .active_searches
            .lock()
            .insert(window_label.to_owned(), (request_id, token.clone()));
        if let Some((_, previous_token)) = previous {
            previous_token.cancel();
        }
        let guard = SearchCancellationGuard {
            active_searches: Arc::clone(&self.active_searches),
            window_label: window_label.to_owned(),
            request_id,
        };
        (token, guard)
    }

    /// Cancels and removes any active file search for `window_label`.
    pub fn cancel_window_search(&self, window_label: &str) {
        let removed = self.active_searches.lock().remove(window_label);
        if let Some((_, token)) = removed {
            token.cancel();
        }
    }

    pub async fn acquire_search_permit(&self) -> AppResult<OwnedSemaphorePermit> {
        Arc::clone(&self.search_semaphore)
            .acquire_owned()
            .await
            .map_err(|error| {
                AppError::internal(format!("File search concurrency semaphore closed: {error}"))
            })
    }

    #[cfg(test)]
    pub(crate) fn active_search_count(&self) -> usize {
        self.active_searches.lock().len()
    }

    /// Trigger a one-time, non-recursive background sweep of stale
    /// `.wae.<uuid>.tmp` files directly inside an already-granted directory.
    /// Deduplicated per process by `path_key` (bounded FIFO) and executed on a
    /// fixed-concurrency worker pool so repeated or burst directory listings
    /// neither rescan hot folders nor spawn unbounded OS threads.
    pub fn sweep_granted_dir_once(&self, directory: &Path) {
        let key = path_key(dunce::simplified(directory));
        {
            let mut swept = self.swept_dirs.lock();
            if !swept.insert(key.clone()) {
                return;
            }
        }
        let dir = directory.to_path_buf();
        let cutoff = temp_sweep_cutoff();
        if !self.dir_sweep_pool.try_enqueue(dir, cutoff) {
            self.swept_dirs.lock().remove(&key);
        }
    }

    #[cfg(test)]
    fn with_dir_sweep_pool(mut self, dir_sweep_pool: DirSweepPool) -> Self {
        self.dir_sweep_pool = dir_sweep_pool;
        self
    }

    #[cfg(test)]
    fn is_dir_swept(&self, directory: &Path) -> bool {
        let key = path_key(dunce::simplified(directory));
        self.swept_dirs.lock().contains(&key)
    }
}

pub(crate) fn app_error(code: &'static str, message: impl Into<String>) -> crate::error::AppError {
    crate::error::AppError::new(code, message.into())
}

/// Windows executable-like extensions we refuse to open directly. This deliberately
/// excludes `.bat`/`.cmd`/`.ps1`/`.vbs`: those are script types the code runner product
/// intentionally executes, not "application binaries" this guard is meant to block.
#[cfg(windows)]
const BLOCKED_WINDOWS_EXTENSIONS: &[&str] = &["exe", "msi", "scr", "com", "pif", "cpl"];

/// Extensions that Windows Explorer / ShellExecute can execute directly as
/// binaries, scripts, shortcuts, or installers. Shared by Windows external
/// launch and cross-platform rename validation so writable documents cannot be
/// turned into launchers or executed externally.
pub(crate) const BLOCKED_LAUNCHER_EXTENSIONS: &[&str] = &[
    "exe",
    "msi",
    "scr",
    "com",
    "pif",
    "cpl",
    "bat",
    "cmd",
    "ps1",
    "psm1",
    "psd1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "hta",
    "lnk",
    "url",
    "jar",
    "msc",
    "reg",
    "inf",
    "msp",
    "mst",
    "appref-ms",
    "gadget",
    "scf",
    "shb",
    "shs",
    "chm",
];

pub(crate) fn is_blocked_launcher_extension(path: &std::path::Path) -> bool {
    let extension = match path.extension().and_then(OsStr::to_str) {
        Some(extension) => extension,
        None => return false,
    };
    BLOCKED_LAUNCHER_EXTENSIONS
        .iter()
        .any(|blocked| extension.eq_ignore_ascii_case(blocked))
}

#[cfg(any(windows, test))]
fn ensure_not_blocked_launcher_extension(path: &std::path::Path) -> AppResult<()> {
    if is_blocked_launcher_extension(path) {
        return Err(app_error(
            codes::EXECUTABLE_FILE_BLOCKED,
            "Executable files cannot be opened",
        ));
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn is_executable_file(path: &std::path::Path) -> bool {
    let extension = match path.extension().and_then(OsStr::to_str) {
        Some(extension) => extension,
        None => return false,
    };
    BLOCKED_WINDOWS_EXTENSIONS
        .iter()
        .any(|blocked| extension.eq_ignore_ascii_case(blocked))
}

#[cfg(unix)]
pub(crate) fn is_executable_file(path: &std::path::Path) -> bool {
    use crate::process::runner;
    use std::os::unix::fs::MetadataExt;
    // On Unix-like systems extension is not a reliable signal; a file that
    // actually carries an executable bit is normally a binary and is refused.
    // Exception: script types the code runner product intentionally executes
    // (.sh/.py/.pl/…) are chmod +x in normal use — blocking them would break
    // run/debug and stop the agent from reading them, so they are treated as
    // openable text files (wps_09 A-1).
    let runner_script = path
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| {
            runner::is_runner_supported_extension(&extension.to_ascii_lowercase())
        });
    if runner_script {
        return false;
    }
    std::fs::metadata(path)
        .map(|metadata| metadata.mode() & 0o111 != 0)
        .unwrap_or(false)
}

pub(crate) fn ensure_file_can_be_opened(path: &std::path::Path) -> AppResult<()> {
    if is_executable_file(path) {
        return Err(app_error(
            codes::EXECUTABLE_FILE_BLOCKED,
            "Executable files cannot be opened",
        ));
    }
    Ok(())
}

pub(crate) fn ensure_file_can_be_launched_externally(path: &std::path::Path) -> AppResult<()> {
    ensure_file_can_be_opened(path)?;
    #[cfg(windows)]
    ensure_not_blocked_launcher_extension(path)?;
    Ok(())
}

pub(crate) fn path_string(path: &std::path::Path) -> AppResult<String> {
    dunce::simplified(path)
        .to_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| app_error(codes::INVALID_PATH, "The path is not valid UTF-8"))
}

/// Identity key used for grant comparison and for hashing indexes/dedup.
///
/// The input MUST already be in canonical form (`std::fs::canonicalize`):
/// grant paths and resolved paths always are, and stored recent/session paths
/// are the string form of canonical grants. No case folding is performed.
/// Folding correctness depends on the semantics of the underlying volume,
/// which cannot be determined from a path: APFS volumes and Windows
/// directories (since the per-directory case-sensitivity flag) may be
/// case-sensitive even on platforms whose default volume is not. Folding on
/// such a volume would make two different files share one key (wps_01 N-2);
/// two paths that name the same file canonicalize to identical bytes on every
/// platform, so the canonical form alone is sufficient.
pub(crate) fn path_key(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

const MAX_SWEEP_ENTRIES: usize = 10_000;
const TEMP_SWEEP_GRACE_WINDOW: Duration = Duration::from_secs(2);

fn temp_sweep_cutoff() -> SystemTime {
    SystemTime::now()
        .checked_sub(TEMP_SWEEP_GRACE_WINDOW)
        .unwrap_or(UNIX_EPOCH)
}

fn collect_persisted_sweep_dirs(
    session: &session::FileSessionStore,
    recent: &recent::RecentStore,
) -> (Vec<PathBuf>, BoundedSweptDirs) {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut swept_dirs = BoundedSweptDirs::new(MAX_SWEPT_DIRS);

    let mut push_dir = |candidate: &Path| {
        if candidate.as_os_str().is_empty() {
            return;
        }
        let key = path_key(dunce::simplified(candidate));
        if seen.insert(key.clone()) {
            swept_dirs.insert(key);
            dirs.push(candidate.to_path_buf());
        }
    };

    if let Ok(stored) = session.load() {
        if let Some(entry) = stored.main_directory.as_ref() {
            push_dir(Path::new(&entry.path));
        }
        if let Some(entry) = stored.current_directory.as_ref() {
            push_dir(Path::new(&entry.path));
        }
        for entry in &stored.recent_directories {
            push_dir(Path::new(&entry.path));
        }
        for entry in &stored.open_files {
            if let Some(parent) = Path::new(&entry.path).parent() {
                push_dir(parent);
            }
        }
        if let Some(active) = stored.active_file.as_deref() {
            if let Some(parent) = Path::new(active).parent() {
                push_dir(parent);
            }
        }
    }

    if let Ok(entries) = recent.list_sync() {
        for entry in &entries {
            if let Some(parent) = Path::new(&entry.path).parent() {
                push_dir(parent);
            }
        }
    }

    (dirs, swept_dirs)
}

/// Returns `true` only for atomic-write temporary files written by
/// [`crate::files::atomic::write_atomic`]: `.wae.<hyphenated-uuid>.tmp`.
fn is_wae_temp_file_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(".wae.") else {
        return false;
    };
    let Some(uuid) = rest.strip_suffix(".tmp") else {
        return false;
    };
    uuid.len() == 36 && uuid::Uuid::parse_str(uuid).is_ok()
}

pub(crate) fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT covers directory junctions
        // (IO_REPARSE_TAG_MOUNT_POINT) and symlinks; std's is_symlink() is
        // false for junctions, so the attribute bit is required.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn remove_if_stale_wae_temp_file(entry: &std::fs::DirEntry, cutoff: std::time::SystemTime) {
    let Ok(kind) = entry.file_type() else {
        return;
    };
    if !kind.is_file() || kind.is_symlink() {
        return;
    }
    let name = entry.file_name();
    let Some(name) = name.to_str() else {
        return;
    };
    if !is_wae_temp_file_name(name) {
        return;
    }
    let path = entry.path();
    let is_stale_regular_file = std::fs::symlink_metadata(&path)
        .ok()
        .filter(|meta| meta.is_file() && !is_reparse_point(meta))
        .and_then(|meta| meta.modified().ok())
        .is_some_and(|mtime| mtime <= cutoff);
    if !is_stale_regular_file {
        return;
    }
    match std::fs::remove_file(&path) {
        Ok(()) => log::info!("removed stale temporary file {}", path.display()),
        Err(error) => log::warn!(
            "failed to remove stale temporary file {}: {error}",
            path.display()
        ),
    }
}

/// Remove stale atomic-write temporary files (`.wae.<uuid>.tmp`) directly inside
/// a single already-granted directory without recursing into subdirectories or
/// following symlinks/reparse points. Bounded in entry count so a large folder
/// cannot stall callers.
pub fn sweep_stale_temp_files_in_dir(directory: &std::path::Path, cutoff: std::time::SystemTime) {
    let Ok(dir_meta) = std::fs::symlink_metadata(directory) else {
        return;
    };
    if is_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for (visited, entry) in entries.flatten().enumerate() {
        if visited >= MAX_SWEEP_ENTRIES {
            log::warn!(
                "stale temp sweep hit entry cap at {}, stopping early",
                directory.display()
            );
            return;
        }
        remove_if_stale_wae_temp_file(&entry, cutoff);
    }
}

fn is_reparse_point_or_unreadable(metadata: std::io::Result<std::fs::Metadata>) -> bool {
    metadata.map(|meta| is_reparse_point(&meta)).unwrap_or(true)
}

fn should_descend_into_dir(path: &Path, depth: u8, max_depth: u8) -> bool {
    depth < max_depth && !is_reparse_point_or_unreadable(std::fs::symlink_metadata(path))
}

/// Recursively remove atomic-write temporary files (`.wae.<uuid>.tmp`,
/// written dotfile-style by [`crate::files::atomic::write_atomic`]) left over
/// when a previous instance crashed or lost power. Bounded in depth and file
/// count so an unexpectedly huge data tree cannot stall startup (wps_10 B4).
fn sweep_stale_temp_files(root: &std::path::Path, cutoff: std::time::SystemTime) {
    const MAX_DEPTH: u8 = 6;

    let mut visited = 0usize;
    let mut queue = std::collections::VecDeque::from([(root.to_path_buf(), 0_u8)]);
    while let Some((directory, depth)) = queue.pop_front() {
        if visited >= MAX_SWEEP_ENTRIES {
            log::warn!(
                "stale temp sweep hit entry cap at {}, stopping early",
                directory.display()
            );
            return;
        }
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= MAX_SWEEP_ENTRIES {
                log::warn!(
                    "stale temp sweep hit entry cap at {}, stopping early",
                    directory.display()
                );
                return;
            }
            visited += 1;
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                // Never follow a directory symlink/junction out of app_data: a
                // planted reparse point would otherwise let the sweep walk outside
                // its storage root. Fail closed if symlink_metadata cannot be read.
                // Depth/entry caps bound runaway recursion as a backstop.
                if should_descend_into_dir(&path, depth, MAX_DEPTH) {
                    queue.push_back((path, depth + 1));
                }
            } else if kind.is_file() {
                remove_if_stale_wae_temp_file(&entry, cutoff);
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn path_string_hides_safe_windows_verbatim_prefix() {
        assert_eq!(
            path_string(Path::new(r"\\?\C:\workspace\project")).unwrap(),
            r"C:\workspace\project"
        );
    }

    #[test]
    fn path_string_preserves_verbatim_prefix_when_required() {
        assert_eq!(
            path_string(Path::new(r"\\?\C:\workspace\CON")).unwrap(),
            r"\\?\C:\workspace\CON"
        );
    }
}

#[cfg(test)]
mod executable_policy_tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn launcher_blocklist_blocks_scripts_and_shortcuts_case_insensitively() {
        for ext in BLOCKED_LAUNCHER_EXTENSIONS {
            let lower = format!("payload.{ext}");
            let upper = format!("payload.{}", ext.to_ascii_uppercase());
            assert!(
                is_blocked_launcher_extension(Path::new(&lower)),
                "{lower} must be blocked by launcher policy"
            );
            assert!(
                is_blocked_launcher_extension(Path::new(&upper)),
                "{upper} must be blocked by launcher policy"
            );
        }

        for name in [
            "script.bat",
            "script.ps1",
            "script.vbs",
            "script.VbS",
            "app.hta",
            "shortcut.lnk",
            "shortcut.LnK",
            "job.wsf",
            "code.js",
            "bundle.jar",
            "console.msc",
            "import.reg",
        ] {
            let path = Path::new(name);
            assert!(is_blocked_launcher_extension(path), "{name} must match");
            let error = ensure_not_blocked_launcher_extension(path).unwrap_err();
            assert_eq!(error.code, codes::EXECUTABLE_FILE_BLOCKED);
            assert_eq!(error.message_key, "errors.executable-file-blocked");
            #[cfg(windows)]
            {
                let launch_err = ensure_file_can_be_launched_externally(path).unwrap_err();
                assert_eq!(launch_err.code, codes::EXECUTABLE_FILE_BLOCKED);
            }
        }

        for allowed in [
            "report.docx",
            "sheet.xlsx",
            "slides.pptx",
            "manual.pdf",
            "notes.txt",
            "installer.exe.txt",
            "script.vbs.md",
            "README",
        ] {
            let path = Path::new(allowed);
            assert!(
                !is_blocked_launcher_extension(path),
                "{allowed} must not be blocked by launcher policy"
            );
            assert!(ensure_not_blocked_launcher_extension(path).is_ok());
            #[cfg(windows)]
            assert!(ensure_file_can_be_launched_externally(path).is_ok());
        }
    }

    #[test]
    fn editor_open_policy_keeps_allowing_scripts_and_documents() {
        let temp = tempfile::tempdir().unwrap();
        for name in [
            "build.bat",
            "deploy.cmd",
            "run.ps1",
            "open.vbs",
            "report.docx",
            "installer.exe.txt",
        ] {
            let path = temp.path().join(name);
            std::fs::write(&path, b"content").unwrap();
            assert!(
                ensure_file_can_be_opened(&path).is_ok(),
                "{name} must remain openable in the editor"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn executable_policy_is_case_insensitive_and_extension_specific() {
        assert!(is_executable_file(Path::new("installer.exe")));
        assert!(is_executable_file(Path::new("INSTALLER.EXE")));
        assert!(is_executable_file(Path::new("setup.msi")));
        assert!(is_executable_file(Path::new("setup.MSI")));
        assert!(is_executable_file(Path::new("tool.scr")));
        assert!(is_executable_file(Path::new("run.com")));
        assert!(is_executable_file(Path::new("patch.pif")));
        assert!(is_executable_file(Path::new("applet.cpl")));
        // Decoy / double-extension names are allowed.
        assert!(!is_executable_file(Path::new("installer.exe.txt")));
        assert!(!is_executable_file(Path::new("installer.msi.txt")));
        assert!(!is_executable_file(Path::new("notes.txt")));
        // Runner script types are intentionally NOT blocked here.
        assert!(!is_executable_file(Path::new("build.bat")));
        assert!(!is_executable_file(Path::new("deploy.cmd")));
        assert!(!is_executable_file(Path::new("run.ps1")));
        assert!(!is_executable_file(Path::new("open.vbs")));
    }

    #[cfg(windows)]
    #[test]
    fn executable_policy_returns_a_stable_error() {
        let error = ensure_file_can_be_opened(Path::new("tool.ExE")).unwrap_err();
        assert_eq!(error.code, "executable-file-blocked");
        assert_eq!(error.message_key, "errors.executable-file-blocked");
    }

    #[cfg(unix)]
    #[test]
    fn unix_executable_bit_blocks_file_but_plain_file_is_allowed() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("run-me");
        std::fs::write(&executable, b"#!/bin/sh\necho hi\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable_file(&executable));

        let plain = temp.path().join("notes.txt");
        std::fs::write(&plain, b"hello").unwrap();
        std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(!is_executable_file(&plain));

        // A nonexistent path is not blocked here; the caller handles missing-file errors.
        assert!(!is_executable_file(&temp.path().join("missing")));
    }

    #[cfg(unix)]
    #[test]
    fn unix_executable_runner_scripts_are_not_blocked() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        for name in ["run.sh", "script.py", "build.zsh"] {
            let path = temp.path().join(name);
            std::fs::write(&path, b"echo hi\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(!is_executable_file(&path), "{name} must stay openable");
            assert!(ensure_file_can_be_opened(&path).is_ok());
        }
        // A chmod +x extensionless binary is still refused.
        let binary = temp.path().join("program");
        std::fs::write(&binary, b"\x7fELF").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable_file(&binary));
    }
}

#[cfg(test)]
mod temp_sweep_tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const VALID_UUID: &str = "550e8400-e29b-41d4-a716-446655440000";
    const ALL_HYPHENS: &str = "------------------------------------";

    #[test]
    fn is_wae_temp_file_name_matches_only_strict_wae_uuids() {
        assert!(is_wae_temp_file_name(&format!(".wae.{VALID_UUID}.tmp")));
        assert!(is_wae_temp_file_name(&format!(
            ".wae.{}.tmp",
            uuid::Uuid::new_v4()
        )));

        // Foreign app temp files must never match.
        assert!(!is_wae_temp_file_name(&format!(
            ".otherapp.{VALID_UUID}.tmp"
        )));
        assert!(!is_wae_temp_file_name(&format!(
            ".notes.txt.{VALID_UUID}.tmp"
        )));
        // All-hyphen and invalid UUID tokens must never match.
        assert!(!is_wae_temp_file_name(&format!(".wae.{ALL_HYPHENS}.tmp")));
        assert!(!is_wae_temp_file_name(&format!(
            ".otherapp.{ALL_HYPHENS}.tmp"
        )));
        assert!(!is_wae_temp_file_name(
            ".wae.550e8400-e29b-41d4-a716-44665544000g.tmp"
        ));
        // Non-hyphenated, braced, and URN UUID forms are not produced by atomic.rs.
        assert!(!is_wae_temp_file_name(
            ".wae.550e8400e29b41d4a716446655440000.tmp"
        ));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.{{{VALID_UUID}}}.tmp"
        )));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.urn:uuid:{VALID_UUID}.tmp"
        )));
        // Missing dot prefix, extra segment, or extra suffix must not match.
        assert!(!is_wae_temp_file_name(&format!("wae.{VALID_UUID}.tmp")));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.extra.{VALID_UUID}.tmp"
        )));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.{VALID_UUID}.tmp.bak"
        )));
    }

    #[test]
    fn sweep_stale_temp_files_removes_only_stale_wae_uuid_files() {
        let temp = tempfile::tempdir().unwrap();
        let nested = temp.path().join("nested");
        std::fs::create_dir(&nested).unwrap();

        let stale_wae = temp.path().join(format!(".wae.{VALID_UUID}.tmp"));
        let stale_nested_wae = nested.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let foreign_tmp = temp.path().join(format!(".otherapp.{VALID_UUID}.tmp"));
        let nested_foreign_tmp = nested.join(format!(".otherapp.{VALID_UUID}.tmp"));
        let all_hyphens = temp.path().join(format!(".wae.{ALL_HYPHENS}.tmp"));
        let regular_doc = temp.path().join("notes.txt");

        for path in [
            &stale_wae,
            &stale_nested_wae,
            &foreign_tmp,
            &nested_foreign_tmp,
            &all_hyphens,
            &regular_doc,
        ] {
            std::fs::write(path, b"data").unwrap();
        }

        let future_cutoff = SystemTime::now() + Duration::from_secs(60);
        sweep_stale_temp_files(temp.path(), future_cutoff);

        assert!(!stale_wae.exists(), "stale .wae.<uuid>.tmp must be removed");
        assert!(
            !stale_nested_wae.exists(),
            "stale nested .wae.<uuid>.tmp must be removed"
        );
        assert!(
            foreign_tmp.exists(),
            "foreign .otherapp.<uuid>.tmp must never be deleted"
        );
        assert!(
            nested_foreign_tmp.exists(),
            "nested foreign .otherapp.<uuid>.tmp must never be deleted"
        );
        assert!(
            all_hyphens.exists(),
            "all-hyphen temp filename must never be deleted"
        );
        assert!(regular_doc.exists(), "regular files must never be deleted");
    }

    #[test]
    fn sweep_stale_temp_files_preserves_fresh_in_flight_temp_files() {
        let temp = tempfile::tempdir().unwrap();
        let fresh_wae = temp.path().join(format!(".wae.{VALID_UUID}.tmp"));
        std::fs::write(&fresh_wae, b"in-flight").unwrap();

        sweep_stale_temp_files(temp.path(), UNIX_EPOCH);
        assert!(
            fresh_wae.exists(),
            "fresh .wae.<uuid>.tmp newer than cutoff must not be deleted"
        );
    }

    #[test]
    fn sweep_stale_temp_files_in_dir_is_non_recursive_and_strict() {
        let temp = tempfile::tempdir().unwrap();
        let subdir = temp.path().join("subdir");
        std::fs::create_dir(&subdir).unwrap();

        let top_stale_wae = temp.path().join(format!(".wae.{VALID_UUID}.tmp"));
        let top_foreign = temp.path().join(format!(".otherapp.{VALID_UUID}.tmp"));
        let top_hyphens = temp.path().join(format!(".wae.{ALL_HYPHENS}.tmp"));
        let top_doc = temp.path().join("report.docx");
        let sub_stale_wae = subdir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));

        for path in [
            &top_stale_wae,
            &top_foreign,
            &top_hyphens,
            &top_doc,
            &sub_stale_wae,
        ] {
            std::fs::write(path, b"data").unwrap();
        }

        // Fresh cutoff preserves everything.
        sweep_stale_temp_files_in_dir(temp.path(), UNIX_EPOCH);
        assert!(
            top_stale_wae.exists(),
            "fresh .wae.<uuid>.tmp must not be deleted"
        );

        // Stale cutoff removes only top-level .wae.<uuid>.tmp.
        let future_cutoff = SystemTime::now() + Duration::from_secs(60);
        sweep_stale_temp_files_in_dir(temp.path(), future_cutoff);

        assert!(
            !top_stale_wae.exists(),
            "stale top-level .wae.<uuid>.tmp must be removed"
        );
        assert!(
            top_foreign.exists(),
            "foreign .otherapp.<uuid>.tmp must never be deleted"
        );
        assert!(
            top_hyphens.exists(),
            "all-hyphen temp filename must never be deleted"
        );
        assert!(top_doc.exists(), "regular document must never be deleted");
        assert!(
            sub_stale_wae.exists(),
            "single-directory sweep must not recurse into subdirectories"
        );
    }

    #[cfg(unix)]
    #[test]
    fn sweep_stale_temp_files_in_dir_never_follows_symlinks() {
        use std::os::unix::fs::symlink;

        let granted = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();

        let outside_secret = outside.path().join("secret.txt");
        std::fs::write(&outside_secret, b"keep-me").unwrap();
        let file_symlink = granted.path().join(format!(".wae.{VALID_UUID}.tmp"));
        symlink(&outside_secret, &file_symlink).unwrap();

        let outside_wae = outside
            .path()
            .join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&outside_wae, b"outside-temp").unwrap();
        let dir_symlink = granted.path().join("linked-dir");
        symlink(outside.path(), &dir_symlink).unwrap();

        let future_cutoff = SystemTime::now() + Duration::from_secs(60);
        sweep_stale_temp_files_in_dir(granted.path(), future_cutoff);
        sweep_stale_temp_files_in_dir(&dir_symlink, future_cutoff);

        assert!(
            file_symlink.symlink_metadata().is_ok(),
            "symlink named .wae.<uuid>.tmp must not be removed"
        );
        assert!(
            outside_secret.exists(),
            "target of symlink must not be touched"
        );
        assert!(
            outside_wae.exists(),
            "sweep_stale_temp_files_in_dir must refuse a symlinked directory"
        );
    }

    fn set_stale_mtime(path: &Path) {
        let stale_time = SystemTime::now() - Duration::from_secs(60);
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(stale_time)
            .unwrap();
    }

    fn wait_until(timeout: Duration, mut predicate: impl FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if predicate() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        predicate()
    }

    #[test]
    fn new_with_recovery_sweeps_persisted_user_directories_and_preserves_fresh_files() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let session_dir = temp.path().join("session-docs");
        let recent_dir = temp.path().join("recent-docs");
        std::fs::create_dir_all(&app_data).unwrap();
        std::fs::create_dir_all(&session_dir).unwrap();
        std::fs::create_dir_all(&recent_dir).unwrap();

        let session_doc = session_dir.join("report.docx");
        let recent_doc = recent_dir.join("notes.md");
        std::fs::write(&session_doc, b"report").unwrap();
        std::fs::write(&recent_doc, b"notes").unwrap();

        let stale_session_tmp = session_dir.join(format!(".wae.{VALID_UUID}.tmp"));
        let fresh_session_tmp = session_dir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let foreign_session_tmp = session_dir.join(format!(".otherapp.{VALID_UUID}.tmp"));
        let stale_recent_tmp = recent_dir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));

        for path in [
            &stale_session_tmp,
            &fresh_session_tmp,
            &foreign_session_tmp,
            &stale_recent_tmp,
        ] {
            std::fs::write(path, b"tmp").unwrap();
        }
        set_stale_mtime(&stale_session_tmp);
        set_stale_mtime(&stale_recent_tmp);

        let session_store = session::FileSessionStore::new(app_data.join("file-session.json"));
        session_store
            .save(&session::StoredFileSession {
                open_files: vec![session::StoredSessionPath {
                    path: path_string(&session_doc).unwrap(),
                    writable: true,
                }],
                ..session::StoredFileSession::default()
            })
            .unwrap();

        let recent_payload = serde_json::json!({
            "version": crate::state::DATA_SCHEMA_VERSION,
            "entries": [{
                "path": path_string(&recent_doc).unwrap(),
                "name": "notes.md",
                "openedAt": 1,
                "writable": true
            }]
        });
        std::fs::write(
            app_data.join("recent-files.json"),
            serde_json::to_vec(&recent_payload).unwrap(),
        )
        .unwrap();

        let services = FileServices::new_with_recovery(
            app_data,
            temp.path().to_path_buf(),
            new_recovery_notices(),
        )
        .unwrap();

        assert!(
            wait_until(Duration::from_secs(2), || {
                !stale_session_tmp.exists() && !stale_recent_tmp.exists()
            }),
            "startup sweep must remove stale .wae.<uuid>.tmp in persisted session/recent directories"
        );
        assert!(
            fresh_session_tmp.exists(),
            "fresh .wae.<uuid>.tmp within grace window must be preserved"
        );
        assert!(
            foreign_session_tmp.exists(),
            "foreign .otherapp.<uuid>.tmp must be preserved"
        );
        assert!(
            session_doc.exists(),
            "regular session document must be preserved"
        );
        assert!(
            recent_doc.exists(),
            "regular recent document must be preserved"
        );

        // Startup directories are recorded in swept_dirs so subsequent calls are deduplicated.
        let later_stale = session_dir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&later_stale, b"later").unwrap();
        set_stale_mtime(&later_stale);
        services.sweep_granted_dir_once(&session_dir);
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            later_stale.exists(),
            "sweep_granted_dir_once must deduplicate directories already swept in this process"
        );
    }

    #[test]
    fn sweep_granted_dir_once_cleans_stale_temp_files_once_per_directory() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let user_dir = temp.path().join("user-docs");
        std::fs::create_dir_all(&user_dir).unwrap();

        let stale_wae = user_dir.join(format!(".wae.{VALID_UUID}.tmp"));
        let fresh_wae = user_dir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let foreign_tmp = user_dir.join(format!(".otherapp.{VALID_UUID}.tmp"));
        let regular_doc = user_dir.join("draft.txt");

        for path in [&stale_wae, &fresh_wae, &foreign_tmp, &regular_doc] {
            std::fs::write(path, b"data").unwrap();
        }
        set_stale_mtime(&stale_wae);

        let services = FileServices::new(app_data, temp.path().to_path_buf()).unwrap();
        services.sweep_granted_dir_once(&user_dir);

        assert!(
            wait_until(Duration::from_secs(2), || !stale_wae.exists()),
            "first sweep_granted_dir_once must remove stale .wae.<uuid>.tmp"
        );
        assert!(
            fresh_wae.exists(),
            "fresh .wae.<uuid>.tmp must be preserved"
        );
        assert!(foreign_tmp.exists(), "foreign temp file must be preserved");
        assert!(regular_doc.exists(), "regular document must be preserved");

        // Second call for the same directory is deduplicated in-process.
        let second_stale = user_dir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&second_stale, b"data").unwrap();
        set_stale_mtime(&second_stale);
        services.sweep_granted_dir_once(&user_dir);
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            second_stale.exists(),
            "second sweep_granted_dir_once for the same directory must be skipped"
        );
    }

    #[test]
    fn sweep_stale_temp_files_metadata_error_fails_closed() {
        let temp = tempfile::tempdir().unwrap();
        let valid_dir = temp.path().join("valid-subdir");
        std::fs::create_dir(&valid_dir).unwrap();
        let missing_dir = temp.path().join("vanished-subdir");

        assert!(
            is_reparse_point_or_unreadable(Err(std::io::Error::from(
                std::io::ErrorKind::PermissionDenied
            ))),
            "symlink_metadata error must fail closed and treat entry as unsafe"
        );
        assert!(
            !should_descend_into_dir(&missing_dir, 0, 6),
            "unreadable or vanished directory path must not be enqueued for recursion"
        );
        assert!(
            should_descend_into_dir(&valid_dir, 0, 6),
            "normal directory below max depth should be eligible for recursion"
        );
        assert!(
            !should_descend_into_dir(&valid_dir, 6, 6),
            "directory at max depth must not be enqueued for recursion"
        );
    }

    #[test]
    fn bounded_swept_dirs_evicts_oldest_keys_in_fifo_order() {
        let mut swept = BoundedSweptDirs::new(MAX_SWEPT_DIRS);
        let overflow = 44;
        let total = MAX_SWEPT_DIRS + overflow;

        for idx in 0..total {
            assert!(
                swept.insert(format!("dir-{idx}")),
                "first insertion of dir-{idx} must succeed"
            );
            assert!(
                swept.len() <= MAX_SWEPT_DIRS,
                "swept_dirs length must never exceed MAX_SWEPT_DIRS"
            );
        }

        assert_eq!(swept.len(), MAX_SWEPT_DIRS);

        for idx in 0..overflow {
            assert!(
                !swept.contains(&format!("dir-{idx}")),
                "oldest key dir-{idx} must be evicted in FIFO order"
            );
        }
        for idx in overflow..total {
            let key = format!("dir-{idx}");
            assert!(
                swept.contains(&key),
                "recent key {key} must remain in bounded set"
            );
            assert!(
                !swept.insert(key),
                "duplicate insertion of retained key must return false"
            );
        }

        // Re-inserting an evicted key succeeds and evicts the next oldest key (`dir-{overflow}`).
        assert!(swept.insert("dir-0".to_owned()));
        assert_eq!(swept.len(), MAX_SWEPT_DIRS);
        assert!(swept.contains("dir-0"));
        assert!(!swept.contains(&format!("dir-{overflow}")));

        // Removing a key rolls it back from both the set and FIFO queue.
        swept.remove("dir-0");
        assert_eq!(swept.len(), MAX_SWEPT_DIRS - 1);
        assert!(!swept.contains("dir-0"));
        assert!(swept.insert("dir-0".to_owned()));
        assert_eq!(swept.len(), MAX_SWEPT_DIRS);
    }

    #[test]
    fn sweep_granted_dir_once_caps_concurrent_workers_and_sweeps_all_queued_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let dir_count = 24usize;
        let mut dirs = Vec::with_capacity(dir_count);
        let mut stale_files = Vec::with_capacity(dir_count);

        for idx in 0..dir_count {
            let dir = temp.path().join(format!("dir-{idx:03}"));
            std::fs::create_dir_all(&dir).unwrap();
            let stale = dir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
            std::fs::write(&stale, b"stale").unwrap();
            set_stale_mtime(&stale);
            dirs.push(dir);
            stale_files.push(stale);
        }

        let active = Arc::new(AtomicUsize::new(0));
        let peak_active = Arc::new(AtomicUsize::new(0));
        let active_hook = Arc::clone(&active);
        let peak_hook = Arc::clone(&peak_active);

        let pool = DirSweepPool::with_worker_fn(
            MAX_CONCURRENT_DIR_SWEEPS,
            MAX_PENDING_DIR_SWEEPS,
            Arc::new(move |dir, cutoff| {
                let current = active_hook.fetch_add(1, Ordering::AcqRel) + 1;
                peak_hook.fetch_max(current, Ordering::AcqRel);
                std::thread::sleep(Duration::from_millis(5));
                sweep_stale_temp_files_in_dir(dir, cutoff);
                active_hook.fetch_sub(1, Ordering::AcqRel);
            }),
        );

        let services = FileServices::new(app_data, temp.path().to_path_buf())
            .unwrap()
            .with_dir_sweep_pool(pool);

        for dir in &dirs {
            services.sweep_granted_dir_once(dir);
        }

        assert!(
            wait_until(Duration::from_secs(5), || {
                stale_files.iter().all(|path| !path.exists())
            }),
            "all queued directories must have their stale .wae.<uuid>.tmp files cleaned"
        );
        assert!(
            peak_active.load(Ordering::Acquire) <= MAX_CONCURRENT_DIR_SWEEPS,
            "concurrent active sweep workers must stay <= MAX_CONCURRENT_DIR_SWEEPS"
        );
        assert!(
            services.dir_sweep_pool.spawned_worker_count() <= MAX_CONCURRENT_DIR_SWEEPS,
            "spawned sweep worker threads must stay <= MAX_CONCURRENT_DIR_SWEEPS"
        );
    }

    #[test]
    fn sweep_granted_dir_once_rolls_back_dedup_key_without_blocking_when_queue_is_full() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let dir_a = temp.path().join("dir-a");
        let dir_b = temp.path().join("dir-b");
        let dir_overflow = temp.path().join("dir-overflow");
        for dir in [&dir_a, &dir_b, &dir_overflow] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let stale_a = dir_a.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let stale_b = dir_b.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let stale_overflow = dir_overflow.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        for stale in [&stale_a, &stale_b, &stale_overflow] {
            std::fs::write(stale, b"stale").unwrap();
            set_stale_mtime(stale);
        }

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));
        let entered_tx = Mutex::new(Some(entered_tx));

        // 1 worker + queue capacity 1: dir_a blocks the worker, dir_b fills the queue,
        // and dir_overflow deterministically hits TrySendError::Full.
        let pool = DirSweepPool::with_worker_fn(
            1,
            1,
            Arc::new(move |dir, cutoff| {
                if let Some(tx) = entered_tx.lock().take() {
                    let _ = tx.send(());
                }
                let gate = release_rx.lock().take();
                if let Some(rx) = gate {
                    let _ = rx.recv_timeout(Duration::from_secs(5));
                }
                sweep_stale_temp_files_in_dir(dir, cutoff);
            }),
        );

        let services = FileServices::new(app_data, temp.path().to_path_buf())
            .unwrap()
            .with_dir_sweep_pool(pool);

        services.sweep_granted_dir_once(&dir_a);
        assert!(
            entered_rx.recv_timeout(Duration::from_secs(2)).is_ok(),
            "worker must pick up first directory sweep"
        );
        // Queue capacity is 1, so dir_b fills the bounded queue while worker is blocked on dir_a.
        services.sweep_granted_dir_once(&dir_b);

        // Queue is now full: dir_overflow must return immediately without blocking and roll back.
        let start = std::time::Instant::now();
        services.sweep_granted_dir_once(&dir_overflow);
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "sweep_granted_dir_once must never block callers when the sweep queue is full"
        );
        assert!(
            !services.is_dir_swept(&dir_overflow),
            "overflow directory key must be rolled back from swept_dirs when dropped"
        );

        // Unblock the worker so dir_a and dir_b complete.
        let _ = release_tx.send(());
        assert!(
            wait_until(Duration::from_secs(2), || {
                !stale_a.exists() && !stale_b.exists()
            }),
            "queued directories must complete once worker resumes"
        );
        assert!(
            stale_overflow.exists(),
            "dropped overflow directory should not have been swept yet"
        );

        // Subsequent call for dir_overflow must succeed and clean its stale temp file.
        services.sweep_granted_dir_once(&dir_overflow);
        assert!(
            wait_until(Duration::from_secs(2), || !stale_overflow.exists()),
            "previously dropped directory must be swept on a later visit"
        );
    }
}
