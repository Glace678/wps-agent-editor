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
        operations, path_key, path_string,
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

fn load_file_session(owner: &str, files: &FileServices) -> AppResult<FileSessionSnapshot> {
    let stored = files.session.load()?;
    let (main_directory, stored_main_directory) =
        restore_session_path(owner, files, stored.main_directory.as_ref(), true);
    let (current_directory, stored_current_directory) =
        restore_session_path(owner, files, stored.current_directory.as_ref(), true);

    let mut recent_directories = Vec::new();
    let mut stored_recent_directories = Vec::new();
    let mut seen_directories = HashSet::new();
    for entry in stored
        .recent_directories
        .iter()
        .take(MAX_SESSION_DIRECTORIES)
    {
        let (Some(grant), Some(restored)) = restore_session_path(owner, files, Some(entry), true)
        else {
            continue;
        };
        if seen_directories.insert(path_key(Path::new(&restored.path))) {
            recent_directories.push(grant);
            stored_recent_directories.push(restored);
        }
    }

    let active_key = stored
        .active_file
        .as_ref()
        .map(|path| path_key(Path::new(path)));
    let mut active_file = None;
    let mut open_files = Vec::new();
    let mut stored_open_files = Vec::new();
    let mut seen_files = HashSet::new();
    for entry in stored.open_files.iter().take(MAX_SESSION_FILES) {
        let original_key = path_key(Path::new(&entry.path));
        let (Some(grant), Some(restored)) = restore_session_path(owner, files, Some(entry), false)
        else {
            continue;
        };
        if !seen_files.insert(path_key(Path::new(&restored.path))) {
            continue;
        }
        if active_key.as_ref().is_some_and(|key| key == &original_key) {
            active_file = Some(grant.path.clone());
        }
        open_files.push(grant);
        stored_open_files.push(restored);
    }
    if active_file.is_none() {
        active_file = open_files.last().map(|entry| entry.path.clone());
    }

    let sanitized = StoredFileSession {
        main_directory: stored_main_directory,
        current_directory: stored_current_directory,
        recent_directories: stored_recent_directories,
        open_files: stored_open_files,
        active_file: active_file.clone(),
    };
    if sanitized != stored {
        files.session.save(&sanitized)?;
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
            let key = path_key(Path::new(&active));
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
    let (path, writable) = files.access.resolve_with_permissions(
        owner,
        &request.path,
        &request.grant_id,
        false,
        Some(expect_directory),
    )?;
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
        let file = state
            .files
            .access
            .resolve(&owner, &path, &grant_id, false, Some(false))?;
        operations::stat_file(&file)
    })
    .await
}

const FILE_OPEN_ERROR_CODE: &str = "file-open";

struct RenamedFile {
    old_path: PathBuf,
    new_path: PathBuf,
    granted: GrantedPath,
}

fn rename_file_for_owner(
    owner: &str,
    path: &str,
    grant_id: &str,
    new_name: &str,
    files: &FileServices,
) -> AppResult<(FileOperationResult, Option<RenamedFile>)> {
    let old_path = files
        .access
        .resolve(owner, path, grant_id, true, Some(false))?;
    if files.access.is_open_in_other_window(owner, &old_path)? {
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
        Some(RenamedFile {
            old_path,
            new_path,
            granted,
        }),
    ))
}

fn delete_file_for_owner(
    owner: &str,
    path: &str,
    grant_id: &str,
    files: &FileServices,
) -> AppResult<(PathBuf, FileOperationResult)> {
    let file = files
        .access
        .resolve(owner, path, grant_id, true, Some(false))?;
    if files.access.is_open_in_other_window(owner, &file)? {
        return Ok((file, FileOperationResult::failure(FILE_OPEN_ERROR_CODE)));
    }
    let result = operations::trash_file(&file)?;
    Ok((file, result))
}

async fn restore_file_history_for_owner(
    owner: &str,
    path: &str,
    grant_id: &str,
    version_id: &str,
    files: &FileServices,
) -> AppResult<FileOperationResult> {
    let file = files
        .access
        .resolve(owner, path, grant_id, true, Some(false))?;
    if files.access.is_open_in_other_window(owner, &file)? {
        return Ok(FileOperationResult::failure(FILE_OPEN_ERROR_CODE));
    }
    let restored = files.history.restore(&file, version_id).await?;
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
pub async fn files_rename(
    path: String,
    grant_id: String,
    new_name: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<FileOperationResult> {
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    let (mut result, renamed) = run_blocking_file_task("File rename task", move || {
        let state = app.state::<AppState>();
        rename_file_for_owner(&owner, &path, &grant_id, &new_name, &state.files)
    })
    .await?;

    let Some(RenamedFile {
        old_path,
        new_path,
        granted,
    }) = renamed
    else {
        return Ok(result);
    };

    let recent = state.files.recent.rename(&old_path, &new_path).await?;
    state
        .files
        .history
        .move_history(&old_path, &new_path)
        .await?;
    result.path = Some(granted.path);
    result.grant_id = Some(granted.grant_id);
    result.recent = Some(grant_recent_async(&window, recent).await?);
    Ok(result)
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
    let (file, mut result) = run_blocking_file_task("File delete task", move || {
        let state = app.state::<AppState>();
        delete_file_for_owner(&owner, &path, &grant_id, &state.files)
    })
    .await?;

    if result.success {
        let recent = state.files.recent.remove(&file).await?;
        state.files.history.delete_history(&file).await?;
        state.files.access.revoke_owner_path(window.label(), &file);
        result.recent = Some(grant_recent_async(&window, recent).await?);
    }
    Ok(result)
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

#[tauri::command]
pub async fn files_remove_recent(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<RecentFile>> {
    let file = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    let recent = state.files.recent.remove(&file).await?;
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

#[tauri::command]
pub async fn files_history_list(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<FileVersion>> {
    let file = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    state.files.history.list(&file).await
}

#[tauri::command]
pub async fn files_history_restore(
    path: String,
    grant_id: String,
    version_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<FileOperationResult> {
    restore_file_history_for_owner(window.label(), &path, &grant_id, &version_id, &state.files)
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

    #[test]
    fn cross_window_open_document_blocks_rename_and_delete_until_closed() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = workspace.join("report.txt");
        std::fs::write(&file, "original content").unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();

        let grant_a = services
            .access
            .grant_existing("window-a", &file, true, GrantSource::Dialog)
            .unwrap();
        let grant_b = services
            .access
            .grant_existing("window-b", &file, true, GrantSource::CurrentDocument)
            .unwrap();

        let (rename_result, renamed) = rename_file_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            "renamed.txt",
            &services,
        )
        .unwrap();
        assert!(!rename_result.success);
        assert_eq!(rename_result.error_code, Some(FILE_OPEN_ERROR_CODE));
        assert!(renamed.is_none());
        assert!(file.exists());
        assert!(!workspace.join("renamed.txt").exists());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "original content");

        let (_, delete_result) =
            delete_file_for_owner("window-a", &grant_a.path, &grant_a.grant_id, &services).unwrap();
        assert!(!delete_result.success);
        assert_eq!(delete_result.error_code, Some(FILE_OPEN_ERROR_CODE));
        assert!(file.exists());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "original content");

        // Closing the document in Window B unblocks Window A.
        services.access.revoke("window-b", &grant_b.grant_id);
        let (rename_ok, renamed) = rename_file_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            "renamed.txt",
            &services,
        )
        .unwrap();
        assert!(rename_ok.success);
        assert!(renamed.is_some());
        assert!(!file.exists());
        assert_eq!(
            std::fs::read_to_string(workspace.join("renamed.txt")).unwrap(),
            "original content"
        );
    }

    #[tokio::test]
    async fn cross_window_open_document_blocks_history_restore_until_closed() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = workspace.join("draft.txt");
        std::fs::write(&file, "v1 content").unwrap();
        let services = FileServices::new(temp.path().join("data"), workspace.clone()).unwrap();

        let canonical = std::fs::canonicalize(&file).unwrap();
        assert!(services.history.snapshot(&canonical, true).await.unwrap());
        std::fs::write(&canonical, "v2 content").unwrap();
        let versions = services.history.list(&canonical).await.unwrap();
        assert_eq!(versions.len(), 1);
        let v1_id = versions[0].id.clone();

        let grant_a = services
            .access
            .grant_existing("window-a", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_b = services
            .access
            .grant_existing("window-b", &canonical, true, GrantSource::CurrentDocument)
            .unwrap();

        let blocked = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &services,
        )
        .await
        .unwrap();
        assert!(!blocked.success);
        assert_eq!(blocked.error_code, Some(FILE_OPEN_ERROR_CODE));
        assert_eq!(std::fs::read_to_string(&canonical).unwrap(), "v2 content");

        // Closing the document in Window B allows Window A to restore v1.
        services.access.revoke("window-b", &grant_b.grant_id);
        let restored = restore_file_history_for_owner(
            "window-a",
            &grant_a.path,
            &grant_a.grant_id,
            &v1_id,
            &services,
        )
        .await
        .unwrap();
        assert!(restored.success);
        assert_eq!(restored.error_code, None);
        assert_eq!(std::fs::read_to_string(&canonical).unwrap(), "v1 content");
    }
}
