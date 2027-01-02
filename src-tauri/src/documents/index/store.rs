use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
    time::UNIX_EPOCH,
};

use sha2::{Digest, Sha256};

use crate::{
    documents::memory_tier::{current_memory_tier, IndexCacheBudget},
    files::{atomic::write_atomic, is_reparse_point},
};

use super::{DocVersionKey, DocumentIndex, INDEX_SCHEMA_VERSION};

pub const DISK_CACHE_SUBDIR: &str = "document-index-cache";
pub const MAX_DISK_ENTRY_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_DISK_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_PATH_INVALIDATION_EPOCHS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexEpochSnapshot {
    pub global_epoch: u64,
    pub path_epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EditorVersionState {
    pub editor_generation: u64,
    pub editor_revision: u64,
    pub dirty: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexStoreStats {
    pub memory_entries: usize,
    pub memory_bytes: usize,
    pub disk_entries: usize,
    pub disk_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum SlotKey {
    Clean(String),
    Dirty { owner: String, path_key: String },
}

impl SlotKey {
    pub(crate) fn for_version(owner: &str, path_key: &str, dirty: bool) -> Self {
        if dirty {
            Self::Dirty {
                owner: owner.to_owned(),
                path_key: path_key.to_owned(),
            }
        } else {
            Self::Clean(path_key.to_owned())
        }
    }

    pub(crate) fn path_key(&self) -> &str {
        match self {
            Self::Clean(path_key) | Self::Dirty { path_key, .. } => path_key,
        }
    }
}

struct MemoryIndexEntry {
    slot: SlotKey,
    index: Arc<DocumentIndex>,
    byte_len: usize,
}

struct DiskCacheEntryMeta {
    byte_len: usize,
    access_seq: u64,
}

struct DiskSnapshotStore {
    dir: PathBuf,
    max_entry_bytes: usize,
    max_total_bytes: usize,
    entries: HashMap<String, DiskCacheEntryMeta>,
    total_bytes: usize,
    next_access_seq: u64,
}

impl DiskSnapshotStore {
    fn new(dir: PathBuf, max_entry_bytes: usize, max_total_bytes: usize) -> Self {
        let mut store = Self {
            dir,
            max_entry_bytes,
            max_total_bytes,
            entries: HashMap::new(),
            total_bytes: 0,
            next_access_seq: 1,
        };
        store.scan_existing();
        store
    }

    fn scan_existing(&mut self) {
        let Ok(read_dir) = fs::read_dir(&self.dir) else {
            return;
        };
        let mut discovered: Vec<(u128, String, usize)> = Vec::new();
        for entry in read_dir.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_reparse_point(&meta) || !meta.is_file() {
                continue;
            }
            let Some(file_name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !file_name.ends_with(".json") {
                continue;
            }
            let byte_len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
            if byte_len > self.max_entry_bytes {
                let _ = fs::remove_file(&path);
                continue;
            }
            let mtime_nanos = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |duration| duration.as_nanos());
            discovered.push((mtime_nanos, file_name, byte_len));
        }
        discovered.sort_by_key(|(mtime, _, _)| *mtime);
        for (_, file_name, byte_len) in discovered {
            let seq = self.take_seq();
            self.entries.insert(
                file_name,
                DiskCacheEntryMeta {
                    byte_len,
                    access_seq: seq,
                },
            );
            self.total_bytes = self.total_bytes.saturating_add(byte_len);
        }
        self.evict_to_budget(0, None);
    }

    fn take_seq(&mut self) -> u64 {
        let seq = self.next_access_seq;
        self.next_access_seq = self.next_access_seq.saturating_add(1);
        seq
    }

    fn file_name_for_path_key(path_key: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(path_key.as_bytes());
        format!("{}.json", hex::encode(hasher.finalize()))
    }

    fn evict_to_budget(&mut self, incoming_bytes: usize, skip_file: Option<&str>) {
        while self.total_bytes.saturating_add(incoming_bytes) > self.max_total_bytes {
            let oldest = self
                .entries
                .iter()
                .filter(|(name, _)| skip_file != Some(name.as_str()))
                .min_by_key(|(_, meta)| meta.access_seq)
                .map(|(name, _)| name.clone());
            let Some(victim) = oldest else {
                break;
            };
            if let Some(removed) = self.entries.remove(&victim) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.byte_len);
            }
            let victim_path = self.dir.join(&victim);
            if let Err(error) = fs::remove_file(&victim_path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log::warn!(
                        "Failed to evict stale disk document index {}: {error}",
                        victim_path.display()
                    );
                }
            }
        }
    }

    fn write(&mut self, path_key: &str, index: &DocumentIndex) -> bool {
        if index.doc_version.dirty {
            return false;
        }
        let Ok(bytes) = serde_json::to_vec(index) else {
            return false;
        };
        let file_name = Self::file_name_for_path_key(path_key);
        if bytes.len() > self.max_entry_bytes || bytes.len() > self.max_total_bytes {
            self.remove_by_file_name(&file_name);
            return false;
        }
        if let Err(error) = fs::create_dir_all(&self.dir) {
            log::warn!(
                "Failed to create document index cache directory {}: {error}",
                self.dir.display()
            );
            return false;
        }

        let existing_len = self.entries.get(&file_name).map_or(0, |meta| meta.byte_len);
        let projected_without_existing = self.total_bytes.saturating_sub(existing_len);
        if projected_without_existing.saturating_add(bytes.len()) > self.max_total_bytes {
            let extra_needed = bytes.len().saturating_sub(existing_len);
            self.evict_to_budget(extra_needed, Some(&file_name));
        }

        let destination = self.dir.join(&file_name);
        if let Err(error) = write_atomic(&destination, &bytes) {
            log::warn!(
                "Failed to write atomic document index snapshot {}: {error}",
                destination.display()
            );
            return false;
        }

        let seq = self.take_seq();
        if let Some(old) = self.entries.insert(
            file_name,
            DiskCacheEntryMeta {
                byte_len: bytes.len(),
                access_seq: seq,
            },
        ) {
            self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        true
    }

    fn read(&mut self, path_key: &str) -> Option<DocumentIndex> {
        let file_name = Self::file_name_for_path_key(path_key);
        let snapshot_path = self.dir.join(&file_name);
        let meta = match fs::symlink_metadata(&snapshot_path) {
            Ok(meta) => meta,
            Err(_) => {
                self.forget_entry(&file_name);
                return None;
            }
        };
        if is_reparse_point(&meta) || !meta.is_file() {
            self.forget_entry(&file_name);
            return None;
        }
        let file_len = usize::try_from(meta.len()).unwrap_or(usize::MAX);
        if file_len > self.max_entry_bytes {
            self.remove_by_file_name(&file_name);
            return None;
        }

        let bytes = match read_regular_snapshot(&snapshot_path, self.max_entry_bytes) {
            Ok(bytes) => bytes,
            Err(_) => {
                self.remove_by_file_name(&file_name);
                return None;
            }
        };
        let parsed: DocumentIndex = match serde_json::from_slice(&bytes) {
            Ok(index) => index,
            Err(_) => {
                self.remove_by_file_name(&file_name);
                return None;
            }
        };
        if parsed.schema_version != INDEX_SCHEMA_VERSION
            || parsed.doc_version.dirty
            || parsed.doc_version.path_key != path_key
        {
            self.remove_by_file_name(&file_name);
            return None;
        }

        let seq = self.take_seq();
        if let Some(old) = self.entries.insert(
            file_name,
            DiskCacheEntryMeta {
                byte_len: bytes.len(),
                access_seq: seq,
            },
        ) {
            self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        Some(parsed)
    }

    fn remove(&mut self, path_key: &str) {
        let file_name = Self::file_name_for_path_key(path_key);
        self.remove_by_file_name(&file_name);
    }

    fn remove_by_file_name(&mut self, file_name: &str) {
        self.forget_entry(file_name);
        let path = self.dir.join(file_name);
        if let Err(error) = fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "Failed to remove disk document index {}: {error}",
                    path.display()
                );
            }
        }
    }

    fn forget_entry(&mut self, file_name: &str) {
        if let Some(old) = self.entries.remove(file_name) {
            self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
        }
    }
}

fn read_regular_snapshot(path: &Path, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "snapshot path is not a regular file",
        ));
    }
    let mut bytes = Vec::new();
    file.take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "snapshot exceeds maximum allowed byte size",
        ));
    }
    Ok(bytes)
}

pub(crate) struct DocumentIndexStore {
    entries: VecDeque<MemoryIndexEntry>,
    total_bytes: usize,
    budget: IndexCacheBudget,
    global_epoch: u64,
    path_epochs: HashMap<String, u64>,
    window_refs: HashMap<String, HashSet<String>>,
    editor_states: HashMap<(String, String), EditorVersionState>,
    disk: DiskSnapshotStore,
}

impl DocumentIndexStore {
    pub(crate) fn new(
        cache_dir: PathBuf,
        budget: IndexCacheBudget,
        max_disk_entry_bytes: usize,
        max_disk_total_bytes: usize,
    ) -> Self {
        Self {
            entries: VecDeque::new(),
            total_bytes: 0,
            budget,
            global_epoch: 0,
            path_epochs: HashMap::new(),
            window_refs: HashMap::new(),
            editor_states: HashMap::new(),
            disk: DiskSnapshotStore::new(cache_dir, max_disk_entry_bytes, max_disk_total_bytes),
        }
    }

    pub(crate) fn for_current_tier(cache_dir: PathBuf) -> Self {
        Self::new(
            cache_dir,
            IndexCacheBudget::for_tier(current_memory_tier()),
            MAX_DISK_ENTRY_BYTES,
            MAX_DISK_TOTAL_BYTES,
        )
    }

    pub(crate) fn epoch_snapshot(&self, path_key: &str) -> IndexEpochSnapshot {
        IndexEpochSnapshot {
            global_epoch: self.global_epoch,
            path_epoch: self.path_epochs.get(path_key).copied().unwrap_or(0),
        }
    }

    pub(crate) fn matches_epoch(&self, path_key: &str, snapshot: IndexEpochSnapshot) -> bool {
        self.global_epoch == snapshot.global_epoch
            && self.path_epochs.get(path_key).copied().unwrap_or(0) == snapshot.path_epoch
    }

    pub(crate) fn bump_path_epoch(&mut self, path_key: &str) {
        if !self.path_epochs.contains_key(path_key)
            && self.path_epochs.len() >= MAX_PATH_INVALIDATION_EPOCHS
        {
            self.global_epoch = self.global_epoch.wrapping_add(1);
            self.path_epochs.clear();
        }
        let entry = self.path_epochs.entry(path_key.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
    }

    pub(crate) fn editor_state(&self, owner: &str, path_key: &str) -> Option<EditorVersionState> {
        self.editor_states
            .get(&(owner.to_owned(), path_key.to_owned()))
            .copied()
    }

    pub(crate) fn set_editor_state(
        &mut self,
        owner: &str,
        path_key: &str,
        state: EditorVersionState,
    ) {
        self.editor_states
            .insert((owner.to_owned(), path_key.to_owned()), state);
        self.record_window_ref(owner, path_key);
    }

    pub(crate) fn record_window_ref(&mut self, owner: &str, path_key: &str) {
        self.window_refs
            .entry(owner.to_owned())
            .or_default()
            .insert(path_key.to_owned());
    }

    pub(crate) fn get_memory(&mut self, slot: &SlotKey) -> Option<Arc<DocumentIndex>> {
        let position = self.entries.iter().position(|entry| &entry.slot == slot)?;
        let entry = self.entries.remove(position)?;
        let index = Arc::clone(&entry.index);
        self.entries.push_back(entry);
        Some(index)
    }

    pub(crate) fn peek_memory_version(&self, slot: &SlotKey) -> Option<&DocVersionKey> {
        self.entries
            .iter()
            .find(|entry| &entry.slot == slot)
            .map(|entry| &entry.index.doc_version)
    }

    pub(crate) fn load_or_promote(
        &mut self,
        owner: &str,
        path_key: &str,
        current_version: &DocVersionKey,
    ) -> Option<Arc<DocumentIndex>> {
        let slot = SlotKey::for_version(owner, path_key, current_version.dirty);
        if let Some(mem) = self.get_memory(&slot) {
            if mem.doc_version.matches_version(current_version) {
                return Some(mem);
            }
            self.evict_slot(&slot);
        }
        if current_version.dirty {
            return None;
        }
        let disk_index = self.disk.read(path_key)?;
        if !disk_index.doc_version.matches_version(current_version) {
            self.disk.remove(path_key);
            return None;
        }
        let shared = Arc::new(disk_index);
        self.insert_memory(SlotKey::Clean(path_key.to_owned()), Arc::clone(&shared));
        Some(shared)
    }

    pub(crate) fn insert_memory(&mut self, slot: SlotKey, index: Arc<DocumentIndex>) {
        self.evict_slot(&slot);
        let byte_len = index.estimated_bytes();
        if !self.budget.can_cache_entry(byte_len) {
            return;
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.budget.max_entries
                || self.total_bytes.saturating_add(byte_len) > self.budget.max_total_bytes)
        {
            if let Some(evicted) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.byte_len);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(byte_len);
        self.entries.push_back(MemoryIndexEntry {
            slot,
            index,
            byte_len,
        });
    }

    pub(crate) fn insert_with_disk(
        &mut self,
        slot: SlotKey,
        index: Arc<DocumentIndex>,
        persist_disk: bool,
    ) {
        let clean_path_key = match &slot {
            SlotKey::Clean(path_key) if persist_disk && !index.doc_version.dirty => {
                Some(path_key.clone())
            }
            _ => None,
        };
        self.insert_memory(slot, Arc::clone(&index));
        if let Some(path_key) = clean_path_key {
            let _ = self.disk.write(&path_key, &index);
        }
    }

    pub(crate) fn evict_slot(&mut self, slot: &SlotKey) -> bool {
        let mut removed = false;
        let mut idx = 0;
        while idx < self.entries.len() {
            if &self.entries[idx].slot == slot {
                if let Some(old) = self.entries.remove(idx) {
                    self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
                    removed = true;
                }
            } else {
                idx += 1;
            }
        }
        removed
    }

    pub(crate) fn evict_dirty_slot(&mut self, owner: &str, path_key: &str) -> bool {
        let mut removed = false;
        let mut idx = 0;
        while idx < self.entries.len() {
            if matches!(
                &self.entries[idx].slot,
                SlotKey::Dirty {
                    owner: entry_owner,
                    path_key: entry_path_key,
                } if entry_owner == owner && entry_path_key == path_key
            ) {
                if let Some(old) = self.entries.remove(idx) {
                    self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
                    removed = true;
                }
            } else {
                idx += 1;
            }
        }
        removed
    }

    fn evict_owner_dirty_slots(&mut self, owner: &str) -> Vec<String> {
        let mut evicted_paths = Vec::new();
        let mut idx = 0;
        while idx < self.entries.len() {
            let is_match = matches!(
                &self.entries[idx].slot,
                SlotKey::Dirty {
                    owner: entry_owner,
                    ..
                } if entry_owner == owner
            );
            if is_match {
                if let Some(old) = self.entries.remove(idx) {
                    self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
                    evicted_paths.push(old.slot.path_key().to_owned());
                }
            } else {
                idx += 1;
            }
        }
        evicted_paths
    }

    pub(crate) fn evict_memory_only(&mut self, path_key: &str) {
        let mut idx = 0;
        while idx < self.entries.len() {
            if self.entries[idx].slot.path_key() == path_key {
                if let Some(old) = self.entries.remove(idx) {
                    self.total_bytes = self.total_bytes.saturating_sub(old.byte_len);
                }
            } else {
                idx += 1;
            }
        }
    }

    pub(crate) fn evict_path_key(&mut self, path_key: &str) {
        self.evict_memory_only(path_key);
        self.disk.remove(path_key);
        self.editor_states
            .retain(|(_, entry_path_key), _| entry_path_key != path_key);
        self.bump_path_epoch(path_key);
    }

    pub(crate) fn clear_memory(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
        self.global_epoch = self.global_epoch.wrapping_add(1);
        self.path_epochs.clear();
    }

    pub(crate) fn release_window_paths(&mut self, owner: &str, removed_path_keys: &[String]) {
        if let Some(paths) = self.window_refs.get_mut(owner) {
            for key in removed_path_keys {
                paths.remove(key);
            }
            if paths.is_empty() {
                self.window_refs.remove(owner);
            }
        }
        for key in removed_path_keys {
            self.editor_states.remove(&(owner.to_owned(), key.clone()));
            if self.evict_dirty_slot(owner, key) {
                self.bump_path_epoch(key);
            }
        }
    }

    pub(crate) fn revoke_window(&mut self, owner: &str) -> Vec<String> {
        let removed_paths: Vec<String> = self
            .window_refs
            .remove(owner)
            .map(|paths| paths.into_iter().collect())
            .unwrap_or_default();
        self.editor_states
            .retain(|(entry_owner, _), _| entry_owner != owner);
        let evicted_dirty_paths = self.evict_owner_dirty_slots(owner);
        for key in evicted_dirty_paths {
            self.bump_path_epoch(&key);
        }
        removed_paths
    }

    pub(crate) fn stats(&self) -> IndexStoreStats {
        IndexStoreStats {
            memory_entries: self.entries.len(),
            memory_bytes: self.total_bytes,
            disk_entries: self.disk.entries.len(),
            disk_bytes: self.disk.total_bytes,
        }
    }

    #[cfg(test)]
    pub(crate) fn contains_memory_path(&self, path_key: &str) -> bool {
        self.entries
            .iter()
            .any(|entry| entry.slot.path_key() == path_key)
    }

    #[cfg(test)]
    pub(crate) fn contains_clean_slot(&self, path_key: &str) -> bool {
        self.entries
            .iter()
            .any(|entry| matches!(&entry.slot, SlotKey::Clean(key) if key == path_key))
    }

    #[cfg(test)]
    pub(crate) fn contains_dirty_slot(&self, owner: &str, path_key: &str) -> bool {
        self.entries.iter().any(|entry| {
            matches!(
                &entry.slot,
                SlotKey::Dirty {
                    owner: entry_owner,
                    path_key: entry_path_key,
                } if entry_owner == owner && entry_path_key == path_key
            )
        })
    }

    #[cfg(test)]
    pub(crate) fn has_any_dirty_slot_for_owner(&self, owner: &str) -> bool {
        self.entries.iter().any(|entry| {
            matches!(
                &entry.slot,
                SlotKey::Dirty {
                    owner: entry_owner,
                    ..
                } if entry_owner == owner
            )
        })
    }

    #[cfg(test)]
    pub(crate) fn contains_window_ref(&self, owner: &str, path_key: &str) -> bool {
        self.window_refs
            .get(owner)
            .is_some_and(|paths| paths.contains(path_key))
    }

    #[cfg(test)]
    pub(crate) fn disk_snapshot_path(&self, path_key: &str) -> PathBuf {
        self.disk
            .dir
            .join(DiskSnapshotStore::file_name_for_path_key(path_key))
    }
}
