use super::*;

pub(super) fn finalize_healthy(
    state_path: &Path,
    mut state: HealthState,
    guardian_secret: &str,
) -> AppResult<()> {
    validate_storage_scope(state_path, &state)?;
    state.stage = HealthStage::Finalized;
    state.error = None;
    commit_state(state_path, &mut state, guardian_secret)?;
    remove_path_logged(backup_cleanup_target(&state.backup_path));
    Ok(())
}

pub(super) fn rollback(
    state_path: &Path,
    mut state: HealthState,
    guardian_secret: &str,
) -> AppResult<()> {
    validate_storage_scope(state_path, &state)?;
    state.stage = HealthStage::RollingBack;
    state.rollback_reason = Some("startup-health-failed".to_owned());
    state.error = None;
    commit_state(state_path, &mut state, guardian_secret)?;

    if let Some(identity) = state.startup_process_identity.as_ref() {
        terminate_process_tree_if_same(identity)?;
    }

    let restore_result = restore_payload(&state);
    if let Err(error) = restore_result {
        state.stage = HealthStage::RollbackFailed;
        state.error = Some(error.to_string());
        commit_state(state_path, &mut state, guardian_secret)?;
        return Err(error);
    }

    if let Err(error) = restore_platform_metadata(state.platform_metadata.as_ref()) {
        state.stage = HealthStage::RollbackFailed;
        state.error = Some(error.to_string());
        commit_state(state_path, &mut state, guardian_secret)?;
        return Err(error);
    }

    state.stage = HealthStage::RolledBack;
    state.rolled_back_at_unix_ms = Some(unix_time_ms()?);
    commit_state(state_path, &mut state, guardian_secret)?;
    if let Err(error) = launch_restored(&state) {
        record_relaunch_failure(state_path, &mut state, guardian_secret, &error)?;
        return Err(error);
    }
    Ok(())
}

pub(super) fn record_relaunch_failure(
    state_path: &Path,
    state: &mut HealthState,
    guardian_secret: &str,
    error: &AppError,
) -> AppResult<()> {
    // Restoration is complete. Preserve RolledBack so a manual launch of the
    // old version remains possible, and retain the backup until verification.
    state.error = Some(format!("Automatic relaunch failed: {error}"));
    commit_state(state_path, state, guardian_secret)
}

pub(super) fn restore_payload(state: &HealthState) -> AppResult<()> {
    restore_payload_with(state, rename_with_retry)
}

pub(super) fn restore_payload_with(
    state: &HealthState,
    rename: impl Fn(&Path, &Path) -> AppResult<()>,
) -> AppResult<()> {
    if !state.backup_path.exists() {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_BACKUP_MISSING,
            "The updater rollback backup is missing",
        ));
    }
    verify_payload_digest(&state.backup_path, &state.backup_digest_sha256)?;
    let parent = state
        .target_path
        .parent()
        .ok_or_else(|| AppError::invalid("Installed payload has no parent directory"))?;
    let stem = format!(".wae-rollback-{}", state.transaction_id);
    let staging = parent.join(format!("{stem}.new"));
    let failed = parent.join(format!("{stem}.failed"));
    remove_path(&staging)?;
    let mut budget = CopyBudget::default();
    if let Err(error) = copy_path(&state.backup_path, &staging, &mut budget) {
        remove_path_logged(&staging);
        return Err(error);
    }
    if let Err(error) = verify_payload_digest(&staging, &state.backup_digest_sha256) {
        remove_path_logged(&staging);
        return Err(error);
    }

    if state.target_path.exists() {
        // Delete a redundant prior displacement only while an installed
        // payload is still present. A crash after moving the target away
        // leaves .failed as the fallback until verified staging is in place.
        let displaced = remove_path(&failed).and_then(|()| rename(&state.target_path, &failed));
        if let Err(error) = displaced {
            remove_path_logged(&staging);
            return Err(error);
        }
    }
    if let Err(error) = rename(&staging, &state.target_path) {
        if failed.exists() {
            // wps_10 D1: this is the emergency restore of the original target;
            // if it fails the application binary is missing from its path.
            if let Err(restore_error) = rename(&failed, &state.target_path) {
                log::error!(
                    "rollback restore of {} failed after rename failure: {restore_error}",
                    state.target_path.display()
                );
            }
        }
        remove_path_logged(&staging);
        return Err(error);
    }
    remove_path_logged(&failed);
    Ok(())
}

fn rename_with_retry(source: &Path, destination: &Path) -> AppResult<()> {
    let started = Instant::now();
    loop {
        match fs::rename(source, destination) {
            Ok(()) => return Ok(()),
            Err(error)
                if started.elapsed() < Duration::from_secs(10)
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::PermissionDenied
                            | std::io::ErrorKind::WouldBlock
                            | std::io::ErrorKind::Interrupted
                    ) =>
            {
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub(super) fn verify_payload_digest(path: &Path, expected: &str) -> AppResult<()> {
    let actual = payload_digest(path)?;
    if constant_time_equal(actual.as_bytes(), expected.as_bytes()) {
        Ok(())
    } else {
        Err(AppError::denied("Rollback payload authentication failed"))
    }
}

fn launch_restored(state: &HealthState) -> AppResult<()> {
    let mut command = Command::new(&state.launch_path);
    command
        .args(&state.relaunch_args)
        .arg(format!("{ROLLBACK_PREFIX}{}", state.transaction_id));
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    detach_command(&mut command);
    command.spawn().map(|_| ()).map_err(|error| {
        AppError::new(
            codes::UPDATE_ROLLBACK_RELAUNCH_FAILED,
            format!("The previous version was restored but could not be relaunched: {error}"),
        )
    })
}

pub(super) fn ensure_running_payload_matches(state: &HealthState) -> AppResult<()> {
    let current_exe = fs::canonicalize(std::env::current_exe()?)?;
    if state.guardian_kind == GuardianKind::AppImage {
        let expected_target = fs::canonicalize(&state.target_path)?;
        #[cfg(target_os = "linux")]
        {
            let appimage = std::env::var_os("APPIMAGE")
                .map(PathBuf::from)
                .ok_or_else(|| AppError::denied("Updated AppImage identity is unavailable"))?;
            if fs::canonicalize(appimage)? != expected_target {
                return Err(AppError::denied(
                    "The running AppImage does not match the update transaction",
                ));
            }
            let _ = current_exe;
            return Ok(());
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (current_exe, expected_target);
            return Err(AppError::denied(
                "AppImage update health state cannot run on this platform",
            ));
        }
    }
    let expected_launch = fs::canonicalize(&state.launch_path)?;
    if current_exe != expected_launch {
        return Err(AppError::denied(
            "The running executable does not match the update transaction payload",
        ));
    }
    if state.payload_kind == PayloadKind::File {
        if fs::canonicalize(&state.target_path)? != expected_launch {
            return Err(AppError::denied(
                "The running file payload does not match the rollback target",
            ));
        }
    } else if !expected_launch.starts_with(fs::canonicalize(&state.target_path)?) {
        return Err(AppError::denied(
            "The running application leaves the update transaction payload",
        ));
    }
    Ok(())
}

pub(super) fn validate_token(token: &str) -> AppResult<()> {
    if token.len() == 32
        && token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(())
    } else {
        Err(AppError::invalid(
            "Update health token must be 32 lowercase hexadecimal characters",
        ))
    }
}

pub(super) fn clean_terminal_transaction(paths: &HealthPaths) -> AppResult<()> {
    let state = match read_state(&paths.state) {
        Ok(state) => state,
        Err(error) if error.code == codes::NOT_FOUND => {
            clean_orphan_storage(paths)?;
            return Ok(());
        }
        Err(error) => return Err(error),
    };
    if matches!(
        state.stage,
        HealthStage::Finalized
            | HealthStage::Aborted
            | HealthStage::RolledBack
            | HealthStage::RollbackFailed
    ) {
        let guardian_secret = read_guardian_secret(paths)?;
        verify_state_auth(&state, &guardian_secret)?;
        validate_storage_scope(&paths.state, &state)?;
        remove_path(backup_cleanup_target(&state.backup_path))?;
        remove_path(&state.guardian_path)?;
        remove_path(&paths.state)?;
        remove_path(&paths.secret)?;
    }
    Ok(())
}

/// Best-effort cleanup for a verified terminal transaction during startup.
/// Logs any partial removal failure (such as a locked backup or guardian file)
/// while still attempting to remove `transaction.json` and `transaction.key`
/// so subsequent launches cannot get trapped in a startup loop.
pub(super) fn clean_terminal_transaction_best_effort(paths: &HealthPaths, state: &HealthState) {
    remove_path_logged(backup_cleanup_target(&state.backup_path));
    remove_path_logged(&state.guardian_path);
    remove_path_logged(&paths.state);
    remove_path_logged(&paths.secret);
}

pub(super) fn clean_orphan_storage(paths: &HealthPaths) -> AppResult<()> {
    reject_platform_parent_reparse_points(&paths.root)?;
    for directory in [&paths.backups, &paths.guardians] {
        reject_storage_path_components(&paths.root, directory)?;
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            if path.parent() != Some(directory.as_path()) {
                return Err(AppError::denied(
                    "Updater orphan cleanup escaped its storage directory",
                ));
            }
            remove_path(&path)?;
        }
    }
    reject_storage_path_components(&paths.root, &paths.secret)?;
    remove_path(&paths.secret)
}

pub(super) fn schedule_guardian_cleanup(state_path: PathBuf, state: HealthState) {
    let transaction_id = state.transaction_id;
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(2));
        // wps_10 D1: this detached thread is the last cleanup chance after a
        // terminal transaction; swallowing the result hid leftover payloads.
        if let Err(error) = cleanup_terminal_payloads(&state_path, &transaction_id) {
            log::warn!(
                "guardian terminal-payload cleanup failed for transaction {transaction_id}: {error}"
            );
        }
    });
}
