//! Dirty-document close/quit coordination between the native shell and the
//! WebView renderer (wps_10 A1). Native close/quit never destroys a window
//! outright: it asks the renderer — which alone knows which tabs hold unsaved
//! edits — and only proceeds once every window resolves its save prompts.
//!
//! A single [`WindowGuard`] lives in [`crate::state::AppState`].

use std::collections::{HashMap, HashSet};
use tokio::sync::oneshot;

/// Final process action once a guarded quit flow completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ExitMode {
    #[default]
    Exit,
    Restart,
}

/// Outcome of a deferred restart confirmation flow awaited by `app_update_install`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DeferredRestartOutcome {
    Confirmed,
    Cancelled,
}

/// Outcome of expiring unacknowledged windows when the quit fallback timer fires.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct QuitTimeoutOutcome {
    /// Sorted window labels dropped because their renderer never acknowledged
    /// `app:quit-requested`.
    pub(crate) expired_labels: Vec<String>,
    /// Preserved [`ExitMode`] when dropping unacknowledged windows leaves no
    /// pending windows and disarms the quit flow.
    pub(crate) completed_mode: Option<ExitMode>,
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
    /// Most-recently-focused window labels ordered from newest (index 0) to
    /// oldest, used to route external opens and non-key menu actions when no
    /// window is instantaneously focused.
    focus_mru: Vec<String>,
    /// Per-window active native file dialog lease token (`window_label -> token`)
    /// preventing concurrent stacked file dialogs within the same window.
    active_file_dialogs: HashMap<String, u64>,
    /// Monotonically increasing generation token for file dialog leases so a
    /// delayed release from a superseded dialog can never clear a newer lease.
    next_file_dialog_token: u64,
    /// Set once a guarded quit/restart (or headless smoke mode) has been
    /// approved to terminate the process so `RunEvent::ExitRequested` lets
    /// `app.exit(0)` or `app.request_restart()` proceed without recursion.
    exit_approved: bool,
    quit: QuitGuard,
}

/// RAII lease guarding a single in-flight native file dialog for a window.
/// Releases the matching `(label, token)` slot on drop regardless of whether
/// the dialog completed, was cancelled, panicked, or had its future dropped.
pub(crate) struct FileDialogLease<'a> {
    guard: &'a parking_lot::Mutex<WindowGuard>,
    label: String,
    token: u64,
}

impl<'a> FileDialogLease<'a> {
    pub(crate) fn try_acquire(
        guard: &'a parking_lot::Mutex<WindowGuard>,
        label: &str,
    ) -> Option<Self> {
        let token = guard.lock().try_acquire_file_dialog(label)?;
        Some(Self {
            guard,
            label: label.to_owned(),
            token,
        })
    }
}

impl Drop for FileDialogLease<'_> {
    fn drop(&mut self) {
        self.guard
            .lock()
            .release_file_dialog(&self.label, self.token);
    }
}

#[derive(Default)]
struct QuitGuard {
    /// A quit flow is in progress and windows must ack before exit.
    armed: bool,
    /// A deferred update restart has been confirmed by all windows and is now
    /// preparing its health transaction / installing the payload on disk before
    /// calling `finalize_exit`. Keeps `is_quit_armed()` true so new windows and
    /// concurrent quit flows remain blocked until installation finishes or fails.
    deferred_install_in_progress: bool,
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
    /// Optional channel notified when a deferred restart flow finishes
    /// (confirmed or cancelled) instead of immediately finalizing exit.
    deferred_restart: Option<oneshot::Sender<DeferredRestartOutcome>>,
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

    /// Whether a coordinated quit flow or post-confirm deferred update install
    /// is currently armed.
    pub(crate) fn is_quit_armed(&self) -> bool {
        self.quit.armed || self.quit.deferred_install_in_progress
    }

    /// Re-verify quit/restart state after a new window finishes `.build()`.
    ///
    /// Window construction cannot hold the `WindowGuard` mutex because native
    /// window creation may synchronously dispatch events that re-enter the
    /// guard. If a quit, deferred restart, deferred install, or final exit was
    /// initiated while `.build()` was in flight and `label` was not captured
    /// in `quit.pending`, reject the window so the caller destroys and revokes
    /// it immediately instead of leaving an untracked window alive.
    pub(crate) fn finalize_window_creation(&self, label: &str) -> Result<(), String> {
        if self.exit_approved
            || self.quit.deferred_install_in_progress
            || (self.quit.armed && !self.quit.pending.contains(label))
        {
            return Err("application is quitting".to_owned());
        }
        Ok(())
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
    /// quit flow is already armed (duplicate menu/shortcut invocation — ignore,
    /// except that an armed [`ExitMode::Exit`] flow is upgraded to
    /// [`ExitMode::Restart`] when a restart is requested).
    /// Otherwise returns the new quit generation token for the
    /// unresponsive-renderer fallback timer.
    pub(crate) fn arm_quit_with_mode<I, S>(&mut self, labels: I, mode: ExitMode) -> Option<u64>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        if self.exit_approved || self.quit.deferred_install_in_progress {
            return None;
        }
        if self.quit.armed {
            if mode == ExitMode::Restart {
                self.quit.mode = ExitMode::Restart;
            }
            return None;
        }
        let pending: HashSet<String> = labels.into_iter().map(Into::into).collect();
        if pending.is_empty() {
            return None;
        }
        self.quit.generation = self.quit.generation.wrapping_add(1);
        self.quit.armed = true;
        self.quit.deferred_install_in_progress = false;
        self.quit.mode = mode;
        self.quit.pending = pending;
        self.quit.acknowledged.clear();
        self.quit.deferred_restart = None;
        Some(self.quit.generation)
    }

    /// Begin a deferred-restart confirmation flow for the given window labels.
    pub(crate) fn arm_deferred_restart<I, S>(
        &mut self,
        labels: I,
    ) -> Option<(u64, oneshot::Receiver<DeferredRestartOutcome>)>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        if self.is_quit_armed() || self.exit_approved {
            return None;
        }
        let pending: HashSet<String> = labels.into_iter().map(Into::into).collect();
        if pending.is_empty() {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        self.quit.generation = self.quit.generation.wrapping_add(1);
        self.quit.armed = true;
        self.quit.deferred_install_in_progress = false;
        self.quit.mode = ExitMode::Restart;
        self.quit.pending = pending;
        self.quit.acknowledged.clear();
        self.quit.deferred_restart = Some(tx);
        Some((self.quit.generation, rx))
    }

    /// Enter the post-confirm deferred-install state immediately when no
    /// windows are open, blocking new windows and concurrent quits until
    /// [`Self::release_deferred_restart`] runs.
    pub(crate) fn begin_deferred_install(&mut self) -> Option<u64> {
        if self.is_quit_armed() || self.exit_approved {
            return None;
        }
        self.quit.generation = self.quit.generation.wrapping_add(1);
        self.quit.armed = false;
        self.quit.deferred_install_in_progress = true;
        self.quit.mode = ExitMode::Restart;
        self.quit.pending.clear();
        self.quit.acknowledged.clear();
        self.quit.deferred_restart = None;
        Some(self.quit.generation)
    }

    /// Release a deferred restart / install lease if `generation` is still the
    /// active quit generation. Safe to call from an RAII drop guard after
    /// `finalize_exit`, on install failure, on cancel, or on future drop.
    pub(crate) fn release_deferred_restart(&mut self, generation: u64) {
        if self.quit.generation != generation {
            return;
        }
        if let Some(tx) = self.quit.deferred_restart.take() {
            let _ = tx.send(DeferredRestartOutcome::Cancelled);
        }
        self.quit.armed = false;
        self.quit.deferred_install_in_progress = false;
        self.quit.mode = ExitMode::Exit;
        self.quit.pending.clear();
        self.quit.acknowledged.clear();
    }

    fn complete_armed_quit(&mut self) -> Option<ExitMode> {
        let mode = self.quit.mode;
        self.quit.armed = false;
        self.quit.mode = ExitMode::Exit;
        self.quit.pending.clear();
        self.quit.acknowledged.clear();
        if let Some(tx) = self.quit.deferred_restart.take() {
            self.quit.deferred_install_in_progress = true;
            let _ = tx.send(DeferredRestartOutcome::Confirmed);
            None
        } else {
            Some(mode)
        }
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
    /// must finalize its exit or restart immediately. For deferred restarts,
    /// signals [`DeferredRestartOutcome::Confirmed`] and returns `None`.
    pub(crate) fn confirm_quit(&mut self, label: &str) -> Option<ExitMode> {
        if !self.quit.armed {
            return None;
        }
        if !self.quit.pending.remove(label) {
            return None;
        }
        self.quit.acknowledged.remove(label);
        if self.quit.pending.is_empty() {
            self.complete_armed_quit()
        } else {
            None
        }
    }

    /// Abort the whole flow (a user pressed Cancel in any window).
    /// Returns `true` if an active quit flow was cancelled, or `false` if exit
    /// was already approved or no quit flow was armed.
    pub(crate) fn cancel_quit(&mut self) -> bool {
        if self.exit_approved {
            return false;
        }
        if let Some(tx) = self.quit.deferred_restart.take() {
            let _ = tx.send(DeferredRestartOutcome::Cancelled);
        }
        let was_armed = self.quit.armed;
        self.quit.armed = false;
        self.quit.deferred_install_in_progress = false;
        self.quit.mode = ExitMode::Exit;
        self.quit.pending.clear();
        self.quit.acknowledged.clear();
        was_armed
    }

    /// Abort an active quit flow if `label` is currently participating (present
    /// in `pending` or `acknowledged`). Used when a participating window reloads
    /// so `quit.armed` does not stay wedged after the renderer resets.
    pub(crate) fn cancel_quit_if_participant(&mut self, label: &str) -> bool {
        if !self.quit.armed {
            return false;
        }
        if !self.quit.pending.contains(label) && !self.quit.acknowledged.contains(label) {
            return false;
        }
        self.cancel_quit()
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

    /// Record that `label` just received native window focus, moving it to the
    /// front of the MRU list without duplicating existing entries.
    pub(crate) fn note_window_focused(&mut self, label: &str) {
        if self.focus_mru.first().map(String::as_str) == Some(label) {
            return;
        }
        self.focus_mru.retain(|item| item != label);
        self.focus_mru.insert(0, label.to_owned());
    }

    /// Returns a snapshot of window labels ordered from most-recently-focused
    /// to least-recently-focused so callers can resolve target windows without
    /// holding the `WindowGuard` mutex across window queries.
    pub(crate) fn focus_mru_snapshot(&self) -> Vec<String> {
        self.focus_mru.clone()
    }

    /// Returns a snapshot of currently occluded/hidden window labels so callers
    /// can check other windows' visibility without holding the `WindowGuard`
    /// lock across other `AppState` locks.
    pub(crate) fn occluded_windows_snapshot(&self) -> HashSet<String> {
        self.occluded_windows.clone()
    }

    /// Acquire an exclusive in-flight native file dialog lease for `label`.
    /// Returns `None` if `label` already has a native file dialog open.
    pub(crate) fn try_acquire_file_dialog(&mut self, label: &str) -> Option<u64> {
        if self.active_file_dialogs.contains_key(label) {
            return None;
        }
        self.next_file_dialog_token = self.next_file_dialog_token.wrapping_add(1);
        let token = self.next_file_dialog_token;
        self.active_file_dialogs.insert(label.to_owned(), token);
        Some(token)
    }

    /// Release an in-flight native file dialog lease for `label` only if the
    /// active entry still matches `token`.
    pub(crate) fn release_file_dialog(&mut self, label: &str, token: u64) {
        if self.active_file_dialogs.get(label).copied() == Some(token) {
            self.active_file_dialogs.remove(label);
        }
    }

    /// A window was destroyed while a quit flow was active: its ack will never
    /// arrive, so release its label slot if still pending. Returns `Some(mode)`
    /// when it was the last pending window and the app must finalize exit/restart.
    pub(crate) fn note_window_destroyed(&mut self, label: &str) -> Option<ExitMode> {
        self.close_confirmed.remove(label);
        self.occluded_windows.remove(label);
        self.occlusion_generations.remove(label);
        self.focus_mru.retain(|item| item != label);
        self.active_file_dialogs.remove(label);
        if !self.quit.armed {
            return None;
        }
        if !self.quit.pending.remove(label) {
            return None;
        }
        self.quit.acknowledged.remove(label);
        if self.quit.pending.is_empty() {
            self.complete_armed_quit()
        } else {
            None
        }
    }

    /// Expire any still-pending windows for `generation` that have not
    /// acknowledged `app:quit-requested`.
    ///
    /// Acknowledged windows remain in `pending` with `quit.armed == true` so
    /// user-facing save prompts stay active until confirmed, cancelled, or
    /// destroyed. If dropping unacknowledged windows empties `pending`, the
    /// quit flow is disarmed and its preserved [`ExitMode`] is returned.
    pub(crate) fn expire_unacknowledged_quit(&mut self, generation: u64) -> QuitTimeoutOutcome {
        if !self.quit.armed || self.quit.generation != generation {
            return QuitTimeoutOutcome::default();
        }
        let mut expired_labels: Vec<String> = self
            .quit
            .pending
            .iter()
            .filter(|label| !self.quit.acknowledged.contains(label.as_str()))
            .cloned()
            .collect();
        expired_labels.sort();

        self.quit
            .pending
            .retain(|label| self.quit.acknowledged.contains(label));

        let completed_mode = if self.quit.pending.is_empty() {
            self.complete_armed_quit()
        } else {
            None
        };

        QuitTimeoutOutcome {
            expired_labels,
            completed_mode,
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
        assert_eq!(
            guard.expire_unacknowledged_quit(0),
            QuitTimeoutOutcome::default()
        );
        let generation = guard.arm_quit(["main"]).expect("single window arms quit");
        assert!(guard.is_quit_armed());
        assert_eq!(
            guard.expire_unacknowledged_quit(generation.wrapping_add(1)),
            QuitTimeoutOutcome::default(),
            "non-matching generation must not expire an active quit"
        );
        assert!(guard.is_quit_armed());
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
        assert!(guard.cancel_quit());
        assert!(!guard.is_quit_armed());
        assert!(
            !guard.cancel_quit(),
            "second cancel when already disarmed returns false"
        );
        assert!(!guard.ack_quit("main"), "ack ignored when quit is disarmed");
        assert_eq!(guard.confirm_quit("main"), None, "no exit after cancel");
        assert_eq!(guard.note_window_destroyed("doc-1"), None);
        assert_eq!(
            guard.expire_unacknowledged_quit(first),
            QuitTimeoutOutcome::default()
        );
        let second = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert_ne!(first, second);
        assert!(guard.is_quit_armed());
        assert_eq!(
            guard.expire_unacknowledged_quit(first),
            QuitTimeoutOutcome::default(),
            "stale timer from quit #1 must not expire windows in quit #2"
        );
        assert!(guard.is_quit_armed());
        assert_eq!(
            guard.expire_unacknowledged_quit(second),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned(), "main".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            },
            "cancel must reset prior Restart mode back to Exit and clear prior acks"
        );
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn partial_ack_expiration_completes_exit_after_responsive_window_confirms() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "document-1"]).unwrap();
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.confirm_quit("main"), None);
        assert!(guard.is_quit_armed());

        // document-1 never acknowledged; timeout expires only document-1 and finalizes Exit.
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["document-1".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            }
        );
        assert!(!guard.is_quit_armed());
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome::default(),
            "subsequent expiration on disarmed flow is a no-op"
        );
        assert!(
            guard.arm_quit(["main"]).is_some(),
            "disarmed guard accepts new quit flows without permanent lockout"
        );
    }

    #[test]
    fn partial_ack_expiration_preserves_acknowledged_window_with_open_dialog() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "document-1"]).unwrap();
        assert!(
            !guard.ack_quit("unknown"),
            "ack from a non-pending window must be ignored"
        );
        assert!(guard.ack_quit("main"));

        // Timeout drops only unacknowledged document-1 while main keeps its save dialog open.
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["document-1".to_owned()],
                completed_mode: None,
            }
        );
        assert!(
            guard.is_quit_armed(),
            "quit must remain armed while acknowledged main window holds its save dialog"
        );
        assert!(
            !guard.ack_quit("document-1"),
            "late ack from already-expired window must be ignored"
        );
        assert_eq!(
            guard.confirm_quit("document-1"),
            None,
            "late confirm from already-expired window must be ignored"
        );
        assert_eq!(
            guard.confirm_quit("main"),
            Some(ExitMode::Exit),
            "subsequent confirmation from main finalizes exit"
        );
        assert!(!guard.is_quit_armed());

        // A later quit generation must start with an empty acknowledged set.
        let next_generation = guard.arm_quit(["main"]).unwrap();
        assert_ne!(generation, next_generation);
        assert_eq!(
            guard.expire_unacknowledged_quit(next_generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["main".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            }
        );
    }

    #[test]
    fn timeout_is_noop_when_all_pending_windows_acknowledged() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "document-1"]).unwrap();
        assert!(guard.ack_quit("main"));
        assert!(guard.ack_quit("document-1"));
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome::default()
        );
        assert!(guard.is_quit_armed());
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.confirm_quit("document-1"), Some(ExitMode::Exit));
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn full_unanswered_timeout_expires_every_pending_window() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).unwrap();
        assert!(guard.is_quit_armed());
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned(), "main".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            }
        );
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn restart_mode_is_preserved_across_multi_window_confirm_destroy_and_fallback() {
        // Confirm path.
        let mut guard = WindowGuard::default();
        let gen_confirm = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .expect("arms restart flow");
        assert!(guard.is_quit_armed());
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.confirm_quit("doc-1"), Some(ExitMode::Restart));
        assert_eq!(
            guard.confirm_quit("doc-1"),
            None,
            "completed flow cannot fire twice"
        );
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_confirm),
            QuitTimeoutOutcome::default()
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

        // Full-unanswered fallback timer path.
        let mut guard = WindowGuard::default();
        let gen_timeout = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .expect("arms restart flow for timeout");
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_timeout),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned(), "main".to_owned()],
                completed_mode: Some(ExitMode::Restart),
            }
        );
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_timeout),
            QuitTimeoutOutcome::default(),
            "fallback consumption disarms the flow"
        );

        // Partial-ack fallback timer path (main confirmed, doc-1 never acknowledged).
        let mut guard = WindowGuard::default();
        let gen_partial = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .expect("arms restart flow for partial-ack timeout");
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_partial),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned()],
                completed_mode: Some(ExitMode::Restart),
            }
        );
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn approved_exit_prevents_rearming_and_ignores_late_cancel() {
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

        assert!(
            !guard.cancel_quit(),
            "late cancel after approve_exit must return false"
        );
        assert!(
            guard.is_exit_approved(),
            "late cancel after approve_exit must not clear exit_approved"
        );
        assert!(
            guard.arm_quit(["main"]).is_none(),
            "approved exit remains terminal after a late cancel"
        );
    }

    #[test]
    fn destroying_unanswered_window_preserves_unresponsive_fallback() {
        let mut guard = WindowGuard::default();
        let generation = guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Exit)
            .expect("arms multi-window quit");

        assert_eq!(guard.note_window_destroyed("doc-1"), None);
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["main".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            },
            "fallback timer must finalize exit when surviving windows stay unresponsive"
        );
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn destroying_acknowledged_or_other_window_after_interaction_keeps_fallback_disarmed() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).expect("arms quit");
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.note_window_destroyed("main"), None);
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            }
        );
        assert!(!guard.is_quit_armed());

        let mut guard = WindowGuard::default();
        let generation = guard
            .arm_quit(["main", "doc-1", "doc-2"])
            .expect("arms 3-window quit");
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(guard.note_window_destroyed("doc-1"), None);
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-2".to_owned()],
                completed_mode: Some(ExitMode::Exit),
            }
        );
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn arm_quit_with_restart_upgrades_active_exit_mode_without_downgrading() {
        // Confirm path: Exit -> Restart upgrade.
        let mut guard = WindowGuard::default();
        assert!(guard.arm_quit(["main", "doc-1"]).is_some());
        assert!(
            guard
                .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
                .is_none(),
            "upgrading an already-armed quit returns None"
        );
        // Subsequent Exit request must not downgrade Restart back to Exit.
        assert!(guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Exit)
            .is_none());
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            guard.confirm_quit("doc-1"),
            Some(ExitMode::Restart),
            "upgraded quit completes as Restart"
        );

        // Fallback timer path: Exit -> Restart upgrade.
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).expect("arms Exit quit");
        assert!(guard
            .arm_quit_with_mode(["main", "doc-1"], ExitMode::Restart)
            .is_none());
        assert_eq!(
            guard.expire_unacknowledged_quit(generation).completed_mode,
            Some(ExitMode::Restart),
            "unanswered fallback completes as Restart after upgrade"
        );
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

    #[test]
    fn deferred_restart_signals_confirmed_only_when_last_window_confirms() {
        let mut guard = WindowGuard::default();
        let (generation, mut rx) = guard
            .arm_deferred_restart(["main", "doc-1"])
            .expect("arms deferred restart");
        assert!(guard.is_quit_armed());
        assert!(
            guard.arm_deferred_restart(["main"]).is_none(),
            "duplicate deferred restart arm is ignored"
        );

        assert_eq!(guard.confirm_quit("main"), None);
        assert!(
            matches!(rx.try_recv(), Err(oneshot::error::TryRecvError::Empty)),
            "channel must remain pending until all windows confirm"
        );
        assert_eq!(
            guard.confirm_quit("main"),
            None,
            "duplicate confirmation from the same window must not satisfy doc-1"
        );
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));

        assert_eq!(
            guard.confirm_quit("doc-1"),
            None,
            "deferred restart must not trigger immediate finalize_exit"
        );
        assert_eq!(
            rx.try_recv().expect("confirmed outcome"),
            DeferredRestartOutcome::Confirmed
        );
        assert!(
            guard.is_quit_armed(),
            "guard stays armed during post-confirm install so new windows stay blocked"
        );
        assert!(!guard.is_exit_approved());
        assert!(
            guard.arm_quit(["main"]).is_none(),
            "concurrent quit must be blocked during post-confirm install"
        );

        guard.release_deferred_restart(generation);
        assert!(!guard.is_quit_armed());
        assert!(guard.arm_quit(["main"]).is_some());
    }

    #[test]
    fn deferred_restart_signals_confirmed_on_last_window_destroyed_and_timeout() {
        // Destroy path.
        let mut guard = WindowGuard::default();
        let (gen_destroy, mut rx_destroy) = guard
            .arm_deferred_restart(["main", "doc-1"])
            .expect("arms deferred restart for destroy path");
        assert_eq!(guard.confirm_quit("main"), None);
        assert!(matches!(
            rx_destroy.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert_eq!(
            guard.note_window_destroyed("doc-1"),
            None,
            "destroying last window signals deferred channel instead of finalizing exit"
        );
        assert_eq!(
            rx_destroy.try_recv().expect("confirmed on destroy"),
            DeferredRestartOutcome::Confirmed
        );
        assert!(guard.is_quit_armed());
        guard.release_deferred_restart(gen_destroy);
        assert!(!guard.is_quit_armed());

        // Full-unanswered timeout fallback path.
        let (gen_timeout, mut rx_timeout) = guard
            .arm_deferred_restart(["main", "doc-1"])
            .expect("arms deferred restart for timeout path");
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_timeout),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned(), "main".to_owned()],
                completed_mode: None,
            },
            "unanswered timeout signals deferred channel instead of finalizing exit"
        );
        assert_eq!(
            rx_timeout.try_recv().expect("confirmed on timeout"),
            DeferredRestartOutcome::Confirmed
        );
        assert!(guard.is_quit_armed());
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_timeout),
            QuitTimeoutOutcome::default(),
            "fallback cannot fire twice"
        );
        guard.release_deferred_restart(gen_timeout);
        assert!(!guard.is_quit_armed());

        // Partial-ack timeout fallback path (main confirmed, doc-1 never acknowledged).
        let (gen_partial, mut rx_partial) = guard
            .arm_deferred_restart(["main", "doc-1"])
            .expect("arms deferred restart for partial-ack timeout");
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            guard.expire_unacknowledged_quit(gen_partial),
            QuitTimeoutOutcome {
                expired_labels: vec!["doc-1".to_owned()],
                completed_mode: None,
            }
        );
        assert_eq!(
            rx_partial
                .try_recv()
                .expect("confirmed on partial-ack timeout"),
            DeferredRestartOutcome::Confirmed
        );
        assert!(guard.is_quit_armed());
        guard.release_deferred_restart(gen_partial);
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn deferred_restart_signals_cancelled_on_cancel_quit_and_allows_rearm() {
        let mut guard = WindowGuard::default();
        let (first_gen, mut rx) = guard
            .arm_deferred_restart(["main", "doc-1"])
            .expect("arms deferred restart");
        assert!(guard.is_quit_armed());
        assert!(guard.ack_quit("main"));

        guard.cancel_quit();
        assert!(!guard.is_quit_armed());
        assert!(!guard.is_exit_approved());
        assert_eq!(
            rx.try_recv().expect("cancelled outcome"),
            DeferredRestartOutcome::Cancelled
        );

        let (second_gen, mut rx2) = guard
            .arm_deferred_restart(["main"])
            .expect("re-arms deferred restart after cancel");
        assert_ne!(first_gen, second_gen);
        // Releasing the stale generation must not disarm the new flow.
        guard.release_deferred_restart(first_gen);
        assert!(guard.is_quit_armed());
        assert!(matches!(
            rx2.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));

        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            rx2.try_recv().expect("second confirmed"),
            DeferredRestartOutcome::Confirmed
        );
        guard.release_deferred_restart(second_gen);
        assert!(!guard.is_quit_armed());
    }

    #[test]
    fn finalize_window_creation_rejects_untracked_window_across_quit_states() {
        let mut guard = WindowGuard::default();
        assert_eq!(guard.finalize_window_creation("document-1"), Ok(()));

        // Quit armed with snapshot missing "document-1" rejects it, while a
        // window already captured in `quit.pending` is allowed to proceed.
        assert!(guard.arm_quit_with_mode(["main"], ExitMode::Exit).is_some());
        assert_eq!(
            guard.finalize_window_creation("document-1"),
            Err("application is quitting".to_owned())
        );
        assert_eq!(guard.finalize_window_creation("main"), Ok(()));
        assert!(guard.cancel_quit());
        assert_eq!(guard.finalize_window_creation("document-1"), Ok(()));

        // Deferred restart armed and post-confirm deferred install both reject.
        let (deferred_gen, mut rx) = guard
            .arm_deferred_restart(["main"])
            .expect("arms deferred restart");
        assert_eq!(
            guard.finalize_window_creation("document-1"),
            Err("application is quitting".to_owned())
        );
        assert_eq!(guard.confirm_quit("main"), None);
        assert_eq!(
            rx.try_recv().expect("confirmed"),
            DeferredRestartOutcome::Confirmed
        );
        assert_eq!(
            guard.finalize_window_creation("document-1"),
            Err("application is quitting".to_owned())
        );
        guard.release_deferred_restart(deferred_gen);
        assert_eq!(guard.finalize_window_creation("document-1"), Ok(()));

        // Zero-window deferred install rejects new windows.
        let install_gen = guard
            .begin_deferred_install()
            .expect("begins deferred install");
        assert_eq!(
            guard.finalize_window_creation("document-1"),
            Err("application is quitting".to_owned())
        );
        guard.release_deferred_restart(install_gen);
        assert_eq!(guard.finalize_window_creation("document-1"), Ok(()));

        // Approved exit is terminal and always rejects new windows.
        guard.approve_exit();
        assert_eq!(
            guard.finalize_window_creation("document-1"),
            Err("application is quitting".to_owned())
        );
    }

    #[test]
    fn fixed_2_window_creation_reservation_prevents_untracked_window_during_quit() {
        use std::sync::{Arc, Barrier};

        let guard = Arc::new(parking_lot::Mutex::new(WindowGuard::default()));
        let build_started = Arc::new(Barrier::new(2));
        let quit_armed = Arc::new(Barrier::new(2));

        let quit_guard = Arc::clone(&guard);
        let quit_started = Arc::clone(&build_started);
        let quit_done = Arc::clone(&quit_armed);
        let quit_thread = std::thread::spawn(move || {
            // Wait until the window creator has passed its pre-build check and
            // entered `.build()` without holding the guard mutex.
            quit_started.wait();
            let generation = quit_guard
                .lock()
                .arm_quit_with_mode(["main"], ExitMode::Exit);
            assert!(generation.is_some(), "quit must arm for existing window");
            quit_done.wait();
        });

        // Pre-build check passes before quit is armed.
        {
            let locked = guard.lock();
            assert!(!locked.is_quit_armed() && !locked.is_exit_approved());
        }

        // Simulate `.build()` running concurrently with `arm_quit_with_mode`.
        build_started.wait();
        quit_armed.wait();
        quit_thread.join().expect("quit thread completed");

        // Post-build verification detects the concurrent quit and rejects the
        // untracked window; destroying it must not disturb `quit.pending`.
        let finalize_result = guard.lock().finalize_window_creation("document-1");
        assert_eq!(finalize_result, Err("application is quitting".to_owned()));
        assert_eq!(
            guard.lock().note_window_destroyed("document-1"),
            None,
            "destroying rejected untracked window must not complete quit for main"
        );
        assert!(guard.lock().is_quit_armed());
        assert_eq!(
            guard.lock().confirm_quit("main"),
            Some(ExitMode::Exit),
            "existing window confirmation still completes exit normally"
        );
    }

    #[test]
    fn focus_mru_promotes_focused_window_and_clears_destroyed_windows() {
        let mut guard = WindowGuard::default();
        assert!(guard.focus_mru_snapshot().is_empty());

        guard.note_window_focused("main");
        guard.note_window_focused("window-2");
        guard.note_window_focused("window-10");
        assert_eq!(
            guard.focus_mru_snapshot(),
            vec![
                "window-10".to_owned(),
                "window-2".to_owned(),
                "main".to_owned(),
            ]
        );

        // Re-focusing an existing window moves it to the head without duplicates.
        guard.note_window_focused("window-2");
        guard.note_window_focused("window-2");
        assert_eq!(
            guard.focus_mru_snapshot(),
            vec![
                "window-2".to_owned(),
                "window-10".to_owned(),
                "main".to_owned(),
            ]
        );

        // Destroying a window removes it from the MRU list while preserving order.
        assert_eq!(guard.note_window_destroyed("window-2"), None);
        assert_eq!(
            guard.focus_mru_snapshot(),
            vec!["window-10".to_owned(), "main".to_owned()]
        );
    }

    #[test]
    fn cancel_quit_if_participant_disarms_after_ack_and_prevents_subsequent_destroy_exit() {
        let mut guard = WindowGuard::default();
        let generation = guard.arm_quit(["main", "doc-1"]).expect("arms quit");
        assert!(guard.ack_quit("main"));
        assert!(guard.is_quit_armed());

        // Reloading an acknowledged participant disarms quit.armed completely.
        assert!(guard.cancel_quit_if_participant("main"));
        assert!(!guard.is_quit_armed());
        assert!(
            !guard.cancel_quit_if_participant("main"),
            "second cancel on already-disarmed guard returns false"
        );

        // Stale fallback timer from the cancelled quit must be a no-op.
        assert_eq!(
            guard.expire_unacknowledged_quit(generation),
            QuitTimeoutOutcome::default()
        );

        // Destroying main later must NOT trigger Exit.
        assert_eq!(guard.note_window_destroyed("main"), None);

        // Subsequent arm_quit succeeds normally.
        assert!(
            guard.arm_quit(["doc-1"]).is_some(),
            "subsequent arm_quit must succeed after participant reload cancelled quit"
        );
    }

    #[test]
    fn cancel_quit_if_participant_ignores_non_participants_and_cancels_deferred_restart() {
        let mut guard = WindowGuard::default();
        assert!(guard.arm_quit(["main", "doc-1"]).is_some());
        assert!(guard.ack_quit("main"));
        assert_eq!(guard.confirm_quit("doc-1"), None);

        // Unknown or already-confirmed window must not cancel the active quit.
        assert!(!guard.cancel_quit_if_participant("unknown"));
        assert!(!guard.cancel_quit_if_participant("doc-1"));
        assert!(guard.is_quit_armed());
        assert!(guard.cancel_quit_if_participant("main"));
        assert!(!guard.is_quit_armed());

        // Deferred restart participant reload sends Cancelled and disarms guard.
        let (_deferred_gen, mut rx) = guard
            .arm_deferred_restart(["main", "doc-1"])
            .expect("arms deferred restart");
        assert!(guard.ack_quit("main"));
        assert!(guard.cancel_quit_if_participant("main"));
        assert!(!guard.is_quit_armed());
        assert_eq!(
            rx.try_recv().expect("cancelled outcome"),
            DeferredRestartOutcome::Cancelled
        );
    }

    #[test]
    fn file_dialog_lease_blocks_same_window_reentrancy_and_allows_other_windows() {
        let mut guard = WindowGuard::default();

        let main_token = guard
            .try_acquire_file_dialog("main")
            .expect("first acquire on main succeeds");
        assert!(
            guard.try_acquire_file_dialog("main").is_none(),
            "reentrant acquire on the same window must return None"
        );

        let peer_token = guard
            .try_acquire_file_dialog("document-1")
            .expect("different window can acquire concurrently");
        assert_ne!(main_token, peer_token);
        assert!(
            guard.try_acquire_file_dialog("document-1").is_none(),
            "reentrant acquire on peer window must return None"
        );

        guard.release_file_dialog("main", main_token);
        assert!(
            guard.try_acquire_file_dialog("main").is_some(),
            "main can re-acquire after releasing its lease"
        );
        assert!(
            guard.try_acquire_file_dialog("document-1").is_none(),
            "releasing main must not affect document-1"
        );
    }

    #[test]
    fn file_dialog_raii_lease_releases_on_normal_drop_and_panic_unwind() {
        let guard = parking_lot::Mutex::new(WindowGuard::default());

        {
            let _lease =
                FileDialogLease::try_acquire(&guard, "main").expect("initial lease succeeds");
            assert!(
                FileDialogLease::try_acquire(&guard, "main").is_none(),
                "lease held prevents reentrant acquire"
            );
            let _peer = FileDialogLease::try_acquire(&guard, "document-1")
                .expect("peer window lease succeeds concurrently");
        }

        // After normal scope exit, both windows can acquire again.
        let _reacquired =
            FileDialogLease::try_acquire(&guard, "main").expect("re-acquire after drop");
        drop(_reacquired);

        // Simulated early abort / panic unwind still releases the lease via Drop.
        let unwind_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _lease =
                FileDialogLease::try_acquire(&guard, "main").expect("acquire before panic");
            assert!(FileDialogLease::try_acquire(&guard, "main").is_none());
            panic!("simulated dialog task failure");
        }));
        assert!(unwind_result.is_err());

        assert!(
            FileDialogLease::try_acquire(&guard, "main").is_some(),
            "lease must be released after panic unwind"
        );
    }

    #[test]
    fn note_window_destroyed_clears_file_dialog_lease_and_stale_token_does_not_clear_new_lease() {
        let mut guard = WindowGuard::default();

        let stale_token = guard
            .try_acquire_file_dialog("main")
            .expect("initial acquire");
        assert_eq!(guard.note_window_destroyed("main"), None);

        let fresh_token = guard
            .try_acquire_file_dialog("main")
            .expect("acquire succeeds after window destruction cleared pending slot");
        assert_ne!(stale_token, fresh_token);

        // A delayed release from the destroyed window's old task must not clear the new lease.
        guard.release_file_dialog("main", stale_token);
        assert!(
            guard.try_acquire_file_dialog("main").is_none(),
            "stale token release must not evict the newer lease"
        );

        // Releasing with the matching fresh token clears the slot.
        guard.release_file_dialog("main", fresh_token);
        assert!(
            guard.try_acquire_file_dialog("main").is_some(),
            "matching token release allows subsequent acquire"
        );
    }
}
