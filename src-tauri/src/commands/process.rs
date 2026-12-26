use super::SuccessResult;
use crate::{
    error::{AppError, AppResult},
    files::ensure_file_can_be_opened,
    process::{
        debugger::{DebugBreakpoint, DebugCommand, DebugStartResult},
        dependencies::DependencyStatus,
        runner::CodeRunResult,
        terminal::{TerminalEvent, TerminalStartResult},
    },
    state::AppState,
};
use serde::Deserialize;
use serde_json::Value;
use tauri::{ipc::Channel, State, WebviewWindow};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugStartRequest {
    session_id: String,
    path: String,
    grant_id: String,
    #[serde(default)]
    breakpoints: Vec<DebugBreakpoint>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugCommandRequest {
    command: DebugCommand,
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugEvaluateRequest {
    expression: String,
    id: String,
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStartRequest {
    session_id: String,
    cwd: Option<String>,
    grant_id: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteRequest {
    session_id: String,
    #[serde(alias = "text", alias = "input")]
    data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeRequest {
    session_id: String,
    cols: u16,
    rows: u16,
}

#[tauri::command]
pub async fn process_probe_dependencies() -> AppResult<Vec<DependencyStatus>> {
    let mut dependencies = crate::process::dependencies::probe_all().await;
    for converter in crate::documents::converter::probe_office_converters().await {
        if let Some(existing) = dependencies
            .iter_mut()
            .find(|dependency| dependency.id == converter.id)
        {
            existing.available = converter.available;
            existing.path = converter.path;
            existing.version = converter.version;
            for capability in converter.capabilities {
                if !existing.capabilities.contains(&capability) {
                    existing.capabilities.push(capability);
                }
            }
        } else {
            dependencies.push(DependencyStatus {
                id: converter.id,
                available: converter.available,
                path: converter.path,
                version: converter.version,
                capabilities: converter.capabilities,
            });
        }
    }
    Ok(dependencies)
}

#[tauri::command]
pub async fn process_run_code(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<CodeRunResult> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    crate::process::runner::run_file(&path).await
}

#[tauri::command]
pub async fn process_debug_start(
    request: DebugStartRequest,
    on_event: Channel<Value>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<DebugStartResult> {
    let path = state.files.access.resolve(
        window.label(),
        &request.path,
        &request.grant_id,
        false,
        Some(false),
    )?;
    ensure_file_can_be_opened(&path)?;
    crate::process::debugger::start(
        window,
        on_event,
        request.session_id,
        path,
        request.breakpoints,
    )
}

#[tauri::command]
pub async fn process_debug_stop(
    session_id: String,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    Ok(SuccessResult {
        success: crate::process::debugger::stop(&window, &session_id)?,
    })
}

#[tauri::command]
pub async fn process_debug_command(
    request: DebugCommandRequest,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    crate::process::debugger::send_command(&window, &request.session_id, request.command)?;
    Ok(SuccessResult { success: true })
}

#[tauri::command]
pub async fn process_debug_evaluate(
    request: DebugEvaluateRequest,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    crate::process::debugger::evaluate(
        &window,
        &request.session_id,
        request.expression,
        request.id,
    )?;
    Ok(SuccessResult { success: true })
}

#[tauri::command]
pub async fn process_terminal_start(
    request: TerminalStartRequest,
    on_event: Channel<TerminalEvent>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<TerminalStartResult> {
    // wps_01 N-9: a terminal inherits the full powers of the user (the child
    // can cd and write anywhere the user can), so starting one from a
    // read-only grant contradicted the read/write capability split. Both
    // grant-backed paths now require a writable directory grant. The grantless
    // default (the user's home) stays, as no read-only grant is involved there.
    let cwd = match request.cwd {
        Some(path) => state.files.access.resolve(
            window.label(),
            &path,
            request
                .grant_id
                .as_deref()
                .ok_or_else(|| crate::error::AppError::denied("A directory grant is required"))?,
            true,
            Some(true),
        )?,
        None if request.grant_id.is_some() => state.files.access.resolve_grant(
            window.label(),
            request.grant_id.as_deref().expect("grant id checked"),
            true,
            Some(true),
        )?,
        None => state.files.home_dir().to_path_buf(),
    };
    let cols = request.cols.unwrap_or(120);
    let rows = request.rows.unwrap_or(30);
    let session_id = request.session_id;
    tokio::task::spawn_blocking(move || {
        crate::process::terminal::start(window, on_event, session_id, cwd, cols, rows)
    })
    .await
    .map_err(|error| AppError::internal(format!("Terminal start task failed: {error}")))?
}

#[tauri::command]
pub async fn process_terminal_write(
    request: TerminalWriteRequest,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    tokio::task::spawn_blocking(move || {
        crate::process::terminal::write(&window, &request.session_id, request.data)
    })
    .await
    .map_err(|error| AppError::internal(format!("Terminal write task failed: {error}")))??;
    Ok(SuccessResult { success: true })
}

#[tauri::command]
pub async fn process_terminal_resize(
    request: TerminalResizeRequest,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    tokio::task::spawn_blocking(move || {
        crate::process::terminal::resize(&window, &request.session_id, request.cols, request.rows)
    })
    .await
    .map_err(|error| AppError::internal(format!("Terminal resize task failed: {error}")))??;
    Ok(SuccessResult { success: true })
}

#[tauri::command]
pub async fn process_terminal_kill(
    session_id: String,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    let window_label = window.label().to_owned();
    let success = tokio::task::spawn_blocking(move || {
        crate::process::terminal::kill(&window_label, &session_id)
    })
    .await
    .map_err(|error| AppError::internal(format!("Terminal kill task failed: {error}")))??;
    Ok(SuccessResult { success })
}
