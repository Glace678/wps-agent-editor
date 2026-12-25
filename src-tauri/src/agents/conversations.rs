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
    sync::Arc,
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
                    &ConversationIndex {
                        version: DATA_SCHEMA_VERSION,
                        conversations: resolved.clone(),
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
                // Scan outside the write gate first so normal saves/deletes are
                // never stalled by cold disk reads; re-check under `write_gate`
                // only if a mismatch is observed.
                let Ok(scanned) = scan_conversation_records(&store.root, &store.notices) else {
                    return;
                };
                if summaries_match(&store.summaries.read(), &scanned) {
                    return;
                }
                let _gate = store.write_gate.lock();
                let Ok(rescanned) = scan_conversation_records(&store.root, &store.notices) else {
                    return;
                };
                if summaries_match(&store.summaries.read(), &rescanned) {
                    return;
                }
                if atomic_write_json(
                    &store.index_path,
                    &ConversationIndex {
                        version: DATA_SCHEMA_VERSION,
                        conversations: rescanned.clone(),
                    },
                )
                .is_ok()
                {
                    *store.summaries.write() = rescanned;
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
        let mut summaries = self.summaries.write();
        let mut candidate = summaries.clone();
        upsert_summary_into(&mut candidate, summary);
        atomic_write_json(
            &self.index_path,
            &ConversationIndex {
                version: DATA_SCHEMA_VERSION,
                conversations: candidate.clone(),
            },
        )?;
        *summaries = candidate;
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
        let mut summaries = self.summaries.write();
        let mut candidate = summaries.clone();
        candidate.retain(|summary| summary.id != id);
        atomic_write_json(
            &self.index_path,
            &ConversationIndex {
                version: DATA_SCHEMA_VERSION,
                conversations: candidate.clone(),
            },
        )?;
        *summaries = candidate;
        Ok(true)
    }

    pub fn import_codex(&self) -> AppResult<CodexImportResult> {
        let _import_gate = self.import_gate.lock();
        // Reuse the same composite write lock as save/delete so imported records,
        // summaries and the index cannot interleave with an in-flight mutation.
        let _gate = self.write_gate.lock();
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
                    let existed = known.contains_key(&record.summary.id);
                    let imported_message_count = record.messages.len();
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
                    self.write_record(&record)?;
                    result.messages = result.messages.saturating_add(record.messages.len());
                    if existed {
                        result.updated += 1;
                    } else {
                        result.imported += 1;
                    }
                    self.upsert_summary(record.summary);
                }
                Err(error) => {
                    record_import_failure(&mut result, &source.path, &error.to_string());
                }
            }
        }
        self.write_index()?;
        Ok(result)
    }

    fn write_record(&self, record: &ConversationRecord) -> AppResult<()> {
        atomic_write_json(
            &self.record_path(&record.summary.id),
            &ConversationFile {
                version: DATA_SCHEMA_VERSION,
                conversation: record.clone(),
            },
        )
    }

    fn record_path(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}.json"))
    }

    fn upsert_summary(&self, summary: ConversationSummary) {
        let mut summaries = self.summaries.write();
        upsert_summary_into(&mut summaries, summary);
    }

    fn write_index(&self) -> AppResult<()> {
        atomic_write_json(
            &self.index_path,
            &ConversationIndex {
                version: DATA_SCHEMA_VERSION,
                conversations: self.summaries.read().clone(),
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

fn upsert_summary_into(summaries: &mut Vec<ConversationSummary>, summary: ConversationSummary) {
    if let Some(existing) = summaries.iter_mut().find(|item| item.id == summary.id) {
        *existing = summary;
    } else {
        summaries.push(summary);
    }
    sort_summaries(summaries);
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
