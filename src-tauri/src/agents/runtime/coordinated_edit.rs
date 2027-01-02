use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::{
    error::{codes, AppError, AppResult},
    files::{
        history::RestoreOutcome, path_key, path_locks::lock_paths_ordered_cancellable, FileServices,
    },
};

use super::AgentRuntime;

pub const ERR_ACCESS_DENIED: &str = "ACCESS_DENIED";
pub const ERR_REVISION_CONFLICT: &str = "REVISION_CONFLICT";
pub const ERR_READ_ONLY_PRESENTATION: &str = "READ_ONLY_PRESENTATION";
pub const ERR_UNSUPPORTED_INACTIVE_FORMAT: &str = "UNSUPPORTED_INACTIVE_FORMAT";
pub const ERR_CANCELLED: &str = "CANCELLED";
pub const ERR_IO_FAILURE: &str = "IO_FAILURE";
pub const ERR_DUPLICATE_WRITE_TARGET: &str = "DUPLICATE_WRITE_TARGET";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileRole {
    ReadOnlySource,
    WriteTarget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileExecutionStatus {
    Planned,
    Applied,
    Failed,
    Skipped,
    RolledBack,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileExecutionEntry {
    pub path_key: String,
    pub path: String,
    pub role: FileRole,
    pub status: FileExecutionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollback_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub post_commit_warnings: Vec<String>,
}

/// Explicit per-file execution ledger for multi-document / multi-tool runs.
/// Never fabricates cross-file global atomicity: every target file's individual
/// status, revision transition, rollback token, and error code are recorded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionLedger {
    pub run_id: String,
    pub partial_success: bool,
    pub entries: Vec<FileExecutionEntry>,
}

impl ExecutionLedger {
    pub fn new(run_id: impl Into<String>) -> Self {
        Self {
            run_id: run_id.into(),
            partial_success: false,
            entries: Vec::new(),
        }
    }

    pub fn push_entry(&mut self, entry: FileExecutionEntry) -> usize {
        let idx = self.entries.len();
        self.entries.push(entry);
        self.recompute_partial_success();
        idx
    }

    pub fn mark_applied(
        &mut self,
        index: usize,
        new_revision: Option<String>,
        rollback_token: Option<String>,
        post_commit_warnings: Vec<String>,
    ) {
        if let Some(entry) = self.entries.get_mut(index) {
            entry.status = FileExecutionStatus::Applied;
            entry.new_revision = new_revision;
            entry.rollback_token = rollback_token;
            entry.error_code = None;
            entry.error_message = None;
            entry.post_commit_warnings = post_commit_warnings;
        }
        self.recompute_partial_success();
    }

    pub fn mark_failed(
        &mut self,
        index: usize,
        error_code: impl Into<String>,
        error_message: impl Into<String>,
    ) {
        if let Some(entry) = self.entries.get_mut(index) {
            entry.status = FileExecutionStatus::Failed;
            entry.error_code = Some(error_code.into());
            entry.error_message = Some(error_message.into());
        }
        self.recompute_partial_success();
    }

    pub fn mark_skipped_from(
        &mut self,
        start_index: usize,
        error_code: Option<&str>,
        error_message: Option<&str>,
    ) {
        for entry in self.entries.iter_mut().skip(start_index) {
            if entry.role == FileRole::WriteTarget && entry.status == FileExecutionStatus::Planned {
                entry.status = FileExecutionStatus::Skipped;
                if let Some(code) = error_code {
                    entry.error_code = Some(code.to_owned());
                }
                if let Some(msg) = error_message {
                    entry.error_message = Some(msg.to_owned());
                }
            }
        }
        self.recompute_partial_success();
    }

    pub fn mark_rolled_back(&mut self, index: usize) {
        if let Some(entry) = self.entries.get_mut(index) {
            entry.status = FileExecutionStatus::RolledBack;
        }
        self.recompute_partial_success();
    }

    pub fn has_applied_writes(&self) -> bool {
        self.entries
            .iter()
            .any(|e| e.role == FileRole::WriteTarget && e.status == FileExecutionStatus::Applied)
    }

    pub fn has_failures_or_skips(&self) -> bool {
        self.entries.iter().any(|e| {
            e.role == FileRole::WriteTarget
                && matches!(
                    e.status,
                    FileExecutionStatus::Failed | FileExecutionStatus::Skipped
                )
        })
    }

    pub fn recompute_partial_success(&mut self) {
        self.partial_success = self.has_applied_writes() && self.has_failures_or_skips();
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or_else(|_| {
            json!({
                "runId": self.run_id,
                "partialSuccess": self.partial_success,
                "entries": [],
            })
        })
    }
}

/// Returns `true` when `path` refers to a PowerPoint presentation file.
/// Presentations remain explicitly read-only (`READ_ONLY_PRESENTATION`) in PR 3.
pub fn is_presentation_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pptx") || ext.eq_ignore_ascii_case("ppt"))
}

/// Returns `true` for plain-text, Markdown, config, and source-code extensions
/// that the Rust controlled-write path can safely write with snapshot rollback
/// while the file is not open in the active rich editor.
pub fn is_supported_inactive_text_path(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "txt"
            | "md"
            | "markdown"
            | "json"
            | "yaml"
            | "yml"
            | "toml"
            | "xml"
            | "csv"
            | "tsv"
            | "ini"
            | "conf"
            | "cfg"
            | "log"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "rs"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "c"
            | "cc"
            | "cpp"
            | "h"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "swift"
            | "css"
            | "scss"
            | "less"
            | "html"
            | "htm"
            | "sql"
            | "sh"
            | "bash"
            | "zsh"
            | "ps1"
    )
}

pub fn sha256_revision_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    format!("sha256:{digest:x}")
}

pub fn compute_file_revision_digest(path: &Path) -> AppResult<String> {
    let bytes = std::fs::read(path)?;
    Ok(sha256_revision_hex(&bytes))
}

#[derive(Debug, Clone)]
pub struct CoordinatedTargetRequest {
    pub path: String,
    pub grant_id: String,
    pub role: FileRole,
    pub new_content: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PreparedCoordinatedTarget {
    pub ledger_index: usize,
    pub resolved_path: PathBuf,
    pub path_key: String,
    pub grant_id: String,
    pub base_revision: String,
    pub new_content: String,
}

#[derive(Debug, Clone)]
pub struct PreparedCoordinatedPlan {
    pub targets: Vec<PreparedCoordinatedTarget>,
    pub ledger: ExecutionLedger,
}

/// Phase 1 (Optimistic Preflight): validates every requested file's role,
/// `AccessRegistry` grant, format boundary (`.pptx` -> `READ_ONLY_PRESENTATION`),
/// and captures baseline content revision digests. Holds ZERO locks on return
/// so the subsequent user approval wait never blocks independent saves or peers.
pub fn preflight_coordinated_plan(
    files: &FileServices,
    owner: &str,
    run_id: &str,
    requests: &[CoordinatedTargetRequest],
) -> PreparedCoordinatedPlan {
    let mut ledger = ExecutionLedger::new(run_id);
    let mut targets = Vec::new();
    let mut seen_write_keys = HashSet::new();

    for req in requests {
        let raw_path = Path::new(&req.path);
        let fallback_key = path_key(raw_path);

        if req.role == FileRole::ReadOnlySource {
            if req.new_content.is_some() {
                // Attempting to write to a read-only reference source is always denied.
                ledger.push_entry(FileExecutionEntry {
                    path_key: fallback_key,
                    path: req.path.clone(),
                    role: FileRole::ReadOnlySource,
                    status: FileExecutionStatus::Failed,
                    base_revision: None,
                    new_revision: None,
                    rollback_token: None,
                    error_code: Some(ERR_ACCESS_DENIED.to_owned()),
                    error_message: Some("Read-only reference source cannot be modified".to_owned()),
                    post_commit_warnings: Vec::new(),
                });
                continue;
            }
            match files
                .access
                .resolve(owner, &req.path, &req.grant_id, false, Some(false))
            {
                Ok(resolved) => {
                    let key = path_key(&resolved);
                    let base_revision = compute_file_revision_digest(&resolved).ok();
                    ledger.push_entry(FileExecutionEntry {
                        path_key: key,
                        path: req.path.clone(),
                        role: FileRole::ReadOnlySource,
                        status: FileExecutionStatus::Planned,
                        base_revision,
                        new_revision: None,
                        rollback_token: None,
                        error_code: None,
                        error_message: None,
                        post_commit_warnings: Vec::new(),
                    });
                }
                Err(error) => {
                    ledger.push_entry(FileExecutionEntry {
                        path_key: fallback_key,
                        path: req.path.clone(),
                        role: FileRole::ReadOnlySource,
                        status: FileExecutionStatus::Failed,
                        base_revision: None,
                        new_revision: None,
                        rollback_token: None,
                        error_code: Some(ERR_ACCESS_DENIED.to_owned()),
                        error_message: Some(error.message),
                        post_commit_warnings: Vec::new(),
                    });
                }
            }
            // Read-only sources never enter `targets` or the `PATH_LOCKS` write lock queue.
            continue;
        }

        // Write target preflight.
        if is_presentation_path(raw_path) {
            ledger.push_entry(FileExecutionEntry {
                path_key: fallback_key,
                path: req.path.clone(),
                role: FileRole::WriteTarget,
                status: FileExecutionStatus::Failed,
                base_revision: None,
                new_revision: None,
                rollback_token: None,
                error_code: Some(ERR_READ_ONLY_PRESENTATION.to_owned()),
                error_message: Some(
                    "Presentation files (.pptx/.ppt) are read-only for Agent edits".to_owned(),
                ),
                post_commit_warnings: Vec::new(),
            });
            continue;
        }

        let resolved =
            match files
                .access
                .resolve(owner, &req.path, &req.grant_id, true, Some(false))
            {
                Ok(path) => path,
                Err(error) => {
                    ledger.push_entry(FileExecutionEntry {
                        path_key: fallback_key,
                        path: req.path.clone(),
                        role: FileRole::WriteTarget,
                        status: FileExecutionStatus::Failed,
                        base_revision: None,
                        new_revision: None,
                        rollback_token: None,
                        error_code: Some(ERR_ACCESS_DENIED.to_owned()),
                        error_message: Some(error.message),
                        post_commit_warnings: Vec::new(),
                    });
                    continue;
                }
            };

        let key = path_key(&resolved);
        if seen_write_keys.contains(&key) {
            ledger.push_entry(FileExecutionEntry {
                path_key: key,
                path: req.path.clone(),
                role: FileRole::WriteTarget,
                status: FileExecutionStatus::Failed,
                base_revision: None,
                new_revision: None,
                rollback_token: None,
                error_code: Some(ERR_DUPLICATE_WRITE_TARGET.to_owned()),
                error_message: Some("Duplicate write target in coordinated plan".to_owned()),
                post_commit_warnings: Vec::new(),
            });
            continue;
        }
        if is_presentation_path(&resolved) {
            ledger.push_entry(FileExecutionEntry {
                path_key: key,
                path: req.path.clone(),
                role: FileRole::WriteTarget,
                status: FileExecutionStatus::Failed,
                base_revision: None,
                new_revision: None,
                rollback_token: None,
                error_code: Some(ERR_READ_ONLY_PRESENTATION.to_owned()),
                error_message: Some(
                    "Presentation files (.pptx/.ppt) are read-only for Agent edits".to_owned(),
                ),
                post_commit_warnings: Vec::new(),
            });
            continue;
        }

        if !is_supported_inactive_text_path(&resolved) {
            ledger.push_entry(FileExecutionEntry {
                path_key: key,
                path: req.path.clone(),
                role: FileRole::WriteTarget,
                status: FileExecutionStatus::Failed,
                base_revision: None,
                new_revision: None,
                rollback_token: None,
                error_code: Some(ERR_UNSUPPORTED_INACTIVE_FORMAT.to_owned()),
                error_message: Some(
                    "Inactive binary document format requires opening in the active editor"
                        .to_owned(),
                ),
                post_commit_warnings: Vec::new(),
            });
            continue;
        }

        let Some(new_content) = req.new_content.clone() else {
            ledger.push_entry(FileExecutionEntry {
                path_key: key,
                path: req.path.clone(),
                role: FileRole::WriteTarget,
                status: FileExecutionStatus::Failed,
                base_revision: None,
                new_revision: None,
                rollback_token: None,
                error_code: Some(ERR_IO_FAILURE.to_owned()),
                error_message: Some("Write target is missing replacement content".to_owned()),
                post_commit_warnings: Vec::new(),
            });
            continue;
        };

        let base_revision = match compute_file_revision_digest(&resolved) {
            Ok(digest) => digest,
            Err(error) => {
                ledger.push_entry(FileExecutionEntry {
                    path_key: key,
                    path: req.path.clone(),
                    role: FileRole::WriteTarget,
                    status: FileExecutionStatus::Failed,
                    base_revision: None,
                    new_revision: None,
                    rollback_token: None,
                    error_code: Some(ERR_IO_FAILURE.to_owned()),
                    error_message: Some(error.message),
                    post_commit_warnings: Vec::new(),
                });
                continue;
            }
        };

        seen_write_keys.insert(key.clone());
        let ledger_index = ledger.push_entry(FileExecutionEntry {
            path_key: key.clone(),
            path: req.path.clone(),
            role: FileRole::WriteTarget,
            status: FileExecutionStatus::Planned,
            base_revision: Some(base_revision.clone()),
            new_revision: None,
            rollback_token: None,
            error_code: None,
            error_message: None,
            post_commit_warnings: Vec::new(),
        });
        targets.push(PreparedCoordinatedTarget {
            ledger_index,
            resolved_path: resolved,
            path_key: key,
            grant_id: req.grant_id.clone(),
            base_revision,
            new_content,
        });
    }

    PreparedCoordinatedPlan { targets, ledger }
}

/// Phase 3 & 4 (Post-Approval Ordered Re-Lock, Re-Verification, Commit & Peer
/// Notification): acquires `PATH_LOCKS` for all write targets in deterministic
/// `path_key` order (never locking read-only sources), re-verifies every grant
/// (`ensure_grant_active`) and baseline revision digest while holding locks,
/// commits each file via forced pre-write snapshot, and records any partial
/// failure transparently in `ExecutionLedger`.
pub async fn execute_approved_coordinated_plan<F>(
    files: &FileServices,
    runtime: &AgentRuntime,
    owner: &str,
    mut plan: PreparedCoordinatedPlan,
    cancellation: &CancellationToken,
    mut notify_peer: F,
) -> ExecutionLedger
where
    F: FnMut(&str) -> Result<(), String>,
{
    if plan.targets.is_empty() {
        plan.ledger.recompute_partial_success();
        return plan.ledger;
    }

    let write_paths: Vec<PathBuf> = plan
        .targets
        .iter()
        .map(|target| target.resolved_path.clone())
        .collect();

    let _ordered_guard = match lock_paths_ordered_cancellable(&write_paths, cancellation).await {
        Ok(guard) => guard,
        Err(error) => {
            plan.ledger
                .mark_skipped_from(0, Some(ERR_CANCELLED), Some(&error.message));
            return plan.ledger;
        }
    };

    for (pos, target) in plan.targets.iter().enumerate() {
        if cancellation.is_cancelled() {
            plan.ledger.mark_skipped_from(
                target.ledger_index,
                Some(ERR_CANCELLED),
                Some("Operation was cancelled"),
            );
            break;
        }

        // In-lock re-verification 1: ensure write grant is still active and bound to the same path.
        if let Err(error) = files.access.ensure_grant_active(
            owner,
            &target.grant_id,
            &target.resolved_path,
            true,
            Some(false),
        ) {
            plan.ledger
                .mark_failed(target.ledger_index, ERR_ACCESS_DENIED, error.message);
            if let Some(next_target) = plan.targets.get(pos + 1) {
                plan.ledger.mark_skipped_from(
                    next_target.ledger_index,
                    None,
                    Some("Skipped due to earlier target failure"),
                );
            }
            break;
        }

        // In-lock re-verification 2: verify baseline revision digest did not drift during approval wait.
        let current_revision = match compute_file_revision_digest(&target.resolved_path) {
            Ok(digest) => digest,
            Err(error) => {
                plan.ledger
                    .mark_failed(target.ledger_index, ERR_IO_FAILURE, error.message);
                if let Some(next_target) = plan.targets.get(pos + 1) {
                    plan.ledger.mark_skipped_from(
                        next_target.ledger_index,
                        None,
                        Some("Skipped due to earlier target failure"),
                    );
                }
                break;
            }
        };
        if current_revision != target.base_revision {
            plan.ledger.mark_failed(
                target.ledger_index,
                ERR_REVISION_CONFLICT,
                format!(
                    "File changed during approval wait: expected {}, current {}",
                    target.base_revision, current_revision
                ),
            );
            if let Some(next_target) = plan.targets.get(pos + 1) {
                plan.ledger.mark_skipped_from(
                    next_target.ledger_index,
                    None,
                    Some("Skipped due to earlier target failure"),
                );
            }
            break;
        }

        // Primary commit point: write_with_forced_snapshot_owned writes atomically
        // after capturing a pre-write snapshot version ID for per-file rollback.
        let new_bytes = target.new_content.as_bytes().to_vec();
        let new_revision = sha256_revision_hex(&new_bytes);
        match files
            .history
            .write_with_forced_snapshot_owned(&target.resolved_path, new_bytes)
            .await
        {
            Ok((rollback_token, history_warning)) => {
                let mut post_commit_warnings = Vec::new();
                if let Some(warning) = history_warning {
                    post_commit_warnings.push(warning);
                }
                // Post-commit side effects are tracked independently and never
                // misreport a committed write as a primary write failure.
                runtime.evict_attachment_cache_for_path(&target.resolved_path);
                if let Err(notify_err) = notify_peer(&target.path_key) {
                    post_commit_warnings.push(format!("Peer notification failed: {notify_err}"));
                }
                plan.ledger.mark_applied(
                    target.ledger_index,
                    Some(new_revision),
                    rollback_token,
                    post_commit_warnings,
                );
            }
            Err(error) => {
                plan.ledger
                    .mark_failed(target.ledger_index, ERR_IO_FAILURE, error.message);
                if let Some(next_target) = plan.targets.get(pos + 1) {
                    plan.ledger.mark_skipped_from(
                        next_target.ledger_index,
                        None,
                        Some("Skipped due to earlier target failure"),
                    );
                }
                break;
            }
        }
    }

    plan.ledger
}

/// Per-file rollback for an inactive authorized file committed via
/// `execute_approved_coordinated_plan`. Acquires `PATH_LOCKS`, re-verifies
/// `ensure_grant_active`, restores the pre-write snapshot via `HistoryStore`,
/// evicts attachment cache, and notifies peer windows.
#[allow(clippy::too_many_arguments)]
pub async fn rollback_inactive_file<F>(
    files: &FileServices,
    runtime: &AgentRuntime,
    owner: &str,
    path: &str,
    grant_id: &str,
    rollback_token: &str,
    cancellation: &CancellationToken,
    mut notify_peer: F,
) -> AppResult<RestoreOutcome>
where
    F: FnMut(&str) -> Result<(), String>,
{
    let resolved = files
        .access
        .resolve(owner, path, grant_id, true, Some(false))?;
    let _guard =
        lock_paths_ordered_cancellable(std::slice::from_ref(&resolved), cancellation).await?;
    files
        .access
        .ensure_grant_active(owner, grant_id, &resolved, true, Some(false))?;
    let outcome = files.history.restore(&resolved, rollback_token).await?;
    if !outcome.restored {
        return Err(AppError::new(
            codes::NOT_FOUND,
            "Rollback snapshot version was not found",
        ));
    }
    runtime.evict_attachment_cache_for_path(&resolved);
    let key = path_key(&resolved);
    if let Err(notify_err) = notify_peer(&key) {
        log::warn!("Peer notification after rollback of {key} failed: {notify_err}");
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::access::GrantSource;
    use std::time::Duration;

    fn test_file_services(root: &Path) -> FileServices {
        FileServices::new(root.join("app-data"), root.to_path_buf())
            .expect("test FileServices should initialize")
    }

    #[tokio::test]
    async fn read_only_source_zero_write_and_write_attempt_returns_access_denied() {
        let temp = tempfile::tempdir().unwrap();
        let files = test_file_services(temp.path());
        let runtime = AgentRuntime::default();

        let source = temp.path().join("reference.md");
        let target_a = temp.path().join("target-a.md");
        let target_b = temp.path().join("target-b.txt");
        std::fs::write(&source, "Read-only reference content").unwrap();
        std::fs::write(&target_a, "Original A").unwrap();
        std::fs::write(&target_b, "Original B").unwrap();

        let source_grant = files
            .access
            .grant_existing("main", &source, false, GrantSource::CurrentDocument)
            .unwrap();
        let grant_a = files
            .access
            .grant_existing("main", &target_a, true, GrantSource::CurrentDocument)
            .unwrap();
        let grant_b = files
            .access
            .grant_existing("main", &target_b, true, GrantSource::CurrentDocument)
            .unwrap();

        // Hold PATH_LOCKS on the read-only source externally: if execution ever tried
        // to lock the read-only source, it would deadlock/time out!
        let source_lock = crate::files::path_locks::path_lock(&source);
        let _held_source_guard = source_lock.lock_owned().await;

        let plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-ro-1",
            &[
                CoordinatedTargetRequest {
                    path: source.to_string_lossy().into_owned(),
                    grant_id: source_grant.grant_id.clone(),
                    role: FileRole::ReadOnlySource,
                    new_content: None,
                },
                CoordinatedTargetRequest {
                    path: target_a.to_string_lossy().into_owned(),
                    grant_id: grant_a.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("Updated A".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: target_b.to_string_lossy().into_owned(),
                    grant_id: grant_b.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("Updated B".to_owned()),
                },
            ],
        );
        assert_eq!(
            plan.targets.len(),
            2,
            "read-only source must not be in write targets"
        );

        let cancel = CancellationToken::new();
        let mut notified = Vec::new();
        let ledger = tokio::time::timeout(
            Duration::from_secs(2),
            execute_approved_coordinated_plan(&files, &runtime, "main", plan, &cancel, |k| {
                notified.push(k.to_owned());
                Ok(())
            }),
        )
        .await
        .expect("read-only source must not enter PATH_LOCKS write lock queue");

        assert!(!ledger.partial_success);
        assert_eq!(ledger.entries[0].role, FileRole::ReadOnlySource);
        assert_eq!(ledger.entries[1].status, FileExecutionStatus::Applied);
        assert_eq!(ledger.entries[2].status, FileExecutionStatus::Applied);
        assert_eq!(
            std::fs::read_to_string(&source).unwrap(),
            "Read-only reference content"
        );
        assert_eq!(std::fs::read_to_string(&target_a).unwrap(), "Updated A");
        assert_eq!(std::fs::read_to_string(&target_b).unwrap(), "Updated B");
        assert_eq!(notified.len(), 2);

        // Attempting to write to the read-only source returns ACCESS_DENIED.
        let denied_plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-ro-denied",
            &[CoordinatedTargetRequest {
                path: source.to_string_lossy().into_owned(),
                grant_id: source_grant.grant_id,
                role: FileRole::WriteTarget,
                new_content: Some("Illegal overwrite".to_owned()),
            }],
        );
        assert!(denied_plan.targets.is_empty());
        assert_eq!(
            denied_plan.ledger.entries[0].status,
            FileExecutionStatus::Failed
        );
        assert_eq!(
            denied_plan.ledger.entries[0].error_code.as_deref(),
            Some(ERR_ACCESS_DENIED)
        );
        assert_eq!(
            std::fs::read_to_string(&source).unwrap(),
            "Read-only reference content"
        );
    }

    #[tokio::test]
    async fn unauthorized_and_revoked_grant_during_approval_returns_access_denied_zero_touch() {
        let temp = tempfile::tempdir().unwrap();
        let files = test_file_services(temp.path());
        let runtime = AgentRuntime::default();

        let unauth = temp.path().join("secret.txt");
        let revoked = temp.path().join("revoked.txt");
        std::fs::write(&unauth, "Secret").unwrap();
        std::fs::write(&revoked, "Before revoke").unwrap();

        let revoked_grant = files
            .access
            .grant_existing("main", &revoked, true, GrantSource::CurrentDocument)
            .unwrap();

        let plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-unauth",
            &[
                CoordinatedTargetRequest {
                    path: unauth.to_string_lossy().into_owned(),
                    grant_id: "forged-grant".to_owned(),
                    role: FileRole::WriteTarget,
                    new_content: Some("Pwned".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: revoked.to_string_lossy().into_owned(),
                    grant_id: revoked_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("After revoke".to_owned()),
                },
            ],
        );
        assert_eq!(plan.ledger.entries[0].status, FileExecutionStatus::Failed);
        assert_eq!(
            plan.ledger.entries[0].error_code.as_deref(),
            Some(ERR_ACCESS_DENIED)
        );

        // Revoke the second file's grant during approval wait.
        files.access.revoke("main", &revoked_grant.grant_id);

        let cancel = CancellationToken::new();
        let ledger =
            execute_approved_coordinated_plan(&files, &runtime, "main", plan, &cancel, |_| Ok(()))
                .await;

        assert_eq!(ledger.entries[1].status, FileExecutionStatus::Failed);
        assert_eq!(
            ledger.entries[1].error_code.as_deref(),
            Some(ERR_ACCESS_DENIED)
        );
        assert_eq!(std::fs::read_to_string(&unauth).unwrap(), "Secret");
        assert_eq!(std::fs::read_to_string(&revoked).unwrap(), "Before revoke");
    }

    #[tokio::test]
    async fn approval_wait_holds_no_heavy_locks_and_intercepts_revision_drift() {
        let temp = tempfile::tempdir().unwrap();
        let files = test_file_services(temp.path());
        let runtime = AgentRuntime::default();

        let doc = temp.path().join("notes.md");
        std::fs::write(&doc, "v1").unwrap();
        let grant = files
            .access
            .grant_existing("main", &doc, true, GrantSource::CurrentDocument)
            .unwrap();

        // Phase 1: Preflight captures baseline digest and releases all locks.
        let plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-drift",
            &[CoordinatedTargetRequest {
                path: doc.to_string_lossy().into_owned(),
                grant_id: grant.grant_id.clone(),
                role: FileRole::WriteTarget,
                new_content: Some("agent edit".to_owned()),
            }],
        );

        // Phase 2: Independent save during approval wait acquires PATH_LOCKS without blocking!
        let doc_lock = crate::files::path_locks::path_lock(&doc);
        let save_guard = tokio::time::timeout(Duration::from_millis(200), doc_lock.lock_owned())
            .await
            .expect("approval wait must not hold PATH_LOCKS or block independent saves");
        files
            .history
            .write_with_snapshot(&doc, b"user manual edit during approval")
            .await
            .unwrap();
        drop(save_guard);

        // Phase 3: Post-approval re-lock detects revision drift and refuses overwrite.
        let cancel = CancellationToken::new();
        let ledger =
            execute_approved_coordinated_plan(&files, &runtime, "main", plan, &cancel, |_| Ok(()))
                .await;

        assert_eq!(ledger.entries[0].status, FileExecutionStatus::Failed);
        assert_eq!(
            ledger.entries[0].error_code.as_deref(),
            Some(ERR_REVISION_CONFLICT)
        );
        assert_eq!(
            std::fs::read_to_string(&doc).unwrap(),
            "user manual edit during approval"
        );
    }

    #[tokio::test]
    async fn partial_failure_ledger_and_per_file_rollback_restores_exact_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let files = test_file_services(temp.path());
        let runtime = AgentRuntime::default();

        let file1 = temp.path().join("1-first.md");
        let file2 = temp.path().join("2-second.md");
        let file3 = temp.path().join("3-third.md");
        std::fs::write(&file1, "Original 1").unwrap();
        std::fs::write(&file2, "Original 2").unwrap();
        std::fs::write(&file3, "Original 3").unwrap();

        let g1 = files
            .access
            .grant_existing("main", &file1, true, GrantSource::CurrentDocument)
            .unwrap();
        let g2 = files
            .access
            .grant_existing("main", &file2, true, GrantSource::CurrentDocument)
            .unwrap();
        let g3 = files
            .access
            .grant_existing("main", &file3, true, GrantSource::CurrentDocument)
            .unwrap();

        let plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-partial",
            &[
                CoordinatedTargetRequest {
                    path: file1.to_string_lossy().into_owned(),
                    grant_id: g1.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("Modified 1".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: file2.to_string_lossy().into_owned(),
                    grant_id: g2.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("Modified 2".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: file3.to_string_lossy().into_owned(),
                    grant_id: g3.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("Modified 3".to_owned()),
                },
            ],
        );

        // Simulate user edit on file 2 during approval wait -> file 1 applies, file 2 fails, file 3 skipped.
        std::fs::write(&file2, "User edited 2").unwrap();

        let cancel = CancellationToken::new();
        let mut ledger =
            execute_approved_coordinated_plan(&files, &runtime, "main", plan, &cancel, |_| Ok(()))
                .await;

        assert!(ledger.partial_success);
        assert_eq!(ledger.entries[0].status, FileExecutionStatus::Applied);
        assert!(ledger.entries[0].rollback_token.is_some());
        assert!(ledger.entries[0].new_revision.is_some());
        assert_eq!(ledger.entries[1].status, FileExecutionStatus::Failed);
        assert_eq!(
            ledger.entries[1].error_code.as_deref(),
            Some(ERR_REVISION_CONFLICT)
        );
        assert_eq!(ledger.entries[2].status, FileExecutionStatus::Skipped);
        assert_eq!(std::fs::read_to_string(&file1).unwrap(), "Modified 1");
        assert_eq!(std::fs::read_to_string(&file2).unwrap(), "User edited 2");
        assert_eq!(std::fs::read_to_string(&file3).unwrap(), "Original 3");

        // Trigger per-file rollback on file 1 using its rollbackToken.
        let token = ledger.entries[0].rollback_token.clone().unwrap();
        let restored = rollback_inactive_file(
            &files,
            &runtime,
            "main",
            &file1.to_string_lossy(),
            &g1.grant_id,
            &token,
            &cancel,
            |_| Ok(()),
        )
        .await
        .expect("per-file rollback should succeed");
        assert!(restored.restored);
        ledger.mark_rolled_back(0);
        assert_eq!(ledger.entries[0].status, FileExecutionStatus::RolledBack);
        assert_eq!(
            std::fs::read_to_string(&file1).unwrap(),
            "Original 1",
            "file 1 bytes must be restored identically to pre-write version"
        );
    }

    #[test]
    fn presentation_write_target_returns_read_only_presentation() {
        let temp = tempfile::tempdir().unwrap();
        let files = test_file_services(temp.path());
        let deck = temp.path().join("slides.pptx");
        std::fs::write(&deck, b"fake-pptx").unwrap();
        let grant = files
            .access
            .grant_existing("main", &deck, true, GrantSource::CurrentDocument)
            .unwrap();

        let plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-ppt",
            &[CoordinatedTargetRequest {
                path: deck.to_string_lossy().into_owned(),
                grant_id: grant.grant_id,
                role: FileRole::WriteTarget,
                new_content: Some("edit".to_owned()),
            }],
        );
        assert!(plan.targets.is_empty());
        assert_eq!(plan.ledger.entries[0].status, FileExecutionStatus::Failed);
        assert_eq!(
            plan.ledger.entries[0].error_code.as_deref(),
            Some(ERR_READ_ONLY_PRESENTATION)
        );
    }

    #[tokio::test]
    async fn duplicate_canonical_write_target_rejected_in_preflight_without_aborting_downstream() {
        let temp = tempfile::tempdir().unwrap();
        let files = test_file_services(temp.path());
        let runtime = AgentRuntime::default();

        let sub_dir = temp.path().join("sub");
        std::fs::create_dir_all(&sub_dir).unwrap();
        let notes = temp.path().join("notes.md");
        let summary = temp.path().join("summary.md");
        std::fs::write(&notes, "initial-notes").unwrap();
        std::fs::write(&summary, "initial-summary").unwrap();

        let notes_grant = files
            .access
            .grant_existing("main", &notes, true, GrantSource::CurrentDocument)
            .unwrap();
        let summary_grant = files
            .access
            .grant_existing("main", &summary, true, GrantSource::CurrentDocument)
            .unwrap();

        let notes_alias = sub_dir.join("..").join("notes.md");

        // 场景 1：同一文件连续多次作为 WriteTarget（含直接重复与相对路径别名），后跟独立正常文件 summary.md。
        let plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-dup-write",
            &[
                CoordinatedTargetRequest {
                    path: notes.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("first-write".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: notes.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("second-direct-duplicate".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: notes_alias.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("third-alias-duplicate".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: summary.to_string_lossy().into_owned(),
                    grant_id: summary_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("updated-summary".to_owned()),
                },
            ],
        );

        assert_eq!(plan.targets.len(), 2);
        assert_eq!(plan.ledger.entries.len(), 4);
        assert_eq!(plan.ledger.entries[0].status, FileExecutionStatus::Planned);
        assert_eq!(plan.ledger.entries[1].status, FileExecutionStatus::Failed);
        assert_eq!(
            plan.ledger.entries[1].error_code.as_deref(),
            Some(ERR_DUPLICATE_WRITE_TARGET)
        );
        assert_eq!(plan.ledger.entries[2].status, FileExecutionStatus::Failed);
        assert_eq!(
            plan.ledger.entries[2].error_code.as_deref(),
            Some(ERR_DUPLICATE_WRITE_TARGET)
        );
        assert_eq!(plan.ledger.entries[3].status, FileExecutionStatus::Planned);

        let cancel = CancellationToken::new();
        let ledger =
            execute_approved_coordinated_plan(&files, &runtime, "main", plan, &cancel, |_| Ok(()))
                .await;

        assert!(ledger.partial_success);
        assert_eq!(ledger.entries[0].status, FileExecutionStatus::Applied);
        assert_eq!(ledger.entries[1].status, FileExecutionStatus::Failed);
        assert_eq!(
            ledger.entries[1].error_code.as_deref(),
            Some(ERR_DUPLICATE_WRITE_TARGET)
        );
        assert_eq!(ledger.entries[2].status, FileExecutionStatus::Failed);
        assert_eq!(
            ledger.entries[2].error_code.as_deref(),
            Some(ERR_DUPLICATE_WRITE_TARGET)
        );
        assert_eq!(ledger.entries[3].status, FileExecutionStatus::Applied);
        assert!(ledger
            .entries
            .iter()
            .all(|e| e.status != FileExecutionStatus::Skipped
                && e.error_code.as_deref() != Some(ERR_REVISION_CONFLICT)));
        assert_eq!(std::fs::read_to_string(&notes).unwrap(), "first-write");
        assert_eq!(
            std::fs::read_to_string(&summary).unwrap(),
            "updated-summary"
        );

        // 场景 2：首个写目标因缺 new_content 或权限失败未入队时，后续同路径合法写目标仍可正常入队执行。
        let recovery_plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-dup-after-failed-first",
            &[
                CoordinatedTargetRequest {
                    path: notes.to_string_lossy().into_owned(),
                    grant_id: "forged-grant".to_owned(),
                    role: FileRole::WriteTarget,
                    new_content: Some("unauthorized-write".to_owned()),
                },
                CoordinatedTargetRequest {
                    path: notes.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: None,
                },
                CoordinatedTargetRequest {
                    path: notes_alias.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("valid-after-failures".to_owned()),
                },
            ],
        );

        assert_eq!(recovery_plan.targets.len(), 1);
        assert_eq!(
            recovery_plan.ledger.entries[0].error_code.as_deref(),
            Some(ERR_ACCESS_DENIED)
        );
        assert_eq!(
            recovery_plan.ledger.entries[1].error_code.as_deref(),
            Some(ERR_IO_FAILURE)
        );
        assert_eq!(
            recovery_plan.ledger.entries[2].status,
            FileExecutionStatus::Planned
        );

        let recovery_ledger = execute_approved_coordinated_plan(
            &files,
            &runtime,
            "main",
            recovery_plan,
            &cancel,
            |_| Ok(()),
        )
        .await;
        assert_eq!(
            recovery_ledger.entries[2].status,
            FileExecutionStatus::Applied
        );
        assert_eq!(
            std::fs::read_to_string(&notes).unwrap(),
            "valid-after-failures"
        );

        // 场景 3：同路径同时以 ReadOnlySource 与 WriteTarget 出现时，不受重复写拦截影响。
        let mixed_role_plan = preflight_coordinated_plan(
            &files,
            "main",
            "run-ro-and-write-same-path",
            &[
                CoordinatedTargetRequest {
                    path: notes.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::ReadOnlySource,
                    new_content: None,
                },
                CoordinatedTargetRequest {
                    path: notes_alias.to_string_lossy().into_owned(),
                    grant_id: notes_grant.grant_id.clone(),
                    role: FileRole::WriteTarget,
                    new_content: Some("mixed-role-write".to_owned()),
                },
            ],
        );

        assert_eq!(mixed_role_plan.targets.len(), 1);
        assert_eq!(
            mixed_role_plan.ledger.entries[0].role,
            FileRole::ReadOnlySource
        );
        assert_eq!(
            mixed_role_plan.ledger.entries[0].status,
            FileExecutionStatus::Planned
        );
        assert_eq!(
            mixed_role_plan.ledger.entries[1].role,
            FileRole::WriteTarget
        );
        assert_eq!(
            mixed_role_plan.ledger.entries[1].status,
            FileExecutionStatus::Planned
        );

        let mixed_role_ledger = execute_approved_coordinated_plan(
            &files,
            &runtime,
            "main",
            mixed_role_plan,
            &cancel,
            |_| Ok(()),
        )
        .await;
        assert!(!mixed_role_ledger.partial_success);
        assert_eq!(
            mixed_role_ledger.entries[1].status,
            FileExecutionStatus::Applied
        );
        assert_eq!(std::fs::read_to_string(&notes).unwrap(), "mixed-role-write");
    }
}
