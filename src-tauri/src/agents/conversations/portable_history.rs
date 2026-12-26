use super::*;

pub(super) fn parse_codex_rollout(
    path: &Path,
    archived: bool,
    title_index: &HashMap<String, String>,
) -> AppResult<ConversationRecord> {
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    let modified_at = metadata
        .modified()
        .ok()
        .map(system_time_millis)
        .unwrap_or_else(unix_millis);
    let created_at = metadata
        .created()
        .ok()
        .map(system_time_millis)
        .unwrap_or(modified_at);
    let mut reader = BufReader::new(file);
    let mut thread_id = codex_thread_id_from_path(path);
    let mut project_path = None;
    let mut original_provider = None;
    let mut original_model = None;
    let mut candidates = Vec::new();
    let mut buf = Vec::new();
    let mut ordinal = 0usize;

    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error.into()),
        }
        let current_ordinal = ordinal;
        ordinal += 1;
        let value = match serde_json::from_slice::<Value>(&buf) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let record_type = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let payload = value.get("payload").unwrap_or(&Value::Null);
        match record_type {
            "session_meta" => {
                if thread_id.is_none() {
                    if let Some(id) = payload.get("id").and_then(Value::as_str) {
                        if Uuid::parse_str(id).is_ok() {
                            thread_id = Some(id.to_owned());
                        }
                    }
                }
                project_path = non_empty_string(payload.get("cwd")).or(project_path);
                original_provider =
                    non_empty_string(payload.get("model_provider")).or(original_provider);
            }
            "turn_context" => {
                original_model = non_empty_string(payload.get("model")).or(original_model);
                original_provider =
                    non_empty_string(payload.get("model_provider")).or(original_provider);
            }
            "response_item" => {
                if let Some(message) = response_item_message(payload) {
                    candidates.push(MessageCandidate {
                        ordinal: current_ordinal,
                        priority: 0,
                        message,
                    });
                }
            }
            "event_msg" => {
                if let Some(message) = event_message(payload) {
                    candidates.push(MessageCandidate {
                        ordinal: current_ordinal,
                        priority: 1,
                        message,
                    });
                }
            }
            _ => {}
        }
    }

    let id = thread_id.ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_CODEX_SESSION,
            "Codex session did not contain a valid thread id",
        )
    })?;
    candidates.sort_by_key(|candidate| (candidate.ordinal, candidate.priority));
    let response_candidates: Vec<(usize, ChatRole, &str)> = candidates
        .iter()
        .filter(|candidate| candidate.priority == 0)
        .map(|candidate| {
            (
                candidate.ordinal,
                candidate.message.role,
                candidate.message.content.trim(),
            )
        })
        .collect();
    let mut kept_indices: Vec<usize> = Vec::with_capacity(candidates.len());
    let mut last_kept: Option<(ChatRole, &str)> = None;
    for (index, candidate) in candidates.iter().enumerate() {
        let content = candidate.message.content.trim();
        if content.is_empty()
            || (candidate.message.role == ChatRole::User && is_internal_user_context(content))
        {
            continue;
        }
        if candidate.priority == 1 {
            let lo = candidate.ordinal.saturating_sub(4);
            let hi = candidate.ordinal.saturating_add(4);
            let start = response_candidates.partition_point(|(ord, _, _)| *ord < lo);
            let end = response_candidates.partition_point(|(ord, _, _)| *ord <= hi);
            if response_candidates[start..end]
                .iter()
                .any(|(_, role, response)| {
                    *role == candidate.message.role && portable_content_matches(response, content)
                })
            {
                continue;
            }
        }
        if last_kept
            .is_some_and(|(role, previous)| role == candidate.message.role && previous == content)
        {
            continue;
        }
        last_kept = Some((candidate.message.role, content));
        kept_indices.push(index);
    }
    let mut messages: Vec<ConversationMessage> = Vec::with_capacity(kept_indices.len());
    let mut kept_iter = kept_indices.into_iter().peekable();
    for (index, mut candidate) in candidates.into_iter().enumerate() {
        if kept_iter.peek() == Some(&index) {
            kept_iter.next();
            let trimmed = candidate.message.content.trim();
            if trimmed.len() != candidate.message.content.len() {
                candidate.message.content = trimmed.to_owned();
            }
            messages.push(candidate.message);
        }
    }

    let title = title_index
        .get(&id)
        .map(|title| truncate_title(title))
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| derive_title(&messages));
    let summary = ConversationSummary {
        id: id.clone(),
        title,
        source: ConversationSource::Codex,
        created_at,
        updated_at: modified_at.max(created_at),
        message_count: messages.len(),
        imported_message_count: messages.len(),
        source_thread_id: Some(id),
        project_path,
        original_provider,
        original_model,
        archived,
        source_size: metadata.len(),
        source_modified_at: modified_at,
    };
    Ok(ConversationRecord { summary, messages })
}

fn portable_content_matches(left: &str, right: &str) -> bool {
    let left = left.trim();
    let right = right.trim();
    left == right
        || left
            .strip_prefix(right)
            .is_some_and(|suffix| suffix.trim_start().starts_with("[1 image attachment"))
        || right
            .strip_prefix(left)
            .is_some_and(|suffix| suffix.trim_start().starts_with("[1 image attachment"))
}

fn response_item_message(payload: &Value) -> Option<ConversationMessage> {
    match payload.get("type").and_then(Value::as_str)? {
        "message" => {
            let role = parse_portable_role(payload.get("role")?.as_str()?)?;
            let content = extract_content(payload.get("content")?);
            (!content.trim().is_empty()).then_some(ConversationMessage {
                attachments: None,
                role,
                content,
                timestamp: None,
            })
        }
        "agent_message" => {
            let content = extract_content(payload.get("content")?);
            (!content.trim().is_empty()).then_some(ConversationMessage {
                attachments: None,
                role: ChatRole::Assistant,
                content,
                timestamp: None,
            })
        }
        _ => None,
    }
}

fn event_message(payload: &Value) -> Option<ConversationMessage> {
    let role = match payload.get("type").and_then(Value::as_str)? {
        "user_message" => ChatRole::User,
        "agent_message" => ChatRole::Assistant,
        _ => return None,
    };
    let content = payload.get("message").and_then(Value::as_str)?.to_owned();
    (!content.trim().is_empty()).then_some(ConversationMessage {
        attachments: None,
        role,
        content,
        timestamp: None,
    })
}

fn extract_content(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_owned();
    }
    let Some(parts) = value.as_array() else {
        return String::new();
    };
    let mut output = Vec::new();
    let mut omitted_images = 0usize;
    for part in parts {
        if let Some(text) = part.get("text").and_then(Value::as_str) {
            if !text.trim().is_empty() {
                output.push(text.to_owned());
            }
        } else if part.get("type").and_then(Value::as_str) == Some("input_image") {
            omitted_images += 1;
        }
    }
    if omitted_images > 0 {
        output.push(format!(
            "[{} image attachment{} from the original Codex conversation]",
            omitted_images,
            if omitted_images == 1 { "" } else { "s" }
        ));
    }
    output.join("\n\n")
}

fn parse_portable_role(value: &str) -> Option<ChatRole> {
    match value {
        "user" => Some(ChatRole::User),
        "assistant" => Some(ChatRole::Assistant),
        "system" => Some(ChatRole::System),
        _ => None,
    }
}

fn is_internal_user_context(value: &str) -> bool {
    let trimmed = value.trim();
    trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<permissions instructions>")
        || trimmed.starts_with("<collaboration_mode>")
}

pub(super) fn read_codex_title_index(path: &Path) -> HashMap<String, String> {
    let Ok(file) = File::open(path) else {
        return HashMap::new();
    };
    let mut reader = BufReader::new(file);
    let mut titles = HashMap::new();
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(value) = serde_json::from_slice::<Value>(&buf) else {
            continue;
        };
        let Some(id) = value.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(title) = value.get("thread_name").and_then(Value::as_str) else {
            continue;
        };
        if Uuid::parse_str(id).is_ok() && !title.trim().is_empty() {
            titles.insert(id.to_owned(), title.trim().to_owned());
        }
    }
    titles
}

pub(super) fn collect_jsonl_files(
    path: &Path,
    archived: bool,
    output: &mut Vec<CodexSource>,
) -> AppResult<()> {
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            collect_jsonl_files(&entry.path(), archived, output)?;
        } else if file_type.is_file()
            && entry
                .path()
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("jsonl"))
        {
            output.push(CodexSource {
                path: entry.path(),
                archived,
            });
        }
    }
    Ok(())
}

pub(super) fn codex_thread_id_from_path(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let candidate = stem.get(stem.len().checked_sub(36)?..)?;
    Uuid::try_parse(candidate).map(|id| id.to_string()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const TEST_THREAD_ID: &str = "019dd33c-0a04-7843-9b8e-26a7040aeb63";

    fn write_rollout(dir: &Path, lines: &[String]) -> PathBuf {
        let path = dir.join(format!(
            "rollout-2026-04-28T16-37-00-{TEST_THREAD_ID}.jsonl"
        ));
        let mut file = File::create(&path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
        path
    }

    fn response_msg_line(role: &str, text: &str) -> String {
        serde_json::json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": role,
                "content": [{ "type": "input_text", "text": text }]
            }
        })
        .to_string()
    }

    fn response_image_msg_line(role: &str, text: &str) -> String {
        serde_json::json!({
            "type": "response_item",
            "payload": {
                "type": "message",
                "role": role,
                "content": [
                    { "type": "input_text", "text": text },
                    { "type": "input_image", "image_url": "data:image/png;base64,abc" }
                ]
            }
        })
        .to_string()
    }

    fn event_msg_line(event_type: &str, message: &str) -> String {
        serde_json::json!({
            "type": "event_msg",
            "payload": {
                "type": event_type,
                "message": message
            }
        })
        .to_string()
    }

    fn baseline_parse_codex_rollout(
        path: &Path,
        archived: bool,
        title_index: &HashMap<String, String>,
    ) -> AppResult<ConversationRecord> {
        let file = File::open(path)?;
        let metadata = file.metadata()?;
        let modified_at = metadata
            .modified()
            .ok()
            .map(system_time_millis)
            .unwrap_or_else(unix_millis);
        let created_at = metadata
            .created()
            .ok()
            .map(system_time_millis)
            .unwrap_or(modified_at);
        let reader = BufReader::new(file);
        let mut thread_id = codex_thread_id_from_path(path);
        let mut project_path = None;
        let mut original_provider = None;
        let mut original_model = None;
        let mut candidates = Vec::new();

        for (ordinal, line) in reader.lines().enumerate() {
            let line = match line {
                Ok(line) => line,
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => return Err(error.into()),
            };
            let value = match serde_json::from_str::<Value>(&line) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let record_type = value
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let payload = value.get("payload").unwrap_or(&Value::Null);
            match record_type {
                "session_meta" => {
                    if thread_id.is_none() {
                        if let Some(id) = payload.get("id").and_then(Value::as_str) {
                            if Uuid::parse_str(id).is_ok() {
                                thread_id = Some(id.to_owned());
                            }
                        }
                    }
                    project_path = non_empty_string(payload.get("cwd")).or(project_path);
                    original_provider =
                        non_empty_string(payload.get("model_provider")).or(original_provider);
                }
                "turn_context" => {
                    original_model = non_empty_string(payload.get("model")).or(original_model);
                    original_provider =
                        non_empty_string(payload.get("model_provider")).or(original_provider);
                }
                "response_item" => {
                    if let Some(message) = response_item_message(payload) {
                        candidates.push(MessageCandidate {
                            ordinal,
                            priority: 0,
                            message,
                        });
                    }
                }
                "event_msg" => {
                    if let Some(message) = event_message(payload) {
                        candidates.push(MessageCandidate {
                            ordinal,
                            priority: 1,
                            message,
                        });
                    }
                }
                _ => {}
            }
        }

        let id = thread_id.ok_or_else(|| {
            AppError::new(
                crate::error::codes::INVALID_CODEX_SESSION,
                "Codex session did not contain a valid thread id",
            )
        })?;
        candidates.sort_by_key(|candidate| (candidate.ordinal, candidate.priority));
        let response_candidates = candidates
            .iter()
            .filter(|candidate| candidate.priority == 0)
            .map(|candidate| {
                (
                    candidate.ordinal,
                    candidate.message.role,
                    candidate.message.content.trim().to_owned(),
                )
            })
            .collect::<Vec<_>>();
        let mut messages: Vec<ConversationMessage> = Vec::new();
        for candidate in candidates {
            let content = candidate.message.content.trim().to_owned();
            if content.is_empty()
                || (candidate.message.role == ChatRole::User && is_internal_user_context(&content))
            {
                continue;
            }
            if candidate.priority == 1
                && response_candidates.iter().any(|(ordinal, role, response)| {
                    ordinal.abs_diff(candidate.ordinal) <= 4
                        && *role == candidate.message.role
                        && portable_content_matches(response, &content)
                })
            {
                continue;
            }
            if messages.last().is_some_and(|previous| {
                previous.role == candidate.message.role && previous.content.trim() == content
            }) {
                continue;
            }
            let mut message = candidate.message;
            message.content = content;
            messages.push(message);
        }

        let title = title_index
            .get(&id)
            .map(|title| truncate_title(title))
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| derive_title(&messages));
        let summary = ConversationSummary {
            id: id.clone(),
            title,
            source: ConversationSource::Codex,
            created_at,
            updated_at: modified_at.max(created_at),
            message_count: messages.len(),
            imported_message_count: messages.len(),
            source_thread_id: Some(id),
            project_path,
            original_provider,
            original_model,
            archived,
            source_size: metadata.len(),
            source_modified_at: modified_at,
        };
        Ok(ConversationRecord { summary, messages })
    }

    fn assert_record_parity(actual: &ConversationRecord, expected: &ConversationRecord) {
        assert_eq!(actual.summary.id, expected.summary.id);
        assert_eq!(actual.summary.title, expected.summary.title);
        assert_eq!(actual.summary.message_count, expected.summary.message_count);
        assert_eq!(
            actual.summary.imported_message_count,
            expected.summary.imported_message_count
        );
        assert_eq!(actual.summary.project_path, expected.summary.project_path);
        assert_eq!(
            actual.summary.original_provider,
            expected.summary.original_provider
        );
        assert_eq!(
            actual.summary.original_model,
            expected.summary.original_model
        );
        assert_eq!(actual.messages.len(), expected.messages.len());
        for (left, right) in actual.messages.iter().zip(expected.messages.iter()) {
            assert_eq!(left.role, right.role);
            assert_eq!(left.content, right.content);
            assert_eq!(left.timestamp, right.timestamp);
        }
    }

    #[test]
    fn dedup_respects_plus_minus_four_vs_five_ordinal_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        let filler = r#"{"type":"noop"}"#.to_owned();
        let lines = vec![
            event_msg_line("user_message", "edge-zero"),
            response_msg_line("assistant", "sep-a"),
            filler.clone(),
            filler.clone(),
            response_msg_line("user", "edge-zero"),
            event_msg_line("agent_message", "minus-five"),
            filler.clone(),
            response_msg_line("user", "sep-b"),
            filler.clone(),
            filler.clone(),
            response_msg_line("assistant", "minus-five"),
            filler.clone(),
            response_msg_line("user", "sep-c"),
            filler.clone(),
            event_msg_line("agent_message", "minus-five"),
            event_msg_line("agent_message", "minus-five"),
        ];
        let path = write_rollout(temp.path(), &lines);
        let actual = parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        let expected = baseline_parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        assert_record_parity(&actual, &expected);

        let contents: Vec<(ChatRole, &str)> = actual
            .messages
            .iter()
            .map(|m| (m.role, m.content.as_str()))
            .collect();
        assert_eq!(
            contents,
            vec![
                (ChatRole::Assistant, "sep-a"),
                (ChatRole::User, "edge-zero"),
                (ChatRole::Assistant, "minus-five"),
                (ChatRole::User, "sep-b"),
                (ChatRole::Assistant, "minus-five"),
                (ChatRole::User, "sep-c"),
                (ChatRole::Assistant, "minus-five"),
            ]
        );
    }

    #[test]
    fn dedup_handles_image_attachment_suffix_internal_context_and_whitespace() {
        let temp = tempfile::tempdir().unwrap();
        let lines = vec![
            response_msg_line(
                "user",
                "  <environment_context>hidden</environment_context>  ",
            ),
            response_msg_line(
                "user",
                "<permissions instructions>hidden</permissions instructions>",
            ),
            response_msg_line("user", "<collaboration_mode>hidden</collaboration_mode>"),
            event_msg_line("user_message", "  Inspect chart  "),
            response_image_msg_line("user", "Inspect chart"),
            response_msg_line("assistant", "  Already padded reply\n  "),
            response_msg_line("assistant", "Already padded reply"),
            response_msg_line("user", "Unpadded message"),
            "not valid json".to_owned(),
            event_msg_line("agent_message", "   \t  "),
            event_msg_line("agent_message", "\nFinal answer\r\n"),
        ];
        let path = write_rollout(temp.path(), &lines);
        let actual = parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        let expected = baseline_parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        assert_record_parity(&actual, &expected);

        let contents: Vec<(ChatRole, &str)> = actual
            .messages
            .iter()
            .map(|m| (m.role, m.content.as_str()))
            .collect();
        assert_eq!(
            contents,
            vec![
                (
                    ChatRole::User,
                    "Inspect chart\n\n[1 image attachment from the original Codex conversation]"
                ),
                (ChatRole::Assistant, "Already padded reply"),
                (ChatRole::User, "Unpadded message"),
                (ChatRole::Assistant, "Final answer"),
            ]
        );
    }

    #[test]
    fn mixed_8000_line_rollout_matches_baseline_parity() {
        let temp = tempfile::tempdir().unwrap();
        let mut lines = Vec::with_capacity(8_000);
        for group in 0..2_000usize {
            let role = if group % 2 == 0 { "user" } else { "assistant" };
            let event_type = if group % 2 == 0 {
                "user_message"
            } else {
                "agent_message"
            };
            let shared = format!("  shared-turn-{group}  ");
            lines.push(response_msg_line(role, &shared));
            lines.push(event_msg_line(event_type, &format!("shared-turn-{group}")));
            lines.push(response_msg_line(role, &format!("resp-only-{group}")));
            lines.push(event_msg_line(event_type, &format!("event-only-{group}")));
        }
        assert_eq!(lines.len(), 8_000);

        let path = write_rollout(temp.path(), &lines);
        let actual = parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        let expected = baseline_parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        assert_eq!(actual.messages.len(), 6_000);
        assert_record_parity(&actual, &expected);
    }

    #[test]
    fn parse_codex_rollout_skips_trailing_incomplete_utf8_without_newline() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(format!(
            "rollout-2026-04-28T16-37-00-{TEST_THREAD_ID}.jsonl"
        ));
        let mut file = File::create(&path).unwrap();
        writeln!(file, "{}", response_msg_line("user", "First turn")).unwrap();
        writeln!(file, "{}", response_msg_line("assistant", "Second turn")).unwrap();
        // Simulate a crash mid-character in a multi-byte UTF-8 sequence with no trailing newline.
        file.write_all(
            b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"\xE4\xB8",
        )
        .unwrap();
        drop(file);

        let record = parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        let contents: Vec<(ChatRole, &str)> = record
            .messages
            .iter()
            .map(|m| (m.role, m.content.as_str()))
            .collect();
        assert_eq!(
            contents,
            vec![
                (ChatRole::User, "First turn"),
                (ChatRole::Assistant, "Second turn"),
            ]
        );
    }

    #[test]
    fn parse_codex_rollout_skips_mid_file_invalid_utf8_lines() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(format!(
            "rollout-2026-04-28T16-37-00-{TEST_THREAD_ID}.jsonl"
        ));
        let mut file = File::create(&path).unwrap();
        writeln!(file, "{}", response_msg_line("user", "Before corruption")).unwrap();
        // Valid-looking JSON prefix containing invalid UTF-8 bytes.
        file.write_all(
            b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"ok-\xFF\xFE\"}}\n",
        )
        .unwrap();
        // Raw invalid UTF-8 bytes.
        file.write_all(b"\x80\xC0\xE4\xB8\n").unwrap();
        writeln!(
            file,
            "{}",
            response_msg_line("assistant", "After corruption")
        )
        .unwrap();
        drop(file);

        let record = parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
        let contents: Vec<(ChatRole, &str)> = record
            .messages
            .iter()
            .map(|m| (m.role, m.content.as_str()))
            .collect();
        assert_eq!(
            contents,
            vec![
                (ChatRole::User, "Before corruption"),
                (ChatRole::Assistant, "After corruption"),
            ]
        );
    }

    #[test]
    fn read_codex_title_index_skips_invalid_utf8_and_recovers_later_titles() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session_index.jsonl");
        let id_first = "019dd33c-0a04-7843-9b8e-26a7040aeb63";
        let id_second = "019dd33c-0a04-7843-9b8e-26a7040aeb64";

        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({ "id": id_first, "thread_name": "First Title" })
        )
        .unwrap();
        // Damaged mid-file line with valid JSON prefix and invalid UTF-8 bytes.
        file.write_all(
            b"{\"id\":\"019dd33c-0a04-7843-9b8e-26a7040aeb65\",\"thread_name\":\"bad-\xE4\xB8\"}\n",
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({ "id": id_second, "thread_name": "  Second Title  " })
        )
        .unwrap();
        // Truncated final line without newline.
        file.write_all(
            b"{\"id\":\"019dd33c-0a04-7843-9b8e-26a7040aeb66\",\"thread_name\":\"\xF0\x9F",
        )
        .unwrap();
        drop(file);

        let titles = read_codex_title_index(&path);
        assert_eq!(titles.len(), 2);
        assert_eq!(
            titles.get(id_first).map(String::as_str),
            Some("First Title")
        );
        assert_eq!(
            titles.get(id_second).map(String::as_str),
            Some("Second Title")
        );
    }
}
