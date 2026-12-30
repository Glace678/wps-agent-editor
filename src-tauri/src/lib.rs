#[cfg(all(test, windows, target_env = "gnu"))]
#[link(
    name = "wae_unit_resources",
    kind = "static",
    modifiers = "+whole-archive"
)]
extern "C" {}

pub mod agents;
pub mod commands;
pub mod documents;
pub mod error;
pub mod files;
mod graphics_safe_mode;
pub mod process;
pub mod providers;
mod runtime_smoke;
pub mod security;
pub mod serde_util;
pub mod state;
mod update_health;
mod updater_smoke;
mod window_guard;

use crate::{
    error::AppError,
    files::{access::GrantSource, is_executable_file},
    state::AppState,
};
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};

/// Process exit codes (review report N5). `EXIT_HEALTH_ROLLBACK` (72) is
/// produced by update_health / smoke flows and lives next to them; this shard
/// only owns the guardian and PDF worker failure paths below.
const EXIT_UPDATER_GUARDIAN_FAILED: i32 = 71;
const EXIT_PDF_WORKER_FAILED: i32 = 73;
/// Maximum number of OS-dropped paths accepted in a single drag-and-drop event.
/// Batches exceeding this limit are rejected upfront before filesystem I/O so
/// an accidental mass drop cannot stall the window or mint excessive grants.
pub(crate) const MAX_DRAG_DROP_FILES_PER_DROP: usize = 20;

pub fn run() {
    match update_health::run_guardian_from_process() {
        Ok(true) => return,
        Ok(false) => {}
        Err(error) => {
            eprintln!("Updater health guardian failed: {error}");
            std::process::exit(EXIT_UPDATER_GUARDIAN_FAILED);
        }
    }

    match agents::runtime::run_pdf_worker_from_process() {
        Ok(true) => return,
        Ok(false) => {}
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(EXIT_PDF_WORKER_FAILED);
        }
    }

    let safe_mode = graphics_safe_mode::bootstrap_before_tauri();
    let builder = tauri::Builder::default().plugin(security::navigation_guard());

    // Windows and Linux render the localized application menu inside the WebView.
    // Keep a native application menu only on macOS, where the in-app menu is hidden.
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(commands::app::build_application_menu)
        .on_menu_event(|app, event| {
            commands::app::handle_native_menu(app, event.id().as_ref());
        });

    builder
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                if let Some(state) = webview.app_handle().try_state::<AppState>() {
                    state.cleanup_window_runtime(webview.label());
                    commands::app::cancel_quit_for_reloading_window(
                        webview.app_handle(),
                        &state,
                        webview.label(),
                    );
                }
            }
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                let Some(state) = window.app_handle().try_state::<AppState>() else {
                    return;
                };
                if should_prevent_native_close(&state.window_guard, window.label(), || {
                    window.emit_to(window.label(), commands::app::CLOSE_REQUESTED_EVENT, ())
                }) {
                    api.prevent_close();
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Some(state) = window.app_handle().try_state::<AppState>() {
                    state.revoke_window(window.label());
                    // An active quit flow waits for this window's ack that will
                    // now never arrive; release its label slot after cleanup.
                    let completed_mode = state
                        .window_guard
                        .lock()
                        .note_window_destroyed(window.label());
                    if let Some(mode) = completed_mode {
                        commands::app::finalize_exit(window.app_handle(), &state, mode);
                    }
                }
            }
            tauri::WindowEvent::ScaleFactorChanged {
                scale_factor,
                new_inner_size,
                ..
            } => {
                let _ = window.emit_to(
                    window.label(),
                    commands::app::WINDOW_SCALE_FACTOR_CHANGED_EVENT,
                    commands::app::WindowScaleFactorChangedPayload {
                        scale_factor: *scale_factor,
                    },
                );
                // Refresh native min_size and clamp overflowing dimensions
                // asynchronously off `on_window_event` so monitor/state queries
                // never block the event loop and stale transitions are dropped.
                let generation = window.app_handle().try_state::<AppState>().map(|state| {
                    state
                        .window_guard
                        .lock()
                        .bump_scale_factor_generation(window.label())
                });
                let window_handle = window.clone();
                let scale_factor = *scale_factor;
                let new_inner_size = *new_inner_size;
                tauri::async_runtime::spawn_blocking(move || {
                    let is_current = match (
                        window_handle.app_handle().try_state::<AppState>(),
                        generation,
                    ) {
                        (Some(state), Some(expected_generation)) => state
                            .window_guard
                            .lock()
                            .is_current_scale_factor_generation(
                                window_handle.label(),
                                expected_generation,
                            ),
                        (Some(_), None) => false,
                        (None, _) => true,
                    };
                    if !is_current {
                        return;
                    }
                    commands::app::sync_window_geometry_for_scale_change(
                        &window_handle,
                        scale_factor,
                        new_inner_size,
                    );
                });
            }
            // Tauri 2.11's `WindowEvent` does not expose a dedicated `Occluded`
            // variant on desktop; derive occlusion non-blockingly from zero-size
            // resize (minimized/hidden) and focus transitions, deduplicated per
            // window label via `WindowGuard`.
            tauri::WindowEvent::Resized(size) => {
                let occluded = size.width == 0 || size.height == 0;
                emit_window_occluded_if_generation(window, None, occluded);
            }
            tauri::WindowEvent::Focused(focused) => {
                if *focused {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        state
                            .window_guard
                            .lock()
                            .note_window_focused(window.label());
                    }
                    emit_window_occluded_if_generation(window, None, false);
                } else {
                    // Querying `is_visible`/`is_minimized` dispatches onto the
                    // event loop, so probe asynchronously off the callback to
                    // keep `on_window_event` strictly non-blocking. Capture a
                    // monotonic generation first so a fast blur->focus flip
                    // invalidates this probe before it can overwrite state.
                    let generation = window.app_handle().try_state::<AppState>().map(|state| {
                        state
                            .window_guard
                            .lock()
                            .bump_occlusion_generation(window.label())
                    });
                    let window_handle = window.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let visible = window_handle.is_visible().unwrap_or(true);
                        let minimized = window_handle.is_minimized().unwrap_or(false);
                        let occluded = !visible || minimized;
                        emit_window_occluded_if_generation(&window_handle, generation, occluded);
                    });
                }
            }
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                if paths.is_empty() {
                    return;
                }
                let window_handle = window.clone();
                let dropped_paths = paths.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    handle_window_drag_drop_event(&window_handle, &dropped_paths);
                });
            }
            _ => {}
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(
            |app, arguments, working_directory| {
                handle_second_instance(app, arguments, working_directory);
            },
        ))
        .setup(move |app| {
            if let Some(ref activation) = safe_mode {
                graphics_safe_mode::log_activation(activation);
            }
            // Reap PTY process groups orphaned by a crashed previous instance
            // off the startup critical path so Unix process inspection never
            // delays initial window paint.
            let orphan_handle = app.handle().clone();
            let _ = std::thread::Builder::new()
                .name("wae-orphan-reap".to_owned())
                .spawn(move || process::terminal::reap_orphan_sessions(&orphan_handle));
            update_health::record_startup(app.handle())?;
            let updater_smoke = updater_smoke::SmokeSpec::from_process()?;
            let runtime_smoke = runtime_smoke::SmokeSpec::from_process()?;
            if updater_smoke.is_some() && runtime_smoke.is_some() {
                return Err(AppError::invalid("Only one acceptance mode may run").into());
            }
            let state = AppState::initialize(app.handle())?;
            if let Some(spec) = updater_smoke {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
                state.window_guard.lock().approve_exit();
                app.manage(state);
                updater_smoke::start(app.handle().clone(), spec);
                return Ok(());
            }
            if let Some(spec) = runtime_smoke {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
                state.window_guard.lock().approve_exit();
                app.manage(state);
                runtime_smoke::start(app.handle().clone(), spec);
                return Ok(());
            }
            if let Some(main_window) = app.get_webview_window("main") {
                commands::app::apply_main_window_geometry(&main_window);
            }
            register_initial_file(&state, "main");
            app.manage(state);
            documents::fonts::prewarm_catalog();
            process::env::prewarm();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::files::files_list,
            commands::files::files_open,
            commands::files::files_open_external,
            commands::files::files_search,
            commands::files::files_get_recent,
            commands::files::files_get_home,
            commands::files::files_session_load,
            commands::files::files_session_save,
            commands::files::files_stat,
            commands::files::files_rename,
            commands::files::files_delete,
            commands::files::files_show_in_folder,
            commands::files::files_remove_recent,
            commands::files::files_copy_to_clipboard,
            commands::files::files_history_list,
            commands::files::files_history_restore,
            commands::files::files_select_folder,
            commands::files::files_select_file,
            commands::files::files_select_attachments,
            commands::files::files_select_save_file,
            commands::documents::documents_prepare_word,
            commands::documents::documents_prepare_presentation,
            commands::documents::documents_prepare_spreadsheet,
            commands::documents::documents_read_file,
            commands::documents::documents_save_binary,
            commands::documents::documents_save_text,
            commands::documents::documents_set_current_file,
            commands::documents::documents_evict_idle_caches,
            commands::documents::documents_set_open_files,
            commands::documents::documents_edit_presentation,
            commands::documents::documents_list_fonts,
            commands::documents::documents_read_font,
            commands::documents::documents_write_png_clipboard,
            commands::agents::agents_list,
            commands::agents::agents_save,
            commands::agents::agents_delete,
            commands::agents::agents_conversations_list,
            commands::agents::agents_conversations_get,
            commands::agents::agents_conversations_save,
            commands::agents::agents_conversations_delete,
            commands::agents::agents_conversations_import_codex,
            commands::agents::agents_chat,
            commands::agents::agents_run_task,
            commands::agents::agents_cancel,
            commands::agents::agents_document_result,
            commands::agents::agents_document_event,
            commands::providers::providers_list,
            commands::providers::providers_get,
            commands::providers::providers_detect_ollama,
            commands::providers::providers_set_base_url,
            commands::providers::providers_auth_status,
            commands::providers::providers_auth_set,
            commands::providers::providers_auth_remove,
            commands::providers::providers_custom_list,
            commands::providers::providers_custom_save,
            commands::providers::providers_custom_delete,
            commands::providers::providers_custom_test,
            commands::process::process_probe_dependencies,
            commands::process::process_run_code,
            commands::process::process_debug_start,
            commands::process::process_debug_stop,
            commands::process::process_debug_command,
            commands::process::process_debug_evaluate,
            commands::process::process_terminal_start,
            commands::process::process_terminal_write,
            commands::process::process_terminal_resize,
            commands::process::process_terminal_kill,
            commands::app::app_window_new,
            commands::app::app_open_url,
            commands::app::app_window_minimize,
            commands::app::app_window_toggle_maximize,
            commands::app::app_window_toggle_fullscreen,
            commands::app::app_window_close,
            commands::app::app_close_confirmed,
            commands::app::app_quit,
            commands::app::app_quit_ack,
            commands::app::app_quit_confirmed,
            commands::app::app_quit_cancelled,
            commands::app::app_reload_confirmed,
            commands::app::app_theme_set,
            commands::app::app_i18n_set_language,
            commands::app::app_menu_perform,
            commands::app::sync_native_menu_accelerators,
            commands::app::app_take_startup_files,
            commands::app::app_take_recovery_notices,
            commands::app::app_update_check,
            commands::app::app_update_install,
            commands::app::app_startup_healthy,
            commands::app::app_dialog_confirm,
            commands::app::app_dialog_alert,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Office Agentic")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                let Some(state) = app.try_state::<AppState>() else {
                    return;
                };
                let exit_approved = state.window_guard.lock().is_exit_approved();
                if exit_approved || app.webview_windows().is_empty() {
                    return;
                }
                api.prevent_exit();
                if let Err(error) = commands::app::request_quit(app, &state) {
                    log::warn!("Failed to dispatch guarded quit on ExitRequested: {error}");
                    commands::app::finalize_exit(app, &state, window_guard::ExitMode::Exit);
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                handle_macos_opened(app, &urls);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } => {
                handle_macos_reopen(app, has_visible_windows);
            }
            _ => {}
        });
}

fn should_prevent_native_close<E: std::fmt::Display>(
    window_guard: &parking_lot::Mutex<window_guard::WindowGuard>,
    label: &str,
    emit: impl FnOnce() -> Result<(), E>,
) -> bool {
    let close_allowed = window_guard.lock().take_close_allowed(label);
    if close_allowed {
        // The renderer already resolved every dirty tab in this window.
        return false;
    }
    // Ask the renderer to walk its dirty tabs; it closes for real via
    // app_close_confirmed (wps_10 A1). Only prevent native close when IPC
    // delivery succeeds so a dead or disconnected renderer never wedges the window.
    match emit() {
        Ok(()) => true,
        Err(error) => {
            log::warn!(
                "Failed to emit {} to window '{label}': {error}; allowing native close",
                commands::app::CLOSE_REQUESTED_EVENT
            );
            false
        }
    }
}
fn emit_window_occluded_if_generation(
    window: &tauri::Window,
    generation: Option<u64>,
    occluded: bool,
) {
    let should_emit = match (window.app_handle().try_state::<AppState>(), generation) {
        (Some(state), Some(expected_generation)) => state
            .window_guard
            .lock()
            .set_window_occluded_if_generation(window.label(), expected_generation, occluded),
        (Some(state), None) => state
            .window_guard
            .lock()
            .set_window_occluded(window.label(), occluded),
        (None, _) => true,
    };
    if should_emit {
        let _ = window.emit_to(
            window.label(),
            commands::app::WINDOW_OCCLUDED_EVENT,
            commands::app::WindowOccludedPayload { occluded },
        );
    }
}

fn register_initial_file(state: &AppState, window_label: &str) {
    let current_dir = std::env::current_dir().ok();
    let Some(path) = find_file_argument(std::env::args_os().skip(1), current_dir.as_deref()) else {
        return;
    };
    if let Ok(grant) =
        state
            .files
            .access
            .grant_existing(window_label, &path, true, GrantSource::Startup)
    {
        state.enqueue_startup_file(window_label, grant);
    }
}

fn handle_second_instance(
    app: &tauri::AppHandle,
    arguments: Vec<String>,
    working_directory: String,
) {
    if let Some(state) = app.try_state::<AppState>() {
        let cwd = PathBuf::from(working_directory);
        if let Some(path) = find_second_instance_file_argument(arguments, Some(&cwd)) {
            let target = commands::app::target_window(app);
            let Some(window) = target else {
                log::warn!("Cannot deliver second-instance file: no window is available");
                return;
            };
            match state.files.access.grant_existing(
                window.label(),
                &path,
                true,
                GrantSource::Startup,
            ) {
                Ok(grant) => {
                    state.enqueue_startup_file(window.label(), grant);
                    if let Err(error) = window.emit_to(window.label(), "app:open-file", ()) {
                        log::warn!(
                            "Failed to emit app:open-file to window '{}': {error}",
                            window.label()
                        );
                    }
                }
                Err(error) => log::warn!("Cannot grant second-instance file: {error}"),
            }
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            return;
        }
    }
    commands::app::focus_main_window(app);
}

fn find_second_instance_file_argument(
    arguments: Vec<String>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    // The single-instance plugin forwards argv including argv[0]. Treating that
    // executable path as a document can make the renderer load the application binary.
    find_file_argument(arguments.into_iter().skip(1), cwd)
}

fn is_openable_document_path(path: &Path) -> bool {
    path.is_file() && !is_executable_file(path)
}

/// Validates OS-dropped paths, mints a single-file least-privilege
/// `GrantSource::DragDrop` grant per regular openable file for `window_label`,
/// and enqueues them in that window's one-shot incoming file queue.
pub(crate) fn enqueue_drag_drop_files(
    state: &AppState,
    window_label: &str,
    paths: &[PathBuf],
) -> usize {
    if paths.is_empty() {
        return 0;
    }
    if paths.len() > MAX_DRAG_DROP_FILES_PER_DROP {
        log::warn!(
            "Ignoring drag-and-drop batch of {} paths for window '{}' (limit {})",
            paths.len(),
            window_label,
            MAX_DRAG_DROP_FILES_PER_DROP
        );
        return 0;
    }

    let mut seen = std::collections::HashSet::with_capacity(paths.len());
    let mut granted = 0;
    for path in paths {
        if !is_openable_document_path(path) {
            log::debug!(
                "Skipping non-openable dropped path {} for window '{}'",
                path.display(),
                window_label
            );
            continue;
        }
        match state
            .files
            .access
            .grant_existing(window_label, path, false, GrantSource::DragDrop)
        {
            Ok(grant) => {
                if !seen.insert(grant.path.clone()) {
                    continue;
                }
                state.enqueue_startup_file(window_label, grant);
                granted += 1;
            }
            Err(error) => {
                log::warn!(
                    "Rejected dropped path {} for window '{}': {error}",
                    path.display(),
                    window_label
                );
            }
        }
    }
    granted
}

fn handle_window_drag_drop_event(window: &tauri::Window, paths: &[PathBuf]) {
    let Some(state) = window.app_handle().try_state::<AppState>() else {
        return;
    };
    let label = window.label();
    if state.current_window_epoch(label).is_err() {
        return;
    }
    if enqueue_drag_drop_files(&state, label, paths) > 0 {
        if let Err(error) = window.emit_to(label, commands::app::FILES_DROPPED_EVENT, ()) {
            log::warn!(
                "Failed to emit {} to window '{label}': {error}",
                commands::app::FILES_DROPPED_EVENT
            );
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn extract_openable_file_paths(urls: &[url::Url]) -> Vec<PathBuf> {
    urls.iter()
        .filter(|url| url.scheme() == "file")
        .filter_map(|url| url.to_file_path().ok())
        .filter(|path| is_openable_document_path(path))
        .collect()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn enqueue_opened_files(state: &AppState, window_label: &str, paths: &[PathBuf]) -> usize {
    let mut granted = 0;
    for path in paths {
        match state
            .files
            .access
            .grant_existing(window_label, path, true, GrantSource::Startup)
        {
            Ok(grant) => {
                state.enqueue_startup_file(window_label, grant);
                granted += 1;
            }
            Err(error) => {
                log::warn!("Cannot grant opened file {}: {error}", path.display());
            }
        }
    }
    granted
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReopenAction {
    FocusExisting,
    CreateWindow,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn decide_reopen_action(has_visible_windows: bool, has_any_window: bool) -> ReopenAction {
    if has_visible_windows || has_any_window {
        ReopenAction::FocusExisting
    } else {
        ReopenAction::CreateWindow
    }
}

#[cfg(target_os = "macos")]
fn handle_macos_opened(app: &tauri::AppHandle, urls: &[url::Url]) {
    let paths = extract_openable_file_paths(urls);
    if paths.is_empty() {
        return;
    }
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let window = match commands::app::target_window(app) {
        Some(window) => window,
        None => match commands::app::create_document_window(app, &state) {
            Ok(window) => window,
            Err(error) => {
                log::warn!("Cannot create window for macOS opened files: {error}");
                return;
            }
        },
    };
    if enqueue_opened_files(&state, window.label(), &paths) > 0 {
        let _ = window.emit_to(window.label(), "app:open-file", ());
    }
    commands::app::focus_window(&window);
}

#[cfg(target_os = "macos")]
fn handle_macos_reopen(app: &tauri::AppHandle, has_visible_windows: bool) {
    let has_any_window = !app.webview_windows().is_empty();
    match decide_reopen_action(has_visible_windows, has_any_window) {
        ReopenAction::FocusExisting => {
            commands::app::focus_main_window(app);
        }
        ReopenAction::CreateWindow => {
            let Some(state) = app.try_state::<AppState>() else {
                return;
            };
            match commands::app::create_document_window(app, &state) {
                Ok(window) => commands::app::focus_window(&window),
                Err(error) => {
                    log::warn!("Cannot create window on macOS reopen: {error}");
                }
            }
        }
    }
}

fn find_file_argument<I, S>(arguments: I, cwd: Option<&Path>) -> Option<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    arguments.into_iter().find_map(|argument| {
        let argument = PathBuf::from(argument.as_ref());
        if argument.as_os_str().to_string_lossy().starts_with('-') {
            return None;
        }
        let candidate = if argument.is_absolute() {
            argument
        } else {
            cwd?.join(argument)
        };
        is_openable_document_path(&candidate).then_some(candidate)
    })
}

#[cfg(test)]
mod tests {
    use super::{
        decide_reopen_action, enqueue_drag_drop_files, enqueue_opened_files,
        extract_openable_file_paths, find_second_instance_file_argument,
        should_prevent_native_close, ReopenAction, MAX_DRAG_DROP_FILES_PER_DROP,
    };
    use crate::{state::AppState, window_guard::WindowGuard};
    use std::fs;
    use url::Url;

    #[test]
    fn close_requested_skips_emit_and_allows_native_close_when_already_confirmed() {
        let window_guard = parking_lot::Mutex::new(WindowGuard::default());
        window_guard.lock().mark_close_confirmed("main");

        let mut emitted = false;
        let prevent = should_prevent_native_close(&window_guard, "main", || -> Result<(), &str> {
            emitted = true;
            Ok(())
        });

        assert!(!prevent, "confirmed close must allow native close");
        assert!(
            !emitted,
            "confirmed close must not emit another close-requested event"
        );
        assert!(
            !window_guard.lock().take_close_allowed("main"),
            "close confirmation token must be consumed"
        );
    }

    #[test]
    fn close_requested_prevents_native_close_and_drops_lock_when_emit_succeeds() {
        let window_guard = parking_lot::Mutex::new(WindowGuard::default());

        let mut emitted = false;
        let mut lock_free_during_emit = false;
        let prevent = should_prevent_native_close(&window_guard, "main", || -> Result<(), &str> {
            emitted = true;
            lock_free_during_emit = window_guard.try_lock().is_some();
            Ok(())
        });

        assert!(
            prevent,
            "successful close-requested IPC must prevent native close"
        );
        assert!(emitted, "unconfirmed close must emit close-requested event");
        assert!(
            lock_free_during_emit,
            "window_guard mutex must be released before emitting IPC"
        );
    }

    #[test]
    fn close_requested_allows_native_close_and_drops_lock_when_emit_fails() {
        let window_guard = parking_lot::Mutex::new(WindowGuard::default());

        let mut lock_free_during_emit = false;
        let prevent = should_prevent_native_close(&window_guard, "main", || {
            lock_free_during_emit = window_guard.try_lock().is_some();
            Err("ipc channel closed")
        });

        assert!(
            !prevent,
            "failed close-requested IPC must not prevent native close"
        );
        assert!(
            lock_free_during_emit,
            "window_guard mutex must be released before emitting IPC"
        );
    }

    #[test]
    fn second_instance_never_opens_argv_zero_as_a_document() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let executable = directory.path().join("office-agentic.exe");
        fs::write(&executable, b"binary").expect("write executable fixture");

        let arguments = vec![executable.to_string_lossy().into_owned()];
        assert_eq!(
            find_second_instance_file_argument(arguments, Some(directory.path())),
            None
        );
    }

    #[test]
    fn second_instance_finds_a_document_after_argv_zero() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let executable = directory.path().join("office-agentic.exe");
        let document = directory.path().join("notes.txt");
        fs::write(&executable, b"binary").expect("write executable fixture");
        fs::write(&document, b"notes").expect("write document fixture");

        let arguments = vec![
            executable.to_string_lossy().into_owned(),
            "--ignored-option".to_owned(),
            "notes.txt".to_owned(),
        ];
        assert_eq!(
            find_second_instance_file_argument(arguments, Some(directory.path())),
            Some(document)
        );
    }

    #[test]
    fn second_instance_skips_executable_file_arguments() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let application = directory.path().join("office-agentic.exe");
        let executable = directory.path().join("payload.EXE");
        let document = directory.path().join("notes.txt");
        fs::write(&application, b"application").expect("write application fixture");
        fs::write(&executable, b"payload").expect("write executable fixture");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o755))
                .expect("mark executable fixture");
        }
        fs::write(&document, b"notes").expect("write document fixture");

        let arguments = vec![
            application.to_string_lossy().into_owned(),
            executable.to_string_lossy().into_owned(),
            document.to_string_lossy().into_owned(),
        ];
        assert_eq!(
            find_second_instance_file_argument(arguments, Some(directory.path())),
            Some(document)
        );
    }

    #[test]
    fn opened_urls_extract_valid_local_documents_in_order_and_skip_non_file_schemes() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let first = directory.path().join("first note.md");
        let second = directory.path().join("report.docx");
        let subdir = directory.path().join("folder");
        fs::write(&first, b"# First").expect("write first document");
        fs::write(&second, b"docx").expect("write second document");
        fs::create_dir(&subdir).expect("create directory fixture");

        let urls = vec![
            Url::parse("https://example.com/remote.docx").expect("https url"),
            Url::parse("mailto:user@example.com").expect("mailto url"),
            Url::parse("office-agentic://open?path=test").expect("custom scheme url"),
            Url::from_file_path(&subdir).expect("dir file url"),
            Url::from_file_path(&first).expect("first file url"),
            Url::from_file_path(directory.path().join("missing.txt")).expect("missing file url"),
            Url::from_file_path(&second).expect("second file url"),
        ];

        assert_eq!(extract_openable_file_paths(&urls), vec![first, second]);
    }

    #[test]
    fn opened_urls_filter_executables_and_broken_symlinks_while_allowing_runner_scripts() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let executable = directory.path().join("tool.exe");
        let script = directory.path().join("run.py");
        let document = directory.path().join("notes.txt");
        fs::write(&executable, b"binary").expect("write executable fixture");
        fs::write(&script, b"print('hi')\n").expect("write script fixture");
        fs::write(&document, b"notes").expect("write document fixture");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o755))
                .expect("mark binary executable");
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755))
                .expect("mark runner script executable");
        }

        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut urls = vec![
            Url::from_file_path(&executable).expect("executable url"),
            Url::from_file_path(&script).expect("script url"),
            Url::from_file_path(&document).expect("document url"),
        ];

        #[cfg(unix)]
        {
            let broken_link = directory.path().join("broken.md");
            std::os::unix::fs::symlink(directory.path().join("does-not-exist.md"), &broken_link)
                .expect("create broken symlink");
            urls.push(Url::from_file_path(&broken_link).expect("broken symlink url"));
        }

        assert_eq!(extract_openable_file_paths(&urls), vec![script, document]);
    }

    #[test]
    fn enqueue_opened_files_preserves_batch_order_and_respects_startup_quota() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let app_data = directory.path().join("app-data");
        let home = directory.path().join("home");
        fs::create_dir_all(&home).expect("create home dir");
        let state = AppState::for_test(app_data, home).expect("test app state");

        let mut paths = Vec::new();
        for index in 0..66 {
            let path = directory.path().join(format!("doc-{index:02}.md"));
            fs::write(&path, format!("doc {index}")).expect("write batch file");
            paths.push(path);
        }

        let granted_count = enqueue_opened_files(&state, "main", &paths);
        assert_eq!(granted_count, 66);

        let queued = state.take_startup_files("main");
        assert_eq!(queued.len(), 66);
        for (index, grant) in queued.iter().enumerate() {
            assert!(
                grant.path.ends_with(&format!("doc-{index:02}.md")),
                "expected doc-{index:02}.md at position {index}, got {}",
                grant.path
            );
            let resolved = state.files.access.resolve_with_source(
                "main",
                &grant.path,
                &grant.grant_id,
                true,
                Some(false),
            );
            if index < 2 {
                assert!(
                    resolved.is_err(),
                    "oldest startup grant {index} should be evicted once MAX_STARTUP_GRANTS_PER_OWNER (64) is exceeded"
                );
            } else {
                let (_, _, source) =
                    resolved.expect("latest 64 startup grants must resolve as writable files");
                assert_eq!(source, super::GrantSource::Startup);
            }
        }
        assert!(
            state.take_startup_files("main").is_empty(),
            "startup queue must drain in one shot"
        );
    }

    #[test]
    fn reopen_routing_focuses_existing_or_creates_window_when_none_open() {
        assert_eq!(
            decide_reopen_action(true, true),
            ReopenAction::FocusExisting
        );
        assert_eq!(
            decide_reopen_action(false, true),
            ReopenAction::FocusExisting
        );
        assert_eq!(
            decide_reopen_action(true, false),
            ReopenAction::FocusExisting
        );
        assert_eq!(
            decide_reopen_action(false, false),
            ReopenAction::CreateWindow
        );
    }

    #[test]
    fn drag_drop_enqueues_only_valid_regular_files_and_isolates_windows() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let app_data = directory.path().join("app-data");
        let home = directory.path().join("home");
        fs::create_dir_all(&home).expect("create home dir");
        let state = AppState::for_test(app_data, home).expect("test app state");

        let dropped = directory.path().join("report.md");
        let sibling = directory.path().join("sibling.md");
        let subdir = directory.path().join("folder");
        let ssh_dir = directory.path().join(".ssh");
        let ssh_config = ssh_dir.join("config");
        fs::write(&dropped, b"# Report").expect("write dropped file");
        fs::write(&sibling, b"do not grant").expect("write sibling file");
        fs::create_dir(&subdir).expect("create folder");
        fs::create_dir_all(&ssh_dir).expect("create .ssh fixture");
        fs::write(&ssh_config, b"Host secret\n").expect("write .ssh config");

        let granted = enqueue_drag_drop_files(
            &state,
            "document-2",
            &[
                subdir,
                directory.path().join("missing.txt"),
                ssh_config,
                dropped.clone(),
                dropped.clone(),
            ],
        );
        assert_eq!(
            granted, 1,
            "only one unique valid regular file should be granted"
        );

        // Targeted to document-2; main window queue must remain empty.
        assert!(state.take_startup_files("main").is_empty());
        let queued = state.take_startup_files("document-2");
        assert_eq!(queued.len(), 1);
        let grant = &queued[0];
        assert!(grant.path.ends_with("report.md"));

        // DragDrop grant resolves for document-2 as read-only DragDrop source.
        let (_, writable, source) = state
            .files
            .access
            .resolve_with_source(
                "document-2",
                &grant.path,
                &grant.grant_id,
                false,
                Some(false),
            )
            .expect("document-2 must resolve its DragDrop grant");
        assert!(!writable);
        assert_eq!(source, super::GrantSource::DragDrop);

        // Main window cannot use document-2's grant, and sibling file is denied.
        assert_eq!(
            state
                .files
                .access
                .resolve("main", &grant.path, &grant.grant_id, false, Some(false))
                .unwrap_err()
                .code,
            crate::error::codes::ACCESS_DENIED
        );
        assert_eq!(
            state
                .files
                .access
                .resolve(
                    "document-2",
                    sibling.to_str().unwrap(),
                    &grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            crate::error::codes::ACCESS_DENIED
        );
    }

    #[test]
    fn drag_drop_rejects_batches_exceeding_per_drop_limit() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let app_data = directory.path().join("app-data");
        let home = directory.path().join("home");
        fs::create_dir_all(&home).expect("create home dir");
        let state = AppState::for_test(app_data, home).expect("test app state");

        let mut paths = Vec::new();
        for index in 0..=MAX_DRAG_DROP_FILES_PER_DROP {
            let file = directory.path().join(format!("item-{index:02}.txt"));
            fs::write(&file, format!("content {index}")).expect("write file");
            paths.push(file);
        }

        let granted = enqueue_drag_drop_files(&state, "main", &paths);
        assert_eq!(
            granted, 0,
            "batch exceeding per-drop limit must be rejected"
        );
        assert!(state.take_startup_files("main").is_empty());
    }
}
