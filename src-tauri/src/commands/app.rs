use super::SuccessResult;
use crate::{
    error::{AppError, AppResult},
    files::{access::GrantSource, ensure_file_can_be_opened, models::GrantedPath},
    state::{AppState, RecoveryNotice},
    update_health::UpdateHealthTransaction,
    window_guard::{DeferredRestartOutcome, ExitMode},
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

fn ensure_new_window_allowed(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
) -> AppResult<()> {
    let locked = guard.lock();
    if locked.is_quit_armed() || locked.is_exit_approved() {
        return Err(AppError::new(
            crate::error::codes::UNAVAILABLE,
            "Cannot open a new window while the application is quitting",
        ));
    }
    Ok(())
}

fn derive_window_startup_grant(
    access: &crate::files::access::AccessRegistry,
    source_owner: &str,
    target_owner: &str,
    path: &str,
    grant_id: Option<&str>,
) -> AppResult<GrantedPath> {
    ensure_file_can_be_opened(std::path::Path::new(path))?;
    let grant_id = grant_id.ok_or_else(|| AppError::denied("A file grant is required"))?;
    let (_, _, source) =
        access.resolve_with_source(source_owner, path, grant_id, false, Some(false))?;
    if source == GrantSource::Attachment {
        return Err(AppError::new(
            crate::error::codes::ACCESS_DENIED,
            "Read-only attachment grants cannot be opened in a new document window",
        ));
    }
    access.derive_for_owner(
        source_owner,
        target_owner,
        path,
        grant_id,
        GrantSource::Startup,
    )
}

#[tauri::command]
pub fn app_window_new(
    app: tauri::AppHandle,
    path: Option<String>,
    grant_id: Option<String>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    ensure_new_window_allowed(&state.window_guard)?;
    let label = format!("document-{}", Uuid::new_v4());
    if let Some(path) = path {
        let child_grant = derive_window_startup_grant(
            &state.files.access,
            window.label(),
            &label,
            &path,
            grant_id.as_deref(),
        )?;
        state.enqueue_startup_file(&label, child_grant);
        if let Err(error) = ensure_new_window_allowed(&state.window_guard) {
            state.revoke_window(&label);
            return Err(error);
        }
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
    AllConfirmed(ExitMode),
}

struct DeferredRestartGuard<'a> {
    guard: &'a parking_lot::Mutex<crate::window_guard::WindowGuard>,
    generation: u64,
}

impl Drop for DeferredRestartGuard<'_> {
    fn drop(&mut self) {
        self.guard.lock().release_deferred_restart(self.generation);
    }
}

enum DeferredRestartDispatch<'a> {
    AlreadyArmed,
    Armed {
        generation: u64,
        lease: DeferredRestartGuard<'a>,
        receiver: tokio::sync::oneshot::Receiver<DeferredRestartOutcome>,
    },
}

fn dispatch_deferred_restart_requests<'a, F>(
    guard: &'a parking_lot::Mutex<crate::window_guard::WindowGuard>,
    labels: Vec<String>,
    mut emit: F,
) -> AppResult<DeferredRestartDispatch<'a>>
where
    F: FnMut(&str) -> Result<(), String>,
{
    let Some((generation, receiver)) = guard.lock().arm_deferred_restart(labels.iter().cloned())
    else {
        return Ok(DeferredRestartDispatch::AlreadyArmed);
    };
    let lease = DeferredRestartGuard { guard, generation };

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
        for label in failed_labels {
            let _ = locked.note_window_destroyed(label);
        }
    }

    Ok(DeferredRestartDispatch::Armed {
        generation,
        lease,
        receiver,
    })
}

struct DeferredUpdateInstallHooks<
    FEmit,
    FSpawnTimeout,
    FPrepare,
    FInstall,
    FAbort,
    FInstalled,
    FFinalize,
> {
    emit_quit_request: FEmit,
    spawn_timeout: FSpawnTimeout,
    prepare_health: FPrepare,
    install_payload: FInstall,
    abort_health: FAbort,
    emit_installed: FInstalled,
    finalize_restart: FFinalize,
}

async fn run_deferred_update_install<
    H,
    FEmit,
    FSpawnTimeout,
    FPrepare,
    FInstall,
    FAbort,
    FInstalled,
    FFinalize,
>(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    labels: Vec<String>,
    hooks: DeferredUpdateInstallHooks<
        FEmit,
        FSpawnTimeout,
        FPrepare,
        FInstall,
        FAbort,
        FInstalled,
        FFinalize,
    >,
) -> AppResult<SuccessResult>
where
    FEmit: FnMut(&str) -> Result<(), String>,
    FSpawnTimeout: FnOnce(u64),
    FPrepare: FnOnce() -> AppResult<H>,
    FInstall: FnOnce() -> AppResult<()>,
    FAbort: FnOnce(H, String),
    FInstalled: FnOnce(),
    FFinalize: FnOnce(),
{
    let _lease = if labels.is_empty() {
        let Some(generation) = guard.lock().begin_deferred_install() else {
            return Err(AppError::new(
                crate::error::codes::CANCELLED,
                "Another quit or restart flow is already in progress",
            ));
        };
        DeferredRestartGuard { guard, generation }
    } else {
        match dispatch_deferred_restart_requests(guard, labels, hooks.emit_quit_request)? {
            DeferredRestartDispatch::AlreadyArmed => {
                return Err(AppError::new(
                    crate::error::codes::CANCELLED,
                    "Another quit or restart flow is already in progress",
                ));
            }
            DeferredRestartDispatch::Armed {
                generation,
                lease,
                receiver,
            } => {
                (hooks.spawn_timeout)(generation);
                match receiver.await {
                    Ok(DeferredRestartOutcome::Confirmed) => lease,
                    Ok(DeferredRestartOutcome::Cancelled) | Err(_) => {
                        return Err(AppError::new(
                            crate::error::codes::CANCELLED,
                            "Update restart was cancelled",
                        ));
                    }
                }
            }
        }
    };

    let health = (hooks.prepare_health)()?;
    if let Err(error) = (hooks.install_payload)() {
        (hooks.abort_health)(health, error.to_string());
        return Err(error);
    }

    (hooks.emit_installed)();
    (hooks.finalize_restart)();
    Ok(success())
}

fn dispatch_quit_requests<F>(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    labels: Vec<String>,
    mode: ExitMode,
    mut emit: F,
) -> AppResult<QuitDispatchOutcome>
where
    F: FnMut(&str) -> Result<(), String>,
{
    let Some(generation) = guard
        .lock()
        .arm_quit_with_mode(labels.iter().cloned(), mode)
    else {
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
        let mut finished_mode = None;
        for label in failed_labels {
            if let Some(completed) = locked.note_window_destroyed(label) {
                finished_mode = Some(completed);
            }
        }
        if let Some(completed) = finished_mode {
            return Ok(QuitDispatchOutcome::AllConfirmed(completed));
        }
    }

    Ok(QuitDispatchOutcome::Armed(generation))
}

/// Shared finalization path for every guarded quit/restart: marks exit approved
/// so `RunEvent::ExitRequested` lets termination proceed without recursion,
/// revokes file grants/PTYs/agents for every open window, and invokes the final
/// shell action (`exit(0)` or `request_restart()`).
pub(crate) fn finalize_exit(app: &tauri::AppHandle, state: &AppState, mode: ExitMode) {
    state.window_guard.lock().approve_exit();
    for label in app.webview_windows().keys() {
        state.revoke_window(label);
    }
    match mode {
        ExitMode::Exit => app.exit(0),
        ExitMode::Restart => app.request_restart(),
    }
}

/// Begin the coordinated quit: every open window's renderer must resolve its
/// dirty tabs (app_quit_confirmed) or cancel the whole flow
/// (app_quit_cancelled). Used by the `app_quit` command, the in-app
/// application menu, the native macOS menu, and `RunEvent::ExitRequested`.
pub(crate) fn request_quit(app: &tauri::AppHandle, state: &AppState) -> AppResult<SuccessResult> {
    request_quit_with_mode(app, state, ExitMode::Exit)
}

/// Begin a coordinated quit or restart flow with the given final [`ExitMode`].
pub(crate) fn request_quit_with_mode(
    app: &tauri::AppHandle,
    state: &AppState,
    mode: ExitMode,
) -> AppResult<SuccessResult> {
    let windows = app.webview_windows();
    if windows.is_empty() {
        finalize_exit(app, state, mode);
        return Ok(success());
    }
    let labels: Vec<String> = windows.keys().cloned().collect();
    let generation = match dispatch_quit_requests(&state.window_guard, labels, mode, |label| {
        let Some(window) = windows.get(label) else {
            return Err(format!("Window {label} is no longer available"));
        };
        window
            .emit_to(window.label(), QUIT_REQUESTED_EVENT, ())
            .map_err(|error| error.to_string())
    })? {
        QuitDispatchOutcome::AlreadyArmed => return Ok(success()),
        QuitDispatchOutcome::AllConfirmed(completed_mode) => {
            finalize_exit(app, state, completed_mode);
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
        let completed_mode = state.window_guard.lock().take_unanswered_quit(generation);
        if let Some(completed_mode) = completed_mode {
            finalize_exit(&handle, &state, completed_mode);
        }
    });
    Ok(success())
}

#[tauri::command]
pub fn app_quit_ack(window: WebviewWindow, state: State<'_, AppState>) -> AppResult<SuccessResult> {
    state.window_guard.lock().ack_quit(window.label());
    Ok(success())
}

#[tauri::command]
pub fn app_quit_confirmed(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    let completed_mode = state.window_guard.lock().confirm_quit(window.label());
    if let Some(mode) = completed_mode {
        finalize_exit(&app, &state, mode);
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

const FORCE_RELOAD_QUERY_PARAM: &str = "_wae_reload";
static FORCE_RELOAD_SEQ: AtomicU64 = AtomicU64::new(1);

fn build_force_reload_url(current: &url::Url, nonce: &str) -> Option<url::Url> {
    if !matches!(current.scheme(), "http" | "https" | "tauri" | "asset")
        || current.cannot_be_a_base()
    {
        return None;
    }
    let mut next = current.clone();
    let kept_pairs: Vec<(String, String)> = current
        .query_pairs()
        .filter(|(key, _)| key != FORCE_RELOAD_QUERY_PARAM)
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    {
        let mut query = next.query_pairs_mut();
        query.clear();
        for (key, value) in &kept_pairs {
            query.append_pair(key, value);
        }
        query.append_pair(FORCE_RELOAD_QUERY_PARAM, nonce);
    }
    Some(next)
}

#[tauri::command]
pub fn app_reload_confirmed(
    force: Option<bool>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    state.agent_runtime.cancel_window_runs(window.label());
    if force.unwrap_or(false) {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or(0);
        let seq = FORCE_RELOAD_SEQ.fetch_add(1, Ordering::Relaxed);
        let nonce = format!("{now_ms}-{seq}");
        if let Ok(current_url) = window.url() {
            if let Some(cache_busted_url) = build_force_reload_url(&current_url, &nonce) {
                // Trigger a cache-bypassing document navigation without calling
                // clear_all_browsing_data(), which would wipe localStorage and editor state.
                window
                    .navigate(cache_busted_url)
                    .map_err(|error| AppError::internal(error.to_string()))?;
                return Ok(success());
            }
        }
    }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuActionDispatch<'a> {
    Quit,
    CloseWindow,
    ToggleFullscreen,
    Reload { force: bool },
    ToggleDevTools,
    ShowAbout,
    EmitMenuEvent(&'a str),
}

fn route_menu_action(action: &str) -> Option<MenuActionDispatch<'_>> {
    match action {
        "quit" | "quit-app" => Some(MenuActionDispatch::Quit),
        "close-window" => Some(MenuActionDispatch::CloseWindow),
        "toggle-fullscreen" => Some(MenuActionDispatch::ToggleFullscreen),
        "reload" => Some(MenuActionDispatch::Reload { force: false }),
        "force-reload" => Some(MenuActionDispatch::Reload { force: true }),
        "toggle-dev-tools" => Some(MenuActionDispatch::ToggleDevTools),
        "show-about" => Some(MenuActionDispatch::ShowAbout),
        "open-file" | "open-folder" | "save" | "print" | "undo" | "redo" | "cut" | "copy"
        | "paste" | "select-all" | "reset-zoom" | "zoom-in" | "zoom-out" | "new-agent"
        | "open-terminal" | "run-multi-agent" => Some(MenuActionDispatch::EmitMenuEvent(action)),
        _ => None,
    }
}

fn perform_window_menu_action(
    dispatch: MenuActionDispatch<'_>,
    window: &WebviewWindow,
    state: Option<&AppState>,
) -> AppResult<SuccessResult> {
    match dispatch {
        MenuActionDispatch::Quit => {
            if let Some(state) = state {
                return request_quit(window.app_handle(), state);
            }
        }
        MenuActionDispatch::CloseWindow => {
            window
                .emit_to(window.label(), CLOSE_REQUESTED_EVENT, ())
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
        MenuActionDispatch::ToggleFullscreen => {
            let fullscreen = window
                .is_fullscreen()
                .map_err(|error| AppError::internal(error.to_string()))?;
            window
                .set_fullscreen(!fullscreen)
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
        MenuActionDispatch::Reload { force } => {
            // Ask the renderer first; the actual reload happens via
            // app_reload_confirmed once dirty tabs are resolved (wps_10 A1).
            let request = ReloadRequest { force };
            window
                .emit_to(window.label(), RELOAD_REQUEST_EVENT, request)
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
        MenuActionDispatch::ToggleDevTools => {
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
        MenuActionDispatch::ShowAbout => {
            if let Some(state) = state {
                show_about_dialog(window, &state.language.read());
            }
        }
        MenuActionDispatch::EmitMenuEvent(action) => {
            window
                .emit_to(window.label(), &format!("menu:{action}"), ())
                .map_err(|error| AppError::internal(error.to_string()))?;
        }
    }
    Ok(success())
}

#[tauri::command]
pub fn app_menu_perform(
    action: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    let Some(dispatch) = route_menu_action(&action) else {
        return Err(AppError::invalid("Unsupported application menu action"));
    };
    perform_window_menu_action(dispatch, &window, Some(&state))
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
    state: State<'_, AppState>,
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
    let windows = app.webview_windows();
    let labels: Vec<String> = windows.keys().cloned().collect();
    run_deferred_update_install(
        &state.window_guard,
        labels,
        DeferredUpdateInstallHooks {
            emit_quit_request: |label: &str| {
                let Some(target) = windows.get(label) else {
                    return Err(format!("Window {label} is no longer available"));
                };
                target
                    .emit_to(target.label(), QUIT_REQUESTED_EVENT, ())
                    .map_err(|error| error.to_string())
            },
            spawn_timeout: |generation| {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(QUIT_UNRESPONSIVE_RENDERER_TIMEOUT).await;
                    let Some(state) = handle.try_state::<AppState>() else {
                        return;
                    };
                    let completed_mode = state.window_guard.lock().take_unanswered_quit(generation);
                    if let Some(completed_mode) = completed_mode {
                        finalize_exit(&handle, &state, completed_mode);
                    }
                });
            },
            prepare_health: || UpdateHealthTransaction::prepare(&app, &version),
            install_payload: || update.install(&payload).map_err(AppError::from),
            abort_health: |health: UpdateHealthTransaction, reason| {
                let _ = health.abort(reason);
            },
            emit_installed: || {
                if throttle
                    .lock()
                    .should_emit("installed", std::time::Instant::now())
                {
                    let _ = window.emit_to(
                        window.label(),
                        "app:update-progress",
                        UpdateProgress {
                            event: "installed",
                            version: version.clone(),
                            downloaded: 0,
                            total: None,
                        },
                    );
                }
            },
            finalize_restart: || finalize_exit(&app, &state, ExitMode::Restart),
        },
    )
    .await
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

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NativeMenuItemSpec {
    id: &'static str,
    label: &'static str,
    accelerator: Option<&'static str>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_FILE_MENU_PRIMARY_ITEMS: &[NativeMenuItemSpec] = &[
    NativeMenuItemSpec {
        id: "open-file",
        label: "Open File…",
        accelerator: Some("CmdOrCtrl+O"),
    },
    NativeMenuItemSpec {
        id: "open-folder",
        label: "Open Folder…",
        accelerator: Some("CmdOrCtrl+Shift+O"),
    },
    NativeMenuItemSpec {
        id: "save",
        label: "Save",
        accelerator: Some("CmdOrCtrl+S"),
    },
    NativeMenuItemSpec {
        id: "print",
        label: "Print…",
        accelerator: Some("CmdOrCtrl+P"),
    },
];

// Custom items (not the predefined close_window/quit): native handling must
// route through request_quit / the close-requested event so dirty documents
// are guarded on macOS too (wps_10 A1). `close-window` uses CmdOrCtrl+Shift+W
// so Cmd+W reaches the renderer shortcut catalog (`file.close`) to close the
// active document tab instead of closing the whole window.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_FILE_MENU_LIFECYCLE_ITEMS: &[NativeMenuItemSpec] = &[
    NativeMenuItemSpec {
        id: "close-window",
        label: "Close Window",
        accelerator: Some("CmdOrCtrl+Shift+W"),
    },
    NativeMenuItemSpec {
        id: "quit-app",
        label: "Quit Office Agentic",
        accelerator: Some("CmdOrCtrl+Q"),
    },
];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_VIEW_MENU_ITEMS: &[NativeMenuItemSpec] = &[
    NativeMenuItemSpec {
        id: "reload",
        label: "Reload",
        accelerator: Some("CmdOrCtrl+R"),
    },
    NativeMenuItemSpec {
        id: "force-reload",
        label: "Force Reload",
        accelerator: Some("CmdOrCtrl+Alt+Shift+R"),
    },
    NativeMenuItemSpec {
        id: "open-terminal",
        label: "Terminal",
        accelerator: None,
    },
    NativeMenuItemSpec {
        id: "toggle-fullscreen",
        label: "Toggle Full Screen",
        accelerator: Some("F11"),
    },
];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_AGENT_MENU_ITEMS: &[NativeMenuItemSpec] = &[
    NativeMenuItemSpec {
        id: "new-agent",
        label: "New Agent",
        accelerator: None,
    },
    NativeMenuItemSpec {
        id: "run-multi-agent",
        label: "Run Multi-Agent Task…",
        accelerator: Some("CmdOrCtrl+Shift+A"),
    },
];

#[cfg(target_os = "macos")]
fn build_native_menu_item(
    app: &tauri::AppHandle,
    spec: NativeMenuItemSpec,
) -> tauri::Result<tauri::menu::MenuItem<Wry>> {
    let mut builder = MenuItemBuilder::with_id(spec.id, spec.label);
    if let Some(accelerator) = spec.accelerator {
        builder = builder.accelerator(accelerator);
    }
    builder.build(app)
}

#[cfg(target_os = "macos")]
pub(crate) fn build_application_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<Wry>> {
    let mut file_builder = SubmenuBuilder::new(app, "File");
    for &spec in MACOS_FILE_MENU_PRIMARY_ITEMS {
        let item = build_native_menu_item(app, spec)?;
        file_builder = file_builder.item(&item);
    }
    file_builder = file_builder.separator();
    for &spec in MACOS_FILE_MENU_LIFECYCLE_ITEMS {
        let item = build_native_menu_item(app, spec)?;
        file_builder = file_builder.item(&item);
    }
    let file = file_builder.build()?;

    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let mut view_builder = SubmenuBuilder::new(app, "View");
    for &spec in MACOS_VIEW_MENU_ITEMS {
        let item = build_native_menu_item(app, spec)?;
        view_builder = view_builder.item(&item);
    }
    let view = view_builder.build()?;

    let mut agent_builder = SubmenuBuilder::new(app, "Agent");
    for &spec in MACOS_AGENT_MENU_ITEMS {
        let item = build_native_menu_item(app, spec)?;
        agent_builder = agent_builder.item(&item);
    }
    let agent = agent_builder.build()?;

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
    let Some(dispatch) = route_menu_action(action) else {
        return;
    };
    match dispatch {
        MenuActionDispatch::Quit => {
            if let Some(state) = app.try_state::<AppState>() {
                let _ = request_quit(app, &state);
            }
        }
        MenuActionDispatch::CloseWindow => {
            if let Some(window) = focused_window(app) {
                let _ = window.emit_to(window.label(), CLOSE_REQUESTED_EVENT, ());
            }
        }
        other => {
            if let Some(window) = focused_window(app) {
                let state = app.try_state::<AppState>();
                let _ = perform_window_menu_action(other, &window, state.as_deref());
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
            ExitMode::Exit,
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
        assert_eq!(
            guard.lock().confirm_quit("main"),
            Some(ExitMode::Exit),
            "releasing failed doc-1 label allows main confirmation to finish quit"
        );

        // Restart mode propagates through dispatch and partial failure.
        let guard = Mutex::new(WindowGuard::default());
        let outcome = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            ExitMode::Restart,
            |label| {
                if label == "doc-1" {
                    Err("webview destroyed".to_owned())
                } else {
                    Ok(())
                }
            },
        )
        .expect("partial emit failure should preserve Restart mode");
        assert!(matches!(outcome, QuitDispatchOutcome::Armed(_)));
        assert_eq!(
            guard.lock().confirm_quit("main"),
            Some(ExitMode::Restart),
            "remaining window confirmation completes in Restart mode"
        );

        // Total failure: every emit fails -> guard is disarmed and an error is returned.
        let guard = Mutex::new(WindowGuard::default());
        let error = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            ExitMode::Restart,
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
    fn new_window_is_blocked_while_quit_is_armed_or_approved_and_allowed_after_cancel() {
        let guard = Mutex::new(WindowGuard::default());
        assert!(ensure_new_window_allowed(&guard).is_ok());

        let generation = guard
            .lock()
            .arm_quit(["main"])
            .expect("single window arms quit");
        let error = ensure_new_window_allowed(&guard)
            .expect_err("new window must be rejected while quit is armed");
        assert_eq!(error.code, crate::error::codes::UNAVAILABLE);
        assert!(
            error.message.contains("quitting"),
            "unexpected error message: {}",
            error.message
        );

        // Receipt ack disarms the dead-renderer timer but keeps the quit armed,
        // so new window requests remain blocked until cancel or exit.
        assert!(guard.lock().ack_quit("main"));
        assert!(!guard.lock().quit_completely_unanswered(generation));
        assert!(ensure_new_window_allowed(&guard).is_err());

        guard.lock().cancel_quit();
        assert!(ensure_new_window_allowed(&guard).is_ok());

        guard.lock().approve_exit();
        assert!(ensure_new_window_allowed(&guard).is_err());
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
    fn window_new_rejects_readonly_attachment_grant_and_allows_editable_sources() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("workspace");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("notes.txt");
        std::fs::write(&file, b"hello").unwrap();
        let access = crate::files::access::AccessRegistry::default();

        let attachment = access
            .grant_existing("main", &file, false, GrantSource::Attachment)
            .unwrap();
        let error = derive_window_startup_grant(
            &access,
            "main",
            "document-attachment",
            &attachment.path,
            Some(&attachment.grant_id),
        )
        .unwrap_err();
        assert_eq!(error.code, crate::error::codes::ACCESS_DENIED);

        let home = access
            .grant_existing("main", &folder, false, GrantSource::Home)
            .unwrap();
        let child = access
            .grant_child("main", &home.grant_id, &folder, &file)
            .unwrap();
        let allowed_grants = [
            access
                .grant_existing("main", &file, true, GrantSource::Dialog)
                .unwrap(),
            access
                .grant_existing("main", &file, true, GrantSource::CurrentDocument)
                .unwrap(),
            access
                .grant_existing("main", &file, false, GrantSource::Recent)
                .unwrap(),
            child,
            access
                .grant_existing("main", &file, true, GrantSource::Session)
                .unwrap(),
        ];
        for (idx, grant) in allowed_grants.iter().enumerate() {
            let target_owner = format!("document-allowed-{idx}");
            let derived = derive_window_startup_grant(
                &access,
                "main",
                &target_owner,
                &grant.path,
                Some(&grant.grant_id),
            )
            .expect("legitimate document grant should be allowed in app_window_new");
            let (_, _, derived_source) = access
                .resolve_with_source(
                    &target_owner,
                    &derived.path,
                    &derived.grant_id,
                    false,
                    Some(false),
                )
                .unwrap();
            assert_eq!(derived_source, GrantSource::Startup);
        }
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

    #[test]
    fn route_menu_action_shares_native_and_renderer_dispatch_rules() {
        assert_eq!(route_menu_action("quit"), Some(MenuActionDispatch::Quit));
        assert_eq!(
            route_menu_action("quit-app"),
            Some(MenuActionDispatch::Quit)
        );
        assert_eq!(
            route_menu_action("close-window"),
            Some(MenuActionDispatch::CloseWindow)
        );
        assert_eq!(
            route_menu_action("toggle-fullscreen"),
            Some(MenuActionDispatch::ToggleFullscreen)
        );
        assert_eq!(
            route_menu_action("reload"),
            Some(MenuActionDispatch::Reload { force: false })
        );
        assert_eq!(
            route_menu_action("force-reload"),
            Some(MenuActionDispatch::Reload { force: true })
        );
        assert_eq!(
            route_menu_action("toggle-dev-tools"),
            Some(MenuActionDispatch::ToggleDevTools)
        );
        assert_eq!(
            route_menu_action("show-about"),
            Some(MenuActionDispatch::ShowAbout)
        );
        assert_eq!(
            route_menu_action("open-file"),
            Some(MenuActionDispatch::EmitMenuEvent("open-file"))
        );
        assert_eq!(
            route_menu_action("open-terminal"),
            Some(MenuActionDispatch::EmitMenuEvent("open-terminal"))
        );
        assert_eq!(route_menu_action("unknown-menu-action"), None);
    }

    #[test]
    fn macos_application_menu_rebinds_close_window_and_routes_view_actions_natively() {
        let all_specs = MACOS_FILE_MENU_PRIMARY_ITEMS
            .iter()
            .chain(MACOS_FILE_MENU_LIFECYCLE_ITEMS.iter())
            .chain(MACOS_VIEW_MENU_ITEMS.iter())
            .chain(MACOS_AGENT_MENU_ITEMS.iter());

        for spec in all_specs.clone() {
            assert_ne!(
                spec.accelerator,
                Some("CmdOrCtrl+W"),
                "macOS menu item '{}' must not bind CmdOrCtrl+W so Cmd+W reaches renderer tab close",
                spec.id
            );
            assert!(
                route_menu_action(spec.id).is_some(),
                "macOS menu item '{}' must be handled by route_menu_action",
                spec.id
            );
        }

        let close_window = MACOS_FILE_MENU_LIFECYCLE_ITEMS
            .iter()
            .find(|spec| spec.id == "close-window")
            .expect("close-window menu item must exist");
        assert_eq!(close_window.accelerator, Some("CmdOrCtrl+Shift+W"));

        let view_ids: Vec<&str> = MACOS_VIEW_MENU_ITEMS.iter().map(|spec| spec.id).collect();
        assert!(view_ids.contains(&"reload"));
        assert!(view_ids.contains(&"force-reload"));
        assert!(view_ids.contains(&"toggle-fullscreen"));
        assert_eq!(
            route_menu_action("reload"),
            Some(MenuActionDispatch::Reload { force: false })
        );
        assert_eq!(
            route_menu_action("force-reload"),
            Some(MenuActionDispatch::Reload { force: true })
        );
        assert_eq!(
            route_menu_action("toggle-fullscreen"),
            Some(MenuActionDispatch::ToggleFullscreen)
        );
    }

    #[test]
    fn build_force_reload_url_busts_cache_without_duplicating_param_or_breaking_origin() {
        let tauri_url = url::Url::parse("tauri://localhost/index.html").unwrap();
        let busted = build_force_reload_url(&tauri_url, "123-1").unwrap();
        assert_eq!(
            busted.as_str(),
            "tauri://localhost/index.html?_wae_reload=123-1"
        );
        assert!(crate::security::navigation_allowed(&busted, None));

        let existing =
            url::Url::parse("http://127.0.0.1:24321/?tab=1&_wae_reload=old#section").unwrap();
        let replaced = build_force_reload_url(&existing, "456-2").unwrap();
        assert_eq!(
            replaced.as_str(),
            "http://127.0.0.1:24321/?tab=1&_wae_reload=456-2#section"
        );

        let blank = url::Url::parse("about:blank").unwrap();
        assert_eq!(build_force_reload_url(&blank, "789-3"), None);
    }

    #[tokio::test]
    async fn deferred_update_cancel_skips_prepare_and_install_and_allows_retry() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let guard = Arc::new(Mutex::new(WindowGuard::default()));
        let prepare_calls = Arc::new(AtomicUsize::new(0));
        let install_calls = Arc::new(AtomicUsize::new(0));
        let finalize_calls = Arc::new(AtomicUsize::new(0));

        // First attempt: user cancels the dirty-document prompt.
        let cancel_guard = Arc::clone(&guard);
        let first_prepare = Arc::clone(&prepare_calls);
        let first_install = Arc::clone(&install_calls);
        let first_finalize = Arc::clone(&finalize_calls);
        let first_error = run_deferred_update_install(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            DeferredUpdateInstallHooks {
                emit_quit_request: |_: &str| Ok(()),
                spawn_timeout: |_| {
                    assert!(
                        ensure_new_window_allowed(&cancel_guard).is_err(),
                        "new windows must be blocked while deferred restart is armed"
                    );
                    cancel_guard.lock().cancel_quit();
                },
                prepare_health: || {
                    first_prepare.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                install_payload: || {
                    first_install.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                abort_health: |_, _| panic!("abort must not be called when prepare never ran"),
                emit_installed: || panic!("installed event must not emit on cancel"),
                finalize_restart: || {
                    first_finalize.fetch_add(1, Ordering::SeqCst);
                },
            },
        )
        .await
        .expect_err("cancelled restart must return CANCELLED error");

        assert_eq!(first_error.code, crate::error::codes::CANCELLED);
        assert_eq!(prepare_calls.load(Ordering::SeqCst), 0);
        assert_eq!(install_calls.load(Ordering::SeqCst), 0);
        assert_eq!(finalize_calls.load(Ordering::SeqCst), 0);
        assert!(!guard.lock().is_quit_armed());
        assert!(!guard.lock().is_exit_approved());
        assert!(ensure_new_window_allowed(&guard).is_ok());

        // Second attempt: all windows confirm -> prepare, install, emit, finalize run in order.
        let confirm_guard = Arc::clone(&guard);
        let check_guard = Arc::clone(&guard);
        let second_prepare = Arc::clone(&prepare_calls);
        let second_install = Arc::clone(&install_calls);
        let second_finalize = Arc::clone(&finalize_calls);
        let installed_emitted = Arc::new(AtomicBool::new(false));
        let installed_flag = Arc::clone(&installed_emitted);

        let result = run_deferred_update_install(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            DeferredUpdateInstallHooks {
                emit_quit_request: |_: &str| Ok(()),
                spawn_timeout: |_| {
                    assert_eq!(confirm_guard.lock().confirm_quit("main"), None);
                    assert_eq!(confirm_guard.lock().confirm_quit("doc-1"), None);
                },
                prepare_health: || {
                    assert!(
                        ensure_new_window_allowed(&check_guard).is_err(),
                        "new windows must remain blocked during post-confirm install"
                    );
                    second_prepare.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                install_payload: || {
                    second_install.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                },
                abort_health: |_, _| panic!("abort must not run on successful install"),
                emit_installed: || {
                    installed_flag.store(true, Ordering::SeqCst);
                },
                finalize_restart: || {
                    check_guard.lock().approve_exit();
                    second_finalize.fetch_add(1, Ordering::SeqCst);
                },
            },
        )
        .await
        .expect("second deferred update restart should succeed");

        assert!(result.success);
        assert_eq!(prepare_calls.load(Ordering::SeqCst), 1);
        assert_eq!(install_calls.load(Ordering::SeqCst), 1);
        assert!(installed_emitted.load(Ordering::SeqCst));
        assert_eq!(finalize_calls.load(Ordering::SeqCst), 1);
        assert!(guard.lock().is_exit_approved());
        assert!(ensure_new_window_allowed(&guard).is_err());
    }

    #[tokio::test]
    async fn deferred_update_install_failure_aborts_health_and_keeps_exit_unapproved() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let guard = Arc::new(Mutex::new(WindowGuard::default()));
        let confirm_guard = Arc::clone(&guard);
        let aborted_reason = Arc::new(Mutex::new(None::<String>));
        let abort_slot = Arc::clone(&aborted_reason);
        let installed_emitted = Arc::new(AtomicBool::new(false));
        let installed_flag = Arc::clone(&installed_emitted);
        let finalize_calls = Arc::new(AtomicUsize::new(0));
        let finalize_counter = Arc::clone(&finalize_calls);

        let error = run_deferred_update_install(
            &guard,
            vec!["main".to_owned()],
            DeferredUpdateInstallHooks {
                emit_quit_request: |_: &str| Ok(()),
                spawn_timeout: |_| {
                    assert_eq!(confirm_guard.lock().confirm_quit("main"), None);
                },
                prepare_health: || Ok("health-tx"),
                install_payload: || Err(AppError::internal("disk write failed")),
                abort_health: |tx, reason| {
                    assert_eq!(tx, "health-tx");
                    *abort_slot.lock() = Some(reason);
                },
                emit_installed: || {
                    installed_flag.store(true, Ordering::SeqCst);
                },
                finalize_restart: || {
                    finalize_counter.fetch_add(1, Ordering::SeqCst);
                },
            },
        )
        .await
        .expect_err("install failure must return error");

        assert_eq!(error.code, crate::error::codes::INTERNAL);
        assert!(
            aborted_reason
                .lock()
                .as_deref()
                .unwrap_or_default()
                .contains("disk write failed"),
            "health transaction must be aborted with install error"
        );
        assert!(!installed_emitted.load(Ordering::SeqCst));
        assert_eq!(finalize_calls.load(Ordering::SeqCst), 0);
        assert!(!guard.lock().is_exit_approved());
        assert!(!guard.lock().is_quit_armed());
        assert!(ensure_new_window_allowed(&guard).is_ok());
    }

    #[tokio::test]
    async fn dropping_deferred_update_future_disarms_window_guard() {
        use std::future::Future;

        let guard = Arc::new(Mutex::new(WindowGuard::default()));
        let mut future = Box::pin(run_deferred_update_install(
            &guard,
            vec!["main".to_owned()],
            DeferredUpdateInstallHooks {
                emit_quit_request: |_: &str| Ok(()),
                spawn_timeout: |_| {},
                prepare_health: || Ok(()),
                install_payload: || Ok(()),
                abort_health: |_, _| {},
                emit_installed: || {},
                finalize_restart: || {},
            },
        ));

        let waker = futures_util::task::noop_waker();
        let mut cx = std::task::Context::from_waker(&waker);
        assert!(
            future.as_mut().poll(&mut cx).is_pending(),
            "future must wait for window confirmation"
        );
        assert!(guard.lock().is_quit_armed());
        assert!(ensure_new_window_allowed(&guard).is_err());

        drop(future);
        assert!(
            !guard.lock().is_quit_armed(),
            "dropping deferred update future must disarm WindowGuard"
        );
        assert!(!guard.lock().is_exit_approved());
        assert!(ensure_new_window_allowed(&guard).is_ok());
    }
}
