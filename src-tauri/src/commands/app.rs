use super::SuccessResult;
use crate::{
    error::{AppError, AppResult},
    files::{access::GrantSource, ensure_file_can_be_opened, models::GrantedPath},
    state::{AppState, RecoveryNotice},
    update_health::UpdateHealthTransaction,
};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::Wry;
use tauri::{
    window::Color, Emitter, Manager, Runtime, State, Theme, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;
use uuid::Uuid;

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    event: &'static str,
    version: String,
    downloaded: u64,
    total: Option<u64>,
}

#[cfg(target_os = "windows")]
#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteW(
        hwnd: isize,
        operation: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show_cmd: i32,
    ) -> isize;
}

/// Opens an http(s) URL through the Windows shell directly, without routing it
/// through `cmd.exe`. The URL is passed structurally as `lpFile` (never spliced
/// into a command line), so shell metacharacters in the URL cannot be
/// interpreted by a command interpreter. A return value greater than 32 is the
/// documented success range; anything else is mapped to a stable error code.
#[cfg(target_os = "windows")]
fn open_url_with_windows_shell(url: &str) -> AppResult<()> {
    const SW_SHOWNORMAL: i32 = 1;
    let operation: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
    let file: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            0,
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if result <= 32 {
        return Err(AppError::new(
            crate::error::codes::OPEN_FAILED,
            format!("The system shell could not open the URL (code {result})"),
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn app_open_url(url: String) -> AppResult<SuccessResult> {
    let parsed = url::Url::parse(&url).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ARGUMENT,
            format!("Invalid URL: {error}"),
        )
    })?;
    // The scheme allowlist is defense in depth, not the only injection barrier.
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(AppError::new(
            crate::error::codes::INVALID_ARGUMENT,
            "Only http(s) URLs can be opened externally",
        ));
    }

    #[cfg(target_os = "windows")]
    {
        open_url_with_windows_shell(parsed.as_str())?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let status = if cfg!(target_os = "macos") {
            std::process::Command::new("open")
                .arg(parsed.as_str())
                .status()
        } else {
            std::process::Command::new("xdg-open")
                .arg(parsed.as_str())
                .status()
        };
        let status = status.map_err(|error| {
            AppError::new(
                crate::error::codes::OPEN_FAILED,
                format!("Failed to open URL: {error}"),
            )
        })?;
        if !status.success() {
            let code = status.code().unwrap_or(-1);
            log::warn!(
                "External opener exited unsuccessfully for {} with exit code {code}",
                parsed.as_str()
            );
            return Err(AppError::new(
                crate::error::codes::OPEN_FAILED,
                format!("External opener exited with status {code}"),
            ));
        }
    }
    Ok(SuccessResult { success: true })
}

#[tauri::command]
pub fn app_window_minimize(window: WebviewWindow) -> AppResult<SuccessResult> {
    window
        .minimize()
        .map_err(|error| AppError::internal(error.to_string()))?;
    Ok(success())
}

#[tauri::command]
pub fn app_window_toggle_maximize(window: WebviewWindow) -> AppResult<SuccessResult> {
    if window
        .is_maximized()
        .map_err(|error| AppError::internal(error.to_string()))?
    {
        window
            .unmaximize()
            .map_err(|error| AppError::internal(error.to_string()))?;
    } else {
        window
            .maximize()
            .map_err(|error| AppError::internal(error.to_string()))?;
    }
    Ok(success())
}

#[tauri::command]
pub fn app_window_toggle_fullscreen(window: WebviewWindow) -> AppResult<SuccessResult> {
    let fullscreen = window
        .is_fullscreen()
        .map_err(|error| AppError::internal(error.to_string()))?;
    window
        .set_fullscreen(!fullscreen)
        .map_err(|error| AppError::internal(error.to_string()))?;
    Ok(success())
}

/// Renderer event names for the dirty-document close coordination (wps_10 A1).
/// Native UI emits these; the renderer walks its dirty tabs and invokes the
/// corresponding `app_*_confirmed` / `app_quit_cancelled` command afterwards.
pub(crate) const CLOSE_REQUESTED_EVENT: &str = "app:close-requested";
pub(crate) const QUIT_REQUESTED_EVENT: &str = "app:quit-requested";
pub(crate) const QUIT_CANCEL_EVENT: &str = "app:quit-cancel";
pub(crate) const RELOAD_REQUEST_EVENT: &str = "app:reload-request";
pub(crate) const WINDOW_SCALE_FACTOR_CHANGED_EVENT: &str = "app:window-scale-factor-changed";
pub(crate) const WINDOW_OCCLUDED_EVENT: &str = "app:window-occluded";

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowScaleFactorChangedPayload {
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowOccludedPayload {
    pub occluded: bool,
}

/// Shared secondary-window defaults aligned with `src-tauri/tauri.conf.json`
/// (`app.windows[0]`) plus active theme parity from `AppState::theme`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct SecondaryWindowConfig {
    pub title: &'static str,
    pub inner_width: f64,
    pub inner_height: f64,
    pub min_inner_width: f64,
    pub min_inner_height: f64,
    pub resizable: bool,
    pub fullscreen: bool,
    pub zoom_hotkeys_enabled: bool,
    pub background_color: Color,
    pub theme: Option<Theme>,
}

const LIGHT_WINDOW_BACKGROUND: Color = Color(0xff, 0xff, 0xff, 0xff);
/// Matches `.dark { --background: 220 13% 12%; }` in `src/index.css` so dark
/// secondary windows avoid a white flash before first paint.
const DARK_WINDOW_BACKGROUND: Color = Color(0x1b, 0x1e, 0x23, 0xff);

fn parse_theme_preference(preference: &str) -> AppResult<Option<Theme>> {
    match preference {
        "system" => Ok(None),
        "light" => Ok(Some(Theme::Light)),
        "dark" => Ok(Some(Theme::Dark)),
        _ => Err(AppError::invalid("Theme must be system, light, or dark")),
    }
}

impl SecondaryWindowConfig {
    pub(crate) fn from_theme_preference(preference: &str) -> Self {
        let theme = parse_theme_preference(preference).unwrap_or(None);
        let background_color = match theme {
            Some(Theme::Dark) => DARK_WINDOW_BACKGROUND,
            _ => LIGHT_WINDOW_BACKGROUND,
        };
        Self {
            title: "Office Agentic",
            inner_width: 1400.0,
            inner_height: 900.0,
            min_inner_width: 1000.0,
            min_inner_height: 600.0,
            resizable: true,
            fullscreen: false,
            zoom_hotkeys_enabled: false,
            background_color,
            theme,
        }
    }
}

pub(crate) fn apply_window_defaults<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    config: &SecondaryWindowConfig,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
        .title(config.title)
        .inner_size(config.inner_width, config.inner_height)
        .min_inner_size(config.min_inner_width, config.min_inner_height)
        .resizable(config.resizable)
        .fullscreen(config.fullscreen)
        .zoom_hotkeys_enabled(config.zoom_hotkeys_enabled)
        .background_color(config.background_color)
        .theme(config.theme)
}

/// If a WebView does not answer a quit request at all within this timeout every
/// renderer is unresponsive (dead/hung), so no save prompt can ever be shown.
/// Any single human interaction disarms this fallback (see
/// [`crate::window_guard::WindowGuard::quit_completely_unanswered`]).
const QUIT_UNRESPONSIVE_RENDERER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Minimum interval between `download` progress events emitted to the renderer.
const UPDATE_PROGRESS_THROTTLE_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(100);

struct UpdateProgressThrottle {
    interval: std::time::Duration,
    last_emitted_at: Option<std::time::Instant>,
}

impl UpdateProgressThrottle {
    fn new(interval: std::time::Duration) -> Self {
        Self {
            interval,
            last_emitted_at: None,
        }
    }

    fn should_emit(&mut self, event: &str, now: std::time::Instant) -> bool {
        if event != "download" {
            self.last_emitted_at = Some(now);
            return true;
        }
        let allow = match self.last_emitted_at {
            None => true,
            Some(previous) => now.saturating_duration_since(previous) >= self.interval,
        };
        if allow {
            self.last_emitted_at = Some(now);
        }
        allow
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReloadRequest {
    force: bool,
}

#[tauri::command]
pub fn app_window_close(window: WebviewWindow) -> AppResult<SuccessResult> {
    // Route through the same dirty-document flow as the native close button:
    // the renderer resolves every dirty tab and only then invokes
    // app_close_confirmed, which performs the actual close (wps_10 A1).
    let _ = window.emit_to(window.label(), CLOSE_REQUESTED_EVENT, ());
    Ok(success())
}

#[tauri::command]
pub fn app_close_confirmed(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    state
        .window_guard
        .lock()
        .mark_close_confirmed(window.label());
    // Do not revoke explicitly: revoke_window would consume the one-shot token
    // above. The Destroyed event performs the identical cleanup after close.
    window
        .close()
        .map_err(|error| AppError::internal(error.to_string()))?;
    Ok(success())
}

#[tauri::command]
pub fn app_window_new(
    app: tauri::AppHandle,
    path: Option<String>,
    grant_id: Option<String>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    let label = format!("document-{}", Uuid::new_v4());
    if let Some(path) = path {
        ensure_file_can_be_opened(std::path::Path::new(&path))?;
        let grant_id = grant_id.ok_or_else(|| AppError::denied("A file grant is required"))?;
        let child_grant = state.files.access.derive_for_owner(
            window.label(),
            &label,
            &path,
            &grant_id,
            GrantSource::Startup,
        )?;
        state.enqueue_startup_file(&label, child_grant);
    }
    let window_config = SecondaryWindowConfig::from_theme_preference(&state.theme.read());
    let result = apply_window_defaults(
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into())),
        &window_config,
    )
    .build();
    if let Err(error) = result {
        state.revoke_window(&label);
        return Err(AppError::internal(error.to_string()));
    }
    Ok(success())
}

#[tauri::command]
pub fn app_quit(app: tauri::AppHandle, state: State<'_, AppState>) -> AppResult<SuccessResult> {
    request_quit(&app, &state)
}

#[derive(Debug, PartialEq, Eq)]
enum QuitDispatchOutcome {
    AlreadyArmed,
    Armed(u64),
    AllConfirmed,
}

fn dispatch_quit_requests<F>(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    labels: Vec<String>,
    mut emit: F,
) -> AppResult<QuitDispatchOutcome>
where
    F: FnMut(&str) -> Result<(), String>,
{
    let Some(generation) = guard.lock().arm_quit(labels.iter().cloned()) else {
        return Ok(QuitDispatchOutcome::AlreadyArmed);
    };

    let mut delivered = 0usize;
    let mut failed_labels = Vec::new();
    let mut last_error: Option<String> = None;
    for label in &labels {
        match emit(label) {
            Ok(()) => delivered += 1,
            Err(error) => {
                log::warn!("Failed to emit {QUIT_REQUESTED_EVENT} to window {label}: {error}");
                failed_labels.push(label.as_str());
                last_error = Some(error);
            }
        }
    }

    if delivered == 0 {
        guard.lock().cancel_quit();
        return Err(AppError::internal(last_error.unwrap_or_else(|| {
            "Failed to deliver quit request to any open window".to_owned()
        })));
    }

    if !failed_labels.is_empty() {
        let mut locked = guard.lock();
        let mut should_exit = false;
        for label in failed_labels {
            if locked.note_window_destroyed(label) {
                should_exit = true;
            }
        }
        if should_exit {
            return Ok(QuitDispatchOutcome::AllConfirmed);
        }
    }

    Ok(QuitDispatchOutcome::Armed(generation))
}

/// Begin the coordinated quit: every open window's renderer must resolve its
/// dirty tabs (app_quit_confirmed) or cancel the whole flow
/// (app_quit_cancelled). Used by the `app_quit` command, the in-app
/// application menu, and the native macOS menu.
pub(crate) fn request_quit(app: &tauri::AppHandle, state: &AppState) -> AppResult<SuccessResult> {
    let windows = app.webview_windows();
    let labels: Vec<String> = windows.keys().cloned().collect();
    let generation = match dispatch_quit_requests(&state.window_guard, labels, |label| {
        let Some(window) = windows.get(label) else {
            return Err(format!("Window {label} is no longer available"));
        };
        window
            .emit_to(window.label(), QUIT_REQUESTED_EVENT, ())
            .map_err(|error| error.to_string())
    })? {
        QuitDispatchOutcome::AlreadyArmed => return Ok(success()),
        QuitDispatchOutcome::AllConfirmed => {
            for label in app.webview_windows().keys() {
                state.revoke_window(label);
            }
            app.exit(0);
            return Ok(success());
        }
        QuitDispatchOutcome::Armed(generation) => generation,
    };

    // Dead-WebView safety net (see QUIT_UNRESPONSIVE_RENDERER_TIMEOUT).
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(QUIT_UNRESPONSIVE_RENDERER_TIMEOUT).await;
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        let force = state
            .window_guard
            .lock()
            .quit_completely_unanswered(generation);
        if force {
            for label in handle.webview_windows().keys() {
                state.revoke_window(label);
            }
            handle.exit(0);
        }
    });
    Ok(success())
}

#[tauri::command]
pub fn app_quit_confirmed(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    if state.window_guard.lock().confirm_quit(window.label()) {
        for label in app.webview_windows().keys() {
            state.revoke_window(label);
        }
        app.exit(0);
    }
    Ok(success())
}

#[tauri::command]
pub fn app_quit_cancelled(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    state.window_guard.lock().cancel_quit();
    // Tell every window to close its save prompt.
    for window in app.webview_windows().values() {
        let _ = window.emit_to(window.label(), QUIT_CANCEL_EVENT, ());
    }
    Ok(success())
}

#[tauri::command]
pub fn app_reload_confirmed(window: WebviewWindow) -> AppResult<SuccessResult> {
    window
        .reload()
        .map_err(|error| AppError::internal(error.to_string()))?;
    Ok(success())
}

#[tauri::command]
pub fn app_theme_set(
    preference: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    let theme = parse_theme_preference(&preference)?;
    window
        .set_theme(theme)
        .map_err(|error| AppError::internal(error.to_string()))?;
    *state.theme.write() = preference;
    Ok(success())
}

#[tauri::command]
pub fn app_i18n_set_language(
    language: String,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    const LANGUAGES: &[&str] = &["zh-CN", "en", "de", "es", "fr", "ja", "pt", "ru", "ar"];
    if !LANGUAGES.contains(&language.as_str()) {
        return Err(AppError::invalid("Unsupported language"));
    }
    *state.language.write() = language;
    Ok(success())
}

#[tauri::command]
pub fn app_menu_perform(
    action: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    match action.as_str() {
        "quit" => {
            return request_quit(window.app_handle(), &state);
        }
        "toggle-fullscreen" => {
            let fullscreen = window
                .is_fullscreen()
                .map_err(|error| AppError::internal(error.to_string()))?;
            window
                .set_fullscreen(!fullscreen)
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
        "reload" | "force-reload" => {
            // Ask the renderer first; the actual reload happens via
            // app_reload_confirmed once dirty tabs are resolved (wps_10 A1).
            let request = ReloadRequest {
                force: action == "force-reload",
            };
            window
                .emit_to(window.label(), RELOAD_REQUEST_EVENT, request)
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
        "toggle-dev-tools" => {
            #[cfg(debug_assertions)]
            {
                if window.is_devtools_open() {
                    window.close_devtools();
                } else {
                    window.open_devtools();
                }
            }
            #[cfg(not(debug_assertions))]
            {
                return Err(AppError::unsupported(
                    "Developer tools are unavailable in release builds",
                ));
            }
        }
        "show-about" => show_about_dialog(&window, &state.language.read()),
        "open-file" | "open-folder" | "save" | "print" | "undo" | "redo" | "cut" | "copy"
        | "paste" | "select-all" | "reset-zoom" | "zoom-in" | "zoom-out" | "new-agent"
        | "open-terminal" | "run-multi-agent" => {
            window
                .emit_to(window.label(), &format!("menu:{action}"), ())
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
        _ => return Err(AppError::invalid("Unsupported application menu action")),
    }
    Ok(success())
}

fn show_about_dialog(window: &WebviewWindow, language: &str) {
    let version = env!("CARGO_PKG_VERSION");
    let (title, version_label) = match language {
        "zh-CN" => ("关于 Office Agentic", format!("版本 {version}")),
        "ja" => ("Office Agentic について", format!("バージョン {version}")),
        "es" => ("Acerca de Office Agentic", format!("Versión {version}")),
        "pt" => ("Sobre o Office Agentic", format!("Versão {version}")),
        "de" => ("Über Office Agentic", format!("Version {version}")),
        "fr" => ("À propos de Office Agentic", format!("Version {version}")),
        "ru" => ("О программе Office Agentic", format!("Версия {version}")),
        "ar" => ("حول Office Agentic", format!("الإصدار {version}")),
        _ => ("About Office Agentic", format!("Version {version}")),
    };
    window
        .app_handle()
        .dialog()
        .message(format!("Office Agentic\n{version_label}"))
        .title(title)
        .buttons(MessageDialogButtons::Ok)
        .parent(window)
        .show(|_| {});
}

#[tauri::command]
pub fn app_take_startup_files(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Vec<GrantedPath>> {
    Ok(state.take_startup_files(window.label()))
}

#[tauri::command]
pub fn app_take_recovery_notices(state: State<'_, AppState>) -> AppResult<Vec<RecoveryNotice>> {
    Ok(state.take_recovery_notices())
}

#[tauri::command]
pub async fn app_update_check(app: tauri::AppHandle) -> AppResult<UpdateInfo> {
    let current_version = app.package_info().version.to_string();
    let update = app.updater()?.check().await?;
    Ok(match update {
        Some(update) => UpdateInfo {
            available: true,
            current_version,
            version: Some(update.version),
            notes: update.body,
            published_at: update.date.map(|value| value.to_string()),
        },
        None => UpdateInfo {
            available: false,
            current_version,
            version: None,
            notes: None,
            published_at: None,
        },
    })
}

#[tauri::command]
pub async fn app_update_install(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> AppResult<SuccessResult> {
    let update = app.updater()?.check().await?.ok_or_else(|| {
        AppError::new(
            crate::error::codes::UPDATE_NOT_AVAILABLE,
            "No newer release is available",
        )
    })?;
    let version = update.version.clone();
    let downloaded = Arc::new(AtomicU64::new(0));
    let throttle = Arc::new(parking_lot::Mutex::new(UpdateProgressThrottle::new(
        UPDATE_PROGRESS_THROTTLE_INTERVAL,
    )));
    let progress_downloaded = Arc::clone(&downloaded);
    let progress_throttle = Arc::clone(&throttle);
    let progress_window = window.clone();
    let progress_version = version.clone();
    let payload = update
        .download(
            move |chunk_size, total| {
                let downloaded = progress_downloaded
                    .fetch_add(chunk_size as u64, Ordering::Relaxed)
                    + chunk_size as u64;
                if progress_throttle
                    .lock()
                    .should_emit("download", std::time::Instant::now())
                {
                    let _ = progress_window.emit_to(
                        progress_window.label(),
                        "app:update-progress",
                        UpdateProgress {
                            event: "download",
                            version: progress_version.clone(),
                            downloaded,
                            total,
                        },
                    );
                }
            },
            || {},
        )
        .await?;
    if throttle
        .lock()
        .should_emit("verified", std::time::Instant::now())
    {
        let _ = window.emit_to(
            window.label(),
            "app:update-progress",
            UpdateProgress {
                event: "verified",
                version: version.clone(),
                downloaded: downloaded.load(Ordering::Relaxed),
                total: None,
            },
        );
    }
    let health = UpdateHealthTransaction::prepare(&app, &version)?;
    if let Err(error) = update.install(&payload) {
        let error: AppError = error.into();
        let _ = health.abort(error.to_string());
        return Err(error);
    }

    if throttle
        .lock()
        .should_emit("installed", std::time::Instant::now())
    {
        let _ = window.emit_to(
            window.label(),
            "app:update-progress",
            UpdateProgress {
                event: "installed",
                version,
                downloaded: 0,
                total: None,
            },
        );
    }
    app.request_restart();
    Ok(success())
}

#[tauri::command]
pub fn app_startup_healthy(app: tauri::AppHandle) -> AppResult<SuccessResult> {
    crate::update_health::mark_startup_healthy(&app)?;
    Ok(success())
}

fn select_target_window_label<'a>(windows: &[(&'a str, bool)]) -> Option<&'a str> {
    windows
        .iter()
        .find(|(_, focused)| *focused)
        .map(|(label, _)| *label)
        .or_else(|| {
            windows
                .iter()
                .find(|(label, _)| *label == "main")
                .map(|(label, _)| *label)
        })
        .or_else(|| windows.iter().map(|(label, _)| *label).min())
}

pub(crate) fn target_window(app: &tauri::AppHandle) -> Option<WebviewWindow> {
    let windows = app.webview_windows();
    let candidates: Vec<(&str, bool)> = windows
        .iter()
        .map(|(label, window)| (label.as_str(), window.is_focused().unwrap_or(false)))
        .collect();
    let chosen = select_target_window_label(&candidates)?;
    windows.get(chosen).cloned()
}

pub(crate) fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = target_window(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn build_application_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<Wry>> {
    let open_file = MenuItemBuilder::with_id("open-file", "Open File…")
        .accelerator("CmdOrCtrl+O")
        .build(app)?;
    let open_folder = MenuItemBuilder::with_id("open-folder", "Open Folder…")
        .accelerator("CmdOrCtrl+Shift+O")
        .build(app)?;
    let save = MenuItemBuilder::with_id("save", "Save")
        .accelerator("CmdOrCtrl+S")
        .build(app)?;
    let print = MenuItemBuilder::with_id("print", "Print…")
        .accelerator("CmdOrCtrl+P")
        .build(app)?;
    // Custom items (not the predefined close_window/quit): native handling must
    // route through request_quit / the close-requested event so dirty documents
    // are guarded on macOS too (wps_10 A1).
    let close_window = MenuItemBuilder::with_id("close-window", "Close Window")
        .accelerator("CmdOrCtrl+W")
        .build(app)?;
    let quit_app = MenuItemBuilder::with_id("quit-app", "Quit Office Agentic")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&open_file)
        .item(&open_folder)
        .item(&save)
        .item(&print)
        .separator()
        .item(&close_window)
        .item(&quit_app)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let reload = MenuItemBuilder::with_id("reload", "Reload")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let fullscreen = MenuItemBuilder::with_id("toggle-fullscreen", "Toggle Full Screen")
        .accelerator("F11")
        .build(app)?;
    let terminal = MenuItemBuilder::with_id("open-terminal", "Terminal").build(app)?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&reload)
        .item(&terminal)
        .item(&fullscreen)
        .build()?;
    let new_agent = MenuItemBuilder::with_id("new-agent", "New Agent").build(app)?;
    let run_multi_agent = MenuItemBuilder::with_id("run-multi-agent", "Run Multi-Agent Task…")
        .accelerator("CmdOrCtrl+Shift+A")
        .build(app)?;
    let agent = SubmenuBuilder::new(app, "Agent")
        .item(&new_agent)
        .item(&run_multi_agent)
        .build()?;
    let help = SubmenuBuilder::new(app, "Help").about(None).build()?;
    MenuBuilder::new(app)
        .item(&file)
        .item(&edit)
        .item(&view)
        .item(&agent)
        .item(&help)
        .build()
}

#[cfg(target_os = "macos")]
pub(crate) fn handle_native_menu(app: &tauri::AppHandle, action: &str) {
    match action {
        "quit-app" => {
            if let Some(state) = app.try_state::<AppState>() {
                let _ = request_quit(app, &state);
            }
        }
        "close-window" => {
            let window = focused_window(app);
            if let Some(window) = window {
                let _ = window.emit_to(window.label(), CLOSE_REQUESTED_EVENT, ());
            }
        }
        _ => {
            if let Some(window) = focused_window(app) {
                let _ = window.emit_to(window.label(), &format!("menu:{action}"), ());
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn focused_window(app: &tauri::AppHandle) -> Option<WebviewWindow> {
    target_window(app)
}

fn success() -> SuccessResult {
    SuccessResult { success: true }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window_guard::WindowGuard;
    use parking_lot::Mutex;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        let entries = std::fs::read_dir(dir).expect("read src-tauri/src directory");
        for entry in entries {
            let path = entry.expect("dir entry").path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    fn count_call_occurrences(source: &str, needle: &str) -> usize {
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        production
            .lines()
            .filter(|line| {
                let trimmed = line.trim_start();
                !trimmed.starts_with("//")
            })
            .map(|line| line.matches(needle).count())
            .sum()
    }

    #[test]
    fn static_audit_has_zero_unscoped_emits_and_scoped_emit_to_calls() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs_files(&src_dir, &mut files);
        files.sort();

        let mut unscoped_hits = Vec::new();
        let mut scoped_total = 0usize;

        for file in files {
            let content = std::fs::read_to_string(&file).expect("read rust source file");
            let unscoped = count_call_occurrences(&content, ".emit(");
            if unscoped > 0 {
                unscoped_hits.push((file.display().to_string(), unscoped));
            }
            scoped_total += count_call_occurrences(&content, ".emit_to(");
        }

        assert!(
            unscoped_hits.is_empty(),
            "Found unscoped .emit( calls in src-tauri/src: {unscoped_hits:?}"
        );
        assert!(
            scoped_total >= 14,
            "Expected at least 14 lifecycle, menu, update, open-file, and agent sites to use .emit_to(, found {scoped_total}"
        );
    }

    #[test]
    fn request_quit_releases_failed_window_and_disarms_when_all_emits_fail() {
        // Partial failure: one window emit fails, its label is released so the
        // remaining window can complete the quit without wedging.
        let guard = Mutex::new(WindowGuard::default());
        let outcome = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            |label| {
                if label == "doc-1" {
                    Err("webview destroyed".to_owned())
                } else {
                    Ok(())
                }
            },
        )
        .expect("partial emit failure should still arm quit for delivered windows");
        assert!(matches!(outcome, QuitDispatchOutcome::Armed(_)));
        assert!(
            guard.lock().confirm_quit("main"),
            "releasing failed doc-1 label allows main confirmation to finish quit"
        );

        // Total failure: every emit fails -> guard is disarmed and an error is returned.
        let guard = Mutex::new(WindowGuard::default());
        let error = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            |label| Err(format!("failed for {label}")),
        )
        .expect_err("all emit failures must return an error");
        assert!(
            error.message.contains("failed for"),
            "unexpected error message: {}",
            error.message
        );
        assert!(
            guard.lock().arm_quit(["main"]).is_some(),
            "quit guard must be disarmed after total emit failure"
        );
    }

    #[test]
    fn update_progress_throttle_coalesces_downloads_and_always_emits_terminal_events() {
        let mut throttle = UpdateProgressThrottle::new(Duration::from_millis(100));
        let start = Instant::now();

        assert!(throttle.should_emit("download", start));
        assert!(!throttle.should_emit("download", start + Duration::from_millis(20)));
        assert!(!throttle.should_emit("download", start + Duration::from_millis(99)));
        assert!(throttle.should_emit("download", start + Duration::from_millis(100)));
        assert!(!throttle.should_emit("download", start + Duration::from_millis(120)));

        // Terminal events must always be emitted even within the throttle interval.
        assert!(throttle.should_emit("verified", start + Duration::from_millis(125)));
        assert!(throttle.should_emit("installed", start + Duration::from_millis(130)));
    }

    #[test]
    fn target_window_prefers_focused_then_main_then_any_open_window() {
        assert_eq!(
            select_target_window_label(&[("main", false), ("document-2", true)]),
            Some("document-2")
        );
        assert_eq!(
            select_target_window_label(&[("document-2", false), ("main", false)]),
            Some("main")
        );
        assert_eq!(
            select_target_window_label(&[("document-2", false), ("document-1", false)]),
            Some("document-1")
        );
        assert_eq!(select_target_window_label(&[]), None);
    }

    #[test]
    fn secondary_window_defaults_match_tauri_conf_and_theme_preference() {
        let conf_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&conf_path).expect("read tauri.conf.json"),
        )
        .expect("parse tauri.conf.json");
        let main_window = &conf["app"]["windows"][0];

        let light = SecondaryWindowConfig::from_theme_preference("light");
        assert_eq!(light.title, main_window["title"].as_str().expect("title"));
        assert_eq!(
            light.inner_width,
            main_window["width"].as_f64().expect("width")
        );
        assert_eq!(
            light.inner_height,
            main_window["height"].as_f64().expect("height")
        );
        assert_eq!(
            light.min_inner_width,
            main_window["minWidth"].as_f64().expect("minWidth")
        );
        assert_eq!(
            light.min_inner_height,
            main_window["minHeight"].as_f64().expect("minHeight")
        );
        assert_eq!(
            light.resizable,
            main_window["resizable"].as_bool().expect("resizable")
        );
        assert_eq!(
            light.fullscreen,
            main_window["fullscreen"].as_bool().expect("fullscreen")
        );
        assert_eq!(
            light.zoom_hotkeys_enabled,
            main_window["zoomHotkeysEnabled"]
                .as_bool()
                .expect("zoomHotkeysEnabled")
        );
        assert_eq!(
            main_window["backgroundColor"]
                .as_str()
                .expect("backgroundColor"),
            "#ffffff"
        );
        assert_eq!(light.background_color, LIGHT_WINDOW_BACKGROUND);
        assert_eq!(light.theme, Some(Theme::Light));

        let system = SecondaryWindowConfig::from_theme_preference("system");
        assert_eq!(system.theme, None);
        assert_eq!(system.background_color, LIGHT_WINDOW_BACKGROUND);
        assert!(!system.zoom_hotkeys_enabled);

        let dark = SecondaryWindowConfig::from_theme_preference("dark");
        assert_eq!(dark.theme, Some(Theme::Dark));
        assert_eq!(dark.background_color, DARK_WINDOW_BACKGROUND);
        assert!(!dark.zoom_hotkeys_enabled);

        // Unknown preferences gracefully fall back to system/light defaults.
        let unknown = SecondaryWindowConfig::from_theme_preference("unexpected");
        assert_eq!(unknown.theme, None);
        assert_eq!(unknown.background_color, LIGHT_WINDOW_BACKGROUND);
    }

    #[test]
    fn window_event_payloads_serialize_with_camel_case_fields() {
        let scale_json =
            serde_json::to_value(WindowScaleFactorChangedPayload { scale_factor: 1.5 })
                .expect("serialize scale factor payload");
        assert_eq!(scale_json, serde_json::json!({ "scaleFactor": 1.5 }));

        let occluded_true = serde_json::to_value(WindowOccludedPayload { occluded: true })
            .expect("serialize occluded payload");
        assert_eq!(occluded_true, serde_json::json!({ "occluded": true }));

        let occluded_false = serde_json::to_value(WindowOccludedPayload { occluded: false })
            .expect("serialize visible payload");
        assert_eq!(occluded_false, serde_json::json!({ "occluded": false }));
    }
}
