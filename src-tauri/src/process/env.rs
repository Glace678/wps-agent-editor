use std::{
    ffi::{OsStr, OsString},
    sync::OnceLock,
};

#[cfg(any(target_os = "macos", test))]
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

#[cfg(any(target_os = "macos", all(unix, test)))]
use std::{
    io::Read,
    process::{Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

#[cfg(any(target_os = "macos", test))]
const PATH_MARKER_START: &str = "__WAE_PATH_START__";
#[cfg(any(target_os = "macos", test))]
const PATH_MARKER_END: &str = "__WAE_PATH_END__";
#[cfg(any(target_os = "macos", all(unix, test)))]
const LOGIN_SHELL_PROBE_TIMEOUT: Duration = Duration::from_millis(1800);
#[cfg(any(target_os = "macos", all(unix, test)))]
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// Returns the process-wide enriched `PATH` value without mutating global
/// process environment variables.
///
/// On macOS, GUI apps launched via Finder/Dock/Spotlight inherit a minimal
/// `launchd` `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`). The first call probes
/// the user's login shell (with a strict timeout) and merges the result with
/// the current `PATH` and common macOS toolchain directories, caching the
/// merged value in a `OnceLock`.
///
/// On Windows and Linux, this returns the current process `PATH` unchanged.
pub fn enriched_path() -> &'static OsStr {
    static ENRICHED_PATH: OnceLock<OsString> = OnceLock::new();
    ENRICHED_PATH.get_or_init(build_enriched_path).as_os_str()
}

/// Pre-warms the enriched `PATH` cache on a background thread during startup
/// so login-shell probing never blocks initial window rendering.
pub fn prewarm() {
    static PREWARM_STARTED: OnceLock<()> = OnceLock::new();
    PREWARM_STARTED.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("wae-env-prewarm".to_owned())
            .spawn(|| {
                let _ = enriched_path();
            });
    });
}

#[cfg(target_os = "macos")]
fn build_enriched_path() -> OsString {
    let login_path = probe_default_login_shell_path(LOGIN_SHELL_PROBE_TIMEOUT);
    let current_path = std::env::var_os("PATH");
    let fallback_dirs = macos_fallback_dirs(dirs::home_dir().as_deref());
    merge_paths(
        login_path.as_deref(),
        current_path.as_deref(),
        &fallback_dirs,
    )
}

#[cfg(not(target_os = "macos"))]
fn build_enriched_path() -> OsString {
    std::env::var_os("PATH").unwrap_or_default()
}

#[cfg(any(target_os = "macos", test))]
fn macos_fallback_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/opt/homebrew/sbin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/local/sbin"),
    ];
    if let Some(home) = home {
        for relative in [
            ".cargo/bin",
            ".local/bin",
            ".bun/bin",
            ".deno/bin",
            ".volta/bin",
            ".asdf/shims",
            ".mise/shims",
            "go/bin",
        ] {
            dirs.push(home.join(relative));
        }
    }
    dirs
}

#[cfg(any(target_os = "macos", test))]
fn merge_paths(
    login_path: Option<&OsStr>,
    current_path: Option<&OsStr>,
    fallback_dirs: &[PathBuf],
) -> OsString {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();

    let mut push_unique = |path: PathBuf| {
        if path.as_os_str().is_empty() {
            return;
        }
        if seen.insert(path.clone()) {
            merged.push(path);
        }
    };

    if let Some(path) = login_path {
        for entry in std::env::split_paths(path) {
            push_unique(entry);
        }
    }
    if let Some(path) = current_path {
        for entry in std::env::split_paths(path) {
            push_unique(entry);
        }
    }
    for dir in fallback_dirs {
        push_unique(dir.clone());
    }

    match std::env::join_paths(&merged) {
        Ok(joined) => joined,
        Err(_) => {
            // Skip any malformed entry (e.g., containing a path separator) rather than failing.
            let valid: Vec<PathBuf> = merged
                .into_iter()
                .filter(|entry| std::env::join_paths([entry]).is_ok())
                .collect();
            std::env::join_paths(valid).unwrap_or_default()
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn extract_marked_path(output: &str) -> Option<String> {
    let start_idx = output.find(PATH_MARKER_START)? + PATH_MARKER_START.len();
    let rest = &output[start_idx..];
    let end_idx = rest.find(PATH_MARKER_END)?;
    let extracted = rest[..end_idx].trim_matches(['\r', '\n']);
    (!extracted.is_empty()).then(|| extracted.to_owned())
}

#[cfg(any(target_os = "macos", test))]
fn login_shell_probe_script(shell: &Path) -> String {
    let is_fish = shell
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("fish"));
    if is_fish {
        format!(
            "printf '%s' '{PATH_MARKER_START}'; string join : -- $PATH; printf '%s' '{PATH_MARKER_END}'"
        )
    } else {
        format!("printf '{PATH_MARKER_START}%s{PATH_MARKER_END}' \"$PATH\"")
    }
}

#[cfg(target_os = "macos")]
fn default_login_shell() -> PathBuf {
    if let Some(shell) = std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_file())
    {
        return shell;
    }
    let zsh = PathBuf::from("/bin/zsh");
    if zsh.is_file() {
        return zsh;
    }
    PathBuf::from("/bin/sh")
}

#[cfg(target_os = "macos")]
fn probe_default_login_shell_path(timeout: Duration) -> Option<OsString> {
    let shell = default_login_shell();
    probe_login_shell_path(&shell, timeout)
}

#[cfg(any(target_os = "macos", all(unix, test)))]
fn probe_login_shell_path(shell: &Path, timeout: Duration) -> Option<OsString> {
    let script = login_shell_probe_script(shell);
    let mut command = Command::new(shell);
    command.args(["-l", "-c", &script]);
    probe_path_from_command(command, timeout)
}

#[cfg(any(target_os = "macos", all(unix, test)))]
fn probe_path_from_command(mut command: Command, timeout: Duration) -> Option<OsString> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            log::warn!("Failed to spawn login shell for PATH probe: {error}");
            return None;
        }
    };

    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    let _reader = std::thread::Builder::new()
        .name("wae-env-probe-stdout".to_owned())
        .spawn(move || {
            let mut reader = stdout;
            let mut buf = Vec::new();
            let _ = reader.read_to_end(&mut buf);
            let _ = tx.send(buf);
        });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    log::warn!(
                        "Login shell PATH probe timed out after {} ms; terminating probe process and falling back to static toolchain directories",
                        timeout.as_millis()
                    );
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(
                    PROBE_POLL_INTERVAL.min(deadline.saturating_duration_since(now)),
                );
            }
            Err(error) => {
                log::warn!("Failed while waiting for login shell PATH probe: {error}");
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };

    let status = status?;
    if !status.success() {
        log::warn!(
            "Login shell PATH probe exited with status {status}; falling back to static toolchain directories"
        );
        return None;
    }

    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(100));
    let bytes = rx.recv_timeout(remaining).ok()?;
    let output = String::from_utf8_lossy(&bytes);
    extract_marked_path(&output).map(OsString::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_marked_path_strips_leading_and_trailing_noise() {
        let noisy = "Welcome to zsh!\nLast login: Mon Jan 1\n\
            __WAE_PATH_START__/opt/homebrew/bin:/opt/mock-home/.cargo/bin:/usr/bin__WAE_PATH_END__\n\
            Goodbye banner\n";
        assert_eq!(
            extract_marked_path(noisy).as_deref(),
            Some("/opt/homebrew/bin:/opt/mock-home/.cargo/bin:/usr/bin")
        );
    }

    #[test]
    fn extract_marked_path_handles_missing_or_empty_payload() {
        assert_eq!(extract_marked_path("no markers here"), None);
        assert_eq!(
            extract_marked_path("__WAE_PATH_START____WAE_PATH_END__"),
            None
        );
        assert_eq!(
            extract_marked_path("__WAE_PATH_START__\n\r__WAE_PATH_END__"),
            None
        );
        assert_eq!(extract_marked_path("__WAE_PATH_START__/usr/bin"), None);
    }

    #[test]
    fn merge_paths_preserves_priority_order_and_deduplicates() {
        let login = std::env::join_paths([
            PathBuf::from("/opt/mock-home/.nvm/versions/node/v22/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/bin"),
        ])
        .expect("join login path");
        let current = std::env::join_paths([
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/opt/homebrew/bin"),
        ])
        .expect("join current path");
        let fallbacks = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/opt/homebrew/sbin"),
            PathBuf::from("/opt/mock-home/.cargo/bin"),
        ];

        let merged = merge_paths(
            Some(login.as_os_str()),
            Some(current.as_os_str()),
            &fallbacks,
        );
        let entries: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert_eq!(
            entries,
            vec![
                PathBuf::from("/opt/mock-home/.nvm/versions/node/v22/bin"),
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/bin"),
                PathBuf::from("/bin"),
                PathBuf::from("/opt/homebrew/sbin"),
                PathBuf::from("/opt/mock-home/.cargo/bin"),
            ]
        );
    }

    #[test]
    fn macos_fallback_dirs_include_homebrew_and_user_toolchains() {
        let home = Path::new("/opt/mock-home");
        let dirs = macos_fallback_dirs(Some(home));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/sbin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/sbin")));
        assert!(dirs.contains(&home.join(".cargo/bin")));
        assert!(dirs.contains(&home.join(".local/bin")));
        assert!(dirs.contains(&home.join(".bun/bin")));
        assert!(dirs.contains(&home.join(".deno/bin")));
        assert!(dirs.contains(&home.join(".volta/bin")));
        assert!(dirs.contains(&home.join(".asdf/shims")));
        assert!(dirs.contains(&home.join(".mise/shims")));
        assert!(dirs.contains(&home.join("go/bin")));
    }

    #[test]
    fn login_shell_probe_script_supports_fish_and_posix_shells() {
        let fish_script = login_shell_probe_script(Path::new("/opt/homebrew/bin/fish"));
        assert!(fish_script.contains("string join : -- $PATH"));
        assert!(fish_script.contains(PATH_MARKER_START));
        assert!(fish_script.contains(PATH_MARKER_END));

        let zsh_script = login_shell_probe_script(Path::new("/bin/zsh"));
        assert!(zsh_script.contains("\"$PATH\""));
        assert!(zsh_script.contains(PATH_MARKER_START));
        assert!(zsh_script.contains(PATH_MARKER_END));
    }

    #[cfg(unix)]
    #[test]
    fn probe_times_out_kills_child_and_falls_back_to_static_dirs() {
        let temp = tempfile::tempdir().expect("tempdir");
        let marker = temp.path().join("should-not-exist");

        let mut slow_cmd = Command::new("/bin/sh");
        slow_cmd.args([
            "-c",
            &format!(
                "sleep 2; printf done > '{}'",
                marker.to_string_lossy().replace('\'', "'\\''")
            ),
        ]);

        let started = Instant::now();
        let probed = probe_path_from_command(slow_cmd, Duration::from_millis(120));
        let elapsed = started.elapsed();

        assert!(probed.is_none(), "timed-out probe should return None");
        assert!(
            elapsed < Duration::from_millis(800),
            "probe should abort near timeout, took {elapsed:?}"
        );

        // Give any leaked process a moment to prove it was terminated.
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            !marker.exists(),
            "timed-out probe child process was not terminated"
        );

        // Merging None login path with minimal PATH still includes static fallback dirs.
        let minimal = OsStr::new("/usr/bin:/bin");
        let fallback_dirs = macos_fallback_dirs(Some(Path::new("/opt/mock-home")));
        let merged = merge_paths(probed.as_deref(), Some(minimal), &fallback_dirs);
        let entries: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert!(entries.contains(&PathBuf::from("/usr/bin")));
        assert!(entries.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(entries.contains(&PathBuf::from("/opt/mock-home/.cargo/bin")));
    }

    #[cfg(unix)]
    #[test]
    fn probe_extracts_path_from_noisy_shell_command() {
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            "echo 'banner line'; printf '__WAE_PATH_START__/custom/bin:/usr/bin__WAE_PATH_END__'; echo 'trailing'",
        ]);
        let probed = probe_path_from_command(cmd, Duration::from_secs(2));
        assert_eq!(probed, Some(OsString::from("/custom/bin:/usr/bin")));
    }

    #[cfg(unix)]
    #[test]
    fn probe_login_shell_path_succeeds_with_bin_sh() {
        let probed = probe_login_shell_path(Path::new("/bin/sh"), LOGIN_SHELL_PROBE_TIMEOUT);
        assert!(
            probed.is_some(),
            "expected /bin/sh -l -c probe to return a non-empty PATH"
        );
    }
}
