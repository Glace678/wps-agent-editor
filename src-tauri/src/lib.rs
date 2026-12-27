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
                    state.agent_runtime.cancel_window_runs(webview.label());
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
            tauri::WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                let _ = window.emit_to(
                    window.label(),
                    commands::app::WINDOW_SCALE_FACTOR_CHANGED_EVENT,
                    commands::app::WindowScaleFactorChangedPayload {
                        scale_factor: *scale_factor,
                    },
                );
            }
            // Tauri 2.11's `WindowEvent` does not expose a dedicated `Occluded`
            // variant on desktop; derive occlusion non-blockingly from zero-size
            // resize (minimized/hidden) and focus transitions, deduplicated per
            // window label via `WindowGuard`.
            tauri::WindowEvent::Resized(size) => {
                let occluded = size.width == 0 || size.height == 0;
                emit_window_occluded_if_changed(window, occluded);
            }
            tauri::WindowEvent::Focused(focused) => {
                if *focused {
                    emit_window_occluded_if_changed(window, false);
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
            register_initial_file(&state, "main");
            app.manage(state);
            documents::fonts::prewarm_catalog();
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
            commands::app::app_take_startup_files,
            commands::app::app_take_recovery_notices,
            commands::app::app_update_check,
            commands::app::app_update_install,
            commands::app::app_startup_healthy,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Office Agentic")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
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

fn emit_window_occluded_if_changed(window: &tauri::Window, occluded: bool) {
    let should_emit = match window.app_handle().try_state::<AppState>() {
        Some(state) => state
            .window_guard
            .lock()
            .set_window_occluded(window.label(), occluded),
        None => true,
    };
    if should_emit {
        let _ = window.emit_to(
            window.label(),
            commands::app::WINDOW_OCCLUDED_EVENT,
            commands::app::WindowOccludedPayload { occluded },
        );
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
        (candidate.is_file() && !is_executable_file(&candidate)).then_some(candidate)
    })
}

#[cfg(test)]
mod tests {
    use super::{find_second_instance_file_argument, should_prevent_native_close};
    use crate::window_guard::WindowGuard;
    use std::fs;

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
}
