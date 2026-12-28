use crate::{
    error::{codes, AppError, AppResult},
    process::{
        join_capped_output, read_capped_stream,
        reaper::{self, OUTPUT_LIMIT_BYTES},
    },
};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::HashMap,
    ffi::OsStr,
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
    time::{Duration, Instant},
};
use tempfile::TempDir;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

/// Time budget for a compile step. Cold `kotlinc` / large `javac` / first
/// `go build` / `swift` runs routinely exceed 30 s, so compilation gets its
/// own, longer budget; `RUN_TIMEOUT` only applies once the built binary
/// actually executes (review report P4).
const COMPILE_TIMEOUT: Duration = Duration::from_secs(120);
const RUN_TIMEOUT: Duration = Duration::from_secs(30);
/// Grace period for draining stdout/stderr after the child has exited. A
/// backgrounded grandchild (`node server.js &`, `nohup … &`) inherits the pipe
/// fds and keeps the read task from ever reaching EOF; without this bound
/// `process_run_code` would hang forever and leak a tokio task (wps_02 D-1).
const OUTPUT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CodeRunResult {
    pub success: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub command: String,
    #[cfg_attr(test, ts(type = "number"))]
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub error_code: Option<&'static str>,
}

#[derive(Debug, Clone)]
struct CommandSpec {
    executable: PathBuf,
    args: Vec<String>,
}

struct RunPlan {
    compile: Option<CommandSpec>,
    run: Vec<CommandSpec>,
}

struct CommandOutput {
    success: bool,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    error_code: Option<&'static str>,
}

enum ExecuteResult {
    Output(CommandOutput),
    Cancelled,
}

type ActiveWindowRuns = HashMap<String, Vec<(u64, CancellationToken)>>;

fn active_window_runs() -> &'static Mutex<ActiveWindowRuns> {
    static ACTIVE_RUNS: OnceLock<Mutex<ActiveWindowRuns>> = OnceLock::new();
    ACTIVE_RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_run_id() -> u64 {
    static NEXT_RUN_ID: AtomicU64 = AtomicU64::new(1);
    NEXT_RUN_ID.fetch_add(1, Ordering::Relaxed)
}

struct WindowRunGuard {
    window_label: String,
    run_id: u64,
}

impl Drop for WindowRunGuard {
    fn drop(&mut self) {
        let mut runs = active_window_runs().lock();
        if let Some(entries) = runs.get_mut(&self.window_label) {
            entries.retain(|(id, _)| *id != self.run_id);
            if entries.is_empty() {
                runs.remove(&self.window_label);
            }
        }
    }
}

fn register_window_run(window_label: &str) -> (CancellationToken, WindowRunGuard) {
    let run_id = next_run_id();
    let token = CancellationToken::new();
    active_window_runs()
        .lock()
        .entry(window_label.to_owned())
        .or_default()
        .push((run_id, token.clone()));
    let guard = WindowRunGuard {
        window_label: window_label.to_owned(),
        run_id,
    };
    (token, guard)
}

/// Cancels all in-flight code runs belonging to `window_label` without
/// affecting other windows. Returns the number of cancelled runs.
pub fn cancel_window(window_label: &str) -> usize {
    let cancelled = active_window_runs().lock().remove(window_label);
    let Some(entries) = cancelled else {
        return 0;
    };
    let count = entries.len();
    for (_, token) in entries {
        token.cancel();
    }
    count
}

fn cancelled_error() -> AppError {
    AppError::new(codes::CANCELLED, "Code execution was cancelled")
}

pub async fn run_file(file_path: &Path) -> AppResult<CodeRunResult> {
    let cancellation = CancellationToken::new();
    run_file_with_cancellation(file_path, &cancellation).await
}

pub async fn run_file_for_window(window_label: &str, file_path: &Path) -> AppResult<CodeRunResult> {
    let (cancellation, _guard) = register_window_run(window_label);
    run_file_with_cancellation(file_path, &cancellation).await
}

async fn run_file_with_cancellation(
    file_path: &Path,
    cancellation: &CancellationToken,
) -> AppResult<CodeRunResult> {
    if cancellation.is_cancelled() {
        return Err(cancelled_error());
    }
    let started = Instant::now();
    let metadata = tokio::fs::metadata(file_path).await?;
    if !metadata.is_file() {
        return Err(AppError::invalid("Code runner accepts files only"));
    }
    if metadata.len() > 10 * 1024 * 1024 {
        return Err(AppError::new(
            codes::FILE_TOO_LARGE,
            "Code runner source files are limited to 10 MiB",
        ));
    }
    let temp_dir = tempfile::tempdir()?;
    let Some(plan) = build_plan(file_path, &temp_dir).await? else {
        return Ok(unsupported(started));
    };
    if cancellation.is_cancelled() {
        return Err(cancelled_error());
    }
    let cwd = file_path
        .parent()
        .ok_or_else(|| AppError::invalid("Code file has no parent directory"))?;
    let mut display = Vec::new();
    let mut stdout = BoundedOutput::new(OUTPUT_LIMIT_BYTES);
    let mut stderr = BoundedOutput::new(OUTPUT_LIMIT_BYTES);

    if let Some(spec) = plan.compile {
        display.push(display_command(&spec));
        // Compilation uses the longer COMPILE_TIMEOUT budget; run steps below
        // use RUN_TIMEOUT.
        let result = match execute(&spec, cwd, COMPILE_TIMEOUT, cancellation).await {
            ExecuteResult::Output(output) => output,
            ExecuteResult::Cancelled => return Err(cancelled_error()),
        };
        if !result.success {
            // P9 note: this early return does NOT route stdout/stderr through
            // truncate_output(). Each stream was already capped individually by
            // read_capped_stream (per-stream drain limit), so moving the owned strings
            // directly avoids an extra copy while keeping error display intact.
            return Ok(CodeRunResult {
                success: false,
                exit_code: result.exit_code,
                stdout: result.stdout,
                stderr: result.stderr,
                command: display.join("\n"),
                duration_ms: started.elapsed().as_millis() as u64,
                error_code: result.error_code,
            });
        }
        stdout.append(result.stdout);
        stderr.append(result.stderr);
    }

    let mut last_missing = None;
    for spec in plan.run {
        if cancellation.is_cancelled() {
            return Err(cancelled_error());
        }
        display.push(display_command(&spec));
        let result = match execute(&spec, cwd, RUN_TIMEOUT, cancellation).await {
            ExecuteResult::Output(output) => output,
            ExecuteResult::Cancelled => return Err(cancelled_error()),
        };
        if result.error_code == Some("runtime-missing") {
            last_missing = Some(result);
            continue;
        }
        stdout.append(result.stdout);
        stderr.append(result.stderr);
        return Ok(CodeRunResult {
            success: result.success,
            exit_code: result.exit_code,
            stdout: stdout.into_string(),
            stderr: stderr.into_string(),
            command: display.join("\n"),
            duration_ms: started.elapsed().as_millis() as u64,
            error_code: result.error_code,
        });
    }

    let result = last_missing.unwrap_or(CommandOutput {
        success: false,
        exit_code: None,
        stdout: String::new(),
        stderr: "No runtime is configured for this file".into(),
        error_code: Some("runtime-missing"),
    });
    // Same truncation policy as the success path (wps_09 C-2): append directly
    // into the bounded buffer without allocating a temporary `format!` copy.
    stderr.append(result.stderr);
    Ok(CodeRunResult {
        success: false,
        exit_code: None,
        stdout: stdout.into_string(),
        stderr: stderr.into_string(),
        command: display.join("\n"),
        duration_ms: started.elapsed().as_millis() as u64,
        error_code: Some("runtime-missing"),
    })
}

/// Whether the runner can execute files with this (lowercased) extension on the
/// current platform. This is the union of every arm in [`build_plan`]; it backs
/// the open/executable-bit policy, which must not block scripts the product can
/// run (review report wps_09 A-1).
pub fn is_runner_supported_extension(extension: &str) -> bool {
    matches!(
        extension,
        "js" | "mjs"
            | "cjs"
            | "jsx"
            | "ts"
            | "tsx"
            | "py"
            | "pyw"
            | "c"
            | "cc"
            | "cpp"
            | "cxx"
            | "java"
            | "go"
            | "rs"
            | "kt"
            | "kts"
            | "swift"
            | "dart"
            | "rb"
            | "php"
            | "pl"
            | "pm"
            | "lua"
            | "r"
            | "jl"
            | "sh"
            | "bash"
            | "zsh"
            | "fish"
            | "ps1"
            | "bat"
            | "cmd"
    )
}

async fn build_plan(file: &Path, temp: &TempDir) -> AppResult<Option<RunPlan>> {
    let extension = file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    // Host grants use canonical paths. Some CLIs (including Node) cannot
    // accept a Windows verbatim drive path as a script argument.
    let source = crate::files::path_string(file)?;
    let output = temp.path().join(if cfg!(windows) {
        "program.exe"
    } else {
        "program"
    });
    let output = output.to_string_lossy().into_owned();

    let interpreted = |commands: &[(&str, &[&str])]| RunPlan {
        compile: None,
        run: commands
            .iter()
            .map(|(command, prefix)| spec(command, prefix.iter().copied().chain([source.as_str()])))
            .collect(),
    };
    let plan = match extension.as_str() {
        "js" | "mjs" | "cjs" => {
            interpreted(&[("node", &[]), ("bun", &["run"]), ("deno", &["run"])])
        }
        "jsx" | "ts" | "tsx" => {
            let compiled = temp.path().join("program.cjs");
            let compiled_string = compiled.to_string_lossy().into_owned();
            RunPlan {
                compile: Some(CommandSpec {
                    executable: bundled_esbuild_path(),
                    args: vec![
                        source,
                        "--bundle".into(),
                        "--platform=node".into(),
                        "--format=cjs".into(),
                        "--log-level=warning".into(),
                        format!("--outfile={compiled_string}"),
                    ],
                }),
                run: vec![spec("node", [compiled_string.as_str()])],
            }
        }
        "py" | "pyw" if cfg!(windows) => interpreted(&[("python", &[]), ("py", &["-3"])]),
        "py" | "pyw" => interpreted(&[("python3", &[]), ("python", &[])]),
        "c" => RunPlan {
            compile: Some(spec("gcc", [source.as_str(), "-o", output.as_str()])),
            run: vec![spec(output.as_str(), [])],
        },
        "cc" | "cpp" | "cxx" => RunPlan {
            compile: Some(spec(
                "g++",
                [source.as_str(), "-std=c++17", "-o", output.as_str()],
            )),
            run: vec![spec(output.as_str(), [])],
        },
        "java" => {
            let source_text = tokio::fs::read_to_string(file).await?;
            let class_name = file
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("Main");
            if !is_valid_java_identifier(class_name) {
                return Err(AppError::invalid(format!(
                    "Java file name is not a valid class identifier: {class_name}"
                )));
            }
            let package = java_package(&source_text);
            let qualified = package.map_or_else(
                || class_name.to_owned(),
                |package| format!("{package}.{class_name}"),
            );
            RunPlan {
                compile: Some(spec(
                    "javac",
                    [
                        "-encoding",
                        "UTF-8",
                        "-d",
                        temp.path().to_string_lossy().as_ref(),
                        source.as_str(),
                    ],
                )),
                run: vec![spec(
                    "java",
                    [
                        "-cp",
                        temp.path().to_string_lossy().as_ref(),
                        qualified.as_str(),
                    ],
                )],
            }
        }
        "go" => interpreted(&[("go", &["run"])]),
        "rs" => RunPlan {
            compile: Some(spec("rustc", [source.as_str(), "-o", output.as_str()])),
            run: vec![spec(output.as_str(), [])],
        },
        "kt" | "kts" => {
            let jar = temp
                .path()
                .join("program.jar")
                .to_string_lossy()
                .into_owned();
            RunPlan {
                compile: Some(spec(
                    "kotlinc",
                    [source.as_str(), "-include-runtime", "-d", jar.as_str()],
                )),
                run: vec![spec("java", ["-jar", jar.as_str()])],
            }
        }
        "swift" => interpreted(&[("swift", &[])]),
        "dart" => interpreted(&[("dart", &["run"])]),
        "rb" => interpreted(&[("ruby", &[])]),
        "php" => interpreted(&[("php", &[])]),
        "pl" | "pm" => interpreted(&[("perl", &[])]),
        "lua" => interpreted(&[("lua", &[])]),
        "r" => interpreted(&[("Rscript", &[])]),
        "jl" => interpreted(&[("julia", &[])]),
        "sh" | "bash" | "zsh" => interpreted(&[("bash", &[])]),
        "fish" => interpreted(&[("fish", &[])]),
        "ps1" if cfg!(windows) => interpreted(&[(
            "powershell.exe",
            &["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
        )]),
        "ps1" => interpreted(&[("pwsh", &["-NoProfile", "-File"])]),
        "bat" | "cmd" if cfg!(windows) => {
            validate_windows_batch_path(&source)?;
            interpreted(&[("cmd.exe", &["/d", "/c"])])
        }
        _ => return Ok(None),
    };
    Ok(Some(plan))
}

fn is_bare_command(path: &Path) -> bool {
    let mut components = path.components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

fn resolve_command_executable(command: &str) -> PathBuf {
    let path = Path::new(command);
    if is_bare_command(path) {
        super::dependencies::resolve_executable(command).unwrap_or_else(|| PathBuf::from(command))
    } else {
        PathBuf::from(command)
    }
}

#[cfg(test)]
fn resolve_command_executable_in(
    command: &str,
    search_path: Option<&OsStr>,
    cwd: &Path,
) -> PathBuf {
    let path = Path::new(command);
    if is_bare_command(path) {
        super::dependencies::resolve_executable_in(command, search_path, cwd)
            .unwrap_or_else(|| PathBuf::from(command))
    } else {
        PathBuf::from(command)
    }
}

fn spec<'a>(command: &str, args: impl IntoIterator<Item = &'a str>) -> CommandSpec {
    CommandSpec {
        executable: resolve_command_executable(command),
        args: args.into_iter().map(str::to_owned).collect(),
    }
}

pub(crate) fn bundled_esbuild_path() -> PathBuf {
    if let Some(path) = std::env::var_os("WAE_ESBUILD_PATH") {
        let candidate = PathBuf::from(path);
        // wps_01 N-11: an unverified override could redirect the sidecar/
        // debugger to any binary path. Honor it only when the target is a
        // file located inside the application's own directory tree, and log
        // the decision (same-user env injection is not a privilege boundary,
        // but the redirect must be both contained and visible in logs).
        if candidate.is_file() {
            match esbuild_override_is_contained(&candidate) {
                Ok(true) => {
                    log::info!("using WAE_ESBUILD_PATH override: {}", candidate.display());
                    return candidate;
                }
                Ok(false) => log::warn!(
                    "ignoring WAE_ESBUILD_PATH override because {} is outside the application directory",
                    candidate.display()
                ),
                Err(error) => log::warn!(
                    "ignoring WAE_ESBUILD_PATH override {} after path resolution failure: {error}",
                    candidate.display()
                ),
            }
        } else {
            log::warn!(
                "ignoring WAE_ESBUILD_PATH override because it is not a file: {}",
                candidate.display()
            );
        }
    }
    let file_name = if cfg!(windows) {
        "esbuild.exe"
    } else {
        "esbuild"
    };
    let executable = std::env::current_exe().ok();
    let candidates = executable
        .as_deref()
        .and_then(Path::parent)
        .into_iter()
        .flat_map(|directory| {
            [
                directory.join(file_name),
                directory.parent().unwrap_or(directory).join(file_name),
            ]
        })
        .collect::<Vec<_>>();
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from(file_name))
}

/// Whether the `WAE_ESBUILD_PATH` candidate resides in the application's own
/// directory tree (the executable's directory or its parent — the same two
/// roots searched by the bundled-path fallback below). wps_01 N-11.
fn esbuild_override_is_contained(candidate: &Path) -> std::io::Result<bool> {
    let executable = std::fs::canonicalize(std::env::current_exe()?)?;
    let Some(app_dir) = executable.parent() else {
        return Ok(false);
    };
    let roots = [
        app_dir.to_path_buf(),
        app_dir.parent().unwrap_or(app_dir).to_path_buf(),
    ];
    let candidate = std::fs::canonicalize(candidate)?;
    for root in roots {
        if candidate.starts_with(&root) {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn execute(
    spec: &CommandSpec,
    cwd: &Path,
    timeout: Duration,
    cancellation: &CancellationToken,
) -> ExecuteResult {
    execute_with_path(
        spec,
        cwd,
        timeout,
        super::env::enriched_path(),
        cancellation,
    )
    .await
}

async fn execute_with_path(
    spec: &CommandSpec,
    cwd: &Path,
    timeout: Duration,
    path_env: &OsStr,
    cancellation: &CancellationToken,
) -> ExecuteResult {
    if cancellation.is_cancelled() {
        return ExecuteResult::Cancelled;
    }
    let mut command = Command::new(&spec.executable);
    command
        .args(&spec.args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !path_env.is_empty() {
        command.env("PATH", path_env);
    }
    reaper::configure_process_group(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return ExecuteResult::Output(CommandOutput {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: format!("Runtime not found: {}", spec.executable.display()),
                error_code: Some("runtime-missing"),
            });
        }
        Err(error) => {
            return ExecuteResult::Output(CommandOutput {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: error.to_string(),
                error_code: Some("failed"),
            });
        }
    };
    let pid = child.id();
    reaper::bind_tokio_child(&child);
    let stdout_task = child
        .stdout
        .take()
        .map(|stream| tokio::spawn(read_capped_stream(stream, OUTPUT_LIMIT_BYTES)));
    let stderr_task = child
        .stderr
        .take()
        .map(|stream| tokio::spawn(read_capped_stream(stream, OUTPUT_LIMIT_BYTES)));
    let wait_result = tokio::select! {
        biased;
        _ = cancellation.cancelled() => {
            reaper::terminate_process_tree(pid).await;
            let _ = child.kill().await;
            let _ = child.wait().await;
            if let Some(task) = stdout_task {
                task.abort();
            }
            if let Some(task) = stderr_task {
                task.abort();
            }
            return ExecuteResult::Cancelled;
        }
        result = tokio::time::timeout(timeout, child.wait()) => result,
    };
    let status = match wait_result {
        Ok(Ok(status)) => Some(status),
        Ok(Err(error)) => {
            reaper::terminate_process_tree(pid).await;
            let _ = child.kill().await;
            // P3: drain the zombie on error branches too, not just on timeout.
            let _ = child.wait().await;
            return ExecuteResult::Output(
                output_from_tasks(
                    stdout_task,
                    stderr_task,
                    None,
                    Some(error.to_string()),
                    "failed",
                )
                .await,
            );
        }
        Err(_) => {
            reaper::terminate_process_tree(pid).await;
            let _ = child.kill().await;
            let _ = child.wait().await;
            return ExecuteResult::Output(
                output_from_tasks(
                    stdout_task,
                    stderr_task,
                    None,
                    Some(format!(
                        "Process timed out after {} seconds",
                        timeout.as_secs()
                    )),
                    "timeout",
                )
                .await,
            );
        }
    };
    ExecuteResult::Output(
        output_from_tasks(
            stdout_task,
            stderr_task,
            status.and_then(|value| value.code()),
            None,
            "failed",
        )
        .await,
    )
}

async fn output_from_tasks(
    stdout_task: Option<tokio::task::JoinHandle<(Vec<u8>, bool)>>,
    stderr_task: Option<tokio::task::JoinHandle<(Vec<u8>, bool)>>,
    exit_code: Option<i32>,
    extra_error: Option<String>,
    failure_code: &'static str,
) -> CommandOutput {
    let (stdout, stdout_truncated) = join_capped_output(stdout_task, OUTPUT_DRAIN_TIMEOUT).await;
    let (stderr, stderr_truncated) = join_capped_output(stderr_task, OUTPUT_DRAIN_TIMEOUT).await;
    let mut stderr = String::from_utf8_lossy(&stderr).into_owned();
    let has_extra_error = extra_error.is_some();
    if let Some(extra) = extra_error {
        if !stderr.is_empty() {
            stderr.push('\n');
        }
        stderr.push_str(&extra);
    }
    if stdout_truncated || stderr_truncated {
        append_truncation_notice(&mut stderr);
    }
    let success = exit_code == Some(0) && !has_extra_error;
    CommandOutput {
        success,
        exit_code,
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr,
        error_code: (!success).then_some(failure_code),
    }
}

fn display_command(spec: &CommandSpec) -> String {
    std::iter::once(spec.executable.to_string_lossy().into_owned())
        .chain(spec.args.iter().cloned())
        .map(|argument| {
            if argument.chars().any(char::is_whitespace) {
                format!("\"{}\"", argument.replace('"', "\\\""))
            } else {
                argument
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn validate_windows_batch_path(path: &str) -> AppResult<()> {
    if let Some(ch) = path.chars().find(|ch| {
        matches!(
            ch,
            '&' | '|' | '^' | '%' | '!' | '<' | '>' | '(' | ')' | '"' | ';' | '\r' | '\n' | '\0'
        ) || ch.is_control()
    }) {
        return Err(AppError::invalid(format!(
            "Windows batch script path contains disallowed character: {ch:?}"
        )));
    }
    Ok(())
}

fn is_valid_java_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_' || first == '$')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

fn is_valid_java_package(value: &str) -> bool {
    !value.is_empty() && value.split('.').all(is_valid_java_identifier)
}

fn skip_java_ws_and_comments(source: &str, mut idx: usize) -> usize {
    let bytes = source.as_bytes();
    loop {
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if source[idx..].starts_with("//") {
            idx += 2;
            if let Some(newline) = source[idx..].find(['\n', '\r']) {
                idx += newline + 1;
            } else {
                return bytes.len();
            }
        } else if source[idx..].starts_with("/*") {
            idx += 2;
            if let Some(end) = source[idx..].find("*/") {
                idx += end + 2;
            } else {
                return bytes.len();
            }
        } else {
            return idx;
        }
    }
}

fn java_package(source: &str) -> Option<&str> {
    let mut idx = 0;
    if source.starts_with('\u{feff}') {
        idx += '\u{feff}'.len_utf8();
    }
    idx = skip_java_ws_and_comments(source, idx);
    if !source[idx..].starts_with("package") {
        return None;
    }
    idx += "package".len();
    let after_keyword = skip_java_ws_and_comments(source, idx);
    if after_keyword == idx {
        return None;
    }
    idx = after_keyword;
    let mut end = idx;
    for (offset, ch) in source[idx..].char_indices() {
        let pos = idx + offset;
        if ch.is_ascii_whitespace()
            || ch == ';'
            || source[pos..].starts_with("//")
            || source[pos..].starts_with("/*")
        {
            break;
        }
        end = pos + ch.len_utf8();
    }
    let candidate = &source[idx..end];
    let after_name = skip_java_ws_and_comments(source, end);
    if !source[after_name..].starts_with(';') {
        return None;
    }
    is_valid_java_package(candidate).then_some(candidate)
}

struct BoundedOutput {
    buffer: String,
    truncated: bool,
    limit: usize,
}

impl BoundedOutput {
    fn new(limit: usize) -> Self {
        Self {
            buffer: String::new(),
            truncated: false,
            limit,
        }
    }

    fn append(&mut self, incoming: String) {
        if incoming.is_empty() || self.truncated {
            return;
        }
        if self.buffer.is_empty() {
            if incoming.len() <= self.limit {
                self.buffer = incoming;
            } else {
                self.buffer = truncate_to_limit(incoming, self.limit);
                self.truncated = true;
            }
            return;
        }
        let remaining = self.limit.saturating_sub(self.buffer.len());
        if incoming.len() <= remaining {
            self.buffer.push_str(&incoming);
        } else {
            let mut kept = remaining;
            while !incoming.is_char_boundary(kept) {
                kept -= 1;
            }
            self.buffer.push_str(&incoming[..kept]);
            append_truncation_notice(&mut self.buffer);
            self.truncated = true;
        }
    }

    fn into_string(self) -> String {
        self.buffer
    }
}

fn append_truncation_notice(target: &mut String) {
    use std::fmt::Write as _;
    let _ = write!(
        target,
        "\n[output truncated at {} MiB]",
        OUTPUT_LIMIT_BYTES / (1024 * 1024)
    );
}

/// Truncate merged output to `limit` bytes. `String::truncate` panics
/// when the cut lands inside a multi-byte UTF-8 sequence (Chinese output hits
/// 4 MiB constantly), so walk back to the nearest char boundary first
/// (review report P5).
fn truncate_to_limit(mut value: String, limit: usize) -> String {
    if value.len() <= limit {
        return value;
    }
    let mut kept = limit;
    while !value.is_char_boundary(kept) {
        kept -= 1;
    }
    value.truncate(kept);
    append_truncation_notice(&mut value);
    value
}

fn unsupported(started: Instant) -> CodeRunResult {
    CodeRunResult {
        success: false,
        exit_code: None,
        stdout: String::new(),
        stderr: "This file type does not have a configured runner".into(),
        command: String::new(),
        duration_ms: started.elapsed().as_millis() as u64,
        error_code: Some("unsupported"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn granted_javascript_uses_the_runner_compatible_path() -> AppResult<()> {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("工程 42.js");
        std::fs::write(&source, "console.log(42)")?;
        let canonical = std::fs::canonicalize(&source)?;
        let plan = build_plan(&canonical, &directory)
            .await?
            .expect("JS run plan");
        let argument = Path::new(&plan.run[0].args[0]);
        assert_eq!(argument, dunce::simplified(&canonical));
        assert_eq!(std::fs::canonicalize(argument)?, canonical);
        Ok(())
    }

    #[test]
    fn parses_java_package() {
        assert_eq!(
            java_package("package com.example;\nclass Main {}"),
            Some("com.example")
        );
        assert_eq!(java_package("class Main {}"), None);
    }

    #[test]
    fn java_package_skips_comments_and_validates_identifiers() {
        assert_eq!(
            java_package("/*\npackage -version;\n*/\nclass Main {}"),
            None
        );
        assert_eq!(
            java_package("/*\npackage @example_argfile;\n*/\nclass Main {}"),
            None
        );
        assert_eq!(
            java_package("/*\npackage -XX:+PrintFlagsFinal;\n*/\nclass Main {}"),
            None
        );
        assert_eq!(java_package("// package -version;\nclass Main {}"), None);
        assert_eq!(java_package("package -version;\nclass Main {}"), None);
        assert_eq!(
            java_package("package @example_argfile;\nclass Main {}"),
            None
        );
        assert_eq!(
            java_package("package -XX:+PrintFlagsFinal;\nclass Main {}"),
            None
        );
        assert_eq!(java_package("package com..example;\nclass Main {}"), None);
        assert_eq!(java_package("package 123.example;\nclass Main {}"), None);
        assert_eq!(
            java_package(
                "/* license header\n * package -version;\n */\n// header comment\npackage com.example; // trailing\nclass Main {}"
            ),
            Some("com.example")
        );
        assert_eq!(
            java_package("/* inline */ package /* mid */ com._example.$pkg /* end */ ;"),
            Some("com._example.$pkg")
        );
    }

    #[test]
    fn validates_windows_batch_paths() {
        for valid in [
            r"C:\workspace\my script.bat",
            r"D:\projects\tools\run_build.cmd",
            r"C:\workspace\工程 42.bat",
        ] {
            assert!(
                validate_windows_batch_path(valid).is_ok(),
                "expected valid Windows batch path to pass: {valid}"
            );
        }

        for forbidden in [
            '&', '|', '^', '%', '!', '<', '>', '(', ')', '"', ';', '\r', '\n', '\0',
        ] {
            let path = format!(r"C:\workspace\run{forbidden}calc.bat");
            let err = validate_windows_batch_path(&path)
                .expect_err(&format!("expected metacharacter {forbidden:?} to fail"));
            assert_eq!(err.code, codes::INVALID_ARGUMENT);
        }
    }

    #[tokio::test]
    async fn java_build_plan_validates_class_and_package_names() -> AppResult<()> {
        let directory = tempfile::tempdir()?;

        let valid_source = directory.path().join("Main.java");
        std::fs::write(
            &valid_source,
            "/* license\npackage -version;\n*/\n// header\npackage com.example;\npublic class Main {}\n",
        )?;
        let plan = build_plan(&valid_source, &directory)
            .await?
            .expect("Java run plan");
        assert_eq!(
            plan.run[0].args.last().map(String::as_str),
            Some("com.example.Main")
        );

        for invalid_name in [
            "-version.java",
            "@example_argfile.java",
            "123Main.java",
            "my-class.java",
        ] {
            let invalid_source = directory.path().join(invalid_name);
            std::fs::write(&invalid_source, "public class Main {}\n")?;
            let err = build_plan(&invalid_source, &directory)
                .await
                .err()
                .expect("invalid Java file stem should be rejected");
            assert_eq!(err.code, codes::INVALID_ARGUMENT);
        }

        Ok(())
    }

    #[test]
    fn sidecar_path_uses_platform_executable_name() {
        let path = bundled_esbuild_path();
        let file_name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default();
        assert_eq!(
            file_name,
            if cfg!(windows) {
                "esbuild.exe"
            } else {
                "esbuild"
            }
        );
    }

    #[test]
    fn truncate_never_cuts_inside_a_multibyte_character() {
        // '中' is 3 bytes; limits 2 and 3 must walk back to the 1-byte boundary
        // instead of panicking like `String::truncate` would.
        let mut input = String::from("a");
        input.push('中');
        input.push('中');
        input.push('中');
        for limit in 1..=input.len() {
            let out = truncate_to_limit(input.clone(), limit);
            assert!(std::str::from_utf8(out.as_bytes()).is_ok());
        }
    }

    #[test]
    fn bounded_output_moves_first_chunk_and_caps_merged_output() {
        let first = "hello ".to_owned();
        let first_ptr = first.as_ptr();
        let mut out = BoundedOutput::new(10);
        out.append(first);
        // First chunk within limit is moved directly without reallocating/copying.
        assert_eq!(out.buffer.as_ptr(), first_ptr);

        // Appending a second chunk that crosses the limit inside a 3-byte UTF-8
        // character ('中') must walk back to a valid char boundary and append
        // the truncation notice once.
        out.append("中中中".to_owned());
        out.append("ignored-after-truncation".to_owned());
        let merged = out.into_string();
        assert!(merged.starts_with("hello 中\n[output truncated at "));
        assert!(!merged.contains("ignored-after-truncation"));
        assert!(std::str::from_utf8(merged.as_bytes()).is_ok());
    }

    #[test]
    fn bounded_output_enforces_output_limit_bytes_across_compile_and_run() {
        let half = OUTPUT_LIMIT_BYTES / 2 + 1024;
        let mut out = BoundedOutput::new(OUTPUT_LIMIT_BYTES);
        out.append("a".repeat(half));
        out.append("b".repeat(half));
        let merged = out.into_string();
        let notice = format!(
            "\n[output truncated at {} MiB]",
            OUTPUT_LIMIT_BYTES / (1024 * 1024)
        );
        assert!(merged.ends_with(&notice));
        assert_eq!(merged.len() - notice.len(), OUTPUT_LIMIT_BYTES);
    }

    #[test]
    fn resolve_command_executable_only_resolves_bare_commands() {
        let temp = tempfile::tempdir().expect("temporary directory");
        let bin_dir = temp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).expect("create bin dir");

        let tool_name = if cfg!(windows) {
            "wae-runner-tool.exe"
        } else {
            "wae-runner-tool"
        };
        let tool_path = bin_dir.join(tool_name);
        std::fs::write(&tool_path, b"#!/bin/sh\necho ok\n").expect("write mock tool");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool_path, std::fs::Permissions::from_mode(0o755))
                .expect("mark executable");
        }

        let search_path = std::env::join_paths([&bin_dir]).expect("join search path");
        assert_eq!(
            resolve_command_executable_in(
                "wae-runner-tool",
                Some(search_path.as_os_str()),
                temp.path()
            ),
            tool_path
        );

        let absolute = temp.path().join("program");
        assert_eq!(
            resolve_command_executable_in(
                &absolute.to_string_lossy(),
                Some(search_path.as_os_str()),
                temp.path()
            ),
            absolute
        );

        let relative_with_sep = if cfg!(windows) {
            r".\wae-runner-tool"
        } else {
            "./wae-runner-tool"
        };
        assert_eq!(
            resolve_command_executable_in(
                relative_with_sep,
                Some(search_path.as_os_str()),
                temp.path()
            ),
            PathBuf::from(relative_with_sep)
        );

        assert_eq!(
            resolve_command_executable_in(
                "wae-nonexistent-runtime-xyz",
                Some(search_path.as_os_str()),
                temp.path()
            ),
            PathBuf::from("wae-nonexistent-runtime-xyz")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn execute_with_path_propagates_enriched_path_to_child_process() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().expect("temporary directory");
        let bin_dir = temp.path().join("extra-bin");
        std::fs::create_dir_all(&bin_dir).expect("create extra bin dir");

        let helper = bin_dir.join("wae-child-helper");
        std::fs::write(&helper, b"#!/bin/sh\necho child-helper-ok\n").expect("write helper script");
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755))
            .expect("chmod helper");

        let enriched_path = std::env::join_paths([
            bin_dir.clone(),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ])
        .expect("join enriched path");

        let command_spec = CommandSpec {
            executable: PathBuf::from("/bin/sh"),
            args: vec!["-c".to_owned(), "wae-child-helper".to_owned()],
        };
        let cancellation = CancellationToken::new();
        let ExecuteResult::Output(output) = execute_with_path(
            &command_spec,
            temp.path(),
            Duration::from_secs(5),
            enriched_path.as_os_str(),
            &cancellation,
        )
        .await
        else {
            panic!("expected command output without cancellation");
        };
        assert!(
            output.success,
            "expected child to find helper via injected PATH, stderr: {}",
            output.stderr
        );
        assert_eq!(output.stdout.trim(), "child-helper-ok");
    }

    #[tokio::test]
    async fn cancel_window_terminates_only_target_window_run() {
        let temp = tempfile::tempdir().expect("temporary directory");
        let target_marker = temp.path().join("target-started");
        let other_marker = temp.path().join("other-started");
        let target_script = temp.path().join("target.js");
        let other_script = temp.path().join("other.js");

        std::fs::write(
            &target_script,
            format!(
                "const fs = require('fs');\nfs.writeFileSync({}, 'started');\nsetTimeout(() => {{}}, 30000);\n",
                serde_json::to_string(&target_marker.to_string_lossy().as_ref()).unwrap()
            ),
        )
        .expect("write target script");
        std::fs::write(
            &other_script,
            format!(
                "const fs = require('fs');\nfs.writeFileSync({}, 'started');\nsetTimeout(() => {{ console.log('other-done'); }}, 250);\n",
                serde_json::to_string(&other_marker.to_string_lossy().as_ref()).unwrap()
            ),
        )
        .expect("write other script");

        let target_window = "runner-test-cancel-target";
        let other_window = "runner-test-cancel-other";

        let target_handle = tokio::spawn({
            let path = target_script.clone();
            async move { run_file_for_window(target_window, &path).await }
        });
        let other_handle = tokio::spawn({
            let path = other_script.clone();
            async move { run_file_for_window(other_window, &path).await }
        });

        let wait_for_markers = tokio::time::timeout(Duration::from_secs(5), async {
            while !target_marker.exists() || !other_marker.exists() {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await;
        assert!(
            wait_for_markers.is_ok(),
            "child scripts did not start in time"
        );

        assert_eq!(cancel_window(target_window), 1);

        let target_result = tokio::time::timeout(Duration::from_secs(5), target_handle)
            .await
            .expect("cancelled target run should exit promptly")
            .expect("target task should not panic");
        let err = target_result.expect_err("cancelled target run should return an error");
        assert_eq!(err.code, codes::CANCELLED);

        let other_result = tokio::time::timeout(Duration::from_secs(5), other_handle)
            .await
            .expect("other window run should finish normally")
            .expect("other task should not panic")
            .expect("other window run should succeed");
        assert!(other_result.success);
        assert_eq!(other_result.stdout.trim(), "other-done");

        let runs = active_window_runs().lock();
        assert!(!runs.contains_key(target_window));
        assert!(!runs.contains_key(other_window));
    }
}
