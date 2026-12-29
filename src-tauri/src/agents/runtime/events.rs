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
        "approval-required" => Some("approval-required"),
        "run-paused" => Some("run-paused"),
        "run-cancelled" => Some("run-cancelled"),
        _ => None,
    }
}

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

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use tokio::sync::Notify;

pub(super) struct ControlFrame {
    pub(super) seq: u64,
    pub(super) event: AgentCollaborationEvent,
}

struct StreamEntry {
    first_seq: u64,
    event: AgentCollaborationEvent,
}

struct StreamBufferState {
    entries: Vec<StreamEntry>,
    buffered_bytes: usize,
    active_peers: usize,
    warned_drop: bool,
}

/// Bounded, coalescing buffer for `agent-stream` deltas.
///
/// Adjacent deltas for the same `(agent_id, operation_id)` are merged in-place
/// up to both a per-agent fair quota (`cap_bytes / active_peers`) and the
/// global `cap_bytes`. Excess deltas are dropped into `dropped_chars` with a
/// rate-limited warning (on first drop, plus a summary in `finish_run`) rather
/// than growing memory without bound, starving sibling peers, or failing
/// control events.
pub(super) struct StreamBuffer {
    cap_bytes: usize,
    state: Mutex<StreamBufferState>,
    notify: Notify,
    dropped_chars: AtomicUsize,
    next_seq: AtomicU64,
}

impl StreamBuffer {
    pub(super) fn new(cap_bytes: usize) -> Self {
        Self {
            cap_bytes,
            state: Mutex::new(StreamBufferState {
                entries: Vec::new(),
                buffered_bytes: 0,
                active_peers: 1,
                warned_drop: false,
            }),
            notify: Notify::new(),
            dropped_chars: AtomicUsize::new(0),
            next_seq: AtomicU64::new(0),
        }
    }

    pub(super) fn set_active_peers(&self, active_peers: usize) {
        self.state.lock().active_peers = active_peers.max(1);
    }

    fn peer_quota_bytes(&self, active_peers: usize) -> usize {
        if self.cap_bytes == 0 {
            return 0;
        }
        (self.cap_bytes / active_peers.max(1)).max(1)
    }

    pub(super) fn next_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::SeqCst)
    }

    fn check_overflow_and_record_drop(
        &self,
        state: &mut StreamBufferState,
        run_id: &str,
        agent_id: Option<&str>,
        existing_index: Option<usize>,
        delta_bytes: usize,
    ) -> bool {
        let peer_quota = self.peer_quota_bytes(state.active_peers);
        let agent_buffered_bytes: usize = state
            .entries
            .iter()
            .filter(|entry| entry.event.agent_id.as_deref() == agent_id)
            .map(|entry| entry.event.content.as_deref().map_or(0, str::len))
            .sum();
        let exceeds_agent_quota = agent_buffered_bytes.saturating_add(delta_bytes) > peer_quota
            || (existing_index.is_none() && agent_buffered_bytes >= peer_quota);
        let would_overflow = exceeds_agent_quota
            || state.buffered_bytes.saturating_add(delta_bytes) > self.cap_bytes
            || (existing_index.is_none() && state.buffered_bytes >= self.cap_bytes);
        if would_overflow {
            self.dropped_chars.fetch_add(delta_bytes, Ordering::Relaxed);
            if !state.warned_drop {
                state.warned_drop = true;
                log::warn!(
                    "Agent stream buffer reached cap ({} bytes total / {} bytes per peer) for run {run_id}; dropping stream deltas (further drops will be summarized on finish)",
                    self.cap_bytes,
                    peer_quota
                );
            }
        }
        would_overflow
    }

    pub(super) fn push(&self, run_id: &str, seq: u64, event: AgentCollaborationEvent) {
        let delta = event.content.as_deref().unwrap_or("");
        let delta_bytes = delta.len();
        let should_notify = {
            let mut state = self.state.lock();
            let existing_index = state.entries.iter().position(|entry| {
                entry.event.agent_id == event.agent_id
                    && entry.event.operation_id == event.operation_id
            });
            if self.check_overflow_and_record_drop(
                &mut state,
                run_id,
                event.agent_id.as_deref(),
                existing_index,
                delta_bytes,
            ) {
                false
            } else {
                if let Some(index) = existing_index {
                    if !delta.is_empty() {
                        state.entries[index]
                            .event
                            .content
                            .get_or_insert_with(String::new)
                            .push_str(delta);
                    }
                } else {
                    state.entries.push(StreamEntry {
                        first_seq: seq,
                        event,
                    });
                }
                state.buffered_bytes = state.buffered_bytes.saturating_add(delta_bytes);
                true
            }
        };
        if should_notify {
            self.notify.notify_one();
        }
    }

    /// Push a stream delta directly, coalescing into an existing
    /// `(agent_id, operation_id)` entry in-place without calling `next_seq()`
    /// or invoking `build_event`. Only allocates a sequence number and event
    /// when a new entry is inserted (and the delta is not dropped due to cap).
    pub(super) fn push_delta<F>(
        &self,
        run_id: &str,
        agent_id: &str,
        operation_id: &str,
        delta: &str,
        build_event: F,
    ) where
        F: FnOnce() -> AgentCollaborationEvent,
    {
        let delta_bytes = delta.len();
        let should_notify = {
            let mut state = self.state.lock();
            let existing_index = state.entries.iter().position(|entry| {
                entry.event.agent_id.as_deref() == Some(agent_id)
                    && entry.event.operation_id.as_deref() == Some(operation_id)
            });
            if self.check_overflow_and_record_drop(
                &mut state,
                run_id,
                Some(agent_id),
                existing_index,
                delta_bytes,
            ) {
                false
            } else {
                if let Some(index) = existing_index {
                    if !delta.is_empty() {
                        state.entries[index]
                            .event
                            .content
                            .get_or_insert_with(String::new)
                            .push_str(delta);
                    }
                } else {
                    let first_seq = self.next_seq();
                    let event = build_event();
                    state.entries.push(StreamEntry { first_seq, event });
                }
                state.buffered_bytes = state.buffered_bytes.saturating_add(delta_bytes);
                true
            }
        };
        if should_notify {
            self.notify.notify_one();
        }
    }

    /// Take all buffered stream frames whose first delta was emitted before
    /// `before_seq`, keeping later deltas queued for subsequent flushes.
    pub(super) fn take_before(&self, before_seq: u64) -> Vec<AgentCollaborationEvent> {
        let (taken, has_remaining) = {
            let mut state = self.state.lock();
            let mut taken = Vec::new();
            let mut remaining = Vec::new();
            let mut remaining_bytes = 0usize;
            for entry in std::mem::take(&mut state.entries) {
                if entry.first_seq < before_seq {
                    taken.push(entry.event);
                } else {
                    remaining_bytes = remaining_bytes
                        .saturating_add(entry.event.content.as_deref().map_or(0, str::len));
                    remaining.push(entry);
                }
            }
            let has_remaining = !remaining.is_empty();
            state.entries = remaining;
            state.buffered_bytes = remaining_bytes;
            (taken, has_remaining)
        };
        if has_remaining {
            self.notify.notify_one();
        }
        taken
    }

    pub(super) fn take_all(&self) -> Vec<AgentCollaborationEvent> {
        let mut state = self.state.lock();
        state.buffered_bytes = 0;
        std::mem::take(&mut state.entries)
            .into_iter()
            .map(|entry| entry.event)
            .collect()
    }

    pub(super) fn notified(&self) -> tokio::sync::futures::Notified<'_> {
        self.notify.notified()
    }

    pub(super) fn dropped_chars(&self) -> usize {
        self.dropped_chars.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    pub(super) fn buffered_bytes(&self) -> usize {
        self.state.lock().buffered_bytes
    }

    #[cfg(test)]
    pub(super) fn current_seq(&self) -> u64 {
        self.next_seq.load(Ordering::SeqCst)
    }
}

/// Drain the per-run control queue and coalesced stream buffer onto the
/// window's IPC Channel.
///
/// Before sending any control event, buffered `agent-stream` deltas emitted
/// earlier in the run are flushed first to preserve causal ordering between
/// `agent-start`, `agent-stream`, and `agent-message` / terminal frames.
/// When the control queue closes, all remaining buffered stream deltas are
/// flushed before exit. If `Channel::send` returns an error (the webview
/// disconnected), the run's `CancellationToken` is cancelled immediately, a
/// warning is logged, and the forwarder exits.
pub(super) fn spawn_event_forwarder(
    run_id: String,
    events: Channel<AgentCollaborationEvent>,
    mut control_rx: mpsc::Receiver<ControlFrame>,
    stream_buffer: Arc<StreamBuffer>,
    cancellation: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let send_or_cancel = |frame: AgentCollaborationEvent| -> bool {
            if let Err(error) = events.send(frame) {
                log::warn!(
                    "Agent event channel disconnected for run {run_id}; cancelling run: {error}"
                );
                cancellation.cancel();
                return false;
            }
            true
        };

        let flush_frames = |frames: Vec<AgentCollaborationEvent>| -> bool {
            for frame in frames {
                if !send_or_cancel(frame) {
                    return false;
                }
            }
            true
        };

        loop {
            tokio::select! {
                biased;
                maybe_control = control_rx.recv() => {
                    match maybe_control {
                        Some(control) => {
                            if !flush_frames(stream_buffer.take_before(control.seq)) {
                                return;
                            }
                            if !send_or_cancel(control.event) {
                                return;
                            }
                        }
                        None => {
                            let _ = flush_frames(stream_buffer.take_all());
                            return;
                        }
                    }
                }
                _ = stream_buffer.notified() => {
                    if !flush_frames(stream_buffer.take_all()) {
                        return;
                    }
                }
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
        assert_eq!(
            map_document_event_type("approval-required"),
            Some("approval-required")
        );
        assert_eq!(map_document_event_type("run-paused"), Some("run-paused"));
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

    #[test]
    fn stream_buffer_fair_quota_protects_siblings_from_flooding_peer() {
        let buffer = StreamBuffer::new(MAX_STREAM_BUFFER_BYTES);
        buffer.set_active_peers(MAX_PARALLEL_CONCURRENCY);

        let chunk = "f".repeat(1024);
        // Flooding peer pushes 64 KiB, well above its 16 KiB fair share.
        for _ in 0..64 {
            let mut event = AgentCollaborationEvent::new("run-quota", "agent-stream");
            event.agent_id = Some("peer-flood".to_owned());
            event.operation_id = Some("stream:peer-flood:0".to_owned());
            event.content = Some(chunk.clone());
            let seq = buffer.next_seq();
            buffer.push("run-quota", seq, event);
        }

        // Three sibling peers each push 12 KiB (within their 16 KiB quotas).
        let sibling_chunk = "s".repeat(1024);
        for peer in ["peer-b", "peer-c", "peer-d"] {
            for _ in 0..12 {
                let mut event = AgentCollaborationEvent::new("run-quota", "agent-stream");
                event.agent_id = Some(peer.to_owned());
                event.operation_id = Some(format!("stream:{peer}:0"));
                event.content = Some(sibling_chunk.clone());
                let seq = buffer.next_seq();
                buffer.push("run-quota", seq, event);
            }
        }

        // Only the flooding peer's excess (64 KiB - 16 KiB = 48 KiB) was dropped.
        assert_eq!(buffer.dropped_chars(), 48 * 1024);
        assert!(buffer.buffered_bytes() <= MAX_STREAM_BUFFER_BYTES);
        assert_eq!(buffer.buffered_bytes(), (16 + 12 * 3) * 1024);

        let drained = buffer.take_all();
        assert_eq!(drained.len(), 4);
        let bytes_by_agent: HashMap<&str, usize> = drained
            .iter()
            .map(|frame| {
                (
                    frame.agent_id.as_deref().unwrap(),
                    frame.content.as_deref().map_or(0, str::len),
                )
            })
            .collect();
        assert_eq!(bytes_by_agent["peer-flood"], 16 * 1024);
        assert_eq!(bytes_by_agent["peer-b"], 12 * 1024);
        assert_eq!(bytes_by_agent["peer-c"], 12 * 1024);
        assert_eq!(bytes_by_agent["peer-d"], 12 * 1024);
    }

    #[test]
    fn stream_buffer_fair_quota_preserves_causal_take_before_ordering() {
        let buffer = StreamBuffer::new(MAX_STREAM_BUFFER_BYTES);
        buffer.set_active_peers(2);

        let mut early = AgentCollaborationEvent::new("run-order", "agent-stream");
        early.agent_id = Some("peer-a".to_owned());
        early.operation_id = Some("stream:peer-a:0".to_owned());
        early.content = Some("before".to_owned());
        let seq_early = buffer.next_seq();
        buffer.push("run-order", seq_early, early);

        let control_seq = buffer.next_seq();

        let mut late = AgentCollaborationEvent::new("run-order", "agent-stream");
        late.agent_id = Some("peer-b".to_owned());
        late.operation_id = Some("stream:peer-b:0".to_owned());
        late.content = Some("after".to_owned());
        let seq_late = buffer.next_seq();
        buffer.push("run-order", seq_late, late);

        let flushed_before = buffer.take_before(control_seq);
        assert_eq!(flushed_before.len(), 1);
        assert_eq!(flushed_before[0].agent_id.as_deref(), Some("peer-a"));
        assert_eq!(flushed_before[0].content.as_deref(), Some("before"));
        assert_eq!(buffer.buffered_bytes(), "after".len());

        let flushed_after = buffer.take_all();
        assert_eq!(flushed_after.len(), 1);
        assert_eq!(flushed_after[0].agent_id.as_deref(), Some("peer-b"));
        assert_eq!(flushed_after[0].content.as_deref(), Some("after"));
    }

    #[test]
    fn push_delta_coalesces_in_place_and_consumes_single_seq_and_build() {
        let buffer = StreamBuffer::new(MAX_STREAM_BUFFER_BYTES);
        let mut build_calls = 0usize;

        for chunk in ["hel", "lo ", "", "world", "!"] {
            buffer.push_delta("run-coalesce", "agent-1", "stream:agent-1:0", chunk, || {
                build_calls += 1;
                let mut event = AgentCollaborationEvent::new("run-coalesce", "agent-stream");
                event.agent_id = Some("agent-1".to_owned());
                event.operation_id = Some("stream:agent-1:0".to_owned());
                event.content = Some(chunk.to_owned());
                event
            });
        }

        assert_eq!(build_calls, 1);
        assert_eq!(buffer.current_seq(), 1);
        assert_eq!(buffer.buffered_bytes(), "hello world!".len());

        let drained = buffer.take_all();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].content.as_deref(), Some("hello world!"));
        assert_eq!(buffer.buffered_bytes(), 0);

        // After draining, a subsequent delta misses and allocates a fresh seq + event.
        buffer.push_delta(
            "run-coalesce",
            "agent-1",
            "stream:agent-1:0",
            "next",
            || {
                build_calls += 1;
                let mut event = AgentCollaborationEvent::new("run-coalesce", "agent-stream");
                event.agent_id = Some("agent-1".to_owned());
                event.operation_id = Some("stream:agent-1:0".to_owned());
                event.content = Some("next".to_owned());
                event
            },
        );
        assert_eq!(build_calls, 2);
        assert_eq!(buffer.current_seq(), 2);
        let drained_next = buffer.take_all();
        assert_eq!(drained_next.len(), 1);
        assert_eq!(drained_next[0].content.as_deref(), Some("next"));
    }

    #[test]
    fn push_delta_empty_initial_delta_still_inserts_and_coalesces_subsequent() {
        let buffer = StreamBuffer::new(MAX_STREAM_BUFFER_BYTES);
        let mut build_calls = 0usize;

        buffer.push_delta("run-empty", "agent-1", "stream:agent-1:0", "", || {
            build_calls += 1;
            let mut event = AgentCollaborationEvent::new("run-empty", "agent-stream");
            event.agent_id = Some("agent-1".to_owned());
            event.operation_id = Some("stream:agent-1:0".to_owned());
            event.content = Some(String::new());
            event
        });
        assert_eq!(build_calls, 1);
        assert_eq!(buffer.current_seq(), 1);
        assert_eq!(buffer.buffered_bytes(), 0);

        buffer.push_delta("run-empty", "agent-1", "stream:agent-1:0", "abc", || {
            build_calls += 1;
            unreachable!("coalesced hit must not invoke build_event");
        });
        assert_eq!(build_calls, 1);
        assert_eq!(buffer.current_seq(), 1);
        assert_eq!(buffer.buffered_bytes(), 3);

        let drained = buffer.take_all();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].content.as_deref(), Some("abc"));
    }

    #[test]
    fn push_delta_enforces_fair_quota_and_global_cap_without_allocating_on_drop() {
        let buffer = StreamBuffer::new(MAX_STREAM_BUFFER_BYTES);
        buffer.set_active_peers(MAX_PARALLEL_CONCURRENCY);

        let mut build_calls = 0usize;
        let chunk = "f".repeat(1024);
        // Flooding peer pushes 64 KiB, well above its 16 KiB fair share.
        for _ in 0..64 {
            buffer.push_delta(
                "run-quota-delta",
                "peer-flood",
                "stream:peer-flood:0",
                &chunk,
                || {
                    build_calls += 1;
                    let mut event = AgentCollaborationEvent::new("run-quota-delta", "agent-stream");
                    event.agent_id = Some("peer-flood".to_owned());
                    event.operation_id = Some("stream:peer-flood:0".to_owned());
                    event.content = Some(chunk.clone());
                    event
                },
            );
        }
        assert!(buffer.state.lock().warned_drop);

        // Three sibling peers each push 16 KiB to fill the full 64 KiB global cap.
        let sibling_chunk = "s".repeat(1024);
        for peer in ["peer-b", "peer-c", "peer-d"] {
            let op_id = format!("stream:{peer}:0");
            for _ in 0..16 {
                buffer.push_delta("run-quota-delta", peer, &op_id, &sibling_chunk, || {
                    build_calls += 1;
                    let mut event = AgentCollaborationEvent::new("run-quota-delta", "agent-stream");
                    event.agent_id = Some(peer.to_owned());
                    event.operation_id = Some(op_id.clone());
                    event.content = Some(sibling_chunk.clone());
                    event
                });
            }
        }

        // A fifth peer arriving when the global 64 KiB cap is full is dropped without
        // invoking build_event or next_seq.
        let seq_before_global_drop = buffer.current_seq();
        buffer.push_delta(
            "run-quota-delta",
            "peer-e",
            "stream:peer-e:0",
            "over",
            || {
                unreachable!("overflowing miss must not invoke build_event");
            },
        );
        assert_eq!(buffer.current_seq(), seq_before_global_drop);

        // Only 4 entries were created across all 113 pushes -> 4 builds & 4 seqs.
        assert_eq!(build_calls, 4);
        assert_eq!(buffer.current_seq(), 4);
        assert_eq!(buffer.dropped_chars(), 48 * 1024 + "over".len());
        assert_eq!(buffer.buffered_bytes(), MAX_STREAM_BUFFER_BYTES);
    }

    #[test]
    fn push_delta_preserves_causal_take_before_ordering() {
        let buffer = StreamBuffer::new(MAX_STREAM_BUFFER_BYTES);
        buffer.set_active_peers(2);

        buffer.push_delta("run-order-delta", "peer-a", "stream:peer-a:0", "be", || {
            let mut event = AgentCollaborationEvent::new("run-order-delta", "agent-stream");
            event.agent_id = Some("peer-a".to_owned());
            event.operation_id = Some("stream:peer-a:0".to_owned());
            event.content = Some("be".to_owned());
            event
        });
        buffer.push_delta(
            "run-order-delta",
            "peer-a",
            "stream:peer-a:0",
            "fore",
            || {
                unreachable!("coalesced hit must not invoke build_event");
            },
        );

        let control_seq = buffer.next_seq();
        assert_eq!(control_seq, 1);

        buffer.push_delta("run-order-delta", "peer-b", "stream:peer-b:0", "af", || {
            let mut event = AgentCollaborationEvent::new("run-order-delta", "agent-stream");
            event.agent_id = Some("peer-b".to_owned());
            event.operation_id = Some("stream:peer-b:0".to_owned());
            event.content = Some("af".to_owned());
            event
        });
        buffer.push_delta(
            "run-order-delta",
            "peer-b",
            "stream:peer-b:0",
            "ter",
            || {
                unreachable!("coalesced hit must not invoke build_event");
            },
        );

        let flushed_before = buffer.take_before(control_seq);
        assert_eq!(flushed_before.len(), 1);
        assert_eq!(flushed_before[0].agent_id.as_deref(), Some("peer-a"));
        assert_eq!(flushed_before[0].content.as_deref(), Some("before"));
        assert_eq!(buffer.buffered_bytes(), "after".len());

        // Subsequent delta for peer-a after take_before gets a new seq after control_seq.
        buffer.push_delta(
            "run-order-delta",
            "peer-a",
            "stream:peer-a:0",
            "tail",
            || {
                let mut event = AgentCollaborationEvent::new("run-order-delta", "agent-stream");
                event.agent_id = Some("peer-a".to_owned());
                event.operation_id = Some("stream:peer-a:0".to_owned());
                event.content = Some("tail".to_owned());
                event
            },
        );
        assert_eq!(buffer.current_seq(), 4);

        let flushed_after = buffer.take_all();
        assert_eq!(flushed_after.len(), 2);
        assert_eq!(flushed_after[0].agent_id.as_deref(), Some("peer-b"));
        assert_eq!(flushed_after[0].content.as_deref(), Some("after"));
        assert_eq!(flushed_after[1].agent_id.as_deref(), Some("peer-a"));
        assert_eq!(flushed_after[1].content.as_deref(), Some("tail"));
    }
}
