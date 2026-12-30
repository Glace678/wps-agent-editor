pub mod guard;
pub mod store;
#[cfg(test)]
mod tests;

use std::{
    fmt::{Display, Formatter},
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, Weak},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{
    documents::memory_tier::IndexCacheBudget,
    files::{access::AccessRegistry, path_key},
};

use self::{
    guard::{lock_and_verify_disk, resolve_authorized_path, verify_version_fresh},
    store::{
        DocumentIndexStore, EditorVersionState, IndexStoreStats, MemorySlotKey,
        MAX_DISK_ENTRY_BYTES, MAX_DISK_TOTAL_BYTES,
    },
};

pub const INDEX_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_MAX_SLICE_BYTES: usize = 16 * 1024;
pub const HARD_MAX_SLICE_BYTES: usize = 64 * 1024;
const DEFAULT_SEARCH_SNIPPET_BYTES: usize = 240;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocVersionKey {
    pub path_key: String,
    pub file_len: u64,
    pub modified_nanos: u128,
    pub editor_generation: u64,
    pub editor_revision: u64,
    pub dirty: bool,
}

impl DocVersionKey {
    pub fn from_disk(path_key: String, file_len: u64, modified_nanos: u128) -> Self {
        Self {
            path_key,
            file_len,
            modified_nanos,
            editor_generation: 0,
            editor_revision: 0,
            dirty: false,
        }
    }

    pub fn with_editor_state(
        mut self,
        editor_generation: u64,
        editor_revision: u64,
        dirty: bool,
    ) -> Self {
        self.editor_generation = editor_generation;
        self.editor_revision = editor_revision;
        self.dirty = dirty;
        self
    }

    /// Disk-state documents (`dirty == false` on both sides) validate against
    /// `(path_key, file_len, modified_nanos)`. Dirty/in-editor buffers also
    /// require matching `(editor_generation, editor_revision, dirty)`.
    pub fn matches_version(&self, other: &Self) -> bool {
        if self.path_key != other.path_key
            || self.file_len != other.file_len
            || self.modified_nanos != other.modified_nanos
        {
            return false;
        }
        if self.dirty || other.dirty {
            return self.dirty == other.dirty
                && self.editor_generation == other.editor_generation
                && self.editor_revision == other.editor_revision;
        }
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocumentFormat {
    Word,
    Pdf,
    Excel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WordBlockKind {
    Heading,
    Paragraph,
    Table,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum NodeLocator {
    Word {
        #[serde(skip_serializing_if = "Option::is_none")]
        node_id: Option<String>,
        heading_path: Vec<String>,
        block_kind: WordBlockKind,
        occurrence: u32,
        context_hash: String,
        fallback_block_index: u32,
    },
    Pdf {
        page: u32,
        outline_path: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        match_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        bbox: Option<[f32; 4]>,
    },
    Excel {
        sheet: String,
        range_a1: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        header_hash: Option<String>,
    },
}

impl NodeLocator {
    pub fn format(&self) -> DocumentFormat {
        match self {
            Self::Word { .. } => DocumentFormat::Word,
            Self::Pdf { .. } => DocumentFormat::Pdf,
            Self::Excel { .. } => DocumentFormat::Excel,
        }
    }

    fn estimated_bytes(&self) -> usize {
        match self {
            Self::Word {
                node_id,
                heading_path,
                context_hash,
                ..
            } => {
                let id_bytes = node_id.as_ref().map_or(0, String::len);
                let heading_bytes: usize = heading_path.iter().map(String::len).sum();
                id_bytes + heading_bytes + context_hash.len() + 32
            }
            Self::Pdf { outline_path, .. } => {
                let outline_bytes: usize = outline_path.iter().map(String::len).sum();
                outline_bytes + 32
            }
            Self::Excel {
                sheet,
                range_a1,
                header_hash,
            } => {
                let hash_bytes = header_hash.as_ref().map_or(0, String::len);
                sheet.len() + range_a1.len() + hash_bytes + 24
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableNodeRef {
    pub doc_version: DocVersionKey,
    pub format: DocumentFormat,
    pub locator: NodeLocator,
}

impl StableNodeRef {
    pub fn format_matches_locator(&self) -> bool {
        self.format == self.locator.format()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum IndexErrorCode {
    Unauthorized,
    StaleVersion,
    NotFound,
    LimitExceeded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedPageRange {
    pub start_offset: usize,
    pub end_offset: usize,
    pub max_slice_bytes: usize,
    pub total_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum IndexError {
    Unauthorized {
        message: String,
    },
    StaleVersion {
        message: String,
        expected_version: Box<DocVersionKey>,
        #[serde(skip_serializing_if = "Option::is_none")]
        current_version: Option<Box<DocVersionKey>>,
    },
    NotFound {
        message: String,
    },
    LimitExceeded {
        message: String,
        requested_bytes: usize,
        max_bytes: usize,
        suggested_range: SuggestedPageRange,
    },
}

impl IndexError {
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::Unauthorized {
            message: message.into(),
        }
    }

    pub fn stale_version(
        message: impl Into<String>,
        expected_version: DocVersionKey,
        current_version: Option<DocVersionKey>,
    ) -> Self {
        Self::StaleVersion {
            message: message.into(),
            expected_version: Box::new(expected_version),
            current_version: current_version.map(Box::new),
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound {
            message: message.into(),
        }
    }

    pub fn limit_exceeded(
        message: impl Into<String>,
        requested_bytes: usize,
        max_bytes: usize,
        suggested_range: SuggestedPageRange,
    ) -> Self {
        Self::LimitExceeded {
            message: message.into(),
            requested_bytes,
            max_bytes,
            suggested_range,
        }
    }

    pub fn code(&self) -> IndexErrorCode {
        match self {
            Self::Unauthorized { .. } => IndexErrorCode::Unauthorized,
            Self::StaleVersion { .. } => IndexErrorCode::StaleVersion,
            Self::NotFound { .. } => IndexErrorCode::NotFound,
            Self::LimitExceeded { .. } => IndexErrorCode::LimitExceeded,
        }
    }
}

impl Display for IndexError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unauthorized { message } => write!(formatter, "UNAUTHORIZED: {message}"),
            Self::StaleVersion { message, .. } => write!(formatter, "STALE_VERSION: {message}"),
            Self::NotFound { message } => write!(formatter, "NOT_FOUND: {message}"),
            Self::LimitExceeded {
                message,
                requested_bytes,
                max_bytes,
                ..
            } => write!(
                formatter,
                "LIMIT_EXCEEDED: {message} (requested {requested_bytes} bytes, max {max_bytes})"
            ),
        }
    }
}

impl std::error::Error for IndexError {}

pub type IndexResult<T> = Result<T, IndexError>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedNode {
    pub node_key: String,
    pub title: String,
    pub text: String,
    pub locator: NodeLocator,
}

impl IndexedNode {
    fn estimated_bytes(&self) -> usize {
        self.node_key.len() + self.title.len() + self.text.len() + self.locator.estimated_bytes()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentIndex {
    pub schema_version: u32,
    pub doc_version: DocVersionKey,
    pub format: DocumentFormat,
    pub nodes: Vec<IndexedNode>,
}

impl DocumentIndex {
    pub fn new(
        doc_version: DocVersionKey,
        format: DocumentFormat,
        nodes: Vec<IndexedNode>,
    ) -> Self {
        Self {
            schema_version: INDEX_SCHEMA_VERSION,
            doc_version,
            format,
            nodes,
        }
    }

    pub fn estimated_bytes(&self) -> usize {
        let base = self.doc_version.path_key.len() + 64;
        let nodes_bytes: usize = self.nodes.iter().map(IndexedNode::estimated_bytes).sum();
        base.saturating_add(nodes_bytes)
    }
}

pub struct IndexAccessContext<'a> {
    pub owner: &'a str,
    pub path: &'a str,
    pub grant_id: &'a str,
    pub expected_version: Option<&'a DocVersionKey>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexSearchQuery {
    pub query: String,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSearchHit {
    pub node_key: String,
    pub title: String,
    pub snippet: String,
    pub stable_ref: StableNodeRef,
}

fn default_max_slice_bytes() -> usize {
    DEFAULT_MAX_SLICE_BYTES
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSliceRequest {
    pub node_key: String,
    pub byte_offset: usize,
    #[serde(default)]
    pub requested_bytes: Option<usize>,
    #[serde(default = "default_max_slice_bytes")]
    pub max_slice_bytes: usize,
}

impl IndexSliceRequest {
    pub fn bounded(
        node_key: impl Into<String>,
        byte_offset: usize,
        max_slice_bytes: usize,
    ) -> Self {
        Self {
            node_key: node_key.into(),
            byte_offset,
            requested_bytes: None,
            max_slice_bytes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSliceResult {
    pub node_key: String,
    pub content: String,
    pub byte_offset: usize,
    pub byte_len: usize,
    pub total_bytes: usize,
    pub has_more: bool,
    pub stable_ref: StableNodeRef,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexLocateResult {
    pub node_key: String,
    pub title: String,
    pub stable_ref: StableNodeRef,
}

fn active_index_stores() -> &'static Mutex<Vec<Weak<Mutex<DocumentIndexStore>>>> {
    static STORES: OnceLock<Mutex<Vec<Weak<Mutex<DocumentIndexStore>>>>> = OnceLock::new();
    STORES.get_or_init(|| Mutex::new(Vec::new()))
}

fn register_store(store: &Arc<Mutex<DocumentIndexStore>>) {
    let mut stores = active_index_stores().lock();
    stores.retain(|weak| weak.strong_count() > 0);
    stores.push(Arc::downgrade(store));
}

/// Evicts cached document indexes (memory + disk) and increments `path_epoch`
/// for `path` across every live `DocumentIndexService` instance. Called at
/// save, rename, delete, and history-restore commit points.
pub fn evict_document_index_for_path(path: &Path) {
    let live_stores: Vec<Arc<Mutex<DocumentIndexStore>>> = {
        let mut stores = active_index_stores().lock();
        stores.retain(|weak| weak.strong_count() > 0);
        stores.iter().filter_map(Weak::upgrade).collect()
    };
    if live_stores.is_empty() {
        return;
    }
    let keys = path_keys_for_eviction(path);
    for store in live_stores {
        let mut guard = store.lock();
        for key in &keys {
            guard.evict_path_key(key);
        }
    }
}

fn path_keys_for_eviction(path: &Path) -> Vec<String> {
    let mut keys = Vec::with_capacity(2);
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let canonical_key = path_key(&canonical);
    keys.push(canonical_key.clone());
    let simplified_canonical = path_key(dunce::simplified(&canonical));
    if !keys.contains(&simplified_canonical) {
        keys.push(simplified_canonical);
    }
    let raw_key = path_key(path);
    if !keys.contains(&raw_key) {
        keys.push(raw_key);
    }
    let simplified_raw = path_key(dunce::simplified(path));
    if !keys.contains(&simplified_raw) {
        keys.push(simplified_raw);
    }
    keys
}

#[derive(Clone)]
pub struct DocumentIndexService {
    store: Arc<Mutex<DocumentIndexStore>>,
}

impl DocumentIndexService {
    pub fn new(cache_dir: PathBuf, budget: IndexCacheBudget) -> Self {
        Self::with_limits(
            cache_dir,
            budget,
            MAX_DISK_ENTRY_BYTES,
            MAX_DISK_TOTAL_BYTES,
        )
    }

    pub fn for_current_tier(cache_dir: PathBuf) -> Self {
        let store = Arc::new(Mutex::new(DocumentIndexStore::for_current_tier(cache_dir)));
        register_store(&store);
        Self { store }
    }

    pub fn with_limits(
        cache_dir: PathBuf,
        budget: IndexCacheBudget,
        max_disk_entry_bytes: usize,
        max_disk_total_bytes: usize,
    ) -> Self {
        let store = Arc::new(Mutex::new(DocumentIndexStore::new(
            cache_dir,
            budget,
            max_disk_entry_bytes,
            max_disk_total_bytes,
        )));
        register_store(&store);
        Self { store }
    }

    /// Loads an authorized, version-verified document index from memory or disk
    /// cache, or builds it via `builder`. Enforces `AccessRegistry::resolve`,
    /// `PATH_LOCKS`, `ensure_grant_active`, disk stat verification, and the
    /// `path_epoch` fence so concurrent invalidations never backfill stale data.
    pub async fn build_or_load<F, Fut>(
        &self,
        access: &AccessRegistry,
        owner: &str,
        path: &str,
        grant_id: &str,
        format: DocumentFormat,
        builder: F,
    ) -> IndexResult<Arc<DocumentIndex>>
    where
        F: FnOnce(PathBuf, DocVersionKey) -> Fut,
        Fut: Future<Output = IndexResult<DocumentIndex>>,
    {
        let canonical = resolve_authorized_path(access, owner, path, grant_id, None)?;
        let canonical_key = path_key(dunce::simplified(&canonical));

        let (initial_version, epoch_snapshot) = {
            let (_path_guard, file_len, modified_nanos) =
                lock_and_verify_disk(access, owner, grant_id, &canonical, None).await?;
            let mut store = self.store.lock();
            let current_version =
                compose_version_key(&store, owner, &canonical_key, file_len, modified_nanos);
            if let Some(hit) = store.load_or_promote(owner, &canonical_key, &current_version) {
                store.record_window_ref(owner, &canonical_key);
                return Ok(hit);
            }
            let epoch = store.epoch_snapshot(&canonical_key);
            (current_version, epoch)
        };

        let mut built = builder(canonical.clone(), initial_version.clone()).await?;
        built.schema_version = INDEX_SCHEMA_VERSION;
        built.format = format;
        built.doc_version = initial_version.clone();

        let (_path_guard, latest_len, latest_mtime) =
            lock_and_verify_disk(access, owner, grant_id, &canonical, Some(&initial_version))
                .await?;

        let mut store = self.store.lock();
        let latest_version =
            compose_version_key(&store, owner, &canonical_key, latest_len, latest_mtime);
        if !store.matches_epoch(&canonical_key, epoch_snapshot)
            || !initial_version.matches_version(&latest_version)
        {
            return Err(IndexError::stale_version(
                "Document changed while index was being built",
                initial_version,
                Some(latest_version),
            ));
        }

        let shared = Arc::new(built);
        let slot_key = MemorySlotKey::for_version(owner, &canonical_key, &initial_version);
        store.insert_with_disk(slot_key, Arc::clone(&shared), !initial_version.dirty)?;
        store.record_window_ref(owner, &canonical_key);
        Ok(shared)
    }

    /// Inserts an in-memory dirty-buffer index for an open editor document.
    /// Dirty indexes are never written to disk snapshots and are tied to the
    /// window's `(editor_generation, editor_revision)`.
    pub async fn put_dirty_index(
        &self,
        access: &AccessRegistry,
        ctx: &IndexAccessContext<'_>,
        editor_state: EditorVersionState,
        format: DocumentFormat,
        nodes: Vec<IndexedNode>,
    ) -> IndexResult<Arc<DocumentIndex>> {
        let canonical = resolve_authorized_path(access, ctx.owner, ctx.path, ctx.grant_id, None)?;
        let canonical_key = path_key(dunce::simplified(&canonical));
        let (_path_guard, file_len, modified_nanos) =
            lock_and_verify_disk(access, ctx.owner, ctx.grant_id, &canonical, None).await?;
        let doc_version = DocVersionKey::from_disk(canonical_key.clone(), file_len, modified_nanos)
            .with_editor_state(
                editor_state.editor_generation,
                editor_state.editor_revision,
                true,
            );
        let index = Arc::new(DocumentIndex::new(doc_version, format, nodes));

        let mut store = self.store.lock();
        let slot_key = MemorySlotKey::dirty(ctx.owner, &canonical_key);
        store.insert_with_disk(slot_key, Arc::clone(&index), false)?;
        store.set_editor_state(
            ctx.owner,
            &canonical_key,
            EditorVersionState {
                editor_generation: editor_state.editor_generation,
                editor_revision: editor_state.editor_revision,
                dirty: true,
            },
        );
        store.bump_path_epoch(&canonical_key);
        Ok(index)
    }

    /// Records an editor revision update (e.g. after `markUserEdit` or an agent
    /// write tool), evicts this window's cached dirty index, and bumps
    /// `path_epoch` to fence concurrent builds.
    pub async fn notify_editor_revision(
        &self,
        access: &AccessRegistry,
        ctx: &IndexAccessContext<'_>,
        editor_state: EditorVersionState,
    ) -> IndexResult<DocVersionKey> {
        let canonical = resolve_authorized_path(access, ctx.owner, ctx.path, ctx.grant_id, None)?;
        let canonical_key = path_key(dunce::simplified(&canonical));
        let (_path_guard, file_len, modified_nanos) =
            lock_and_verify_disk(access, ctx.owner, ctx.grant_id, &canonical, None).await?;
        let updated_version =
            DocVersionKey::from_disk(canonical_key.clone(), file_len, modified_nanos)
                .with_editor_state(
                    editor_state.editor_generation,
                    editor_state.editor_revision,
                    editor_state.dirty,
                );

        let mut store = self.store.lock();
        store.set_editor_state(ctx.owner, &canonical_key, editor_state);
        store.evict_dirty_for_owner(ctx.owner, &canonical_key);
        store.bump_path_epoch(&canonical_key);
        Ok(updated_version)
    }

    /// Searches indexed nodes for `query`, enforcing authorization, `PATH_LOCKS`
    /// serialization, and lightweight `fs::metadata` freshness checks before
    /// returning any hit.
    pub async fn search(
        &self,
        access: &AccessRegistry,
        ctx: &IndexAccessContext<'_>,
        query: &IndexSearchQuery,
    ) -> IndexResult<Vec<IndexSearchHit>> {
        let index = self.load_fresh_index(access, ctx).await?;
        let needle = query.query.trim().to_lowercase();
        let limit = if query.limit == 0 { 20 } else { query.limit };
        let mut hits = Vec::new();
        for node in &index.nodes {
            if hits.len() >= limit {
                break;
            }
            let title_match = needle.is_empty() || node.title.to_lowercase().contains(&needle);
            let text_match = !title_match && node.text.to_lowercase().contains(&needle);
            if title_match || text_match {
                let snippet = bounded_snippet(&node.text, DEFAULT_SEARCH_SNIPPET_BYTES);
                hits.push(IndexSearchHit {
                    node_key: node.node_key.clone(),
                    title: node.title.clone(),
                    snippet,
                    stable_ref: StableNodeRef {
                        doc_version: index.doc_version.clone(),
                        format: index.format,
                        locator: node.locator.clone(),
                    },
                });
            }
        }
        Ok(hits)
    }

    /// Returns a bounded slice of `req.node_key`. If the requested byte span
    /// exceeds the safe slice budget or cannot advance by at least one complete
    /// UTF-8 character, returns `IndexError::LimitExceeded` with an explicit
    /// `SuggestedPageRange` instead of silently truncating or returning zero progress.
    pub async fn slice_node(
        &self,
        access: &AccessRegistry,
        ctx: &IndexAccessContext<'_>,
        req: &IndexSliceRequest,
    ) -> IndexResult<IndexSliceResult> {
        let index = self.load_fresh_index(access, ctx).await?;
        let node = index
            .nodes
            .iter()
            .find(|candidate| candidate.node_key == req.node_key)
            .ok_or_else(|| {
                IndexError::not_found(format!("Indexed node '{}' was not found", req.node_key))
            })?;

        let total_bytes = node.text.len();
        if req.byte_offset > total_bytes {
            return Err(IndexError::not_found(format!(
                "Byte offset {} is beyond node '{}' length ({} bytes)",
                req.byte_offset, req.node_key, total_bytes
            )));
        }

        let effective_budget = req.max_slice_bytes.min(HARD_MAX_SLICE_BYTES);
        let safe_start = floor_char_boundary(&node.text, req.byte_offset);
        let remaining_bytes = total_bytes.saturating_sub(safe_start);
        let requested_bytes = req.requested_bytes.unwrap_or(remaining_bytes);
        let next_char_len = node.text[safe_start..]
            .chars()
            .next()
            .map_or(0, char::len_utf8);

        let budget_too_small_for_char =
            safe_start < total_bytes && next_char_len > effective_budget;
        if effective_budget == 0 || requested_bytes > effective_budget || budget_too_small_for_char
        {
            let suggested_budget = if effective_budget == 0 || budget_too_small_for_char {
                next_char_len.max(DEFAULT_MAX_SLICE_BYTES)
            } else {
                effective_budget
            };
            let min_end = safe_start.saturating_add(next_char_len).min(total_bytes);
            let raw_suggested_end = safe_start.saturating_add(suggested_budget).min(total_bytes);
            let suggested_end = floor_char_boundary(&node.text, raw_suggested_end).max(min_end);
            return Err(IndexError::limit_exceeded(
                "Requested slice exceeds safe byte budget; paginate using suggestedRange",
                requested_bytes,
                effective_budget,
                SuggestedPageRange {
                    start_offset: safe_start,
                    end_offset: suggested_end,
                    max_slice_bytes: suggested_budget,
                    total_bytes,
                },
            ));
        }

        let raw_end = safe_start.saturating_add(requested_bytes).min(total_bytes);
        let safe_end = floor_char_boundary(&node.text, raw_end);
        if safe_start < total_bytes && safe_end == safe_start {
            let suggested_budget = next_char_len.max(DEFAULT_MAX_SLICE_BYTES);
            let min_end = safe_start.saturating_add(next_char_len).min(total_bytes);
            let raw_suggested_end = safe_start.saturating_add(suggested_budget).min(total_bytes);
            let suggested_end = floor_char_boundary(&node.text, raw_suggested_end).max(min_end);
            return Err(IndexError::limit_exceeded(
                "Requested slice cannot fit the next UTF-8 character; paginate using suggestedRange",
                requested_bytes,
                effective_budget,
                SuggestedPageRange {
                    start_offset: safe_start,
                    end_offset: suggested_end,
                    max_slice_bytes: suggested_budget,
                    total_bytes,
                },
            ));
        }

        let content = node.text[safe_start..safe_end].to_owned();
        let byte_len = content.len();
        let has_more = safe_end < total_bytes;

        Ok(IndexSliceResult {
            node_key: node.node_key.clone(),
            content,
            byte_offset: safe_start,
            byte_len,
            total_bytes,
            has_more,
            stable_ref: StableNodeRef {
                doc_version: index.doc_version.clone(),
                format: index.format,
                locator: node.locator.clone(),
            },
        })
    }

    /// Resolves a `StableNodeRef` read-only anchor against the current fresh
    /// document index, failing explicitly with `STALE_VERSION` or `NOT_FOUND`.
    pub async fn locate_node(
        &self,
        access: &AccessRegistry,
        ctx: &IndexAccessContext<'_>,
        target: &StableNodeRef,
    ) -> IndexResult<IndexLocateResult> {
        if !target.format_matches_locator() {
            return Err(IndexError::not_found(
                "StableNodeRef format does not match locator kind",
            ));
        }
        let locate_ctx = IndexAccessContext {
            owner: ctx.owner,
            path: ctx.path,
            grant_id: ctx.grant_id,
            expected_version: Some(&target.doc_version),
        };
        let index = self.load_fresh_index(access, &locate_ctx).await?;
        if index.format != target.format {
            return Err(IndexError::not_found(
                "Target StableNodeRef format does not match indexed document format",
            ));
        }
        let node = index
            .nodes
            .iter()
            .find(|candidate| candidate.locator == target.locator)
            .ok_or_else(|| {
                IndexError::not_found("Target StableNodeRef locator was not found in index")
            })?;

        Ok(IndexLocateResult {
            node_key: node.node_key.clone(),
            title: node.title.clone(),
            stable_ref: StableNodeRef {
                doc_version: index.doc_version.clone(),
                format: index.format,
                locator: node.locator.clone(),
            },
        })
    }

    pub fn evict_path(&self, path: &Path) {
        let keys = path_keys_for_eviction(path);
        let mut store = self.store.lock();
        for key in &keys {
            store.evict_path_key(key);
        }
    }

    pub fn evict_memory_for_path(&self, path: &Path) {
        let keys = path_keys_for_eviction(path);
        let mut store = self.store.lock();
        for key in &keys {
            store.evict_memory_only(key);
        }
    }

    pub fn release_window_paths(&self, owner: &str, removed_path_keys: &[String]) {
        if removed_path_keys.is_empty() {
            return;
        }
        let mut store = self.store.lock();
        store.release_window_paths(owner, removed_path_keys);
    }

    pub fn revoke_window(&self, owner: &str) {
        let mut store = self.store.lock();
        let _ = store.revoke_window(owner);
    }

    pub fn clear_memory(&self) {
        let mut store = self.store.lock();
        store.clear_memory();
    }

    pub fn stats(&self) -> IndexStoreStats {
        self.store.lock().stats()
    }

    async fn load_fresh_index(
        &self,
        access: &AccessRegistry,
        ctx: &IndexAccessContext<'_>,
    ) -> IndexResult<Arc<DocumentIndex>> {
        let canonical = resolve_authorized_path(
            access,
            ctx.owner,
            ctx.path,
            ctx.grant_id,
            ctx.expected_version,
        )?;
        let canonical_key = path_key(dunce::simplified(&canonical));
        let (_path_guard, file_len, modified_nanos) = match lock_and_verify_disk(
            access,
            ctx.owner,
            ctx.grant_id,
            &canonical,
            ctx.expected_version,
        )
        .await
        {
            Ok(verified) => verified,
            Err(error) => {
                if !matches!(error, IndexError::Unauthorized { .. }) {
                    let mut store = self.store.lock();
                    store.evict_path_key(&canonical_key);
                }
                return Err(error);
            }
        };

        let mut store = self.store.lock();
        let current_version =
            compose_version_key(&store, ctx.owner, &canonical_key, file_len, modified_nanos);
        let slot_key = MemorySlotKey::for_version(ctx.owner, &canonical_key, &current_version);

        if let Some(expected) = ctx.expected_version {
            if let Err(stale) = verify_version_fresh(expected, &current_version) {
                let disk_changed = expected.file_len != current_version.file_len
                    || expected.modified_nanos != current_version.modified_nanos;
                if disk_changed {
                    store.evict_path_key(&canonical_key);
                } else if expected.dirty {
                    let owner_dirty_slot = MemorySlotKey::dirty(ctx.owner, &canonical_key);
                    if let Some(mem) = store.get_memory(&owner_dirty_slot) {
                        if !mem.doc_version.matches_version(&current_version) {
                            store.evict_memory_slot(&owner_dirty_slot);
                        }
                    }
                }
                return Err(stale);
            }
        }

        if let Some(mem) = store.get_memory(&slot_key) {
            if !mem.doc_version.matches_version(&current_version) {
                let stale_expected = mem.doc_version.clone();
                let disk_changed = mem.doc_version.file_len != current_version.file_len
                    || mem.doc_version.modified_nanos != current_version.modified_nanos;
                if disk_changed {
                    store.evict_path_key(&canonical_key);
                } else {
                    store.evict_memory_slot(&slot_key);
                }
                return Err(IndexError::stale_version(
                    "Cached document index does not match current file metadata or editor revision",
                    stale_expected,
                    Some(current_version),
                ));
            }
            store.record_window_ref(ctx.owner, &canonical_key);
            return Ok(mem);
        }

        if let Some(disk_hit) = store.load_or_promote(ctx.owner, &canonical_key, &current_version) {
            store.record_window_ref(ctx.owner, &canonical_key);
            return Ok(disk_hit);
        }

        if let Some(expected) = ctx.expected_version {
            return Err(IndexError::stale_version(
                "Document index was invalidated or evicted",
                expected.clone(),
                Some(current_version),
            ));
        }

        Err(IndexError::not_found(format!(
            "No index is currently cached for {}",
            canonical.display()
        )))
    }
}

fn compose_version_key(
    store: &DocumentIndexStore,
    owner: &str,
    path_key: &str,
    file_len: u64,
    modified_nanos: u128,
) -> DocVersionKey {
    let base = DocVersionKey::from_disk(path_key.to_owned(), file_len, modified_nanos);
    match store.editor_state(owner, path_key) {
        Some(editor) => base.with_editor_state(
            editor.editor_generation,
            editor.editor_revision,
            editor.dirty,
        ),
        None => base,
    }
}

fn floor_char_boundary(text: &str, mut index: usize) -> usize {
    if index >= text.len() {
        return text.len();
    }
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn bounded_snippet(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let end = floor_char_boundary(text, max_bytes);
    text[..end].to_owned()
}
