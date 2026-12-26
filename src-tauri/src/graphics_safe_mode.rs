use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

pub(crate) const SAFE_GRAPHICS_FLAG: &str = "--safe-graphics";
pub(crate) const SAFE_GRAPHICS_ENV: &str = "WAE_SAFE_GRAPHICS";

pub(crate) const LINUX_DISABLE_COMPOSITING_ENV: &str = "WEBKIT_DISABLE_COMPOSITING_MODE";
pub(crate) const LINUX_DISABLE_DMABUF_ENV: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
pub(crate) const WINDOWS_WEBVIEW2_ARGS_ENV: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
pub(crate) const WINDOWS_DISABLE_GPU_ARG: &str = "--disable-gpu";

const APP_IDENTIFIER: &str = "com.officeagentic.editor";
const FAILURE_MARKER_SCHEMA_VERSION: u32 = 1;
const FAILURE_MARKER_FILE_NAME: &str = "gpu-startup-failure.json";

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

pub(crate) fn default_failure_marker_path() -> Option<PathBuf> {
    dirs::data_dir().map(|dir| {
        dir.join(APP_IDENTIFIER)
            .join("v2")
            .join(FAILURE_MARKER_FILE_NAME)
    })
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

/// Runs before `tauri::Builder::default()` so platform WebView engines read
/// software-rendering overrides before initializing GTK/WebKitGTK or WebView2.
/// Leaves all GPU environment variables untouched on default healthy launches.
pub(crate) fn bootstrap_before_tauri() -> Option<SafeModeActivation> {
    let marker_path = default_failure_marker_path();
    let reason = evaluate_safe_mode(
        std::env::args_os(),
        |key| std::env::var(key).ok(),
        marker_path.as_deref(),
    )?;

    let applied_env = plan_platform_env(TargetPlatform::current(), |key| std::env::var(key).ok());
    for mutation in &applied_env {
        std::env::set_var(mutation.key, &mutation.value);
    }

    let applied_keys: Vec<&str> = applied_env.iter().map(|entry| entry.key).collect();
    eprintln!(
        "[graphics-safe-mode] Software rendering safe mode active via {} (applied: {:?})",
        reason.describe(),
        applied_keys
    );

    Some(SafeModeActivation {
        reason,
        applied_env,
    })
}

pub(crate) fn log_activation(activation: &SafeModeActivation) {
    let applied: Vec<String> = activation
        .applied_env
        .iter()
        .map(|entry| format!("{}={}", entry.key, entry.value))
        .collect();
    log::warn!(
        "Software rendering safe mode is active via {} (applied env: [{}])",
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
}
