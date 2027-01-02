use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
#[cfg(test)]
use std::{fs::File, io::Read};

use serde::Serialize;
use tauri::{Manager, State, WebviewWindow};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::{
    error::{AppError, AppResult},
    files::{
        access::{AccessRegistry, GrantSource},
        dialogs, ensure_file_can_be_launched_externally, ensure_file_can_be_opened,
        models::{
            FileDialogKind, FileEntry, FileOperationResult, FileSessionSaveRequest,
            FileSessionSnapshot, FileStatInfo, FileVersion, GrantedPath, OpenedFile,
            PathAccessRequest, RecentFile, SaveFileFilter,
        },
        operations, path_key, path_locks, path_string,
        session::{
            StoredFileSession, StoredSessionPath, MAX_SESSION_DIRECTORIES, MAX_SESSION_FILES,
        },
        FileServices,
    },
    state::AppState,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardResult {
    pub success: bool,
    pub method: &'static str,
}

pub(super) const MAX_BINARY_IPC_BYTES: u64 = 100 * 1024 * 1024;

#[cfg(test)]
fn read_binary_limited(path: &Path) -> AppResult<Vec<u8>> {
    ensure_file_can_be_opened(path)?;
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    validate_binary_ipc_size(metadata.len())?;

    let mut data = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_BINARY_IPC_BYTES + 1).read_to_end(&mut data)?;
    validate_binary_ipc_size(data.len() as u64)?;
    Ok(data)
}

pub(crate) async fn run_blocking_file_task<T, F>(task_name: &'static str, f: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> AppResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|error| AppError::internal(format!("{task_name} failed: {error}")))?
}

fn list_files_in_dir(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<Vec<FileEntry>> {
    let directory = files
        .access
        .resolve(owner, path, grant_id, false, Some(true))?;
    files.sweep_granted_dir_once(&directory);
    operations::list_directory(owner, grant_id, &directory, &files.access)
}

#[tauri::command]
pub async fn files_list(
    path: String,
    grant_id: String,
    window: WebviewWindow,
) -> AppResult<Vec<FileEntry>> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("File list task", move || {
        let state = app.state::<AppState>();
        list_files_in_dir(&owner, &path, &grant_id, &state.files)
    })
    .await
}

pub(crate) fn resolve_open_target(
    access: &crate::files::access::AccessRegistry,
    owner: &str,
    path: &str,
    grant_id: &str,
) -> AppResult<std::path::PathBuf> {
    let (file, writable, source) =
        access.resolve_with_source(owner, path, grant_id, false, Some(false))?;
    if source == GrantSource::Attachment && !writable {
        return Err(AppError::new(
            crate::error::codes::ACCESS_DENIED,
            "Read-only attachment grants cannot be upgraded to editable document grants",
        ));
    }
    ensure_file_can_be_opened(&file)?;
    Ok(file)
}

#[tauri::command]
pub async fn files_open(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<OpenedFile> {
    let file = resolve_open_target(&state.files.access, window.label(), &path, &grant_id)?;
    // Opening a document in the editor is an explicit user gesture: mint a
    // writable grant scoped to THIS ONE file, even though the directory/child
    // grant it was browsed through is read-only (wps_01 N-1). Attachment-only
    // grants are rejected above so read-only chat attachments cannot be
    // escalated into writable/deletable document grants.
    let write_grant = state.files.access.grant_existing(
        window.label(),
        &file,
        true,
        GrantSource::CurrentDocument,
    )?;
    let recent = state.files.recent.add(&file, true).await?;
    // Offload the non-forced snapshot off the file-open critical path;
    // HistoryStore drains any pending background snapshot for this path before
    // saves, history listings, restores, renames, or deletes.
    state.files.history.snapshot_background(&file);
    Ok(OpenedFile {
        path: write_grant.path,
        grant_id: write_grant.grant_id,
        recent: grant_recent_async(&window, recent).await?,
    })
}

#[tauri::command]
pub async fn files_open_external(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<OpenedFile> {
    let (file, writable) = state.files.access.resolve_with_permissions(
        window.label(),
        &path,
        &grant_id,
        false,
        Some(false),
    )?;
    ensure_file_can_be_launched_externally(&file)?;
    let mut command = if cfg!(target_os = "windows") {
        let mut command = Command::new("explorer.exe");
        command.arg(dunce::simplified(&file));
        command
    } else if cfg!(target_os = "macos") {
        let mut command = Command::new("open");
        command.arg(&file);
        command
    } else {
        let mut command = Command::new("xdg-open");
        command.arg(&file);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|error| {
        AppError::new(
            crate::error::codes::OPEN_FAILED,
            format!("Failed to open the file with its system application: {error}"),
        )
    })?;
    tauri::async_runtime::spawn(async move {
        if let Err(error) = child.wait().await {
            log::warn!("Could not reap desktop opener: {error}");
        }
    });
    let recent = if writable {
        state.files.recent.add(&file, writable).await?
    } else {
        state.files.recent.list().await?
    };
    state.files.history.snapshot_background(&file);
    Ok(OpenedFile {
        path: path_string(&file)?,
        grant_id,
        recent: grant_recent_async(&window, recent).await?,
    })
}

pub(super) fn validate_binary_ipc_size(size: u64) -> AppResult<()> {
    if size > MAX_BINARY_IPC_BYTES {
        return Err(AppError::new(
            crate::error::codes::FILE_TOO_LARGE,
            "Binary IPC payload exceeds the 100 MiB limit",
        )
        .with_details(serde_json::json!({
            "actualBytes": size,
            "limitBytes": MAX_BINARY_IPC_BYTES,
        })));
    }
    Ok(())
}

fn search_files_in_dir(
    owner: &str,
    path: &str,
    grant_id: &str,
    query: &str,
    files: &FileServices,
    limits: operations::SearchLimits,
    cancel_token: &CancellationToken,
) -> AppResult<Vec<FileEntry>> {
    if cancel_token.is_cancelled() {
        return Ok(Vec::new());
    }
    let root = files
        .access
        .resolve(owner, path, grant_id, false, Some(true))?;
    operations::search_files_cancellable(
        owner,
        grant_id,
        &root,
        query,
        &files.access,
        limits,
        cancel_token,
    )
}

async fn run_window_search_task<T, F>(owner: &str, files: &FileServices, task: F) -> AppResult<T>
where
    T: Default + Send + 'static,
    F: FnOnce(CancellationToken) -> AppResult<T> + Send + 'static,
{
    let (cancel_token, search_guard) = files.begin_window_search(owner);
    let permit = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return Ok(T::default()),
        acquired = files.acquire_search_permit() => acquired?,
    };
    if cancel_token.is_cancelled() {
        return Ok(T::default());
    }
    let token_for_task = cancel_token.clone();
    run_blocking_file_task("File search task", move || {
        let _permit = permit;
        let _search_guard = search_guard;
        if token_for_task.is_cancelled() {
            return Ok(T::default());
        }
        task(token_for_task)
    })
    .await
}

#[tauri::command]
pub async fn files_search(
    path: String,
    grant_id: String,
    query: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<FileEntry>> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    let owner_for_task = owner.clone();
    run_window_search_task(&owner, &state.files, move |cancel_token| {
        let state = app.state::<AppState>();
        search_files_in_dir(
            &owner_for_task,
            &path,
            &grant_id,
            &query,
            &state.files,
            operations::SearchLimits::default(),
            &cancel_token,
        )
    })
    .await
}

#[tauri::command]
pub async fn files_get_recent(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<RecentFile>> {
    let recent = state.files.recent.list().await?;
    grant_recent_async(&window, recent).await
}

#[tauri::command]
pub async fn files_get_home(window: WebviewWindow) -> AppResult<GrantedPath> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("Home directory grant task", move || {
        let state = app.state::<AppState>();
        // Threat-model decision (wps_01 N-1): the home grant is READ-ONLY. Browsing
        // only needs read; child grants minted during `files_list` inherit that, so
        // a compromised renderer cannot write/delete arbitrary files under $HOME by
        // simply walking the tree. Write capability for one explicitly opened file
        // is minted in `files_open` (GrantSource::CurrentDocument), and every other
        // write path keeps its own dialog/save-dialog grant.
        state
            .files
            .access
            .grant_existing(&owner, state.files.home_dir(), false, GrantSource::Home)
    })
    .await
}

fn normalize_session_active_key(active: &str) -> String {
    let path = Path::new(active);
    let normalized = std::fs::canonicalize(path)
        .ok()
        .and_then(|canonical| path_string(&canonical).ok())
        .unwrap_or_else(|| dunce::simplified(path).to_string_lossy().into_owned());
    path_key(Path::new(&normalized))
}

fn load_file_session(owner: &str, files: &FileServices) -> AppResult<FileSessionSnapshot> {
    let stored = files.session.load()?;
    let (main_directory, _) =
        restore_session_path(owner, files, stored.main_directory.as_ref(), true);
    let (current_directory, _) =
        restore_session_path(owner, files, stored.current_directory.as_ref(), true);

    let mut recent_directories = Vec::new();
    let mut seen_directories = HashSet::new();
    for entry in stored
        .recent_directories
        .iter()
        .take(MAX_SESSION_DIRECTORIES)
    {
        let (Some(grant), _) = restore_session_path(owner, files, Some(entry), true) else {
            continue;
        };
        if seen_directories.insert(path_key(Path::new(&grant.path))) {
            recent_directories.push(grant);
        }
    }

    let raw_active_key = stored
        .active_file
        .as_ref()
        .map(|path| path_key(Path::new(path)));
    let normalized_active_key = stored
        .active_file
        .as_deref()
        .map(normalize_session_active_key);
    let mut active_file = None;
    let mut open_files = Vec::new();
    let mut seen_files = HashSet::new();
    for entry in stored.open_files.iter().take(MAX_SESSION_FILES) {
        let original_key = path_key(Path::new(&entry.path));
        let (Some(grant), _) = restore_session_path(owner, files, Some(entry), false) else {
            continue;
        };
        let restored_key = path_key(Path::new(&grant.path));
        if !seen_files.insert(restored_key.clone()) {
            continue;
        }
        let matches_active = raw_active_key
            .as_ref()
            .is_some_and(|key| key == &original_key || key == &restored_key)
            || normalized_active_key
                .as_ref()
                .is_some_and(|key| key == &original_key || key == &restored_key);
        if matches_active {
            active_file = Some(grant.path.clone());
        }
        open_files.push(grant);
    }
    if active_file.is_none() {
        active_file = open_files.last().map(|entry| entry.path.clone());
    }

    Ok(FileSessionSnapshot {
        main_directory,
        current_directory,
        recent_directories,
        open_files,
        active_file,
    })
}

#[tauri::command]
pub async fn files_session_load(window: WebviewWindow) -> AppResult<FileSessionSnapshot> {
    // Auxiliary document windows are intentionally ephemeral. Only the stable
    // main window owns the workspace session restored on the next app launch.
    if window.label() != "main" {
        return Ok(FileSessionSnapshot::default());
    }

    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("File session load task", move || {
        let state = app.state::<AppState>();
        load_file_session(&owner, &state.files)
    })
    .await
}

fn save_file_session(
    owner: &str,
    files: &FileServices,
    session: FileSessionSaveRequest,
) -> AppResult<()> {
    let main_directory =
        resolve_optional_session_directory(owner, files, session.main_directory, "main_directory");
    let current_directory = resolve_optional_session_directory(
        owner,
        files,
        session.current_directory,
        "current_directory",
    );
    let (recent_directories, _) =
        resolve_session_paths(owner, files, session.recent_directories, true);
    let (open_files, skipped_open_keys) =
        resolve_session_paths(owner, files, session.open_files, false);

    let active_file = match session.active_file {
        Some(active) => {
            let key = normalize_session_active_key(&active);
            let raw_key = path_key(Path::new(&active));
            if let Some(entry) = open_files
                .iter()
                .find(|entry| path_key(Path::new(&entry.path)) == key)
            {
                Some(entry.path.clone())
            } else if skipped_open_keys.contains(&key) || skipped_open_keys.contains(&raw_key) {
                open_files.last().map(|entry| entry.path.clone())
            } else {
                return Err(AppError::invalid("The active file must be an open file"));
            }
        }
        None => None,
    };

    files.session.save(&StoredFileSession {
        main_directory,
        current_directory,
        recent_directories,
        open_files,
        active_file,
    })
}

#[tauri::command]
pub async fn files_session_save(
    session: FileSessionSaveRequest,
    window: WebviewWindow,
) -> AppResult<()> {
    if window.label() != "main" {
        return Ok(());
    }
    if session.recent_directories.len() > MAX_SESSION_DIRECTORIES {
        return Err(AppError::invalid("Too many session directories"));
    }
    if session.open_files.len() > MAX_SESSION_FILES {
        return Err(AppError::invalid("Too many open session files"));
    }

    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("File session save task", move || {
        let state = app.state::<AppState>();
        save_file_session(&owner, &state.files, session)
    })
    .await
}

fn restore_session_path(
    owner: &str,
    files: &FileServices,
    stored: Option<&StoredSessionPath>,
    expect_directory: bool,
) -> (Option<GrantedPath>, Option<StoredSessionPath>) {
    let Some(stored) = stored else {
        return (None, None);
    };
    let source = Path::new(&stored.path);
    let Ok(metadata) = std::fs::metadata(source) else {
        return (None, None);
    };
    if metadata.is_dir() != expect_directory {
        return (None, None);
    }
    if !expect_directory && ensure_file_can_be_opened(source).is_err() {
        return (None, None);
    }
    let Ok(grant) =
        files
            .access
            .grant_existing(owner, source, stored.writable, GrantSource::Session)
    else {
        return (None, None);
    };
    if !expect_directory && ensure_file_can_be_opened(Path::new(&grant.path)).is_err() {
        files.access.revoke(owner, &grant.grant_id);
        return (None, None);
    }
    let restored = StoredSessionPath {
        path: grant.path.clone(),
        writable: stored.writable,
    };
    (Some(grant), Some(restored))
}

pub(super) fn resolve_session_path(
    owner: &str,
    files: &FileServices,
    request: PathAccessRequest,
    expect_directory: bool,
) -> AppResult<StoredSessionPath> {
    let (path, writable, source) = files.access.resolve_with_source(
        owner,
        &request.path,
        &request.grant_id,
        false,
        Some(expect_directory),
    )?;
    // Reject read-only chat attachment and transient startup grants from being
    // persisted into file-session.json. SaveDialog is permitted because Save As
    // and legacy .doc/.odt -> .docx saves switch the active tab to the newly
    // saved path while still holding its SaveDialog grant (and the check below
    // verifies the file actually exists on disk).
    if matches!(
        source,
        GrantSource::Attachment | GrantSource::Startup | GrantSource::DragDrop
    ) {
        return Err(AppError::new(
            crate::error::codes::ACCESS_DENIED,
            "Attachment and transient startup grants cannot be persisted in the file session",
        ));
    }
    if !expect_directory {
        ensure_file_can_be_opened(&path)?;
    }
    Ok(StoredSessionPath {
        path: path_string(&path)?,
        writable,
    })
}

fn resolve_optional_session_directory(
    owner: &str,
    files: &FileServices,
    request: Option<PathAccessRequest>,
    field_name: &'static str,
) -> Option<StoredSessionPath> {
    let request = request?;
    let raw_path = request.path.clone();
    match resolve_session_path(owner, files, request, true) {
        Ok(entry) => Some(entry),
        Err(error) => {
            log::warn!(
                "Skipping invalid session {field_name} path {raw_path} during save: {error}"
            );
            None
        }
    }
}

fn resolve_session_paths(
    owner: &str,
    files: &FileServices,
    requests: Vec<PathAccessRequest>,
    expect_directory: bool,
) -> (Vec<StoredSessionPath>, HashSet<String>) {
    let mut seen = HashSet::new();
    let mut resolved = Vec::with_capacity(requests.len());
    let mut skipped_keys = HashSet::new();
    let kind = if expect_directory {
        "directory"
    } else {
        "file"
    };
    for request in requests {
        let raw_path = request.path.clone();
        match resolve_session_path(owner, files, request, expect_directory) {
            Ok(entry) => {
                if seen.insert(path_key(Path::new(&entry.path))) {
                    resolved.push(entry);
                }
            }
            Err(error) => {
                log::warn!("Skipping invalid session {kind} path {raw_path} during save: {error}");
                skipped_keys.insert(path_key(Path::new(&raw_path)));
                skipped_keys.insert(normalize_session_active_key(&raw_path));
            }
        }
    }
    (resolved, skipped_keys)
}

fn stat_granted_file(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<FileStatInfo> {
    let file = files
        .access
        .resolve_allow_missing(owner, path, grant_id, false, Some(false))?;
    operations::stat_file(&file)
}

#[tauri::command]
pub async fn files_stat(
    path: String,
    grant_id: String,
    window: WebviewWindow,
) -> AppResult<FileStatInfo> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("File stat task", move || {
        let state = app.state::<AppState>();
        stat_granted_file(&owner, &path, &grant_id, &state.files)
    })
    .await
}

const FILE_OPEN_ERROR_CODE: &str = "file-open";

struct RenamedFileGrant {
    old_path: PathBuf,
    new_path: PathBuf,
    granted: Option<GrantedPath>,
}

fn read_only_grant_error() -> AppError {
    AppError::new(crate::error::codes::ACCESS_DENIED, "The grant is read-only")
}

fn is_writable_recent_entry(
    entries: &[crate::files::models::StoredRecentFile],
    resolved: &Path,
) -> bool {
    let target_key = path_key(dunce::simplified(resolved));
    entries.iter().any(|entry| {
        entry.writable && path_key(dunce::simplified(Path::new(&entry.path))) == target_key
    })
}

/// Resolves a target path for explicit user file-management mutations
/// (`files_rename`, `files_delete`). Writable grants pass directly; read-only
/// `GrantSource::Recent` grants are permitted only when `RecentStore` records
/// the canonical path as `writable == true`. All other read-only sources
/// (`Attachment`, `Home`, read-only `Child`, etc.) remain rejected.
fn resolve_user_file_mutation_target(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<PathBuf> {
    let (resolved, writable, source) = files.access.resolve_with_source_allow_missing(
        owner,
        path,
        grant_id,
        false,
        Some(false),
    )?;
    if writable {
        return Ok(resolved);
    }
    if source == GrantSource::Recent {
        let entries = files.recent.list_sync()?;
        if is_writable_recent_entry(&entries, &resolved) {
            return Ok(resolved);
        }
    }
    Err(read_only_grant_error())
}

async fn resolve_user_file_mutation_target_async(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<PathBuf> {
    let (resolved, writable, source) = files.access.resolve_with_source_allow_missing(
        owner,
        path,
        grant_id,
        false,
        Some(false),
    )?;
    if writable {
        return Ok(resolved);
    }
    if source == GrantSource::Recent {
        let entries = files.recent.list().await?;
        if is_writable_recent_entry(&entries, &resolved) {
            return Ok(resolved);
        }
    }
    Err(read_only_grant_error())
}

async fn ensure_user_file_mutation_grant_active(
    owner: &str,
    grant_id: &str,
    expected_path: &Path,
    files: &FileServices,
) -> AppResult<()> {
    let (writable, source) = files.access.ensure_grant_active_with_source(
        owner,
        grant_id,
        expected_path,
        false,
        Some(false),
    )?;
    if writable {
        return Ok(());
    }
    if source == GrantSource::Recent {
        let entries = files.recent.list().await?;
        if is_writable_recent_entry(&entries, expected_path) {
            return Ok(());
        }
    }
    Err(read_only_grant_error())
}

fn resolve_rename_source(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<PathBuf> {
    resolve_user_file_mutation_target(owner, path, grant_id, files)
}

fn compute_rename_lock_target(old_path: &Path, new_name: &str) -> PathBuf {
    let trimmed = new_name.trim();
    if operations::is_valid_file_name(trimmed) {
        if let Some(parent) = old_path.parent() {
            return parent.join(trimmed);
        }
    }
    old_path.to_path_buf()
}

async fn drain_history_before_rename(files: &FileServices, old_path: &Path) {
    files
        .history
        .drain_pending_snapshots_for_path(old_path)
        .await;
}

fn rename_file_with_grant_with_granter(
    owner: &str,
    path: &str,
    grant_id: &str,
    new_name: &str,
    files: &FileServices,
    is_open_elsewhere: impl FnOnce(&Path) -> bool,
    grant_new_path: impl FnOnce(&Path) -> AppResult<GrantedPath>,
) -> AppResult<(FileOperationResult, Option<RenamedFileGrant>)> {
    let old_path = resolve_rename_source(owner, path, grant_id, files)?;
    if is_open_elsewhere(&old_path) {
        return Ok((FileOperationResult::failure(FILE_OPEN_ERROR_CODE), None));
    }
    let (result, new_path) = operations::rename_file(&old_path, new_name)?;
    let Some(new_path) = new_path else {
        return Ok((result, None));
    };

    let granted = match grant_new_path(&new_path) {
        Ok(granted) => Some(granted),
        Err(error) => {
            log::warn!(
                "Failed to grant renamed path {} after renaming from {}: {error}",
                new_path.display(),
                old_path.display()
            );
            None
        }
    };
    if path_key(&old_path) != path_key(&new_path) {
        files.access.revoke_path_all_owners(&old_path);
    }
    Ok((
        result,
        Some(RenamedFileGrant {
            old_path,
            new_path,
            granted,
        }),
    ))
}

fn rename_file_with_grant(
    owner: &str,
    path: &str,
    grant_id: &str,
    new_name: &str,
    files: &FileServices,
    is_open_elsewhere: impl FnOnce(&Path) -> bool,
) -> AppResult<(FileOperationResult, Option<RenamedFileGrant>)> {
    rename_file_with_grant_with_granter(
        owner,
        path,
        grant_id,
        new_name,
        files,
        is_open_elsewhere,
        |new_path| {
            files
                .access
                .grant_existing(owner, new_path, true, GrantSource::CurrentDocument)
        },
    )
}

async fn finalize_rename_result<F, Fut>(
    files: &FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    mut result: FileOperationResult,
    renamed: Option<RenamedFileGrant>,
    grant_recent_entries: F,
) -> FileOperationResult
where
    F: FnOnce(Vec<crate::files::models::StoredRecentFile>) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<RecentFile>>>,
{
    let Some(RenamedFileGrant {
        old_path,
        new_path,
        granted,
    }) = renamed
    else {
        return result;
    };

    crate::documents::converter::evict_prepare_cache_path(&old_path);
    crate::documents::converter::evict_prepare_cache_path(&new_path);
    agent_runtime.evict_attachment_cache_for_path(&old_path);
    agent_runtime.evict_attachment_cache_for_path(&new_path);
    crate::documents::index::evict_document_index_for_path(&old_path);
    crate::documents::index::evict_document_index_for_path(&new_path);

    if let Some(granted) = granted {
        result.path = Some(granted.path);
        result.grant_id = Some(granted.grant_id);
    } else {
        result.grant_id = None;
    }

    let recent = match files.recent.rename(&old_path, &new_path).await {
        Ok(entries) => Some(entries),
        Err(error) => {
            log::warn!(
                "Failed to update recent files after renaming {} to {}: {error}",
                old_path.display(),
                new_path.display()
            );
            None
        }
    };
    if let Err(error) = files.history.move_history(&old_path, &new_path).await {
        log::warn!(
            "Failed to move file history after renaming {} to {}: {error}",
            old_path.display(),
            new_path.display()
        );
    }
    if let Some(entries) = recent {
        match grant_recent_entries(entries).await {
            Ok(granted_recent) => result.recent = Some(granted_recent),
            Err(error) => {
                log::warn!(
                    "Failed to grant recent files after renaming {} to {}: {error}",
                    old_path.display(),
                    new_path.display()
                );
            }
        }
    }
    result
}

async fn rename_granted_file<FOpen, FRename, FRenameFut, FGrant, FGrantFut>(
    old_path: PathBuf,
    new_name: &str,
    files: &FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    is_open_elsewhere: FOpen,
    rename_task: FRename,
    grant_recent_entries: FGrant,
) -> AppResult<FileOperationResult>
where
    FOpen: FnOnce(&Path) -> bool,
    FRename: FnOnce() -> FRenameFut,
    FRenameFut:
        std::future::Future<Output = AppResult<(FileOperationResult, Option<RenamedFileGrant>)>>,
    FGrant: FnOnce(Vec<crate::files::models::StoredRecentFile>) -> FGrantFut,
    FGrantFut: std::future::Future<Output = AppResult<Vec<RecentFile>>>,
{
    if is_open_elsewhere(&old_path) {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }

    let lock_target = compute_rename_lock_target(&old_path, new_name);
    let _path_guards = path_locks::lock_paths_ordered(&old_path, &lock_target).await;

    drain_history_before_rename(files, &old_path).await;

    let (result, renamed) = rename_task().await?;

    Ok(finalize_rename_result(files, agent_runtime, result, renamed, grant_recent_entries).await)
}

fn rename_file_for_state(
    owner: &str,
    path: &str,
    grant_id: &str,
    new_name: &str,
    state: &AppState,
) -> AppResult<(FileOperationResult, Option<RenamedFileGrant>)> {
    let (result, renamed) =
        rename_file_with_grant(owner, path, grant_id, new_name, &state.files, |p| {
            state.is_file_open_in_other_window(owner, p)
        })?;
    if let Some(ref info) = renamed {
        state.migrate_window_renamed_file(owner, &info.old_path, info.granted.as_ref());
    }
    Ok((result, renamed))
}

#[tauri::command]
pub async fn files_rename(
    path: String,
    grant_id: String,
    new_name: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<FileOperationResult> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    let path_for_resolve = path.clone();
    let grant_for_resolve = grant_id.clone();
    let owner_for_resolve = owner.clone();
    let old_path = run_blocking_file_task("File rename resolve task", move || {
        let state = app.state::<AppState>();
        resolve_rename_source(
            &owner_for_resolve,
            &path_for_resolve,
            &grant_for_resolve,
            &state.files,
        )
    })
    .await?;

    let owner_for_check = owner.clone();
    let new_name_for_task = new_name.clone();
    let app_for_rename = window.app_handle().clone();
    rename_granted_file(
        old_path,
        &new_name,
        &state.files,
        &state.agent_runtime,
        |p| state.is_file_open_in_other_window(&owner_for_check, p),
        || async move {
            run_blocking_file_task("File rename task", move || {
                let state = app_for_rename.state::<AppState>();
                rename_file_for_state(&owner, &path, &grant_id, &new_name_for_task, &state)
            })
            .await
        },
        |entries| grant_recent_async(&window, entries),
    )
    .await
}

fn resolve_delete_target(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<PathBuf> {
    resolve_user_file_mutation_target(owner, path, grant_id, files)
}

fn delete_file_with_resolve(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
    is_open_elsewhere: impl FnOnce(&Path) -> bool,
) -> AppResult<(PathBuf, FileOperationResult)> {
    let file = resolve_delete_target(owner, path, grant_id, files)?;
    if is_open_elsewhere(&file) {
        return Ok((file, FileOperationResult::failure(FILE_OPEN_ERROR_CODE)));
    }
    let result = operations::trash_file(&file)?;
    Ok((file, result))
}

#[cfg(test)]
async fn delete_granted_file<FOpen, FTrash, FTrashFut, FGrant, FGrantFut>(
    owner: &str,
    file: PathBuf,
    files: &FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    is_open_elsewhere: FOpen,
    trash_task: FTrash,
    grant_recent_entries: FGrant,
) -> AppResult<FileOperationResult>
where
    FOpen: FnOnce(&Path) -> bool,
    FTrash: FnOnce() -> FTrashFut,
    FTrashFut: std::future::Future<Output = AppResult<(PathBuf, FileOperationResult)>>,
    FGrant: FnOnce(Vec<crate::files::models::StoredRecentFile>) -> FGrantFut,
    FGrantFut: std::future::Future<Output = AppResult<Vec<RecentFile>>>,
{
    if is_open_elsewhere(&file) {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }

    let path_lock = path_locks::path_lock(&file);
    let _path_guard = path_lock.lock().await;
    files.history.drain_pending_snapshots_for_path(&file).await;

    let (deleted_file, result) = trash_task().await?;
    Ok(finalize_delete_result(
        owner,
        files,
        agent_runtime,
        &deleted_file,
        result,
        grant_recent_entries,
    )
    .await)
}

async fn finalize_delete_result<F, Fut>(
    _owner: &str,
    files: &FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    file: &Path,
    mut result: FileOperationResult,
    grant_recent_entries: F,
) -> FileOperationResult
where
    F: FnOnce(Vec<crate::files::models::StoredRecentFile>) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<RecentFile>>>,
{
    if result.success {
        files.access.revoke_path_all_owners(file);
        crate::documents::converter::evict_prepare_cache_path(file);
        agent_runtime.evict_attachment_cache_for_path(file);
        crate::documents::index::evict_document_index_for_path(file);
        let recent = match files.recent.remove(file).await {
            Ok(entries) => Some(entries),
            Err(error) => {
                log::warn!(
                    "Failed to update recent files after deleting {}: {error}",
                    file.display()
                );
                None
            }
        };
        if let Err(error) = files.history.delete_history(file).await {
            log::warn!(
                "Failed to delete file history after deleting {}: {error}",
                file.display()
            );
        }
        if let Some(entries) = recent {
            match grant_recent_entries(entries).await {
                Ok(granted_recent) => result.recent = Some(granted_recent),
                Err(error) => {
                    log::warn!(
                        "Failed to grant recent files after deleting {}: {error}",
                        file.display()
                    );
                }
            }
        }
    }
    result
}

#[tauri::command]
pub async fn files_delete(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<FileOperationResult> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    let path_for_resolve = path.clone();
    let grant_for_resolve = grant_id.clone();
    let owner_for_resolve = owner.clone();
    let file = run_blocking_file_task("File delete resolve task", move || {
        let state = app.state::<AppState>();
        resolve_delete_target(
            &owner_for_resolve,
            &path_for_resolve,
            &grant_for_resolve,
            &state.files,
        )
    })
    .await?;

    let owner_for_check = owner.clone();
    let app_for_delete = window.app_handle().clone();
    let path_lock = path_locks::path_lock(&file);
    let _path_guard = path_lock.lock().await;
    state
        .files
        .history
        .drain_pending_snapshots_for_path(&file)
        .await;
    let (deleted_file, result) = run_blocking_file_task("File delete task", move || {
        let state = app_for_delete.state::<AppState>();
        delete_file_with_resolve(&owner, &path, &grant_id, &state.files, |p| {
            state.is_file_open_in_other_window(&owner_for_check, p)
        })
    })
    .await?;

    Ok(finalize_delete_result(
        window.label(),
        &state.files,
        &state.agent_runtime,
        &deleted_file,
        result,
        |entries| grant_recent_async(&window, entries),
    )
    .await)
}

#[tauri::command]
pub async fn files_show_in_folder(
    path: String,
    grant_id: String,
    window: WebviewWindow,
) -> AppResult<FileOperationResult> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("Show in folder task", move || {
        let state = app.state::<AppState>();
        let file = state
            .files
            .access
            .resolve(&owner, &path, &grant_id, false, Some(false))?;
        operations::show_in_folder(&file)?;
        Ok(FileOperationResult {
            success: true,
            error_code: None,
            path: None,
            grant_id: None,
            recent: None,
            history_warning: None,
        })
    })
    .await
}

async fn remove_recent_granted_file(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<Vec<crate::files::models::StoredRecentFile>> {
    let file = files
        .access
        .resolve_allow_missing(owner, path, grant_id, false, Some(false))?;
    files.recent.remove(&file).await
}

#[tauri::command]
pub async fn files_remove_recent(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<RecentFile>> {
    let recent = remove_recent_granted_file(window.label(), &path, &grant_id, &state.files).await?;
    grant_recent_async(&window, recent).await
}

const MAX_CLIPBOARD_FILES: usize = 256;
const CLIPBOARD_SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(5);

fn validate_clipboard_file_count(files: &[PathAccessRequest]) -> AppResult<()> {
    if files.is_empty() {
        return Err(AppError::invalid("At least one file is required"));
    }
    if files.len() > MAX_CLIPBOARD_FILES {
        return Err(AppError::invalid(format!(
            "At most {MAX_CLIPBOARD_FILES} files can be copied to the clipboard at once"
        )));
    }
    Ok(())
}

fn resolve_clipboard_paths(
    owner: &str,
    files: Vec<PathAccessRequest>,
    access: &AccessRegistry,
) -> AppResult<Vec<String>> {
    validate_clipboard_file_count(&files)?;
    let mut display = Vec::with_capacity(files.len());
    for request in files {
        let resolved =
            access.resolve(owner, &request.path, &request.grant_id, false, Some(false))?;
        display.push(dunce::simplified(&resolved).to_string_lossy().into_owned());
    }
    Ok(display)
}

async fn run_clipboard_command_with_timeout(mut command: Command, timeout: Duration) -> bool {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            log::warn!("Clipboard subprocess failed to spawn: {error}");
            return false;
        }
    };
    match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(status)) => status.success(),
        Ok(Err(error)) => {
            log::warn!("Clipboard subprocess failed to wait: {error}");
            false
        }
        Err(_) => {
            log::warn!(
                "Clipboard subprocess timed out after {:?}; terminating child and falling back to text clipboard",
                timeout
            );
            let _ = child.kill().await;
            false
        }
    }
}

#[tauri::command]
pub async fn files_copy_to_clipboard(
    files: Vec<PathAccessRequest>,
    window: WebviewWindow,
) -> AppResult<ClipboardResult> {
    validate_clipboard_file_count(&files)?;
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    let display = run_blocking_file_task("Clipboard resolve task", move || {
        let state = app.state::<AppState>();
        resolve_clipboard_paths(&owner, files, &state.files.access)
    })
    .await?;

    if cfg!(target_os = "windows") {
        let json = serde_json::to_string(&display)?;
        let mut powershell = Command::new("powershell.exe");
        powershell
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$paths=@(ConvertFrom-Json -InputObject $env:WAE_FILES_JSON); Set-Clipboard -LiteralPath $paths",
            ])
            .env("WAE_FILES_JSON", json);
        #[cfg(windows)]
        powershell.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        if run_clipboard_command_with_timeout(powershell, CLIPBOARD_SUBPROCESS_TIMEOUT).await {
            return Ok(ClipboardResult {
                success: true,
                method: "file",
            });
        }
    } else if cfg!(target_os = "macos") {
        let clipboard_env = build_macos_clipboard_env(&display)?;
        let mut osascript = Command::new("osascript");
        osascript
            .args(MACOS_CLIPBOARD_APPLESCRIPT)
            .envs(clipboard_env);
        if run_clipboard_command_with_timeout(osascript, CLIPBOARD_SUBPROCESS_TIMEOUT).await {
            return Ok(ClipboardResult {
                success: true,
                method: "file",
            });
        }
    }

    let text = display.join("\n");
    tokio::task::spawn_blocking(move || {
        let mut clipboard = arboard::Clipboard::new().map_err(|error| {
            AppError::new(crate::error::codes::CLIPBOARD_FAILED, error.to_string())
        })?;
        clipboard.set_text(text).map_err(|error| {
            AppError::new(crate::error::codes::CLIPBOARD_FAILED, error.to_string())
        })
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))??;
    Ok(ClipboardResult {
        success: true,
        method: "path",
    })
}

const MACOS_CLIPBOARD_APPLESCRIPT: &[&str] = &[
    "-e",
    "set fileCount to (system attribute \"WAE_FILE_COUNT\") as integer",
    "-e",
    "set fileList to {}",
    "-e",
    "repeat with i from 0 to (fileCount - 1)",
    "-e",
    "set rawPath to system attribute (\"WAE_FILE_\" & i)",
    "-e",
    "if rawPath is not \"\" then set end of fileList to POSIX file rawPath",
    "-e",
    "end repeat",
    "-e",
    "set the clipboard to fileList",
];

fn build_macos_clipboard_env(paths: &[String]) -> AppResult<Vec<(String, String)>> {
    let mut env = Vec::with_capacity(paths.len() + 1);
    env.push(("WAE_FILE_COUNT".to_owned(), paths.len().to_string()));
    for (index, path) in paths.iter().enumerate() {
        if path.contains('\0') {
            return Err(AppError::new(
                crate::error::codes::INVALID_PATH,
                "Clipboard file path contains a NUL byte",
            ));
        }
        env.push((format!("WAE_FILE_{index}"), path.clone()));
    }
    Ok(env)
}

async fn list_history_for_granted_file(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<Vec<FileVersion>> {
    let file = files
        .access
        .resolve_allow_missing(owner, path, grant_id, false, Some(false))?;
    files.history.list(&file).await
}

#[tauri::command]
pub async fn files_history_list(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<FileVersion>> {
    list_history_for_granted_file(window.label(), &path, &grant_id, &state.files).await
}

struct RestoreHistoryRequest<'a> {
    owner: &'a str,
    path: &'a str,
    grant_id: &'a str,
    version_id: &'a str,
}

async fn restore_file_history_for_owner_with_notifier(
    request: RestoreHistoryRequest<'_>,
    files: &FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    is_open_elsewhere: impl Fn(&Path) -> bool,
    notify_peers: impl FnOnce(&Path),
) -> AppResult<FileOperationResult> {
    let file = resolve_user_file_mutation_target_async(
        request.owner,
        request.path,
        request.grant_id,
        files,
    )
    .await?;
    if is_open_elsewhere(&file) {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }
    let path_lock = path_locks::path_lock(&file);
    let _path_guard = path_lock.lock_owned().await;
    ensure_user_file_mutation_grant_active(request.owner, request.grant_id, &file, files).await?;
    if is_open_elsewhere(&file) {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }
    let outcome = files.history.restore(&file, request.version_id).await?;
    if outcome.restored {
        crate::documents::converter::evict_prepare_cache_path(&file);
        agent_runtime.evict_attachment_cache_for_path(&file);
        crate::documents::index::evict_document_index_for_path(&file);
    }
    drop(_path_guard);
    if outcome.restored {
        notify_peers(&file);
    }
    Ok(if outcome.restored {
        FileOperationResult {
            success: true,
            error_code: None,
            path: None,
            grant_id: None,
            recent: None,
            history_warning: outcome.history_warning,
        }
    } else {
        FileOperationResult::failure("not-found")
    })
}

#[cfg(test)]
async fn restore_file_history_for_owner(
    owner: &str,
    path: &str,
    grant_id: &str,
    version_id: &str,
    files: &FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    is_open_elsewhere: impl Fn(&Path) -> bool,
) -> AppResult<FileOperationResult> {
    restore_file_history_for_owner_with_notifier(
        RestoreHistoryRequest {
            owner,
            path,
            grant_id,
            version_id,
        },
        files,
        agent_runtime,
        is_open_elsewhere,
        |_| {},
    )
    .await
}

#[tauri::command]
pub async fn files_history_restore(
    path: String,
    grant_id: String,
    version_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<FileOperationResult> {
    let owner = window.label();
    restore_file_history_for_owner_with_notifier(
        RestoreHistoryRequest {
            owner,
            path: &path,
            grant_id: &grant_id,
            version_id: &version_id,
        },
        &state.files,
        &state.agent_runtime,
        |p| state.is_file_open_in_other_window(owner, p),
        |restored_path| {
            state.notify_peer_windows_by_path(&window, restored_path, "history-restore", None);
        },
    )
    .await
}

#[tauri::command]
pub async fn files_select_folder(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Option<GrantedPath>> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    let selected = tauri::async_runtime::spawn_blocking(move || dialogs::select_folder(&app))
        .await
        .map_err(|error| AppError::internal(format!("Folder dialog failed: {error}")))??;
    selected
        .map(|path| {
            state
                .files
                .access
                .grant_existing(&owner, &path, true, GrantSource::Dialog)
        })
        .transpose()
}

#[tauri::command]
pub async fn files_select_file(
    window: WebviewWindow,
    kind: Option<FileDialogKind>,
    state: State<'_, AppState>,
) -> AppResult<Option<GrantedPath>> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialogs::select_file(&app, kind.unwrap_or(FileDialogKind::All))
    })
    .await
    .map_err(|error| AppError::internal(format!("File dialog failed: {error}")))??;
    selected
        .map(|path| {
            ensure_file_can_be_opened(&path)?;
            state
                .files
                .access
                .grant_existing(&owner, &path, true, GrantSource::Dialog)
        })
        .transpose()
}

#[tauri::command]
pub async fn files_select_attachments(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<GrantedPath>> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    let mut seen = HashSet::new();
    let selected = tauri::async_runtime::spawn_blocking(move || dialogs::select_attachments(&app))
        .await
        .map_err(|error| AppError::internal(format!("Attachment dialog failed: {error}")))??
        .into_iter()
        .filter(|path| seen.insert(path_key(path)))
        .collect::<Vec<_>>();
    for path in &selected {
        ensure_file_can_be_opened(path)?;
    }
    selected
        .into_iter()
        .map(|path| {
            state
                .files
                .access
                .grant_existing(&owner, &path, false, GrantSource::Attachment)
        })
        .collect()
}

#[tauri::command]
pub async fn files_select_save_file(
    window: WebviewWindow,
    default_name: Option<String>,
    filters: Option<Vec<SaveFileFilter>>,
    state: State<'_, AppState>,
) -> AppResult<Option<GrantedPath>> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialogs::select_save_file(&app, default_name.as_deref(), filters.as_deref())
    })
    .await
    .map_err(|error| AppError::internal(format!("Save dialog failed: {error}")))??;
    selected
        .map(|path| state.files.access.grant_save_target(&owner, &path))
        .transpose()
}

async fn grant_recent_async(
    window: &WebviewWindow,
    entries: Vec<crate::files::models::StoredRecentFile>,
) -> AppResult<Vec<RecentFile>> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        grant_recent(&owner, &state.files, entries)
    })
    .await
    .map_err(|error| AppError::internal(format!("Recent files grant task failed: {error}")))
}

fn grant_recent(
    owner: &str,
    files: &FileServices,
    entries: Vec<crate::files::models::StoredRecentFile>,
) -> Vec<RecentFile> {
    entries
        .into_iter()
        .filter_map(|entry| {
            ensure_file_can_be_opened(Path::new(&entry.path)).ok()?;
            // Recent entries are minted read-only here: the recent list is for
            // browsing/previewing. Editing/saving a file goes through `files_open`,
            // which independently mints a scoped writable CurrentDocument grant for
            // that one file. Mirroring the persisted `entry.writable` into the list
            // would silently hand the renderer a write/delete capability for every
            // recently opened file without an explicit open gesture in this session.
            let grant = files
                .access
                .grant_existing(owner, Path::new(&entry.path), false, GrantSource::Recent)
                .ok()?;
            Some(RecentFile {
                path: grant.path,
                grant_id: grant.grant_id,
                name: entry.name,
                opened_at: entry.opened_at,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_paths_require_a_live_grant_with_the_expected_kind() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let directory = temp.path().join("workspace");
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("document.txt");
        std::fs::write(&file, "content").unwrap();
        let services = FileServices::new(data, temp.path().to_path_buf()).unwrap();

        let directory_grant = services
            .access
            .grant_existing("main", &directory, true, GrantSource::Dialog)
            .unwrap();
        let stored = resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: directory_grant.path,
                grant_id: directory_grant.grant_id,
            },
            true,
        )
        .unwrap();
        assert!(stored.writable);

        let file_grant = services
            .access
            .grant_existing("main", &file, true, GrantSource::Dialog)
            .unwrap();
        let wrong_kind = resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: file_grant.path.clone(),
                grant_id: file_grant.grant_id.clone(),
            },
            true,
        )
        .unwrap_err();
        assert_eq!(wrong_kind.code, "invalid-path");

        services.access.revoke("main", &file_grant.grant_id);
        let revoked = resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: file_grant.path,
                grant_id: file_grant.grant_id,
            },
            false,
        )
        .unwrap_err();
        assert_eq!(revoked.code, "access-denied");
    }

    #[test]
    fn session_restore_skips_paths_that_no_longer_exist() {
        let temp = tempfile::tempdir().unwrap();
        let services =
            FileServices::new(temp.path().join("data"), temp.path().to_path_buf()).unwrap();
        let missing = StoredSessionPath {
            path: temp
                .path()
                .join("missing.txt")
                .to_string_lossy()
                .into_owned(),
            writable: true,
        };

        let restored = restore_session_path("main", &services, Some(&missing), false);
        assert!(restored.0.is_none());
        assert!(restored.1.is_none());
    }

    #[test]
    fn session_restore_skips_executable_files() {
        let temp = tempfile::tempdir().unwrap();
        let services =
            FileServices::new(temp.path().join("data"), temp.path().to_path_buf()).unwrap();
        let executable = temp.path().join("payload.EXE");
        std::fs::write(&executable, b"payload").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let stored = StoredSessionPath {
            path: executable.to_string_lossy().into_owned(),
            writable: true,
        };

        let restored = restore_session_path("main", &services, Some(&stored), false);
        assert!(restored.0.is_none());
        assert!(restored.1.is_none());
    }

    #[test]
    fn binary_ipc_limit_accepts_exact_size_and_rejects_larger_payloads() {
        assert!(validate_binary_ipc_size(MAX_BINARY_IPC_BYTES).is_ok());
        let error = validate_binary_ipc_size(MAX_BINARY_IPC_BYTES + 1).unwrap_err();
        assert_eq!(error.code, "file-too-large");
        assert_eq!(
            error.details.as_ref().unwrap()["limitBytes"],
            MAX_BINARY_IPC_BYTES
        );
    }

    #[test]
    fn binary_reader_rejects_oversized_sparse_file_before_allocating_it() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("oversized.bin");
        File::create(&path)
            .unwrap()
            .set_len(MAX_BINARY_IPC_BYTES + 1)
            .unwrap();

        let error = read_binary_limited(&path).unwrap_err();
        assert_eq!(error.code, "file-too-large");
    }

    #[test]
    fn binary_reader_returns_small_files_without_transforming_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("document.bin");
        let expected = b"\0WAE binary\xff";
        std::fs::write(&path, expected).unwrap();

        assert_eq!(read_binary_limited(&path).unwrap(), expected);
    }

    #[test]
    fn binary_reader_rejects_executable_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("tool.exe");
        std::fs::write(&path, b"MZ").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let error = read_binary_limited(&path).unwrap_err();
        assert_eq!(error.code, "executable-file-blocked");
    }

    #[test]
    fn files_open_rejects_readonly_attachment_grant_but_allows_recent_and_child() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("docs");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("notes.txt");
        std::fs::write(&file, b"hello").unwrap();
        let access = crate::files::access::AccessRegistry::default();

        let attachment = access
            .grant_existing("main", &file, false, GrantSource::Attachment)
            .unwrap();
        let error = resolve_open_target(&access, "main", &attachment.path, &attachment.grant_id)
            .unwrap_err();
        assert_eq!(error.code, "access-denied");
        assert_eq!(
            access
                .resolve(
                    "main",
                    &attachment.path,
                    &attachment.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            "access-denied"
        );

        let recent = access
            .grant_existing("main", &file, false, GrantSource::Recent)
            .unwrap();
        assert!(resolve_open_target(&access, "main", &recent.path, &recent.grant_id).is_ok());

        let home = access
            .grant_existing("main", &folder, false, GrantSource::Home)
            .unwrap();
        let child = access
            .grant_child("main", &home.grant_id, &folder, &file)
            .unwrap();
        assert!(resolve_open_target(&access, "main", &child.path, &child.grant_id).is_ok());
    }

    #[tokio::test]
    async fn five_hundred_open_cycles_bound_grants_and_keep_recent_readonly() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();

        let mut files = Vec::new();
        for i in 0..25 {
            let file = workspace.join(format!("file-{i}.txt"));
            std::fs::write(&file, format!("content {i}")).unwrap();
            files.push(file);
        }

        let mut first_recent_id = None;
        for cycle in 0..500 {
            let file = &files[cycle % files.len()];
            let _current = services
                .access
                .grant_existing("main", file, true, GrantSource::CurrentDocument)
                .unwrap();
            let recent_entries = services.recent.add(file, true).await.unwrap();
            let granted_recent = grant_recent("main", &services, recent_entries);
            assert!(!granted_recent.is_empty());
            if cycle == 25 {
                first_recent_id = Some((
                    granted_recent[0].path.clone(),
                    granted_recent[0].grant_id.clone(),
                ));
            }
            if let Some((ref expected_path, ref expected_id)) = first_recent_id {
                if let Some(found) = granted_recent.iter().find(|r| &r.path == expected_path) {
                    assert_eq!(
                        &found.grant_id, expected_id,
                        "repeated recent grants must reuse existing UUIDs"
                    );
                }
            }
            // Verify recent grants remain strictly read-only.
            let sample = &granted_recent[0];
            assert_eq!(
                services
                    .access
                    .resolve("main", &sample.path, &sample.grant_id, true, Some(false))
                    .unwrap_err()
                    .code,
                "access-denied"
            );
        }

        // Across 500 open cycles over 25 files (which previously leaked 500 * 21 = 10,500 grants),
        // grant counts stay strictly bounded to at most 25 CurrentDocument + 25 Recent = 50.
        assert!(
            services.access.owner_grant_count("main") <= 50,
            "expected <= 50 grants after 500 open cycles, got {}",
            services.access.owner_grant_count("main")
        );
    }

    #[test]
    fn all_file_commands_are_async() {
        let source = include_str!("files.rs");
        let prod_source = source.split("\nmod tests {").next().unwrap_or(source);
        let mut command_count = 0usize;
        let mut sync_commands = Vec::new();
        let mut expecting_command_fn = false;

        for line in prod_source.lines() {
            let trimmed = line.trim();
            if trimmed == "#[tauri::command]" {
                expecting_command_fn = true;
                continue;
            }
            if !expecting_command_fn || trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if trimmed.starts_with("pub async fn ") {
                command_count += 1;
            } else if trimmed.starts_with("pub fn ") {
                command_count += 1;
                sync_commands.push(trimmed.to_owned());
            }
            expecting_command_fn = false;
        }

        assert!(
            command_count >= 20,
            "expected at least 20 #[tauri::command] handlers in files.rs, found {command_count}"
        );
        assert!(
            sync_commands.is_empty(),
            "found synchronous #[tauri::command] handlers in files.rs: {sync_commands:?}"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn blocking_file_helpers_offloaded_via_spawn_blocking_do_not_stall_single_threaded_runtime(
    ) {
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(workspace.join("notes.txt"), "hello").unwrap();

        let services = Arc::new(
            FileServices::new(temp.path().join("data"), temp.path().to_path_buf()).unwrap(),
        );
        let dir_grant = services
            .access
            .grant_existing("main", &workspace, false, GrantSource::Home)
            .unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let services_for_task = Arc::clone(&services);
        let path = dir_grant.path.clone();
        let grant_id = dir_grant.grant_id.clone();

        let blocking_handle = tokio::spawn(async move {
            run_blocking_file_task("Test file list task", move || {
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                list_files_in_dir("main", &path, &grant_id, &services_for_task)
            })
            .await
        });

        let sibling_handle = tokio::spawn(async move {
            while started_rx.try_recv().is_err() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
            release_tx.send(()).unwrap();
            true
        });

        let (list_result, sibling_result) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(blocking_handle, sibling_handle)
        })
        .await
        .expect("single-threaded Tokio runtime stalled while blocking file helper was running");

        assert!(sibling_result.unwrap());
        let entries = list_result.unwrap().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "notes.txt");
    }

    fn assert_no_leaked_tmp_files(root: &Path) {
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".tmp"))
                {
                    panic!("leaked temporary file: {}", path.display());
                }
            }
        }
    }

    #[test]
    fn session_save_rejects_attachment_and_startup_but_allows_save_dialog_and_workspace_grants() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("workspace");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("document.txt");
        std::fs::write(&file, "content").unwrap();
        let services =
            FileServices::new(temp.path().join("data"), temp.path().to_path_buf()).unwrap();

        let attachment = services
            .access
            .grant_existing("main", &file, false, GrantSource::Attachment)
            .unwrap();
        let att_err = resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: attachment.path,
                grant_id: attachment.grant_id,
            },
            false,
        )
        .unwrap_err();
        assert_eq!(att_err.code, crate::error::codes::ACCESS_DENIED);

        let startup = services
            .access
            .grant_existing("main", &file, false, GrantSource::Startup)
            .unwrap();
        let startup_err = resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: startup.path,
                grant_id: startup.grant_id,
            },
            false,
        )
        .unwrap_err();
        assert_eq!(startup_err.code, crate::error::codes::ACCESS_DENIED);

        // SaveDialog must stay persistable so Save As / .doc->.docx tabs survive session saves.
        let save_dialog = services.access.grant_save_target("main", &file).unwrap();
        assert!(resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: save_dialog.path,
                grant_id: save_dialog.grant_id,
            },
            false,
        )
        .is_ok());

        let home = services
            .access
            .grant_existing("main", &folder, false, GrantSource::Home)
            .unwrap();
        assert!(resolve_session_path(
            "main",
            &services,
            PathAccessRequest {
                path: home.path.clone(),
                grant_id: home.grant_id.clone(),
            },
            true,
        )
        .is_ok());

        let child = services
            .access
            .grant_child("main", &home.grant_id, &folder, &file)
            .unwrap();
        for grant in [
            services
                .access
                .grant_existing("main", &file, true, GrantSource::Dialog)
                .unwrap(),
            services
                .access
                .grant_existing("main", &file, true, GrantSource::CurrentDocument)
                .unwrap(),
            services
                .access
                .grant_existing("main", &file, false, GrantSource::Recent)
                .unwrap(),
            child,
            services
                .access
                .grant_existing("main", &file, true, GrantSource::Session)
                .unwrap(),
        ] {
            assert!(resolve_session_path(
                "main",
                &services,
                PathAccessRequest {
                    path: grant.path,
                    grant_id: grant.grant_id,
                },
                false,
            )
            .is_ok());
        }
    }

    #[test]
    fn d06_commands_files_session_active_file_mismatch_and_offline_wipe() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        let nested = workspace.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let online_file = workspace.join("document.txt");
        std::fs::write(&online_file, "online content").unwrap();
        let services = FileServices::new(data.clone(), temp.path().to_path_buf()).unwrap();

        let file_grant = services
            .access
            .grant_existing("main", &online_file, true, GrantSource::Dialog)
            .unwrap();
        let non_canonical_active = nested
            .join("..")
            .join("document.txt")
            .to_string_lossy()
            .into_owned();
        assert_ne!(non_canonical_active, file_grant.path);

        save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: None,
                current_directory: None,
                recent_directories: Vec::new(),
                open_files: vec![PathAccessRequest {
                    path: file_grant.path.clone(),
                    grant_id: file_grant.grant_id.clone(),
                }],
                active_file: Some(non_canonical_active),
            },
        )
        .unwrap();
        let saved = services.session.load().unwrap();
        assert_eq!(saved.active_file.as_deref(), Some(file_grant.path.as_str()));

        let other_file = workspace.join("not-open.txt");
        std::fs::write(&other_file, "other").unwrap();
        let err = save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: None,
                current_directory: None,
                recent_directories: Vec::new(),
                open_files: vec![PathAccessRequest {
                    path: file_grant.path.clone(),
                    grant_id: file_grant.grant_id.clone(),
                }],
                active_file: Some(other_file.to_string_lossy().into_owned()),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid-argument");

        let offline_dir = StoredSessionPath {
            path: temp
                .path()
                .join("detached-volume")
                .to_string_lossy()
                .into_owned(),
            writable: true,
        };
        let offline_file = StoredSessionPath {
            path: temp
                .path()
                .join("detached-volume")
                .join("offline.txt")
                .to_string_lossy()
                .into_owned(),
            writable: true,
        };
        let persisted = StoredFileSession {
            main_directory: Some(offline_dir.clone()),
            current_directory: None,
            recent_directories: vec![offline_dir],
            open_files: vec![
                StoredSessionPath {
                    path: file_grant.path.clone(),
                    writable: true,
                },
                offline_file.clone(),
            ],
            active_file: Some(offline_file.path.clone()),
        };
        services.session.save(&persisted).unwrap();
        let raw_before = std::fs::read(data.join("file-session.json")).unwrap();

        let snapshot = load_file_session("main", &services).unwrap();
        assert!(snapshot.main_directory.is_none());
        assert!(snapshot.recent_directories.is_empty());
        assert_eq!(snapshot.open_files.len(), 1);
        assert_eq!(snapshot.open_files[0].path, file_grant.path);
        assert_eq!(
            snapshot.active_file.as_deref(),
            Some(file_grant.path.as_str())
        );

        let raw_after = std::fs::read(data.join("file-session.json")).unwrap();
        assert_eq!(
            raw_after, raw_before,
            "load_file_session must not overwrite file-session.json or erase offline entries"
        );
        assert_eq!(services.session.load().unwrap(), persisted);
        assert_no_leaked_tmp_files(&data);
    }

    #[tokio::test]
    async fn deleted_granted_file_allows_stat_history_and_recent_cleanup_but_rejects_open() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = workspace.join("draft.txt");
        std::fs::write(&file, "v1 content").unwrap();

        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();
        let canonical = std::fs::canonicalize(&file).unwrap();

        assert!(services.history.snapshot(&canonical, true).await.unwrap());
        let stored_recent = services.recent.add(&canonical, true).await.unwrap();
        let recent_grants = grant_recent("main", &services, stored_recent);
        let recent_entry = &recent_grants[0];

        std::fs::remove_file(&file).unwrap();

        let stat = stat_granted_file(
            "main",
            &recent_entry.path,
            &recent_entry.grant_id,
            &services,
        )
        .unwrap();
        assert!(!stat.exists);
        assert_eq!(stat.size, 0);
        assert_eq!(stat.extension, ".txt");

        let versions = list_history_for_granted_file(
            "main",
            &recent_entry.path,
            &recent_entry.grant_id,
            &services,
        )
        .await
        .unwrap();
        assert_eq!(versions.len(), 1);

        let remaining_recent = remove_recent_granted_file(
            "main",
            &recent_entry.path,
            &recent_entry.grant_id,
            &services,
        )
        .await
        .unwrap();
        assert!(remaining_recent.is_empty());

        let open_err = resolve_open_target(
            &services.access,
            "main",
            &recent_entry.path,
            &recent_entry.grant_id,
        )
        .unwrap_err();
        assert_eq!(open_err.code, crate::error::codes::IO_ERROR);
    }

    #[tokio::test]
    async fn files_rename_drains_pending_history_and_decouples_metadata_errors() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let old_file = workspace.join("before.txt");
        std::fs::write(&old_file, b"initial draft").unwrap();

        let services = FileServices::new(data.clone(), workspace.clone()).unwrap();
        let grant = services
            .access
            .grant_existing("main", &old_file, true, GrantSource::CurrentDocument)
            .unwrap();
        let canonical_old = services
            .access
            .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
            .unwrap();

        services.history.snapshot_background(&canonical_old);
        drain_history_before_rename(&services, &canonical_old).await;

        let (result, renamed) = rename_file_with_grant(
            "main",
            &grant.path,
            &grant.grant_id,
            "after.txt",
            &services,
            |_| false,
        )
        .unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();
        let final_result =
            finalize_rename_result(&services, &runtime, result, renamed, |entries| async {
                Ok(grant_recent("main", &services, entries))
            })
            .await;
        assert!(final_result.success);
        let after_path = final_result.path.clone().unwrap();
        let after_grant_id = final_result.grant_id.clone().unwrap();
        let canonical_after = services
            .access
            .resolve("main", &after_path, &after_grant_id, true, Some(false))
            .unwrap();
        assert_eq!(
            services.history.list(&canonical_after).await.unwrap().len(),
            1
        );

        // Corrupt recent-files.json with unsupported version so recent.rename fails on all OSes (even Unix root).
        std::fs::write(
            data.join("recent-files.json"),
            br#"{"version":999,"entries":[]}"#,
        )
        .unwrap();
        let (result, renamed) = rename_file_with_grant(
            "main",
            &after_path,
            &after_grant_id,
            "final.txt",
            &services,
            |_| false,
        )
        .unwrap();
        let degraded = finalize_rename_result(&services, &runtime, result, renamed, |_| async {
            Err(AppError::internal("simulated recent grant task failure"))
        })
        .await;
        assert!(degraded.success);
        assert!(degraded.path.is_some());
        assert!(degraded.grant_id.is_some());
        assert!(degraded.recent.is_none());
        assert_no_leaked_tmp_files(&data);
    }

    #[tokio::test]
    async fn delete_revokes_grant_and_succeeds_when_metadata_writes_fail() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let target = workspace.join("obsolete.txt");
        std::fs::write(&target, "to be deleted").unwrap();

        let services = FileServices::new(data.clone(), workspace.clone()).unwrap();
        let grant = services
            .access
            .grant_existing("main", &target, true, GrantSource::CurrentDocument)
            .unwrap();
        services.recent.add(&target, true).await.unwrap();
        assert!(services.history.snapshot(&target, true).await.unwrap());

        std::fs::write(
            data.join("recent-files.json"),
            br#"{"version":999,"entries":[]}"#,
        )
        .unwrap();

        let (file, result) =
            delete_file_with_resolve("main", &grant.path, &grant.grant_id, &services, |_| false)
                .unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();
        let final_result = finalize_delete_result(
            "main",
            &services,
            &runtime,
            &file,
            result,
            |entries| async { Ok(grant_recent("main", &services, entries)) },
        )
        .await;

        assert!(final_result.success);
        assert!(!target.exists());
        assert!(final_result.recent.is_none());
        assert_eq!(
            services
                .access
                .resolve("main", &grant.path, &grant.grant_id, false, Some(false))
                .unwrap_err()
                .code,
            "access-denied"
        );
    }

    #[tokio::test]
    async fn file_mutations_evict_prepare_cache_on_rename_delete_and_history_restore() {
        use crate::documents::converter::{
            cached_bytes_for_path, global_cache_test_lock, prepare_presentation_with_metadata,
            prepare_spreadsheet,
        };

        let _cache_guard = global_cache_test_lock().lock().await;
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();

        // 1. Rename evicts both old_path and new_path.
        let old_file = workspace.join("before-rename.xlsx");
        let new_file = workspace.join("after-rename.xlsx");
        let old_payload = vec![b'1'; 2048];
        let new_payload = vec![b'2'; 2048];
        tokio::fs::write(&old_file, &old_payload).await.unwrap();
        tokio::fs::write(&new_file, &new_payload).await.unwrap();
        let old_canonical = tokio::fs::canonicalize(&old_file).await.unwrap();
        let new_canonical = tokio::fs::canonicalize(&new_file).await.unwrap();
        let _ = prepare_spreadsheet(&old_canonical).await.unwrap();
        let _ = prepare_spreadsheet(&new_canonical).await.unwrap();
        assert_eq!(cached_bytes_for_path(&old_canonical), old_payload.len());
        assert_eq!(cached_bytes_for_path(&new_canonical), new_payload.len());

        let old_grant = services
            .access
            .grant_existing("main", &old_canonical, true, GrantSource::CurrentDocument)
            .unwrap();
        tokio::fs::remove_file(&new_canonical).await.unwrap();
        let (result, renamed) = rename_file_with_grant(
            "main",
            &old_grant.path,
            &old_grant.grant_id,
            "after-rename.xlsx",
            &services,
            |_| false,
        )
        .unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();
        let _ = finalize_rename_result(&services, &runtime, result, renamed, |entries| async {
            Ok(grant_recent("main", &services, entries))
        })
        .await;
        assert_eq!(cached_bytes_for_path(&old_canonical), 0);
        assert_eq!(cached_bytes_for_path(&new_canonical), 0);

        // 2. Delete evicts the deleted path.
        let delete_file = workspace.join("to-delete.pptx");
        let pptx_payload = vec![b'P'; 4096];
        tokio::fs::write(&delete_file, &pptx_payload).await.unwrap();
        let delete_canonical = tokio::fs::canonicalize(&delete_file).await.unwrap();
        let _ = prepare_presentation_with_metadata(&delete_canonical)
            .await
            .unwrap();
        assert_eq!(cached_bytes_for_path(&delete_canonical), pptx_payload.len());

        let delete_grant = services
            .access
            .grant_existing(
                "main",
                &delete_canonical,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let (file, result) = delete_file_with_resolve(
            "main",
            &delete_grant.path,
            &delete_grant.grant_id,
            &services,
            |_| false,
        )
        .unwrap();
        let _ = finalize_delete_result(
            "main",
            &services,
            &runtime,
            &file,
            result,
            |entries| async { Ok(grant_recent("main", &services, entries)) },
        )
        .await;
        assert_eq!(cached_bytes_for_path(&delete_canonical), 0);

        // 3. History restore evicts the restored path.
        let history_file = workspace.join("versioned.xlsx");
        let v1_payload = vec![b'V'; 1024];
        let v2_payload = vec![b'W'; 3072];
        tokio::fs::write(&history_file, &v1_payload).await.unwrap();
        let history_canonical = tokio::fs::canonicalize(&history_file).await.unwrap();
        services
            .history
            .write_with_snapshot(&history_canonical, &v2_payload)
            .await
            .unwrap();
        let cached_v2 = prepare_spreadsheet(&history_canonical).await.unwrap();
        assert_eq!(cached_v2, v2_payload);
        assert_eq!(cached_bytes_for_path(&history_canonical), v2_payload.len());

        let history_grant = services
            .access
            .grant_existing(
                "main",
                &history_canonical,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let versions = services.history.list(&history_canonical).await.unwrap();
        let restore_result = restore_file_history_for_owner(
            "main",
            &history_grant.path,
            &history_grant.grant_id,
            &versions[0].id,
            &services,
            &runtime,
            |_| false,
        )
        .await
        .unwrap();
        assert!(restore_result.success);
        assert_eq!(cached_bytes_for_path(&history_canonical), 0);

        let reopened = prepare_spreadsheet(&history_canonical).await.unwrap();
        assert_eq!(reopened, v1_payload);
        crate::documents::converter::evict_prepare_cache_path(&history_canonical);
    }

    #[tokio::test]
    async fn restore_file_history_evicts_prepare_cache_and_returns_warning_on_index_failure() {
        use crate::documents::converter::{
            cached_bytes_for_path, global_cache_test_lock, prepare_spreadsheet,
        };

        let _cache_guard = global_cache_test_lock().lock().await;
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = FileServices::new(data.clone(), workspace.clone()).unwrap();

        let history_file = workspace.join("degraded-restore.xlsx");
        let v1_payload = vec![b'1'; 1024];
        let v2_payload = vec![b'2'; 2048];
        tokio::fs::write(&history_file, &v1_payload).await.unwrap();
        let history_canonical = tokio::fs::canonicalize(&history_file).await.unwrap();
        services
            .history
            .write_with_snapshot(&history_canonical, &v2_payload)
            .await
            .unwrap();

        let cached_v2 = prepare_spreadsheet(&history_canonical).await.unwrap();
        assert_eq!(cached_v2, v2_payload);
        assert_eq!(cached_bytes_for_path(&history_canonical), v2_payload.len());

        let grant = services
            .access
            .grant_existing(
                "main",
                &history_canonical,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let versions = services.history.list(&history_canonical).await.unwrap();
        assert_eq!(versions.len(), 1);
        let v1_id = versions[0].id.clone();

        // Locate the file's history directory and replace `index.json.bak` with
        // a directory so `write_index` fails after the document is overwritten.
        let history_root = data.join("file-history");
        let history_dir = std::fs::read_dir(&history_root)
            .unwrap()
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .find(|dir| dir.join(&v1_id).is_file())
            .expect("expected file history directory");
        let index_backup = history_dir.join("index.json.bak");
        if index_backup.is_file() {
            std::fs::remove_file(&index_backup).unwrap();
        }
        std::fs::create_dir(&index_backup).unwrap();

        let runtime = crate::agents::runtime::AgentRuntime::default();
        let restore_result = restore_file_history_for_owner(
            "main",
            &grant.path,
            &grant.grant_id,
            &v1_id,
            &services,
            &runtime,
            |_| false,
        )
        .await
        .unwrap();

        assert!(restore_result.success);
        assert!(
            restore_result.history_warning.is_some(),
            "post-write index failure must propagate history_warning"
        );
        assert_eq!(
            cached_bytes_for_path(&history_canonical),
            0,
            "prepare cache must be evicted even when post-write index update fails"
        );
        assert_eq!(
            std::fs::read(&history_canonical).unwrap(),
            v1_payload,
            "target document must be restored to v1 on disk"
        );

        let preserved_backups: Vec<PathBuf> = std::fs::read_dir(&history_dir)
            .unwrap()
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .filter(|path| {
                path.is_file()
                    && path.file_name().and_then(|name| name.to_str()) != Some("index.json")
                    && path.file_name().and_then(|name| name.to_str()) != Some(v1_id.as_str())
            })
            .collect();
        assert_eq!(preserved_backups.len(), 1);
        assert_eq!(std::fs::read(&preserved_backups[0]).unwrap(), v2_payload);

        let reopened = prepare_spreadsheet(&history_canonical).await.unwrap();
        assert_eq!(reopened, v1_payload);
        crate::documents::converter::evict_prepare_cache_path(&history_canonical);
    }

    #[tokio::test]
    async fn cross_window_open_document_blocks_mutations_and_unblocks_immediately_on_close() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = workspace.join("shared.txt");
        std::fs::write(&file, "v1 content").unwrap();
        let state = AppState::for_test(temp.path().join("data"), workspace.clone()).unwrap();
        let canonical = std::fs::canonicalize(&file).unwrap();

        assert!(state
            .files
            .history
            .snapshot(&canonical, true)
            .await
            .unwrap());
        std::fs::write(&canonical, "v2 content").unwrap();
        let versions = state.files.history.list(&canonical).await.unwrap();
        let v1_id = versions[0].id.clone();

        let grant_a = state
            .files
            .access
            .grant_existing("window-a", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_b = state
            .files
            .access
            .grant_existing("window-b", &canonical, true, GrantSource::CurrentDocument)
            .unwrap();

        // Active in window-b -> blocks rename, delete, and history restore from window-a.
        state.set_window_current_file("window-b", Some(grant_b));

        let (rename_blocked, renamed) = rename_file_with_grant(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            "renamed.txt",
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(!rename_blocked.success);
        assert_eq!(rename_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));
        assert!(renamed.is_none());

        let (_, delete_blocked) = delete_file_with_resolve(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(!delete_blocked.success);
        assert_eq!(delete_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));

        let restore_blocked = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &state.files,
            &state.agent_runtime,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .await
        .unwrap();
        assert!(!restore_blocked.success);
        assert_eq!(restore_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));

        // Closing the active document in window-b (even while its historical CurrentDocument grant
        // remains in AccessRegistry) immediately unblocks window-a!
        state.set_window_current_file("window-b", None);

        let restored = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &state.files,
            &state.agent_runtime,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .await
        .unwrap();
        assert!(restored.success);
        assert_eq!(std::fs::read_to_string(&canonical).unwrap(), "v1 content");

        let (rename_ok, renamed) = rename_file_with_grant(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            "renamed.txt",
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(rename_ok.success);
        assert!(renamed.is_some());
        assert_eq!(
            std::fs::read_to_string(workspace.join("renamed.txt")).unwrap(),
            "v1 content"
        );
    }

    #[tokio::test]
    async fn window_search_preempts_previous_request_for_same_window_without_leaking_tokens() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(workspace.join("target-doc.md"), "hello").unwrap();

        let services =
            Arc::new(FileServices::new(temp.path().join("data"), workspace.clone()).unwrap());
        let dir_grant = services
            .access
            .grant_existing("main", &workspace, false, GrantSource::Home)
            .unwrap();

        let (first_started_tx, first_started_rx) = tokio::sync::oneshot::channel();
        let first_saw_cancel = Arc::new(AtomicBool::new(false));
        let first_saw_cancel_for_task = Arc::clone(&first_saw_cancel);
        let services_first = Arc::clone(&services);

        let first_handle = tokio::spawn(async move {
            run_window_search_task("main", &services_first, move |token| {
                let _ = first_started_tx.send(());
                let deadline = std::time::Instant::now() + Duration::from_secs(2);
                while !token.is_cancelled() && std::time::Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                first_saw_cancel_for_task.store(token.is_cancelled(), Ordering::SeqCst);
                Ok(Vec::<FileEntry>::new())
            })
            .await
        });

        tokio::time::timeout(Duration::from_secs(2), first_started_rx)
            .await
            .expect("first search should start promptly")
            .unwrap();

        let services_second = Arc::clone(&services);
        let path = dir_grant.path.clone();
        let grant_id = dir_grant.grant_id.clone();
        let second_results = run_window_search_task("main", &services, move |token| {
            search_files_in_dir(
                "main",
                &path,
                &grant_id,
                "target-doc",
                &services_second,
                operations::SearchLimits::default(),
                &token,
            )
        })
        .await
        .unwrap();

        let first_results = tokio::time::timeout(Duration::from_secs(2), first_handle)
            .await
            .expect("preempted search should exit quickly")
            .unwrap()
            .unwrap();

        assert!(
            first_saw_cancel.load(Ordering::SeqCst),
            "second search in the same window must cancel the first search token"
        );
        assert!(first_results.is_empty());
        assert_eq!(second_results.len(), 1);
        assert_eq!(second_results[0].name, "target-doc.md");
        assert_eq!(
            services.active_search_count(),
            0,
            "completed and preempted searches must not leak active_searches entries"
        );
    }

    #[tokio::test]
    async fn global_search_semaphore_caps_concurrent_searches_and_cancelled_waiter_exits_immediately(
    ) {
        use crate::files::MAX_CONCURRENT_FILE_SEARCHES;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let services = Arc::new(
            FileServices::new(temp.path().join("data"), temp.path().to_path_buf()).unwrap(),
        );

        let running = Arc::new(AtomicUsize::new(0));
        let max_observed = Arc::new(AtomicUsize::new(0));
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);
        let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();

        let mut handles = Vec::new();
        for idx in 0..(MAX_CONCURRENT_FILE_SEARCHES + 2) {
            let window_label = format!("win-{idx}");
            let started_label = window_label.clone();
            let services_clone = Arc::clone(&services);
            let running_clone = Arc::clone(&running);
            let max_clone = Arc::clone(&max_observed);
            let release_rx_clone = release_rx.clone();
            let started_tx_clone = started_tx.clone();

            handles.push(tokio::spawn(async move {
                run_window_search_task(&window_label, &services_clone, move |token| {
                    let current = running_clone.fetch_add(1, Ordering::SeqCst) + 1;
                    max_clone.fetch_max(current, Ordering::SeqCst);
                    let _ = started_tx_clone.send(started_label);
                    let deadline = std::time::Instant::now() + Duration::from_secs(2);
                    while !*release_rx_clone.borrow()
                        && !token.is_cancelled()
                        && std::time::Instant::now() < deadline
                    {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    running_clone.fetch_sub(1, Ordering::SeqCst);
                    Ok(1usize)
                })
                .await
            }));
        }

        // Wait until MAX_CONCURRENT_FILE_SEARCHES tasks are actively inside the blocking closure.
        for _ in 0..MAX_CONCURRENT_FILE_SEARCHES {
            tokio::time::timeout(Duration::from_secs(2), started_rx.recv())
                .await
                .expect("expected active search task to start")
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            running.load(Ordering::SeqCst),
            MAX_CONCURRENT_FILE_SEARCHES,
            "active searches must not exceed global semaphore permits"
        );
        assert_eq!(
            max_observed.load(Ordering::SeqCst),
            MAX_CONCURRENT_FILE_SEARCHES
        );

        // Cancel a waiting window's search while all permits are occupied; it must return immediately.
        let waiting_window = "win-waiter";
        let services_waiter = Arc::clone(&services);
        let waiter_handle = tokio::spawn(async move {
            run_window_search_task(waiting_window, &services_waiter, move |_token| Ok(99usize))
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        services.cancel_window_search(waiting_window);
        let waiter_result = tokio::time::timeout(Duration::from_secs(1), waiter_handle)
            .await
            .expect("cancelled waiter must exit without waiting for a semaphore permit")
            .unwrap()
            .unwrap();
        assert_eq!(waiter_result, 0);

        // Release active searches and verify all complete without ever exceeding the cap.
        release_tx.send(true).unwrap();
        for handle in handles {
            let result = tokio::time::timeout(Duration::from_secs(2), handle)
                .await
                .expect("search task should finish after release")
                .unwrap()
                .unwrap();
            assert_eq!(result, 1);
        }
        assert_eq!(
            max_observed.load(Ordering::SeqCst),
            MAX_CONCURRENT_FILE_SEARCHES
        );
        assert_eq!(services.active_search_count(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_binary_save_and_equal_length_history_restore_never_poisons_prepare_cache() {
        use crate::documents::converter::{
            clear_prepare_cache, global_cache_test_lock, prepare_word_with_metadata,
        };
        use std::io::{Cursor, Write as _};
        use zip::{write::SimpleFileOptions, ZipWriter};

        fn build_docx(text: &str) -> Vec<u8> {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            writer.start_file("[Content_Types].xml", opts).unwrap();
            writer.write_all(b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            writer.write_all(xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        }

        let _cache_guard = global_cache_test_lock().lock().await;
        clear_prepare_cache();

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = std::sync::Arc::new(
            FileServices::new(temp.path().join("data"), workspace.clone()).unwrap(),
        );
        let runtime = std::sync::Arc::new(crate::agents::runtime::AgentRuntime::default());

        let file = workspace.join("equal-len-race.docx");
        let v1_bytes = build_docx("VERSION_01_RESTORED_CONTENT_AAAA");
        let v2_bytes = build_docx("VERSION_02_SAVED_BY_EDITOR_BBBB!");
        assert_eq!(
            v1_bytes.len(),
            v2_bytes.len(),
            "test requires identical byte lengths to exercise equal-length cache poisoning"
        );

        tokio::fs::write(&file, &v1_bytes).await.unwrap();
        let canonical = tokio::fs::canonicalize(&file).await.unwrap();
        assert!(services.history.snapshot(&canonical, true).await.unwrap());
        let versions = services.history.list(&canonical).await.unwrap();
        let v1_id = versions[0].id.clone();

        let grant = services
            .access
            .grant_existing("main", &canonical, true, GrantSource::CurrentDocument)
            .unwrap();

        // `HistoryStore` retains at most `MAX_VERSIONS = 10` snapshots per file.
        // Keep the race loop to 9 rounds (1 initial + at most 9 alternating
        // restore snapshots = 10) so `v1_id` cannot be evicted before `final_restore`.
        for _ in 0..9 {
            let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));

            let save_services = std::sync::Arc::clone(&services);
            let save_runtime = std::sync::Arc::clone(&runtime);
            let save_path = canonical.clone();
            let save_payload = v2_bytes.clone();
            let save_barrier = std::sync::Arc::clone(&barrier);
            let save_handle = tokio::spawn(async move {
                save_barrier.wait().await;
                crate::commands::documents::save_binary_and_seed_cache(
                    &save_services.history,
                    &save_runtime,
                    &save_path,
                    &save_payload,
                )
                .await
                .unwrap();
            });

            let restore_services = std::sync::Arc::clone(&services);
            let restore_runtime = std::sync::Arc::clone(&runtime);
            let restore_path = grant.path.clone();
            let restore_grant_id = grant.grant_id.clone();
            let restore_version_id = v1_id.clone();
            let restore_barrier = std::sync::Arc::clone(&barrier);
            let restore_handle = tokio::spawn(async move {
                restore_barrier.wait().await;
                let res = restore_file_history_for_owner(
                    "main",
                    &restore_path,
                    &restore_grant_id,
                    &restore_version_id,
                    &restore_services,
                    &restore_runtime,
                    |_| false,
                )
                .await
                .unwrap();
                assert!(res.success);
            });

            save_handle.await.unwrap();
            restore_handle.await.unwrap();

            let on_disk = tokio::fs::read(&canonical).await.unwrap();
            let prepared = prepare_word_with_metadata(&canonical).await.unwrap();
            assert_eq!(
                prepared.data.as_ref(),
                on_disk.as_slice(),
                "PrepareCache must always match the exact bytes committed on disk after concurrent save + restore"
            );
        }

        // Explicit final restore after a save must always serve restored v1 bytes.
        crate::commands::documents::save_binary_and_seed_cache(
            &services.history,
            &runtime,
            &canonical,
            &v2_bytes,
        )
        .await
        .unwrap();
        let final_restore = restore_file_history_for_owner(
            "main",
            &grant.path,
            &grant.grant_id,
            &v1_id,
            &services,
            &runtime,
            |_| false,
        )
        .await
        .unwrap();
        assert!(final_restore.success);
        let reopened = prepare_word_with_metadata(&canonical).await.unwrap();
        assert_eq!(reopened.data.as_ref(), v1_bytes.as_slice());

        clear_prepare_cache();
    }

    #[test]
    fn session_save_skips_deleted_files_and_unmounted_directories() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let valid_dir = temp.path().join("valid-workspace");
        let removed_main_dir = temp.path().join("removed-main");
        let removed_current_dir = temp.path().join("removed-current");
        let removed_recent_dir = temp.path().join("removed-recent");
        std::fs::create_dir_all(&valid_dir).unwrap();
        std::fs::create_dir_all(&removed_main_dir).unwrap();
        std::fs::create_dir_all(&removed_current_dir).unwrap();
        std::fs::create_dir_all(&removed_recent_dir).unwrap();

        let valid_file_a = valid_dir.join("a.txt");
        let valid_file_b = valid_dir.join("b.txt");
        let deleted_file = valid_dir.join("deleted.txt");
        std::fs::write(&valid_file_a, "alpha").unwrap();
        std::fs::write(&valid_file_b, "beta").unwrap();
        std::fs::write(&deleted_file, "gone").unwrap();

        let services = FileServices::new(data, temp.path().to_path_buf()).unwrap();
        let valid_dir_grant = services
            .access
            .grant_existing("main", &valid_dir, true, GrantSource::Dialog)
            .unwrap();
        let removed_main_grant = services
            .access
            .grant_existing("main", &removed_main_dir, true, GrantSource::Dialog)
            .unwrap();
        let removed_current_grant = services
            .access
            .grant_existing("main", &removed_current_dir, true, GrantSource::Dialog)
            .unwrap();
        let removed_recent_grant = services
            .access
            .grant_existing("main", &removed_recent_dir, true, GrantSource::Dialog)
            .unwrap();

        let file_a_grant = services
            .access
            .grant_existing("main", &valid_file_a, true, GrantSource::Dialog)
            .unwrap();
        let file_b_grant = services
            .access
            .grant_existing("main", &valid_file_b, true, GrantSource::Dialog)
            .unwrap();
        let deleted_file_grant = services
            .access
            .grant_existing("main", &deleted_file, true, GrantSource::Dialog)
            .unwrap();

        std::fs::remove_dir(&removed_main_dir).unwrap();
        std::fs::remove_dir(&removed_current_dir).unwrap();
        std::fs::remove_dir(&removed_recent_dir).unwrap();
        std::fs::remove_file(&deleted_file).unwrap();

        save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: Some(PathAccessRequest {
                    path: removed_main_grant.path,
                    grant_id: removed_main_grant.grant_id,
                }),
                current_directory: Some(PathAccessRequest {
                    path: removed_current_grant.path,
                    grant_id: removed_current_grant.grant_id,
                }),
                recent_directories: vec![
                    PathAccessRequest {
                        path: removed_recent_grant.path,
                        grant_id: removed_recent_grant.grant_id,
                    },
                    PathAccessRequest {
                        path: valid_dir_grant.path.clone(),
                        grant_id: valid_dir_grant.grant_id,
                    },
                ],
                open_files: vec![
                    PathAccessRequest {
                        path: file_a_grant.path.clone(),
                        grant_id: file_a_grant.grant_id,
                    },
                    PathAccessRequest {
                        path: deleted_file_grant.path,
                        grant_id: deleted_file_grant.grant_id,
                    },
                    PathAccessRequest {
                        path: file_b_grant.path.clone(),
                        grant_id: file_b_grant.grant_id,
                    },
                ],
                active_file: Some(file_a_grant.path.clone()),
            },
        )
        .unwrap();

        let saved = services.session.load().unwrap();
        assert!(saved.main_directory.is_none());
        assert!(saved.current_directory.is_none());
        assert_eq!(saved.recent_directories.len(), 1);
        assert_eq!(saved.recent_directories[0].path, valid_dir_grant.path);
        let saved_open_paths: Vec<&str> =
            saved.open_files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            saved_open_paths,
            vec![file_a_grant.path.as_str(), file_b_grant.path.as_str()]
        );
        assert_eq!(
            saved.active_file.as_deref(),
            Some(file_a_grant.path.as_str())
        );
    }

    #[test]
    fn session_save_skips_revoked_and_disallowed_grants_without_persisting_them() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();

        let valid_file = workspace.join("valid.txt");
        let revoked_file = workspace.join("revoked.txt");
        let attachment_file = workspace.join("attachment.txt");
        let startup_file = workspace.join("startup.txt");
        std::fs::write(&valid_file, "valid").unwrap();
        std::fs::write(&revoked_file, "revoked").unwrap();
        std::fs::write(&attachment_file, "attachment").unwrap();
        std::fs::write(&startup_file, "startup").unwrap();

        let services = FileServices::new(data, temp.path().to_path_buf()).unwrap();
        let valid_grant = services
            .access
            .grant_existing("main", &valid_file, true, GrantSource::Dialog)
            .unwrap();
        let revoked_grant = services
            .access
            .grant_existing("main", &revoked_file, true, GrantSource::Dialog)
            .unwrap();
        services.access.revoke("main", &revoked_grant.grant_id);

        let attachment_grant = services
            .access
            .grant_existing("main", &attachment_file, false, GrantSource::Attachment)
            .unwrap();
        let startup_grant = services
            .access
            .grant_existing("main", &startup_file, false, GrantSource::Startup)
            .unwrap();

        save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: None,
                current_directory: None,
                recent_directories: Vec::new(),
                open_files: vec![
                    PathAccessRequest {
                        path: revoked_grant.path,
                        grant_id: revoked_grant.grant_id,
                    },
                    PathAccessRequest {
                        path: attachment_grant.path,
                        grant_id: attachment_grant.grant_id,
                    },
                    PathAccessRequest {
                        path: startup_grant.path,
                        grant_id: startup_grant.grant_id,
                    },
                    PathAccessRequest {
                        path: valid_grant.path.clone(),
                        grant_id: valid_grant.grant_id,
                    },
                ],
                active_file: Some(valid_grant.path.clone()),
            },
        )
        .unwrap();

        let saved = services.session.load().unwrap();
        assert_eq!(saved.open_files.len(), 1);
        assert_eq!(saved.open_files[0].path, valid_grant.path);
        assert_eq!(
            saved.active_file.as_deref(),
            Some(valid_grant.path.as_str())
        );
    }

    #[test]
    fn session_save_handles_skipped_active_file_and_still_rejects_unopened_active_file() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();

        let file_a = workspace.join("a.txt");
        let file_b = workspace.join("b.txt");
        let deleted_active = workspace.join("deleted-active.txt");
        let unopened_file = workspace.join("unopened.txt");
        std::fs::write(&file_a, "a").unwrap();
        std::fs::write(&file_b, "b").unwrap();
        std::fs::write(&deleted_active, "deleted").unwrap();
        std::fs::write(&unopened_file, "unopened").unwrap();

        let services = FileServices::new(data, temp.path().to_path_buf()).unwrap();
        let grant_a = services
            .access
            .grant_existing("main", &file_a, true, GrantSource::Dialog)
            .unwrap();
        let grant_b = services
            .access
            .grant_existing("main", &file_b, true, GrantSource::Dialog)
            .unwrap();
        let deleted_grant = services
            .access
            .grant_existing("main", &deleted_active, true, GrantSource::Dialog)
            .unwrap();

        std::fs::remove_file(&deleted_active).unwrap();

        save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: None,
                current_directory: None,
                recent_directories: Vec::new(),
                open_files: vec![
                    PathAccessRequest {
                        path: grant_a.path.clone(),
                        grant_id: grant_a.grant_id.clone(),
                    },
                    PathAccessRequest {
                        path: grant_b.path.clone(),
                        grant_id: grant_b.grant_id.clone(),
                    },
                    PathAccessRequest {
                        path: deleted_grant.path.clone(),
                        grant_id: deleted_grant.grant_id.clone(),
                    },
                ],
                active_file: Some(deleted_grant.path.clone()),
            },
        )
        .unwrap();

        let saved = services.session.load().unwrap();
        assert_eq!(saved.open_files.len(), 2);
        assert_eq!(saved.active_file.as_deref(), Some(grant_b.path.as_str()));

        save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: None,
                current_directory: None,
                recent_directories: Vec::new(),
                open_files: vec![PathAccessRequest {
                    path: deleted_grant.path.clone(),
                    grant_id: deleted_grant.grant_id.clone(),
                }],
                active_file: Some(deleted_grant.path.clone()),
            },
        )
        .unwrap();

        let saved_empty = services.session.load().unwrap();
        assert!(saved_empty.open_files.is_empty());
        assert!(saved_empty.active_file.is_none());

        let err = save_file_session(
            "main",
            &services,
            FileSessionSaveRequest {
                main_directory: None,
                current_directory: None,
                recent_directories: Vec::new(),
                open_files: vec![
                    PathAccessRequest {
                        path: grant_a.path,
                        grant_id: grant_a.grant_id,
                    },
                    PathAccessRequest {
                        path: deleted_grant.path,
                        grant_id: deleted_grant.grant_id,
                    },
                ],
                active_file: Some(unopened_file.to_string_lossy().into_owned()),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid-argument");
    }

    #[tokio::test]
    async fn file_mutations_evict_attachment_cache_on_rename_delete_and_history_restore() {
        use crate::agents::{
            models::{AgentAttachment, AttachmentSource, ChatMessage, ChatRole},
            runtime::AgentRuntime,
        };
        use tokio_util::sync::CancellationToken;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        let cache_file = |services: &FileServices, path: &Path, name: &str| {
            let grant = services
                .access
                .grant_existing("main", path, true, GrantSource::Attachment)
                .unwrap();
            let msg = ChatMessage {
                role: ChatRole::User,
                content: format!("read {name}"),
                attachments: Some(vec![AgentAttachment {
                    path: grant.path.clone(),
                    grant_id: grant.grant_id.clone(),
                    name: name.to_owned(),
                    source: AttachmentSource::Picker,
                }]),
            };
            (grant, msg)
        };

        // 1. Rename evicts cached attachment entries for both old_path and new_path.
        let old_file = workspace.join("rename-old.txt");
        let new_file = workspace.join("rename-new.txt");
        tokio::fs::write(&old_file, "old-rename-body")
            .await
            .unwrap();
        tokio::fs::write(&new_file, "new-rename-body")
            .await
            .unwrap();
        let old_canonical = tokio::fs::canonicalize(&old_file).await.unwrap();
        let new_canonical = tokio::fs::canonicalize(&new_file).await.unwrap();
        let (old_grant, old_msg) = cache_file(&services, &old_canonical, "rename-old.txt");
        let (_, new_msg) = cache_file(&services, &new_canonical, "rename-new.txt");
        runtime
            .attachment_context("main", "conv-old", &old_msg, &services, 4096, &cancellation)
            .await
            .unwrap();
        runtime
            .attachment_context("main", "conv-new", &new_msg, &services, 4096, &cancellation)
            .await
            .unwrap();
        assert!(runtime.attachment_cache_bytes() > 0);

        tokio::fs::remove_file(&new_canonical).await.unwrap();
        let (result, renamed) = rename_file_with_grant(
            "main",
            &old_grant.path,
            &old_grant.grant_id,
            "rename-new.txt",
            &services,
            |_| false,
        )
        .unwrap();
        let _ = finalize_rename_result(&services, &runtime, result, renamed, |entries| async {
            Ok(grant_recent("main", &services, entries))
        })
        .await;
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "files_rename must evict cached attachments for both old and new paths"
        );

        // 2. Delete evicts cached attachment entries for the deleted path.
        let delete_file = workspace.join("delete-target.txt");
        tokio::fs::write(&delete_file, "delete-body").await.unwrap();
        let delete_canonical = tokio::fs::canonicalize(&delete_file).await.unwrap();
        let (delete_grant, delete_msg) =
            cache_file(&services, &delete_canonical, "delete-target.txt");
        runtime
            .attachment_context(
                "main",
                "conv-delete",
                &delete_msg,
                &services,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(runtime.attachment_cache_bytes() > 0);

        let (file, result) = delete_file_with_resolve(
            "main",
            &delete_grant.path,
            &delete_grant.grant_id,
            &services,
            |_| false,
        )
        .unwrap();
        let _ = finalize_delete_result(
            "main",
            &services,
            &runtime,
            &file,
            result,
            |entries| async { Ok(grant_recent("main", &services, entries)) },
        )
        .await;
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "files_delete must evict cached attachments for the deleted path"
        );

        // 3. History restore evicts cached attachment entries even for equal-length versions.
        let history_file = workspace.join("history-target.txt");
        tokio::fs::write(&history_file, "version-111")
            .await
            .unwrap();
        let history_canonical = tokio::fs::canonicalize(&history_file).await.unwrap();
        services
            .history
            .write_with_snapshot(&history_canonical, b"version-222")
            .await
            .unwrap();
        let (history_grant, history_msg) =
            cache_file(&services, &history_canonical, "history-target.txt");
        let cached_v2 = runtime
            .attachment_context(
                "main",
                "conv-history",
                &history_msg,
                &services,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(cached_v2.contains("version-222"));
        assert!(runtime.attachment_cache_bytes() > 0);

        let versions = services.history.list(&history_canonical).await.unwrap();
        let restore_result = restore_file_history_for_owner(
            "main",
            &history_grant.path,
            &history_grant.grant_id,
            &versions[0].id,
            &services,
            &runtime,
            |_| false,
        )
        .await
        .unwrap();
        assert!(restore_result.success);
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "files_history_restore must evict cached attachments for the restored path"
        );

        let reopened = runtime
            .attachment_context(
                "main",
                "conv-history",
                &history_msg,
                &services,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(reopened.contains("version-111"));
    }

    #[tokio::test]
    async fn cross_window_background_tab_blocks_and_unblocks_rename_delete_and_restore() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let target_file = workspace.join("background-target.txt");
        let active_file = workspace.join("active-other.txt");
        std::fs::write(&target_file, b"v1 content").unwrap();
        std::fs::write(&active_file, b"other tab").unwrap();
        let canonical_target = std::fs::canonicalize(&target_file).unwrap();
        let canonical_active = std::fs::canonicalize(&active_file).unwrap();

        let state =
            AppState::for_test(dir.path().join("app-data"), dir.path().to_path_buf()).unwrap();
        state
            .files
            .history
            .write_with_snapshot(&canonical_target, b"v2 content")
            .await
            .unwrap();
        let versions = state.files.history.list(&canonical_target).await.unwrap();
        assert!(!versions.is_empty());
        let v1_id = versions[0].id.clone();

        let grant_a = state
            .files
            .access
            .grant_existing("window-a", &canonical_target, true, GrantSource::Dialog)
            .unwrap();
        let grant_b_target = state
            .files
            .access
            .grant_existing(
                "window-b",
                &canonical_target,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let grant_b_active = state
            .files
            .access
            .grant_existing(
                "window-b",
                &canonical_active,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();

        // window-b has [target, active] open and switches active tab to `active`.
        crate::commands::documents::set_open_files_for_owner(
            "window-b",
            vec![
                PathAccessRequest {
                    path: grant_b_target.path.clone(),
                    grant_id: grant_b_target.grant_id.clone(),
                },
                PathAccessRequest {
                    path: grant_b_active.path.clone(),
                    grant_id: grant_b_active.grant_id.clone(),
                },
            ],
            &state,
        )
        .unwrap();
        state.set_window_current_file("window-b", Some(grant_b_active.clone()));

        // All three destructive operations from window-a must be blocked.
        let (rename_blocked, renamed) = rename_file_with_grant(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            "renamed-bg.txt",
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(!rename_blocked.success);
        assert_eq!(rename_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));
        assert!(renamed.is_none());

        let (_, delete_blocked) = delete_file_with_resolve(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(!delete_blocked.success);
        assert_eq!(delete_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));

        let restore_blocked = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &state.files,
            &state.agent_runtime,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .await
        .unwrap();
        assert!(!restore_blocked.success);
        assert_eq!(restore_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));

        // window-b closes the background tab and syncs only [active].
        crate::commands::documents::set_open_files_for_owner(
            "window-b",
            vec![PathAccessRequest {
                path: grant_b_active.path.clone(),
                grant_id: grant_b_active.grant_id.clone(),
            }],
            &state,
        )
        .unwrap();

        // History restore now succeeds.
        let restored = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &state.files,
            &state.agent_runtime,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .await
        .unwrap();
        assert!(restored.success);
        assert_eq!(
            std::fs::read_to_string(&canonical_target).unwrap(),
            "v1 content"
        );

        // Rename now succeeds.
        let (rename_ok, renamed) = rename_file_with_grant(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            "renamed-bg.txt",
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(rename_ok.success);
        let renamed_path = renamed.expect("renamed grant").new_path;
        assert_eq!(
            std::fs::read_to_string(&renamed_path).unwrap(),
            "v1 content"
        );

        // Delete now succeeds as well.
        let grant_a_renamed = state
            .files
            .access
            .grant_existing("window-a", &renamed_path, true, GrantSource::Dialog)
            .unwrap();
        let (_, delete_ok) = delete_file_with_resolve(
            "window-a",
            &grant_a_renamed.path,
            &grant_a_renamed.grant_id,
            &state.files,
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .unwrap();
        assert!(delete_ok.success);
        assert!(!renamed_path.exists());
    }

    #[test]
    fn macos_clipboard_env_preserves_newlines_in_single_slot_and_rejects_nul() {
        let newline_path = "/tmp/a\n/etc/passwd".to_owned();
        let env = build_macos_clipboard_env(std::slice::from_ref(&newline_path)).unwrap();
        assert_eq!(
            env,
            vec![
                ("WAE_FILE_COUNT".to_owned(), "1".to_owned()),
                ("WAE_FILE_0".to_owned(), newline_path),
            ]
        );

        let cr_paths = vec![
            "/tmp/first\r/etc/hosts".to_owned(),
            "/tmp/second.txt".to_owned(),
        ];
        let multi_env = build_macos_clipboard_env(&cr_paths).unwrap();
        assert_eq!(
            multi_env,
            vec![
                ("WAE_FILE_COUNT".to_owned(), "2".to_owned()),
                ("WAE_FILE_0".to_owned(), "/tmp/first\r/etc/hosts".to_owned()),
                ("WAE_FILE_1".to_owned(), "/tmp/second.txt".to_owned()),
            ]
        );

        let nul_err = build_macos_clipboard_env(&["/tmp/bad\0path.txt".to_owned()]).unwrap_err();
        assert_eq!(nul_err.code, crate::error::codes::INVALID_PATH);
    }

    #[test]
    fn list_files_in_dir_sweeps_stale_wae_temp_files_once() {
        use std::time::{Duration, Instant, SystemTime};

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();

        let doc = workspace.join("notes.txt");
        let stale_wae = workspace.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let fresh_wae = workspace.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let foreign_tmp = workspace.join(format!(".otherapp.{}.tmp", uuid::Uuid::new_v4()));

        for path in [&doc, &stale_wae, &fresh_wae, &foreign_tmp] {
            std::fs::write(path, b"data").unwrap();
        }
        std::fs::File::options()
            .write(true)
            .open(&stale_wae)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();

        let services =
            FileServices::new(temp.path().join("data"), temp.path().to_path_buf()).unwrap();
        let dir_grant = services
            .access
            .grant_existing("main", &workspace, false, GrantSource::Dialog)
            .unwrap();

        let entries =
            list_files_in_dir("main", &dir_grant.path, &dir_grant.grant_id, &services).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "notes.txt");

        let deadline = Instant::now() + Duration::from_secs(2);
        while stale_wae.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !stale_wae.exists(),
            "list_files_in_dir must trigger cleanup of stale .wae.<uuid>.tmp"
        );
        assert!(
            fresh_wae.exists(),
            "fresh .wae.<uuid>.tmp must be preserved"
        );
        assert!(foreign_tmp.exists(), "foreign temp file must be preserved");
        assert!(doc.exists(), "regular document must be preserved");
    }

    #[tokio::test]
    async fn cross_window_delete_and_rename_revoke_other_window_write_grants() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();

        // 1. Delete in window-a must revoke window-b's writable grant so window-b cannot
        //    resurrect the deleted file via write resolve.
        let delete_target = workspace.join("shared-delete.txt");
        std::fs::write(&delete_target, "initial").unwrap();
        let win_a_delete = services
            .access
            .grant_existing(
                "window-a",
                &delete_target,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let win_b_delete = services
            .access
            .grant_existing(
                "window-b",
                &delete_target,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();

        let (file, result) = delete_file_with_resolve(
            "window-a",
            &win_a_delete.path,
            &win_a_delete.grant_id,
            &services,
            |_| false,
        )
        .unwrap();
        let runtime_for_delete = crate::agents::runtime::AgentRuntime::default();
        let final_delete = finalize_delete_result(
            "window-a",
            &services,
            &runtime_for_delete,
            &file,
            result,
            |entries| async { Ok(grant_recent("window-a", &services, entries)) },
        )
        .await;
        assert!(final_delete.success);
        assert!(!delete_target.exists());
        assert_eq!(
            services
                .access
                .resolve(
                    "window-b",
                    &win_b_delete.path,
                    &win_b_delete.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            "access-denied"
        );

        // 2. Rename in window-a must revoke window-b's writable grant for the old path.
        let rename_target = workspace.join("shared-rename.txt");
        std::fs::write(&rename_target, "before").unwrap();
        let win_a_rename = services
            .access
            .grant_existing(
                "window-a",
                &rename_target,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let win_b_rename = services
            .access
            .grant_existing(
                "window-b",
                &rename_target,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();

        let (rename_result, renamed) = rename_file_with_grant(
            "window-a",
            &win_a_rename.path,
            &win_a_rename.grant_id,
            "shared-renamed.txt",
            &services,
            |_| false,
        )
        .unwrap();
        assert!(rename_result.success);
        assert!(renamed.is_some());
        assert_eq!(
            services
                .access
                .resolve(
                    "window-b",
                    &win_b_rename.path,
                    &win_b_rename.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            "access-denied"
        );
    }

    #[test]
    fn clipboard_paths_enforce_batch_limit() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();

        let empty_err = resolve_clipboard_paths("main", Vec::new(), &services.access).unwrap_err();
        assert_eq!(empty_err.code, "invalid-argument");

        let file = workspace.join("clip.txt");
        std::fs::write(&file, "clip").unwrap();
        let grant = services
            .access
            .grant_existing("main", &file, false, GrantSource::Dialog)
            .unwrap();

        let too_many: Vec<PathAccessRequest> = (0..=MAX_CLIPBOARD_FILES)
            .map(|_| PathAccessRequest {
                path: grant.path.clone(),
                grant_id: grant.grant_id.clone(),
            })
            .collect();
        let cap_err = resolve_clipboard_paths("main", too_many, &services.access).unwrap_err();
        assert_eq!(cap_err.code, "invalid-argument");

        let valid = resolve_clipboard_paths(
            "main",
            vec![PathAccessRequest {
                path: grant.path.clone(),
                grant_id: grant.grant_id.clone(),
            }],
            &services.access,
        )
        .unwrap();
        assert_eq!(valid.len(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clipboard_subprocess_timeout_terminates_hanging_child_and_falls_back() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("child.pid");
        let mut command = Command::new("sh");
        command.args([
            "-c",
            &format!("echo $$ > '{}' && exec sleep 30", pid_file.display()),
        ]);

        let started = std::time::Instant::now();
        let succeeded =
            run_clipboard_command_with_timeout(command, Duration::from_millis(200)).await;
        assert!(!succeeded, "hanging subprocess must time out and fall back");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "timeout should return promptly instead of waiting for sleep 30"
        );

        if let Ok(pid_text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_text.trim().parse::<u32>() {
                // `kill -0 <pid>` returns non-zero once the child has been terminated and reaped.
                let still_alive = std::process::Command::new("kill")
                    .args(["-0", &pid.to_string()])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .map(|status| status.success())
                    .unwrap_or(false);
                assert!(
                    !still_alive,
                    "timed-out clipboard child process {pid} must be terminated"
                );
            }
        }
    }

    #[tokio::test]
    async fn files_delete_drains_pending_background_snapshot_before_trashing() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let target = workspace.join("delete-after-open.txt");
        std::fs::write(&target, b"opened content").unwrap();

        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();
        let grant = services
            .access
            .grant_existing("main", &target, true, GrantSource::CurrentDocument)
            .unwrap();
        let canonical =
            resolve_delete_target("main", &grant.path, &grant.grant_id, &services).unwrap();

        // Hold HistoryStore's blocking mutex on a dedicated thread so the
        // spawned background snapshot stays pending until released.
        let (locked_tx, locked_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let history_lock = services.history.lock_for_test();
        let holder = std::thread::spawn(move || {
            let _guard = history_lock.lock();
            let _ = locked_tx.send(());
            let _ = release_rx.recv();
        });
        locked_rx.recv().unwrap();

        services.history.snapshot_background(&canonical);

        let trash_invoked = Arc::new(AtomicBool::new(false));
        let trash_invoked_for_task = Arc::clone(&trash_invoked);
        let agent_runtime = crate::agents::runtime::AgentRuntime::default();
        let delete_fut = delete_granted_file(
            "main",
            canonical.clone(),
            &services,
            &agent_runtime,
            |_| false,
            || async {
                trash_invoked_for_task.store(true, Ordering::SeqCst);
                delete_file_with_resolve("main", &grant.path, &grant.grant_id, &services, |_| false)
            },
            |entries| async { Ok(grant_recent("main", &services, entries)) },
        );
        tokio::pin!(delete_fut);

        assert!(
            tokio::time::timeout(Duration::from_millis(80), &mut delete_fut)
                .await
                .is_err(),
            "files_delete must wait for in-flight snapshot_background before trashing"
        );
        assert!(
            !trash_invoked.load(Ordering::SeqCst),
            "trash_file must not run while a background snapshot is still pending"
        );
        assert!(
            target.exists(),
            "target file must remain on disk until snapshot drains"
        );

        let _ = release_tx.send(());
        holder.join().unwrap();

        let result = tokio::time::timeout(Duration::from_secs(5), &mut delete_fut)
            .await
            .expect("delete must complete promptly once background snapshot finishes")
            .unwrap();
        assert!(result.success);
        assert!(trash_invoked.load(Ordering::SeqCst));
        assert!(!target.exists());
        assert!(
            !services.history.directory_for_test(&canonical).exists(),
            "delete must not leave an orphaned history directory behind"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_binary_save_and_history_restore_never_poison_same_length_word_cache() {
        use std::io::{Cursor, Write as _};
        use std::sync::Arc;
        use std::time::Duration;
        use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

        fn build_same_length_docx(marker: char) -> Vec<u8> {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            writer.start_file("[Content_Types].xml", opts).unwrap();
            writer.write_all(b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let body_text: String = std::iter::repeat(marker).take(128).collect();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{body_text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            writer.write_all(xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        }

        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let doc_path = workspace.join("same-length.docx");

        let v1_bytes = build_same_length_docx('A');
        let v2_bytes = build_same_length_docx('B');
        assert_eq!(
            v1_bytes.len(),
            v2_bytes.len(),
            "test fixture requires identical byte lengths for V1 and V2"
        );

        std::fs::write(&doc_path, &v1_bytes).unwrap();
        let services =
            Arc::new(FileServices::new(temp.path().join("data"), workspace.clone()).unwrap());
        let grant = services
            .access
            .grant_existing("main", &doc_path, true, GrantSource::CurrentDocument)
            .unwrap();
        let canonical = services
            .access
            .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
            .unwrap();

        assert!(services.history.snapshot(&canonical, true).await.unwrap());
        let versions = services.history.list(&canonical).await.unwrap();
        let v1_id = versions[0].id.clone();

        // First verify deterministic mutual exclusion: holding the shared path
        // lock must block restore_file_history_for_owner until released.
        let test_runtime = Arc::new(crate::agents::runtime::AgentRuntime::default());
        {
            let lock = path_locks::path_lock(&canonical);
            let guard = lock.lock().await;
            let restore_fut = restore_file_history_for_owner(
                "main",
                &grant.path,
                &grant.grant_id,
                &v1_id,
                &services,
                &test_runtime,
                |_| false,
            );
            tokio::pin!(restore_fut);
            assert!(
                tokio::time::timeout(Duration::from_millis(50), &mut restore_fut)
                    .await
                    .is_err(),
                "restore_file_history_for_owner must wait on the shared path lock"
            );
            drop(guard);
            let res = restore_fut.await.unwrap();
            assert!(res.success);
        }

        // Now stress concurrent same-length V2 binary saves against V1 history
        // restores across fresh files (avoiding MAX_VERSIONS pruning of v1_id)
        // and assert PrepareCache always matches committed disk bytes.
        for round in 0..16 {
            let round_path = workspace.join(format!("same-length-round-{round}.docx"));
            std::fs::write(&round_path, &v1_bytes).unwrap();
            let round_grant = services
                .access
                .grant_existing("main", &round_path, true, GrantSource::CurrentDocument)
                .unwrap();
            let round_canonical = services
                .access
                .resolve(
                    "main",
                    &round_grant.path,
                    &round_grant.grant_id,
                    true,
                    Some(false),
                )
                .unwrap();
            assert!(services
                .history
                .snapshot(&round_canonical, true)
                .await
                .unwrap());
            let round_versions = services.history.list(&round_canonical).await.unwrap();
            let round_v1_id = round_versions[0].id.clone();

            let barrier = Arc::new(tokio::sync::Barrier::new(2));

            let b_save = Arc::clone(&barrier);
            let history_save = services.history.clone();
            let runtime_save = Arc::clone(&test_runtime);
            let path_save = round_canonical.clone();
            let v2_save = v2_bytes.clone();
            let save_task = tokio::spawn(async move {
                b_save.wait().await;
                crate::commands::documents::save_binary_and_seed_cache(
                    &history_save,
                    &runtime_save,
                    &path_save,
                    &v2_save,
                )
                .await
                .unwrap();
            });

            let b_restore = Arc::clone(&barrier);
            let services_restore = Arc::clone(&services);
            let runtime_restore = Arc::clone(&test_runtime);
            let grant_path = round_grant.path.clone();
            let grant_id = round_grant.grant_id.clone();
            let version_id = round_v1_id.clone();
            let restore_task = tokio::spawn(async move {
                b_restore.wait().await;
                let res = restore_file_history_for_owner(
                    "main",
                    &grant_path,
                    &grant_id,
                    &version_id,
                    &services_restore,
                    &runtime_restore,
                    |_| false,
                )
                .await
                .unwrap();
                assert!(res.success);
            });

            save_task.await.unwrap();
            restore_task.await.unwrap();

            let on_disk = tokio::fs::read(&round_canonical).await.unwrap();
            let prepared =
                crate::documents::converter::prepare_word_with_metadata(&round_canonical)
                    .await
                    .unwrap();
            assert_eq!(
                prepared.data.as_ref(),
                on_disk.as_slice(),
                "PrepareCache must match final on-disk bytes after concurrent save and restore"
            );
            crate::documents::converter::evict_prepare_cache_path(&round_canonical);
        }

        crate::documents::converter::evict_prepare_cache_path(&canonical);
    }

    #[tokio::test]
    async fn files_delete_holds_shared_path_lock_across_delete_and_cache_eviction() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use std::time::Duration;

        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let target = workspace.join("locked-delete.xlsx");
        let payload = vec![b'X'; 2048];
        std::fs::write(&target, &payload).unwrap();

        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();
        let grant = services
            .access
            .grant_existing("main", &target, true, GrantSource::CurrentDocument)
            .unwrap();
        let canonical =
            resolve_delete_target("main", &grant.path, &grant.grant_id, &services).unwrap();

        let _ = crate::documents::converter::prepare_spreadsheet(&canonical)
            .await
            .unwrap();
        assert_eq!(
            crate::documents::converter::cached_bytes_for_path(&canonical),
            payload.len()
        );

        let lock = path_locks::path_lock(&canonical);
        let guard = lock.lock().await;
        let trash_invoked = Arc::new(AtomicBool::new(false));
        let trash_invoked_for_task = Arc::clone(&trash_invoked);
        let agent_runtime = crate::agents::runtime::AgentRuntime::default();

        let delete_fut = delete_granted_file(
            "main",
            canonical.clone(),
            &services,
            &agent_runtime,
            |_| false,
            || async {
                trash_invoked_for_task.store(true, Ordering::SeqCst);
                delete_file_with_resolve("main", &grant.path, &grant.grant_id, &services, |_| false)
            },
            |entries| async { Ok(grant_recent("main", &services, entries)) },
        );
        tokio::pin!(delete_fut);

        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut delete_fut)
                .await
                .is_err(),
            "files_delete must wait for shared path lock before trashing"
        );
        assert!(!trash_invoked.load(Ordering::SeqCst));

        drop(guard);
        let result = delete_fut.await.unwrap();
        assert!(result.success);
        assert!(trash_invoked.load(Ordering::SeqCst));
        assert!(!target.exists());
        assert_eq!(
            crate::documents::converter::cached_bytes_for_path(&canonical),
            0
        );
    }

    #[tokio::test]
    async fn concurrent_save_text_and_delete_prevents_resurrection_and_cleans_up() {
        use std::sync::Arc;
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services =
            Arc::new(FileServices::new(temp.path().join("data"), workspace.clone()).unwrap());
        let runtime = Arc::new(crate::agents::runtime::AgentRuntime::default());

        // 1. Deterministic delete-first: hold path lock, run save_text_with_grant
        //    so it blocks on the lock, revoke/delete while locked, then release.
        //    save_text_with_grant must re-check the grant and reject without resurrecting.
        {
            let target = workspace.join("delete-first.txt");
            std::fs::write(&target, "initial").unwrap();
            let grant = services
                .access
                .grant_existing("main", &target, true, GrantSource::CurrentDocument)
                .unwrap();
            let canonical =
                resolve_delete_target("main", &grant.path, &grant.grant_id, &services).unwrap();

            let lock = path_locks::path_lock(&canonical);
            let guard = lock.lock_owned().await;

            let services_save = Arc::clone(&services);
            let runtime_save = Arc::clone(&runtime);
            let grant_path = grant.path.clone();
            let grant_id = grant.grant_id.clone();
            let save_handle = tokio::spawn(async move {
                crate::commands::documents::save_text_with_grant(
                    &services_save,
                    &runtime_save,
                    "main",
                    &grant_path,
                    &grant_id,
                    "resurrected content".to_owned(),
                    "utf-8".to_owned(),
                )
                .await
            });

            // Yield so save_text_with_grant reaches path_lock.lock_owned().await
            tokio::time::sleep(Duration::from_millis(25)).await;
            assert!(!save_handle.is_finished());

            // Simulate delete committing while holding the lock: remove file & revoke grant.
            std::fs::remove_file(&canonical).unwrap();
            services.access.revoke_path_all_owners(&canonical);
            drop(guard);

            let save_err = save_handle
                .await
                .unwrap()
                .expect_err("save_text_with_grant must fail after grant revocation");
            assert_eq!(save_err.code, crate::error::codes::ACCESS_DENIED);
            assert!(
                !canonical.exists(),
                "deleted file must not be resurrected by a queued text save"
            );
        }

        // 2. Concurrent race across 16 rounds: delete always succeeds; if save ran
        //    first, delete removes the new file & its history; if delete ran first,
        //    save is rejected and file never resurrects.
        for round in 0..16 {
            let target = workspace.join(format!("race-save-delete-{round}.txt"));
            std::fs::write(&target, "v1-initial").unwrap();
            let grant = services
                .access
                .grant_existing("main", &target, true, GrantSource::CurrentDocument)
                .unwrap();
            let canonical =
                resolve_delete_target("main", &grant.path, &grant.grant_id, &services).unwrap();

            let barrier = Arc::new(tokio::sync::Barrier::new(2));

            let b_save = Arc::clone(&barrier);
            let s_save = Arc::clone(&services);
            let r_save = Arc::clone(&runtime);
            let gp_save = grant.path.clone();
            let gi_save = grant.grant_id.clone();
            let save_task = tokio::spawn(async move {
                b_save.wait().await;
                crate::commands::documents::save_text_with_grant(
                    &s_save,
                    &r_save,
                    "main",
                    &gp_save,
                    &gi_save,
                    format!("v2-updated-{round}"),
                    "utf-8".to_owned(),
                )
                .await
            });

            let b_del = Arc::clone(&barrier);
            let s_del = Arc::clone(&services);
            let r_del = Arc::clone(&runtime);
            let c_del = canonical.clone();
            let gp_del = grant.path.clone();
            let gi_del = grant.grant_id.clone();
            let delete_task = tokio::spawn(async move {
                b_del.wait().await;
                delete_granted_file(
                    "main",
                    c_del,
                    &s_del,
                    &r_del,
                    |_| false,
                    || async {
                        let s_inner = Arc::clone(&s_del);
                        let gp = gp_del.clone();
                        let gi = gi_del.clone();
                        tokio::task::spawn_blocking(move || {
                            delete_file_with_resolve("main", &gp, &gi, &s_inner, |_| false)
                        })
                        .await
                        .unwrap()
                    },
                    |entries| async { Ok(grant_recent("main", &s_del, entries)) },
                )
                .await
                .unwrap()
            });

            let _save_res = save_task.await.unwrap();
            let del_res = delete_task.await.unwrap();
            assert!(del_res.success);
            assert!(
                !canonical.exists(),
                "round {round}: file must not exist after concurrent save + delete"
            );
            assert!(
                services.history.list(&canonical).await.unwrap().is_empty(),
                "round {round}: history must be cleaned up after concurrent save + delete"
            );
        }
    }

    #[tokio::test]
    async fn concurrent_rename_and_binary_save_prevents_split_brain() {
        use std::sync::Arc;
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services =
            Arc::new(FileServices::new(temp.path().join("data"), workspace.clone()).unwrap());
        let runtime = Arc::new(crate::agents::runtime::AgentRuntime::default());

        for round in 0..16 {
            let path_a = workspace.join(format!("split-a-{round}.bin"));
            let name_b = format!("split-b-{round}.bin");
            let path_b = workspace.join(&name_b);
            std::fs::write(&path_a, b"v1-binary-bytes").unwrap();

            let grant = services
                .access
                .grant_existing("main", &path_a, true, GrantSource::CurrentDocument)
                .unwrap();
            let canonical_a =
                resolve_rename_source("main", &grant.path, &grant.grant_id, &services).unwrap();

            let barrier = Arc::new(tokio::sync::Barrier::new(2));

            let b_save = Arc::clone(&barrier);
            let s_save = Arc::clone(&services);
            let r_save = Arc::clone(&runtime);
            let gi_save = grant.grant_id.clone();
            let save_task = tokio::spawn(async move {
                b_save.wait().await;
                crate::commands::documents::save_binary_with_grant(
                    &s_save,
                    &r_save,
                    "main",
                    &gi_save,
                    b"v2-binary-bytes",
                )
                .await
            });

            let b_ren = Arc::clone(&barrier);
            let s_ren = Arc::clone(&services);
            let r_ren = Arc::clone(&runtime);
            let gp_ren = grant.path.clone();
            let gi_ren = grant.grant_id.clone();
            let name_b_task = name_b.clone();
            let rename_task = tokio::spawn(async move {
                b_ren.wait().await;
                rename_granted_file(
                    canonical_a,
                    &name_b_task,
                    &s_ren,
                    &r_ren,
                    |_| false,
                    || async {
                        let s_inner = Arc::clone(&s_ren);
                        let gp = gp_ren.clone();
                        let gi = gi_ren.clone();
                        let nb = name_b_task.clone();
                        tokio::task::spawn_blocking(move || {
                            rename_file_with_grant("main", &gp, &gi, &nb, &s_inner, |_| false)
                        })
                        .await
                        .unwrap()
                    },
                    |entries| async { Ok(grant_recent("main", &s_ren, entries)) },
                )
                .await
                .unwrap()
            });

            let (save_res, rename_res) =
                tokio::time::timeout(Duration::from_secs(10), async move {
                    (save_task.await.unwrap(), rename_task.await.unwrap())
                })
                .await
                .expect("concurrent rename + binary save must not deadlock");

            assert!(rename_res.success);
            assert!(
                !(path_a.exists() && path_b.exists()),
                "round {round}: split-brain detected — both A and B exist on disk"
            );
            assert!(
                !path_a.exists(),
                "round {round}: old path A must not remain"
            );
            assert!(path_b.exists(), "round {round}: renamed path B must exist");

            let bytes_b = std::fs::read(&path_b).unwrap();
            match save_res {
                Ok(_) => assert_eq!(
                    bytes_b, b"v2-binary-bytes",
                    "if binary save succeeded before rename, B must contain v2 bytes"
                ),
                Err(error) => {
                    assert_eq!(error.code, crate::error::codes::ACCESS_DENIED);
                    assert_eq!(
                        bytes_b, b"v1-binary-bytes",
                        "if rename succeeded first, B must contain v1 bytes and save must be denied"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn concurrent_bidirectional_rename_and_case_only_rename_do_not_deadlock() {
        use std::sync::Arc;
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let services =
            Arc::new(FileServices::new(temp.path().join("data"), workspace.clone()).unwrap());
        let runtime = Arc::new(crate::agents::runtime::AgentRuntime::default());

        // 1. Bidirectional concurrent rename: A -> B vs B -> A across 16 rounds.
        tokio::time::timeout(Duration::from_secs(10), async {
            for round in 0..16 {
                let name_a = format!("bidir-a-{round}.txt");
                let name_b = format!("bidir-b-{round}.txt");
                let path_a = workspace.join(&name_a);
                let path_b = workspace.join(&name_b);
                std::fs::write(&path_a, "content-a").unwrap();
                std::fs::write(&path_b, "content-b").unwrap();

                let grant_a = services
                    .access
                    .grant_existing("main", &path_a, true, GrantSource::CurrentDocument)
                    .unwrap();
                let grant_b = services
                    .access
                    .grant_existing("main", &path_b, true, GrantSource::CurrentDocument)
                    .unwrap();
                let canonical_a =
                    resolve_rename_source("main", &grant_a.path, &grant_a.grant_id, &services)
                        .unwrap();
                let canonical_b =
                    resolve_rename_source("main", &grant_b.path, &grant_b.grant_id, &services)
                        .unwrap();

                let barrier = Arc::new(tokio::sync::Barrier::new(2));

                let b1 = Arc::clone(&barrier);
                let s1 = Arc::clone(&services);
                let r1 = Arc::clone(&runtime);
                let ga_path = grant_a.path.clone();
                let ga_id = grant_a.grant_id.clone();
                let nb1 = name_b.clone();
                let t1 = tokio::spawn(async move {
                    b1.wait().await;
                    rename_granted_file(
                        canonical_a,
                        &nb1,
                        &s1,
                        &r1,
                        |_| false,
                        || async {
                            let s_inner = Arc::clone(&s1);
                            let gp = ga_path.clone();
                            let gi = ga_id.clone();
                            let nb = nb1.clone();
                            tokio::task::spawn_blocking(move || {
                                rename_file_with_grant("main", &gp, &gi, &nb, &s_inner, |_| false)
                            })
                            .await
                            .unwrap()
                        },
                        |entries| async { Ok(grant_recent("main", &s1, entries)) },
                    )
                    .await
                    .unwrap()
                });

                let b2 = Arc::clone(&barrier);
                let s2 = Arc::clone(&services);
                let r2 = Arc::clone(&runtime);
                let gb_path = grant_b.path.clone();
                let gb_id = grant_b.grant_id.clone();
                let na2 = name_a.clone();
                let t2 = tokio::spawn(async move {
                    b2.wait().await;
                    rename_granted_file(
                        canonical_b,
                        &na2,
                        &s2,
                        &r2,
                        |_| false,
                        || async {
                            let s_inner = Arc::clone(&s2);
                            let gp = gb_path.clone();
                            let gi = gb_id.clone();
                            let na = na2.clone();
                            tokio::task::spawn_blocking(move || {
                                rename_file_with_grant("main", &gp, &gi, &na, &s_inner, |_| false)
                            })
                            .await
                            .unwrap()
                        },
                        |entries| async { Ok(grant_recent("main", &s2, entries)) },
                    )
                    .await
                    .unwrap()
                });

                let res1 = t1.await.unwrap();
                let res2 = t2.await.unwrap();
                assert_eq!(res1.error_code, Some("name-exists"));
                assert_eq!(res2.error_code, Some("name-exists"));
            }
        })
        .await
        .expect("bidirectional concurrent rename must not deadlock");

        // 2. Case-only rename: a.txt -> A.txt (no self-deadlock).
        let lower_path = workspace.join("a.txt");
        std::fs::write(&lower_path, "case-only-body").unwrap();
        let lower_grant = services
            .access
            .grant_existing("main", &lower_path, true, GrantSource::CurrentDocument)
            .unwrap();
        let lower_canonical =
            resolve_rename_source("main", &lower_grant.path, &lower_grant.grant_id, &services)
                .unwrap();

        let case_res = tokio::time::timeout(
            Duration::from_secs(5),
            rename_granted_file(
                lower_canonical,
                "A.txt",
                &services,
                &runtime,
                |_| false,
                || async {
                    let s_inner = Arc::clone(&services);
                    let gp = lower_grant.path.clone();
                    let gi = lower_grant.grant_id.clone();
                    tokio::task::spawn_blocking(move || {
                        rename_file_with_grant("main", &gp, &gi, "A.txt", &s_inner, |_| false)
                    })
                    .await
                    .unwrap()
                },
                |entries| async { Ok(grant_recent("main", &services, entries)) },
            ),
        )
        .await
        .expect("case-only rename must not self-deadlock")
        .unwrap();
        assert!(case_res.success);
        let upper_path = workspace.join("A.txt");
        assert!(upper_path.exists());
        assert_eq!(
            std::fs::read_to_string(&upper_path).unwrap(),
            "case-only-body"
        );

        // 3. Same-name rename: A.txt -> A.txt (exact equal path_key deduplication).
        let upper_grant_id = case_res
            .grant_id
            .expect("case-only rename must return grant");
        let upper_grant_path = case_res.path.expect("case-only rename must return path");
        let upper_canonical =
            resolve_rename_source("main", &upper_grant_path, &upper_grant_id, &services).unwrap();
        let same_res = tokio::time::timeout(
            Duration::from_secs(5),
            rename_granted_file(
                upper_canonical,
                "A.txt",
                &services,
                &runtime,
                |_| false,
                || async {
                    let s_inner = Arc::clone(&services);
                    let gp = upper_grant_path.clone();
                    let gi = upper_grant_id.clone();
                    tokio::task::spawn_blocking(move || {
                        rename_file_with_grant("main", &gp, &gi, "A.txt", &s_inner, |_| false)
                    })
                    .await
                    .unwrap()
                },
                |entries| async { Ok(grant_recent("main", &services, entries)) },
            ),
        )
        .await
        .expect("same-name rename must not self-deadlock")
        .unwrap();
        assert!(same_res.success);
    }

    #[tokio::test]
    async fn rename_post_commit_grant_failure_still_revokes_old_grant_and_evicts_caches() {
        use crate::agents::models::{AgentAttachment, AttachmentSource, ChatMessage, ChatRole};
        use tokio_util::sync::CancellationToken;

        let _cache_guard = crate::documents::converter::global_cache_test_lock()
            .lock()
            .await;

        use std::io::{Cursor, Write};
        use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let old_path = workspace.join("grant-fail-old.docx");
        let payload = {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            writer.start_file("[Content_Types].xml", opts).unwrap();
            writer
                .write_all(b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>")
                .unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            writer
                .write_all(b"<w:document><w:body><w:p><w:r><w:t>grant failure body</w:t></w:r></w:p></w:body></w:document>")
                .unwrap();
            writer.finish().unwrap().into_inner()
        };
        std::fs::write(&old_path, &payload).unwrap();

        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();
        let grant = services
            .access
            .grant_existing("main", &old_path, true, GrantSource::CurrentDocument)
            .unwrap();
        let old_canonical =
            resolve_rename_source("main", &grant.path, &grant.grant_id, &services).unwrap();

        // Populate PrepareCache, AgentRuntime attachment cache, history, and recent files.
        let _ = crate::documents::converter::prepare_word_with_metadata(&old_canonical)
            .await
            .unwrap();
        assert_eq!(
            crate::documents::converter::cached_bytes_for_path(&old_canonical),
            payload.len()
        );
        let attach_grant = services
            .access
            .grant_existing("main", &old_canonical, false, GrantSource::Attachment)
            .unwrap();
        let msg = ChatMessage {
            role: ChatRole::User,
            content: "inspect".to_owned(),
            attachments: Some(vec![AgentAttachment {
                path: attach_grant.path,
                grant_id: attach_grant.grant_id,
                name: "grant-fail-old.docx".to_owned(),
                source: AttachmentSource::Picker,
            }]),
        };
        let _ = runtime
            .attachment_context(
                "main",
                "conv-ren-fail",
                &msg,
                &services,
                4096,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(runtime.attachment_cache_bytes() > 0);
        services.recent.add(&old_canonical, true).await.unwrap();
        assert!(services
            .history
            .snapshot(&old_canonical, true)
            .await
            .unwrap());

        let (result, renamed) = rename_file_with_grant_with_granter(
            "main",
            &grant.path,
            &grant.grant_id,
            "grant-fail-new.docx",
            &services,
            |_| false,
            |_| Err(AppError::internal("simulated grant_existing failure")),
        )
        .unwrap();

        assert!(result.success);
        assert!(
            renamed.is_some(),
            "post-commit grant failure must still return RenamedFileGrant for finalize_rename_result"
        );
        // Old grant must already be revoked immediately after commit.
        let old_resolve =
            services
                .access
                .resolve("main", &grant.path, &grant.grant_id, true, Some(false));
        assert!(
            old_resolve.is_err(),
            "old_path grant must be revoked even when grant_existing fails"
        );

        let finalized =
            finalize_rename_result(&services, &runtime, result, renamed, |entries| async {
                Ok(grant_recent("main", &services, entries))
            })
            .await;

        let new_path = workspace.join("grant-fail-new.docx");
        let new_canonical = std::fs::canonicalize(&new_path).unwrap();
        assert!(finalized.success);
        assert!(
            finalized.grant_id.is_none(),
            "grant_id must be None when grant_existing failed"
        );
        assert!(!old_path.exists());
        assert!(new_path.exists());
        assert_eq!(
            crate::documents::converter::cached_bytes_for_path(&old_canonical),
            0,
            "PrepareCache for old_path must be evicted"
        );
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "AgentRuntime attachment cache for old_path must be evicted"
        );
        assert!(
            !services
                .history
                .list(&new_canonical)
                .await
                .unwrap()
                .is_empty(),
            "history must be moved to new_path"
        );
    }

    #[tokio::test]
    async fn files_rename_atomically_migrates_active_current_file_protection() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let old_file = workspace.join("foo.txt");
        let other_tab = workspace.join("keep-open.txt");
        std::fs::write(&old_file, b"v1").unwrap();
        std::fs::write(&other_tab, b"stay").unwrap();

        let state = AppState::for_test(temp.path().join("app-data"), workspace.clone()).unwrap();
        let canonical_old = std::fs::canonicalize(&old_file).unwrap();
        let canonical_other = std::fs::canonicalize(&other_tab).unwrap();

        // Seed history on old_file so we can verify history restore blocking after rename.
        state
            .files
            .history
            .write_with_snapshot(&canonical_old, b"v2")
            .await
            .unwrap();
        let versions_before = state.files.history.list(&canonical_old).await.unwrap();
        let v1_id = versions_before[0].id.clone();

        // window-1 opens both old_file and other_tab.
        let grant_w1_old = state
            .files
            .access
            .grant_existing(
                "window-1",
                &canonical_old,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let grant_w1_other = state
            .files
            .access
            .grant_existing(
                "window-1",
                &canonical_other,
                true,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        crate::commands::documents::set_open_files_for_owner(
            "window-1",
            vec![
                PathAccessRequest {
                    path: grant_w1_old.path.clone(),
                    grant_id: grant_w1_old.grant_id.clone(),
                },
                PathAccessRequest {
                    path: grant_w1_other.path.clone(),
                    grant_id: grant_w1_other.grant_id.clone(),
                },
            ],
            &state,
        )
        .unwrap();

        // window-1 renames foo.txt -> bar.txt. No frontend setCurrentFile/setOpenFiles call follows.
        let (rename_result, renamed) = rename_file_for_state(
            "window-1",
            &grant_w1_old.path,
            &grant_w1_old.grant_id,
            "bar.txt",
            &state,
        )
        .unwrap();
        assert!(rename_result.success);
        let renamed_info = renamed.expect("renamed grant info");
        let new_path = renamed_info.new_path.clone();
        let new_grant_id = renamed_info
            .granted
            .as_ref()
            .expect("renamed grant")
            .grant_id
            .clone();

        // Immediately after rename_file_for_state (even before finalize_rename_result):
        // - new_path is protected against other windows
        // - old_path is no longer protected
        // - other_tab remains protected
        // - window-1's current_files entry holds the new grant_id
        assert!(state.is_file_open_in_other_window("window-2", &new_path));
        assert!(!state.is_file_open_in_other_window("window-2", &canonical_old));
        assert!(state.is_file_open_in_other_window("window-2", &canonical_other));
        {
            let current = state.current_files.lock();
            let w1_tabs = current.get("window-1").expect("window-1 open files");
            assert_eq!(w1_tabs.len(), 2);
            assert!(w1_tabs.values().any(|entry| entry.grant_id == new_grant_id));
        }

        // Move history as files_rename finalize does, then verify window-2 is blocked
        // on rename, delete, and history restore for new_path.
        let _ = finalize_rename_result(
            &state.files,
            &state.agent_runtime,
            rename_result,
            Some(renamed_info),
            |entries| async { Ok(grant_recent("window-1", &state.files, entries)) },
        )
        .await;

        let grant_w2_new = state
            .files
            .access
            .grant_existing("window-2", &new_path, true, GrantSource::Dialog)
            .unwrap();

        let (w2_rename, _) = rename_file_with_grant(
            "window-2",
            &grant_w2_new.path,
            &grant_w2_new.grant_id,
            "stolen.txt",
            &state.files,
            |p| state.is_file_open_in_other_window("window-2", p),
        )
        .unwrap();
        assert!(!w2_rename.success);
        assert_eq!(w2_rename.error_code, Some(FILE_OPEN_ERROR_CODE));

        let (_, w2_delete) = delete_file_with_resolve(
            "window-2",
            &grant_w2_new.path,
            &grant_w2_new.grant_id,
            &state.files,
            |p| state.is_file_open_in_other_window("window-2", p),
        )
        .unwrap();
        assert!(!w2_delete.success);
        assert_eq!(w2_delete.error_code, Some(FILE_OPEN_ERROR_CODE));

        let w2_restore = restore_file_history_for_owner(
            "window-2",
            &grant_w2_new.path,
            &grant_w2_new.grant_id,
            &v1_id,
            &state.files,
            &state.agent_runtime,
            |p| state.is_file_open_in_other_window("window-2", p),
        )
        .await
        .unwrap();
        assert!(!w2_restore.success);
        assert_eq!(w2_restore.error_code, Some(FILE_OPEN_ERROR_CODE));

        // Recreating a file at old_path is NOT blocked for window-2 because old_path was released.
        std::fs::write(&canonical_old, b"fresh").unwrap();
        let grant_w2_old = state
            .files
            .access
            .grant_existing("window-2", &canonical_old, true, GrantSource::Dialog)
            .unwrap();
        let (_, w2_delete_old) = delete_file_with_resolve(
            "window-2",
            &grant_w2_old.path,
            &grant_w2_old.grant_id,
            &state.files,
            |p| state.is_file_open_in_other_window("window-2", p),
        )
        .unwrap();
        assert!(w2_delete_old.success);
    }

    #[tokio::test]
    async fn restore_file_history_rechecks_open_elsewhere_inside_path_lock_and_notifies_on_success()
    {
        use std::sync::{Arc, Mutex};

        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let file = temp.path().join("history-race.txt");
        std::fs::write(&file, b"v1-original").unwrap();
        let canonical = std::fs::canonicalize(&file).unwrap();

        let grant_w1 = state
            .files
            .access
            .grant_existing("window-1", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_w2 = state
            .files
            .access
            .grant_existing("window-2", &canonical, true, GrantSource::Dialog)
            .unwrap();

        // Create a history snapshot for v1, then write v2.
        state
            .files
            .history
            .write_with_snapshot(&canonical, b"v2-updated")
            .await
            .unwrap();
        let versions = state.files.history.list(&canonical).await.unwrap();
        assert!(!versions.is_empty());
        let v1_id = versions[0].id.clone();

        // Hold path_lock so window-1 passes the pre-lock check and blocks on path_lock.
        let lock = path_locks::path_lock(&canonical);
        let guard = lock.lock_owned().await;

        let notified_blocked = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
        let notified_blocked_clone = Arc::clone(&notified_blocked);
        let state_for_task = Arc::clone(&state);
        let path_w1 = grant_w1.path.clone();
        let grant_id_w1 = grant_w1.grant_id.clone();
        let version_for_task = v1_id.clone();

        let restore_task = tokio::spawn(async move {
            restore_file_history_for_owner_with_notifier(
                RestoreHistoryRequest {
                    owner: "window-1",
                    path: &path_w1,
                    grant_id: &grant_id_w1,
                    version_id: &version_for_task,
                },
                &state_for_task.files,
                &state_for_task.agent_runtime,
                |p| state_for_task.is_file_open_in_other_window("window-1", p),
                |restored_path| {
                    notified_blocked_clone
                        .lock()
                        .unwrap()
                        .push(restored_path.to_path_buf());
                },
            )
            .await
        });

        // Yield so restore_task advances past the pre-lock check and awaits path_lock.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        // Now window-2 opens the file before the lock is released.
        state.set_window_current_file("window-2", Some(grant_w2));
        drop(guard);

        let blocked_result = restore_task.await.unwrap().unwrap();
        assert!(!blocked_result.success);
        assert_eq!(blocked_result.error_code, Some(FILE_OPEN_ERROR_CODE));
        assert_eq!(std::fs::read(&canonical).unwrap(), b"v2-updated");
        assert!(
            notified_blocked.lock().unwrap().is_empty(),
            "peer notification must not fire when restore is blocked inside path_lock"
        );

        // Once window-2 closes the file, restore succeeds and triggers peer notification.
        state.set_window_current_file("window-2", None);
        let notified_success = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
        let notified_success_clone = Arc::clone(&notified_success);
        let restored = restore_file_history_for_owner_with_notifier(
            RestoreHistoryRequest {
                owner: "window-1",
                path: &grant_w1.path,
                grant_id: &grant_w1.grant_id,
                version_id: &v1_id,
            },
            &state.files,
            &state.agent_runtime,
            |p| state.is_file_open_in_other_window("window-1", p),
            |restored_path| {
                notified_success_clone
                    .lock()
                    .unwrap()
                    .push(restored_path.to_path_buf());
            },
        )
        .await
        .unwrap();
        assert!(restored.success);
        assert_eq!(std::fs::read(&canonical).unwrap(), b"v1-original");
        assert_eq!(
            notified_success.lock().unwrap().as_slice(),
            &[canonical],
            "successful history restore must invoke peer notification with canonical path"
        );
    }

    #[tokio::test]
    async fn recent_grant_allows_rename_delete_and_history_restore_for_writable_recent_entries() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let state = AppState::for_test(temp.path().join("app-data"), workspace.clone()).unwrap();

        // File 1: simulate opening a file, recording a history version, closing the tab
        // (revoking CurrentDocument), and operating solely with the read-only GrantSource::Recent.
        let file_one = workspace.join("recent-doc.txt");
        std::fs::write(&file_one, b"v1-initial").unwrap();
        let canonical_one = std::fs::canonicalize(&file_one).unwrap();

        let doc_grant = state
            .files
            .access
            .grant_existing("main", &canonical_one, true, GrantSource::CurrentDocument)
            .unwrap();
        state
            .files
            .history
            .write_with_snapshot(&canonical_one, b"v2-edited")
            .await
            .unwrap();
        let versions = state.files.history.list(&canonical_one).await.unwrap();
        let v1_id = versions[0].id.clone();

        let recent_entries = state.files.recent.add(&canonical_one, true).await.unwrap();
        let granted_recent = grant_recent("main", &state.files, recent_entries);
        let recent_one = granted_recent
            .iter()
            .find(|entry| entry.name == "recent-doc.txt")
            .expect("recent entry for file_one")
            .clone();

        // Closing the tab releases the writable CurrentDocument grant, leaving only GrantSource::Recent.
        state.files.access.revoke("main", &doc_grant.grant_id);

        // General write resolution must remain strictly read-only for GrantSource::Recent.
        assert_eq!(
            state
                .files
                .access
                .resolve(
                    "main",
                    &recent_one.path,
                    &recent_one.grant_id,
                    true,
                    Some(false),
                )
                .unwrap_err()
                .code,
            "access-denied"
        );

        // 1. History restore succeeds using GrantSource::Recent for a writable recent entry.
        let restored = restore_file_history_for_owner(
            "main",
            &recent_one.path,
            &recent_one.grant_id,
            &v1_id,
            &state.files,
            &state.agent_runtime,
            |_| false,
        )
        .await
        .unwrap();
        assert!(restored.success);
        assert_eq!(std::fs::read(&canonical_one).unwrap(), b"v1-initial");

        // 2. Rename succeeds using GrantSource::Recent for a writable recent entry.
        let (rename_result, renamed) = rename_file_with_grant(
            "main",
            &recent_one.path,
            &recent_one.grant_id,
            "recent-doc-renamed.txt",
            &state.files,
            |_| false,
        )
        .unwrap();
        assert!(rename_result.success);
        let renamed_info = renamed.expect("renamed file info");
        assert!(renamed_info.new_path.exists());
        assert!(!canonical_one.exists());

        // 3. Delete succeeds on a cold-start writable recent entry using GrantSource::Recent.
        let file_two = workspace.join("recent-delete.txt");
        std::fs::write(&file_two, b"to-delete").unwrap();
        let canonical_two = std::fs::canonicalize(&file_two).unwrap();
        let recent_entries = state.files.recent.add(&canonical_two, true).await.unwrap();
        let granted_recent = grant_recent("main", &state.files, recent_entries);
        let recent_two = granted_recent
            .iter()
            .find(|entry| entry.name == "recent-delete.txt")
            .expect("recent entry for file_two");

        let (_, delete_result) = delete_file_with_resolve(
            "main",
            &recent_two.path,
            &recent_two.grant_id,
            &state.files,
            |_| false,
        )
        .unwrap();
        assert!(delete_result.success);
        assert!(!canonical_two.exists());
    }

    #[tokio::test]
    async fn recent_grant_rejects_readonly_or_removed_entries_and_non_recent_readonly_sources() {
        use std::sync::Arc;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let state =
            Arc::new(AppState::for_test(temp.path().join("app-data"), workspace.clone()).unwrap());

        // Case A: RecentStore entry with writable == false must be rejected by all three commands.
        let ro_file = workspace.join("readonly-recent.txt");
        std::fs::write(&ro_file, b"v1").unwrap();
        let canonical_ro = std::fs::canonicalize(&ro_file).unwrap();
        state
            .files
            .history
            .write_with_snapshot(&canonical_ro, b"v2")
            .await
            .unwrap();
        let ro_version_id = state.files.history.list(&canonical_ro).await.unwrap()[0]
            .id
            .clone();

        let ro_entries = state.files.recent.add(&canonical_ro, false).await.unwrap();
        let ro_recent = grant_recent("main", &state.files, ro_entries)
            .into_iter()
            .find(|entry| entry.name == "readonly-recent.txt")
            .expect("readonly recent entry");

        assert_eq!(
            rename_file_with_grant(
                "main",
                &ro_recent.path,
                &ro_recent.grant_id,
                "should-fail.txt",
                &state.files,
                |_| false,
            )
            .err()
            .expect("readonly recent rename must fail")
            .code,
            "access-denied"
        );
        assert_eq!(
            delete_file_with_resolve(
                "main",
                &ro_recent.path,
                &ro_recent.grant_id,
                &state.files,
                |_| false,
            )
            .unwrap_err()
            .code,
            "access-denied"
        );
        assert_eq!(
            restore_file_history_for_owner(
                "main",
                &ro_recent.path,
                &ro_recent.grant_id,
                &ro_version_id,
                &state.files,
                &state.agent_runtime,
                |_| false,
            )
            .await
            .unwrap_err()
            .code,
            "access-denied"
        );

        // Case B: Non-Recent read-only grants (Attachment, read-only Child derived from Home)
        // must remain rejected even when the same path is recorded as writable in RecentStore.
        let shared_file = workspace.join("shared-file.txt");
        std::fs::write(&shared_file, b"v1").unwrap();
        let canonical_shared = std::fs::canonicalize(&shared_file).unwrap();
        state
            .files
            .history
            .write_with_snapshot(&canonical_shared, b"v2")
            .await
            .unwrap();
        let shared_version_id = state.files.history.list(&canonical_shared).await.unwrap()[0]
            .id
            .clone();
        let shared_entries = state
            .files
            .recent
            .add(&canonical_shared, true)
            .await
            .unwrap();
        let shared_recent = grant_recent("main", &state.files, shared_entries)
            .into_iter()
            .find(|entry| entry.name == "shared-file.txt")
            .expect("writable recent entry");

        let attachment_grant = state
            .files
            .access
            .grant_existing("main", &canonical_shared, false, GrantSource::Attachment)
            .unwrap();
        let home_grant = state
            .files
            .access
            .grant_existing("main", &workspace, false, GrantSource::Home)
            .unwrap();
        let readonly_child = state
            .files
            .access
            .grant_child("main", &home_grant.grant_id, &workspace, &canonical_shared)
            .unwrap();

        for grant in [&attachment_grant, &readonly_child] {
            assert_eq!(
                rename_file_with_grant(
                    "main",
                    &grant.path,
                    &grant.grant_id,
                    "blocked.txt",
                    &state.files,
                    |_| false,
                )
                .err()
                .expect("non-recent readonly rename must fail")
                .code,
                "access-denied"
            );
            assert_eq!(
                delete_file_with_resolve(
                    "main",
                    &grant.path,
                    &grant.grant_id,
                    &state.files,
                    |_| false,
                )
                .unwrap_err()
                .code,
                "access-denied"
            );
            assert_eq!(
                restore_file_history_for_owner(
                    "main",
                    &grant.path,
                    &grant.grant_id,
                    &shared_version_id,
                    &state.files,
                    &state.agent_runtime,
                    |_| false,
                )
                .await
                .unwrap_err()
                .code,
                "access-denied"
            );
        }

        // Case C: Post-lock re-validation during history restore rejects if the RecentStore
        // entry is removed while waiting on path_lock.
        let lock = path_locks::path_lock(&canonical_shared);
        let guard = lock.lock_owned().await;
        let state_for_task = Arc::clone(&state);
        let recent_path = shared_recent.path.clone();
        let recent_grant_id = shared_recent.grant_id.clone();
        let version_for_task = shared_version_id.clone();
        let restore_task = tokio::spawn(async move {
            restore_file_history_for_owner(
                "main",
                &recent_path,
                &recent_grant_id,
                &version_for_task,
                &state_for_task.files,
                &state_for_task.agent_runtime,
                |_| false,
            )
            .await
        });

        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        state.files.recent.remove(&canonical_shared).await.unwrap();
        drop(guard);

        let err = restore_task.await.unwrap().unwrap_err();
        assert_eq!(err.code, "access-denied");
        assert_eq!(std::fs::read(&canonical_shared).unwrap(), b"v2");
    }
}
