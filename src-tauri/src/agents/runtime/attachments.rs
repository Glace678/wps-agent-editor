use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

const CANCELLATION_CHECK_INTERVAL: usize = 256;
const MAX_WAE_PAYLOAD_BYTES: usize = 64 * 1024;
const MAX_PDF_FREETEXT_ANNOTATIONS_PER_PAGE: usize = 512;
const MAX_PDF_FREETEXT_ANNOTATIONS_TOTAL: usize = 2_048;
const MAX_PDF_TEXT_STRING_BYTES: usize = 64 * 1024;
const XLSX_CELL_BUFFER_HEADROOM_CHARS: usize = 64;
const ATTACHMENT_CONTEXT_HEADER: &str = "[User-selected local attachments]\n";
const ATTACHMENT_BLOCK_SEPARATOR: &str = "\n\n";
const MIN_ATTACHMENT_RENDER_CHARS: usize = 128;
const OMITTED_ATTACHMENT_NOTE_MAX_CHARS: usize = 256;
const ATTACHMENT_MAGIC_SNIFF_BYTES: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SniffedMime {
    Executable,
    Pdf,
    Zip,
    Ole2,
    Rtf,
    Png,
    Jpeg,
    Gif,
    Webp,
    Bmp,
    Gzip,
    SevenZip,
    Rar,
    Other,
}

fn sniff_attachment_mime(header: &[u8]) -> SniffedMime {
    if header.starts_with(b"\x7fELF")
        || header.starts_with(&[0xFE, 0xED, 0xFA, 0xCE])
        || header.starts_with(&[0xCE, 0xFA, 0xED, 0xFE])
        || header.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
        || header.starts_with(&[0xCF, 0xFA, 0xED, 0xFE])
        || header.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE])
        || (header.starts_with(b"MZ") && !looks_like_text(header))
    {
        return SniffedMime::Executable;
    }
    let pdf_header = header.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(header);
    if pdf_header.starts_with(b"%PDF-") {
        return SniffedMime::Pdf;
    }
    if header.starts_with(b"PK\x03\x04")
        || header.starts_with(b"PK\x05\x06")
        || header.starts_with(b"PK\x07\x08")
    {
        return SniffedMime::Zip;
    }
    if header.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
        return SniffedMime::Ole2;
    }
    if header.starts_with(b"{\\rtf") {
        return SniffedMime::Rtf;
    }
    if header.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return SniffedMime::Png;
    }
    if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return SniffedMime::Jpeg;
    }
    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return SniffedMime::Gif;
    }
    if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return SniffedMime::Webp;
    }
    if header.len() >= 14 && header.starts_with(b"BM") && !looks_like_text(header) {
        return SniffedMime::Bmp;
    }
    if header.starts_with(&[0x1F, 0x8B]) {
        return SniffedMime::Gzip;
    }
    if header.starts_with(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]) {
        return SniffedMime::SevenZip;
    }
    if header.starts_with(b"Rar!\x1A\x07") {
        return SniffedMime::Rar;
    }
    SniffedMime::Other
}

async fn validate_attachment_extension_and_mime(
    path: &std::path::Path,
    attachment: &super::super::models::AgentAttachment,
    cancellation: &CancellationToken,
) -> AppResult<()> {
    let resolved_ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let declared_ext = std::path::Path::new(&attachment.name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !resolved_ext.is_empty() && !declared_ext.is_empty() && resolved_ext != declared_ext {
        return Err(AppError::new(
            codes::INVALID_ATTACHMENT,
            format!(
                "Attachment name extension .{declared_ext} does not match file extension .{resolved_ext}"
            ),
        ));
    }

    let file = tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(provider::cancelled_error()),
        result = tokio::fs::File::open(path) => result?,
    };
    let mut header = Vec::with_capacity(ATTACHMENT_MAGIC_SNIFF_BYTES);
    let mut reader = file.take(ATTACHMENT_MAGIC_SNIFF_BYTES as u64);
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(provider::cancelled_error()),
        result = reader.read_to_end(&mut header) => {
            result?;
        }
    }

    let sniffed = sniff_attachment_mime(&header);
    if sniffed == SniffedMime::Executable {
        return Err(AppError::new(
            codes::INVALID_ATTACHMENT,
            "Attachment content matches an executable binary signature",
        ));
    }

    let consistent = match resolved_ext.as_str() {
        "pdf" => sniffed == SniffedMime::Pdf,
        "docx" | "pptx" | "xlsx" | "ods" | "odt" | "odp" | "zip" | "jar" => {
            sniffed == SniffedMime::Zip
        }
        "doc" => matches!(
            sniffed,
            SniffedMime::Ole2 | SniffedMime::Rtf | SniffedMime::Zip
        ),
        "ppt" | "xls" => matches!(sniffed, SniffedMime::Ole2 | SniffedMime::Zip),
        "rtf" => sniffed == SniffedMime::Rtf,
        "png" => sniffed == SniffedMime::Png,
        "jpg" | "jpeg" => sniffed == SniffedMime::Jpeg,
        "gif" => sniffed == SniffedMime::Gif,
        "webp" => sniffed == SniffedMime::Webp,
        "bmp" => header.starts_with(b"BM"),
        "gz" => sniffed == SniffedMime::Gzip,
        "7z" => sniffed == SniffedMime::SevenZip,
        "rar" => sniffed == SniffedMime::Rar,
        other if is_known_binary_extension(other) => true,
        _ => sniffed == SniffedMime::Other,
    };
    if !consistent {
        return Err(AppError::new(
            codes::INVALID_ATTACHMENT,
            format!("Attachment content MIME type does not match extension .{resolved_ext}"),
        ));
    }
    Ok(())
}

fn slice_prefix_chars(value: &str, max_chars: usize) -> &str {
    match value.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &value[..byte_idx],
        None => value,
    }
}

fn push_str_capped_chars(buf: &mut String, buf_chars: &mut usize, text: &str, max_chars: usize) {
    let remaining = max_chars.saturating_sub(*buf_chars);
    if remaining == 0 {
        return;
    }
    let slice = slice_prefix_chars(text, remaining);
    buf.push_str(slice);
    *buf_chars = buf_chars.saturating_add(slice.chars().count());
}

fn push_char_capped(buf: &mut String, buf_chars: &mut usize, ch: char, max_chars: usize) {
    if *buf_chars < max_chars {
        buf.push(ch);
        *buf_chars = buf_chars.saturating_add(1);
    }
}

fn trim_incomplete_utf8_tail(bytes: &[u8]) -> &[u8] {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes,
        Err(err) => {
            if err.error_len().is_none() {
                &bytes[..err.valid_up_to()]
            } else {
                bytes
            }
        }
    }
}

fn check_extraction_cancelled(cancel: &AtomicBool) -> AppResult<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_TIMEOUT,
            "Attachment text extraction exceeded 20 seconds",
        ));
    }
    Ok(())
}

fn attachment_display_name<'a>(path: &'a std::path::Path, fallback: &'a str) -> &'a str {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(fallback)
}

async fn render_attachment_at_path(
    path: &std::path::Path,
    attachment: &super::super::models::AgentAttachment,
    maximum_chars: usize,
    cancellation: &CancellationToken,
) -> AppResult<String> {
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    let metadata = tokio::fs::metadata(path).await?;
    let name = attachment_display_name(path, &attachment.name);
    let escaped_name = escape_xml(name);
    if metadata.len() > MAX_ATTACHMENT_FILE_BYTES {
        return Ok(format!(
            "<attachment name=\"{escaped_name}\" size=\"{}\" status=\"metadata-only\">File exceeds the 32 MiB extraction limit.</attachment>",
            metadata.len()
        ));
    }

    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if matches!(extension.as_str(), "docx" | "pptx" | "xlsx" | "ods") {
        let path = path.to_path_buf();
        let extension_for_task = extension.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_task = Arc::clone(&cancel);
        let task = tokio::task::spawn_blocking(move || {
            extract_zipped_document_text_with_cancel(
                &path,
                &extension_for_task,
                MAX_ATTACHMENT_CHARS_PER_FILE,
                &cancel_for_task,
            )
        });
        let extracted = await_attachment_extraction(task, Some(cancel), cancellation).await?;
        return Ok(format_extracted_attachment(
            &escaped_name,
            metadata.len(),
            &extracted,
            maximum_chars,
        ));
    }
    if extension == "pdf" {
        let (extracted, truncated) =
            pdf_worker::extract_pdf_text_via_worker(path, cancellation).await?;
        return Ok(format_attachment_body(
            &escaped_name,
            metadata.len(),
            &extracted,
            truncated,
            maximum_chars,
        ));
    }
    if matches!(extension.as_str(), "doc" | "odt" | "ppt" | "odp" | "xls") {
        let converted_result = match extension.as_str() {
            "doc" | "odt" => (
                await_legacy_attachment_preparation_with_timeout(
                    crate::documents::converter::prepare_word(path),
                    MAX_ATTACHMENT_EXTRACTION_TIME,
                    cancellation,
                )
                .await,
                "docx",
            ),
            "ppt" | "odp" => (
                await_legacy_attachment_preparation_with_timeout(
                    crate::documents::converter::prepare_presentation(path),
                    MAX_ATTACHMENT_EXTRACTION_TIME,
                    cancellation,
                )
                .await,
                "pptx",
            ),
            "xls" => (
                await_legacy_attachment_preparation_with_timeout(
                    crate::documents::converter::prepare_spreadsheet(path),
                    MAX_ATTACHMENT_EXTRACTION_TIME,
                    cancellation,
                )
                .await,
                "xlsx",
            ),
            _ => unreachable!("legacy extension checked"),
        };
        let converted = match converted_result.0 {
            Ok(converted) => Some((converted, converted_result.1)),
            Err(error)
                if error.code == crate::error::codes::CANCELLED
                    || error.code == crate::error::codes::ATTACHMENT_TIMEOUT =>
            {
                return Err(error);
            }
            Err(_) => None,
        };
        if let Some((converted, target_extension)) = converted {
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = Arc::clone(&cancel);
            let task = tokio::task::spawn_blocking(move || {
                extract_zipped_document_text_bytes_with_cancel(
                    &converted,
                    target_extension,
                    MAX_ATTACHMENT_CHARS_PER_FILE,
                    &cancel_for_task,
                )
            });
            let extracted = await_attachment_extraction(task, Some(cancel), cancellation).await?;
            return Ok(format_extracted_attachment(
                &escaped_name,
                metadata.len(),
                &extracted,
                maximum_chars,
            ));
        }
    }
    if is_known_binary_extension(&extension) {
        return Ok(format!(
            "<attachment name=\"{escaped_name}\" size=\"{}\" status=\"metadata-only\">Binary extraction is unavailable in the Rust host.</attachment>",
            metadata.len()
        ));
    }

    let limit = MAX_ATTACHMENT_CHARS_PER_FILE.min(maximum_chars).max(1);
    let file = tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(provider::cancelled_error()),
        result = tokio::fs::File::open(path) => result?,
    };
    let mut reader = BufReader::new(file).take((limit.saturating_mul(4) + 1) as u64);
    let mut bytes = Vec::new();
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => return Err(provider::cancelled_error()),
        result = reader.read_to_end(&mut bytes) => {
            result?;
        }
    }
    if !looks_like_text(&bytes) {
        return Ok(format!(
            "<attachment name=\"{escaped_name}\" size=\"{}\" status=\"metadata-only\">The selected file is not recognized as text.</attachment>",
            metadata.len()
        ));
    }
    let decoded = String::from_utf8_lossy(&bytes);
    let read_truncated = metadata.len() > bytes.len() as u64;
    Ok(format_attachment_body(
        &escaped_name,
        metadata.len(),
        &decoded,
        read_truncated,
        maximum_chars,
    ))
}

async fn await_legacy_attachment_preparation_with_timeout<T, F>(
    future: F,
    timeout: Duration,
    cancellation: &CancellationToken,
) -> AppResult<T>
where
    F: std::future::Future<Output = AppResult<T>>,
{
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err(provider::cancelled_error()),
        timed = tokio::time::timeout(timeout, future) => match timed {
            Ok(result) => result,
            Err(_) => Err(AppError::new(
                crate::error::codes::ATTACHMENT_TIMEOUT,
                "Attachment text extraction exceeded 20 seconds",
            )),
        }
    }
}

pub(super) async fn await_attachment_extraction<T: Send + 'static>(
    task: tokio::task::JoinHandle<AppResult<T>>,
    cancel: Option<Arc<AtomicBool>>,
    cancellation: &CancellationToken,
) -> AppResult<T> {
    await_attachment_extraction_with_timeout(
        task,
        cancel,
        MAX_ATTACHMENT_EXTRACTION_TIME,
        cancellation,
    )
    .await
}

fn invalid_pdf_attachment_error(detail: impl std::fmt::Display) -> AppError {
    AppError::new(
        crate::error::codes::INVALID_ATTACHMENT,
        format!("Cannot extract PDF attachment text: {detail}"),
    )
}

fn normalize_inline_encrypt_dictionary(
    bytes: &[u8],
    doc: lopdf::Document,
) -> std::io::Result<Vec<u8>> {
    let header_offset = bytes
        .windows(5)
        .position(|window| window == b"%PDF-")
        .unwrap_or(0);
    let encrypt_dict = doc
        .trailer
        .get(b"Encrypt")
        .and_then(lopdf::Object::as_dict)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?
        .clone();

    let mut incremental =
        lopdf::IncrementalDocument::create_from(bytes[header_offset..].to_vec(), doc);
    let encrypt_id = incremental
        .new_document
        .add_object(lopdf::Object::Dictionary(encrypt_dict));
    incremental
        .new_document
        .trailer
        .set("Encrypt", lopdf::Object::Reference(encrypt_id));
    incremental.new_document.trailer.remove(b"DecodeParms");

    let mut updated = Vec::with_capacity(bytes.len().saturating_sub(header_offset) + 512);
    incremental.save_to(&mut updated)?;
    Ok(updated)
}

fn load_and_decrypt_pdf_document(bytes: &[u8]) -> AppResult<lopdf::Document> {
    let mut doc = lopdf::Document::load_mem(bytes).map_err(invalid_pdf_attachment_error)?;

    if matches!(
        doc.trailer.get(b"Encrypt"),
        Ok(lopdf::Object::Dictionary(_))
    ) {
        let normalized_bytes =
            normalize_inline_encrypt_dictionary(bytes, doc).map_err(|error| {
                invalid_pdf_attachment_error(format!(
                    "encrypted PDF inline /Encrypt dictionary could not be normalized ({error})"
                ))
            })?;
        doc = lopdf::Document::load_mem(&normalized_bytes).map_err(|error| {
            invalid_pdf_attachment_error(format!(
                "encrypted PDF could not be reloaded after normalizing /Encrypt ({error})"
            ))
        })?;
    }

    if doc.is_encrypted() {
        doc.decrypt("").map_err(|error| {
            invalid_pdf_attachment_error(format!(
                "encrypted PDF requires a password or uses unsupported encryption ({error})"
            ))
        })?;
    }

    if doc.trailer.get(b"Encrypt").is_ok() {
        return Err(invalid_pdf_attachment_error(
            "encrypted PDF could not be decrypted",
        ));
    }

    Ok(doc)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ParsedPdfPage {
    pub page_number: u32,
    pub text: String,
    pub annotations: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ParsedPdfDocument {
    pub total_pages: usize,
    pub pages: Vec<ParsedPdfPage>,
    pub truncated: bool,
}

fn extract_pdf_freetext_annotations_for_page(
    doc: &lopdf::Document,
    page_num: u32,
    page_id: lopdf::ObjectId,
    max_chars: usize,
    seen_annot_ids: &mut std::collections::HashSet<lopdf::ObjectId>,
    total_freetext_count: &mut usize,
    cancel: &AtomicBool,
) -> AppResult<Vec<String>> {
    if max_chars == 0 || *total_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_TOTAL {
        return Ok(Vec::new());
    }
    let Ok(page_dict) = doc.get_dictionary(page_id) else {
        return Ok(Vec::new());
    };
    let Ok(annots_obj) = page_dict.get_deref(b"Annots", doc) else {
        return Ok(Vec::new());
    };
    let Ok(annots_array) = annots_obj.as_array() else {
        return Ok(Vec::new());
    };

    let mut body_edits = Vec::new();
    let mut free_notes = Vec::new();
    let mut page_freetext_count = 0usize;
    let mut running_chars = 0usize;

    for (annot_idx, annot_item) in annots_array.iter().enumerate() {
        if annot_idx & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if running_chars >= max_chars
            || page_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_PER_PAGE
            || *total_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_TOTAL
        {
            break;
        }
        let annot_dict = match annot_item {
            lopdf::Object::Reference(id) => {
                if !seen_annot_ids.insert(*id) {
                    continue;
                }
                match doc.get_dictionary(*id) {
                    Ok(dict) => dict,
                    Err(_) => continue,
                }
            }
            lopdf::Object::Dictionary(dict) => dict,
            _ => continue,
        };
        let is_freetext = annot_dict
            .get_deref(b"Subtype", doc)
            .and_then(lopdf::Object::as_name)
            .is_ok_and(|name| name == b"FreeText");
        if !is_freetext {
            continue;
        }
        page_freetext_count = page_freetext_count.saturating_add(1);
        *total_freetext_count = total_freetext_count.saturating_add(1);

        let remaining_chars = max_chars.saturating_sub(running_chars);
        let max_content_bytes = remaining_chars
            .saturating_add(1)
            .saturating_mul(4)
            .clamp(64, MAX_PDF_TEXT_STRING_BYTES);
        let Some(raw_contents) = annot_dict
            .get_deref(b"Contents", doc)
            .ok()
            .and_then(|obj| decode_pdf_text_string_limited(obj, max_content_bytes))
        else {
            continue;
        };
        let normalized = raw_contents.replace("\r\n", "\n").replace('\r', "\n");
        let trimmed = normalized.trim();
        if trimmed.is_empty() {
            continue;
        }
        let bounded = slice_prefix_chars(trimmed, remaining_chars);
        let bounded_chars = bounded.chars().count();
        if bounded_chars == 0 {
            break;
        }
        if is_wae_body_edit(annot_dict, doc) {
            body_edits.push(bounded.to_owned());
        } else {
            free_notes.push(bounded.to_owned());
        }
        running_chars = running_chars.saturating_add(bounded_chars);
    }

    let mut sections = Vec::new();
    if !body_edits.is_empty() {
        sections.push(format!(
            "[Edited Body Text on Page {page_num}]\n{}",
            body_edits.join("\n")
        ));
    }
    if !free_notes.is_empty() {
        let formatted_notes = free_notes
            .iter()
            .map(|note| format!("- {note}"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!(
            "[Annotations on Page {page_num}]\n{formatted_notes}"
        ));
    }
    Ok(sections)
}

pub(super) fn extract_pdf_pages_structured(
    path: &std::path::Path,
    start_page: Option<u32>,
    end_page: Option<u32>,
    search: Option<&str>,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<ParsedPdfDocument> {
    check_extraction_cancelled(cancel)?;
    let bytes = std::fs::read(path).map_err(invalid_pdf_attachment_error)?;
    check_extraction_cancelled(cancel)?;

    let doc = load_and_decrypt_pdf_document(&bytes)?;
    check_extraction_cancelled(cancel)?;

    let pages_map = doc.get_pages();
    let total_pages = pages_map.len();
    let needle = search
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);

    let mut pages = Vec::new();
    let mut seen_annot_ids = std::collections::HashSet::new();
    let mut total_freetext_count = 0usize;
    let mut used_chars = 0usize;
    let mut truncated = false;

    for (page_num, page_id) in pages_map {
        check_extraction_cancelled(cancel)?;
        if let Some(sp) = start_page {
            if page_num < sp {
                continue;
            }
        }
        if let Some(ep) = end_page {
            if page_num > ep {
                break;
            }
        }
        if used_chars >= max_total_chars {
            truncated = true;
            break;
        }

        let mut page_text = String::new();
        {
            let mut output = pdf_extract::PlainTextOutput::new(&mut page_text);
            pdf_extract::output_doc_page(&doc, &mut output, page_num)
                .map_err(invalid_pdf_attachment_error)?;
        }
        check_extraction_cancelled(cancel)?;

        let remaining_for_annots = max_total_chars.saturating_sub(used_chars);
        let annotations = extract_pdf_freetext_annotations_for_page(
            &doc,
            page_num,
            page_id,
            remaining_for_annots,
            &mut seen_annot_ids,
            &mut total_freetext_count,
            cancel,
        )?;

        let trimmed_text = page_text.trim().to_owned();
        if let Some(ref query) = needle {
            let text_hit = trimmed_text.to_lowercase().contains(query);
            let annot_hit = annotations
                .iter()
                .any(|entry| entry.to_lowercase().contains(query));
            if !text_hit && !annot_hit {
                continue;
            }
        }

        let remaining = max_total_chars.saturating_sub(used_chars);
        let text_chars = trimmed_text.chars().count();
        let (final_text, final_annotations) = if text_chars > remaining {
            truncated = true;
            (truncate_chars(&trimmed_text, remaining), Vec::new())
        } else {
            let mut after_text = remaining.saturating_sub(text_chars);
            let mut kept_annotations = Vec::new();
            for annot in annotations {
                if after_text == 0 {
                    truncated = true;
                    break;
                }
                let annot_chars = annot.chars().count();
                if annot_chars > after_text {
                    kept_annotations.push(truncate_chars(&annot, after_text));
                    after_text = 0;
                    truncated = true;
                    break;
                }
                after_text = after_text.saturating_sub(annot_chars);
                kept_annotations.push(annot);
            }
            (trimmed_text, kept_annotations)
        };

        used_chars = used_chars
            .saturating_add(final_text.chars().count())
            .saturating_add(
                final_annotations
                    .iter()
                    .map(|entry| entry.chars().count())
                    .sum::<usize>(),
            );
        pages.push(ParsedPdfPage {
            page_number: page_num,
            text: final_text,
            annotations: final_annotations,
        });
        if truncated {
            break;
        }
    }

    Ok(ParsedPdfDocument {
        total_pages,
        pages,
        truncated,
    })
}

pub(super) fn extract_pdf_attachment_text(
    path: &std::path::Path,
    maximum_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<String> {
    check_extraction_cancelled(cancel)?;
    let bytes = std::fs::read(path).map_err(invalid_pdf_attachment_error)?;
    check_extraction_cancelled(cancel)?;

    let doc = load_and_decrypt_pdf_document(&bytes)?;
    check_extraction_cancelled(cancel)?;

    let mut body_text = String::new();
    {
        let mut output = pdf_extract::PlainTextOutput::new(&mut body_text);
        pdf_extract::output_doc(&doc, &mut output).map_err(invalid_pdf_attachment_error)?;
    }
    check_extraction_cancelled(cancel)?;

    let limit = maximum_chars.saturating_add(1);
    if body_text.chars().count() >= limit {
        return Ok(truncate_chars(&body_text, limit));
    }

    let trimmed_body = body_text.trim_end();
    let body_has_text = !trimmed_body.trim().is_empty();
    let sep_chars = if body_has_text { 2 } else { 0 };
    let used_chars = if body_has_text {
        trimmed_body.chars().count()
    } else {
        0
    };
    let remaining_budget = limit.saturating_sub(used_chars.saturating_add(sep_chars));
    if remaining_budget == 0 {
        return Ok(truncate_chars(&body_text, limit));
    }

    let annotations_text = extract_pdf_freetext_annotations(&doc, remaining_budget, cancel)?;
    if annotations_text.is_empty() {
        return Ok(body_text);
    }

    let combined = if body_has_text {
        format!("{trimmed_body}\n\n{annotations_text}")
    } else {
        annotations_text
    };
    Ok(truncate_chars(&combined, limit))
}

fn extract_pdf_freetext_annotations(
    doc: &lopdf::Document,
    max_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<String> {
    if max_chars == 0 {
        return Ok(String::new());
    }
    let mut sections = Vec::new();
    let mut total_chars = 0usize;
    let mut seen_annot_ids = std::collections::HashSet::new();
    let mut total_freetext_count = 0usize;

    for (page_num, page_id) in doc.get_pages() {
        check_extraction_cancelled(cancel)?;
        if total_chars >= max_chars || total_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_TOTAL {
            break;
        }
        let Ok(page_dict) = doc.get_dictionary(page_id) else {
            continue;
        };
        let Ok(annots_obj) = page_dict.get_deref(b"Annots", doc) else {
            continue;
        };
        let Ok(annots_array) = annots_obj.as_array() else {
            continue;
        };

        let mut body_edits = Vec::new();
        let mut free_notes = Vec::new();
        let mut page_freetext_count = 0usize;
        let mut running_chars = total_chars;

        for (annot_idx, annot_item) in annots_array.iter().enumerate() {
            if annot_idx & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
                check_extraction_cancelled(cancel)?;
            }
            if running_chars >= max_chars
                || page_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_PER_PAGE
                || total_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_TOTAL
            {
                break;
            }
            let annot_dict = match annot_item {
                lopdf::Object::Reference(id) => {
                    if !seen_annot_ids.insert(*id) {
                        continue;
                    }
                    match doc.get_dictionary(*id) {
                        Ok(dict) => dict,
                        Err(_) => continue,
                    }
                }
                lopdf::Object::Dictionary(dict) => dict,
                _ => continue,
            };
            let is_freetext = annot_dict
                .get_deref(b"Subtype", doc)
                .and_then(lopdf::Object::as_name)
                .is_ok_and(|name| name == b"FreeText");
            if !is_freetext {
                continue;
            }
            page_freetext_count = page_freetext_count.saturating_add(1);
            total_freetext_count = total_freetext_count.saturating_add(1);

            let remaining_chars = max_chars.saturating_sub(running_chars);
            let max_content_bytes = remaining_chars
                .saturating_add(1)
                .saturating_mul(4)
                .clamp(64, MAX_PDF_TEXT_STRING_BYTES);
            let Some(raw_contents) = annot_dict
                .get_deref(b"Contents", doc)
                .ok()
                .and_then(|obj| decode_pdf_text_string_limited(obj, max_content_bytes))
            else {
                continue;
            };
            let normalized = raw_contents.replace("\r\n", "\n").replace('\r', "\n");
            let trimmed = normalized.trim();
            if trimmed.is_empty() {
                continue;
            }
            let bounded = slice_prefix_chars(trimmed, remaining_chars);
            let bounded_chars = bounded.chars().count();
            if bounded_chars == 0 {
                break;
            }
            if is_wae_body_edit(annot_dict, doc) {
                let sep = if body_edits.is_empty() { 0 } else { 1 };
                body_edits.push(bounded.to_owned());
                running_chars = running_chars
                    .saturating_add(sep)
                    .saturating_add(bounded_chars);
            } else {
                let sep = if free_notes.is_empty() { 0 } else { 1 };
                free_notes.push(bounded.to_owned());
                running_chars = running_chars
                    .saturating_add(sep)
                    .saturating_add(2)
                    .saturating_add(bounded_chars);
            }
            if running_chars >= max_chars {
                break;
            }
        }

        if !body_edits.is_empty() {
            let section = format!(
                "[Edited Body Text on Page {page_num}]\n{}",
                body_edits.join("\n")
            );
            let sep = if sections.is_empty() { 0 } else { 2 };
            total_chars = total_chars
                .saturating_add(sep)
                .saturating_add(section.chars().count());
            sections.push(section);
            if total_chars >= max_chars {
                break;
            }
        }
        if !free_notes.is_empty() {
            let formatted_notes = free_notes
                .iter()
                .map(|note| format!("- {note}"))
                .collect::<Vec<_>>()
                .join("\n");
            let section = format!("[Annotations on Page {page_num}]\n{formatted_notes}");
            let sep = if sections.is_empty() { 0 } else { 2 };
            total_chars = total_chars
                .saturating_add(sep)
                .saturating_add(section.chars().count());
            sections.push(section);
            if total_chars >= max_chars {
                break;
            }
        }
        if running_chars >= max_chars || total_freetext_count >= MAX_PDF_FREETEXT_ANNOTATIONS_TOTAL
        {
            break;
        }
    }

    Ok(truncate_chars(&sections.join("\n\n"), max_chars))
}

fn is_wae_body_edit(annot_dict: &lopdf::Dictionary, doc: &lopdf::Document) -> bool {
    let Ok(wae_dict) = annot_dict
        .get_deref(b"WAE", doc)
        .and_then(lopdf::Object::as_dict)
    else {
        return false;
    };
    let valid_version = match wae_dict.get_deref(b"Version", doc) {
        Ok(lopdf::Object::Integer(1)) => true,
        Ok(lopdf::Object::Real(value)) => (*value - 1.0).abs() < f32::EPSILON,
        _ => false,
    };
    if !valid_version {
        return false;
    }
    let is_text_kind = match wae_dict.get_deref(b"Kind", doc) {
        Ok(lopdf::Object::Name(name)) => name == b"Text",
        Ok(obj) => decode_pdf_text_string(obj).is_some_and(|kind| kind == "Text"),
        Err(_) => false,
    };
    if !is_text_kind {
        return false;
    }
    let Some(payload_str) = wae_dict
        .get_deref(b"Payload", doc)
        .ok()
        .and_then(decode_pdf_text_string)
    else {
        return false;
    };
    if payload_str.len() > MAX_WAE_PAYLOAD_BYTES {
        return false;
    }
    let Ok(payload) = serde_json::from_str::<Value>(&payload_str) else {
        return false;
    };
    payload
        .as_object()
        .and_then(|obj| obj.get("baseline"))
        .and_then(Value::as_f64)
        .is_some_and(|baseline| baseline.is_finite() && baseline >= 0.0)
}

fn decode_pdf_text_string(obj: &lopdf::Object) -> Option<String> {
    decode_pdf_text_string_limited(obj, MAX_PDF_TEXT_STRING_BYTES)
}

fn decode_pdf_text_string_limited(obj: &lopdf::Object, max_bytes: usize) -> Option<String> {
    let raw_bytes = obj.as_str().ok()?;
    if max_bytes == 0 {
        return Some(String::new());
    }
    if let Some(utf16_bytes) = raw_bytes.strip_prefix(b"\xFE\xFF") {
        let capped_len = utf16_bytes.len().min(max_bytes) & !1;
        let mut units: Vec<u16> = utf16_bytes[..capped_len]
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        if capped_len < utf16_bytes.len()
            && units
                .last()
                .is_some_and(|unit| (0xD800..=0xDBFF).contains(unit))
        {
            units.pop();
        }
        return Some(String::from_utf16_lossy(&units));
    }
    if let Some(utf8_bytes) = raw_bytes.strip_prefix(b"\xEF\xBB\xBF") {
        let capped = &utf8_bytes[..utf8_bytes.len().min(max_bytes)];
        let trimmed = if capped.len() < utf8_bytes.len() {
            trim_incomplete_utf8_tail(capped)
        } else {
            capped
        };
        return Some(String::from_utf8_lossy(trimmed).into_owned());
    }
    let bytes = &raw_bytes[..raw_bytes.len().min(max_bytes)];
    if bytes.is_ascii() {
        return Some(String::from_utf8_lossy(bytes).into_owned());
    }
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return Some(utf8.to_owned());
    }
    if bytes.len() < raw_bytes.len() {
        let trimmed = trim_incomplete_utf8_tail(bytes);
        if !trimmed.is_empty() {
            if let Ok(utf8) = std::str::from_utf8(trimmed) {
                return Some(utf8.to_owned());
            }
        }
    }
    let truncated_obj;
    let decode_target = if bytes.len() < raw_bytes.len() {
        truncated_obj = lopdf::Object::String(bytes.to_vec(), lopdf::StringFormat::Literal);
        &truncated_obj
    } else {
        obj
    };
    lopdf::decode_text_string(decode_target)
        .ok()
        .or_else(|| Some(String::from_utf8_lossy(bytes).into_owned()))
}

async fn await_attachment_extraction_with_timeout<T: Send + 'static>(
    mut task: tokio::task::JoinHandle<AppResult<T>>,
    cancel: Option<Arc<AtomicBool>>,
    timeout: Duration,
    cancellation: &CancellationToken,
) -> AppResult<T> {
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => {
            if let Some(cancel) = cancel {
                cancel.store(true, Ordering::Relaxed);
            }
            task.abort();
            Err(provider::cancelled_error())
        }
        timed = tokio::time::timeout(timeout, &mut task) => match timed {
            Ok(result) => result.map_err(|error| {
                AppError::internal(format!("Attachment extraction task failed: {error}"))
            })?,
            Err(_) => {
                if let Some(cancel) = cancel {
                    cancel.store(true, Ordering::Relaxed);
                }
                task.abort();
                Err(AppError::new(
                    crate::error::codes::ATTACHMENT_TIMEOUT,
                    "Attachment text extraction exceeded 20 seconds",
                ))
            }
        }
    }
}

pub(super) fn format_extracted_attachment(
    escaped_name: &str,
    size: u64,
    extracted: &str,
    maximum_chars: usize,
) -> String {
    format_attachment_body(escaped_name, size, extracted, false, maximum_chars)
}

fn truncate_escaped_xml(value: &str, max_escaped_chars: usize) -> (String, bool) {
    let mut out = String::new();
    let mut used = 0usize;
    for ch in value.chars() {
        let escaped = match ch {
            '&' => "&amp;",
            '<' => "&lt;",
            '>' => "&gt;",
            '"' => "&quot;",
            '\'' => "&apos;",
            _ => {
                if used + 1 > max_escaped_chars {
                    return (out, true);
                }
                out.push(ch);
                used += 1;
                continue;
            }
        };
        let len = escaped.len();
        if used + len > max_escaped_chars {
            return (out, true);
        }
        out.push_str(escaped);
        used += len;
    }
    (out, false)
}

fn format_attachment_body(
    escaped_name: &str,
    size: u64,
    body: &str,
    already_truncated: bool,
    maximum_chars: usize,
) -> String {
    let full_open = format!("<attachment name=\"{escaped_name}\" size=\"{size}\">\n");
    let truncated_open =
        format!("<attachment name=\"{escaped_name}\" size=\"{size}\" status=\"truncated\">\n");
    let close = "\n</attachment>";

    if !already_truncated {
        let full_wrapper_chars = full_open.chars().count() + close.chars().count();
        if maximum_chars >= full_wrapper_chars {
            let max_body_chars =
                MAX_ATTACHMENT_CHARS_PER_FILE.min(maximum_chars - full_wrapper_chars);
            let (escaped, clipped) = truncate_escaped_xml(body, max_body_chars);
            if !clipped {
                return format!("{full_open}{escaped}{close}");
            }
        }
    }

    let truncated_wrapper_chars = truncated_open.chars().count() + close.chars().count();
    let max_body_chars =
        MAX_ATTACHMENT_CHARS_PER_FILE.min(maximum_chars.saturating_sub(truncated_wrapper_chars));
    let (escaped, _) = truncate_escaped_xml(body, max_body_chars);
    format!("{truncated_open}{escaped}{close}")
}

fn format_omitted_attachments_note(names: &[String], max_chars: usize) -> String {
    if names.is_empty() || max_chars == 0 {
        return String::new();
    }
    let open = format!("<omitted_attachments count=\"{}\">", names.len());
    let close = "</omitted_attachments>";
    let wrapper_len = open.chars().count() + close.chars().count();
    if max_chars < wrapper_len {
        let self_closing = format!("<omitted_attachments count=\"{}\"/>", names.len());
        if self_closing.chars().count() <= max_chars {
            return self_closing;
        }
        let minimal = "<omitted_attachments/>";
        if minimal.chars().count() <= max_chars {
            return minimal.to_owned();
        }
        return String::new();
    }

    let body_budget = max_chars - wrapper_len;
    let escaped_names: Vec<String> = names.iter().map(|name| escape_xml(name)).collect();
    let full_list = escaped_names.join(", ");
    if full_list.chars().count() <= body_budget {
        return format!("{open}{full_list}{close}");
    }

    let mut body = String::new();
    let mut included = 0usize;
    for (index, escaped_name) in escaped_names.iter().enumerate() {
        let remaining_after = escaped_names.len() - index - 1;
        let suffix = if remaining_after > 0 {
            format!(", +{remaining_after} more")
        } else {
            String::new()
        };
        let sep = if included > 0 { ", " } else { "" };
        let candidate_len = body.chars().count()
            + sep.chars().count()
            + escaped_name.chars().count()
            + suffix.chars().count();
        if candidate_len <= body_budget {
            body.push_str(sep);
            body.push_str(escaped_name);
            included += 1;
        } else {
            break;
        }
    }
    let omitted_from_list = escaped_names.len() - included;
    if omitted_from_list > 0 {
        let suffix = if included > 0 {
            format!(", +{omitted_from_list} more")
        } else {
            format!("+{omitted_from_list} more")
        };
        if body.chars().count() + suffix.chars().count() <= body_budget {
            body.push_str(&suffix);
        } else if included == 0 {
            let (clipped, _) = truncate_escaped_xml(&names[0], body_budget);
            body.push_str(&clipped);
        }
    }
    format!("{open}{body}{close}")
}

pub(super) async fn file_fingerprint(path: &std::path::Path) -> AppResult<(u64, u128)> {
    let metadata = tokio::fs::metadata(path).await?;
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Ok((metadata.len(), modified_nanos))
}

#[allow(dead_code)]
pub(super) fn extract_zipped_document_text(
    path: &PathBuf,
    extension: &str,
    maximum_chars: usize,
) -> AppResult<String> {
    extract_zipped_document_text_with_cancel(
        path,
        extension,
        maximum_chars,
        &AtomicBool::new(false),
    )
}

fn extract_zipped_document_text_with_cancel(
    path: &PathBuf,
    extension: &str,
    maximum_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<String> {
    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    extract_zipped_document_text_reader_with_cancel(file, extension, maximum_chars, cancel)
}

#[allow(dead_code)]
pub(super) fn extract_zipped_document_text_bytes(
    bytes: &[u8],
    extension: &str,
    maximum_chars: usize,
) -> AppResult<String> {
    extract_zipped_document_text_bytes_with_cancel(
        bytes,
        extension,
        maximum_chars,
        &AtomicBool::new(false),
    )
}

fn extract_zipped_document_text_bytes_with_cancel(
    bytes: &[u8],
    extension: &str,
    maximum_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<String> {
    extract_zipped_document_text_reader_with_cancel(
        Cursor::new(bytes),
        extension,
        maximum_chars,
        cancel,
    )
}

#[allow(dead_code)]
pub(super) fn extract_zipped_document_text_reader<R: Read + Seek>(
    reader: R,
    extension: &str,
    maximum_chars: usize,
) -> AppResult<String> {
    extract_zipped_document_text_reader_with_cancel(
        reader,
        extension,
        maximum_chars,
        &AtomicBool::new(false),
    )
}

fn extract_zipped_document_text_reader_with_cancel<R: Read + Seek>(
    reader: R,
    extension: &str,
    maximum_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<String> {
    check_extraction_cancelled(cancel)?;
    let mut archive = zip::ZipArchive::new(reader).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }
    if extension == "xlsx" {
        return extract_xlsx_structured_reader(&mut archive, maximum_chars, cancel);
    }
    let mut selected = Vec::new();
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        let Some(raw_name) = archive.name_for_index(index) else {
            continue;
        };
        let name = raw_name.replace('\\', "/");
        if selected_attachment_part(extension, &name) {
            selected.push((index, name));
        }
    }
    selected.sort_by(|left, right| natural_part_order(&left.1, &right.1));

    let mut text = String::new();
    let mut text_chars = 0usize;
    let mut total_uncompressed = 0u64;
    for (index, name) in selected {
        check_extraction_cancelled(cancel)?;
        let mut entry = archive.by_index(index).map_err(|error| {
            AppError::new(
                crate::error::codes::INVALID_ATTACHMENT,
                format!("Cannot read document attachment part: {error}"),
            )
        })?;
        total_uncompressed = total_uncompressed.saturating_add(entry.size());
        if total_uncompressed > MAX_ATTACHMENT_XML_BYTES {
            return Err(AppError::new(
                crate::error::codes::ATTACHMENT_DECOMPRESSION_LIMIT,
                "Document attachment exceeded the 16 MiB XML extraction limit",
            ));
        }
        let entry_size = entry.size();
        let mut bytes = Vec::with_capacity(entry_size.min(1024 * 1024) as usize);
        entry
            .by_ref()
            .take(entry_size.saturating_add(1))
            .read_to_end(&mut bytes)?;
        let part_text = extract_xml_text_with_cancel(&bytes, cancel)?;
        if !part_text.is_empty() {
            if !text.is_empty() {
                text.push_str("\n\n");
                text_chars = text_chars.saturating_add(2);
            }
            if (extension == "pptx" && name.contains("/slides/slide"))
                || (extension == "xlsx" && name.contains("/worksheets/"))
            {
                let header = format!("[{}]\n", display_part_name(&name));
                text_chars = text_chars.saturating_add(header.chars().count());
                text.push_str(&header);
            }
            text_chars = text_chars.saturating_add(part_text.chars().count());
            text.push_str(&part_text);
            if text_chars >= maximum_chars {
                break;
            }
        }
    }
    if text.trim().is_empty() {
        Ok("The document contained no extractable text.".to_owned())
    } else {
        Ok(truncate_chars(&text, maximum_chars.saturating_add(1)))
    }
}

pub(super) fn selected_attachment_part(extension: &str, name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    match extension {
        "docx" => {
            lower == "word/document.xml"
                || lower.starts_with("word/header") && lower.ends_with(".xml")
                || lower.starts_with("word/footer") && lower.ends_with(".xml")
                || matches!(
                    lower.as_str(),
                    "word/footnotes.xml" | "word/endnotes.xml" | "word/comments.xml"
                )
        }
        "pptx" => {
            lower.starts_with("ppt/slides/slide")
                && lower.ends_with(".xml")
                && !lower.contains("/_rels/")
        }
        "xlsx" => {
            lower == "xl/sharedstrings.xml"
                || lower.starts_with("xl/worksheets/sheet") && lower.ends_with(".xml")
        }
        "ods" => lower == "content.xml",
        _ => false,
    }
}

pub(super) fn natural_part_order(left: &str, right: &str) -> std::cmp::Ordering {
    part_number(left)
        .cmp(&part_number(right))
        .then_with(|| left.cmp(right))
}

pub(super) fn part_number(name: &str) -> u64 {
    name.rsplit('/')
        .next()
        .unwrap_or(name)
        .chars()
        .filter(|character| character.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(0)
}

pub(super) fn display_part_name(name: &str) -> String {
    name.rsplit('/')
        .next()
        .unwrap_or(name)
        .trim_end_matches(".xml")
        .to_owned()
}

#[allow(dead_code)]
pub(super) fn extract_xml_text(bytes: &[u8]) -> AppResult<String> {
    extract_xml_text_with_cancel(bytes, &AtomicBool::new(false))
}

fn extract_xml_text_with_cancel(bytes: &[u8], cancel: &AtomicBool) -> AppResult<String> {
    use quick_xml::{escape::unescape, events::Event, Reader};

    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().trim_text(true);
    let mut output = String::new();
    let mut event_count = 0usize;
    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Text(event)) => {
                let decoded = event.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML text: {error}"),
                    )
                })?;
                let decoded = unescape(&decoded).map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML escape: {error}"),
                    )
                })?;
                let value = decoded.trim();
                if !value.is_empty() {
                    if !output.is_empty() {
                        output.push(' ');
                    }
                    output.push_str(value);
                }
            }
            Ok(Event::CData(event)) => {
                let decoded = event.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML CDATA: {error}"),
                    )
                })?;
                let value = decoded.trim();
                if !value.is_empty() {
                    if !output.is_empty() {
                        output.push(' ');
                    }
                    output.push_str(value);
                }
            }
            Ok(Event::GeneralRef(event)) => {
                let reference = event.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML reference: {error}"),
                    )
                })?;
                let value = resolve_xml_reference(&reference)?;
                if !output.is_empty() {
                    output.push(' ');
                }
                output.push(value);
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse document attachment XML: {error}"),
                ))
            }
        }
    }
    Ok(output)
}

pub(super) fn resolve_xml_reference(reference: &str) -> AppResult<char> {
    let resolved = match reference {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        value if value.starts_with("#x") => u32::from_str_radix(&value[2..], 16)
            .ok()
            .and_then(char::from_u32),
        value if value.starts_with('#') => value[1..].parse().ok().and_then(char::from_u32),
        _ => None,
    };
    resolved.ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            "Document attachment contains an unsupported XML entity reference",
        )
    })
}

fn read_archive_entry_limited<R: Read + Seek>(
    archive: &mut zip::ZipArchive<R>,
    index: usize,
    total_uncompressed: &mut u64,
) -> AppResult<Vec<u8>> {
    let mut entry = archive.by_index(index).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot read document attachment part: {error}"),
        )
    })?;
    let entry_size = entry.size();
    *total_uncompressed = total_uncompressed.saturating_add(entry_size);
    if *total_uncompressed > MAX_ATTACHMENT_XML_BYTES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_DECOMPRESSION_LIMIT,
            "Document attachment exceeded the 16 MiB XML extraction limit",
        ));
    }
    let mut bytes = Vec::with_capacity(entry_size.min(1024 * 1024) as usize);
    entry
        .by_ref()
        .take(entry_size.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_ATTACHMENT_XML_BYTES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_DECOMPRESSION_LIMIT,
            "Document attachment exceeded the 16 MiB XML extraction limit",
        ));
    }
    Ok(bytes)
}

fn local_xml_name(name: &[u8]) -> &[u8] {
    name.rsplit(|byte| *byte == b':').next().unwrap_or(name)
}

fn decode_xml_text_event(event: &quick_xml::events::BytesText<'_>) -> AppResult<String> {
    let decoded = event.decode().map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Invalid XML text: {error}"),
        )
    })?;
    quick_xml::escape::unescape(&decoded)
        .map(|value| value.into_owned())
        .map_err(|error| {
            AppError::new(
                crate::error::codes::INVALID_ATTACHMENT,
                format!("Invalid XML escape: {error}"),
            )
        })
}

fn decode_xml_attr(attr: &quick_xml::events::attributes::Attribute<'_>) -> AppResult<String> {
    attr.normalized_value(quick_xml::XmlVersion::Implicit1_0)
        .map(|value| value.into_owned())
        .map_err(|error| {
            AppError::new(
                crate::error::codes::INVALID_ATTACHMENT,
                format!("Invalid XML attribute: {error}"),
            )
        })
}

fn parse_xlsx_workbook_sheets(bytes: &[u8]) -> AppResult<Vec<(String, String)>> {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_reader(bytes);
    let mut sheets = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e))
                if local_xml_name(e.name().as_ref()) == b"sheet" =>
            {
                let mut name = String::new();
                let mut rel_id = String::new();
                for attr in e.attributes().flatten() {
                    let key = attr.key.as_ref();
                    if key == b"name" {
                        name = decode_xml_attr(&attr)?;
                    } else if local_xml_name(key) == b"id" {
                        rel_id = decode_xml_attr(&attr)?;
                    }
                }
                if !name.is_empty() && !rel_id.is_empty() {
                    sheets.push((name, rel_id));
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse XLSX workbook XML: {error}"),
                ))
            }
        }
    }
    Ok(sheets)
}

fn parse_xlsx_workbook_rels(bytes: &[u8]) -> AppResult<HashMap<String, String>> {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_reader(bytes);
    let mut rels = HashMap::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e))
                if local_xml_name(e.name().as_ref()) == b"Relationship" =>
            {
                let mut id = String::new();
                let mut target = String::new();
                for attr in e.attributes().flatten() {
                    let key = attr.key.as_ref();
                    if key == b"Id" {
                        id = decode_xml_attr(&attr)?;
                    } else if key == b"Target" {
                        target = decode_xml_attr(&attr)?;
                    }
                }
                if !id.is_empty() && !target.is_empty() {
                    let normalized = normalize_xlsx_target(&target);
                    rels.insert(id, normalized);
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse XLSX relationships XML: {error}"),
                ))
            }
        }
    }
    Ok(rels)
}

fn normalize_xlsx_target(target: &str) -> String {
    let cleaned = target.replace('\\', "/");
    let stripped = cleaned.trim_start_matches('/');
    let prefixed = if stripped.to_ascii_lowercase().starts_with("xl/") {
        stripped.to_owned()
    } else {
        format!("xl/{stripped}")
    };
    let mut segments: Vec<&str> = Vec::new();
    for segment in prefixed.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    segments.join("/").to_ascii_lowercase()
}

fn parse_xlsx_shared_strings(bytes: &[u8], cancel: &AtomicBool) -> AppResult<Vec<String>> {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_reader(bytes);
    let mut strings = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut phonetic_depth = 0usize;
    let mut current = String::new();
    let mut event_count = 0usize;

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"si" => {
                    in_si = true;
                    current.clear();
                }
                b"rPh" if in_si => phonetic_depth += 1,
                b"t" if in_si && phonetic_depth == 0 => in_t = true,
                _ => {}
            },
            Ok(Event::Empty(ref e)) => {
                if local_xml_name(e.name().as_ref()) == b"si" {
                    strings.push(String::new());
                }
            }
            Ok(Event::End(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"si" => {
                    if in_si {
                        strings.push(std::mem::take(&mut current));
                        in_si = false;
                        in_t = false;
                        phonetic_depth = 0;
                    }
                }
                b"rPh" if phonetic_depth > 0 => phonetic_depth -= 1,
                b"t" => in_t = false,
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_si && in_t && phonetic_depth == 0 => {
                current.push_str(&decode_xml_text_event(e)?);
            }
            Ok(Event::CData(ref e)) if in_si && in_t && phonetic_depth == 0 => {
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML CDATA: {error}"),
                    )
                })?;
                current.push_str(&decoded);
            }
            Ok(Event::GeneralRef(ref e)) if in_si && in_t && phonetic_depth == 0 => {
                let reference = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML reference: {error}"),
                    )
                })?;
                current.push(resolve_xml_reference(&reference)?);
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse XLSX sharedStrings XML: {error}"),
                ))
            }
        }
    }
    Ok(strings)
}

fn col_index_to_letters(mut col_zero_based: usize) -> String {
    let mut letters = Vec::new();
    loop {
        letters.push((b'A' + (col_zero_based % 26) as u8) as char);
        if col_zero_based < 26 {
            break;
        }
        col_zero_based = col_zero_based / 26 - 1;
    }
    letters.into_iter().rev().collect()
}

fn parse_cell_ref(cell_ref: &str) -> Option<(usize, usize)> {
    let bytes = cell_ref.as_bytes();
    let mut split = 0usize;
    while split < bytes.len() && bytes[split].is_ascii_alphabetic() {
        split += 1;
    }
    if split == 0 || split == bytes.len() {
        return None;
    }
    let mut col = 0usize;
    for &byte in &bytes[..split] {
        let upper = byte.to_ascii_uppercase();
        if !upper.is_ascii_uppercase() {
            return None;
        }
        col = col
            .checked_mul(26)?
            .checked_add((upper - b'A') as usize + 1)?;
    }
    let row = cell_ref[split..].parse::<usize>().ok()?;
    if row == 0 || col == 0 {
        return None;
    }
    Some((row, col - 1))
}

fn push_sanitized_markdown_bounded(
    out: &mut String,
    written: &mut usize,
    value: &str,
    max_chars: usize,
) -> bool {
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                if *written >= max_chars {
                    return false;
                }
                out.push(' ');
                *written += 1;
            }
            '\n' => {
                if *written >= max_chars {
                    return false;
                }
                out.push(' ');
                *written += 1;
            }
            '|' => {
                if written.saturating_add(2) > max_chars {
                    return false;
                }
                out.push_str("\\|");
                *written += 2;
            }
            _ => {
                if *written >= max_chars {
                    return false;
                }
                out.push(ch);
                *written += 1;
            }
        }
    }
    true
}

fn sanitize_markdown_cell_bounded(value: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(trimmed.len().min(max_chars));
    let mut written = 0usize;
    push_sanitized_markdown_bounded(&mut out, &mut written, trimmed, max_chars);
    out
}

fn sanitize_markdown_formula_cell_bounded(value: &str, formula: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let clean_val = value.trim();
    let cap = if clean_val.is_empty() {
        formula.len().saturating_add(3)
    } else {
        clean_val
            .len()
            .saturating_add(formula.len())
            .saturating_add(4)
    };
    let mut out = String::with_capacity(cap.min(max_chars));
    let mut written = 0usize;
    if clean_val.is_empty() {
        if push_sanitized_markdown_bounded(&mut out, &mut written, "[=", max_chars)
            && push_sanitized_markdown_bounded(&mut out, &mut written, formula, max_chars)
        {
            push_sanitized_markdown_bounded(&mut out, &mut written, "]", max_chars);
        }
    } else if push_sanitized_markdown_bounded(&mut out, &mut written, clean_val, max_chars)
        && push_sanitized_markdown_bounded(&mut out, &mut written, " [=", max_chars)
        && push_sanitized_markdown_bounded(&mut out, &mut written, formula, max_chars)
    {
        push_sanitized_markdown_bounded(&mut out, &mut written, "]", max_chars);
    }
    out
}

fn parse_xlsx_worksheet(
    bytes: &[u8],
    shared_strings: &[String],
    max_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<std::collections::BTreeMap<usize, std::collections::BTreeMap<usize, String>>> {
    use quick_xml::{events::Event, Reader};
    use std::collections::BTreeMap;

    if max_chars == 0 {
        return Ok(BTreeMap::new());
    }

    let mut reader = Reader::from_reader(bytes);
    let mut rows: BTreeMap<usize, BTreeMap<usize, String>> = BTreeMap::new();
    let mut estimated_chars = 0usize;
    let mut event_count = 0usize;
    let mut current_row_num = 0usize;
    let mut next_col_in_row = 0usize;
    let mut in_cell = false;
    let mut cell_row = 0usize;
    let mut cell_col = 0usize;
    let mut cell_type = String::new();
    let mut in_v = false;
    let mut in_f = false;
    let mut in_is = false;
    let mut in_is_t = false;
    let mut value_buf = String::new();
    let mut value_buf_chars = 0usize;
    let mut formula_buf = String::new();
    let mut formula_buf_chars = 0usize;
    let mut inline_buf = String::new();
    let mut inline_buf_chars = 0usize;

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"row" => {
                    current_row_num = current_row_num.saturating_add(1);
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"r" {
                            if let Ok(text) = decode_xml_attr(&attr) {
                                if let Ok(parsed) = text.parse::<usize>() {
                                    if parsed > 0 {
                                        current_row_num = parsed;
                                    }
                                }
                            }
                        }
                    }
                    next_col_in_row = 0;
                }
                b"c" => {
                    in_cell = true;
                    cell_row = current_row_num.max(1);
                    cell_col = next_col_in_row;
                    cell_type.clear();
                    value_buf.clear();
                    value_buf_chars = 0;
                    formula_buf.clear();
                    formula_buf_chars = 0;
                    inline_buf.clear();
                    inline_buf_chars = 0;
                    for attr in e.attributes().flatten() {
                        let key = attr.key.as_ref();
                        if key == b"r" {
                            if let Ok(reference) = decode_xml_attr(&attr) {
                                if let Some((r, c)) = parse_cell_ref(&reference) {
                                    cell_row = r;
                                    cell_col = c;
                                }
                            }
                        } else if key == b"t" {
                            if let Ok(t) = decode_xml_attr(&attr) {
                                cell_type = t;
                            }
                        }
                    }
                    next_col_in_row = cell_col.saturating_add(1);
                }
                b"v" if in_cell => in_v = true,
                b"f" if in_cell => in_f = true,
                b"is" if in_cell => in_is = true,
                b"t" if in_cell && in_is => in_is_t = true,
                _ => {}
            },
            Ok(Event::End(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"v" => in_v = false,
                b"f" => in_f = false,
                b"is" => {
                    in_is = false;
                    in_is_t = false;
                }
                b"t" => in_is_t = false,
                b"c" if in_cell => {
                    in_cell = false;
                    in_v = false;
                    in_f = false;
                    in_is = false;
                    in_is_t = false;
                    let resolved_value: &str = match cell_type.as_str() {
                        "s" => value_buf
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|idx| shared_strings.get(idx))
                            .map(String::as_str)
                            .unwrap_or(""),
                        "inlineStr" => inline_buf.as_str(),
                        "b" => match value_buf.trim() {
                            "1" => "TRUE",
                            "0" => "FALSE",
                            other => other,
                        },
                        _ => value_buf.trim(),
                    };
                    let cell_budget = max_chars.saturating_sub(estimated_chars).saturating_add(1);
                    let formula = formula_buf.trim();
                    let sanitized = if !formula.is_empty() {
                        sanitize_markdown_formula_cell_bounded(resolved_value, formula, cell_budget)
                    } else {
                        sanitize_markdown_cell_bounded(resolved_value, cell_budget)
                    };
                    if !sanitized.is_empty() {
                        let cell_chars = sanitized.chars().count();
                        let row_entry = rows.entry(cell_row).or_default();
                        let was_empty = row_entry.is_empty();
                        let prev_chars = row_entry
                            .insert(cell_col, sanitized)
                            .map(|previous| previous.chars().count());
                        if was_empty {
                            // Minimum per-row overhead ("| 1 |\n" = 6 chars) is a strict lower
                            // bound for both Markdown table mode and wide row mode.
                            estimated_chars = estimated_chars.saturating_add(6);
                        }
                        match prev_chars {
                            Some(prev) => {
                                estimated_chars = estimated_chars
                                    .saturating_sub(prev)
                                    .saturating_add(cell_chars);
                            }
                            None => {
                                // Minimum per-cell overhead (" {val} |" or "A1={val}" = 3 + cell_chars).
                                estimated_chars =
                                    estimated_chars.saturating_add(cell_chars.saturating_add(3));
                            }
                        }
                        if estimated_chars > max_chars {
                            break;
                        }
                    }
                }
                b"row" if estimated_chars > max_chars => break,
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_cell => {
                let cell_buf_cap = max_chars
                    .saturating_sub(estimated_chars)
                    .saturating_add(XLSX_CELL_BUFFER_HEADROOM_CHARS);
                let text = decode_xml_text_event(e)?;
                if in_v {
                    push_str_capped_chars(
                        &mut value_buf,
                        &mut value_buf_chars,
                        &text,
                        cell_buf_cap,
                    );
                } else if in_f {
                    push_str_capped_chars(
                        &mut formula_buf,
                        &mut formula_buf_chars,
                        &text,
                        cell_buf_cap,
                    );
                } else if in_is_t {
                    push_str_capped_chars(
                        &mut inline_buf,
                        &mut inline_buf_chars,
                        &text,
                        cell_buf_cap,
                    );
                }
            }
            Ok(Event::CData(ref e)) if in_cell => {
                let cell_buf_cap = max_chars
                    .saturating_sub(estimated_chars)
                    .saturating_add(XLSX_CELL_BUFFER_HEADROOM_CHARS);
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML CDATA: {error}"),
                    )
                })?;
                if in_v {
                    push_str_capped_chars(
                        &mut value_buf,
                        &mut value_buf_chars,
                        &decoded,
                        cell_buf_cap,
                    );
                } else if in_f {
                    push_str_capped_chars(
                        &mut formula_buf,
                        &mut formula_buf_chars,
                        &decoded,
                        cell_buf_cap,
                    );
                } else if in_is_t {
                    push_str_capped_chars(
                        &mut inline_buf,
                        &mut inline_buf_chars,
                        &decoded,
                        cell_buf_cap,
                    );
                }
            }
            Ok(Event::GeneralRef(ref e)) if in_cell => {
                let cell_buf_cap = max_chars
                    .saturating_sub(estimated_chars)
                    .saturating_add(XLSX_CELL_BUFFER_HEADROOM_CHARS);
                let reference = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML reference: {error}"),
                    )
                })?;
                let ch = resolve_xml_reference(&reference)?;
                if in_v {
                    push_char_capped(&mut value_buf, &mut value_buf_chars, ch, cell_buf_cap);
                } else if in_f {
                    push_char_capped(&mut formula_buf, &mut formula_buf_chars, ch, cell_buf_cap);
                } else if in_is_t {
                    push_char_capped(&mut inline_buf, &mut inline_buf_chars, ch, cell_buf_cap);
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse XLSX worksheet XML: {error}"),
                ))
            }
        }
    }
    Ok(rows)
}

fn extract_xlsx_structured_reader<R: Read + Seek>(
    archive: &mut zip::ZipArchive<R>,
    maximum_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<String> {
    use std::collections::BTreeSet;

    check_extraction_cancelled(cancel)?;
    let mut by_lower_name: HashMap<String, (usize, String)> = HashMap::with_capacity(archive.len());
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if let Some(name) = archive.name_for_index(index) {
            let normalized = name.replace('\\', "/");
            by_lower_name.insert(normalized.to_ascii_lowercase(), (index, normalized));
        }
    }

    let mut total_uncompressed = 0u64;
    let shared_strings = if let Some(&(index, _)) = by_lower_name.get("xl/sharedstrings.xml") {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(archive, index, &mut total_uncompressed)?;
        parse_xlsx_shared_strings(&bytes, cancel)?
    } else {
        Vec::new()
    };

    let workbook_rels = if let Some(&(index, _)) = by_lower_name.get("xl/_rels/workbook.xml.rels") {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(archive, index, &mut total_uncompressed)?;
        parse_xlsx_workbook_rels(&bytes)?
    } else {
        HashMap::new()
    };

    let mut sheets_to_read: Vec<(String, usize)> = Vec::new();
    if let Some(&(index, _)) = by_lower_name.get("xl/workbook.xml") {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(archive, index, &mut total_uncompressed)?;
        for (sheet_name, rel_id) in parse_xlsx_workbook_sheets(&bytes)? {
            if let Some(target_lower) = workbook_rels.get(&rel_id) {
                if let Some(&(sheet_idx, _)) = by_lower_name.get(target_lower) {
                    sheets_to_read.push((sheet_name, sheet_idx));
                }
            }
        }
    }

    // Fallback when workbook.xml or relationships are absent.
    if sheets_to_read.is_empty() {
        let mut fallback: Vec<(usize, String)> = by_lower_name
            .iter()
            .filter_map(|(lower, (index, orig))| {
                (lower.starts_with("xl/worksheets/sheet") && lower.ends_with(".xml"))
                    .then_some((*index, orig.clone()))
            })
            .collect();
        fallback.sort_by(|left, right| natural_part_order(&left.1, &right.1));
        for (index, orig) in fallback {
            sheets_to_read.push((display_part_name(&orig), index));
        }
    }

    let mut output = String::new();
    let mut output_chars = 0usize;
    let push_str = |buf: &mut String, count: &mut usize, value: &str| {
        buf.push_str(value);
        *count = count.saturating_add(value.chars().count());
    };
    let push_char = |buf: &mut String, count: &mut usize, ch: char| {
        buf.push(ch);
        *count = count.saturating_add(1);
    };

    for (sheet_name, index) in sheets_to_read {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(archive, index, &mut total_uncompressed)?;
        let remaining_chars = maximum_chars.saturating_sub(output_chars);
        let rows = parse_xlsx_worksheet(&bytes, &shared_strings, remaining_chars, cancel)?;
        if rows.is_empty() {
            continue;
        }
        if !output.is_empty() {
            push_str(&mut output, &mut output_chars, "\n\n");
        }
        let sheet_header = format!("[Sheet: {sheet_name}]\n");
        push_str(&mut output, &mut output_chars, &sheet_header);

        let mut active_cols: BTreeSet<usize> = BTreeSet::new();
        for cells in rows.values() {
            active_cols.extend(cells.keys().copied());
        }
        let cols: Vec<usize> = active_cols.into_iter().collect();

        if cols.len() <= 26 {
            push_str(&mut output, &mut output_chars, "| Row |");
            for &col in &cols {
                push_char(&mut output, &mut output_chars, ' ');
                let letters = col_index_to_letters(col);
                push_str(&mut output, &mut output_chars, &letters);
                push_str(&mut output, &mut output_chars, " |");
            }
            push_str(&mut output, &mut output_chars, "\n| --- |");
            for _ in &cols {
                push_str(&mut output, &mut output_chars, " --- |");
            }
            push_char(&mut output, &mut output_chars, '\n');
            for (row_idx, (row_num, cells)) in rows.iter().enumerate() {
                if row_idx & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
                    check_extraction_cancelled(cancel)?;
                }
                let row_prefix = format!("| {row_num} |");
                push_str(&mut output, &mut output_chars, &row_prefix);
                for &col in &cols {
                    push_char(&mut output, &mut output_chars, ' ');
                    if let Some(val) = cells.get(&col) {
                        push_str(&mut output, &mut output_chars, val);
                    }
                    push_str(&mut output, &mut output_chars, " |");
                }
                push_char(&mut output, &mut output_chars, '\n');
                if output_chars >= maximum_chars {
                    break;
                }
            }
        } else {
            for (row_idx, (row_num, cells)) in rows.iter().enumerate() {
                if row_idx & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
                    check_extraction_cancelled(cancel)?;
                }
                let row_prefix = format!("Row {row_num}: ");
                push_str(&mut output, &mut output_chars, &row_prefix);
                for (pos, (&col, val)) in cells.iter().enumerate() {
                    if pos > 0 {
                        push_str(&mut output, &mut output_chars, " | ");
                    }
                    let cell_text = format!("{}{row_num}={val}", col_index_to_letters(col));
                    push_str(&mut output, &mut output_chars, &cell_text);
                }
                push_char(&mut output, &mut output_chars, '\n');
                if output_chars >= maximum_chars {
                    break;
                }
            }
        }

        if output_chars >= maximum_chars {
            break;
        }
    }

    if output.trim().is_empty() {
        Ok("The document contained no extractable text.".to_owned())
    } else {
        Ok(truncate_chars(
            output.trim_end(),
            maximum_chars.saturating_add(1),
        ))
    }
}

#[derive(Debug, Clone, Default)]
pub(super) struct SheetSliceOptions<'a> {
    pub sheet: Option<&'a str>,
    pub start_row: Option<usize>,
    pub max_rows: Option<usize>,
    pub search: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedSheet {
    pub name: String,
    pub rows: std::collections::BTreeMap<usize, std::collections::BTreeMap<usize, String>>,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedWorkbook {
    pub sheets: Vec<ParsedSheet>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub(super) struct SlicedWorkbookResult {
    pub content: String,
    pub total_sheets: usize,
    pub sheet_directory: Vec<Value>,
    pub matched_sheet: Option<String>,
    pub start_row: Option<usize>,
    pub end_row: Option<usize>,
    pub total_rows: Option<usize>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedSlide {
    pub slide_number: usize,
    pub name: String,
    pub text: String,
}

pub(super) fn extract_xlsx_workbook_structured(
    path: &std::path::Path,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<ParsedWorkbook> {
    let file = std::fs::File::open(path)?;
    extract_xlsx_workbook_structured_reader(file, max_total_chars, cancel)
}

fn extract_xlsx_workbook_structured_reader<R: Read + Seek>(
    reader: R,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<ParsedWorkbook> {
    check_extraction_cancelled(cancel)?;
    let mut archive = zip::ZipArchive::new(reader).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut by_lower_name: HashMap<String, (usize, String)> = HashMap::with_capacity(archive.len());
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if let Some(name) = archive.name_for_index(index) {
            let normalized = name.replace('\\', "/");
            by_lower_name.insert(normalized.to_ascii_lowercase(), (index, normalized));
        }
    }

    let mut total_uncompressed = 0u64;
    let shared_strings = if let Some(&(index, _)) = by_lower_name.get("xl/sharedstrings.xml") {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        parse_xlsx_shared_strings(&bytes, cancel)?
    } else {
        Vec::new()
    };

    let workbook_rels = if let Some(&(index, _)) = by_lower_name.get("xl/_rels/workbook.xml.rels") {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        parse_xlsx_workbook_rels(&bytes)?
    } else {
        HashMap::new()
    };

    let mut sheets_to_read: Vec<(String, usize)> = Vec::new();
    if let Some(&(index, _)) = by_lower_name.get("xl/workbook.xml") {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        for (sheet_name, rel_id) in parse_xlsx_workbook_sheets(&bytes)? {
            if let Some(target_lower) = workbook_rels.get(&rel_id) {
                if let Some(&(sheet_idx, _)) = by_lower_name.get(target_lower) {
                    sheets_to_read.push((sheet_name, sheet_idx));
                }
            }
        }
    }

    if sheets_to_read.is_empty() {
        let mut fallback: Vec<(usize, String)> = by_lower_name
            .iter()
            .filter_map(|(lower, (index, orig))| {
                (lower.starts_with("xl/worksheets/sheet") && lower.ends_with(".xml"))
                    .then_some((*index, orig.clone()))
            })
            .collect();
        fallback.sort_by(|left, right| natural_part_order(&left.1, &right.1));
        for (index, orig) in fallback {
            sheets_to_read.push((display_part_name(&orig), index));
        }
    }

    let mut sheets = Vec::with_capacity(sheets_to_read.len());
    let mut used_chars = 0usize;
    let mut truncated = false;
    for (sheet_name, index) in sheets_to_read {
        check_extraction_cancelled(cancel)?;
        if used_chars >= max_total_chars {
            truncated = true;
            sheets.push(ParsedSheet {
                name: sheet_name,
                rows: std::collections::BTreeMap::new(),
            });
            continue;
        }
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        let remaining = max_total_chars.saturating_sub(used_chars);
        let rows = parse_xlsx_worksheet(&bytes, &shared_strings, remaining, cancel)?;
        let sheet_chars: usize = rows
            .values()
            .flat_map(|cells| cells.values())
            .map(|value| value.chars().count().saturating_add(4))
            .sum();
        used_chars = used_chars.saturating_add(sheet_chars);
        if used_chars >= max_total_chars {
            truncated = true;
        }
        sheets.push(ParsedSheet {
            name: sheet_name,
            rows,
        });
    }

    Ok(ParsedWorkbook { sheets, truncated })
}

#[allow(dead_code)]
pub(super) fn extract_ods_workbook_structured(
    path: &std::path::Path,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<ParsedWorkbook> {
    use quick_xml::{escape::unescape, events::Event, Reader};
    use std::collections::BTreeMap;

    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut content_idx = None;
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if let Some(name) = archive.name_for_index(index) {
            if name.replace('\\', "/").eq_ignore_ascii_case("content.xml") {
                content_idx = Some(index);
                break;
            }
        }
    }
    let Some(index) = content_idx else {
        return Ok(ParsedWorkbook {
            sheets: Vec::new(),
            truncated: false,
        });
    };

    let mut total_uncompressed = 0u64;
    let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;

    let mut reader = Reader::from_reader(bytes.as_slice());
    reader.config_mut().trim_text(true);

    let mut sheets: Vec<ParsedSheet> = Vec::new();
    let mut current_sheet_name: Option<String> = None;
    let mut current_rows: BTreeMap<usize, BTreeMap<usize, String>> = BTreeMap::new();
    let mut current_row_num = 0usize;
    let mut current_col_idx = 0usize;
    let mut in_cell = false;
    let mut cell_repeat = 1usize;
    let mut cell_text = String::new();
    let mut used_chars = 0usize;
    let mut truncated = false;
    let mut event_count = 0usize;

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"table" => {
                    let mut name = format!("Sheet{}", sheets.len() + 1);
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"name" {
                            if let Ok(decoded) = decode_xml_attr(&attr) {
                                if !decoded.trim().is_empty() {
                                    name = decoded;
                                }
                            }
                        }
                    }
                    current_sheet_name = Some(name);
                    current_rows.clear();
                    current_row_num = 0;
                }
                b"table-row" if current_sheet_name.is_some() => {
                    current_row_num = current_row_num.saturating_add(1);
                    current_col_idx = 0;
                }
                b"table-cell" if current_sheet_name.is_some() => {
                    in_cell = true;
                    cell_text.clear();
                    cell_repeat = 1;
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"number-columns-repeated" {
                            if let Ok(decoded) = decode_xml_attr(&attr) {
                                if let Ok(parsed) = decoded.trim().parse::<usize>() {
                                    cell_repeat = parsed.clamp(1, 64);
                                }
                            }
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(ref e)) => {
                if e.local_name().as_ref() == b"table-cell" && current_sheet_name.is_some() {
                    let mut repeat = 1usize;
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"number-columns-repeated" {
                            if let Ok(decoded) = decode_xml_attr(&attr) {
                                if let Ok(parsed) = decoded.trim().parse::<usize>() {
                                    repeat = parsed.clamp(1, 64);
                                }
                            }
                        }
                    }
                    current_col_idx = current_col_idx.saturating_add(repeat);
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"table-cell" if in_cell => {
                    in_cell = false;
                    let trimmed = cell_text.trim();
                    if !trimmed.is_empty() && used_chars < max_total_chars {
                        let sanitized = sanitize_markdown_cell_bounded(
                            trimmed,
                            max_total_chars.saturating_sub(used_chars),
                        );
                        if !sanitized.is_empty() {
                            let row_entry = current_rows.entry(current_row_num).or_default();
                            for offset in 0..cell_repeat {
                                let col = current_col_idx.saturating_add(offset);
                                row_entry.insert(col, sanitized.clone());
                                used_chars =
                                    used_chars.saturating_add(sanitized.chars().count() + 4);
                                if used_chars >= max_total_chars {
                                    truncated = true;
                                    break;
                                }
                            }
                        }
                    }
                    current_col_idx = current_col_idx.saturating_add(cell_repeat);
                }
                b"table" => {
                    if let Some(name) = current_sheet_name.take() {
                        sheets.push(ParsedSheet {
                            name,
                            rows: std::mem::take(&mut current_rows),
                        });
                    }
                }
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_cell => {
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML text: {error}"),
                    )
                })?;
                let decoded = unescape(&decoded).map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML escape: {error}"),
                    )
                })?;
                let val = decoded.trim();
                if !val.is_empty() {
                    if !cell_text.is_empty() {
                        cell_text.push(' ');
                    }
                    cell_text.push_str(val);
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse ODS content XML: {error}"),
                ))
            }
        }
    }

    Ok(ParsedWorkbook { sheets, truncated })
}

fn render_sheet_rows(
    sheet_name: &str,
    selected_rows: &[(usize, &std::collections::BTreeMap<usize, String>)],
    max_chars: usize,
) -> (String, usize, bool) {
    use std::collections::BTreeSet;

    let mut output = String::new();
    let mut output_chars = 0usize;
    let mut truncated = false;
    let mut rendered_rows = 0usize;

    let push_str = |buf: &mut String, count: &mut usize, value: &str| {
        buf.push_str(value);
        *count = count.saturating_add(value.chars().count());
    };
    let push_char = |buf: &mut String, count: &mut usize, ch: char| {
        buf.push(ch);
        *count = count.saturating_add(1);
    };

    let sheet_header = format!("[Sheet: {sheet_name}]\n");
    push_str(&mut output, &mut output_chars, &sheet_header);

    if selected_rows.is_empty() {
        push_str(&mut output, &mut output_chars, "(No matching rows)");
        return (output, 0, false);
    }

    let mut active_cols: BTreeSet<usize> = BTreeSet::new();
    for (_, cells) in selected_rows {
        active_cols.extend(cells.keys().copied());
    }
    let cols: Vec<usize> = active_cols.into_iter().collect();

    if cols.len() <= 26 {
        push_str(&mut output, &mut output_chars, "| Row |");
        for &col in &cols {
            push_char(&mut output, &mut output_chars, ' ');
            let letters = col_index_to_letters(col);
            push_str(&mut output, &mut output_chars, &letters);
            push_str(&mut output, &mut output_chars, " |");
        }
        push_str(&mut output, &mut output_chars, "\n| --- |");
        for _ in &cols {
            push_str(&mut output, &mut output_chars, " --- |");
        }
        push_char(&mut output, &mut output_chars, '\n');

        for (row_num, cells) in selected_rows {
            let mut row_line = format!("| {row_num} |");
            for &col in &cols {
                row_line.push(' ');
                if let Some(val) = cells.get(&col) {
                    row_line.push_str(val);
                }
                row_line.push_str(" |");
            }
            row_line.push('\n');
            let line_chars = row_line.chars().count();
            if output_chars.saturating_add(line_chars) > max_chars {
                truncated = true;
                break;
            }
            push_str(&mut output, &mut output_chars, &row_line);
            rendered_rows = rendered_rows.saturating_add(1);
        }
    } else {
        for (row_num, cells) in selected_rows {
            let mut row_line = format!("Row {row_num}: ");
            for (pos, (&col, val)) in cells.iter().enumerate() {
                if pos > 0 {
                    row_line.push_str(" | ");
                }
                row_line.push_str(&format!("{}{row_num}={val}", col_index_to_letters(col)));
            }
            row_line.push('\n');
            let line_chars = row_line.chars().count();
            if output_chars.saturating_add(line_chars) > max_chars {
                truncated = true;
                break;
            }
            push_str(&mut output, &mut output_chars, &row_line);
            rendered_rows = rendered_rows.saturating_add(1);
        }
    }

    (output.trim_end().to_owned(), rendered_rows, truncated)
}

pub(super) fn slice_parsed_workbook(
    workbook: &ParsedWorkbook,
    options: &SheetSliceOptions<'_>,
    max_chars: usize,
) -> SlicedWorkbookResult {
    let total_sheets = workbook.sheets.len();
    let sheet_directory: Vec<Value> = workbook
        .sheets
        .iter()
        .enumerate()
        .map(|(index, sheet)| {
            json!({
                "index": index + 1,
                "name": sheet.name,
                "rowCount": sheet.rows.len(),
            })
        })
        .collect();

    let requested_sheet = options
        .sheet
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let needle = options
        .search
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);
    let max_rows = options.max_rows.unwrap_or(100).clamp(1, 500);
    let start_row = options.start_row.unwrap_or(1).max(1);

    let resolved_sheet = requested_sheet.and_then(|selector| {
        workbook
            .sheets
            .iter()
            .find(|sheet| sheet.name == selector)
            .or_else(|| {
                workbook
                    .sheets
                    .iter()
                    .find(|sheet| sheet.name.eq_ignore_ascii_case(selector))
            })
            .or_else(|| {
                selector
                    .parse::<usize>()
                    .ok()
                    .and_then(|idx| idx.checked_sub(1))
                    .and_then(|idx| workbook.sheets.get(idx))
            })
    });

    if let Some(sheet) = resolved_sheet {
        let filtered: Vec<(usize, &std::collections::BTreeMap<usize, String>)> = sheet
            .rows
            .iter()
            .filter(|(&row_num, cells)| {
                if row_num < start_row {
                    return false;
                }
                match needle.as_deref() {
                    Some(query) => cells
                        .values()
                        .any(|value| value.to_lowercase().contains(query)),
                    None => true,
                }
            })
            .map(|(&row_num, cells)| (row_num, cells))
            .collect();

        let total_matching = filtered.len();
        let slice_len = filtered.len().min(max_rows);
        let rows_capped = total_matching > slice_len;
        let selected = &filtered[..slice_len];
        let (rendered, rendered_count, char_truncated) =
            render_sheet_rows(&sheet.name, selected, max_chars);
        let actual_start = selected.first().map(|(row_num, _)| *row_num);
        let actual_end = if rendered_count > 0 {
            selected
                .get(rendered_count - 1)
                .map(|(row_num, _)| *row_num)
        } else {
            None
        };
        return SlicedWorkbookResult {
            content: truncate_chars(&rendered, max_chars),
            total_sheets,
            sheet_directory,
            matched_sheet: Some(sheet.name.clone()),
            start_row: actual_start,
            end_row: actual_end,
            total_rows: Some(sheet.rows.len()),
            truncated: workbook.truncated || rows_capped || char_truncated,
        };
    }

    if let Some(ref query) = needle {
        let mut sections = Vec::new();
        let mut used_chars = 0usize;
        let mut remaining_rows = max_rows;
        let mut truncated = workbook.truncated;
        for sheet in &workbook.sheets {
            if remaining_rows == 0 || used_chars >= max_chars {
                truncated = true;
                break;
            }
            let matching: Vec<(usize, &std::collections::BTreeMap<usize, String>)> = sheet
                .rows
                .iter()
                .filter(|(&row_num, cells)| {
                    row_num >= start_row
                        && cells
                            .values()
                            .any(|value| value.to_lowercase().contains(query))
                })
                .map(|(&row_num, cells)| (row_num, cells))
                .collect();
            if matching.is_empty() {
                continue;
            }
            let take = matching.len().min(remaining_rows);
            if matching.len() > take {
                truncated = true;
            }
            let budget = max_chars.saturating_sub(used_chars);
            let (rendered, rendered_count, char_trunc) =
                render_sheet_rows(&sheet.name, &matching[..take], budget);
            if char_trunc {
                truncated = true;
            }
            remaining_rows = remaining_rows.saturating_sub(rendered_count);
            used_chars = used_chars.saturating_add(rendered.chars().count() + 2);
            sections.push(rendered);
        }
        let content = if sections.is_empty() {
            "No matching rows found in workbook.".to_owned()
        } else {
            truncate_chars(&sections.join("\n\n"), max_chars)
        };
        return SlicedWorkbookResult {
            content,
            total_sheets,
            sheet_directory,
            matched_sheet: None,
            start_row: None,
            end_row: None,
            total_rows: None,
            truncated,
        };
    }

    let mut summary = String::new();
    if let Some(missing) = requested_sheet {
        summary.push_str(&format!("Requested sheet \"{missing}\" was not found.\n"));
    }
    summary.push_str("Available sheets:\n");
    for (index, sheet) in workbook.sheets.iter().enumerate() {
        summary.push_str(&format!(
            "- {}: {} ({} rows)\n",
            index + 1,
            sheet.name,
            sheet.rows.len()
        ));
    }
    let first_non_empty = workbook.sheets.iter().find(|sheet| !sheet.rows.is_empty());
    let mut truncated = workbook.truncated;
    let mut matched_sheet = None;
    let mut actual_start = None;
    let mut actual_end = None;
    let mut total_rows = None;
    if let Some(sheet) = first_non_empty {
        matched_sheet = Some(sheet.name.clone());
        total_rows = Some(sheet.rows.len());
        let preview_limit = options.max_rows.unwrap_or(30).clamp(1, 500);
        let rows: Vec<(usize, &std::collections::BTreeMap<usize, String>)> = sheet
            .rows
            .iter()
            .filter(|(&row_num, _)| row_num >= start_row)
            .take(preview_limit)
            .map(|(&row_num, cells)| (row_num, cells))
            .collect();
        if sheet.rows.len() > rows.len() {
            truncated = true;
        }
        let budget = max_chars.saturating_sub(summary.chars().count() + 2);
        let (rendered, rendered_count, char_trunc) = render_sheet_rows(&sheet.name, &rows, budget);
        if char_trunc {
            truncated = true;
        }
        actual_start = rows.first().map(|(row_num, _)| *row_num);
        actual_end = if rendered_count > 0 {
            rows.get(rendered_count - 1).map(|(row_num, _)| *row_num)
        } else {
            None
        };
        summary.push('\n');
        summary.push_str(&rendered);
    }

    SlicedWorkbookResult {
        content: truncate_chars(summary.trim_end(), max_chars),
        total_sheets,
        sheet_directory,
        matched_sheet,
        start_row: actual_start,
        end_row: actual_end,
        total_rows,
        truncated,
    }
}

#[allow(dead_code)]
fn extract_docx_xml_paragraphs(
    bytes: &[u8],
    max_remaining_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<(Vec<String>, usize, bool)> {
    use quick_xml::{escape::unescape, events::Event, Reader};

    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().trim_text(true);
    let mut blocks = Vec::new();
    let mut current = String::new();
    let mut in_paragraph = false;
    let mut used_chars = 0usize;
    let mut truncated = false;
    let mut event_count = 0usize;

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) if e.local_name().as_ref() == b"p" => {
                in_paragraph = true;
                current.clear();
            }
            Ok(Event::End(ref e)) if e.local_name().as_ref() == b"p" && in_paragraph => {
                in_paragraph = false;
                let trimmed = current.trim();
                if !trimmed.is_empty() {
                    let remaining = max_remaining_chars.saturating_sub(used_chars);
                    if remaining == 0 {
                        truncated = true;
                        break;
                    }
                    let trimmed_chars = trimmed.chars().count();
                    if trimmed_chars > remaining {
                        blocks.push(truncate_chars(trimmed, remaining));
                        used_chars = max_remaining_chars;
                        truncated = true;
                        break;
                    }
                    used_chars = used_chars.saturating_add(trimmed_chars);
                    blocks.push(trimmed.to_owned());
                }
                current.clear();
            }
            Ok(Event::Text(ref e)) => {
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML text: {error}"),
                    )
                })?;
                let decoded = unescape(&decoded).map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML escape: {error}"),
                    )
                })?;
                let value = decoded.trim();
                if !value.is_empty() {
                    if !current.is_empty() {
                        current.push(' ');
                    }
                    current.push_str(value);
                }
            }
            Ok(Event::CData(ref e)) => {
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML CDATA: {error}"),
                    )
                })?;
                let value = decoded.trim();
                if !value.is_empty() {
                    if !current.is_empty() {
                        current.push(' ');
                    }
                    current.push_str(value);
                }
            }
            Ok(Event::GeneralRef(ref e)) => {
                let reference = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML reference: {error}"),
                    )
                })?;
                let ch = resolve_xml_reference(&reference)?;
                current.push(ch);
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse DOCX XML: {error}"),
                ))
            }
        }
    }

    let trailing = current.trim();
    if !trailing.is_empty() && !truncated {
        let remaining = max_remaining_chars.saturating_sub(used_chars);
        if remaining > 0 {
            let block = truncate_chars(trailing, remaining);
            used_chars = used_chars.saturating_add(block.chars().count());
            blocks.push(block);
        }
    }

    Ok((blocks, used_chars, truncated))
}

#[allow(dead_code)]
pub(super) fn extract_docx_blocks_structured(
    path: &std::path::Path,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<(Vec<String>, bool)> {
    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut selected = Vec::new();
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        let Some(raw_name) = archive.name_for_index(index) else {
            continue;
        };
        let name = raw_name.replace('\\', "/");
        if selected_attachment_part("docx", &name) {
            selected.push((index, name));
        }
    }
    selected.sort_by(|left, right| {
        let left_is_body = left.1.eq_ignore_ascii_case("word/document.xml");
        let right_is_body = right.1.eq_ignore_ascii_case("word/document.xml");
        right_is_body
            .cmp(&left_is_body)
            .then_with(|| natural_part_order(&left.1, &right.1))
    });

    let mut all_blocks = Vec::new();
    let mut used_chars = 0usize;
    let mut total_uncompressed = 0u64;
    let mut truncated = false;

    for (index, _name) in selected {
        check_extraction_cancelled(cancel)?;
        if used_chars >= max_total_chars {
            truncated = true;
            break;
        }
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        let remaining = max_total_chars.saturating_sub(used_chars);
        let (part_blocks, part_chars, part_trunc) =
            extract_docx_xml_paragraphs(&bytes, remaining, cancel)?;
        used_chars = used_chars.saturating_add(part_chars);
        all_blocks.extend(part_blocks);
        if part_trunc {
            truncated = true;
            break;
        }
    }

    Ok((all_blocks, truncated))
}

#[allow(dead_code)]
pub(super) fn extract_pptx_slides_structured(
    path: &std::path::Path,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<(Vec<ParsedSlide>, bool)> {
    let ranged = extract_pptx_slides_range(path, None, None, None, max_total_chars, cancel)?;
    Ok((ranged.slides, ranged.truncated))
}

#[derive(Debug, Clone)]
pub(super) struct RangedBlocksResult {
    pub total_blocks: usize,
    pub blocks: Vec<(usize, String)>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub(super) struct RangedSlidesResult {
    pub total_slides: usize,
    pub slides: Vec<ParsedSlide>,
    pub truncated: bool,
}

fn resolve_ooxml_relative_target(base_dir: &str, target: &str) -> String {
    let normalized = target.replace('\\', "/");
    if let Some(stripped) = normalized.strip_prefix('/') {
        return stripped.to_owned();
    }
    let mut parts: Vec<&str> = base_dir
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    for segment in normalized.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn parse_ooxml_rels(bytes: &[u8]) -> AppResult<HashMap<String, (String, String)>> {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_reader(bytes);
    let mut rels = HashMap::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e))
                if local_xml_name(e.name().as_ref()) == b"Relationship" =>
            {
                let mut id = None;
                let mut target = None;
                let mut rel_type = String::new();
                for attr in e.attributes().flatten() {
                    match local_xml_name(attr.key.as_ref()) {
                        b"Id" => id = decode_xml_attr(&attr).ok(),
                        b"Target" => target = decode_xml_attr(&attr).ok(),
                        b"Type" => {
                            if let Ok(t) = decode_xml_attr(&attr) {
                                rel_type = t;
                            }
                        }
                        _ => {}
                    }
                }
                if let (Some(id), Some(target)) = (id, target) {
                    rels.insert(id, (target, rel_type));
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Ok(rels)
}

fn parse_pptx_slide_rel_ids(bytes: &[u8]) -> AppResult<Vec<String>> {
    use quick_xml::{events::Event, Reader};
    let mut reader = Reader::from_reader(bytes);
    let mut in_sld_id_lst = false;
    let mut rel_ids = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"sldIdLst" => in_sld_id_lst = true,
                b"sldId" if in_sld_id_lst => {
                    for attr in e.attributes().flatten() {
                        if local_xml_name(attr.key.as_ref()) == b"id" && attr.key.as_ref() != b"id"
                        {
                            if let Ok(val) = decode_xml_attr(&attr) {
                                if !val.trim().is_empty() {
                                    rel_ids.push(val);
                                }
                            }
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(ref e))
                if in_sld_id_lst && local_xml_name(e.name().as_ref()) == b"sldId" =>
            {
                for attr in e.attributes().flatten() {
                    if local_xml_name(attr.key.as_ref()) == b"id" && attr.key.as_ref() != b"id" {
                        if let Ok(val) = decode_xml_attr(&attr) {
                            if !val.trim().is_empty() {
                                rel_ids.push(val);
                            }
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) if local_xml_name(e.name().as_ref()) == b"sldIdLst" => {
                in_sld_id_lst = false;
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Ok(rel_ids)
}

pub(super) fn extract_pptx_slides_range(
    path: &std::path::Path,
    start_slide: Option<usize>,
    end_slide: Option<usize>,
    search: Option<&str>,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<RangedSlidesResult> {
    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut by_lower_name: HashMap<String, (usize, String)> = HashMap::with_capacity(archive.len());
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if let Some(raw_name) = archive.name_for_index(index) {
            let normalized = raw_name.replace('\\', "/");
            by_lower_name.insert(normalized.to_ascii_lowercase(), (index, normalized));
        }
    }

    let mut total_uncompressed = 0u64;
    let mut ordered_slides: Vec<(usize, String)> = Vec::new();
    let mut seen_indices = std::collections::HashSet::new();

    if let (Some(&(pres_idx, _)), Some(&(rels_idx, _))) = (
        by_lower_name.get("ppt/presentation.xml"),
        by_lower_name.get("ppt/_rels/presentation.xml.rels"),
    ) {
        let pres_bytes =
            read_archive_entry_limited(&mut archive, pres_idx, &mut total_uncompressed)?;
        let rels_bytes =
            read_archive_entry_limited(&mut archive, rels_idx, &mut total_uncompressed)?;
        let rels = parse_ooxml_rels(&rels_bytes)?;
        for rel_id in parse_pptx_slide_rel_ids(&pres_bytes)? {
            if let Some((target, _)) = rels.get(&rel_id) {
                let resolved = resolve_ooxml_relative_target("ppt", target).to_ascii_lowercase();
                if let Some(&(slide_idx, ref orig_name)) = by_lower_name.get(&resolved) {
                    if seen_indices.insert(slide_idx) {
                        ordered_slides.push((slide_idx, orig_name.clone()));
                    }
                }
            }
        }
    }

    if ordered_slides.is_empty() {
        for (lower, (index, orig)) in &by_lower_name {
            if selected_attachment_part("pptx", lower) {
                ordered_slides.push((*index, orig.clone()));
            }
        }
        ordered_slides.sort_by(|left, right| natural_part_order(&left.1, &right.1));
    }

    let total_slides = ordered_slides.len();
    let needle = search
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_lowercase);
    let mut slides = Vec::new();
    let mut used_chars = 0usize;
    let mut truncated = false;

    for (slide_idx, (archive_idx, name)) in ordered_slides.into_iter().enumerate() {
        check_extraction_cancelled(cancel)?;
        let slide_number = slide_idx + 1;
        if let Some(sp) = start_slide {
            if slide_number < sp {
                continue;
            }
        }
        if let Some(ep) = end_slide {
            if slide_number > ep {
                break;
            }
        }

        let bytes = read_archive_entry_limited(&mut archive, archive_idx, &mut total_uncompressed)?;
        let mut combined_text = extract_xml_text_with_cancel(&bytes, cancel)?;

        // Check for linked notesSlide speaker notes in ppt/slides/_rels/<file>.rels
        if let Some(file_name) = name.rsplit('/').next() {
            let parent_dir = name
                .rsplit_once('/')
                .map(|(dir, _)| dir)
                .unwrap_or("ppt/slides");
            let rels_path = format!("{parent_dir}/_rels/{file_name}.rels").to_ascii_lowercase();
            if let Some(&(slide_rels_idx, _)) = by_lower_name.get(&rels_path) {
                if let Ok(slide_rels_bytes) = read_archive_entry_limited(
                    &mut archive,
                    slide_rels_idx,
                    &mut total_uncompressed,
                ) {
                    if let Ok(slide_rels) = parse_ooxml_rels(&slide_rels_bytes) {
                        for (target, rel_type) in slide_rels.values() {
                            let is_notes = rel_type.ends_with("/notesSlide")
                                || target.to_ascii_lowercase().contains("notesslide");
                            if !is_notes {
                                continue;
                            }
                            let notes_path = resolve_ooxml_relative_target(parent_dir, target)
                                .to_ascii_lowercase();
                            if let Some(&(notes_idx, _)) = by_lower_name.get(&notes_path) {
                                if let Ok(notes_bytes) = read_archive_entry_limited(
                                    &mut archive,
                                    notes_idx,
                                    &mut total_uncompressed,
                                ) {
                                    if let Ok(notes_text) =
                                        extract_xml_text_with_cancel(&notes_bytes, cancel)
                                    {
                                        let trimmed_notes = notes_text.trim();
                                        if !trimmed_notes.is_empty() {
                                            if !combined_text.is_empty() {
                                                combined_text.push_str("\n\n");
                                            }
                                            combined_text.push_str("[Speaker Notes]\n");
                                            combined_text.push_str(trimmed_notes);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(ref query) = needle {
            if !combined_text.to_lowercase().contains(query) {
                continue;
            }
        }

        if used_chars >= max_total_chars {
            truncated = true;
            break;
        }
        let remaining = max_total_chars.saturating_sub(used_chars);
        let raw_chars = combined_text.chars().count();
        let text = if raw_chars > remaining {
            truncated = true;
            truncate_chars(&combined_text, remaining)
        } else {
            combined_text
        };
        used_chars = used_chars.saturating_add(text.chars().count());
        slides.push(ParsedSlide {
            slide_number,
            name: display_part_name(&name),
            text,
        });
    }

    Ok(RangedSlidesResult {
        total_slides,
        slides,
        truncated,
    })
}

fn stream_docx_xml_paragraphs<F>(
    bytes: &[u8],
    cancel: &AtomicBool,
    mut on_paragraph: F,
) -> AppResult<()>
where
    F: FnMut(&str) -> bool,
{
    use quick_xml::{escape::unescape, events::Event, Reader};

    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().trim_text(true);
    let mut current = String::new();
    let mut in_paragraph = false;
    let mut event_count = 0usize;

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) if e.local_name().as_ref() == b"p" => {
                in_paragraph = true;
                current.clear();
            }
            Ok(Event::End(ref e)) if e.local_name().as_ref() == b"p" && in_paragraph => {
                in_paragraph = false;
                let trimmed = current.trim();
                if !trimmed.is_empty() && !on_paragraph(trimmed) {
                    return Ok(());
                }
                current.clear();
            }
            Ok(Event::Text(ref e)) => {
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML text: {error}"),
                    )
                })?;
                let decoded = unescape(&decoded).map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML escape: {error}"),
                    )
                })?;
                let value = decoded.trim();
                if !value.is_empty() {
                    if !current.is_empty() {
                        current.push(' ');
                    }
                    current.push_str(value);
                }
            }
            Ok(Event::CData(ref e)) => {
                let decoded = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML CDATA: {error}"),
                    )
                })?;
                let value = decoded.trim();
                if !value.is_empty() {
                    if !current.is_empty() {
                        current.push(' ');
                    }
                    current.push_str(value);
                }
            }
            Ok(Event::GeneralRef(ref e)) => {
                let reference = e.decode().map_err(|error| {
                    AppError::new(
                        crate::error::codes::INVALID_ATTACHMENT,
                        format!("Invalid XML reference: {error}"),
                    )
                })?;
                let ch = resolve_xml_reference(&reference)?;
                current.push(ch);
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse DOCX XML: {error}"),
                ))
            }
        }
    }

    let trailing = current.trim();
    if !trailing.is_empty() {
        let _ = on_paragraph(trailing);
    }
    Ok(())
}

pub(super) fn extract_docx_blocks_range(
    path: &std::path::Path,
    start_block: Option<usize>,
    end_block: Option<usize>,
    search: Option<&str>,
    max_output_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<RangedBlocksResult> {
    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut selected = Vec::new();
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        let Some(raw_name) = archive.name_for_index(index) else {
            continue;
        };
        let name = raw_name.replace('\\', "/");
        if selected_attachment_part("docx", &name) {
            selected.push((index, name));
        }
    }
    selected.sort_by(|left, right| {
        let left_is_body = left.1.eq_ignore_ascii_case("word/document.xml");
        let right_is_body = right.1.eq_ignore_ascii_case("word/document.xml");
        right_is_body
            .cmp(&left_is_body)
            .then_with(|| natural_part_order(&left.1, &right.1))
    });

    let needle = search
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_lowercase);
    let range_start = start_block.unwrap_or(1).max(1);
    let range_end = end_block;
    let mut total_blocks = 0usize;
    let mut collected: Vec<(usize, String)> = Vec::new();
    let mut used_chars = 0usize;
    let mut truncated = false;
    let mut total_uncompressed = 0u64;
    let mut prev_window: std::collections::VecDeque<(usize, String)> =
        std::collections::VecDeque::with_capacity(3);
    let mut post_context_remaining = 0usize;
    let mut last_collected_block = 0usize;

    for (index, _name) in selected {
        check_extraction_cancelled(cancel)?;
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        stream_docx_xml_paragraphs(&bytes, cancel, |paragraph| {
            total_blocks = total_blocks.saturating_add(1);
            let block_num = total_blocks;

            if let Some(ref query) = needle {
                let in_bounds = start_block.map_or(true, |s| block_num >= s)
                    && end_block.map_or(true, |e| block_num <= e);
                let matched = in_bounds && paragraph.to_lowercase().contains(query);
                if matched {
                    while let Some((prev_num, prev_text)) = prev_window.pop_front() {
                        if prev_num <= last_collected_block {
                            continue;
                        }
                        if used_chars >= max_output_chars {
                            truncated = true;
                            break;
                        }
                        let rem = max_output_chars.saturating_sub(used_chars);
                        let chars = prev_text.chars().count();
                        let text = if chars > rem {
                            truncated = true;
                            truncate_chars(&prev_text, rem)
                        } else {
                            prev_text
                        };
                        used_chars = used_chars.saturating_add(text.chars().count() + 1);
                        last_collected_block = prev_num;
                        collected.push((prev_num, text));
                    }
                    if used_chars >= max_output_chars {
                        truncated = true;
                    } else if block_num > last_collected_block {
                        let rem = max_output_chars.saturating_sub(used_chars);
                        let chars = paragraph.chars().count();
                        let text = if chars > rem {
                            truncated = true;
                            truncate_chars(paragraph, rem)
                        } else {
                            paragraph.to_owned()
                        };
                        used_chars = used_chars.saturating_add(text.chars().count() + 1);
                        last_collected_block = block_num;
                        collected.push((block_num, text));
                    }
                    post_context_remaining = 2;
                } else if post_context_remaining > 0 {
                    post_context_remaining -= 1;
                    if used_chars >= max_output_chars {
                        truncated = true;
                    } else if block_num > last_collected_block {
                        let rem = max_output_chars.saturating_sub(used_chars);
                        let chars = paragraph.chars().count();
                        let text = if chars > rem {
                            truncated = true;
                            truncate_chars(paragraph, rem)
                        } else {
                            paragraph.to_owned()
                        };
                        used_chars = used_chars.saturating_add(text.chars().count() + 1);
                        last_collected_block = block_num;
                        collected.push((block_num, text));
                    }
                } else {
                    if prev_window.len() == 2 {
                        prev_window.pop_front();
                    }
                    prev_window.push_back((block_num, paragraph.to_owned()));
                }
                return true;
            }

            if block_num < range_start {
                return true;
            }
            if let Some(ep) = range_end {
                if block_num > ep {
                    return true;
                }
            }
            if used_chars >= max_output_chars {
                truncated = true;
                return true;
            }
            let rem = max_output_chars.saturating_sub(used_chars);
            let chars = paragraph.chars().count();
            let text = if chars > rem {
                truncated = true;
                truncate_chars(paragraph, rem)
            } else {
                paragraph.to_owned()
            };
            used_chars = used_chars.saturating_add(text.chars().count() + 1);
            collected.push((block_num, text));
            true
        })?;
    }

    Ok(RangedBlocksResult {
        total_blocks,
        blocks: collected,
        truncated,
    })
}

pub(super) fn extract_docx_all_blocks_for_index(
    path: &std::path::Path,
    max_total_bytes: usize,
    cancel: &AtomicBool,
) -> AppResult<Vec<String>> {
    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut selected = Vec::new();
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        let Some(raw_name) = archive.name_for_index(index) else {
            continue;
        };
        let name = raw_name.replace('\\', "/");
        if selected_attachment_part("docx", &name) {
            selected.push((index, name));
        }
    }
    selected.sort_by(|left, right| {
        let left_is_body = left.1.eq_ignore_ascii_case("word/document.xml");
        let right_is_body = right.1.eq_ignore_ascii_case("word/document.xml");
        right_is_body
            .cmp(&left_is_body)
            .then_with(|| natural_part_order(&left.1, &right.1))
    });

    let mut blocks = Vec::new();
    let mut total_bytes = 0usize;
    let mut total_uncompressed = 0u64;
    for (index, _name) in selected {
        check_extraction_cancelled(cancel)?;
        if total_bytes >= max_total_bytes {
            break;
        }
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        stream_docx_xml_paragraphs(&bytes, cancel, |paragraph| {
            if total_bytes >= max_total_bytes {
                return false;
            }
            total_bytes = total_bytes.saturating_add(paragraph.len());
            blocks.push(paragraph.to_owned());
            true
        })?;
    }
    Ok(blocks)
}

type SheetRowCellMap = std::collections::BTreeMap<usize, std::collections::BTreeMap<usize, String>>;

fn parse_xlsx_worksheet_range(
    bytes: &[u8],
    shared_strings: &[String],
    start_row: usize,
    max_rows: Option<usize>,
    search: Option<&str>,
    max_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<(SheetRowCellMap, usize, bool)> {
    use quick_xml::{events::Event, Reader};
    use std::collections::BTreeMap;

    let needle = search
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_lowercase);
    let mut reader = Reader::from_reader(bytes);
    let mut rows: BTreeMap<usize, BTreeMap<usize, String>> = BTreeMap::new();
    let mut current_row_cells: BTreeMap<usize, String> = BTreeMap::new();
    let mut total_non_empty_rows = 0usize;
    let mut used_chars = 0usize;
    let mut truncated = false;
    let mut event_count = 0usize;
    let mut current_row_num = 0usize;
    let mut in_row = false;
    let mut next_col_in_row = 0usize;
    let mut in_cell = false;
    let mut cell_col = 0usize;
    let mut cell_type = String::new();
    let mut in_v = false;
    let mut in_f = false;
    let mut in_is = false;
    let mut in_is_t = false;
    let mut value_buf = String::new();
    let mut formula_buf = String::new();
    let mut inline_buf = String::new();

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"row" => {
                    in_row = true;
                    current_row_cells.clear();
                    current_row_num = current_row_num.saturating_add(1);
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref() == b"r" {
                            if let Ok(text) = decode_xml_attr(&attr) {
                                if let Ok(parsed) = text.parse::<usize>() {
                                    if parsed > 0 {
                                        current_row_num = parsed;
                                    }
                                }
                            }
                        }
                    }
                    next_col_in_row = 0;
                }
                b"c" if in_row => {
                    in_cell = true;
                    cell_col = next_col_in_row;
                    cell_type.clear();
                    value_buf.clear();
                    formula_buf.clear();
                    inline_buf.clear();
                    for attr in e.attributes().flatten() {
                        let key = attr.key.as_ref();
                        if key == b"r" {
                            if let Ok(reference) = decode_xml_attr(&attr) {
                                if let Some((r, c)) = parse_cell_ref(&reference) {
                                    current_row_num = r;
                                    cell_col = c;
                                }
                            }
                        } else if key == b"t" {
                            if let Ok(t) = decode_xml_attr(&attr) {
                                cell_type = t;
                            }
                        }
                    }
                    next_col_in_row = cell_col.saturating_add(1);
                }
                b"v" if in_cell => in_v = true,
                b"f" if in_cell => in_f = true,
                b"is" if in_cell => in_is = true,
                b"t" if in_cell && in_is => in_is_t = true,
                _ => {}
            },
            Ok(Event::End(ref e)) => match local_xml_name(e.name().as_ref()) {
                b"v" => in_v = false,
                b"f" => in_f = false,
                b"is" => {
                    in_is = false;
                    in_is_t = false;
                }
                b"t" => in_is_t = false,
                b"c" if in_cell => {
                    in_cell = false;
                    in_v = false;
                    in_f = false;
                    in_is = false;
                    in_is_t = false;
                    if current_row_num < start_row {
                        continue;
                    }
                    let resolved_value: &str = match cell_type.as_str() {
                        "s" => value_buf
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|idx| shared_strings.get(idx))
                            .map(String::as_str)
                            .unwrap_or(""),
                        "inlineStr" => inline_buf.as_str(),
                        "b" => match value_buf.trim() {
                            "1" => "TRUE",
                            "0" => "FALSE",
                            other => other,
                        },
                        _ => value_buf.trim(),
                    };
                    let formula = formula_buf.trim();
                    let rendered = if !resolved_value.is_empty() {
                        sanitize_markdown_cell_bounded(resolved_value, 4096)
                    } else if !formula.is_empty() {
                        sanitize_markdown_cell_bounded(&format!("={formula}"), 4096)
                    } else {
                        String::new()
                    };
                    if !rendered.is_empty() {
                        current_row_cells.insert(cell_col, rendered);
                    }
                }
                b"row" if in_row => {
                    in_row = false;
                    if !current_row_cells.is_empty() || current_row_num < start_row {
                        total_non_empty_rows = total_non_empty_rows.saturating_add(1);
                    }
                    if current_row_num < start_row || current_row_cells.is_empty() {
                        current_row_cells.clear();
                        continue;
                    }
                    if let Some(ref query) = needle {
                        let matched = current_row_cells
                            .values()
                            .any(|v| v.to_lowercase().contains(query));
                        if !matched {
                            current_row_cells.clear();
                            continue;
                        }
                    }
                    if let Some(limit) = max_rows {
                        if rows.len() >= limit {
                            truncated = true;
                            current_row_cells.clear();
                            continue;
                        }
                    }
                    if used_chars >= max_chars {
                        truncated = true;
                        current_row_cells.clear();
                        continue;
                    }
                    let row_chars: usize = current_row_cells
                        .values()
                        .map(|v| v.chars().count().saturating_add(4))
                        .sum();
                    used_chars = used_chars.saturating_add(row_chars);
                    rows.insert(current_row_num, std::mem::take(&mut current_row_cells));
                }
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_cell && (in_v || in_f || in_is_t) => {
                if current_row_num < start_row {
                    continue;
                }
                if let Ok(decoded) = e.decode() {
                    if let Ok(text) = quick_xml::escape::unescape(&decoded) {
                        if in_v {
                            value_buf.push_str(&text);
                        } else if in_f {
                            formula_buf.push_str(&text);
                        } else if in_is_t {
                            inline_buf.push_str(&text);
                        }
                    }
                }
            }
            Ok(Event::CData(ref e)) if in_cell && (in_v || in_f || in_is_t) => {
                if current_row_num < start_row {
                    continue;
                }
                if let Ok(decoded) = e.decode() {
                    if in_v {
                        value_buf.push_str(&decoded);
                    } else if in_f {
                        formula_buf.push_str(&decoded);
                    } else if in_is_t {
                        inline_buf.push_str(&decoded);
                    }
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse XLSX worksheet XML: {error}"),
                ))
            }
        }
    }

    Ok((rows, total_non_empty_rows, truncated))
}

pub(super) fn extract_xlsx_workbook_range(
    path: &std::path::Path,
    options: &SheetSliceOptions<'_>,
    max_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<SlicedWorkbookResult> {
    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut by_lower_name: HashMap<String, (usize, String)> = HashMap::with_capacity(archive.len());
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if let Some(name) = archive.name_for_index(index) {
            let normalized = name.replace('\\', "/");
            by_lower_name.insert(normalized.to_ascii_lowercase(), (index, normalized));
        }
    }

    let mut total_uncompressed = 0u64;
    let shared_strings = if let Some(&(index, _)) = by_lower_name.get("xl/sharedstrings.xml") {
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        parse_xlsx_shared_strings(&bytes, cancel)?
    } else {
        Vec::new()
    };

    let workbook_rels = if let Some(&(index, _)) = by_lower_name.get("xl/_rels/workbook.xml.rels") {
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        parse_xlsx_workbook_rels(&bytes)?
    } else {
        HashMap::new()
    };

    let mut sheets_meta: Vec<(String, usize)> = Vec::new();
    if let Some(&(index, _)) = by_lower_name.get("xl/workbook.xml") {
        let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
        for (sheet_name, rel_id) in parse_xlsx_workbook_sheets(&bytes)? {
            if let Some(target_lower) = workbook_rels.get(&rel_id) {
                if let Some(&(sheet_idx, _)) = by_lower_name.get(target_lower) {
                    sheets_meta.push((sheet_name, sheet_idx));
                }
            }
        }
    }
    if sheets_meta.is_empty() {
        let mut fallback: Vec<(usize, String)> = by_lower_name
            .iter()
            .filter_map(|(lower, (index, orig))| {
                (lower.starts_with("xl/worksheets/sheet") && lower.ends_with(".xml"))
                    .then_some((*index, orig.clone()))
            })
            .collect();
        fallback.sort_by(|left, right| natural_part_order(&left.1, &right.1));
        for (index, orig) in fallback {
            sheets_meta.push((display_part_name(&orig), index));
        }
    }

    let total_sheets = sheets_meta.len();
    let requested_sheet = options
        .sheet
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let start_row = options.start_row.unwrap_or(1).max(1);
    let max_rows = options.max_rows.unwrap_or(100).clamp(1, 500);

    let resolved_sheet_idx = requested_sheet.and_then(|selector| {
        sheets_meta
            .iter()
            .position(|(name, _)| name == selector)
            .or_else(|| {
                sheets_meta
                    .iter()
                    .position(|(name, _)| name.eq_ignore_ascii_case(selector))
            })
            .or_else(|| {
                selector
                    .parse::<usize>()
                    .ok()
                    .and_then(|idx| idx.checked_sub(1))
                    .filter(|&idx| idx < sheets_meta.len())
            })
    });

    if let Some(target_pos) = resolved_sheet_idx {
        let (sheet_name, archive_idx) = sheets_meta[target_pos].clone();
        let bytes = read_archive_entry_limited(&mut archive, archive_idx, &mut total_uncompressed)?;
        let (rows, total_rows, range_trunc) = parse_xlsx_worksheet_range(
            &bytes,
            &shared_strings,
            start_row,
            Some(max_rows),
            options.search,
            max_chars.saturating_mul(2).max(64 * 1024),
            cancel,
        )?;
        let selected: Vec<(usize, &std::collections::BTreeMap<usize, String>)> =
            rows.iter().map(|(&r, cells)| (r, cells)).collect();
        let (rendered, rendered_count, char_trunc) =
            render_sheet_rows(&sheet_name, &selected, max_chars);
        let actual_start = selected.first().map(|(r, _)| *r);
        let actual_end = if rendered_count > 0 {
            selected.get(rendered_count - 1).map(|(r, _)| *r)
        } else {
            None
        };
        let sheet_directory = sheets_meta
            .iter()
            .enumerate()
            .map(|(i, (name, _))| {
                json!({
                    "index": i + 1,
                    "name": name,
                    "rowCount": if i == target_pos { total_rows } else { 0 },
                })
            })
            .collect();
        return Ok(SlicedWorkbookResult {
            content: truncate_chars(&rendered, max_chars),
            total_sheets,
            sheet_directory,
            matched_sheet: Some(sheet_name),
            start_row: actual_start,
            end_row: actual_end,
            total_rows: Some(total_rows),
            truncated: range_trunc || char_trunc,
        });
    }

    // Search across all sheets or preview first sheet
    let mut parsed_sheets = Vec::with_capacity(sheets_meta.len());
    let mut any_truncated = false;
    let preview_limit = if options.search.is_some() {
        max_rows
    } else {
        options.max_rows.unwrap_or(30).clamp(1, 500)
    };
    for (idx, (sheet_name, archive_idx)) in sheets_meta.into_iter().enumerate() {
        check_extraction_cancelled(cancel)?;
        if options.search.is_none() && idx > 0 {
            parsed_sheets.push(ParsedSheet {
                name: sheet_name,
                rows: std::collections::BTreeMap::new(),
            });
            continue;
        }
        let bytes = read_archive_entry_limited(&mut archive, archive_idx, &mut total_uncompressed)?;
        let (rows, _total_rows, sheet_trunc) = parse_xlsx_worksheet_range(
            &bytes,
            &shared_strings,
            start_row,
            Some(preview_limit),
            options.search,
            max_chars.saturating_mul(2).max(64 * 1024),
            cancel,
        )?;
        if sheet_trunc {
            any_truncated = true;
        }
        parsed_sheets.push(ParsedSheet {
            name: sheet_name,
            rows,
        });
    }
    let workbook = ParsedWorkbook {
        sheets: parsed_sheets,
        truncated: any_truncated,
    };
    Ok(slice_parsed_workbook(&workbook, options, max_chars))
}

pub(super) fn extract_xlsx_all_sheets_for_index(
    path: &std::path::Path,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<ParsedWorkbook> {
    extract_xlsx_workbook_structured(path, max_total_chars, cancel)
}

pub(super) fn extract_ods_workbook_range(
    path: &std::path::Path,
    options: &SheetSliceOptions<'_>,
    max_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<SlicedWorkbookResult> {
    use quick_xml::{escape::unescape, events::Event, Reader};
    use std::collections::BTreeMap;

    check_extraction_cancelled(cancel)?;
    let file = std::fs::File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_ATTACHMENT,
            format!("Cannot open zipped document attachment: {error}"),
        )
    })?;
    if archive.len() > MAX_ATTACHMENT_ARCHIVE_ENTRIES {
        return Err(AppError::new(
            crate::error::codes::ATTACHMENT_ARCHIVE_LIMIT,
            "Document attachment contains too many archive entries",
        ));
    }

    let mut content_idx = None;
    for index in 0..archive.len() {
        if index & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        if let Some(name) = archive.name_for_index(index) {
            if name.replace('\\', "/").eq_ignore_ascii_case("content.xml") {
                content_idx = Some(index);
                break;
            }
        }
    }
    let Some(index) = content_idx else {
        let empty = ParsedWorkbook {
            sheets: Vec::new(),
            truncated: false,
        };
        return Ok(slice_parsed_workbook(&empty, options, max_chars));
    };

    let mut total_uncompressed = 0u64;
    let bytes = read_archive_entry_limited(&mut archive, index, &mut total_uncompressed)?;
    let requested_sheet = options
        .sheet
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let needle = options
        .search
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);
    let start_row = options.start_row.unwrap_or(1).max(1);
    let max_rows = options.max_rows.unwrap_or(100).clamp(1, 500);

    let mut reader = Reader::from_reader(bytes.as_slice());
    reader.config_mut().trim_text(true);

    let mut sheets: Vec<ParsedSheet> = Vec::new();
    let mut current_sheet_name: Option<String> = None;
    let mut current_sheet_selected = false;
    let mut current_rows: BTreeMap<usize, BTreeMap<usize, String>> = BTreeMap::new();
    let mut current_row_cells: BTreeMap<usize, String> = BTreeMap::new();
    let mut current_row_num = 0usize;
    let mut current_col_idx = 0usize;
    let mut in_cell = false;
    let mut cell_repeat = 1usize;
    let mut cell_text = String::new();
    let mut used_chars = 0usize;
    let mut truncated = false;
    let mut event_count = 0usize;
    let budget_chars = max_chars.saturating_mul(2).max(64 * 1024);

    loop {
        if event_count & (CANCELLATION_CHECK_INTERVAL - 1) == 0 {
            check_extraction_cancelled(cancel)?;
        }
        event_count = event_count.wrapping_add(1);
        match reader.read_event() {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"table" => {
                    let sheet_index_1based = sheets.len() + 1;
                    let mut name = format!("Sheet{sheet_index_1based}");
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"name" {
                            if let Ok(decoded) = decode_xml_attr(&attr) {
                                if !decoded.trim().is_empty() {
                                    name = decoded;
                                }
                            }
                        }
                    }
                    current_sheet_selected = match requested_sheet {
                        Some(selector) => {
                            name == selector
                                || name.eq_ignore_ascii_case(selector)
                                || selector.parse::<usize>().ok() == Some(sheet_index_1based)
                        }
                        None => needle.is_some() || sheet_index_1based == 1,
                    };
                    current_sheet_name = Some(name);
                    current_rows.clear();
                    current_row_num = 0;
                }
                b"table-row" if current_sheet_name.is_some() => {
                    current_row_num = current_row_num.saturating_add(1);
                    current_col_idx = 0;
                    current_row_cells.clear();
                }
                b"table-cell" if current_sheet_selected && current_row_num >= start_row => {
                    in_cell = true;
                    cell_text.clear();
                    cell_repeat = 1;
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"number-columns-repeated" {
                            if let Ok(decoded) = decode_xml_attr(&attr) {
                                if let Ok(parsed) = decoded.trim().parse::<usize>() {
                                    cell_repeat = parsed.clamp(1, 64);
                                }
                            }
                        }
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(ref e))
                if e.local_name().as_ref() == b"table-cell"
                    && current_sheet_selected
                    && current_row_num >= start_row =>
            {
                let mut repeat = 1usize;
                for attr in e.attributes().flatten() {
                    if attr.key.local_name().as_ref() == b"number-columns-repeated" {
                        if let Ok(decoded) = decode_xml_attr(&attr) {
                            if let Ok(parsed) = decoded.trim().parse::<usize>() {
                                repeat = parsed.clamp(1, 64);
                            }
                        }
                    }
                }
                current_col_idx = current_col_idx.saturating_add(repeat);
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"table-cell" if in_cell => {
                    in_cell = false;
                    let trimmed = cell_text.trim();
                    if !trimmed.is_empty() {
                        let sanitized = sanitize_markdown_cell_bounded(trimmed, 4096);
                        if !sanitized.is_empty() {
                            for offset in 0..cell_repeat {
                                current_row_cells.insert(
                                    current_col_idx.saturating_add(offset),
                                    sanitized.clone(),
                                );
                            }
                        }
                    }
                    current_col_idx = current_col_idx.saturating_add(cell_repeat);
                }
                b"table-row" if current_sheet_selected => {
                    if !current_row_cells.is_empty() && current_row_num >= start_row {
                        let matches = match needle.as_deref() {
                            Some(query) => current_row_cells
                                .values()
                                .any(|v| v.to_lowercase().contains(query)),
                            None => true,
                        };
                        if matches {
                            if current_rows.len() >= max_rows || used_chars >= budget_chars {
                                truncated = true;
                            } else {
                                let row_chars: usize = current_row_cells
                                    .values()
                                    .map(|v| v.chars().count() + 4)
                                    .sum();
                                used_chars = used_chars.saturating_add(row_chars);
                                current_rows.insert(
                                    current_row_num,
                                    std::mem::take(&mut current_row_cells),
                                );
                            }
                        }
                    }
                    current_row_cells.clear();
                }
                b"table" => {
                    if let Some(name) = current_sheet_name.take() {
                        sheets.push(ParsedSheet {
                            name,
                            rows: std::mem::take(&mut current_rows),
                        });
                    }
                    current_sheet_selected = false;
                }
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_cell => {
                if let Ok(decoded) = e.decode() {
                    if let Ok(text) = unescape(&decoded) {
                        let value = text.trim();
                        if !value.is_empty() {
                            if !cell_text.is_empty() {
                                cell_text.push(' ');
                            }
                            cell_text.push_str(value);
                        }
                    }
                }
            }
            Ok(Event::DocType(_)) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    "DTD declarations are not allowed in document attachments",
                ));
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => {
                return Err(AppError::new(
                    crate::error::codes::INVALID_ATTACHMENT,
                    format!("Cannot parse ODS content XML: {error}"),
                ))
            }
        }
    }

    let workbook = ParsedWorkbook { sheets, truncated };
    Ok(slice_parsed_workbook(&workbook, options, max_chars))
}

pub(super) fn is_known_binary_extension(extension: &str) -> bool {
    matches!(
        extension,
        "7z" | "avi"
            | "bmp"
            | "class"
            | "dll"
            | "dmg"
            | "doc"
            | "docx"
            | "exe"
            | "gif"
            | "gz"
            | "heic"
            | "ico"
            | "iso"
            | "jar"
            | "jpeg"
            | "jpg"
            | "mov"
            | "mp3"
            | "mp4"
            | "o"
            | "obj"
            | "odp"
            | "ods"
            | "odt"
            | "ogg"
            | "pdf"
            | "png"
            | "ppt"
            | "pptx"
            | "rar"
            | "so"
            | "tar"
            | "tif"
            | "tiff"
            | "wav"
            | "webm"
            | "webp"
            | "xls"
            | "xlsx"
            | "zip"
    )
}

pub(super) fn looks_like_text(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.is_empty() {
        return true;
    }
    let controls = sample
        .iter()
        .filter(|byte| **byte == 0 || (**byte < 9) || (**byte > 13 && **byte < 32))
        .count();
    !sample.contains(&0) && controls.saturating_mul(100) < sample.len().saturating_mul(3)
}

pub(super) fn attachment_signature(
    owner: &str,
    attachments: &[super::super::models::AgentAttachment],
    resolved_paths: &[PathBuf],
    display_names: &[String],
    maximum_chars: usize,
    file_fingerprints: &[(u64, u128)],
) -> String {
    let mut digest = Sha256::new();
    digest.update(owner.as_bytes());
    // The render budget affects which attachments are included and how much of
    // each is extracted, so it is part of the cache key: a small-budget render
    // must not be served to a later larger-budget request.
    digest.update([0]);
    digest.update(maximum_chars.to_le_bytes());
    for (index, attachment) in attachments.iter().enumerate() {
        digest.update([0]);
        if let Some(resolved_path) = resolved_paths.get(index) {
            digest.update(resolved_path.as_os_str().as_encoded_bytes());
        } else {
            digest.update(attachment.path.as_bytes());
        }
        digest.update([0]);
        if let Some(display_name) = display_names.get(index) {
            digest.update(display_name.as_bytes());
        } else {
            digest.update(attachment.name.as_bytes());
        }
        digest.update([0]);
        digest.update(attachment.source.as_str().as_bytes());
        if let Some((len, modified_nanos)) = file_fingerprints.get(index) {
            digest.update([0]);
            digest.update(len.to_le_bytes());
            digest.update(modified_nanos.to_le_bytes());
        }
    }
    hex::encode(digest.finalize())
}

struct AttachmentInFlightGuard<'a> {
    runtime: &'a AgentRuntime,
    key: AttachmentInFlightKey,
    tx: AttachmentInFlightSender,
    completed: bool,
}

impl AttachmentInFlightGuard<'_> {
    fn remove_entry(&self) {
        let mut in_flight = self.runtime.attachment_in_flight.lock();
        if let Some(existing) = in_flight.get(&self.key) {
            if Arc::ptr_eq(existing, &self.tx) {
                in_flight.remove(&self.key);
            }
        }
    }

    fn complete(mut self, result: AppResult<String>) {
        self.completed = true;
        self.remove_entry();
        let _ = self.tx.send(Some(result));
    }
}

impl Drop for AttachmentInFlightGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            self.remove_entry();
        }
    }
}

pub(super) fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

impl AgentRuntime {
    pub(crate) async fn attachment_context(
        &self,
        owner: &str,
        conversation_id: &str,
        message: &ChatMessage,
        files: &FileServices,
        maximum_chars: usize,
        cancellation: &CancellationToken,
    ) -> AppResult<String> {
        self.attachment_context_inner(
            owner,
            conversation_id,
            message,
            files,
            maximum_chars,
            cancellation,
            || {},
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn attachment_context_inner<F: FnMut()>(
        &self,
        owner: &str,
        conversation_id: &str,
        message: &ChatMessage,
        files: &FileServices,
        maximum_chars: usize,
        cancellation: &CancellationToken,
        mut before_read_hook: F,
    ) -> AppResult<String> {
        let attachments = message.attachments.as_deref().unwrap_or(&[]);
        if attachments.is_empty() {
            return Ok(String::new());
        }
        if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
            return Err(AppError::new(
                codes::TOO_MANY_ATTACHMENTS,
                format!("A message may contain at most {MAX_ATTACHMENTS_PER_MESSAGE} attachments"),
            ));
        }

        // Validate every opaque grant even when rendered content is cached or
        // the remaining character budget is zero. This prevents a revoked or
        // cross-window grant from becoming a cache oracle, enforces extension
        // and MIME consistency, and captures size + mtime so an edited file
        // never serves stale cached text.
        let mut resolved_paths = Vec::with_capacity(attachments.len());
        let mut display_names = Vec::with_capacity(attachments.len());
        let mut file_fingerprints = Vec::with_capacity(attachments.len());
        for attachment in attachments {
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            let path = files.access.resolve(
                owner,
                &attachment.path,
                &attachment.grant_id,
                false,
                Some(false),
            )?;
            ensure_file_can_be_opened(&path)?;
            validate_attachment_extension_and_mime(&path, attachment, cancellation).await?;
            let fingerprint = file_fingerprint(&path).await?;
            let display_name = attachment_display_name(&path, &attachment.name).to_owned();
            resolved_paths.push(path);
            display_names.push(display_name);
            file_fingerprints.push(fingerprint);
        }

        if maximum_chars == 0 {
            return Ok(format_omitted_attachments_note(
                &display_names,
                OMITTED_ATTACHMENT_NOTE_MAX_CHARS,
            ));
        }

        // The effective render budget and file size/mtime are part of the cache
        // key so a small-budget or pre-edit render cannot be served later.
        let signature = attachment_signature(
            owner,
            attachments,
            &resolved_paths,
            &display_names,
            maximum_chars,
            &file_fingerprints,
        );
        let session_key = (owner.to_owned(), conversation_id.to_owned());
        let in_flight_key = (
            owner.to_owned(),
            conversation_id.to_owned(),
            signature.clone(),
        );

        loop {
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            {
                let mut cache = self.attachment_cache.lock();
                if let Some(session) = cache.get_mut(&session_key) {
                    session.touched_at = unix_millis();
                    if let Some(entry) = session.messages.get_mut(&signature) {
                        session.next_used_seq = session.next_used_seq.wrapping_add(1);
                        entry.used_seq = session.next_used_seq;
                        return Ok(entry.text.clone());
                    }
                }
            }

            // Acquire singleflight slot or join an active leader. Lock ordering
            // is strictly `attachment_in_flight` -> `attachment_cache`, and no
            // mutex is ever held across an `.await`.
            let mut follower_rx = None;
            let mut leader_guard = None;
            {
                let mut in_flight = self.attachment_in_flight.lock();
                if let Some(existing_tx) = in_flight.get(&in_flight_key) {
                    follower_rx = Some(existing_tx.subscribe());
                } else {
                    let mut cache = self.attachment_cache.lock();
                    if let Some(session) = cache.get_mut(&session_key) {
                        session.touched_at = unix_millis();
                        if let Some(entry) = session.messages.get_mut(&signature) {
                            session.next_used_seq = session.next_used_seq.wrapping_add(1);
                            entry.used_seq = session.next_used_seq;
                            return Ok(entry.text.clone());
                        }
                    }
                    drop(cache);

                    let (tx, _rx) = watch::channel(None);
                    let tx = Arc::new(tx);
                    in_flight.insert(in_flight_key.clone(), Arc::clone(&tx));
                    leader_guard = Some(AttachmentInFlightGuard {
                        runtime: self,
                        key: in_flight_key.clone(),
                        tx,
                        completed: false,
                    });
                }
            }

            if let Some(mut rx) = follower_rx {
                let waited = tokio::select! {
                    biased;
                    _ = cancellation.cancelled() => {
                        return Err(provider::cancelled_error());
                    }
                    waited = rx.wait_for(|value| value.is_some()) => match waited {
                        Ok(value) => value.as_ref().cloned(),
                        Err(_) => None,
                    },
                };
                if let Some(result) = waited {
                    return result;
                }
                if let Some(result) = rx.borrow().as_ref().cloned() {
                    return result;
                }
                // Leader was cancelled/dropped before publishing a result; retry.
                continue;
            }

            let guard = leader_guard.expect("leader guard set when not a follower");
            before_read_hook();

            let extraction: AppResult<(String, bool)> = async {
                let header_chars = ATTACHMENT_CONTEXT_HEADER.chars().count();
                let sep_chars = ATTACHMENT_BLOCK_SEPARATOR.chars().count();
                let mut rendered = Vec::new();
                let mut used = header_chars;
                let mut omitted_start: Option<usize> = None;

                for (index, (attachment, path)) in
                    attachments.iter().zip(&resolved_paths).enumerate()
                {
                    if cancellation.is_cancelled() {
                        return Err(provider::cancelled_error());
                    }
                    let sep_for_this = if rendered.is_empty() { 0 } else { sep_chars };
                    let available = maximum_chars.saturating_sub(used.saturating_add(sep_for_this));
                    let trailing_names = &display_names[index + 1..];
                    let omission_reserve = if trailing_names.is_empty() {
                        0
                    } else {
                        let ideal_note =
                            format_omitted_attachments_note(trailing_names, usize::MAX);
                        let ideal_reserve = sep_chars.saturating_add(ideal_note.chars().count());
                        if available.saturating_sub(ideal_reserve) >= MIN_ATTACHMENT_RENDER_CHARS {
                            ideal_reserve
                        } else {
                            let min_compact_note = format!(
                                "<omitted_attachments count=\"{}\">+{} more</omitted_attachments>",
                                trailing_names.len(),
                                trailing_names.len()
                            );
                            let min_reserve =
                                sep_chars.saturating_add(min_compact_note.chars().count());
                            if available.saturating_sub(min_reserve) >= MIN_ATTACHMENT_RENDER_CHARS
                            {
                                available.saturating_sub(MIN_ATTACHMENT_RENDER_CHARS)
                            } else {
                                ideal_reserve
                            }
                        }
                    };
                    let render_budget = available.saturating_sub(omission_reserve);
                    if render_budget < MIN_ATTACHMENT_RENDER_CHARS {
                        omitted_start = Some(index);
                        break;
                    }
                    let value =
                        render_attachment_at_path(path, attachment, render_budget, cancellation)
                            .await?;
                    let value_chars = value.chars().count();
                    if value_chars > render_budget {
                        omitted_start = Some(index);
                        break;
                    }
                    used = used
                        .saturating_add(sep_for_this)
                        .saturating_add(value_chars);
                    rendered.push(value);
                }

                let context = match omitted_start {
                    None => {
                        if rendered.is_empty() {
                            String::new()
                        } else {
                            format!(
                                "{ATTACHMENT_CONTEXT_HEADER}{}",
                                rendered.join(ATTACHMENT_BLOCK_SEPARATOR)
                            )
                        }
                    }
                    Some(start) => {
                        let omitted_names = &display_names[start..];
                        if rendered.is_empty() {
                            let budget_with_header = maximum_chars.saturating_sub(header_chars);
                            let note_with_header =
                                format_omitted_attachments_note(omitted_names, budget_with_header);
                            if !note_with_header.is_empty() {
                                format!("{ATTACHMENT_CONTEXT_HEADER}{note_with_header}")
                            } else {
                                format_omitted_attachments_note(omitted_names, maximum_chars)
                            }
                        } else {
                            let remaining_for_note =
                                maximum_chars.saturating_sub(used.saturating_add(sep_chars));
                            let note =
                                format_omitted_attachments_note(omitted_names, remaining_for_note);
                            if !note.is_empty() {
                                rendered.push(note);
                            }
                            format!(
                                "{ATTACHMENT_CONTEXT_HEADER}{}",
                                rendered.join(ATTACHMENT_BLOCK_SEPARATOR)
                            )
                        }
                    }
                };
                debug_assert!(context.chars().count() <= maximum_chars);

                if cancellation.is_cancelled() {
                    return Err(provider::cancelled_error());
                }

                // Re-verify every file's (len, modified_nanos) fingerprint after reading.
                // If any file changed mid-read, skip cache insertion so the next turn
                // reads fresh content instead of serving a TOCTOU-mismatched entry.
                let mut fingerprints_stable = true;
                for (path, expected_fingerprint) in resolved_paths.iter().zip(&file_fingerprints) {
                    match file_fingerprint(path).await {
                        Ok(post_fingerprint) if post_fingerprint == *expected_fingerprint => {}
                        _ => {
                            fingerprints_stable = false;
                            break;
                        }
                    }
                }

                Ok((context, fingerprints_stable))
            }
            .await;

            match extraction {
                Ok((context, fingerprints_stable)) => {
                    // Cache only while this single window/conversation session stays within its
                    // per-session entry count and byte budgets, and only when fingerprints stayed
                    // stable.
                    let entry_bytes = signature.len() + context.len();
                    if fingerprints_stable && entry_bytes <= MAX_ATTACHMENT_CACHE_SESSION_BYTES {
                        let mut path_keys = resolved_paths
                            .iter()
                            .map(|path| crate::files::path_key(path))
                            .collect::<Vec<_>>();
                        path_keys.sort();
                        path_keys.dedup();

                        let mut cache = self.attachment_cache.lock();
                        if cache.len() >= MAX_ATTACHMENT_CACHE_SESSIONS
                            && !cache.contains_key(&session_key)
                        {
                            if let Some(oldest) = cache
                                .iter()
                                .min_by_key(|(_, session)| session.touched_at)
                                .map(|(key, _)| key.clone())
                            {
                                cache.remove(&oldest);
                            }
                        }
                        let session = cache.entry(session_key.clone()).or_default();
                        session.touched_at = unix_millis();
                        if let Some(previous) = session.messages.remove(&signature) {
                            session.session_bytes = session
                                .session_bytes
                                .saturating_sub(previous.text.len() + signature.len());
                        }
                        let used_seq = session.next_seq();
                        session.session_bytes = session.session_bytes.saturating_add(entry_bytes);
                        session.messages.insert(
                            signature.clone(),
                            CachedAttachment {
                                text: context.clone(),
                                used_seq,
                                path_keys,
                            },
                        );
                        while session.messages.len() > MAX_ATTACHMENT_CACHE_ENTRIES_PER_SESSION
                            || session.session_bytes > MAX_ATTACHMENT_CACHE_SESSION_BYTES
                        {
                            let Some(oldest_key) = session
                                .messages
                                .iter()
                                .filter(|(key, _)| key.as_str() != signature.as_str())
                                .min_by_key(|(_, entry)| entry.used_seq)
                                .map(|(key, _)| key.clone())
                            else {
                                break;
                            };
                            if let Some(removed) = session.messages.remove(&oldest_key) {
                                session.session_bytes = session
                                    .session_bytes
                                    .saturating_sub(removed.text.len() + oldest_key.len());
                            }
                        }
                    }
                    guard.complete(Ok(context.clone()));
                    return Ok(context);
                }
                Err(error) => {
                    if error.code == codes::CANCELLED {
                        // Drop the guard without publishing `Err(CANCELLED)` so
                        // uncancelled followers wake on channel close and retry
                        // as the new leader instead of failing spuriously.
                        drop(guard);
                    } else {
                        guard.complete(Err(error.clone()));
                    }
                    return Err(error);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_xml_attributes_are_escaped() {
        assert_eq!(escape_xml("a&\"<b>"), "a&amp;&quot;&lt;b&gt;");
    }

    #[test]
    fn attachment_display_name_extracts_utf8_filename_and_falls_back_otherwise() {
        assert_eq!(
            attachment_display_name(std::path::Path::new("/tmp/docs/report.pdf"), "fallback.pdf"),
            "report.pdf"
        );
        assert_eq!(
            attachment_display_name(std::path::Path::new("/"), "fallback.pdf"),
            "fallback.pdf"
        );
        assert_eq!(
            attachment_display_name(std::path::Path::new(".."), "fallback.pdf"),
            "fallback.pdf"
        );
        #[cfg(unix)]
        {
            use std::ffi::OsStr;
            use std::os::unix::ffi::OsStrExt;
            let non_utf8 = std::path::Path::new(OsStr::from_bytes(b"/tmp/bad-\xff-name.pdf"));
            assert_eq!(
                attachment_display_name(non_utf8, "fallback.pdf"),
                "fallback.pdf"
            );
        }
    }

    #[test]
    fn format_attachment_body_matches_extracted_and_truncated_contract() {
        let escaped_name = escape_xml("a&b.pdf");
        let full = format_attachment_body(&escaped_name, 42, "hello <world>", false, 1024);
        assert_eq!(
            full,
            format_extracted_attachment(&escaped_name, 42, "hello <world>", 1024)
        );
        assert_eq!(
            full,
            "<attachment name=\"a&amp;b.pdf\" size=\"42\">\nhello &lt;world&gt;\n</attachment>"
        );

        let truncated = format_attachment_body(&escaped_name, 42, "hello <world>", true, 1024);
        assert_eq!(
            truncated,
            "<attachment name=\"a&amp;b.pdf\" size=\"42\" status=\"truncated\">\nhello &lt;world&gt;\n</attachment>"
        );
    }

    #[test]
    fn extracts_text_from_safe_office_xml() {
        let text = extract_xml_text(br#"<w:document xmlns:w="urn:w"><w:p><w:t>A &amp; B</w:t></w:p><w:p><w:t>C</w:t></w:p></w:document>"#)
            .unwrap();
        assert_eq!(text, "A & B C");
        assert_eq!(
            extract_xml_text(br#"<!DOCTYPE x><x>unsafe</x>"#)
                .unwrap_err()
                .code,
            "invalid-attachment"
        );
    }

    #[test]
    fn only_selects_expected_office_archive_parts() {
        assert!(selected_attachment_part("docx", "word/document.xml"));
        assert!(selected_attachment_part("pptx", "ppt/slides/slide2.xml"));
        assert!(!selected_attachment_part(
            "pptx",
            "ppt/slides/_rels/slide2.xml.rels"
        ));
        assert!(!selected_attachment_part("docx", "../outside.xml"));
    }

    #[test]
    fn extracts_structured_a1_markdown_tables_and_formulas_from_xlsx() {
        use std::io::Write as _;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default();
        for (name, content) in [
            (
                "xl/workbook.xml",
                r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget Q1" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Item</t></si><si><t>Amount</t></si><si><r><t>Cloud </t></r><r><t>Hosting</t></r></si></sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>250</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Total</t></is></c><c r="B3"><f>SUM(B2:B2)</f><v>250</v></c></row></sheetData></worksheet>"#,
            ),
        ] {
            writer.start_file(name, opts).unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }
        let bytes = writer.finish().unwrap().into_inner();
        let extracted = extract_zipped_document_text_bytes(&bytes, "xlsx", 8192).unwrap();
        assert!(
            extracted.contains("[Sheet: Budget Q1]"),
            "got:\n{extracted}"
        );
        assert!(extracted.contains("| Row | A | B |"), "got:\n{extracted}");
        assert!(
            extracted.contains("| 1 | Item | Amount |"),
            "got:\n{extracted}"
        );
        assert!(
            extracted.contains("| 2 | Cloud Hosting | 250 |"),
            "got:\n{extracted}"
        );
        assert!(
            extracted.contains("| 3 | Total | 250 [=SUM(B2:B2)] |"),
            "got:\n{extracted}"
        );
    }

    fn build_large_xlsx_sheet_xml(num_rows: usize, num_cols: usize) -> String {
        let mut xml = String::with_capacity(num_rows * num_cols * 32);
        xml.push_str(
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
        );
        for row in 1..=num_rows {
            xml.push_str(&format!(r#"<row r="{row}">"#));
            for col in 0..num_cols {
                let col_letters = col_index_to_letters(col);
                xml.push_str(&format!(
                    r#"<c r="{col_letters}{row}" t="inlineStr"><is><t>R{row}C{col}_val</t></is></c>"#
                ));
            }
            xml.push_str("</row>");
        }
        xml.push_str("</sheetData></worksheet>");
        xml
    }

    fn build_large_xlsx_bytes(num_rows: usize, num_cols: usize) -> Vec<u8> {
        use std::io::Write as _;
        use zip::{write::SimpleFileOptions, ZipWriter};

        let sheet_xml = build_large_xlsx_sheet_xml(num_rows, num_cols);
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default();
        for (name, content) in [
            (
                "xl/workbook.xml",
                r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="LargeSheet" sheetId="1" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            ("xl/worksheets/sheet1.xml", sheet_xml.as_str()),
        ] {
            writer.start_file(name, opts).unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn xlsx_stream_budget_matches_unbounded_output_parity_on_large_workbook() {
        let bytes = build_large_xlsx_bytes(2_000, 10);
        let bounded =
            extract_zipped_document_text_bytes(&bytes, "xlsx", MAX_ATTACHMENT_CHARS_PER_FILE)
                .unwrap();
        let unbounded = extract_zipped_document_text_bytes(&bytes, "xlsx", usize::MAX).unwrap();
        let expected = truncate_chars(&unbounded, MAX_ATTACHMENT_CHARS_PER_FILE.saturating_add(1));
        assert_eq!(bounded, expected);
        assert_eq!(
            bounded.chars().count(),
            MAX_ATTACHMENT_CHARS_PER_FILE.saturating_add(1)
        );
    }

    #[test]
    fn parse_xlsx_worksheet_exits_early_under_24kib_cap() {
        let sheet_xml = build_large_xlsx_sheet_xml(5_000, 10);
        let rows = parse_xlsx_worksheet(
            sheet_xml.as_bytes(),
            &[],
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(!rows.is_empty());
        assert!(
            rows.len() < 500,
            "expected early exit well before 5000 rows, parsed {} rows",
            rows.len()
        );
    }

    #[tokio::test]
    async fn await_attachment_extraction_cooperatively_cancels_spawn_blocking_task() {
        use std::sync::atomic::AtomicUsize;

        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_task = Arc::clone(&cancel);
        let steps_completed = Arc::new(AtomicUsize::new(0));
        let steps_for_task = Arc::clone(&steps_completed);
        let total_steps = 40usize;

        let task = tokio::task::spawn_blocking(move || {
            for _ in 0..total_steps {
                if cancel_for_task.load(Ordering::Relaxed) {
                    return Err(AppError::new(
                        crate::error::codes::ATTACHMENT_TIMEOUT,
                        "Attachment text extraction exceeded 20 seconds",
                    ));
                }
                std::thread::sleep(Duration::from_millis(5));
                steps_for_task.fetch_add(1, Ordering::Relaxed);
            }
            Ok("completed".to_owned())
        });

        let cancellation = CancellationToken::new();
        let error = await_attachment_extraction_with_timeout(
            task,
            Some(Arc::clone(&cancel)),
            Duration::from_millis(25),
            &cancellation,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, crate::error::codes::ATTACHMENT_TIMEOUT);
        assert!(cancel.load(Ordering::Relaxed));

        tokio::time::sleep(Duration::from_millis(50)).await;
        let completed = steps_completed.load(Ordering::Relaxed);
        assert!(
            completed < total_steps,
            "expected cooperative cancellation before all {total_steps} steps, ran {completed}"
        );
    }

    #[test]
    fn cancelled_extraction_helpers_return_attachment_timeout() {
        let cancelled = AtomicBool::new(true);
        let bytes = build_large_xlsx_bytes(10, 4);
        assert_eq!(
            extract_zipped_document_text_bytes_with_cancel(
                &bytes,
                "xlsx",
                MAX_ATTACHMENT_CHARS_PER_FILE,
                &cancelled,
            )
            .unwrap_err()
            .code,
            crate::error::codes::ATTACHMENT_TIMEOUT
        );
        assert_eq!(
            extract_xml_text_with_cancel(b"<root><t>hello</t></root>", &cancelled)
                .unwrap_err()
                .code,
            crate::error::codes::ATTACHMENT_TIMEOUT
        );
        assert_eq!(
            parse_xlsx_shared_strings(b"<sst><si><t>a</t></si></sst>", &cancelled)
                .unwrap_err()
                .code,
            crate::error::codes::ATTACHMENT_TIMEOUT
        );
        let sheet_xml = build_large_xlsx_sheet_xml(5, 2);
        assert_eq!(
            parse_xlsx_worksheet(
                sheet_xml.as_bytes(),
                &[],
                MAX_ATTACHMENT_CHARS_PER_FILE,
                &cancelled,
            )
            .unwrap_err()
            .code,
            crate::error::codes::ATTACHMENT_TIMEOUT
        );
    }

    fn test_attachment(
        files: &FileServices,
        owner: &str,
        dir: &std::path::Path,
        name: &str,
        content: &str,
    ) -> (PathBuf, crate::agents::models::AgentAttachment) {
        let path = dir.join(name);
        std::fs::write(&path, content).unwrap();
        let granted = files
            .access
            .grant_existing(
                owner,
                &path,
                false,
                crate::files::access::GrantSource::Attachment,
            )
            .unwrap();
        (
            path,
            crate::agents::models::AgentAttachment {
                path: granted.path,
                grant_id: granted.grant_id,
                name: name.to_owned(),
                source: crate::agents::models::AttachmentSource::Picker,
            },
        )
    }

    #[tokio::test]
    async fn reports_omitted_trailing_attachments_with_balanced_tags() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let (_, first) = test_attachment(&files, owner, temp.path(), "first.txt", &"A".repeat(400));
        let (_, second) =
            test_attachment(&files, owner, temp.path(), "second.txt", &"B".repeat(400));
        let (_, third) = test_attachment(&files, owner, temp.path(), "third.txt", &"C".repeat(400));
        let message = ChatMessage {
            role: ChatRole::User,
            content: "review these".to_owned(),
            attachments: Some(vec![first, second, third]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let maximum_chars = 320;
        let context = runtime
            .attachment_context(
                owner,
                "conv-omitted",
                &message,
                &files,
                maximum_chars,
                &cancellation,
            )
            .await
            .unwrap();

        assert!(
            context.chars().count() <= maximum_chars,
            "context exceeded budget ({} > {maximum_chars}):\n{context}",
            context.chars().count()
        );
        assert!(
            context.contains("<attachment name=\"first.txt\""),
            "got:\n{context}"
        );
        assert_eq!(
            context.matches("<attachment ").count(),
            context.matches("</attachment>").count(),
            "unbalanced <attachment> tags:\n{context}"
        );
        assert!(
            context.contains(
                "<omitted_attachments count=\"2\">second.txt, third.txt</omitted_attachments>"
            ),
            "missing omission notice:\n{context}"
        );
        assert_eq!(
            context.matches("<omitted_attachments").count(),
            context.matches("</omitted_attachments>").count(),
            "unbalanced <omitted_attachments> tags:\n{context}"
        );
    }

    #[tokio::test]
    async fn omission_note_fits_inside_small_budgets_with_balanced_tags() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let (_, first) = test_attachment(&files, owner, temp.path(), "alpha.txt", "hello");
        let (_, second) = test_attachment(&files, owner, temp.path(), "beta.txt", "world");
        let message = ChatMessage {
            role: ChatRole::User,
            content: "summarize".to_owned(),
            attachments: Some(vec![first, second]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        for maximum_chars in [120, 80, 50, 35, 22, 10] {
            let context = runtime
                .attachment_context(
                    owner,
                    "conv-small",
                    &message,
                    &files,
                    maximum_chars,
                    &cancellation,
                )
                .await
                .unwrap();
            assert!(
                context.chars().count() <= maximum_chars,
                "budget {maximum_chars} exceeded ({}):\n{context}",
                context.chars().count()
            );
            if maximum_chars >= 22 {
                assert!(
                    context.contains("<omitted_attachments"),
                    "expected omission note for budget {maximum_chars}, got:\n{context}"
                );
            }
            if context.contains("<omitted_attachments ") && !context.contains("/>") {
                assert!(
                    context.contains("</omitted_attachments>"),
                    "chopped closing tag for budget {maximum_chars}:\n{context}"
                );
            }
        }
    }

    #[tokio::test]
    async fn changed_file_fingerprint_during_read_bypasses_cache_insertion() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let (file_path, attachment) =
            test_attachment(&files, owner, temp.path(), "live.txt", "initial content");
        let message = ChatMessage {
            role: ChatRole::User,
            content: "inspect".to_owned(),
            attachments: Some(vec![attachment]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let path_for_hook = file_path.clone();
        let _first = runtime
            .attachment_context_inner(
                owner,
                "conv-toctou",
                &message,
                &files,
                4096,
                &cancellation,
                move || {
                    std::fs::write(&path_for_hook, "updated content with different length")
                        .unwrap();
                },
            )
            .await
            .unwrap();

        {
            let cache = runtime.attachment_cache.lock();
            assert!(
                cache
                    .get(&(owner.to_owned(), "conv-toctou".to_owned()))
                    .is_none(),
                "TOCTOU-mismatched read must not be inserted into attachment cache"
            );
        }

        let second = runtime
            .attachment_context(owner, "conv-toctou", &message, &files, 4096, &cancellation)
            .await
            .unwrap();
        assert!(
            second.contains("updated content with different length"),
            "got:\n{second}"
        );
        {
            let cache = runtime.attachment_cache.lock();
            assert_eq!(
                cache
                    .get(&(owner.to_owned(), "conv-toctou".to_owned()))
                    .map(|session| session.messages.len()),
                Some(1),
                "stable read should populate attachment cache"
            );
        }
    }

    #[tokio::test]
    async fn attachment_context_returns_cancelled_when_token_is_pre_cancelled() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let (_, first) = test_attachment(&files, owner, temp.path(), "a.txt", "alpha");
        let (_, second) = test_attachment(&files, owner, temp.path(), "b.txt", "beta");
        let message = ChatMessage {
            role: ChatRole::User,
            content: "summarize".to_owned(),
            attachments: Some(vec![first, second]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        cancellation.cancel();
        let hook_called = Arc::new(AtomicBool::new(false));
        let hook_called_for_closure = Arc::clone(&hook_called);

        let error = runtime
            .attachment_context_inner(
                owner,
                "conv-pre-cancelled",
                &message,
                &files,
                4096,
                &cancellation,
                move || {
                    hook_called_for_closure.store(true, Ordering::Relaxed);
                },
            )
            .await
            .unwrap_err();

        assert_eq!(error.code, crate::error::codes::CANCELLED);
        assert!(
            !hook_called.load(Ordering::Relaxed),
            "pre-cancelled extraction must not reach file reading"
        );
        assert!(
            runtime
                .attachment_cache
                .lock()
                .get(&(owner.to_owned(), "conv-pre-cancelled".to_owned()))
                .is_none(),
            "pre-cancelled extraction must not populate attachment cache"
        );
    }

    #[tokio::test]
    async fn await_attachment_extraction_propagates_cancellation_token() {
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_task = Arc::clone(&cancel);
        let steps_completed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let steps_for_task = Arc::clone(&steps_completed);
        let total_steps = 80usize;

        let task = tokio::task::spawn_blocking(move || {
            for _ in 0..total_steps {
                if cancel_for_task.load(Ordering::Relaxed) {
                    return Err(AppError::new(
                        crate::error::codes::ATTACHMENT_TIMEOUT,
                        "cancelled",
                    ));
                }
                std::thread::sleep(Duration::from_millis(5));
                steps_for_task.fetch_add(1, Ordering::Relaxed);
            }
            Ok("completed".to_owned())
        });

        let cancellation = CancellationToken::new();
        let token_for_trigger = cancellation.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            token_for_trigger.cancel();
        });

        let error = await_attachment_extraction_with_timeout(
            task,
            Some(Arc::clone(&cancel)),
            Duration::from_secs(5),
            &cancellation,
        )
        .await
        .unwrap_err();

        assert_eq!(error.code, crate::error::codes::CANCELLED);
        assert!(
            cancel.load(Ordering::Relaxed),
            "cancellation token must set cooperative AtomicBool flag"
        );

        tokio::time::sleep(Duration::from_millis(50)).await;
        let completed = steps_completed.load(Ordering::Relaxed);
        assert!(
            completed < total_steps,
            "expected cooperative cancellation before all {total_steps} steps, ran {completed}"
        );
    }

    #[tokio::test]
    async fn attachment_cache_hits_on_prompt_or_grant_refresh_and_misses_on_file_or_budget_change()
    {
        use std::sync::atomic::AtomicUsize;

        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let (file_path, first_attachment) = test_attachment(
            &files,
            owner,
            temp.path(),
            "report.txt",
            "quarterly metrics",
        );
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let parse_count = Arc::new(AtomicUsize::new(0));

        let msg_turn_1 = ChatMessage {
            role: ChatRole::User,
            content: "summarize this file".to_owned(),
            attachments: Some(vec![first_attachment.clone()]),
        };
        let count_1 = Arc::clone(&parse_count);
        let first_context = runtime
            .attachment_context_inner(
                owner,
                "conv-reuse",
                &msg_turn_1,
                &files,
                4096,
                &cancellation,
                move || {
                    count_1.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();
        assert_eq!(parse_count.load(Ordering::SeqCst), 1);
        assert!(first_context.contains("quarterly metrics"));

        // Different prompt text on the next turn must hit the cache.
        let msg_turn_2 = ChatMessage {
            role: ChatRole::User,
            content: "now extract action items".to_owned(),
            attachments: Some(vec![first_attachment.clone()]),
        };
        let count_2 = Arc::clone(&parse_count);
        let second_context = runtime
            .attachment_context_inner(
                owner,
                "conv-reuse",
                &msg_turn_2,
                &files,
                4096,
                &cancellation,
                move || {
                    count_2.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();
        assert_eq!(second_context, first_context);
        assert_eq!(
            parse_count.load(Ordering::SeqCst),
            1,
            "changing message.content must reuse cached attachment"
        );

        // Revoking the old grant must reject access even though the file is cached.
        files.access.revoke(owner, &first_attachment.grant_id);
        let revoked_access = runtime
            .attachment_context(
                owner,
                "conv-reuse",
                &msg_turn_2,
                &files,
                4096,
                &cancellation,
            )
            .await;
        assert!(
            revoked_access.is_err(),
            "revoked grant must be rejected before cache lookup"
        );

        // Refreshed grant_id for the same unchanged file must also hit the cache.
        let refreshed_grant = files
            .access
            .grant_existing(
                owner,
                &file_path,
                false,
                crate::files::access::GrantSource::Attachment,
            )
            .unwrap();
        assert_ne!(refreshed_grant.grant_id, first_attachment.grant_id);
        let refreshed_attachment = crate::agents::models::AgentAttachment {
            path: refreshed_grant.path,
            grant_id: refreshed_grant.grant_id,
            name: first_attachment.name.clone(),
            source: first_attachment.source,
        };
        let msg_refreshed = ChatMessage {
            role: ChatRole::User,
            content: "reopened session question".to_owned(),
            attachments: Some(vec![refreshed_attachment.clone()]),
        };
        let count_3 = Arc::clone(&parse_count);
        let third_context = runtime
            .attachment_context_inner(
                owner,
                "conv-reuse",
                &msg_refreshed,
                &files,
                4096,
                &cancellation,
                move || {
                    count_3.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();
        assert_eq!(third_context, first_context);
        assert_eq!(
            parse_count.load(Ordering::SeqCst),
            1,
            "refreshing attachment.grant_id must reuse cached attachment"
        );

        // Security boundary: another window cannot read the cached entry with the first window's grant.
        let cross_window = runtime
            .attachment_context(
                "other-window",
                "conv-reuse",
                &msg_refreshed,
                &files,
                4096,
                &cancellation,
            )
            .await;
        assert!(
            cross_window.is_err(),
            "cross-window grant must still be rejected before cache lookup"
        );

        // Changing maximum_chars must miss and re-parse.
        let count_4 = Arc::clone(&parse_count);
        let budget_context = runtime
            .attachment_context_inner(
                owner,
                "conv-reuse",
                &msg_refreshed,
                &files,
                2048,
                &cancellation,
                move || {
                    count_4.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();
        assert!(budget_context.contains("quarterly metrics"));
        assert_eq!(
            parse_count.load(Ordering::SeqCst),
            2,
            "changing maximum_chars must miss cache"
        );

        // Modifying file size/mtime must miss and return fresh content.
        std::fs::write(&file_path, "updated quarterly metrics with more detail").unwrap();
        let count_5 = Arc::clone(&parse_count);
        let updated_context = runtime
            .attachment_context_inner(
                owner,
                "conv-reuse",
                &msg_refreshed,
                &files,
                4096,
                &cancellation,
                move || {
                    count_5.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
            .unwrap();
        assert!(updated_context.contains("updated quarterly metrics with more detail"));
        assert_eq!(
            parse_count.load(Ordering::SeqCst),
            3,
            "modifying file size/mtime must miss cache"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_attachment_calls_coalesce_via_singleflight() {
        use std::sync::atomic::AtomicUsize;

        let temp = tempfile::tempdir().unwrap();
        let files = Arc::new(
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let owner = "main";
        let (_, attachment) =
            test_attachment(&files, owner, temp.path(), "shared.txt", &"X".repeat(2048));
        let runtime = Arc::new(AgentRuntime::default());
        let parse_count = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(8));

        let mut handles = Vec::with_capacity(8);
        for index in 0..8 {
            let runtime = Arc::clone(&runtime);
            let files = Arc::clone(&files);
            let parse_count = Arc::clone(&parse_count);
            let barrier = Arc::clone(&barrier);
            let attachment = attachment.clone();
            handles.push(tokio::spawn(async move {
                let message = ChatMessage {
                    role: ChatRole::User,
                    content: format!("parallel question {index}"),
                    attachments: Some(vec![attachment]),
                };
                let cancellation = CancellationToken::new();
                barrier.wait().await;
                runtime
                    .attachment_context_inner(
                        owner,
                        "conv-singleflight",
                        &message,
                        &files,
                        4096,
                        &cancellation,
                        move || {
                            parse_count.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(Duration::from_millis(30));
                        },
                    )
                    .await
            }));
        }

        let mut results = Vec::with_capacity(8);
        for handle in handles {
            results.push(handle.await.unwrap().unwrap());
        }

        assert_eq!(
            parse_count.load(Ordering::SeqCst),
            1,
            "8 concurrent callers for the same attachment key must execute only 1 parse"
        );
        for result in &results[1..] {
            assert_eq!(result, &results[0]);
        }
        assert!(
            runtime.attachment_in_flight.lock().is_empty(),
            "in-flight singleflight map must be empty after completion"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn cancelled_singleflight_leader_cleans_up_and_allows_follower_to_complete() {
        let temp = tempfile::tempdir().unwrap();
        let files = Arc::new(
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let owner = "main";
        let (_, attachment) =
            test_attachment(&files, owner, temp.path(), "cancel.txt", "recoverable text");
        let message = ChatMessage {
            role: ChatRole::User,
            content: "read".to_owned(),
            attachments: Some(vec![attachment]),
        };

        let runtime = Arc::new(AgentRuntime::default());
        let leader_started = Arc::new(tokio::sync::Notify::new());
        let leader_started_for_hook = Arc::clone(&leader_started);

        let runtime_leader = Arc::clone(&runtime);
        let files_leader = Arc::clone(&files);
        let message_leader = message.clone();
        let leader_cancel = CancellationToken::new();
        let leader_cancel_for_task = leader_cancel.clone();
        let leader_handle = tokio::spawn(async move {
            runtime_leader
                .attachment_context_inner(
                    owner,
                    "conv-cancel-sf",
                    &message_leader,
                    &files_leader,
                    4096,
                    &leader_cancel_for_task,
                    move || {
                        leader_started_for_hook.notify_one();
                        std::thread::sleep(Duration::from_millis(40));
                    },
                )
                .await
        });

        // Wait until leader registers in-flight and starts, then spawn follower
        // and cancel leader via its CancellationToken (not just abort).
        leader_started.notified().await;
        let runtime_follower = Arc::clone(&runtime);
        let files_follower = Arc::clone(&files);
        let follower_handle = tokio::spawn(async move {
            let follower_cancel = CancellationToken::new();
            runtime_follower
                .attachment_context(
                    owner,
                    "conv-cancel-sf",
                    &message,
                    &files_follower,
                    4096,
                    &follower_cancel,
                )
                .await
        });
        leader_cancel.cancel();
        let leader_err = leader_handle.await.unwrap().unwrap_err();
        assert_eq!(leader_err.code, codes::CANCELLED);

        let follower_result = follower_handle.await.unwrap().unwrap();
        assert!(follower_result.contains("recoverable text"));
        assert!(
            runtime.attachment_in_flight.lock().is_empty(),
            "in-flight entry must be cleaned up after leader cancellation"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn singleflight_follower_exits_promptly_when_cancelled() {
        let temp = tempfile::tempdir().unwrap();
        let files = Arc::new(
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap(),
        );
        let owner = "main";
        let (_, attachment) =
            test_attachment(&files, owner, temp.path(), "slow.txt", "eventual text");
        let message = ChatMessage {
            role: ChatRole::User,
            content: "read".to_owned(),
            attachments: Some(vec![attachment]),
        };

        let runtime = Arc::new(AgentRuntime::default());
        let leader_started = Arc::new(tokio::sync::Notify::new());
        let leader_started_for_hook = Arc::clone(&leader_started);
        let gate = Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let gate_for_hook = Arc::clone(&gate);

        let runtime_leader = Arc::clone(&runtime);
        let files_leader = Arc::clone(&files);
        let message_leader = message.clone();
        let leader_handle = tokio::spawn(async move {
            let cancel = CancellationToken::new();
            runtime_leader
                .attachment_context_inner(
                    owner,
                    "conv-follower-cancel",
                    &message_leader,
                    &files_leader,
                    4096,
                    &cancel,
                    move || {
                        leader_started_for_hook.notify_one();
                        let (lock, cvar) = &*gate_for_hook;
                        let mut released = lock.lock().unwrap();
                        while !*released {
                            released = cvar.wait(released).unwrap();
                        }
                    },
                )
                .await
        });

        leader_started.notified().await;
        let follower_cancel = CancellationToken::new();
        let follower_cancel_trigger = follower_cancel.clone();
        let runtime_follower = Arc::clone(&runtime);
        let files_follower = Arc::clone(&files);
        let follower_handle = tokio::spawn(async move {
            runtime_follower
                .attachment_context(
                    owner,
                    "conv-follower-cancel",
                    &message,
                    &files_follower,
                    4096,
                    &follower_cancel,
                )
                .await
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        follower_cancel_trigger.cancel();
        let follower_err = tokio::time::timeout(Duration::from_secs(1), follower_handle)
            .await
            .expect("cancelled singleflight follower must not block on leader")
            .unwrap()
            .unwrap_err();
        assert_eq!(follower_err.code, codes::CANCELLED);

        {
            let (lock, cvar) = &*gate;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        let leader_result = leader_handle.await.unwrap().unwrap();
        assert!(leader_result.contains("eventual text"));
    }

    #[tokio::test]
    async fn cancel_window_evicts_owned_attachment_cache_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let (_, att_a) =
            test_attachment(&files, "window-a", temp.path(), "a.txt", &"A".repeat(512));
        let (_, att_b) =
            test_attachment(&files, "window-b", temp.path(), "b.txt", &"B".repeat(512));

        let msg_a = ChatMessage {
            role: ChatRole::User,
            content: "read a".to_owned(),
            attachments: Some(vec![att_a]),
        };
        let msg_b = ChatMessage {
            role: ChatRole::User,
            content: "read b".to_owned(),
            attachments: Some(vec![att_b]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        runtime
            .attachment_context("window-a", "conv-a1", &msg_a, &files, 4096, &cancellation)
            .await
            .unwrap();
        runtime
            .attachment_context("window-a", "conv-a2", &msg_a, &files, 4096, &cancellation)
            .await
            .unwrap();
        runtime
            .attachment_context("window-b", "conv-b1", &msg_b, &files, 4096, &cancellation)
            .await
            .unwrap();

        assert!(runtime.attachment_cache_bytes() > 0);
        runtime.cancel_window("window-a");

        {
            let cache = runtime.attachment_cache.lock();
            assert!(!cache.contains_key(&("window-a".to_owned(), "conv-a1".to_owned())));
            assert!(!cache.contains_key(&("window-a".to_owned(), "conv-a2".to_owned())));
            assert!(cache.contains_key(&("window-b".to_owned(), "conv-b1".to_owned())));
        }

        runtime.cancel_window("window-b");
        assert_eq!(
            runtime.attachment_cache_bytes(),
            0,
            "all cached attachment bytes must be reclaimed after owning windows close"
        );
    }

    #[tokio::test]
    async fn shared_conversation_window_close_evicts_only_closing_window_and_conversation_evict_clears_all(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let (_, att_a) = test_attachment(
            &files,
            "window-a",
            temp.path(),
            "shared-a.txt",
            &"A".repeat(512),
        );
        let (_, att_b) = test_attachment(
            &files,
            "window-b",
            temp.path(),
            "shared-b.txt",
            &"B".repeat(512),
        );

        let msg_a = ChatMessage {
            role: ChatRole::User,
            content: "read a".to_owned(),
            attachments: Some(vec![att_a]),
        };
        let msg_b = ChatMessage {
            role: ChatRole::User,
            content: "read b".to_owned(),
            attachments: Some(vec![att_b]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        runtime
            .attachment_context(
                "window-a",
                "conv-shared",
                &msg_a,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        runtime
            .attachment_context(
                "window-b",
                "conv-shared",
                &msg_b,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();

        assert_eq!(runtime.evict_attachment_cache_for_window("window-a"), 1);
        {
            let cache = runtime.attachment_cache.lock();
            assert!(!cache.contains_key(&("window-a".to_owned(), "conv-shared".to_owned())));
            assert!(cache.contains_key(&("window-b".to_owned(), "conv-shared".to_owned())));
        }

        // Window B's entry remains a live cache hit after window A closes.
        let mut window_b_reads = 0usize;
        let cached_b = runtime
            .attachment_context_inner(
                "window-b",
                "conv-shared",
                &msg_b,
                &files,
                4096,
                &cancellation,
                || window_b_reads += 1,
            )
            .await
            .unwrap();
        assert_eq!(window_b_reads, 0, "window B cache entry must remain intact");
        assert!(cached_b.contains(&"B".repeat(32)));

        // Re-populate window A, then verify conversation deletion evicts every window bucket.
        runtime
            .attachment_context(
                "window-a",
                "conv-shared",
                &msg_a,
                &files,
                4096,
                &cancellation,
            )
            .await
            .unwrap();
        assert!(runtime.evict_attachment_cache_for_conversation("conv-shared"));
        assert_eq!(runtime.attachment_cache_bytes(), 0);
        assert!(runtime.attachment_cache.lock().is_empty());
    }

    #[tokio::test]
    async fn same_millisecond_burst_inserts_evict_oldest_seq_without_self_eviction() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "window-burst";
        // MAX_ATTACHMENT_CHARS_PER_FILE is 24 KiB, so attach 3 x 20 KiB files per
        // message (~60 KiB rendered per entry). Four entries (~240 KiB) fit under
        // the 256 KiB session budget, and inserting the 5th must evict the oldest
        // entry without self-evicting.
        let part_len = 20 * 1024;
        let mut messages = Vec::with_capacity(5);
        for idx in 0..5 {
            let mut atts = Vec::with_capacity(3);
            for part in 0..3 {
                let marker = format!("ENTRY-{idx}-P{part}-");
                let mut body = marker.clone();
                body.push_str(&"x".repeat(part_len - marker.len()));
                let (_, att) = test_attachment(
                    &files,
                    owner,
                    temp.path(),
                    &format!("burst-{idx}-{part}.txt"),
                    &body,
                );
                atts.push(att);
            }
            messages.push(ChatMessage {
                role: ChatRole::User,
                content: format!("turn {idx}"),
                attachments: Some(atts),
            });
        }

        let cancellation = CancellationToken::new();
        for iteration in 0..100 {
            let runtime = AgentRuntime::default();
            let conv_id = format!("conv-burst-{iteration}");

            for msg in &messages {
                runtime
                    .attachment_context(owner, &conv_id, msg, &files, 64 * 1024, &cancellation)
                    .await
                    .unwrap();
            }

            {
                let cache = runtime.attachment_cache.lock();
                let session = cache
                    .get(&(owner.to_owned(), conv_id.clone()))
                    .expect("session must exist after burst inserts");
                assert!(
                    session.session_bytes <= MAX_ATTACHMENT_CACHE_SESSION_BYTES,
                    "iteration {iteration}: session_bytes={} exceeded cap",
                    session.session_bytes
                );
                assert_eq!(
                    session.messages.len(),
                    4,
                    "iteration {iteration}: expected 4 retained entries"
                );
                assert!(
                    session
                        .messages
                        .values()
                        .any(|entry| entry.text.contains("ENTRY-4-")),
                    "iteration {iteration}: newly inserted entry 4 was self-evicted"
                );
                assert!(
                    !session
                        .messages
                        .values()
                        .any(|entry| entry.text.contains("ENTRY-0-")),
                    "iteration {iteration}: oldest entry 0 should have been evicted"
                );
            }
        }

        // Verify a cache hit bumps used_seq so entry 1 becomes the oldest and is evicted instead.
        let runtime = AgentRuntime::default();
        for msg in &messages[0..4] {
            runtime
                .attachment_context(owner, "conv-lru-hit", msg, &files, 64 * 1024, &cancellation)
                .await
                .unwrap();
        }
        // Touch entry 0 so its used_seq is newer than entry 1.
        let mut hit_reads = 0usize;
        runtime
            .attachment_context_inner(
                owner,
                "conv-lru-hit",
                &messages[0],
                &files,
                64 * 1024,
                &cancellation,
                || hit_reads += 1,
            )
            .await
            .unwrap();
        assert_eq!(hit_reads, 0);
        // Inserting entry 4 should now evict entry 1 and keep entry 0 and entry 4.
        runtime
            .attachment_context(
                owner,
                "conv-lru-hit",
                &messages[4],
                &files,
                64 * 1024,
                &cancellation,
            )
            .await
            .unwrap();
        let cache = runtime.attachment_cache.lock();
        let session = cache
            .get(&(owner.to_owned(), "conv-lru-hit".to_owned()))
            .unwrap();
        assert!(session
            .messages
            .values()
            .any(|entry| entry.text.contains("ENTRY-0-")));
        assert!(!session
            .messages
            .values()
            .any(|entry| entry.text.contains("ENTRY-1-")));
        assert!(session
            .messages
            .values()
            .any(|entry| entry.text.contains("ENTRY-4-")));
    }

    #[tokio::test]
    async fn evict_attachment_cache_for_path_invalidates_equal_length_same_mtime_overwrite() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "window-a";
        let (path_target, att_target) =
            test_attachment(&files, owner, temp.path(), "target.txt", "alpha-1111");
        let (_, att_other) =
            test_attachment(&files, owner, temp.path(), "other.txt", "untouched-body");
        let canonical_target = std::fs::canonicalize(&path_target).unwrap();
        let original_mtime = std::fs::metadata(&canonical_target)
            .unwrap()
            .modified()
            .unwrap();

        let msg_target = ChatMessage {
            role: ChatRole::User,
            content: "read target".to_owned(),
            attachments: Some(vec![att_target]),
        };
        let msg_other = ChatMessage {
            role: ChatRole::User,
            content: "read other".to_owned(),
            attachments: Some(vec![att_other]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        let first = runtime
            .attachment_context(owner, "conv-path", &msg_target, &files, 4096, &cancellation)
            .await
            .unwrap();
        assert!(first.contains("alpha-1111"));
        runtime
            .attachment_context(owner, "conv-other", &msg_other, &files, 4096, &cancellation)
            .await
            .unwrap();

        // Overwrite with equal byte length and restore the exact original mtime.
        std::fs::write(&canonical_target, "omega-2222").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&canonical_target)
            .unwrap()
            .set_modified(original_mtime)
            .unwrap();

        let evicted = runtime.evict_attachment_cache_for_path(&canonical_target);
        assert_eq!(evicted, 1);

        let second = runtime
            .attachment_context(owner, "conv-path", &msg_target, &files, 4096, &cancellation)
            .await
            .unwrap();
        assert!(
            second.contains("omega-2222"),
            "after path eviction, equal-length same-mtime overwrite must be re-extracted, got:\n{second}"
        );

        // Unrelated cached attachment remains intact.
        let mut other_reads = 0usize;
        runtime
            .attachment_context_inner(
                owner,
                "conv-other",
                &msg_other,
                &files,
                4096,
                &cancellation,
                || other_reads += 1,
            )
            .await
            .unwrap();
        assert_eq!(other_reads, 0);
    }

    fn utf16be_pdf_string(text: &str) -> lopdf::Object {
        let mut bytes = vec![0xFE, 0xFF];
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&unit.to_be_bytes());
        }
        lopdf::Object::String(bytes, lopdf::StringFormat::Hexadecimal)
    }

    fn build_test_pdf(
        pages_spec: Vec<(Option<&str>, Vec<lopdf::Dictionary>, bool)>,
    ) -> lopdf::Document {
        use lopdf::{
            content::{Content, Operation},
            dictionary, Document, Object, Stream, StringFormat,
        };

        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let resources_id = doc.add_object(dictionary! {
            "Font" => dictionary! {
                "F1" => font_id,
            },
        });

        let mut page_ids = Vec::with_capacity(pages_spec.len());
        for (stream_text, annots, indirect_annots) in pages_spec {
            let content_ops = match stream_text {
                Some(text) => vec![
                    Operation::new("BT", vec![]),
                    Operation::new("Tf", vec!["F1".into(), 12.into()]),
                    Operation::new("Td", vec![72.into(), 720.into()]),
                    Operation::new(
                        "Tj",
                        vec![Object::String(
                            text.as_bytes().to_vec(),
                            StringFormat::Literal,
                        )],
                    ),
                    Operation::new("ET", vec![]),
                ],
                None => vec![],
            };
            let content = Content {
                operations: content_ops,
            };
            let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));

            let mut page_dict = dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => resources_id,
                "Contents" => content_id,
            };

            if !annots.is_empty() {
                let annot_refs: Vec<Object> = annots
                    .into_iter()
                    .map(|dict| Object::Reference(doc.add_object(dict)))
                    .collect();
                if indirect_annots {
                    let annots_id = doc.add_object(Object::Array(annot_refs));
                    page_dict.set("Annots", Object::Reference(annots_id));
                } else {
                    page_dict.set("Annots", Object::Array(annot_refs));
                }
            }

            let page_id = doc.add_object(page_dict);
            page_ids.push(Object::Reference(page_id));
        }

        let pages_dict = dictionary! {
            "Type" => "Pages",
            "Kids" => page_ids,
            "Count" => doc.objects.len() as i64,
        };
        let page_count = pages_dict
            .get(b"Kids")
            .and_then(Object::as_array)
            .map(|kids| kids.len() as i64)
            .unwrap_or(0);
        let mut pages_dict = pages_dict;
        pages_dict.set("Count", page_count);
        doc.objects.insert(pages_id, Object::Dictionary(pages_dict));

        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        doc
    }

    #[test]
    fn extracts_pdf_wae_body_edits_free_notes_and_non_wae_freetext_annotations() {
        use lopdf::{dictionary, Object, StringFormat};

        let wae_body_edit = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Rect" => vec![72.into(), 680.into(), 300.into(), 700.into()],
            "NM" => Object::String(b"WAE:11111111-1111-4111-8111-111111111111".to_vec(), StringFormat::Literal),
            "Contents" => Object::String(b"Updated Q4 revenue is $4.2M".to_vec(), StringFormat::Literal),
            "WAE" => dictionary! {
                "Version" => 1,
                "Kind" => "Text",
                "Payload" => Object::String(
                    br#"{"id":"11111111-1111-4111-8111-111111111111","baseline":11.5}"#.to_vec(),
                    StringFormat::Literal,
                ),
            },
        };
        let wae_free_note = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Rect" => vec![72.into(), 640.into(), 300.into(), 660.into()],
            "NM" => Object::String(b"WAE:22222222-2222-4222-8222-222222222222".to_vec(), StringFormat::Literal),
            "Contents" => Object::String(b"Double check audit signoff".to_vec(), StringFormat::Literal),
            "WAE" => dictionary! {
                "Version" => 1,
                "Kind" => "Text",
                "Payload" => Object::String(
                    br#"{"id":"22222222-2222-4222-8222-222222222222"}"#.to_vec(),
                    StringFormat::Literal,
                ),
            },
        };
        let non_wae_freetext = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Rect" => vec![72.into(), 600.into(), 300.into(), 620.into()],
            "Contents" => Object::String(b"External reviewer note".to_vec(), StringFormat::Literal),
        };
        let ignored_stamp = dictionary! {
            "Type" => "Annot",
            "Subtype" => "Stamp",
            "Rect" => vec![72.into(), 560.into(), 200.into(), 580.into()],
            "Contents" => Object::String(b"Should not be included".to_vec(), StringFormat::Literal),
        };
        let empty_freetext = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Rect" => vec![72.into(), 520.into(), 200.into(), 540.into()],
            "Contents" => Object::String(b"   \r\n  ".to_vec(), StringFormat::Literal),
        };

        let mut doc = build_test_pdf(vec![
            (
                Some("Original header line"),
                vec![wae_body_edit, wae_free_note, ignored_stamp, empty_freetext],
                false,
            ),
            (Some("Second page body"), vec![non_wae_freetext], true),
        ]);

        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("edited.pdf");
        doc.save(&pdf_path).unwrap();

        let extracted = extract_pdf_attachment_text(
            &pdf_path,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();

        assert!(
            extracted.contains("Original header line"),
            "got:\n{extracted}"
        );
        assert!(extracted.contains("Second page body"), "got:\n{extracted}");
        assert!(
            extracted.contains("[Edited Body Text on Page 1]\nUpdated Q4 revenue is $4.2M"),
            "got:\n{extracted}"
        );
        assert!(
            extracted.contains("[Annotations on Page 1]\n- Double check audit signoff"),
            "got:\n{extracted}"
        );
        assert!(
            extracted.contains("[Annotations on Page 2]\n- External reviewer note"),
            "got:\n{extracted}"
        );
        assert!(
            !extracted.contains("Should not be included"),
            "non-FreeText annotation leaked:\n{extracted}"
        );
    }

    #[test]
    fn decodes_utf16be_cjk_surrogate_pairs_utf8_bom_and_pdf_doc_encoding_annotations() {
        use lopdf::{dictionary, Object, StringFormat};

        let cjk_body_edit = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => utf16be_pdf_string("中文正文修订 😀"),
            "WAE" => dictionary! {
                "Version" => 1,
                "Kind" => "Text",
                "Payload" => Object::String(
                    br#"{"id":"33333333-3333-4333-8333-333333333333","baseline":10}"#.to_vec(),
                    StringFormat::Literal,
                ),
            },
        };
        let mut utf8_bom_bytes = b"\xEF\xBB\xBF".to_vec();
        utf8_bom_bytes.extend_from_slice("批注内容".as_bytes());
        let utf8_bom_note = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String(utf8_bom_bytes, StringFormat::Literal),
        };
        let pdf_doc_note = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String(b"rate 5\x8B".to_vec(), StringFormat::Literal),
        };

        let mut doc = build_test_pdf(vec![(
            None,
            vec![cjk_body_edit, utf8_bom_note, pdf_doc_note],
            true,
        )]);

        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("cjk.pdf");
        doc.save(&pdf_path).unwrap();

        let extracted = extract_pdf_attachment_text(
            &pdf_path,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();

        assert!(
            extracted.contains("[Edited Body Text on Page 1]\n中文正文修订 😀"),
            "got:\n{extracted}"
        );
        assert!(
            extracted.contains("[Annotations on Page 1]\n- 批注内容\n- rate 5‰"),
            "got:\n{extracted}"
        );
    }

    #[test]
    fn degrades_gracefully_when_pdf_annots_are_malformed() {
        use lopdf::{dictionary, Object};

        let mut doc = build_test_pdf(vec![(Some("Resilient body text"), vec![], false)]);
        let page_id = *doc.get_pages().values().next().unwrap();
        let broken_ref = Object::Reference((9999, 0));
        let page_dict = doc.get_dictionary_mut(page_id).unwrap();
        page_dict.set(
            "Annots",
            Object::Array(vec![
                broken_ref,
                Object::Integer(42),
                Object::Dictionary(dictionary! {
                    "Subtype" => "FreeText",
                    "Contents" => Object::Integer(123),
                }),
            ]),
        );

        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("malformed_annots.pdf");
        doc.save(&pdf_path).unwrap();

        let extracted = extract_pdf_attachment_text(
            &pdf_path,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();

        assert!(
            extracted.contains("Resilient body text"),
            "got:\n{extracted}"
        );
        assert!(
            !extracted.contains("[Annotations on Page 1]"),
            "unexpected annotation section:\n{extracted}"
        );
    }

    #[test]
    fn pdf_extraction_honors_cancellation_and_char_budget() {
        use lopdf::{dictionary, Object, StringFormat};

        let long_note = "A".repeat(200);
        let note = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String(long_note.into_bytes(), StringFormat::Literal),
        };
        let mut doc = build_test_pdf(vec![(Some("Short body"), vec![note], false)]);

        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("budget.pdf");
        doc.save(&pdf_path).unwrap();

        let cancelled = AtomicBool::new(true);
        let err = extract_pdf_attachment_text(&pdf_path, MAX_ATTACHMENT_CHARS_PER_FILE, &cancelled)
            .unwrap_err();
        assert_eq!(err.code, crate::error::codes::ATTACHMENT_TIMEOUT);

        let bounded = extract_pdf_attachment_text(&pdf_path, 40, &AtomicBool::new(false)).unwrap();
        assert_eq!(bounded.chars().count(), 41);
    }

    fn encrypt_test_pdf_v5_aes256(
        doc: &mut lopdf::Document,
        user_pw: &str,
        owner_pw: &str,
        inline_encrypt_dict: bool,
    ) {
        use std::collections::BTreeMap;

        use lopdf::{
            encryption::crypt_filters::{Aes256CryptFilter, CryptFilter},
            EncryptionState, EncryptionVersion, Permissions,
        };

        let crypt_filter: Arc<dyn CryptFilter> = Arc::new(Aes256CryptFilter);
        let file_encryption_key = [0x42_u8; 32];
        let version = EncryptionVersion::V5 {
            encrypt_metadata: true,
            crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), crypt_filter)]),
            file_encryption_key: &file_encryption_key,
            stream_filter: b"StdCF".to_vec(),
            string_filter: b"StdCF".to_vec(),
            owner_password: owner_pw,
            user_password: user_pw,
            permissions: Permissions::all(),
        };
        let state = EncryptionState::try_from(version).unwrap();
        doc.encrypt(&state).unwrap();

        if inline_encrypt_dict {
            let encrypt_id = doc.trailer.get(b"Encrypt").unwrap().as_reference().unwrap();
            let encrypt_obj = doc.objects.remove(&encrypt_id).unwrap();
            doc.trailer.set("Encrypt", encrypt_obj);
        }
    }

    #[test]
    fn extracts_body_and_annotations_from_inline_encrypt_aes256_empty_user_pw_pdf() {
        use lopdf::{dictionary, Object, StringFormat};

        let free_note = dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Rect" => vec![72.into(), 640.into(), 300.into(), 660.into()],
            "Contents" => Object::String(b"Encrypted FreeText note".to_vec(), StringFormat::Literal),
        };
        let mut doc = build_test_pdf(vec![(
            Some("Encrypted empty user pw body"),
            vec![free_note],
            false,
        )]);
        encrypt_test_pdf_v5_aes256(&mut doc, "", "test-password", true);

        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("inline-encrypt-empty-user-pw.pdf");
        doc.save(&pdf_path).unwrap();

        // Confirm raw lopdf load sees an inline /Encrypt dictionary and 0 pages before normalization.
        let raw_doc = lopdf::Document::load(&pdf_path).unwrap();
        assert!(!raw_doc.is_encrypted());
        assert!(matches!(
            raw_doc.trailer.get(b"Encrypt"),
            Ok(Object::Dictionary(_))
        ));
        assert_eq!(raw_doc.get_pages().len(), 0);

        let extracted = extract_pdf_attachment_text(
            &pdf_path,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();

        assert!(
            extracted.contains("Encrypted empty user pw body"),
            "missing body text:\n{extracted}"
        );
        assert!(
            extracted.contains("[Annotations on Page 1]\n- Encrypted FreeText note"),
            "missing FreeText annotation:\n{extracted}"
        );
    }

    #[test]
    fn returns_invalid_attachment_for_user_password_locked_pdf() {
        let temp = tempfile::tempdir().unwrap();

        for (filename, inline_encrypt_dict) in
            [("locked-indirect.pdf", false), ("locked-inline.pdf", true)]
        {
            let mut doc = build_test_pdf(vec![(Some("Confidential content"), vec![], false)]);
            encrypt_test_pdf_v5_aes256(
                &mut doc,
                "test-password",
                "placeholder-password",
                inline_encrypt_dict,
            );
            let pdf_path = temp.path().join(filename);
            doc.save(&pdf_path).unwrap();

            let err = extract_pdf_attachment_text(
                &pdf_path,
                MAX_ATTACHMENT_CHARS_PER_FILE,
                &AtomicBool::new(false),
            )
            .unwrap_err();
            assert_eq!(
                err.code,
                crate::error::codes::INVALID_ATTACHMENT,
                "expected INVALID_ATTACHMENT for {filename}, got: {err:?}"
            );
        }
    }

    #[test]
    fn returns_empty_string_for_unencrypted_empty_text_pdf() {
        let mut doc = build_test_pdf(vec![(None, vec![], false)]);
        let temp = tempfile::tempdir().unwrap();
        let pdf_path = temp.path().join("empty-unencrypted.pdf");
        doc.save(&pdf_path).unwrap();

        let extracted = extract_pdf_attachment_text(
            &pdf_path,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(extracted, "");
    }

    #[test]
    fn known_binary_extensions_include_odp() {
        assert!(is_known_binary_extension("odp"));
        assert!(is_known_binary_extension("odt"));
        assert!(is_known_binary_extension("ods"));
    }

    #[tokio::test]
    async fn legacy_odp_attachment_falls_back_to_metadata_only_on_conversion_failure() {
        let temp = tempfile::tempdir().unwrap();
        let odp_path = temp.path().join("broken-deck.odp");
        std::fs::write(&odp_path, b"not a valid odp archive").unwrap();

        let attachment = crate::agents::models::AgentAttachment {
            path: odp_path.to_string_lossy().into_owned(),
            grant_id: "test-grant".to_owned(),
            name: "broken-deck.odp".to_owned(),
            source: crate::agents::models::AttachmentSource::Picker,
        };
        let cancellation = CancellationToken::new();
        let output = render_attachment_at_path(
            &odp_path,
            &attachment,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &cancellation,
        )
        .await
        .expect("legacy conversion failure should fall back to metadata-only");

        assert!(
            output.contains("status=\"metadata-only\""),
            "expected metadata-only fallback, got: {output}"
        );
        assert!(
            output.contains("broken-deck.odp"),
            "expected file name in fallback, got: {output}"
        );
    }

    #[tokio::test]
    async fn legacy_attachment_preparation_times_out_and_drops_stalled_future() {
        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let dropped = Arc::new(AtomicBool::new(false));
        let flag = DropFlag(Arc::clone(&dropped));
        let cancellation = CancellationToken::new();
        let started = tokio::time::Instant::now();

        let err = await_legacy_attachment_preparation_with_timeout(
            async move {
                let _guard = flag;
                tokio::time::sleep(Duration::from_secs(60)).await;
                Ok::<Vec<u8>, AppError>(Vec::new())
            },
            Duration::from_millis(50),
            &cancellation,
        )
        .await
        .unwrap_err();

        assert_eq!(err.code, crate::error::codes::ATTACHMENT_TIMEOUT);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "legacy attachment preparation timeout waited too long: {:?}",
            started.elapsed()
        );
        assert!(
            dropped.load(Ordering::SeqCst),
            "stalled legacy preparation future was not dropped on timeout"
        );
    }

    #[tokio::test]
    async fn legacy_attachment_preparation_honors_cancellation_and_normal_completion() {
        let cancellation = CancellationToken::new();
        let trigger = cancellation.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            trigger.cancel();
        });

        let err = await_legacy_attachment_preparation_with_timeout(
            async {
                tokio::time::sleep(Duration::from_secs(60)).await;
                Ok::<Vec<u8>, AppError>(Vec::new())
            },
            Duration::from_secs(20),
            &cancellation,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, crate::error::codes::CANCELLED);

        let active_token = CancellationToken::new();
        let bytes = await_legacy_attachment_preparation_with_timeout(
            async { Ok::<Vec<u8>, AppError>(b"converted-ooxml".to_vec()) },
            Duration::from_secs(20),
            &active_token,
        )
        .await
        .unwrap();
        assert_eq!(bytes, b"converted-ooxml");
    }

    #[tokio::test]
    async fn zero_budget_enforces_limits_grants_and_emits_omitted_note() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let (_, attachment) = test_attachment(&files, owner, temp.path(), "note.txt", "hello");
        let message = ChatMessage {
            role: ChatRole::User,
            content: String::new(),
            attachments: Some(vec![attachment.clone()]),
        };

        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        // Valid attachment with zero budget emits a compact <omitted_attachments> note.
        let note = runtime
            .attachment_context(owner, "conv-zero", &message, &files, 0, &cancellation)
            .await
            .unwrap();
        assert!(
            note.contains("<omitted_attachments") && note.contains("note.txt"),
            "expected compact <omitted_attachments> note, got:\n{note}"
        );

        // Exceeding MAX_ATTACHMENTS_PER_MESSAGE is rejected even when budget is 0.
        let too_many = ChatMessage {
            role: ChatRole::User,
            content: String::new(),
            attachments: Some(vec![attachment.clone(); MAX_ATTACHMENTS_PER_MESSAGE + 1]),
        };
        let err = runtime
            .attachment_context(owner, "conv-zero", &too_many, &files, 0, &cancellation)
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::codes::TOO_MANY_ATTACHMENTS);

        // Revoked grant is rejected even when budget is 0.
        files.access.revoke(owner, &attachment.grant_id);
        let err = runtime
            .attachment_context(owner, "conv-zero", &message, &files, 0, &cancellation)
            .await
            .unwrap_err();
        assert_eq!(err.code, crate::error::codes::ACCESS_DENIED);
    }

    #[tokio::test]
    async fn rejects_mismatched_attachment_extension_and_mime() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        let write_and_grant = |file_name: &str, bytes: &[u8], declared_name: &str| {
            let path = temp.path().join(file_name);
            std::fs::write(&path, bytes).unwrap();
            let granted = files
                .access
                .grant_existing(
                    owner,
                    &path,
                    false,
                    crate::files::access::GrantSource::Attachment,
                )
                .unwrap();
            crate::agents::models::AgentAttachment {
                path: granted.path,
                grant_id: granted.grant_id,
                name: declared_name.to_owned(),
                source: crate::agents::models::AttachmentSource::Picker,
            }
        };

        // 1. Plain text disguised as .pdf.
        let fake_pdf = write_and_grant("fake.pdf", b"not really a pdf document", "fake.pdf");
        // 2. Plain text disguised as .docx.
        let fake_docx = write_and_grant("fake.docx", b"plain text inside docx", "fake.docx");
        // 3. PNG magic bytes disguised as .txt.
        let spoofed_txt = write_and_grant(
            "spoofed.txt",
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
            "spoofed.txt",
        );
        // 4. ELF binary header disguised as .txt.
        let elf_txt = write_and_grant(
            "binary.txt",
            b"\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00",
            "binary.txt",
        );
        // 5. Declared attachment name extension mismatches resolved path extension.
        let name_mismatch = write_and_grant("real.pdf", b"%PDF-1.4\n%%EOF\n", "disguised.txt");

        for (label, bad_attachment) in [
            ("fake.pdf", fake_pdf),
            ("fake.docx", fake_docx),
            ("spoofed.txt", spoofed_txt),
            ("binary.txt", elf_txt),
            ("name_mismatch", name_mismatch),
        ] {
            let msg = ChatMessage {
                role: ChatRole::User,
                content: "inspect".to_owned(),
                attachments: Some(vec![bad_attachment]),
            };
            // Must reject both at normal budget and at zero budget.
            for budget in [4096, 0] {
                let err = runtime
                    .attachment_context(owner, "conv-mime", &msg, &files, budget, &cancellation)
                    .await
                    .unwrap_err();
                assert_eq!(
                    err.code,
                    crate::error::codes::INVALID_ATTACHMENT,
                    "{label} with budget {budget} should fail with invalid-attachment, got {err:?}"
                );
            }
        }

        // Plain text starting with ASCII "MZ" must NOT false-positive as a PE executable.
        let valid_mz_txt =
            write_and_grant("mz-note.txt", b"MZ is a plain text prefix", "mz-note.txt");
        let valid_msg = ChatMessage {
            role: ChatRole::User,
            content: "inspect".to_owned(),
            attachments: Some(vec![valid_mz_txt]),
        };
        let rendered = runtime
            .attachment_context(owner, "conv-mime", &valid_msg, &files, 4096, &cancellation)
            .await
            .unwrap();
        assert!(rendered.contains("MZ is a plain text prefix"));
    }

    #[test]
    fn parse_xlsx_worksheet_stops_mid_row_on_repeated_large_shared_string() {
        let large_shared = "中".repeat(4_096);
        let shared_strings = vec![large_shared];
        let mut sheet_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1">"#,
        );
        for col_idx in 0..2_000 {
            let col = col_index_to_letters(col_idx);
            sheet_xml.push_str(&format!(r#"<c r="{col}1" t="s"><v>0</v></c>"#));
        }
        sheet_xml.push_str("</row></sheetData></worksheet>");

        let max_chars = 128;
        let rows = parse_xlsx_worksheet(
            sheet_xml.as_bytes(),
            &shared_strings,
            max_chars,
            &AtomicBool::new(false),
        )
        .unwrap();

        let row = rows.get(&1).expect("expected row 1");
        assert!(
            row.len() <= 2,
            "expected mid-row early exit, parsed {} cells",
            row.len()
        );
        let total_chars: usize = row.values().map(|cell| cell.chars().count()).sum();
        assert!(
            total_chars <= max_chars + 1,
            "expected bounded cell characters <= {}, got {}",
            max_chars + 1,
            total_chars
        );
    }

    #[test]
    fn extract_pdf_freetext_annotations_deduplicates_refs_and_stops_at_max_chars() {
        use lopdf::{dictionary, Object, StringFormat};

        let mut doc = build_test_pdf(vec![(None, vec![], false)]);
        let page_id = *doc.get_pages().values().next().unwrap();

        let repeated_annot_id = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String(b"Repeated ref note".to_vec(), StringFormat::Literal),
        });
        let inline_annot = Object::Dictionary(dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String(b"Inline dict note".to_vec(), StringFormat::Literal),
        });
        let oversized_annot_id = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String("测".repeat(50_000).into_bytes(), StringFormat::Literal),
        });
        let trailing_annot_id = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "FreeText",
            "Contents" => Object::String(b"Should not be reached".to_vec(), StringFormat::Literal),
        });

        let mut annots = Vec::with_capacity(5_003);
        for _ in 0..5_000 {
            annots.push(Object::Reference(repeated_annot_id));
        }
        annots.push(inline_annot);
        annots.push(Object::Reference(oversized_annot_id));
        annots.push(Object::Reference(trailing_annot_id));

        doc.get_dictionary_mut(page_id)
            .unwrap()
            .set("Annots", Object::Array(annots));

        let max_chars = 160;
        let extracted =
            extract_pdf_freetext_annotations(&doc, max_chars, &AtomicBool::new(false)).unwrap();

        assert_eq!(
            extracted.matches("Repeated ref note").count(),
            1,
            "duplicate Object::Reference should be deduplicated:\n{extracted}"
        );
        assert!(
            extracted.contains("Inline dict note"),
            "inline Object::Dictionary annotation should be preserved:\n{extracted}"
        );
        assert!(
            !extracted.contains("Should not be reached"),
            "loop should stop once max_chars is reached:\n{extracted}"
        );
        assert!(
            extracted.chars().count() <= max_chars,
            "output exceeded max_chars ({max_chars}): {}",
            extracted.chars().count()
        );
    }

    #[test]
    fn parse_xlsx_worksheet_caps_oversized_inline_cell_and_handles_overwrite_without_underflow() {
        let huge_inline = "😀".repeat(10_000);
        let sheet_xml = format!(
            concat!(
                r#"<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData><row r="1">"#,
                r#"<c r="A1" t="inlineStr"><is><t>longer initial value</t></is></c>"#,
                r#"<c r="A1" t="inlineStr"><is><t>ok</t></is></c>"#,
                r#"<c r="B1" t="inlineStr"><is><t>{}</t></is></c>"#,
                r#"<c r="C1" t="inlineStr"><is><t>unreachable</t></is></c>"#,
                r#"</row></sheetData></worksheet>"#,
            ),
            huge_inline
        );

        let max_chars = 64;
        let rows = parse_xlsx_worksheet(
            sheet_xml.as_bytes(),
            &[],
            max_chars,
            &AtomicBool::new(false),
        )
        .unwrap();

        let row = rows.get(&1).expect("expected row 1");
        assert_eq!(row.get(&0).map(String::as_str), Some("ok"));
        assert!(row.get(&1).is_some());
        assert!(
            !row.contains_key(&2),
            "C1 should not be parsed after B1 exceeds max_chars"
        );
        assert!(
            row.get(&1).unwrap().chars().count() <= max_chars + 1,
            "B1 should be truncated to remaining budget"
        );
    }

    #[test]
    fn decode_pdf_text_string_limited_preserves_utf16_and_utf8_boundaries() {
        use lopdf::{Object, StringFormat};

        let utf16_obj = utf16be_pdf_string("中文😀测试");
        // "中文" = 4 bytes, "😀" = 4 bytes (surrogate pair). Cap at 6 bytes -> splits surrogate pair!
        let decoded_utf16 = decode_pdf_text_string_limited(&utf16_obj, 6).unwrap();
        assert_eq!(decoded_utf16, "中文");

        let mut utf8_bom = b"\xEF\xBB\xBF".to_vec();
        utf8_bom.extend_from_slice("中文测试".as_bytes());
        let utf8_obj = Object::String(utf8_bom, StringFormat::Literal);
        // Each CJK char is 3 bytes in UTF-8; capping at 5 bytes should cleanly yield "中" (3 bytes).
        let decoded_utf8 = decode_pdf_text_string_limited(&utf8_obj, 5).unwrap();
        assert_eq!(decoded_utf8, "中");
    }

    #[test]
    fn extract_pdf_freetext_annotations_enforces_per_page_count_limit() {
        use lopdf::{dictionary, Object, StringFormat};

        let mut doc = build_test_pdf(vec![(None, vec![], false)]);
        let page_id = *doc.get_pages().values().next().unwrap();

        let mut annots = Vec::with_capacity(MAX_PDF_FREETEXT_ANNOTATIONS_PER_PAGE + 50);
        for idx in 0..(MAX_PDF_FREETEXT_ANNOTATIONS_PER_PAGE + 50) {
            annots.push(Object::Dictionary(dictionary! {
                "Type" => "Annot",
                "Subtype" => "FreeText",
                "Contents" => Object::String(format!("n{idx}").into_bytes(), StringFormat::Literal),
            }));
        }
        doc.get_dictionary_mut(page_id)
            .unwrap()
            .set("Annots", Object::Array(annots));

        let extracted =
            extract_pdf_freetext_annotations(&doc, 1_000_000, &AtomicBool::new(false)).unwrap();
        let line_count = extracted
            .lines()
            .filter(|line| line.starts_with("- n"))
            .count();
        assert_eq!(line_count, MAX_PDF_FREETEXT_ANNOTATIONS_PER_PAGE);
    }
}
