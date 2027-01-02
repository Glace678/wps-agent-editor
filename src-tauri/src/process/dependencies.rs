use serde::Serialize;
use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{process::Command, time::Duration};

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct DependencyStatus {
    pub id: &'static str,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub capabilities: Vec<&'static str>,
}

struct DependencySpec {
    id: &'static str,
    commands: &'static [&'static str],
    version_args: &'static [&'static str],
    capabilities: &'static [&'static str],
}

const DEPENDENCIES: &[DependencySpec] = &[
    DependencySpec {
        id: "libreoffice",
        commands: &["soffice", "libreoffice"],
        version_args: &["--version"],
        capabilities: &["word-convert", "presentation-convert", "presentation-edit"],
    },
    DependencySpec {
        id: "node",
        commands: &["node"],
        version_args: &["--version"],
        capabilities: &["javascript-run", "node-debug"],
    },
    DependencySpec {
        id: "bun",
        commands: &["bun"],
        version_args: &["--version"],
        capabilities: &["javascript-run", "typescript-run"],
    },
    DependencySpec {
        id: "deno",
        commands: &["deno"],
        version_args: &["--version"],
        capabilities: &["javascript-run", "typescript-run"],
    },
    DependencySpec {
        id: "python",
        commands: if cfg!(windows) {
            &["python", "py"]
        } else {
            &["python3", "python"]
        },
        version_args: &["--version"],
        capabilities: &["python-run", "python-debug", "libreoffice-uno"],
    },
    DependencySpec {
        id: "gcc",
        commands: &["gcc"],
        version_args: &["--version"],
        capabilities: &["c-run"],
    },
    DependencySpec {
        id: "g++",
        commands: &["g++"],
        version_args: &["--version"],
        capabilities: &["cpp-run"],
    },
    DependencySpec {
        id: "java",
        commands: &["java"],
        version_args: &["--version"],
        capabilities: &["java-run", "kotlin-run"],
    },
    DependencySpec {
        id: "javac",
        commands: &["javac"],
        version_args: &["--version"],
        capabilities: &["java-compile"],
    },
    DependencySpec {
        id: "go",
        commands: &["go"],
        version_args: &["version"],
        capabilities: &["go-run"],
    },
    DependencySpec {
        id: "rustc",
        commands: &["rustc"],
        version_args: &["--version"],
        capabilities: &["rust-run"],
    },
    DependencySpec {
        id: "kotlinc",
        commands: &["kotlinc"],
        version_args: &["-version"],
        capabilities: &["kotlin-compile"],
    },
    DependencySpec {
        id: "swift",
        commands: &["swift"],
        version_args: &["--version"],
        capabilities: &["swift-run"],
    },
    DependencySpec {
        id: "dart",
        commands: &["dart"],
        version_args: &["--version"],
        capabilities: &["dart-run"],
    },
    DependencySpec {
        id: "ruby",
        commands: &["ruby"],
        version_args: &["--version"],
        capabilities: &["ruby-run"],
    },
    DependencySpec {
        id: "php",
        commands: &["php"],
        version_args: &["--version"],
        capabilities: &["php-run"],
    },
    DependencySpec {
        id: "perl",
        commands: &["perl"],
        version_args: &["--version"],
        capabilities: &["perl-run"],
    },
    DependencySpec {
        id: "lua",
        commands: &["lua"],
        version_args: &["-v"],
        capabilities: &["lua-run"],
    },
    DependencySpec {
        id: "r",
        commands: &["Rscript"],
        version_args: &["--version"],
        capabilities: &["r-run"],
    },
    DependencySpec {
        id: "julia",
        commands: &["julia"],
        version_args: &["--version"],
        capabilities: &["julia-run"],
    },
    DependencySpec {
        id: "bash",
        commands: &["bash"],
        version_args: &["--version"],
        capabilities: &["shell-run"],
    },
    DependencySpec {
        id: "pwsh",
        commands: if cfg!(windows) {
            &["powershell.exe", "pwsh"]
        } else {
            &["pwsh"]
        },
        version_args: &[
            "-NoProfile",
            "-Command",
            "$PSVersionTable.PSVersion.ToString()",
        ],
        capabilities: &["powershell-run"],
    },
];

pub async fn probe_all() -> Vec<DependencyStatus> {
    let esbuild = super::runner::bundled_esbuild_path();
    let esbuild_status = DependencyStatus {
        id: "esbuild-sidecar",
        available: esbuild.is_file(),
        version: command_version(&esbuild, &["--version"]).await,
        path: esbuild.is_file().then(|| path_string(&esbuild)),
        capabilities: vec!["typescript-transpile", "tsx-transpile"],
    };
    // P16: the individual probes are independent. Running them serially made
    // `process_probe_dependencies` block ~60 s on a machine missing most
    // toolchains (20+ probes x 3 s timeout). join_all preserves the original
    // order while collapsing wall-clock time to the slowest single probe;
    // each probe keeps its own 3 s timeout via command_output_with_timeout.
    let probes = futures_util::future::join_all(DEPENDENCIES.iter().map(probe));
    let mut results = Vec::with_capacity(DEPENDENCIES.len() + 1);
    results.push(esbuild_status);
    results.extend(probes.await);
    results
}

async fn probe(spec: &DependencySpec) -> DependencyStatus {
    let path = spec
        .commands
        .iter()
        .find_map(|command| resolve_executable(command));
    let version = match &path {
        Some(path) => command_version(path, spec.version_args).await,
        None => None,
    };
    DependencyStatus {
        id: spec.id,
        available: path.is_some(),
        path: path.as_deref().map(path_string),
        version,
        capabilities: spec.capabilities.to_vec(),
    }
}

pub fn resolve_executable(command: &str) -> Option<PathBuf> {
    let enriched = super::env::enriched_path();
    let search_path = (!enriched.is_empty()).then_some(enriched);
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    resolve_executable_in(command, search_path, &cwd)
}

pub(crate) fn resolve_executable_in(
    command: &str,
    search_path: Option<&OsStr>,
    cwd: &Path,
) -> Option<PathBuf> {
    if let Ok(path) = which::which_in(command, search_path, cwd) {
        return Some(path);
    }
    if command == "soffice" || command == "libreoffice" {
        for candidate in libreoffice_candidates() {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn libreoffice_candidates() -> Vec<PathBuf> {
    if cfg!(windows) {
        vec![
            PathBuf::from(r"C:\Program Files\LibreOffice\program\soffice.exe"),
            PathBuf::from(r"C:\Program Files (x86)\LibreOffice\program\soffice.exe"),
        ]
    } else if cfg!(target_os = "macos") {
        vec![PathBuf::from(
            "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        )]
    } else {
        vec![
            PathBuf::from("/usr/bin/libreoffice"),
            PathBuf::from("/usr/bin/soffice"),
            PathBuf::from("/snap/bin/libreoffice"),
        ]
    }
}

async fn command_version(path: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new(path);
    command.args(args);
    let enriched = super::env::enriched_path();
    if !enriched.is_empty() {
        command.env("PATH", enriched);
    }
    let output = command_output_with_timeout(command, Duration::from_secs(3)).await?;
    let text = if output.stdout.is_empty() {
        String::from_utf8_lossy(&output.stderr)
    } else {
        String::from_utf8_lossy(&output.stdout)
    };
    let line = text.lines().next()?.trim();
    (!line.is_empty()).then(|| line.chars().take(240).collect())
}

async fn command_output_with_timeout(
    mut command: Command,
    timeout: Duration,
) -> Option<std::process::Output> {
    super::reaper::configure_process_group(&mut command);
    command.stdin(Stdio::null());
    command.kill_on_drop(true);
    tokio::time::timeout(timeout, command.output())
        .await
        .ok()?
        .ok()
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROBE_CHILD_MARKER: &str = "WAE_DEPENDENCY_PROBE_CHILD_MARKER";
    const PROBE_OUTPUT_CHILD_MARKER: &str = "WAE_DEPENDENCY_PROBE_OUTPUT_CHILD";

    #[test]
    fn emit_version_probe_child() {
        let Some(expected) = std::env::var_os(PROBE_OUTPUT_CHILD_MARKER) else {
            return;
        };
        let mut stdin_buf = Vec::new();
        std::io::Read::read_to_end(&mut std::io::stdin(), &mut stdin_buf)
            .expect("read closed stdin");
        assert!(
            stdin_buf.is_empty(),
            "probe child stdin should be closed (Stdio::null)"
        );
        #[cfg(unix)]
        unsafe {
            assert_eq!(
                libc::getpgrp(),
                libc::getpid(),
                "probe child should run in its own process group"
            );
        }
        let expected = expected.to_string_lossy();
        println!("{expected}");
        eprintln!("stderr:{expected}");
    }

    #[tokio::test]
    async fn configured_version_probe_captures_output_and_closes_stdin() {
        let mut command = Command::new(std::env::current_exe().expect("test executable"));
        command
            .args([
                "--exact",
                "process::dependencies::tests::emit_version_probe_child",
                "--nocapture",
            ])
            .env(PROBE_OUTPUT_CHILD_MARKER, "mock-tool 1.2.3");

        let output = command_output_with_timeout(command, Duration::from_secs(5))
            .await
            .expect("configured probe command should complete before timeout");
        assert!(
            output.status.success(),
            "configured probe child exited with failure: {:?}",
            output.status
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stdout.contains("mock-tool 1.2.3"),
            "expected stdout to contain version output, got: {stdout}"
        );
        assert!(
            stderr.contains("stderr:mock-tool 1.2.3"),
            "expected stderr to contain version output, got: {stderr}"
        );
    }

    #[test]
    fn delayed_version_probe_child() {
        let Some(marker) = std::env::var_os(PROBE_CHILD_MARKER) else {
            return;
        };
        std::thread::sleep(Duration::from_millis(700));
        std::fs::write(marker, b"completed").expect("write child marker");
    }

    #[tokio::test]
    async fn timed_out_version_probe_terminates_the_child() {
        let temp = tempfile::tempdir().expect("temporary directory");
        let marker = temp.path().join("probe-completed");
        let mut command = Command::new(std::env::current_exe().expect("test executable"));
        command
            .args([
                "--exact",
                "process::dependencies::tests::delayed_version_probe_child",
                "--nocapture",
            ])
            .env(PROBE_CHILD_MARKER, &marker);

        assert!(
            command_output_with_timeout(command, Duration::from_millis(100))
                .await
                .is_none()
        );
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert!(
            !marker.exists(),
            "the timed-out dependency probe continued running"
        );
    }

    #[test]
    fn resolve_executable_in_finds_mock_tool_from_enriched_path() {
        let temp = tempfile::tempdir().expect("temporary directory");
        let bin_dir = temp.path().join("custom-bin");
        std::fs::create_dir_all(&bin_dir).expect("create custom bin dir");

        let tool_name = if cfg!(windows) {
            "wae-mock-toolchain.exe"
        } else {
            "wae-mock-toolchain"
        };
        let tool_path = bin_dir.join(tool_name);
        std::fs::write(&tool_path, b"#!/bin/sh\necho ok\n").expect("write mock executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool_path, std::fs::Permissions::from_mode(0o755))
                .expect("mark executable");
        }

        let minimal_path = std::env::join_paths([PathBuf::from("/usr/bin"), PathBuf::from("/bin")])
            .expect("join minimal path");
        assert_eq!(
            resolve_executable_in(
                "wae-mock-toolchain",
                Some(minimal_path.as_os_str()),
                temp.path()
            ),
            None
        );

        let enriched_path = std::env::join_paths([
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            bin_dir.clone(),
        ])
        .expect("join enriched path");
        assert_eq!(
            resolve_executable_in(
                "wae-mock-toolchain",
                Some(enriched_path.as_os_str()),
                temp.path()
            ),
            Some(tool_path)
        );
    }
}
