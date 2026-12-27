use super::*;

pub(super) async fn validate_source(path: &Path) -> AppResult<()> {
    let metadata = tokio::fs::metadata(path).await?;
    if !metadata.is_file() {
        return Err(AppError::invalid("Document source must be a regular file"));
    }
    if metadata.len() > MAX_DOCUMENT_INPUT_BYTES {
        return Err(file_too_large_error("input", metadata.len()));
    }
    Ok(())
}

pub(super) async fn read_limited(path: &Path, stage: &str) -> AppResult<Vec<u8>> {
    let metadata = tokio::fs::metadata(path).await?;
    if !metadata.is_file() {
        return Err(AppError::invalid(
            "Document path must point to a regular file",
        ));
    }
    if metadata.len() > MAX_DOCUMENT_INPUT_BYTES {
        return Err(file_too_large_error(stage, metadata.len()));
    }

    let file = tokio::fs::File::open(path).await?;
    let mut data = Vec::with_capacity(metadata.len().min(MAX_DOCUMENT_INPUT_BYTES) as usize);
    file.take(MAX_DOCUMENT_INPUT_BYTES + 1)
        .read_to_end(&mut data)
        .await?;
    if data.len() as u64 > MAX_DOCUMENT_INPUT_BYTES {
        return Err(file_too_large_error(stage, data.len() as u64));
    }
    Ok(data)
}

fn file_too_large_error(stage: &str, actual_bytes: u64) -> AppError {
    AppError::new(
        crate::error::codes::FILE_TOO_LARGE,
        "Document exceeds the 100 MiB processing limit",
    )
    .with_details(json!({
        "stage": stage,
        "actualBytes": actual_bytes,
        "limitBytes": MAX_DOCUMENT_INPUT_BYTES,
    }))
}

pub(super) fn looks_like_ooxml(data: &[u8]) -> bool {
    data.starts_with(b"PK\x03\x04") || data.starts_with(b"PK\x05\x06")
}

pub(super) async fn run_process(
    executable: &Path,
    args: &[OsString],
    timeout: Duration,
    output_path: Option<&Path>,
) -> std::io::Result<ProcessResult> {
    let mut command = Command::new(executable);
    command.args(args);
    run_bounded_command(command, timeout, output_path).await
}

/// RAII guard that ensures an active converter subprocess tree and its pipe
/// reader tasks are terminated if `run_bounded_command` is cancelled or dropped
/// mid-flight.
struct BoundedProcessGuard {
    child: Option<tokio::process::Child>,
    pid: Option<u32>,
    stdout_task: Option<JoinHandle<CapturedOutput>>,
    stderr_task: Option<JoinHandle<CapturedOutput>>,
    active: bool,
}

impl BoundedProcessGuard {
    fn new(
        child: tokio::process::Child,
        pid: Option<u32>,
        stdout_task: Option<JoinHandle<CapturedOutput>>,
        stderr_task: Option<JoinHandle<CapturedOutput>>,
    ) -> Self {
        Self {
            child: Some(child),
            pid,
            stdout_task,
            stderr_task,
            active: true,
        }
    }

    fn child_mut(&mut self) -> &mut tokio::process::Child {
        self.child
            .as_mut()
            .expect("bounded process child still owned while armed")
    }

    fn mark_child_reaped(&mut self) {
        self.pid = None;
        self.child = None;
    }

    async fn terminate_and_reap_child(&mut self) {
        reaper::terminate_process_tree(self.pid).await;
        self.pid = None;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    async fn join_stdout(&mut self) -> CapturedOutput {
        join_capture(&mut self.stdout_task).await
    }

    async fn join_stderr(&mut self) -> CapturedOutput {
        join_capture(&mut self.stderr_task).await
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for BoundedProcessGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Some(pid) = self.pid.take() {
            reaper::terminate_process_tree_sync(Some(pid));
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
            let _ = child.try_wait();
        }
        if let Some(task) = self.stdout_task.take() {
            task.abort();
        }
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
    }
}

async fn run_bounded_command(
    mut command: Command,
    timeout: Duration,
    output_path: Option<&Path>,
) -> std::io::Result<ProcessResult> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    reaper::configure_process_group(&mut command);
    let mut child = command.spawn()?;
    let pid = child.id();
    reaper::bind_tokio_child(&child);
    let stdout_task = child
        .stdout
        .take()
        .map(|stream| tokio::spawn(read_capped(stream)));
    let stderr_task = child
        .stderr
        .take()
        .map(|stream| tokio::spawn(read_capped(stream)));

    let mut guard = BoundedProcessGuard::new(child, pid, stdout_task, stderr_task);

    let deadline = tokio::time::sleep_until(Instant::now() + timeout);
    tokio::pin!(deadline);
    let mut output_monitor = tokio::time::interval(Duration::from_millis(200));
    output_monitor.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let (status, timed_out, output_limit_bytes) = loop {
        tokio::select! {
            status = guard.child_mut().wait() => {
                let status = status?;
                guard.mark_child_reaped();
                break (Some(status), false, None);
            }
            _ = &mut deadline => break (None, true, None),
            _ = output_monitor.tick(), if output_path.is_some() => {
                if let Some(length) = output_path
                    .and_then(|path| std::fs::metadata(path).ok())
                    .map(|metadata| metadata.len())
                    .filter(|length| *length > MAX_DOCUMENT_INPUT_BYTES)
                {
                    break (None, false, Some(length));
                }
            }
        }
    };
    if timed_out || output_limit_bytes.is_some() {
        guard.terminate_and_reap_child().await;
    }
    let stdout = guard.join_stdout().await;
    let stderr = guard.join_stderr().await;
    guard.disarm();
    Ok(ProcessResult {
        status,
        stdout,
        stderr,
        timed_out,
        output_limit_bytes,
    })
}

pub(super) async fn read_capped<R: AsyncRead + Unpin>(mut reader: R) -> CapturedOutput {
    let mut output = CapturedOutput::default();
    let mut buffer = [0_u8; 8192];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                let remaining = MAX_DIAGNOSTIC_BYTES.saturating_sub(output.bytes.len());
                output
                    .bytes
                    .extend_from_slice(&buffer[..count.min(remaining)]);
                output.truncated |= count > remaining;
            }
        }
    }
    output
}

async fn join_capture(task: &mut Option<JoinHandle<CapturedOutput>>) -> CapturedOutput {
    let Some(handle) = task.as_mut() else {
        return CapturedOutput::default();
    };
    match tokio::time::timeout(OUTPUT_DRAIN_TIMEOUT, handle).await {
        Ok(Ok(output)) => {
            *task = None;
            output
        }
        Ok(Err(_)) => {
            *task = None;
            CapturedOutput::default()
        }
        Err(_) => {
            if let Some(handle) = task.take() {
                handle.abort();
            }
            CapturedOutput {
                bytes: Vec::new(),
                truncated: true,
            }
        }
    }
}

pub(super) async fn command_version(executable: &Path, args: &[OsString]) -> Option<String> {
    let mut command = Command::new(executable);
    command.args(args);
    read_command_version(command).await
}

pub(super) async fn read_command_version(command: Command) -> Option<String> {
    let result = match run_bounded_command(command, Duration::from_secs(3), None).await {
        Ok(result) => result,
        Err(error) => {
            log::debug!("Converter version probe could not start: {error}");
            return None;
        }
    };
    if result.timed_out || !result.status.is_some_and(|status| status.success()) {
        return None;
    }
    let text = if result.stdout.bytes.is_empty() {
        result.stderr.text()
    } else {
        result.stdout.text()
    };
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(240).collect())
}

pub(super) fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

pub(super) fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[cfg(unix)]
    fn process_is_alive(pid: u32) -> bool {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        let result = unsafe { libc::kill(pid, 0) };
        if result == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    #[tokio::test]
    async fn dropping_armed_guard_aborts_stdout_and_stderr_tasks() {
        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let stdout_aborted = Arc::new(AtomicBool::new(false));
        let stderr_aborted = Arc::new(AtomicBool::new(false));
        let stdout_flag = DropFlag(Arc::clone(&stdout_aborted));
        let stderr_flag = DropFlag(Arc::clone(&stderr_aborted));

        let stdout_task = tokio::spawn(async move {
            let _flag = stdout_flag;
            std::future::pending::<CapturedOutput>().await
        });
        let stderr_task = tokio::spawn(async move {
            let _flag = stderr_flag;
            std::future::pending::<CapturedOutput>().await
        });

        let guard = BoundedProcessGuard {
            child: None,
            pid: None,
            stdout_task: Some(stdout_task),
            stderr_task: Some(stderr_task),
            active: true,
        };
        drop(guard);

        let deadline = Instant::now() + Duration::from_secs(2);
        while (!stdout_aborted.load(Ordering::SeqCst) || !stderr_aborted.load(Ordering::SeqCst))
            && Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        assert!(
            stdout_aborted.load(Ordering::SeqCst),
            "stdout_task was not aborted when BoundedProcessGuard was dropped"
        );
        assert!(
            stderr_aborted.load(Ordering::SeqCst),
            "stderr_task was not aborted when BoundedProcessGuard was dropped"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_run_bounded_command_terminates_process_group_including_grandchild() {
        let temp = tempfile::tempdir().unwrap();
        let child_pid_file = temp.path().join("child.pid");
        let grandchild_pid_file = temp.path().join("grandchild.pid");

        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg(
                "echo $$ > \"$CHILD_PID_FILE\"; sleep 30 & gc=$!; echo \"$gc\" > \"$GRANDCHILD_PID_FILE\"; wait \"$gc\"",
            )
            .env("CHILD_PID_FILE", &child_pid_file)
            .env("GRANDCHILD_PID_FILE", &grandchild_pid_file);

        let handle = tokio::spawn(async move {
            run_bounded_command(command, Duration::from_secs(30), None).await
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        while (!child_pid_file.exists() || !grandchild_pid_file.exists())
            && Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(child_pid_file.exists(), "child process did not start");
        assert!(
            grandchild_pid_file.exists(),
            "grandchild process did not start"
        );

        let child_pid: u32 = std::fs::read_to_string(&child_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let grandchild_pid: u32 = std::fs::read_to_string(&grandchild_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(
            process_is_alive(child_pid),
            "child should be alive before drop"
        );
        assert!(
            process_is_alive(grandchild_pid),
            "grandchild should be alive before drop"
        );

        handle.abort();
        let _ = handle.await;

        let reap_deadline = Instant::now() + Duration::from_secs(2);
        while (process_is_alive(child_pid) || process_is_alive(grandchild_pid))
            && Instant::now() < reap_deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        assert!(
            !process_is_alive(child_pid),
            "child pid {child_pid} survived run_bounded_command drop"
        );
        assert!(
            !process_is_alive(grandchild_pid),
            "grandchild pid {grandchild_pid} in process group survived run_bounded_command drop"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_bounded_command_normal_completion_and_timeout_regression() {
        let mut ok_command = Command::new("sh");
        ok_command
            .arg("-c")
            .arg("printf 'hello-stdout'; printf 'hello-stderr' >&2");
        let ok_result = run_bounded_command(ok_command, Duration::from_secs(5), None)
            .await
            .unwrap();
        assert!(!ok_result.timed_out);
        assert!(ok_result.output_limit_bytes.is_none());
        assert!(ok_result.status.is_some_and(|status| status.success()));
        assert_eq!(ok_result.stdout.text(), "hello-stdout");
        assert_eq!(ok_result.stderr.text(), "hello-stderr");

        let mut slow_command = Command::new("sh");
        slow_command.arg("-c").arg("sleep 30");
        let timeout_result = run_bounded_command(slow_command, Duration::from_millis(80), None)
            .await
            .unwrap();
        assert!(timeout_result.timed_out);
        assert!(timeout_result.status.is_none());
    }
}
