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
    let mut titles = HashMap::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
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
