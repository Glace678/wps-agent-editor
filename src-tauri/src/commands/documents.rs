use crate::{
    documents::{
        converter, envelope,
        fonts::SystemFont,
        presentation::{self, PresentationEditOperation, PresentationEditResult},
    },
    error::{AppError, AppResult},
    files::ensure_file_can_be_opened,
    state::AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::HashMap,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    State, WebviewWindow,
};
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;

use super::files::{validate_binary_ipc_size, MAX_BINARY_IPC_BYTES};

const MAX_PRESENTATION_IPC_BYTES: usize = MAX_BINARY_IPC_BYTES as usize;

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PresentationEditMetadata {
    pub operation: PresentationEditOperation,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub reuse_grant_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PresentationEditResponseMetadata {
    pub has_data: bool,
    pub slide_count: usize,
    pub current_slide_index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub slide: Option<presentation::PresentationSlideText>,
    pub converter: String,
    pub normalized_wmf_count: usize,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PreparedOfficeMetadata {
    pub converted_from_legacy: bool,
    // Serialize null explicitly so the generated DTO and renderer contract
    // agree that this field is always present but nullable.
    pub converter: Option<converter::PreparedOfficeConverter>,
    pub native_conversion_failed: bool,
    pub normalized_legacy_image_count: usize,
    pub normalized_table_count: usize,
    pub removed_underline_run_count: usize,
    pub normalized_wmf_count: usize,
}

fn encode_prepared_response(
    metadata: &PreparedOfficeMetadata,
    payload: converter::PreparedPayload,
) -> AppResult<Vec<u8>> {
    match payload {
        converter::PreparedPayload::Owned(data) => envelope::encode_owned(metadata, data),
        converter::PreparedPayload::Shared(data) => envelope::encode(metadata, &data),
    }
}

#[tauri::command]
pub async fn documents_prepare_word(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    let prepared = converter::prepare_word_with_metadata(&path).await?;
    let metadata = PreparedOfficeMetadata {
        converted_from_legacy: prepared.converted_from_legacy,
        converter: prepared.converter,
        native_conversion_failed: prepared.native_conversion_failed,
        normalized_legacy_image_count: prepared.normalized_legacy_image_count,
        normalized_table_count: prepared.normalized_table_count,
        removed_underline_run_count: prepared.removed_underline_run_count,
        normalized_wmf_count: 0,
    };
    Ok(Response::new(encode_prepared_response(
        &metadata,
        prepared.data,
    )?))
}

#[tauri::command]
pub async fn documents_read_file(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    const MAX_READ_FILE_BYTES: u64 = 100 * 1024 * 1024;
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    // Open once and read from the same handle with a hard bound. We deliberately
    // do not trust a separate metadata size: reading at most limit+1 bytes from
    // the open handle closes the metadata/read TOCTOU window, and the actual
    // number of bytes read is what is enforced.
    let mut file = tokio::fs::File::open(&path).await?;
    let initial_capacity = file
        .metadata()
        .await
        .ok()
        .map(|metadata| metadata.len().min(MAX_READ_FILE_BYTES) as usize)
        .unwrap_or(0);
    let mut reader = (&mut file).take(MAX_READ_FILE_BYTES.saturating_add(1));
    let mut buffered = Vec::with_capacity(initial_capacity);
    reader.read_to_end(&mut buffered).await?;
    if buffered.len() as u64 > MAX_READ_FILE_BYTES {
        return Err(AppError::new(
            crate::error::codes::FILE_TOO_LARGE,
            "File exceeds the 100 MiB IPC read limit",
        ));
    }
    Ok(Response::new(buffered))
}

#[tauri::command]
pub async fn documents_prepare_presentation(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    let prepared = converter::prepare_presentation_with_metadata(&path).await?;
    let metadata = PreparedOfficeMetadata {
        converted_from_legacy: prepared.converted_from_legacy,
        converter: prepared.converter,
        native_conversion_failed: false,
        normalized_legacy_image_count: 0,
        normalized_table_count: 0,
        removed_underline_run_count: 0,
        normalized_wmf_count: prepared.normalized_wmf_count,
    };
    Ok(Response::new(encode_prepared_response(
        &metadata,
        prepared.data,
    )?))
}

#[tauri::command]
pub async fn documents_prepare_spreadsheet(
    path: String,
    grant_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, false, Some(false))?;
    ensure_file_can_be_opened(&path)?;
    Ok(Response::new(converter::prepare_spreadsheet(&path).await?))
}

#[tauri::command]
pub async fn documents_edit_presentation(
    request: Request<'_>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Response> {
    let raw = match request.body() {
        InvokeBody::Raw(data) => data,
        InvokeBody::Json(_) => {
            return Err(AppError::invalid(
                "documents_edit_presentation requires a raw WAE1 request body",
            ))
        }
    };
    let (metadata, payload) =
        envelope::decode::<PresentationEditMetadata>(raw, MAX_PRESENTATION_IPC_BYTES)?;
    // Explicit index validation at the IPC boundary (wps_03 D6).
    metadata.operation.validate_indexes()?;
    let reuse_data =
        if let PresentationEditOperation::ReuseSlides { source_path, .. } = &metadata.operation {
            let source = state.files.access.resolve(
                window.label(),
                source_path,
                metadata
                    .reuse_grant_id
                    .as_deref()
                    .ok_or_else(|| AppError::denied("A source file grant is required"))?,
                false,
                Some(false),
            )?;
            ensure_file_can_be_opened(&source)?;
            Some(converter::prepare_presentation_for_reuse(&source).await?)
        } else {
            None
        };

    // Borrow `payload` directly from the IPC request inside `run_blocking` to
    // avoid cloning a full 100 MiB presentation buffer before editing.
    let operation = metadata.operation;
    let mut result: PresentationEditResult =
        run_blocking(|| presentation::edit_bytes(payload, operation, reuse_data.as_deref()))?;
    drop(reuse_data);

    let has_data = result.data.is_some();
    let payload = if let Some(data) = result.data.take() {
        let (data, normalized_wmf_count) = converter::normalize_presentation_media(data).await?;
        result.normalized_wmf_count = result
            .normalized_wmf_count
            .saturating_add(normalized_wmf_count);
        data
    } else {
        Vec::new()
    };
    let metadata = PresentationEditResponseMetadata {
        has_data,
        slide_count: result.slide_count,
        current_slide_index: result.current_slide_index,
        slide: result.slide,
        converter: result.converter.to_owned(),
        normalized_wmf_count: result.normalized_wmf_count,
    };
    Ok(Response::new(envelope::encode_owned(&metadata, payload)?))
}

#[tauri::command]
pub async fn documents_list_fonts(language: Option<String>) -> AppResult<Vec<SystemFont>> {
    tokio::task::spawn_blocking(move || crate::documents::fonts::list_system_fonts(language))
        .await
        .map_err(|error| AppError::internal(error.to_string()))
}

#[tauri::command]
pub async fn documents_read_font(font_id: String) -> AppResult<Response> {
    let data = tokio::task::spawn_blocking(move || crate::documents::fonts::read_font(&font_id))
        .await
        .map_err(|error| AppError::internal(error.to_string()))??;
    Ok(Response::new(data))
}

/// Serializes overlapping binary saves to the same path across disk write and
/// Word cache seeding so an earlier save cannot overwrite the cache with stale
/// bytes after a later save commits to disk.
static BINARY_SAVE_LOCKS: OnceLock<
    parking_lot::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
> = OnceLock::new();

fn binary_save_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = crate::files::path_key(path);
    let mut locks = BINARY_SAVE_LOCKS
        .get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
        .lock();
    locks.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = locks.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

fn save_document_response(history_warning: Option<String>) -> Value {
    match history_warning {
        Some(warning) => serde_json::json!({
            "success": true,
            "historyWarning": warning,
        }),
        None => serde_json::json!({ "success": true }),
    }
}

async fn save_binary_and_seed_cache(
    history: &crate::files::history::HistoryStore,
    path: &Path,
    data: &[u8],
) -> AppResult<Option<String>> {
    let path_lock = binary_save_lock(path);
    let _save_guard = path_lock.lock().await;
    let history_warning = history.write_with_snapshot(path, data).await?;
    converter::seed_word_cache(path, data).await;
    Ok(history_warning)
}

#[tauri::command]
pub async fn documents_save_binary(
    request: Request<'_>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let data = raw_binary_body(request.body())?;
    let path = raw_request_path(&request, &state, window.label(), true)?;
    let history_warning = save_binary_and_seed_cache(&state.files.history, &path, data).await?;
    Ok(save_document_response(history_warning))
}

fn raw_binary_body(body: &InvokeBody) -> AppResult<&[u8]> {
    match body {
        InvokeBody::Raw(data) => {
            validate_binary_ipc_size(data.len() as u64)?;
            Ok(data.as_slice())
        }
        InvokeBody::Json(_) => Err(AppError::invalid(
            "documents_save_binary requires a raw Uint8Array request body",
        )),
    }
}

#[tauri::command]
pub async fn documents_save_text(
    path: String,
    grant_id: String,
    text: String,
    encoding: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let path = state
        .files
        .access
        .resolve(window.label(), &path, &grant_id, true, Some(false))?;
    let data = encode_text_bounded(text, &encoding, MAX_BINARY_IPC_BYTES)?;
    let history_warning = state
        .files
        .history
        .write_with_snapshot(&path, &data)
        .await?;
    Ok(save_document_response(history_warning))
}

#[tauri::command]
pub async fn documents_set_current_file(
    path: Option<String>,
    grant_id: Option<String>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> AppResult<Value> {
    let mut current = state.current_files.lock();
    if let Some(path) = path {
        let grant_id = grant_id.ok_or_else(|| AppError::denied("A file grant is required"))?;
        let resolved =
            state
                .files
                .access
                .resolve(window.label(), &path, &grant_id, false, Some(false))?;
        ensure_file_can_be_opened(&resolved)?;
        current.insert(
            window.label().to_owned(),
            crate::files::models::GrantedPath {
                path: crate::files::path_string(&resolved)?,
                grant_id,
            },
        );
    } else {
        current.remove(window.label());
    }
    Ok(serde_json::json!({ "success": true }))
}

/// Bounds how many PNG clipboard decodes may run at once. Even with a 96 MiB
/// final RGBA cap, decoding multiple near-limit images concurrently would stack
/// large pixel buffers; limiting to 1 active permit bounds peak memory.
static PNG_DECODE_SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();

const MAX_CLIPBOARD_PNG_BYTES: usize = 25 * 1024 * 1024;
const MAX_CLIPBOARD_PNG_PIXELS: u64 = 100_000_000;
/// Hard cap on the final 4-byte-per-pixel RGBA pixel buffer (`width * height * 4`),
/// checked before allocating any pixel buffer so 1 Bpp grayscale PNGs cannot
/// expand 4x past the memory budget.
const MAX_DECODED_PIXEL_BYTES: usize = 96 * 1024 * 1024;

fn png_decode_semaphore() -> &'static Semaphore {
    PNG_DECODE_SEMAPHORE.get_or_init(|| Semaphore::new(1))
}

#[tauri::command]
pub async fn documents_write_png_clipboard(request: Request<'_>) -> AppResult<Value> {
    let png = match request.body() {
        InvokeBody::Raw(data) => data.as_slice(),
        InvokeBody::Json(_) => {
            return Err(AppError::invalid(
                "documents_write_png_clipboard requires a raw Uint8Array request body",
            ))
        }
    };
    if png.is_empty() || png.len() > MAX_CLIPBOARD_PNG_BYTES {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG clipboard payload must be between 1 byte and 25 MiB",
        ));
    }

    // Hold the single permit across the blocking decode and clipboard handoff
    // so concurrent high-memory decodes stay strictly bounded.
    let _permit = png_decode_semaphore()
        .acquire()
        .await
        .map_err(|error| AppError::internal(format!("PNG decode semaphore closed: {error}")))?;

    run_blocking(|| {
        let (width, height, rgba) = decode_png_to_rgba(png)?;

        let mut clipboard = arboard::Clipboard::new().map_err(|error| {
            AppError::new(
                crate::error::codes::CLIPBOARD_UNAVAILABLE,
                error.to_string(),
            )
        })?;
        clipboard
            .set_image(arboard::ImageData {
                width: width as usize,
                height: height as usize,
                bytes: Cow::Owned(rgba),
            })
            .map_err(|error| {
                AppError::new(
                    crate::error::codes::CLIPBOARD_WRITE_FAILED,
                    error.to_string(),
                )
            })?;

        Ok(serde_json::json!({
            "success": true,
            "width": width,
            "height": height,
        }))
    })
}

fn decode_png_to_rgba(png: &[u8]) -> AppResult<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(Cursor::new(png));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            format!("Cannot decode PNG header: {error}"),
        )
    })?;
    let info = reader.info();
    // Checked arithmetic on the pixel count and final 4-byte-per-pixel RGBA
    // footprint BEFORE any pixel buffer allocation.
    let pixels = u64::from(info.width)
        .checked_mul(u64::from(info.height))
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::IMAGE_TOO_LARGE,
                "PNG dimensions overflow",
            )
        })?;
    if info.width == 0 || info.height == 0 || pixels > MAX_CLIPBOARD_PNG_PIXELS {
        return Err(AppError::new(
            crate::error::codes::IMAGE_TOO_LARGE,
            "PNG dimensions exceed the 100 megapixel clipboard limit",
        ));
    }
    let final_rgba_bytes = pixels
        .checked_mul(4)
        .and_then(|bytes| usize::try_from(bytes).ok())
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::IMAGE_TOO_LARGE,
                "PNG decoded RGBA buffer exceeds the per-image memory cap",
            )
        })?;
    if final_rgba_bytes > MAX_DECODED_PIXEL_BYTES {
        return Err(AppError::new(
            crate::error::codes::IMAGE_TOO_LARGE,
            "PNG decoded RGBA buffer exceeds the per-image memory cap",
        ));
    }

    let output_size = reader.output_buffer_size().ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG decoded size cannot be determined",
        )
    })?;
    if output_size > MAX_DECODED_PIXEL_BYTES {
        return Err(AppError::new(
            crate::error::codes::IMAGE_TOO_LARGE,
            "PNG decoded buffer exceeds the per-image memory cap",
        ));
    }
    let mut decoded = vec![0; output_size];
    let frame = reader.next_frame(&mut decoded).map_err(|error| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            format!("Cannot decode PNG: {error}"),
        )
    })?;
    // Drop the PNG decoder state before expanding and handing off to the clipboard.
    drop(reader);

    let rgba = png_frame_to_rgba(decoded, frame.buffer_size(), frame.color_type)?;
    Ok((frame.width, frame.height, rgba))
}

/// Converts a decoded PNG frame buffer into RGBA in-place so peak memory stays
/// at or below the final RGBA footprint (<= 96 MiB) and the input buffer is
/// consumed before clipboard handoff.
fn png_frame_to_rgba(
    mut decoded: Vec<u8>,
    frame_len: usize,
    color_type: png::ColorType,
) -> AppResult<Vec<u8>> {
    if frame_len > decoded.len() {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG pixel buffer has an invalid length",
        ));
    }
    let channels = match color_type {
        png::ColorType::Rgba => {
            if frame_len % 4 != 0 || frame_len > MAX_DECODED_PIXEL_BYTES {
                return Err(AppError::new(
                    crate::error::codes::INVALID_BINARY,
                    "PNG pixel buffer has an invalid length",
                ));
            }
            decoded.truncate(frame_len);
            return Ok(decoded);
        }
        png::ColorType::Rgb => 3,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Grayscale => 1,
        png::ColorType::Indexed => {
            return Err(AppError::new(
                crate::error::codes::INVALID_BINARY,
                "Indexed PNG was not expanded by the decoder",
            ))
        }
    };
    if frame_len % channels != 0 {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "PNG pixel buffer has an invalid length",
        ));
    }
    let pixel_count = frame_len / channels;
    let rgba_len = pixel_count
        .checked_mul(4)
        .filter(|&len| len <= MAX_DECODED_PIXEL_BYTES)
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::IMAGE_TOO_LARGE,
                "PNG decoded RGBA buffer exceeds the per-image memory cap",
            )
        })?;

    // Expand backwards in-place: for channels < 4, destination index `i * 4`
    // is always >= source index `i * channels` and never overlaps unread pixels.
    decoded.resize(rgba_len, 0);
    for i in (0..pixel_count).rev() {
        let src = i * channels;
        let dst = i * 4;
        let pixel = match color_type {
            png::ColorType::Rgb => [decoded[src], decoded[src + 1], decoded[src + 2], 255],
            png::ColorType::GrayscaleAlpha => {
                let gray = decoded[src];
                [gray, gray, gray, decoded[src + 1]]
            }
            png::ColorType::Grayscale => {
                let gray = decoded[src];
                [gray, gray, gray, 255]
            }
            _ => unreachable!(),
        };
        decoded[dst..dst + 4].copy_from_slice(&pixel);
    }
    Ok(decoded)
}

fn run_blocking<F, R>(f: F) -> R
where
    F: FnOnce() -> R,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(f)
        }
        _ => f(),
    }
}

fn raw_request_path(
    request: &Request<'_>,
    state: &AppState,
    owner: &str,
    write: bool,
) -> AppResult<PathBuf> {
    let grant_id = request
        .headers()
        .get("x-wae-grant-id")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::denied("An opaque file grant is required for binary access"))?;
    state
        .files
        .access
        .resolve_grant(owner, grant_id, write, Some(false))
}

fn validate_text_save_size(size: u64, limit: u64) -> AppResult<()> {
    if size > limit {
        return Err(AppError::new(
            crate::error::codes::FILE_TOO_LARGE,
            "Text save payload exceeds the 100 MiB limit",
        )
        .with_details(serde_json::json!({
            "actualBytes": size,
            "limitBytes": limit,
        })));
    }
    Ok(())
}

fn encode_text_bounded(text: String, encoding: &str, max_bytes: u64) -> AppResult<Vec<u8>> {
    validate_text_save_size(text.len() as u64, max_bytes)?;
    match encoding.to_ascii_lowercase().as_str() {
        "utf-8" | "utf8" => Ok(text.into_bytes()),
        "utf-8-bom" => {
            const UTF8_BOM: [u8; 3] = [0xef, 0xbb, 0xbf];
            let total_bytes_u64 = (text.len() as u64).saturating_add(UTF8_BOM.len() as u64);
            validate_text_save_size(total_bytes_u64, max_bytes)?;
            let total_bytes = text
                .len()
                .checked_add(UTF8_BOM.len())
                .ok_or_else(|| AppError::invalid("Text save payload size overflow"))?;
            let mut out = Vec::with_capacity(total_bytes);
            out.extend_from_slice(&UTF8_BOM);
            out.extend_from_slice(text.as_bytes());
            Ok(out)
        }
        "utf-16le" => encode_utf16_bounded(&text, true, max_bytes),
        "utf-16be" => encode_utf16_bounded(&text, false, max_bytes),
        "gbk" => {
            let owned = {
                let (encoded, _, had_errors) = encoding_rs::GBK.encode(&text);
                if had_errors {
                    return Err(AppError::invalid(
                        "Document contains characters that cannot be represented in GBK; save as UTF-8 instead",
                    ));
                }
                match encoded {
                    std::borrow::Cow::Borrowed(_) => None,
                    std::borrow::Cow::Owned(bytes) => Some(bytes),
                }
            };
            match owned {
                None => Ok(text.into_bytes()),
                Some(bytes) => {
                    validate_text_save_size(bytes.len() as u64, max_bytes)?;
                    Ok(bytes)
                }
            }
        }
        other => Err(AppError::invalid(format!(
            "Unsupported text encoding: {other}"
        ))),
    }
}

#[cfg(test)]
fn encode_text(text: String, encoding: &str) -> AppResult<Vec<u8>> {
    encode_text_bounded(text, encoding, u64::MAX)
}

fn encode_utf16_bounded(text: &str, little_endian: bool, max_bytes: u64) -> AppResult<Vec<u8>> {
    let bom: [u8; 2] = if little_endian {
        [0xff, 0xfe]
    } else {
        [0xfe, 0xff]
    };
    let utf16_units: u64 = text.chars().map(|ch| ch.len_utf16() as u64).sum();
    let total_bytes_u64 = utf16_units
        .checked_mul(2)
        .and_then(|bytes| bytes.checked_add(bom.len() as u64))
        .unwrap_or(u64::MAX);
    validate_text_save_size(total_bytes_u64, max_bytes)?;

    let total_bytes = usize::try_from(total_bytes_u64)
        .map_err(|_| AppError::invalid("Text save payload size overflow"))?;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&bom);
    for unit in text.encode_utf16() {
        let bytes = if little_endian {
            unit.to_le_bytes()
        } else {
            unit.to_be_bytes()
        };
        out.extend_from_slice(&bytes);
    }
    debug_assert_eq!(out.len(), total_bytes);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_metadata_serializes_converter_as_explicit_null() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 0,
            normalized_table_count: 0,
            removed_underline_run_count: 0,
            normalized_wmf_count: 0,
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["converter"], Value::Null);
        assert_eq!(encoded["convertedFromLegacy"], false);
        assert_eq!(encoded["nativeConversionFailed"], false);
    }

    #[test]
    fn prepared_metadata_serializes_typed_converter_id() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: true,
            converter: Some(converter::PreparedOfficeConverter::Wps),
            native_conversion_failed: false,
            normalized_legacy_image_count: 0,
            normalized_table_count: 0,
            removed_underline_run_count: 0,
            normalized_wmf_count: 0,
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["converter"], "wps");
        assert_eq!(encoded["convertedFromLegacy"], true);
    }

    #[test]
    fn prepared_metadata_serializes_real_word_normalization_counts() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 2,
            normalized_table_count: 3,
            removed_underline_run_count: 4,
            normalized_wmf_count: 0,
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["normalizedLegacyImageCount"], 2);
        assert_eq!(encoded["normalizedTableCount"], 3);
        assert_eq!(encoded["removedUnderlineRunCount"], 4);
    }

    #[test]
    fn prepared_response_framing_matches_for_owned_and_shared_payloads() {
        let metadata = PreparedOfficeMetadata {
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 1,
            normalized_table_count: 2,
            removed_underline_run_count: 3,
            normalized_wmf_count: 0,
        };
        let bytes = vec![0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4];
        let owned =
            encode_prepared_response(&metadata, converter::PreparedPayload::Owned(bytes.clone()))
                .unwrap();
        let shared = encode_prepared_response(
            &metadata,
            converter::PreparedPayload::Shared(std::sync::Arc::from(bytes.as_slice())),
        )
        .unwrap();
        assert_eq!(owned, shared);
    }

    #[test]
    fn save_binary_body_is_borrowed_and_json_is_rejected() {
        let body = InvokeBody::Raw(vec![0, 1, 2, 255]);
        let original = match &body {
            InvokeBody::Raw(data) => data.as_ptr(),
            InvokeBody::Json(_) => unreachable!(),
        };
        let borrowed = raw_binary_body(&body).unwrap();
        assert_eq!(borrowed, [0, 1, 2, 255]);
        assert_eq!(borrowed.as_ptr(), original);

        let error = raw_binary_body(&InvokeBody::Json(Value::Null)).unwrap_err();
        assert_eq!(error.code, "invalid-argument");
    }

    fn build_png_with_header(width: u32, height: u32, color_type: png::ColorType) -> Vec<u8> {
        // Build a minimal valid PNG header (IHDR + empty IDAT + IEND) without
        // needing to compress gigabytes of pixels for oversized header tests.
        let color_byte: u8 = match color_type {
            png::ColorType::Grayscale => 0,
            png::ColorType::Rgb => 2,
            png::ColorType::Indexed => 3,
            png::ColorType::GrayscaleAlpha => 4,
            png::ColorType::Rgba => 6,
        };
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.push(8); // bit depth
        ihdr.push(color_byte);
        ihdr.push(0); // compression
        ihdr.push(0); // filter
        ihdr.push(0); // interlace

        fn crc32(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
            let mut crc: u32 = 0xffff_ffff;
            for &byte in chunk_type.iter().chain(data.iter()) {
                crc ^= u32::from(byte);
                for _ in 0..8 {
                    let mask = (crc & 1).wrapping_neg();
                    crc = (crc >> 1) ^ (0xedb8_8320 & mask);
                }
            }
            !crc
        }

        fn push_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(chunk_type);
            out.extend_from_slice(data);
            out.extend_from_slice(&crc32(chunk_type, data).to_be_bytes());
        }

        let mut out = vec![137, 80, 78, 71, 13, 10, 26, 10];
        push_chunk(&mut out, b"IHDR", &ihdr);
        push_chunk(&mut out, b"IDAT", &[]);
        push_chunk(&mut out, b"IEND", &[]);
        out
    }

    #[test]
    fn rejects_grayscale_png_whose_rgba_expansion_exceeds_96_mib() {
        // 5000 x 5040 = 25,200,000 pixels: 1 Bpp grayscale is only ~24 MiB,
        // well below 96 MiB raw, but 4 Bpp RGBA expands to 100.8 MiB (> 96 MiB).
        let png = build_png_with_header(5000, 5040, png::ColorType::Grayscale);
        let error = decode_png_to_rgba(&png).unwrap_err();
        assert_eq!(error.code, crate::error::codes::IMAGE_TOO_LARGE);
    }

    #[test]
    fn in_place_png_frame_to_rgba_converts_all_color_types_accurately() {
        let gray = png_frame_to_rgba(vec![10, 200], 2, png::ColorType::Grayscale).unwrap();
        assert_eq!(gray, vec![10, 10, 10, 255, 200, 200, 200, 255]);

        let ga =
            png_frame_to_rgba(vec![50, 128, 90, 255], 4, png::ColorType::GrayscaleAlpha).unwrap();
        assert_eq!(ga, vec![50, 50, 50, 128, 90, 90, 90, 255]);

        let rgb = png_frame_to_rgba(vec![1, 2, 3, 4, 5, 6], 6, png::ColorType::Rgb).unwrap();
        assert_eq!(rgb, vec![1, 2, 3, 255, 4, 5, 6, 255]);

        let rgba = png_frame_to_rgba(vec![7, 8, 9, 10, 99, 99], 4, png::ColorType::Rgba).unwrap();
        assert_eq!(rgba, vec![7, 8, 9, 10]);
    }

    #[test]
    fn png_decode_semaphore_limits_concurrency_to_one_permit() {
        assert_eq!(png_decode_semaphore().available_permits(), 1);
    }

    #[test]
    fn encode_text_gbk_encodes_valid_ascii_and_chinese_text() {
        for text in ["", "hello world 123", "你好，世界", "Hello 你好 2026"] {
            let bytes = encode_text(text.to_owned(), "gbk").expect("valid GBK text should encode");
            let (expected, _, had_errors) = encoding_rs::GBK.encode(text);
            assert!(!had_errors);
            assert_eq!(bytes, expected.as_ref());

            let (decoded, _, decode_errors) = encoding_rs::GBK.decode(&bytes);
            assert!(!decode_errors);
            assert_eq!(decoded, text);
        }

        let upper_bytes =
            encode_text("中文测试".to_owned(), "GBK").expect("encoding name is case-insensitive");
        let (expected, _, _) = encoding_rs::GBK.encode("中文测试");
        assert_eq!(upper_bytes, expected.as_ref());
    }

    #[test]
    fn encode_text_gbk_rejects_unmappable_characters() {
        for text in ["hello 😀✅", "你好 🚀", "한국어", "扩展汉字 𠀀"] {
            let error = encode_text(text.to_owned(), "gbk")
                .expect_err("unmappable GBK text must return an error instead of HTML entities");
            assert_eq!(error.code, crate::error::codes::INVALID_ARGUMENT);
            assert!(
                error.message.contains("GBK") && error.message.contains("UTF-8"),
                "unexpected error message: {}",
                error.message
            );

            // The same content still encodes cleanly as UTF-8.
            let utf8 = encode_text(text.to_owned(), "utf-8")
                .expect("UTF-8 should encode all Unicode text");
            assert_eq!(utf8, text.as_bytes());
        }
    }

    #[test]
    fn encode_text_unicode_encodings_accept_characters_unmappable_in_gbk() {
        let text = "你好 🚀 😀";
        for encoding in ["utf-8", "utf-8-bom", "utf-16le", "utf-16be"] {
            let encoded = encode_text(text.to_owned(), encoding)
                .unwrap_or_else(|err| panic!("{encoding} must not reject Unicode text: {err}"));
            assert!(!encoded.is_empty());
        }
    }

    #[test]
    fn encode_text_utf8_and_ascii_gbk_reuse_input_buffer_without_copy() {
        for encoding in ["utf-8", "utf8", "UTF-8", "gbk"] {
            let text = String::from("hello world 1234567890");
            let expected_ptr = text.as_ptr();
            let expected_cap = text.capacity();
            let encoded = encode_text_bounded(text, encoding, 1024)
                .unwrap_or_else(|err| panic!("{encoding} should succeed: {err}"));
            assert_eq!(encoded.as_ptr(), expected_ptr);
            assert_eq!(encoded.capacity(), expected_cap);
            assert_eq!(encoded, b"hello world 1234567890");
        }
    }

    #[test]
    fn encode_text_bom_and_utf16_preallocate_exact_capacity_and_encode_surrogates() {
        let sample = "A你🚀𠀀";

        let utf8_bom = encode_text(sample.to_owned(), "utf-8-bom").unwrap();
        assert_eq!(utf8_bom.len(), 3 + sample.len());
        assert_eq!(utf8_bom.capacity(), utf8_bom.len());
        assert_eq!(&utf8_bom[..3], &[0xef, 0xbb, 0xbf]);
        assert_eq!(&utf8_bom[3..], sample.as_bytes());

        // 'A' (1 unit), '你' (1 unit), '🚀' (2 units), '𠀀' (2 units) => 6 UTF-16 code units = 12 bytes + 2 BOM = 14 bytes.
        let expected_units: Vec<u16> = sample.encode_utf16().collect();
        assert_eq!(expected_units.len(), 6);

        let utf16_le = encode_text(sample.to_owned(), "utf-16le").unwrap();
        assert_eq!(utf16_le.len(), 14);
        assert_eq!(utf16_le.capacity(), utf16_le.len());
        assert_eq!(&utf16_le[..2], &[0xff, 0xfe]);
        let decoded_le: Vec<u16> = utf16_le[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        assert_eq!(decoded_le, expected_units);

        let utf16_be = encode_text(sample.to_owned(), "utf-16be").unwrap();
        assert_eq!(utf16_be.len(), 14);
        assert_eq!(utf16_be.capacity(), utf16_be.len());
        assert_eq!(&utf16_be[..2], &[0xfe, 0xff]);
        let decoded_be: Vec<u16> = utf16_be[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
            .collect();
        assert_eq!(decoded_be, expected_units);
    }

    #[test]
    fn encode_text_bounded_handles_empty_bom_and_preallocation_limits() {
        let empty_utf8_bom = encode_text_bounded(String::new(), "utf-8-bom", 3).unwrap();
        assert_eq!(empty_utf8_bom, &[0xef, 0xbb, 0xbf]);
        assert_eq!(empty_utf8_bom.capacity(), 3);

        let err = encode_text_bounded(String::new(), "utf-8-bom", 2).unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 3);
        assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 2);

        for (encoding, expected_bom) in [("utf-16le", [0xff, 0xfe]), ("utf-16be", [0xfe, 0xff])] {
            let empty_utf16 = encode_text_bounded(String::new(), encoding, 2).unwrap();
            assert_eq!(empty_utf16, expected_bom);
            assert_eq!(empty_utf16.capacity(), 2);

            let err = encode_text_bounded(String::new(), encoding, 1).unwrap_err();
            assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
            assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 2);
            assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 1);
        }

        // 2 supplementary chars => 8 UTF-8 bytes, 4 UTF-16 code units => 10 UTF-16 bytes with BOM.
        let err = encode_text_bounded("🚀𠀀".to_owned(), "utf-16be", 9).unwrap_err();
        assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(err.details.as_ref().unwrap()["actualBytes"], 10);
        assert_eq!(err.details.as_ref().unwrap()["limitBytes"], 9);

        let ok = encode_text_bounded("🚀𠀀".to_owned(), "utf-16be", 10).unwrap();
        assert_eq!(ok.len(), 10);
        assert_eq!(ok.capacity(), 10);
    }

    #[test]
    fn text_save_size_cap_matches_binary_ipc_limit() {
        assert!(validate_text_save_size(MAX_BINARY_IPC_BYTES, MAX_BINARY_IPC_BYTES).is_ok());
        let error =
            validate_text_save_size(MAX_BINARY_IPC_BYTES + 1, MAX_BINARY_IPC_BYTES).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        let details = error
            .details
            .expect("size cap error should include details");
        assert_eq!(details["actualBytes"], MAX_BINARY_IPC_BYTES + 1);
        assert_eq!(details["limitBytes"], MAX_BINARY_IPC_BYTES);
    }

    #[test]
    fn encode_text_bounded_enforces_pre_and_post_encode_limits() {
        let error = encode_text_bounded("你好世界".to_owned(), "gbk", 8).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["actualBytes"], 12);

        let error = encode_text_bounded("abcde".to_owned(), "utf-16le", 10).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["actualBytes"], 12);

        let error = encode_text_bounded("12345678".to_owned(), "utf-8-bom", 10).unwrap_err();
        assert_eq!(error.code, crate::error::codes::FILE_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["actualBytes"], 11);

        let ok = encode_text_bounded("1234567".to_owned(), "utf-8-bom", 10).unwrap();
        assert_eq!(ok.len(), 10);
    }

    #[test]
    fn save_document_response_includes_optional_history_warning() {
        let clean = save_document_response(None);
        assert_eq!(clean, serde_json::json!({ "success": true }));
        assert!(clean.get("historyWarning").is_none());

        let degraded = save_document_response(Some(
            "Local version history could not be saved: Permission denied".to_owned(),
        ));
        assert_eq!(degraded["success"], true);
        assert_eq!(
            degraded["historyWarning"],
            "Local version history could not be saved: Permission denied"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_binary_saves_never_seed_stale_word_cache() {
        use std::io::Write as _;
        use zip::{write::SimpleFileOptions, ZipWriter};

        fn build_docx(text: &str) -> Vec<u8> {
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            let opts = SimpleFileOptions::default();
            writer.start_file("[Content_Types].xml", opts).unwrap();
            writer.write_all(b"<Types/>").unwrap();
            writer.start_file("word/document.xml", opts).unwrap();
            let xml = format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
            );
            writer.write_all(xml.as_bytes()).unwrap();
            writer.finish().unwrap().into_inner()
        }

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("concurrent.docx");
        let history = crate::files::history::HistoryStore::new(temp.path().join("history"));

        let payloads: Vec<Vec<u8>> = (0..12)
            .map(|i| {
                let pad = if i % 2 == 0 {
                    "a".repeat(64)
                } else {
                    "b".repeat(128 + i * 17)
                };
                build_docx(&format!("rev-{i:02}-{pad}"))
            })
            .collect();

        let mut handles = Vec::new();
        for payload in payloads {
            let history = history.clone();
            let path = path.clone();
            handles.push(tokio::spawn(async move {
                save_binary_and_seed_cache(&history, &path, &payload)
                    .await
                    .unwrap();
            }));
        }
        for handle in handles {
            handle.await.unwrap();
        }

        let on_disk = tokio::fs::read(&path).await.unwrap();
        let prepared = converter::prepare_word_with_metadata(&path).await.unwrap();
        assert_eq!(
            prepared.data.as_ref(),
            on_disk.as_slice(),
            "Word prepare cache must match the final committed bytes on disk"
        );
    }
}
