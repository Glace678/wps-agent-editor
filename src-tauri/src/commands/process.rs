use super::SuccessResult;
use crate::{
    error::{codes, AppError, AppResult},
    files::{access::AccessRegistry, ensure_file_can_be_opened},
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
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tauri::{ipc::Channel, Manager, State, WebviewWindow};
use tokio::sync::Semaphore;

const MAX_CONCURRENT_CODE_RUNS: usize = 4;

fn code_run_semaphore() -> &'static Semaphore {
    static SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Semaphore::new(MAX_CONCURRENT_CODE_RUNS))
}

async fn run_code_with_limit<F, Fut>(semaphore: &Semaphore, run: F) -> AppResult<CodeRunResult>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<CodeRunResult>>,
{
    let _permit = semaphore
        .acquire()
        .await
        .map_err(|error| AppError::internal(format!("Code run semaphore closed: {error}")))?;
    run().await
}

async fn run_code_with_window_epoch<F, Fut>(
    semaphore: &Semaphore,
    state: &AppState,
    window_label: &str,
    captured_epoch: u64,
    run: F,
) -> AppResult<CodeRunResult>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<CodeRunResult>>,
{
    run_code_with_limit(semaphore, || async move {
        if !state.is_window_epoch_current(window_label, captured_epoch) {
            return Err(AppError::new(
                codes::CANCELLED,
                "window reloaded or closed before code run started",
            ));
        }
        run().await
    })
    .await
}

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

fn resolve_execution_target(
    access: &AccessRegistry,
    owner: &str,
    path: &str,
    grant_id: &str,
) -> AppResult<PathBuf> {
    let path = access.resolve(owner, path, grant_id, true, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    Ok(path)
}

#[tauri::command]
pub async fn process_run_code(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<CodeRunResult> {
    let captured_epoch = state.current_window_epoch(window.label())?;
    let path = resolve_execution_target(&state.files.access, window.label(), &path, &grant_id)?;
    let window_label = window.label().to_owned();
    run_code_with_window_epoch(
        code_run_semaphore(),
        &state,
        &window_label,
        captured_epoch,
        || crate::process::runner::run_file_for_window(&window_label, &path),
    )
    .await
}

async fn run_blocking_debug_task<T, F>(task_name: &'static str, f: F) -> AppResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> AppResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|error| AppError::internal(format!("{task_name} failed: {error}")))?
}

#[tauri::command]
pub async fn process_debug_start(
    request: DebugStartRequest,
    on_event: Channel<Value>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<DebugStartResult> {
    let captured_epoch = state.current_window_epoch(window.label())?;
    run_blocking_debug_task("Debug start task", move || {
        let path = {
            let state = window.state::<AppState>();
            resolve_execution_target(
                &state.files.access,
                window.label(),
                &request.path,
                &request.grant_id,
            )?
        };
        crate::process::debugger::start(
            window,
            on_event,
            request.session_id,
            path,
            request.breakpoints,
            captured_epoch,
        )
    })
    .await
}

#[tauri::command]
pub async fn process_debug_stop(
    session_id: String,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    let success = run_blocking_debug_task("Debug stop task", move || {
        crate::process::debugger::stop(&window, &session_id)
    })
    .await?;
    Ok(SuccessResult { success })
}

#[tauri::command]
pub async fn process_debug_command(
    request: DebugCommandRequest,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    run_blocking_debug_task("Debug command task", move || {
        crate::process::debugger::send_command(&window, &request.session_id, request.command)
    })
    .await?;
    Ok(SuccessResult { success: true })
}

#[tauri::command]
pub async fn process_debug_evaluate(
    request: DebugEvaluateRequest,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    run_blocking_debug_task("Debug evaluate task", move || {
        crate::process::debugger::evaluate(
            &window,
            &request.session_id,
            request.expression,
            request.id,
        )
    })
    .await?;
    Ok(SuccessResult { success: true })
}

fn resolve_terminal_cwd(
    access: &AccessRegistry,
    owner: &str,
    home_dir: &Path,
    cwd: Option<&str>,
    grant_id: Option<&str>,
) -> AppResult<PathBuf> {
    match (cwd, grant_id) {
        (Some(path), Some(grant_id)) => access.resolve(owner, path, grant_id, true, Some(true)),
        (Some(_), None) => Err(AppError::new(
            codes::ACCESS_DENIED,
            "A writable directory grant is required",
        )),
        (None, Some(grant_id)) => access.resolve_grant(owner, grant_id, true, Some(true)),
        (None, None) => Ok(home_dir.to_path_buf()),
    }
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
    // grant-backed paths require a writable directory grant. The grantless
    // default (the user's home) stays so TerminalView can launch out of the box.
    let cwd = resolve_terminal_cwd(
        &state.files.access,
        window.label(),
        state.files.home_dir(),
        request.cwd.as_deref(),
        request.grant_id.as_deref(),
    )?;
    let captured_epoch = state.current_window_epoch(window.label())?;
    let cols = request.cols.unwrap_or(120);
    let rows = request.rows.unwrap_or(30);
    let session_id = request.session_id;
    tokio::task::spawn_blocking(move || {
        crate::process::terminal::start(
            window,
            on_event,
            session_id,
            cwd,
            cols,
            rows,
            captured_epoch,
        )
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::access::GrantSource;

    #[test]
    fn resolve_terminal_cwd_preserves_grantless_home_default_and_rejects_ungranted_cwd() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        let access = AccessRegistry::default();

        let default_cwd = resolve_terminal_cwd(&access, "main", &home, None, None).unwrap();
        assert_eq!(default_cwd, home);

        let workspace_str = workspace.to_string_lossy().into_owned();
        let err_with_cwd =
            resolve_terminal_cwd(&access, "main", &home, Some(&workspace_str), None).unwrap_err();
        assert_eq!(err_with_cwd.code, codes::ACCESS_DENIED);
    }

    #[test]
    fn resolve_terminal_cwd_rejects_readonly_directory_and_allows_writable_dialog_grant() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        let canonical_dir = std::fs::canonicalize(&workspace).unwrap();
        let access = AccessRegistry::default();

        let home_grant = access
            .grant_existing("main", &workspace, false, GrantSource::Home)
            .unwrap();
        let err_with_cwd = resolve_terminal_cwd(
            &access,
            "main",
            &home,
            Some(&home_grant.path),
            Some(&home_grant.grant_id),
        )
        .unwrap_err();
        assert_eq!(err_with_cwd.code, codes::ACCESS_DENIED);

        let err_without_cwd =
            resolve_terminal_cwd(&access, "main", &home, None, Some(&home_grant.grant_id))
                .unwrap_err();
        assert_eq!(err_without_cwd.code, codes::ACCESS_DENIED);

        let dialog_grant = access
            .grant_existing("main", &workspace, true, GrantSource::Dialog)
            .unwrap();
        let resolved_with_cwd = resolve_terminal_cwd(
            &access,
            "main",
            &home,
            Some(&dialog_grant.path),
            Some(&dialog_grant.grant_id),
        )
        .unwrap();
        assert_eq!(resolved_with_cwd, canonical_dir);

        let resolved_without_cwd =
            resolve_terminal_cwd(&access, "main", &home, None, Some(&dialog_grant.grant_id))
                .unwrap();
        assert_eq!(resolved_without_cwd, canonical_dir);
    }

    #[test]
    fn resolve_execution_target_rejects_readonly_file_grants() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("main.py");
        std::fs::write(&file, b"print('hello')\n").unwrap();
        let access = AccessRegistry::default();

        let attachment = access
            .grant_existing("main", &file, false, GrantSource::Attachment)
            .unwrap();
        let err_attachment =
            resolve_execution_target(&access, "main", &attachment.path, &attachment.grant_id)
                .unwrap_err();
        assert_eq!(err_attachment.code, codes::ACCESS_DENIED);

        let recent = access
            .grant_existing("main", &file, false, GrantSource::Recent)
            .unwrap();
        let err_recent =
            resolve_execution_target(&access, "main", &recent.path, &recent.grant_id).unwrap_err();
        assert_eq!(err_recent.code, codes::ACCESS_DENIED);

        let home = access
            .grant_existing("main", &folder, false, GrantSource::Home)
            .unwrap();
        let child = access
            .grant_child("main", &home.grant_id, &folder, &file)
            .unwrap();
        let err_child =
            resolve_execution_target(&access, "main", &child.path, &child.grant_id).unwrap_err();
        assert_eq!(err_child.code, codes::ACCESS_DENIED);
    }

    #[test]
    fn resolve_execution_target_allows_writable_file_grants() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("main.py");
        std::fs::write(&file, b"print('hello')\n").unwrap();
        let canonical_file = std::fs::canonicalize(&file).unwrap();
        let access = AccessRegistry::default();

        let current_doc = access
            .grant_existing("main", &file, true, GrantSource::CurrentDocument)
            .unwrap();
        let resolved_current =
            resolve_execution_target(&access, "main", &current_doc.path, &current_doc.grant_id)
                .unwrap();
        assert_eq!(resolved_current, canonical_file);

        let dialog = access
            .grant_existing("main", &file, true, GrantSource::Dialog)
            .unwrap();
        let resolved_dialog =
            resolve_execution_target(&access, "main", &dialog.path, &dialog.grant_id).unwrap();
        assert_eq!(resolved_dialog, canonical_file);
    }

    fn code_run_semaphore_test_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    #[tokio::test]
    async fn process_run_code_semaphore_enforces_concurrency_cap() {
        let _guard = code_run_semaphore_test_lock().lock().await;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::time::{sleep, Duration};

        assert_eq!(
            code_run_semaphore().available_permits(),
            MAX_CONCURRENT_CODE_RUNS
        );

        let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_CODE_RUNS));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..(MAX_CONCURRENT_CODE_RUNS * 2) {
            let sem = semaphore.clone();
            let active = active.clone();
            let max_active = max_active.clone();
            handles.push(tokio::spawn(async move {
                run_code_with_limit(&sem, || async {
                    let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(current, Ordering::SeqCst);
                    sleep(Duration::from_millis(30)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(CodeRunResult {
                        success: true,
                        exit_code: Some(0),
                        stdout: String::new(),
                        stderr: String::new(),
                        command: String::new(),
                        duration_ms: 0,
                        error_code: None,
                    })
                })
                .await
            }));
        }

        for handle in handles {
            let result = handle.await.unwrap().unwrap();
            assert!(result.success);
        }
        assert!(
            max_active.load(Ordering::SeqCst) <= MAX_CONCURRENT_CODE_RUNS,
            "active code runs must never exceed MAX_CONCURRENT_CODE_RUNS"
        );
        assert_eq!(semaphore.available_permits(), MAX_CONCURRENT_CODE_RUNS);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn blocking_debug_tasks_offloaded_via_spawn_blocking_do_not_stall_single_threaded_runtime(
    ) {
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("main.py");
        std::fs::write(&file, b"print('hello')\n").unwrap();
        let canonical_file = std::fs::canonicalize(&file).unwrap();

        let access = Arc::new(AccessRegistry::default());
        let grant = access
            .grant_existing("main", &file, true, GrantSource::Dialog)
            .unwrap();

        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let access_for_task = Arc::clone(&access);
        let path = grant.path.clone();
        let grant_id = grant.grant_id.clone();

        let blocking_handle = tokio::spawn(async move {
            run_blocking_debug_task("Test debug start task", move || {
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                resolve_execution_target(&access_for_task, "main", &path, &grant_id)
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

        let (debug_result, sibling_result) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(blocking_handle, sibling_handle)
        })
        .await
        .expect("single-threaded Tokio runtime stalled while blocking debug task was running");

        assert!(sibling_result.unwrap());
        assert_eq!(debug_result.unwrap().unwrap(), canonical_file);
    }

    #[tokio::test]
    async fn cancel_window_exits_running_child_and_restores_code_run_semaphore_permits() {
        let _guard = code_run_semaphore_test_lock().lock().await;
        assert_eq!(
            code_run_semaphore().available_permits(),
            MAX_CONCURRENT_CODE_RUNS
        );

        let temp = tempfile::tempdir().expect("temporary directory");
        let marker = temp.path().join("main-run-started");
        let script = temp.path().join("sleep.js");
        std::fs::write(
            &script,
            format!(
                "const fs = require('fs');\nfs.writeFileSync({}, 'started');\nsetTimeout(() => {{}}, 30000);\n",
                serde_json::to_string(&marker.to_string_lossy().as_ref()).unwrap()
            ),
        )
        .expect("write sleep script");

        let run_handle = tokio::spawn({
            let path = script.clone();
            async move {
                run_code_with_limit(code_run_semaphore(), || {
                    crate::process::runner::run_file_for_window("main", &path)
                })
                .await
            }
        });

        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !marker.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("child process did not start within timeout");

        assert_eq!(
            code_run_semaphore().available_permits(),
            MAX_CONCURRENT_CODE_RUNS - 1
        );

        assert_eq!(crate::process::runner::cancel_window("main"), 1);

        let result = tokio::time::timeout(std::time::Duration::from_secs(5), run_handle)
            .await
            .expect("cancelled code run should exit within short timeout")
            .expect("run task should not panic");
        let err = result.expect_err("cancelled code run should return cancelled error");
        assert_eq!(err.code, codes::CANCELLED);
        assert_eq!(
            code_run_semaphore().available_permits(),
            MAX_CONCURRENT_CODE_RUNS
        );
    }

    #[tokio::test]
    async fn queued_code_run_is_cancelled_when_window_reloads_before_permit_is_acquired() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::time::{sleep, timeout, Duration};

        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(
            AppState::for_test(temp.path().join("app"), temp.path().join("home")).unwrap(),
        );
        let window_label = "epoch-reload-test-window";
        let captured_epoch = state.current_window_epoch(window_label).unwrap();

        let semaphore = Arc::new(Semaphore::new(1));
        let permit = semaphore.clone().acquire_owned().await.unwrap();
        let run_count = Arc::new(AtomicUsize::new(0));

        let queued_handle = tokio::spawn({
            let semaphore = Arc::clone(&semaphore);
            let state = Arc::clone(&state);
            let run_count = Arc::clone(&run_count);
            async move {
                run_code_with_window_epoch(&semaphore, &state, window_label, captured_epoch, || {
                    run_count.fetch_add(1, Ordering::SeqCst);
                    async {
                        Ok(CodeRunResult {
                            success: true,
                            exit_code: Some(0),
                            stdout: String::new(),
                            stderr: String::new(),
                            command: String::new(),
                            duration_ms: 0,
                            error_code: None,
                        })
                    }
                })
                .await
            }
        });

        sleep(Duration::from_millis(20)).await;
        assert!(!queued_handle.is_finished());

        state.cleanup_window_runtime(window_label);
        drop(permit);

        let err = timeout(Duration::from_secs(5), queued_handle)
            .await
            .expect("queued code run should finish promptly after permit release")
            .expect("queued task should not panic")
            .expect_err("reloaded window's queued code run must be cancelled");
        assert_eq!(err.code, codes::CANCELLED);
        assert_eq!(run_count.load(Ordering::SeqCst), 0);
        assert_eq!(semaphore.available_permits(), 1);
    }

    #[tokio::test]
    async fn queued_code_run_is_cancelled_when_window_revoked_and_other_window_proceeds() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::time::{sleep, timeout, Duration};

        let temp = tempfile::tempdir().unwrap();
        let state = Arc::new(
            AppState::for_test(temp.path().join("app"), temp.path().join("home")).unwrap(),
        );
        let revoked_window = "epoch-revoke-test-window";
        let healthy_window = "epoch-healthy-test-window";
        let revoked_epoch = state.current_window_epoch(revoked_window).unwrap();
        let healthy_epoch = state.current_window_epoch(healthy_window).unwrap();

        let semaphore = Arc::new(Semaphore::new(1));
        let permit = semaphore.clone().acquire_owned().await.unwrap();
        let revoked_run_count = Arc::new(AtomicUsize::new(0));
        let healthy_run_count = Arc::new(AtomicUsize::new(0));

        let revoked_handle = tokio::spawn({
            let semaphore = Arc::clone(&semaphore);
            let state = Arc::clone(&state);
            let revoked_run_count = Arc::clone(&revoked_run_count);
            async move {
                run_code_with_window_epoch(
                    &semaphore,
                    &state,
                    revoked_window,
                    revoked_epoch,
                    || {
                        revoked_run_count.fetch_add(1, Ordering::SeqCst);
                        async {
                            Ok(CodeRunResult {
                                success: true,
                                exit_code: Some(0),
                                stdout: String::new(),
                                stderr: String::new(),
                                command: String::new(),
                                duration_ms: 0,
                                error_code: None,
                            })
                        }
                    },
                )
                .await
            }
        });

        let healthy_handle = tokio::spawn({
            let semaphore = Arc::clone(&semaphore);
            let state = Arc::clone(&state);
            let healthy_run_count = Arc::clone(&healthy_run_count);
            async move {
                run_code_with_window_epoch(
                    &semaphore,
                    &state,
                    healthy_window,
                    healthy_epoch,
                    || {
                        healthy_run_count.fetch_add(1, Ordering::SeqCst);
                        async {
                            Ok(CodeRunResult {
                                success: true,
                                exit_code: Some(0),
                                stdout: String::new(),
                                stderr: String::new(),
                                command: String::new(),
                                duration_ms: 0,
                                error_code: None,
                            })
                        }
                    },
                )
                .await
            }
        });

        sleep(Duration::from_millis(20)).await;
        assert!(!revoked_handle.is_finished());
        assert!(!healthy_handle.is_finished());

        state.revoke_window(revoked_window);
        assert_eq!(
            state.current_window_epoch(revoked_window).unwrap_err().code,
            codes::CANCELLED
        );
        drop(permit);

        let revoked_err = timeout(Duration::from_secs(5), revoked_handle)
            .await
            .expect("revoked window's queued code run should finish promptly")
            .expect("revoked task should not panic")
            .expect_err("revoked window's queued code run must be cancelled");
        assert_eq!(revoked_err.code, codes::CANCELLED);
        assert_eq!(revoked_run_count.load(Ordering::SeqCst), 0);

        let healthy_result = timeout(Duration::from_secs(5), healthy_handle)
            .await
            .expect("healthy window's queued code run should finish promptly")
            .expect("healthy task should not panic")
            .expect("healthy window's queued code run should succeed");
        assert!(healthy_result.success);
        assert_eq!(healthy_run_count.load(Ordering::SeqCst), 1);
        assert_eq!(semaphore.available_permits(), 1);
    }
}
