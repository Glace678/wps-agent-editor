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

const MAX_COALESCED_STREAM_FRAMES: usize = 64;
const MAX_COALESCED_STREAM_BYTES: usize = 16 * 1024;

struct BoundedByteCounter {
    written: usize,
    limit: usize,
    exceeded: bool,
}

impl BoundedByteCounter {
    fn new(limit: usize) -> Self {
        Self {
            written: 0,
            limit,
            exceeded: false,
        }
    }
}

impl std::io::Write for BoundedByteCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self.written.checked_add(buf.len()) {
            Some(next) if next <= self.limit => {
                self.written = next;
                Ok(buf.len())
            }
            _ => {
                self.exceeded = true;
                Err(std::io::Error::other("json byte limit exceeded"))
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(super) fn ensure_json_size(value: &Value, maximum: usize, label: &str) -> AppResult<()> {
    let mut counter = BoundedByteCounter::new(maximum);
    match serde_json::to_writer(&mut counter, value) {
        Ok(()) => Ok(()),
        Err(_) if counter.exceeded => Err(AppError::new(
            crate::error::codes::RESPONSE_TOO_LARGE,
            format!("{label} exceeded the {maximum}-byte limit"),
        )),
        Err(error) => Err(error.into()),
    }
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
/// operation are merged into one IPC message, capped at
/// `MAX_COALESCED_STREAM_FRAMES` frames and `MAX_COALESCED_STREAM_BYTES` bytes
/// per batch to preserve responsive incremental rendering. The merge uses
/// `try_recv` only, so it never adds latency waiting for a future delta. The
/// task exits when the run finishes (every sender drops → `Disconnected`) or
/// when the webview is gone (`Channel::send` fails) (wps_02 D-6).
pub(super) fn spawn_event_forwarder(
    events: Channel<AgentCollaborationEvent>,
    mut receiver: mpsc::Receiver<AgentCollaborationEvent>,
) {
    tokio::spawn(async move {
        while let Some(first) = receiver.recv().await {
            let mut current = first;
            let mut merged_frames = 1usize;
            let mut merged_bytes = current.content.as_deref().map_or(0, str::len);
            while current.event_type == "agent-stream"
                && merged_frames < MAX_COALESCED_STREAM_FRAMES
                && merged_bytes < MAX_COALESCED_STREAM_BYTES
            {
                match receiver.try_recv() {
                    Ok(next) => {
                        let next_bytes = next.content.as_deref().map_or(0, str::len);
                        if next.event_type == "agent-stream"
                            && next.agent_id == current.agent_id
                            && next.operation_id == current.operation_id
                            && merged_bytes.saturating_add(next_bytes) <= MAX_COALESCED_STREAM_BYTES
                        {
                            if let Some(content) = next.content {
                                current
                                    .content
                                    .get_or_insert_with(String::new)
                                    .push_str(&content);
                            }
                            merged_frames += 1;
                            merged_bytes += next_bytes;
                        } else {
                            // A frame that cannot join the current batch: flush the
                            // batch and continue with this frame (it may itself be
                            // the start of a new stream batch).
                            if events.send(current).is_err() {
                                return;
                            }
                            current = next;
                            merged_frames = 1;
                            merged_bytes = next_bytes;
                        }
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
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex as StdMutex};
    use tauri::ipc::InvokeResponseBody;

    fn stream_event(
        agent_id: &str,
        operation_id: Option<&str>,
        content: &str,
    ) -> AgentCollaborationEvent {
        let mut event = AgentCollaborationEvent::new("run-1", "agent-stream");
        event.agent_id = Some(agent_id.to_owned());
        event.operation_id = operation_id.map(str::to_owned);
        event.content = Some(content.to_owned());
        event
    }

    fn collect_channel() -> (
        Channel<AgentCollaborationEvent>,
        Arc<StdMutex<Vec<Value>>>,
        Arc<tokio::sync::Notify>,
    ) {
        let received = Arc::new(StdMutex::new(Vec::new()));
        let notify = Arc::new(tokio::sync::Notify::new());
        let received_clone = Arc::clone(&received);
        let notify_clone = Arc::clone(&notify);
        let channel = Channel::new(move |body| {
            let value: Value = match body {
                InvokeResponseBody::Json(json) => {
                    serde_json::from_str(&json).expect("channel payload should be valid JSON")
                }
                InvokeResponseBody::Raw(bytes) => {
                    serde_json::from_slice(&bytes).expect("channel payload should be valid JSON")
                }
            };
            received_clone.lock().unwrap().push(value);
            notify_clone.notify_one();
            Ok(())
        });
        (channel, received, notify)
    }

    async fn wait_for_bytes(
        received: &Arc<StdMutex<Vec<Value>>>,
        notify: &Arc<tokio::sync::Notify>,
        expected_total_bytes: usize,
    ) -> Vec<Value> {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let notified = notify.notified();
                {
                    let guard = received.lock().unwrap();
                    let total: usize = guard
                        .iter()
                        .filter_map(|v| v.get("content").and_then(Value::as_str))
                        .map(str::len)
                        .sum();
                    if total >= expected_total_bytes {
                        return guard.clone();
                    }
                }
                notified.await;
            }
        })
        .await
        .expect("timed out waiting for forwarded events")
    }

    #[test]
    fn maps_renderer_document_events() {
        assert_eq!(
            map_document_event_type("operation-applied"),
            Some("document-operation-applied")
        );
        assert_eq!(map_document_event_type("unexpected"), None);
    }

    #[test]
    fn ensure_json_size_accepts_exact_limit_and_rejects_one_byte_over() {
        let value = json!({ "payload": "abcdefghij" });
        let exact_size = serde_json::to_vec(&value).unwrap().len();

        assert!(ensure_json_size(&value, exact_size, "Document result").is_ok());

        let err = ensure_json_size(&value, exact_size - 1, "Document result")
            .expect_err("payload 1 byte over limit should fail");
        assert_eq!(err.code, crate::error::codes::RESPONSE_TOO_LARGE);
        assert_eq!(
            err.message,
            format!("Document result exceeded the {}-byte limit", exact_size - 1)
        );
    }

    #[test]
    fn ensure_json_size_rejects_large_payload_without_full_serialization() {
        let value = json!({ "data": "x".repeat(1024 * 1024) });
        let err = ensure_json_size(&value, MAX_DOCUMENT_RESULT_BYTES, "Document result")
            .expect_err("1 MiB payload should exceed 256 KiB limit");
        assert_eq!(err.code, crate::error::codes::RESPONSE_TOO_LARGE);
        assert_eq!(
            err.message,
            format!("Document result exceeded the {MAX_DOCUMENT_RESULT_BYTES}-byte limit")
        );
    }

    #[test]
    fn bounded_byte_counter_handles_non_exceeded_serialization_error() {
        struct FailingSerialize;
        impl serde::Serialize for FailingSerialize {
            fn serialize<S: serde::Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
                Err(serde::ser::Error::custom("intentional serialization error"))
            }
        }

        let mut counter = BoundedByteCounter::new(1024);
        let result = serde_json::to_writer(&mut counter, &FailingSerialize);
        assert!(result.is_err());
        assert!(!counter.exceeded);
        let app_err: AppError = result.unwrap_err().into();
        assert_eq!(app_err.code, crate::error::codes::INVALID_DATA);
    }

    #[tokio::test]
    async fn spawn_event_forwarder_caps_burst_batches_by_bytes() {
        let (channel, received, notify) = collect_channel();
        let (tx, rx) = mpsc::channel(4096);
        let chunk = "a".repeat(256);
        let frame_count = 4000usize;
        for _ in 0..frame_count {
            tx.try_send(stream_event("agent-1", Some("op-1"), &chunk))
                .unwrap();
        }
        drop(tx);

        spawn_event_forwarder(channel, rx);
        let events = wait_for_bytes(&received, &notify, frame_count * 256).await;

        assert!(
            events.len() >= 63,
            "expected at least 63 bounded batches for 4000x256B frames, got {}",
            events.len()
        );
        let mut total_bytes = 0usize;
        for event in &events {
            assert_eq!(event["type"], "agent-stream");
            let len = event["content"].as_str().unwrap().len();
            assert!(
                len <= MAX_COALESCED_STREAM_BYTES,
                "coalesced batch exceeded {MAX_COALESCED_STREAM_BYTES} bytes: {len}"
            );
            total_bytes += len;
        }
        assert_eq!(total_bytes, frame_count * 256);
    }

    #[tokio::test]
    async fn spawn_event_forwarder_caps_small_frames_by_frame_count() {
        let (channel, received, notify) = collect_channel();
        let (tx, rx) = mpsc::channel(256);
        for _ in 0..130 {
            tx.try_send(stream_event("agent-1", Some("op-1"), "x"))
                .unwrap();
        }
        drop(tx);

        spawn_event_forwarder(channel, rx);
        let events = wait_for_bytes(&received, &notify, 130).await;

        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0]["content"].as_str().unwrap().len(),
            MAX_COALESCED_STREAM_FRAMES
        );
        assert_eq!(
            events[1]["content"].as_str().unwrap().len(),
            MAX_COALESCED_STREAM_FRAMES
        );
        assert_eq!(events[2]["content"].as_str().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn spawn_event_forwarder_forwards_oversized_single_frame_intact() {
        let (channel, received, notify) = collect_channel();
        let (tx, rx) = mpsc::channel(16);
        let oversized = "z".repeat(MAX_COALESCED_STREAM_BYTES + 4096);
        tx.try_send(stream_event("agent-1", Some("op-1"), &oversized))
            .unwrap();
        tx.try_send(stream_event("agent-1", Some("op-1"), "tail"))
            .unwrap();
        drop(tx);

        spawn_event_forwarder(channel, rx);
        let events = wait_for_bytes(&received, &notify, oversized.len() + 4).await;

        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["content"].as_str().unwrap(), oversized);
        assert_eq!(events[1]["content"].as_str().unwrap(), "tail");
    }

    #[tokio::test]
    async fn spawn_event_forwarder_preserves_fifo_order_and_resets_caps_on_interleaved_events() {
        let (channel, received, notify) = collect_channel();
        let (tx, rx) = mpsc::channel(256);

        // Two stream frames for agent-1, then a non-stream event, then 65 stream frames for agent-2.
        tx.try_send(stream_event("agent-1", Some("op-1"), "hi "))
            .unwrap();
        tx.try_send(stream_event("agent-1", Some("op-1"), "there"))
            .unwrap();
        let mut tool_event = AgentCollaborationEvent::new("run-1", "agent-tool");
        tool_event.agent_id = Some("agent-1".to_owned());
        tool_event.content = Some("tool".to_owned());
        tx.try_send(tool_event).unwrap();
        for _ in 0..65 {
            tx.try_send(stream_event("agent-2", Some("op-2"), "b"))
                .unwrap();
        }
        drop(tx);

        spawn_event_forwarder(channel, rx);
        let events = wait_for_bytes(&received, &notify, 8 + 4 + 65).await;

        assert_eq!(events.len(), 4);
        assert_eq!(events[0]["type"], "agent-stream");
        assert_eq!(events[0]["agentId"], "agent-1");
        assert_eq!(events[0]["content"], "hi there");

        assert_eq!(events[1]["type"], "agent-tool");
        assert_eq!(events[1]["content"], "tool");

        assert_eq!(events[2]["type"], "agent-stream");
        assert_eq!(events[2]["agentId"], "agent-2");
        assert_eq!(events[2]["content"].as_str().unwrap().len(), 64);

        assert_eq!(events[3]["type"], "agent-stream");
        assert_eq!(events[3]["agentId"], "agent-2");
        assert_eq!(events[3]["content"].as_str().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn spawn_event_forwarder_flushes_before_exceeding_byte_cap() {
        let (channel, received, notify) = collect_channel();
        let (tx, rx) = mpsc::channel(16);
        let ten_kib = "a".repeat(10 * 1024);
        let two_kib = "b".repeat(2 * 1024);

        tx.try_send(stream_event("agent-1", Some("op-1"), &ten_kib))
            .unwrap();
        tx.try_send(stream_event("agent-1", Some("op-1"), &ten_kib))
            .unwrap();
        tx.try_send(stream_event("agent-1", Some("op-1"), &two_kib))
            .unwrap();
        drop(tx);

        spawn_event_forwarder(channel, rx);
        let events = wait_for_bytes(&received, &notify, 22 * 1024).await;

        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["content"].as_str().unwrap().len(), 10 * 1024);
        assert_eq!(events[1]["content"].as_str().unwrap().len(), 12 * 1024);
    }
}
