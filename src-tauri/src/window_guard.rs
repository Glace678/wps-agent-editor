//! Dirty-document close/quit coordination between the native shell and the
//! WebView renderer (wps_10 A1). Native close/quit never destroys a window
//! outright: it asks the renderer — which alone knows which tabs hold unsaved
//! edits — and only proceeds once every window resolves its save prompts.
//!
//! A single [`WindowGuard`] lives in [`crate::state::AppState`].

use std::collections::HashSet;

/// Final process action once a guarded quit flow completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ExitMode {
    #[default]
    Exit,
    Restart,
}

#[derive(Default)]
pub(crate) struct WindowGuard {
    /// Window labels explicitly allowed to close after the renderer resolved
    /// every dirty tab in that window.
    close_confirmed: HashSet<String>,
    /// Set once a guarded quit/restart (or headless smoke mode) has been
    /// approved to terminate the process so `RunEvent::ExitRequested` lets
    /// `app.exit(0)` or `app.request_restart()` proceed without recursion.
    exit_approved: bool,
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
    /// Final shell action once every pending window confirms (or is destroyed).
    mode: ExitMode,
    /// Window labels yet to confirm (or be destroyed). Tracked by label rather
    /// than a bare counter so duplicate confirms or a confirm followed by
    /// destroy on one window can never cancel out another window's save prompt.
    pending: HashSet<String>,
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

    /// Mark the process as approved to exit or restart so `RunEvent::ExitRequested`
    /// lets the subsequent `app.exit(0)` / `app.request_restart()` proceed cleanly.
    pub(crate) fn approve_exit(&mut self) {
        self.exit_approved = true;
    }

    /// Whether the process is already approved to terminate.
    pub(crate) fn is_exit_approved(&self) -> bool {
        self.exit_approved
    }

    /// Begin a quit flow for the given window labels using [`ExitMode::Exit`].
    #[cfg(test)]
    pub(crate) fn arm_quit<I, S>(&mut self, labels: I) -> Option<u64>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.arm_quit_with_mode(labels, ExitMode::Exit)
    }

    /// Begin a quit flow for the given window labels and final [`ExitMode`].
    /// Returns `None` if no windows exist, if exit is already approved, or if a
    /// quit flow is already armed (duplicate menu/shortcut invocation — ignore).
    /// Otherwise returns the new quit generation token for the
    /// unresponsive-renderer fallback timer.
    pub(crate) fn arm_quit_with_mode<I, S>(&mut self, labels: I, mode: ExitMode) -> Option<u64>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        if self.quit.armed || self.exit_approved {
            return None;
        }
        let pending: HashSet<String> = labels.into_iter().map(Into::into).collect();
        if pending.is_empty() {
            return None;
        }
        self.quit.generation = self.quit.generation.wrapping_add(1);
        self.quit.armed = true;
        self.quit.mode = mode;
        self.quit.total = pending.len();
        self.quit.pending = pending;
        Some(self.quit.generation)
    }

    /// One window's renderer finished (saved or discarded every dirty tab).
    /// Returns `Some(mode)` when the last pending window confirmed and the app
    /// must finalize its exit or restart.
    pub(crate) fn confirm_quit(&mut self, label: &str) -> Option<ExitMode> {
        if !self.quit.armed {
            return None;
        }
        if !self.quit.pending.remove(label) {
            return None;
        }
        if self.quit.pending.is_empty() {
            let mode = self.quit.mode;
            self.quit.armed = false;
            self.quit.mode = ExitMode::Exit;
            self.quit.total = 0;
            Some(mode)
        } else {
            None
        }
    }

    /// Abort the whole flow (a user pressed Cancel in any window).
    pub(crate) fn cancel_quit(&mut self) {
        self.quit.armed = false;
        self.quit.mode = ExitMode::Exit;
        self.quit.pending.clear();
        self.quit.total = 0;
        self.exit_approved = false;
    }

    /// A window was destroyed while a quit flow was active: its ack will never
    /// arrive, so release its label slot if still pending. Returns `Some(mode)`
    /// when it was the last pending window and the app must finalize exit/restart.
    pub(crate) fn note_window_destroyed(&mut self, label: &str) -> Option<ExitMode> {
        self.close_confirmed.remove(label);
        if !self.quit.armed {
            return None;
        }
        self.confirm_quit(label)
    }

    /// Whether no window answered the quit request for `generation` yet. The
    /// unresponsive-renderer fallback uses this to force-exit only when every
    /// WebView is dead in the same quit flow; as soon as one human interacts
    /// (an ack, a closed window, or a cancel/re-arm) this returns false.
    pub(crate) fn quit_completely_unanswered(&self, generation: u64) -> bool {
        self.quit.armed
            && self.quit.generation == generation
            && self.quit.pending.len() == self.quit.total
    }

    /// If `generation` is still completely unanswered, disarm the quit flow and
    /// return its armed [`ExitMode`] so the fallback timer can finalize exit.
    pub(crate) fn take_unanswered_quit(&mut self, generation: u64) -> Option<ExitMode> {
        if !self.quit_completely_unanswered(generation) {
            return None;
        }
        let mode = self.quit.mode;
        self.quit.armed = false;
        self.quit.mode = ExitMode::Exit;
        self.quit.pending.clear();
        self.quit.total = 0;
        Some(mode)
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
        assert!(guard.arm_quit(Vec::<String>::new()).is_none());
        assert!(!guard.quit_completely_unanswered(0));
        let generation = guard.arm_quit(["main"]).expect("single window arms quit");
        assert!(guard.quit_completely_unanswered(generation));
        assert_eq!(guard.confirm_quit("main"), Some(ExitMode::Exit));
    }

    #[test]
    fn quit_flow_waits_for_every_distinct_window() {
        let mut guard = WindowGuard::default();
        assert!(guard.arm_quit(["main", "doc-1"]).is_some());
        assert!(
            guard.arm_quit(["main", "doc-1"]).is_none(),
            "duplicate arm is ignored"
        );
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            guard.confirm_quit("main"),
            None,
            "duplicate confirmation from the same window must not satisfy another window"
        );
        assert_eq!(
            guard.note_window_destroyed("main"),
            None,
            "destroying an already-confirmed window must not satisfy another window"
        );
        assert_eq!(
            guard.confirm_quit("doc-1"),
            Some(ExitMode::Exit),
            "last pending window triggers exit"
        );
    }

    #[test]
    fn destroyed_window_releases_its_slot() {
        let mut guard = WindowGuard::default();
        guard.arm_quit(["main", "doc-1"]);
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.note_window_destroyed("doc-1"), Some(ExitMode::Exit));
    }

    #[test]
    fn cancel_disarms_and_invalidates_prior_fallback_generation() {
        let mut guard = WindowGuard::default();
        let first = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .unwrap();
        guard.cancel_quit();
        assert_eq!(guard.confirm_quit("main"), None, "no exit after cancel");
        assert_eq!(guard.note_window_destroyed("doc-1"), None);
        assert!(!guard.quit_completely_unanswered(first));
        assert_eq!(guard.take_unanswered_quit(first), None);
        let second = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert_ne!(first, second);
        assert!(
            !guard.quit_completely_unanswered(first),
            "stale timer from quit #1 must not force-exit quit #2"
        );
        assert!(guard.quit_completely_unanswered(second));
        assert_eq!(
            guard.take_unanswered_quit(second),
            Some(ExitMode::Exit),
            "cancel must reset prior Restart mode back to Exit"
        );
    }

    #[test]
    fn unanswered_tracks_any_interaction() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.quit_completely_unanswered(generation));
        assert_eq!(guard.confirm_quit("main"), None);
        assert!(!guard.quit_completely_unanswered(generation));
        assert_eq!(guard.take_unanswered_quit(generation), None);
    }

    #[test]
    fn restart_mode_is_preserved_across_multi_window_confirm_destroy_and_fallback() {
        // Confirm path.
        let mut guard = WindowGuard::default();
        let gen_confirm = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .expect("arms restart flow");
        assert!(guard.quit_completely_unanswered(gen_confirm));
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.confirm_quit("doc-1"), Some(ExitMode::Restart));
        assert_eq!(
            guard.confirm_quit("doc-1"),
            None,
            "completed flow cannot fire twice"
        );

        // Destroy path (last pending window destroyed while another window remains open).
        let mut guard = WindowGuard::default();
        guard.mark_close_confirmed("doc-1");
        guard
            .arm_quit_with_mode(["main", "doc-1", "doc-2"], ExitMode::Restart)
            .expect("arms multi-window restart flow");
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.confirm_quit("doc-2"), None);
        assert_eq!(
            guard.note_window_destroyed("doc-1"),
            Some(ExitMode::Restart),
            "destroying the last pending window completes the restart flow"
        );
        assert!(
            !guard.take_close_allowed("doc-1"),
            "destroyed window clears its close_confirmed token"
        );

        // Fallback timer path.
        let mut guard = WindowGuard::default();
        let gen_timeout = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .expect("arms restart flow for timeout");
        assert_eq!(
            guard.take_unanswered_quit(gen_timeout),
            Some(ExitMode::Restart)
        );
        assert_eq!(
            guard.take_unanswered_quit(gen_timeout),
            None,
            "fallback consumption disarms the flow"
        );
    }

    #[test]
    fn approved_exit_prevents_rearming_and_resets_on_cancel() {
        let mut guard = WindowGuard::default();
        assert!(!guard.is_exit_approved());
        guard.approve_exit();
        assert!(guard.is_exit_approved());
        assert!(
            guard.arm_quit(["main"]).is_none(),
            "already-approved exit must not arm a new quit flow"
        );
        assert!(
            guard
                .arm_quit_with_mode(["main"], ExitMode::Restart)
                .is_none(),
            "already-approved exit must not arm a new restart flow"
        );

        guard.cancel_quit();
        assert!(!guard.is_exit_approved());
        assert!(guard.arm_quit(["main"]).is_some());
    }
}
