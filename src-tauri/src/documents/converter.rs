mod preparation;
use preparation::*;
#[cfg(test)]
pub(crate) use preparation::{
    cached_bytes_for_path, global_cache_test_lock, prepare_cache_contains_path, prepare_cache_stats,
};
pub use preparation::{clear_prepare_cache, evict_prepare_cache_path};
mod conversion;
use conversion::*;
mod backend_registry;
use backend_registry::*;
mod bounded_process;
use bounded_process::*;

#[cfg(windows)]
use crate::documents::presentation::{
    extract_legacy_presentation_metafiles, replace_legacy_presentation_metafiles,
    validate_rasterized_png,
};
use crate::{
    documents::{
        limits::MAX_DOCUMENT_INPUT_BYTES,
        memory_tier::{current_memory_tier, PrepareCacheBudget},
        word,
    },
    error::{codes, AppError, AppResult},
    process::{dependencies::resolve_executable, reaper},
};
use serde::Serialize;
use serde_json::{json, Value};
#[cfg(windows)]
use std::{collections::BTreeMap, ffi::OsStr};
use std::{
    collections::{HashMap, VecDeque},
    ffi::OsString,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, process::Command, time::Instant};

const MAX_DIAGNOSTIC_BYTES: usize = 64 * 1024;
const CONVERSION_TIMEOUT: Duration = Duration::from_secs(90);
const OUTPUT_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(windows)]
const METAFILE_CONVERSION_TIMEOUT: Duration = Duration::from_secs(90);
#[cfg(windows)]
const MAX_RASTERIZED_IMAGE_BYTES: u64 = 64 * 1024 * 1024;
#[cfg(windows)]
const MAX_RASTERIZED_IMAGE_DIMENSION: u32 = 4_096;
#[cfg(windows)]
const MAX_RASTERIZED_IMAGE_PIXELS: u64 = 16_777_216;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeConverterStatus {
    pub id: &'static str,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub capabilities: Vec<&'static str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "lowercase")]
pub enum PreparedOfficeConverter {
    Libreoffice,
    Word,
    Powerpoint,
    Wps,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum DocumentKind {
    Word,
    Presentation,
    Spreadsheet,
}

impl DocumentKind {
    #[cfg(windows)]
    fn id(self) -> &'static str {
        match self {
            Self::Word => "word",
            Self::Presentation => "presentation",
            Self::Spreadsheet => "spreadsheet",
        }
    }

    fn capability(self) -> &'static str {
        match self {
            Self::Word => "word-convert",
            Self::Presentation => "presentation-convert",
            Self::Spreadsheet => "spreadsheet-convert",
        }
    }

    #[cfg(windows)]
    fn com_program_id(self, vendor: OfficeVendor) -> &'static str {
        match (vendor, self) {
            (OfficeVendor::Wps, Self::Word) => "KWps.Application",
            (OfficeVendor::Wps, Self::Presentation) => "KWPP.Application",
            (OfficeVendor::Wps, Self::Spreadsheet) => "KET.Application",
            (OfficeVendor::Microsoft, Self::Word) => "Word.Application",
            (OfficeVendor::Microsoft, Self::Presentation) => "PowerPoint.Application",
            (OfficeVendor::Microsoft, Self::Spreadsheet) => "Excel.Application",
        }
    }

    #[cfg(windows)]
    fn com_save_format(self) -> u32 {
        match self {
            Self::Word => 12,
            Self::Presentation => 24,
            Self::Spreadsheet => 51,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct ConversionTarget {
    kind: DocumentKind,
    extension: &'static str,
    libreoffice_filter: &'static str,
}

const DOCX_TARGET: ConversionTarget = ConversionTarget {
    kind: DocumentKind::Word,
    extension: "docx",
    libreoffice_filter: "docx:Office Open XML Text",
};
const PPTX_TARGET: ConversionTarget = ConversionTarget {
    kind: DocumentKind::Presentation,
    extension: "pptx",
    libreoffice_filter: "pptx:Impress MS PowerPoint 2007 XML",
};
const XLSX_TARGET: ConversionTarget = ConversionTarget {
    kind: DocumentKind::Spreadsheet,
    extension: "xlsx",
    libreoffice_filter: "xlsx:Calc MS Excel 2007 XML",
};

#[derive(Debug, Clone)]
enum ConverterBackend {
    LibreOffice {
        executable: PathBuf,
    },
    #[cfg(windows)]
    WindowsCom {
        id: &'static str,
        powershell: PathBuf,
        program_id: &'static str,
        save_format: u32,
    },
    #[cfg(target_os = "macos")]
    MacPowerPoint {
        osascript: PathBuf,
    },
}

impl ConverterBackend {
    fn id(&self) -> &'static str {
        match self {
            Self::LibreOffice { .. } => "libreoffice",
            #[cfg(windows)]
            Self::WindowsCom { id, .. } => id,
            #[cfg(target_os = "macos")]
            Self::MacPowerPoint { .. } => "microsoft-powerpoint",
        }
    }

    fn wire_id(&self, kind: DocumentKind) -> Option<PreparedOfficeConverter> {
        wire_converter_id(self.id(), kind)
    }
}

/// Translate dependency/backend identifiers to the stable values exposed by
/// the renderer's `Prepared*Document` contracts. Dependency probe IDs remain
/// unchanged so callers can still distinguish installed Office products.
fn wire_converter_id(backend: &str, kind: DocumentKind) -> Option<PreparedOfficeConverter> {
    match backend {
        "libreoffice" => Some(PreparedOfficeConverter::Libreoffice),
        "wps-office" => Some(PreparedOfficeConverter::Wps),
        "microsoft-office" => match kind {
            DocumentKind::Word => Some(PreparedOfficeConverter::Word),
            DocumentKind::Presentation => Some(PreparedOfficeConverter::Powerpoint),
            // Spreadsheet preparation currently has no converter metadata.
            DocumentKind::Spreadsheet => None,
        },
        "microsoft-powerpoint" => Some(PreparedOfficeConverter::Powerpoint),
        _ => None,
    }
}

#[derive(Debug)]
struct ProcessResult {
    status: Option<ExitStatus>,
    stdout: CapturedOutput,
    stderr: CapturedOutput,
    timed_out: bool,
    output_limit_bytes: Option<u64>,
}

#[derive(Debug, Default)]
struct CapturedOutput {
    bytes: Vec<u8>,
    truncated: bool,
}

impl CapturedOutput {
    fn text(&self) -> String {
        let mut text = String::from_utf8_lossy(&self.bytes).trim().to_owned();
        if self.truncated {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str("[diagnostic output truncated]");
        }
        text
    }
}

/// Prepared document bytes distinguishing owned one-shot buffers (which can
/// be framed in place with `envelope::encode_owned`) from shared `Arc<[u8]>`
/// cache hits.
#[derive(Debug, Clone)]
pub enum PreparedPayload {
    Owned(Vec<u8>),
    Shared(Arc<[u8]>),
}

impl PreparedPayload {
    pub fn as_slice(&self) -> &[u8] {
        match self {
            Self::Owned(bytes) => bytes.as_slice(),
            Self::Shared(bytes) => bytes.as_ref(),
        }
    }

    pub fn len(&self) -> usize {
        self.as_slice().len()
    }

    pub fn is_empty(&self) -> bool {
        self.as_slice().is_empty()
    }

    pub fn into_vec(self) -> Vec<u8> {
        match self {
            Self::Owned(bytes) => bytes,
            Self::Shared(bytes) => bytes.to_vec(),
        }
    }

    pub fn into_shared(self) -> Self {
        match self {
            Self::Owned(bytes) => Self::Shared(Arc::from(bytes)),
            Self::Shared(bytes) => Self::Shared(bytes),
        }
    }

    pub fn is_owned(&self) -> bool {
        matches!(self, Self::Owned(_))
    }

    pub fn is_shared(&self) -> bool {
        matches!(self, Self::Shared(_))
    }

    pub fn as_shared(&self) -> Option<&Arc<[u8]>> {
        match self {
            Self::Owned(_) => None,
            Self::Shared(bytes) => Some(bytes),
        }
    }
}

impl AsRef<[u8]> for PreparedPayload {
    fn as_ref(&self) -> &[u8] {
        self.as_slice()
    }
}

impl std::ops::Deref for PreparedPayload {
    type Target = [u8];

    fn deref(&self) -> &Self::Target {
        self.as_slice()
    }
}

impl From<Vec<u8>> for PreparedPayload {
    fn from(bytes: Vec<u8>) -> Self {
        Self::Owned(bytes)
    }
}

impl From<Arc<[u8]>> for PreparedPayload {
    fn from(bytes: Arc<[u8]>) -> Self {
        Self::Shared(bytes)
    }
}

/// Prepared Word bytes plus the compatibility metadata consumed by the
/// renderer. The byte-only wrapper below is retained for agent extraction.
#[derive(Debug, Clone)]
pub struct PreparedWord {
    pub data: PreparedPayload,
    pub converted_from_legacy: bool,
    pub converter: Option<PreparedOfficeConverter>,
    pub native_conversion_failed: bool,
    pub normalized_legacy_image_count: usize,
    pub normalized_table_count: usize,
    pub removed_underline_run_count: usize,
}

/// Prepared presentation bytes plus converter/normalization metadata.
#[derive(Debug, Clone)]
pub struct PreparedPresentation {
    pub data: PreparedPayload,
    pub converted_from_legacy: bool,
    pub converter: Option<PreparedOfficeConverter>,
    /// Historical wire name retained for compatibility; counts both WMF and
    /// EMF parts that were successfully replaced with PNG media.
    pub normalized_wmf_count: usize,
}

#[derive(Debug)]
struct ConvertedDocument {
    data: Vec<u8>,
    /// Stable renderer-facing converter identifier, not an internal
    /// dependency identifier such as `microsoft-office`.
    converter: Option<PreparedOfficeConverter>,
}

#[cfg(windows)]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MetafileManifestItem {
    package_path: String,
    source: PathBuf,
    target: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PrepareCacheKey {
    kind: DocumentKind,
    path: PathBuf,
    len: u64,
    modified_nanos: i128,
}

#[derive(Clone)]
enum CachedPreparedDocument {
    Word(PreparedWord),
    Presentation(PreparedPresentation),
    Spreadsheet(PreparedPayload),
}

impl CachedPreparedDocument {
    fn byte_len(&self) -> usize {
        match self {
            Self::Word(word) => word.data.len(),
            Self::Presentation(pres) => pres.data.len(),
            Self::Spreadsheet(bytes) => bytes.len(),
        }
    }

    fn into_shared(self) -> Self {
        match self {
            Self::Word(mut word) => {
                word.data = word.data.into_shared();
                Self::Word(word)
            }
            Self::Presentation(mut pres) => {
                pres.data = pres.data.into_shared();
                Self::Presentation(pres)
            }
            Self::Spreadsheet(bytes) => Self::Spreadsheet(bytes.into_shared()),
        }
    }
}

const MAX_PATH_INVALIDATION_EPOCHS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PrepareCacheEpochSnapshot {
    global_epoch: u64,
    path_epoch: u64,
}

struct PrepareCache {
    entries: VecDeque<(PrepareCacheKey, CachedPreparedDocument)>,
    total_bytes: usize,
    budget: PrepareCacheBudget,
    global_epoch: u64,
    path_epochs: HashMap<String, u64>,
}

impl Default for PrepareCache {
    fn default() -> Self {
        Self::with_budget(PrepareCacheBudget::for_tier(current_memory_tier()))
    }
}

impl PrepareCache {
    fn with_budget(budget: PrepareCacheBudget) -> Self {
        Self {
            entries: VecDeque::new(),
            total_bytes: 0,
            budget,
            global_epoch: 0,
            path_epochs: HashMap::new(),
        }
    }

    fn epoch_snapshot(&self, path: &Path) -> PrepareCacheEpochSnapshot {
        let key = crate::files::path_key(path);
        PrepareCacheEpochSnapshot {
            global_epoch: self.global_epoch,
            path_epoch: self.path_epochs.get(&key).copied().unwrap_or(0),
        }
    }

    fn matches_epoch(&self, path: &Path, snapshot: PrepareCacheEpochSnapshot) -> bool {
        self.global_epoch == snapshot.global_epoch
            && self
                .path_epochs
                .get(&crate::files::path_key(path))
                .copied()
                .unwrap_or(0)
                == snapshot.path_epoch
    }

    fn bump_path_epoch(&mut self, path: &Path) {
        let key = crate::files::path_key(path);
        if !self.path_epochs.contains_key(&key)
            && self.path_epochs.len() >= MAX_PATH_INVALIDATION_EPOCHS
        {
            self.global_epoch = self.global_epoch.wrapping_add(1);
            self.path_epochs.clear();
        }
        let entry = self.path_epochs.entry(key).or_insert(0);
        *entry = entry.wrapping_add(1);
    }

    fn get(&mut self, key: &PrepareCacheKey) -> Option<CachedPreparedDocument> {
        let index = self.entries.iter().position(|(k, _)| k == key)?;
        let entry = self.entries.remove(index)?;
        let value = entry.1.clone();
        self.entries.push_back(entry);
        Some(value)
    }

    fn evict_path(&mut self, kind: DocumentKind, path: &Path) {
        let target_key = crate::files::path_key(path);
        let mut index = 0;
        while index < self.entries.len() {
            if self.entries[index].0.kind == kind
                && crate::files::path_key(&self.entries[index].0.path) == target_key
            {
                if let Some((_, old)) = self.entries.remove(index) {
                    self.total_bytes = self.total_bytes.saturating_sub(old.byte_len());
                }
            } else {
                index += 1;
            }
        }
    }

    fn evict_path_all_kinds(&mut self, path: &Path) {
        let target_key = crate::files::path_key(path);
        let mut index = 0;
        while index < self.entries.len() {
            if crate::files::path_key(&self.entries[index].0.path) == target_key {
                if let Some((_, old)) = self.entries.remove(index) {
                    self.total_bytes = self.total_bytes.saturating_sub(old.byte_len());
                }
            } else {
                index += 1;
            }
        }
        self.bump_path_epoch(path);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
        self.global_epoch = self.global_epoch.wrapping_add(1);
        self.path_epochs.clear();
    }

    fn insert(&mut self, key: PrepareCacheKey, value: CachedPreparedDocument) {
        self.evict_path(key.kind, &key.path);
        let size = value.byte_len();
        if !self.budget.can_cache_entry(size) {
            return;
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.budget.max_entries
                || self.total_bytes.saturating_add(size) > self.budget.max_total_bytes)
        {
            if let Some((_, evicted)) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.byte_len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(size);
        self.entries.push_back((key, value));
    }
}

/// Wraps a prepared buffer in `Arc<[u8]>` and caches it only when it fits
/// within the current `PrepareCacheBudget`. Uncacheable payloads stay owned
/// (`PreparedPayload::Owned`) with zero `Arc::from` copy so callers can frame
/// the IPC envelope in place.
#[cfg(test)]
fn cache_or_own_payload(
    cache_key: Option<PrepareCacheKey>,
    data: Vec<u8>,
    build_cached: impl FnOnce(Arc<[u8]>) -> CachedPreparedDocument,
) -> PreparedPayload {
    let Some(key) = cache_key else {
        return PreparedPayload::Owned(data);
    };
    let budget = PrepareCacheBudget::for_tier(current_memory_tier());
    if !budget.can_cache_entry(data.len()) {
        if let Ok(mut guard) = prepare_cache().lock() {
            guard.evict_path(key.kind, &key.path);
        }
        return PreparedPayload::Owned(data);
    }
    let shared: Arc<[u8]> = Arc::from(data);
    if let Ok(mut guard) = prepare_cache().lock() {
        guard.insert(key, build_cached(Arc::clone(&shared)));
    }
    PreparedPayload::Shared(shared)
}

pub async fn prepare_word(path: &Path) -> AppResult<Vec<u8>> {
    Ok(prepare_word_with_metadata(path).await?.data.into_vec())
}

/// Pre-seeds the bounded Word preparation cache after saving a `.docx` file so
/// an immediate close/reopen or tab reload hits the zero-copy `Arc<[u8]>` cache
/// without re-running ZIP + XML normalization.
pub async fn seed_word_cache(path: &Path, data: &[u8]) {
    seed_word_cache_with(
        path,
        data,
        PrepareCacheBudget::for_tier(current_memory_tier()),
        |canonical| async move { prepare_cache_key(DocumentKind::Word, &canonical).await },
        normalize_word,
    )
    .await;
}

#[cfg(test)]
async fn seed_word_cache_with_key_lookup<F, Fut>(path: &Path, data: &[u8], lookup_key: F)
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: std::future::Future<Output = Option<PrepareCacheKey>>,
{
    seed_word_cache_with(
        path,
        data,
        PrepareCacheBudget::for_tier(current_memory_tier()),
        lookup_key,
        normalize_word,
    )
    .await;
}

async fn seed_word_cache_with<L, LFut, F, Fut>(
    path: &Path,
    data: &[u8],
    budget: PrepareCacheBudget,
    lookup_key: L,
    normalizer: F,
) where
    L: FnOnce(PathBuf) -> LFut,
    LFut: std::future::Future<Output = Option<PrepareCacheKey>>,
    F: FnOnce(Vec<u8>) -> Fut,
    Fut: std::future::Future<Output = AppResult<word::WordNormalization>>,
{
    if extension(path) != "docx" {
        evict_prepare_cache_path(path);
        return;
    }
    let pre_snapshot = prepare_cache()
        .lock()
        .ok()
        .map(|guard| guard.epoch_snapshot(path));
    let canonical = tokio::fs::canonicalize(path)
        .await
        .unwrap_or_else(|_| path.to_path_buf());
    let canonical_snapshot = prepare_cache()
        .lock()
        .ok()
        .map(|guard| guard.epoch_snapshot(&canonical));
    let Some(key) = lookup_key(canonical).await else {
        if let Ok(mut guard) = prepare_cache().lock() {
            guard.evict_path(DocumentKind::Word, path);
        }
        return;
    };
    if key.len != data.len() as u64
        || !budget.can_cache_entry(data.len())
        || !looks_like_ooxml(data)
    {
        if let Ok(mut guard) = prepare_cache().lock() {
            guard.evict_path(DocumentKind::Word, &key.path);
        }
        return;
    }
    let Ok(normalized) = normalizer(data.to_vec()).await else {
        if let Ok(mut guard) = prepare_cache().lock() {
            guard.evict_path(DocumentKind::Word, &key.path);
        }
        return;
    };
    if !budget.can_cache_entry(normalized.data.len())
        || prepare_cache_key(DocumentKind::Word, path).await.as_ref() != Some(&key)
    {
        if let Ok(mut guard) = prepare_cache().lock() {
            guard.evict_path(DocumentKind::Word, &key.path);
        }
        return;
    }
    let prepared = PreparedWord {
        data: PreparedPayload::Shared(Arc::from(normalized.data)),
        converted_from_legacy: false,
        converter: None,
        native_conversion_failed: false,
        normalized_legacy_image_count: normalized.normalized_legacy_image_count,
        normalized_table_count: normalized.normalized_table_count,
        removed_underline_run_count: normalized.removed_underline_run_count,
    };
    if let (Some(pre), Some(canon)) = (pre_snapshot, canonical_snapshot) {
        if let Ok(mut guard) = prepare_cache().lock() {
            if guard.matches_epoch(path, pre) && guard.matches_epoch(&key.path, canon) {
                guard.insert(key, CachedPreparedDocument::Word(prepared));
            }
        }
    }
}

pub async fn prepare_word_with_metadata(path: &Path) -> AppResult<PreparedWord> {
    let cached = prepare_cached(DocumentKind::Word, path, || async {
        let prepared = match extension(path).as_str() {
            "docx" => {
                let normalized = normalize_word(read_limited(path, "input").await?).await?;
                PreparedWord {
                    data: PreparedPayload::Owned(normalized.data),
                    converted_from_legacy: false,
                    converter: None,
                    native_conversion_failed: false,
                    normalized_legacy_image_count: normalized.normalized_legacy_image_count,
                    normalized_table_count: normalized.normalized_table_count,
                    removed_underline_run_count: normalized.removed_underline_run_count,
                }
            }
            "doc" | "odt" => {
                let converted = convert(path, DOCX_TARGET).await?;
                let converter = converted.converter.ok_or_else(|| {
                    AppError::internal("Word converter backend has no renderer contract mapping")
                })?;
                let normalized = normalize_word(converted.data).await?;
                PreparedWord {
                    data: PreparedPayload::Owned(normalized.data),
                    converted_from_legacy: true,
                    converter: Some(converter),
                    // Conversion failures are surfaced as structured errors; this
                    // path never silently hands raw legacy bytes to SuperDoc.
                    native_conversion_failed: false,
                    normalized_legacy_image_count: normalized.normalized_legacy_image_count,
                    normalized_table_count: normalized.normalized_table_count,
                    removed_underline_run_count: normalized.removed_underline_run_count,
                }
            }
            _ => return Err(AppError::invalid("Expected a DOC, DOCX, or ODT document")),
        };
        Ok(CachedPreparedDocument::Word(prepared))
    })
    .await?;

    match cached {
        CachedPreparedDocument::Word(prepared) => Ok(prepared),
        _ => Err(AppError::internal(
            "PrepareCache returned unexpected document kind for word",
        )),
    }
}

pub async fn prepare_presentation(path: &Path) -> AppResult<Vec<u8>> {
    Ok(prepare_presentation_with_metadata(path)
        .await?
        .data
        .into_vec())
}

/// Keeps modern PPTX media untouched until slide dependency copying finishes.
/// The edit command normalizes the resulting package once, so its count covers
/// only media that actually reached the edited presentation.
pub(crate) async fn prepare_presentation_for_reuse(path: &Path) -> AppResult<Vec<u8>> {
    match extension(path).as_str() {
        "pptx" => read_limited(path, "input").await,
        "ppt" | "odp" => Ok(convert(path, PPTX_TARGET).await?.data),
        _ => Err(AppError::invalid(
            "Expected a PPT, PPTX, or ODP presentation",
        )),
    }
}

pub async fn prepare_presentation_with_metadata(path: &Path) -> AppResult<PreparedPresentation> {
    let cached = prepare_cached(DocumentKind::Presentation, path, || async {
        let prepared = match extension(path).as_str() {
            "pptx" => {
                let (data, normalized_wmf_count) =
                    normalize_presentation_media(read_limited(path, "input").await?).await?;
                PreparedPresentation {
                    data: PreparedPayload::Owned(data),
                    converted_from_legacy: false,
                    converter: None,
                    normalized_wmf_count,
                }
            }
            "ppt" | "odp" => {
                let converted = convert(path, PPTX_TARGET).await?;
                let converter = converted.converter.ok_or_else(|| {
                    AppError::internal(
                        "Presentation converter backend has no renderer contract mapping",
                    )
                })?;
                let (data, normalized_wmf_count) =
                    normalize_presentation_media(converted.data).await?;
                PreparedPresentation {
                    data: PreparedPayload::Owned(data),
                    converted_from_legacy: true,
                    converter: Some(converter),
                    normalized_wmf_count,
                }
            }
            _ => {
                return Err(AppError::invalid(
                    "Expected a PPT, PPTX, or ODP presentation",
                ))
            }
        };
        Ok(CachedPreparedDocument::Presentation(prepared))
    })
    .await?;

    match cached {
        CachedPreparedDocument::Presentation(prepared) => Ok(prepared),
        _ => Err(AppError::internal(
            "PrepareCache returned unexpected document kind for presentation",
        )),
    }
}

#[cfg(not(windows))]
pub(crate) async fn normalize_presentation_media(data: Vec<u8>) -> AppResult<(Vec<u8>, usize)> {
    // Re-saving a PPTX through an Office suite can discard unknown package
    // parts. Platforms without the Windows metafile decoder therefore retain
    // the original media instead of claiming a lossy normalization.
    Ok((data, 0))
}

#[cfg(windows)]
pub(crate) async fn normalize_presentation_media(data: Vec<u8>) -> AppResult<(Vec<u8>, usize)> {
    let (data, metafiles) = tokio::task::spawn_blocking(move || {
        let metafiles = extract_legacy_presentation_metafiles(&data)?;
        Ok::<_, AppError>((data, metafiles))
    })
    .await
    .map_err(|error| AppError::internal(format!("Presentation media scan failed: {error}")))??;
    if metafiles.is_empty() {
        return Ok((data, 0));
    }

    // PowerShell and System.Drawing are Windows components, not bundled
    // runtimes. Missing/disabled components are a safe compatibility fallback:
    // retain the source package and report zero successful conversions.
    let Some(powershell) = find_powershell() else {
        return Ok((data, 0));
    };
    let temp = tempfile::tempdir()?;
    let script_path = temp.path().join("rasterize-metafiles.ps1");
    let manifest_path = temp.path().join("manifest.json");
    let mut manifest = Vec::with_capacity(metafiles.len());
    // Consume `metafiles` as temp files are written so raw WMF/EMF buffers are
    // released before spawning PowerShell and reading converted PNGs back.
    for (index, metafile) in metafiles.into_iter().enumerate() {
        let extension = Path::new(&metafile.package_path)
            .extension()
            .and_then(|value| value.to_str())
            .filter(|value| value.eq_ignore_ascii_case("wmf") || value.eq_ignore_ascii_case("emf"))
            .unwrap_or("wmf");
        let source = temp.path().join(format!("source-{index}.{extension}"));
        let target = temp.path().join(format!("target-{index}.png"));
        tokio::fs::write(&source, &metafile.data).await?;
        manifest.push(MetafileManifestItem {
            package_path: metafile.package_path,
            source,
            target,
        });
    }
    tokio::fs::write(&script_path, WINDOWS_METAFILE_SCRIPT).await?;
    tokio::fs::write(&manifest_path, serde_json::to_vec(&manifest)?).await?;
    let args = vec![
        OsString::from("-NoLogo"),
        OsString::from("-NoProfile"),
        OsString::from("-NonInteractive"),
        OsString::from("-ExecutionPolicy"),
        OsString::from("Bypass"),
        OsString::from("-File"),
        script_path.into_os_string(),
        OsString::from("-Manifest"),
        manifest_path.into_os_string(),
        OsString::from("-MaxImageBytes"),
        OsString::from(MAX_RASTERIZED_IMAGE_BYTES.to_string()),
        OsString::from("-MaxTotalBytes"),
        OsString::from(MAX_DOCUMENT_INPUT_BYTES.to_string()),
        OsString::from("-MaxDimension"),
        OsString::from(MAX_RASTERIZED_IMAGE_DIMENSION.to_string()),
        OsString::from("-MaxPixels"),
        OsString::from(MAX_RASTERIZED_IMAGE_PIXELS.to_string()),
    ];
    let process = match run_process(&powershell, &args, METAFILE_CONVERSION_TIMEOUT, None).await {
        Ok(process) => process,
        Err(_) => return Ok((data, 0)),
    };
    if process.timed_out || !process.status.is_some_and(|status| status.success()) {
        return Ok((data, 0));
    }

    let mut converted = BTreeMap::new();
    let mut total_bytes = 0_u64;
    for item in manifest {
        let Ok(metadata) = tokio::fs::metadata(&item.target).await else {
            continue;
        };
        if !metadata.is_file()
            || metadata.len() > MAX_RASTERIZED_IMAGE_BYTES
            || total_bytes.saturating_add(metadata.len()) > MAX_DOCUMENT_INPUT_BYTES
        {
            continue;
        }
        let file = match tokio::fs::File::open(&item.target).await {
            Ok(file) => file,
            Err(_) => continue,
        };
        let mut png = Vec::with_capacity(metadata.len() as usize);
        if file
            .take(MAX_RASTERIZED_IMAGE_BYTES + 1)
            .read_to_end(&mut png)
            .await
            .is_err()
        {
            continue;
        }
        if png.len() as u64 > MAX_RASTERIZED_IMAGE_BYTES
            || validate_rasterized_png(&item.package_path, &png).is_err()
        {
            continue;
        }
        total_bytes = total_bytes.saturating_add(png.len() as u64);
        converted.insert(item.package_path, png);
    }
    if converted.is_empty() {
        return Ok((data, 0));
    }

    tokio::task::spawn_blocking(move || replace_legacy_presentation_metafiles(&data, converted))
        .await
        .map_err(|error| {
            AppError::internal(format!("Presentation media rewrite failed: {error}"))
        })?
}

/// Converts legacy/ODF workbooks to XLSX while preserving modern XLSX bytes unchanged.
/// CSV stays on the renderer's text path and is intentionally not transcoded here.
pub async fn prepare_spreadsheet(path: &Path) -> AppResult<Vec<u8>> {
    let cached = prepare_cached(DocumentKind::Spreadsheet, path, || async {
        let data = match extension(path).as_str() {
            "xlsx" => read_limited(path, "input").await?,
            "xls" | "ods" => convert(path, XLSX_TARGET).await?.data,
            _ => return Err(AppError::invalid("Expected an XLS, XLSX, or ODS workbook")),
        };
        Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
            data,
        )))
    })
    .await?;

    match cached {
        CachedPreparedDocument::Spreadsheet(bytes) => Ok(bytes.into_vec()),
        _ => Err(AppError::internal(
            "PrepareCache returned unexpected document kind for spreadsheet",
        )),
    }
}

pub(super) async fn probe_libreoffice_status(
    libreoffice: Option<PathBuf>,
) -> OfficeConverterStatus {
    let libreoffice_version = match libreoffice.as_deref() {
        Some(path) => command_version(path, &[OsString::from("--version")]).await,
        None => None,
    };
    OfficeConverterStatus {
        id: "libreoffice",
        available: libreoffice.is_some() && libreoffice_version.is_some(),
        path: libreoffice.as_deref().map(path_string),
        version: libreoffice_version,
        capabilities: vec![
            DocumentKind::Word.capability(),
            DocumentKind::Presentation.capability(),
            DocumentKind::Spreadsheet.capability(),
        ],
    }
}

/// Reports only converters that can be used non-interactively by this module.
pub async fn probe_office_converters() -> Vec<OfficeConverterStatus> {
    // Explicit dependency probe always bypasses and refreshes the discovery TTL cache.
    invalidate_backend_cache();
    let mut statuses = Vec::new();
    statuses.push(probe_libreoffice_status(find_libreoffice()).await);

    #[cfg(windows)]
    {
        let powershell = find_powershell();
        for vendor in [OfficeVendor::Wps, OfficeVendor::Microsoft] {
            let components = office_component_paths(vendor);
            let primary_path = components.iter().flatten().next().cloned();
            let version = match (&powershell, primary_path.as_deref()) {
                (Some(shell), Some(path)) => file_product_version(shell, path).await,
                _ => None,
            };
            let capabilities = [
                DocumentKind::Word,
                DocumentKind::Presentation,
                DocumentKind::Spreadsheet,
            ]
            .into_iter()
            .zip(components.iter())
            .filter_map(|(kind, path)| path.as_ref().map(|_| kind.capability()))
            .collect::<Vec<_>>();
            statuses.push(OfficeConverterStatus {
                id: vendor.id(),
                available: powershell.is_some() && !capabilities.is_empty(),
                path: primary_path.as_deref().map(path_string),
                version,
                capabilities,
            });
        }

        let system_drawing_version = match powershell.as_deref() {
            Some(shell) => {
                command_version(
                    shell,
                    &[
                        OsString::from("-NoLogo"),
                        OsString::from("-NoProfile"),
                        OsString::from("-NonInteractive"),
                        OsString::from("-Command"),
                        OsString::from(
                            "Add-Type -AssemblyName System.Drawing; [System.Drawing.Image].Assembly.GetName().Version.ToString()",
                        ),
                    ],
                )
                .await
            }
            None => None,
        };
        statuses.push(OfficeConverterStatus {
            id: "windows-system-drawing",
            available: system_drawing_version.is_some(),
            path: powershell.as_deref().map(path_string),
            version: system_drawing_version,
            capabilities: vec!["presentation-metafile-normalize"],
        });
    }

    #[cfg(target_os = "macos")]
    {
        let app = mac_powerpoint_app();
        let version = match app.as_deref() {
            Some(path) => mac_app_version(path).await,
            None => None,
        };
        statuses.push(OfficeConverterStatus {
            id: "microsoft-powerpoint",
            available: app.is_some() && mac_osascript().is_some(),
            path: app.as_deref().map(path_string),
            version,
            capabilities: app
                .is_some()
                .then(|| DocumentKind::Presentation.capability())
                .into_iter()
                .collect(),
        });
    }

    statuses
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy)]
enum OfficeVendor {
    Wps,
    Microsoft,
}

#[cfg(windows)]
impl OfficeVendor {
    fn id(self) -> &'static str {
        match self {
            Self::Wps => "wps-office",
            Self::Microsoft => "microsoft-office",
        }
    }
}

#[cfg(windows)]
const WINDOWS_METAFILE_SCRIPT: &str = r#"param(
    [Parameter(Mandatory = $true)][string]$Manifest,
    [Parameter(Mandatory = $true)][long]$MaxImageBytes,
    [Parameter(Mandatory = $true)][long]$MaxTotalBytes,
    [Parameter(Mandatory = $true)][ValidateRange(1, 16384)][int]$MaxDimension,
    [Parameter(Mandatory = $true)][ValidateRange(1, 268435456)][long]$MaxPixels
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$items = @(Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json)
$totalBytes = 0L

foreach ($item in $items) {
    $image = $null
    $bitmap = $null
    $graphics = $null
    try {
        $image = [System.Drawing.Image]::FromFile([string]$item.source, $false)
        $sourceWidth = [double]$image.Width
        $sourceHeight = [double]$image.Height
        if ($sourceWidth -le 0 -or $sourceHeight -le 0) {
            throw 'Metafile has invalid dimensions'
        }
        $scale = [Math]::Min(1.0, [Math]::Min(
            ([double]$MaxDimension / $sourceWidth),
            ([double]$MaxDimension / $sourceHeight)
        ))
        $sourcePixels = $sourceWidth * $sourceHeight
        if ($sourcePixels -gt [double]$MaxPixels) {
            $scale = [Math]::Min($scale, [Math]::Sqrt(([double]$MaxPixels / $sourcePixels)))
        }
        $width = [Math]::Max(1, [int][Math]::Floor($sourceWidth * $scale))
        $height = [Math]::Max(1, [int][Math]::Floor($sourceHeight * $scale))
        $targetPixels = [long]$width * [long]$height
        if ($width -gt $MaxDimension -or $height -gt $MaxDimension -or $targetPixels -gt $MaxPixels) {
            throw 'Rasterized metafile dimensions exceed the configured limit'
        }
        $bitmap = New-Object System.Drawing.Bitmap($width, $height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        if ($image.HorizontalResolution -gt 0 -and $image.VerticalResolution -gt 0) {
            try { $bitmap.SetResolution($image.HorizontalResolution, $image.VerticalResolution) } catch {}
        }
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.Clear([System.Drawing.Color]::Transparent)
        $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $graphics.DrawImage($image, 0, 0, $width, $height)
        $bitmap.Save([string]$item.target, [System.Drawing.Imaging.ImageFormat]::Png)
        $length = (Get-Item -LiteralPath ([string]$item.target)).Length
        if ($length -gt $MaxImageBytes -or ($totalBytes + $length) -gt $MaxTotalBytes) {
            Remove-Item -LiteralPath ([string]$item.target) -Force -ErrorAction SilentlyContinue
        } else {
            $totalBytes += $length
        }
    }
    catch {
        Remove-Item -LiteralPath ([string]$item.target) -Force -ErrorAction SilentlyContinue
    }
    finally {
        if ($null -ne $graphics) { $graphics.Dispose() }
        if ($null -ne $bitmap) { $bitmap.Dispose() }
        if ($null -ne $image) { $image.Dispose() }
    }
}
"#;

#[cfg(any(windows, test))]
const WINDOWS_COM_SCRIPT: &str = r#"param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [Parameter(Mandatory = $true)][string]$ProgramId,
    [Parameter(Mandatory = $true)][ValidateSet('word', 'presentation', 'spreadsheet')][string]$Kind,
    [Parameter(Mandatory = $true)][int]$SaveFormat
)
$ErrorActionPreference = 'Stop'
$application = $null
$document = $null
try {
    $application = New-Object -ComObject $ProgramId
    try { $application.Visible = $false } catch {}
    try { $application.DisplayAlerts = 0 } catch {}
    try {
        $application.AutomationSecurity = 3
        $effectiveSecurity = [int]$application.AutomationSecurity
    }
    catch {
        throw "Failed to force-disable Office macros: $($_.Exception.Message)"
    }
    if ($effectiveSecurity -ne 3) {
        throw "Failed to force-disable Office macros (AutomationSecurity=$effectiveSecurity)"
    }
    switch ($Kind) {
        'word' {
            $document = $application.Documents.Open($Source, $false, $true)
            try { $document.SaveAs($Destination, $SaveFormat) }
            catch { $document.SaveAs([ref]$Destination, [ref]$SaveFormat) }
        }
        'presentation' {
            $document = $application.Presentations.Open($Source, $true, $true, $false)
            $document.SaveAs($Destination, $SaveFormat)
        }
        'spreadsheet' {
            $document = $application.Workbooks.Open($Source, 0, $true)
            $document.SaveAs($Destination, $SaveFormat)
        }
    }
    if (-not (Test-Path -LiteralPath $Destination -PathType Leaf)) {
        throw 'Office automation completed without producing an output file'
    }
}
finally {
    if ($null -ne $document) {
        try {
            if ($Kind -eq 'presentation') { $document.Close() }
            else { $document.Close($false) }
        } catch {}
        try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($document) } catch {}
    }
    if ($null -ne $application) {
        try { $application.Quit() } catch {}
        try { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($application) } catch {}
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
"#;

#[cfg(target_os = "macos")]
const MAC_POWERPOINT_SCRIPT: &str = r#"on run argv
    set sourcePath to item 1 of argv
    set destinationPath to item 2 of argv
    tell application "Microsoft PowerPoint"
        set presentationDocument to open (POSIX file sourcePath)
        try
            save presentationDocument in (POSIX file destinationPath) as save as Open XML presentation
        on error errorMessage number errorNumber
            try
                close presentationDocument saving no
            end try
            error errorMessage number errorNumber
        end try
        close presentationDocument saving no
    end tell
end run"#;

#[cfg(test)]
mod tests;
