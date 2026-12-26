//! Dirty-document close/quit coordination between the native shell and the
//! WebView renderer (wps_10 A1). Native close/quit never destroys a window
//! outright: it asks the renderer — which alone knows which tabs hold unsaved
//! edits — and only proceeds once every window resolves its save prompts.
//!
//! A single [`WindowGuard`] lives in [`crate::state::AppState`].

use std::collections::HashSet;

#[derive(Default)]
pub(crate) struct WindowGuard {
    /// Window labels explicitly allowed to close after the renderer resolved
    /// every dirty tab in that window.
    close_confirmed: HashSet<String>,
    quit: QuitGuard,
}

#[derive(Default)]
struct QuitGuard {
    /// A quit flow is in progress and windows must ack before exit.
    armed: bool,
    /// Monotonically incremented each time a quit flow is armed so a stale
    /// unresponsive-renderer fallback timer from a cancelled quit can never
    /// force-exit a later quit flow.
    generation: u64,
    /// Window labels yet to confirm (or be destroyed). Tracked by label rather
    /// than a bare counter so duplicate confirms or a confirm followed by
    /// destroy on one window can never cancel out another window's save prompt.
    pending: HashSet<String>,
    /// Window labels whose renderer acknowledged receipt of
    /// `app:quit-requested` for the active quit generation.
    acknowledged: HashSet<String>,
    /// Total windows captured at arm time; lets the unresponsive-renderer
    /// fallback distinguish "no renderer answered at all" from "a human is
    /// slowly working through prompts".
    total: usize,
}

impl WindowGuard {
    /// Remove and return whether this window may close right now because its
    /// renderer already resolved its dirty tabs. The token is one-shot: the
    /// native `CloseRequested` handler consumes it so later unconfirmed closes
    /// are guarded again.
    pub(crate) fn take_close_allowed(&mut self, label: &str) -> bool {
        self.close_confirmed.remove(label)
    }

    /// Mark this window as cleared to close (renderer finished its save flow).
    pub(crate) fn mark_close_confirmed(&mut self, label: &str) {
        self.close_confirmed.insert(label.to_owned());
    }

    /// Whether a coordinated quit flow is currently armed.
    pub(crate) fn is_quit_armed(&self) -> bool {
        self.quit.armed
    }

    /// Begin a quit flow for the given window labels. Returns `None` if no
    /// windows exist or if a quit flow is already armed (duplicate
    /// menu/shortcut invocation — ignore). Otherwise returns the new quit
    /// generation token for the unresponsive-renderer fallback timer.
    pub(crate) fn arm_quit<I, S>(&mut self, labels: I) -> Option<u64>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        if self.quit.armed {
            return None;
        }
        let pending: HashSet<String> = labels.into_iter().map(Into::into).collect();
        if pending.is_empty() {
            return None;
        }
        self.quit.generation = self.quit.generation.wrapping_add(1);
        self.quit.armed = true;
        self.quit.total = pending.len();
        self.quit.pending = pending;
        self.quit.acknowledged.clear();
        Some(self.quit.generation)
    }

    /// Record that a window's renderer received `app:quit-requested` and is
    /// alive to process its dirty-document prompts.
    pub(crate) fn ack_quit(&mut self, label: &str) -> bool {
        if !self.quit.armed || !self.quit.pending.contains(label) {
            return false;
        }
        self.quit.acknowledged.insert(label.to_owned());
        true
    }

    /// One window's renderer finished (saved or discarded every dirty tab).
    /// Returns true when the last pending window confirmed and the app must exit.
    pub(crate) fn confirm_quit(&mut self, label: &str) -> bool {
        if !self.quit.armed {
            return false;
        }
        if !self.quit.pending.remove(label) {
            return false;
        }
        if self.quit.pending.is_empty() {
            self.quit.armed = false;
            self.quit.total = 0;
            self.quit.acknowledged.clear();
            true
        } else {
            false
        }
    }

    /// Abort the whole flow (a user pressed Cancel in any window).
    pub(crate) fn cancel_quit(&mut self) {
        self.quit.armed = false;
        self.quit.pending.clear();
        self.quit.acknowledged.clear();
        self.quit.total = 0;
    }

    /// A window was destroyed while a quit flow was active: its ack will never
    /// arrive, so release its label slot if still pending. Returns true when it
    /// was the last pending window and the app must exit.
    pub(crate) fn note_window_destroyed(&mut self, label: &str) -> bool {
        self.close_confirmed.remove(label);
        if !self.quit.armed {
            return false;
        }
        self.confirm_quit(label)
    }

    /// Whether no window answered the quit request for `generation` yet. The
    /// unresponsive-renderer fallback uses this to force-exit only when every
    /// WebView is dead in the same quit flow; as soon as one renderer
    /// acknowledges, confirms, cancels, or closes this returns false.
    pub(crate) fn quit_completely_unanswered(&self, generation: u64) -> bool {
        self.quit.armed
            && self.quit.generation == generation
            && self.quit.acknowledged.is_empty()
            && self.quit.pending.len() == self.quit.total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_token_is_one_shot() {
        let mut guard = WindowGuard::default();
        assert!(!guard.take_close_allowed("main"));
        guard.mark_close_confirmed("main");
        assert!(guard.take_close_allowed("main"));
        assert!(!guard.take_close_allowed("main"));
    }

    #[test]
    fn empty_window_set_does_not_arm_quit() {
        let mut guard = WindowGuard::default();
        assert!(!guard.is_quit_armed());
        assert!(guard.arm_quit(Vec::<String>::new()).is_none());
        assert!(!guard.is_quit_armed());
        assert!(!guard.quit_completely_unanswered(0));
        let generation = guard.arm_quit(["main"]).expect("single window arms quit");
        assert!(guard.is_quit_armed());
        assert!(guard.quit_completely_unanswered(generation));
        assert!(guard.confirm_quit("main"));
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn quit_flow_waits_for_every_distinct_window() {
        let mut guard = WindowGuard::default();
        assert!(guard.arm_quit(["main", "doc-1"]).is_some());
        assert!(
            guard.arm_quit(["main", "doc-1"]).is_none(),
            "duplicate arm is ignored"
        );
        assert!(!guard.confirm_quit("main"));
        assert!(
            !guard.confirm_quit("main"),
            "duplicate confirmation from the same window must not satisfy another window"
        );
        assert!(
            !guard.note_window_destroyed("main"),
            "destroying an already-confirmed window must not satisfy another window"
        );
        assert!(
            guard.confirm_quit("doc-1"),
            "last pending window triggers exit"
        );
    }

    #[test]
    fn destroyed_window_releases_its_slot() {
        let mut guard = WindowGuard::default();
        guard.arm_quit(["main", "doc-1"]);
        assert!(!guard.confirm_quit("main"));
        assert!(guard.note_window_destroyed("doc-1"));
    }

    #[test]
    fn cancel_disarms_and_invalidates_prior_fallback_generation() {
        let mut guard = WindowGuard::default();
        let first = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.is_quit_armed());
        assert!(guard.ack_quit("main"));
        assert!(!guard.quit_completely_unanswered(first));
        guard.cancel_quit();
        assert!(!guard.is_quit_armed());
        assert!(!guard.ack_quit("main"), "ack ignored when quit is disarmed");
        assert!(!guard.confirm_quit("main"), "no exit after cancel");
        assert!(!guard.note_window_destroyed("doc-1"));
        assert!(!guard.quit_completely_unanswered(first));
        let second = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert_ne!(first, second);
        assert!(guard.is_quit_armed());
        assert!(
            !guard.quit_completely_unanswered(first),
            "stale timer from quit #1 must not force-exit quit #2"
        );
        assert!(
            guard.quit_completely_unanswered(second),
            "subsequent quit generation starts with an empty acknowledged set"
        );
    }

    #[test]
    fn unanswered_tracks_any_interaction() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.quit_completely_unanswered(generation));
        assert!(!guard.confirm_quit("main"));
        assert!(!guard.quit_completely_unanswered(generation));
    }

    #[test]
    fn receipt_ack_disarms_unresponsive_fallback_without_confirming_quit() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.quit_completely_unanswered(generation));
        assert!(
            !guard.ack_quit("unknown"),
            "ack from a non-pending window must not disarm the fallback timer"
        );
        assert!(guard.quit_completely_unanswered(generation));

        assert!(guard.ack_quit("main"));
        assert!(
            !guard.quit_completely_unanswered(generation),
            "receipt ack must disarm the dead-renderer fallback while dialogs are open"
        );
        assert!(
            guard.is_quit_armed(),
            "receipt ack must keep the quit flow armed until all windows confirm"
        );
        assert!(!guard.confirm_quit("main"));
        assert!(guard.confirm_quit("doc-1"));
        assert!(!guard.is_quit_armed());

        // A later quit generation must start with an empty acknowledged set.
        let next_generation = guard.arm_quit(["main"]).unwrap();
        assert_ne!(generation, next_generation);
        assert!(guard.quit_completely_unanswered(next_generation));
    }

    #[test]
    fn unresponsive_fallback_stays_armed_when_no_window_acknowledges() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.is_quit_armed());
        assert!(
            guard.quit_completely_unanswered(generation),
            "with zero acks/confirms/cancels/closes, fallback timer remains active"
        );
    }
}
