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
    warned_drop: bool,
}

/// Bounded, coalescing buffer for `agent-stream` deltas.
///
/// Adjacent deltas for the same `(agent_id, operation_id)` are merged in-place
/// up to `cap_bytes`. Excess deltas are dropped into `dropped_chars` with a
/// rate-limited warning (on first drop, plus a summary in `finish_run`) rather
/// than growing memory without bound or failing control events.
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
                warned_drop: false,
            }),
            notify: Notify::new(),
            dropped_chars: AtomicUsize::new(0),
            next_seq: AtomicU64::new(0),
        }
    }

    pub(super) fn next_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::SeqCst)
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
            let would_overflow = state.buffered_bytes.saturating_add(delta_bytes) > self.cap_bytes
                || (existing_index.is_none() && state.buffered_bytes >= self.cap_bytes);
            if would_overflow {
                self.dropped_chars.fetch_add(delta_bytes, Ordering::Relaxed);
                if !state.warned_drop {
                    state.warned_drop = true;
                    log::warn!(
                        "Agent stream buffer reached {}-byte cap for run {run_id}; dropping stream deltas (further drops will be summarized on finish)",
                        self.cap_bytes
                    );
                }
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
        assert_eq!(map_document_event_type("unexpected"), None);
    }
}
