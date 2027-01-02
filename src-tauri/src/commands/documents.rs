use crate::{
    documents::{
        converter, envelope,
        fonts::SystemFont,
        presentation::{self, PresentationEditOperation, PresentationEditResult},
    },
    error::{AppError, AppResult},
    files::ensure_file_can_be_opened,
    state::AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(test)]
use std::collections::HashMap;
use std::{
    borrow::Cow,
    io::Cursor,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    Manager, State, WebviewWindow,
};
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;

use super::files::{validate_binary_ipc_size, MAX_BINARY_IPC_BYTES};

const MAX_PRESENTATION_IPC_BYTES: usize = MAX_BINARY_IPC_BYTES as usize;

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PresentationEditMetadata {
    pub operation: PresentationEditOperation,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub reuse_grant_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PresentationEditResponseMetadata {
    pub has_data: bool,
    pub slide_count: usize,
    pub current_slide_index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub slide: Option<presentation::PresentationSlideText>,
    pub converter: String,
    pub normalized_wmf_count: usize,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PreparedOfficeMetadata {
    pub converted_from_legacy: bool,
    // Serialize null explicitly so the generated DTO and renderer contract
    // agree that this field is always present but nullable.
    pub converter: Option<converter::PreparedOfficeConverter>,
    pub native_conversion_failed: bool,
    pub normalized_legacy_image_count: usize,
    pub normalized_table_count: usize,
    pub removed_underline_run_count: usize,
    pub normalized_wmf_count: usize,
}

fn encode_prepared_response(
    metadata: &PreparedOfficeMetadata,
    payload: converter::PreparedPayload,
) -> AppResult<Vec<u8>> {
    match payload {
        converter::PreparedPayload::Owned(data) => envelope::encode_owned(metadata, data),
        converter::PreparedPayload::Shared(data) => envelope::encode(metadata, &data),
    }
}

#[tauri::command]
pub async fn documents_prepare_word(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    let prepared = converter::prepare_word_with_metadata(&path).await?;
    let metadata = PreparedOfficeMetadata {
        converted_from_legacy: prepared.converted_from_legacy,
        converter: prepared.converter,
        native_conversion_failed: prepared.native_conversion_failed,
        normalized_legacy_image_count: prepared.normalized_legacy_image_count,
        normalized_table_count: prepared.normalized_table_count,
        removed_underline_run_count: prepared.removed_underline_run_count,
        normalized_wmf_count: 0,
    };
    Ok(Response::new(encode_prepared_response(
        &metadata,
        prepared.data,
    )?))
}

async fn read_bounded_from_handle(
    file: &mut tokio::fs::File,
    observed_len: Option<u64>,
    max_bytes: u64,
) -> AppResult<Vec<u8>> {
    if let Some(len) = observed_len {
        if len > max_bytes {
            return Err(AppError::new(
                crate::error::codes::FILE_TOO_LARGE,
                "File exceeds the 100 MiB IPC read limit",
            ));
        }
    }
    let max_plus_one = max_bytes.saturating_add(1);
    // Reserve `observed_len + 1` (capped at `max_bytes + 1`) so `read_to_end`'s
    // final EOF probe—or a single overflow byte if the file grew concurrently—
    // does not trigger `Vec` capacity doubling (e.g. 100 MiB -> 200 MiB).
    let initial_capacity = observed_len
        .map(|len| usize::try_from(len.saturating_add(1).min(max_plus_one)).unwrap_or(usize::MAX))
        .unwrap_or(0);
    let mut reader = file.take(max_plus_one);
    let mut buffered = Vec::with_capacity(initial_capacity);
    reader.read_to_end(&mut buffered).await?;
    if buffered.len() as u64 > max_bytes {
        return Err(AppError::new(
            crate::error::codes::FILE_TOO_LARGE,
            "File exceeds the 100 MiB IPC read limit",
        ));
    }
    Ok(buffered)
}

async fn read_file_bounded(path: &Path, max_bytes: u64) -> AppResult<Vec<u8>> {
    // Open once, fast-reject oversized files via handle metadata, and still
    // bound reads on the same open handle with `take(max_bytes + 1)` to close
    // the metadata/read TOCTOU window if the file grows concurrently.
    let mut file = tokio::fs::File::open(path).await?;
    let observed_len = file.metadata().await.ok().map(|metadata| metadata.len());
    read_bounded_from_handle(&mut file, observed_len, max_bytes).await
}

#[tauri::command]
pub async fn documents_read_file(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    const MAX_READ_FILE_BYTES: u64 = 100 * 1024 * 1024;
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    let buffered = read_file_bounded(&path, MAX_READ_FILE_BYTES).await?;
    Ok(Response::new(buffered))
}

#[tauri::command]
pub async fn documents_prepare_presentation(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    let prepared = converter::prepare_presentation_with_metadata(&path).await?;
    let metadata = PreparedOfficeMetadata {
        converted_from_legacy: prepared.converted_from_legacy,
        converter: prepared.converter,
        native_conversion_failed: false,
        normalized_legacy_image_count: 0,
        normalized_table_count: 0,
        removed_underline_run_count: 0,
        normalized_wmf_count: prepared.normalized_wmf_count,
    };
    Ok(Response::new(encode_prepared_response(
        &metadata,
        prepared.data,
    )?))
}

#[tauri::command]
pub async fn documents_prepare_spreadsheet(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    Ok(Response::new(converter::prepare_spreadsheet(&path).await?))
}

#[tauri::command]
pub async fn documents_edit_presentation(
    request: Request<'_>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let raw = match request.body() {
        InvokeBody::Raw(data) => data,
        InvokeBody::Json(_) => {
            return Err(AppError::invalid(
                "documents_edit_presentation requires a raw WAE1 request body",
            ))
        }
    };
    let (metadata, payload) =
        envelope::decode::<PresentationEditMetadata>(raw, MAX_PRESENTATION_IPC_BYTES)?;
    // Explicit index validation at the IPC boundary (wps_03 D6).
    metadata.operation.validate_indexes()?;
    let reuse_data =
        if let PresentationEditOperation::ReuseSlides { source_path, .. } = &metadata.operation {
            let source = state.files.access.resolve(
                window.label(),
                source_path,
                metadata
                    .reuse_grant_id
                    .as_deref()
                    .ok_or_else(|| AppError::denied("A source file grant is required"))?,
                false,
                Some(false),
            )?;
            ensure_file_can_be_opened(&source)?;
            Some(converter::prepare_presentation_for_reuse(&source).await?)
        } else {
            None
        };

    // Borrow `payload` directly from the IPC request inside `run_blocking` to
    // avoid cloning a full 100 MiB presentation buffer before editing.
    let operation = metadata.operation;
    let mut result: PresentationEditResult =
        run_blocking(|| presentation::edit_bytes(payload, operation, reuse_data.as_deref()))?;
    drop(reuse_data);

    let has_data = result.data.is_some();
    let payload = if let Some(data) = result.data.take() {
        let (data, normalized_wmf_count) = converter::normalize_presentation_media(data).await?;
        result.normalized_wmf_count = result
            .normalized_wmf_count
            .saturating_add(normalized_wmf_count);
        data
    } else {
        Vec::new()
    };
    let metadata = PresentationEditResponseMetadata {
        has_data,
        slide_count: result.slide_count,
        current_slide_index: result.current_slide_index,
        slide: result.slide,
        converter: result.converter.to_owned(),
        normalized_wmf_count: result.normalized_wmf_count,
    };
    Ok(Response::new(envelope::encode_owned(&metadata, payload)?))
}

#[tauri::command]
pub async fn documents_list_fonts(language: Option<String>) -> AppResult<Vec<SystemFont>> {
    tokio::task::spawn_blocking(move || crate::documents::fonts::list_system_fonts(language))
        .await
        .map_err(|error| AppError::internal(error.to_string()))
}

#[tauri::command]
pub async fn documents_read_font(font_id: String) -> AppResult<Response> {
    let data = tokio::task::spawn_blocking(move || crate::documents::fonts::read_font(&font_id))
        .await
        .map_err(|error| AppError::internal(error.to_string()))??;
    Ok(Response::new(data))
}

fn save_document_response(
    history_warning: Option<String>,
    saved_baseline: Option<SaveBaseline>,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("success".to_owned(), Value::Bool(true));
    if let Some(warning) = history_warning {
        obj.insert("historyWarning".to_owned(), Value::String(warning));
    }
    if let Some(baseline) = saved_baseline {
        if let Ok(baseline_value) = serde_json::to_value(baseline) {
            obj.insert("savedBaseline".to_owned(), baseline_value);
        }
    }
    Value::Object(obj)
}

#[cfg(test)]
pub(crate) async fn save_binary_and_seed_cache(
    history: &crate::files::history::HistoryStore,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    path: &Path,
    data: &[u8],
) -> AppResult<Option<String>> {
    let path_lock = crate::files::path_locks::path_lock(path);
    let _save_guard = path_lock.lock_owned().await;
    let history_warning = history.write_with_snapshot(path, data).await?;
    converter::seed_word_cache(path, data).await;
    agent_runtime.evict_attachment_cache_for_path(path);
    crate::documents::index::evict_document_index_for_path(path);
    Ok(history_warning)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SaveBaseline {
    pub modified_at_ms: u64,
    pub size: u64,
}

fn sample_saved_baseline(path: &Path) -> Option<SaveBaseline> {
    match std::fs::metadata(path) {
        Ok(metadata) => Some(SaveBaseline {
            modified_at_ms: crate::files::operations::system_time_ms(metadata.modified().ok()),
            size: metadata.len(),
        }),
        Err(error) => {
            log::warn!(
                "Failed to sample saved baseline for {}: {}",
                path.display(),
                error
            );
            None
        }
    }
}

fn verify_save_baseline(
    path: &Path,
    expected_baseline: Option<SaveBaseline>,
    force_overwrite: bool,
) -> AppResult<()> {
    if force_overwrite {
        return Ok(());
    }
    let Some(expected) = expected_baseline else {
        return Ok(());
    };
    match std::fs::metadata(path) {
        Ok(metadata) => {
            let current_size = metadata.len();
            let current_modified_at =
                crate::files::operations::system_time_ms(metadata.modified().ok());
            if current_size != expected.size || current_modified_at != expected.modified_at_ms {
                return Err(AppError::new(
                    crate::error::codes::FILE_CONFLICT,
                    "File was modified externally since it was loaded",
                )
                .with_details(serde_json::json!({
                    "modifiedAt": current_modified_at,
                    "size": current_size,
                    "exists": true,
                })));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(AppError::new(
            crate::error::codes::FILE_CONFLICT,
            "File was deleted or moved externally since it was loaded",
        )
        .with_details(serde_json::json!({
            "modifiedAt": 0,
            "size": 0,
            "exists": false,
        }))),
        Err(error) => Err(error.into()),
    }
}

async fn save_binary_with_grant_resolved(
    files: &crate::files::FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    owner: &str,
    grant_id: &str,
    data: &[u8],
    expected_baseline: Option<SaveBaseline>,
    force_overwrite: bool,
) -> AppResult<(Option<String>, PathBuf, Option<SaveBaseline>)> {
    let path = files
        .access
        .resolve_grant(owner, grant_id, true, Some(false))?;
    let path_lock = crate::files::path_locks::path_lock(&path);
    let _save_guard = path_lock.lock_owned().await;
    files
        .access
        .ensure_grant_active(owner, grant_id, &path, true, Some(false))?;
    verify_save_baseline(&path, expected_baseline, force_overwrite)?;
    let history_warning = files.history.write_with_snapshot(&path, data).await?;
    // Sample on-disk baseline while still holding `_save_guard` so concurrent
    // writes from peer windows cannot slip into this window's new baseline.
    let saved_baseline = sample_saved_baseline(&path);
    converter::seed_word_cache(&path, data).await;
    agent_runtime.evict_attachment_cache_for_path(&path);
    crate::documents::index::evict_document_index_for_path(&path);
    if let Err(error) = files
        .access
        .promote_save_dialog_to_current_document(owner, grant_id)
    {
        log::warn!(
            "Failed to promote SaveDialog grant after binary save for {}: {}",
            path.display(),
            error
        );
    }
    Ok((history_warning, path, saved_baseline))
}

#[cfg(test)]
pub(crate) async fn save_binary_with_grant(
    files: &crate::files::FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    owner: &str,
    grant_id: &str,
    data: &[u8],
) -> AppResult<Option<String>> {
    let (history_warning, _, _) =
        save_binary_with_grant_resolved(files, agent_runtime, owner, grant_id, data, None, false)
            .await?;
    Ok(history_warning)
}

#[tauri::command]
pub async fn documents_save_binary(
    request: Request<'_>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let data = raw_binary_body(request.body())?;
    let grant_id = raw_request_grant_id(&request)?;
    let expected_baseline = raw_request_expected_baseline(&request)?;
    let force_overwrite = raw_request_force_overwrite(&request)?;
    let (history_warning, path, saved_baseline) = save_binary_with_grant_resolved(
        &state.files,
        &state.agent_runtime,
        window.label(),
        grant_id,
        data,
        expected_baseline,
        force_overwrite,
    )
    .await?;
    state.notify_peer_windows_by_path(&window, &path, "save-binary", None);
    Ok(save_document_response(history_warning, saved_baseline))
}

fn raw_binary_body(body: &InvokeBody) -> AppResult<&[u8]> {
    match body {
        InvokeBody::Raw(data) => {
            validate_binary_ipc_size(data.len() as u64)?;
            Ok(data.as_slice())
        }
        InvokeBody::Json(_) => Err(AppError::invalid(
            "documents_save_binary requires a raw Uint8Array request body",
        )),
    }
}

async fn encode_text_bounded_async(
    text: String,
    encoding: String,
    max_bytes: u64,
) -> AppResult<Vec<u8>> {
    tokio::task::spawn_blocking(move || encode_text_bounded(text, &encoding, max_bytes))
        .await
        .map_err(|error| AppError::internal(format!("Text encoding task failed: {error}")))?
}

#[allow(clippy::too_many_arguments)]
async fn save_text_with_grant_resolved(
    files: &crate::files::FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    owner: &str,
    path: &str,
    grant_id: &str,
    text: String,
    encoding: String,
    expected_baseline: Option<SaveBaseline>,
    force_overwrite: bool,
) -> AppResult<(Option<String>, PathBuf, Option<SaveBaseline>)> {
    let resolved = files
        .access
        .resolve(owner, path, grant_id, true, Some(false))?;
    let data = if encoding.eq_ignore_ascii_case("utf-8") || encoding.eq_ignore_ascii_case("utf8") {
        validate_text_save_size(text.len() as u64, MAX_BINARY_IPC_BYTES)?;
        text.into_bytes()
    } else {
        encode_text_bounded_async(text, encoding, MAX_BINARY_IPC_BYTES).await?
    };
    let path_lock = crate::files::path_locks::path_lock(&resolved);
    let _save_guard = path_lock.lock_owned().await;
    files
        .access
        .ensure_grant_active(owner, grant_id, &resolved, true, Some(false))?;
    verify_save_baseline(&resolved, expected_baseline, force_overwrite)?;
    let history_warning = files
        .history
        .write_with_snapshot_owned(&resolved, data)
        .await?;
    // Sample on-disk baseline while still holding `_save_guard` so concurrent
    // writes from peer windows cannot slip into this window's new baseline.
    let saved_baseline = sample_saved_baseline(&resolved);
    agent_runtime.evict_attachment_cache_for_path(&resolved);
    crate::documents::index::evict_document_index_for_path(&resolved);
    if let Err(error) = files
        .access
        .promote_save_dialog_to_current_document(owner, grant_id)
    {
        log::warn!(
            "Failed to promote SaveDialog grant after text save for {}: {}",
            resolved.display(),
            error
        );
    }
    Ok((history_warning, resolved, saved_baseline))
}

#[cfg(test)]
pub(crate) async fn save_text_with_grant(
    files: &crate::files::FileServices,
    agent_runtime: &crate::agents::runtime::AgentRuntime,
    owner: &str,
    path: &str,
    grant_id: &str,
    text: String,
    encoding: String,
) -> AppResult<Option<String>> {
    let (history_warning, _, _) = save_text_with_grant_resolved(
        files,
        agent_runtime,
        owner,
        path,
        grant_id,
        text,
        encoding,
        None,
        false,
    )
    .await?;
    Ok(history_warning)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn documents_save_text(
    path: String,
    grant_id: String,
    text: String,
    encoding: String,
    expected_baseline: Option<SaveBaseline>,
    force_overwrite: Option<bool>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let (history_warning, resolved, saved_baseline) = save_text_with_grant_resolved(
        &state.files,
        &state.agent_runtime,
        window.label(),
        &path,
        &grant_id,
        text,
        encoding,
        expected_baseline,
        force_overwrite.unwrap_or(false),
    )
    .await?;
    state.notify_peer_windows_by_path(&window, &resolved, "save-text", None);
    Ok(save_document_response(history_warning, saved_baseline))
}

fn resolve_current_file_grant(
    access: &crate::files::access::AccessRegistry,
    owner: &str,
    path: &str,
    grant_id: String,
) -> AppResult<crate::files::models::GrantedPath> {
    let resolved = access.resolve(owner, path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&resolved)?;
    Ok(crate::files::models::GrantedPath {
        path: crate::files::path_string(&resolved)?,
        grant_id,
    })
}

#[cfg(test)]
async fn set_current_file_with_resolver<F, Fut>(
    current_files: &parking_lot::Mutex<HashMap<String, crate::files::models::GrantedPath>>,
    owner: &str,
    path: Option<String>,
    grant_id: Option<String>,
    resolve: F,
) -> AppResult<()>
where
    F: FnOnce(String, String) -> Fut,
    Fut: std::future::Future<Output = AppResult<crate::files::models::GrantedPath>>,
{
    if let Some(path) = path {
        let grant_id = grant_id.ok_or_else(|| AppError::denied("A file grant is required"))?;
        let granted = resolve(path, grant_id).await?;
        current_files.lock().insert(owner.to_owned(), granted);
    } else {
        current_files.lock().remove(owner);
    }
    Ok(())
}

async fn set_current_file_in_state<F, Fut>(
    state: &AppState,
    owner: &str,
    path: Option<String>,
    grant_id: Option<String>,
    seq: Option<u64>,
    resolve: F,
) -> AppResult<()>
where
    F: FnOnce(String, String) -> Fut,
    Fut: std::future::Future<Output = AppResult<crate::files::models::GrantedPath>>,
{
    if state.is_window_files_seq_stale(owner, seq) {
        return Ok(());
    }
    if let Some(path) = path {
        let grant_id = grant_id.ok_or_else(|| AppError::denied("A file grant is required"))?;
        let granted = match resolve(path, grant_id).await {
            Ok(granted) => granted,
            Err(error) => {
                if state.is_window_files_seq_stale(owner, seq) {
                    return Ok(());
                }
                return Err(error);
            }
        };
        state.set_window_current_file_with_seq(owner, Some(granted), seq);
    } else {
        state.set_window_current_file_with_seq(owner, None, seq);
    }
    Ok(())
}

#[tauri::command]
pub async fn documents_set_current_file(
    path: Option<String>,
    grant_id: Option<String>,
    seq: Option<u64>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    set_current_file_in_state(
        &state,
        window.label(),
        path,
        grant_id,
        seq,
        move |path, grant_id| async move {
            crate::commands::files::run_blocking_file_task(
                "Current file validation task",
                move || {
                    let state = app.state::<AppState>();
                    let granted =
                        resolve_current_file_grant(&state.files.access, &owner, &path, grant_id)?;
                    if let Err(error) = state
                        .files
                        .access
                        .promote_save_dialog_to_current_document(&owner, &granted.grant_id)
                    {
                        log::warn!(
                            "Failed to promote SaveDialog grant for active file {}: {}",
                            granted.path,
                            error
                        );
                    }
                    Ok(granted)
                },
            )
            .await
        },
    )
    .await?;
    Ok(serde_json::json!({ "success": true }))
}

#[tauri::command]
pub async fn documents_evict_idle_caches(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    state.evict_idle_caches(window.label());
    Ok(serde_json::json!({ "success": true }))
}

fn resolve_open_files_grants(
    access: &crate::files::access::AccessRegistry,
    owner: &str,
    files: Vec<crate::files::models::PathAccessRequest>,
) -> AppResult<Vec<crate::files::models::GrantedPath>> {
    let mut resolved_files = Vec::with_capacity(files.len());
    for request in files {
        let resolved =
            access.resolve(owner, &request.path, &request.grant_id, false, Some(false))?;
        ensure_file_can_be_opened(&resolved)?;
        resolved_files.push(crate::files::models::GrantedPath {
            path: crate::files::path_string(&resolved)?,
            grant_id: request.grant_id,
        });
    }
    Ok(resolved_files)
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn set_open_files_for_owner(
    owner: &str,
    files: Vec<crate::files::models::PathAccessRequest>,
    state: &AppState,
) -> AppResult<()> {
    let resolved_files = resolve_open_files_grants(&state.files.access, owner, files)?;
    state.set_window_open_files(owner, resolved_files);
    Ok(())
}

async fn set_open_files_in_state<F, Fut>(
    state: &AppState,
    owner: &str,
    files: Vec<crate::files::models::PathAccessRequest>,
    seq: Option<u64>,
    resolve: F,
) -> AppResult<()>
where
    F: FnOnce(Vec<crate::files::models::PathAccessRequest>) -> Fut,
    Fut: std::future::Future<Output = AppResult<Vec<crate::files::models::GrantedPath>>>,
{
    if state.is_window_files_seq_stale(owner, seq) {
        return Ok(());
    }
    let resolved_files = if files.is_empty() {
        Vec::new()
    } else {
        match resolve(files).await {
            Ok(resolved) => resolved,
            Err(error) => {
                if state.is_window_files_seq_stale(owner, seq) {
                    return Ok(());
                }
                return Err(error);
            }
        }
    };
    state.set_window_open_files_with_seq(owner, resolved_files, seq);
    Ok(())
}

#[tauri::command]
pub async fn documents_set_open_files(
    files: Vec<crate::files::models::PathAccessRequest>,
    seq: Option<u64>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let owner = window.label().to_owned();
    let app = window.app_handle().clone();
    set_open_files_in_state(
        &state,
        window.label(),
        files,
        seq,
        move |files| async move {
            crate::commands::files::run_blocking_file_task(
                "Open files validation task",
                move || {
                    let state = app.state::<AppState>();
                    resolve_open_files_grants(&state.files.access, &owner, files)
                },
            )
            .await
        },
    )
    .await?;
    Ok(serde_json::json!({ "success": true }))
}

/// Bounds how many PNG clipboard decodes may run at once. Even with a 96 MiB
/// final RGBA cap, decoding multiple near-limit images concurrently would stack
/// large pixel buffers; limiting to 1 active permit bounds peak memory.
static PNG_DECODE_SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();

const MAX_CLIPBOARD_PNG_BYTES: usize = 25 * 1024 * 1024;
const MAX_CLIPBOARD_PNG_PIXELS: u64 = 100_000_000;
/// Hard cap on the final 4-byte-per-pixel RGBA pixel buffer (`width * height * 4`),
/// checked before allocating any pixel buffer so 1 Bpp grayscale PNGs cannot
/// expand 4x past the memory budget.
const MAX_DECODED_PIXEL_BYTES: usize = 96 * 1024 * 1024;

fn png_decode_semaphore() -> &'static Semaphore {
    PNG_DECODE_SEMAPHORE.get_or_init(|| Semaphore::new(1))
}

#[tauri::command]
pub async fn documents_write_png_clipboard(request: Request<'_>) -> AppResult<Value> {
    let png = match request.body() {
        InvokeBody::Raw(data) => data.as_slice(),
        InvokeBody::Json(_) => {
            return Err(AppError::invalid(
                "documents_write_png_clipboard requires a raw Uint8Array request body",
            ))
        }
    };
    if png.is_empty() || png.len() > MAX_CLIPBOARD_PNG_BYTES {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG clipboard payload must be between 1 byte and 25 MiB",
        ));
    }

    // Hold the single permit across the blocking decode and clipboard handoff
    // so concurrent high-memory decodes stay strictly bounded.
    let _permit = png_decode_semaphore()
        .acquire()
        .await
        .map_err(|error| AppError::internal(format!("PNG decode semaphore closed: {error}")))?;

    run_blocking(|| {
        let (width, height, rgba) = decode_png_to_rgba(png)?;

        let mut clipboard = arboard::Clipboard::new().map_err(|error| {
            AppError::new(
                crate::error::codes::CLIPBOARD_UNAVAILABLE,
                error.to_string(),
            )
        })?;
        clipboard
            .set_image(arboard::ImageData {
                width: width as usize,
                height: height as usize,
                bytes: Cow::Owned(rgba),
            })
            .map_err(|error| {
                AppError::new(
                    crate::error::codes::CLIPBOARD_WRITE_FAILED,
                    error.to_string(),
                )
            })?;

        Ok(serde_json::json!({
            "success": true,
            "width": width,
            "height": height,
        }))
    })
}

fn decode_png_to_rgba(png: &[u8]) -> AppResult<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(Cursor::new(png));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            format!("Cannot decode PNG header: {error}"),
        )
    })?;
    let info = reader.info();
    // Checked arithmetic on the pixel count and final 4-byte-per-pixel RGBA
    // footprint BEFORE any pixel buffer allocation.
    let pixels = u64::from(info.width)
        .checked_mul(u64::from(info.height))
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::IMAGE_TOO_LARGE,
                "PNG dimensions overflow",
            )
        })?;
    if info.width == 0 || info.height == 0 || pixels > MAX_CLIPBOARD_PNG_PIXELS {
        return Err(AppError::new(
            crate::error::codes::IMAGE_TOO_LARGE,
            "PNG dimensions exceed the 100 megapixel clipboard limit",
        ));
    }
    let final_rgba_bytes = pixels
        .checked_mul(4)
        .and_then(|bytes| usize::try_from(bytes).ok())
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::IMAGE_TOO_LARGE,
                "PNG decoded RGBA buffer exceeds the per-image memory cap",
            )
        })?;
    if final_rgba_bytes > MAX_DECODED_PIXEL_BYTES {
        return Err(AppError::new(
            crate::error::codes::IMAGE_TOO_LARGE,
            "PNG decoded RGBA buffer exceeds the per-image memory cap",
        ));
    }

    let output_size = reader.output_buffer_size().ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG decoded size cannot be determined",
        )
    })?;
    if output_size > MAX_DECODED_PIXEL_BYTES {
        return Err(AppError::new(
            crate::error::codes::IMAGE_TOO_LARGE,
            "PNG decoded buffer exceeds the per-image memory cap",
        ));
    }
    let mut decoded = vec![0; output_size];
    let frame = reader.next_frame(&mut decoded).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            format!("Cannot decode PNG: {error}"),
        )
    })?;
    // Drop the PNG decoder state before expanding and handing off to the clipboard.
    drop(reader);

    let rgba = png_frame_to_rgba(decoded, frame.buffer_size(), frame.color_type)?;
    Ok((frame.width, frame.height, rgba))
}

/// Converts a decoded PNG frame buffer into RGBA in-place so peak memory stays
/// at or below the final RGBA footprint (<= 96 MiB) and the input buffer is
/// consumed before clipboard handoff.
fn png_frame_to_rgba(
    mut decoded: Vec<u8>,
    frame_len: usize,
    color_type: png::ColorType,
) -> AppResult<Vec<u8>> {
    if frame_len > decoded.len() {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG pixel buffer has an invalid length",
        ));
    }
    let channels = match color_type {
        png::ColorType::Rgba => {
            if frame_len % 4 != 0 || frame_len > MAX_DECODED_PIXEL_BYTES {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BINARY,
                    "PNG pixel buffer has an invalid length",
                ));
            }
            decoded.truncate(frame_len);
            return Ok(decoded);
        }
        png::ColorType::Rgb => 3,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Grayscale => 1,
        png::ColorType::Indexed => {
            return Err(AppError::new(
                crate::error::codes::INVALID_BINARY,
                "Indexed PNG was not expanded by the decoder",
            ))
        }
    };
    if frame_len % channels != 0 {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG pixel buffer has an invalid length",
        ));
    }
    let pixel_count = frame_len / channels;
    let rgba_len = pixel_count
        .checked_mul(4)
        .filter(|&len| len <= MAX_DECODED_PIXEL_BYTES)
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::IMAGE_TOO_LARGE,
                "PNG decoded RGBA buffer exceeds the per-image memory cap",
            )
        })?;

    // Expand backwards in-place: for channels < 4, destination index `i * 4`
    // is always >= source index `i * channels` and never overlaps unread pixels.
    decoded.resize(rgba_len, 0);
    for i in (0..pixel_count).rev() {
        let src = i * channels;
        let dst = i * 4;
        let pixel = match color_type {
            png::ColorType::Rgb => [decoded[src], decoded[src + 1], decoded[src + 2], 255],
            png::ColorType::GrayscaleAlpha => {
                let gray = decoded[src];
                [gray, gray, gray, decoded[src + 1]]
            }
            png::ColorType::Grayscale => {
                let gray = decoded[src];
                [gray, gray, gray, 255]
            }
            _ => unreachable!(),
        };
        decoded[dst..dst + 4].copy_from_slice(&pixel);
    }
    Ok(decoded)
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

fn raw_request_grant_id<'a>(request: &'a Request<'_>) -> AppResult<&'a str> {
    request
        .headers()
        .get("x-wae-grant-id")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::denied("An opaque file grant is required for binary access"))
}

fn raw_request_expected_baseline(request: &Request<'_>) -> AppResult<Option<SaveBaseline>> {
    let modified_header = request.headers().get("x-wae-expected-modified-at");
    let size_header = request.headers().get("x-wae-expected-size");
    match (modified_header, size_header) {
        (None, None) => Ok(None),
        (Some(modified_raw), Some(size_raw)) => {
            let modified_at_ms = modified_raw
                .to_str()
                .ok()
                .and_then(|raw| raw.trim().parse::<u64>().ok())
                .ok_or_else(|| AppError::invalid("Invalid x-wae-expected-modified-at header"))?;
            let size = size_raw
                .to_str()
                .ok()
                .and_then(|raw| raw.trim().parse::<u64>().ok())
                .ok_or_else(|| AppError::invalid("Invalid x-wae-expected-size header"))?;
            Ok(Some(SaveBaseline {
                modified_at_ms,
                size,
            }))
        }
        _ => Err(AppError::invalid(
            "Both x-wae-expected-modified-at and x-wae-expected-size headers are required together",
        )),
    }
}

fn raw_request_force_overwrite(request: &Request<'_>) -> AppResult<bool> {
    let Some(raw) = request.headers().get("x-wae-force-overwrite") else {
        return Ok(false);
    };
    let text = raw
        .to_str()
        .map_err(|_| AppError::invalid("Invalid x-wae-force-overwrite header"))?
        .trim();
    if text.eq_ignore_ascii_case("true") || text == "1" {
        Ok(true)
    } else if text.eq_ignore_ascii_case("false") || text == "0" || text.is_empty() {
        Ok(false)
    } else {
        Err(AppError::invalid("Invalid x-wae-force-overwrite header"))
    }
}

fn validate_text_save_size(size: u64, limit: u64) -> AppResult<()> {
    if size > limit {
        return Err(AppError::new(
            crate::error::codes::FILE_TOO_LARGE,
            "Text save payload exceeds the 100 MiB limit",
        )
        .with_details(serde_json::json!({
            "actualBytes": size,
            "limitBytes": limit,
        })));
    }
    Ok(())
}

fn encode_text_bounded(text: String, encoding: &str, max_bytes: u64) -> AppResult<Vec<u8>> {
    validate_text_save_size(text.len() as u64, max_bytes)?;
    match encoding.to_ascii_lowercase().as_str() {
        "utf-8" | "utf8" => Ok(text.into_bytes()),
        "utf-8-bom" => {
            const UTF8_BOM: [u8; 3] = [0xef, 0xbb, 0xbf];
            let total_bytes_u64 = (text.len() as u64).saturating_add(UTF8_BOM.len() as u64);
            validate_text_save_size(total_bytes_u64, max_bytes)?;
            let total_bytes = text
                .len()
                .checked_add(UTF8_BOM.len())
                .ok_or_else(|| AppError::invalid("Text save payload size overflow"))?;
            let mut out = Vec::with_capacity(total_bytes);
            out.extend_from_slice(&UTF8_BOM);
            out.extend_from_slice(text.as_bytes());
            Ok(out)
        }
        "utf-16le" => encode_utf16_bounded(&text, true, max_bytes),
        "utf-16be" => encode_utf16_bounded(&text, false, max_bytes),
        "gbk" => {
            let owned = {
                let (encoded, _, had_errors) = encoding_rs::GBK.encode(&text);
                if had_errors {
                    return Err(AppError::invalid(
                        "Document contains characters that cannot be represented in GBK; save as UTF-8 instead",
                    ));
                }
                match encoded {
                    std::borrow::Cow::Borrowed(_) => None,
                    std::borrow::Cow::Owned(bytes) => Some(bytes),
                }
            };
            match owned {
                None => Ok(text.into_bytes()),
                Some(bytes) => {
                    validate_text_save_size(bytes.len() as u64, max_bytes)?;
                    Ok(bytes)
                }
            }
        }
        other => Err(AppError::invalid(format!(
            "Unsupported text encoding: {other}"
        ))),
    }
}

#[cfg(test)]
fn encode_text(text: String, encoding: &str) -> AppResult<Vec<u8>> {
    encode_text_bounded(text, encoding, u64::MAX)
}

fn encode_utf16_bounded(text: &str, little_endian: bool, max_bytes: u64) -> AppResult<Vec<u8>> {
    let bom: [u8; 2] = if little_endian {
        [0xff, 0xfe]
    } else {
        [0xfe, 0xff]
    };
    let utf16_units: u64 = text.chars().map(|ch| ch.len_utf16() as u64).sum();
    let total_bytes_u64 = utf16_units
        .checked_mul(2)
        .and_then(|bytes| bytes.checked_add(bom.len() as u64))
        .unwrap_or(u64::MAX);
    validate_text_save_size(total_bytes_u64, max_bytes)?;

    let total_bytes = usize::try_from(total_bytes_u64)
        .map_err(|_| AppError::invalid("Text save payload size overflow"))?;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&bom);
    for unit in text.encode_utf16() {
        let bytes = if little_endian {
            unit.to_le_bytes()
        } else {
            unit.to_be_bytes()
        };
        out.extend_from_slice(&bytes);
    }
    debug_assert_eq!(out.len(), total_bytes);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_metadata_serializes_converter_as_explicit_null() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 0,
            normalized_table_count: 0,
            removed_underline_run_count: 0,
            normalized_wmf_count: 0,
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["converter"], Value::Null);
        assert_eq!(encoded["convertedFromLegacy"], false);
        assert_eq!(encoded["nativeConversionFailed"], false);
    }

    #[test]
    fn prepared_metadata_serializes_typed_converter_id() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: true,
            converter: Some(converter::PreparedOfficeConverter::Wps),
            native_conversion_failed: false,
            normalized_legacy_image_count: 0,
            normalized_table_count: 0,
            removed_underline_run_count: 0,
            normalized_wmf_count: 0,
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["converter"], "wps");
        assert_eq!(encoded["convertedFromLegacy"], true);
    }

    #[test]
    fn prepared_metadata_serializes_real_word_normalization_counts() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 2,
            normalized_table_count: 3,
            removed_underline_run_count: 4,
            normalized_wmf_count: 0,
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["normalizedLegacyImageCount"], 2);
        assert_eq!(encoded["normalizedTableCount"], 3);
        assert_eq!(encoded["removedUnderlineRunCount"], 4);
    }

    #[test]
    fn prepared_response_framing_matches_for_owned_and_shared_payloads() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 1,
            normalized_table_count: 2,
            removed_underline_run_count: 3,
            normalized_wmf_count: 0,
        };
        let bytes = vec![0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4];
        let owned =
            encode_prepared_response(&metadata, converter::PreparedPayload::Owned(bytes.clone()))
                .unwrap();
        let shared = encode_prepared_response(
            &metadata,
            converter::PreparedPayload::Shared(std::sync::Arc::from(bytes.as_slice())),
        )
        .unwrap();
        assert_eq!(owned, shared);
    }

    #[test]
    fn save_binary_body_is_borrowed_and_json_is_rejected() {
        let body = InvokeBody::Raw(vec![0, 1, 2, 255]);
        let original = match &body {
            InvokeBody::Raw(data) => data.as_ptr(),
            InvokeBody::Json(_) => unreachable!(),
        };
        let borrowed = raw_binary_body(&body).unwrap();
        assert_eq!(borrowed, [0, 1, 2, 255]);
        assert_eq!(borrowed.as_ptr(), original);

        let error = raw_binary_body(&InvokeBody::Json(Value::Null)).unwrap_err();
        assert_eq!(error.code, "invalid-argument");
    }

    fn build_png_with_header(width: u32, height: u32, color_type: png::ColorType) -> Vec<u8> {
        // Build a minimal valid PNG header (IHDR + empty IDAT + IEND) without
        // needing to compress gigabytes of pixels for oversized header tests.
        let color_byte: u8 = match color_type {
            png::ColorType::Grayscale => 0,
            png::ColorType::Rgb => 2,
            png::ColorType::Indexed => 3,
            png::ColorType::GrayscaleAlpha => 4,
            png::ColorType::Rgba => 6,
        };
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.push(8); // bit depth
        ihdr.push(color_byte);
        ihdr.push(0); // compression
        ihdr.push(0); // filter
        ihdr.push(0); // interlace

        fn crc32(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
            let mut crc: u32 = 0xffff_ffff;
            for &byte in chunk_type.iter().chain(data.iter()) {
                crc ^= u32::from(byte);
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xedb8_8320 & mask);
                }
            }
            !crc
        }

        fn push_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(chunk_type);
            out.extend_from_slice(data);
            out.extend_from_slice(&crc32(chunk_type, data).to_be_bytes());
        }

        let mut out = vec![137, 80, 78, 71, 13, 10, 26, 10];
        push_chunk(&mut out, b"IHDR", &ihdr);
        push_chunk(&mut out, b"IDAT", &[]);
        push_chunk(&mut out, b"IEND", &[]);
        out
    }

    #[test]
    fn rejects_grayscale_png_whose_rgba_expansion_exceeds_96_mib() {
        // 5000 x 5040 = 25,200,000 pixels: 1 Bpp grayscale is only ~24 MiB,
        // well below 96 MiB raw, but 4 Bpp RGBA expands to 100.8 MiB (> 96 MiB).
        let png = build_png_with_header(5000, 5040, png::ColorType::Grayscale);
        let error = decode_png_to_rgba(&png).unwrap_err();
        assert_eq!(error.code, crate::error::codes::IMAGE_TOO_LARGE);
    }

    #[test]
    fn in_place_png_frame_to_rgba_converts_all_color_types_accurately() {
        let gray = png_frame_to_rgba(vec![10, 200], 2, png::ColorType::Grayscale).unwrap();
        assert_eq!(gray, vec![10, 10, 10, 255, 200, 200, 200, 255]);

        let ga =
            png_frame_to_rgba(vec![50, 128, 90, 255], 4, png::ColorType::GrayscaleAlpha).unwrap();
        assert_eq!(ga, vec![50, 50, 50, 128, 90, 90, 90, 255]);

        let rgb = png_frame_to_rgba(vec![1, 2, 3, 4, 5, 6], 6, png::ColorType::Rgb).unwrap();
        assert_eq!(rgb, vec![1, 2, 3, 255, 4, 5, 6, 255]);

        let rgba = png_frame_to_rgba(vec![7, 8, 9, 10, 99, 99], 4, png::ColorType::Rgba).unwrap();
        assert_eq!(rgba, vec![7, 8, 9, 10]);
    }

    #[test]
    fn png_decode_semaphore_limits_concurrency_to_one_permit() {
        assert_eq!(png_decode_semaphore().available_permits(), 1);
    }

    #[test]
    fn encode_text_gbk_encodes_valid_ascii_and_chinese_text() {
        for text in ["", "hello world 123", "你好，世界", "Hello 你好 2026"] {
            let bytes = encode_text(text.to_owned(), "gbk").expect("valid GBK text should encode");
            let (expected, _, had_errors) = encoding_rs::GBK.encode(text);
            assert!(!had_errors);
            assert_eq!(bytes, expected.as_ref());

            let (decoded, _, decode_errors) = encoding_rs::GBK.decode(&bytes);
            assert!(!decode_errors);
            assert_eq!(decoded, text);
        }

        let upper_bytes =
            encode_text("中文测试".to_owned(), "GBK").expect("encoding name is case-insensitive");
        let (expected, _, _) = encoding_rs::GBK.encode("中文测试");
        assert_eq!(upper_bytes, expected.as_ref());
    }

    #[test]
    fn encode_text_gbk_rejects_unmappable_characters() {
        for text in ["hello 😀✅", "你好 🚀", "한국어", "扩展汉字 𠀀"] {
            let error = encode_text(text.to_owned(), "gbk")
                .expect_err("unmappable GBK text must return an error instead of HTML entities");
            assert_eq!(error.code, crate::error::codes::INVALID_ARGUMENT);
            assert!(
                error.message.contains("GBK") && error.message.contains("UTF-8"),
                "unexpected error message: {}",
                error.message
            );

            // The same content still encodes cleanly as UTF-8.
            let utf8 = encode_text(text.to_owned(), "utf-8")
                .expect("UTF-8 should encode all Unicode text");
            assert_eq!(utf8, text.as_bytes());
        }
    }

    #[test]
    fn encode_text_unicode_encodings_accept_characters_unmappable_in_gbk() {
        let text = "你好 🚀 😀";
        for encoding in ["utf-8", "utf-8-bom", "utf-16le", "utf-16be"] {
            let encoded = encode_text(text.to_owned(), encoding)
                .unwrap_or_else(|err| panic!("{encoding} must not reject Unicode text: {err}"));
            assert!(!encoded.is_empty());
        }
    }

    #[test]
    fn text_save_size_cap_matches_binary_ipc_limit() {
        assert!(validate_text_save_size(MAX_BINARY_IPC_BYTES, MAX_BINARY_IPC_BYTES).is_ok());
        let error =
            validate_text_save_size(MAX_BINARY_IPC_BYTES + 1, MAX_BINARY_IPC_BYTES).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        let details = error
            .details
            .expect("size cap error should include details");
        assert_eq!(details["actualBytes"], MAX_BINARY_IPC_BYTES + 1);
        assert_eq!(details["limitBytes"], MAX_BINARY_IPC_BYTES);
    }

    #[test]
    fn encode_text_bounded_enforces_pre_and_post_encode_limits() {
        let error = encode_text_bounded("你好世界".to_owned(), "gbk", 8).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["actualBytes"], 12);

        let error = encode_text_bounded("abcde".to_owned(), "utf-16le", 10).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["actualBytes"], 12);

        let error = encode_text_bounded("12345678".to_owned(), "utf-8-bom", 10).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["actualBytes"], 11);

        let ok = encode_text_bounded("1234567".to_owned(), "utf-8-bom", 10).unwrap();
        assert_eq!(ok.len(), 10);
    }

    #[test]
    fn encode_text_utf8_and_ascii_gbk_reuse_input_buffer_without_copy() {
        for encoding in ["utf-8", "utf8", "UTF-8", "gbk"] {
            let text = String::from("hello world 1234567890");
            let expected_ptr = text.as_ptr();
            let expected_cap = text.capacity();
            let encoded = encode_text_bounded(text, encoding, 1024)
                .unwrap_or_else(|err| panic!("{encoding} should succeed: {err}"));
            assert_eq!(encoded.as_ptr(), expected_ptr);
            assert_eq!(encoded.capacity(), expected_cap);
            assert_eq!(encoded, b"hello world 1234567890");
        }
    }

    #[test]
    fn encode_text_bom_and_utf16_preallocate_exact_capacity_and_encode_surrogates() {
        let sample = "A你🚀𠀀";

        let utf8_bom = encode_text(sample.to_owned(), "utf-8-bom").unwrap();
        assert_eq!(utf8_bom.len(), 3 + sample.len());
        assert_eq!(utf8_bom.capacity(), utf8_bom.len());
        assert_eq!(&utf8_bom[..3], &[0xef, 0xbb, 0xbf]);
        assert_eq!(&utf8_bom[3..], sample.as_bytes());

        let expected_units: Vec<u16> = sample.encode_utf16().collect();
        assert_eq!(expected_units.len(), 6);

        let utf16_le = encode_text(sample.to_owned(), "utf-16le").unwrap();
        assert_eq!(utf16_le.len(), 14);
        assert_eq!(utf16_le.capacity(), utf16_le.len());
        assert_eq!(&utf16_le[..2], &[0xff, 0xfe]);
        let decoded_le: Vec<u16> = utf16_le[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        assert_eq!(decoded_le, expected_units);

        let utf16_be = encode_text(sample.to_owned(), "utf-16be").unwrap();
        assert_eq!(utf16_be.len(), 14);
        assert_eq!(utf16_be.capacity(), utf16_be.len());
        assert_eq!(&utf16_be[..2], &[0xfe, 0xff]);
        let decoded_be: Vec<u16> = utf16_be[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
            .collect();
        assert_eq!(decoded_be, expected_units);
    }

    #[test]
    fn encode_text_bounded_handles_empty_bom_and_preallocation_limits() {
        let empty_utf8_bom = encode_text_bounded(String::new(), "utf-8-bom", 3).unwrap();
        assert_eq!(empty_utf8_bom, &[0xef, 0xbb, 0xbf]);
        assert_eq!(empty_utf8_bom.capacity(), 3);

        let err = encode_text_bounded(String::new(), "utf-8-bom", 2).unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 3);
        assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 2);

        for (encoding, expected_bom) in [("utf-16le", [0xff, 0xfe]), ("utf-16be", [0xfe, 0xff])] {
            let empty_utf16 = encode_text_bounded(String::new(), encoding, 2).unwrap();
            assert_eq!(empty_utf16, expected_bom);
            assert_eq!(empty_utf16.capacity(), 2);

            let err = encode_text_bounded(String::new(), encoding, 1).unwrap_err();
            assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
            assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 2);
            assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 1);
        }

        let err = encode_text_bounded("🚀𠀀".to_owned(), "utf-16be", 9).unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 10);
        assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 9);

        let ok = encode_text_bounded("🚀𠀀".to_owned(), "utf-16be", 10).unwrap();
        assert_eq!(ok.len(), 10);
        assert_eq!(ok.capacity(), 10);
    }

    #[test]
    fn save_document_response_includes_optional_history_warning() {
        let clean = save_document_response(None, None);
        assert_eq!(clean, serde_json::json!({ "success": true }));
        assert!(clean.get("historyWarning").is_none());
        assert!(clean.get("savedBaseline").is_none());

        let degraded = save_document_response(
            Some("Local version history could not be saved: Permission denied".to_owned()),
            None,
        );
        assert_eq!(degraded["success"], true);
        assert_eq!(
            degraded["historyWarning"],
            "Local version history could not be saved: Permission denied"
        );
        assert!(degraded.get("savedBaseline").is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_binary_saves_never_seed_stale_word_cache() {
        use std::io::Write as _;
        use zip::{write::SimpleFileOptions, ZipWriter};

        fn build_docx(text: &str) -> Vec<u8> {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            let opts = SimpleFileOptions::default();
            writer.start_file("[Content_Types].xml", opts).unwrap();
            writer.write_all(b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            writer.write_all(xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        }

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("concurrent.docx");
        let history = crate::files::history::HistoryStore::new(temp.path().join("history"));

        let payloads: Vec<Vec<u8>> = (0..12)
            .map(|i| {
                let pad = if i % 2 == 0 {
                    "a".repeat(64)
                } else {
                    "b".repeat(128 + i * 17)
                };
                build_docx(&format!("rev-{i:02}-{pad}"))
            })
            .collect();

        let runtime = std::sync::Arc::new(crate::agents::runtime::AgentRuntime::default());
        let mut handles = Vec::new();
        for payload in payloads {
            let history = history.clone();
            let runtime = std::sync::Arc::clone(&runtime);
            let path = path.clone();
            handles.push(tokio::spawn(async move {
                save_binary_and_seed_cache(&history, &runtime, &path, &payload)
                    .await
                    .unwrap();
            }));
        }
        for handle in handles {
            handle.await.unwrap();
        }

        let on_disk = tokio::fs::read(&path).await.unwrap();
        let prepared = converter::prepare_word_with_metadata(&path).await.unwrap();
        assert_eq!(
            prepared.data.as_ref(),
            on_disk.as_slice(),
            "Word prepare cache must match the final committed bytes on disk"
        );
    }

    #[tokio::test]
    async fn saved_dialog_target_and_session_save_succeed_after_64_plus_save_dialogs() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("app-data");
        let work_dir = temp.path().join("work");
        std::fs::create_dir_all(&work_dir).unwrap();
        let files = crate::files::FileServices::new(data_dir, work_dir.clone()).unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();

        let target = work_dir.join("notes.md");
        let save_grant = files.access.grant_save_target("main", &target).unwrap();

        // First save writes the file and promotes the SaveDialog grant to CurrentDocument.
        save_text_with_grant(
            &files,
            &runtime,
            "main",
            &save_grant.path,
            &save_grant.grant_id,
            "# Initial Draft\n".to_owned(),
            "utf-8".to_owned(),
        )
        .await
        .unwrap();

        let (_, writable, source) = files
            .access
            .resolve_with_source(
                "main",
                &save_grant.path,
                &save_grant.grant_id,
                true,
                Some(false),
            )
            .unwrap();
        assert!(writable);
        assert_eq!(source, crate::files::access::GrantSource::CurrentDocument);

        // Mint 70 (> 64) additional SaveDialog grants to exhaust the SaveDialog FIFO cap.
        for i in 0..70 {
            let other = work_dir.join(format!("export-{i}.pdf"));
            let _ = files.access.grant_save_target("main", &other).unwrap();
        }

        // Subsequent Ctrl+S save with the same grant_id still succeeds.
        save_text_with_grant(
            &files,
            &runtime,
            "main",
            &save_grant.path,
            &save_grant.grant_id,
            "# Updated Draft\n".to_owned(),
            "utf-8".to_owned(),
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            "# Updated Draft\n"
        );

        // Session persistence (files_session_save -> resolve_session_path) also succeeds.
        let stored = crate::commands::files::resolve_session_path(
            "main",
            &files,
            crate::files::models::PathAccessRequest {
                path: save_grant.path.clone(),
                grant_id: save_grant.grant_id.clone(),
            },
            false,
        )
        .unwrap();
        assert!(stored.writable);
        assert_eq!(
            stored.path,
            crate::files::path_string(&std::fs::canonicalize(&target).unwrap()).unwrap()
        );
    }

    #[tokio::test]
    async fn document_saves_evict_attachment_cache_for_saved_paths() {
        use crate::{
            agents::{
                models::{AgentAttachment, AttachmentSource, ChatMessage, ChatRole},
                runtime::AgentRuntime,
            },
            files::{access::GrantSource, FileServices},
        };
        use tokio_util::sync::CancellationToken;

        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        // 1. documents_save_text helper invalidates cached text attachment even on equal-length overwrite.
        let text_path = temp.path().join("note.txt");
        tokio::fs::write(&text_path, "before-111").await.unwrap();
        let canonical_text = tokio::fs::canonicalize(&text_path).await.unwrap();
        let text_grant = files
            .access
            .grant_existing("main", &canonical_text, true, GrantSource::Attachment)
            .unwrap();
        let text_msg = ChatMessage {
            role: ChatRole::User,
            content: "read note".to_owned(),
            attachments: Some(vec![AgentAttachment {
                path: text_grant.path.clone(),
                grant_id: text_grant.grant_id.clone(),
                name: "note.txt".to_owned(),
                source: AttachmentSource::Picker,
            }]),
        };
        let initial_text = runtime
            .attachment_context(
                "main",
                "conv-doc-text",
                &text_msg,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(initial_text.contains("before-111"));
        assert!(runtime.attachment_cache_bytes() > 0);

        save_text_with_grant(
            &files,
            &runtime,
            "main",
            &text_grant.path,
            &text_grant.grant_id,
            "after!-222".to_owned(),
            "utf-8".to_owned(),
        )
        .await
        .unwrap();
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "documents_save_text must evict cached attachment entries for the saved path"
        );
        let refreshed_text = runtime
            .attachment_context(
                "main",
                "conv-doc-text",
                &text_msg,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(refreshed_text.contains("after!-222"));

        // 2. documents_save_binary helper invalidates cached binary attachment.
        let bin_path = temp.path().join("binary.txt");
        tokio::fs::write(&bin_path, b"bin-v1-aaa").await.unwrap();
        let canonical_bin = tokio::fs::canonicalize(&bin_path).await.unwrap();
        let bin_grant = files
            .access
            .grant_existing("main", &canonical_bin, true, GrantSource::Attachment)
            .unwrap();
        let bin_msg = ChatMessage {
            role: ChatRole::User,
            content: "read binary".to_owned(),
            attachments: Some(vec![AgentAttachment {
                path: bin_grant.path,
                grant_id: bin_grant.grant_id,
                name: "binary.txt".to_owned(),
                source: AttachmentSource::Picker,
            }]),
        };
        runtime.clear_attachment_cache();
        let initial_bin = runtime
            .attachment_context(
                "main",
                "conv-doc-bin",
                &bin_msg,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(initial_bin.contains("bin-v1-aaa"));
        assert!(runtime.attachment_cache_bytes() > 0);

        save_binary_and_seed_cache(&files.history, &runtime, &canonical_bin, b"bin-v2-bbb")
            .await
            .unwrap();
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "documents_save_binary must evict cached attachment entries for the saved path"
        );
        let refreshed_bin = runtime
            .attachment_context(
                "main",
                "conv-doc-bin",
                &bin_msg,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(refreshed_bin.contains("bin-v2-bbb"));
    }

    #[test]
    fn encode_text_utf8_reuses_owned_string_buffer_without_copying() {
        for encoding in ["utf-8", "utf8", "UTF-8"] {
            let text = "zero-copy-payload-".repeat(64);
            let original_ptr = text.as_ptr();
            let encoded = encode_text_bounded(text, encoding, MAX_BINARY_IPC_BYTES).unwrap();
            assert_eq!(
                encoded.as_ptr(),
                original_ptr,
                "{encoding} must transfer owned String buffer via into_bytes() without copying"
            );
        }
    }

    #[test]
    fn encode_text_bounded_utf16_and_bom_preallocate_exact_capacity_and_handle_surrogate_pairs() {
        // "A😀" => 'A' (1 UTF-16 unit = 2 bytes) + '😀' (2 UTF-16 units = 4 bytes) + 2-byte BOM = 8 bytes.
        let sample = "A😀";
        assert_eq!(2 + sample.encode_utf16().count() * 2, 8);

        for (encoding, expected_bom, little_endian) in [
            ("utf-16le", [0xffu8, 0xfeu8], true),
            ("utf-16be", [0xfeu8, 0xffu8], false),
        ] {
            let err = encode_text_bounded(sample.to_owned(), encoding, 7).unwrap_err();
            assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
            assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 8);
            assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 7);

            let ok = encode_text_bounded(sample.to_owned(), encoding, 8).unwrap();
            assert_eq!(ok.len(), 8);
            assert_eq!(ok.capacity(), 8);
            assert_eq!(&ok[..2], &expected_bom);
            let units: Vec<u16> = ok[2..]
                .chunks_exact(2)
                .map(|pair| {
                    if little_endian {
                        u16::from_le_bytes([pair[0], pair[1]])
                    } else {
                        u16::from_be_bytes([pair[0], pair[1]])
                    }
                })
                .collect();
            assert_eq!(String::from_utf16(&units).unwrap(), sample);
        }

        let bom_ok = encode_text_bounded(sample.to_owned(), "utf-8-bom", 8).unwrap();
        assert_eq!(bom_ok.len(), 3 + sample.len());
        assert_eq!(bom_ok.capacity(), 3 + sample.len());
        assert_eq!(&bom_ok[..3], &[0xef, 0xbb, 0xbf]);
        assert_eq!(&bom_ok[3..], sample.as_bytes());
    }

    #[tokio::test]
    async fn encode_text_bounded_async_offloads_and_preserves_zero_copy_utf8() {
        let text = "async-encoded-text-".repeat(32);
        let original_ptr = text.as_ptr();
        let encoded = encode_text_bounded_async(text, "utf-8".to_owned(), MAX_BINARY_IPC_BYTES)
            .await
            .unwrap();
        assert_eq!(encoded.as_ptr(), original_ptr);

        let err = encode_text_bounded_async("abcde".to_owned(), "utf-16le".to_owned(), 10)
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 12);
    }

    #[tokio::test]
    async fn read_file_bounded_fast_rejects_oversized_metadata_and_guards_toctou_growth() {
        use tokio::io::AsyncWriteExt as _;

        let temp = tempfile::tempdir().unwrap();

        // 1. Exact-limit read succeeds without doubling capacity.
        let exact_path = temp.path().join("exact.bin");
        let exact_payload = vec![0x42u8; 4096];
        tokio::fs::write(&exact_path, &exact_payload).await.unwrap();
        let read_exact = read_file_bounded(&exact_path, 4096).await.unwrap();
        assert_eq!(read_exact, exact_payload);
        assert_eq!(read_exact.capacity(), 4097);

        // 2. Metadata fast-path rejects oversized files before reading.
        let oversized_path = temp.path().join("oversized.bin");
        tokio::fs::write(&oversized_path, vec![0x11u8; 4097])
            .await
            .unwrap();
        let err = read_file_bounded(&oversized_path, 4096).await.unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);

        // 3. TOCTOU fallback: file metadata initially <= limit, then grows concurrently.
        let growing_path = temp.path().join("growing.bin");
        tokio::fs::write(&growing_path, vec![0x22u8; 1024])
            .await
            .unwrap();
        let mut handle = tokio::fs::File::open(&growing_path).await.unwrap();
        let observed_len = handle.metadata().await.ok().map(|m| m.len());
        assert_eq!(observed_len, Some(1024));

        // Append past the limit after metadata was inspected.
        let mut appender = tokio::fs::OpenOptions::new()
            .append(true)
            .open(&growing_path)
            .await
            .unwrap();
        appender.write_all(&vec![0x33u8; 4096]).await.unwrap();
        appender.flush().await.unwrap();

        let err = read_bounded_from_handle(&mut handle, observed_len, 4096)
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
    }

    #[tokio::test]
    async fn set_current_file_validates_outside_lock_and_clears_on_none() {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let doc_path = temp.path().join("note.txt");
        tokio::fs::write(&doc_path, b"hello").await.unwrap();
        let granted = state
            .files
            .access
            .grant_existing(
                "main",
                &doc_path,
                true,
                crate::files::access::GrantSource::Dialog,
            )
            .unwrap();

        let lock_was_free_during_resolve =
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = lock_was_free_during_resolve.clone();
        let current_files = &parking_lot::Mutex::new(HashMap::new());
        let access = &state.files.access;

        set_current_file_with_resolver(
            current_files,
            "main",
            Some(granted.path.clone()),
            Some(granted.grant_id.clone()),
            |path, grant_id| async move {
                // Prove `current_files` is NOT locked while resolving/validating the file.
                let unlocked = current_files.try_lock().is_some();
                flag.store(unlocked, std::sync::atomic::Ordering::SeqCst);
                resolve_current_file_grant(access, "main", &path, grant_id)
            },
        )
        .await
        .unwrap();

        assert!(
            lock_was_free_during_resolve.load(std::sync::atomic::Ordering::SeqCst),
            "current_files lock must not be held during path resolution and validation"
        );
        assert_eq!(
            current_files
                .lock()
                .get("main")
                .map(|entry| entry.grant_id.as_str()),
            Some(granted.grant_id.as_str())
        );

        // Passing `path: None` must clear the window entry without invoking the resolver.
        let resolver_invoked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let invoked_flag = resolver_invoked.clone();
        set_current_file_with_resolver(current_files, "main", None, None, |_, _| async move {
            invoked_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            unreachable!("resolver must not run when clearing current file")
        })
        .await
        .unwrap();

        assert!(!resolver_invoked.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!state.current_files.lock().contains_key("main"));
    }

    #[test]
    fn set_open_files_requires_valid_grants_and_replaces_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let state =
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let file_a = temp.path().join("a.txt");
        let file_b = temp.path().join("b.txt");
        std::fs::write(&file_a, b"alpha").unwrap();
        std::fs::write(&file_b, b"beta").unwrap();
        let canonical_a = std::fs::canonicalize(&file_a).unwrap();
        let canonical_b = std::fs::canonicalize(&file_b).unwrap();

        let grant_b_a = state
            .files
            .access
            .grant_existing(
                "win-b",
                &canonical_a,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();
        let grant_other_b = state
            .files
            .access
            .grant_existing(
                "win-other",
                &canonical_b,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();

        set_open_files_for_owner(
            "win-b",
            vec![crate::files::models::PathAccessRequest {
                path: grant_b_a.path.clone(),
                grant_id: grant_b_a.grant_id.clone(),
            }],
            &state,
        )
        .unwrap();
        assert!(state.is_file_open_in_other_window("win-a", &file_a));

        // Including an unauthorized grant from another window must fail without clobbering win-b's existing open set.
        let err = set_open_files_for_owner(
            "win-b",
            vec![
                crate::files::models::PathAccessRequest {
                    path: grant_b_a.path.clone(),
                    grant_id: grant_b_a.grant_id.clone(),
                },
                crate::files::models::PathAccessRequest {
                    path: grant_other_b.path.clone(),
                    grant_id: grant_other_b.grant_id.clone(),
                },
            ],
            &state,
        )
        .unwrap_err();
        assert_eq!(err.code, crate::error::codes::ACCESS_DENIED);
        assert!(state.is_file_open_in_other_window("win-a", &file_a));
        assert!(!state.is_file_open_in_other_window("win-a", &file_b));

        // Passing an empty list clears the window's open set.
        set_open_files_for_owner("win-b", Vec::new(), &state).unwrap();
        assert!(!state.is_file_open_in_other_window("win-a", &file_a));
    }

    #[tokio::test]
    async fn set_current_file_drops_stale_seq_completing_after_none() {
        let temp = tempfile::tempdir().unwrap();
        let state = std::sync::Arc::new(
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let file_a = temp.path().join("slow-a.txt");
        tokio::fs::write(&file_a, b"alpha").await.unwrap();
        let canonical_a = std::fs::canonicalize(&file_a).unwrap();
        let grant_a = state
            .files
            .access
            .grant_existing(
                "win-1",
                &canonical_a,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();

        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let lock_free_during_resolve =
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

        let state_slow = std::sync::Arc::clone(&state);
        let lock_flag = std::sync::Arc::clone(&lock_free_during_resolve);
        let path_a = grant_a.path.clone();
        let grant_id_a = grant_a.grant_id.clone();

        // Request 1: seq=1, Some(A) starts first but finishes late.
        let slow_task = tokio::spawn(async move {
            let state_for_resolver = std::sync::Arc::clone(&state_slow);
            set_current_file_in_state(
                &state_slow,
                "win-1",
                Some(path_a),
                Some(grant_id_a),
                Some(1),
                move |path, grant_id| async move {
                    let unlocked = state_for_resolver.current_files.try_lock().is_some();
                    lock_flag.store(unlocked, std::sync::atomic::Ordering::SeqCst);
                    let _ = started_tx.send(());
                    let _ = release_rx.await;
                    resolve_current_file_grant(
                        &state_for_resolver.files.access,
                        "win-1",
                        &path,
                        grant_id,
                    )
                },
            )
            .await
        });

        started_rx.await.unwrap();

        // Request 2: seq=2, None arrives and commits while seq=1 is still resolving.
        set_current_file_in_state(&state, "win-1", None, None, Some(2), |_, _| async move {
            unreachable!("resolver must not run for None")
        })
        .await
        .unwrap();

        // Release slow seq=1 so it finishes after seq=2.
        let _ = release_tx.send(());
        slow_task.await.unwrap().unwrap();

        assert!(
            lock_free_during_resolve.load(std::sync::atomic::Ordering::SeqCst),
            "current_files lock must not be held during path resolution"
        );
        assert!(
            !state.current_files.lock().contains_key("win-1"),
            "stale seq=1 Some(A) must not overwrite newer seq=2 None"
        );
        assert!(
            !state.is_file_open_in_other_window("win-2", &canonical_a),
            "other window must not be blocked after stale seq=1 is discarded"
        );
    }

    #[tokio::test]
    async fn set_open_files_drops_stale_seq_and_shares_seq_with_set_current_file() {
        let temp = tempfile::tempdir().unwrap();
        let state = std::sync::Arc::new(
            AppState::for_test(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let file_a = temp.path().join("tab-a.txt");
        let file_b = temp.path().join("tab-b.txt");
        tokio::fs::write(&file_a, b"alpha").await.unwrap();
        tokio::fs::write(&file_b, b"beta").await.unwrap();
        let canonical_a = std::fs::canonicalize(&file_a).unwrap();
        let canonical_b = std::fs::canonicalize(&file_b).unwrap();

        let grant_a = state
            .files
            .access
            .grant_existing(
                "win-1",
                &canonical_a,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();
        let grant_b = state
            .files
            .access
            .grant_existing(
                "win-1",
                &canonical_b,
                true,
                crate::files::access::GrantSource::CurrentDocument,
            )
            .unwrap();

        let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let state_slow = std::sync::Arc::clone(&state);
        let req_a = vec![crate::files::models::PathAccessRequest {
            path: grant_a.path.clone(),
            grant_id: grant_a.grant_id.clone(),
        }];

        // Slow seq=1 set_open_files([A]).
        let slow_open = tokio::spawn(async move {
            let state_for_resolver = std::sync::Arc::clone(&state_slow);
            set_open_files_in_state(
                &state_slow,
                "win-1",
                req_a,
                Some(1),
                move |files| async move {
                    let _ = started_tx.send(());
                    let _ = release_rx.await;
                    resolve_open_files_grants(&state_for_resolver.files.access, "win-1", files)
                },
            )
            .await
        });

        started_rx.await.unwrap();

        // Faster seq=2 set_open_files([B]) commits first.
        let req_b = vec![crate::files::models::PathAccessRequest {
            path: grant_b.path.clone(),
            grant_id: grant_b.grant_id.clone(),
        }];
        let access_ref = &state.files.access;
        set_open_files_in_state(&state, "win-1", req_b, Some(2), move |files| async move {
            resolve_open_files_grants(access_ref, "win-1", files)
        })
        .await
        .unwrap();

        let _ = release_tx.send(());
        slow_open.await.unwrap().unwrap();

        assert!(!state.is_file_open_in_other_window("win-2", &canonical_a));
        assert!(state.is_file_open_in_other_window("win-2", &canonical_b));

        // Shared per-window seq: set_current_file with stale seq=1 must be ignored
        // after set_open_files committed seq=2, and seq=3 None clears the window.
        set_current_file_in_state(
            &state,
            "win-1",
            Some(grant_a.path.clone()),
            Some(grant_a.grant_id.clone()),
            Some(1),
            |_, _| async move { unreachable!("stale seq should short-circuit before resolver") },
        )
        .await
        .unwrap();
        assert!(!state.is_file_open_in_other_window("win-2", &canonical_a));
        assert!(state.is_file_open_in_other_window("win-2", &canonical_b));

        set_current_file_in_state(&state, "win-1", None, None, Some(3), |_, _| async move {
            unreachable!("resolver must not run for None")
        })
        .await
        .unwrap();
        assert!(!state.is_file_open_in_other_window("win-2", &canonical_b));
    }

    #[tokio::test]
    async fn concurrent_text_saves_with_same_baseline_allow_first_and_reject_second_with_file_conflict(
    ) {
        use crate::files::{access::GrantSource, operations::stat_file, FileServices};
        use std::sync::Arc;

        let temp = tempfile::tempdir().unwrap();
        let files = Arc::new(
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let runtime = Arc::new(crate::agents::runtime::AgentRuntime::default());

        let target = temp.path().join("shared.md");
        tokio::fs::write(&target, "initial").await.unwrap();
        let canonical = tokio::fs::canonicalize(&target).await.unwrap();
        let initial_stat = stat_file(&canonical).unwrap();
        let baseline = SaveBaseline {
            modified_at_ms: initial_stat.modified_at,
            size: initial_stat.size,
        };

        let grant_a = files
            .access
            .grant_existing("win-a", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_b = files
            .access
            .grant_existing("win-b", &canonical, true, GrantSource::Dialog)
            .unwrap();

        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let payload_a = "written-by-window-a-first".to_owned();
        let payload_b = "written-by-window-b-with-different-length".to_owned();

        let files_a = Arc::clone(&files);
        let runtime_a = Arc::clone(&runtime);
        let barrier_a = Arc::clone(&barrier);
        let path_a = grant_a.path.clone();
        let grant_id_a = grant_a.grant_id.clone();
        let text_a = payload_a.clone();
        let task_a = tokio::spawn(async move {
            barrier_a.wait().await;
            save_text_with_grant_resolved(
                &files_a,
                &runtime_a,
                "win-a",
                &path_a,
                &grant_id_a,
                text_a,
                "utf-8".to_owned(),
                Some(baseline),
                false,
            )
            .await
        });

        let files_b = Arc::clone(&files);
        let runtime_b = Arc::clone(&runtime);
        let barrier_b = Arc::clone(&barrier);
        let path_b = grant_b.path.clone();
        let grant_id_b = grant_b.grant_id.clone();
        let text_b = payload_b.clone();
        let task_b = tokio::spawn(async move {
            barrier_b.wait().await;
            save_text_with_grant_resolved(
                &files_b,
                &runtime_b,
                "win-b",
                &path_b,
                &grant_id_b,
                text_b,
                "utf-8".to_owned(),
                Some(baseline),
                false,
            )
            .await
        });

        let (res_a, res_b) = tokio::join!(task_a, task_b);
        let res_a = res_a.unwrap();
        let res_b = res_b.unwrap();

        let (winner_payload, conflict_err, loser_owner, loser_path, loser_grant_id, loser_payload) =
            match (res_a, res_b) {
                (Ok(_), Err(err)) => (
                    payload_a.as_str(),
                    err,
                    "win-b",
                    grant_b.path.as_str(),
                    grant_b.grant_id.as_str(),
                    payload_b.as_str(),
                ),
                (Err(err), Ok(_)) => (
                    payload_b.as_str(),
                    err,
                    "win-a",
                    grant_a.path.as_str(),
                    grant_a.grant_id.as_str(),
                    payload_a.as_str(),
                ),
                (Ok(_), Ok(_)) => {
                    panic!(
                        "both concurrent saves with identical baseline succeeded without conflict"
                    )
                }
                (Err(e1), Err(e2)) => {
                    panic!("both concurrent saves failed: {e1:?} / {e2:?}")
                }
            };

        assert_eq!(conflict_err.code, crate::error::codes::FILE_CONFLICT);
        let current_stat = stat_file(&canonical).unwrap();
        let details = conflict_err
            .details
            .as_ref()
            .expect("FILE_CONFLICT must include latest stat details");
        assert_eq!(details["exists"], true);
        assert_eq!(details["size"], current_stat.size);
        assert_eq!(details["modifiedAt"], current_stat.modified_at);
        assert_eq!(std::fs::read_to_string(&canonical).unwrap(), winner_payload);

        // Retrying with force_overwrite = true succeeds and updates disk.
        save_text_with_grant_resolved(
            &files,
            &runtime,
            loser_owner,
            loser_path,
            loser_grant_id,
            loser_payload.to_owned(),
            "utf-8".to_owned(),
            Some(baseline),
            true,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read_to_string(&canonical).unwrap(), loser_payload);
    }

    #[tokio::test]
    async fn concurrent_binary_saves_with_same_baseline_allow_first_and_reject_second_with_file_conflict(
    ) {
        use crate::files::{access::GrantSource, operations::stat_file, FileServices};
        use std::sync::Arc;

        let temp = tempfile::tempdir().unwrap();
        let files = Arc::new(
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let runtime = Arc::new(crate::agents::runtime::AgentRuntime::default());

        let target = temp.path().join("shared.bin");
        tokio::fs::write(&target, b"init").await.unwrap();
        let canonical = tokio::fs::canonicalize(&target).await.unwrap();
        let initial_stat = stat_file(&canonical).unwrap();
        let baseline = SaveBaseline {
            modified_at_ms: initial_stat.modified_at,
            size: initial_stat.size,
        };

        let grant_a = files
            .access
            .grant_existing("win-a", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_b = files
            .access
            .grant_existing("win-b", &canonical, true, GrantSource::Dialog)
            .unwrap();

        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let payload_a = b"binary-winner-a".to_vec();
        let payload_b = b"binary-payload-from-window-b-longer".to_vec();

        let files_a = Arc::clone(&files);
        let runtime_a = Arc::clone(&runtime);
        let barrier_a = Arc::clone(&barrier);
        let grant_id_a = grant_a.grant_id.clone();
        let bytes_a = payload_a.clone();
        let task_a = tokio::spawn(async move {
            barrier_a.wait().await;
            save_binary_with_grant_resolved(
                &files_a,
                &runtime_a,
                "win-a",
                &grant_id_a,
                &bytes_a,
                Some(baseline),
                false,
            )
            .await
        });

        let files_b = Arc::clone(&files);
        let runtime_b = Arc::clone(&runtime);
        let barrier_b = Arc::clone(&barrier);
        let grant_id_b = grant_b.grant_id.clone();
        let bytes_b = payload_b.clone();
        let task_b = tokio::spawn(async move {
            barrier_b.wait().await;
            save_binary_with_grant_resolved(
                &files_b,
                &runtime_b,
                "win-b",
                &grant_id_b,
                &bytes_b,
                Some(baseline),
                false,
            )
            .await
        });

        let (res_a, res_b) = tokio::join!(task_a, task_b);
        let res_a = res_a.unwrap();
        let res_b = res_b.unwrap();

        let (winner_bytes, conflict_err, loser_owner, loser_grant_id, loser_bytes) =
            match (res_a, res_b) {
                (Ok(_), Err(err)) => (
                    payload_a.as_slice(),
                    err,
                    "win-b",
                    grant_b.grant_id.as_str(),
                    payload_b.as_slice(),
                ),
                (Err(err), Ok(_)) => (
                    payload_b.as_slice(),
                    err,
                    "win-a",
                    grant_a.grant_id.as_str(),
                    payload_a.as_slice(),
                ),
                (Ok(_), Ok(_)) => {
                    panic!("both concurrent binary saves with identical baseline succeeded")
                }
                (Err(e1), Err(e2)) => {
                    panic!("both concurrent binary saves failed: {e1:?} / {e2:?}")
                }
            };

        assert_eq!(conflict_err.code, crate::error::codes::FILE_CONFLICT);
        let current_stat = stat_file(&canonical).unwrap();
        let details = conflict_err
            .details
            .as_ref()
            .expect("FILE_CONFLICT must include latest stat details");
        assert_eq!(details["exists"], true);
        assert_eq!(details["size"], current_stat.size);
        assert_eq!(details["modifiedAt"], current_stat.modified_at);
        assert_eq!(std::fs::read(&canonical).unwrap(), winner_bytes);

        // Retrying with force_overwrite = true succeeds.
        save_binary_with_grant_resolved(
            &files,
            &runtime,
            loser_owner,
            loser_grant_id,
            loser_bytes,
            Some(baseline),
            true,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&canonical).unwrap(), loser_bytes);
    }

    #[tokio::test]
    async fn save_text_returns_saved_baseline_and_detects_peer_overwrite_conflict() {
        use crate::files::{access::GrantSource, operations::stat_file, FileServices};

        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();

        let target = temp.path().join("notes.txt");
        tokio::fs::write(&target, "v0").await.unwrap();
        let canonical = tokio::fs::canonicalize(&target).await.unwrap();
        let initial_stat = stat_file(&canonical).unwrap();
        let initial_baseline = SaveBaseline {
            modified_at_ms: initial_stat.modified_at,
            size: initial_stat.size,
        };

        let grant_w1 = files
            .access
            .grant_existing("win-1", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_w2 = files
            .access
            .grant_existing("win-2", &canonical, true, GrantSource::Dialog)
            .unwrap();

        let (warning, _, saved_baseline) = save_text_with_grant_resolved(
            &files,
            &runtime,
            "win-1",
            &grant_w1.path,
            &grant_w1.grant_id,
            "edit-e1-from-w1".to_owned(),
            "utf-8".to_owned(),
            Some(initial_baseline),
            false,
        )
        .await
        .unwrap();
        assert!(warning.is_none());
        let b1 = saved_baseline.expect("save_text must return sampled savedBaseline");
        let stat_after_e1 = stat_file(&canonical).unwrap();
        assert_eq!(b1.modified_at_ms, stat_after_e1.modified_at);
        assert_eq!(b1.size, stat_after_e1.size);

        let response = save_document_response(Some("hist warn".to_owned()), Some(b1));
        assert_eq!(response["success"], true);
        assert_eq!(response["historyWarning"], "hist warn");
        assert_eq!(response["savedBaseline"]["modifiedAtMs"], b1.modified_at_ms);
        assert_eq!(response["savedBaseline"]["size"], b1.size);

        // Peer window W2 overwrites with E2 after W1 releases path_lock.
        let (_, _, b2) = save_text_with_grant_resolved(
            &files,
            &runtime,
            "win-2",
            &grant_w2.path,
            &grant_w2.grant_id,
            "edit-e2-from-peer-window-w2-longer".to_owned(),
            "utf-8".to_owned(),
            Some(b1),
            false,
        )
        .await
        .unwrap();
        let b2 = b2.expect("peer save_text must return sampled savedBaseline");
        assert_ne!(b2.size, b1.size);

        // W1 saves E3 carrying its own E1 baseline b1 -> must fail with FILE_CONFLICT.
        let conflict = save_text_with_grant_resolved(
            &files,
            &runtime,
            "win-1",
            &grant_w1.path,
            &grant_w1.grant_id,
            "edit-e3-from-w1".to_owned(),
            "utf-8".to_owned(),
            Some(b1),
            false,
        )
        .await
        .expect_err("W1 save E3 with stale E1 baseline must fail with FILE_CONFLICT");
        assert_eq!(conflict.code, crate::error::codes::FILE_CONFLICT);
        assert_eq!(
            std::fs::read_to_string(&canonical).unwrap(),
            "edit-e2-from-peer-window-w2-longer"
        );
    }

    #[tokio::test]
    async fn save_binary_returns_saved_baseline_and_detects_peer_overwrite_conflict() {
        use crate::files::{access::GrantSource, operations::stat_file, FileServices};

        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let runtime = crate::agents::runtime::AgentRuntime::default();

        let target = temp.path().join("doc.bin");
        tokio::fs::write(&target, b"v0").await.unwrap();
        let canonical = tokio::fs::canonicalize(&target).await.unwrap();
        let initial_stat = stat_file(&canonical).unwrap();
        let initial_baseline = SaveBaseline {
            modified_at_ms: initial_stat.modified_at,
            size: initial_stat.size,
        };

        let grant_w1 = files
            .access
            .grant_existing("win-1", &canonical, true, GrantSource::Dialog)
            .unwrap();
        let grant_w2 = files
            .access
            .grant_existing("win-2", &canonical, true, GrantSource::Dialog)
            .unwrap();

        let (warning, _, saved_baseline) = save_binary_with_grant_resolved(
            &files,
            &runtime,
            "win-1",
            &grant_w1.grant_id,
            b"binary-e1-w1",
            Some(initial_baseline),
            false,
        )
        .await
        .unwrap();
        assert!(warning.is_none());
        let b1 = saved_baseline.expect("save_binary must return sampled savedBaseline");
        let stat_after_e1 = stat_file(&canonical).unwrap();
        assert_eq!(b1.modified_at_ms, stat_after_e1.modified_at);
        assert_eq!(b1.size, stat_after_e1.size);

        // Peer window W2 overwrites with E2 after W1 releases path_lock.
        let (_, _, b2) = save_binary_with_grant_resolved(
            &files,
            &runtime,
            "win-2",
            &grant_w2.grant_id,
            b"binary-e2-from-peer-window-w2-longer",
            Some(b1),
            false,
        )
        .await
        .unwrap();
        let b2 = b2.expect("peer save_binary must return sampled savedBaseline");
        assert_ne!(b2.size, b1.size);

        // W1 saves E3 carrying its own E1 baseline b1 -> must fail with FILE_CONFLICT.
        let conflict = save_binary_with_grant_resolved(
            &files,
            &runtime,
            "win-1",
            &grant_w1.grant_id,
            b"binary-e3-w1",
            Some(b1),
            false,
        )
        .await
        .expect_err("W1 binary save E3 with stale E1 baseline must fail with FILE_CONFLICT");
        assert_eq!(conflict.code, crate::error::codes::FILE_CONFLICT);
        assert_eq!(
            std::fs::read(&canonical).unwrap(),
            b"binary-e2-from-peer-window-w2-longer"
        );
    }
}
