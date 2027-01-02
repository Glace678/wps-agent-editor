use std::{
    collections::HashMap,
    future::Future,
    path::{Component, Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use serde_json::{json, Map, Value};
use tauri::{Manager, WebviewWindow};
use tokio_util::sync::CancellationToken;

use crate::{
    error::{codes, AppError, AppResult},
    files::{access::GrantSource, ensure_file_can_be_opened, FileServices},
    state::AppState,
};

use super::{
    attachments::{
        self, await_attachment_extraction, extract_docx_blocks_structured,
        extract_ods_workbook_structured, extract_pptx_slides_structured,
        extract_xlsx_workbook_structured, file_fingerprint, is_known_binary_extension,
        looks_like_text, slice_parsed_workbook, ParsedPdfDocument, ParsedSlide, ParsedWorkbook,
        SheetSliceOptions,
    },
    pdf_worker, provider, truncate_chars, AgentRuntime, ParsedToolCall,
    MAX_ATTACHMENT_CHARS_PER_FILE, MAX_ATTACHMENT_FILE_BYTES,
};

pub(super) const MAX_REFERENCE_READ_CHARS: usize = MAX_ATTACHMENT_CHARS_PER_FILE;
const MAX_PARSED_REFERENCE_CHARS: usize = 512 * 1024;
const MAX_REFERENCE_CACHE_ENTRIES: usize = 32;
const MAX_REFERENCE_CACHE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_PAGE_WINDOW: usize = 5;
const DEFAULT_BLOCK_WINDOW: usize = 50;
const DEFAULT_SLIDE_WINDOW: usize = 5;
const DEFAULT_SEARCH_CONTEXT_BLOCKS: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ReferenceCacheKey {
    owner: String,
    canonical_path_key: String,
    file_size: u64,
    modified_nanos: u128,
}

#[derive(Debug, Clone)]
pub(super) enum ParsedReferenceDocument {
    Pdf(ParsedPdfDocument),
    Workbook(ParsedWorkbook),
    Blocks {
        blocks: Vec<String>,
        truncated: bool,
    },
    Slides {
        slides: Vec<ParsedSlide>,
        truncated: bool,
    },
}

impl ParsedReferenceDocument {
    fn estimated_bytes(&self) -> usize {
        match self {
            Self::Pdf(doc) => doc
                .pages
                .iter()
                .map(|page| {
                    page.text.len() + page.annotations.iter().map(String::len).sum::<usize>() + 32
                })
                .sum(),
            Self::Workbook(wb) => wb
                .sheets
                .iter()
                .map(|sheet| {
                    sheet.name.len()
                        + sheet
                            .rows
                            .values()
                            .flat_map(|row| row.values())
                            .map(|val| val.len() + 16)
                            .sum::<usize>()
                        + 32
                })
                .sum(),
            Self::Blocks { blocks, .. } => blocks.iter().map(|block| block.len() + 24).sum(),
            Self::Slides { slides, .. } => slides
                .iter()
                .map(|slide| slide.name.len() + slide.text.len() + 32)
                .sum(),
        }
    }
}

struct CachedParsedDocument {
    doc: Arc<ParsedReferenceDocument>,
    approx_bytes: usize,
    used_seq: u64,
}

/// Hierarchical parsed-document cache keyed strictly by
/// `(owner, canonical_path_key, file_size, modified_nanos)`.
///
/// Decoupled from truncation budgets and slice parameters so subsequent range
/// or keyword queries against the same unchanged file slice directly from the
/// cached structured representation without re-parsing ZIP/XML or respawning
/// `pdf_worker`.
#[derive(Default)]
pub(super) struct ReferenceParseCache {
    entries: HashMap<ReferenceCacheKey, CachedParsedDocument>,
    total_bytes: usize,
    next_seq: u64,
    #[cfg(test)]
    parse_count: usize,
}

impl ReferenceParseCache {
    fn next_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.wrapping_add(1);
        self.next_seq
    }

    fn get(&mut self, key: &ReferenceCacheKey) -> Option<Arc<ParsedReferenceDocument>> {
        let seq = self.next_seq();
        let entry = self.entries.get_mut(key)?;
        entry.used_seq = seq;
        Some(Arc::clone(&entry.doc))
    }

    fn insert(&mut self, key: ReferenceCacheKey, doc: Arc<ParsedReferenceDocument>) {
        let approx_bytes = doc.estimated_bytes().max(64);
        if approx_bytes > MAX_REFERENCE_CACHE_BYTES {
            return;
        }
        // Evict stale fingerprint versions of the same `(owner, canonical_path_key)` first.
        let stale_keys: Vec<ReferenceCacheKey> = self
            .entries
            .keys()
            .filter(|existing| {
                existing.owner == key.owner
                    && existing.canonical_path_key == key.canonical_path_key
                    && **existing != key
            })
            .cloned()
            .collect();
        for stale in stale_keys {
            if let Some(removed) = self.entries.remove(&stale) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
        }

        if let Some(previous) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(previous.approx_bytes);
        }
        let used_seq = self.next_seq();
        self.total_bytes = self.total_bytes.saturating_add(approx_bytes);
        self.entries.insert(
            key.clone(),
            CachedParsedDocument {
                doc,
                approx_bytes,
                used_seq,
            },
        );

        while self.entries.len() > MAX_REFERENCE_CACHE_ENTRIES
            || self.total_bytes > MAX_REFERENCE_CACHE_BYTES
        {
            let Some(oldest_key) = self
                .entries
                .iter()
                .filter(|(existing, _)| *existing != &key)
                .min_by_key(|(_, entry)| entry.used_seq)
                .map(|(existing, _)| existing.clone())
            else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
        }
    }

    pub(super) fn evict_for_window(&mut self, owner: &str) -> usize {
        let before = self.entries.len();
        let mut removed_bytes = 0usize;
        self.entries.retain(|key, entry| {
            if key.owner == owner {
                removed_bytes = removed_bytes.saturating_add(entry.approx_bytes);
                false
            } else {
                true
            }
        });
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
        before.saturating_sub(self.entries.len())
    }

    pub(super) fn evict_for_path(&mut self, canonical_path_key: &str) -> usize {
        let before = self.entries.len();
        let mut removed_bytes = 0usize;
        self.entries.retain(|key, entry| {
            if key.canonical_path_key == canonical_path_key {
                removed_bytes = removed_bytes.saturating_add(entry.approx_bytes);
                false
            } else {
                true
            }
        });
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
        before.saturating_sub(self.entries.len())
    }

    pub(super) fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }

    #[cfg(test)]
    pub(super) fn record_parse(&mut self) {
        self.parse_count = self.parse_count.saturating_add(1);
    }

    #[cfg(test)]
    pub(super) fn parse_count(&self) -> usize {
        self.parse_count
    }

    #[cfg(test)]
    pub(super) fn entry_count(&self) -> usize {
        self.entries.len()
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ReferenceDirtyState {
    True,
    False,
    Unknown,
}

fn access_denied(message: impl Into<String>) -> AppError {
    AppError::new(codes::ACCESS_DENIED, message)
}

impl ReferenceDirtyState {
    fn to_json_value(self) -> Value {
        match self {
            Self::True => Value::Bool(true),
            Self::False => Value::Bool(false),
            Self::Unknown => Value::String("unknown".to_owned()),
        }
    }

    fn is_dirty(self) -> bool {
        matches!(self, Self::True)
    }
}

#[derive(Debug, Clone)]
pub(super) struct ReferenceOpenDocument {
    pub grant_id: String,
    pub name: String,
    pub extension: String,
    pub is_active: bool,
    pub dirty: ReferenceDirtyState,
}

#[derive(Debug, Clone)]
pub(super) struct ReferenceAuthorizedDirectory {
    pub parent_grant_id: String,
    pub name: String,
    pub source: &'static str,
}

#[derive(Debug, Clone)]
pub(super) struct ReferenceSourcesSnapshot {
    pub documents: Vec<ReferenceOpenDocument>,
    pub authorized_directories: Vec<ReferenceAuthorizedDirectory>,
}

impl ReferenceSourcesSnapshot {
    pub(super) fn to_json_value(&self) -> Value {
        let documents: Vec<Value> = self
            .documents
            .iter()
            .map(|doc| {
                json!({
                    "grantId": doc.grant_id,
                    "name": doc.name,
                    "extension": doc.extension,
                    "isActive": doc.is_active,
                    "source": "disk",
                    "dirty": doc.dirty.to_json_value(),
                    "dirtyWarning": doc.dirty.is_dirty(),
                })
            })
            .collect();
        let directories: Vec<Value> = self
            .authorized_directories
            .iter()
            .map(|dir| {
                json!({
                    "parentGrantId": dir.parent_grant_id,
                    "name": dir.name,
                    "source": dir.source,
                })
            })
            .collect();
        json!({
            "success": true,
            "source": "disk",
            "documents": documents,
            "authorizedDirectories": directories,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub(super) struct ReferenceReadRequest {
    pub grant_id: Option<String>,
    pub parent_grant_id: Option<String>,
    pub relative_path: Option<String>,
    pub start_page: Option<u32>,
    pub end_page: Option<u32>,
    pub sheet: Option<String>,
    pub start_row: Option<usize>,
    pub max_rows: Option<usize>,
    pub start_block: Option<usize>,
    pub end_block: Option<usize>,
    pub start_slide: Option<usize>,
    pub end_slide: Option<usize>,
    pub search: Option<String>,
    pub max_chars: Option<usize>,
}

impl ReferenceReadRequest {
    pub(super) fn from_args(args: &Map<String, Value>) -> AppResult<Self> {
        for forbidden in ["path", "filePath", "absolutePath"] {
            if args.get(forbidden).is_some_and(|val| !val.is_null()) {
                return Err(access_denied(
                    "Direct file paths are not allowed; specify grantId or parentGrantId with relativePath",
                ));
            }
        }

        let grant_id = optional_non_empty_string(args, "grantId")?;
        let parent_grant_id = optional_non_empty_string(args, "parentGrantId")?;
        let relative_path = optional_non_empty_string(args, "relativePath")?;

        if grant_id.is_some() && (parent_grant_id.is_some() || relative_path.is_some()) {
            return Err(AppError::invalid(
                "Specify either grantId or parentGrantId with relativePath, not both",
            ));
        }
        if grant_id.is_none() && parent_grant_id.is_none() {
            return Err(access_denied(
                "Reference reads require grantId or parentGrantId with relativePath",
            ));
        }
        if parent_grant_id.is_some() && relative_path.is_none() {
            return Err(AppError::invalid(
                "relativePath is required when parentGrantId is provided",
            ));
        }

        Ok(Self {
            grant_id,
            parent_grant_id,
            relative_path,
            start_page: optional_positive_u32(args, "startPage")?,
            end_page: optional_positive_u32(args, "endPage")?,
            sheet: optional_non_empty_string(args, "sheet")?,
            start_row: optional_positive_usize(args, "startRow")?,
            max_rows: optional_positive_usize(args, "maxRows")?,
            start_block: optional_positive_usize(args, "startBlock")?,
            end_block: optional_positive_usize(args, "endBlock")?,
            start_slide: optional_positive_usize(args, "startSlide")?,
            end_slide: optional_positive_usize(args, "endSlide")?,
            search: optional_non_empty_string(args, "search")?,
            max_chars: optional_positive_usize(args, "maxChars")?,
        })
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(super) struct ReferenceSearchRequest {
    pub query: String,
    pub grant_id: Option<String>,
    pub parent_grant_id: Option<String>,
    pub relative_path: Option<String>,
    pub max_results: usize,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(super) struct ReferenceSnippet {
    pub location: String,
    pub excerpt: String,
}

/// Pluggable read-only reference provider interface.
///
/// The default [`LocalWhitelistReferenceProvider`] serves open tabs and
/// explicitly authorized workspace directories using `AccessRegistry` without
/// maintaining any inverted or vector index. Future workspace-index providers
/// can implement this trait to accelerate `search_snippets` while keeping
/// `AccessRegistry` enforcement and the Agent tool protocol unchanged.
#[allow(dead_code)]
pub(super) trait ReadOnlyReferenceProvider: Send + Sync {
    fn list_sources(&self, owner: &str) -> AppResult<ReferenceSourcesSnapshot>;

    fn read_slice<'a>(
        &'a self,
        owner: &'a str,
        request: &'a ReferenceReadRequest,
        cancellation: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = AppResult<Value>> + Send + 'a>>;

    fn search_snippets<'a>(
        &'a self,
        owner: &'a str,
        request: &'a ReferenceSearchRequest,
        cancellation: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = AppResult<Vec<ReferenceSnippet>>> + Send + 'a>>;
}

pub(super) struct LocalWhitelistReferenceProvider<'a> {
    runtime: &'a AgentRuntime,
    files: &'a FileServices,
    state: Option<&'a AppState>,
}

impl<'a> LocalWhitelistReferenceProvider<'a> {
    pub(super) fn new(
        runtime: &'a AgentRuntime,
        files: &'a FileServices,
        state: Option<&'a AppState>,
    ) -> Self {
        Self {
            runtime,
            files,
            state,
        }
    }

    fn resolve_target_path(
        &self,
        owner: &str,
        request: &ReferenceReadRequest,
    ) -> AppResult<(PathBuf, ReferenceDirtyState)> {
        if let Some(ref grant_id) = request.grant_id {
            let state = self.state.ok_or_else(|| {
                access_denied("Open document registry is unavailable for this window")
            })?;
            let matched = {
                let current = state.current_files.lock();
                current.get(owner).and_then(|open_files| {
                    open_files
                        .values()
                        .find(|granted| granted.grant_id == *grant_id)
                        .cloned()
                })
            };
            let Some(granted) = matched else {
                return Err(access_denied(
                    "The requested grantId is not open in the current window",
                ));
            };
            let resolved = self.files.access.resolve(
                owner,
                &granted.path,
                &granted.grant_id,
                false,
                Some(false),
            )?;
            ensure_file_can_be_opened(&resolved)?;
            return Ok((resolved, ReferenceDirtyState::Unknown));
        }

        let Some(ref parent_grant_id) = request.parent_grant_id else {
            return Err(access_denied(
                "Reference reads require grantId or parentGrantId with relativePath",
            ));
        };
        let Some(ref raw_relative) = request.relative_path else {
            return Err(AppError::invalid(
                "relativePath is required when parentGrantId is provided",
            ));
        };

        let clean_rel = validate_strict_relative_path(raw_relative)?;
        let root = self
            .files
            .access
            .resolve_workspace_directory(owner, parent_grant_id)?;
        let candidate = root.join(&clean_rel);
        validate_no_symlink_escape(&root, &clean_rel)?;

        let child_granted =
            self.files
                .access
                .grant_child(owner, parent_grant_id, &root, &candidate)?;
        let resolved = self.files.access.resolve(
            owner,
            &child_granted.path,
            &child_granted.grant_id,
            false,
            Some(false),
        )?;
        ensure_file_can_be_opened(&resolved)?;
        Ok((resolved, ReferenceDirtyState::False))
    }

    async fn load_or_parse_document(
        &self,
        owner: &str,
        path: &Path,
        request: &ReferenceReadRequest,
        cancellation: &CancellationToken,
    ) -> AppResult<(Arc<ParsedReferenceDocument>, bool)> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let metadata = tokio::fs::metadata(path).await?;
        if metadata.len() > MAX_ATTACHMENT_FILE_BYTES {
            return Err(AppError::new(
                codes::INVALID_ATTACHMENT,
                "Reference document exceeds the 32 MiB extraction limit",
            ));
        }
        let (file_size, modified_nanos) = file_fingerprint(path).await?;
        let canonical_path_key = crate::files::path_key(path);
        let cache_key = ReferenceCacheKey {
            owner: owner.to_owned(),
            canonical_path_key,
            file_size,
            modified_nanos,
        };

        let cached = self.runtime.reference_cache.lock().get(&cache_key);
        if let Some(cached) = cached {
            if !truncated_pdf_requires_targeted_parse(&cached, request) {
                return Ok((cached, true));
            }
            let targeted = parse_targeted_pdf_document(path, request, cancellation).await?;
            #[cfg(test)]
            self.runtime.reference_cache.lock().record_parse();
            return Ok((Arc::new(targeted), false));
        }

        let parsed = parse_reference_document_at_path(path, cancellation).await?;
        #[cfg(test)]
        self.runtime.reference_cache.lock().record_parse();

        let post_fingerprint = file_fingerprint(path).await.ok();
        let doc = Arc::new(parsed);
        if post_fingerprint == Some((file_size, modified_nanos)) {
            self.runtime
                .reference_cache
                .lock()
                .insert(cache_key, Arc::clone(&doc));
        }

        if truncated_pdf_requires_targeted_parse(&doc, request) {
            let targeted = parse_targeted_pdf_document(path, request, cancellation).await?;
            #[cfg(test)]
            self.runtime.reference_cache.lock().record_parse();
            return Ok((Arc::new(targeted), false));
        }

        Ok((doc, false))
    }
}

impl ReadOnlyReferenceProvider for LocalWhitelistReferenceProvider<'_> {
    fn list_sources(&self, owner: &str) -> AppResult<ReferenceSourcesSnapshot> {
        let mut documents = Vec::new();
        if let Some(state) = self.state {
            let active_key = state.active_document_path_key(owner);
            let open_snapshot: Vec<(String, crate::files::models::GrantedPath)> = {
                let current = state.current_files.lock();
                current
                    .get(owner)
                    .map(|open_files| {
                        open_files
                            .iter()
                            .map(|(path_key, granted)| (path_key.clone(), granted.clone()))
                            .collect()
                    })
                    .unwrap_or_default()
            };
            for (path_key, granted) in open_snapshot {
                let path = Path::new(&granted.path);
                let name = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .unwrap_or(&granted.path)
                    .to_owned();
                let extension = path
                    .extension()
                    .and_then(|value| value.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let is_active = active_key.as_deref() == Some(path_key.as_str());
                documents.push(ReferenceOpenDocument {
                    grant_id: granted.grant_id,
                    name,
                    extension,
                    is_active,
                    dirty: ReferenceDirtyState::Unknown,
                });
            }
            documents.sort_by(|left, right| {
                right
                    .is_active
                    .cmp(&left.is_active)
                    .then_with(|| left.name.cmp(&right.name))
                    .then_with(|| left.grant_id.cmp(&right.grant_id))
            });
        }

        let workspace_dirs = self
            .files
            .access
            .list_authorized_workspace_directories(owner)?;
        let authorized_directories = workspace_dirs
            .into_iter()
            .map(|dir| {
                let name = dir
                    .path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .map(str::to_owned)
                    .unwrap_or_else(|| dir.path.display().to_string());
                let source = match dir.source {
                    GrantSource::Dialog => "dialog",
                    GrantSource::Session => "session",
                    _ => "workspace",
                };
                ReferenceAuthorizedDirectory {
                    parent_grant_id: dir.grant_id,
                    name,
                    source,
                }
            })
            .collect();

        Ok(ReferenceSourcesSnapshot {
            documents,
            authorized_directories,
        })
    }

    fn read_slice<'a>(
        &'a self,
        owner: &'a str,
        request: &'a ReferenceReadRequest,
        cancellation: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = AppResult<Value>> + Send + 'a>> {
        Box::pin(async move {
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            let (resolved, dirty_state) = self.resolve_target_path(owner, request)?;
            let file_name = resolved
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("document")
                .to_owned();
            let extension = resolved
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            let max_chars = request
                .max_chars
                .unwrap_or(MAX_REFERENCE_READ_CHARS)
                .clamp(256, MAX_REFERENCE_READ_CHARS);

            let (doc, cache_hit) = self
                .load_or_parse_document(owner, &resolved, request, cancellation)
                .await?;
            Ok(render_reference_slice(
                &doc,
                &file_name,
                &extension,
                dirty_state,
                cache_hit,
                request,
                max_chars,
            ))
        })
    }

    fn search_snippets<'a>(
        &'a self,
        owner: &'a str,
        request: &'a ReferenceSearchRequest,
        cancellation: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = AppResult<Vec<ReferenceSnippet>>> + Send + 'a>> {
        Box::pin(async move {
            let read_req = ReferenceReadRequest {
                grant_id: request.grant_id.clone(),
                parent_grant_id: request.parent_grant_id.clone(),
                relative_path: request.relative_path.clone(),
                search: Some(request.query.clone()),
                ..ReferenceReadRequest::default()
            };
            let result = self.read_slice(owner, &read_req, cancellation).await?;
            let content = result
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if content.is_empty() {
                return Ok(Vec::new());
            }
            let file_name = result
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("reference")
                .to_owned();
            Ok(vec![ReferenceSnippet {
                location: file_name,
                excerpt: content.to_owned(),
            }])
        })
    }
}

pub(super) async fn execute_reference_tool(
    runtime: &AgentRuntime,
    files: &FileServices,
    window: &WebviewWindow,
    call: &ParsedToolCall,
    cancellation: &CancellationToken,
) -> AppResult<Value> {
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    let state = window.try_state::<AppState>();
    let provider = LocalWhitelistReferenceProvider::new(runtime, files, state.as_deref());
    let outcome = match call.tool.as_str() {
        "list_open_documents" => provider
            .list_sources(window.label())
            .map(|snapshot| snapshot.to_json_value()),
        "read_reference_document" => match ReferenceReadRequest::from_args(&call.args) {
            Ok(request) => {
                provider
                    .read_slice(window.label(), &request, cancellation)
                    .await
            }
            Err(error) => Err(error),
        },
        other => Err(AppError::invalid(format!(
            "Unsupported reference tool: {other}"
        ))),
    };

    match outcome {
        Ok(value) => Ok(value),
        Err(error) if error.code == codes::CANCELLED => Err(error),
        Err(error) => Ok(json!({
            "success": false,
            "code": error.code,
            "error": error.message,
        })),
    }
}

fn validate_strict_relative_path(raw: &str) -> AppResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(access_denied(
            "Reference relativePath must be a non-empty relative path",
        ));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(access_denied(
            "Absolute paths are not allowed in relativePath",
        ));
    }
    let normalized = trimmed.replace('\\', "/");
    let path = Path::new(&normalized);
    if path.is_absolute() {
        return Err(access_denied(
            "Absolute paths are not allowed in relativePath",
        ));
    }
    let mut clean = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(access_denied(
                    "Path traversal outside the authorized workspace directory is not allowed",
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(access_denied(
            "Reference relativePath must target a file inside the workspace directory",
        ));
    }
    Ok(clean)
}

fn validate_no_symlink_escape(root: &Path, clean_rel: &Path) -> AppResult<()> {
    let mut current = root.to_path_buf();
    for component in clean_rel.components() {
        if let Component::Normal(part) = component {
            current.push(part);
            match std::fs::symlink_metadata(&current) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    let resolved = std::fs::canonicalize(&current)
                        .map_err(|_| access_denied("Dangling symlinks are not allowed"))?;
                    if !resolved.starts_with(root) {
                        return Err(access_denied(
                            "Symlink escapes the authorized workspace directory",
                        ));
                    }
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Err(AppError::not_found(format!(
                        "Reference file not found: {}",
                        clean_rel.display()
                    )));
                }
                Err(error) => return Err(AppError::from(error)),
            }
        }
    }
    Ok(())
}

fn truncated_pdf_requires_targeted_parse(
    doc: &ParsedReferenceDocument,
    request: &ReferenceReadRequest,
) -> bool {
    let ParsedReferenceDocument::Pdf(pdf) = doc else {
        return false;
    };
    if !pdf.truncated {
        return false;
    }

    if let Some(start_page) = request.start_page {
        if pdf.total_pages > 0 && (start_page as usize) > pdf.total_pages {
            return false;
        }
        if let Some(end_page) = request.end_page {
            if start_page > end_page {
                return false;
            }
        }
    }

    let has_search = request
        .search
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    if has_search {
        return true;
    }

    let start_page = request.start_page.unwrap_or(1).max(1);
    let end_page = request
        .end_page
        .unwrap_or_else(|| start_page.saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1));
    if start_page > end_page {
        return false;
    }

    let max_cached_page = pdf
        .pages
        .iter()
        .map(|page| page.page_number)
        .max()
        .unwrap_or(0);
    if max_cached_page == 0 {
        return true;
    }

    let effective_end_page = if pdf.total_pages > 0 {
        u32::try_from(pdf.total_pages).map_or(end_page, |total| end_page.min(total))
    } else {
        end_page
    };

    start_page > max_cached_page || effective_end_page > max_cached_page
}

async fn parse_targeted_pdf_document(
    path: &Path,
    request: &ReferenceReadRequest,
    cancellation: &CancellationToken,
) -> AppResult<ParsedReferenceDocument> {
    let search = request
        .search
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let (start_page, end_page) = if search.is_some() {
        (request.start_page, request.end_page)
    } else {
        let start = request.start_page.unwrap_or(1).max(1);
        let end = request
            .end_page
            .unwrap_or_else(|| start.saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1));
        (Some(start), Some(end))
    };
    let parsed =
        pdf_worker::extract_pdf_pages_via_worker(path, start_page, end_page, search, cancellation)
            .await?;
    Ok(ParsedReferenceDocument::Pdf(parsed))
}

async fn parse_reference_document_at_path(
    path: &Path,
    cancellation: &CancellationToken,
) -> AppResult<ParsedReferenceDocument> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    match extension.as_str() {
        "pdf" => {
            let parsed =
                pdf_worker::extract_pdf_pages_via_worker(path, None, None, None, cancellation)
                    .await?;
            Ok(ParsedReferenceDocument::Pdf(parsed))
        }
        "xlsx" => {
            let path = path.to_path_buf();
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = Arc::clone(&cancel);
            let task = tokio::task::spawn_blocking(move || {
                extract_xlsx_workbook_structured(
                    &path,
                    MAX_PARSED_REFERENCE_CHARS,
                    &cancel_for_task,
                )
            });
            let workbook = await_attachment_extraction(task, Some(cancel), cancellation).await?;
            Ok(ParsedReferenceDocument::Workbook(workbook))
        }
        "ods" => {
            let path = path.to_path_buf();
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = Arc::clone(&cancel);
            let task = tokio::task::spawn_blocking(move || {
                extract_ods_workbook_structured(&path, MAX_PARSED_REFERENCE_CHARS, &cancel_for_task)
            });
            let workbook = await_attachment_extraction(task, Some(cancel), cancellation).await?;
            Ok(ParsedReferenceDocument::Workbook(workbook))
        }
        "docx" => {
            let path = path.to_path_buf();
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = Arc::clone(&cancel);
            let task = tokio::task::spawn_blocking(move || {
                extract_docx_blocks_structured(&path, MAX_PARSED_REFERENCE_CHARS, &cancel_for_task)
            });
            let (blocks, truncated) =
                await_attachment_extraction(task, Some(cancel), cancellation).await?;
            Ok(ParsedReferenceDocument::Blocks { blocks, truncated })
        }
        "pptx" => {
            let path = path.to_path_buf();
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = Arc::clone(&cancel);
            let task = tokio::task::spawn_blocking(move || {
                extract_pptx_slides_structured(&path, MAX_PARSED_REFERENCE_CHARS, &cancel_for_task)
            });
            let (slides, truncated) =
                await_attachment_extraction(task, Some(cancel), cancellation).await?;
            Ok(ParsedReferenceDocument::Slides { slides, truncated })
        }
        _ => {
            if is_known_binary_extension(&extension) {
                return Err(AppError::new(
                    codes::INVALID_ATTACHMENT,
                    format!("Binary reference format '.{extension}' cannot be read as text"),
                ));
            }
            let path = path.to_path_buf();
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = Arc::clone(&cancel);
            let task = tokio::task::spawn_blocking(move || {
                read_plain_text_blocks(&path, MAX_PARSED_REFERENCE_CHARS, &cancel_for_task)
            });
            let (blocks, truncated) =
                await_attachment_extraction(task, Some(cancel), cancellation).await?;
            Ok(ParsedReferenceDocument::Blocks { blocks, truncated })
        }
    }
}

fn read_plain_text_blocks(
    path: &Path,
    max_total_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<(Vec<String>, bool)> {
    use std::io::Read;

    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::new(
            codes::ATTACHMENT_TIMEOUT,
            "Reference text extraction cancelled",
        ));
    }
    let file = std::fs::File::open(path)?;
    let max_bytes = max_total_chars.saturating_mul(4).saturating_add(4) as u64;
    let mut bytes = Vec::new();
    file.take(max_bytes).read_to_end(&mut bytes)?;
    if !looks_like_text(&bytes) {
        return Err(AppError::new(
            codes::INVALID_ATTACHMENT,
            "Reference file appears to be binary and cannot be read as text",
        ));
    }
    let raw = String::from_utf8_lossy(&bytes);
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut blocks = Vec::new();
    let mut used_chars = 0usize;
    let mut truncated = bytes.len() as u64 >= max_bytes;
    for line in normalized.lines() {
        let remaining = max_total_chars.saturating_sub(used_chars);
        if remaining == 0 {
            truncated = true;
            break;
        }
        let line_chars = line.chars().count();
        if line_chars > remaining {
            blocks.push(truncate_chars(line, remaining));
            truncated = true;
            break;
        }
        used_chars = used_chars.saturating_add(line_chars + 1);
        blocks.push(line.to_owned());
    }
    Ok((blocks, truncated))
}

fn render_reference_slice(
    doc: &ParsedReferenceDocument,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    match doc {
        ParsedReferenceDocument::Pdf(pdf) => render_pdf_slice(
            pdf, file_name, extension, dirty, cache_hit, request, max_chars,
        ),
        ParsedReferenceDocument::Workbook(workbook) => render_workbook_slice(
            workbook, file_name, extension, dirty, cache_hit, request, max_chars,
        ),
        ParsedReferenceDocument::Blocks { blocks, truncated } => render_blocks_slice(
            blocks, *truncated, file_name, extension, dirty, cache_hit, request, max_chars,
        ),
        ParsedReferenceDocument::Slides { slides, truncated } => render_slides_slice(
            slides, *truncated, file_name, extension, dirty, cache_hit, request, max_chars,
        ),
    }
}

fn render_pdf_slice(
    pdf: &ParsedPdfDocument,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    let needle = request
        .search
        .as_deref()
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_lowercase);

    let selected_pages: Vec<&attachments::ParsedPdfPage> = if let Some(ref query) = needle {
        pdf.pages
            .iter()
            .filter(|page| {
                let in_range = request.start_page.map_or(true, |sp| page.page_number >= sp)
                    && request.end_page.map_or(true, |ep| page.page_number <= ep);
                if !in_range {
                    return false;
                }
                page.text.to_lowercase().contains(query)
                    || page
                        .annotations
                        .iter()
                        .any(|annot| annot.to_lowercase().contains(query))
            })
            .collect()
    } else {
        let start = request.start_page.unwrap_or(1).max(1);
        let end = request
            .end_page
            .unwrap_or_else(|| start.saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1));
        pdf.pages
            .iter()
            .filter(|page| page.page_number >= start && page.page_number <= end)
            .collect()
    };

    let mut content = String::new();
    let mut used_chars = 0usize;
    let mut truncated = pdf.truncated;
    let mut first_page = None;
    let mut last_page = None;

    for page in &selected_pages {
        let mut block = format!("[Page {}]\n{}", page.page_number, page.text);
        for annot in &page.annotations {
            block.push_str("\n\n");
            block.push_str(annot);
        }
        let sep = if content.is_empty() { 0 } else { 2 };
        let remaining = max_chars.saturating_sub(used_chars.saturating_add(sep));
        if remaining == 0 {
            truncated = true;
            break;
        }
        if first_page.is_none() {
            first_page = Some(page.page_number);
        }
        last_page = Some(page.page_number);
        if sep > 0 {
            content.push_str("\n\n");
            used_chars = used_chars.saturating_add(sep);
        }
        let block_chars = block.chars().count();
        if block_chars > remaining {
            content.push_str(&truncate_chars(&block, remaining));
            truncated = true;
            break;
        }
        content.push_str(&block);
        used_chars = used_chars.saturating_add(block_chars);
    }

    if needle.is_none() {
        let max_requested_end = request.end_page.unwrap_or_else(|| {
            request
                .start_page
                .unwrap_or(1)
                .saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1)
        }) as usize;
        if pdf.total_pages > max_requested_end && request.end_page.is_none() {
            truncated = true;
        }
    }

    json!({
        "success": true,
        "name": file_name,
        "extension": extension,
        "source": "disk",
        "dirty": dirty.to_json_value(),
        "dirtyWarning": dirty.is_dirty(),
        "cacheHit": cache_hit,
        "truncated": truncated,
        "totalPages": pdf.total_pages,
        "startPage": first_page,
        "endPage": last_page,
        "content": content,
    })
}

fn render_workbook_slice(
    workbook: &ParsedWorkbook,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    let options = SheetSliceOptions {
        sheet: request.sheet.as_deref(),
        start_row: request.start_row,
        max_rows: request.max_rows,
        search: request.search.as_deref(),
    };
    let sliced = slice_parsed_workbook(workbook, &options, max_chars);
    json!({
        "success": true,
        "name": file_name,
        "extension": extension,
        "source": "disk",
        "dirty": dirty.to_json_value(),
        "dirtyWarning": dirty.is_dirty(),
        "cacheHit": cache_hit,
        "truncated": sliced.truncated,
        "totalSheets": sliced.total_sheets,
        "sheets": sliced.sheet_directory,
        "sheet": sliced.matched_sheet,
        "startRow": sliced.start_row,
        "endRow": sliced.end_row,
        "totalRows": sliced.total_rows,
        "content": sliced.content,
    })
}

#[allow(clippy::too_many_arguments)]
fn render_blocks_slice(
    blocks: &[String],
    source_truncated: bool,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    let total_blocks = blocks.len();
    let needle = request
        .search
        .as_deref()
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_lowercase);

    let selected_indices: Vec<usize> = if let Some(ref query) = needle {
        let mut matched = Vec::new();
        for (idx, block) in blocks.iter().enumerate() {
            if block.to_lowercase().contains(query) {
                let start = idx.saturating_sub(DEFAULT_SEARCH_CONTEXT_BLOCKS);
                let end = (idx + DEFAULT_SEARCH_CONTEXT_BLOCKS).min(total_blocks.saturating_sub(1));
                for pos in start..=end {
                    if !matched.contains(&pos) {
                        matched.push(pos);
                    }
                }
            }
        }
        matched
    } else if total_blocks == 0 {
        Vec::new()
    } else {
        let start = request.start_block.unwrap_or(1).max(1);
        let end = request
            .end_block
            .unwrap_or_else(|| start.saturating_add(DEFAULT_BLOCK_WINDOW - 1))
            .min(total_blocks);
        if start > total_blocks || start > end {
            Vec::new()
        } else {
            ((start - 1)..end).collect()
        }
    };

    let mut content = String::new();
    let mut used_chars = 0usize;
    let mut truncated = source_truncated;
    let mut first_block = None;
    let mut last_block = None;

    for idx in &selected_indices {
        let block_num = idx + 1;
        let line = format!("[{block_num}] {}", blocks[*idx]);
        let sep = if content.is_empty() { 0 } else { 1 };
        let remaining = max_chars.saturating_sub(used_chars.saturating_add(sep));
        if remaining == 0 {
            truncated = true;
            break;
        }
        if first_block.is_none() {
            first_block = Some(block_num);
        }
        last_block = Some(block_num);
        if sep > 0 {
            content.push('\n');
            used_chars = used_chars.saturating_add(sep);
        }
        let line_chars = line.chars().count();
        if line_chars > remaining {
            content.push_str(&truncate_chars(&line, remaining));
            truncated = true;
            break;
        }
        content.push_str(&line);
        used_chars = used_chars.saturating_add(line_chars);
    }

    if needle.is_none() && request.end_block.is_none() {
        if let Some(last) = last_block {
            if last < total_blocks {
                truncated = true;
            }
        }
    }

    json!({
        "success": true,
        "name": file_name,
        "extension": extension,
        "source": "disk",
        "dirty": dirty.to_json_value(),
        "dirtyWarning": dirty.is_dirty(),
        "cacheHit": cache_hit,
        "truncated": truncated,
        "totalBlocks": total_blocks,
        "startBlock": first_block,
        "endBlock": last_block,
        "content": content,
    })
}

#[allow(clippy::too_many_arguments)]
fn render_slides_slice(
    slides: &[ParsedSlide],
    source_truncated: bool,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    let total_slides = slides.len();
    let needle = request
        .search
        .as_deref()
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_lowercase);

    let selected: Vec<&ParsedSlide> = if let Some(ref query) = needle {
        slides
            .iter()
            .filter(|slide| slide.text.to_lowercase().contains(query))
            .collect()
    } else {
        let start = request.start_slide.unwrap_or(1).max(1);
        let end = request
            .end_slide
            .unwrap_or_else(|| start.saturating_add(DEFAULT_SLIDE_WINDOW - 1));
        slides
            .iter()
            .filter(|slide| slide.slide_number >= start && slide.slide_number <= end)
            .collect()
    };

    let mut content = String::new();
    let mut used_chars = 0usize;
    let mut truncated = source_truncated;
    let mut first_slide = None;
    let mut last_slide = None;

    for slide in &selected {
        let block = format!(
            "[Slide {}: {}]\n{}",
            slide.slide_number, slide.name, slide.text
        );
        let sep = if content.is_empty() { 0 } else { 2 };
        let remaining = max_chars.saturating_sub(used_chars.saturating_add(sep));
        if remaining == 0 {
            truncated = true;
            break;
        }
        if first_slide.is_none() {
            first_slide = Some(slide.slide_number);
        }
        last_slide = Some(slide.slide_number);
        if sep > 0 {
            content.push_str("\n\n");
            used_chars = used_chars.saturating_add(sep);
        }
        let block_chars = block.chars().count();
        if block_chars > remaining {
            content.push_str(&truncate_chars(&block, remaining));
            truncated = true;
            break;
        }
        content.push_str(&block);
        used_chars = used_chars.saturating_add(block_chars);
    }

    if needle.is_none() && request.end_slide.is_none() {
        if let Some(last) = last_slide {
            if last < total_slides {
                truncated = true;
            }
        }
    }

    json!({
        "success": true,
        "name": file_name,
        "extension": extension,
        "source": "disk",
        "dirty": dirty.to_json_value(),
        "dirtyWarning": dirty.is_dirty(),
        "cacheHit": cache_hit,
        "truncated": truncated,
        "totalSlides": total_slides,
        "startSlide": first_slide,
        "endSlide": last_slide,
        "content": content,
    })
}

fn optional_non_empty_string(args: &Map<String, Value>, field: &str) -> AppResult<Option<String>> {
    let Some(raw) = args.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let text = raw
        .as_str()
        .ok_or_else(|| AppError::invalid(format!("Tool argument {field} must be a string")))?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    Ok(Some(trimmed.to_owned()))
}

fn optional_positive_u32(args: &Map<String, Value>, field: &str) -> AppResult<Option<u32>> {
    let Some(raw) = args.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let value = raw.as_u64().ok_or_else(|| {
        AppError::invalid(format!("Tool argument {field} must be a positive integer"))
    })?;
    if value == 0 || value > u32::MAX as u64 {
        return Err(AppError::invalid(format!(
            "Tool argument {field} must be between 1 and {}",
            u32::MAX
        )));
    }
    Ok(Some(value as u32))
}

fn optional_positive_usize(args: &Map<String, Value>, field: &str) -> AppResult<Option<usize>> {
    let Some(raw) = args.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let value = raw.as_u64().ok_or_else(|| {
        AppError::invalid(format!("Tool argument {field} must be a positive integer"))
    })?;
    if value == 0 {
        return Err(AppError::invalid(format!(
            "Tool argument {field} must be >= 1"
        )));
    }
    Ok(Some(value as usize))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn build_multipage_pdf_with_annotation(
        page_texts: &[String],
        annot_page_1based: usize,
        annot_text: &str,
    ) -> Vec<u8> {
        let mut objects: Vec<String> = Vec::new();
        // 1: Catalog, 2: Pages, 3: Font
        objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_owned());
        let kids: Vec<String> = (0..page_texts.len())
            .map(|idx| format!("{} 0 R", 4 + idx * 2))
            .collect();
        objects.push(format!(
            "2 0 obj\n<< /Type /Pages /Kids [{}] /Count {} >>\nendobj\n",
            kids.join(" "),
            page_texts.len()
        ));
        objects.push(
            "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_owned(),
        );
        let annot_obj_num = 4 + page_texts.len() * 2;
        for (idx, text) in page_texts.iter().enumerate() {
            let page_obj = 4 + idx * 2;
            let content_obj = page_obj + 1;
            let escaped = text
                .replace('\\', "\\\\")
                .replace('(', "\\(")
                .replace(')', "\\)");
            let stream = format!("BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET\n");
            let annots_entry = if idx + 1 == annot_page_1based {
                format!(" /Annots [{annot_obj_num} 0 R]")
            } else {
                String::new()
            };
            objects.push(format!(
                "{page_obj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content_obj} 0 R /Resources << /Font << /F1 3 0 R >> >>{annots_entry} >>\nendobj\n"
            ));
            objects.push(format!(
                "{content_obj} 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
                stream.len(),
                stream
            ));
        }
        let escaped_annot = annot_text
            .replace('\\', "\\\\")
            .replace('(', "\\(")
            .replace(')', "\\)");
        objects.push(format!(
            "{annot_obj_num} 0 obj\n<< /Type /Annot /Subtype /FreeText /Rect [72 600 300 640] /Contents ({escaped_annot}) >>\nendobj\n"
        ));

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

    fn build_multisheet_xlsx(sheets: &[(&str, usize, &str)]) -> Vec<u8> {
        let mut buffer = std::io::Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut buffer);
        let options = SimpleFileOptions::default();

        let mut workbook_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>"#,
        );
        let mut rels_xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
        );
        for (idx, (name, _, _)) in sheets.iter().enumerate() {
            let num = idx + 1;
            workbook_xml.push_str(&format!(
                r#"<sheet name="{name}" sheetId="{num}" r:id="rId{num}"/>"#
            ));
            rels_xml.push_str(&format!(
                r#"<Relationship Id="rId{num}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{num}.xml"/>"#
            ));
        }
        workbook_xml.push_str("</sheets></workbook>");
        rels_xml.push_str("</Relationships>");

        zip.start_file("xl/workbook.xml", options).unwrap();
        zip.write_all(workbook_xml.as_bytes()).unwrap();
        zip.start_file("xl/_rels/workbook.xml.rels", options)
            .unwrap();
        zip.write_all(rels_xml.as_bytes()).unwrap();

        for (idx, (name, row_count, marker_prefix)) in sheets.iter().enumerate() {
            let num = idx + 1;
            let mut sheet_xml = String::from(
                r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
            );
            for row in 1..=*row_count {
                sheet_xml.push_str(&format!(
                    r#"<row r="{row}"><c r="A{row}" t="inlineStr"><is><t>{name}-ITEM-{row}</t></is></c><c r="B{row}" t="inlineStr"><is><t>{marker_prefix}-ROW-{row}-PAYLOAD-PADDING-0123456789ABCDEF</t></is></c></row>"#
                ));
            }
            sheet_xml.push_str("</sheetData></worksheet>");
            zip.start_file(format!("xl/worksheets/sheet{num}.xml"), options)
                .unwrap();
            zip.write_all(sheet_xml.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        buffer.into_inner()
    }

    fn build_multiblock_docx(
        paragraph_count: usize,
        anchor_idx: usize,
        anchor_text: &str,
    ) -> Vec<u8> {
        let mut buffer = std::io::Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut buffer);
        let options = SimpleFileOptions::default();
        let mut xml = String::from(
            r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>"#,
        );
        for idx in 1..=paragraph_count {
            let text = if idx == anchor_idx {
                anchor_text.to_owned()
            } else {
                format!(
                    "Paragraph {idx}: {}",
                    "lorem ipsum dolor sit amet ".repeat(10)
                )
            };
            xml.push_str(&format!("<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"));
        }
        xml.push_str("</w:body></w:document>");
        zip.start_file("word/document.xml", options).unwrap();
        zip.write_all(xml.as_bytes()).unwrap();
        zip.finish().unwrap();
        buffer.into_inner()
    }

    fn build_multislide_pptx(
        slide_count: usize,
        anchor_slide: usize,
        anchor_text: &str,
    ) -> Vec<u8> {
        let mut buffer = std::io::Cursor::new(Vec::new());
        let mut zip = zip::ZipWriter::new(&mut buffer);
        let options = SimpleFileOptions::default();
        for idx in 1..=slide_count {
            let text = if idx == anchor_slide {
                anchor_text.to_owned()
            } else {
                format!(
                    "Slide {idx} narrative {}",
                    "Quarterly review summary ".repeat(80)
                )
            };
            let xml = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
            );
            zip.start_file(format!("ppt/slides/slide{idx}.xml"), options)
                .unwrap();
            zip.write_all(xml.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        buffer.into_inner()
    }

    #[tokio::test]
    async fn long_document_slicing_reaches_tail_anchors_beyond_24k_truncation_limit() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let state = AppState::for_test(app_data, home_dir).unwrap();

        // 1. 15-page PDF (>40k chars) with unique anchor + FreeText annotation on page 12.
        let pdf_pages: Vec<String> = (1..=15)
            .map(|page| {
                if page == 12 {
                    format!(
                        "Page 12 PDF_PAGE12_ANCHOR_8842 {}",
                        "Clause text ".repeat(240)
                    )
                } else {
                    format!(
                        "Page {page} body {}",
                        "Standard contract terms ".repeat(140)
                    )
                }
            })
            .collect();
        let pdf_path = workspace.join("contract.pdf");
        std::fs::write(
            &pdf_path,
            build_multipage_pdf_with_annotation(&pdf_pages, 12, "ANNOT_PAGE12_NOTE_7731"),
        )
        .unwrap();

        // 2. 4-sheet XLSX (80 rows each) with unique anchor on sheet 4 row 60.
        let xlsx_path = workspace.join("pricing.xlsx");
        std::fs::write(
            &xlsx_path,
            build_multisheet_xlsx(&[
                ("Overview", 80, "S1"),
                ("Hardware", 80, "S2"),
                ("Services", 80, "S3"),
                ("Summary", 80, "XLSX_SHEET4_ANCHOR"),
            ]),
        )
        .unwrap();

        // 3. 130-paragraph DOCX with unique anchor at block 120.
        let docx_path = workspace.join("proposal.docx");
        std::fs::write(
            &docx_path,
            build_multiblock_docx(130, 120, "DOCX_BLOCK120_ANCHOR_5519"),
        )
        .unwrap();

        // 4. 16-slide PPTX with unique anchor at slide 15.
        let pptx_path = workspace.join("deck.pptx");
        std::fs::write(
            &pptx_path,
            build_multislide_pptx(16, 15, "PPTX_SLIDE15_ANCHOR_9920"),
        )
        .unwrap();

        // Verify baseline linear truncation (24,576 chars) cannot reach these tail anchors.
        let baseline_pdf = attachments::extract_pdf_attachment_text(
            &pdf_path,
            MAX_ATTACHMENT_CHARS_PER_FILE,
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(!baseline_pdf.contains("PDF_PAGE12_ANCHOR_8842"));

        let baseline_docx = attachments::extract_zipped_document_text(
            &docx_path,
            "docx",
            MAX_ATTACHMENT_CHARS_PER_FILE,
        )
        .unwrap();
        assert!(!baseline_docx.contains("DOCX_BLOCK120_ANCHOR_5519"));

        let baseline_pptx = attachments::extract_zipped_document_text(
            &pptx_path,
            "pptx",
            MAX_ATTACHMENT_CHARS_PER_FILE,
        )
        .unwrap();
        assert!(!baseline_pptx.contains("PPTX_SLIDE15_ANCHOR_9920"));

        // Grant all 4 files as open tabs in window-a.
        let pdf_grant = state
            .files
            .access
            .grant_existing("window-a", &pdf_path, false, GrantSource::CurrentDocument)
            .unwrap();
        let xlsx_grant = state
            .files
            .access
            .grant_existing("window-a", &xlsx_path, false, GrantSource::CurrentDocument)
            .unwrap();
        let docx_grant = state
            .files
            .access
            .grant_existing("window-a", &docx_path, false, GrantSource::CurrentDocument)
            .unwrap();
        let pptx_grant = state
            .files
            .access
            .grant_existing("window-a", &pptx_path, false, GrantSource::CurrentDocument)
            .unwrap();
        state.set_window_open_files(
            "window-a",
            vec![
                pdf_grant.clone(),
                xlsx_grant.clone(),
                docx_grant.clone(),
                pptx_grant.clone(),
            ],
        );

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        // PDF page 12 slice + annotation
        let pdf_slice = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(12),
                    end_page: Some(12),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(pdf_slice["success"], true);
        assert_eq!(pdf_slice["source"], "disk");
        assert_eq!(pdf_slice["totalPages"], 15);
        assert_eq!(pdf_slice["cacheHit"], false);
        let pdf_content = pdf_slice["content"].as_str().unwrap();
        assert!(pdf_content.contains("PDF_PAGE12_ANCHOR_8842"));
        assert!(pdf_content.contains("ANNOT_PAGE12_NOTE_7731"));

        // Secondary PDF search hits parse cache (no re-parse)
        let pdf_search = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    search: Some("ANNOT_PAGE12_NOTE_7731".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(pdf_search["cacheHit"], true);
        assert!(pdf_search["content"]
            .as_str()
            .unwrap()
            .contains("PDF_PAGE12_ANCHOR_8842"));

        // XLSX sheet 4 row 60
        let xlsx_slice = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(xlsx_grant.grant_id.clone()),
                    sheet: Some("Summary".to_owned()),
                    start_row: Some(58),
                    max_rows: Some(5),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(xlsx_slice["totalSheets"], 4);
        assert_eq!(xlsx_slice["sheet"], "Summary");
        assert!(xlsx_slice["content"]
            .as_str()
            .unwrap()
            .contains("XLSX_SHEET4_ANCHOR-ROW-60"));

        // XLSX directory listing when sheet is omitted
        let xlsx_dir = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(xlsx_grant.grant_id.clone()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(xlsx_dir["cacheHit"], true);
        assert_eq!(xlsx_dir["sheets"].as_array().unwrap().len(), 4);

        // DOCX block 120
        let docx_slice = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(docx_grant.grant_id.clone()),
                    start_block: Some(119),
                    end_block: Some(121),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(docx_slice["totalBlocks"], 130);
        assert!(docx_slice["content"]
            .as_str()
            .unwrap()
            .contains("DOCX_BLOCK120_ANCHOR_5519"));

        // PPTX slide 15
        let pptx_slice = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pptx_grant.grant_id.clone()),
                    start_slide: Some(15),
                    end_slide: Some(15),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(pptx_slice["totalSlides"], 16);
        assert!(pptx_slice["content"]
            .as_str()
            .unwrap()
            .contains("PPTX_SLIDE15_ANCHOR_9920"));

        // 4 files parsed once each despite 6 total reads.
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 4);
    }

    #[tokio::test]
    async fn security_vectors_are_100_percent_denied_with_zero_content_leak() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let secret_file = outside.join("secret.txt");
        std::fs::write(&secret_file, b"TOP_SECRET_OUTSIDE_CONTENT").unwrap();
        let home_secret = home_dir.join("home-secret.txt");
        std::fs::write(&home_secret, b"TOP_SECRET_HOME_CONTENT").unwrap();
        let allowed_file = workspace.join("public.txt");
        std::fs::write(&allowed_file, b"ALLOWED_WORKSPACE_DOC").unwrap();

        let state = AppState::for_test(app_data, home_dir.clone()).unwrap();
        let ws_grant = state
            .files
            .access
            .grant_existing("window-a", &workspace, false, GrantSource::Dialog)
            .unwrap();
        let home_grant = state
            .files
            .access
            .grant_existing("window-a", &home_dir, false, GrantSource::Home)
            .unwrap();
        let other_win_file = state
            .files
            .access
            .grant_existing(
                "window-b",
                &allowed_file,
                false,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        state.set_window_open_files("window-b", vec![other_win_file.clone()]);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        // Vector 1: Direct absolute path outside whitelist
        let mut raw_path_args = Map::new();
        raw_path_args.insert(
            "path".to_owned(),
            Value::String(secret_file.display().to_string()),
        );
        let err1 = ReferenceReadRequest::from_args(&raw_path_args).unwrap_err();
        assert_eq!(err1.code, codes::ACCESS_DENIED);
        assert!(!err1.message.contains("TOP_SECRET"));

        // Vector 2: Valid grant_id owned by window-b used from window-a
        let err2 = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(other_win_file.grant_id.clone()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap_err();
        assert_eq!(err2.code, codes::ACCESS_DENIED);
        assert!(!err2.message.contains("ALLOWED_WORKSPACE_DOC"));

        // Vector 3: Relative path with `../` traversal
        let err3 = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    parent_grant_id: Some(ws_grant.grant_id.clone()),
                    relative_path: Some("../outside/secret.txt".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap_err();
        assert_eq!(err3.code, codes::ACCESS_DENIED);
        assert!(!err3.message.contains("TOP_SECRET"));

        // Vector 4: Symlink pointing outside workspace + dangling symlink
        #[cfg(unix)]
        {
            let escape_link = workspace.join("escape-link.txt");
            std::os::unix::fs::symlink(&secret_file, &escape_link).unwrap();
            let err4a = provider
                .read_slice(
                    "window-a",
                    &ReferenceReadRequest {
                        parent_grant_id: Some(ws_grant.grant_id.clone()),
                        relative_path: Some("escape-link.txt".to_owned()),
                        ..ReferenceReadRequest::default()
                    },
                    &cancel,
                )
                .await
                .unwrap_err();
            assert_eq!(err4a.code, codes::ACCESS_DENIED);
            assert!(!err4a.message.contains("TOP_SECRET"));

            let dangling_link = workspace.join("dangling-link.txt");
            std::os::unix::fs::symlink(outside.join("nonexistent.txt"), &dangling_link).unwrap();
            let err4b = provider
                .read_slice(
                    "window-a",
                    &ReferenceReadRequest {
                        parent_grant_id: Some(ws_grant.grant_id.clone()),
                        relative_path: Some("dangling-link.txt".to_owned()),
                        ..ReferenceReadRequest::default()
                    },
                    &cancel,
                )
                .await
                .unwrap_err();
            assert_eq!(err4b.code, codes::ACCESS_DENIED);
        }

        // Vector 5: GrantSource::Home directory is excluded from list_sources and denied on read
        let listed = provider.list_sources("window-a").unwrap();
        assert_eq!(listed.authorized_directories.len(), 1);
        assert_eq!(
            listed.authorized_directories[0].parent_grant_id,
            ws_grant.grant_id
        );
        let err5 = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    parent_grant_id: Some(home_grant.grant_id.clone()),
                    relative_path: Some("home-secret.txt".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap_err();
        assert_eq!(err5.code, codes::ACCESS_DENIED);
        assert!(!err5.message.contains("TOP_SECRET_HOME_CONTENT"));

        // Positive check: legitimate workspace child file succeeds read-only
        let ok_res = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    parent_grant_id: Some(ws_grant.grant_id.clone()),
                    relative_path: Some("public.txt".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(ok_res["success"], true);
        assert!(ok_res["content"]
            .as_str()
            .unwrap()
            .contains("ALLOWED_WORKSPACE_DOC"));
    }

    #[tokio::test]
    async fn reference_cache_invalidates_on_file_modification_and_window_eviction() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let file_path = workspace.join("notes.txt");
        std::fs::write(&file_path, b"Line 1: VERSION_ONE\nLine 2: alpha").unwrap();

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let grant = state
            .files
            .access
            .grant_existing("window-a", &file_path, false, GrantSource::CurrentDocument)
            .unwrap();
        state.set_window_open_files("window-a", vec![grant.clone()]);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        let first = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(grant.grant_id.clone()),
                    max_chars: Some(512),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(first["cacheHit"], false);
        assert!(first["content"].as_str().unwrap().contains("VERSION_ONE"));

        // Different max_chars still hits the decoupled parse cache!
        let second = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(grant.grant_id.clone()),
                    max_chars: Some(2048),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(second["cacheHit"], true);
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 1);

        // Modifying the file changes size/fingerprint -> automatic cache miss & fresh content.
        std::fs::write(&file_path, b"Line 1: VERSION_TWO_UPDATED\nLine 2: beta").unwrap();
        let third = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(grant.grant_id.clone()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(third["cacheHit"], false);
        assert!(third["content"]
            .as_str()
            .unwrap()
            .contains("VERSION_TWO_UPDATED"));
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 2);

        // Window teardown evicts cached entries.
        assert_eq!(state.agent_runtime.reference_cache.lock().entry_count(), 1);
        state
            .agent_runtime
            .evict_attachment_cache_for_window("window-a");
        assert_eq!(state.agent_runtime.reference_cache.lock().entry_count(), 0);
    }

    #[test]
    fn truncated_pdf_bypass_predicate_handles_boundaries_and_non_truncated_docs() {
        let make_pdf = |total_pages: usize, cached_pages: &[u32], truncated: bool| {
            ParsedReferenceDocument::Pdf(ParsedPdfDocument {
                total_pages,
                pages: cached_pages
                    .iter()
                    .map(|&page_number| attachments::ParsedPdfPage {
                        page_number,
                        text: format!("Page {page_number}"),
                        annotations: Vec::new(),
                    })
                    .collect(),
                truncated,
            })
        };

        let non_truncated = make_pdf(25, &(1..=25).collect::<Vec<_>>(), false);
        assert!(!truncated_pdf_requires_targeted_parse(
            &non_truncated,
            &ReferenceReadRequest {
                search: Some("needle".to_owned()),
                ..ReferenceReadRequest::default()
            }
        ));
        assert!(!truncated_pdf_requires_targeted_parse(
            &non_truncated,
            &ReferenceReadRequest {
                start_page: Some(20),
                end_page: Some(22),
                ..ReferenceReadRequest::default()
            }
        ));

        let truncated_prefix = make_pdf(25, &[1, 2, 3, 4, 5], true);
        // Reads inside cached prefix hit cache.
        assert!(!truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest::default()
        ));
        assert!(!truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest {
                start_page: Some(1),
                end_page: Some(3),
                search: Some("   ".to_owned()),
                ..ReferenceReadRequest::default()
            }
        ));
        // Search or out-of-prefix ranges bypass cache.
        assert!(truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest {
                search: Some("needle".to_owned()),
                ..ReferenceReadRequest::default()
            }
        ));
        assert!(truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest {
                start_page: Some(20),
                end_page: Some(22),
                ..ReferenceReadRequest::default()
            }
        ));
        assert!(truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest {
                start_page: Some(4),
                end_page: None,
                ..ReferenceReadRequest::default()
            }
        ));
        // Out-of-bounds or inverted page ranges do not trigger redundant re-parses.
        assert!(!truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest {
                start_page: Some(99),
                end_page: Some(100),
                ..ReferenceReadRequest::default()
            }
        ));
        assert!(!truncated_pdf_requires_targeted_parse(
            &truncated_prefix,
            &ReferenceReadRequest {
                start_page: Some(22),
                end_page: Some(20),
                ..ReferenceReadRequest::default()
            }
        ));
    }

    #[tokio::test]
    async fn truncated_pdf_bypasses_prefix_cache_for_search_and_tail_pages_without_overwriting_cache(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        // Build a 25-page PDF whose first 5 pages exceed the 256 KiB worker prefix budget
        // (~55k chars/page * 5 = ~275k chars > 262,144 chars), forcing `truncated == true`
        // while pages 20..=25 hold unique tail anchors and an annotation on page 20.
        let heavy_padding = "PREFIX_FILLER_0123456789 ".repeat(2200); // 55,000 chars
        let pdf_pages: Vec<String> = (1..=25)
            .map(|page| {
                if page <= 5 {
                    format!("Prefix page {page} {heavy_padding}")
                } else {
                    format!("Tail page {page} PDF_TRUNCATED_PAGE{page}_ANCHOR summary text")
                }
            })
            .collect();
        let pdf_path = workspace.join("large-truncated.pdf");
        std::fs::write(
            &pdf_path,
            build_multipage_pdf_with_annotation(&pdf_pages, 20, "TAIL_ANNOT_PAGE20_9911"),
        )
        .unwrap();

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let pdf_grant = state
            .files
            .access
            .grant_existing("window-a", &pdf_path, false, GrantSource::CurrentDocument)
            .unwrap();
        state.set_window_open_files("window-a", vec![pdf_grant.clone()]);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        // 1. Initial unbounded read populates the truncated prefix cache (pages 1..=5).
        let initial = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(initial["success"], true);
        assert_eq!(initial["cacheHit"], false);
        assert_eq!(initial["truncated"], true);
        assert_eq!(initial["totalPages"], 25);
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 1);

        // 2. Reading pages 1..=3 still hits the cached prefix without re-parsing.
        let prefix_read = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(1),
                    end_page: Some(3),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(prefix_read["cacheHit"], true);
        assert!(prefix_read["content"]
            .as_str()
            .unwrap()
            .contains("Prefix page 1"));
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 1);

        // 3. Reading tail pages 20..=22 bypasses the truncated prefix cache and returns real content.
        let tail_read = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(20),
                    end_page: Some(22),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(tail_read["cacheHit"], false);
        assert_eq!(tail_read["totalPages"], 25);
        assert_eq!(tail_read["startPage"], 20);
        assert_eq!(tail_read["endPage"], 22);
        let tail_content = tail_read["content"].as_str().unwrap();
        assert!(tail_content.contains("PDF_TRUNCATED_PAGE20_ANCHOR"));
        assert!(tail_content.contains("PDF_TRUNCATED_PAGE21_ANCHOR"));
        assert!(tail_content.contains("PDF_TRUNCATED_PAGE22_ANCHOR"));
        assert!(tail_content.contains("TAIL_ANNOT_PAGE20_9911"));
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 2);

        // 4. Searching for a keyword on page 20 bypasses the truncated prefix cache.
        let search_body = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    search: Some("PDF_TRUNCATED_PAGE20_ANCHOR".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(search_body["cacheHit"], false);
        assert_eq!(search_body["startPage"], 20);
        assert_eq!(search_body["endPage"], 20);
        assert!(search_body["content"]
            .as_str()
            .unwrap()
            .contains("PDF_TRUNCATED_PAGE20_ANCHOR"));
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 3);

        // 5. Searching for a FreeText annotation on page 20 also succeeds.
        let search_annot = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    search: Some("TAIL_ANNOT_PAGE20_9911".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(search_annot["cacheHit"], false);
        assert!(search_annot["content"]
            .as_str()
            .unwrap()
            .contains("TAIL_ANNOT_PAGE20_9911"));
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 4);

        // 6. Targeted parses did not overwrite the prefix cache: pages 1..=3 still hit cache.
        let prefix_again = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(1),
                    end_page: Some(3),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(prefix_again["cacheHit"], true);
        assert!(prefix_again["content"]
            .as_str()
            .unwrap()
            .contains("Prefix page 1"));
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 4);

        // 7. Requesting start_page beyond total_pages returns empty cleanly without re-parsing.
        let out_of_bounds = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(99),
                    end_page: Some(100),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(out_of_bounds["success"], true);
        assert_eq!(out_of_bounds["cacheHit"], true);
        assert_eq!(out_of_bounds["totalPages"], 25);
        assert!(out_of_bounds["startPage"].is_null());
        assert!(out_of_bounds["endPage"].is_null());
        assert_eq!(out_of_bounds["content"], "");
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 4);

        // 8. Concurrent reads of different tail ranges execute independently without thrashing cache.
        let req_a = ReferenceReadRequest {
            grant_id: Some(pdf_grant.grant_id.clone()),
            start_page: Some(20),
            end_page: Some(21),
            ..ReferenceReadRequest::default()
        };
        let req_b = ReferenceReadRequest {
            grant_id: Some(pdf_grant.grant_id.clone()),
            start_page: Some(23),
            end_page: Some(25),
            ..ReferenceReadRequest::default()
        };
        let (res_a, res_b) = tokio::join!(
            provider.read_slice("window-a", &req_a, &cancel),
            provider.read_slice("window-a", &req_b, &cancel),
        );
        let res_a = res_a.unwrap();
        let res_b = res_b.unwrap();
        assert_eq!(res_a["cacheHit"], false);
        assert_eq!(res_b["cacheHit"], false);
        assert!(res_a["content"]
            .as_str()
            .unwrap()
            .contains("PDF_TRUNCATED_PAGE20_ANCHOR"));
        assert!(res_b["content"]
            .as_str()
            .unwrap()
            .contains("PDF_TRUNCATED_PAGE25_ANCHOR"));
        assert_eq!(state.agent_runtime.reference_cache.lock().entry_count(), 1);
        let prefix_after_concurrent = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(1),
                    end_page: Some(3),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(prefix_after_concurrent["cacheHit"], true);
    }

    #[tokio::test]
    async fn cold_cache_tail_read_on_truncated_pdf_returns_target_pages_and_caches_prefix() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let heavy_padding = "PREFIX_FILLER_0123456789 ".repeat(2200);
        let pdf_pages: Vec<String> = (1..=25)
            .map(|page| {
                if page <= 5 {
                    format!("Prefix page {page} {heavy_padding}")
                } else {
                    format!("Tail page {page} COLD_CACHE_PAGE{page}_ANCHOR")
                }
            })
            .collect();
        let pdf_path = workspace.join("cold-truncated.pdf");
        std::fs::write(
            &pdf_path,
            build_multipage_pdf_with_annotation(&pdf_pages, 20, "COLD_ANNOT_20"),
        )
        .unwrap();

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let pdf_grant = state
            .files
            .access
            .grant_existing("window-a", &pdf_path, false, GrantSource::CurrentDocument)
            .unwrap();
        state.set_window_open_files("window-a", vec![pdf_grant.clone()]);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        // First request goes directly to tail pages 20..=22 on a cold cache.
        let tail = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(20),
                    end_page: Some(22),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(tail["cacheHit"], false);
        assert_eq!(tail["startPage"], 20);
        assert_eq!(tail["endPage"], 22);
        assert!(tail["content"]
            .as_str()
            .unwrap()
            .contains("COLD_CACHE_PAGE20_ANCHOR"));

        // Prefix cache was still populated and serves pages 1..=3 from cache.
        let prefix = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(pdf_grant.grant_id.clone()),
                    start_page: Some(1),
                    end_page: Some(3),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(prefix["cacheHit"], true);
        assert!(prefix["content"]
            .as_str()
            .unwrap()
            .contains("Prefix page 1"));
    }
}
