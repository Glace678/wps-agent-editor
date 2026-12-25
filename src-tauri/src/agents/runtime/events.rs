use super::*;

pub(super) fn normalized_id(value: Option<&str>, prefix: &str) -> AppResult<String> {
    let value = value.unwrap_or_default().trim();
    if value.is_empty() {
        return Ok(format!("{prefix}-{}", Uuid::new_v4()));
    }
    if value.len() > 128
        || !value.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | ':' | '.')
        })
    {
        return Err(AppError::invalid("Invalid Agent run id"));
    }
    Ok(value.to_owned())
}

pub(super) fn map_document_event_type(value: &str) -> Option<&'static str> {
    match value {
        "operation-prepared" => Some("document-operation-prepared"),
        "cursor-moved" => Some("document-cursor-moved"),
        "selection-changed" => Some("document-selection-changed"),
        "operation-applied" => Some("document-operation-applied"),
        "operation-rejected" => Some("document-operation-rejected"),
        "operation-undone" => Some("document-operation-undone"),
        "revision-changed" => Some("document-revision-changed"),
        "conflict" => Some("conflict"),
        "run-cancelled" => Some("run-cancelled"),
        _ => None,
    }
}

pub(super) fn ensure_json_size(value: &Value, maximum: usize, label: &str) -> AppResult<()> {
    let size = serde_json::to_vec(value)?.len();
    if size > maximum {
        return Err(AppError::new(
            crate::error::codes::RESPONSE_TOO_LARGE,
            format!("{label} exceeded the {maximum}-byte limit"),
        ));
    }
    Ok(())
}

pub(super) fn truncate_chars(value: &str, maximum: usize) -> String {
    if value.chars().count() <= maximum {
        value.to_owned()
    } else {
        value.chars().take(maximum).collect()
    }
}

/// Drain the bounded per-run outbound queue onto the window's IPC Channel.
///
/// Consecutive `agent-stream` frames already queued for the same agent and
/// operation are merged into one IPC message. The merge uses `try_recv` only,
/// so it never adds latency waiting for a future delta. The task exits when
/// the run finishes (every sender drops → `Disconnected`) or when the webview
/// is gone (`Channel::send` fails) (wps_02 D-6).
pub(super) fn spawn_event_forwarder(
    events: Channel<AgentCollaborationEvent>,
    mut receiver: mpsc::Receiver<AgentCollaborationEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(first) = receiver.recv().await {
            let mut current = first;
            while current.event_type == "agent-stream" {
                match receiver.try_recv() {
                    Ok(next)
                        if next.event_type == "agent-stream"
                            && next.agent_id == current.agent_id
                            && next.operation_id == current.operation_id =>
                    {
                        if let Some(content) = next.content {
                            current
                                .content
                                .get_or_insert_with(String::new)
                                .push_str(&content);
                        }
                    }
                    Ok(next) => {
                        // A frame that cannot join the current batch: flush the
                        // batch and continue with this frame (it may itself be
                        // the start of a new stream batch).
                        if events.send(current).is_err() {
                            return;
                        }
                        current = next;
                    }
                    Err(mpsc::error::TryRecvError::Empty) => break,
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        let _ = events.send(current);
                        return;
                    }
                }
            }
            if events.send(current).is_err() {
                return;
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_renderer_document_events() {
        assert_eq!(
            map_document_event_type("operation-applied"),
            Some("document-operation-applied")
        );
        assert_eq!(map_document_event_type("unexpected"), None);
    }
}
