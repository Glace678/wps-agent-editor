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
    // Calling move_history with identical source and destination drains any
    // pending open-time background snapshots and synchronizes with the history
    // store lock without mutating disk or failing on history index errors.
    if let Err(error) = files.history.move_history(old_path, old_path).await {
        log::warn!(
            "Failed to drain pending history snapshots before renaming {}: {error}",
            old_path.display()
        );
    }
}

type RenamedFileGrant = (PathBuf, PathBuf, GrantedPath);

fn perform_rename_and_swap_grants(
    owner: &str,
    path: &str,
    grant_id: &str,
    new_name: &str,
    files: &FileServices,
) -> AppResult<(FileOperationResult, Option<RenamedFileGrant>)> {
    let old_path = resolve_rename_source(owner, path, grant_id, files)?;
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
    Ok((result, Some((old_path, new_path, granted))))
}

async fn apply_post_rename_metadata(
    files: &FileServices,
    old_path: &Path,
    new_path: &Path,
) -> Option<Vec<crate::files::models::StoredRecentFile>> {
    let recent = match files.recent.rename(old_path, new_path).await {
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
    if let Err(error) = files.history.move_history(old_path, new_path).await {
        log::warn!(
            "Failed to move file history after renaming {} to {}: {error}",
            old_path.display(),
            new_path.display()
        );
    }
    recent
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

    drain_history_before_rename(&state.files, &old_path).await;

    let app = window.app_handle().clone();
    let (mut result, renamed) = run_blocking_file_task("File rename task", move || {
        let state = app.state::<AppState>();
        perform_rename_and_swap_grants(&owner, &path, &grant_id, &new_name, &state.files)
    })
    .await?;

    let Some((old_path, new_path, granted)) = renamed else {
        return Ok(result);
    };

    let recent = apply_post_rename_metadata(&state.files, &old_path, &new_path).await;
    result.path = Some(granted.path);
    result.grant_id = Some(granted.grant_id);
    if let Some(entries) = recent {
        match grant_recent_async(&window, entries).await {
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
        let file = state
            .files
            .access
            .resolve(&owner, &path, &grant_id, true, Some(false))?;
        let result = operations::trash_file(&file)?;
        Ok((file, result))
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
    let file = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, true, Some(false))?;
    let restored = state.files.history.restore(&file, &version_id).await?;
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

        // Saving with a non-canonical activeFile pointing to an open file must succeed
        // and persist the canonical path from open_files.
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

        // An activeFile that does not match any open file must still be rejected.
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

        // Loading a session containing transiently offline paths must skip them for live
        // grants without overwriting file-session.json on disk.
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

    async fn run_rename_flow_for_test(
        owner: &str,
        path: &str,
        grant_id: &str,
        new_name: &str,
        files: &FileServices,
    ) -> AppResult<FileOperationResult> {
        let old_path = resolve_rename_source(owner, path, grant_id, files)?;
        drain_history_before_rename(files, &old_path).await;
        let (mut result, renamed) =
            perform_rename_and_swap_grants(owner, path, grant_id, new_name, files)?;
        let Some((old_path, new_path, granted)) = renamed else {
            return Ok(result);
        };
        let recent = apply_post_rename_metadata(files, &old_path, &new_path).await;
        result.path = Some(granted.path);
        result.grant_id = Some(granted.grant_id);
        if let Some(entries) = recent {
            result.recent = Some(grant_recent(owner, files, entries));
        }
        Ok(result)
    }

    #[tokio::test]
    async fn files_rename_drains_pending_history_before_disk_rename_and_moves_history() {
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

        // Simulate files_open scheduling a background snapshot immediately before rename.
        services.history.snapshot_background(&canonical_old);

        let result =
            run_rename_flow_for_test("main", &grant.path, &grant.grant_id, "after.txt", &services)
                .await
                .unwrap();
        assert!(result.success);
        let new_path_str = result.path.expect("renamed path");
        let new_grant_id = result.grant_id.expect("renamed grant id");

        assert!(!old_file.exists());
        let new_file = workspace.join("after.txt");
        assert_eq!(std::fs::read(&new_file).unwrap(), b"initial draft");

        // Old grant must be revoked; new grant must resolve to the renamed file.
        assert_eq!(
            services
                .access
                .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
                .unwrap_err()
                .code,
            "access-denied"
        );
        let canonical_new = services
            .access
            .resolve("main", &new_path_str, &new_grant_id, true, Some(false))
            .unwrap();

        // The pending open-time snapshot must have been drained before disk rename and
        // moved to the new path's history directory.
        let versions = services.history.list(&canonical_new).await.unwrap();
        assert_eq!(
            versions.len(),
            1,
            "expected open-time background snapshot to be preserved across rename"
        );
        assert_no_leaked_tmp_files(&data);
        assert_no_leaked_tmp_files(&workspace);
    }

    #[tokio::test]
    async fn files_rename_succeeds_best_effort_when_recent_or_history_store_fails() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("data");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let old_file = workspace.join("report.txt");
        std::fs::write(&old_file, b"important content").unwrap();

        let services = FileServices::new(data.clone(), workspace.clone()).unwrap();
        let grant = services
            .access
            .grant_existing("main", &old_file, true, GrantSource::CurrentDocument)
            .unwrap();
        let canonical_old = services
            .access
            .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
            .unwrap();
        assert!(services
            .history
            .snapshot(&canonical_old, true)
            .await
            .unwrap());

        // Trigger UNSUPPORTED_DATA_VERSION in recent-files.json so recent.rename fails.
        std::fs::write(
            data.join("recent-files.json"),
            br#"{"version":2,"entries":[]}"#,
        )
        .unwrap();

        // Also make file-history read-only on Unix so history.move_history fails.
        let history_root = data.join("file-history");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&history_root, std::fs::Permissions::from_mode(0o555))
                .unwrap();
        }

        let rename_outcome =
            run_rename_flow_for_test("main", &grant.path, &grant.grant_id, "final.txt", &services)
                .await;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&history_root, std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }

        let result = rename_outcome.expect("rename must not abort after disk rename");
        assert!(result.success);
        let new_path_str = result.path.expect("new path must be returned");
        let new_grant_id = result.grant_id.expect("new grant_id must be returned");
        assert!(
            result.recent.is_none(),
            "recent should be omitted when recent store update fails"
        );

        // Disk rename succeeded, old grant is revoked, and new grant is usable.
        assert!(!old_file.exists());
        assert_eq!(
            std::fs::read(workspace.join("final.txt")).unwrap(),
            b"important content"
        );
        assert_eq!(
            services
                .access
                .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
                .unwrap_err()
                .code,
            "access-denied"
        );
        assert!(services
            .access
            .resolve("main", &new_path_str, &new_grant_id, true, Some(false))
            .is_ok());

        // UNSUPPORTED_DATA_VERSION check on recent store must remain intact.
        assert_eq!(
            services.recent.list().await.unwrap_err().code,
            "unsupported-data-version"
        );
        assert_no_leaked_tmp_files(&data);
        assert_no_leaked_tmp_files(&workspace);
    }
}
