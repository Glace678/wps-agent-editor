mod portable_history;
use portable_history::*;
mod index_scan;
use index_scan::*;

use crate::{
    agents::models::ChatRole,
    error::{AppError, AppResult},
    state::{
        atomic_write_json, decode_versioned_json, new_recovery_notices, push_recovery_notice,
        read_versioned_json, RecoveryNotices, DATA_SCHEMA_VERSION,
    },
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader},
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
    #[cfg_attr(test, ts(optional, type = "number"))]
    pub timestamp: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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
struct ConversationIndexRef<'a> {
    version: u32,
    conversations: &'a [ConversationSummary],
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

#[derive(Clone)]
pub struct ConversationStore {
    root: Arc<PathBuf>,
    index_path: Arc<PathBuf>,
    codex_home: Arc<PathBuf>,
    summaries: Arc<RwLock<Vec<ConversationSummary>>>,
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

        // Startup fast-path: when `index.json` is valid and the set of record
        // filenames on disk matches its entries, avoid synchronously reading
        // and parsing every conversation JSON file during app boot. Verify and
        // reconcile record contents on a background thread instead.
        let can_fast_path = index_existed
            && !index_was_quarantined
            && directory_ids_match_index(&root, &index.conversations)?;

        let summaries = if can_fast_path {
            index.conversations
        } else {
            let scanned = scan_conversation_records(&root, &notices)?;
            let index_matches_records = summaries_match(&index.conversations, &scanned);
            let resolved = if index_matches_records {
                index.conversations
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

        let store = Self {
            root: Arc::new(root),
            index_path: Arc::new(index_path),
            codex_home: Arc::new(codex_home),
            summaries: Arc::new(RwLock::new(summaries)),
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
                    let Ok(scanned) = scan_conversation_records(&store.root, &store.notices) else {
                        return;
                    };
                    if summaries_match(&store.summaries.read(), &scanned) {
                        return;
                    }
                    let _gate = store.write_gate.lock();
                    if store.write_epoch.load(Ordering::Acquire) != epoch_before {
                        continue;
                    }
                    if summaries_match(&store.summaries.read(), &scanned) {
                        return;
                    }
                    if atomic_write_json(
                        &store.index_path,
                        &ConversationIndexRef {
                            version: DATA_SCHEMA_VERSION,
                            conversations: &scanned,
                        },
                    )
                    .is_ok()
                    {
                        let _old = std::mem::replace(&mut *store.summaries.write(), scanned);
                    }
                    return;
                }
            });
    }

    pub fn list(&self) -> Vec<ConversationSummary> {
        let mut summaries = self.summaries.read().clone();
        sort_summaries(&mut summaries);
        summaries
    }

    pub fn get(&self, id: &str) -> AppResult<ConversationRecord> {
        validate_conversation_id(id)?;
        let path = self.record_path(id);
        let data = fs::read(&path)?;
        match decode_versioned_json::<ConversationFile>(&data, "conversation") {
            Ok(file) => Ok(file.conversation),
            Err(error) if error.code == "unsupported-data-version" => Err(error),
            Err(error) => {
                push_recovery_notice(
                    &self.notices,
                    "conversation record",
                    "record-corrupt",
                    &path,
                    format!("Could not read conversation {id}: {error}"),
                );
                Err(AppError::new(
                    crate::error::codes::CONVERSATION_CORRUPT,
                    "The conversation record is damaged and was left unchanged",
                )
                .with_details(serde_json::json!({
                    "id": id,
                    "path": path.to_string_lossy(),
                    "cause": error.code,
                })))
            }
        }
    }

    pub fn save(&self, mut request: ConversationSaveRequest) -> AppResult<ConversationRecord> {
        // Normalize once at the storage entry: the trimmed id is then used for
        // validation, the summary, the record file name and the index, so that
        // get/delete (which trim on the command side) resolve the same record.
        request.id = request.id.trim().to_owned();
        validate_conversation_id(&request.id)?;
        // Hold the composite write lock across the record + summary + index update
        // so a concurrent delete cannot interleave and resurrect the record.
        let _gate = self.write_gate.lock();
        request.messages.retain(|message| {
            !message.content.trim().is_empty()
                || message
                    .attachments
                    .as_ref()
                    .is_some_and(|items| !items.is_empty())
        });
        let now = unix_millis();
        let existing = self
            .summaries
            .read()
            .iter()
            .find(|summary| summary.id == request.id)
            .cloned();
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
        self.upsert_summary(summary);
        self.write_epoch.fetch_add(1, Ordering::AcqRel);
        self.write_index()?;
        Ok(record)
    }

    pub fn delete(&self, id: &str) -> AppResult<bool> {
        validate_conversation_id(id)?;
        // Serialize the record removal + summary removal + index rewrite against
        // concurrent saves so a deleted record cannot be revived by an in-flight
        // save reading a stale summary snapshot.
        let _gate = self.write_gate.lock();
        let present = self.summaries.read().iter().any(|summary| summary.id == id);
        if !present {
            return Ok(false);
        }
        // Unlink the conversation file and its `.bak` backup before mutating
        // in-memory summaries so a filesystem error leaves memory and disk
        // consistent and deleted history is not retained on disk.
        let path = self.record_path(id);
        let backup = path.with_file_name(format!("{id}.json.bak"));
        for target in [&path, &backup] {
            match fs::remove_file(target) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        let mut candidate = self.summaries.read().clone();
        candidate.retain(|summary| summary.id != id);
        atomic_write_json(
            &self.index_path,
            &ConversationIndexRef {
                version: DATA_SCHEMA_VERSION,
                conversations: &candidate,
            },
        )?;
        let _old = std::mem::replace(&mut *self.summaries.write(), candidate);
        self.write_epoch.fetch_add(1, Ordering::AcqRel);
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
        let known = self
            .summaries
            .read()
            .iter()
            .map(|summary| (summary.id.clone(), summary.clone()))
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
                    let existing_summary = self
                        .summaries
                        .read()
                        .iter()
                        .find(|summary| summary.id == record.summary.id)
                        .cloned();
                    let existed = existing_summary.is_some();
                    if was_known && !existed {
                        result.skipped += 1;
                        continue;
                    }
                    if existed {
                        if let Ok(existing_record) = self.get(&record.summary.id) {
                            let continuation = existing_record
                                .messages
                                .into_iter()
                                .skip(existing_record.summary.imported_message_count);
                            for message in continuation {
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
                    self.write_record(&record)?;
                    result.messages = result.messages.saturating_add(record.messages.len());
                    if existed {
                        result.updated += 1;
                    } else {
                        result.imported += 1;
                    }
                    self.upsert_summary(record.summary);
                    self.write_epoch.fetch_add(1, Ordering::AcqRel);
                    any_changed = true;
                }
                Err(error) => {
                    record_import_failure(&mut result, &source.path, &error.to_string());
                }
            }
        }
        if any_changed {
            let _gate = self.write_gate.lock();
            self.write_index()?;
        }
        Ok(result)
    }

    fn write_record(&self, record: &ConversationRecord) -> AppResult<()> {
        atomic_write_json(
            &self.record_path(&record.summary.id),
            &ConversationFileRef {
                version: DATA_SCHEMA_VERSION,
                conversation: record,
            },
        )
    }

    fn record_path(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}.json"))
    }

    fn upsert_summary(&self, summary: ConversationSummary) {
        let mut summaries = self.summaries.write();
        if let Some(existing) = summaries.iter_mut().find(|item| item.id == summary.id) {
            *existing = summary;
        } else {
            summaries.push(summary);
        }
        sort_summaries(&mut summaries);
    }

    fn write_index(&self) -> AppResult<()> {
        let snapshot = self.summaries.read().clone();
        atomic_write_json(
            &self.index_path,
            &ConversationIndexRef {
                version: DATA_SCHEMA_VERSION,
                conversations: &snapshot,
            },
        )
    }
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

fn sort_summaries(summaries: &mut [ConversationSummary]) {
    summaries.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| left.title.cmp(&right.title))
    });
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
    use std::time::{Duration, Instant};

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
    fn list_remains_unblocked_during_delete() {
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
                        timestamp: Some(1_700_000_000_000 + index as u64),
                    }],
                })
                .unwrap();
        }

        let done = Arc::new(AtomicBool::new(false));
        let reader_store = store.clone();
        let reader_done = done.clone();
        let reader = std::thread::spawn(move || {
            let mut latencies_ms = Vec::new();
            while !reader_done.load(Ordering::Relaxed) {
                let start = Instant::now();
                let _ = reader_store.list();
                latencies_ms.push(start.elapsed().as_secs_f64() * 1000.0);
                std::thread::yield_now();
            }
            latencies_ms
        });

        for index in 0..10 {
            assert!(store.delete(&format!("conv-{index:04}")).unwrap());
        }
        done.store(true, Ordering::Relaxed);

        let mut latencies = reader.join().unwrap();
        assert!(
            latencies.len() >= 100,
            "expected list() to make rapid concurrent progress during delete(), got only {} calls",
            latencies.len()
        );
        latencies.sort_by(f64::total_cmp);
        let p95_idx = ((latencies.len() as f64 - 1.0) * 0.95).round() as usize;
        let p95_ms = latencies[p95_idx.min(latencies.len() - 1)];
        assert!(
            p95_ms < 5.0,
            "expected concurrent list() p95 latency during delete() < 5ms, got {p95_ms:.4}ms"
        );
        assert_eq!(store.list().len(), 50);
    }

    #[test]
    fn save_completes_while_import_codex_is_running() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let sessions = home.join(".codex/sessions/2026/08/30");
        fs::create_dir_all(&sessions).unwrap();
        for index in 0..40 {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 60);
        }

        let store = ConversationStore::with_codex_home(
            temp.path().join("data"),
            home.join(".codex"),
            new_recovery_notices(),
        )
        .unwrap();

        let import_store = store.clone();
        let import_handle = std::thread::spawn(move || {
            let result = import_store.import_codex().unwrap();
            (result, Instant::now())
        });

        // Allow import_codex to enter directory traversal / rollout parsing.
        std::thread::sleep(Duration::from_millis(5));
        let saved = store
            .save(ConversationSaveRequest {
                id: "concurrent-save".into(),
                title: Some("Saved during import".into()),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: "interleaved save".into(),
                    attachments: None,
                    timestamp: None,
                }],
            })
            .unwrap();
        let save_finished_at = Instant::now();

        let (import_result, import_finished_at) = import_handle.join().unwrap();
        assert_eq!(import_result.imported, 40);
        assert!(
            save_finished_at < import_finished_at,
            "expected concurrent save() to finish before 40-file import_codex() completed"
        );
        assert_eq!(saved.summary.id, "concurrent-save");
        assert_eq!(store.list().len(), 41);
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

        // Add padding rollout files that sort before target_id so the second
        // import_codex() is actively parsing while a concurrent save() appends
        // a local continuation message to target_id.
        for index in 0..20 {
            let id = format!("01a0508c-c581-73f1-80e2-{index:012}");
            write_rollout_file(&sessions, &id, 40);
        }

        // Update the target rollout on disk with an additional Codex message.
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
            timestamp: Some(1_700_000_000_999),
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
                    timestamp: Some(1_700_000_000_100),
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "World".into(),
                    attachments: None,
                    timestamp: None,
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
}
