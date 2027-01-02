use std::{
    ffi::OsString,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::AtomicBool,
    time::Duration,
};

use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::{
    agents::provider,
    error::{codes, AppError, AppResult},
    process::{join_capped_output, read_capped_stream, reaper},
};

use super::{truncate_chars, MAX_ATTACHMENT_CHARS_PER_FILE, MAX_ATTACHMENT_EXTRACTION_TIME};

pub(crate) const PDF_WORKER_FLAG: &str = "--wae-pdf-extract-worker";
pub(crate) const PDF_WORKER_PATH_FLAG: &str = "--wae-pdf-path";
pub(crate) const PDF_WORKER_PAGES_FLAG: &str = "--wae-pdf-pages";
pub(crate) const PDF_WORKER_START_PAGE_FLAG: &str = "--wae-pdf-start-page";
pub(crate) const PDF_WORKER_END_PAGE_FLAG: &str = "--wae-pdf-end-page";
pub(crate) const PDF_WORKER_SEARCH_FLAG: &str = "--wae-pdf-search";

/// Upper bound on worker stdout bytes read by the host process.
///
/// The worker truncates extracted text to `MAX_ATTACHMENT_CHARS_PER_FILE + 1`
/// Unicode scalar values so `format_attachment_body` preserves exact
/// `status="truncated"` detection. Each UTF-8 scalar value is at most 4 bytes,
/// so `(MAX_ATTACHMENT_CHARS_PER_FILE + 1) * 4` bytes is the exact worst-case
/// payload for valid worker output while keeping host memory strictly bounded.
const MAX_PDF_WORKER_STDOUT_BYTES: usize = (MAX_ATTACHMENT_CHARS_PER_FILE + 1) * 4;
const MAX_PDF_WORKER_PAGES_CHARS: usize = 256 * 1024;
const MAX_PDF_WORKER_PAGES_STDOUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_PDF_WORKER_STDERR_BYTES: usize = 16 * 1024;
/// Grace period for draining stdout/stderr after the worker process exits.
const PDF_WORKER_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Entrypoint invoked early in `office_agentic_lib::run()` before Tauri
/// initialization. Returns `Ok(true)` when the current process ran in PDF
/// worker mode and should exit immediately, or `Ok(false)` for normal app boot.
pub(crate) fn run_pdf_worker_from_process() -> AppResult<bool> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    let stdout = std::io::stdout();
    let mut handle = stdout.lock();
    run_pdf_worker_from_args(&args, &mut handle)
}

fn run_pdf_worker_from_args<W: Write>(args: &[OsString], stdout: &mut W) -> AppResult<bool> {
    if !args.iter().any(|argument| argument == PDF_WORKER_FLAG) {
        return Ok(false);
    }
    let pdf_path = required_worker_value(args, PDF_WORKER_PATH_FLAG)?;
    let pages_mode = args
        .iter()
        .any(|argument| argument == PDF_WORKER_PAGES_FLAG);
    let start_page = optional_worker_u32(args, PDF_WORKER_START_PAGE_FLAG)?;
    let end_page = optional_worker_u32(args, PDF_WORKER_END_PAGE_FLAG)?;
    let search = optional_worker_string(args, PDF_WORKER_SEARCH_FLAG)?;

    if pages_mode {
        let parsed = super::attachments::extract_pdf_pages_structured(
            Path::new(&pdf_path),
            start_page,
            end_page,
            search.as_deref(),
            MAX_PDF_WORKER_PAGES_CHARS,
            &AtomicBool::new(false),
        )?;
        let encoded = encode_pdf_pages_within_budget(parsed, MAX_PDF_WORKER_PAGES_STDOUT_BYTES)?;
        stdout.write_all(&encoded)?;
        stdout.flush()?;
        return Ok(true);
    }

    if start_page.is_some() || end_page.is_some() || search.is_some() {
        let parsed = super::attachments::extract_pdf_pages_structured(
            Path::new(&pdf_path),
            start_page,
            end_page,
            search.as_deref(),
            MAX_ATTACHMENT_CHARS_PER_FILE.saturating_add(1),
            &AtomicBool::new(false),
        )?;
        let mut combined = String::new();
        for page in &parsed.pages {
            if !combined.is_empty() {
                combined.push_str("\n\n");
            }
            combined.push_str(&format!("[Page {}]\n{}", page.page_number, page.text));
            for annot in &page.annotations {
                combined.push_str("\n\n");
                combined.push_str(annot);
            }
        }
        let bounded = truncate_chars(&combined, MAX_ATTACHMENT_CHARS_PER_FILE.saturating_add(1));
        stdout.write_all(bounded.as_bytes())?;
        stdout.flush()?;
        return Ok(true);
    }

    let extracted = super::attachments::extract_pdf_attachment_text(
        Path::new(&pdf_path),
        MAX_ATTACHMENT_CHARS_PER_FILE,
        &AtomicBool::new(false),
    )?;
    let bounded = truncate_chars(&extracted, MAX_ATTACHMENT_CHARS_PER_FILE.saturating_add(1));
    stdout.write_all(bounded.as_bytes())?;
    stdout.flush()?;
    Ok(true)
}

fn optional_worker_value(arguments: &[OsString], flag: &str) -> AppResult<Option<OsString>> {
    let positions = arguments
        .iter()
        .enumerate()
        .filter_map(|(index, argument)| (argument == flag).then_some(index))
        .collect::<Vec<_>>();
    if positions.is_empty() {
        return Ok(None);
    }
    if positions.len() > 1 {
        return Err(AppError::invalid(format!(
            "PDF worker argument {flag} must occur at most once"
        )));
    }
    let value = arguments
        .get(positions[0] + 1)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or_else(|| AppError::invalid(format!("PDF worker argument {flag} has no value")))?;
    Ok(Some(value))
}

fn optional_worker_u32(arguments: &[OsString], flag: &str) -> AppResult<Option<u32>> {
    let Some(raw) = optional_worker_value(arguments, flag)? else {
        return Ok(None);
    };
    let text = raw
        .to_str()
        .ok_or_else(|| AppError::invalid(format!("PDF worker argument {flag} must be UTF-8")))?;
    let value = text.parse::<u32>().map_err(|_| {
        AppError::invalid(format!(
            "PDF worker argument {flag} must be a positive integer"
        ))
    })?;
    if value == 0 {
        return Err(AppError::invalid(format!(
            "PDF worker argument {flag} must be >= 1"
        )));
    }
    Ok(Some(value))
}

fn optional_worker_string(arguments: &[OsString], flag: &str) -> AppResult<Option<String>> {
    let Some(raw) = optional_worker_value(arguments, flag)? else {
        return Ok(None);
    };
    let text = raw
        .to_str()
        .ok_or_else(|| AppError::invalid(format!("PDF worker argument {flag} must be UTF-8")))?;
    Ok(Some(text.to_owned()))
}

fn required_worker_value(arguments: &[OsString], flag: &str) -> AppResult<OsString> {
    let positions = arguments
        .iter()
        .enumerate()
        .filter_map(|(index, argument)| (argument == flag).then_some(index))
        .collect::<Vec<_>>();
    if positions.len() != 1 {
        return Err(AppError::invalid(format!(
            "PDF worker argument {flag} must occur exactly once"
        )));
    }
    arguments
        .get(positions[0] + 1)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or_else(|| AppError::invalid(format!("PDF worker argument {flag} has no value")))
}

/// Extracts text from a validated local PDF attachment in a short-lived worker
/// subprocess using the current Tauri executable (`std::env::current_exe()`).
///
/// Returns `(extracted_text, stdout_was_truncated)`.
pub(super) async fn extract_pdf_text_via_worker(
    path: &Path,
    cancellation: &CancellationToken,
) -> AppResult<(String, bool)> {
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    let executable = current_worker_executable()?;
    let mut command = Command::new(executable);
    command
        .arg(PDF_WORKER_FLAG)
        .arg(PDF_WORKER_PATH_FLAG)
        .arg(path);
    run_pdf_worker_command(
        command,
        MAX_ATTACHMENT_EXTRACTION_TIME,
        MAX_PDF_WORKER_STDOUT_BYTES,
        cancellation,
    )
    .await
}

/// Extracts structured per-page text and annotations from a validated local PDF
/// using an isolated worker subprocess in production (and a cooperatively
/// cancellable blocking task under `cargo test` where `current_exe()` is the
/// test harness binary).
pub(super) async fn extract_pdf_pages_via_worker(
    path: &Path,
    start_page: Option<u32>,
    end_page: Option<u32>,
    search: Option<&str>,
    cancellation: &CancellationToken,
) -> AppResult<super::attachments::ParsedPdfDocument> {
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    #[cfg(test)]
    {
        let path = path.to_path_buf();
        let search_owned = search.map(str::to_owned);
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let cancel_for_task = std::sync::Arc::clone(&cancel);
        let task = tokio::task::spawn_blocking(move || {
            super::attachments::extract_pdf_pages_structured(
                &path,
                start_page,
                end_page,
                search_owned.as_deref(),
                MAX_PDF_WORKER_PAGES_CHARS,
                &cancel_for_task,
            )
        });
        super::attachments::await_attachment_extraction(task, Some(cancel), cancellation).await
    }
    #[cfg(not(test))]
    {
        let executable = current_worker_executable()?;
        let mut command = Command::new(executable);
        command
            .arg(PDF_WORKER_FLAG)
            .arg(PDF_WORKER_PATH_FLAG)
            .arg(path)
            .arg(PDF_WORKER_PAGES_FLAG);
        if let Some(sp) = start_page {
            command.arg(PDF_WORKER_START_PAGE_FLAG).arg(sp.to_string());
        }
        if let Some(ep) = end_page {
            command.arg(PDF_WORKER_END_PAGE_FLAG).arg(ep.to_string());
        }
        if let Some(query) = search.filter(|value| !value.trim().is_empty()) {
            command.arg(PDF_WORKER_SEARCH_FLAG).arg(query);
        }
        let (stdout, stdout_truncated) = run_pdf_worker_command(
            command,
            MAX_ATTACHMENT_EXTRACTION_TIME,
            MAX_PDF_WORKER_PAGES_STDOUT_BYTES,
            cancellation,
        )
        .await?;
        if stdout_truncated {
            return Err(AppError::new(
                codes::INVALID_ATTACHMENT,
                "PDF worker structured page payload exceeded stdout limit",
            ));
        }
        serde_json::from_str(&stdout).map_err(|error| {
            AppError::new(
                codes::INVALID_ATTACHMENT,
                format!("Cannot decode PDF worker page payload: {error}"),
            )
        })
    }
}

fn current_worker_executable() -> AppResult<PathBuf> {
    std::env::current_exe().map_err(|error| {
        AppError::internal(format!(
            "Cannot locate current executable for PDF extraction worker: {error}"
        ))
    })
}

type CappedStreamTask = tokio::task::JoinHandle<(Vec<u8>, bool)>;

/// RAII guard that ensures an active worker process tree and pipe reader tasks
/// are terminated if the parent future is cancelled/dropped mid-flight.
struct WorkerChildGuard {
    child: Option<tokio::process::Child>,
    pid: Option<u32>,
    stdout_task: Option<CappedStreamTask>,
    stderr_task: Option<CappedStreamTask>,
}

impl WorkerChildGuard {
    fn new(
        child: tokio::process::Child,
        pid: Option<u32>,
        stdout_task: Option<CappedStreamTask>,
        stderr_task: Option<CappedStreamTask>,
    ) -> Self {
        Self {
            child: Some(child),
            pid,
            stdout_task,
            stderr_task,
        }
    }

    fn child_mut(&mut self) -> &mut tokio::process::Child {
        self.child
            .as_mut()
            .expect("worker child still owned while armed")
    }

    async fn terminate_and_reap(&mut self) {
        let pid = self.pid.take();
        reaper::terminate_process_tree(pid).await;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        if let Some(task) = self.stdout_task.take() {
            task.abort();
        }
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
    }

    fn disarm_after_exit(mut self) -> (Option<CappedStreamTask>, Option<CappedStreamTask>) {
        self.pid = None;
        self.child = None;
        (self.stdout_task.take(), self.stderr_task.take())
    }
}

impl Drop for WorkerChildGuard {
    fn drop(&mut self) {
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

async fn run_pdf_worker_command(
    mut command: Command,
    timeout: Duration,
    max_stdout_bytes: usize,
    cancellation: &CancellationToken,
) -> AppResult<(String, bool)> {
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    reaper::configure_process_group(&mut command);

    let mut child = command.spawn().map_err(|error| {
        AppError::internal(format!("Cannot spawn PDF extraction worker: {error}"))
    })?;
    let pid = child.id();
    reaper::bind_tokio_child(&child);

    let stdout_task = child
        .stdout
        .take()
        .map(|stream| tokio::spawn(read_capped_stream(stream, max_stdout_bytes)));
    let stderr_task = child
        .stderr
        .take()
        .map(|stream| tokio::spawn(read_capped_stream(stream, MAX_PDF_WORKER_STDERR_BYTES)));

    let mut guard = WorkerChildGuard::new(child, pid, stdout_task, stderr_task);

    let status = tokio::select! {
        biased;
        _ = cancellation.cancelled() => {
            guard.terminate_and_reap().await;
            return Err(provider::cancelled_error());
        }
        timed = tokio::time::timeout(timeout, guard.child_mut().wait()) => match timed {
            Ok(Ok(status)) => status,
            Ok(Err(error)) => {
                guard.terminate_and_reap().await;
                return Err(AppError::internal(format!(
                    "PDF extraction worker wait failed: {error}"
                )));
            }
            Err(_) => {
                guard.terminate_and_reap().await;
                return Err(AppError::new(
                    codes::ATTACHMENT_TIMEOUT,
                    "Attachment text extraction exceeded 20 seconds",
                ));
            }
        }
    };

    let (stdout_task, stderr_task) = guard.disarm_after_exit();
    let (stdout_bytes, stdout_truncated) =
        join_capped_output(stdout_task, PDF_WORKER_DRAIN_TIMEOUT).await;
    let (stderr_bytes, _) = join_capped_output(stderr_task, PDF_WORKER_DRAIN_TIMEOUT).await;

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        let detail = stderr.trim();
        let message = if detail.is_empty() {
            format!("Cannot extract PDF attachment text: worker exited with status {status}")
        } else if detail.starts_with("Cannot extract PDF attachment text:") {
            detail.to_owned()
        } else {
            format!("Cannot extract PDF attachment text: {detail}")
        };
        return Err(AppError::new(codes::INVALID_ATTACHMENT, message));
    }

    let extracted = decode_capped_utf8(&stdout_bytes, stdout_truncated);
    Ok((extracted, stdout_truncated))
}

fn decode_capped_utf8(bytes: &[u8], truncated: bool) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(error) if truncated && error.error_len().is_none() => {
            String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned()
        }
        Err(_) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ParsedPdfDocumentRef<'a> {
    total_pages: usize,
    pages: &'a [super::attachments::ParsedPdfPage],
    truncated: bool,
}

struct CountingWriter {
    bytes: usize,
}

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.bytes = self.bytes.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_serialized_len<T: serde::Serialize>(value: &T) -> AppResult<usize> {
    let mut counter = CountingWriter { bytes: 0 };
    serde_json::to_writer(&mut counter, value).map_err(|error| {
        AppError::internal(format!("Failed to serialize PDF worker pages: {error}"))
    })?;
    Ok(counter.bytes)
}

fn floor_utf8_boundary(text: &str, mut index: usize) -> usize {
    if index >= text.len() {
        return text.len();
    }
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn ceil_utf8_boundary(text: &str, mut index: usize) -> usize {
    if index >= text.len() {
        return text.len();
    }
    while index < text.len() && !text.is_char_boundary(index) {
        index += 1;
    }
    index
}

/// Binary-searches the largest valid UTF-8 byte prefix of `text` for which
/// `fits(prefix)` returns `true`.
fn max_utf8_prefix_fitting<F>(text: &str, mut fits: F) -> AppResult<usize>
where
    F: FnMut(&str) -> AppResult<bool>,
{
    if text.is_empty() || fits(text)? {
        return Ok(text.len());
    }
    if !fits("")? {
        return Ok(0);
    }

    let mut low = 0usize;
    let mut high = text.len();
    while low < high {
        let mid = low + (high - low) / 2;
        let mut probe = floor_utf8_boundary(text, mid);
        if probe <= low {
            let next = ceil_utf8_boundary(text, low + 1);
            if next >= high {
                break;
            }
            probe = next;
        }
        if fits(&text[..probe])? {
            low = probe;
        } else {
            high = probe;
        }
    }
    Ok(low)
}

/// Shrinks the last page in `parsed.pages` so the serialized JSON of `parsed`
/// fits within `max_bytes`. Returns `Ok(true)` if the page fits (possibly with
/// truncated annotations/text), or `Ok(false)` if even the empty page skeleton
/// exceeds `max_bytes`.
fn shrink_last_page_to_fit_budget(
    parsed: &mut super::attachments::ParsedPdfDocument,
    max_bytes: usize,
) -> AppResult<bool> {
    if json_serialized_len(parsed)? <= max_bytes {
        return Ok(true);
    }
    let Some(last_idx) = parsed.pages.len().checked_sub(1) else {
        return Ok(false);
    };

    let orig_annotations = std::mem::take(&mut parsed.pages[last_idx].annotations);
    if json_serialized_len(parsed)? <= max_bytes {
        // Page text fits in full; keep as many annotations as fit in the remaining budget.
        let mut low = 0usize;
        let mut high = orig_annotations.len();
        while low < high {
            let mid = low + (high - low).div_ceil(2);
            parsed.pages[last_idx].annotations = orig_annotations[..mid].to_vec();
            if json_serialized_len(parsed)? <= max_bytes {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        let mut kept = orig_annotations[..low].to_vec();
        if let Some(next_annot) = orig_annotations.get(low) {
            kept.push(String::new());
            parsed.pages[last_idx].annotations = kept;
            if json_serialized_len(parsed)? <= max_bytes {
                let prefix_len = max_utf8_prefix_fitting(next_annot, |prefix| {
                    if let Some(slot) = parsed.pages[last_idx].annotations.last_mut() {
                        slot.clear();
                        slot.push_str(prefix);
                    }
                    Ok(json_serialized_len(parsed)? <= max_bytes)
                })?;
                if prefix_len == 0 && !next_annot.is_empty() {
                    parsed.pages[last_idx].annotations.pop();
                } else if let Some(slot) = parsed.pages[last_idx].annotations.last_mut() {
                    slot.clear();
                    slot.push_str(&next_annot[..prefix_len]);
                }
            } else {
                parsed.pages[last_idx].annotations.pop();
            }
        } else {
            parsed.pages[last_idx].annotations = kept;
        }
        return Ok(true);
    }

    // Even without annotations, page text alone exceeds the budget; binary-search text.
    let orig_text = std::mem::take(&mut parsed.pages[last_idx].text);
    if json_serialized_len(parsed)? > max_bytes {
        return Ok(false);
    }
    let prefix_len = max_utf8_prefix_fitting(&orig_text, |prefix| {
        parsed.pages[last_idx].text.clear();
        parsed.pages[last_idx].text.push_str(prefix);
        Ok(json_serialized_len(parsed)? <= max_bytes)
    })?;
    parsed.pages[last_idx].text.clear();
    parsed.pages[last_idx]
        .text
        .push_str(&orig_text[..prefix_len]);
    Ok(true)
}

/// Serializes `ParsedPdfDocument` to JSON while enforcing `max_bytes`.
///
/// Payloads already within `max_bytes` are returned verbatim. Oversized
/// payloads set `truncated = true`, drop trailing pages, and binary-search
/// UTF-8 char boundaries on the last retained page (including single-page
/// escape-expansion payloads) so the serialized JSON never exceeds `max_bytes`.
fn encode_pdf_pages_within_budget(
    mut parsed: super::attachments::ParsedPdfDocument,
    max_bytes: usize,
) -> AppResult<Vec<u8>> {
    let encoded = serde_json::to_vec(&parsed).map_err(|error| {
        AppError::internal(format!("Failed to serialize PDF worker pages: {error}"))
    })?;
    if encoded.len() <= max_bytes {
        return Ok(encoded);
    }

    parsed.truncated = true;
    let original_len = parsed.pages.len();

    let mut low = 0usize;
    let mut high = original_len;
    while low < high {
        let mid = low + (high - low).div_ceil(2);
        let probe = ParsedPdfDocumentRef {
            total_pages: parsed.total_pages,
            pages: &parsed.pages[..mid],
            truncated: true,
        };
        if json_serialized_len(&probe)? <= max_bytes {
            low = mid;
        } else {
            high = mid - 1;
        }
    }

    let fit_pages = low;
    if fit_pages < original_len {
        parsed.pages.truncate(fit_pages + 1);
        let had_content = parsed
            .pages
            .last()
            .map(|page| !page.text.is_empty() || !page.annotations.is_empty())
            .unwrap_or(false);
        let fits = shrink_last_page_to_fit_budget(&mut parsed, max_bytes)?;
        let emptied_trailing_page = fit_pages > 0
            && had_content
            && parsed
                .pages
                .last()
                .map(|page| page.text.is_empty() && page.annotations.is_empty())
                .unwrap_or(false);
        if !fits || emptied_trailing_page {
            parsed.pages.pop();
        }
    }

    let final_encoded = serde_json::to_vec(&parsed).map_err(|error| {
        AppError::internal(format!("Failed to serialize PDF worker pages: {error}"))
    })?;
    if final_encoded.len() > max_bytes {
        return Err(AppError::new(
            codes::INVALID_ATTACHMENT,
            "PDF worker structured page payload exceeded stdout limit",
        ));
    }
    Ok(final_encoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::runtime::attachments::format_extracted_attachment;
    use std::time::Instant;

    const TEST_WORKER_MODE_ENV: &str = "WAE_TEST_PDF_WORKER_MODE";
    const TEST_WORKER_PDF_PATH_ENV: &str = "WAE_TEST_PDF_WORKER_PATH";
    const TEST_WORKER_MARKER_ENV: &str = "WAE_TEST_PDF_WORKER_MARKER";
    const TEST_WORKER_PID_FILE_ENV: &str = "WAE_TEST_PDF_WORKER_PID_FILE";

    /// Builds a minimal valid PDF 1.4 document with Helvetica text that
    /// `pdf_extract::extract_text` parses cleanly.
    fn build_minimal_pdf(text: &str) -> Vec<u8> {
        let escaped = text
            .replace('\\', "\\\\")
            .replace('(', "\\(")
            .replace(')', "\\)");
        let stream = format!("BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET\n");
        let objects = [
            "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_owned(),
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_owned(),
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n".to_owned(),
            format!(
                "4 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
                stream.len(),
                stream
            ),
            "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_owned(),
        ];

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::with_capacity(objects.len());
        for object in &objects {
            offsets.push(pdf.len());
            pdf.extend_from_slice(object.as_bytes());
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    #[cfg(unix)]
    fn process_is_alive(pid: u32) -> bool {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        unsafe {
            if libc::kill(pid, 0) == 0 {
                true
            } else {
                std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
            }
        }
    }

    #[test]
    fn pdf_worker_test_helper_child() {
        let Some(mode) = std::env::var_os(TEST_WORKER_MODE_ENV) else {
            return;
        };
        let mode = mode.to_string_lossy();
        match mode.as_ref() {
            "extract" => {
                let path = std::env::var_os(TEST_WORKER_PDF_PATH_ENV).expect("pdf path env");
                let args = vec![
                    OsString::from(PDF_WORKER_FLAG),
                    OsString::from(PDF_WORKER_PATH_FLAG),
                    path,
                ];
                let stdout = std::io::stdout();
                let mut handle = stdout.lock();
                if let Err(error) = run_pdf_worker_from_args(&args, &mut handle) {
                    eprintln!("{error}");
                    std::process::exit(73);
                }
                std::process::exit(0);
            }
            "stall" => {
                if let Some(pid_file) = std::env::var_os(TEST_WORKER_PID_FILE_ENV) {
                    let _ = std::fs::write(&pid_file, std::process::id().to_string());
                }
                std::thread::sleep(Duration::from_secs(10));
                if let Some(marker) = std::env::var_os(TEST_WORKER_MARKER_ENV) {
                    let _ = std::fs::write(marker, b"survived");
                }
                std::process::exit(0);
            }
            "oversized" => {
                let stdout = std::io::stdout();
                let mut handle = stdout.lock();
                let chunk = vec![b'A'; 4096];
                for _ in 0..64 {
                    if handle.write_all(&chunk).is_err() {
                        break;
                    }
                }
                let _ = handle.flush();
                std::process::exit(0);
            }
            other => panic!("unexpected test worker mode: {other}"),
        }
    }

    fn helper_command(mode: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().expect("test executable"));
        command
            .args([
                "--exact",
                "agents::runtime::pdf_worker::tests::pdf_worker_test_helper_child",
                "--nocapture",
            ])
            .env(TEST_WORKER_MODE_ENV, mode);
        command
    }

    #[test]
    fn pdf_worker_cli_extracts_valid_pdf_identically_to_pdf_extract() {
        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("sample.pdf");
        let bytes = build_minimal_pdf("Hello PDF & <world>");
        std::fs::write(&pdf_path, &bytes).unwrap();

        let direct = pdf_extract::extract_text(&pdf_path).unwrap();
        let args = vec![
            OsString::from(PDF_WORKER_FLAG),
            OsString::from(PDF_WORKER_PATH_FLAG),
            pdf_path.as_os_str().to_os_string(),
        ];
        let mut out = Vec::new();
        let handled = run_pdf_worker_from_args(&args, &mut out).unwrap();
        assert!(handled);
        let worker_text = String::from_utf8(out).unwrap();
        assert_eq!(worker_text, direct);

        let direct_xml =
            format_extracted_attachment("sample.pdf", bytes.len() as u64, &direct, 4096);
        let worker_xml =
            format_extracted_attachment("sample.pdf", bytes.len() as u64, &worker_text, 4096);
        assert_eq!(worker_xml, direct_xml);
        assert!(worker_xml.contains("Hello PDF &amp; &lt;world&gt;"));
    }

    #[test]
    fn pdf_worker_cli_ignores_normal_startup_and_rejects_bad_args_or_pdf() {
        let mut out = Vec::new();
        assert!(!run_pdf_worker_from_args(&[], &mut out).unwrap());
        assert!(out.is_empty());

        let missing_path = vec![OsString::from(PDF_WORKER_FLAG)];
        assert_eq!(
            run_pdf_worker_from_args(&missing_path, &mut out)
                .unwrap_err()
                .code,
            codes::INVALID_ARGUMENT
        );

        let temp = tempfile::tempdir().unwrap();
        let corrupt = temp.path().join("corrupt.pdf");
        std::fs::write(&corrupt, b"not a real pdf").unwrap();
        let args = vec![
            OsString::from(PDF_WORKER_FLAG),
            OsString::from(PDF_WORKER_PATH_FLAG),
            corrupt.as_os_str().to_os_string(),
        ];
        assert_eq!(
            run_pdf_worker_from_args(&args, &mut out).unwrap_err().code,
            codes::INVALID_ATTACHMENT
        );
    }

    #[tokio::test]
    async fn subprocess_worker_extracts_valid_pdf_identically() {
        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("subprocess.pdf");
        std::fs::write(&pdf_path, build_minimal_pdf("Subprocess PDF text")).unwrap();

        let direct = pdf_extract::extract_text(&pdf_path).unwrap();
        let mut command = helper_command("extract");
        command.env(TEST_WORKER_PDF_PATH_ENV, &pdf_path);
        let cancellation = CancellationToken::new();
        let (extracted, truncated) = run_pdf_worker_command(
            command,
            Duration::from_secs(5),
            MAX_PDF_WORKER_STDOUT_BYTES,
            &cancellation,
        )
        .await
        .unwrap();
        assert!(!truncated);
        assert!(
            extracted.contains("Subprocess PDF text"),
            "unexpected extracted text: {extracted:?}"
        );
        // Note: libtest's --nocapture may print test runner lines before the
        // child calls exit(0); verify the extracted text ends with the exact
        // pdf_extract output.
        assert!(
            extracted.ends_with(&direct),
            "expected suffix {direct:?}, got {extracted:?}"
        );
    }

    #[tokio::test]
    async fn stalled_pdf_worker_is_terminated_and_reaped_on_timeout() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("survived");
        let pid_file = temp.path().join("worker.pid");

        let mut command = helper_command("stall");
        command
            .env(TEST_WORKER_MARKER_ENV, &marker)
            .env(TEST_WORKER_PID_FILE_ENV, &pid_file);

        let started = Instant::now();
        let cancellation = CancellationToken::new();
        let error = run_pdf_worker_command(
            command,
            Duration::from_millis(200),
            MAX_PDF_WORKER_STDOUT_BYTES,
            &cancellation,
        )
        .await
        .unwrap_err();
        let elapsed = started.elapsed();

        assert_eq!(error.code, codes::ATTACHMENT_TIMEOUT);
        assert!(
            elapsed < Duration::from_secs(3),
            "timeout teardown took too long: {elapsed:?}"
        );

        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            !marker.exists(),
            "stalled worker continued running past timeout"
        );
        #[cfg(unix)]
        if let Ok(pid_text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_text.trim().parse::<u32>() {
                assert!(
                    !process_is_alive(pid),
                    "stalled worker pid {pid} survived timeout teardown"
                );
            }
        }
    }

    #[tokio::test]
    async fn cancelled_pdf_worker_future_terminates_process_tree_on_drop() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("cancelled.pid");
        let marker = temp.path().join("cancelled-survived");

        let mut command = helper_command("stall");
        command
            .env(TEST_WORKER_PID_FILE_ENV, &pid_file)
            .env(TEST_WORKER_MARKER_ENV, &marker);

        let cancellation = CancellationToken::new();
        let handle = tokio::spawn(async move {
            run_pdf_worker_command(
                command,
                Duration::from_secs(20),
                MAX_PDF_WORKER_STDOUT_BYTES,
                &cancellation,
            )
            .await
        });

        // Wait until the child has started and written its PID file.
        let deadline = Instant::now() + Duration::from_secs(5);
        while !pid_file.exists() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            pid_file.exists(),
            "worker did not start before cancellation"
        );
        let pid: u32 = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        #[cfg(not(unix))]
        let _ = pid;

        handle.abort();
        let _ = handle.await;

        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(!marker.exists(), "cancelled worker continued running");
        #[cfg(unix)]
        assert!(
            !process_is_alive(pid),
            "cancelled worker pid {pid} survived future drop"
        );
    }

    #[tokio::test]
    async fn pdf_worker_cancellation_token_terminates_worker_and_returns_cancelled() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("token-cancelled.pid");
        let marker = temp.path().join("token-cancelled-survived");

        let mut command = helper_command("stall");
        command
            .env(TEST_WORKER_PID_FILE_ENV, &pid_file)
            .env(TEST_WORKER_MARKER_ENV, &marker);

        let cancellation = CancellationToken::new();
        let trigger = cancellation.clone();
        let pid_file_wait = pid_file.clone();
        let canceller = tokio::spawn(async move {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !pid_file_wait.exists() && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            trigger.cancel();
        });

        let started = Instant::now();
        let error = run_pdf_worker_command(
            command,
            Duration::from_secs(20),
            MAX_PDF_WORKER_STDOUT_BYTES,
            &cancellation,
        )
        .await
        .unwrap_err();
        canceller.await.unwrap();

        assert_eq!(error.code, codes::CANCELLED);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "cancellation teardown took too long: {:?}",
            started.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            !marker.exists(),
            "token-cancelled worker continued running past cancellation"
        );
    }

    #[tokio::test]
    async fn oversized_pdf_worker_stdout_is_capped() {
        let command = helper_command("oversized");
        let cap = 4096;
        let cancellation = CancellationToken::new();
        let (output, truncated) =
            run_pdf_worker_command(command, Duration::from_secs(5), cap, &cancellation)
                .await
                .unwrap();
        assert!(
            truncated,
            "expected oversized stdout to be marked truncated"
        );
        assert!(
            output.len() <= cap,
            "captured stdout {} exceeded cap {cap}",
            output.len()
        );
    }

    #[tokio::test]
    async fn repeated_pdf_worker_timeouts_keep_tokio_blocking_pool_free() {
        let cancellation = CancellationToken::new();
        for _ in 0..4 {
            let worker = run_pdf_worker_command(
                helper_command("stall"),
                Duration::from_millis(120),
                MAX_PDF_WORKER_STDOUT_BYTES,
                &cancellation,
            );
            let probe = async {
                tokio::time::sleep(Duration::from_millis(30)).await;
                let probe_start = Instant::now();
                let value = tokio::task::spawn_blocking(|| 42usize).await.unwrap();
                assert_eq!(value, 42);
                assert!(
                    probe_start.elapsed() < Duration::from_secs(1),
                    "Tokio blocking pool was delayed during PDF worker execution"
                );
            };
            let (worker_result, ()) = tokio::join!(worker, probe);
            assert_eq!(worker_result.unwrap_err().code, codes::ATTACHMENT_TIMEOUT);
        }

        let after_start = Instant::now();
        let after_value = tokio::task::spawn_blocking(|| 99usize).await.unwrap();
        assert_eq!(after_value, 99);
        assert!(
            after_start.elapsed() < Duration::from_secs(1),
            "Tokio blocking pool remained blocked after repeated PDF timeouts"
        );
    }

    fn build_multipage_pdf(pages: &[&str]) -> Vec<u8> {
        let mut objects: Vec<String> = Vec::new();
        // 1: Catalog, 2: Pages, 3: Font
        objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_owned());
        let kids: Vec<String> = (0..pages.len())
            .map(|idx| format!("{} 0 R", 4 + idx * 2))
            .collect();
        objects.push(format!(
            "2 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
            kids.join(" "),
            pages.len()
        ));
        objects.push(
            "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_owned(),
        );
        for (idx, text) in pages.iter().enumerate() {
            let page_obj = 4 + idx * 2;
            let content_obj = page_obj + 1;
            let escaped = text
                .replace('\\', "\\\\")
                .replace('(', "\\(")
                .replace(')', "\\)");
            let stream = format!("BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET\n");
            objects.push(format!(
                "{page_obj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_obj} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n"
            ));
            objects.push(format!(
                "{content_obj} 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
                stream.len(),
                stream
            ));
        }

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = Vec::with_capacity(objects.len());
        for object in &objects {
            offsets.push(pdf.len());
            pdf.extend_from_slice(object.as_bytes());
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
        );
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    #[test]
    fn pdf_worker_cli_supports_page_range_search_and_structured_json() {
        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("contract.pdf");
        let bytes = build_multipage_pdf(&[
            "Page 1 intro",
            "Page 2 terms",
            "Page 3 penalty clause ALPHA-99",
            "Page 4 signature",
        ]);
        std::fs::write(&pdf_path, &bytes).unwrap();

        let args = vec![
            OsString::from(PDF_WORKER_FLAG),
            OsString::from(PDF_WORKER_PATH_FLAG),
            pdf_path.as_os_str().to_os_string(),
            OsString::from(PDF_WORKER_PAGES_FLAG),
            OsString::from(PDF_WORKER_START_PAGE_FLAG),
            OsString::from("2"),
            OsString::from(PDF_WORKER_END_PAGE_FLAG),
            OsString::from("3"),
        ];
        let mut out = Vec::new();
        assert!(run_pdf_worker_from_args(&args, &mut out).unwrap());
        let parsed: super::super::attachments::ParsedPdfDocument =
            serde_json::from_slice(&out).unwrap();
        assert_eq!(parsed.total_pages, 4);
        assert_eq!(parsed.pages.len(), 2);
        assert_eq!(parsed.pages[0].page_number, 2);
        assert_eq!(parsed.pages[1].page_number, 3);
        assert!(parsed.pages[1].text.contains("ALPHA-99"));

        let search_args = vec![
            OsString::from(PDF_WORKER_FLAG),
            OsString::from(PDF_WORKER_PATH_FLAG),
            pdf_path.as_os_str().to_os_string(),
            OsString::from(PDF_WORKER_SEARCH_FLAG),
            OsString::from("ALPHA-99"),
        ];
        let mut search_out = Vec::new();
        assert!(run_pdf_worker_from_args(&search_args, &mut search_out).unwrap());
        let search_text = String::from_utf8(search_out).unwrap();
        assert!(search_text.contains("[Page 3]"));
        assert!(search_text.contains("ALPHA-99"));
        assert!(!search_text.contains("Page 1 intro"));
    }

    #[test]
    fn encode_pdf_pages_within_budget_truncates_multipage_metadata_overflow() {
        use super::super::attachments::{ParsedPdfDocument, ParsedPdfPage};

        let page_count = 55_000usize;
        let pages = (1..=page_count)
            .map(|idx| ParsedPdfPage {
                page_number: idx as u32,
                text: String::new(),
                annotations: Vec::new(),
            })
            .collect::<Vec<_>>();
        let doc = ParsedPdfDocument {
            total_pages: page_count,
            pages,
            truncated: false,
        };
        let raw_len = serde_json::to_vec(&doc).unwrap().len();
        assert!(
            raw_len > MAX_PDF_WORKER_PAGES_STDOUT_BYTES,
            "test fixture must exceed 2 MiB host limit, got {raw_len} bytes"
        );

        let encoded =
            encode_pdf_pages_within_budget(doc, MAX_PDF_WORKER_PAGES_STDOUT_BYTES).unwrap();
        assert!(
            encoded.len() <= MAX_PDF_WORKER_PAGES_STDOUT_BYTES,
            "encoded payload {} exceeded limit {}",
            encoded.len(),
            MAX_PDF_WORKER_PAGES_STDOUT_BYTES
        );
        let decoded: ParsedPdfDocument = serde_json::from_slice(&encoded).unwrap();
        assert!(decoded.truncated);
        assert_eq!(decoded.total_pages, page_count);
        assert!(!decoded.pages.is_empty());
        assert!(decoded.pages.len() < page_count);
        assert_eq!(decoded.pages[0].page_number, 1);
    }

    #[test]
    fn encode_pdf_pages_within_budget_shrinks_single_page_escape_expansion_with_utf8_boundaries() {
        use super::super::attachments::{ParsedPdfDocument, ParsedPdfPage};

        // Control chars expand 6x (`\u0001`), mixed with 3-byte Chinese and 4-byte emoji
        // to exercise UTF-8 char-boundary alignment during binary search.
        let unit = "\u{0001}\u{0002}\\中😀";
        let repeated = unit.repeat(180_000);
        let doc = ParsedPdfDocument {
            total_pages: 1,
            pages: vec![ParsedPdfPage {
                page_number: 1,
                text: repeated.clone(),
                annotations: Vec::new(),
            }],
            truncated: false,
        };
        let raw_len = serde_json::to_vec(&doc).unwrap().len();
        assert!(
            raw_len > MAX_PDF_WORKER_PAGES_STDOUT_BYTES,
            "single-page escaped fixture must exceed 2 MiB host limit, got {raw_len} bytes"
        );

        let encoded =
            encode_pdf_pages_within_budget(doc, MAX_PDF_WORKER_PAGES_STDOUT_BYTES).unwrap();
        assert!(
            encoded.len() <= MAX_PDF_WORKER_PAGES_STDOUT_BYTES,
            "encoded payload {} exceeded limit {}",
            encoded.len(),
            MAX_PDF_WORKER_PAGES_STDOUT_BYTES
        );
        let json_str = std::str::from_utf8(&encoded).expect("output must be valid UTF-8");
        let decoded: ParsedPdfDocument = serde_json::from_str(json_str).unwrap();
        assert!(decoded.truncated);
        assert_eq!(decoded.total_pages, 1);
        assert_eq!(decoded.pages.len(), 1);
        assert!(!decoded.pages[0].text.is_empty());
        assert!(decoded.pages[0].text.len() < repeated.len());
        assert!(repeated.starts_with(&decoded.pages[0].text));
    }

    #[test]
    fn encode_pdf_pages_within_budget_preserves_zero_page_document_and_caps_annotations() {
        use super::super::attachments::{ParsedPdfDocument, ParsedPdfPage};

        let empty_doc = ParsedPdfDocument {
            total_pages: 0,
            pages: Vec::new(),
            truncated: false,
        };
        let encoded_empty =
            encode_pdf_pages_within_budget(empty_doc, MAX_PDF_WORKER_PAGES_STDOUT_BYTES).unwrap();
        let decoded_empty: ParsedPdfDocument = serde_json::from_slice(&encoded_empty).unwrap();
        assert!(!decoded_empty.truncated);
        assert_eq!(decoded_empty.total_pages, 0);
        assert!(decoded_empty.pages.is_empty());

        let annot_doc = ParsedPdfDocument {
            total_pages: 1,
            pages: vec![ParsedPdfPage {
                page_number: 1,
                text: "正文内容".to_owned(),
                annotations: vec!["\u{0001}批注😀".repeat(200), "\u{0001}尾注".repeat(200)],
            }],
            truncated: false,
        };
        let tight_budget = 512usize;
        let encoded_annot = encode_pdf_pages_within_budget(annot_doc, tight_budget).unwrap();
        assert!(encoded_annot.len() <= tight_budget);
        let decoded_annot: ParsedPdfDocument = serde_json::from_slice(&encoded_annot).unwrap();
        assert!(decoded_annot.truncated);
        assert_eq!(decoded_annot.pages.len(), 1);
        assert_eq!(decoded_annot.pages[0].text, "正文内容");
    }
}
