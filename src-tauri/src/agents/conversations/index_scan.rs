use super::*;

pub(super) fn scan_conversation_records(
    root: &Path,
    notices: &RecoveryNotices,
) -> AppResult<Vec<ConversationSummary>> {
    let mut summaries = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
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
        let data = fs::read(&path)?;
        match decode_versioned_json::<ConversationFile>(&data, "conversation") {
            Ok(file) if file.conversation.summary.id == id => {
                summaries.push(file.conversation.summary)
            }
            Ok(_) => push_recovery_notice(
                notices,
                "conversation record",
                "record-corrupt",
                &path,
                "Conversation id does not match its file name",
            ),
            Err(error) if error.code == "unsupported-data-version" => return Err(error),
            Err(error) => push_recovery_notice(
                notices,
                "conversation record",
                "record-corrupt",
                &path,
                format!("Skipped a damaged conversation record: {error}"),
            ),
        }
    }
    sort_summaries(&mut summaries);
    Ok(summaries)
}

pub(super) fn summaries_match(left: &[ConversationSummary], right: &[ConversationSummary]) -> bool {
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
