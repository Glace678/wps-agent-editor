use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::RwLock,
    time::{Duration, Instant},
};

use uuid::Uuid;

use crate::error::{codes, AppError, AppResult};

use super::{app_error, models::GrantedPath, path_key, path_string};

/// Hard cap on how many `GrantSource::Child` grants a single owner may hold at
/// once. Repeated directory listings reuse an existing child grant, so this only
/// backstops genuinely distinct paths and bounds registry growth over a long
/// window.
const MAX_CHILD_GRANTS_PER_OWNER: usize = 2048;
const MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER: usize = 128;
const MAX_DIALOG_GRANTS_PER_OWNER: usize = 128;
const MAX_ATTACHMENT_GRANTS_PER_OWNER: usize = 128;
const MAX_SESSION_GRANTS_PER_OWNER: usize = 128;
const MAX_RECENT_GRANTS_PER_OWNER: usize = 64;
const MAX_SAVE_DIALOG_GRANTS_PER_OWNER: usize = 64;
const MAX_STARTUP_GRANTS_PER_OWNER: usize = 64;
const MAX_DRAG_DROP_GRANTS_PER_OWNER: usize = 64;
const MAX_HOME_GRANTS_PER_OWNER: usize = 8;
/// Minimum `expiring` heap length before dead tombstones trigger compaction.
const EXPIRING_COMPACT_MIN_LEN: usize = 256;

/// The trusted action which caused the native side to mint an opaque path grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GrantSource {
    Dialog,
    Attachment,
    Recent,
    Startup,
    DragDrop,
    Child,
    Home,
    SaveDialog,
    CurrentDocument,
    Session,
}

impl GrantSource {
    fn max_per_owner(self) -> usize {
        match self {
            Self::Child => MAX_CHILD_GRANTS_PER_OWNER,
            Self::CurrentDocument => MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER,
            Self::Dialog => MAX_DIALOG_GRANTS_PER_OWNER,
            Self::Attachment => MAX_ATTACHMENT_GRANTS_PER_OWNER,
            Self::Session => MAX_SESSION_GRANTS_PER_OWNER,
            Self::Recent => MAX_RECENT_GRANTS_PER_OWNER,
            Self::SaveDialog => MAX_SAVE_DIALOG_GRANTS_PER_OWNER,
            Self::Startup => MAX_STARTUP_GRANTS_PER_OWNER,
            Self::DragDrop => MAX_DRAG_DROP_GRANTS_PER_OWNER,
            Self::Home => MAX_HOME_GRANTS_PER_OWNER,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GrantLookupKey {
    owner: String,
    source: GrantSource,
    writable: bool,
    is_directory: bool,
    path_key: String,
}

#[derive(Debug, Clone)]
struct Grant {
    owner: String,
    path: PathBuf,
    path_key: String,
    writable: bool,
    is_directory: bool,
    source: GrantSource,
    expires_at: Option<Instant>,
    last_touched: u64,
}

impl Grant {
    fn lookup_key(&self) -> GrantLookupKey {
        GrantLookupKey {
            owner: self.owner.clone(),
            source: self.source,
            writable: self.writable,
            is_directory: self.is_directory,
            path_key: self.path_key.clone(),
        }
    }
}

#[derive(Default)]
struct OwnerSourceBucket {
    queue: VecDeque<(String, u64)>,
    live: usize,
}

#[derive(Default)]
struct AccessRegistryState {
    grants: HashMap<String, Grant>,
    /// O(1) lookup index for reusing existing grants by
    /// `(owner, source, writable, is_directory, canonical_path_key)`.
    by_key: HashMap<GrantLookupKey, String>,
    /// Per-(owner, source) generational LRU eviction queues so high-churn
    /// sources cannot starve or evict long-lived grants such as `Home` or
    /// `Dialog`, and frequently reused grants stay ahead of stale entries.
    owner_buckets: HashMap<(String, GrantSource), OwnerSourceBucket>,
    /// Min-heap of expiring grant deadlines for O(1) amortized expiry sweeps.
    expiring: BinaryHeap<Reverse<(Instant, String)>>,
    /// Number of currently live grants with `expires_at.is_some()`.
    live_expiring: usize,
    /// Monotonically increasing sequence number for lazy generational LRU.
    touch_seq: u64,
}

impl AccessRegistryState {
    fn next_touch_seq(&mut self) -> u64 {
        self.touch_seq = self.touch_seq.saturating_add(1);
        self.touch_seq
    }

    fn touch_grant(&mut self, grant_id: &str) {
        let Some((owner, source)) = self
            .grants
            .get(grant_id)
            .map(|grant| (grant.owner.clone(), grant.source))
        else {
            return;
        };
        let seq = self.next_touch_seq();
        if let Some(grant) = self.grants.get_mut(grant_id) {
            grant.last_touched = seq;
        }
        let bucket = self
            .owner_buckets
            .entry((owner.clone(), source))
            .or_default();
        bucket.queue.push_back((grant_id.to_owned(), seq));
        self.maybe_compact_bucket_queue(&owner, source);
    }

    fn maybe_compact_bucket_queue(&mut self, owner: &str, source: GrantSource) {
        let cap = source.max_per_owner();
        let bucket_key = (owner.to_owned(), source);
        if let Some(bucket) = self.owner_buckets.get_mut(&bucket_key) {
            if bucket.queue.len() > cap.saturating_mul(2) {
                let grants = &self.grants;
                bucket.queue.retain(|(id, seq)| {
                    grants
                        .get(id)
                        .is_some_and(|grant| grant.last_touched == *seq)
                });
            }
        }
    }
    fn compact_expiring(&mut self) {
        let grants = &self.grants;
        self.expiring.retain(|Reverse((deadline, grant_id))| {
            grants
                .get(grant_id)
                .and_then(|grant| grant.expires_at)
                .is_some_and(|current_deadline| current_deadline == *deadline)
        });
        let shrink_threshold = self
            .expiring
            .len()
            .saturating_mul(4)
            .max(EXPIRING_COMPACT_MIN_LEN.saturating_mul(2));
        if self.expiring.capacity() > shrink_threshold {
            let target_capacity = self
                .expiring
                .len()
                .saturating_mul(2)
                .max(EXPIRING_COMPACT_MIN_LEN);
            self.expiring.shrink_to(target_capacity);
        }
    }

    fn maybe_compact_expiring(&mut self) {
        let threshold = self
            .live_expiring
            .saturating_mul(2)
            .max(EXPIRING_COMPACT_MIN_LEN);
        if self.expiring.len() > threshold {
            self.compact_expiring();
        }
    }

    fn remove_by_id(&mut self, grant_id: &str) -> Option<Grant> {
        let removed = self.grants.remove(grant_id)?;
        let key = removed.lookup_key();
        if self
            .by_key
            .get(&key)
            .is_some_and(|existing| existing == grant_id)
        {
            self.by_key.remove(&key);
        }
        let bucket_key = (removed.owner.clone(), removed.source);
        if let Some(bucket) = self.owner_buckets.get_mut(&bucket_key) {
            bucket.live = bucket.live.saturating_sub(1);
            if bucket.live == 0 {
                self.owner_buckets.remove(&bucket_key);
            }
        }
        if removed.expires_at.is_some() {
            self.live_expiring = self.live_expiring.saturating_sub(1);
            self.maybe_compact_expiring();
        }
        Some(removed)
    }

    fn sweep_expired(&mut self, now: Instant) {
        while let Some(Reverse((deadline, _))) = self.expiring.peek() {
            if *deadline > now {
                break;
            }
            let Some(Reverse((deadline, grant_id))) = self.expiring.pop() else {
                break;
            };
            let is_still_expired = self
                .grants
                .get(&grant_id)
                .and_then(|grant| grant.expires_at)
                .is_some_and(|current_deadline| {
                    current_deadline <= deadline && current_deadline <= now
                });
            if is_still_expired {
                self.remove_by_id(&grant_id);
            }
        }
    }

    fn enforce_budget(&mut self, owner: &str, source: GrantSource) {
        let cap = source.max_per_owner();
        let bucket_key = (owner.to_owned(), source);
        loop {
            let needs_eviction = self
                .owner_buckets
                .get(&bucket_key)
                .is_some_and(|bucket| bucket.live >= cap);
            if !needs_eviction {
                break;
            }
            let oldest = self
                .owner_buckets
                .get_mut(&bucket_key)
                .and_then(|bucket| bucket.queue.pop_front());
            let Some((oldest_id, oldest_seq)) = oldest else {
                break;
            };
            let is_current = self
                .grants
                .get(&oldest_id)
                .is_some_and(|grant| grant.last_touched == oldest_seq);
            if is_current {
                self.remove_by_id(&oldest_id);
            }
        }
        // Compact stale tombstones and superseded generations when queue grows beyond 2x cap.
        self.maybe_compact_bucket_queue(owner, source);
    }
}

/// Read-only descriptor for a workspace root directory explicitly authorized
/// for a window via `GrantSource::Dialog` or `GrantSource::Session`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedWorkspaceDirectory {
    pub grant_id: String,
    pub path: PathBuf,
    pub source: GrantSource,
}

#[derive(Default)]
pub struct AccessRegistry {
    state: RwLock<AccessRegistryState>,
}

impl AccessRegistry {
    pub fn grant_existing(
        &self,
        owner: &str,
        path: &Path,
        writable: bool,
        source: GrantSource,
    ) -> AppResult<GrantedPath> {
        self.grant_existing_with_expiry(owner, path, writable, source, source_expiry(source))
    }

    fn grant_existing_with_expiry(
        &self,
        owner: &str,
        path: &Path,
        writable: bool,
        source: GrantSource,
        expires_after: Option<Duration>,
    ) -> AppResult<GrantedPath> {
        validate_owner(owner)?;
        if source == GrantSource::DragDrop {
            let link_metadata = std::fs::symlink_metadata(path)
                .map_err(|error| io_error("grant-existing", path, error))?;
            if link_metadata.file_type().is_symlink() && std::fs::canonicalize(path).is_err() {
                return Err(app_error(
                    codes::ACCESS_DENIED,
                    "Dangling symlinks are not allowed",
                ));
            }
        }
        let canonical =
            std::fs::canonicalize(path).map_err(|error| io_error("grant-existing", path, error))?;
        let metadata = std::fs::metadata(&canonical)
            .map_err(|error| io_error("grant-existing", &canonical, error))?;
        if source == GrantSource::DragDrop {
            if !metadata.is_file() {
                return Err(app_error(
                    codes::INVALID_PATH,
                    "Drag-and-drop grants only allow regular files",
                ));
            }
            if is_sensitive_drag_drop_path(&canonical) {
                return Err(app_error(
                    codes::ACCESS_DENIED,
                    "Sensitive system or credential paths cannot be granted via drag-and-drop",
                ));
            }
        }
        self.insert(
            owner,
            canonical,
            writable,
            metadata.is_dir(),
            source,
            expires_after,
        )
    }

    /// Mint a grant for an entry discovered below an already resolved directory.
    /// The child can never be more permissive than its parent grant.
    pub fn grant_child(
        &self,
        owner: &str,
        parent_grant_id: &str,
        granted_directory: &Path,
        child: &Path,
    ) -> AppResult<GrantedPath> {
        let parent = self.checked_grant(owner, parent_grant_id, false, Some(true))?;
        let root = std::fs::canonicalize(granted_directory)
            .map_err(|error| io_error("grant-child-root", granted_directory, error))?;
        if path_key(&parent.path) != path_key(&root) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The parent grant does not match the requested directory",
            ));
        }
        let canonical =
            std::fs::canonicalize(child).map_err(|error| io_error("grant-child", child, error))?;
        if canonical == root || !is_within(&canonical, &root) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The requested child escapes the granted directory",
            ));
        }
        let metadata = std::fs::metadata(&canonical)
            .map_err(|error| io_error("grant-child", &canonical, error))?;
        // Reuse an existing child grant for this owner and canonical path in O(1)
        // under a single write lock so repeated directory listings return stable
        // grant ids instead of minting unbounded UUIDs.
        let mut state = self.state.write().map_err(lock_error)?;
        let now = Instant::now();
        self.insert_unlocked(
            &mut state,
            now,
            owner,
            canonical,
            parent.writable,
            metadata.is_dir(),
            GrantSource::Child,
            None,
        )
    }

    /// Transfer a path capability to another window without increasing its access.
    pub fn derive_for_owner(
        &self,
        source_owner: &str,
        target_owner: &str,
        path: &str,
        grant_id: &str,
        source: GrantSource,
    ) -> AppResult<GrantedPath> {
        let requested = normalize_requested(Path::new(path))?;
        let grant = self.checked_grant(source_owner, grant_id, false, None)?;
        if path_key(&grant.path) != path_key(&requested) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The grant does not match the requested path",
            ));
        }
        let derived_source = if grant.source == GrantSource::Attachment {
            GrantSource::Attachment
        } else {
            source
        };
        let mut state = self.state.write().map_err(lock_error)?;
        let now = Instant::now();
        let source_deadline = source_expiry(source).and_then(|duration| now.checked_add(duration));
        let expires_at = match (grant.expires_at, source_deadline) {
            (Some(parent_deadline), Some(target_deadline)) => {
                Some(parent_deadline.min(target_deadline))
            }
            (Some(parent_deadline), None) => Some(parent_deadline),
            (None, Some(target_deadline)) => Some(target_deadline),
            (None, None) => None,
        };
        self.insert_unlocked(
            &mut state,
            now,
            target_owner,
            grant.path,
            grant.writable,
            grant.is_directory,
            derived_source,
            expires_at,
        )
    }

    pub fn grant_save_target(&self, owner: &str, path: &Path) -> AppResult<GrantedPath> {
        validate_owner(owner)?;
        let file_name = path
            .file_name()
            .filter(|name| !name.is_empty())
            .ok_or_else(|| {
                app_error(
                    codes::INVALID_PATH,
                    "A save target must include a file name",
                )
            })?;
        if file_name == "." || file_name == ".." {
            return Err(app_error(codes::INVALID_PATH, "Invalid save target"));
        }

        let target = match std::fs::symlink_metadata(path) {
            Ok(metadata) => {
                let canonical = if metadata.file_type().is_symlink() {
                    std::fs::canonicalize(path).map_err(|_| {
                        app_error(codes::ACCESS_DENIED, "Dangling symlinks are not allowed")
                    })?
                } else {
                    std::fs::canonicalize(path)
                        .map_err(|error| io_error("grant-save", path, error))?
                };
                if !std::fs::metadata(&canonical)
                    .map_err(|error| io_error("grant-save", &canonical, error))?
                    .is_file()
                {
                    return Err(app_error(
                        codes::INVALID_PATH,
                        "The save target is not a file",
                    ));
                }
                canonical
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let parent = path.parent().ok_or_else(|| {
                    app_error(codes::INVALID_PATH, "The save target has no parent")
                })?;
                std::fs::canonicalize(parent)
                    .map_err(|error| io_error("grant-save", parent, error))?
                    .join(file_name)
            }
            Err(error) => return Err(io_error("grant-save", path, error)),
        };
        self.insert(
            owner,
            target,
            true,
            false,
            GrantSource::SaveDialog,
            source_expiry(GrantSource::SaveDialog),
        )
    }

    /// Promote a live, writable, non-directory `GrantSource::SaveDialog` grant
    /// to `GrantSource::CurrentDocument` in-place after its target exists on
    /// disk as a regular file. Returns `Ok(true)` when promoted, or `Ok(false)`
    /// when the grant is already another source (such as `CurrentDocument` or
    /// `Dialog`).
    pub fn promote_save_dialog_to_current_document(
        &self,
        owner: &str,
        grant_id: &str,
    ) -> AppResult<bool> {
        validate_owner(owner)?;
        if grant_id.trim().is_empty() {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "An opaque path grant is required",
            ));
        }

        let snapshot = {
            let state = self.state.read().map_err(lock_error)?;
            state.grants.get(grant_id).cloned().ok_or_else(|| {
                app_error(codes::ACCESS_DENIED, "The path grant is invalid or expired")
            })?
        };
        if snapshot.owner != owner {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The path grant belongs to another window",
            ));
        }
        if snapshot
            .expires_at
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            self.revoke(owner, grant_id);
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The path grant has expired",
            ));
        }
        if snapshot.source != GrantSource::SaveDialog {
            return Ok(false);
        }
        if !snapshot.writable {
            return Err(app_error(codes::ACCESS_DENIED, "The grant is read-only"));
        }
        if snapshot.is_directory {
            return Err(app_error(
                codes::INVALID_PATH,
                "The grant has the wrong path type",
            ));
        }

        let link_metadata = std::fs::symlink_metadata(&snapshot.path)
            .map_err(|error| io_error("promote-save-grant", &snapshot.path, error))?;
        let canonical = if link_metadata.file_type().is_symlink() {
            std::fs::canonicalize(&snapshot.path)
                .map_err(|_| app_error(codes::ACCESS_DENIED, "Dangling symlinks are not allowed"))?
        } else {
            std::fs::canonicalize(&snapshot.path)
                .map_err(|error| io_error("promote-save-grant", &snapshot.path, error))?
        };
        if !std::fs::metadata(&canonical)
            .map_err(|error| io_error("promote-save-grant", &canonical, error))?
            .is_file()
        {
            return Err(app_error(
                codes::INVALID_PATH,
                "The save target is not a file",
            ));
        }
        let new_path_key = path_key(&canonical);
        if new_path_key != snapshot.path_key {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The granted path changed after access was authorized",
            ));
        }

        let mut state = self.state.write().map_err(lock_error)?;
        let now = Instant::now();
        let (old_lookup_key, had_expiry, writable, is_directory) = {
            let grant = state.grants.get(grant_id).ok_or_else(|| {
                app_error(codes::ACCESS_DENIED, "The path grant is invalid or expired")
            })?;
            if grant.owner != owner {
                return Err(app_error(
                    codes::ACCESS_DENIED,
                    "The path grant belongs to another window",
                ));
            }
            if grant.expires_at.is_some_and(|deadline| now >= deadline) {
                state.remove_by_id(grant_id);
                return Err(app_error(
                    codes::ACCESS_DENIED,
                    "The path grant has expired",
                ));
            }
            if grant.source != GrantSource::SaveDialog {
                return Ok(false);
            }
            if !grant.writable {
                return Err(app_error(codes::ACCESS_DENIED, "The grant is read-only"));
            }
            if grant.is_directory {
                return Err(app_error(
                    codes::INVALID_PATH,
                    "The grant has the wrong path type",
                ));
            }
            if grant.path_key != new_path_key {
                return Err(app_error(
                    codes::ACCESS_DENIED,
                    "The granted path changed after access was authorized",
                ));
            }
            (
                grant.lookup_key(),
                grant.expires_at.is_some(),
                grant.writable,
                grant.is_directory,
            )
        };

        state.sweep_expired(now);
        // Re-check existence after sweep (our grant is guaranteed non-expired above).
        if !state.grants.contains_key(grant_id) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The path grant is invalid or expired",
            ));
        }

        state.enforce_budget(owner, GrantSource::CurrentDocument);

        if state
            .by_key
            .get(&old_lookup_key)
            .is_some_and(|existing| existing == grant_id)
        {
            state.by_key.remove(&old_lookup_key);
        }
        let new_lookup_key = GrantLookupKey {
            owner: owner.to_owned(),
            source: GrantSource::CurrentDocument,
            writable,
            is_directory,
            path_key: new_path_key.clone(),
        };
        state.by_key.insert(new_lookup_key, grant_id.to_owned());

        let old_bucket_key = (owner.to_owned(), GrantSource::SaveDialog);
        if let Some(bucket) = state.owner_buckets.get_mut(&old_bucket_key) {
            bucket.live = bucket.live.saturating_sub(1);
            if bucket.live == 0 {
                state.owner_buckets.remove(&old_bucket_key);
            } else {
                bucket.queue.retain(|(id, _)| id != grant_id);
            }
        }
        let seq = state.grants.get(grant_id).map_or(0, |g| g.last_touched);
        let new_bucket = state
            .owner_buckets
            .entry((owner.to_owned(), GrantSource::CurrentDocument))
            .or_default();
        new_bucket.queue.push_back((grant_id.to_owned(), seq));
        new_bucket.live += 1;

        if let Some(grant) = state.grants.get_mut(grant_id) {
            grant.path = canonical;
            grant.path_key = new_path_key;
            grant.source = GrantSource::CurrentDocument;
            grant.expires_at = None;
        }
        if had_expiry {
            state.live_expiring = state.live_expiring.saturating_sub(1);
            state.maybe_compact_expiring();
        }
        Ok(true)
    }

    /// Resolve only when the renderer supplies an opaque grant owned by the
    /// invoking window. There is deliberately no path-to-grant lookup fallback.
    pub fn resolve(
        &self,
        owner: &str,
        path: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<PathBuf> {
        self.resolve_with_permissions(owner, path, grant_id, write, expect_directory)
            .map(|(path, _)| path)
    }

    /// Resolve a grant while permitting externally deleted non-directory files.
    /// Intended only for commands that explicitly handle missing files (such as
    /// stat, history lookup, and stale recent-entry removal).
    pub fn resolve_allow_missing(
        &self,
        owner: &str,
        path: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<PathBuf> {
        self.resolve_internal(owner, path, grant_id, write, expect_directory, true)
            .map(|(path, _, _)| path)
    }

    pub fn resolve_with_permissions(
        &self,
        owner: &str,
        path: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<(PathBuf, bool)> {
        self.resolve_with_source(owner, path, grant_id, write, expect_directory)
            .map(|(path, writable, _)| (path, writable))
    }

    pub fn resolve_with_source(
        &self,
        owner: &str,
        path: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<(PathBuf, bool, GrantSource)> {
        self.resolve_internal(owner, path, grant_id, write, expect_directory, false)
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_internal(
        &self,
        owner: &str,
        path: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
        allow_missing: bool,
    ) -> AppResult<(PathBuf, bool, GrantSource)> {
        let grant = self.checked_grant(owner, grant_id, write, expect_directory)?;
        let requested_path = Path::new(path);
        let requested = match normalize_requested_inner(requested_path) {
            Ok(requested) => requested,
            Err(NormalizeFailure::MissingParent(_))
                if allow_missing
                    && !write
                    && !grant.is_directory
                    && expect_directory != Some(true) =>
            {
                if has_relative_navigation_components(requested_path) {
                    return Err(app_error(codes::INVALID_PATH, "Invalid path"));
                }
                if path_key(dunce::simplified(requested_path))
                    != path_key(dunce::simplified(&grant.path))
                {
                    return Err(app_error(
                        codes::ACCESS_DENIED,
                        "The grant does not match the requested path",
                    ));
                }
                grant.path.clone()
            }
            Err(NormalizeFailure::MissingParent(error) | NormalizeFailure::Other(error)) => {
                return Err(error);
            }
        };
        if path_key(&grant.path) != path_key(&requested) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The grant does not match the requested path",
            ));
        }
        validate_current_grant_path(&grant, &requested, write, expect_directory, allow_missing)?;
        self.touch_grant(owner, grant_id);
        Ok((requested, grant.writable, grant.source))
    }

    pub fn resolve_grant(
        &self,
        owner: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<PathBuf> {
        let grant = self.checked_grant(owner, grant_id, write, expect_directory)?;
        let current = normalize_requested(&grant.path)?;
        validate_current_grant_path(&grant, &current, write, expect_directory, false)?;
        self.touch_grant(owner, grant_id);
        Ok(current)
    }

    /// Lists live workspace directory grants owned by `owner` whose source is
    /// `GrantSource::Dialog` or `GrantSource::Session`. Explicitly excludes
    /// `GrantSource::Home`, derived child grants, non-directory grants, and
    /// grants belonging to other windows.
    pub fn list_authorized_workspace_directories(
        &self,
        owner: &str,
    ) -> AppResult<Vec<AuthorizedWorkspaceDirectory>> {
        validate_owner(owner)?;
        let now = Instant::now();
        let state = self.state.read().map_err(lock_error)?;
        let mut by_path_key: HashMap<String, AuthorizedWorkspaceDirectory> = HashMap::new();
        for (grant_id, grant) in &state.grants {
            if grant.owner != owner
                || !grant.is_directory
                || !matches!(grant.source, GrantSource::Dialog | GrantSource::Session)
            {
                continue;
            }
            if grant.expires_at.is_some_and(|deadline| deadline <= now) {
                continue;
            }
            by_path_key
                .entry(grant.path_key.clone())
                .and_modify(|existing| {
                    if grant.source == GrantSource::Dialog && existing.source != GrantSource::Dialog
                    {
                        existing.grant_id = grant_id.clone();
                        existing.source = grant.source;
                    }
                })
                .or_insert_with(|| AuthorizedWorkspaceDirectory {
                    grant_id: grant_id.clone(),
                    path: grant.path.clone(),
                    source: grant.source,
                });
        }
        let mut entries: Vec<(String, AuthorizedWorkspaceDirectory)> =
            by_path_key.into_iter().collect();
        entries.sort_by(|left, right| left.0.cmp(&right.0));
        Ok(entries.into_iter().map(|(_, entry)| entry).collect())
    }

    /// Resolves a workspace directory grant owned by `owner` for read-only
    /// reference traversal. Only `GrantSource::Dialog` and `GrantSource::Session`
    /// directory grants are permitted; `GrantSource::Home`, other sources, and
    /// cross-window grants are rejected with `ACCESS_DENIED`.
    pub fn resolve_workspace_directory(&self, owner: &str, grant_id: &str) -> AppResult<PathBuf> {
        let grant = self.checked_grant(owner, grant_id, false, Some(true))?;
        if !matches!(grant.source, GrantSource::Dialog | GrantSource::Session) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "Only dialog or session workspace directories may be used for reference access",
            ));
        }
        let current = normalize_requested(&grant.path)?;
        validate_current_grant_path(&grant, &current, false, Some(true), false)?;
        self.touch_grant(owner, grant_id);
        Ok(current)
    }

    /// Re-validates an already-resolved grant purely in memory (no synchronous
    /// filesystem I/O) so async callers holding a `path_lock` can verify that a
    /// concurrent delete or rename did not revoke the grant while waiting for
    /// the lock.
    pub(crate) fn ensure_grant_active(
        &self,
        owner: &str,
        grant_id: &str,
        expected_path: &Path,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<()> {
        let grant = self.checked_grant(owner, grant_id, write, expect_directory)?;
        if path_key(&grant.path) != path_key(expected_path) {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The grant does not match the requested path",
            ));
        }
        Ok(())
    }

    pub fn revoke(&self, owner: &str, grant_id: &str) {
        if let Ok(mut state) = self.state.write() {
            if state
                .grants
                .get(grant_id)
                .is_some_and(|grant| grant.owner == owner)
            {
                state.remove_by_id(grant_id);
            }
        }
    }

    pub fn revoke_owner(&self, owner: &str) {
        let _ = self.revoke_owner_and_collect_unshared(owner);
    }

    pub fn revoke_owner_and_collect_unshared(&self, owner: &str) -> (Vec<PathBuf>, bool) {
        let Ok(mut state) = self.state.write() else {
            return (Vec::new(), false);
        };
        let mut revoked_paths: HashMap<String, PathBuf> = HashMap::new();
        let ids: Vec<String> = state
            .grants
            .iter()
            .filter(|(_, grant)| grant.owner == owner)
            .map(|(id, grant)| {
                revoked_paths
                    .entry(grant.path_key.clone())
                    .or_insert_with(|| grant.path.clone());
                id.clone()
            })
            .collect();
        for id in ids {
            state.remove_by_id(&id);
        }
        state
            .owner_buckets
            .retain(|(bucket_owner, _), _| bucket_owner != owner);
        state.sweep_expired(Instant::now());
        state.maybe_compact_expiring();
        let remaining_keys: HashSet<&str> = state
            .grants
            .values()
            .map(|grant| grant.path_key.as_str())
            .collect();
        let unshared = revoked_paths
            .into_iter()
            .filter(|(key, _)| !remaining_keys.contains(key.as_str()))
            .map(|(_, path)| path)
            .collect();
        let has_remaining_grants = !state.grants.is_empty();
        (unshared, has_remaining_grants)
    }

    /// Collects live granted paths held by `owner` that are not also held by
    /// any active other owner, along with whether any active other owner holds
    /// at least one live grant. Read-only: preserves all existing grants.
    pub fn snapshot_owner_idle_eviction(
        &self,
        owner: &str,
        is_other_owner_active: impl Fn(&str) -> bool,
    ) -> (Vec<PathBuf>, bool) {
        let Ok(state) = self.state.read() else {
            return (Vec::new(), false);
        };
        let now = Instant::now();
        let mut owner_paths: HashMap<&str, PathBuf> = HashMap::new();
        let mut active_other_keys: HashSet<&str> = HashSet::new();
        let mut has_active_other_owner = false;

        for grant in state.grants.values() {
            if grant.expires_at.is_some_and(|deadline| deadline <= now) {
                continue;
            }
            if grant.owner == owner {
                owner_paths
                    .entry(grant.path_key.as_str())
                    .or_insert_with(|| grant.path.clone());
            } else if is_other_owner_active(&grant.owner) {
                has_active_other_owner = true;
                active_other_keys.insert(grant.path_key.as_str());
            }
        }

        let unshared = owner_paths
            .into_iter()
            .filter(|(key, _)| !active_other_keys.contains(key))
            .map(|(_, path)| path)
            .collect();
        (unshared, has_active_other_owner)
    }

    /// Returns `true` when another active owner holds a live grant for `path`.
    pub fn has_active_other_owner_grant_for_path(
        &self,
        owner: &str,
        path: &Path,
        is_other_owner_active: impl Fn(&str) -> bool,
    ) -> bool {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let canonical_key = path_key(&canonical);
        let raw_key = path_key(path);
        let Ok(state) = self.state.read() else {
            return false;
        };
        let now = Instant::now();
        state.grants.values().any(|grant| {
            grant.owner != owner
                && is_other_owner_active(&grant.owner)
                && !grant.expires_at.is_some_and(|deadline| deadline <= now)
                && (grant.path_key == canonical_key || grant.path_key == raw_key)
        })
    }

    pub fn has_any_grant_for_path(&self, path: &Path) -> bool {
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let canonical_key = path_key(&canonical);
        let raw_key = path_key(path);
        let Ok(state) = self.state.read() else {
            return false;
        };
        let now = Instant::now();
        state.grants.values().any(|grant| {
            !grant.expires_at.is_some_and(|deadline| deadline <= now)
                && (grant.path_key == canonical_key || grant.path_key == raw_key)
        })
    }

    pub fn revoke_owner_path(&self, owner: &str, path: &Path) {
        let key = path_key(path);
        if let Ok(mut state) = self.state.write() {
            let ids: Vec<String> = state
                .grants
                .iter()
                .filter(|(_, grant)| grant.owner == owner && grant.path_key == key)
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                state.remove_by_id(&id);
            }
        }
    }

    pub fn revoke_path_all_owners(&self, path: &Path) {
        let key = path_key(path);
        if let Ok(mut state) = self.state.write() {
            let ids: Vec<String> = state
                .grants
                .iter()
                .filter(|(_, grant)| grant.path_key == key)
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                state.remove_by_id(&id);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn owner_grant_count(&self, owner: &str) -> usize {
        self.state
            .read()
            .map(|state| {
                state
                    .grants
                    .values()
                    .filter(|grant| grant.owner == owner)
                    .count()
            })
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn owner_source_grant_count(&self, owner: &str, source: GrantSource) -> usize {
        self.state
            .read()
            .map(|state| {
                state
                    .owner_buckets
                    .get(&(owner.to_owned(), source))
                    .map(|bucket| bucket.live)
                    .unwrap_or(0)
            })
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn owner_source_queue_len(&self, owner: &str, source: GrantSource) -> usize {
        self.state
            .read()
            .map(|state| {
                state
                    .owner_buckets
                    .get(&(owner.to_owned(), source))
                    .map(|bucket| bucket.queue.len())
                    .unwrap_or(0)
            })
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn expiring_len(&self) -> usize {
        self.state
            .read()
            .map(|state| state.expiring.len())
            .unwrap_or(0)
    }

    #[cfg(test)]
    pub(crate) fn live_expiring_count(&self) -> usize {
        self.state
            .read()
            .map(|state| state.live_expiring)
            .unwrap_or(0)
    }

    fn checked_grant(
        &self,
        owner: &str,
        grant_id: &str,
        write: bool,
        expect_directory: Option<bool>,
    ) -> AppResult<Grant> {
        validate_owner(owner)?;
        if grant_id.trim().is_empty() {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "An opaque path grant is required",
            ));
        }
        let grant = self
            .state
            .read()
            .map_err(lock_error)?
            .grants
            .get(grant_id)
            .cloned()
            .ok_or_else(|| {
                app_error(codes::ACCESS_DENIED, "The path grant is invalid or expired")
            })?;
        if grant.owner != owner {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The path grant belongs to another window",
            ));
        }
        if grant
            .expires_at
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            drop(grant);
            self.revoke(owner, grant_id);
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The path grant has expired",
            ));
        }
        if write && !grant.writable {
            return Err(app_error(codes::ACCESS_DENIED, "The grant is read-only"));
        }
        if expect_directory.is_some_and(|expected| grant.is_directory != expected) {
            return Err(app_error(
                codes::INVALID_PATH,
                "The grant has the wrong path type",
            ));
        }
        log::trace!("resolved {:?} path grant for window {owner}", grant.source);
        Ok(grant)
    }

    fn touch_grant(&self, owner: &str, grant_id: &str) {
        if let Ok(mut state) = self.state.write() {
            if state
                .grants
                .get(grant_id)
                .is_some_and(|grant| grant.owner == owner)
            {
                state.touch_grant(grant_id);
            }
        }
    }

    fn insert(
        &self,
        owner: &str,
        path: PathBuf,
        writable: bool,
        is_directory: bool,
        source: GrantSource,
        expires_after: Option<Duration>,
    ) -> AppResult<GrantedPath> {
        let mut state = self.state.write().map_err(lock_error)?;
        let now = Instant::now();
        let expires_at = expires_after.and_then(|duration| now.checked_add(duration));
        self.insert_unlocked(
            &mut state,
            now,
            owner,
            path,
            writable,
            is_directory,
            source,
            expires_at,
        )
    }

    /// Insert a new grant or reuse an existing live grant for the same
    /// `(owner, source, writable, is_directory, canonical_path_key)` under a
    /// single write lock, enforcing per-(owner, source) FIFO caps and sweeping
    /// expired grants opportunistically.
    #[allow(clippy::too_many_arguments)]
    fn insert_unlocked(
        &self,
        state: &mut AccessRegistryState,
        now: Instant,
        owner: &str,
        path: PathBuf,
        writable: bool,
        is_directory: bool,
        source: GrantSource,
        expires_at: Option<Instant>,
    ) -> AppResult<GrantedPath> {
        validate_owner(owner)?;
        state.sweep_expired(now);

        let canonical_key = path_key(&path);
        let lookup_key = GrantLookupKey {
            owner: owner.to_owned(),
            source,
            writable,
            is_directory,
            path_key: canonical_key.clone(),
        };

        if let Some(existing_id) = state.by_key.get(&lookup_key).cloned() {
            let is_live = state.grants.get(&existing_id).is_some_and(|existing| {
                !existing.expires_at.is_some_and(|deadline| now >= deadline)
            });
            if is_live {
                let seq = state.next_touch_seq();
                let mut renewed = false;
                if let Some(existing) = state.grants.get_mut(&existing_id) {
                    existing.last_touched = seq;
                    match (existing.expires_at, expires_at) {
                        (None, _) => {}
                        (Some(_), None) => {
                            existing.expires_at = None;
                            state.live_expiring = state.live_expiring.saturating_sub(1);
                            renewed = true;
                        }
                        (Some(current), Some(new_deadline)) if new_deadline > current => {
                            existing.expires_at = Some(new_deadline);
                            state
                                .expiring
                                .push(Reverse((new_deadline, existing_id.clone())));
                            renewed = true;
                        }
                        (Some(_), Some(_)) => {}
                    }
                }
                let bucket = state
                    .owner_buckets
                    .entry((owner.to_owned(), source))
                    .or_default();
                bucket.queue.push_back((existing_id.clone(), seq));
                state.maybe_compact_bucket_queue(owner, source);
                if renewed {
                    state.maybe_compact_expiring();
                }
                return Ok(GrantedPath {
                    path: path_string(&path)?,
                    grant_id: existing_id,
                });
            }
            state.remove_by_id(&existing_id);
        }

        state.enforce_budget(owner, source);

        let id = Uuid::new_v4().to_string();
        let path_out = path_string(&path)?;
        let seq = state.next_touch_seq();
        state.grants.insert(
            id.clone(),
            Grant {
                owner: owner.to_owned(),
                path,
                path_key: canonical_key,
                writable,
                is_directory,
                source,
                expires_at,
                last_touched: seq,
            },
        );
        state.by_key.insert(lookup_key, id.clone());
        let bucket = state
            .owner_buckets
            .entry((owner.to_owned(), source))
            .or_default();
        bucket.queue.push_back((id.clone(), seq));
        bucket.live += 1;
        if let Some(deadline) = expires_at {
            state.expiring.push(Reverse((deadline, id.clone())));
            state.live_expiring += 1;
            state.maybe_compact_expiring();
        }
        Ok(GrantedPath {
            path: path_out,
            grant_id: id,
        })
    }
}

fn source_expiry(source: GrantSource) -> Option<Duration> {
    match source {
        GrantSource::Startup | GrantSource::DragDrop => Some(Duration::from_secs(10 * 60)),
        GrantSource::SaveDialog => Some(Duration::from_secs(2 * 60 * 60)),
        GrantSource::Dialog
        | GrantSource::Attachment
        | GrantSource::Recent
        | GrantSource::Child
        | GrantSource::Home
        | GrantSource::CurrentDocument
        | GrantSource::Session => None,
    }
}

/// Strips a safe Windows verbatim prefix (`//?/<Drive>:/...` or
/// `//?/unc/<host>/<share>/...`) from a slash-normalized lowercase path.
/// Returns `None` for device namespaces such as `//?/volume{...}` or
/// `//?/globalroot/...`.
fn strip_safe_windows_verbatim_prefix(lower: &str) -> Option<String> {
    let rest = lower.strip_prefix("//?/")?;
    let bytes = rest.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        return Some(rest.to_owned());
    }
    if let Some(unc_rest) = rest.strip_prefix("unc/") {
        let mut parts = unc_rest.splitn(3, '/');
        let host = parts.next().unwrap_or("");
        let share = parts.next().unwrap_or("");
        let valid_segment = |seg: &str| !seg.is_empty() && seg != "." && seg != ".." && seg != "?";
        if valid_segment(host) && valid_segment(share) {
            return Some(format!("//{unc_rest}"));
        }
    }
    None
}

/// Blocks OS system files and common user credential/key locations after
/// canonicalization so drag-and-drop (including via symlinks) cannot mint a
/// grant to sensitive host files.
pub(crate) fn is_sensitive_drag_drop_path(canonical: &Path) -> bool {
    let simplified = dunce::simplified(canonical);
    let normalized = simplified.to_string_lossy().replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();

    // Windows device namespaces are always blocked; regular verbatim drive and
    // UNC paths (`\\?\<Drive>:\...` and `\\?\UNC\<host>\<share>\...`) are
    // stripped and validated against the regular sensitive-path rules below.
    if lower.starts_with("//./") {
        return true;
    }
    let effective_lower = if lower.starts_with("//?/") {
        match strip_safe_windows_verbatim_prefix(&lower) {
            Some(stripped) => stripped,
            None => return true,
        }
    } else {
        lower
    };

    // Unix pseudo-filesystems and privileged system credential files.
    const BLOCKED_UNIX_PREFIXES: &[&str] = &[
        "/proc/",
        "/sys/",
        "/dev/",
        "/etc/shadow",
        "/etc/gshadow",
        "/etc/passwd",
        "/etc/master.passwd",
        "/etc/sudoers",
        "/private/etc/shadow",
        "/private/etc/passwd",
        "/private/etc/master.passwd",
        "/private/etc/sudoers",
    ];
    if BLOCKED_UNIX_PREFIXES.iter().any(|prefix| {
        if prefix.ends_with('/') {
            effective_lower.starts_with(prefix)
        } else {
            effective_lower == *prefix
                || effective_lower.starts_with(&format!("{prefix}/"))
                || effective_lower.starts_with(&format!("{prefix}."))
        }
    }) {
        return true;
    }

    // Windows SAM/SYSTEM/SECURITY registry hives and AD database.
    if effective_lower.contains("/windows/system32/config/")
        || effective_lower.contains("/windows/ntds/")
    {
        return true;
    }

    // User credential directories and sensitive dotfiles on any OS.
    let components: Vec<&str> = effective_lower
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if components
        .iter()
        .any(|part| matches!(*part, ".ssh" | ".gnupg" | ".netrc" | ".npmrc" | ".pypirc"))
    {
        return true;
    }
    for pair in components.windows(2) {
        if matches!(
            (pair[0], pair[1]),
            (".aws", "credentials")
                | (".aws", "config")
                | (".kube", "config")
                | (".docker", "config.json")
                | ("library", "keychains")
        ) {
            return true;
        }
    }
    false
}

fn validate_owner(owner: &str) -> AppResult<()> {
    if owner.is_empty() || owner.len() > 128 {
        return Err(app_error(codes::ACCESS_DENIED, "Invalid grant owner"));
    }
    Ok(())
}

fn is_within(path: &Path, root: &Path) -> bool {
    path.strip_prefix(root).is_ok()
}

enum NormalizeFailure {
    MissingParent(AppError),
    Other(AppError),
}

fn has_relative_navigation_components(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component,
            std::path::Component::CurDir | std::path::Component::ParentDir
        )
    }) || path
        .to_string_lossy()
        .split(['/', '\\'])
        .any(|segment| segment == "." || segment == "..")
}

fn normalize_requested(path: &Path) -> AppResult<PathBuf> {
    normalize_requested_inner(path).map_err(|failure| match failure {
        NormalizeFailure::MissingParent(error) | NormalizeFailure::Other(error) => error,
    })
}

fn normalize_requested_inner(path: &Path) -> Result<PathBuf, NormalizeFailure> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                return std::fs::canonicalize(path).map_err(|_| {
                    NormalizeFailure::Other(app_error(
                        codes::ACCESS_DENIED,
                        "Dangling symlinks are not allowed",
                    ))
                });
            }
            return std::fs::canonicalize(path)
                .map_err(|error| NormalizeFailure::Other(io_error("resolve", path, error)));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(NormalizeFailure::Other(io_error("resolve", path, error))),
    }
    let name = path
        .file_name()
        .filter(|name| !name.is_empty())
        .ok_or_else(|| NormalizeFailure::Other(app_error(codes::INVALID_PATH, "Invalid path")))?;
    if name == "." || name == ".." {
        return Err(NormalizeFailure::Other(app_error(
            codes::INVALID_PATH,
            "Invalid path",
        )));
    }
    let parent = path.parent().ok_or_else(|| {
        NormalizeFailure::Other(app_error(codes::INVALID_PATH, "The path has no parent"))
    })?;
    match std::fs::canonicalize(parent) {
        Ok(canonical_parent) => Ok(canonical_parent.join(name)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            for ancestor in parent.ancestors() {
                if ancestor.as_os_str().is_empty() {
                    break;
                }
                match std::fs::symlink_metadata(ancestor) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() && std::fs::canonicalize(ancestor).is_err()
                        {
                            return Err(NormalizeFailure::Other(app_error(
                                codes::ACCESS_DENIED,
                                "Dangling symlinks are not allowed",
                            )));
                        }
                        break;
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) => {
                        return Err(NormalizeFailure::Other(io_error("resolve", ancestor, err)));
                    }
                }
            }
            Err(NormalizeFailure::MissingParent(io_error(
                "resolve", parent, error,
            )))
        }
        Err(error) => Err(NormalizeFailure::Other(io_error("resolve", parent, error))),
    }
}

fn validate_current_grant_path(
    grant: &Grant,
    current: &Path,
    write: bool,
    expect_directory: Option<bool>,
    allow_missing: bool,
) -> AppResult<()> {
    if path_key(&grant.path) != path_key(current) {
        return Err(app_error(
            codes::ACCESS_DENIED,
            "The granted path changed after access was authorized",
        ));
    }

    let metadata = match std::fs::symlink_metadata(current) {
        Ok(link_metadata) if link_metadata.file_type().is_symlink() => {
            std::fs::metadata(current)
                .map_err(|_| app_error(codes::ACCESS_DENIED, "Dangling symlinks are not allowed"))?
        }
        Ok(metadata) => metadata,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                && (write || allow_missing)
                && !grant.is_directory
                && expect_directory != Some(true) =>
        {
            return Ok(());
        }
        Err(error) => return Err(io_error("revalidate grant", current, error)),
    };
    let is_directory = metadata.is_dir();
    if is_directory != grant.is_directory
        || expect_directory.is_some_and(|expected| expected != is_directory)
    {
        return Err(app_error(
            codes::INVALID_PATH,
            "The granted path type changed after access was authorized",
        ));
    }
    Ok(())
}

fn lock_error<T>(_: std::sync::PoisonError<T>) -> AppError {
    app_error(codes::INTERNAL, "The path grant registry is unavailable")
}

fn io_error(operation: &str, path: &Path, error: std::io::Error) -> AppError {
    app_error(
        codes::IO_ERROR,
        format!("Failed to {operation} {}: {error}", path.display()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp directory")
    }

    #[test]
    fn grant_must_match_path_and_owner() {
        let temp = temp_dir();
        let file = temp.path().join("document.txt");
        std::fs::write(&file, b"hello").unwrap();
        let other = temp.path().join("other.txt");
        std::fs::write(&other, b"other").unwrap();
        let access = AccessRegistry::default();
        let grant = access
            .grant_existing("main", &file, true, GrantSource::Dialog)
            .unwrap();

        #[cfg(windows)]
        assert!(
            !grant.path.starts_with(r"\\?\"),
            "safe Windows paths exposed to the renderer should not use verbatim syntax"
        );

        assert_eq!(
            access
                .resolve("main", &grant.path, &grant.grant_id, false, Some(false))
                .unwrap(),
            std::fs::canonicalize(&file).unwrap()
        );
        assert_eq!(
            access
                .resolve("other-window", &grant.path, &grant.grant_id, false, None)
                .unwrap_err()
                .code,
            "access-denied"
        );
        assert_eq!(
            access
                .resolve(
                    "main",
                    other.to_str().unwrap(),
                    &grant.grant_id,
                    false,
                    None
                )
                .unwrap_err()
                .code,
            "access-denied"
        );
    }

    #[test]
    fn read_only_expired_and_revoked_grants_are_rejected() {
        let temp = temp_dir();
        let file = temp.path().join("attachment.txt");
        std::fs::write(&file, b"hello").unwrap();
        let access = AccessRegistry::default();
        let read_only = access
            .grant_existing("main", &file, false, GrantSource::Dialog)
            .unwrap();
        assert_eq!(
            access
                .resolve("main", &read_only.path, &read_only.grant_id, true, None)
                .unwrap_err()
                .code,
            "access-denied"
        );

        let expired = access
            .grant_existing_with_expiry(
                "main",
                &file,
                false,
                GrantSource::Startup,
                Some(Duration::ZERO),
            )
            .unwrap();
        assert_eq!(
            access
                .resolve("main", &expired.path, &expired.grant_id, false, None)
                .unwrap_err()
                .code,
            "access-denied"
        );

        access.revoke("main", &read_only.grant_id);
        assert_eq!(
            access
                .resolve("main", &read_only.path, &read_only.grant_id, false, None)
                .unwrap_err()
                .code,
            "access-denied"
        );
    }

    #[test]
    fn child_grants_reject_traversal() {
        let root = temp_dir();
        let outside = temp_dir();
        let inside_file = root.path().join("inside.txt");
        let outside_file = outside.path().join("outside.txt");
        std::fs::write(&inside_file, b"inside").unwrap();
        std::fs::write(&outside_file, b"outside").unwrap();
        let access = AccessRegistry::default();
        let root_grant = access
            .grant_existing("main", root.path(), true, GrantSource::Dialog)
            .unwrap();
        assert!(access
            .grant_child("main", &root_grant.grant_id, root.path(), &inside_file)
            .is_ok());
        assert_eq!(
            access
                .grant_child("main", &root_grant.grant_id, root.path(), &outside_file)
                .unwrap_err()
                .code,
            "access-denied"
        );
    }

    #[cfg(unix)]
    #[test]
    fn child_grants_reject_symlinks_escaping_root() {
        use std::os::unix::fs::symlink;
        let root = temp_dir();
        let outside = temp_dir();
        let outside_file = outside.path().join("outside.txt");
        std::fs::write(&outside_file, b"outside").unwrap();
        let link = root.path().join("link.txt");
        symlink(&outside_file, &link).unwrap();
        let access = AccessRegistry::default();
        let root_grant = access
            .grant_existing("main", root.path(), false, GrantSource::Dialog)
            .unwrap();
        assert_eq!(
            access
                .grant_child("main", &root_grant.grant_id, root.path(), &link)
                .unwrap_err()
                .code,
            "access-denied"
        );
    }

    #[test]
    fn derived_grants_cannot_escalate_write_access() {
        let temp = temp_dir();
        let file = temp.path().join("attachment.txt");
        std::fs::write(&file, b"hello").unwrap();
        let child = temp.path().join("child.txt");
        std::fs::write(&child, b"child").unwrap();
        let access = AccessRegistry::default();
        let file_grant = access
            .grant_existing("main", &file, false, GrantSource::Dialog)
            .unwrap();
        let derived = access
            .derive_for_owner(
                "main",
                "document",
                &file_grant.path,
                &file_grant.grant_id,
                GrantSource::Startup,
            )
            .unwrap();
        assert_eq!(
            access
                .resolve(
                    "document",
                    &derived.path,
                    &derived.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            "access-denied"
        );

        let directory_grant = access
            .grant_existing("main", temp.path(), false, GrantSource::Dialog)
            .unwrap();
        let child_grant = access
            .grant_child("main", &directory_grant.grant_id, temp.path(), &child)
            .unwrap();
        assert_eq!(
            access
                .resolve(
                    "main",
                    &child_grant.path,
                    &child_grant.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            "access-denied"
        );

        let writable_dir = access
            .grant_existing("main", temp.path(), true, GrantSource::Dialog)
            .unwrap();
        let writable_child = access
            .grant_child("main", &writable_dir.grant_id, temp.path(), &child)
            .unwrap();
        assert_ne!(
            writable_child.grant_id, child_grant.grant_id,
            "writable parent must not reuse a read-only child grant"
        );
        assert!(access
            .resolve(
                "main",
                &writable_child.path,
                &writable_child.grant_id,
                true,
                Some(false)
            )
            .is_ok());
    }

    #[test]
    fn repeated_grants_reuse_existing_uuids_for_recent_current_document_and_child() {
        let temp = temp_dir();
        let file = temp.path().join("doc.docx");
        std::fs::write(&file, b"docx").unwrap();
        let access = AccessRegistry::default();

        let recent_a = access
            .grant_existing("main", &file, false, GrantSource::Recent)
            .unwrap();
        let recent_b = access
            .grant_existing("main", &file, false, GrantSource::Recent)
            .unwrap();
        assert_eq!(recent_a.grant_id, recent_b.grant_id);
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::Recent),
            1
        );

        let current_a = access
            .grant_existing("main", &file, true, GrantSource::CurrentDocument)
            .unwrap();
        let current_b = access
            .grant_existing("main", &file, true, GrantSource::CurrentDocument)
            .unwrap();
        assert_eq!(current_a.grant_id, current_b.grant_id);
        assert_ne!(current_a.grant_id, recent_a.grant_id);
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::CurrentDocument),
            1
        );

        let dir_grant = access
            .grant_existing("main", temp.path(), false, GrantSource::Home)
            .unwrap();
        let child_a = access
            .grant_child("main", &dir_grant.grant_id, temp.path(), &file)
            .unwrap();
        let child_b = access
            .grant_child("main", &dir_grant.grant_id, temp.path(), &file)
            .unwrap();
        assert_eq!(child_a.grant_id, child_b.grant_id);
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::Child),
            1
        );

        // Reusing a non-expiring grant with an explicit finite expiry must NOT
        // downgrade its infinite lifetime into an expiring grant.
        let still_permanent = access
            .grant_existing_with_expiry(
                "main",
                &file,
                false,
                GrantSource::Recent,
                Some(Duration::ZERO),
            )
            .unwrap();
        assert_eq!(still_permanent.grant_id, recent_a.grant_id);
        assert!(access
            .resolve(
                "main",
                &recent_a.path,
                &recent_a.grant_id,
                false,
                Some(false)
            )
            .is_ok());
    }

    #[test]
    fn per_owner_caps_and_opportunistic_expiry_sweeps_bound_registry() {
        let temp = temp_dir();
        let access = AccessRegistry::default();

        // Home grant must survive heavy CurrentDocument/Recent churn.
        let home = access
            .grant_existing("main", temp.path(), false, GrantSource::Home)
            .unwrap();

        // Mint 500 distinct files as CurrentDocument and Recent.
        let mut first_doc_grant = None;
        for i in 0..500 {
            let file = temp.path().join(format!("doc-{i}.txt"));
            std::fs::write(&file, b"content").unwrap();
            let current = access
                .grant_existing("main", &file, true, GrantSource::CurrentDocument)
                .unwrap();
            if first_doc_grant.is_none() {
                first_doc_grant = Some(current);
            }
            let _ = access
                .grant_existing("main", &file, false, GrantSource::Recent)
                .unwrap();
        }

        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::CurrentDocument),
            MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER
        );
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::Recent),
            MAX_RECENT_GRANTS_PER_OWNER
        );
        // Oldest CurrentDocument grant was evicted by FIFO cap.
        let oldest = first_doc_grant.unwrap();
        assert_eq!(
            access
                .resolve("main", &oldest.path, &oldest.grant_id, false, Some(false))
                .unwrap_err()
                .code,
            "access-denied"
        );
        // Home grant is in its own bucket and remains valid.
        assert!(access
            .resolve("main", &home.path, &home.grant_id, false, Some(true))
            .is_ok());

        // Expired grants are opportunistically swept on subsequent inserts.
        let expiring_file = temp.path().join("expiring.txt");
        std::fs::write(&expiring_file, b"temp").unwrap();
        let _expired = access
            .grant_existing_with_expiry(
                "main",
                &expiring_file,
                false,
                GrantSource::Startup,
                Some(Duration::ZERO),
            )
            .unwrap();
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::Startup),
            1
        );
        // Trigger an insert for any source to run the opportunistic sweep.
        let _ = access
            .grant_existing("main", temp.path(), false, GrantSource::Home)
            .unwrap();
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::Startup),
            0
        );
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn grant_resolvers_reject_parent_directory_link_swap() {
        let temp = temp_dir();
        let selected = temp.path().join("selected");
        let original = temp.path().join("selected-original");
        let outside = temp.path().join("outside");
        std::fs::create_dir(&selected).unwrap();
        std::fs::create_dir(&outside).unwrap();

        let access = AccessRegistry::default();
        let target = selected.join("document.bin");
        let grant = access.grant_save_target("main", &target).unwrap();
        std::fs::rename(&selected, &original).unwrap();
        create_directory_link(&selected, &outside);

        let error = access
            .resolve_grant("main", &grant.grant_id, true, Some(false))
            .unwrap_err();
        assert_eq!(error.code, "access-denied");
        let error = access
            .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
            .unwrap_err();
        assert_eq!(error.code, "access-denied");

        remove_directory_link(&selected);
    }

    #[cfg(unix)]
    #[test]
    fn dangling_symlinks_are_rejected_in_save_target_normalize_and_revalidation() {
        use std::os::unix::fs::symlink;

        let allowed = temp_dir();
        let outside = temp_dir();
        let missing_outside = outside.path().join("secret.txt");
        let dangling_link = allowed.path().join("doc.txt");
        symlink(&missing_outside, &dangling_link).unwrap();

        let access = AccessRegistry::default();

        // 1. grant_save_target must reject dangling symlinks.
        let save_err = access
            .grant_save_target("main", &dangling_link)
            .unwrap_err();
        assert_eq!(save_err.code, codes::ACCESS_DENIED);

        // 2. normalize_requested must reject dangling symlinks.
        let normalize_err = normalize_requested(&dangling_link).unwrap_err();
        assert_eq!(normalize_err.code, codes::ACCESS_DENIED);

        // 3. Normal new save target still succeeds.
        let normal_new_file = allowed.path().join("fresh.txt");
        let grant = access.grant_save_target("main", &normal_new_file).unwrap();
        let resolved = access
            .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
            .unwrap();
        assert_eq!(
            resolved,
            std::fs::canonicalize(allowed.path())
                .unwrap()
                .join("fresh.txt")
        );

        // 4. If a dangling symlink is placed at a previously granted save target,
        //    validate_current_grant_path, resolve, and resolve_grant must reject it.
        symlink(&missing_outside, &normal_new_file).unwrap();
        let stored_grant = access
            .checked_grant("main", &grant.grant_id, true, Some(false))
            .unwrap();
        let revalidate_err = validate_current_grant_path(
            &stored_grant,
            &stored_grant.path,
            true,
            Some(false),
            false,
        )
        .unwrap_err();
        assert_eq!(revalidate_err.code, codes::ACCESS_DENIED);

        let resolve_err = access
            .resolve("main", &grant.path, &grant.grant_id, true, Some(false))
            .unwrap_err();
        assert_eq!(resolve_err.code, codes::ACCESS_DENIED);

        let resolve_grant_err = access
            .resolve_grant("main", &grant.grant_id, true, Some(false))
            .unwrap_err();
        assert_eq!(resolve_grant_err.code, codes::ACCESS_DENIED);

        // 5. Valid symlinks pointing to an existing file still canonicalize and resolve cleanly.
        let existing_file = allowed.path().join("real.txt");
        std::fs::write(&existing_file, b"hello").unwrap();
        let valid_link = allowed.path().join("valid-link.txt");
        symlink(&existing_file, &valid_link).unwrap();

        let canonical_existing = std::fs::canonicalize(&existing_file).unwrap();
        assert_eq!(
            normalize_requested(&valid_link).unwrap(),
            canonical_existing
        );

        let valid_grant = access.grant_save_target("main", &valid_link).unwrap();
        let valid_resolved = access
            .resolve(
                "main",
                &valid_grant.path,
                &valid_grant.grant_id,
                true,
                Some(false),
            )
            .unwrap();
        assert_eq!(valid_resolved, canonical_existing);
    }

    #[test]
    fn derived_attachment_grant_preserves_attachment_source() {
        let temp = temp_dir();
        let file = temp.path().join("chat-attachment.txt");
        std::fs::write(&file, b"attachment").unwrap();
        let access = AccessRegistry::default();

        let attachment = access
            .grant_existing("main", &file, false, GrantSource::Attachment)
            .unwrap();
        let derived = access
            .derive_for_owner(
                "main",
                "document-1",
                &attachment.path,
                &attachment.grant_id,
                GrantSource::Startup,
            )
            .unwrap();

        let (_, writable, source) = access
            .resolve_with_source(
                "document-1",
                &derived.path,
                &derived.grant_id,
                false,
                Some(false),
            )
            .unwrap();
        assert!(!writable);
        assert_eq!(source, GrantSource::Attachment);
    }

    #[test]
    fn derived_grant_clamps_ttl_to_parent_deadline() {
        let temp = temp_dir();
        let file = temp.path().join("temp-doc.txt");
        std::fs::write(&file, b"hello").unwrap();
        let access = AccessRegistry::default();

        let startup = access
            .grant_existing("main", &file, false, GrantSource::Startup)
            .unwrap();
        let startup_deadline = access
            .state
            .read()
            .unwrap()
            .grants
            .get(&startup.grant_id)
            .unwrap()
            .expires_at
            .expect("startup grant must have a finite deadline");

        let derived_session = access
            .derive_for_owner(
                "main",
                "document-session",
                &startup.path,
                &startup.grant_id,
                GrantSource::Session,
            )
            .unwrap();
        let session_deadline = access
            .state
            .read()
            .unwrap()
            .grants
            .get(&derived_session.grant_id)
            .unwrap()
            .expires_at
            .expect("derived grant must preserve parent TTL when target source has no expiry");
        assert!(session_deadline <= startup_deadline);

        let derived_current = access
            .derive_for_owner(
                "main",
                "document-current",
                &startup.path,
                &startup.grant_id,
                GrantSource::CurrentDocument,
            )
            .unwrap();
        let current_deadline = access
            .state
            .read()
            .unwrap()
            .grants
            .get(&derived_current.grant_id)
            .unwrap()
            .expires_at
            .expect("derived CurrentDocument grant must preserve parent TTL");
        assert!(current_deadline <= startup_deadline);

        let derived_longer = access
            .derive_for_owner(
                "main",
                "document-longer",
                &startup.path,
                &startup.grant_id,
                GrantSource::SaveDialog,
            )
            .unwrap();
        let longer_deadline = access
            .state
            .read()
            .unwrap()
            .grants
            .get(&derived_longer.grant_id)
            .unwrap()
            .expires_at
            .expect("derived grant must keep a deadline");
        assert!(longer_deadline <= startup_deadline);

        let save_target = temp.path().join("saved-doc.txt");
        std::fs::write(&save_target, b"saved").unwrap();
        let save_dialog = access.grant_save_target("main", &save_target).unwrap();
        let save_deadline = access
            .state
            .read()
            .unwrap()
            .grants
            .get(&save_dialog.grant_id)
            .unwrap()
            .expires_at
            .expect("save dialog grant must have a finite deadline");
        let derived_shorter = access
            .derive_for_owner(
                "main",
                "document-shorter",
                &save_dialog.path,
                &save_dialog.grant_id,
                GrantSource::Startup,
            )
            .unwrap();
        let shorter_deadline = access
            .state
            .read()
            .unwrap()
            .grants
            .get(&derived_shorter.grant_id)
            .unwrap()
            .expires_at
            .expect("derived startup grant must have a finite deadline");
        assert!(shorter_deadline < save_deadline);
    }

    #[test]
    fn save_grant_and_revoke_churn_compacts_expiring_heap() {
        let temp = temp_dir();
        let target = temp.path().join("churn-save.txt");
        let access = AccessRegistry::default();

        for _ in 0..10_000 {
            let grant = access.grant_save_target("main", &target).unwrap();
            access.revoke("main", &grant.grant_id);
        }

        assert_eq!(access.owner_grant_count("main"), 0);
        assert!(
            access.expiring_len() <= EXPIRING_COMPACT_MIN_LEN,
            "expected expiring heap to stay compacted after 10,000 churn cycles, got {}",
            access.expiring_len()
        );
    }

    #[test]
    fn deadline_renewal_and_revoke_owner_compact_superseded_expiring_entries() {
        let temp = temp_dir();
        let file = temp.path().join("renewed.txt");
        std::fs::write(&file, b"hello").unwrap();
        let access = AccessRegistry::default();

        let first = access
            .grant_existing_with_expiry(
                "main",
                &file,
                true,
                GrantSource::SaveDialog,
                Some(Duration::from_secs(60)),
            )
            .unwrap();

        for i in 1..=1_000_u64 {
            let renewed = access
                .grant_existing_with_expiry(
                    "main",
                    &file,
                    true,
                    GrantSource::SaveDialog,
                    Some(Duration::from_secs(60 + i)),
                )
                .unwrap();
            assert_eq!(renewed.grant_id, first.grant_id);
        }

        assert_eq!(access.owner_grant_count("main"), 1);
        assert!(
            access.expiring_len() <= EXPIRING_COMPACT_MIN_LEN,
            "expected superseded renewal entries to be compacted, got {}",
            access.expiring_len()
        );

        access.revoke_owner("main");
        assert_eq!(access.owner_grant_count("main"), 0);
        assert!(access.expiring_len() <= EXPIRING_COMPACT_MIN_LEN);
    }

    #[test]
    fn resolve_allow_missing_permits_deleted_files_only_and_keeps_strict_checks() {
        let temp = temp_dir();
        let subdir = temp.path().join("workspace");
        std::fs::create_dir_all(&subdir).unwrap();
        let file = subdir.join("notes.txt");
        std::fs::write(&file, b"hello").unwrap();
        let expected_canonical = std::fs::canonicalize(&file).unwrap();

        let access = AccessRegistry::default();
        let read_only = access
            .grant_existing("main", &file, false, GrantSource::Recent)
            .unwrap();
        let writable = access
            .grant_existing("main", &file, true, GrantSource::CurrentDocument)
            .unwrap();
        let dir_grant = access
            .grant_existing("main", &subdir, true, GrantSource::Dialog)
            .unwrap();

        std::fs::remove_file(&file).unwrap();

        assert_eq!(
            access
                .resolve(
                    "main",
                    &read_only.path,
                    &read_only.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::IO_ERROR
        );
        assert_eq!(
            access
                .resolve(
                    "main",
                    &writable.path,
                    &writable.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::IO_ERROR
        );

        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &read_only.path,
                    &read_only.grant_id,
                    false,
                    Some(false)
                )
                .unwrap(),
            expected_canonical
        );
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &writable.path,
                    &writable.grant_id,
                    false,
                    Some(false)
                )
                .unwrap(),
            expected_canonical
        );

        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &read_only.path,
                    &read_only.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        assert_eq!(
            access
                .resolve_allow_missing(
                    "other-window",
                    &read_only.path,
                    &read_only.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        std::fs::create_dir(&file).unwrap();
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &read_only.path,
                    &read_only.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::INVALID_PATH
        );
        std::fs::remove_dir(&file).unwrap();

        std::fs::remove_dir(&subdir).unwrap();
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &dir_grant.path,
                    &dir_grant.grant_id,
                    false,
                    Some(true)
                )
                .unwrap_err()
                .code,
            codes::IO_ERROR
        );
        assert_eq!(
            access
                .resolve_allow_missing("main", &dir_grant.path, &dir_grant.grant_id, false, None)
                .unwrap_err()
                .code,
            codes::IO_ERROR
        );
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &read_only.path,
                    &read_only.grant_id,
                    false,
                    Some(false)
                )
                .unwrap(),
            expected_canonical
        );
    }

    #[test]
    fn promote_save_dialog_to_current_document_updates_state_in_place_and_compacts_tombstones() {
        let temp = temp_dir();
        let file = temp.path().join("saved.docx");
        let access = AccessRegistry::default();

        let save_grant = access.grant_save_target("main", &file).unwrap();
        std::fs::write(&file, b"docx-bytes").unwrap();

        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::SaveDialog),
            1
        );
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::CurrentDocument),
            0
        );
        assert_eq!(access.live_expiring_count(), 1);
        assert!(access
            .state
            .read()
            .unwrap()
            .grants
            .get(&save_grant.grant_id)
            .unwrap()
            .expires_at
            .is_some());

        let promoted = access
            .promote_save_dialog_to_current_document("main", &save_grant.grant_id)
            .unwrap();
        assert!(promoted);

        // Same grant_id is now CurrentDocument with expires_at == None.
        {
            let state = access.state.read().unwrap();
            let grant = state.grants.get(&save_grant.grant_id).unwrap();
            assert_eq!(grant.source, GrantSource::CurrentDocument);
            assert!(grant.expires_at.is_none());
            assert_eq!(grant.path, std::fs::canonicalize(&file).unwrap());
        }
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::SaveDialog),
            0
        );
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::CurrentDocument),
            1
        );
        assert_eq!(access.live_expiring_count(), 0);

        let (_, writable, source) = access
            .resolve_with_source(
                "main",
                &save_grant.path,
                &save_grant.grant_id,
                true,
                Some(false),
            )
            .unwrap();
        assert!(writable);
        assert_eq!(source, GrantSource::CurrentDocument);

        // Repeated SaveDialog -> CurrentDocument promotion churn must compact
        // expiring tombstones safely.
        for i in 0..400 {
            let f = temp.path().join(format!("compact-{i}.txt"));
            let g = access.grant_save_target("main", &f).unwrap();
            std::fs::write(&f, b"x").unwrap();
            assert!(access
                .promote_save_dialog_to_current_document("main", &g.grant_id)
                .unwrap());
        }
        assert_eq!(access.live_expiring_count(), 0);
        assert!(
            access.expiring_len() <= EXPIRING_COMPACT_MIN_LEN,
            "expected expiring tombstones to compact, got {}",
            access.expiring_len()
        );
    }

    #[test]
    fn promoted_save_dialog_grant_survives_64_plus_save_dialogs_and_short_ttl() {
        let temp = temp_dir();
        let file = temp.path().join("long-session.docx");
        std::fs::write(&file, b"v1").unwrap();
        let access = AccessRegistry::default();

        // Keep an extra unpromoted SaveDialog grant so the SaveDialog bucket
        // remains non-empty when `promoted_grant` is promoted.
        let bystander = temp.path().join("bystander.docx");
        let _bystander_grant = access.grant_save_target("main", &bystander).unwrap();

        let promoted_grant = access
            .grant_existing_with_expiry(
                "main",
                &file,
                true,
                GrantSource::SaveDialog,
                Some(Duration::from_millis(20)),
            )
            .unwrap();

        assert!(access
            .promote_save_dialog_to_current_document("main", &promoted_grant.grant_id)
            .unwrap());

        // Wait past the original synthetic SaveDialog TTL.
        std::thread::sleep(Duration::from_millis(40));

        // Mint 70 (> MAX_SAVE_DIALOG_GRANTS_PER_OWNER = 64) additional SaveDialog
        // grants to trigger both sweep_expired and SaveDialog FIFO eviction.
        let mut unpromoted_first = None;
        for i in 0..70 {
            let other = temp.path().join(format!("export-{i}.pdf"));
            let g = access.grant_save_target("main", &other).unwrap();
            if unpromoted_first.is_none() {
                unpromoted_first = Some(g);
            }
        }

        // Unpromoted SaveDialog grants remain capped at 64.
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::SaveDialog),
            MAX_SAVE_DIALOG_GRANTS_PER_OWNER
        );
        let evicted = unpromoted_first.unwrap();
        assert_eq!(
            access
                .resolve("main", &evicted.path, &evicted.grant_id, true, Some(false))
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        // Promoted grant survives both the elapsed TTL and the 64+ SaveDialog churn.
        let (resolved, writable, source) = access
            .resolve_with_source(
                "main",
                &promoted_grant.path,
                &promoted_grant.grant_id,
                true,
                Some(false),
            )
            .unwrap();
        assert_eq!(resolved, std::fs::canonicalize(&file).unwrap());
        assert!(writable);
        assert_eq!(source, GrantSource::CurrentDocument);
    }

    #[test]
    fn promote_save_dialog_rejects_invalid_cases_and_is_noop_for_other_sources() {
        let temp = temp_dir();
        let access = AccessRegistry::default();

        // 1. Non-existent file cannot be promoted and stays SaveDialog.
        let missing = temp.path().join("never-written.txt");
        let missing_grant = access.grant_save_target("main", &missing).unwrap();
        let err = access
            .promote_save_dialog_to_current_document("main", &missing_grant.grant_id)
            .unwrap_err();
        assert_eq!(err.code, codes::IO_ERROR);
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::SaveDialog),
            1
        );

        // 2. Expired SaveDialog grant is rejected and revoked.
        let expired_file = temp.path().join("expired.txt");
        std::fs::write(&expired_file, b"old").unwrap();
        let expired_grant = access
            .grant_existing_with_expiry(
                "main",
                &expired_file,
                true,
                GrantSource::SaveDialog,
                Some(Duration::ZERO),
            )
            .unwrap();
        let err = access
            .promote_save_dialog_to_current_document("main", &expired_grant.grant_id)
            .unwrap_err();
        assert_eq!(err.code, codes::ACCESS_DENIED);

        // 3. Wrong owner is rejected without revoking the real owner's grant.
        let owned_file = temp.path().join("owned.txt");
        std::fs::write(&owned_file, b"owned").unwrap();
        let owned_grant = access.grant_save_target("main", &owned_file).unwrap();
        let err = access
            .promote_save_dialog_to_current_document("other-window", &owned_grant.grant_id)
            .unwrap_err();
        assert_eq!(err.code, codes::ACCESS_DENIED);
        assert!(access
            .resolve(
                "main",
                &owned_grant.path,
                &owned_grant.grant_id,
                true,
                Some(false)
            )
            .is_ok());

        // 4. Read-only SaveDialog and directory SaveDialog grants are rejected.
        let ro_save = access
            .grant_existing("main", &owned_file, false, GrantSource::SaveDialog)
            .unwrap();
        assert_eq!(
            access
                .promote_save_dialog_to_current_document("main", &ro_save.grant_id)
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );
        let dir_save = access
            .grant_existing("main", temp.path(), true, GrantSource::SaveDialog)
            .unwrap();
        assert_eq!(
            access
                .promote_save_dialog_to_current_document("main", &dir_save.grant_id)
                .unwrap_err()
                .code,
            codes::INVALID_PATH
        );

        // 5. Non-SaveDialog grants (CurrentDocument, Dialog, read-only Recent) return Ok(false).
        let current = access
            .grant_existing("main", &owned_file, true, GrantSource::CurrentDocument)
            .unwrap();
        assert!(!access
            .promote_save_dialog_to_current_document("main", &current.grant_id)
            .unwrap());

        let dialog = access
            .grant_existing("main", &owned_file, true, GrantSource::Dialog)
            .unwrap();
        assert!(!access
            .promote_save_dialog_to_current_document("main", &dialog.grant_id)
            .unwrap());

        let readonly_recent = access
            .grant_existing("main", &owned_file, false, GrantSource::Recent)
            .unwrap();
        assert!(!access
            .promote_save_dialog_to_current_document("main", &readonly_recent.grant_id)
            .unwrap());

        // 6. Promoting a SaveDialog grant that overwrites an existing CurrentDocument
        //    file updates by_key without revoking the earlier CurrentDocument token.
        assert!(access
            .promote_save_dialog_to_current_document("main", &owned_grant.grant_id)
            .unwrap());
        assert!(access
            .resolve("main", &current.path, &current.grant_id, true, Some(false))
            .is_ok());
        assert!(access
            .resolve(
                "main",
                &owned_grant.path,
                &owned_grant.grant_id,
                true,
                Some(false)
            )
            .is_ok());
        let reused = access
            .grant_existing("main", &owned_file, true, GrantSource::CurrentDocument)
            .unwrap();
        assert_eq!(reused.grant_id, owned_grant.grant_id);
    }

    #[cfg(unix)]
    fn create_directory_link(link: &Path, target: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[cfg(unix)]
    fn remove_directory_link(link: &Path) {
        std::fs::remove_file(link).unwrap();
    }

    #[cfg(windows)]
    fn create_directory_link(link: &Path, target: &Path) {
        let status = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "failed to create test directory junction");
    }

    #[cfg(windows)]
    fn remove_directory_link(link: &Path) {
        std::fs::remove_dir(link).unwrap();
    }

    #[test]
    fn revoke_path_all_owners_clears_matching_grants_across_all_windows() {
        let temp = temp_dir();
        let target = temp.path().join("shared.txt");
        let other = temp.path().join("other.txt");
        std::fs::write(&target, b"shared").unwrap();
        std::fs::write(&other, b"other").unwrap();
        let canonical_target = std::fs::canonicalize(&target).unwrap();

        let access = AccessRegistry::default();
        let win_a_write = access
            .grant_existing("window-a", &target, true, GrantSource::CurrentDocument)
            .unwrap();
        let win_b_write = access
            .grant_existing("window-b", &target, true, GrantSource::CurrentDocument)
            .unwrap();
        let win_b_recent = access
            .grant_existing("window-b", &target, false, GrantSource::Recent)
            .unwrap();
        let win_b_other = access
            .grant_existing("window-b", &other, true, GrantSource::CurrentDocument)
            .unwrap();

        assert_eq!(
            access.owner_source_grant_count("window-a", GrantSource::CurrentDocument),
            1
        );
        assert_eq!(
            access.owner_source_grant_count("window-b", GrantSource::CurrentDocument),
            2
        );
        assert_eq!(
            access.owner_source_grant_count("window-b", GrantSource::Recent),
            1
        );

        access.revoke_path_all_owners(&canonical_target);

        assert_eq!(
            access.owner_source_grant_count("window-a", GrantSource::CurrentDocument),
            0
        );
        assert_eq!(
            access.owner_source_grant_count("window-b", GrantSource::CurrentDocument),
            1
        );
        assert_eq!(
            access.owner_source_grant_count("window-b", GrantSource::Recent),
            0
        );

        for (owner, grant) in [
            ("window-a", &win_a_write),
            ("window-b", &win_b_write),
            ("window-b", &win_b_recent),
        ] {
            assert_eq!(
                access
                    .resolve(owner, &grant.path, &grant.grant_id, false, Some(false))
                    .unwrap_err()
                    .code,
                codes::ACCESS_DENIED
            );
        }

        // Unrelated path grant in window-b remains intact.
        assert!(access
            .resolve(
                "window-b",
                &win_b_other.path,
                &win_b_other.grant_id,
                true,
                Some(false)
            )
            .is_ok());

        // Re-granting after global revoke mints a fresh grant id (by_key was cleared).
        let regranted = access
            .grant_existing("window-b", &target, true, GrantSource::CurrentDocument)
            .unwrap();
        assert_ne!(regranted.grant_id, win_b_write.grant_id);
    }

    #[test]
    fn generational_lru_preserves_reused_grants_and_bounds_queue_len() {
        let temp = temp_dir();
        let access = AccessRegistry::default();

        // 1. CurrentDocument bucket (cap = 128): fill to capacity, reuse oldest, insert one more.
        let mut doc_grants = Vec::with_capacity(MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER);
        let mut doc_paths = Vec::with_capacity(MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER);
        for i in 0..MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER {
            let file = temp.path().join(format!("lru-doc-{i}.txt"));
            std::fs::write(&file, b"doc").unwrap();
            let granted = access
                .grant_existing("main", &file, true, GrantSource::CurrentDocument)
                .unwrap();
            doc_paths.push(file);
            doc_grants.push(granted);
        }

        // Reuse the very first grant repeatedly to verify both LRU promotion and queue compaction.
        for _ in 0..(MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER * 3) {
            let reused = access
                .grant_existing("main", &doc_paths[0], true, GrantSource::CurrentDocument)
                .unwrap();
            assert_eq!(reused.grant_id, doc_grants[0].grant_id);
        }
        assert!(
            access.owner_source_queue_len("main", GrantSource::CurrentDocument)
                <= MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER * 2,
            "CurrentDocument queue should stay bounded after repeated reuse"
        );

        let extra_doc = temp.path().join("lru-doc-extra.txt");
        std::fs::write(&extra_doc, b"extra").unwrap();
        let extra_grant = access
            .grant_existing("main", &extra_doc, true, GrantSource::CurrentDocument)
            .unwrap();

        // Oldest reused grant (index 0) must stay alive; next oldest untouched grant (index 1) must be evicted.
        assert!(access
            .resolve(
                "main",
                &doc_grants[0].path,
                &doc_grants[0].grant_id,
                true,
                Some(false)
            )
            .is_ok());
        assert_eq!(
            access
                .resolve(
                    "main",
                    &doc_grants[1].path,
                    &doc_grants[1].grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );
        assert!(access
            .resolve(
                "main",
                &extra_grant.path,
                &extra_grant.grant_id,
                true,
                Some(false)
            )
            .is_ok());
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::CurrentDocument),
            MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER
        );
        assert!(
            access.owner_source_queue_len("main", GrantSource::CurrentDocument)
                <= MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER * 2
        );

        // 2. Child bucket (cap = 2048): fill to capacity, reuse oldest child, insert one more.
        let child_root = temp.path().join("children");
        std::fs::create_dir_all(&child_root).unwrap();
        let root_grant = access
            .grant_existing("main", &child_root, true, GrantSource::Dialog)
            .unwrap();

        let mut first_child_path = None;
        let mut first_child_grant = None;
        let mut second_child_grant = None;
        for i in 0..MAX_CHILD_GRANTS_PER_OWNER {
            let child = child_root.join(format!("c-{i}.txt"));
            std::fs::write(&child, b"c").unwrap();
            let granted = access
                .grant_child("main", &root_grant.grant_id, &child_root, &child)
                .unwrap();
            if i == 0 {
                first_child_path = Some(child);
                first_child_grant = Some(granted);
            } else if i == 1 {
                second_child_grant = Some(granted);
            }
        }
        let first_child_path = first_child_path.unwrap();
        let first_child_grant = first_child_grant.unwrap();
        let second_child_grant = second_child_grant.unwrap();

        let reused_child = access
            .grant_child("main", &root_grant.grant_id, &child_root, &first_child_path)
            .unwrap();
        assert_eq!(reused_child.grant_id, first_child_grant.grant_id);

        let extra_child = child_root.join("c-extra.txt");
        std::fs::write(&extra_child, b"extra").unwrap();
        let extra_child_grant = access
            .grant_child("main", &root_grant.grant_id, &child_root, &extra_child)
            .unwrap();

        assert!(access
            .resolve(
                "main",
                &first_child_grant.path,
                &first_child_grant.grant_id,
                true,
                Some(false)
            )
            .is_ok());
        assert_eq!(
            access
                .resolve(
                    "main",
                    &second_child_grant.path,
                    &second_child_grant.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );
        assert!(access
            .resolve(
                "main",
                &extra_child_grant.path,
                &extra_child_grant.grant_id,
                true,
                Some(false)
            )
            .is_ok());
        assert_eq!(
            access.owner_source_grant_count("main", GrantSource::Child),
            MAX_CHILD_GRANTS_PER_OWNER
        );
        assert!(
            access.owner_source_queue_len("main", GrantSource::Child)
                <= MAX_CHILD_GRANTS_PER_OWNER * 2
        );
    }

    #[test]
    fn drag_drop_grant_authorizes_only_target_file_and_rejects_sibling_and_directory() {
        let temp = temp_dir();
        let dropped = temp.path().join("dropped.md");
        let sibling = temp.path().join("sibling-secret.md");
        let subdir = temp.path().join("subdir");
        std::fs::write(&dropped, b"# dropped").unwrap();
        std::fs::write(&sibling, b"secret").unwrap();
        std::fs::create_dir(&subdir).unwrap();

        let access = AccessRegistry::default();

        // Positive case: regular dropped file receives a single-file read-only DragDrop grant.
        let grant = access
            .grant_existing("main", &dropped, false, GrantSource::DragDrop)
            .expect("regular file must be granted via DragDrop");
        let (resolved_path, writable, source) = access
            .resolve_with_source("main", &grant.path, &grant.grant_id, false, Some(false))
            .expect("dropped file grant must resolve for target window");
        assert_eq!(resolved_path, std::fs::canonicalize(&dropped).unwrap());
        assert!(!writable);
        assert_eq!(source, GrantSource::DragDrop);

        // Negative case 1: sibling file in the same directory is rejected.
        assert_eq!(
            access
                .resolve(
                    "main",
                    sibling.to_str().unwrap(),
                    &grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        // Negative case 2: parent directory cannot be accessed or used for grant_child.
        assert_eq!(
            access
                .resolve(
                    "main",
                    temp.path().to_str().unwrap(),
                    &grant.grant_id,
                    false,
                    Some(true)
                )
                .unwrap_err()
                .code,
            codes::INVALID_PATH
        );
        assert!(access
            .grant_child("main", &grant.grant_id, temp.path(), &sibling)
            .is_err());

        // Negative case 3: another window cannot reuse main's DragDrop grant.
        assert_eq!(
            access
                .resolve(
                    "document-2",
                    &grant.path,
                    &grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        // Negative case 4: directories cannot be granted via DragDrop.
        assert_eq!(
            access
                .grant_existing("main", &subdir, false, GrantSource::DragDrop)
                .unwrap_err()
                .code,
            codes::INVALID_PATH
        );

        // Negative case 5: nonexistent paths are rejected.
        let missing = temp.path().join("does-not-exist.md");
        assert!(access
            .grant_existing("main", &missing, false, GrantSource::DragDrop)
            .is_err());
    }

    #[test]
    fn drag_drop_grant_blocks_sensitive_credential_paths_and_symlinks() {
        let temp = temp_dir();
        let ssh_dir = temp.path().join(".ssh");
        std::fs::create_dir_all(&ssh_dir).unwrap();
        let ssh_config = ssh_dir.join("config");
        std::fs::write(&ssh_config, b"Host example\n").unwrap();

        let access = AccessRegistry::default();
        assert_eq!(
            access
                .grant_existing("main", &ssh_config, false, GrantSource::DragDrop)
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            // Dangling symlink must be rejected.
            let dangling = temp.path().join("dangling.md");
            symlink(temp.path().join("missing-target.md"), &dangling).unwrap();
            assert_eq!(
                access
                    .grant_existing("main", &dangling, false, GrantSource::DragDrop)
                    .unwrap_err()
                    .code,
                codes::ACCESS_DENIED
            );

            // Symlink pointing to sensitive credential directory must be rejected after canonicalize.
            let ssh_link = temp.path().join("innocent-note.md");
            symlink(&ssh_config, &ssh_link).unwrap();
            assert_eq!(
                access
                    .grant_existing("main", &ssh_link, false, GrantSource::DragDrop)
                    .unwrap_err()
                    .code,
                codes::ACCESS_DENIED
            );

            // Symlink pointing to /etc/passwd must be rejected.
            let etc_passwd = Path::new("/etc/passwd");
            if etc_passwd.is_file() {
                let passwd_link = temp.path().join("system-link.txt");
                symlink(etc_passwd, &passwd_link).unwrap();
                assert_eq!(
                    access
                        .grant_existing("main", &passwd_link, false, GrantSource::DragDrop)
                        .unwrap_err()
                        .code,
                    codes::ACCESS_DENIED
                );
            }
        }
    }

    #[test]
    fn list_and_resolve_workspace_directories_exclude_home_and_other_windows() {
        let dir = temp_dir();
        let dialog_dir = dir.path().join("project-dialog");
        let session_dir = dir.path().join("project-session");
        let home_dir = dir.path().join("fake-home");
        let other_dir = dir.path().join("other-window");
        let file_path = dialog_dir.join("notes.md");
        std::fs::create_dir_all(&dialog_dir).unwrap();
        std::fs::create_dir_all(&session_dir).unwrap();
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&other_dir).unwrap();
        std::fs::write(&file_path, b"hello").unwrap();

        let access = AccessRegistry::default();
        let dialog_grant = access
            .grant_existing("window-a", &dialog_dir, true, GrantSource::Dialog)
            .unwrap();
        let session_grant = access
            .grant_existing("window-a", &session_dir, false, GrantSource::Session)
            .unwrap();
        let home_grant = access
            .grant_existing("window-a", &home_dir, false, GrantSource::Home)
            .unwrap();
        let _file_grant = access
            .grant_existing("window-a", &file_path, false, GrantSource::Dialog)
            .unwrap();
        let other_grant = access
            .grant_existing("window-b", &other_dir, true, GrantSource::Dialog)
            .unwrap();

        let listed = access
            .list_authorized_workspace_directories("window-a")
            .unwrap();
        let listed_ids: Vec<&str> = listed.iter().map(|entry| entry.grant_id.as_str()).collect();
        assert_eq!(listed.len(), 2);
        assert!(listed_ids.contains(&dialog_grant.grant_id.as_str()));
        assert!(listed_ids.contains(&session_grant.grant_id.as_str()));
        assert!(!listed_ids.contains(&home_grant.grant_id.as_str()));
        assert!(!listed_ids.contains(&other_grant.grant_id.as_str()));

        assert!(access
            .resolve_workspace_directory("window-a", &dialog_grant.grant_id)
            .is_ok());
        assert!(access
            .resolve_workspace_directory("window-a", &session_grant.grant_id)
            .is_ok());
        assert_eq!(
            access
                .resolve_workspace_directory("window-a", &home_grant.grant_id)
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );
        assert_eq!(
            access
                .resolve_workspace_directory("window-a", &other_grant.grant_id)
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );
    }

    #[test]
    fn insert_unlocked_upgrades_timed_grant_to_permanent_and_replaces_expired_entries() {
        let temp = temp_dir();
        let file = temp.path().join("upgrade.md");
        std::fs::write(&file, b"hello").unwrap();
        let access = AccessRegistry::default();

        // 1. Live timed grant upgraded to permanent (`expires_at == None`) keeps the
        //    same grant_id, clears its deadline, and decrements `live_expiring`.
        let timed = access
            .grant_existing_with_expiry(
                "main",
                &file,
                true,
                GrantSource::CurrentDocument,
                Some(Duration::from_secs(60)),
            )
            .unwrap();
        assert_eq!(access.live_expiring_count(), 1);

        let upgraded = access
            .grant_existing_with_expiry("main", &file, true, GrantSource::CurrentDocument, None)
            .unwrap();
        assert_eq!(upgraded.grant_id, timed.grant_id);
        assert_eq!(access.live_expiring_count(), 0);
        {
            let state = access.state.read().unwrap();
            assert!(state
                .grants
                .get(&upgraded.grant_id)
                .unwrap()
                .expires_at
                .is_none());
        }

        // 2. Subsequent timed grant for the same key must NOT downgrade the permanent grant.
        let still_permanent = access
            .grant_existing_with_expiry(
                "main",
                &file,
                true,
                GrantSource::CurrentDocument,
                Some(Duration::from_secs(10)),
            )
            .unwrap();
        assert_eq!(still_permanent.grant_id, upgraded.grant_id);
        assert_eq!(access.live_expiring_count(), 0);
        {
            let state = access.state.read().unwrap();
            assert!(state
                .grants
                .get(&still_permanent.grant_id)
                .unwrap()
                .expires_at
                .is_none());
        }

        // 3. An already-expired entry must be removed and replaced rather than revived.
        let expired_file = temp.path().join("expired.md");
        std::fs::write(&expired_file, b"old").unwrap();
        let expired = access
            .grant_existing_with_expiry(
                "main",
                &expired_file,
                false,
                GrantSource::Startup,
                Some(Duration::ZERO),
            )
            .unwrap();
        let replacement = access
            .grant_existing_with_expiry("main", &expired_file, false, GrantSource::Startup, None)
            .unwrap();
        assert_ne!(replacement.grant_id, expired.grant_id);
        assert!(access
            .resolve(
                "main",
                &replacement.path,
                &replacement.grant_id,
                false,
                Some(false)
            )
            .is_ok());
    }

    #[test]
    fn active_document_kept_alive_by_resolve_lru_under_budget_pressure() {
        let temp = temp_dir();
        let access = AccessRegistry::default();

        let mut grants = Vec::with_capacity(MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER);
        for i in 0..MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER {
            let file = temp.path().join(format!("active-lru-{i}.md"));
            std::fs::write(&file, b"doc").unwrap();
            let granted = access
                .grant_existing("main", &file, true, GrantSource::CurrentDocument)
                .unwrap();
            grants.push(granted);
        }

        // Repeatedly resolve the oldest grant (index 0) without re-granting it.
        for _ in 0..(MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER * 3) {
            assert!(access
                .resolve(
                    "main",
                    &grants[0].path,
                    &grants[0].grant_id,
                    true,
                    Some(false)
                )
                .is_ok());
        }
        assert!(
            access.owner_source_queue_len("main", GrantSource::CurrentDocument)
                <= MAX_CURRENT_DOCUMENT_GRANTS_PER_OWNER * 2,
            "resolve LRU touches must keep queue length bounded"
        );

        // Insert a new grant to trigger eviction at the 128 budget cap.
        let extra = temp.path().join("active-lru-extra.md");
        std::fs::write(&extra, b"extra").unwrap();
        let extra_grant = access
            .grant_existing("main", &extra, true, GrantSource::CurrentDocument)
            .unwrap();

        // Active grant 0 must survive; untouched grant 1 must be evicted.
        assert!(access
            .resolve(
                "main",
                &grants[0].path,
                &grants[0].grant_id,
                true,
                Some(false)
            )
            .is_ok());
        assert_eq!(
            access
                .resolve(
                    "main",
                    &grants[1].path,
                    &grants[1].grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );
        assert!(access
            .resolve(
                "main",
                &extra_grant.path,
                &extra_grant.grant_id,
                true,
                Some(false)
            )
            .is_ok());
    }

    #[test]
    fn drag_drop_verbatim_prefix_allows_windows_long_and_unc_paths_but_blocks_devices_and_sensitive(
    ) {
        // Allowed: regular Windows verbatim drive long path (>260 chars) and verbatim UNC path.
        let long_segment = "a".repeat(260);
        let long_drive_path = format!(r"\\?\C:\Users\alice\Documents\{long_segment}\report.md");
        assert!(!is_sensitive_drag_drop_path(Path::new(&long_drive_path)));
        assert!(!is_sensitive_drag_drop_path(Path::new(
            r"\\?\UNC\fileserver\team-share\docs\quarterly-notes.md"
        )));

        // Blocked: Windows device namespaces and malformed UNC verbatim paths.
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\.\PhysicalDrive0"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\.\pipe\docker_engine"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\report.md"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\Users\alice\report.md"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\UNC\fileserver"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\UNC\.\share\report.md"
        )));

        // Blocked: sensitive system and credential paths behind verbatim drive or UNC prefixes.
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\C:\Windows\System32\config\SAM"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\C:\Users\alice\.ssh\id_rsa"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\UNC\fileserver\share\.aws\credentials"
        )));
        assert!(is_sensitive_drag_drop_path(Path::new(
            r"\\?\UNC\fileserver\c$\Windows\NTDS\ntds.dit"
        )));
    }

    #[test]
    fn resolve_allow_missing_handles_deleted_parent_safely_and_rejects_writes_and_traversal() {
        let temp = temp_dir();
        let parent = temp.path().join("removable-parent");
        std::fs::create_dir_all(&parent).unwrap();
        let file = parent.join("history.md");
        std::fs::write(&file, b"v1").unwrap();
        let expected_canonical = std::fs::canonicalize(&file).unwrap();

        let access = AccessRegistry::default();
        let read_grant = access
            .grant_existing("main", &file, false, GrantSource::Recent)
            .unwrap();
        let write_grant = access
            .grant_existing("main", &file, true, GrantSource::CurrentDocument)
            .unwrap();

        // Remove both the file and its parent directory.
        std::fs::remove_dir_all(&parent).unwrap();

        // Read-only `resolve_allow_missing` succeeds for the exact granted path.
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &read_grant.path,
                    &read_grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap(),
            expected_canonical
        );
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &write_grant.path,
                    &write_grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap(),
            expected_canonical
        );

        // Write mode with missing parent must still fail.
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &write_grant.path,
                    &write_grant.grant_id,
                    true,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::IO_ERROR
        );

        // Strict `resolve` (allow_missing = false) must still fail.
        assert_eq!(
            access
                .resolve(
                    "main",
                    &read_grant.path,
                    &read_grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::IO_ERROR
        );

        // Relative traversal components (`..` and `.`) must be rejected.
        let dotdot_path = format!(
            "{}/../removable-parent/history.md",
            parent.to_string_lossy()
        );
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    &dotdot_path,
                    &read_grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::INVALID_PATH
        );
        let dot_path = format!("{}/./history.md", parent.to_string_lossy());
        assert_eq!(
            access
                .resolve_allow_missing("main", &dot_path, &read_grant.grant_id, false, Some(false))
                .unwrap_err()
                .code,
            codes::INVALID_PATH
        );

        // Mismatched sibling path in the deleted parent must be rejected.
        let sibling_path = parent.join("other.md");
        assert_eq!(
            access
                .resolve_allow_missing(
                    "main",
                    sibling_path.to_str().unwrap(),
                    &read_grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        // Wrong owner must be rejected before path normalization.
        assert_eq!(
            access
                .resolve_allow_missing(
                    "other-window",
                    &read_grant.path,
                    &read_grant.grant_id,
                    false,
                    Some(false)
                )
                .unwrap_err()
                .code,
            codes::ACCESS_DENIED
        );

        // If the deleted parent is replaced by a dangling symlink, reject it.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(temp.path().join("nonexistent-target"), &parent).unwrap();
            assert_eq!(
                access
                    .resolve_allow_missing(
                        "main",
                        &read_grant.path,
                        &read_grant.grant_id,
                        false,
                        Some(false)
                    )
                    .unwrap_err()
                    .code,
                codes::ACCESS_DENIED
            );
        }
    }
}
