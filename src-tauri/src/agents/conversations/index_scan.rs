use super::*;
use std::collections::HashSet;

/// Cheap directory-entry check used on startup to verify that the set of
/// `{id}.json` record filenames matches `index.json` without reading or parsing
/// any individual conversation file.
pub(super) fn directory_ids_match_index(
    root: &Path,
    indexed: &[Arc<ConversationSummary>],
) -> AppResult<bool> {
    let mut disk_ids = HashSet::with_capacity(indexed.len());
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json")
            || path.file_name().and_then(|value| value.to_str()) == Some("index.json")
        {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if validate_conversation_id(id).is_err() {
            continue;
        }
        disk_ids.insert(id.to_owned());
    }
    if disk_ids.len() != indexed.len() {
        return Ok(false);
    }
    Ok(indexed.iter().all(|summary| disk_ids.contains(&summary.id)))
}

enum CappedReadIfPresent {
    Present(Vec<u8>),
    Missing,
    TooLarge { read_bytes: usize },
}

fn read_if_present(path: &Path) -> std::io::Result<CappedReadIfPresent> {
    match read_capped_file(path, MAX_CONVERSATION_RECORD_BYTES) {
        Ok(data) => Ok(CappedReadIfPresent::Present(data)),
        Err(CappedReadError::TooLarge { read_bytes }) => {
            Ok(CappedReadIfPresent::TooLarge { read_bytes })
        }
        Err(CappedReadError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(CappedReadIfPresent::Missing)
        }
        #[cfg(windows)]
        Err(CappedReadError::Io(mut last_error))
            if last_error.kind() == std::io::ErrorKind::PermissionDenied
                || last_error.raw_os_error() == Some(32) =>
        {
            // On Windows NTFS, opening a file that is concurrently being unlinked
            // (STATUS_DELETE_PENDING) returns ERROR_ACCESS_DENIED (os error 5),
            // and a concurrent atomic replace can briefly return ERROR_SHARING_VIOLATION (32).
            // Retry briefly so deleted files resolve to NotFound while genuine permanent
            // ACL permission errors are still propagated.
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(1));
                match read_capped_file(path, MAX_CONVERSATION_RECORD_BYTES) {
                    Ok(data) => return Ok(CappedReadIfPresent::Present(data)),
                    Err(CappedReadError::TooLarge { read_bytes }) => {
                        return Ok(CappedReadIfPresent::TooLarge { read_bytes });
                    }
                    Err(CappedReadError::Io(error))
                        if error.kind() == std::io::ErrorKind::NotFound =>
                    {
                        return Ok(CappedReadIfPresent::Missing);
                    }
                    Err(CappedReadError::Io(error))
                        if error.kind() == std::io::ErrorKind::PermissionDenied
                            || error.raw_os_error() == Some(32) =>
                    {
                        last_error = error;
                    }
                    Err(CappedReadError::Io(error)) => return Err(error),
                }
            }
            if matches!(
                fs::symlink_metadata(path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            ) {
                Ok(CappedReadIfPresent::Missing)
            } else {
                Err(last_error)
            }
        }
        Err(CappedReadError::Io(error)) => Err(error),
    }
}

pub(super) struct CorruptConversationRecord {
    pub(super) path: PathBuf,
    pub(super) reason: String,
}

pub(super) struct RecoverableConversationRecord {
    pub(super) id: String,
    pub(super) path: PathBuf,
    pub(super) backup_bytes: Vec<u8>,
    pub(super) summary: Arc<ConversationSummary>,
    pub(super) reason: String,
}

pub(super) struct OversizedConversationRecord {
    pub(super) path: PathBuf,
    pub(super) read_bytes: usize,
}

pub(super) struct ScanOutcome {
    pub(super) summaries: Vec<Arc<ConversationSummary>>,
    pub(super) recoverable: Vec<RecoverableConversationRecord>,
    pub(super) corrupt: Vec<CorruptConversationRecord>,
    pub(super) oversized: Vec<OversizedConversationRecord>,
}

fn try_load_valid_backup(
    primary_path: &Path,
    id: &str,
) -> AppResult<Option<(Vec<u8>, Arc<ConversationSummary>)>> {
    let backup_path = primary_path.with_file_name(format!("{id}.json.bak"));
    let backup_bytes = match read_if_present(&backup_path) {
        Ok(CappedReadIfPresent::Present(data)) => data,
        Ok(CappedReadIfPresent::Missing | CappedReadIfPresent::TooLarge { .. }) | Err(_) => {
            return Ok(None);
        }
    };
    match decode_versioned_json::<ConversationFile>(&backup_bytes, "conversation") {
        Ok(file) if file.conversation.summary.id == id => {
            Ok(Some((backup_bytes, Arc::new(file.conversation.summary))))
        }
        Err(error) if error.code == crate::error::codes::UNSUPPORTED_DATA_VERSION => Err(error),
        Ok(_) | Err(_) => Ok(None),
    }
}

pub(super) fn scan_conversation_records_raw(root: &Path) -> AppResult<ScanOutcome> {
    let mut summaries = Vec::new();
    let mut recoverable = Vec::new();
    let mut corrupt = Vec::new();
    let mut oversized = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json")
            || path.file_name().and_then(|value| value.to_str()) == Some("index.json")
        {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if validate_conversation_id(id).is_err() {
            continue;
        }
        let data = match read_if_present(&path)? {
            CappedReadIfPresent::Present(data) => data,
            CappedReadIfPresent::Missing => continue,
            CappedReadIfPresent::TooLarge { read_bytes } => {
                oversized.push(OversizedConversationRecord { path, read_bytes });
                continue;
            }
        };
        let corrupt_reason = match decode_versioned_json::<ConversationFile>(&data, "conversation")
        {
            Ok(file) if file.conversation.summary.id == id => {
                summaries.push(Arc::new(file.conversation.summary));
                continue;
            }
            Ok(_) => "Conversation id does not match its file name".to_owned(),
            Err(error) if error.code == crate::error::codes::UNSUPPORTED_DATA_VERSION => {
                return Err(error)
            }
            Err(error) => error.to_string(),
        };
        if let Some((backup_bytes, summary)) = try_load_valid_backup(&path, id)? {
            recoverable.push(RecoverableConversationRecord {
                id: id.to_owned(),
                path,
                backup_bytes,
                summary,
                reason: corrupt_reason,
            });
        } else {
            corrupt.push(CorruptConversationRecord {
                path,
                reason: corrupt_reason,
            });
        }
    }
    sort_summaries(&mut summaries);
    Ok(ScanOutcome {
        summaries,
        recoverable,
        corrupt,
        oversized,
    })
}

pub(super) fn record_oversized_notices(
    oversized: &[OversizedConversationRecord],
    notices: &RecoveryNotices,
) {
    for record in oversized {
        push_recovery_notice(
            notices,
            "conversation record",
            "record-corrupt",
            &record.path,
            format!(
                "Skipped oversized conversation record ({} bytes read, limit {MAX_CONVERSATION_RECORD_BYTES})",
                record.read_bytes
            ),
        );
    }
}

pub(super) fn restore_recoverable_records(
    recoverable: &[RecoverableConversationRecord],
    summaries: &mut Vec<Arc<ConversationSummary>>,
    notices: &RecoveryNotices,
) -> bool {
    let mut restored_any = false;
    for record in recoverable {
        match crate::state::quarantine(&record.path) {
            Ok(quarantined) => {
                match crate::files::atomic::write_atomic(&record.path, &record.backup_bytes) {
                    Ok(()) => {
                        upsert_summary_into(summaries, Arc::clone(&record.summary));
                        push_recovery_notice(
                            notices,
                            "conversation record",
                            "restored-backup",
                            &record.path,
                            format!(
                                "Restored conversation {} from a validated backup (isolated damaged primary at {})",
                                record.id,
                                quarantined.display()
                            ),
                        );
                        restored_any = true;
                    }
                    Err(restore_error) => push_recovery_notice(
                        notices,
                        "conversation record",
                        "quarantined",
                        &quarantined,
                        format!(
                            "Isolated damaged conversation record ({}); backup restore failed: {restore_error}",
                            record.reason
                        ),
                    ),
                }
            }
            Err(error) if error.code == crate::error::codes::NOT_FOUND => {}
            Err(error) => push_recovery_notice(
                notices,
                "conversation record",
                "record-corrupt",
                &record.path,
                format!(
                    "Skipped a damaged conversation record ({}): {error}",
                    record.reason
                ),
            ),
        }
    }
    restored_any
}

pub(super) fn quarantine_corrupt_records(
    corrupt: &[CorruptConversationRecord],
    notices: &RecoveryNotices,
) {
    for record in corrupt {
        match crate::state::quarantine(&record.path) {
            Ok(quarantined) => push_recovery_notice(
                notices,
                "conversation record",
                "quarantined",
                &quarantined,
                format!("Isolated damaged conversation record: {}", record.reason),
            ),
            Err(error) if error.code == crate::error::codes::NOT_FOUND => {}
            Err(error) => push_recovery_notice(
                notices,
                "conversation record",
                "record-corrupt",
                &record.path,
                format!(
                    "Skipped a damaged conversation record ({}): {error}",
                    record.reason
                ),
            ),
        }
    }
}

pub(super) fn scan_conversation_records_with_status(
    root: &Path,
    notices: &RecoveryNotices,
) -> AppResult<(Vec<Arc<ConversationSummary>>, bool)> {
    let mut outcome = scan_conversation_records_raw(root)?;
    record_oversized_notices(&outcome.oversized, notices);
    let restored_any =
        restore_recoverable_records(&outcome.recoverable, &mut outcome.summaries, notices);
    quarantine_corrupt_records(&outcome.corrupt, notices);
    Ok((outcome.summaries, restored_any))
}

#[cfg(test)]
pub(super) fn scan_conversation_records(
    root: &Path,
    notices: &RecoveryNotices,
) -> AppResult<Vec<Arc<ConversationSummary>>> {
    let (summaries, _) = scan_conversation_records_with_status(root, notices)?;
    Ok(summaries)
}

pub(super) fn summaries_match(
    left: &[Arc<ConversationSummary>],
    right: &[Arc<ConversationSummary>],
) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let left = left
        .iter()
        .map(|summary| {
            (
                summary.id.as_str(),
                (
                    summary.updated_at,
                    summary.message_count,
                    summary.title.as_str(),
                    summary.archived,
                ),
            )
        })
        .collect::<HashMap<_, _>>();
    right.iter().all(|summary| {
        left.get(summary.id.as_str())
            == Some(&(
                summary.updated_at,
                summary.message_count,
                summary.title.as_str(),
                summary.archived,
            ))
    })
}
