use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    io::{BufRead, BufReader},
    path::{Component, Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::UNIX_EPOCH,
};

use serde_json::{json, Map, Value};
use tauri::{Manager, WebviewWindow};
use tokio_util::sync::CancellationToken;

use crate::{
    documents::index::NodeLocator,
    error::{codes, AppError, AppResult},
    files::{access::GrantSource, ensure_file_can_be_opened, models::GrantedPath, FileServices},
    state::{AppState, UnsavedOpenTab},
};

use super::{
    attachments::{
        self, await_attachment_extraction, extract_docx_blocks_range, extract_ods_workbook_range,
        extract_pptx_slides_range, extract_xlsx_workbook_range, file_fingerprint,
        is_known_binary_extension, looks_like_text, ParsedPdfDocument, ParsedPdfPage,
        RangedBlocksResult, RangedSlidesResult, SheetSliceOptions, SlicedWorkbookResult,
    },
    pdf_worker::{self, MAX_PDF_PAGES_PER_WORKER_CALL},
    provider,
    reference_index_adapter::{self, DocumentIndexReadOnlyAdapter},
    truncate_chars, AgentRuntime, ParsedToolCall, MAX_ATTACHMENT_CHARS_PER_FILE,
    MAX_ATTACHMENT_FILE_BYTES,
};

pub(super) const MAX_REFERENCE_READ_CHARS: usize = MAX_ATTACHMENT_CHARS_PER_FILE;
const MAX_FULL_CACHE_TEXT_BYTES: u64 = 512 * 1024;
const MAX_REFERENCE_CACHE_ENTRIES: usize = 32;
const MAX_REFERENCE_CACHE_BYTES: usize = 16 * 1024 * 1024;
pub(super) const DEFAULT_PAGE_WINDOW: usize = 5;
pub(super) const DEFAULT_BLOCK_WINDOW: usize = 50;
pub(super) const DEFAULT_SEARCH_CONTEXT_BLOCKS: usize = 2;
const DEFAULT_LIST_MAX_DEPTH: usize = 2;
const MAX_LIST_MAX_DEPTH: usize = 4;
const DEFAULT_LIST_MAX_ENTRIES: usize = 100;
const MAX_LIST_MAX_ENTRIES: usize = 200;
const DEFAULT_SEARCH_MAX_RESULTS: usize = 20;
const MAX_SEARCH_MAX_RESULTS: usize = 50;
const DEFAULT_SEARCH_MAX_FILES: usize = 20;
const MAX_SEARCH_MAX_FILES: usize = 50;
const SKIPPED_WORKSPACE_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "__pycache__",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
];

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ReferenceCacheKey {
    owner: String,
    canonical_path_key: String,
    file_size: u64,
    modified_nanos: u128,
    range_key: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) enum ParsedReferenceDocument {
    Pdf(ParsedPdfDocument),
    Blocks {
        blocks: Vec<String>,
        truncated: bool,
    },
}

impl ParsedReferenceDocument {
    fn is_truncated(&self) -> bool {
        match self {
            Self::Pdf(doc) => doc.truncated,
            Self::Blocks { truncated, .. } => *truncated,
        }
    }

    fn estimated_bytes(&self) -> usize {
        match self {
            Self::Pdf(doc) => doc
                .pages
                .iter()
                .map(|page| {
                    page.text.len() + page.annotations.iter().map(String::len).sum::<usize>() + 32
                })
                .sum(),
            Self::Blocks { blocks, .. } => blocks.iter().map(|block| block.len() + 24).sum(),
        }
    }
}

struct CachedParsedDocument {
    doc: Arc<ParsedReferenceDocument>,
    approx_bytes: usize,
    used_seq: u64,
}

/// Hierarchical parsed-document cache keyed strictly by
/// `(owner, canonical_path_key, file_size, modified_nanos, range_key)`.
///
/// Decoupled from truncation budgets and slice parameters so subsequent range
/// or keyword queries against the same unchanged file slice directly from the
/// cached structured representation without re-parsing ZIP/XML or respawning
/// `pdf_worker`. Truncated parses are never cached under `range_key: None`.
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
        // Never poison the full-document cache slot (`range_key: None`) with a truncated parse.
        if key.range_key.is_none() && doc.is_truncated() {
            return;
        }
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
                    && (existing.file_size != key.file_size
                        || existing.modified_nanos != key.modified_nanos)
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
    pub(super) fn to_json_value(self) -> Value {
        match self {
            Self::True => Value::Bool(true),
            Self::False => Value::Bool(false),
            Self::Unknown => Value::String("unknown".to_owned()),
        }
    }

    pub(super) fn is_dirty(self) -> bool {
        matches!(self, Self::True)
    }

    fn as_fingerprint_str(self) -> &'static str {
        match self {
            Self::True => "true",
            Self::False => "false",
            Self::Unknown => "unknown",
        }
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
    pub unsaved_documents: Vec<UnsavedOpenTab>,
    pub authorized_directories: Vec<ReferenceAuthorizedDirectory>,
}

impl ReferenceSourcesSnapshot {
    pub(super) fn to_json_value(&self) -> Value {
        let mut documents: Vec<Value> = self
            .documents
            .iter()
            .map(|doc| {
                json!({
                    "grantId": doc.grant_id,
                    "name": doc.name,
                    "extension": doc.extension,
                    "isActive": doc.is_active,
                    "unsaved": false,
                    "source": "disk",
                    "dirty": doc.dirty.to_json_value(),
                    "dirtyWarning": doc.dirty.is_dirty(),
                })
            })
            .collect();
        for tab in &self.unsaved_documents {
            documents.push(json!({
                "grantId": Value::Null,
                "tabId": tab.tab_id,
                "name": tab.name,
                "extension": tab.extension,
                "isActive": tab.is_active,
                "unsaved": true,
                "source": "unsaved",
                "dirty": tab.dirty,
                "dirtyWarning": tab.dirty,
                "note": "Unsaved in-memory tab; save to disk before calling read_reference_document or use read_document if active.",
            }));
        }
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
        reject_forbidden_direct_path_args(args)?;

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
pub(super) struct WorkspaceListRequest {
    pub parent_grant_id: String,
    pub subpath: Option<String>,
    pub max_depth: usize,
    pub max_entries: usize,
    pub extensions: Option<Vec<String>>,
}

impl WorkspaceListRequest {
    pub(super) fn from_args(args: &Map<String, Value>) -> AppResult<Self> {
        reject_forbidden_direct_path_args(args)?;
        let parent_grant_id =
            optional_non_empty_string(args, "parentGrantId")?.ok_or_else(|| {
                access_denied(
                    "list_workspace_files requires parentGrantId from list_open_documents",
                )
            })?;
        let subpath = optional_non_empty_string(args, "subpath")?;
        let max_depth = optional_positive_usize(args, "maxDepth")?
            .unwrap_or(DEFAULT_LIST_MAX_DEPTH)
            .clamp(1, MAX_LIST_MAX_DEPTH);
        let max_entries = optional_positive_usize(args, "maxEntries")?
            .unwrap_or(DEFAULT_LIST_MAX_ENTRIES)
            .clamp(1, MAX_LIST_MAX_ENTRIES);
        let extensions = match args.get("extensions") {
            None | Some(Value::Null) => None,
            Some(Value::Array(items)) => {
                let mut parsed = Vec::with_capacity(items.len());
                for item in items {
                    let ext = item.as_str().ok_or_else(|| {
                        AppError::invalid("Tool argument extensions must be an array of strings")
                    })?;
                    let normalized = ext.trim().trim_start_matches('.').to_ascii_lowercase();
                    if !normalized.is_empty() {
                        parsed.push(normalized);
                    }
                }
                if parsed.is_empty() {
                    None
                } else {
                    Some(parsed)
                }
            }
            Some(_) => {
                return Err(AppError::invalid(
                    "Tool argument extensions must be an array of strings",
                ))
            }
        };
        Ok(Self {
            parent_grant_id,
            subpath,
            max_depth,
            max_entries,
            extensions,
        })
    }
}

#[derive(Debug, Clone)]
pub(super) struct ReferenceSearchRequest {
    pub query: String,
    pub grant_id: Option<String>,
    pub parent_grant_id: Option<String>,
    pub relative_path: Option<String>,
    pub max_results: usize,
    pub max_files: usize,
}

impl ReferenceSearchRequest {
    pub(super) fn from_args(args: &Map<String, Value>) -> AppResult<Self> {
        reject_forbidden_direct_path_args(args)?;
        let query = optional_non_empty_string(args, "query")?.ok_or_else(|| {
            AppError::invalid("search_reference_documents requires a non-empty query")
        })?;
        let grant_id = optional_non_empty_string(args, "grantId")?;
        let parent_grant_id = optional_non_empty_string(args, "parentGrantId")?;
        let relative_path = optional_non_empty_string(args, "relativePath")?;
        if grant_id.is_some() && (parent_grant_id.is_some() || relative_path.is_some()) {
            return Err(AppError::invalid(
                "Specify either grantId or parentGrantId/relativePath, not both",
            ));
        }
        if relative_path.is_some() && parent_grant_id.is_none() {
            return Err(AppError::invalid(
                "parentGrantId is required when relativePath is provided",
            ));
        }
        let max_results = optional_positive_usize(args, "maxResults")?
            .unwrap_or(DEFAULT_SEARCH_MAX_RESULTS)
            .clamp(1, MAX_SEARCH_MAX_RESULTS);
        let max_files = optional_positive_usize(args, "maxFiles")?
            .unwrap_or(DEFAULT_SEARCH_MAX_FILES)
            .clamp(1, MAX_SEARCH_MAX_FILES);
        Ok(Self {
            query,
            grant_id,
            parent_grant_id,
            relative_path,
            max_results,
            max_files,
        })
    }
}

#[derive(Debug, Clone)]
pub(super) struct ReferenceSnippet {
    pub grant_id: Option<String>,
    pub parent_grant_id: Option<String>,
    pub relative_path: Option<String>,
    pub name: String,
    pub extension: String,
    pub location: String,
    pub node_key: Option<String>,
    pub excerpt: String,
    pub score: Option<u32>,
    pub index_backed: bool,
    pub doc_version: Value,
}

impl ReferenceSnippet {
    fn to_json_value(&self) -> Value {
        let mut obj = Map::new();
        if let Some(ref grant_id) = self.grant_id {
            obj.insert("grantId".to_owned(), Value::String(grant_id.clone()));
        }
        if let Some(ref parent_grant_id) = self.parent_grant_id {
            obj.insert(
                "parentGrantId".to_owned(),
                Value::String(parent_grant_id.clone()),
            );
        }
        if let Some(ref relative_path) = self.relative_path {
            obj.insert(
                "relativePath".to_owned(),
                Value::String(relative_path.clone()),
            );
        }
        obj.insert("name".to_owned(), Value::String(self.name.clone()));
        obj.insert(
            "extension".to_owned(),
            Value::String(self.extension.clone()),
        );
        obj.insert("location".to_owned(), Value::String(self.location.clone()));
        if let Some(ref node_key) = self.node_key {
            obj.insert("nodeKey".to_owned(), Value::String(node_key.clone()));
        }
        obj.insert("excerpt".to_owned(), Value::String(self.excerpt.clone()));
        if let Some(score) = self.score {
            obj.insert("score".to_owned(), json!(score));
        }
        obj.insert("indexBacked".to_owned(), Value::Bool(self.index_backed));
        obj.insert("docVersion".to_owned(), self.doc_version.clone());
        Value::Object(obj)
    }
}

/// Pluggable read-only reference provider interface.
///
/// The default [`LocalWhitelistReferenceProvider`] serves open tabs (routing
/// `docx`/`pdf`/`xlsx` through `AppState::document_index` via
/// `DocumentIndexReadOnlyAdapter`) and explicitly authorized workspace
/// directories (via zero-persistence read-only validation and on-demand range
/// extraction).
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

enum ResolvedReferenceTarget {
    OpenTab {
        granted: GrantedPath,
        resolved: PathBuf,
        dirty: ReferenceDirtyState,
    },
    WorkspaceChild {
        parent_grant_id: String,
        clean_rel: PathBuf,
        resolved: PathBuf,
        dirty: ReferenceDirtyState,
    },
}

impl ResolvedReferenceTarget {
    fn resolved_path(&self) -> &Path {
        match self {
            Self::OpenTab { resolved, .. } | Self::WorkspaceChild { resolved, .. } => resolved,
        }
    }

    fn dirty(&self) -> ReferenceDirtyState {
        match self {
            Self::OpenTab { dirty, .. } | Self::WorkspaceChild { dirty, .. } => *dirty,
        }
    }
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

    fn resolve_open_tab_dirty(&self, owner: &str, path: &Path) -> ReferenceDirtyState {
        let Some(state) = self.state else {
            return ReferenceDirtyState::Unknown;
        };
        let path_key = crate::files::path_key(path);
        match state.open_tab_dirty_state(owner, &path_key) {
            Some(true) => ReferenceDirtyState::True,
            Some(false) => ReferenceDirtyState::False,
            None => ReferenceDirtyState::Unknown,
        }
    }

    fn resolve_workspace_child_readonly(
        &self,
        owner: &str,
        parent_grant_id: &str,
        raw_relative: &str,
    ) -> AppResult<ResolvedReferenceTarget> {
        let clean_rel = validate_strict_relative_path(raw_relative)?;
        let root = self
            .files
            .access
            .resolve_workspace_directory(owner, parent_grant_id)?;
        validate_no_symlink_escape(&root, &clean_rel)?;
        let candidate = root.join(&clean_rel);
        let canonical = std::fs::canonicalize(&candidate).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                AppError::not_found(format!("Reference file not found: {}", clean_rel.display()))
            } else {
                AppError::from(error)
            }
        })?;
        if canonical == root || !is_within_root(&canonical, &root) {
            return Err(access_denied(
                "Resolved path escapes the authorized workspace directory",
            ));
        }
        ensure_file_can_be_opened(&canonical)?;
        let dirty = self
            .state
            .and_then(|state| {
                let key = crate::files::path_key(&canonical);
                state.open_tab_dirty_state(owner, &key)
            })
            .map(|is_dirty| {
                if is_dirty {
                    ReferenceDirtyState::True
                } else {
                    ReferenceDirtyState::False
                }
            })
            .unwrap_or(ReferenceDirtyState::False);
        Ok(ResolvedReferenceTarget::WorkspaceChild {
            parent_grant_id: parent_grant_id.to_owned(),
            clean_rel,
            resolved: canonical,
            dirty,
        })
    }

    fn resolve_target(
        &self,
        owner: &str,
        request: &ReferenceReadRequest,
    ) -> AppResult<ResolvedReferenceTarget> {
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
            let dirty = self.resolve_open_tab_dirty(owner, &resolved);
            return Ok(ResolvedReferenceTarget::OpenTab {
                granted,
                resolved,
                dirty,
            });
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
        self.resolve_workspace_child_readonly(owner, parent_grant_id, raw_relative)
    }

    fn reverify_target_after_lock(
        &self,
        owner: &str,
        target: &ResolvedReferenceTarget,
    ) -> AppResult<()> {
        match target {
            ResolvedReferenceTarget::OpenTab { granted, .. } => {
                self.files.access.ensure_grant_active(
                    owner,
                    &granted.grant_id,
                    Path::new(&granted.path),
                    false,
                    Some(false),
                )?;
                ensure_file_can_be_opened(Path::new(&granted.path))?;
                Ok(())
            }
            ResolvedReferenceTarget::WorkspaceChild {
                parent_grant_id,
                clean_rel,
                resolved,
                ..
            } => {
                let root = self
                    .files
                    .access
                    .resolve_workspace_directory(owner, parent_grant_id)?;
                validate_no_symlink_escape(&root, clean_rel)?;
                let canonical = std::fs::canonicalize(root.join(clean_rel)).map_err(|error| {
                    if error.kind() == std::io::ErrorKind::NotFound {
                        AppError::not_found(format!(
                            "Reference file not found: {}",
                            clean_rel.display()
                        ))
                    } else {
                        AppError::from(error)
                    }
                })?;
                if canonical != *resolved || !is_within_root(&canonical, &root) {
                    return Err(access_denied(
                        "Workspace reference file changed or escaped the authorized directory",
                    ));
                }
                ensure_file_can_be_opened(&canonical)?;
                Ok(())
            }
        }
    }

    pub(super) async fn list_workspace_files(
        &self,
        owner: &str,
        request: &WorkspaceListRequest,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let root = self
            .files
            .access
            .resolve_workspace_directory(owner, &request.parent_grant_id)?;
        let start_dir = if let Some(ref raw_sub) = request.subpath {
            let clean_sub = validate_strict_relative_path(raw_sub)?;
            validate_no_symlink_escape(&root, &clean_sub)?;
            let canonical = std::fs::canonicalize(root.join(&clean_sub)).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    AppError::not_found(format!(
                        "Workspace subdirectory not found: {}",
                        clean_sub.display()
                    ))
                } else {
                    AppError::from(error)
                }
            })?;
            if !is_within_root(&canonical, &root) {
                return Err(access_denied(
                    "Subpath escapes the authorized workspace directory",
                ));
            }
            if !canonical.is_dir() {
                return Err(AppError::invalid(
                    "Workspace subpath must refer to a directory",
                ));
            }
            canonical
        } else {
            root.clone()
        };

        let root_for_task = root.clone();
        let max_depth = request.max_depth;
        let max_entries = request.max_entries;
        let extensions = request.extensions.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_task = Arc::clone(&cancel);
        let task = tokio::task::spawn_blocking(move || {
            enumerate_workspace_entries(
                &root_for_task,
                &start_dir,
                max_depth,
                max_entries,
                extensions.as_deref(),
                &cancel_for_task,
            )
        });
        let (entries, truncated) =
            await_attachment_extraction(task, Some(cancel), cancellation).await?;
        let total_returned = entries.len();
        Ok(json!({
            "success": true,
            "parentGrantId": request.parent_grant_id,
            "subpath": request.subpath,
            "entries": entries,
            "totalReturned": total_returned,
            "truncated": truncated,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn read_slice_local_fallback(
        &self,
        owner: &str,
        target: &ResolvedReferenceTarget,
        file_name: &str,
        extension: &str,
        request: &ReferenceReadRequest,
        max_chars: usize,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        let resolved = target.resolved_path();
        let dirty = target.dirty();

        // Acquire per-path lock before disk read and re-verify grant/workspace boundary.
        let _path_guard = crate::files::path_locks::path_lock(resolved)
            .lock_owned()
            .await;
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        self.reverify_target_after_lock(owner, target)?;

        let metadata = tokio::fs::metadata(resolved).await?;
        if metadata.len() > MAX_ATTACHMENT_FILE_BYTES {
            return Err(AppError::new(
                codes::INVALID_ATTACHMENT,
                "Reference document exceeds the 32 MiB extraction limit",
            ));
        }
        let (file_size, modified_nanos) = file_fingerprint(resolved).await?;
        let doc_version_json = local_doc_version_json(file_size, modified_nanos, dirty);
        let canonical_path_key = crate::files::path_key(resolved);

        // Check full-document cache (`range_key: None`) first when available.
        let full_cache_key = ReferenceCacheKey {
            owner: owner.to_owned(),
            canonical_path_key: canonical_path_key.clone(),
            file_size,
            modified_nanos,
            range_key: None,
        };
        if let Some(cached) = self.runtime.reference_cache.lock().get(&full_cache_key) {
            return Ok(render_reference_slice(
                &cached,
                file_name,
                extension,
                dirty,
                true,
                &doc_version_json,
                request,
                max_chars,
            ));
        }

        match extension {
            "pdf" => {
                let pdf = read_pdf_on_demand(resolved, request, cancellation).await?;
                #[cfg(test)]
                self.runtime.reference_cache.lock().record_parse();
                let doc = Arc::new(ParsedReferenceDocument::Pdf(pdf));
                let post_fp = file_fingerprint(resolved).await.ok();
                if post_fp == Some((file_size, modified_nanos)) {
                    let is_full = request.start_page.is_none()
                        && request.end_page.is_none()
                        && request.search.is_none()
                        && !doc.is_truncated();
                    if is_full {
                        self.runtime
                            .reference_cache
                            .lock()
                            .insert(full_cache_key, Arc::clone(&doc));
                    }
                }
                Ok(render_reference_slice(
                    &doc,
                    file_name,
                    extension,
                    dirty,
                    false,
                    &doc_version_json,
                    request,
                    max_chars,
                ))
            }
            "xlsx" | "ods" => {
                let path = resolved.to_path_buf();
                let ext = extension.to_owned();
                let sheet = request.sheet.clone();
                let start_row = request.start_row;
                let max_rows = request.max_rows;
                let search = request.search.clone();
                let cancel = Arc::new(AtomicBool::new(false));
                let cancel_for_task = Arc::clone(&cancel);
                let task = tokio::task::spawn_blocking(move || {
                    let options = SheetSliceOptions {
                        sheet: sheet.as_deref(),
                        start_row,
                        max_rows,
                        search: search.as_deref(),
                    };
                    if ext == "xlsx" {
                        extract_xlsx_workbook_range(&path, &options, max_chars, &cancel_for_task)
                    } else {
                        extract_ods_workbook_range(&path, &options, max_chars, &cancel_for_task)
                    }
                });
                let sliced: SlicedWorkbookResult =
                    await_attachment_extraction(task, Some(cancel), cancellation).await?;
                #[cfg(test)]
                self.runtime.reference_cache.lock().record_parse();
                Ok(render_sliced_workbook_json(
                    &sliced,
                    file_name,
                    extension,
                    dirty,
                    false,
                    &doc_version_json,
                ))
            }
            "docx" => {
                let path = resolved.to_path_buf();
                let start_block = request.start_block;
                let end_block = request.end_block;
                let search = request.search.clone();
                let cancel = Arc::new(AtomicBool::new(false));
                let cancel_for_task = Arc::clone(&cancel);
                let task = tokio::task::spawn_blocking(move || {
                    extract_docx_blocks_range(
                        &path,
                        start_block,
                        end_block,
                        search.as_deref(),
                        max_chars,
                        &cancel_for_task,
                    )
                });
                let ranged: RangedBlocksResult =
                    await_attachment_extraction(task, Some(cancel), cancellation).await?;
                #[cfg(test)]
                self.runtime.reference_cache.lock().record_parse();
                Ok(render_ranged_blocks_json(
                    &ranged,
                    file_name,
                    extension,
                    dirty,
                    false,
                    &doc_version_json,
                    request,
                    max_chars,
                ))
            }
            "pptx" => {
                let path = resolved.to_path_buf();
                let start_slide = request.start_slide;
                let end_slide = request.end_slide;
                let search = request.search.clone();
                let cancel = Arc::new(AtomicBool::new(false));
                let cancel_for_task = Arc::clone(&cancel);
                let task = tokio::task::spawn_blocking(move || {
                    extract_pptx_slides_range(
                        &path,
                        start_slide,
                        end_slide,
                        search.as_deref(),
                        max_chars,
                        &cancel_for_task,
                    )
                });
                let ranged: RangedSlidesResult =
                    await_attachment_extraction(task, Some(cancel), cancellation).await?;
                #[cfg(test)]
                self.runtime.reference_cache.lock().record_parse();
                Ok(render_ranged_slides_json(
                    &ranged,
                    file_name,
                    extension,
                    dirty,
                    false,
                    &doc_version_json,
                    request,
                    max_chars,
                ))
            }
            _ => {
                if is_known_binary_extension(extension) {
                    return Err(AppError::new(
                        codes::INVALID_ATTACHMENT,
                        format!("Binary reference format '.{extension}' cannot be read as text"),
                    ));
                }
                if file_size <= MAX_FULL_CACHE_TEXT_BYTES {
                    let path = resolved.to_path_buf();
                    let cancel = Arc::new(AtomicBool::new(false));
                    let cancel_for_task = Arc::clone(&cancel);
                    let task = tokio::task::spawn_blocking(move || {
                        read_plain_text_blocks_full(&path, &cancel_for_task)
                    });
                    let blocks =
                        await_attachment_extraction(task, Some(cancel), cancellation).await?;
                    #[cfg(test)]
                    self.runtime.reference_cache.lock().record_parse();
                    let doc = Arc::new(ParsedReferenceDocument::Blocks {
                        blocks,
                        truncated: false,
                    });
                    let post_fp = file_fingerprint(resolved).await.ok();
                    if post_fp == Some((file_size, modified_nanos)) {
                        self.runtime
                            .reference_cache
                            .lock()
                            .insert(full_cache_key, Arc::clone(&doc));
                    }
                    Ok(render_reference_slice(
                        &doc,
                        file_name,
                        extension,
                        dirty,
                        false,
                        &doc_version_json,
                        request,
                        max_chars,
                    ))
                } else {
                    let path = resolved.to_path_buf();
                    let start_block = request.start_block;
                    let end_block = request.end_block;
                    let search = request.search.clone();
                    let cancel = Arc::new(AtomicBool::new(false));
                    let cancel_for_task = Arc::clone(&cancel);
                    let task = tokio::task::spawn_blocking(move || {
                        read_plain_text_blocks_range(
                            &path,
                            start_block,
                            end_block,
                            search.as_deref(),
                            max_chars,
                            &cancel_for_task,
                        )
                    });
                    let ranged =
                        await_attachment_extraction(task, Some(cancel), cancellation).await?;
                    #[cfg(test)]
                    self.runtime.reference_cache.lock().record_parse();
                    Ok(render_ranged_blocks_json(
                        &ranged,
                        file_name,
                        extension,
                        dirty,
                        false,
                        &doc_version_json,
                        request,
                        max_chars,
                    ))
                }
            }
        }
    }

    pub(super) async fn search_documents_json(
        &self,
        owner: &str,
        request: &ReferenceSearchRequest,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        let snippets = self.search_snippets(owner, request, cancellation).await?;
        let total_matches = snippets.len();
        let truncated = total_matches >= request.max_results;
        let doc_version = if snippets.len() == 1 {
            snippets[0].doc_version.clone()
        } else if let Some(first) = snippets.first() {
            if snippets
                .iter()
                .all(|item| item.doc_version == first.doc_version)
            {
                first.doc_version.clone()
            } else {
                json!({ "multiDocument": true, "matchCount": total_matches })
            }
        } else {
            json!({ "matchCount": 0 })
        };
        let results: Vec<Value> = snippets
            .iter()
            .map(ReferenceSnippet::to_json_value)
            .collect();
        Ok(json!({
            "success": true,
            "query": request.query,
            "results": results,
            "totalMatches": total_matches,
            "truncated": truncated,
            "docVersion": doc_version,
        }))
    }
}

impl ReadOnlyReferenceProvider for LocalWhitelistReferenceProvider<'_> {
    fn list_sources(&self, owner: &str) -> AppResult<ReferenceSourcesSnapshot> {
        let mut documents = Vec::new();
        let mut unsaved_documents = Vec::new();
        if let Some(state) = self.state {
            let active_key = state.active_document_path_key(owner);
            let open_snapshot: Vec<(String, GrantedPath)> = {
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
                let dirty = match state.open_tab_dirty_state(owner, &path_key) {
                    Some(true) => ReferenceDirtyState::True,
                    Some(false) => ReferenceDirtyState::False,
                    None => ReferenceDirtyState::Unknown,
                };
                documents.push(ReferenceOpenDocument {
                    grant_id: granted.grant_id,
                    name,
                    extension,
                    is_active,
                    dirty,
                });
            }
            documents.sort_by(|left, right| {
                right
                    .is_active
                    .cmp(&left.is_active)
                    .then_with(|| left.name.cmp(&right.name))
                    .then_with(|| left.grant_id.cmp(&right.grant_id))
            });
            unsaved_documents = state.unsaved_tabs_for_window(owner);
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
            unsaved_documents,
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
            let target = self.resolve_target(owner, request)?;
            let resolved = target.resolved_path();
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

            // Route open docx/pdf/xlsx tabs through AppState::document_index (13-index).
            if let (
                ResolvedReferenceTarget::OpenTab { granted, dirty, .. },
                Some(state),
                Some(format),
            ) = (
                &target,
                self.state,
                reference_index_adapter::format_for_extension(&extension),
            ) {
                let adapter = DocumentIndexReadOnlyAdapter::new(state, self.files);
                return adapter
                    .read_slice(
                        owner,
                        granted,
                        format,
                        &file_name,
                        &extension,
                        *dirty,
                        request,
                        max_chars,
                        cancellation,
                    )
                    .await;
            }

            self.read_slice_local_fallback(
                owner,
                &target,
                &file_name,
                &extension,
                request,
                max_chars,
                cancellation,
            )
            .await
        })
    }

    fn search_snippets<'a>(
        &'a self,
        owner: &'a str,
        request: &'a ReferenceSearchRequest,
        cancellation: &'a CancellationToken,
    ) -> Pin<Box<dyn Future<Output = AppResult<Vec<ReferenceSnippet>>> + Send + 'a>> {
        Box::pin(async move {
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            let mut results: Vec<ReferenceSnippet> = Vec::new();

            if let Some(ref grant_id) = request.grant_id {
                let read_req = ReferenceReadRequest {
                    grant_id: Some(grant_id.clone()),
                    ..ReferenceReadRequest::default()
                };
                let target = self.resolve_target(owner, &read_req)?;
                self.search_single_target(
                    owner,
                    &target,
                    &request.query,
                    request.max_results,
                    &mut results,
                    cancellation,
                )
                .await?;
                return Ok(results);
            }

            if let (Some(ref parent_grant_id), Some(ref relative_path)) =
                (&request.parent_grant_id, &request.relative_path)
            {
                let target =
                    self.resolve_workspace_child_readonly(owner, parent_grant_id, relative_path)?;
                self.search_single_target(
                    owner,
                    &target,
                    &request.query,
                    request.max_results,
                    &mut results,
                    cancellation,
                )
                .await?;
                return Ok(results);
            }

            if let Some(ref parent_grant_id) = request.parent_grant_id {
                let list_req = WorkspaceListRequest {
                    parent_grant_id: parent_grant_id.clone(),
                    subpath: None,
                    max_depth: 3,
                    max_entries: request
                        .max_files
                        .saturating_mul(2)
                        .clamp(1, MAX_LIST_MAX_ENTRIES),
                    extensions: None,
                };
                let listed = self
                    .list_workspace_files(owner, &list_req, cancellation)
                    .await?;
                let mut searched_files = 0usize;
                if let Some(entries) = listed.get("entries").and_then(Value::as_array) {
                    for entry in entries {
                        if cancellation.is_cancelled() {
                            return Err(provider::cancelled_error());
                        }
                        if results.len() >= request.max_results
                            || searched_files >= request.max_files
                        {
                            break;
                        }
                        if entry.get("kind").and_then(Value::as_str) != Some("file") {
                            continue;
                        }
                        let ext = entry
                            .get("extension")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        if is_known_binary_extension(ext) {
                            continue;
                        }
                        let Some(rel) = entry.get("relativePath").and_then(Value::as_str) else {
                            continue;
                        };
                        let Ok(target) =
                            self.resolve_workspace_child_readonly(owner, parent_grant_id, rel)
                        else {
                            continue;
                        };
                        searched_files = searched_files.saturating_add(1);
                        let remaining = request.max_results.saturating_sub(results.len());
                        let _ = self
                            .search_single_target(
                                owner,
                                &target,
                                &request.query,
                                remaining,
                                &mut results,
                                cancellation,
                            )
                            .await;
                    }
                }
                return Ok(results);
            }

            // Default: search across all open saved tabs in the current window.
            let snapshot = self.list_sources(owner)?;
            for doc in snapshot.documents.into_iter().take(request.max_files) {
                if cancellation.is_cancelled() {
                    return Err(provider::cancelled_error());
                }
                if results.len() >= request.max_results {
                    break;
                }
                let read_req = ReferenceReadRequest {
                    grant_id: Some(doc.grant_id.clone()),
                    ..ReferenceReadRequest::default()
                };
                let Ok(target) = self.resolve_target(owner, &read_req) else {
                    continue;
                };
                let remaining = request.max_results.saturating_sub(results.len());
                let _ = self
                    .search_single_target(
                        owner,
                        &target,
                        &request.query,
                        remaining,
                        &mut results,
                        cancellation,
                    )
                    .await;
            }
            Ok(results)
        })
    }
}

impl LocalWhitelistReferenceProvider<'_> {
    async fn search_single_target(
        &self,
        owner: &str,
        target: &ResolvedReferenceTarget,
        query: &str,
        limit: usize,
        out: &mut Vec<ReferenceSnippet>,
        cancellation: &CancellationToken,
    ) -> AppResult<()> {
        if limit == 0 || cancellation.is_cancelled() {
            return Ok(());
        }
        let resolved = target.resolved_path();
        let file_name = resolved
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or("document")
            .to_owned();
        let extension = resolved
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();

        // Use 13-index search for open docx/pdf/xlsx tabs.
        if let (
            ResolvedReferenceTarget::OpenTab { granted, dirty, .. },
            Some(state),
            Some(format),
        ) = (
            target,
            self.state,
            reference_index_adapter::format_for_extension(&extension),
        ) {
            let adapter = DocumentIndexReadOnlyAdapter::new(state, self.files);
            let (hits, doc_version) = adapter
                .search_document(owner, granted, format, query, limit, cancellation)
                .await?;
            let doc_version_json =
                reference_index_adapter::doc_version_to_json(&doc_version, *dirty);
            for hit in hits {
                let location = format_node_locator(&hit.stable_ref.locator);
                out.push(ReferenceSnippet {
                    grant_id: Some(granted.grant_id.clone()),
                    parent_grant_id: None,
                    relative_path: None,
                    name: file_name.clone(),
                    extension: extension.clone(),
                    location,
                    node_key: Some(hit.node_key),
                    excerpt: hit.snippet,
                    score: None,
                    index_backed: true,
                    doc_version: doc_version_json.clone(),
                });
            }
            return Ok(());
        }

        // Local fallback search via on-demand range read with search query.
        let read_req = match target {
            ResolvedReferenceTarget::OpenTab { granted, .. } => ReferenceReadRequest {
                grant_id: Some(granted.grant_id.clone()),
                search: Some(query.to_owned()),
                max_chars: Some(4096),
                ..ReferenceReadRequest::default()
            },
            ResolvedReferenceTarget::WorkspaceChild {
                parent_grant_id,
                clean_rel,
                ..
            } => ReferenceReadRequest {
                parent_grant_id: Some(parent_grant_id.clone()),
                relative_path: Some(clean_rel.to_string_lossy().replace('\\', "/")),
                search: Some(query.to_owned()),
                max_chars: Some(4096),
                ..ReferenceReadRequest::default()
            },
        };
        let slice = self
            .read_slice_local_fallback(
                owner,
                target,
                &file_name,
                &extension,
                &read_req,
                4096,
                cancellation,
            )
            .await?;
        let content = slice
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if content.is_empty() {
            return Ok(());
        }
        let doc_version = slice
            .get("docVersion")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let (grant_id, parent_grant_id, relative_path) = match target {
            ResolvedReferenceTarget::OpenTab { granted, .. } => {
                (Some(granted.grant_id.clone()), None, None)
            }
            ResolvedReferenceTarget::WorkspaceChild {
                parent_grant_id,
                clean_rel,
                ..
            } => (
                None,
                Some(parent_grant_id.clone()),
                Some(clean_rel.to_string_lossy().replace('\\', "/")),
            ),
        };
        out.push(ReferenceSnippet {
            grant_id,
            parent_grant_id,
            relative_path,
            name: file_name.clone(),
            extension,
            location: file_name,
            node_key: None,
            excerpt: truncate_chars(content, 1024),
            score: None,
            index_backed: false,
            doc_version,
        });
        Ok(())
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
        "list_workspace_files" => match WorkspaceListRequest::from_args(&call.args) {
            Ok(request) => {
                provider
                    .list_workspace_files(window.label(), &request, cancellation)
                    .await
            }
            Err(error) => Err(error),
        },
        "read_reference_document" => match ReferenceReadRequest::from_args(&call.args) {
            Ok(request) => {
                provider
                    .read_slice(window.label(), &request, cancellation)
                    .await
            }
            Err(error) => Err(error),
        },
        "search_reference_documents" => match ReferenceSearchRequest::from_args(&call.args) {
            Ok(request) => {
                provider
                    .search_documents_json(window.label(), &request, cancellation)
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

/// Computes a lightweight `(canonical_target_key, version_fingerprint)` for
/// `RunReadCache` deduplication of `read_reference_document` and
/// `search_reference_documents`. Returns `None` if the target cannot be
/// resolved (in which case the tool runs normally and returns its error).
pub(super) async fn compute_reference_run_cache_fingerprint(
    runtime: &AgentRuntime,
    files: &FileServices,
    state: Option<&AppState>,
    owner: &str,
    call: &ParsedToolCall,
) -> Option<(String, String)> {
    let provider = LocalWhitelistReferenceProvider::new(runtime, files, state);
    match call.tool.as_str() {
        "read_reference_document" => {
            let req = ReferenceReadRequest::from_args(&call.args).ok()?;
            let target = provider.resolve_target(owner, &req).ok()?;
            let path = target.resolved_path();
            let (file_size, modified_nanos) = file_fingerprint(path).await.ok()?;
            let target_key = crate::files::path_key(path);
            let version_fp = format!(
                "{file_size}:{modified_nanos}:{}",
                target.dirty().as_fingerprint_str()
            );
            Some((target_key, version_fp))
        }
        "search_reference_documents" => {
            let req = ReferenceSearchRequest::from_args(&call.args).ok()?;
            if let Some(ref grant_id) = req.grant_id {
                let read_req = ReferenceReadRequest {
                    grant_id: Some(grant_id.clone()),
                    ..ReferenceReadRequest::default()
                };
                let target = provider.resolve_target(owner, &read_req).ok()?;
                let path = target.resolved_path();
                let (file_size, modified_nanos) = file_fingerprint(path).await.ok()?;
                let target_key = crate::files::path_key(path);
                let version_fp = format!(
                    "{file_size}:{modified_nanos}:{}",
                    target.dirty().as_fingerprint_str()
                );
                return Some((target_key, version_fp));
            }
            if let (Some(ref parent_grant_id), Some(ref relative_path)) =
                (&req.parent_grant_id, &req.relative_path)
            {
                let target = provider
                    .resolve_workspace_child_readonly(owner, parent_grant_id, relative_path)
                    .ok()?;
                let path = target.resolved_path();
                let (file_size, modified_nanos) = file_fingerprint(path).await.ok()?;
                let target_key = crate::files::path_key(path);
                let version_fp = format!(
                    "{file_size}:{modified_nanos}:{}",
                    target.dirty().as_fingerprint_str()
                );
                return Some((target_key, version_fp));
            }
            None
        }
        _ => None,
    }
}

fn reject_forbidden_direct_path_args(args: &Map<String, Value>) -> AppResult<()> {
    for forbidden in ["path", "filePath", "absolutePath"] {
        if args.get(forbidden).is_some_and(|val| !val.is_null()) {
            return Err(access_denied(
                "Direct file paths are not allowed; specify grantId or parentGrantId with relativePath",
            ));
        }
    }
    Ok(())
}

fn local_doc_version_json(
    file_size: u64,
    modified_nanos: u128,
    dirty: ReferenceDirtyState,
) -> Value {
    json!({
        "fileLen": file_size,
        "modifiedNanos": modified_nanos.to_string(),
        "dirty": dirty.to_json_value(),
    })
}

fn is_within_root(path: &Path, root: &Path) -> bool {
    path == root || path.starts_with(root)
}

fn format_node_locator(locator: &NodeLocator) -> String {
    match locator {
        NodeLocator::Pdf { page, .. } => format!("Page {page}"),
        NodeLocator::Word {
            fallback_block_index,
            ..
        } => format!("Block {}", fallback_block_index + 1),
        NodeLocator::Excel {
            sheet, range_a1, ..
        } => format!("Sheet {sheet} ({range_a1})"),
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

fn enumerate_workspace_entries(
    root: &Path,
    start_dir: &Path,
    max_depth: usize,
    max_entries: usize,
    extensions: Option<&[String]>,
    cancel: &AtomicBool,
) -> AppResult<(Vec<Value>, bool)> {
    let mut entries = Vec::new();
    let mut truncated = false;
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    queue.push_back((start_dir.to_path_buf(), 0));

    while let Some((dir, depth)) = queue.pop_front() {
        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::new(
                codes::ATTACHMENT_TIMEOUT,
                "Workspace listing cancelled",
            ));
        }
        if depth >= max_depth {
            continue;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut children: Vec<std::fs::DirEntry> = read_dir.filter_map(Result::ok).collect();
        children.sort_by_key(|entry| entry.file_name());

        for child in children {
            if cancel.load(Ordering::Relaxed) {
                return Err(AppError::new(
                    codes::ATTACHMENT_TIMEOUT,
                    "Workspace listing cancelled",
                ));
            }
            let file_name = child.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if name_str.starts_with('.') || SKIPPED_WORKSPACE_DIRS.contains(&name_str) {
                continue;
            }
            let child_path = child.path();
            let Ok(sym_meta) = std::fs::symlink_metadata(&child_path) else {
                continue;
            };
            let canonical = if sym_meta.file_type().is_symlink() {
                let Ok(resolved) = std::fs::canonicalize(&child_path) else {
                    // Dangling symlink -> skip silently.
                    continue;
                };
                if !is_within_root(&resolved, root) {
                    // Symlink escaping workspace -> skip silently.
                    continue;
                }
                resolved
            } else {
                child_path.clone()
            };
            let Ok(meta) = std::fs::metadata(&canonical) else {
                continue;
            };
            let is_dir = meta.is_dir();
            let rel_path = match child_path.strip_prefix(root) {
                Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
                Err(_) => continue,
            };

            if is_dir {
                if depth + 1 < max_depth {
                    queue.push_back((child_path, depth + 1));
                }
                if extensions.is_none() {
                    if entries.len() >= max_entries {
                        truncated = true;
                        return Ok((entries, truncated));
                    }
                    entries.push(json!({
                        "relativePath": rel_path,
                        "name": name_str,
                        "kind": "directory",
                    }));
                }
            } else if meta.is_file() {
                let ext = canonical
                    .extension()
                    .and_then(|v| v.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if let Some(allowed) = extensions {
                    if !allowed.iter().any(|item| item == &ext) {
                        continue;
                    }
                }
                if entries.len() >= max_entries {
                    truncated = true;
                    return Ok((entries, truncated));
                }
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
                    .map(|dur| dur.as_millis() as u64);
                entries.push(json!({
                    "relativePath": rel_path,
                    "name": name_str,
                    "kind": "file",
                    "extension": ext,
                    "sizeBytes": meta.len(),
                    "modifiedMs": modified_ms,
                }));
            }
        }
    }

    Ok((entries, truncated))
}

async fn read_pdf_on_demand(
    path: &Path,
    request: &ReferenceReadRequest,
    cancellation: &CancellationToken,
) -> AppResult<ParsedPdfDocument> {
    let needle = request
        .search
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_lowercase);

    if let Some(ref query) = needle {
        let start = request.start_page.unwrap_or(1).max(1);
        let requested_end = request.end_page;
        let mut cursor = start;
        let mut total_pages;
        let mut matched_pages: Vec<ParsedPdfPage> = Vec::new();
        let mut any_truncated = false;

        loop {
            if cancellation.is_cancelled() {
                return Err(provider::cancelled_error());
            }
            let batch_end = cursor
                .saturating_add(MAX_PDF_PAGES_PER_WORKER_CALL.saturating_sub(1))
                .min(requested_end.unwrap_or(u32::MAX));
            let batch = pdf_worker::extract_pdf_pages_via_worker(
                path,
                Some(cursor),
                Some(batch_end),
                None,
                cancellation,
            )
            .await?;
            total_pages = batch.total_pages;
            if batch.truncated {
                any_truncated = true;
            }
            for page in batch.pages {
                if page.text.to_lowercase().contains(query)
                    || page
                        .annotations
                        .iter()
                        .any(|annot| annot.to_lowercase().contains(query))
                {
                    matched_pages.push(page);
                }
            }
            let effective_end = requested_end
                .map(|ep| (ep as usize).min(total_pages))
                .unwrap_or(total_pages);
            if total_pages == 0 || (batch_end as usize) >= effective_end {
                break;
            }
            cursor = batch_end.saturating_add(1);
        }

        return Ok(ParsedPdfDocument {
            total_pages,
            pages: matched_pages,
            truncated: any_truncated,
        });
    }

    let start = request.start_page.unwrap_or(1).max(1);
    let end = request
        .end_page
        .unwrap_or_else(|| start.saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1));
    let mut cursor = start;
    let mut total_pages = 0usize;
    let mut pages = Vec::new();
    let mut any_truncated = false;

    while cursor <= end {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let batch_end = cursor
            .saturating_add(MAX_PDF_PAGES_PER_WORKER_CALL.saturating_sub(1))
            .min(end);
        let batch = pdf_worker::extract_pdf_pages_via_worker(
            path,
            Some(cursor),
            Some(batch_end),
            None,
            cancellation,
        )
        .await?;
        total_pages = batch.total_pages;
        if batch.truncated {
            any_truncated = true;
        }
        pages.extend(batch.pages);
        if total_pages == 0 || (batch_end as usize) >= total_pages {
            break;
        }
        cursor = batch_end.saturating_add(1);
    }

    Ok(ParsedPdfDocument {
        total_pages,
        pages,
        truncated: any_truncated,
    })
}

fn read_plain_text_blocks_full(path: &Path, cancel: &AtomicBool) -> AppResult<Vec<String>> {
    use std::io::Read;

    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::new(
            codes::ATTACHMENT_TIMEOUT,
            "Reference text extraction cancelled",
        ));
    }
    let mut file = std::fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    if !looks_like_text(&bytes) {
        return Err(AppError::new(
            codes::INVALID_ATTACHMENT,
            "Reference file appears to be binary and cannot be read as text",
        ));
    }
    let raw = String::from_utf8_lossy(&bytes);
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    Ok(normalized.lines().map(str::to_owned).collect())
}

fn read_plain_text_blocks_range(
    path: &Path,
    start_block: Option<usize>,
    end_block: Option<usize>,
    search: Option<&str>,
    max_output_chars: usize,
    cancel: &AtomicBool,
) -> AppResult<RangedBlocksResult> {
    use std::io::Read;

    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::new(
            codes::ATTACHMENT_TIMEOUT,
            "Reference text extraction cancelled",
        ));
    }
    // Peek first 8 KiB to reject binary files before streaming.
    {
        let mut probe_file = std::fs::File::open(path)?;
        let mut probe = vec![0u8; 8192];
        let n = probe_file.read(&mut probe)?;
        probe.truncate(n);
        if !looks_like_text(&probe) {
            return Err(AppError::new(
                codes::INVALID_ATTACHMENT,
                "Reference file appears to be binary and cannot be read as text",
            ));
        }
    }

    let file = std::fs::File::open(path)?;
    let mut reader = BufReader::new(file);
    let needle = search
        .map(str::trim)
        .filter(|val| !val.is_empty())
        .map(str::to_lowercase);

    let mut total_blocks = 0usize;
    let mut collected: Vec<(usize, String)> = Vec::new();
    let mut used_chars = 0usize;
    let mut truncated = false;
    let mut raw_buf = Vec::new();

    if let Some(ref query) = needle {
        let mut prev_window: VecDeque<(usize, String)> =
            VecDeque::with_capacity(DEFAULT_SEARCH_CONTEXT_BLOCKS + 1);
        let mut trailing_context = 0usize;
        let mut last_pushed_idx = 0usize;

        loop {
            if total_blocks % 256 == 0 && cancel.load(Ordering::Relaxed) {
                return Err(AppError::new(
                    codes::ATTACHMENT_TIMEOUT,
                    "Reference text extraction cancelled",
                ));
            }
            raw_buf.clear();
            let bytes_read = reader.read_until(b'\n', &mut raw_buf)?;
            if bytes_read == 0 {
                break;
            }
            total_blocks = total_blocks.saturating_add(1);
            let line = String::from_utf8_lossy(&raw_buf)
                .trim_end_matches(['\r', '\n'])
                .to_owned();
            let is_match = line.to_lowercase().contains(query);
            if is_match {
                for (prev_idx, prev_line) in prev_window.drain(..) {
                    if prev_idx > last_pushed_idx {
                        let cost = prev_line.chars().count() + 12;
                        if used_chars.saturating_add(cost) > max_output_chars {
                            truncated = true;
                        } else {
                            used_chars = used_chars.saturating_add(cost);
                            collected.push((prev_idx, prev_line));
                            last_pushed_idx = prev_idx;
                        }
                    }
                }
                if total_blocks > last_pushed_idx {
                    let cost = line.chars().count() + 12;
                    if used_chars.saturating_add(cost) > max_output_chars {
                        truncated = true;
                    } else {
                        used_chars = used_chars.saturating_add(cost);
                        collected.push((total_blocks, line));
                        last_pushed_idx = total_blocks;
                    }
                }
                trailing_context = DEFAULT_SEARCH_CONTEXT_BLOCKS;
            } else if trailing_context > 0 {
                trailing_context -= 1;
                if total_blocks > last_pushed_idx {
                    let cost = line.chars().count() + 12;
                    if used_chars.saturating_add(cost) > max_output_chars {
                        truncated = true;
                    } else {
                        used_chars = used_chars.saturating_add(cost);
                        collected.push((total_blocks, line));
                        last_pushed_idx = total_blocks;
                    }
                }
            } else {
                if prev_window.len() >= DEFAULT_SEARCH_CONTEXT_BLOCKS {
                    prev_window.pop_front();
                }
                prev_window.push_back((total_blocks, line));
            }
        }
    } else {
        let start = start_block.unwrap_or(1).max(1);
        let end = end_block.unwrap_or_else(|| start.saturating_add(DEFAULT_BLOCK_WINDOW - 1));
        loop {
            if total_blocks % 256 == 0 && cancel.load(Ordering::Relaxed) {
                return Err(AppError::new(
                    codes::ATTACHMENT_TIMEOUT,
                    "Reference text extraction cancelled",
                ));
            }
            raw_buf.clear();
            let bytes_read = reader.read_until(b'\n', &mut raw_buf)?;
            if bytes_read == 0 {
                break;
            }
            total_blocks = total_blocks.saturating_add(1);
            if total_blocks < start || total_blocks > end {
                continue;
            }
            let line = String::from_utf8_lossy(&raw_buf)
                .trim_end_matches(['\r', '\n'])
                .to_owned();
            let remaining = max_output_chars.saturating_sub(used_chars);
            if remaining == 0 {
                truncated = true;
                continue;
            }
            let line_chars = line.chars().count();
            if line_chars > remaining {
                collected.push((total_blocks, truncate_chars(&line, remaining)));
                used_chars = max_output_chars;
                truncated = true;
            } else {
                used_chars = used_chars.saturating_add(line_chars + 1);
                collected.push((total_blocks, line));
            }
        }
    }

    Ok(RangedBlocksResult {
        total_blocks,
        blocks: collected,
        truncated,
    })
}

#[allow(clippy::too_many_arguments)]
fn render_reference_slice(
    doc: &ParsedReferenceDocument,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    doc_version: &Value,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    match doc {
        ParsedReferenceDocument::Pdf(pdf) => render_pdf_slice(
            pdf,
            file_name,
            extension,
            dirty,
            cache_hit,
            doc_version,
            request,
            max_chars,
        ),
        ParsedReferenceDocument::Blocks { blocks, truncated } => render_blocks_slice(
            blocks,
            *truncated,
            file_name,
            extension,
            dirty,
            cache_hit,
            doc_version,
            request,
            max_chars,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn render_pdf_slice(
    pdf: &ParsedPdfDocument,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    doc_version: &Value,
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
        "indexBacked": false,
        "docVersion": doc_version,
        "truncated": truncated,
        "totalPages": pdf.total_pages,
        "startPage": first_page,
        "endPage": last_page,
        "content": content,
    })
}

fn render_sliced_workbook_json(
    sliced: &SlicedWorkbookResult,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    doc_version: &Value,
) -> Value {
    json!({
        "success": true,
        "name": file_name,
        "extension": extension,
        "source": "disk",
        "dirty": dirty.to_json_value(),
        "dirtyWarning": dirty.is_dirty(),
        "cacheHit": cache_hit,
        "indexBacked": false,
        "docVersion": doc_version,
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
fn render_ranged_blocks_json(
    ranged: &RangedBlocksResult,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    doc_version: &Value,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    let mut content = String::new();
    let mut used_chars = 0usize;
    let mut truncated = ranged.truncated;
    let mut first_block = None;
    let mut last_block = None;

    for (block_num, text) in &ranged.blocks {
        let line = format!("[{block_num}] {text}");
        let sep = if content.is_empty() { 0 } else { 1 };
        let remaining = max_chars.saturating_sub(used_chars.saturating_add(sep));
        if remaining == 0 {
            truncated = true;
            break;
        }
        if first_block.is_none() {
            first_block = Some(*block_num);
        }
        last_block = Some(*block_num);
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

    if request.search.is_none() && request.end_block.is_none() {
        if let Some(last) = last_block {
            if last < ranged.total_blocks {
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
        "indexBacked": false,
        "docVersion": doc_version,
        "truncated": truncated,
        "totalBlocks": ranged.total_blocks,
        "startBlock": first_block,
        "endBlock": last_block,
        "content": content,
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
    doc_version: &Value,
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
        "indexBacked": false,
        "docVersion": doc_version,
        "truncated": truncated,
        "totalBlocks": total_blocks,
        "startBlock": first_block,
        "endBlock": last_block,
        "content": content,
    })
}

#[allow(clippy::too_many_arguments)]
fn render_ranged_slides_json(
    ranged: &RangedSlidesResult,
    file_name: &str,
    extension: &str,
    dirty: ReferenceDirtyState,
    cache_hit: bool,
    doc_version: &Value,
    request: &ReferenceReadRequest,
    max_chars: usize,
) -> Value {
    let mut content = String::new();
    let mut used_chars = 0usize;
    let mut truncated = ranged.truncated;
    let mut first_slide = None;
    let mut last_slide = None;

    for slide in &ranged.slides {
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

    if request.search.is_none() && request.end_slide.is_none() {
        if let Some(last) = last_slide {
            if last < ranged.total_slides {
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
        "indexBacked": false,
        "docVersion": doc_version,
        "truncated": truncated,
        "totalSlides": ranged.total_slides,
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

        // Open PDF, XLSX, and DOCX tabs route through AppState::document_index (3 entries),
        // while PPTX uses the local fallback parser (1 parse).
        assert_eq!(state.document_index.stats().memory_entries, 3);
        assert_eq!(state.agent_runtime.reference_cache.lock().parse_count(), 1);
        assert_eq!(pdf_slice["indexBacked"], true);
        assert_eq!(xlsx_slice["indexBacked"], true);
        assert_eq!(docx_slice["indexBacked"], true);
        assert_eq!(pptx_slice["indexBacked"], false);
        assert!(pdf_slice["docVersion"].is_object());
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

    #[tokio::test]
    async fn workspace_child_read_and_listing_create_zero_child_grants() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        let sub = workspace.join("docs");
        let hidden = workspace.join(".hidden");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&hidden).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let note = sub.join("guide.md");
        std::fs::write(&note, b"# Guide\nWORKSPACE_CHILD_TOKEN_4411\n").unwrap();
        std::fs::write(hidden.join("secret.md"), b"HIDDEN_SECRET").unwrap();
        std::fs::write(outside.join("ext.md"), b"OUTSIDE_SECRET").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("ext.md"), workspace.join("escape.md"))
                .unwrap();
        }

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let ws_grant = state
            .files
            .access
            .grant_existing("window-a", &workspace, false, GrantSource::Dialog)
            .unwrap();
        let grants_before = state
            .files
            .access
            .list_authorized_workspace_directories("window-a")
            .unwrap()
            .len();
        assert_eq!(grants_before, 1);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        // list_workspace_files lists docs/guide.md, skips .hidden and escaping symlinks.
        let list_req = WorkspaceListRequest {
            parent_grant_id: ws_grant.grant_id.clone(),
            subpath: None,
            max_depth: 3,
            max_entries: 50,
            extensions: Some(vec!["md".to_owned()]),
        };
        let listed = provider
            .list_workspace_files("window-a", &list_req, &cancel)
            .await
            .unwrap();
        assert_eq!(listed["success"], true);
        let entries = listed["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["relativePath"], "docs/guide.md");

        // read_reference_document on workspace child succeeds without persisting child grants.
        let read = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    parent_grant_id: Some(ws_grant.grant_id.clone()),
                    relative_path: Some("docs/guide.md".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(read["success"], true);
        assert_eq!(read["indexBacked"], false);
        assert!(read["content"]
            .as_str()
            .unwrap()
            .contains("WORKSPACE_CHILD_TOKEN_4411"));

        // Revoking workspace directory immediately blocks subsequent reads (no leaked child grant).
        state.files.access.revoke_owner("window-a");
        let err = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    parent_grant_id: Some(ws_grant.grant_id.clone()),
                    relative_path: Some("docs/guide.md".to_owned()),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, codes::ACCESS_DENIED);
    }

    #[tokio::test]
    async fn real_dirty_state_unsaved_tabs_and_preserve_open_files_work_end_to_end() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let doc_a = workspace.join("a.txt");
        let doc_b = workspace.join("b.txt");
        std::fs::write(&doc_a, b"Alpha content").unwrap();
        std::fs::write(&doc_b, b"Beta content").unwrap();

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let grant_a = state
            .files
            .access
            .grant_existing("window-a", &doc_a, false, GrantSource::CurrentDocument)
            .unwrap();
        let grant_b = state
            .files
            .access
            .grant_existing("window-a", &doc_b, false, GrantSource::CurrentDocument)
            .unwrap();

        let dirty_pairs = vec![
            (crate::files::path_key(Path::new(&grant_a.path)), true),
            (crate::files::path_key(Path::new(&grant_b.path)), false),
        ];
        let unsaved = vec![UnsavedOpenTab {
            tab_id: "tab-unsaved-1".to_owned(),
            name: "Untitled.docx".to_owned(),
            extension: "docx".to_owned(),
            dirty: true,
            is_active: true,
        }];
        state.set_window_open_files_with_metadata_and_seq(
            "window-a",
            vec![grant_a.clone(), grant_b.clone()],
            Some(dirty_pairs),
            Some(unsaved),
            Some(1),
        );
        // Switching to unsaved tab clears active saved document while preserving open_files.
        state.set_window_current_file_with_options_and_seq("window-a", None, true, Some(2));
        assert!(state.active_document_path_key("window-a").is_none());

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let listed = provider.list_sources("window-a").unwrap().to_json_value();
        let docs = listed["documents"].as_array().unwrap();
        assert_eq!(docs.len(), 3);
        let entry_a = docs.iter().find(|d| d["name"] == "a.txt").unwrap();
        assert_eq!(entry_a["dirty"], true);
        assert_eq!(entry_a["dirtyWarning"], true);
        assert_eq!(entry_a["isActive"], false);
        let entry_b = docs.iter().find(|d| d["name"] == "b.txt").unwrap();
        assert_eq!(entry_b["dirty"], false);
        assert_eq!(entry_b["dirtyWarning"], false);
        let entry_unsaved = docs.iter().find(|d| d["unsaved"] == true).unwrap();
        assert_eq!(entry_unsaved["grantId"], Value::Null);
        assert_eq!(entry_unsaved["tabId"], "tab-unsaved-1");
        assert_eq!(entry_unsaved["isActive"], true);
        assert_eq!(entry_unsaved["source"], "unsaved");
    }

    #[tokio::test]
    async fn pptx_follows_sld_id_lst_order_and_includes_speaker_notes() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        let pptx_path = workspace.join("ordered.pptx");
        {
            let mut buffer = std::io::Cursor::new(Vec::new());
            let mut zip = zip::ZipWriter::new(&mut buffer);
            let options = SimpleFileOptions::default();

            // presentation.xml lists rId2 (slide2.xml) BEFORE rId1 (slide1.xml)
            zip.start_file("ppt/presentation.xml", options).unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>"#,
            )
            .unwrap();
            zip.start_file("ppt/_rels/presentation.xml.rels", options)
                .unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>"#,
            )
            .unwrap();
            zip.start_file("ppt/slides/slide1.xml", options).unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SECOND_IN_PRESENTATION</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
            )
            .unwrap();
            zip.start_file("ppt/slides/slide2.xml", options).unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>FIRST_IN_PRESENTATION</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
            )
            .unwrap();
            zip.start_file("ppt/slides/_rels/slide2.xml.rels", options)
                .unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>"#,
            )
            .unwrap();
            zip.start_file("ppt/notesSlides/notesSlide2.xml", options)
                .unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>SPEAKER_NOTE_SLIDE_ONE_7712</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"#,
            )
            .unwrap();
            zip.finish().unwrap();
            std::fs::write(&pptx_path, buffer.into_inner()).unwrap();
        }

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let grant = state
            .files
            .access
            .grant_existing("window-a", &pptx_path, false, GrantSource::CurrentDocument)
            .unwrap();
        state.set_window_open_files("window-a", vec![grant.clone()]);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        let slide1 = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(grant.grant_id.clone()),
                    start_slide: Some(1),
                    end_slide: Some(1),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        let content = slide1["content"].as_str().unwrap();
        assert!(content.contains("FIRST_IN_PRESENTATION"));
        assert!(content.contains("SPEAKER_NOTE_SLIDE_ONE_7712"));
    }

    #[tokio::test]
    async fn large_text_streams_tail_block_without_poisoning_parse_cache_and_search_works() {
        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().join("app-data");
        let home_dir = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        // Write > 600 KiB text file (exceeds MAX_FULL_CACHE_TEXT_BYTES = 512 KiB).
        let big_txt = workspace.join("large.log");
        let mut content = String::new();
        for idx in 1..=6500 {
            if idx == 6450 {
                content.push_str("LINE_6450_TAIL_ANCHOR_9981\n");
            } else {
                content.push_str(&format!(
                    "Log line {idx:05}: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n"
                ));
            }
        }
        assert!(content.len() as u64 > MAX_FULL_CACHE_TEXT_BYTES);
        std::fs::write(&big_txt, &content).unwrap();

        let docx_path = workspace.join("indexed.docx");
        std::fs::write(
            &docx_path,
            build_multiblock_docx(20, 15, "INDEXED_SEARCH_ANCHOR_3319"),
        )
        .unwrap();

        let state = AppState::for_test(app_data, home_dir).unwrap();
        let big_grant = state
            .files
            .access
            .grant_existing("window-a", &big_txt, false, GrantSource::CurrentDocument)
            .unwrap();
        let docx_grant = state
            .files
            .access
            .grant_existing("window-a", &docx_path, false, GrantSource::CurrentDocument)
            .unwrap();
        state.set_window_open_files("window-a", vec![big_grant.clone(), docx_grant.clone()]);

        let provider =
            LocalWhitelistReferenceProvider::new(&state.agent_runtime, &state.files, Some(&state));
        let cancel = CancellationToken::new();

        // Streaming tail read reaches line 6450 without upfront truncation and does not poison cache.
        let tail = provider
            .read_slice(
                "window-a",
                &ReferenceReadRequest {
                    grant_id: Some(big_grant.grant_id.clone()),
                    start_block: Some(6449),
                    end_block: Some(6451),
                    ..ReferenceReadRequest::default()
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(tail["totalBlocks"], 6500);
        assert!(tail["content"]
            .as_str()
            .unwrap()
            .contains("LINE_6450_TAIL_ANCHOR_9981"));
        assert_eq!(state.agent_runtime.reference_cache.lock().entry_count(), 0);

        // search_reference_documents uses 13-index for open DOCX tab.
        let search_res = provider
            .search_documents_json(
                "window-a",
                &ReferenceSearchRequest {
                    query: "INDEXED_SEARCH_ANCHOR_3319".to_owned(),
                    grant_id: Some(docx_grant.grant_id.clone()),
                    parent_grant_id: None,
                    relative_path: None,
                    max_results: 10,
                    max_files: 10,
                },
                &cancel,
            )
            .await
            .unwrap();
        assert_eq!(search_res["success"], true);
        let hits = search_res["results"].as_array().unwrap();
        assert!(!hits.is_empty());
        assert_eq!(hits[0]["indexBacked"], true);
        assert!(hits[0]["excerpt"]
            .as_str()
            .unwrap()
            .contains("INDEXED_SEARCH_ANCHOR_3319"));
    }
}
