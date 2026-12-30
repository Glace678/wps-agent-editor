use super::SuccessResult;
use crate::{
    error::{AppError, AppResult},
    files::{access::GrantSource, ensure_file_can_be_opened, models::GrantedPath},
    state::{AppState, RecoveryNotice},
    update_health::UpdateHealthTransaction,
    window_guard::{DeferredRestartOutcome, ExitMode},
};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
#[cfg(target_os = "macos")]
use tauri::menu::{Menu, MenuBuilder, MenuItem, MenuItemBuilder, MenuItemKind, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::Wry;
use tauri::{
    window::Color, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, Position, Runtime,
    Size, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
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
pub async fn app_open_url(url: String) -> AppResult<SuccessResult> {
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

    tokio::task::spawn_blocking(move || -> AppResult<()> {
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
        Ok(())
    })
    .await
    .map_err(|error| AppError::internal(format!("External URL open task failed: {error}")))??;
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
pub(crate) const RECOVERY_NOTICES_EVENT: &str = "app:recovery-notices";
pub(crate) const FILES_DROPPED_EVENT: &str = "app:files-dropped";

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

pub(crate) const DEFAULT_WINDOW_WIDTH: f64 = 1400.0;
pub(crate) const DEFAULT_WINDOW_HEIGHT: f64 = 900.0;
pub(crate) const PREFERRED_MIN_WINDOW_WIDTH: f64 = 1000.0;
pub(crate) const PREFERRED_MIN_WINDOW_HEIGHT: f64 = 600.0;
pub(crate) const SAFE_MIN_WINDOW_WIDTH: f64 = 640.0;
pub(crate) const SAFE_MIN_WINDOW_HEIGHT: f64 = 420.0;
pub(crate) const WINDOW_WORK_AREA_HORIZONTAL_MARGIN: f64 = 16.0;
pub(crate) const WINDOW_CHROME_HEIGHT_RESERVE: f64 = 48.0;
pub(crate) const WINDOW_CASCADE_OFFSET: f64 = 28.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PhysicalWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct LogicalWorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct WindowGeometry {
    pub width: f64,
    pub height: f64,
    pub min_width: f64,
    pub min_height: f64,
    pub position: Option<(f64, f64)>,
}

fn clamp_origin_to_work_area(
    work_area_logical: LogicalWorkArea,
    origin_logical: (f64, f64),
    width: f64,
    height: f64,
    chrome_height_reserve: f64,
) -> (f64, f64) {
    let min_x = work_area_logical.x;
    let max_x = (work_area_logical.x + work_area_logical.width - width).max(min_x);
    let min_y = work_area_logical.y;
    let total_height = height + chrome_height_reserve.max(0.0);
    let max_y = (work_area_logical.y + work_area_logical.height - total_height).max(min_y);
    (
        origin_logical.0.clamp(min_x, max_x),
        origin_logical.1.clamp(min_y, max_y),
    )
}

pub(crate) fn clamp_window_geometry(
    work_area_logical: LogicalWorkArea,
    origin_logical: Option<(f64, f64)>,
    chrome_height_reserve: f64,
) -> WindowGeometry {
    let chrome = chrome_height_reserve.max(0.0);
    let max_w =
        (work_area_logical.width - WINDOW_WORK_AREA_HORIZONTAL_MARGIN).max(SAFE_MIN_WINDOW_WIDTH);
    let max_h = (work_area_logical.height - chrome).max(SAFE_MIN_WINDOW_HEIGHT);
    let width = DEFAULT_WINDOW_WIDTH.min(max_w);
    let height = DEFAULT_WINDOW_HEIGHT.min(max_h);
    let min_width = PREFERRED_MIN_WINDOW_WIDTH.min(width);
    let min_height = PREFERRED_MIN_WINDOW_HEIGHT.min(height);
    let position = match origin_logical {
        Some((origin_x, origin_y)) if origin_x.is_finite() && origin_y.is_finite() => {
            Some(clamp_origin_to_work_area(
                work_area_logical,
                (
                    origin_x + WINDOW_CASCADE_OFFSET,
                    origin_y + WINDOW_CASCADE_OFFSET,
                ),
                width,
                height,
                chrome,
            ))
        }
        _ => None,
    };

    WindowGeometry {
        width,
        height,
        min_width,
        min_height,
        position,
    }
}

fn clamp_physical_origin_i64(
    work_area: PhysicalWorkArea,
    origin_physical: (i64, i64),
    logical_width: f64,
    logical_height: f64,
    chrome_height_reserve: f64,
    scale: f64,
) -> PhysicalPosition<i32> {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let safe_width = if logical_width.is_finite() {
        logical_width.max(0.0)
    } else {
        0.0
    };
    let safe_height = if logical_height.is_finite() {
        logical_height.max(0.0)
    } else {
        0.0
    };
    let safe_chrome = if chrome_height_reserve.is_finite() {
        chrome_height_reserve.max(0.0)
    } else {
        0.0
    };

    let width_px = (safe_width * safe_scale).round() as i64;
    let total_height_px = ((safe_height + safe_chrome) * safe_scale).round() as i64;

    let min_x = i64::from(work_area.x);
    let max_x = (min_x + i64::from(work_area.width) - width_px).max(min_x);
    let min_y = i64::from(work_area.y);
    let max_y = (min_y + i64::from(work_area.height) - total_height_px).max(min_y);

    let clamped_x = origin_physical
        .0
        .clamp(min_x, max_x)
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
    let clamped_y = origin_physical
        .1
        .clamp(min_y, max_y)
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
    PhysicalPosition::new(clamped_x, clamped_y)
}

pub(crate) fn clamp_physical_origin_to_work_area(
    work_area: PhysicalWorkArea,
    origin_physical: PhysicalPosition<i32>,
    logical_width: f64,
    logical_height: f64,
    chrome_height_reserve: f64,
    scale: f64,
) -> PhysicalPosition<i32> {
    clamp_physical_origin_i64(
        work_area,
        (i64::from(origin_physical.x), i64::from(origin_physical.y)),
        logical_width,
        logical_height,
        chrome_height_reserve,
        scale,
    )
}

pub(crate) fn cascade_physical_origin_to_work_area(
    work_area: PhysicalWorkArea,
    source_origin_physical: PhysicalPosition<i32>,
    logical_width: f64,
    logical_height: f64,
    chrome_height_reserve: f64,
    scale: f64,
) -> PhysicalPosition<i32> {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let cascade_offset_px = (WINDOW_CASCADE_OFFSET * safe_scale).round() as i64;
    clamp_physical_origin_i64(
        work_area,
        (
            i64::from(source_origin_physical.x) + cascade_offset_px,
            i64::from(source_origin_physical.y) + cascade_offset_px,
        ),
        logical_width,
        logical_height,
        chrome_height_reserve,
        safe_scale,
    )
}

fn should_reposition_physical(
    current: PhysicalPosition<i32>,
    clamped: PhysicalPosition<i32>,
) -> bool {
    (i64::from(clamped.x) - i64::from(current.x)).abs() > 1
        || (i64::from(clamped.y) - i64::from(current.y)).abs() > 1
}

fn physical_work_area_from_monitor(monitor: &Monitor) -> Option<(PhysicalWorkArea, f64)> {
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let work_area = monitor.work_area();
    if work_area.size.width == 0 || work_area.size.height == 0 {
        return None;
    }
    Some((
        PhysicalWorkArea {
            x: work_area.position.x,
            y: work_area.position.y,
            width: work_area.size.width,
            height: work_area.size.height,
        },
        scale,
    ))
}

fn logical_work_area_size_from_physical(
    work_area: PhysicalWorkArea,
    scale: f64,
) -> LogicalWorkArea {
    LogicalWorkArea {
        x: 0.0,
        y: 0.0,
        width: f64::from(work_area.width) / scale,
        height: f64::from(work_area.height) / scale,
    }
}

pub(crate) fn apply_main_window_geometry(window: &WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let Some((work_area_physical, scale)) = physical_work_area_from_monitor(&monitor) else {
        return;
    };
    let work_area_logical = logical_work_area_size_from_physical(work_area_physical, scale);
    let geometry = clamp_window_geometry(work_area_logical, None, WINDOW_CHROME_HEIGHT_RESERVE);

    if let Err(error) = window.set_min_size(Some(Size::Logical(LogicalSize::new(
        geometry.min_width,
        geometry.min_height,
    )))) {
        log::warn!("Failed to apply clamped min size to main window: {error}");
    }
    if let Err(error) = window.set_size(Size::Logical(LogicalSize::new(
        geometry.width,
        geometry.height,
    ))) {
        log::warn!("Failed to apply clamped size to main window: {error}");
    }
    match window.outer_position() {
        Ok(outer_position) => {
            let clamped_origin = clamp_physical_origin_to_work_area(
                work_area_physical,
                outer_position,
                geometry.width,
                geometry.height,
                WINDOW_CHROME_HEIGHT_RESERVE,
                scale,
            );
            if should_reposition_physical(outer_position, clamped_origin) {
                if let Err(error) = window.set_position(Position::Physical(clamped_origin)) {
                    log::warn!("Failed to clamp main window position into work area: {error}");
                }
            }
        }
        Err(error) => {
            log::warn!("Failed to read main window outer position for clamping: {error}");
        }
    }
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
    #[cfg_attr(not(test), allow(dead_code))]
    pub position: Option<(f64, f64)>,
    pub physical_position: Option<PhysicalPosition<i32>>,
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
            inner_width: DEFAULT_WINDOW_WIDTH,
            inner_height: DEFAULT_WINDOW_HEIGHT,
            min_inner_width: SAFE_MIN_WINDOW_WIDTH,
            min_inner_height: SAFE_MIN_WINDOW_HEIGHT,
            position: None,
            physical_position: None,
            resizable: true,
            fullscreen: false,
            zoom_hotkeys_enabled: false,
            background_color,
            theme,
        }
    }

    pub(crate) fn with_geometry(mut self, geometry: WindowGeometry) -> Self {
        self.inner_width = geometry.width;
        self.inner_height = geometry.height;
        self.min_inner_width = geometry.min_width;
        self.min_inner_height = geometry.min_height;
        self.position = geometry.position;
        self
    }

    pub(crate) fn with_physical_position(
        mut self,
        position: Option<PhysicalPosition<i32>>,
    ) -> Self {
        self.physical_position = position;
        self
    }
}

pub(crate) fn apply_window_defaults<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    config: &SecondaryWindowConfig,
) -> WebviewWindowBuilder<'a, R, M> {
    let builder = builder
        .title(config.title)
        .inner_size(config.inner_width, config.inner_height)
        .min_inner_size(config.min_inner_width, config.min_inner_height)
        .resizable(config.resizable)
        .fullscreen(config.fullscreen)
        .zoom_hotkeys_enabled(config.zoom_hotkeys_enabled)
        .background_color(config.background_color)
        .theme(config.theme);
    if config.physical_position.is_some() {
        builder.visible(false)
    } else {
        builder
    }
}

/// If a WebView does not acknowledge a quit request within this timeout its
/// renderer is unresponsive (dead/hung or still initializing), so only the
/// unacknowledged window is expired while acknowledged windows keep their save
/// prompts active (see [`crate::window_guard::WindowGuard::expire_unacknowledged_quit`]).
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

fn close_window_with_confirmation<F>(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    label: &str,
    close: F,
) -> AppResult<SuccessResult>
where
    F: FnOnce() -> Result<(), String>,
{
    guard.lock().mark_close_confirmed(label);
    // Do not revoke explicitly: revoke_window would consume the one-shot token
    // above. The Destroyed event performs the identical cleanup after close.
    if let Err(error) = close() {
        guard.lock().take_close_allowed(label);
        return Err(AppError::internal(error));
    }
    Ok(success())
}

#[tauri::command]
pub fn app_close_confirmed(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    close_window_with_confirmation(&state.window_guard, window.label(), || {
        window.close().map_err(|error| error.to_string())
    })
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

fn create_window_guarded<W, FBuild, FDestroy, FRevoke>(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    label: &str,
    build: FBuild,
    destroy: FDestroy,
    revoke: FRevoke,
) -> AppResult<W>
where
    FBuild: FnOnce() -> AppResult<W>,
    FDestroy: FnOnce(&W),
    FRevoke: FnOnce(&str),
{
    ensure_new_window_allowed(guard)?;
    let window = build()?;
    let finalize_result = guard.lock().finalize_window_creation(label);
    if let Err(reason) = finalize_result {
        destroy(&window);
        revoke(label);
        return Err(AppError::new(
            crate::error::codes::UNAVAILABLE,
            format!("Cannot open a new window: {reason}"),
        ));
    }
    Ok(window)
}

fn resolve_secondary_window_geometry(
    app: &tauri::AppHandle,
    source_window: Option<&WebviewWindow>,
) -> Option<(WindowGeometry, Option<PhysicalPosition<i32>>)> {
    let monitor = match source_window {
        Some(window) => window
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| app.primary_monitor().ok().flatten()),
        None => app.primary_monitor().ok().flatten(),
    }?;
    let (work_area_physical, scale) = physical_work_area_from_monitor(&monitor)?;
    let work_area_logical = logical_work_area_size_from_physical(work_area_physical, scale);
    let geometry = clamp_window_geometry(work_area_logical, None, WINDOW_CHROME_HEIGHT_RESERVE);
    let physical_position = match source_window {
        Some(window) => match window.outer_position() {
            Ok(origin_physical) => Some(cascade_physical_origin_to_work_area(
                work_area_physical,
                origin_physical,
                geometry.width,
                geometry.height,
                WINDOW_CHROME_HEIGHT_RESERVE,
                scale,
            )),
            Err(error) => {
                log::warn!(
                    "Failed to read source window outer position for secondary window cascade: {error}"
                );
                None
            }
        },
        None => None,
    };
    Some((geometry, physical_position))
}

pub(crate) fn create_document_window_with_label(
    app: &tauri::AppHandle,
    state: &AppState,
    label: &str,
    source_window: Option<&WebviewWindow>,
) -> AppResult<WebviewWindow> {
    let mut window_config = SecondaryWindowConfig::from_theme_preference(&state.theme.read());
    if let Some((geometry, physical_position)) =
        resolve_secondary_window_geometry(app, source_window)
    {
        window_config = window_config
            .with_geometry(geometry)
            .with_physical_position(physical_position);
    }

    let window = create_window_guarded(
        &state.window_guard,
        label,
        || {
            apply_window_defaults(
                WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into())),
                &window_config,
            )
            .build()
            .map_err(|error| AppError::internal(error.to_string()))
        },
        |window| {
            let _ = window.destroy();
        },
        |window_label| {
            state.revoke_window(window_label);
        },
    )?;

    if let Some(position) = window_config.physical_position {
        if let Err(error) = window.set_position(Position::Physical(position)) {
            log::warn!(
                "Failed to position secondary window at physical coordinates ({}, {}): {error}",
                position.x,
                position.y
            );
        }
        if let Err(error) = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            window_config.min_inner_width,
            window_config.min_inner_height,
        )))) {
            log::warn!("Failed to apply clamped min size to secondary window: {error}");
        }
        if let Err(error) = window.set_size(Size::Logical(LogicalSize::new(
            window_config.inner_width,
            window_config.inner_height,
        ))) {
            log::warn!("Failed to apply clamped size to secondary window: {error}");
        }
        if let Err(error) = window.show() {
            log::warn!("Failed to show secondary window after physical positioning: {error}");
            let _ = window.destroy();
            state.revoke_window(label);
            return Err(AppError::internal(error.to_string()));
        }
    }

    Ok(window)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn create_document_window(
    app: &tauri::AppHandle,
    state: &AppState,
) -> AppResult<WebviewWindow> {
    let label = format!("document-{}", Uuid::new_v4());
    create_document_window_with_label(app, state, &label, None)
}

#[tauri::command]
pub async fn app_window_new(
    app: tauri::AppHandle,
    path: Option<String>,
    grant_id: Option<String>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    ensure_new_window_allowed(&state.window_guard)?;
    let label = format!("document-{}", Uuid::new_v4());
    if let Some(path) = path {
        let app_for_grant = app.clone();
        let source_owner = window.label().to_owned();
        let target_owner = label.clone();
        let child_grant = tokio::task::spawn_blocking(move || {
            let state = app_for_grant.state::<AppState>();
            derive_window_startup_grant(
                &state.files.access,
                &source_owner,
                &target_owner,
                &path,
                grant_id.as_deref(),
            )
        })
        .await
        .map_err(|error| {
            AppError::internal(format!("Window startup grant task failed: {error}"))
        })??;
        state.enqueue_startup_file(&label, child_grant);
    }
    if let Err(error) = create_document_window_with_label(&app, &state, &label, Some(&window)) {
        state.revoke_window(&label);
        return Err(error);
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
/// cancels all active agent runs across windows, revokes file grants/PTYs/agents
/// for every open window, and invokes the final shell action (`exit(0)` or
/// `request_restart()`).
pub(crate) fn finalize_exit(app: &tauri::AppHandle, state: &AppState, mode: ExitMode) {
    state.window_guard.lock().approve_exit();
    state.agent_runtime.cancel_all_runs();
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

fn expire_unacknowledged_quit_for_timeout(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    generation: u64,
) -> Option<ExitMode> {
    let outcome = guard.lock().expire_unacknowledged_quit(generation);
    if !outcome.expired_labels.is_empty() {
        log::warn!(
            "Expired unacknowledged window(s) after {}s quit timeout (generation={generation}): {}",
            QUIT_UNRESPONSIVE_RENDERER_TIMEOUT.as_secs(),
            outcome.expired_labels.join(", ")
        );
    }
    outcome.completed_mode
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
        let completed_mode =
            expire_unacknowledged_quit_for_timeout(&state.window_guard, generation);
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
    if !state.window_guard.lock().cancel_quit() {
        return Ok(success());
    }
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

fn cancel_quit_for_reloading_window_with_emitter<I, S, F>(
    guard: &parking_lot::Mutex<crate::window_guard::WindowGuard>,
    reloading_label: &str,
    window_labels: I,
    mut emit_cancel: F,
) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
    F: FnMut(&str),
{
    let cancelled = guard.lock().cancel_quit_if_participant(reloading_label);
    if cancelled {
        for label in window_labels {
            let peer = label.as_ref();
            if peer != reloading_label {
                emit_cancel(peer);
            }
        }
    }
    cancelled
}

pub(crate) fn cancel_quit_for_reloading_window(
    app: &tauri::AppHandle,
    state: &AppState,
    reloading_label: &str,
) -> bool {
    let windows = app.webview_windows();
    cancel_quit_for_reloading_window_with_emitter(
        &state.window_guard,
        reloading_label,
        windows.keys().map(String::as_str),
        |peer| {
            if let Some(window) = windows.get(peer) {
                let _ = window.emit_to(window.label(), QUIT_CANCEL_EVENT, ());
            }
        },
    )
}

#[tauri::command]
pub fn app_reload_confirmed(
    force: Option<bool>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    state.cleanup_window_runtime(window.label());
    cancel_quit_for_reloading_window(window.app_handle(), &state, window.label());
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
        "open-file" | "open-folder" | "save" | "save-as" | "print" | "undo" | "redo" | "cut"
        | "copy" | "paste" | "select-all" | "reset-zoom" | "zoom-in" | "zoom-out" | "new-agent"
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

fn resolve_dialog_title(title: Option<&str>) -> &str {
    title
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Office Agentic")
}

#[tauri::command]
pub async fn app_dialog_confirm(
    window: WebviewWindow,
    message: String,
    title: Option<String>,
) -> AppResult<bool> {
    let dialog_title = resolve_dialog_title(title.as_deref()).to_owned();
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .app_handle()
        .dialog()
        .message(message)
        .title(dialog_title)
        .buttons(MessageDialogButtons::OkCancel)
        .parent(&window)
        .show(move |confirmed| {
            let _ = tx.send(confirmed);
        });
    Ok(rx.await.unwrap_or(false))
}

#[tauri::command]
pub async fn app_dialog_alert(
    window: WebviewWindow,
    message: String,
    title: Option<String>,
) -> AppResult<SuccessResult> {
    let dialog_title = resolve_dialog_title(title.as_deref()).to_owned();
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .app_handle()
        .dialog()
        .message(message)
        .title(dialog_title)
        .buttons(MessageDialogButtons::Ok)
        .parent(&window)
        .show(move |_| {
            let _ = tx.send(());
        });
    let _ = rx.await;
    Ok(success())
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

static UPDATE_INSTALL_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct UpdateInstallGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> UpdateInstallGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> AppResult<Self> {
        if flag
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(AppError::new(
                crate::error::codes::UNAVAILABLE,
                "An application update installation is already in progress",
            ));
        }
        Ok(Self { flag })
    }
}

impl Drop for UpdateInstallGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub async fn app_update_install(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<SuccessResult> {
    let _install_guard = UpdateInstallGuard::acquire(&UPDATE_INSTALL_IN_FLIGHT)?;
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
                    let completed_mode =
                        expire_unacknowledged_quit_for_timeout(&state.window_guard, generation);
                    if let Some(completed_mode) = completed_mode {
                        finalize_exit(&handle, &state, completed_mode);
                    }
                });
            },
            prepare_health: || UpdateHealthTransaction::prepare(&app, &version),
            install_payload: || update.install(&payload).map_err(AppError::from),
            abort_health: |health: UpdateHealthTransaction, reason| {
                health.abort_logged(reason);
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
pub async fn app_startup_healthy(app: tauri::AppHandle) -> AppResult<SuccessResult> {
    tokio::task::spawn_blocking(move || crate::update_health::mark_startup_healthy(&app))
        .await
        .map_err(|error| AppError::internal(format!("Startup health task failed: {error}")))??;
    Ok(success())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TargetWindowCandidate<'a> {
    label: &'a str,
    is_focused: bool,
    is_minimized: bool,
}

fn select_target_window_label<'a, S: AsRef<str>>(
    windows: &[TargetWindowCandidate<'a>],
    focus_mru: &[S],
) -> Option<&'a str> {
    windows
        .iter()
        .find(|candidate| candidate.is_focused)
        .map(|candidate| candidate.label)
        .or_else(|| {
            focus_mru.iter().find_map(|label| {
                let label = label.as_ref();
                windows
                    .iter()
                    .find(|candidate| candidate.label == label && !candidate.is_minimized)
                    .map(|candidate| candidate.label)
            })
        })
        .or_else(|| {
            focus_mru.iter().find_map(|label| {
                let label = label.as_ref();
                windows
                    .iter()
                    .find(|candidate| candidate.label == label)
                    .map(|candidate| candidate.label)
            })
        })
        .or_else(|| {
            windows
                .iter()
                .find(|candidate| candidate.label == "main")
                .map(|candidate| candidate.label)
        })
        .or_else(|| windows.iter().map(|candidate| candidate.label).min())
}

pub(crate) fn target_window(app: &tauri::AppHandle) -> Option<WebviewWindow> {
    let windows = app.webview_windows();
    if windows.is_empty() {
        return None;
    }
    let focus_mru = app
        .try_state::<AppState>()
        .map(|state| state.window_guard.lock().focus_mru_snapshot())
        .unwrap_or_default();
    let candidates: Vec<TargetWindowCandidate<'_>> = windows
        .iter()
        .map(|(label, window)| TargetWindowCandidate {
            label: label.as_str(),
            is_focused: window.is_focused().unwrap_or(false),
            is_minimized: window.is_minimized().unwrap_or(false),
        })
        .collect();
    let chosen = select_target_window_label(&candidates, &focus_mru)?;
    windows.get(chosen).cloned()
}

/// Notifies a single active window (preferring focused, then most-recently-focused
/// non-minimized, then most-recently-focused, then `main`, then any open window)
/// that new recovery notices are ready to drain, preventing background windows
/// from racing to empty the shared notice queue.
pub(crate) fn emit_recovery_notices(app: &tauri::AppHandle) {
    let Some(window) = target_window(app) else {
        return;
    };
    if let Err(error) = window.emit_to(window.label(), RECOVERY_NOTICES_EVENT, ()) {
        log::warn!(
            "Failed to emit {RECOVERY_NOTICES_EVENT} to window '{}': {error}",
            window.label()
        );
    }
}

pub(crate) fn focus_window(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub(crate) fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = target_window(app) {
        focus_window(&window);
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
const MACOS_APP_MENU_TITLE: &str = "Office Agentic";

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacosTopLevelSubmenu {
    App,
    File,
    Edit,
    View,
    Agent,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl MacosTopLevelSubmenu {
    const fn title(self) -> &'static str {
        match self {
            Self::App => MACOS_APP_MENU_TITLE,
            Self::File => "File",
            Self::Edit => "Edit",
            Self::View => "View",
            Self::Agent => "Agent",
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_TOP_LEVEL_SUBMENUS: &[MacosTopLevelSubmenu] = &[
    MacosTopLevelSubmenu::App,
    MacosTopLevelSubmenu::File,
    MacosTopLevelSubmenu::Edit,
    MacosTopLevelSubmenu::View,
    MacosTopLevelSubmenu::Agent,
];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacosAppMenuEntry {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Separator,
    Custom(NativeMenuItemSpec),
}

// Custom quit item (not the predefined `.quit()`): native handling must route
// through `handle_native_menu` -> `route_menu_action` -> `request_quit` so
// dirty documents are guarded on macOS too (wps_10 A1).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_APP_MENU_CUSTOM_ITEMS: &[NativeMenuItemSpec] = &[NativeMenuItemSpec {
    id: "quit-app",
    label: "Quit Office Agentic",
    accelerator: Some("CmdOrCtrl+Q"),
}];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_APP_MENU_ENTRIES: &[MacosAppMenuEntry] = &[
    MacosAppMenuEntry::About,
    MacosAppMenuEntry::Separator,
    MacosAppMenuEntry::Services,
    MacosAppMenuEntry::Separator,
    MacosAppMenuEntry::Hide,
    MacosAppMenuEntry::HideOthers,
    MacosAppMenuEntry::ShowAll,
    MacosAppMenuEntry::Separator,
    MacosAppMenuEntry::Custom(MACOS_APP_MENU_CUSTOM_ITEMS[0]),
];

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
        id: "save-as",
        label: "Save As…",
        accelerator: Some("CmdOrCtrl+Shift+S"),
    },
    NativeMenuItemSpec {
        id: "print",
        label: "Print…",
        accelerator: Some("CmdOrCtrl+P"),
    },
];

// Custom close-window item (not the predefined close_window): native handling
// must route through the close-requested event so dirty documents are guarded
// on macOS too (wps_10 A1). `close-window` uses CmdOrCtrl+Shift+W so Cmd+W
// reaches the renderer shortcut catalog (`file.close`) to close the active
// document tab instead of closing the whole window.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_FILE_MENU_LIFECYCLE_ITEMS: &[NativeMenuItemSpec] = &[NativeMenuItemSpec {
    id: "close-window",
    label: "Close Window",
    accelerator: Some("CmdOrCtrl+Shift+W"),
}];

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
        // Leave unbound natively so common custom shortcuts (e.g. Cmd+Alt+R
        // for view.zoomReset) are not hijacked before reaching the renderer.
        accelerator: None,
    },
    NativeMenuItemSpec {
        id: "reset-zoom",
        label: "Actual Size",
        accelerator: Some("CmdOrCtrl+0"),
    },
    NativeMenuItemSpec {
        id: "zoom-in",
        label: "Zoom In",
        accelerator: Some("CmdOrCtrl+="),
    },
    NativeMenuItemSpec {
        id: "zoom-out",
        label: "Zoom Out",
        accelerator: Some("CmdOrCtrl+-"),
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
    let mut menu_builder = MenuBuilder::new(app);
    for &submenu in MACOS_TOP_LEVEL_SUBMENUS {
        let built = match submenu {
            MacosTopLevelSubmenu::App => {
                let mut builder = SubmenuBuilder::new(app, submenu.title());
                for &entry in MACOS_APP_MENU_ENTRIES {
                    builder = match entry {
                        MacosAppMenuEntry::About => builder.about(None),
                        MacosAppMenuEntry::Services => builder.services(),
                        MacosAppMenuEntry::Hide => builder.hide(),
                        MacosAppMenuEntry::HideOthers => builder.hide_others(),
                        MacosAppMenuEntry::ShowAll => builder.show_all(),
                        MacosAppMenuEntry::Separator => builder.separator(),
                        MacosAppMenuEntry::Custom(spec) => {
                            let item = build_native_menu_item(app, spec)?;
                            builder.item(&item)
                        }
                    };
                }
                builder.build()?
            }
            MacosTopLevelSubmenu::File => {
                let mut builder = SubmenuBuilder::new(app, submenu.title());
                for &spec in MACOS_FILE_MENU_PRIMARY_ITEMS {
                    let item = build_native_menu_item(app, spec)?;
                    builder = builder.item(&item);
                }
                builder = builder.separator();
                for &spec in MACOS_FILE_MENU_LIFECYCLE_ITEMS {
                    let item = build_native_menu_item(app, spec)?;
                    builder = builder.item(&item);
                }
                builder.build()?
            }
            MacosTopLevelSubmenu::Edit => SubmenuBuilder::new(app, submenu.title())
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?,
            MacosTopLevelSubmenu::View => {
                let mut builder = SubmenuBuilder::new(app, submenu.title());
                for &spec in MACOS_VIEW_MENU_ITEMS {
                    if matches!(
                        spec.id,
                        "reset-zoom" | "open-terminal" | "toggle-fullscreen"
                    ) {
                        builder = builder.separator();
                    }
                    let item = build_native_menu_item(app, spec)?;
                    builder = builder.item(&item);
                }
                builder.build()?
            }
            MacosTopLevelSubmenu::Agent => {
                let mut builder = SubmenuBuilder::new(app, submenu.title());
                for &spec in MACOS_AGENT_MENU_ITEMS {
                    let item = build_native_menu_item(app, spec)?;
                    builder = builder.item(&item);
                }
                builder.build()?
            }
        };
        menu_builder = menu_builder.item(&built);
    }
    menu_builder.build()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const SYNCABLE_NATIVE_MENU_IDS: &[&str] = &[
    "open-file",
    "save",
    "save-as",
    "print",
    "reset-zoom",
    "zoom-in",
    "zoom-out",
];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct NativeMenuAcceleratorUpdate {
    id: &'static str,
    accelerator: Option<String>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_reserved_lifecycle_accelerator(accelerator: &str) -> bool {
    accelerator.eq_ignore_ascii_case("CmdOrCtrl+Q")
        || accelerator.eq_ignore_ascii_case("CmdOrCtrl+Shift+W")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn normalize_native_menu_key(raw_key: &str) -> Option<String> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let normalized = match lower.as_str() {
        " " | "space" | "spacebar" => "Space".to_owned(),
        "+" | "plus" => "Plus".to_owned(),
        "=" | "equal" | "equals" => "=".to_owned(),
        "-" | "minus" => "-".to_owned(),
        "tab" => "Tab".to_owned(),
        "enter" | "return" => "Enter".to_owned(),
        "esc" | "escape" => "Escape".to_owned(),
        "backspace" => "Backspace".to_owned(),
        "del" | "delete" => "Delete".to_owned(),
        "home" => "Home".to_owned(),
        "end" => "End".to_owned(),
        "pageup" => "PageUp".to_owned(),
        "pagedown" => "PageDown".to_owned(),
        "up" | "arrowup" => "Up".to_owned(),
        "down" | "arrowdown" => "Down".to_owned(),
        "left" | "arrowleft" => "Left".to_owned(),
        "right" | "arrowright" => "Right".to_owned(),
        "insert" => "Insert".to_owned(),
        _ if lower.starts_with('f')
            && lower[1..]
                .parse::<u8>()
                .ok()
                .is_some_and(|n| (1..=24).contains(&n)) =>
        {
            lower.to_ascii_uppercase()
        }
        _ if trimmed.chars().count() == 1 => trimmed.to_ascii_uppercase(),
        _ => return None,
    };
    Some(normalized)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn normalize_native_menu_accelerator(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }

    let (mods_str, key_str) = match trimmed.rfind('+') {
        Some(pos) => {
            let after = trimmed[pos + 1..].trim();
            if after.is_empty() {
                (trimmed[..pos].trim_end_matches('+'), "+")
            } else {
                (&trimmed[..pos], after)
            }
        }
        None => ("", trimmed),
    };

    let mut cmd_or_ctrl = false;
    let mut alt = false;
    let mut shift = false;

    if !mods_str.is_empty() {
        for token in mods_str.split('+') {
            let part = token.trim();
            if part.is_empty() {
                return None;
            }
            match part.to_ascii_lowercase().as_str() {
                "cmdorctrl" | "commandorcontrol" | "ctrl" | "control" | "cmd" | "command"
                | "meta" => {
                    cmd_or_ctrl = true;
                }
                "alt" | "option" => {
                    alt = true;
                }
                "shift" => {
                    shift = true;
                }
                _ => return None,
            }
        }
    }

    let key = normalize_native_menu_key(key_str)?;
    let mut parts: Vec<&str> = Vec::with_capacity(4);
    if cmd_or_ctrl {
        parts.push("CmdOrCtrl");
    }
    if alt {
        parts.push("Alt");
    }
    if shift {
        parts.push("Shift");
    }
    parts.push(&key);
    let candidate = parts.join("+");
    if is_reserved_lifecycle_accelerator(&candidate) {
        return None;
    }
    Some(candidate)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn resolve_native_menu_accelerator_updates(
    accelerators: &HashMap<String, Option<String>>,
) -> Vec<NativeMenuAcceleratorUpdate> {
    let mut updates = Vec::new();
    for &id in SYNCABLE_NATIVE_MENU_IDS {
        if let Some(raw) = accelerators.get(id) {
            updates.push(NativeMenuAcceleratorUpdate {
                id,
                accelerator: normalize_native_menu_accelerator(raw.as_deref()),
            });
        }
    }
    updates
}

#[cfg(target_os = "macos")]
fn collect_native_menu_items(
    items: Vec<MenuItemKind<Wry>>,
    out: &mut HashMap<String, MenuItem<Wry>>,
) {
    for kind in items {
        match kind {
            MenuItemKind::MenuItem(item) => {
                out.insert(item.id().as_ref().to_owned(), item);
            }
            MenuItemKind::Submenu(submenu) => {
                if let Ok(children) = submenu.items() {
                    collect_native_menu_items(children, out);
                }
            }
            _ => {}
        }
    }
}

#[tauri::command]
pub fn sync_native_menu_accelerators(
    accelerators: HashMap<String, Option<String>>,
    app: tauri::AppHandle,
) -> AppResult<SuccessResult> {
    #[cfg(target_os = "macos")]
    {
        let updates = resolve_native_menu_accelerator_updates(&accelerators);
        if let Some(menu) = app.menu() {
            if let Ok(top_items) = menu.items() {
                let mut by_id = HashMap::new();
                collect_native_menu_items(top_items, &mut by_id);
                for update in updates {
                    if let Some(item) = by_id.get(update.id) {
                        if let Err(error) = item.set_accelerator(update.accelerator.as_deref()) {
                            log::warn!(
                                "Failed to set macOS menu accelerator for '{}' to {:?}: {error}; clearing accelerator",
                                update.id,
                                update.accelerator
                            );
                            let _ = item.set_accelerator(None::<&str>);
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&accelerators, &app);
    }
    Ok(success())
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
    fn partial_emit_failure_preserves_unresponsive_fallback_for_surviving_windows() {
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
        .expect("partial emit failure should still arm quit for surviving windows");
        let QuitDispatchOutcome::Armed(generation) = outcome else {
            panic!("expected Armed outcome, got {outcome:?}");
        };
        assert_eq!(
            guard.lock().expire_unacknowledged_quit(generation),
            crate::window_guard::QuitTimeoutOutcome {
                expired_labels: vec!["main".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            },
            "timeout fallback must cleanly exit when surviving window never answers"
        );
    }

    #[test]
    fn close_confirmed_rolls_back_one_shot_token_when_window_close_fails() {
        let guard = Mutex::new(WindowGuard::default());
        let error =
            close_window_with_confirmation(
                &guard,
                "main",
                || Err("native close failed".to_owned()),
            )
            .expect_err("close failure must propagate an error");
        assert!(
            error.message.contains("native close failed"),
            "unexpected error message: {}",
            error.message
        );
        assert!(
            !guard.lock().take_close_allowed("main"),
            "failed window.close() must revoke its one-shot close_confirmed token"
        );

        let result = close_window_with_confirmation(&guard, "main", || Ok(()))
            .expect("successful close should succeed");
        assert!(result.success);
        assert!(
            guard.lock().take_close_allowed("main"),
            "successful window.close() keeps one-shot token for CloseRequested"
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

        // Receipt ack preserves the window across timeout while keeping quit armed,
        // so new window requests remain blocked until cancel or exit.
        assert!(guard.lock().ack_quit("main"));
        assert_eq!(
            expire_unacknowledged_quit_for_timeout(&guard, generation),
            None
        );
        assert!(ensure_new_window_allowed(&guard).is_err());

        assert!(guard.lock().cancel_quit());
        assert!(ensure_new_window_allowed(&guard).is_ok());

        guard.lock().approve_exit();
        assert!(ensure_new_window_allowed(&guard).is_err());
    }

    #[test]
    fn create_window_guarded_destroys_and_revokes_when_quit_arms_during_build() {
        let guard = Mutex::new(WindowGuard::default());
        let destroyed = AtomicBool::new(false);
        let revoked = AtomicBool::new(false);

        // Normal creation succeeds without invoking destroy or revoke.
        let created = create_window_guarded(
            &guard,
            "document-ok",
            || Ok("document-ok"),
            |_| destroyed.store(true, Ordering::SeqCst),
            |_| revoked.store(true, Ordering::SeqCst),
        )
        .expect("normal window creation succeeds");
        assert_eq!(created, "document-ok");
        assert!(!destroyed.load(Ordering::SeqCst));
        assert!(!revoked.load(Ordering::SeqCst));

        // Quit arms while `.build()` is in flight: post-build check rejects the
        // window, destroys it, and revokes it without holding `guard` across
        // cleanup (verified by re-locking `guard` inside both callbacks).
        let error = create_window_guarded(
            &guard,
            "document-race",
            || {
                assert!(
                    guard
                        .lock()
                        .arm_quit_with_mode(["main"], ExitMode::Exit)
                        .is_some(),
                    "quit arms while build runs without holding WindowGuard"
                );
                Ok("document-race")
            },
            |window_label| {
                assert_eq!(*window_label, "document-race");
                destroyed.store(true, Ordering::SeqCst);
                assert_eq!(
                    guard.lock().note_window_destroyed(window_label),
                    None,
                    "WindowEvent::Destroyed for untracked window must not disturb quit.pending"
                );
            },
            |window_label| {
                assert_eq!(window_label, "document-race");
                revoked.store(true, Ordering::SeqCst);
                // Mirrors `AppState::revoke_window`, which acquires `window_guard`.
                assert!(!guard.lock().take_close_allowed(window_label));
            },
        )
        .expect_err("window built during concurrent quit must be rejected");
        assert_eq!(error.code, crate::error::codes::UNAVAILABLE);
        assert!(
            error.message.contains("quitting"),
            "unexpected error message: {}",
            error.message
        );
        assert!(destroyed.load(Ordering::SeqCst));
        assert!(revoked.load(Ordering::SeqCst));
        assert!(guard.lock().is_quit_armed());
        assert_eq!(guard.lock().confirm_quit("main"), Some(ExitMode::Exit));
    }

    #[test]
    fn quit_timeout_expires_only_unacknowledged_windows_and_clears_lockout() {
        // Case 1: main confirms, document-1 never acknowledges -> timeout disarms and returns Exit.
        let guard = Mutex::new(WindowGuard::default());
        let outcome = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "document-1".to_owned()],
            ExitMode::Exit,
            |_| Ok(()),
        )
        .expect("dispatch arms quit");
        let QuitDispatchOutcome::Armed(generation) = outcome else {
            panic!("expected Armed outcome, got {outcome:?}");
        };
        assert!(guard.lock().ack_quit("main"));
        assert_eq!(guard.lock().confirm_quit("main"), None);
        assert!(ensure_new_window_allowed(&guard).is_err());

        assert_eq!(
            expire_unacknowledged_quit_for_timeout(&guard, generation),
            Some(ExitMode::Exit)
        );
        assert!(
            ensure_new_window_allowed(&guard).is_ok(),
            "disarming after unacknowledged timeout must lift UNAVAILABLE lockout"
        );
        assert!(
            matches!(
                dispatch_quit_requests(&guard, vec!["main".to_owned()], ExitMode::Exit, |_| Ok(())),
                Ok(QuitDispatchOutcome::Armed(_))
            ),
            "subsequent quit must not stay stuck in AlreadyArmed"
        );

        // Case 2: main acknowledges and keeps a save dialog open while document-1 is silent.
        let guard = Mutex::new(WindowGuard::default());
        let outcome = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "document-1".to_owned()],
            ExitMode::Restart,
            |_| Ok(()),
        )
        .expect("dispatch arms restart");
        let QuitDispatchOutcome::Armed(generation) = outcome else {
            panic!("expected Armed outcome, got {outcome:?}");
        };
        assert!(guard.lock().ack_quit("main"));
        assert_eq!(
            expire_unacknowledged_quit_for_timeout(&guard, generation),
            None,
            "acknowledged main window must not be force-exited on timeout"
        );
        assert!(
            ensure_new_window_allowed(&guard).is_err(),
            "quit stays armed while main dialog is open"
        );
        assert_eq!(
            guard.lock().confirm_quit("main"),
            Some(ExitMode::Restart),
            "main confirmation finalizes preserved Restart mode after document-1 expired"
        );
    }

    #[test]
    fn close_confirmed_rolls_back_token_when_window_close_fails() {
        let guard = Mutex::new(WindowGuard::default());

        let error = close_window_with_confirmation(&guard, "main", || {
            Err("native close rejected".to_owned())
        })
        .expect_err("failed native close must return an error");
        assert!(
            error.message.contains("native close rejected"),
            "unexpected error message: {}",
            error.message
        );
        assert!(
            !guard.lock().take_close_allowed("main"),
            "failed window.close() must clear the one-shot close_confirmed token"
        );

        close_window_with_confirmation(&guard, "main", || Ok(()))
            .expect("successful native close preserves one-shot token for CloseRequested");
        assert!(
            guard.lock().take_close_allowed("main"),
            "CloseRequested consumes the one-shot token once"
        );
        assert!(!guard.lock().take_close_allowed("main"));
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
    fn select_target_window_label_prefers_focused_then_mru_then_main_then_lexicographical() {
        let empty_mru: [&str; 0] = [];
        let candidate = |label, is_focused, is_minimized| TargetWindowCandidate {
            label,
            is_focused,
            is_minimized,
        };

        // Instantaneous focus always wins even when MRU has a different head.
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("main", false, false),
                    candidate("document-2", true, false),
                ],
                &["main", "document-2"],
            ),
            Some("document-2")
        );

        // When no window is focused, skip minimized "main" in MRU and pick active "window-2".
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("main", false, true),
                    candidate("window-2", false, false),
                ],
                &["main", "window-2"],
            ),
            Some("window-2")
        );

        // When all MRU windows are minimized, fall back to the newest surviving MRU entry.
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("main", false, true),
                    candidate("window-2", false, true),
                ],
                &["window-2", "main"],
            ),
            Some("window-2")
        );

        // After "main" is closed, "window-2" vs "window-10" routes by MRU instead of lexicographical order.
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("window-10", false, false),
                    candidate("window-2", false, false),
                ],
                &["window-2", "window-10"],
            ),
            Some("window-2")
        );

        // Destroyed windows are removed from WindowGuard MRU and never selected.
        let mut guard = WindowGuard::default();
        guard.note_window_focused("main");
        guard.note_window_focused("window-10");
        guard.note_window_focused("window-2");
        assert_eq!(guard.note_window_destroyed("window-2"), None);
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("main", false, false),
                    candidate("window-10", false, false),
                ],
                &guard.focus_mru_snapshot(),
            ),
            Some("window-10")
        );

        // Stale MRU labels that are no longer open are safely skipped.
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("document-2", false, false),
                    candidate("main", false, false),
                ],
                &["closed-window"],
            ),
            Some("main")
        );

        // Empty MRU preserves fallback to "main", then lexicographical minimum, then None.
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("document-2", false, false),
                    candidate("main", false, false),
                ],
                &empty_mru,
            ),
            Some("main")
        );
        assert_eq!(
            select_target_window_label(
                &[
                    candidate("document-2", false, false),
                    candidate("document-1", false, false),
                ],
                &empty_mru,
            ),
            Some("document-1")
        );
        assert_eq!(select_target_window_label(&[], &empty_mru), None);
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
        assert_eq!(unknown.position, None);
    }

    #[test]
    fn clamp_window_geometry_covers_five_display_dpi_matrix() {
        let chrome = WINDOW_CHROME_HEIGHT_RESERVE;
        let cases = [
            (
                "1920x1080@150%",
                LogicalWorkArea {
                    x: 0.0,
                    y: 0.0,
                    width: 1920.0 / 1.5,
                    height: 680.0,
                },
                1264.0,
                632.0,
                1000.0,
                600.0,
            ),
            (
                "1920x1080@175%",
                LogicalWorkArea {
                    x: 0.0,
                    y: 0.0,
                    width: 1920.0 / 1.75,
                    height: 577.0,
                },
                1920.0 / 1.75 - WINDOW_WORK_AREA_HORIZONTAL_MARGIN,
                529.0,
                1000.0,
                529.0,
            ),
            (
                "1366x768@125%",
                LogicalWorkArea {
                    x: 0.0,
                    y: 0.0,
                    width: 1366.0 / 1.25,
                    height: 574.0,
                },
                1366.0 / 1.25 - WINDOW_WORK_AREA_HORIZONTAL_MARGIN,
                526.0,
                1000.0,
                526.0,
            ),
            (
                "1440x900 MBA",
                LogicalWorkArea {
                    x: 0.0,
                    y: 25.0,
                    width: 1440.0,
                    height: 805.0,
                },
                1400.0,
                757.0,
                1000.0,
                600.0,
            ),
            (
                "4K 3840x2160@200%",
                LogicalWorkArea {
                    x: 0.0,
                    y: 0.0,
                    width: 1920.0,
                    height: 1040.0,
                },
                1400.0,
                900.0,
                1000.0,
                600.0,
            ),
        ];

        for (label, work_area, expected_w, expected_h, expected_min_w, expected_min_h) in cases {
            let geometry = clamp_window_geometry(work_area, None, chrome);
            assert!(
                (geometry.width - expected_w).abs() < 1e-6,
                "{label}: expected width {expected_w}, got {}",
                geometry.width
            );
            assert!(
                (geometry.height - expected_h).abs() < 1e-6,
                "{label}: expected height {expected_h}, got {}",
                geometry.height
            );
            assert!(
                (geometry.min_width - expected_min_w).abs() < 1e-6,
                "{label}: expected min_width {expected_min_w}, got {}",
                geometry.min_width
            );
            assert!(
                (geometry.min_height - expected_min_h).abs() < 1e-6,
                "{label}: expected min_height {expected_min_h}, got {}",
                geometry.min_height
            );
            assert_eq!(geometry.position, None, "{label}: no origin => no position");
            assert!(
                geometry.width <= work_area.width,
                "{label}: width {} must fit inside work_area.width {}",
                geometry.width,
                work_area.width
            );
            assert!(
                geometry.min_width <= geometry.width,
                "{label}: min_width must not exceed width"
            );
            assert!(
                geometry.min_height <= geometry.height,
                "{label}: min_height must not exceed height"
            );
            assert!(
                geometry.min_height + chrome <= work_area.height + 1e-6,
                "{label}: min_height ({}) + chrome ({chrome}) must fit work_area.height ({})",
                geometry.min_height,
                work_area.height
            );
            assert!(
                geometry.height + chrome <= work_area.height + 1e-6,
                "{label}: height ({}) + chrome ({chrome}) must fit work_area.height ({})",
                geometry.height,
                work_area.height
            );
        }
    }

    #[test]
    fn clamp_window_geometry_cascades_and_clamps_within_target_monitor() {
        let chrome = WINDOW_CHROME_HEIGHT_RESERVE;

        // Secondary monitor to the right: normal cascade fits inside work area.
        let right_monitor = LogicalWorkArea {
            x: 1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        };
        let cascaded = clamp_window_geometry(right_monitor, Some((2000.0, 20.0)), chrome);
        assert_eq!(
            cascaded.position,
            Some((2000.0 + WINDOW_CASCADE_OFFSET, 20.0 + WINDOW_CASCADE_OFFSET))
        );

        // Near bottom-right edge of right monitor: clamped inside right monitor work area.
        let clamped_edge = clamp_window_geometry(right_monitor, Some((2500.0, 300.0)), chrome);
        let (x, y) = clamped_edge.position.expect("clamped position");
        assert!(x >= right_monitor.x);
        assert!(x + clamped_edge.width <= right_monitor.x + right_monitor.width + 1e-6);
        assert!(y >= right_monitor.y);
        assert!(y + clamped_edge.height + chrome <= right_monitor.y + right_monitor.height + 1e-6);

        // Secondary monitor to the left (negative logical X coordinates).
        let left_monitor = LogicalWorkArea {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        };
        let left_cascaded = clamp_window_geometry(left_monitor, Some((-1800.0, 40.0)), chrome);
        assert_eq!(
            left_cascaded.position,
            Some((
                -1800.0 + WINDOW_CASCADE_OFFSET,
                40.0 + WINDOW_CASCADE_OFFSET
            ))
        );

        // macOS 13" MBA with top menu bar offset (y = 25): stays below menu bar & above Dock.
        let mba = LogicalWorkArea {
            x: 0.0,
            y: 25.0,
            width: 1440.0,
            height: 805.0,
        };
        let mba_cascaded = clamp_window_geometry(mba, Some((10.0, 25.0)), chrome);
        assert_eq!(mba_cascaded.position, Some((38.0, 25.0)));

        // Non-finite origin falls back to None.
        let invalid_origin = clamp_window_geometry(right_monitor, Some((f64::NAN, 10.0)), chrome);
        assert_eq!(invalid_origin.position, None);
    }

    #[test]
    fn clamp_window_geometry_enforces_safe_floor_and_secondary_config_override() {
        let tiny = LogicalWorkArea {
            x: 0.0,
            y: 0.0,
            width: 500.0,
            height: 360.0,
        };
        let geometry = clamp_window_geometry(tiny, Some((0.0, 0.0)), WINDOW_CHROME_HEIGHT_RESERVE);
        assert_eq!(geometry.width, SAFE_MIN_WINDOW_WIDTH);
        assert_eq!(geometry.height, SAFE_MIN_WINDOW_HEIGHT);
        assert_eq!(geometry.min_width, SAFE_MIN_WINDOW_WIDTH);
        assert_eq!(geometry.min_height, SAFE_MIN_WINDOW_HEIGHT);
        assert_eq!(geometry.position, Some((0.0, 0.0)));

        let config = SecondaryWindowConfig::from_theme_preference("dark").with_geometry(geometry);
        assert_eq!(config.inner_width, SAFE_MIN_WINDOW_WIDTH);
        assert_eq!(config.inner_height, SAFE_MIN_WINDOW_HEIGHT);
        assert_eq!(config.min_inner_width, SAFE_MIN_WINDOW_WIDTH);
        assert_eq!(config.min_inner_height, SAFE_MIN_WINDOW_HEIGHT);
        assert_eq!(config.position, Some((0.0, 0.0)));
        assert_eq!(config.theme, Some(Theme::Dark));
        assert_eq!(config.background_color, DARK_WINDOW_BACKGROUND);
    }

    #[test]
    fn clamp_physical_origin_covers_mixed_dpi_dual_monitor_scenarios() {
        let chrome = WINDOW_CHROME_HEIGHT_RESERVE;
        let scenarios = [
            (
                "primary 4K@200% + right secondary 1080p@100%",
                PhysicalWorkArea {
                    x: 3840,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
                1.0_f64,
                PhysicalPosition::new(3940, 40),
                PhysicalPosition::new(3968, 68),
            ),
            (
                "primary 1080p@100% + right secondary 4K@200%",
                PhysicalWorkArea {
                    x: 1920,
                    y: 0,
                    width: 3840,
                    height: 2080,
                },
                2.0_f64,
                PhysicalPosition::new(2020, 40),
                PhysicalPosition::new(2076, 96),
            ),
            (
                "primary 4K@200% + left negative secondary 1080p@100%",
                PhysicalWorkArea {
                    x: -1920,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
                1.0_f64,
                PhysicalPosition::new(-1820, 40),
                PhysicalPosition::new(-1792, 68),
            ),
            (
                "primary 1440p@150% + right secondary 1080p@100%",
                PhysicalWorkArea {
                    x: 2560,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
                1.0_f64,
                PhysicalPosition::new(2660, 40),
                PhysicalPosition::new(2688, 68),
            ),
        ];

        for (label, work_area, scale, source_origin, expected) in scenarios {
            let logical_work_area = logical_work_area_size_from_physical(work_area, scale);
            let geometry = clamp_window_geometry(logical_work_area, None, chrome);
            let actual = cascade_physical_origin_to_work_area(
                work_area,
                source_origin,
                geometry.width,
                geometry.height,
                chrome,
                scale,
            );
            assert_eq!(actual, expected, "{label}: unexpected physical origin");

            let width_px = (geometry.width * scale).round() as i64;
            let total_height_px = ((geometry.height + chrome) * scale).round() as i64;
            let min_x = i64::from(work_area.x);
            let max_x = (min_x + i64::from(work_area.width) - width_px).max(min_x);
            let min_y = i64::from(work_area.y);
            let max_y = (min_y + i64::from(work_area.height) - total_height_px).max(min_y);

            assert!(
                i64::from(actual.x) >= min_x && i64::from(actual.x) <= max_x,
                "{label}: x={} outside [{min_x}, {max_x}]",
                actual.x
            );
            assert!(
                i64::from(actual.y) >= min_y && i64::from(actual.y) <= max_y,
                "{label}: y={} outside [{min_y}, {max_y}]",
                actual.y
            );
        }
    }

    #[test]
    fn clamp_physical_origin_handles_edge_clamping_menu_bar_and_main_window_threshold() {
        let chrome = WINDOW_CHROME_HEIGHT_RESERVE;

        // Secondary 1080p@100% bottom-right edge clamping.
        let right_secondary = PhysicalWorkArea {
            x: 3840,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let geometry = clamp_window_geometry(
            logical_work_area_size_from_physical(right_secondary, 1.0),
            None,
            chrome,
        );
        let edge_clamped = cascade_physical_origin_to_work_area(
            right_secondary,
            PhysicalPosition::new(5000, 500),
            geometry.width,
            geometry.height,
            chrome,
            1.0,
        );
        assert_eq!(edge_clamped, PhysicalPosition::new(4360, 92));

        // macOS Retina 200% with top menu bar offset (y = 50px == 25 logical pt).
        let macos_retina = PhysicalWorkArea {
            x: 0,
            y: 50,
            width: 2880,
            height: 1610,
        };
        let macos_geometry = clamp_window_geometry(
            logical_work_area_size_from_physical(macos_retina, 2.0),
            None,
            chrome,
        );
        let macos_clamped = clamp_physical_origin_to_work_area(
            macos_retina,
            PhysicalPosition::new(20, 0),
            macos_geometry.width,
            macos_geometry.height,
            chrome,
            2.0,
        );
        assert_eq!(macos_clamped, PhysicalPosition::new(20, 50));

        // Main window reposition threshold: <= 1px does not trigger; > 1px triggers.
        assert!(!should_reposition_physical(
            PhysicalPosition::new(3840, 0),
            PhysicalPosition::new(3841, 1),
        ));
        assert!(should_reposition_physical(
            PhysicalPosition::new(3838, 0),
            PhysicalPosition::new(3840, 0),
        ));
        assert!(should_reposition_physical(
            PhysicalPosition::new(0, 48),
            PhysicalPosition::new(0, 50),
        ));

        // SecondaryWindowConfig carries physical_position independently of logical defaults.
        let config = SecondaryWindowConfig::from_theme_preference("light")
            .with_geometry(geometry)
            .with_physical_position(Some(edge_clamped));
        assert_eq!(config.physical_position, Some(edge_clamped));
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
            route_menu_action("save-as"),
            Some(MenuActionDispatch::EmitMenuEvent("save-as"))
        );
        assert_eq!(
            route_menu_action("open-terminal"),
            Some(MenuActionDispatch::EmitMenuEvent("open-terminal"))
        );
        assert_eq!(route_menu_action("unknown-menu-action"), None);
    }

    #[test]
    fn macos_application_menu_rebinds_close_window_and_routes_view_actions_natively() {
        let all_specs = MACOS_APP_MENU_CUSTOM_ITEMS
            .iter()
            .chain(MACOS_FILE_MENU_PRIMARY_ITEMS.iter())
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
            assert_ne!(
                spec.accelerator,
                Some("CmdOrCtrl+Alt+Shift+R"),
                "macOS menu item '{}' must not bind CmdOrCtrl+Alt+Shift+R (reserved for PDF Rotate Left)",
                spec.id
            );
            assert!(
                route_menu_action(spec.id).is_some(),
                "macOS menu item '{}' must be handled by route_menu_action",
                spec.id
            );
        }

        let save_as = MACOS_FILE_MENU_PRIMARY_ITEMS
            .iter()
            .find(|spec| spec.id == "save-as")
            .expect("save-as menu item must exist");
        assert_eq!(save_as.accelerator, Some("CmdOrCtrl+Shift+S"));
        assert_eq!(
            route_menu_action("save-as"),
            Some(MenuActionDispatch::EmitMenuEvent("save-as"))
        );

        let close_window = MACOS_FILE_MENU_LIFECYCLE_ITEMS
            .iter()
            .find(|spec| spec.id == "close-window")
            .expect("close-window menu item must exist");
        assert_eq!(close_window.accelerator, Some("CmdOrCtrl+Shift+W"));

        let view_ids: Vec<&str> = MACOS_VIEW_MENU_ITEMS.iter().map(|spec| spec.id).collect();
        assert!(view_ids.contains(&"reload"));
        assert!(view_ids.contains(&"force-reload"));
        assert!(view_ids.contains(&"reset-zoom"));
        assert!(view_ids.contains(&"zoom-in"));
        assert!(view_ids.contains(&"zoom-out"));
        assert!(view_ids.contains(&"toggle-fullscreen"));
        let force_reload = MACOS_VIEW_MENU_ITEMS
            .iter()
            .find(|spec| spec.id == "force-reload")
            .expect("force-reload menu item must exist");
        assert_eq!(
            force_reload.accelerator, None,
            "force-reload must not hardcode CmdOrCtrl+Alt+R so custom shortcuts can bind it"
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
            route_menu_action("toggle-fullscreen"),
            Some(MenuActionDispatch::ToggleFullscreen)
        );
        assert_eq!(
            route_menu_action("reset-zoom"),
            Some(MenuActionDispatch::EmitMenuEvent("reset-zoom"))
        );
        assert_eq!(
            route_menu_action("zoom-in"),
            Some(MenuActionDispatch::EmitMenuEvent("zoom-in"))
        );
        assert_eq!(
            route_menu_action("zoom-out"),
            Some(MenuActionDispatch::EmitMenuEvent("zoom-out"))
        );
    }

    #[test]
    fn macos_application_menu_places_app_submenu_first_and_exposes_view_zoom_items() {
        let top_level_titles: Vec<&str> = MACOS_TOP_LEVEL_SUBMENUS
            .iter()
            .map(|submenu| submenu.title())
            .collect();
        assert_eq!(
            top_level_titles,
            vec!["Office Agentic", "File", "Edit", "View", "Agent"]
        );
        assert_eq!(MACOS_TOP_LEVEL_SUBMENUS[0], MacosTopLevelSubmenu::App);
        assert_eq!(MACOS_TOP_LEVEL_SUBMENUS[1], MacosTopLevelSubmenu::File);

        let quit_spec = MACOS_APP_MENU_CUSTOM_ITEMS
            .iter()
            .find(|spec| spec.id == "quit-app")
            .expect("macOS application submenu must contain custom quit-app item");
        assert_eq!(quit_spec.accelerator, Some("CmdOrCtrl+Q"));
        assert_eq!(
            route_menu_action(quit_spec.id),
            Some(MenuActionDispatch::Quit)
        );
        assert_eq!(
            MACOS_APP_MENU_ENTRIES,
            &[
                MacosAppMenuEntry::About,
                MacosAppMenuEntry::Separator,
                MacosAppMenuEntry::Services,
                MacosAppMenuEntry::Separator,
                MacosAppMenuEntry::Hide,
                MacosAppMenuEntry::HideOthers,
                MacosAppMenuEntry::ShowAll,
                MacosAppMenuEntry::Separator,
                MacosAppMenuEntry::Custom(*quit_spec),
            ]
        );

        assert!(
            !MACOS_FILE_MENU_PRIMARY_ITEMS
                .iter()
                .chain(MACOS_FILE_MENU_LIFECYCLE_ITEMS.iter())
                .any(|spec| spec.id == "quit-app"),
            "File submenu must not contain quit-app once moved to the App submenu"
        );

        let zoom_specs: Vec<(&str, Option<&str>)> = MACOS_VIEW_MENU_ITEMS
            .iter()
            .filter(|spec| matches!(spec.id, "reset-zoom" | "zoom-in" | "zoom-out"))
            .map(|spec| (spec.id, spec.accelerator))
            .collect();
        assert_eq!(
            zoom_specs,
            vec![
                ("reset-zoom", Some("CmdOrCtrl+0")),
                ("zoom-in", Some("CmdOrCtrl+=")),
                ("zoom-out", Some("CmdOrCtrl+-")),
            ]
        );
    }

    #[test]
    fn sync_native_menu_accelerator_mapping_normalizes_clears_and_protects_lifecycle_items() {
        assert_eq!(
            normalize_native_menu_accelerator(Some("Ctrl+Alt+r")),
            Some("CmdOrCtrl+Alt+R".to_owned())
        );
        assert_eq!(
            normalize_native_menu_accelerator(Some("CmdOrCtrl+=")),
            Some("CmdOrCtrl+=".to_owned())
        );
        assert_eq!(
            normalize_native_menu_accelerator(Some("Ctrl++")),
            Some("CmdOrCtrl+Plus".to_owned())
        );
        assert_eq!(
            normalize_native_menu_accelerator(Some("Ctrl+Shift+Space")),
            Some("CmdOrCtrl+Shift+Space".to_owned())
        );
        assert_eq!(normalize_native_menu_accelerator(Some("   ")), None);
        assert_eq!(normalize_native_menu_accelerator(None), None);
        // Lifecycle accelerators (Cmd+Q / Cmd+Shift+W) must never be claimed by syncable items.
        assert_eq!(normalize_native_menu_accelerator(Some("Ctrl+Q")), None);
        assert_eq!(
            normalize_native_menu_accelerator(Some("CmdOrCtrl+Shift+W")),
            None
        );

        let mut payload = HashMap::new();
        payload.insert("save".to_owned(), Some("Ctrl+Alt+S".to_owned()));
        payload.insert("reset-zoom".to_owned(), Some("Ctrl+Alt+R".to_owned()));
        payload.insert("zoom-in".to_owned(), None);
        payload.insert("zoom-out".to_owned(), Some("".to_owned()));
        // Non-syncable / lifecycle IDs must be ignored completely.
        payload.insert("quit-app".to_owned(), None);
        payload.insert("close-window".to_owned(), None);
        payload.insert("force-reload".to_owned(), Some("Ctrl+Alt+R".to_owned()));
        payload.insert("unknown-id".to_owned(), Some("Ctrl+K".to_owned()));

        let updates = resolve_native_menu_accelerator_updates(&payload);
        assert_eq!(
            updates,
            vec![
                NativeMenuAcceleratorUpdate {
                    id: "save",
                    accelerator: Some("CmdOrCtrl+Alt+S".to_owned()),
                },
                NativeMenuAcceleratorUpdate {
                    id: "reset-zoom",
                    accelerator: Some("CmdOrCtrl+Alt+R".to_owned()),
                },
                NativeMenuAcceleratorUpdate {
                    id: "zoom-in",
                    accelerator: None,
                },
                NativeMenuAcceleratorUpdate {
                    id: "zoom-out",
                    accelerator: None,
                },
            ]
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

    #[test]
    fn resolve_dialog_title_falls_back_for_missing_or_blank_titles() {
        assert_eq!(resolve_dialog_title(None), "Office Agentic");
        assert_eq!(resolve_dialog_title(Some("")), "Office Agentic");
        assert_eq!(resolve_dialog_title(Some("   \t\n  ")), "Office Agentic");
        assert_eq!(
            resolve_dialog_title(Some("  Save Conflict  ")),
            "Save Conflict"
        );
    }

    #[test]
    fn update_install_guard_enforces_single_flight_and_releases_on_drop_and_panic() {
        let in_flight = AtomicBool::new(false);

        let guard = UpdateInstallGuard::acquire(&in_flight)
            .expect("first update install acquisition should succeed");
        let conflict = UpdateInstallGuard::acquire(&in_flight)
            .err()
            .expect("concurrent update install acquisition must be rejected");
        assert_eq!(conflict.code, crate::error::codes::UNAVAILABLE);
        assert!(
            conflict.message.contains("already in progress"),
            "unexpected conflict message: {}",
            conflict.message
        );

        drop(guard);
        let reacquired = UpdateInstallGuard::acquire(&in_flight)
            .expect("acquisition should succeed after guard is dropped");
        drop(reacquired);

        let panic_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = UpdateInstallGuard::acquire(&in_flight)
                .expect("acquisition before panic should succeed");
            panic!("simulated update install panic");
        }));
        assert!(panic_result.is_err());

        let after_panic = UpdateInstallGuard::acquire(&in_flight)
            .expect("acquisition must succeed after panic unwind drops the guard");
        drop(after_panic);
    }

    #[test]
    fn dispatch_quit_requests_upgrades_armed_exit_to_restart() {
        let guard = Mutex::new(WindowGuard::default());
        let first = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            ExitMode::Exit,
            |_| Ok(()),
        )
        .expect("initial Exit quit should arm");
        assert!(matches!(first, QuitDispatchOutcome::Armed(_)));

        let mut re_emitted = false;
        let second = dispatch_quit_requests(
            &guard,
            vec!["main".to_owned(), "doc-1".to_owned()],
            ExitMode::Restart,
            |_| {
                re_emitted = true;
                Ok(())
            },
        )
        .expect("Restart while Exit is armed should return AlreadyArmed");
        assert_eq!(second, QuitDispatchOutcome::AlreadyArmed);
        assert!(
            !re_emitted,
            "upgrading an armed quit must not re-emit quit requests"
        );

        assert_eq!(guard.lock().confirm_quit("main"), None);
        assert_eq!(
            guard.lock().confirm_quit("doc-1"),
            Some(ExitMode::Restart),
            "upgraded quit flow must finalize in Restart mode"
        );
    }

    #[test]
    fn cancel_quit_for_reloading_window_broadcasts_cancel_only_to_peers() {
        let guard = Mutex::new(WindowGuard::default());
        assert!(guard.lock().arm_quit(["main", "doc-1", "doc-2"]).is_some());
        assert!(guard.lock().ack_quit("main"));

        let mut notified = Vec::new();
        let cancelled = cancel_quit_for_reloading_window_with_emitter(
            &guard,
            "main",
            ["main", "doc-1", "doc-2"],
            |peer| {
                assert!(
                    guard.try_lock().is_some(),
                    "window_guard lock must be released before emitting quit-cancel"
                );
                notified.push(peer.to_owned());
            },
        );
        assert!(cancelled);
        assert!(!guard.lock().is_quit_armed());
        assert_eq!(notified, vec!["doc-1".to_owned(), "doc-2".to_owned()]);

        // Calling again after disarm must be a no-op with zero broadcasts.
        notified.clear();
        assert!(!cancel_quit_for_reloading_window_with_emitter(
            &guard,
            "main",
            ["main", "doc-1", "doc-2"],
            |peer| notified.push(peer.to_owned()),
        ));
        assert!(notified.is_empty());
    }
}
