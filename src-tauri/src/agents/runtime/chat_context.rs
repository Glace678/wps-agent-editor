use super::*;

const PORTABLE_CONTINUATION_MARKER: &str = "This is a portable continuation of a longer saved conversation. The host retained the original request and the most recent context while omitting older messages to stay compatible with external model limits. Continue the current task from the retained context. Do not claim to remember omitted details; ask for a specific missing detail only when it is essential.";
const PORTABLE_LOW_WATERMARK_NUM: usize = 65;
const PORTABLE_LOW_WATERMARK_DEN: usize = 100;
const MAX_ZERO_BUDGET_OMITTED_SUMMARY_CHARS: usize = 512;
const MAX_OMITTED_ATTACHMENT_NAME_CHARS: usize = 128;
pub(super) const MAX_BATCH_EDITS: usize = 64;
pub(super) const MAX_SET_CELLS: usize = 500;

fn sanitize_attachment_display_name(raw: &str) -> String {
    // Keep only the final path segment so embedded directory separators or OS
    // usernames in `attachment.name` can never leak into omitted summaries.
    let leaf = raw
        .rsplit(['/', '\\'])
        .find(|segment| !segment.trim().is_empty())
        .unwrap_or("")
        .trim();
    let cleaned: String = leaf
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_OMITTED_ATTACHMENT_NAME_CHARS)
        .collect();
    let display = if cleaned.is_empty() || matches!(cleaned.as_str(), "." | "..") {
        "attachment"
    } else {
        cleaned.as_str()
    };
    attachments::escape_xml(display)
}

fn format_zero_budget_omitted_attachments(
    attachments_list: &[crate::agents::models::AgentAttachment],
) -> String {
    if attachments_list.is_empty() {
        return String::new();
    }
    let count = attachments_list.len();
    let open = format!("<omitted_attachments count=\"{count}\">");
    let close = "</omitted_attachments>";
    let wrapper_chars = open.chars().count() + close.chars().count();
    let body_budget = MAX_ZERO_BUDGET_OMITTED_SUMMARY_CHARS.saturating_sub(wrapper_chars);
    let escaped_names: Vec<String> = attachments_list
        .iter()
        .map(|attachment| sanitize_attachment_display_name(&attachment.name))
        .collect();
    let full_list = escaped_names.join(", ");
    if full_list.chars().count() <= body_budget {
        return format!("{open}{full_list}{close}");
    }

    let mut body = String::new();
    let mut included = 0usize;
    for (index, escaped_name) in escaped_names.iter().enumerate() {
        let remaining_after = count - index - 1;
        let suffix = if remaining_after > 0 {
            format!(", +{remaining_after} more")
        } else {
            String::new()
        };
        let sep = if included > 0 { ", " } else { "" };
        let candidate_len = body.chars().count()
            + sep.chars().count()
            + escaped_name.chars().count()
            + suffix.chars().count();
        if candidate_len <= body_budget {
            body.push_str(sep);
            body.push_str(escaped_name);
            included += 1;
        } else {
            break;
        }
    }
    let omitted_from_list = count - included;
    if omitted_from_list > 0 {
        let suffix = if included > 0 {
            format!(", +{omitted_from_list} more")
        } else {
            format!("+{omitted_from_list} more")
        };
        body.push_str(&suffix);
    }
    format!("{open}{body}{close}")
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn build_provider_messages(
    runtime: &AgentRuntime,
    files: &FileServices,
    owner: &str,
    agent: &AgentConfig,
    messages: Vec<ChatMessage>,
    conversation_id: &str,
    delegation_protocol: Option<&str>,
    cancellation: &CancellationToken,
) -> AppResult<Vec<ProviderMessage>> {
    if cancellation.is_cancelled() {
        return Err(provider::cancelled_error());
    }
    // Keep `[DOCUMENT_PROTOCOL, agent.system_prompt]` byte-identical at the
    // very beginning of every turn (before any optional delegation roster or
    // synthesis directive) to maximize LLM prefix-cache reuse.
    let mut provider_messages = vec![ProviderMessage::new("system", DOCUMENT_PROTOCOL)];
    if !agent.system_prompt.trim().is_empty() {
        provider_messages.push(ProviderMessage::new("system", agent.system_prompt.clone()));
    }
    if let Some(protocol) = delegation_protocol {
        provider_messages.push(ProviderMessage::new("system", protocol));
    }
    // Allocate the shared 64 KiB attachment budget from newest to oldest so
    // the current user turn always gets priority over earlier history, while
    // writing provider messages back in their original chronological order.
    let mut attachment_budget = MAX_ATTACHMENT_CONTEXT_CHARS;
    let mut rendered_reversed = Vec::with_capacity(messages.len());
    for message in messages.into_iter().rev() {
        if cancellation.is_cancelled() {
            return Err(provider::cancelled_error());
        }
        let attachments_list = message.attachments.as_deref().unwrap_or(&[]);
        let context = if attachments_list.is_empty() {
            String::new()
        } else if attachment_budget == 0 {
            format_zero_budget_omitted_attachments(attachments_list)
        } else {
            let rendered = runtime
                .attachment_context(
                    owner,
                    conversation_id,
                    &message,
                    files,
                    attachment_budget,
                    cancellation,
                )
                .await?;
            attachment_budget = attachment_budget.saturating_sub(rendered.chars().count());
            if rendered.is_empty() {
                attachment_budget = 0;
                format_zero_budget_omitted_attachments(attachments_list)
            } else {
                rendered
            }
        };
        let content = if context.is_empty() {
            message.content
        } else if message.content.trim().is_empty() {
            context
        } else {
            format!("{}\n\n{}", message.content, context)
        };
        rendered_reversed.push(ProviderMessage::new(message.role.as_str(), content));
    }
    provider_messages.extend(rendered_reversed.into_iter().rev());
    Ok(provider_messages)
}

pub(super) fn validate_agent(agent: &AgentConfig) -> AppResult<()> {
    if agent.id.trim().is_empty() || agent.name.trim().is_empty() {
        return Err(AppError::invalid("Agent id and name are required"));
    }
    if agent.provider_id.trim().is_empty() {
        return Err(AppError::invalid("Agent provider id is required"));
    }
    if agent.model.trim().is_empty() {
        return Err(AppError::new(
            crate::error::codes::AGENT_MODEL_REQUIRED,
            format!("Agent {} requires an explicit model", agent.id),
        ));
    }
    if agent.system_prompt.chars().count() > MAX_SYSTEM_PROMPT_CHARS {
        return Err(AppError::new(
            crate::error::codes::REQUEST_TOO_LARGE,
            "Agent system prompt exceeded the 128 KiB character limit",
        ));
    }
    Ok(())
}

pub(super) fn validate_messages(messages: &[ChatMessage]) -> AppResult<()> {
    if messages.is_empty() || messages.len() > MAX_MESSAGES {
        return Err(AppError::invalid(format!(
            "Agent chat requires between 1 and {MAX_MESSAGES} messages"
        )));
    }
    let mut total = 0usize;
    for message in messages {
        let length = message.content.chars().count();
        if length > MAX_MESSAGE_CHARS {
            return Err(AppError::new(
                crate::error::codes::REQUEST_TOO_LARGE,
                "A chat message exceeded the 128 KiB character limit",
            ));
        }
        total = total.saturating_add(length);
        if total > MAX_REQUEST_CHARS {
            return Err(AppError::new(
                crate::error::codes::REQUEST_TOO_LARGE,
                "Agent chat history exceeded the 512 KiB character limit",
            ));
        }
    }
    Ok(())
}

fn has_attachments(message: &ChatMessage) -> bool {
    message
        .attachments
        .as_deref()
        .is_some_and(|items| !items.is_empty())
}

/// Bounds a conversation to portable context limits using deterministic
/// high/low watermark compaction.
///
/// Unlike a per-turn sliding window (which drops 1-2 messages on every turn and
/// invalidates the LLM prompt cache every turn), walking forward with a 100%
/// high watermark and 65% low watermark keeps the compaction boundary pinned at
/// the exact same message index across ~15-20 consecutive appended turns,
/// preserving byte-identical prefixes for OpenAI / Anthropic / Gemini / DeepSeek
/// prompt caching.
pub(super) fn portable_chat_context(messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
    let total_chars = messages
        .iter()
        .map(|message| message.content.chars().count())
        .sum::<usize>();
    let oversized_message = messages
        .iter()
        .any(|message| message.content.chars().count() > PORTABLE_MESSAGE_CHARS);
    if messages.len() <= PORTABLE_CONTEXT_MESSAGES
        && total_chars <= PORTABLE_CONTEXT_CHARS
        && !oversized_message
    {
        return messages;
    }

    let first_user = messages
        .iter()
        .enumerate()
        .find(|(_, message)| {
            message.role == ChatRole::User
                && (!message.content.trim().is_empty() || has_attachments(message))
        })
        .map(|(index, message)| {
            let mut message = message.clone();
            message.content = portable_message_text(&message.content, 16 * 1024);
            (index, message)
        });
    let marker = ChatMessage {
        role: ChatRole::System,
        content: PORTABLE_CONTINUATION_MARKER.to_owned(),
        attachments: None,
    };
    let marker_chars = marker.content.chars().count();
    let first_user_chars = first_user
        .as_ref()
        .map(|(_, message)| message.content.chars().count())
        .unwrap_or(0);
    let max_tail_msgs = PORTABLE_CONTEXT_MESSAGES.saturating_sub(2).max(1);
    let max_tail_chars = PORTABLE_CONTEXT_CHARS
        .saturating_sub(marker_chars)
        .saturating_sub(first_user_chars)
        .max(256);
    let low_tail_msgs = (max_tail_msgs * PORTABLE_LOW_WATERMARK_NUM / PORTABLE_LOW_WATERMARK_DEN)
        .max(1)
        .min(max_tail_msgs);
    let low_tail_chars = (max_tail_chars * PORTABLE_LOW_WATERMARK_NUM / PORTABLE_LOW_WATERMARK_DEN)
        .max(256)
        .min(max_tail_chars);

    let normalized: Vec<(usize, ChatMessage, usize)> = messages
        .into_iter()
        .enumerate()
        .filter_map(|(index, mut message)| {
            let trimmed = portable_message_text(&message.content, max_tail_chars);
            if trimmed.trim().is_empty() && !has_attachments(&message) {
                return None;
            }
            let chars = trimmed.chars().count();
            message.content = trimmed;
            Some((index, message, chars))
        })
        .collect();

    let mut window_start = 0usize;
    let mut window_chars = 0usize;
    let mut window_count = 0usize;
    for index in 0..normalized.len() {
        window_chars = window_chars.saturating_add(normalized[index].2);
        window_count += 1;
        if window_count > max_tail_msgs || window_chars > max_tail_chars {
            while window_start < index
                && (window_count > low_tail_msgs || window_chars > low_tail_chars)
            {
                window_chars = window_chars.saturating_sub(normalized[window_start].2);
                window_count = window_count.saturating_sub(1);
                window_start += 1;
            }
        }
    }

    let selected_with_index: Vec<(usize, ChatMessage)> = normalized
        .into_iter()
        .skip(window_start)
        .map(|(index, message, _)| (index, message))
        .collect();

    let mut selected: Vec<ChatMessage> = Vec::with_capacity(selected_with_index.len() + 1);
    if let Some((first_user_index, first_user_message)) = first_user {
        let already_retained = selected_with_index
            .iter()
            .any(|(index, _)| *index == first_user_index);
        if !already_retained {
            selected.push(first_user_message);
        }
    }
    selected.extend(selected_with_index.into_iter().map(|(_, message)| message));

    let mut portable = Vec::with_capacity(selected.len() + 1);
    portable.push(marker);
    portable.extend(selected);
    portable
}

pub(super) fn portable_message_text(value: &str, available: usize) -> String {
    let maximum = available.min(PORTABLE_MESSAGE_CHARS);
    let length = value.chars().count();
    if length <= maximum {
        return value.to_owned();
    }
    if maximum < 128 {
        return value.chars().take(maximum).collect();
    }
    let marker = "\n\n[… middle of this saved message omitted for model portability …]\n\n";
    let marker_length = marker.chars().count();
    let retained = maximum.saturating_sub(marker_length);
    let head = retained / 2;
    let tail = retained.saturating_sub(head);
    let prefix = value.chars().take(head).collect::<String>();
    let suffix = value
        .chars()
        .rev()
        .take(tail)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    format!("{prefix}{marker}{suffix}")
}

/// Locate a real tool fence: the opening ```` ```tool ```` must start a line
/// and the remainder of that line must be whitespace. This keeps prose such
/// as "explain the ```` ```tool ```` protocol" from being parsed as a tool
/// block (wps_06 C1).
fn find_tool_fence(haystack: &str) -> Option<usize> {
    let fence = "```tool";
    let mut search_from = 0;
    while let Some(relative) = haystack[search_from..].find(fence) {
        let start = search_from + relative;
        let at_line_start = start == 0 || haystack.as_bytes().get(start - 1) == Some(&b'\n');
        if at_line_start {
            let line_end = haystack[start..]
                .find('\n')
                .map(|offset| start + offset)
                .unwrap_or(haystack.len());
            if haystack[start + fence.len()..line_end].trim().is_empty() {
                return Some(start);
            }
        }
        search_from = start + fence.len();
    }
    None
}

/// Locate a real closing tool fence: ```` ``` ```` must start a line (index 0
/// or immediately preceded by `\n`), and the remainder of that line up to `\n`
/// or EOF may contain only horizontal whitespace or `\r`. This prevents
/// Markdown code fences embedded inside JSON string literals from prematurely
/// truncating a tool block.
fn find_closing_tool_fence(haystack: &str) -> Option<usize> {
    let fence = "```";
    let mut search_from = 0;
    while let Some(relative) = haystack[search_from..].find(fence) {
        let start = search_from + relative;
        let at_line_start = start == 0 || haystack.as_bytes().get(start - 1) == Some(&b'\n');
        if at_line_start {
            let line_end = haystack[start..]
                .find('\n')
                .map(|offset| start + offset)
                .unwrap_or(haystack.len());
            let trailing = &haystack[start + fence.len()..line_end];
            if trailing
                .bytes()
                .all(|byte| matches!(byte, b' ' | b'\t' | b'\r'))
            {
                return Some(start);
            }
        }
        search_from = start + fence.len();
    }
    None
}

pub(super) fn parse_tool_calls(content: &str) -> AppResult<Vec<ParsedToolCall>> {
    use std::collections::HashSet;
    let mut calls = Vec::new();
    let mut signatures: HashSet<String> = HashSet::new();
    let mut remaining = content;
    while let Some(start) = find_tool_fence(remaining) {
        // Skip the fence's own line; the JSON body starts after the newline.
        remaining = &remaining[start + "```tool".len()..];
        let line_end = remaining.find('\n').unwrap_or(remaining.len());
        remaining = &remaining[line_end..];
        let Some(end) = find_closing_tool_fence(remaining) else {
            // Unclosed fence — likely a forgotten closing line. Stop parsing
            // instead of failing the whole round (wps_06 C1).
            break;
        };
        let body = remaining[..end].trim();
        // Real tool blocks are JSON objects. Anything else is prose/example
        // text: skip the block and keep scanning.
        if !body.starts_with('{') {
            remaining = &remaining[end + 3..];
            continue;
        }
        let call = match serde_json::from_str::<ParsedToolCall>(body) {
            Ok(call) => call,
            // Malformed JSON must degrade to plain text, not kill the run.
            Err(_) => {
                remaining = &remaining[end + 3..];
                continue;
            }
        };
        if call.tool.trim().is_empty() {
            remaining = &remaining[end + 3..];
            continue;
        }
        // Idempotency key: a repeated identical (tool, args) call in the same
        // answer is executed only once (e.g. insert_text duplicated).
        let signature = format!(
            "{}:{}",
            call.tool,
            serde_json::to_string(&call.args).unwrap_or_default()
        );
        if signatures.insert(signature) {
            calls.push(call);
        }
        remaining = &remaining[end + 3..];
    }
    Ok(calls)
}

/// Remove genuine tool blocks from `content`, leaving ordinary prose (and
/// fences that do not open a valid tool block) intact. Used when the tool
/// round limit is reached so the streamed answer is still delivered (C2).
pub(super) fn strip_tool_blocks(content: &str) -> String {
    let mut result = String::with_capacity(content.len());
    let mut remaining = content;
    while let Some(start) = find_tool_fence(remaining) {
        result.push_str(&remaining[..start]);
        let after_fence = &remaining[start + "```tool".len()..];
        let line_end = after_fence.find('\n').unwrap_or(after_fence.len());
        let body_region = &after_fence[line_end..];
        if let Some(end) = find_closing_tool_fence(body_region) {
            let body = body_region[..end].trim();
            if body.starts_with('{')
                && serde_json::from_str::<ParsedToolCall>(body)
                    .is_ok_and(|call| !call.tool.trim().is_empty())
            {
                // Real tool block: drop it along with the rest of the closing
                // fence line (any trailing horizontal whitespace / `\r` and a
                // single `\n`).
                let closing_line_end = body_region[end + 3..]
                    .find('\n')
                    .map(|offset| end + 3 + offset + 1)
                    .unwrap_or(body_region.len());
                remaining = &body_region[closing_line_end..];
                continue;
            }
        }
        // Not a valid block: keep the fence text verbatim.
        result.push_str("```tool");
        remaining = after_fence;
    }
    result.push_str(remaining);
    result
}

pub(super) fn is_document_tool(tool: &str) -> bool {
    matches!(
        tool,
        "read_document"
            | "insert_text"
            | "append_paragraph"
            | "replace_text"
            | "format_text"
            | "edit_table"
            | "delete_block"
            | "batch_edits"
            | "set_cell_value"
            | "set_cells"
    )
}

fn normalize_batch_tool_name(raw: &str) -> Option<&'static str> {
    match raw {
        "read_document" | "readDocument" => Some("read_document"),
        "insert_text" | "insertText" => Some("insert_text"),
        "append_paragraph" | "appendParagraph" => Some("append_paragraph"),
        "replace_text" | "replaceText" => Some("replace_text"),
        "format_text" | "formatText" => Some("format_text"),
        "edit_table" | "editTable" => Some("edit_table"),
        "delete_block" | "deleteBlock" => Some("delete_block"),
        "batch_edits" | "batchEdits" => Some("batch_edits"),
        "set_cell_value" | "setCellValue" => Some("set_cell_value"),
        "set_cells" | "setCells" => Some("set_cells"),
        _ => None,
    }
}

fn copy_optional_u64(
    args: &Map<String, Value>,
    command: &mut Map<String, Value>,
    field: &str,
) -> AppResult<()> {
    if let Some(raw) = args.get(field) {
        if raw.is_null() {
            return Ok(());
        }
        let value = raw.as_u64().ok_or_else(|| {
            AppError::invalid(format!(
                "Tool argument {field} must be a non-negative integer"
            ))
        })?;
        command.insert(field.to_owned(), Value::from(value));
    }
    Ok(())
}

fn copy_optional_bool(
    args: &Map<String, Value>,
    command: &mut Map<String, Value>,
    field: &str,
) -> AppResult<()> {
    if let Some(raw) = args.get(field) {
        if raw.is_null() {
            return Ok(());
        }
        let value = raw
            .as_bool()
            .ok_or_else(|| AppError::invalid(format!("Tool argument {field} must be a boolean")))?;
        command.insert(field.to_owned(), Value::Bool(value));
    }
    Ok(())
}

fn copy_optional_string(
    args: &Map<String, Value>,
    command: &mut Map<String, Value>,
    field: &str,
) -> AppResult<()> {
    if let Some(raw) = args.get(field) {
        if raw.is_null() {
            return Ok(());
        }
        let value = raw
            .as_str()
            .ok_or_else(|| AppError::invalid(format!("Tool argument {field} must be a string")))?;
        if value.chars().count() > MAX_TOOL_ARGUMENT_CHARS {
            return Err(AppError::new(
                crate::error::codes::TOOL_ARGUMENT_TOO_LARGE,
                format!("Tool argument {field} exceeded the 64 KiB character limit"),
            ));
        }
        command.insert(field.to_owned(), Value::String(value.to_owned()));
    }
    Ok(())
}

fn copy_optional_format(
    args: &Map<String, Value>,
    command: &mut Map<String, Value>,
) -> AppResult<()> {
    if let Some(raw) = args.get("format") {
        if raw.is_null() {
            return Ok(());
        }
        let format = raw
            .as_str()
            .filter(|value| matches!(*value, "plain" | "markdown"))
            .ok_or_else(|| AppError::invalid("Tool argument format must be plain or markdown"))?;
        command.insert("format".to_owned(), Value::String(format.to_owned()));
    }
    Ok(())
}

fn validate_cell_scalar(value: &Value) -> AppResult<()> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
        Value::String(text) => {
            if text.chars().count() > MAX_TOOL_ARGUMENT_CHARS {
                return Err(AppError::new(
                    crate::error::codes::TOOL_ARGUMENT_TOO_LARGE,
                    "Tool argument value exceeded the 64 KiB character limit",
                ));
            }
            Ok(())
        }
        _ => Err(AppError::invalid(
            "Cell value must be a string, number, boolean, or null",
        )),
    }
}

fn resolve_batch_sub_edit_tool(entry: &Map<String, Value>) -> AppResult<&'static str> {
    let raw_name = match (entry.get("action"), entry.get("tool")) {
        (Some(action), Some(tool)) => {
            let action_str = action.as_str().ok_or_else(|| {
                AppError::invalid("Each entry in batch_edits.edits must have a string action")
            })?;
            let tool_str = tool.as_str().ok_or_else(|| {
                AppError::invalid("Each entry in batch_edits.edits must have a string tool")
            })?;
            if normalize_batch_tool_name(action_str) != normalize_batch_tool_name(tool_str) {
                return Err(AppError::invalid(
                    "batch_edits entry action and tool must match",
                ));
            }
            tool_str
        }
        (Some(action), None) => action.as_str().ok_or_else(|| {
            AppError::invalid("Each entry in batch_edits.edits must have a string action")
        })?,
        (None, Some(tool)) => tool.as_str().ok_or_else(|| {
            AppError::invalid("Each entry in batch_edits.edits must have a string tool")
        })?,
        (None, None) => {
            return Err(AppError::invalid(
                "Each entry in batch_edits.edits must specify a document tool or action",
            ));
        }
    };
    let Some(tool_name) = normalize_batch_tool_name(raw_name) else {
        return Err(AppError::invalid(format!(
            "Unsupported document tool in batch_edits: {raw_name}"
        )));
    };
    if tool_name == "batch_edits" {
        return Err(AppError::invalid(
            "Nested batch_edits entries are not allowed",
        ));
    }
    if !is_document_tool(tool_name) {
        return Err(AppError::invalid(format!(
            "Unsupported document tool in batch_edits: {raw_name}"
        )));
    }
    Ok(tool_name)
}

fn build_document_command_body(
    tool: &str,
    args: &Map<String, Value>,
    allow_batch: bool,
    cumulative_cells: Option<&mut usize>,
) -> AppResult<Map<String, Value>> {
    let mut command = Map::new();
    let action = match tool {
        "read_document" => {
            for field in ["startBlock", "endBlock", "startPage", "endPage", "maxRows"] {
                copy_optional_u64(args, &mut command, field)?;
            }
            for field in ["search", "sheet"] {
                copy_optional_string(args, &mut command, field)?;
            }
            "readDocument"
        }
        "insert_text" => {
            let text = required_string(args, "text", false)?;
            command.insert("text".to_owned(), Value::String(text));
            let position = args
                .get("position")
                .and_then(Value::as_str)
                .unwrap_or("cursor");
            if !matches!(position, "cursor" | "start" | "end") {
                return Err(AppError::invalid(
                    "insert_text position must be cursor, start, or end",
                ));
            }
            command.insert("position".to_owned(), Value::String(position.to_owned()));
            copy_optional_u64(args, &mut command, "afterBlock")?;
            copy_optional_u64(args, &mut command, "beforeBlock")?;
            copy_optional_format(args, &mut command)?;
            "insertText"
        }
        "append_paragraph" => {
            command.insert(
                "text".to_owned(),
                Value::String(required_string(args, "text", false)?),
            );
            copy_optional_format(args, &mut command)?;
            "appendParagraph"
        }
        "replace_text" => {
            command.insert(
                "search".to_owned(),
                Value::String(required_string(args, "search", true)?),
            );
            command.insert(
                "replace".to_owned(),
                Value::String(required_string(args, "replace", false)?),
            );
            command.insert(
                "all".to_owned(),
                Value::Bool(args.get("all").and_then(Value::as_bool).unwrap_or(false)),
            );
            copy_optional_u64(args, &mut command, "blockIndex")?;
            copy_optional_u64(args, &mut command, "occurrence")?;
            copy_optional_string(args, &mut command, "before")?;
            copy_optional_string(args, &mut command, "after")?;
            "replaceText"
        }
        "format_text" => {
            for field in ["search", "color", "highlight", "fontFamily"] {
                copy_optional_string(args, &mut command, field)?;
            }
            for field in ["blockIndex", "occurrence", "headingLevel"] {
                copy_optional_u64(args, &mut command, field)?;
            }
            for field in ["bold", "italic", "underline", "strike"] {
                copy_optional_bool(args, &mut command, field)?;
            }
            if let Some(raw) = args.get("fontSize") {
                if !raw.is_null() {
                    let size = raw
                        .as_f64()
                        .filter(|number| number.is_finite() && *number > 0.0 && *number <= 400.0)
                        .ok_or_else(|| {
                            AppError::invalid("format_text fontSize must be a positive number")
                        })?;
                    command.insert("fontSize".to_owned(), Value::from(size));
                }
            }
            if let Some(raw) = args.get("align") {
                if !raw.is_null() {
                    let align = raw
                        .as_str()
                        .filter(|value| matches!(*value, "left" | "center" | "right" | "justify"))
                        .ok_or_else(|| {
                            AppError::invalid(
                                "format_text align must be left, center, right, or justify",
                            )
                        })?;
                    command.insert("align".to_owned(), Value::String(align.to_owned()));
                }
            }
            "formatText"
        }
        "edit_table" => {
            let operation = required_string(args, "operation", true)?;
            command.insert("operation".to_owned(), Value::String(operation));
            for field in ["rows", "cols", "tableIndex", "row", "col", "afterBlock"] {
                copy_optional_u64(args, &mut command, field)?;
            }
            copy_optional_string(args, &mut command, "text")?;
            if let Some(raw) = args.get("position") {
                if !raw.is_null() {
                    let position = raw
                        .as_str()
                        .filter(|value| matches!(*value, "cursor" | "start" | "end"))
                        .ok_or_else(|| {
                            AppError::invalid("edit_table position must be cursor, start, or end")
                        })?;
                    command.insert("position".to_owned(), Value::String(position.to_owned()));
                }
            }
            if let Some(headers) = args.get("headers") {
                if !headers.is_null() {
                    let items = headers.as_array().ok_or_else(|| {
                        AppError::invalid("edit_table headers must be an array of strings")
                    })?;
                    if !items.iter().all(Value::is_string) {
                        return Err(AppError::invalid(
                            "edit_table headers entries must be strings",
                        ));
                    }
                    command.insert("headers".to_owned(), Value::Array(items.clone()));
                }
            }
            if let Some(data) = args.get("data") {
                if !data.is_null() {
                    let rows = data.as_array().ok_or_else(|| {
                        AppError::invalid("edit_table data must be a 2D array of strings")
                    })?;
                    if !rows.iter().all(|row| {
                        row.as_array()
                            .is_some_and(|cells| cells.iter().all(Value::is_string))
                    }) {
                        return Err(AppError::invalid(
                            "edit_table data must be an array of string arrays",
                        ));
                    }
                    command.insert("data".to_owned(), Value::Array(rows.clone()));
                }
            }
            "editTable"
        }
        "delete_block" => {
            let block_index = args
                .get("blockIndex")
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    AppError::invalid("delete_block requires a non-negative integer blockIndex")
                })?;
            command.insert("blockIndex".to_owned(), Value::from(block_index));
            "deleteBlock"
        }
        "batch_edits" => {
            if !allow_batch {
                return Err(AppError::invalid(
                    "Nested batch_edits entries are not allowed",
                ));
            }
            let edits = args
                .get("edits")
                .and_then(Value::as_array)
                .ok_or_else(|| AppError::invalid("batch_edits requires an edits array"))?;
            if edits.is_empty() || edits.len() > MAX_BATCH_EDITS {
                return Err(AppError::invalid(format!(
                    "batch_edits requires between 1 and {MAX_BATCH_EDITS} edit entries"
                )));
            }
            let mut batch_cell_count = 0usize;
            let mut validated_edits = Vec::with_capacity(edits.len());
            for entry_value in edits {
                let entry = entry_value.as_object().ok_or_else(|| {
                    AppError::invalid("Each entry in batch_edits.edits must be an object")
                })?;
                let tool_name = resolve_batch_sub_edit_tool(entry)?;
                let sub_args = match entry.get("args") {
                    Some(raw_args) => raw_args.as_object().ok_or_else(|| {
                        AppError::invalid("batch_edits entry args must be an object")
                    })?,
                    None => entry,
                };
                let normalized_sub = build_document_command_body(
                    tool_name,
                    sub_args,
                    false,
                    Some(&mut batch_cell_count),
                )?;
                validated_edits.push(Value::Object(normalized_sub));
            }
            command.insert("edits".to_owned(), Value::Array(validated_edits));
            "batchEdits"
        }
        "set_cell_value" => {
            let has_ref = args
                .get("ref")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.trim().is_empty());
            let has_rc = args.get("row").and_then(Value::as_u64).is_some()
                && args.get("col").and_then(Value::as_u64).is_some();
            if !has_ref && !has_rc {
                return Err(AppError::invalid(
                    "set_cell_value requires either a non-empty ref or integer row and col",
                ));
            }
            let value = args
                .get("value")
                .ok_or_else(|| AppError::invalid("set_cell_value requires a value argument"))?;
            validate_cell_scalar(value)?;
            if let Some(total_cells) = cumulative_cells {
                *total_cells = total_cells.saturating_add(1);
                if *total_cells > MAX_SET_CELLS {
                    return Err(AppError::invalid(format!(
                        "batch_edits exceeds the maximum of {MAX_SET_CELLS} total cell updates"
                    )));
                }
            }
            copy_optional_string(args, &mut command, "ref")?;
            copy_optional_u64(args, &mut command, "row")?;
            copy_optional_u64(args, &mut command, "col")?;
            copy_optional_string(args, &mut command, "sheet")?;
            copy_optional_bool(args, &mut command, "allowOverwriteFormula")?;
            command.insert("value".to_owned(), value.clone());
            "setCellValue"
        }
        "set_cells" => {
            let cells = args
                .get("cells")
                .and_then(Value::as_array)
                .ok_or_else(|| AppError::invalid("set_cells requires a cells array"))?;
            if cells.is_empty() || cells.len() > MAX_SET_CELLS {
                return Err(AppError::invalid(format!(
                    "set_cells requires between 1 and {MAX_SET_CELLS} cell entries"
                )));
            }
            if let Some(total_cells) = cumulative_cells {
                *total_cells = total_cells.saturating_add(cells.len());
                if *total_cells > MAX_SET_CELLS {
                    return Err(AppError::invalid(format!(
                        "batch_edits exceeds the maximum of {MAX_SET_CELLS} total cell updates"
                    )));
                }
            }
            let mut normalized_cells = Vec::with_capacity(cells.len());
            for cell in cells {
                let object = cell
                    .as_object()
                    .ok_or_else(|| AppError::invalid("Each set_cells entry must be an object"))?;
                let has_ref = object
                    .get("ref")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.trim().is_empty());
                let has_rc = object.get("row").and_then(Value::as_u64).is_some()
                    && object.get("col").and_then(Value::as_u64).is_some();
                if !has_ref && !has_rc {
                    return Err(AppError::invalid(
                        "Each set_cells entry requires ref or row and col",
                    ));
                }
                let mut normalized_cell = Map::new();
                copy_optional_string(object, &mut normalized_cell, "ref")?;
                copy_optional_u64(object, &mut normalized_cell, "row")?;
                copy_optional_u64(object, &mut normalized_cell, "col")?;
                copy_optional_string(object, &mut normalized_cell, "sheet")?;
                copy_optional_bool(object, &mut normalized_cell, "allowOverwriteFormula")?;
                if let Some(value) = object.get("value") {
                    validate_cell_scalar(value)?;
                    normalized_cell.insert("value".to_owned(), value.clone());
                }
                copy_optional_string(object, &mut normalized_cell, "text")?;
                normalized_cells.push(Value::Object(normalized_cell));
            }
            copy_optional_string(args, &mut command, "sheet")?;
            copy_optional_bool(args, &mut command, "allowOverwriteFormula")?;
            command.insert("cells".to_owned(), Value::Array(normalized_cells));
            "setCells"
        }
        _ => return Err(AppError::invalid("Unsupported document tool")),
    };
    command.insert("action".to_owned(), Value::String(action.to_owned()));
    Ok(command)
}

pub(super) fn build_document_command(
    call: &ParsedToolCall,
    run_id: &str,
    agent: &AgentConfig,
    operation_id: &str,
) -> AppResult<Value> {
    let mut command = build_document_command_body(&call.tool, &call.args, true, None)?;
    command.insert(
        "operationId".to_owned(),
        Value::String(operation_id.to_owned()),
    );
    command.insert("runId".to_owned(), Value::String(run_id.to_owned()));
    command.insert("agentId".to_owned(), Value::String(agent.id.clone()));
    command.insert("agentName".to_owned(), Value::String(agent.name.clone()));
    Ok(Value::Object(command))
}

pub(super) fn required_string(
    args: &Map<String, Value>,
    field: &str,
    non_empty: bool,
) -> AppResult<String> {
    let value = args
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::invalid(format!("Tool argument {field} must be a string")))?;
    if non_empty && value.is_empty() {
        return Err(AppError::invalid(format!(
            "Tool argument {field} cannot be empty"
        )));
    }
    if value.chars().count() > MAX_TOOL_ARGUMENT_CHARS {
        return Err(AppError::new(
            crate::error::codes::TOOL_ARGUMENT_TOO_LARGE,
            format!("Tool argument {field} exceeded the 64 KiB character limit"),
        ));
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_agent() -> AgentConfig {
        AgentConfig {
            id: "a".to_owned(),
            name: "A".to_owned(),
            role: String::new(),
            system_prompt: String::new(),
            provider_id: "openai".to_owned(),
            model: "model".to_owned(),
            reasoning: None,
            color: String::new(),
            enabled: true,
            description: None,
        }
    }

    #[test]
    fn parses_strict_tool_blocks() {
        let calls = parse_tool_calls(
            "before\n```tool\n{\"tool\":\"read_document\",\"args\":{}}\n```\nafter",
        )
        .unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tool, "read_document");
    }

    #[test]
    fn tolerates_unterminated_tool_blocks() {
        let calls = parse_tool_calls("```tool\n{\"tool\":\"read_document\"}").unwrap();
        assert!(calls.is_empty());
    }

    #[test]
    fn ignores_inline_fences_and_bad_json() {
        // Fence not at line start.
        let calls = parse_tool_calls("use a ```tool fence please").unwrap();
        assert!(calls.is_empty());
        // Valid fence position but body is prose, not a JSON object.
        let calls = parse_tool_calls("```tool\nnot json at all\n```").unwrap();
        assert!(calls.is_empty());
        // Trailing text after `tool` on the fence line disqualifies it.
        let calls =
            parse_tool_calls("```tool trailing\n{\"tool\":\"read_document\"}\n```").unwrap();
        assert!(calls.is_empty());
    }

    #[test]
    fn deduplicates_repeated_identical_calls() {
        let content = "```tool\n{\"tool\":\"read_document\",\"args\":{}}\n```\n\
                        ```tool\n{\"tool\":\"read_document\",\"args\":{}}\n```";
        let calls = parse_tool_calls(content).unwrap();
        assert_eq!(calls.len(), 1);
    }

    #[test]
    fn strips_only_valid_tool_blocks() {
        let content = "intro\n```tool\n{\"tool\":\"read_document\",\"args\":{}}\n```\noutro";
        assert_eq!(strip_tool_blocks(content), "intro\noutro");
        let prose = "explain the ```tool protocol";
        assert_eq!(strip_tool_blocks(prose), prose);
    }

    #[test]
    fn terminal_is_never_a_document_tool() {
        assert!(!is_document_tool("terminal"));
        assert!(!is_document_tool("run_code"));
    }

    #[test]
    fn validates_document_tool_arguments() {
        let call = ParsedToolCall {
            tool: "replace_text".to_owned(),
            args: serde_json::from_value(json!({
                "search": "",
                "replace": "x"
            }))
            .unwrap(),
        };
        assert!(build_document_command(&call, "run", &test_agent(), "op").is_err());
    }

    #[test]
    fn builds_expanded_word_and_excel_document_commands() {
        let agent = test_agent();

        let read_cmd = build_document_command(
            &ParsedToolCall {
                tool: "read_document".into(),
                args: serde_json::from_value(json!({
                    "startBlock": 1,
                    "endBlock": 20,
                    "sheet": "Summary",
                    "maxRows": 50
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(read_cmd["action"], "readDocument");
        assert_eq!(read_cmd["startBlock"], 1);
        assert_eq!(read_cmd["sheet"], "Summary");

        let cell_cmd = build_document_command(
            &ParsedToolCall {
                tool: "set_cell_value".into(),
                args: serde_json::from_value(json!({
                    "ref": "B5",
                    "sheet": "Sheet1",
                    "value": 42,
                    "allowOverwriteFormula": true
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(cell_cmd["action"], "setCellValue");
        assert_eq!(cell_cmd["ref"], "B5");
        assert_eq!(cell_cmd["value"], 42);

        let cells_cmd = build_document_command(
            &ParsedToolCall {
                tool: "set_cells".into(),
                args: serde_json::from_value(json!({
                    "sheet": "Sheet1",
                    "cells": [{"ref": "A1", "value": "Total"}, {"row": 0, "col": 1, "value": "=SUM(B2:B5)"}]
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(cells_cmd["action"], "setCells");
        assert_eq!(cells_cmd["cells"].as_array().unwrap().len(), 2);

        let fmt_cmd = build_document_command(
            &ParsedToolCall {
                tool: "format_text".into(),
                args: serde_json::from_value(json!({
                    "blockIndex": 2,
                    "bold": true,
                    "align": "center",
                    "headingLevel": 2
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(fmt_cmd["action"], "formatText");
        assert_eq!(fmt_cmd["bold"], true);
        assert_eq!(fmt_cmd["align"], "center");

        let table_cmd = build_document_command(
            &ParsedToolCall {
                tool: "edit_table".into(),
                args: serde_json::from_value(json!({
                    "operation": "insert",
                    "rows": 2,
                    "cols": 2,
                    "headers": ["Item", "Cost"],
                    "data": [["Pen", "3"]]
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(table_cmd["action"], "editTable");
        assert_eq!(table_cmd["operation"], "insert");

        let delete_cmd = build_document_command(
            &ParsedToolCall {
                tool: "delete_block".into(),
                args: serde_json::from_value(json!({ "blockIndex": 3 })).unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(delete_cmd["action"], "deleteBlock");
        assert_eq!(delete_cmd["blockIndex"], 3);

        let batch_cmd = build_document_command(
            &ParsedToolCall {
                tool: "batch_edits".into(),
                args: serde_json::from_value(json!({
                    "edits": [{"action": "replaceText", "search": "a", "replace": "b"}]
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(batch_cmd["action"], "batchEdits");
    }

    #[test]
    fn rejects_unwhitelisted_nested_and_invalid_batch_edits() {
        let agent = test_agent();

        // Reject unwhitelisted code action, nested batch_edits, empty search, and oversized args.
        for bad_entry in [
            json!({"action": "insertCodeText", "text": "pwn"}),
            json!({"tool": "insert_code_text", "args": {"text": "pwn"}}),
            json!({"tool": "run_code", "args": {}}),
            json!({"action": "batchEdits", "edits": [{"action": "replaceText", "search": "a", "replace": "b"}]}),
            json!({"tool": "batch_edits", "args": {"edits": [{"tool": "replace_text", "args": {"search": "a", "replace": "b"}}]}}),
            json!({"action": "replaceText", "search": "", "replace": "b"}),
            json!({"tool": "insert_text", "args": {"text": "x".repeat(MAX_TOOL_ARGUMENT_CHARS + 1)}}),
        ] {
            let err = build_document_command(
                &ParsedToolCall {
                    tool: "batch_edits".into(),
                    args: serde_json::from_value(json!({ "edits": [bad_entry] })).unwrap(),
                },
                "run",
                &agent,
                "op",
            )
            .expect_err("invalid batch_edits sub-command must be rejected");
            assert!(
                !err.message.is_empty(),
                "error message should describe rejection"
            );
        }

        // Accept valid tool+args sub-commands and return sanitized commands.
        let ok = build_document_command(
            &ParsedToolCall {
                tool: "batch_edits".into(),
                args: serde_json::from_value(json!({
                    "edits": [
                        {"tool": "replace_text", "args": {"search": "old", "replace": "new", "unexpected": true}}
                    ]
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        let edits = ok["edits"].as_array().unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0]["action"], "replaceText");
        assert_eq!(edits[0]["search"], "old");
        assert_eq!(edits[0]["replace"], "new");
        assert!(edits[0].get("unexpected").is_none());
    }

    #[test]
    fn forwards_allow_overwrite_formula_in_set_cells() {
        let agent = test_agent();

        let cmd = build_document_command(
            &ParsedToolCall {
                tool: "set_cells".into(),
                args: serde_json::from_value(json!({
                    "sheet": "Sheet1",
                    "allowOverwriteFormula": true,
                    "cells": [{"ref": "A1", "value": 123}]
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        )
        .unwrap();
        assert_eq!(cmd["action"], "setCells");
        assert_eq!(cmd["allowOverwriteFormula"], true);

        let invalid = build_document_command(
            &ParsedToolCall {
                tool: "set_cells".into(),
                args: serde_json::from_value(json!({
                    "sheet": "Sheet1",
                    "allowOverwriteFormula": "yes",
                    "cells": [{"ref": "A1", "value": 123}]
                }))
                .unwrap(),
            },
            "run",
            &agent,
            "op",
        );
        assert!(invalid.is_err());
    }

    fn test_attachment(name: &str) -> crate::agents::models::AgentAttachment {
        crate::agents::models::AgentAttachment {
            path: format!("/tmp/{name}"),
            grant_id: format!("grant-{name}"),
            name: name.to_owned(),
            source: crate::agents::models::AttachmentSource::Picker,
        }
    }

    #[test]
    fn portable_context_retains_tail_attachment_only_user_turn() {
        let mut messages = vec![ChatMessage {
            role: ChatRole::User,
            content: "original task".to_owned(),
            attachments: None,
        }];
        for index in 0..PORTABLE_CONTEXT_MESSAGES {
            messages.push(ChatMessage {
                role: if index % 2 == 0 {
                    ChatRole::Assistant
                } else {
                    ChatRole::User
                },
                content: format!("turn-{index}"),
                attachments: None,
            });
        }
        messages.push(ChatMessage {
            role: ChatRole::User,
            content: String::new(),
            attachments: Some(vec![test_attachment("tail.docx")]),
        });

        let portable = portable_chat_context(messages);
        let tail = portable
            .last()
            .expect("compacted context should not be empty");
        assert_eq!(tail.role, ChatRole::User);
        assert!(tail.content.is_empty());
        let attachments = tail
            .attachments
            .as_ref()
            .expect("tail attachment-only turn must retain attachments");
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].name, "tail.docx");
    }

    #[test]
    fn portable_context_preserves_opening_attachment_only_turn_without_collapsing_tail() {
        let mut messages = vec![ChatMessage {
            role: ChatRole::User,
            content: String::new(),
            attachments: Some(vec![test_attachment("opening.pdf")]),
        }];
        for index in 0..PORTABLE_CONTEXT_MESSAGES {
            messages.push(ChatMessage {
                role: if index % 2 == 0 {
                    ChatRole::Assistant
                } else {
                    ChatRole::User
                },
                content: format!("turn-{index}"),
                attachments: None,
            });
        }
        messages.push(ChatMessage {
            role: ChatRole::User,
            content: String::new(),
            attachments: Some(vec![test_attachment("opening.pdf")]),
        });

        let portable = portable_chat_context(messages);
        assert!(portable.len() <= PORTABLE_CONTEXT_MESSAGES);
        assert_eq!(portable[0].role, ChatRole::System);

        let anchor = &portable[1];
        assert_eq!(anchor.role, ChatRole::User);
        assert!(anchor.content.is_empty());
        assert_eq!(anchor.attachments.as_ref().unwrap()[0].name, "opening.pdf");

        let tail = portable.last().expect("tail message must exist");
        assert_eq!(tail.role, ChatRole::User);
        assert!(tail.content.is_empty());
        assert_eq!(tail.attachments.as_ref().unwrap()[0].name, "opening.pdf");
    }

    #[test]
    fn portable_context_drops_empty_messages_without_attachments() {
        let mut messages = vec![
            ChatMessage {
                role: ChatRole::User,
                content: "   ".to_owned(),
                attachments: None,
            },
            ChatMessage {
                role: ChatRole::User,
                content: String::new(),
                attachments: Some(Vec::new()),
            },
            ChatMessage {
                role: ChatRole::User,
                content: "real opening prompt".to_owned(),
                attachments: None,
            },
        ];
        for index in 0..PORTABLE_CONTEXT_MESSAGES {
            messages.push(ChatMessage {
                role: if index % 2 == 0 {
                    ChatRole::Assistant
                } else {
                    ChatRole::User
                },
                content: format!("turn-{index}"),
                attachments: None,
            });
        }
        messages.push(ChatMessage {
            role: ChatRole::User,
            content: "   ".to_owned(),
            attachments: None,
        });
        messages.push(ChatMessage {
            role: ChatRole::User,
            content: String::new(),
            attachments: Some(Vec::new()),
        });

        let portable = portable_chat_context(messages);
        assert_eq!(portable[1].content, "real opening prompt");
        assert!(portable
            .iter()
            .all(|message| !message.content.trim().is_empty() || has_attachments(message)));
    }

    #[test]
    fn portable_context_keeps_original_request_and_latest_work() {
        let mut messages = vec![ChatMessage {
            role: ChatRole::User,
            content: "original task".to_owned(),
            attachments: None,
        }];
        for index in 0..100 {
            messages.push(ChatMessage {
                role: if index % 2 == 0 {
                    ChatRole::Assistant
                } else {
                    ChatRole::User
                },
                content: format!("message-{index} {}", "x".repeat(2_000)),
                attachments: None,
            });
        }
        let portable = portable_chat_context(messages);
        assert!(portable.len() <= PORTABLE_CONTEXT_MESSAGES);
        assert!(portable.first().is_some_and(|message| {
            message.role == ChatRole::System
                && message.content.contains("portable continuation")
                && !message.content.contains("original message count")
        }));
        assert!(portable
            .iter()
            .any(|message| message.content == "original task"));
        assert!(portable
            .last()
            .is_some_and(|message| message.content.starts_with("message-99")));
        assert!(
            portable
                .iter()
                .map(|message| message.content.chars().count())
                .sum::<usize>()
                <= PORTABLE_CONTEXT_CHARS
        );
    }

    #[test]
    fn portable_context_preserves_byte_identical_prefix_across_consecutive_turns() {
        let mut messages = vec![ChatMessage {
            role: ChatRole::User,
            content: "original task".to_owned(),
            attachments: None,
        }];
        // Push past the 96 KiB high watermark once to trigger a compaction epoch.
        for index in 0..55 {
            messages.push(ChatMessage {
                role: if index % 2 == 0 {
                    ChatRole::Assistant
                } else {
                    ChatRole::User
                },
                content: format!("turn-{index} {}", "a".repeat(2_000)),
                attachments: None,
            });
        }
        let baseline = portable_chat_context(messages.clone());
        let baseline_len = baseline.len();
        // Appending 10 more short turns must keep every baseline message at
        // indices 0..baseline_len byte-for-byte identical for prompt caching!
        for extra in 0..10 {
            messages.push(ChatMessage {
                role: if extra % 2 == 0 {
                    ChatRole::User
                } else {
                    ChatRole::Assistant
                },
                content: format!("followup-{extra} {}", "b".repeat(500)),
                attachments: None,
            });
            let next = portable_chat_context(messages.clone());
            assert_eq!(next.len(), baseline_len + extra + 1);
            for idx in 0..baseline_len {
                assert_eq!(
                    next[idx].content, baseline[idx].content,
                    "prefix diverged at index {idx} on followup {extra}"
                );
            }
        }
    }

    #[test]
    fn parses_and_strips_tool_blocks_containing_embedded_markdown_code_fences() {
        let code_markdown = "Example:\n```python\nprint(1)\n```\nNested:\n````sql\nSELECT 1;\n````";
        let payload = serde_json::to_string(&json!({
            "tool": "insert_text",
            "args": {
                "text": code_markdown,
                "format": "markdown"
            }
        }))
        .unwrap();
        let content = format!("Before\n```tool\n{payload}\n```  \r\nAfter");

        let calls = parse_tool_calls(&content).unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].tool, "insert_text");
        assert_eq!(calls[0].args["text"], code_markdown);

        assert_eq!(strip_tool_blocks(&content), "Before\nAfter");

        // Unclosed fence with embedded code fences must still degrade to plain text.
        let unclosed = format!("Before\n```tool\n{payload}");
        assert!(parse_tool_calls(&unclosed).unwrap().is_empty());
        assert_eq!(strip_tool_blocks(&unclosed), unclosed);
    }

    fn granted_test_attachment(
        files: &FileServices,
        owner: &str,
        dir: &std::path::Path,
        name: &str,
        content: &str,
    ) -> crate::agents::models::AgentAttachment {
        let path = dir.join(name);
        std::fs::write(&path, content).unwrap();
        let granted = files
            .access
            .grant_existing(
                owner,
                &path,
                false,
                crate::files::access::GrantSource::Attachment,
            )
            .unwrap();
        crate::agents::models::AgentAttachment {
            path: granted.path,
            grant_id: granted.grant_id,
            name: name.to_owned(),
            source: crate::agents::models::AttachmentSource::Picker,
        }
    }

    #[tokio::test]
    async fn build_provider_messages_prioritizes_latest_attachments_and_avoids_empty_turns() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        // Three large files (each > 24 KiB, capped at 24 KiB per file) in earlier
        // turns easily exceed the 64 KiB shared attachment budget.
        let old_a = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "old_a.txt",
            &"A".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 1024),
        );
        let old_b = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "old_b.txt",
            &"B".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 1024),
        );
        let old_c = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "old_c.txt",
            &"C".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 1024),
        );
        let old_d = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "old_d.txt",
            &"D".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 1024),
        );
        let current_report = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "current_report.txt",
            "Q4 revenue summary: 42M",
        );

        let messages = vec![
            ChatMessage {
                role: ChatRole::User,
                content: String::new(),
                attachments: Some(vec![old_a]),
            },
            ChatMessage {
                role: ChatRole::Assistant,
                content: "Reviewed old_a".to_owned(),
                attachments: None,
            },
            ChatMessage {
                role: ChatRole::User,
                content: "Check old_b, old_c, and old_d".to_owned(),
                attachments: Some(vec![old_b, old_c, old_d]),
            },
            ChatMessage {
                role: ChatRole::Assistant,
                content: "Reviewed old_b, old_c, and old_d".to_owned(),
                attachments: None,
            },
            // Current turn: attachment-only user message.
            ChatMessage {
                role: ChatRole::User,
                content: String::new(),
                attachments: Some(vec![current_report]),
            },
        ];

        let provider_messages = build_provider_messages(
            &runtime,
            &files,
            owner,
            &test_agent(),
            messages,
            "conv-reverse-budget",
            None,
            &cancellation,
        )
        .await
        .unwrap();

        // System protocol + 5 chat messages, strictly in chronological order.
        assert_eq!(provider_messages.len(), 6);
        assert_eq!(provider_messages[0].role, "system");
        assert_eq!(provider_messages[1].role, "user");
        assert_eq!(provider_messages[2].role, "assistant");
        assert_eq!(provider_messages[2].content, "Reviewed old_a");
        assert_eq!(provider_messages[3].role, "user");
        assert_eq!(provider_messages[4].role, "assistant");
        assert_eq!(
            provider_messages[4].content,
            "Reviewed old_b, old_c, and old_d"
        );
        assert_eq!(provider_messages[5].role, "user");

        // Current turn (latest) must receive full attachment body.
        assert!(
            provider_messages[5]
                .content
                .contains("<attachment name=\"current_report.txt\""),
            "expected current turn to include full attachment header, got:\n{}",
            provider_messages[5].content
        );
        assert!(
            provider_messages[5]
                .content
                .contains("Q4 revenue summary: 42M"),
            "expected current turn to include full attachment body, got:\n{}",
            provider_messages[5].content
        );

        // Earliest attachment-only turn must never become empty and must emit
        // a compact <omitted_attachments> summary.
        assert!(
            !provider_messages[1].content.trim().is_empty(),
            "earliest attachment-only turn must not be empty"
        );
        assert!(
            provider_messages[1]
                .content
                .contains("<omitted_attachments count=\"1\">old_a.txt</omitted_attachments>"),
            "expected omitted summary on over-budget earliest turn, got:\n{}",
            provider_messages[1].content
        );
    }

    #[tokio::test]
    async fn zero_budget_omitted_attachments_escapes_special_chars_and_hides_paths() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let owner = "main";
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();

        // Exhaust the 64 KiB budget in the newest turn with 3 large files.
        let latest_1 = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "latest_1.txt",
            &"X".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 512),
        );
        let latest_2 = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "latest_2.txt",
            &"Y".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 512),
        );
        let latest_3 = granted_test_attachment(
            &files,
            owner,
            temp.path(),
            "latest_3.txt",
            &"Z".repeat(MAX_ATTACHMENT_CHARS_PER_FILE + 512),
        );

        // Earlier turn carries sensitive local paths and XML/path-separator chars
        // in `name`. Because remaining budget is 0, `attachment_context` is skipped
        // and only sanitized, XML-escaped display names may appear.
        let sensitive_unix = crate::agents::models::AgentAttachment {
            path: "/Users/alice_secret/private/confidential.pdf".to_owned(),
            grant_id: "revoked-grant-1".to_owned(),
            name: "/Users/alice_secret/dir/Q1<2026>&\"draft\"'1'.pdf".to_owned(),
            source: crate::agents::models::AttachmentSource::Picker,
        };
        let sensitive_windows = crate::agents::models::AgentAttachment {
            path: r"C:\Users\bob_secret\AppData\Local\Temp\budget.xlsx".to_owned(),
            grant_id: "revoked-grant-2".to_owned(),
            name: r"C:\Users\bob_secret\Docs\a&b<c>.xlsx".to_owned(),
            source: crate::agents::models::AttachmentSource::Browse,
        };

        let messages = vec![
            ChatMessage {
                role: ChatRole::User,
                content: String::new(),
                attachments: Some(vec![sensitive_unix, sensitive_windows]),
            },
            ChatMessage {
                role: ChatRole::User,
                content: "Analyze latest files".to_owned(),
                attachments: Some(vec![latest_1, latest_2, latest_3]),
            },
        ];

        let provider_messages = build_provider_messages(
            &runtime,
            &files,
            owner,
            &test_agent(),
            messages,
            "conv-privacy",
            None,
            &cancellation,
        )
        .await
        .unwrap();

        let omitted_turn = &provider_messages[1].content;
        assert_eq!(
            omitted_turn,
            "<omitted_attachments count=\"2\">Q1&lt;2026&gt;&amp;&quot;draft&quot;&apos;1&apos;.pdf, a&amp;b&lt;c&gt;.xlsx</omitted_attachments>"
        );
        for forbidden in [
            "alice_secret",
            "bob_secret",
            "private",
            "AppData",
            "confidential.pdf",
            "C:\\",
            "/Users/",
        ] {
            assert!(
                !omitted_turn.contains(forbidden),
                "omitted summary leaked sensitive path fragment `{forbidden}`:\n{omitted_turn}"
            );
        }
    }

    #[tokio::test]
    async fn build_provider_messages_respects_cancellation_immediately() {
        let temp = tempfile::tempdir().unwrap();
        let files =
            FileServices::new(temp.path().join("app-data"), temp.path().to_path_buf()).unwrap();
        let runtime = AgentRuntime::default();
        let cancellation = CancellationToken::new();
        cancellation.cancel();

        let err = build_provider_messages(
            &runtime,
            &files,
            "main",
            &test_agent(),
            vec![ChatMessage {
                role: ChatRole::User,
                content: "hello".to_owned(),
                attachments: None,
            }],
            "conv-cancelled",
            None,
            &cancellation,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, provider::cancelled_error().code);
    }
}
