mod portable_history;
use portable_history::*;
mod index_scan;
use index_scan::*;

use crate::{
    agents::models::{AgentCacheUsage, ChatRole},
    error::{AppError, AppResult},
    state::{
        atomic_write_json, decode_versioned_json, new_recovery_notices, push_recovery_notice,
        read_versioned_json, RecoveryNotices, DATA_SCHEMA_VERSION,
    },
};
use parking_lot::{Mutex, RwLock};
use serde::{ser::SerializeSeq, Deserialize, Serialize, Serializer};
use serde_json::Value;
use std::{
    borrow::Borrow,
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const MAX_TITLE_CHARS: usize = 96;
const MAX_IMPORT_FAILURES: usize = 20;
pub(crate) const MAX_CONVERSATION_RECORD_BYTES: usize = 32 * 1024 * 1024;
pub(crate) const MAX_MESSAGES_PER_CONVERSATION: usize = 10_000;
pub(crate) const MAX_MESSAGE_CONTENT_BYTES: usize = 1024 * 1024;
pub(crate) const MAX_ATTACHMENTS_PER_MESSAGE: usize = 32;
pub(crate) const MAX_TOOL_CALLS_PER_MESSAGE: usize = 64;
pub(crate) const MAX_TOOL_NAME_BYTES: usize = 128;
pub(crate) const MAX_STORED_CONVERSATIONS: usize = 2_000;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "lowercase")]
pub enum ConversationSource {
    Native,
    Codex,
}

/// Display-only history. Never persist access grants, credentials or the file contents.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ConversationAttachment {
    pub name: String,
    pub path: String,
}

/// Lightweight summary of a tool executed during an assistant turn.
/// Never persist raw tool arguments or document payloads here.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ConversationToolCall {
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub action: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ConversationMessage {
    pub role: ChatRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub attachments: Option<Vec<ConversationAttachment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub tool_calls: Option<Vec<ConversationToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, type = "number"))]
    pub timestamp: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub cache_usage: Option<AgentCacheUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
    pub source: ConversationSource,
    #[cfg_attr(test, ts(type = "number"))]
    pub created_at: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated_at: u64,
    #[cfg_attr(test, ts(type = "number"))]
    pub message_count: usize,
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number"))]
    pub imported_message_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub source_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub original_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub original_model: Option<String>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number"))]
    pub source_size: u64,
    #[serde(default)]
    #[cfg_attr(test, ts(type = "number"))]
    pub source_modified_at: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ConversationRecord {
    pub summary: ConversationSummary,
    pub messages: Vec<ConversationMessage>,
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct ConversationSaveRequest {
    pub id: String,
    #[serde(default)]
    #[cfg_attr(test, ts(optional))]
    pub title: Option<String>,
    pub messages: Vec<ConversationMessage>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CodexImportFailure {
    pub file: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct CodexImportResult {
    #[cfg_attr(test, ts(type = "number"))]
    pub discovered: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub imported: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub updated: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub skipped: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub failed: usize,
    #[cfg_attr(test, ts(type = "number"))]
    pub messages: usize,
    pub failures: Vec<CodexImportFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationIndex {
    version: u32,
    #[serde(default)]
    conversations: Vec<ConversationSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationIndexRef<'a, T: Borrow<ConversationSummary>> {
    version: u32,
    #[serde(serialize_with = "serialize_summary_slice")]
    conversations: &'a [T],
}

fn serialize_summary_slice<S, T>(items: &[T], serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
    T: Borrow<ConversationSummary>,
{
    let mut seq = serializer.serialize_seq(Some(items.len()))?;
    for item in items {
        seq.serialize_element(item.borrow())?;
    }
    seq.end()
}

impl Default for ConversationIndex {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            conversations: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationFile {
    version: u32,
    conversation: ConversationRecord,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationFileRef<'a> {
    version: u32,
    conversation: &'a ConversationRecord,
}

type SharedSummaries = Arc<Vec<Arc<ConversationSummary>>>;

#[derive(Clone)]
pub struct ConversationStore {
    root: Arc<PathBuf>,
    index_path: Arc<PathBuf>,
    codex_home: Arc<PathBuf>,
    summaries: Arc<RwLock<SharedSummaries>>,
    max_conversations: usize,
    import_gate: Arc<Mutex<()>>,
    /// Serializes the record + summary + index composite write so a concurrent
    /// save and delete cannot interleave and resurrect or desynchronize records.
    write_gate: Arc<Mutex<()>>,
    /// Monotonically incremented under `write_gate` on every `save`, `delete`,
    /// and `import_codex` commit so background reconciliation can detect
    /// concurrent mutations without rescanning disk under `write_gate`.
    write_epoch: Arc<AtomicU64>,
    notices: RecoveryNotices,
}

impl ConversationStore {
    pub fn new(root: PathBuf, home_dir: &Path) -> AppResult<Self> {
        Self::new_with_recovery(root, home_dir, new_recovery_notices())
    }

    pub fn new_with_recovery(
        root: PathBuf,
        home_dir: &Path,
        notices: RecoveryNotices,
    ) -> AppResult<Self> {
        let codex_home = std::env::var_os("CODEX_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir.join(".codex"));
        Self::with_codex_home(root, codex_home, notices)
    }

    fn with_codex_home(
        root: PathBuf,
        codex_home: PathBuf,
        notices: RecoveryNotices,
    ) -> AppResult<Self> {
        fs::create_dir_all(&root)?;
        let index_path = root.join("index.json");
        let index_existed = index_path.is_file();
        let index: ConversationIndex =
            read_versioned_json(&index_path, "conversation index", &notices)?;
        let index_was_quarantined = notices.lock().iter().any(|notice| {
            notice.resource == "conversation index" && notice.action == "quarantined"
        });

        let index_summaries: Vec<Arc<ConversationSummary>> =
            index.conversations.into_iter().map(Arc::new).collect();

        // Startup fast-path: when `index.json` is valid and the set of record
        // filenames on disk matches its entries, avoid synchronously reading
        // and parsing every conversation JSON file during app boot. Verify and
        // reconcile record contents on a background thread instead.
        let can_fast_path = index_existed
            && !index_was_quarantined
            && directory_ids_match_index(&root, &index_summaries)?;

        let mut summaries = if can_fast_path {
            index_summaries
        } else {
            let scanned = scan_conversation_records(&root, &notices)?;
            let index_matches_records = summaries_match(&index_summaries, &scanned);
            let resolved = if index_matches_records {
                index_summaries
            } else {
                scanned
            };
            if index_was_quarantined || !index_matches_records {
                atomic_write_json(
                    &index_path,
                    &ConversationIndexRef {
                        version: DATA_SCHEMA_VERSION,
                        conversations: &resolved,
                    },
                )?;
                push_recovery_notice(
                    &notices,
                    "conversation index",
                    "rebuilt-index",
                    &index_path,
                    format!(
                        "Rebuilt the conversation index from {} valid record(s)",
                        resolved.len()
                    ),
                );
            }
            resolved
        };
        sort_summaries(&mut summaries);

        let store = Self {
            root: Arc::new(root),
            index_path: Arc::new(index_path),
            codex_home: Arc::new(codex_home),
            summaries: Arc::new(RwLock::new(Arc::new(summaries))),
            max_conversations: MAX_STORED_CONVERSATIONS,
            import_gate: Arc::new(Mutex::new(())),
            write_gate: Arc::new(Mutex::new(())),
            write_epoch: Arc::new(AtomicU64::new(0)),
            notices,
        };
        if can_fast_path {
            store.spawn_background_reconcile();
        }
        Ok(store)
    }

    fn spawn_background_reconcile(&self) {
        let store = self.clone();
        let _ = std::thread::Builder::new()
            .name("wae-conv-reconcile".to_owned())
            .spawn(move || {
                // Scan outside `write_gate` so normal saves/deletes are never
                // stalled by cold disk reads. Verify `write_epoch` under
                // `write_gate` before committing, retrying outside the lock if
                // a concurrent mutation raced with the scan.
                const MAX_RETRIES: usize = 2;
                for _ in 0..=MAX_RETRIES {
                    let epoch_before = store.write_epoch.load(Ordering::Acquire);
                    let Ok(mut outcome) = scan_conversation_records_raw(&store.root) else {
                        return;
                    };
                    if outcome.corrupt.is_empty()
                        && outcome.oversized.is_empty()
                        && summaries_match(&store.summaries.read(), &outcome.summaries)
                    {
                        return;
                    }
                    let _gate = store.write_gate.lock();
                    if store.write_epoch.load(Ordering::Acquire) != epoch_before {
                        continue;
                    }
                    record_oversized_notices(&outcome.oversized, &store.notices);
                    let Ok(recovered) =
                        quarantine_corrupt_records(&outcome.corrupt, &store.notices)
                    else {
                        return;
                    };
                    let recovered_any = !recovered.is_empty();
                    if recovered_any {
                        store.write_epoch.fetch_add(1, Ordering::AcqRel);
                        for summary in recovered {
                            upsert_summary_into(&mut outcome.summaries, summary);
                        }
                    }
                    if !recovered_any
                        && summaries_match(&store.summaries.read(), &outcome.summaries)
                    {
                        return;
                    }
                    if atomic_write_json(
                        &store.index_path,
                        &ConversationIndexRef {
                            version: DATA_SCHEMA_VERSION,
                            conversations: &outcome.summaries,
                        },
                    )
                    .is_ok()
                    {
                        let _old = std::mem::replace(
                            &mut *store.summaries.write(),
                            Arc::new(outcome.summaries),
                        );
                    }
                    return;
                }
            });
    }

    #[cfg(test)]
    pub(crate) fn with_max_conversations(mut self, max_conversations: usize) -> Self {
        self.max_conversations = max_conversations;
        self
    }

    pub fn list(&self) -> SharedSummaries {
        Arc::clone(&*self.summaries.read())
    }

    pub fn get(&self, id: &str) -> AppResult<ConversationRecord> {
        self.get_with_limit(id, MAX_CONVERSATION_RECORD_BYTES)
    }

    fn get_with_limit(&self, id: &str, max_bytes: usize) -> AppResult<ConversationRecord> {
        self.get_with_limit_inner(id, max_bytes, true)
    }

    fn get_with_limit_inner(
        &self,
        id: &str,
        max_bytes: usize,
        acquire_write_gate: bool,
    ) -> AppResult<ConversationRecord> {
        validate_conversation_id(id)?;
        let path = self.record_path(id);
        let primary_error = match self.try_read_primary_record(id, &path, max_bytes)? {
            Ok(record) => return Ok(record),
            Err(error) => error,
        };

        // Hold `write_gate` across the re-check and `.bak` restore so `get()`
        // cannot race with a concurrent `delete()` or `save()` to resurrect a
        // deleted file or clobber a newer write.
        let _gate = acquire_write_gate.then(|| self.write_gate.lock());
        let primary_error = if acquire_write_gate {
            match self.try_read_primary_record(id, &path, max_bytes)? {
                Ok(record) => return Ok(record),
                Err(error) => error,
            }
        } else {
            primary_error
        };

        let backup = path.with_file_name(format!("{id}.json.bak"));
        if let Ok(backup_bytes) = read_capped_file(&backup, max_bytes) {
            match decode_versioned_json::<ConversationFile>(&backup_bytes, "conversation") {
                Ok(file) if file.conversation.summary.id == id => {
                    let quarantined = match crate::state::quarantine(&path) {
                        Ok(quarantined) => Some(quarantined),
                        Err(error) if error.code == crate::error::codes::NOT_FOUND => None,
                        Err(quarantine_error) => {
                            log::warn!(
                                "Could not quarantine damaged conversation {id} at {} before backup restore: {quarantine_error}",
                                path.display()
                            );
                            push_recovery_notice(
                                &self.notices,
                                "conversation record",
                                "restored-backup",
                                &path,
                                format!(
                                    "Loaded conversation {id} from a validated backup without overwriting the damaged file"
                                ),
                            );
                            return Ok(file.conversation);
                        }
                    };
                    if let Err(restore_error) =
                        crate::files::atomic::write_atomic(&path, &backup_bytes)
                    {
                        log::warn!(
                            "Could not restore conversation {id} from {}: {restore_error}",
                            backup.display()
                        );
                        if let Some(quarantined) = quarantined {
                            push_recovery_notice(
                                &self.notices,
                                "conversation record",
                                "quarantined",
                                &quarantined,
                                format!(
                                    "Isolated damaged conversation record; backup restore failed: {restore_error}"
                                ),
                            );
                        }
                    } else {
                        self.write_epoch.fetch_add(1, Ordering::AcqRel);
                        self.sync_restored_summary_locked(file.conversation.summary.clone());
                        push_recovery_notice(
                            &self.notices,
                            "conversation record",
                            "restored-backup",
                            &path,
                            format!("Restored conversation {id} from a validated backup"),
                        );
                    }
                    return Ok(file.conversation);
                }
                Err(error) if error.code == crate::error::codes::UNSUPPORTED_DATA_VERSION => {
                    return Err(error);
                }
                Ok(_) | Err(_) => {}
            }
        }
        drop(_gate);

        push_recovery_notice(
            &self.notices,
            "conversation record",
            "record-corrupt",
            &path,
            format!("Could not read conversation {id}: {primary_error}"),
        );
        Err(AppError::new(
            crate::error::codes::CONVERSATION_CORRUPT,
            "The conversation record is damaged and was left unchanged",
        )
        .with_details(serde_json::json!({
            "id": id,
            "path": path.to_string_lossy(),
            "cause": primary_error.code,
        })))
    }

    fn sync_restored_summary_locked(&self, summary: ConversationSummary) {
        let current = Arc::clone(&*self.summaries.read());
        let mut candidate: Vec<Arc<ConversationSummary>> = current.iter().cloned().collect();
        upsert_summary_into(&mut candidate, Arc::new(summary));
        if let Err(index_error) = atomic_write_json(
            &self.index_path,
            &ConversationIndexRef {
                version: DATA_SCHEMA_VERSION,
                conversations: &candidate,
            },
        ) {
            log::warn!(
                "Could not update conversation index after backup restore {}: {index_error}",
                self.index_path.display()
            );
        } else {
            let _old = std::mem::replace(&mut *self.summaries.write(), Arc::new(candidate));
        }
    }

    /// Reads and decodes the primary `{id}.json` record.
    ///
    /// Returns:
    /// - `Ok(Ok(record))` when the primary file is valid.
    /// - `Ok(Err(error))` when the primary file exists but failed versioned
    ///   JSON decoding or id validation (eligible for `.bak` fallback).
    /// - `Err(fatal)` for I/O errors (`NotFound`, `PermissionDenied`, etc.),
    ///   oversized files (`FILE_TOO_LARGE`), or `UNSUPPORTED_DATA_VERSION`.
    ///   Missing primary files MUST return `Err(NotFound)` and never fall back
    ///   to `.bak` so deleted conversations cannot be resurrected.
    fn try_read_primary_record(
        &self,
        id: &str,
        path: &Path,
        max_bytes: usize,
    ) -> AppResult<Result<ConversationRecord, AppError>> {
        let data = match read_capped_file(path, max_bytes) {
            Ok(data) => data,
            Err(CappedReadError::TooLarge { read_bytes }) => {
                return Err(AppError::new(
                    crate::error::codes::FILE_TOO_LARGE,
                    format!("Conversation record exceeds maximum size of {max_bytes} bytes"),
                )
                .with_details(serde_json::json!({
                    "id": id,
                    "path": path.to_string_lossy(),
                    "limitBytes": max_bytes,
                    "readBytes": read_bytes,
                })));
            }
            Err(CappedReadError::Io(error)) => return Err(error.into()),
        };
        match decode_versioned_json::<ConversationFile>(&data, "conversation") {
            Ok(file) if file.conversation.summary.id == id => Ok(Ok(file.conversation)),
            Ok(_) => Ok(Err(AppError::new(
                crate::error::codes::INVALID_DATA,
                "Conversation id does not match its file name",
            ))),
            Err(error) if error.code == crate::error::codes::UNSUPPORTED_DATA_VERSION => Err(error),
            Err(error) => Ok(Err(error)),
        }
    }

    pub fn save(&self, mut request: ConversationSaveRequest) -> AppResult<ConversationRecord> {
        // Normalize once at the storage entry: the trimmed id is then used for
        // validation, the summary, the record file name and the index, so that
        // get/delete (which trim on the command side) resolve the same record.
        request.id = request.id.trim().to_owned();
        validate_conversation_id(&request.id)?;
        if request.messages.len() > MAX_MESSAGES_PER_CONVERSATION {
            return Err(AppError::new(
                crate::error::codes::REQUEST_TOO_LARGE,
                format!("Conversation exceeds maximum of {MAX_MESSAGES_PER_CONVERSATION} messages"),
            )
            .with_details(serde_json::json!({
                "kind": "conversation-messages",
                "actualCount": request.messages.len(),
                "limitCount": MAX_MESSAGES_PER_CONVERSATION,
            })));
        }
        request.messages.retain(|message| {
            !message.content.trim().is_empty()
                || message
                    .attachments
                    .as_ref()
                    .is_some_and(|items| !items.is_empty())
        });
        validate_messages_within_caps(&request.messages)?;
        // Hold the composite write lock across the record + summary + index update
        // so a concurrent delete cannot interleave and resurrect the record.
        let _gate = self.write_gate.lock();
        let now = unix_millis();
        let current = Arc::clone(&*self.summaries.read());
        let existing = current
            .iter()
            .find(|summary| summary.id == request.id)
            .cloned();
        if existing.is_none() && current.len() >= self.max_conversations {
            return Err(AppError::new(
                crate::error::codes::REQUEST_TOO_LARGE,
                format!(
                    "Conversation store has reached the maximum of {} conversations",
                    self.max_conversations
                ),
            )
            .with_details(serde_json::json!({
                "kind": "conversation-count",
                "actualCount": current.len(),
                "limitCount": self.max_conversations,
            })));
        }
        let title = request
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(truncate_title)
            .or_else(|| existing.as_ref().map(|summary| summary.title.clone()))
            .unwrap_or_else(|| derive_title(&request.messages));
        let summary = ConversationSummary {
            id: request.id,
            title,
            source: existing
                .as_ref()
                .map(|summary| summary.source)
                .unwrap_or(ConversationSource::Native),
            created_at: existing
                .as_ref()
                .map(|summary| summary.created_at)
                .unwrap_or(now),
            updated_at: now,
            message_count: request.messages.len(),
            imported_message_count: existing
                .as_ref()
                .map(|summary| summary.imported_message_count)
                .unwrap_or(0),
            source_thread_id: existing
                .as_ref()
                .and_then(|summary| summary.source_thread_id.clone()),
            project_path: existing
                .as_ref()
                .and_then(|summary| summary.project_path.clone()),
            original_provider: existing
                .as_ref()
                .and_then(|summary| summary.original_provider.clone()),
            original_model: existing
                .as_ref()
                .and_then(|summary| summary.original_model.clone()),
            archived: existing.as_ref().is_some_and(|summary| summary.archived),
            source_size: existing
                .as_ref()
                .map(|summary| summary.source_size)
                .unwrap_or(0),
            source_modified_at: existing
                .as_ref()
                .map(|summary| summary.source_modified_at)
                .unwrap_or(0),
        };
        let record = ConversationRecord {
            summary: summary.clone(),
            messages: request.messages,
        };
        self.write_record(&record)?;
        self.write_epoch.fetch_add(1, Ordering::AcqRel);
        // The primary `{id}.json` record is now committed on disk. Build the
        // next summary snapshot outside `summaries.write()` so concurrent
        // `list()` readers never block on I/O, publish it to memory
        // unconditionally, and best-effort persist the derived `index.json`.
        let mut candidate: Vec<Arc<ConversationSummary>> = current.iter().cloned().collect();
        upsert_summary_into(&mut candidate, Arc::new(summary));
        let next = Arc::new(candidate);
        let _old = std::mem::replace(&mut *self.summaries.write(), Arc::clone(&next));
        self.persist_index_best_effort(
            next.as_slice(),
            &format!("save conversation {}", record.summary.id),
        );
        Ok(record)
    }

    pub fn delete(&self, id: &str) -> AppResult<bool> {
        validate_conversation_id(id)?;
        // Serialize the record removal + summary removal + index rewrite against
        // concurrent saves so a deleted record cannot be revived by an in-flight
        // save reading a stale summary snapshot.
        let _gate = self.write_gate.lock();
        let current = Arc::clone(&*self.summaries.read());
        let present = current.iter().any(|summary| summary.id == id);

        // Always attempt to unlink `{id}.json` and `{id}.json.bak` even when
        // `id` is absent from `self.summaries` so orphaned or unindexed corrupt
        // files can be cleaned up through `delete`.
        let path = self.record_path(id);
        let backup = path.with_file_name(format!("{id}.json.bak"));
        let mut removed_any_file = false;
        for target in [&path, &backup] {
            match fs::remove_file(target) {
                Ok(()) => removed_any_file = true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    if removed_any_file {
                        self.write_epoch.fetch_add(1, Ordering::AcqRel);
                    }
                    return Err(error.into());
                }
            }
        }

        if !present {
            if !removed_any_file {
                return Ok(false);
            }
            self.write_epoch.fetch_add(1, Ordering::AcqRel);
            return Ok(true);
        }

        // The record files are already unlinked from disk (commit point);
        // update in-memory summaries and advance `write_epoch` unconditionally,
        // then best-effort persist the derived `index.json` without failing the
        // delete so callers always evict caches and clean up UI state.
        let next = Arc::new(
            current
                .iter()
                .filter(|summary| summary.id != id)
                .cloned()
                .collect::<Vec<_>>(),
        );
        let _old = std::mem::replace(&mut *self.summaries.write(), Arc::clone(&next));
        self.write_epoch.fetch_add(1, Ordering::AcqRel);
        self.persist_index_best_effort(next.as_slice(), &format!("delete conversation {id}"));
        Ok(true)
    }

    pub fn import_codex(&self) -> AppResult<CodexImportResult> {
        let _import_gate = self.import_gate.lock();
        let title_index = read_codex_title_index(&self.codex_home.join("session_index.jsonl"));
        let mut sources = Vec::new();
        collect_jsonl_files(&self.codex_home.join("sessions"), false, &mut sources)?;
        collect_jsonl_files(
            &self.codex_home.join("archived_sessions"),
            true,
            &mut sources,
        )?;
        sources.sort_by(|left, right| left.path.cmp(&right.path));

        let mut result = CodexImportResult {
            discovered: sources.len(),
            ..CodexImportResult::default()
        };
        let known = Arc::clone(&*self.summaries.read())
            .iter()
            .map(|summary| (summary.id.clone(), Arc::clone(summary)))
            .collect::<HashMap<_, _>>();
        let mut any_changed = false;

        for source in sources {
            let metadata = match fs::metadata(&source.path) {
                Ok(metadata) => metadata,
                Err(error) => {
                    record_import_failure(&mut result, &source.path, &error.to_string());
                    continue;
                }
            };
            let size = metadata.len();
            let modified_at = metadata
                .modified()
                .ok()
                .map(system_time_millis)
                .unwrap_or_default();
            let filename_id = codex_thread_id_from_path(&source.path);
            if let Some(existing) = filename_id.as_ref().and_then(|id| known.get(id)) {
                if existing.source == ConversationSource::Codex
                    && existing.source_size == size
                    && existing.source_modified_at == modified_at
                    && existing.archived == source.archived
                    && self.record_path(&existing.id).is_file()
                {
                    result.skipped += 1;
                    result.messages = result.messages.saturating_add(existing.message_count);
                    continue;
                }
            }

            match parse_codex_rollout(&source.path, source.archived, &title_index) {
                Ok(mut record) => {
                    record.summary.source_size = size;
                    record.summary.source_modified_at = modified_at;
                    record.summary.updated_at = modified_at.max(record.summary.created_at);
                    let was_known = known.contains_key(&record.summary.id);
                    let imported_message_count = record.messages.len();

                    // Acquire `write_gate` only for the per-record commit so
                    // concurrent `save()` calls are not blocked by directory
                    // crawls or JSONL rollout parsing.
                    let _gate = self.write_gate.lock();
                    let current_summaries = Arc::clone(&*self.summaries.read());
                    let existing_summary = current_summaries
                        .iter()
                        .find(|summary| summary.id == record.summary.id)
                        .cloned();
                    let existed = existing_summary.is_some();
                    if was_known && !existed {
                        result.skipped += 1;
                        continue;
                    }
                    if !existed && current_summaries.len() >= self.max_conversations {
                        record_import_failure(
                            &mut result,
                            &source.path,
                            &format!(
                                "Conversation store has reached the maximum of {} conversations",
                                self.max_conversations
                            ),
                        );
                        continue;
                    }
                    if existed {
                        if let Ok(existing_record) = self.get_with_limit_inner(
                            &record.summary.id,
                            MAX_CONVERSATION_RECORD_BYTES,
                            false,
                        ) {
                            let continuation = existing_record
                                .messages
                                .into_iter()
                                .skip(existing_record.summary.imported_message_count);
                            for message in continuation {
                                if record.messages.len() >= MAX_MESSAGES_PER_CONVERSATION {
                                    break;
                                }
                                if !record.messages.last().is_some_and(|last| {
                                    last.role == message.role && last.content == message.content
                                }) {
                                    record.messages.push(message);
                                }
                            }
                        }
                    }
                    record.summary.imported_message_count = imported_message_count;
                    record.summary.message_count = record.messages.len();
                    if let Some(existing) = existing_summary.as_ref() {
                        record.summary.updated_at =
                            record.summary.updated_at.max(existing.updated_at);
                    }
                    if let Err(error) = self.write_record(&record) {
                        record_import_failure(&mut result, &source.path, &error.to_string());
                        continue;
                    }
                    let latest_summaries = Arc::clone(&*self.summaries.read());
                    let mut candidate: Vec<Arc<ConversationSummary>> =
                        latest_summaries.iter().cloned().collect();
                    upsert_summary_into(&mut candidate, Arc::new(record.summary));
                    let _old = std::mem::replace(&mut *self.summaries.write(), Arc::new(candidate));
                    self.write_epoch.fetch_add(1, Ordering::AcqRel);
                    result.messages = result.messages.saturating_add(record.messages.len());
                    if existed {
                        result.updated += 1;
                    } else {
                        result.imported += 1;
                    }
                    any_changed = true;
                }
                Err(error) => {
                    record_import_failure(&mut result, &source.path, &error.to_string());
                }
            }
        }
        if any_changed {
            let _gate = self.write_gate.lock();
            let current = Arc::clone(&*self.summaries.read());
            self.persist_index_best_effort(
                current.as_slice(),
                &format!(
                    "import_codex (imported={}, updated={})",
                    result.imported, result.updated
                ),
            );
        }
        Ok(result)
    }

    fn persist_index_best_effort(&self, summaries: &[Arc<ConversationSummary>], context: &str) {
        if let Err(error) = atomic_write_json(
            &self.index_path,
            &ConversationIndexRef {
                version: DATA_SCHEMA_VERSION,
                conversations: summaries,
            },
        ) {
            log::warn!(
                "Conversation index write failed after {context} (path={}): {error}",
                self.index_path.display()
            );
        }
    }

    fn write_record(&self, record: &ConversationRecord) -> AppResult<()> {
        #[derive(Deserialize)]
        struct RecordVersionHeader {
            #[serde(default)]
            version: Option<u64>,
        }

        let mut data = serde_json::to_vec_pretty(&ConversationFileRef {
            version: DATA_SCHEMA_VERSION,
            conversation: record,
        })?;
        data.push(b'\n');
        if data.len() > MAX_CONVERSATION_RECORD_BYTES {
            return Err(AppError::new(
                crate::error::codes::REQUEST_TOO_LARGE,
                format!(
                    "Conversation record exceeds maximum size of {MAX_CONVERSATION_RECORD_BYTES} bytes"
                ),
            )
            .with_details(serde_json::json!({
                "kind": "conversation-record",
                "actualBytes": data.len(),
                "limitBytes": MAX_CONVERSATION_RECORD_BYTES,
            })));
        }

        let path = self.record_path(&record.summary.id);
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.file_type().is_symlink() && meta.file_type().is_file() {
                if let Ok(existing) = read_capped_file(&path, MAX_CONVERSATION_RECORD_BYTES) {
                    if existing == data {
                        return Ok(());
                    }
                    let is_current = serde_json::from_slice::<RecordVersionHeader>(&existing)
                        .ok()
                        .and_then(|header| header.version)
                        == Some(u64::from(DATA_SCHEMA_VERSION));
                    if is_current {
                        let backup = path.with_file_name(format!("{}.json.bak", record.summary.id));
                        crate::files::atomic::write_atomic(&backup, &existing)?;
                    }
                }
            }
        }
        crate::files::atomic::write_atomic(&path, &data)
    }

    fn record_path(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}.json"))
    }

    #[cfg(test)]
    fn upsert_summary(&self, summary: ConversationSummary) {
        let current = Arc::clone(&*self.summaries.read());
        let mut next: Vec<Arc<ConversationSummary>> = current.iter().cloned().collect();
        upsert_summary_into(&mut next, Arc::new(summary));
        let _old = std::mem::replace(&mut *self.summaries.write(), Arc::new(next));
    }
}

pub(super) enum CappedReadError {
    TooLarge { read_bytes: usize },
    Io(std::io::Error),
}

pub(super) fn read_capped_reader<R: Read>(
    mut reader: R,
    limit: usize,
) -> Result<Vec<u8>, CappedReadError> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    while buffer.len() < limit {
        let to_read = (limit - buffer.len()).min(chunk.len());
        match reader.read(&mut chunk[..to_read]) {
            Ok(0) => return Ok(buffer),
            Ok(n) => {
                if buffer.capacity() < buffer.len() + n {
                    let target = (buffer.capacity().saturating_mul(2))
                        .max(buffer.len() + n)
                        .min(limit);
                    buffer.reserve_exact(target - buffer.len());
                }
                buffer.extend_from_slice(&chunk[..n]);
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(CappedReadError::Io(error)),
        }
    }
    let mut probe = [0u8; 1];
    loop {
        match reader.read(&mut probe) {
            Ok(0) => return Ok(buffer),
            Ok(n) => {
                return Err(CappedReadError::TooLarge {
                    read_bytes: limit.saturating_add(n),
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(CappedReadError::Io(error)),
        }
    }
}

pub(super) fn read_capped_file(path: &Path, limit: usize) -> Result<Vec<u8>, CappedReadError> {
    let file = File::open(path).map_err(CappedReadError::Io)?;
    read_capped_reader(file, limit)
}

fn validate_messages_within_caps(messages: &[ConversationMessage]) -> AppResult<()> {
    if messages.len() > MAX_MESSAGES_PER_CONVERSATION {
        return Err(AppError::new(
            crate::error::codes::REQUEST_TOO_LARGE,
            format!("Conversation exceeds maximum of {MAX_MESSAGES_PER_CONVERSATION} messages"),
        )
        .with_details(serde_json::json!({
            "kind": "conversation-messages",
            "actualCount": messages.len(),
            "limitCount": MAX_MESSAGES_PER_CONVERSATION,
        })));
    }
    for (index, message) in messages.iter().enumerate() {
        if message.content.len() > MAX_MESSAGE_CONTENT_BYTES {
            return Err(AppError::new(
                crate::error::codes::REQUEST_TOO_LARGE,
                format!(
                    "Message content exceeds maximum size of {MAX_MESSAGE_CONTENT_BYTES} bytes"
                ),
            )
            .with_details(serde_json::json!({
                "kind": "message-content",
                "messageIndex": index,
                "actualBytes": message.content.len(),
                "limitBytes": MAX_MESSAGE_CONTENT_BYTES,
            })));
        }
        if let Some(attachments) = &message.attachments {
            if attachments.len() > MAX_ATTACHMENTS_PER_MESSAGE {
                return Err(AppError::new(
                    crate::error::codes::TOO_MANY_ATTACHMENTS,
                    format!("Message exceeds maximum of {MAX_ATTACHMENTS_PER_MESSAGE} attachments"),
                )
                .with_details(serde_json::json!({
                    "messageIndex": index,
                    "actualCount": attachments.len(),
                    "limitCount": MAX_ATTACHMENTS_PER_MESSAGE,
                })));
            }
        }
        if let Some(tool_calls) = &message.tool_calls {
            if tool_calls.len() > MAX_TOOL_CALLS_PER_MESSAGE {
                return Err(AppError::new(
                    crate::error::codes::REQUEST_TOO_LARGE,
                    format!("Message exceeds maximum of {MAX_TOOL_CALLS_PER_MESSAGE} tool calls"),
                )
                .with_details(serde_json::json!({
                    "kind": "message-tool-calls",
                    "messageIndex": index,
                    "actualCount": tool_calls.len(),
                    "limitCount": MAX_TOOL_CALLS_PER_MESSAGE,
                })));
            }
            for (tool_index, call) in tool_calls.iter().enumerate() {
                if call.tool.len() > MAX_TOOL_NAME_BYTES {
                    return Err(AppError::new(
                        crate::error::codes::REQUEST_TOO_LARGE,
                        format!(
                            "Tool call name exceeds maximum size of {MAX_TOOL_NAME_BYTES} bytes"
                        ),
                    )
                    .with_details(serde_json::json!({
                        "kind": "message-tool-name",
                        "messageIndex": index,
                        "toolIndex": tool_index,
                        "actualBytes": call.tool.len(),
                        "limitBytes": MAX_TOOL_NAME_BYTES,
                    })));
                }
                if let Some(action) = &call.action {
                    if action.len() > MAX_TOOL_NAME_BYTES {
                        return Err(AppError::new(
                            crate::error::codes::REQUEST_TOO_LARGE,
                            format!(
                                "Tool call action exceeds maximum size of {MAX_TOOL_NAME_BYTES} bytes"
                            ),
                        )
                        .with_details(serde_json::json!({
                            "kind": "message-tool-action",
                            "messageIndex": index,
                            "toolIndex": tool_index,
                            "actualBytes": action.len(),
                            "limitBytes": MAX_TOOL_NAME_BYTES,
                        })));
                    }
                }
            }
        }
    }
    Ok(())
}

#[derive(Debug)]
struct CodexSource {
    path: PathBuf,
    archived: bool,
}

#[derive(Debug)]
struct MessageCandidate {
    ordinal: usize,
    priority: u8,
    message: ConversationMessage,
}

fn derive_title(messages: &[ConversationMessage]) -> String {
    messages
        .iter()
        .find(|message| message.role == ChatRole::User && !message.content.trim().is_empty())
        .map(|message| truncate_title(&message.content))
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| "Untitled conversation".to_owned())
}

fn truncate_title(value: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() <= MAX_TITLE_CHARS {
        compact
    } else {
        format!(
            "{}…",
            compact.chars().take(MAX_TITLE_CHARS).collect::<String>()
        )
    }
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Single source of truth for conversation id validity: 1-128 bytes and only
/// ASCII letters, digits, `-` and `_`. Run ids (which legitimately contain
/// `:` and `.`) use the separate `normalized_id` rule in the runtime events
/// module.
pub(crate) fn validate_conversation_id(id: &str) -> AppResult<()> {
    let id = id.trim();
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err(AppError::invalid("Invalid conversation id"));
    }
    Ok(())
}

fn record_import_failure(result: &mut CodexImportResult, path: &Path, error: &str) {
    result.failed += 1;
    if result.failures.len() < MAX_IMPORT_FAILURES {
        result.failures.push(CodexImportFailure {
            file: path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| "unknown.jsonl".to_owned()),
            error: error.to_owned(),
        });
    }
}

fn compare_summaries(
    left: &ConversationSummary,
    right: &ConversationSummary,
) -> std::cmp::Ordering {
    right
        .updated_at
        .cmp(&left.updated_at)
        .then_with(|| left.title.cmp(&right.title))
}

fn upsert_summary_into(
    summaries: &mut Vec<Arc<ConversationSummary>>,
    summary: Arc<ConversationSummary>,
) {
    if let Some(existing_index) = summaries.iter().position(|item| item.id == summary.id) {
        summaries.remove(existing_index);
    }
    let insert_index = summaries.partition_point(|item| compare_summaries(item, &summary).is_le());
    summaries.insert(insert_index, summary);
}

fn sort_summaries(summaries: &mut [Arc<ConversationSummary>]) {
    summaries.sort_by(|left, right| compare_summaries(left, right));
}

fn unix_millis() -> u64 {
    system_time_millis(SystemTime::now())
}

fn system_time_millis(value: SystemTime) -> u64 {
    value
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod concurrency_tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn write_rollout_file(dir: &Path, id: &str, message_pairs: usize) -> PathBuf {
        let path = dir.join(format!("rollout-2026-08-30T01-00-00-{id}.jsonl"));
        let mut body = format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\",\"cwd\":\"/work\",\"model_provider\":\"openai\"}}}}\n"
        );
        for index in 0..message_pairs {
            body.push_str(&format!(
                "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Question {id}-{index}\"}}}}\n"
            ));
            body.push_str(&format!(
                "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"agent_message\",\"message\":\"Answer {id}-{index}\"}}}}\n"
            ));
        }
        fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn list_observes_consistent_snapshots_during_delete() {
        let temp = tempfile::tempdir().unwrap();
        let store = ConversationStore::new(temp.path().join("data"), temp.path()).unwrap();
        for index in 0..60 {
            store
                .save(ConversationSaveRequest {
                    id: format!("conv-{index:04}"),
                    title: Some(format!("Conversation {index}")),
                    messages: vec![ConversationMessage {
                        role: ChatRole::User,
                        content: format!("hello {index}"),
                        attachments: None,
                        tool_calls: None,
                        timestamp: Some(1_700_000_000_000 + index as u64),
                        cache_usage: None,
                        provider_id: None,
                        model: None,
                    }],
                })
                .unwrap();
        }

        let done = Arc::new(AtomicBool::new(false));
        let reader_store = store.clone();
        let reader_done = done.clone();
        let reader = std::thread::spawn(move || {
            let mut reads = 0usize;
            while !reader_done.load(Ordering::Relaxed) {
                let len = reader_store.list().len();
                assert!((50..=60).contains(&len));
                reads += 1;
                std::thread::yield_now();
            }
            reads
        });

        for index in 0..10 {
            assert!(store.delete(&format!("conv-{index:04}")).unwrap());
        }
        done.store(true, Ordering::Relaxed);

        let reads = reader.join().unwrap();
        assert!(reads > 0);
        assert_eq!(store.list().len(), 50);
    }

    #[test]
    fn save_and_import_codex_run_concurrently_without_data_loss() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();
        for index in 0..20 {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 20);
        }

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        let import_store = store.clone();
        let import_handle = std::thread::spawn(move || import_store.import_codex().unwrap());

        let saved = store
            .save(ConversationSaveRequest {
                id: "concurrent-save".into(),
                title: Some("Saved during import".into()),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: "interleaved save".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();

        let import_result = import_handle.join().unwrap();
        assert_eq!(import_result.imported, 20);
        assert_eq!(saved.summary.id, "concurrent-save");
        assert_eq!(store.list().len(), 21);
        assert_eq!(
            store.get("concurrent-save").unwrap().messages[0].content,
            "interleaved save"
        );
    }

    #[test]
    fn import_codex_preserves_continuation_messages_under_interleaved_save() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        let target_id = "01a0508c-c581-73f1-80e2-000000000099";
        let target_path = write_rollout_file(&sessions, target_id, 1);

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        let initial = store.import_codex().unwrap();
        assert_eq!(initial.imported, 1);

        for index in 0..20 {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 40);
        }

        let mut updated_rollout = fs::read_to_string(&target_path).unwrap();
        updated_rollout.push_str(
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"New upstream turn\"}}\n",
        );
        fs::write(&target_path, updated_rollout).unwrap();

        let mut local_messages = store.get(target_id).unwrap().messages;
        local_messages.push(ConversationMessage {
            role: ChatRole::User,
            content: "Local continuation message".into(),
            attachments: None,
            tool_calls: None,
            timestamp: Some(1_700_000_000_999),
            cache_usage: None,
            provider_id: None,
            model: None,
        });

        let import_store = store.clone();
        let import_handle = std::thread::spawn(move || import_store.import_codex().unwrap());

        store
            .save(ConversationSaveRequest {
                id: target_id.into(),
                title: None,
                messages: local_messages,
            })
            .unwrap();

        let second = import_handle.join().unwrap();
        assert_eq!(second.imported, 20);
        assert_eq!(second.updated, 1);

        let merged = store.get(target_id).unwrap();
        assert_eq!(merged.summary.imported_message_count, 3);
        assert_eq!(merged.summary.message_count, 4);
        assert_eq!(merged.messages.len(), 4);
        assert_eq!(merged.messages[2].content, "New upstream turn");
        assert_eq!(merged.messages[3].content, "Local continuation message");
    }

    #[test]
    fn write_record_and_index_ref_match_owned_json_exactly() {
        let temp = tempfile::tempdir().unwrap();
        let store = ConversationStore::new(temp.path().join("data"), temp.path()).unwrap();

        let summary = ConversationSummary {
            id: "parity-check-1".into(),
            title: "Parity Title".into(),
            source: ConversationSource::Codex,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_001_000,
            message_count: 2,
            imported_message_count: 1,
            source_thread_id: Some("thread-1".into()),
            project_path: Some("/workspace".into()),
            original_provider: Some("openai".into()),
            original_model: Some("gpt-5".into()),
            archived: true,
            source_size: 4096,
            source_modified_at: 1_700_000_000_500,
        };
        let record = ConversationRecord {
            summary: summary.clone(),
            messages: vec![
                ConversationMessage {
                    role: ChatRole::User,
                    content: "Hello".into(),
                    attachments: Some(vec![ConversationAttachment {
                        name: "doc.docx".into(),
                        path: "doc.docx".into(),
                    }]),
                    tool_calls: None,
                    timestamp: Some(1_700_000_000_100),
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "World".into(),
                    attachments: None,
                    tool_calls: Some(vec![ConversationToolCall {
                        tool: "read_document".into(),
                        action: None,
                    }]),
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
            ],
        };

        let owned_file_json = serde_json::to_vec_pretty(&ConversationFile {
            version: DATA_SCHEMA_VERSION,
            conversation: record.clone(),
        })
        .unwrap();
        let ref_file_json = serde_json::to_vec_pretty(&ConversationFileRef {
            version: DATA_SCHEMA_VERSION,
            conversation: &record,
        })
        .unwrap();
        assert_eq!(owned_file_json, ref_file_json);

        let summaries = vec![summary];
        let owned_index_json = serde_json::to_vec_pretty(&ConversationIndex {
            version: DATA_SCHEMA_VERSION,
            conversations: summaries.clone(),
        })
        .unwrap();
        let ref_index_json = serde_json::to_vec_pretty(&ConversationIndexRef {
            version: DATA_SCHEMA_VERSION,
            conversations: &summaries,
        })
        .unwrap();
        assert_eq!(owned_index_json, ref_index_json);

        store.write_record(&record).unwrap();
        let on_disk = fs::read(store.record_path(&record.summary.id)).unwrap();
        let mut expected_on_disk = owned_file_json;
        expected_on_disk.push(b'\n');
        assert_eq!(on_disk, expected_on_disk);

        let loaded = store.get(&record.summary.id).unwrap();
        assert_eq!(loaded.summary.id, record.summary.id);
        assert_eq!(loaded.messages.len(), 2);
        assert_eq!(loaded.messages[0].content, "Hello");
    }

    fn test_summary(id: &str, title: &str, updated_at: u64) -> Arc<ConversationSummary> {
        Arc::new(ConversationSummary {
            id: id.into(),
            title: title.into(),
            source: ConversationSource::Codex,
            created_at: updated_at,
            updated_at,
            message_count: 1,
            imported_message_count: 1,
            source_thread_id: Some(id.into()),
            project_path: None,
            original_provider: Some("openai".into()),
            original_model: None,
            archived: false,
            source_size: 128,
            source_modified_at: updated_at,
        })
    }

    #[test]
    fn import_codex_flushes_index_when_later_record_write_fails() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        let id_1 = "01a0508c-c581-73f1-80e2-000000000001";
        let id_2 = "01a0508c-c581-73f1-80e2-000000000002";
        let id_3 = "01a0508c-c581-73f1-80e2-000000000003";
        write_rollout_file(&sessions, id_1, 1);
        write_rollout_file(&sessions, id_2, 1);
        write_rollout_file(&sessions, id_3, 1);

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        // Pre-occupy the 3rd record target path with a non-empty directory so
        // `write_record` deterministically fails on the 3rd conversation.
        let blocker_dir = store.record_path(id_3);
        fs::create_dir_all(&blocker_dir).unwrap();
        fs::write(blocker_dir.join("blocker.txt"), b"prevent rename").unwrap();

        let result = store.import_codex().unwrap();
        assert_eq!(result.imported, 2);
        assert_eq!(result.failed, 1);
        assert_eq!(result.failures.len(), 1);
        assert!(
            !result.failures[0].error.is_empty(),
            "expected error message from failed write_record"
        );

        // Disk records, in-memory `list()`, and re-parsed `index.json` must all
        // consistently contain exactly the first 2 committed conversations.
        assert!(store.record_path(id_1).is_file());
        assert!(store.record_path(id_2).is_file());
        assert!(store.record_path(id_3).is_dir());

        let listed_ids: Vec<String> = store.list().iter().map(|item| item.id.clone()).collect();
        assert_eq!(listed_ids.len(), 2);
        assert!(listed_ids.contains(&id_1.to_owned()));
        assert!(listed_ids.contains(&id_2.to_owned()));

        let index_bytes = fs::read(&*store.index_path).unwrap();
        let parsed_index: ConversationIndex =
            decode_versioned_json(&index_bytes, "conversation index").unwrap();
        let indexed_ids: Vec<String> = parsed_index
            .conversations
            .iter()
            .map(|item| item.id.clone())
            .collect();
        assert_eq!(indexed_ids, listed_ids);
    }

    #[test]
    fn import_codex_does_not_write_index_when_first_record_fails() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        let id_1 = "01a0508c-c581-73f1-80e2-000000000011";
        write_rollout_file(&sessions, id_1, 1);

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();
        assert!(!store.index_path.exists());

        let blocker_dir = store.record_path(id_1);
        fs::create_dir_all(&blocker_dir).unwrap();
        fs::write(blocker_dir.join("blocker.txt"), b"prevent rename").unwrap();

        let result = store.import_codex().unwrap();
        assert_eq!(result.imported, 0);
        assert_eq!(result.failed, 1);
        assert_eq!(result.failures.len(), 1);
        assert!(store.list().is_empty());
        assert!(!store.index_path.exists());
    }

    #[test]
    fn upsert_summary_into_matches_sort_summaries_with_equal_timestamps() {
        let inputs = vec![
            test_summary("id-1", "Charlie", 1_000),
            test_summary("id-2", "Alpha", 1_000),
            test_summary("id-3", "Beta", 2_000),
            test_summary("id-4", "Alpha", 1_000),
            test_summary("id-5", "Delta", 500),
            test_summary("id-6", "Bravo", 1_000),
            // Update an existing id to a new timestamp and title.
            test_summary("id-1", "Aardvark", 2_000),
            // Update an existing id to tie on both updated_at and title.
            test_summary("id-5", "Alpha", 1_000),
        ];

        let mut ordered = Vec::new();
        let mut sorted = Vec::new();
        for item in inputs {
            upsert_summary_into(&mut ordered, Arc::clone(&item));

            if let Some(existing) = sorted
                .iter_mut()
                .find(|entry: &&mut Arc<ConversationSummary>| entry.id == item.id)
            {
                *existing = item;
            } else {
                sorted.push(item);
            }
            sort_summaries(&mut sorted);

            let ordered_keys: Vec<(&str, u64, &str)> = ordered
                .iter()
                .map(|entry| (entry.id.as_str(), entry.updated_at, entry.title.as_str()))
                .collect();
            let sorted_keys: Vec<(&str, u64, &str)> = sorted
                .iter()
                .map(|entry| (entry.id.as_str(), entry.updated_at, entry.title.as_str()))
                .collect();
            assert_eq!(ordered_keys, sorted_keys);
        }
    }

    #[test]
    fn bulk_import_codex_keeps_concurrent_list_responsive_and_ordered() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        const TOTAL: usize = 1_000;
        for index in 0..TOTAL {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 1);
        }

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        let done = Arc::new(AtomicBool::new(false));
        let reader_store = store.clone();
        let reader_done = done.clone();
        let reader = std::thread::spawn(move || {
            let mut latencies_ns = Vec::new();
            let mut last_len = 0usize;
            while !reader_done.load(Ordering::Relaxed) {
                let start = std::time::Instant::now();
                let snapshot = reader_store.list();
                let elapsed_ns = start.elapsed().as_nanos() as u64;
                assert!(snapshot.len() >= last_len);
                assert!(snapshot.len() <= TOTAL);
                last_len = snapshot.len();
                latencies_ns.push(elapsed_ns);
                std::thread::yield_now();
            }
            latencies_ns
        });

        let import_result = store.import_codex().unwrap();
        done.store(true, Ordering::Relaxed);

        let mut latencies_ns = reader.join().unwrap();
        assert_eq!(import_result.imported, TOTAL);
        assert!(!latencies_ns.is_empty());

        latencies_ns.sort_unstable();
        let p99_ns = latencies_ns[(latencies_ns.len() * 99) / 100];
        assert!(
            p99_ns < 50_000_000,
            "expected concurrent list() p99 latency under 50ms, got {}ns",
            p99_ns
        );

        let final_list = store.list();
        assert_eq!(final_list.len(), TOTAL);
        let mut expected_sorted: Vec<Arc<ConversationSummary>> =
            final_list.iter().cloned().collect();
        sort_summaries(&mut expected_sorted);
        let final_ids: Vec<&str> = final_list.iter().map(|item| item.id.as_str()).collect();
        let expected_ids: Vec<&str> = expected_sorted
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(final_ids, expected_ids);
    }

    #[test]
    fn import_codex_interleaved_save_and_delete_preserve_metadata_and_consistency() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        let save_target_id = "01a0508c-c581-73f1-80e2-000000000000";
        let delete_target_id = "01a0508c-c581-73f1-80e2-000000000001";
        for index in 0..40 {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 25);
        }

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        let import_store = store.clone();
        let import_handle = std::thread::spawn(move || import_store.import_codex().unwrap());

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !store
            .list()
            .iter()
            .any(|summary| summary.id == save_target_id)
        {
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for first imported summary to become visible"
            );
            std::thread::yield_now();
        }

        let mut updated_messages = store.get(save_target_id).unwrap().messages;
        let expected_imported_count = updated_messages.len();
        updated_messages.push(ConversationMessage {
            role: ChatRole::User,
            content: "Local message saved during import".into(),
            attachments: None,
            tool_calls: None,
            timestamp: Some(1_700_000_009_999),
            cache_usage: None,
            provider_id: None,
            model: None,
        });
        let saved = store
            .save(ConversationSaveRequest {
                id: save_target_id.into(),
                title: Some("Updated during import".into()),
                messages: updated_messages,
            })
            .unwrap();
        assert_eq!(saved.summary.source, ConversationSource::Codex);
        assert_eq!(
            saved.summary.source_thread_id.as_deref(),
            Some(save_target_id)
        );
        assert_eq!(
            saved.summary.imported_message_count,
            expected_imported_count
        );

        while !store
            .list()
            .iter()
            .any(|summary| summary.id == delete_target_id)
        {
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for second imported summary to become visible"
            );
            std::thread::yield_now();
        }
        assert!(store.delete(delete_target_id).unwrap());

        let import_result = import_handle.join().unwrap();
        assert_eq!(import_result.imported, 40);
        assert_eq!(import_result.failed, 0);

        let list_snapshot = store.list();
        assert_eq!(list_snapshot.len(), 39);
        assert!(
            !list_snapshot
                .iter()
                .any(|summary| summary.id == delete_target_id),
            "deleted conversation must not be resurrected as a zombie summary"
        );
        assert!(!store.record_path(delete_target_id).exists());

        let saved_summary = list_snapshot
            .iter()
            .find(|summary| summary.id == save_target_id)
            .expect("saved conversation must remain indexed");
        assert_eq!(saved_summary.source, ConversationSource::Codex);
        assert_eq!(
            saved_summary.source_thread_id.as_deref(),
            Some(save_target_id)
        );
        assert_eq!(saved_summary.title, "Updated during import");
        assert_eq!(saved_summary.message_count, expected_imported_count + 1);
        assert_eq!(
            saved_summary.imported_message_count,
            expected_imported_count
        );

        let saved_record = store.get(save_target_id).unwrap();
        assert_eq!(saved_record.summary.source, ConversationSource::Codex);
        assert_eq!(saved_record.messages.len(), expected_imported_count + 1);
        assert_eq!(
            saved_record.messages.last().unwrap().content,
            "Local message saved during import"
        );

        let index_bytes = fs::read(&*store.index_path).unwrap();
        let parsed_index: ConversationIndex =
            decode_versioned_json(&index_bytes, "conversation index").unwrap();
        let indexed_ids: Vec<&str> = parsed_index
            .conversations
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        let listed_ids: Vec<&str> = list_snapshot.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(indexed_ids, listed_ids);
        for id in listed_ids {
            assert!(store.record_path(id).is_file());
        }
    }

    #[test]
    fn import_codex_and_concurrent_save_strictly_respect_max_conversations() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        for index in 0..15 {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 10);
        }

        const MAX_CONVS: usize = 10;
        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap()
        .with_max_conversations(MAX_CONVS);

        let import_store = store.clone();
        let import_handle = std::thread::spawn(move || import_store.import_codex().unwrap());

        for index in 0..10 {
            let _ = store.save(ConversationSaveRequest {
                id: format!("native-{index:02}"),
                title: Some(format!("Native {index}")),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: format!("hello {index}"),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            });
            std::thread::yield_now();
        }

        let _import_result = import_handle.join().unwrap();

        let listed = store.list();
        assert_eq!(listed.len(), MAX_CONVS);
        assert!(listed.len() <= MAX_CONVS);

        let index_bytes = fs::read(&*store.index_path).unwrap();
        let parsed_index: ConversationIndex =
            decode_versioned_json(&index_bytes, "conversation index").unwrap();
        assert_eq!(parsed_index.conversations.len(), MAX_CONVS);

        let disk_record_count = fs::read_dir(&*store.root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.ends_with(".json") && name != "index.json"
            })
            .count();
        assert_eq!(disk_record_count, MAX_CONVS);
    }

    #[test]
    fn save_and_import_codex_reject_records_over_32_mib_without_corrupting_existing() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        // Part 1: save() with 34 x 1 MB valid messages must fail with REQUEST_TOO_LARGE
        // without touching the existing <32 MiB record or its .bak file.
        let save_id = "oversized-save-target";
        store
            .save(ConversationSaveRequest {
                id: save_id.into(),
                title: Some("Original v1".into()),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: "original v1 content".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();
        store
            .save(ConversationSaveRequest {
                id: save_id.into(),
                title: Some("Original v2".into()),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: "original v2 content".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();

        let primary_path = store.record_path(save_id);
        let backup_path = primary_path.with_file_name(format!("{save_id}.json.bak"));
        let original_primary_bytes = fs::read(&primary_path).unwrap();
        let original_backup_bytes = fs::read(&backup_path).unwrap();

        let one_mb = "x".repeat(1_000_000);
        let oversized_messages: Vec<ConversationMessage> = (0..34)
            .map(|_| ConversationMessage {
                role: ChatRole::User,
                content: one_mb.clone(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            })
            .collect();

        let save_err = store
            .save(ConversationSaveRequest {
                id: save_id.into(),
                title: Some("Too Large".into()),
                messages: oversized_messages,
            })
            .unwrap_err();
        assert_eq!(save_err.code, crate::error::codes::REQUEST_TOO_LARGE);
        let details = save_err
            .details
            .as_ref()
            .expect("REQUEST_TOO_LARGE must include details");
        assert!(details["actualBytes"].as_u64().unwrap() > MAX_CONVERSATION_RECORD_BYTES as u64);
        assert_eq!(
            details["limitBytes"].as_u64(),
            Some(MAX_CONVERSATION_RECORD_BYTES as u64)
        );
        assert_eq!(fs::read(&primary_path).unwrap(), original_primary_bytes);
        assert_eq!(fs::read(&backup_path).unwrap(), original_backup_bytes);
        let still_readable = store.get(save_id).unwrap();
        assert_eq!(still_readable.summary.title, "Original v2");
        assert_eq!(still_readable.messages[0].content, "original v2 content");

        // Part 2: import_codex() with 34 x 1 MB valid messages must record failure,
        // leave the existing <32 MiB record intact, and continue importing valid files.
        let oversized_codex_id = "01a0508c-c581-73f1-80e2-000000000101";
        let oversized_rollout = write_rollout_file(&sessions, oversized_codex_id, 1);
        let first_import = store.import_codex().unwrap();
        assert_eq!(first_import.imported, 1);

        let codex_record_path = store.record_path(oversized_codex_id);
        let original_codex_bytes = fs::read(&codex_record_path).unwrap();

        let mut huge_rollout = format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{oversized_codex_id}\",\"cwd\":\"/work\",\"model_provider\":\"openai\"}}}}\n"
        );
        for index in 0..34 {
            huge_rollout.push_str(&format!(
                "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"msg-{index:02}-{one_mb}\"}}}}\n"
            ));
        }
        fs::write(&oversized_rollout, huge_rollout).unwrap();

        let valid_codex_id = "01a0508c-c581-73f1-80e2-000000000102";
        write_rollout_file(&sessions, valid_codex_id, 1);

        let second_import = store.import_codex().unwrap();
        assert_eq!(second_import.failed, 1);
        assert_eq!(second_import.imported, 1);
        assert_eq!(second_import.failures.len(), 1);
        assert_eq!(fs::read(&codex_record_path).unwrap(), original_codex_bytes);
        let existing_codex = store.get(oversized_codex_id).unwrap();
        assert_eq!(existing_codex.messages.len(), 2);
        let imported_valid = store.get(valid_codex_id).unwrap();
        assert_eq!(imported_valid.messages.len(), 2);
    }
}
