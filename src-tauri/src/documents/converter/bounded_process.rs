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

    let deadline = tokio::time::sleep_until(Instant::now() + timeout);
    tokio::pin!(deadline);
    let mut output_monitor = tokio::time::interval(Duration::from_millis(200));
    output_monitor.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let (status, timed_out, output_limit_bytes) = loop {
        tokio::select! {
            status = child.wait() => break (Some(status?), false, None),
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
        reaper::terminate_process_tree(pid).await;
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    let stdout = join_capture(stdout_task).await;
    let stderr = join_capture(stderr_task).await;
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

async fn join_capture(task: Option<JoinHandle<CapturedOutput>>) -> CapturedOutput {
    let Some(mut task) = task else {
        return CapturedOutput::default();
    };
    match tokio::time::timeout(OUTPUT_DRAIN_TIMEOUT, &mut task).await {
        Ok(Ok(output)) => output,
        Ok(Err(_)) => CapturedOutput::default(),
        Err(_) => {
            task.abort();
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
