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

pub(super) struct OversizedConversationRecord {
    pub(super) path: PathBuf,
    pub(super) read_bytes: usize,
}

pub(super) struct ScanOutcome {
    pub(super) summaries: Vec<Arc<ConversationSummary>>,
    pub(super) corrupt: Vec<CorruptConversationRecord>,
    pub(super) oversized: Vec<OversizedConversationRecord>,
}

pub(super) fn scan_conversation_records_raw(root: &Path) -> AppResult<ScanOutcome> {
    let mut summaries = Vec::new();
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
        match decode_versioned_json::<ConversationFile>(&data, "conversation") {
            Ok(file) if file.conversation.summary.id == id => {
                summaries.push(Arc::new(file.conversation.summary))
            }
            Ok(_) => corrupt.push(CorruptConversationRecord {
                path,
                reason: "Conversation id does not match its file name".to_owned(),
            }),
            Err(error) if error.code == crate::error::codes::UNSUPPORTED_DATA_VERSION => {
                return Err(error)
            }
            Err(error) => corrupt.push(CorruptConversationRecord {
                path,
                reason: error.to_string(),
            }),
        }
    }
    sort_summaries(&mut summaries);
    Ok(ScanOutcome {
        summaries,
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

pub(super) fn scan_conversation_records(
    root: &Path,
    notices: &RecoveryNotices,
) -> AppResult<Vec<Arc<ConversationSummary>>> {
    let outcome = scan_conversation_records_raw(root)?;
    record_oversized_notices(&outcome.oversized, notices);
    quarantine_corrupt_records(&outcome.corrupt, notices);
    Ok(outcome.summaries)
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
                (summary.updated_at, summary.message_count),
            )
        })
        .collect::<HashMap<_, _>>();
    right.iter().all(|summary| {
        left.get(summary.id.as_str()) == Some(&(summary.updated_at, summary.message_count))
    })
}
