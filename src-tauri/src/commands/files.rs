use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::Stdio,
};
#[cfg(test)]
use std::{fs::File, io::Read};

use serde::Serialize;
use tauri::{Manager, State, WebviewWindow};
use tokio::process::Command;

use crate::{
    error::{AppError, AppResult},
    files::{
        access::GrantSource,
        dialogs, ensure_file_can_be_opened,
        models::{
            FileDialogKind, FileEntry, FileOperationResult, FileSessionSaveRequest,
            FileSessionSnapshot, FileStatInfo, FileVersion, GrantedPath, OpenedFile,
            PathAccessRequest, RecentFile,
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

async fn run_blocking_file_task<T, F>(task_name: &'static str, f: F) -> AppResult<T>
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

fn resolve_open_target(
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
    ensure_file_can_be_opened(&file)?;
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
) -> AppResult<Vec<FileEntry>> {
    let root = files
        .access
        .resolve(owner, path, grant_id, false, Some(true))?;
    operations::search_files(owner, grant_id, &root, query, &files.access)
}

#[tauri::command]
pub async fn files_search(
    path: String,
    grant_id: String,
    query: String,
    window: WebviewWindow,
) -> AppResult<Vec<FileEntry>> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    run_blocking_file_task("File search task", move || {
        let state = app.state::<AppState>();
        search_files_in_dir(&owner, &path, &grant_id, &query, &state.files)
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
    let main_directory = session
        .main_directory
        .map(|request| resolve_session_path(owner, files, request, true))
        .transpose()?;
    let current_directory = session
        .current_directory
        .map(|request| resolve_session_path(owner, files, request, true))
        .transpose()?;
    let recent_directories = resolve_session_paths(owner, files, session.recent_directories, true)?;
    let open_files = resolve_session_paths(owner, files, session.open_files, false)?;

    let active_file = match session.active_file {
        Some(active) => {
            let key = normalize_session_active_key(&active);
            Some(
                open_files
                    .iter()
                    .find(|entry| path_key(Path::new(&entry.path)) == key)
                    .ok_or_else(|| AppError::invalid("The active file must be an open file"))?
                    .path
                    .clone(),
            )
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

fn resolve_session_path(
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
    if matches!(source, GrantSource::Attachment | GrantSource::Startup) {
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

fn resolve_session_paths(
    owner: &str,
    files: &FileServices,
    requests: Vec<PathAccessRequest>,
    expect_directory: bool,
) -> AppResult<Vec<StoredSessionPath>> {
    let mut seen = HashSet::new();
    let mut resolved = Vec::with_capacity(requests.len());
    for request in requests {
        let entry = resolve_session_path(owner, files, request, expect_directory)?;
        if seen.insert(path_key(Path::new(&entry.path))) {
            resolved.push(entry);
        }
    }
    Ok(resolved)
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
    granted: GrantedPath,
}

fn resolve_rename_source(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<PathBuf> {
    files
        .access
        .resolve(owner, path, grant_id, true, Some(false))
}

async fn drain_history_before_rename(files: &FileServices, old_path: &Path) {
    files
        .history
        .drain_pending_snapshots_for_path(old_path)
        .await;
}

fn rename_file_with_grant(
    owner: &str,
    path: &str,
    grant_id: &str,
    new_name: &str,
    files: &FileServices,
    is_open_elsewhere: impl FnOnce(&Path) -> bool,
) -> AppResult<(FileOperationResult, Option<RenamedFileGrant>)> {
    let old_path = resolve_rename_source(owner, path, grant_id, files)?;
    if is_open_elsewhere(&old_path) {
        return Ok((FileOperationResult::failure(FILE_OPEN_ERROR_CODE), None));
    }
    let (result, new_path) = operations::rename_file(&old_path, new_name)?;
    let Some(new_path) = new_path else {
        return Ok((result, None));
    };

    let granted =
        files
            .access
            .grant_existing(owner, &new_path, true, GrantSource::CurrentDocument)?;
    if path_key(&old_path) != path_key(&new_path) {
        files.access.revoke_owner_path(owner, &old_path);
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

async fn finalize_rename_result<F, Fut>(
    files: &FileServices,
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

    result.path = Some(granted.path);
    result.grant_id = Some(granted.grant_id);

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

    if state.is_file_open_in_other_window(&owner, &old_path) {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }

    drain_history_before_rename(&state.files, &old_path).await;

    let app = window.app_handle().clone();
    let (result, renamed) = run_blocking_file_task("File rename task", move || {
        let state = app.state::<AppState>();
        rename_file_with_grant(&owner, &path, &grant_id, &new_name, &state.files, |p| {
            state.is_file_open_in_other_window(&owner, p)
        })
    })
    .await?;

    Ok(
        finalize_rename_result(&state.files, result, renamed, |entries| {
            grant_recent_async(&window, entries)
        })
        .await,
    )
}

fn resolve_delete_target(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<PathBuf> {
    files
        .access
        .resolve(owner, path, grant_id, true, Some(false))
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

async fn delete_granted_file<FOpen, FTrash, FTrashFut, FGrant, FGrantFut>(
    owner: &str,
    file: PathBuf,
    files: &FileServices,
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
    Ok(finalize_delete_result(owner, files, &deleted_file, result, grant_recent_entries).await)
}

async fn finalize_delete_result<F, Fut>(
    owner: &str,
    files: &FileServices,
    file: &Path,
    mut result: FileOperationResult,
    grant_recent_entries: F,
) -> FileOperationResult
where
    F: FnOnce(Vec<crate::files::models::StoredRecentFile>) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<RecentFile>>>,
{
    if result.success {
        files.access.revoke_owner_path(owner, file);
        crate::documents::converter::evict_prepare_cache_path(file);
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
    let window_for_grant = window.clone();
    delete_granted_file(
        window.label(),
        file,
        &state.files,
        |p| state.is_file_open_in_other_window(&owner_for_check, p),
        move || async move {
            run_blocking_file_task("File delete task", move || {
                let state = app_for_delete.state::<AppState>();
                delete_file_with_resolve(&owner, &path, &grant_id, &state.files, |p| {
                    state.is_file_open_in_other_window(&owner, p)
                })
            })
            .await
        },
        |entries| grant_recent_async(&window_for_grant, entries),
    )
    .await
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

#[tauri::command]
pub async fn files_copy_to_clipboard(
    files: Vec<PathAccessRequest>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<ClipboardResult> {
    if files.is_empty() {
        return Err(AppError::invalid("At least one file is required"));
    }
    let mut paths = Vec::with_capacity(files.len());
    for request in files {
        paths.push(state.files.access.resolve(
            window.label(),
            &request.path,
            &request.grant_id,
            false,
            Some(false),
        )?);
    }
    let display = paths
        .iter()
        .map(|path| dunce::simplified(path).to_string_lossy().into_owned())
        .collect::<Vec<_>>();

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
            .env("WAE_FILES_JSON", json)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        powershell.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let status = powershell.status().await;
        if status.is_ok_and(|status| status.success()) {
            return Ok(ClipboardResult {
                success: true,
                method: "file",
            });
        }
    } else if cfg!(target_os = "macos") {
        let status = Command::new("osascript")
            .args([
                "-e",
                "set rawPaths to paragraphs of (system attribute \"WAE_FILES\")",
                "-e",
                "set fileList to {}",
                "-e",
                "repeat with rawPath in rawPaths",
                "-e",
                "if (contents of rawPath) is not \"\" then set end of fileList to POSIX file (contents of rawPath)",
                "-e",
                "end repeat",
                "-e",
                "set the clipboard to fileList",
            ])
            .env("WAE_FILES", display.join("\n"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        if status.is_ok_and(|status| status.success()) {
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

async fn restore_file_history_for_owner(
    owner: &str,
    path: &str,
    grant_id: &str,
    version_id: &str,
    files: &FileServices,
    is_open_elsewhere: impl FnOnce(&Path) -> bool,
) -> AppResult<FileOperationResult> {
    let file = files
        .access
        .resolve(owner, path, grant_id, true, Some(false))?;
    if is_open_elsewhere(&file) {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }
    let path_lock = path_locks::path_lock(&file);
    let _path_guard = path_lock.lock().await;
    let restored = files.history.restore(&file, version_id).await?;
    if restored {
        crate::documents::converter::evict_prepare_cache_path(&file);
    }
    Ok(if restored {
        FileOperationResult {
            success: true,
            error_code: None,
            path: None,
            grant_id: None,
            recent: None,
        }
    } else {
        FileOperationResult::failure("not-found")
    })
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
    restore_file_history_for_owner(owner, &path, &grant_id, &version_id, &state.files, |p| {
        state.is_file_open_in_other_window(owner, p)
    })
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
    state: State<'_, AppState>,
) -> AppResult<Option<GrantedPath>> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialogs::select_save_file(&app, default_name.as_deref())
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
        let final_result = finalize_rename_result(&services, result, renamed, |entries| async {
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
        let degraded = finalize_rename_result(&services, result, renamed, |_| async {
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
        let final_result =
            finalize_delete_result("main", &services, &file, result, |entries| async {
                Ok(grant_recent("main", &services, entries))
            })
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
        let _ = finalize_rename_result(&services, result, renamed, |entries| async {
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
        let _ = finalize_delete_result("main", &services, &file, result, |entries| async {
            Ok(grant_recent("main", &services, entries))
        })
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
        state
            .current_files
            .lock()
            .insert("window-b".to_owned(), grant_b);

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
            |p| state.is_file_open_in_other_window("window-a", p),
        )
        .await
        .unwrap();
        assert!(!restore_blocked.success);
        assert_eq!(restore_blocked.error_code, Some(FILE_OPEN_ERROR_CODE));

        // Closing the active document in window-b (even while its historical CurrentDocument grant
        // remains in AccessRegistry) immediately unblocks window-a!
        state.current_files.lock().remove("window-b");

        let restored = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &state.files,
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
        let delete_fut = delete_granted_file(
            "main",
            canonical.clone(),
            &services,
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
        {
            let lock = path_locks::path_lock(&canonical);
            let guard = lock.lock().await;
            let restore_fut = restore_file_history_for_owner(
                "main",
                &grant.path,
                &grant.grant_id,
                &v1_id,
                &services,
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
            let path_save = round_canonical.clone();
            let v2_save = v2_bytes.clone();
            let save_task = tokio::spawn(async move {
                b_save.wait().await;
                crate::commands::documents::save_binary_and_seed_cache(
                    &history_save,
                    &path_save,
                    &v2_save,
                )
                .await
                .unwrap();
            });

            let b_restore = Arc::clone(&barrier);
            let services_restore = Arc::clone(&services);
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

        let delete_fut = delete_granted_file(
            "main",
            canonical.clone(),
            &services,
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
}
