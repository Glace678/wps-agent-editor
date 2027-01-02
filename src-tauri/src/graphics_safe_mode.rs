use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const SAFE_GRAPHICS_FLAG: &str = "--safe-graphics";
pub(crate) const SAFE_GRAPHICS_ENV: &str = "WAE_SAFE_GRAPHICS";

pub(crate) const LINUX_DISABLE_COMPOSITING_ENV: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
pub(crate) const LINUX_DISABLE_DMABUF_ENV: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
pub(crate) const WINDOWS_WEBVIEW2_ARGS_ENV: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
pub(crate) const WINDOWS_DISABLE_GPU_ARG: &str = "--disable-gpu";

const APP_IDENTIFIER: &str = "com.officeagentic.editor";
const FAILURE_MARKER_SCHEMA_VERSION: u32 = 1;
const FAILURE_MARKER_FILE_NAME: &str = "gpu-startup-failure.json";
const STARTUP_SENTINEL_SCHEMA_VERSION: u32 = 1;
const STARTUP_SENTINEL_FILE_NAME: &str = "gpu-startup-sentinel.json";
/// Number of consecutive launches that exited before the renderer painted its
/// first frame required to auto-promote into verified software-rendering mode.
const CONSECUTIVE_UNREADY_THRESHOLD: u32 = 2;
/// Window within which consecutive unready startups accumulate before resetting.
const STARTUP_SENTINEL_WINDOW_MS: u64 = 30 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TargetPlatform {
    Linux,
    Windows,
    Other,
}

impl TargetPlatform {
    pub(crate) fn current() -> Self {
        if cfg!(target_os = "linux") {
            Self::Linux
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Other
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SafeModeReason {
    CliFlag,
    EnvVar,
    VerifiedStartupFailure(String),
}

impl SafeModeReason {
    pub(crate) fn describe(&self) -> String {
        match self {
            Self::CliFlag => format!("CLI flag {SAFE_GRAPHICS_FLAG}"),
            Self::EnvVar => format!("environment variable {SAFE_GRAPHICS_ENV}"),
            Self::VerifiedStartupFailure(reason) => {
                if reason.trim().is_empty() {
                    "verified GPU startup failure marker".to_owned()
                } else {
                    format!("verified GPU startup failure marker ({reason})")
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EnvMutation {
    pub key: &'static str,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SafeModeActivation {
    pub reason: SafeModeReason,
    pub applied_env: Vec<EnvMutation>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuFailureMarker {
    pub schema_version: u32,
    pub verified: bool,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub recorded_at_unix_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupSentinel {
    pub schema_version: u32,
    pub consecutive_unready_launches: u32,
    #[serde(default)]
    pub last_launch_unix_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvToggle {
    Enable,
    Disable,
    UnsetOrUnknown,
}

fn parse_env_toggle(value: Option<&str>) -> EnvToggle {
    let Some(raw) = value else {
        return EnvToggle::UnsetOrUnknown;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => EnvToggle::Enable,
        "0" | "false" | "no" | "off" => EnvToggle::Disable,
        _ => EnvToggle::UnsetOrUnknown,
    }
}

fn has_safe_graphics_flag<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref().to_str() == Some(SAFE_GRAPHICS_FLAG))
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

fn default_graphics_state_dir() -> Option<PathBuf> {
    dirs::data_dir().map(|dir| dir.join(APP_IDENTIFIER).join("v2"))
}

pub(crate) fn default_failure_marker_path() -> Option<PathBuf> {
    default_graphics_state_dir().map(|dir| dir.join(FAILURE_MARKER_FILE_NAME))
}

pub(crate) fn default_startup_sentinel_path() -> Option<PathBuf> {
    default_graphics_state_dir().map(|dir| dir.join(STARTUP_SENTINEL_FILE_NAME))
}

pub(crate) fn read_verified_failure_marker(path: &Path) -> Option<GpuFailureMarker> {
    let bytes = std::fs::read(path).ok()?;
    let marker: GpuFailureMarker = serde_json::from_slice(&bytes).ok()?;
    if marker.schema_version == FAILURE_MARKER_SCHEMA_VERSION && marker.verified {
        Some(marker)
    } else {
        None
    }
}

pub(crate) fn read_startup_sentinel(path: &Path) -> Option<StartupSentinel> {
    let bytes = std::fs::read(path).ok()?;
    let sentinel: StartupSentinel = serde_json::from_slice(&bytes).ok()?;
    if sentinel.schema_version == STARTUP_SENTINEL_SCHEMA_VERSION
        && sentinel.consecutive_unready_launches > 0
    {
        Some(sentinel)
    } else {
        None
    }
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("failed to serialize {}: {error}", path.display()))?;
    crate::files::atomic::write_atomic(path, &bytes)
        .map_err(|error| format!("failed to write {}: {}", path.display(), error.message))
}

fn remove_file_if_exists(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("failed to remove {}: {error}", path.display())),
    }
}

fn effective_previous_unready_count(sentinel: Option<&StartupSentinel>, now_ms: u64) -> u32 {
    let Some(existing) = sentinel else {
        return 0;
    };
    if existing.last_launch_unix_ms > 0
        && now_ms.saturating_sub(existing.last_launch_unix_ms) > STARTUP_SENTINEL_WINDOW_MS
    {
        return 0;
    }
    existing.consecutive_unready_launches
}

pub(crate) fn evaluate_safe_mode<I, S, F>(
    args: I,
    mut env_get: F,
    marker_path: Option<&Path>,
) -> Option<SafeModeReason>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
    F: FnMut(&str) -> Option<String>,
{
    // Explicit CLI flag always wins so users and smoke scripts can opt in
    // reliably without modifying surrounding environment variables.
    if has_safe_graphics_flag(args) {
        return Some(SafeModeReason::CliFlag);
    }

    match parse_env_toggle(env_get(SAFE_GRAPHICS_ENV).as_deref()) {
        EnvToggle::Enable => return Some(SafeModeReason::EnvVar),
        // Explicit env opt-out suppresses a persisted failure marker so users
        // can test normal hardware acceleration again without deleting files.
        EnvToggle::Disable => return None,
        EnvToggle::UnsetOrUnknown => {}
    }

    if let Some(path) = marker_path {
        if let Some(marker) = read_verified_failure_marker(path) {
            return Some(SafeModeReason::VerifiedStartupFailure(marker.reason));
        }
    }

    None
}

pub(crate) fn plan_platform_env<F>(platform: TargetPlatform, mut env_get: F) -> Vec<EnvMutation>
where
    F: FnMut(&str) -> Option<String>,
{
    let mut mutations = Vec::new();
    match platform {
        TargetPlatform::Linux => {
            if env_get(LINUX_DISABLE_COMPOSITING_ENV).is_none() {
                mutations.push(EnvMutation {
                    key: LINUX_DISABLE_COMPOSITING_ENV,
                    value: "1".to_owned(),
                });
            }
            if env_get(LINUX_DISABLE_DMABUF_ENV).is_none() {
                mutations.push(EnvMutation {
                    key: LINUX_DISABLE_DMABUF_ENV,
                    value: "1".to_owned(),
                });
            }
        }
        TargetPlatform::Windows => match env_get(WINDOWS_WEBVIEW2_ARGS_ENV) {
            None => {
                mutations.push(EnvMutation {
                    key: WINDOWS_WEBVIEW2_ARGS_ENV,
                    value: WINDOWS_DISABLE_GPU_ARG.to_owned(),
                });
            }
            Some(existing) => {
                let trimmed = existing.trim();
                let already_disabled = trimmed
                    .split_whitespace()
                    .any(|token| token == WINDOWS_DISABLE_GPU_ARG);
                if !already_disabled {
                    let next_value = if trimmed.is_empty() {
                        WINDOWS_DISABLE_GPU_ARG.to_owned()
                    } else {
                        format!("{trimmed} {WINDOWS_DISABLE_GPU_ARG}")
                    };
                    mutations.push(EnvMutation {
                        key: WINDOWS_WEBVIEW2_ARGS_ENV,
                        value: next_value,
                    });
                }
            }
        },
        TargetPlatform::Other => {}
    }
    mutations
}

fn bootstrap_with_paths<I, S, F>(
    args: I,
    mut env_get: F,
    platform: TargetPlatform,
    marker_path: Option<&Path>,
    sentinel_path: Option<&Path>,
    now_ms: u64,
) -> Option<SafeModeActivation>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
    F: FnMut(&str) -> Option<String>,
{
    // 1-3. Explicit CLI flag, env var toggle, and existing verified failure marker
    // are evaluated first with strict precedence.
    if let Some(reason) = evaluate_safe_mode(args, &mut env_get, marker_path) {
        if matches!(reason, SafeModeReason::VerifiedStartupFailure(_)) {
            if let Some(sentinel) = sentinel_path {
                if let Err(error) = remove_file_if_exists(sentinel) {
                    eprintln!("[graphics-safe-mode] Warning: {error}");
                }
            }
        }
        let applied_env = plan_platform_env(platform, env_get);
        return Some(SafeModeActivation {
            reason,
            applied_env,
        });
    }

    // Explicit env opt-out (`WAE_SAFE_GRAPHICS=0`) skips sentinel promotion and
    // leaves GPU env vars completely untouched so users can test native rendering.
    if parse_env_toggle(env_get(SAFE_GRAPHICS_ENV).as_deref()) == EnvToggle::Disable {
        return None;
    }

    // 4. Inspect startup sentinel from previous non-safe-mode launches.
    let previous_unready = sentinel_path
        .and_then(read_startup_sentinel)
        .as_ref()
        .map_or(0, |existing| {
            effective_previous_unready_count(Some(existing), now_ms)
        });

    if previous_unready >= CONSECUTIVE_UNREADY_THRESHOLD {
        let reason_text = format!(
            "{previous_unready} consecutive unready GPU startups within {}m window",
            STARTUP_SENTINEL_WINDOW_MS / 60_000
        );
        let marker = GpuFailureMarker {
            schema_version: FAILURE_MARKER_SCHEMA_VERSION,
            verified: true,
            reason: reason_text.clone(),
            recorded_at_unix_ms: now_ms,
        };
        if let Some(path) = marker_path {
            if let Err(error) = write_json_atomic(path, &marker) {
                eprintln!(
                    "[graphics-safe-mode] Warning: could not persist verified failure marker ({error}); activating safe mode for this launch anyway"
                );
            }
        }
        if let Some(sentinel) = sentinel_path {
            if let Err(error) = remove_file_if_exists(sentinel) {
                eprintln!("[graphics-safe-mode] Warning: {error}");
            }
        }
        let applied_env = plan_platform_env(platform, env_get);
        return Some(SafeModeActivation {
            reason: SafeModeReason::VerifiedStartupFailure(reason_text),
            applied_env,
        });
    }

    // 5. Healthy default path: record an unready sentinel (cleared once the
    // renderer paints its first frame) and never touch any GPU env vars.
    if let Some(sentinel) = sentinel_path {
        let next_sentinel = StartupSentinel {
            schema_version: STARTUP_SENTINEL_SCHEMA_VERSION,
            consecutive_unready_launches: previous_unready.saturating_add(1),
            last_launch_unix_ms: now_ms,
        };
        if let Err(error) = write_json_atomic(sentinel, &next_sentinel) {
            eprintln!(
                "[graphics-safe-mode] Warning: could not write startup sentinel ({error}); continuing normal startup"
            );
        }
    }

    None
}

/// Runs before `tauri::Builder::default()` so platform WebView engines read
/// software-rendering overrides before initializing GTK/WebKitGTK or WebView2.
/// Leaves all GPU environment variables untouched on default healthy launches.
pub(crate) fn bootstrap_before_tauri() -> Option<SafeModeActivation> {
    let marker_path = default_failure_marker_path();
    let sentinel_path = default_startup_sentinel_path();
    let activation = bootstrap_with_paths(
        std::env::args_os(),
        |key| std::env::var(key).ok(),
        TargetPlatform::current(),
        marker_path.as_deref(),
        sentinel_path.as_deref(),
        now_unix_ms(),
    )?;

    for mutation in &activation.applied_env {
        std::env::set_var(mutation.key, &mutation.value);
    }

    let applied_keys: Vec<&str> = activation
        .applied_env
        .iter()
        .map(|entry| entry.key)
        .collect();
    eprintln!(
        "[graphics-safe-mode] Software rendering safe mode active via {} (applied: {:?}; opt out with {SAFE_GRAPHICS_ENV}=0)",
        activation.reason.describe(),
        applied_keys
    );

    Some(activation)
}

fn mark_renderer_ready_with_paths<I, S, F>(
    args: I,
    mut env_get: F,
    marker_path: Option<&Path>,
    sentinel_path: Option<&Path>,
) where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
    F: FnMut(&str) -> Option<String>,
{
    if let Some(sentinel) = sentinel_path {
        if let Err(error) = remove_file_if_exists(sentinel) {
            log::warn!("Failed to clear GPU startup sentinel: {error}");
        }
    }

    // When the user explicitly opted out of safe mode via WAE_SAFE_GRAPHICS=0
    // (without --safe-graphics) and the renderer reached first frame healthy,
    // clear any persisted verified failure marker so subsequent normal launches
    // return to native hardware rendering.
    let explicit_opt_out = !has_safe_graphics_flag(args)
        && parse_env_toggle(env_get(SAFE_GRAPHICS_ENV).as_deref()) == EnvToggle::Disable;
    if explicit_opt_out {
        if let Some(marker) = marker_path {
            if let Err(error) = remove_file_if_exists(marker) {
                log::warn!("Failed to clear verified GPU failure marker after opt-out: {error}");
            }
        }
    }
}

/// Called idempotently by the frontend after the main window finishes its first
/// rendered frame. Clears the startup sentinel and, if the user explicitly
/// opted out via `WAE_SAFE_GRAPHICS=0`, clears any persisted verified failure
/// marker so future launches resume native rendering.
pub(crate) fn mark_renderer_ready() {
    let marker_path = default_failure_marker_path();
    let sentinel_path = default_startup_sentinel_path();
    mark_renderer_ready_with_paths(
        std::env::args_os(),
        |key| std::env::var(key).ok(),
        marker_path.as_deref(),
        sentinel_path.as_deref(),
    );
}

pub(crate) fn log_activation(activation: &SafeModeActivation) {
    let applied: Vec<String> = activation
        .applied_env
        .iter()
        .map(|entry| format!("{}={}", entry.key, entry.value))
        .collect();
    log::warn!(
        "Software rendering safe mode is active via {} (applied env: [{}]). Real Windows WebView2 and Linux desktop GPU driver crash behavior remains unverified on physical hardware in headless CI; launch with {SAFE_GRAPHICS_ENV}=0 to test native rendering and clear the persisted failure marker.",
        activation.reason.describe(),
        applied.join(", ")
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_from<'a>(
        pairs: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> impl FnMut(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn default_launch_never_activates_safe_mode() {
        let args = ["office-agentic", "document.docx"];
        assert_eq!(evaluate_safe_mode(args, env_from([]), None), None);
    }

    #[test]
    fn cli_flag_activates_safe_mode_and_overrides_env_opt_out() {
        let args = ["office-agentic", "--safe-graphics"];
        assert_eq!(
            evaluate_safe_mode(args, env_from([(SAFE_GRAPHICS_ENV, "0")]), None),
            Some(SafeModeReason::CliFlag)
        );
    }

    #[test]
    fn cli_flag_ignores_argv_zero() {
        let args = ["--safe-graphics"];
        assert_eq!(evaluate_safe_mode(args, env_from([]), None), None);
    }

    #[test]
    fn env_var_parses_truthy_and_falsy_values() {
        for truthy in ["1", "true", "TRUE", " yes ", "On"] {
            assert_eq!(
                evaluate_safe_mode(
                    ["office-agentic"],
                    env_from([(SAFE_GRAPHICS_ENV, truthy)]),
                    None
                ),
                Some(SafeModeReason::EnvVar),
                "expected {truthy:?} to enable safe mode"
            );
        }

        for falsy in ["0", "false", "no", "off", "invalid", ""] {
            assert_eq!(
                evaluate_safe_mode(
                    ["office-agentic"],
                    env_from([(SAFE_GRAPHICS_ENV, falsy)]),
                    None
                ),
                None,
                "expected {falsy:?} not to enable safe mode"
            );
        }
    }

    #[test]
    fn verified_failure_marker_activates_safe_mode_unless_explicitly_disabled() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let marker = GpuFailureMarker {
            schema_version: FAILURE_MARKER_SCHEMA_VERSION,
            verified: true,
            reason: "webkit dmabuf crash".to_owned(),
            recorded_at_unix_ms: 1_700_000_000_000,
        };
        std::fs::write(
            &marker_path,
            serde_json::to_vec(&marker).expect("serialize"),
        )
        .expect("write marker");

        assert_eq!(
            evaluate_safe_mode(["office-agentic"], env_from([]), Some(&marker_path)),
            Some(SafeModeReason::VerifiedStartupFailure(
                "webkit dmabuf crash".to_owned()
            ))
        );

        // Explicit env opt-out suppresses the marker.
        assert_eq!(
            evaluate_safe_mode(
                ["office-agentic"],
                env_from([(SAFE_GRAPHICS_ENV, "0")]),
                Some(&marker_path)
            ),
            None
        );

        // Unverified or wrong-schema markers must never trigger safe mode.
        let unverified = GpuFailureMarker {
            verified: false,
            ..marker.clone()
        };
        std::fs::write(
            &marker_path,
            serde_json::to_vec(&unverified).expect("serialize"),
        )
        .expect("write unverified marker");
        assert_eq!(
            evaluate_safe_mode(["office-agentic"], env_from([]), Some(&marker_path)),
            None
        );

        let wrong_schema = GpuFailureMarker {
            schema_version: 99,
            ..marker
        };
        std::fs::write(
            &marker_path,
            serde_json::to_vec(&wrong_schema).expect("serialize"),
        )
        .expect("write wrong-schema marker");
        assert_eq!(
            evaluate_safe_mode(["office-agentic"], env_from([]), Some(&marker_path)),
            None
        );
    }

    #[test]
    fn linux_env_plan_sets_missing_vars_without_overwriting_user_overrides() {
        let all_missing = plan_platform_env(TargetPlatform::Linux, env_from([]));
        assert_eq!(
            all_missing,
            vec![
                EnvMutation {
                    key: LINUX_DISABLE_COMPOSITING_ENV,
                    value: "1".to_owned(),
                },
                EnvMutation {
                    key: LINUX_DISABLE_DMABUF_ENV,
                    value: "1".to_owned(),
                },
            ]
        );

        // Explicit user override (even "0") must be preserved.
        let partial = plan_platform_env(
            TargetPlatform::Linux,
            env_from([(LINUX_DISABLE_COMPOSITING_ENV, "0")]),
        );
        assert_eq!(
            partial,
            vec![EnvMutation {
                key: LINUX_DISABLE_DMABUF_ENV,
                value: "1".to_owned(),
            }]
        );

        let both_set = plan_platform_env(
            TargetPlatform::Linux,
            env_from([
                (LINUX_DISABLE_COMPOSITING_ENV, "0"),
                (LINUX_DISABLE_DMABUF_ENV, "0"),
            ]),
        );
        assert!(both_set.is_empty());
    }

    #[test]
    fn windows_env_plan_sets_or_appends_disable_gpu_without_duplicating() {
        let unset = plan_platform_env(TargetPlatform::Windows, env_from([]));
        assert_eq!(
            unset,
            vec![EnvMutation {
                key: WINDOWS_WEBVIEW2_ARGS_ENV,
                value: "--disable-gpu".to_owned(),
            }]
        );

        let appended = plan_platform_env(
            TargetPlatform::Windows,
            env_from([(WINDOWS_WEBVIEW2_ARGS_ENV, "--lang=zh-CN")]),
        );
        assert_eq!(
            appended,
            vec![EnvMutation {
                key: WINDOWS_WEBVIEW2_ARGS_ENV,
                value: "--lang=zh-CN --disable-gpu".to_owned(),
            }]
        );

        let already_present = plan_platform_env(
            TargetPlatform::Windows,
            env_from([(WINDOWS_WEBVIEW2_ARGS_ENV, "--lang=zh-CN --disable-gpu")]),
        );
        assert!(already_present.is_empty());
    }

    #[test]
    fn first_healthy_launch_does_not_activate_safe_mode_and_ready_clears_sentinel() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        let activation = bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_000_000,
        );
        assert!(
            activation.is_none(),
            "healthy first launch must not activate safe mode or mutate GPU env"
        );
        assert!(!marker_path.exists());
        assert_eq!(
            read_startup_sentinel(&sentinel_path),
            Some(StartupSentinel {
                schema_version: STARTUP_SENTINEL_SCHEMA_VERSION,
                consecutive_unready_launches: 1,
                last_launch_unix_ms: 1_700_000_000_000,
            })
        );

        mark_renderer_ready_with_paths(
            ["office-agentic"],
            env_from([]),
            Some(&marker_path),
            Some(&sentinel_path),
        );
        assert!(!sentinel_path.exists(), "ready must clear startup sentinel");
        // Calling mark_renderer_ready a second time must be idempotent.
        mark_renderer_ready_with_paths(
            ["office-agentic"],
            env_from([]),
            Some(&marker_path),
            Some(&sentinel_path),
        );
        assert!(!sentinel_path.exists());
    }

    #[test]
    fn single_unready_exit_does_not_false_trigger_safe_mode() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        // Launch 1 exits before renderer ready (e.g. manual force-kill).
        assert!(bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Windows,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_000_000,
        )
        .is_none());

        // Launch 2 starts within window: must NOT trigger safe mode yet.
        assert!(bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Windows,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_010_000,
        )
        .is_none());
        assert!(!marker_path.exists());
        assert_eq!(
            read_startup_sentinel(&sentinel_path)
                .expect("sentinel")
                .consecutive_unready_launches,
            2
        );

        // Launch 2 succeeds and reaches first frame: sentinel is cleared.
        mark_renderer_ready_with_paths(
            ["office-agentic"],
            env_from([]),
            Some(&marker_path),
            Some(&sentinel_path),
        );
        assert!(!sentinel_path.exists());
        assert!(!marker_path.exists());

        // Launch 3 starts clean.
        assert!(bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Windows,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_020_000,
        )
        .is_none());
        assert_eq!(
            read_startup_sentinel(&sentinel_path)
                .expect("sentinel")
                .consecutive_unready_launches,
            1
        );
    }

    #[test]
    fn two_consecutive_unready_crashes_promote_to_verified_marker_and_activate_safe_mode() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        // Crash 1 before first frame.
        assert!(bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_000_000,
        )
        .is_none());

        // Crash 2 before first frame.
        assert!(bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_005_000,
        )
        .is_none());

        // Launch 3 detects 2 consecutive unready launches -> promotes to verified marker & activates safe mode.
        let activation = bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_010_000,
        )
        .expect("3rd launch must activate safe mode");
        assert!(matches!(
            activation.reason,
            SafeModeReason::VerifiedStartupFailure(_)
        ));
        assert_eq!(activation.applied_env.len(), 2);
        assert!(
            !sentinel_path.exists(),
            "sentinel should be cleared once promoted"
        );

        let persisted = read_verified_failure_marker(&marker_path)
            .expect("verified failure marker must be persisted");
        assert_eq!(persisted.schema_version, FAILURE_MARKER_SCHEMA_VERSION);
        assert!(persisted.verified);
        assert_eq!(persisted.recorded_at_unix_ms, 1_700_000_010_000);

        // Reaching first frame in safe mode must keep the verified marker intact.
        mark_renderer_ready_with_paths(
            ["office-agentic"],
            env_from([]),
            Some(&marker_path),
            Some(&sentinel_path),
        );
        assert!(read_verified_failure_marker(&marker_path).is_some());
    }

    #[test]
    fn env_opt_out_skips_safe_mode_and_clears_verified_marker_after_ready() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        let marker = GpuFailureMarker {
            schema_version: FAILURE_MARKER_SCHEMA_VERSION,
            verified: true,
            reason: "2 consecutive unready GPU startups".to_owned(),
            recorded_at_unix_ms: 1_700_000_000_000,
        };
        write_json_atomic(&marker_path, &marker).expect("write verified marker");
        let sentinel = StartupSentinel {
            schema_version: STARTUP_SENTINEL_SCHEMA_VERSION,
            consecutive_unready_launches: 2,
            last_launch_unix_ms: 1_700_000_000_000,
        };
        write_json_atomic(&sentinel_path, &sentinel).expect("write sentinel");

        // WAE_SAFE_GRAPHICS=0 skips safe mode even when both marker and sentinel exist.
        let activation = bootstrap_with_paths(
            ["office-agentic"],
            env_from([(SAFE_GRAPHICS_ENV, "0")]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_005_000,
        );
        assert!(activation.is_none());

        // If the user explicitly opted out and the renderer reaches ready,
        // both sentinel and verified marker are cleared.
        mark_renderer_ready_with_paths(
            ["office-agentic"],
            env_from([(SAFE_GRAPHICS_ENV, "0")]),
            Some(&marker_path),
            Some(&sentinel_path),
        );
        assert!(!sentinel_path.exists());
        assert!(!marker_path.exists());
    }

    #[test]
    fn cli_flag_overrides_env_opt_out_and_preserves_verified_marker_on_ready() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        let marker = GpuFailureMarker {
            schema_version: FAILURE_MARKER_SCHEMA_VERSION,
            verified: true,
            reason: "driver crash".to_owned(),
            recorded_at_unix_ms: 1_700_000_000_000,
        };
        write_json_atomic(&marker_path, &marker).expect("write verified marker");

        let activation = bootstrap_with_paths(
            ["office-agentic", SAFE_GRAPHICS_FLAG],
            env_from([(SAFE_GRAPHICS_ENV, "0")]),
            TargetPlatform::Windows,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_005_000,
        )
        .expect("CLI flag must override env opt-out");
        assert_eq!(activation.reason, SafeModeReason::CliFlag);
        assert!(!sentinel_path.exists());

        // Because --safe-graphics was active, ready must NOT clear the verified marker.
        mark_renderer_ready_with_paths(
            ["office-agentic", SAFE_GRAPHICS_FLAG],
            env_from([(SAFE_GRAPHICS_ENV, "0")]),
            Some(&marker_path),
            Some(&sentinel_path),
        );
        assert!(read_verified_failure_marker(&marker_path).is_some());
    }

    #[test]
    fn corrupt_sentinel_and_marker_json_recover_gracefully() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        std::fs::write(&marker_path, b"{not valid json").expect("write corrupt marker");
        std::fs::write(&sentinel_path, b"truncated{").expect("write corrupt sentinel");

        let activation = bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            1_700_000_000_000,
        );
        assert!(activation.is_none());
        assert_eq!(
            read_startup_sentinel(&sentinel_path),
            Some(StartupSentinel {
                schema_version: STARTUP_SENTINEL_SCHEMA_VERSION,
                consecutive_unready_launches: 1,
                last_launch_unix_ms: 1_700_000_000_000,
            })
        );
    }

    #[test]
    fn expired_sentinel_outside_window_resets_counter() {
        let dir = tempfile::tempdir().expect("tempdir");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);
        let sentinel_path = dir.path().join(STARTUP_SENTINEL_FILE_NAME);

        let old_sentinel = StartupSentinel {
            schema_version: STARTUP_SENTINEL_SCHEMA_VERSION,
            consecutive_unready_launches: CONSECUTIVE_UNREADY_THRESHOLD,
            last_launch_unix_ms: 1_700_000_000_000,
        };
        write_json_atomic(&sentinel_path, &old_sentinel).expect("write old sentinel");

        let later = 1_700_000_000_000 + STARTUP_SENTINEL_WINDOW_MS + 1;
        let activation = bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_path),
            later,
        );
        assert!(
            activation.is_none(),
            "expired sentinel must not trigger safe mode"
        );
        assert_eq!(
            read_startup_sentinel(&sentinel_path),
            Some(StartupSentinel {
                schema_version: STARTUP_SENTINEL_SCHEMA_VERSION,
                consecutive_unready_launches: 1,
                last_launch_unix_ms: later,
            })
        );
    }

    #[test]
    fn unwritable_sentinel_path_degrades_without_blocking_startup() {
        let dir = tempfile::tempdir().expect("tempdir");
        // Using an existing directory as the sentinel file path forces write_atomic to fail
        // on every platform (including when tests run as root).
        let sentinel_as_dir = dir.path().join(STARTUP_SENTINEL_FILE_NAME);
        std::fs::create_dir(&sentinel_as_dir).expect("create blocking directory");
        let marker_path = dir.path().join(FAILURE_MARKER_FILE_NAME);

        let activation = bootstrap_with_paths(
            ["office-agentic"],
            env_from([]),
            TargetPlatform::Linux,
            Some(&marker_path),
            Some(&sentinel_as_dir),
            1_700_000_000_000,
        );
        assert!(activation.is_none());
        assert!(sentinel_as_dir.is_dir());
    }
}
