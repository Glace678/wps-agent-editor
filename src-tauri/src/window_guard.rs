//! Dirty-document close/quit coordination between the native shell and the
//! WebView renderer (wps_10 A1). Native close/quit never destroys a window
//! outright: it asks the renderer — which alone knows which tabs hold unsaved
//! edits — and only proceeds once every window resolves its save prompts.
//!
//! A single [`WindowGuard`] lives in [`crate::state::AppState`].

use std::collections::{HashMap, HashSet};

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
    /// Window labels currently considered occluded/hidden so repeated resize or
    /// focus events only emit `app:window-occluded` on real state transitions.
    occluded_windows: HashSet<String>,
    /// Per-window monotonic generation bumped on every resize/focus occlusion
    /// transition so a slow asynchronous `Focused(false)` visibility probe can
    /// never overwrite a newer `Focused(true)` or `Resized` state.
    occlusion_generations: HashMap<String, u64>,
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

    /// Mark the process as approved to exit or restart so `RunEvent::ExitRequested`
    /// lets the subsequent `app.exit(0)` / `app.request_restart()` proceed cleanly.
    pub(crate) fn approve_exit(&mut self) {
        self.exit_approved = true;
    }

    /// Whether the process is already approved to terminate.
    pub(crate) fn is_exit_approved(&self) -> bool {
        self.exit_approved
    }

    /// Whether a coordinated quit flow is currently armed.
    pub(crate) fn is_quit_armed(&self) -> bool {
        self.quit.armed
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
            self.quit.acknowledged.clear();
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
        self.quit.acknowledged.clear();
        self.quit.total = 0;
        self.exit_approved = false;
    }

    /// Advance the per-window occlusion generation before spawning an async
    /// visibility probe so any newer focus/resize/destroy invalidates it.
    pub(crate) fn bump_occlusion_generation(&mut self, label: &str) -> u64 {
        let entry = self
            .occlusion_generations
            .entry(label.to_owned())
            .or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    }

    /// Update the tracked occluded state for `label`, invalidating any in-flight
    /// async blur probes. Returns `true` only when the state changed so callers
    /// avoid flooding the WebView during drags.
    pub(crate) fn set_window_occluded(&mut self, label: &str, occluded: bool) -> bool {
        self.bump_occlusion_generation(label);
        if occluded {
            self.occluded_windows.insert(label.to_owned())
        } else {
            self.occluded_windows.remove(label)
        }
    }

    /// Apply an asynchronous occlusion probe only if no newer focus/resize/destroy
    /// transition superseded `generation`.
    pub(crate) fn set_window_occluded_if_generation(
        &mut self,
        label: &str,
        generation: u64,
        occluded: bool,
    ) -> bool {
        if self.occlusion_generations.get(label).copied() != Some(generation) {
            return false;
        }
        if occluded {
            self.occluded_windows.insert(label.to_owned())
        } else {
            self.occluded_windows.remove(label)
        }
    }

    /// A window was destroyed while a quit flow was active: its ack will never
    /// arrive, so release its label slot if still pending. Returns `Some(mode)`
    /// when it was the last pending window and the app must finalize exit/restart.
    pub(crate) fn note_window_destroyed(&mut self, label: &str) -> Option<ExitMode> {
        self.close_confirmed.remove(label);
        self.occluded_windows.remove(label);
        self.occlusion_generations.remove(label);
        if !self.quit.armed {
            return None;
        }
        self.confirm_quit(label)
    }

    /// Whether no window answered the quit request for `generation` yet. The
    /// unresponsive-renderer fallback uses this to force-exit only when every
    /// WebView is dead in the same quit flow; as soon as one renderer
    /// acknowledges, confirms, cancels, or closes this returns false.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn quit_completely_unanswered(&self, generation: u64) -> bool {
        self.quit.armed
            && self.quit.generation == generation
            && self.quit.acknowledged.is_empty()
            && self.quit.pending.len() == self.quit.total
    }

    /// Prune pending windows that never acknowledged `app:quit-requested` for
    /// `generation`. If no acknowledged pending windows remain, disarm the quit
    /// flow and return its armed [`ExitMode`] so the fallback timer can finalize
    /// exit. Otherwise keep the quit flow armed while healthy windows finish
    /// their save prompts.
    pub(crate) fn take_unanswered_quit(&mut self, generation: u64) -> Option<ExitMode> {
        if !self.quit.armed || self.quit.generation != generation {
            return None;
        }
        self.quit
            .pending
            .retain(|label| self.quit.acknowledged.contains(label));
        if self.quit.pending.is_empty() {
            let mode = self.quit.mode;
            self.quit.armed = false;
            self.quit.mode = ExitMode::Exit;
            self.quit.total = 0;
            self.quit.acknowledged.clear();
            Some(mode)
        } else {
            None
        }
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
        assert_eq!(guard.confirm_quit("main"), Some(ExitMode::Exit));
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
        assert!(guard.is_quit_armed());
        assert!(guard.ack_quit("main"));
        assert!(!guard.quit_completely_unanswered(first));
        guard.cancel_quit();
        assert!(!guard.is_quit_armed());
        assert!(!guard.ack_quit("main"), "ack ignored when quit is disarmed");
        assert_eq!(guard.confirm_quit("main"), None, "no exit after cancel");
        assert_eq!(guard.note_window_destroyed("doc-1"), None);
        assert!(!guard.quit_completely_unanswered(first));
        assert_eq!(guard.take_unanswered_quit(first), None);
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
        assert_eq!(
            guard.take_unanswered_quit(second),
            Some(ExitMode::Exit),
            "cancel must reset prior Restart mode back to Exit"
        );
    }

    #[test]
    fn unanswered_tracks_any_interaction() {
        // When every window has acknowledged receipt, the timeout must not
        // force-exit while users are still resolving save dialogs.
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.quit_completely_unanswered(generation));
        assert!(guard.ack_quit("main"));
        assert!(guard.ack_quit("doc-1"));
        assert!(!guard.quit_completely_unanswered(generation));
        assert_eq!(guard.take_unanswered_quit(generation), None);
        assert!(guard.is_quit_armed());

        // When one window confirmed while another never acknowledged, timeout
        // prunes the unresponsive window and completes the quit flow.
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.quit_completely_unanswered(generation));
        assert_eq!(guard.confirm_quit("main"), None);
        assert!(!guard.quit_completely_unanswered(generation));
        assert_eq!(guard.take_unanswered_quit(generation), Some(ExitMode::Exit));
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn partial_unresponsive_timeout_completes_when_healthy_window_already_confirmed() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();

        assert!(guard.ack_quit("main"));
        assert_eq!(guard.confirm_quit("main"), None);
        assert!(guard.is_quit_armed());

        // `doc-1` never acknowledged; timeout prunes it and completes exit.
        assert_eq!(guard.take_unanswered_quit(generation), Some(ExitMode::Exit));
        assert!(!guard.is_quit_armed());

        // Quit guard is disarmed so a subsequent quit flow can be armed cleanly.
        let next_generation = guard.arm_quit(["main"]).expect("can re-arm after timeout");
        assert_ne!(generation, next_generation);
        assert!(guard.is_quit_armed());
    }

    #[test]
    fn partial_unresponsive_timeout_preserves_acknowledged_window_prompt() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();

        // `main` acknowledged and is showing a save prompt; `doc-1` is dead.
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.take_unanswered_quit(generation), None);
        assert!(
            guard.is_quit_armed(),
            "acknowledged window must keep quit armed while its prompt is open"
        );

        // Once `main` finishes its prompt, quit completes immediately without
        // waiting on the pruned `doc-1` window.
        assert_eq!(guard.confirm_quit("main"), Some(ExitMode::Exit));
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn partial_unresponsive_timeout_preserves_restart_ignores_stale_gen_and_late_responses() {
        // Restart mode is preserved when timeout prunes the unresponsive window.
        let mut guard = WindowGuard::default();
        let restart_gen = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .unwrap();
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            guard.take_unanswered_quit(restart_gen),
            Some(ExitMode::Restart)
        );
        assert!(!guard.is_quit_armed());

        // Stale generation timeout does not prune windows in a newer quit flow.
        let mut guard = WindowGuard::default();
        let first_gen = guard.arm_quit(["main", "doc-1"]).unwrap();
        guard.cancel_quit();
        let second_gen = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert_ne!(first_gen, second_gen);
        assert!(guard.ack_quit("main"));
        assert_eq!(
            guard.take_unanswered_quit(first_gen),
            None,
            "stale generation timeout must be ignored"
        );
        assert_eq!(
            guard.confirm_quit("main"),
            None,
            "stale generation must not have pruned doc-1 from the active flow"
        );

        // Late ack/confirm from an already-pruned unresponsive window are safely ignored.
        let mut guard = WindowGuard::default();
        let generation = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .unwrap();
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.take_unanswered_quit(generation), None);
        assert!(
            !guard.ack_quit("doc-1"),
            "late ack from pruned window must return false"
        );
        assert_eq!(
            guard.confirm_quit("doc-1"),
            None,
            "late confirm from pruned window must return None"
        );
        assert!(guard.is_quit_armed());
        assert_eq!(guard.confirm_quit("main"), Some(ExitMode::Restart));
        assert!(!guard.is_quit_armed());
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
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.confirm_quit("doc-1"), Some(ExitMode::Exit));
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

    #[test]
    fn window_occluded_state_deduplicates_transitions_and_clears_on_destroy() {
        let mut guard = WindowGuard::default();
        assert!(!guard.set_window_occluded("main", false));
        assert!(guard.set_window_occluded("main", true));
        assert!(!guard.set_window_occluded("main", true));
        assert!(guard.set_window_occluded("main", false));
        assert!(!guard.set_window_occluded("main", false));

        assert!(guard.set_window_occluded("doc-1", true));
        assert_eq!(guard.note_window_destroyed("doc-1"), None);
        assert!(!guard.set_window_occluded("doc-1", false));
    }

    #[test]
    fn stale_async_occlusion_probe_cannot_overwrite_newer_focus_or_destroy() {
        let mut guard = WindowGuard::default();
        let blur_gen = guard.bump_occlusion_generation("main");
        // Focus returns before the async blur probe finishes.
        assert!(!guard.set_window_occluded("main", false));
        assert!(
            !guard.set_window_occluded_if_generation("main", blur_gen, true),
            "stale blur probe must not mark a refocused window occluded"
        );
        // A matching generation applies cleanly.
        let blur_gen_2 = guard.bump_occlusion_generation("main");
        assert!(guard.set_window_occluded_if_generation("main", blur_gen_2, true));
        // Destroying the window invalidates any in-flight probe.
        let blur_gen_3 = guard.bump_occlusion_generation("main");
        assert_eq!(guard.note_window_destroyed("main"), None);
        assert!(!guard.set_window_occluded_if_generation("main", blur_gen_3, true));
    }
}
