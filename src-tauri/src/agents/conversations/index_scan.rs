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
    let mut indexed_ids = HashSet::with_capacity(indexed.len());
    for summary in indexed {
        if !indexed_ids.insert(summary.id.as_str()) || !disk_ids.contains(&summary.id) {
            return Ok(false);
        }
    }
    Ok(indexed_ids.len() == disk_ids.len())
}

enum CappedReadIfPresent {
    Present,
    Missing,
    TooLarge { read_bytes: usize },
}

fn read_capped_into(
    path: &Path,
    limit: usize,
    buffer: &mut Vec<u8>,
) -> Result<(), CappedReadError> {
    buffer.clear();
    let mut file = File::open(path).map_err(CappedReadError::Io)?;
    let mut chunk = [0u8; 64 * 1024];
    while buffer.len() < limit {
        let to_read = (limit - buffer.len()).min(chunk.len());
        match file.read(&mut chunk[..to_read]) {
            Ok(0) => return Ok(()),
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
        match file.read(&mut probe) {
            Ok(0) => return Ok(()),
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

fn read_if_present_into(path: &Path, buffer: &mut Vec<u8>) -> std::io::Result<CappedReadIfPresent> {
    match read_capped_into(path, MAX_CONVERSATION_RECORD_BYTES, buffer) {
        Ok(()) => Ok(CappedReadIfPresent::Present),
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
                match read_capped_into(path, MAX_CONVERSATION_RECORD_BYTES, buffer) {
                    Ok(()) => return Ok(CappedReadIfPresent::Present),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationSummaryFile {
    #[serde(default)]
    version: Option<u64>,
    conversation: ConversationSummaryRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationSummaryRecord {
    summary: ConversationSummary,
    #[serde(rename = "messages")]
    _messages: serde::de::IgnoredAny,
}

fn decode_conversation_summary(bytes: &[u8]) -> AppResult<ConversationSummary> {
    match serde_json::from_slice::<ConversationSummaryFile>(bytes) {
        Ok(file) if file.version == Some(u64::from(DATA_SCHEMA_VERSION)) => {
            Ok(file.conversation.summary)
        }
        Ok(_) => {
            decode_versioned_json::<serde::de::IgnoredAny>(bytes, "conversation")?;
            Err(AppError::new(
                crate::error::codes::INVALID_DATA,
                "conversation has no valid version",
            ))
        }
        Err(error) => {
            decode_versioned_json::<serde::de::IgnoredAny>(bytes, "conversation")?;
            Err(error.into())
        }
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
    let mut read_buf = Vec::new();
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
        match read_if_present_into(&path, &mut read_buf)? {
            CappedReadIfPresent::Present => {}
            CappedReadIfPresent::Missing => continue,
            CappedReadIfPresent::TooLarge { read_bytes } => {
                oversized.push(OversizedConversationRecord { path, read_bytes });
                continue;
            }
        }
        match decode_conversation_summary(&read_buf) {
            Ok(summary) if summary.id == id => summaries.push(Arc::new(summary)),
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
) -> AppResult<Vec<Arc<ConversationSummary>>> {
    let mut recovered = Vec::new();
    for record in corrupt {
        if let Some(id) = record
            .path
            .file_stem()
            .and_then(|value| value.to_str())
            .filter(|id| validate_conversation_id(id).is_ok())
        {
            let backup_path = record.path.with_file_name(format!("{id}.json.bak"));
            let mut backup_bytes = Vec::new();
            if let Ok(CappedReadIfPresent::Present) =
                read_if_present_into(&backup_path, &mut backup_bytes)
            {
                match decode_versioned_json::<ConversationFile>(&backup_bytes, "conversation") {
                    Ok(file) if file.conversation.summary.id == id => {
                        match crate::state::quarantine(&record.path) {
                            Ok(quarantined) => {
                                match crate::files::atomic::write_atomic(
                                    &record.path,
                                    &backup_bytes,
                                ) {
                                    Ok(()) => {
                                        recovered.push(Arc::new(file.conversation.summary));
                                        push_recovery_notice(
                                            notices,
                                            "conversation record",
                                            "restored-backup",
                                            &record.path,
                                            format!(
                                                "Restored conversation {id} from a validated backup"
                                            ),
                                        );
                                    }
                                    Err(restore_error) => {
                                        log::warn!(
                                            "Could not restore conversation {id} from {}: {restore_error}",
                                            backup_path.display()
                                        );
                                        push_recovery_notice(
                                            notices,
                                            "conversation record",
                                            "quarantined",
                                            &quarantined,
                                            format!(
                                                "Isolated damaged conversation record ({}); backup restore failed: {restore_error}",
                                                record.reason
                                            ),
                                        );
                                    }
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
                        continue;
                    }
                    Err(error) if error.code == crate::error::codes::UNSUPPORTED_DATA_VERSION => {
                        return Err(error);
                    }
                    Ok(_) | Err(_) => {}
                }
            }
        }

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
    Ok(recovered)
}

pub(super) fn scan_conversation_records(
    root: &Path,
    notices: &RecoveryNotices,
) -> AppResult<Vec<Arc<ConversationSummary>>> {
    let mut outcome = scan_conversation_records_raw(root)?;
    record_oversized_notices(&outcome.oversized, notices);
    let recovered = quarantine_corrupt_records(&outcome.corrupt, notices)?;
    for summary in recovered {
        upsert_summary_into(&mut outcome.summaries, summary);
    }
    Ok(outcome.summaries)
}

pub(super) fn summaries_match(
    left: &[Arc<ConversationSummary>],
    right: &[Arc<ConversationSummary>],
) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let left_map = left
        .iter()
        .map(|summary| (summary.id.as_str(), summary.as_ref()))
        .collect::<HashMap<_, _>>();
    if left_map.len() != right.len() {
        return false;
    }
    right
        .iter()
        .all(|summary| left_map.get(summary.id.as_str()).copied() == Some(summary.as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_sample_conversation(
        id: &str,
        updated_at: u64,
        message_count: usize,
        payload_bytes: usize,
    ) -> ConversationFile {
        let messages = (0..message_count)
            .map(|idx| ConversationMessage {
                role: if idx % 2 == 0 {
                    ChatRole::User
                } else {
                    ChatRole::Assistant
                },
                content: format!("msg-{idx}-{}", "x".repeat(payload_bytes)),
                attachments: if idx == 0 {
                    Some(vec![ConversationAttachment {
                        name: "doc.txt".to_owned(),
                        path: "/tmp/doc.txt".to_owned(),
                    }])
                } else {
                    None
                },
                tool_calls: None,
                timestamp: Some(1_700_000_000 + idx as u64),
                cache_usage: None,
                provider_id: None,
                model: None,
            })
            .collect();
        ConversationFile {
            version: DATA_SCHEMA_VERSION,
            conversation: ConversationRecord {
                summary: ConversationSummary {
                    id: id.to_owned(),
                    title: format!("Title for {id}"),
                    source: ConversationSource::Codex,
                    created_at: 1_000,
                    updated_at,
                    message_count,
                    imported_message_count: message_count,
                    source_thread_id: Some("thread-1".to_owned()),
                    project_path: Some("/workspace/project".to_owned()),
                    original_provider: Some("openai".to_owned()),
                    original_model: Some("gpt-5".to_owned()),
                    archived: false,
                    source_size: 4096,
                    source_modified_at: 2_000,
                },
                messages,
            },
        }
    }

    #[test]
    fn decode_conversation_summary_matches_full_conversation_file() {
        let file = make_sample_conversation("conv-valid", 500, 12, 256);
        let bytes = serde_json::to_vec(&file).unwrap();

        let full = decode_versioned_json::<ConversationFile>(&bytes, "conversation").unwrap();
        let fast = decode_conversation_summary(&bytes).unwrap();

        assert_eq!(
            serde_json::to_value(&fast).unwrap(),
            serde_json::to_value(&full.conversation.summary).unwrap()
        );
    }

    #[test]
    fn scan_classifies_corrupt_json_and_missing_messages_as_corrupt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        fs::write(root.join("corrupt-syntax.json"), b"{ not valid json").unwrap();
        fs::write(
            root.join("missing-messages.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": DATA_SCHEMA_VERSION,
                "conversation": {
                    "summary": {
                        "id": "missing-messages",
                        "title": "No messages field",
                        "source": "native",
                        "createdAt": 1,
                        "updatedAt": 2,
                        "messageCount": 0
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let outcome = scan_conversation_records_raw(root).unwrap();
        assert!(outcome.summaries.is_empty());
        assert!(outcome.oversized.is_empty());
        assert_eq!(outcome.corrupt.len(), 2);
    }

    #[test]
    fn scan_returns_unsupported_data_version_even_when_future_schema_changes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        // Future version (99) with completely different schema (no `conversation` field).
        fs::write(
            root.join("future-conv.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": 99,
                "payload": {
                    "id": "future-conv",
                    "entries": []
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let error = scan_conversation_records_raw(root)
            .err()
            .expect("expected UNSUPPORTED_DATA_VERSION error");
        assert_eq!(error.code, crate::error::codes::UNSUPPORTED_DATA_VERSION);
    }

    #[test]
    fn scan_classifies_mismatched_summary_id_as_corrupt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let record = make_sample_conversation("different-id", 100, 2, 32);
        fs::write(
            root.join("expected-id.json"),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();

        let outcome = scan_conversation_records_raw(root).unwrap();
        assert!(outcome.summaries.is_empty());
        assert!(outcome.oversized.is_empty());
        assert_eq!(outcome.corrupt.len(), 1);
        assert!(outcome.corrupt[0]
            .reason
            .contains("Conversation id does not match its file name"));
    }

    #[test]
    fn scan_handles_oversized_files_and_reuses_buffer_across_varying_sizes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let large = make_sample_conversation("conv-large", 300, 40, 4096);
        let medium = make_sample_conversation("conv-medium", 200, 5, 128);
        let small = make_sample_conversation("conv-small", 100, 1, 4);

        let large_path = root.join("conv-large.json");
        let medium_path = root.join("conv-medium.json");
        let small_path = root.join("conv-small.json");
        let oversized_path = root.join("conv-oversized.json");

        fs::write(&large_path, serde_json::to_vec(&large).unwrap()).unwrap();
        fs::write(&medium_path, serde_json::to_vec(&medium).unwrap()).unwrap();
        fs::write(&small_path, serde_json::to_vec(&small).unwrap()).unwrap();

        // Create an oversized file (MAX_CONVERSATION_RECORD_BYTES + 1 bytes).
        {
            let mut f = File::create(&oversized_path).unwrap();
            f.set_len((MAX_CONVERSATION_RECORD_BYTES + 1) as u64)
                .unwrap();
            f.flush().unwrap();
        }

        // Explicitly verify read_capped_into reuses capacity without stale trailing bytes
        // when reading large -> small -> oversized -> small in sequence.
        let mut buf = Vec::new();
        assert!(read_capped_into(&large_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf).is_ok());
        let large_cap = buf.capacity();
        let large_len = buf.len();
        assert!(large_len > 100_000);

        assert!(read_capped_into(&small_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf).is_ok());
        assert!(buf.len() < large_len);
        assert_eq!(buf.capacity(), large_cap);
        assert_eq!(decode_conversation_summary(&buf).unwrap().id, "conv-small");

        assert!(matches!(
            read_capped_into(&oversized_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf),
            Err(CappedReadError::TooLarge { read_bytes })
                if read_bytes == MAX_CONVERSATION_RECORD_BYTES + 1
        ));

        assert!(read_capped_into(&medium_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf).is_ok());
        assert_eq!(decode_conversation_summary(&buf).unwrap().id, "conv-medium");

        // End-to-end directory scan.
        let outcome = scan_conversation_records_raw(root).unwrap();
        assert!(outcome.corrupt.is_empty());
        assert_eq!(outcome.oversized.len(), 1);
        assert_eq!(outcome.oversized[0].path, oversized_path);
        assert_eq!(
            outcome.oversized[0].read_bytes,
            MAX_CONVERSATION_RECORD_BYTES + 1
        );
        let ids: Vec<&str> = outcome.summaries.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["conv-large", "conv-medium", "conv-small"]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_sample_conversation(
        id: &str,
        updated_at: u64,
        message_count: usize,
        payload_bytes: usize,
    ) -> ConversationFile {
        let messages = (0..message_count)
            .map(|idx| ConversationMessage {
                role: if idx % 2 == 0 {
                    ChatRole::User
                } else {
                    ChatRole::Assistant
                },
                content: format!("msg-{idx}-{}", "x".repeat(payload_bytes)),
                attachments: if idx == 0 {
                    Some(vec![ConversationAttachment {
                        name: "doc.txt".to_owned(),
                        path: "/tmp/doc.txt".to_owned(),
                    }])
                } else {
                    None
                },
                timestamp: Some(1_700_000_000 + idx as u64),
            })
            .collect();
        ConversationFile {
            version: DATA_SCHEMA_VERSION,
            conversation: ConversationRecord {
                summary: ConversationSummary {
                    id: id.to_owned(),
                    title: format!("Title for {id}"),
                    source: ConversationSource::Codex,
                    created_at: 1_000,
                    updated_at,
                    message_count,
                    imported_message_count: message_count,
                    source_thread_id: Some("thread-1".to_owned()),
                    project_path: Some("/workspace/project".to_owned()),
                    original_provider: Some("openai".to_owned()),
                    original_model: Some("gpt-5".to_owned()),
                    archived: false,
                    source_size: 4096,
                    source_modified_at: 2_000,
                },
                messages,
            },
        }
    }

    #[test]
    fn decode_conversation_summary_matches_full_conversation_file() {
        let file = make_sample_conversation("conv-valid", 500, 12, 256);
        let bytes = serde_json::to_vec(&file).unwrap();

        let full = decode_versioned_json::<ConversationFile>(&bytes, "conversation").unwrap();
        let fast = decode_conversation_summary(&bytes).unwrap();

        assert_eq!(
            serde_json::to_value(&fast).unwrap(),
            serde_json::to_value(&full.conversation.summary).unwrap()
        );
    }

    #[test]
    fn scan_classifies_corrupt_json_and_missing_messages_as_corrupt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        fs::write(root.join("corrupt-syntax.json"), b"{ not valid json").unwrap();
        fs::write(
            root.join("missing-messages.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": DATA_SCHEMA_VERSION,
                "conversation": {
                    "summary": {
                        "id": "missing-messages",
                        "title": "No messages field",
                        "source": "native",
                        "createdAt": 1,
                        "updatedAt": 2,
                        "messageCount": 0
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let outcome = scan_conversation_records_raw(root).unwrap();
        assert!(outcome.summaries.is_empty());
        assert!(outcome.oversized.is_empty());
        assert_eq!(outcome.corrupt.len(), 2);
    }

    #[test]
    fn scan_returns_unsupported_data_version_even_when_future_schema_changes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        // Future version (99) with completely different schema (no `conversation` field).
        fs::write(
            root.join("future-conv.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": 99,
                "payload": {
                    "id": "future-conv",
                    "entries": []
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let error = scan_conversation_records_raw(root)
            .err()
            .expect("expected UNSUPPORTED_DATA_VERSION error");
        assert_eq!(error.code, crate::error::codes::UNSUPPORTED_DATA_VERSION);
    }

    #[test]
    fn scan_classifies_mismatched_summary_id_as_corrupt() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let record = make_sample_conversation("different-id", 100, 2, 32);
        fs::write(
            root.join("expected-id.json"),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();

        let outcome = scan_conversation_records_raw(root).unwrap();
        assert!(outcome.summaries.is_empty());
        assert!(outcome.oversized.is_empty());
        assert_eq!(outcome.corrupt.len(), 1);
        assert!(outcome.corrupt[0]
            .reason
            .contains("Conversation id does not match its file name"));
    }

    #[test]
    fn scan_handles_oversized_files_and_reuses_buffer_across_varying_sizes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let large = make_sample_conversation("conv-large", 300, 40, 4096);
        let medium = make_sample_conversation("conv-medium", 200, 5, 128);
        let small = make_sample_conversation("conv-small", 100, 1, 4);

        let large_path = root.join("conv-large.json");
        let medium_path = root.join("conv-medium.json");
        let small_path = root.join("conv-small.json");
        let oversized_path = root.join("conv-oversized.json");

        fs::write(&large_path, serde_json::to_vec(&large).unwrap()).unwrap();
        fs::write(&medium_path, serde_json::to_vec(&medium).unwrap()).unwrap();
        fs::write(&small_path, serde_json::to_vec(&small).unwrap()).unwrap();

        // Create an oversized file (MAX_CONVERSATION_RECORD_BYTES + 1 bytes).
        {
            let mut f = File::create(&oversized_path).unwrap();
            f.set_len((MAX_CONVERSATION_RECORD_BYTES + 1) as u64)
                .unwrap();
            f.flush().unwrap();
        }

        // Explicitly verify read_capped_into reuses capacity without stale trailing bytes
        // when reading large -> small -> oversized -> small in sequence.
        let mut buf = Vec::new();
        assert!(read_capped_into(&large_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf).is_ok());
        let large_cap = buf.capacity();
        let large_len = buf.len();
        assert!(large_len > 100_000);

        assert!(read_capped_into(&small_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf).is_ok());
        assert!(buf.len() < large_len);
        assert_eq!(buf.capacity(), large_cap);
        assert_eq!(decode_conversation_summary(&buf).unwrap().id, "conv-small");

        assert!(matches!(
            read_capped_into(&oversized_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf),
            Err(CappedReadError::TooLarge { read_bytes })
                if read_bytes == MAX_CONVERSATION_RECORD_BYTES + 1
        ));

        assert!(read_capped_into(&medium_path, MAX_CONVERSATION_RECORD_BYTES, &mut buf).is_ok());
        assert_eq!(decode_conversation_summary(&buf).unwrap().id, "conv-medium");

        // End-to-end directory scan.
        let outcome = scan_conversation_records_raw(root).unwrap();
        assert!(outcome.corrupt.is_empty());
        assert_eq!(outcome.oversized.len(), 1);
        assert_eq!(outcome.oversized[0].path, oversized_path);
        assert_eq!(
            outcome.oversized[0].read_bytes,
            MAX_CONVERSATION_RECORD_BYTES + 1
        );
        let ids: Vec<&str> = outcome.summaries.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["conv-large", "conv-medium", "conv-small"]);
    }
}
