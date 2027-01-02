use super::*;

pub(crate) fn record_startup(app: &tauri::AppHandle) -> AppResult<()> {
    let paths = HealthPaths::from_app(app)?;
    paths.create()?;
    let paths = HealthPaths::new(fs::canonicalize(&paths.root)?);
    let running_version = app.package_info().version.to_string();
    record_startup_with(
        &paths,
        &running_version,
        crate::updater_smoke::rollback_verification_active,
        ensure_running_payload_matches,
    )
}

pub(super) fn record_startup_with(
    paths: &HealthPaths,
    running_version: &str,
    preserve_rolled_back: impl Fn(&str) -> bool,
    verify_payload: impl Fn(&HealthState) -> AppResult<()>,
) -> AppResult<()> {
    let _transaction_lock = lock_transaction(paths)?;
    let Some(mut state) = read_startup_state(paths)? else {
        return Ok(());
    };
    let guardian_secret = read_guardian_secret(paths)?;
    verify_state_auth(&state, &guardian_secret)?;
    validate_storage_scope(&paths.state, &state)?;
    match state.stage {
        HealthStage::Finalized | HealthStage::Aborted => {
            clean_terminal_transaction(paths)?;
            return Ok(());
        }
        HealthStage::RolledBack => {
            if preserve_rolled_back(&state.transaction_id) {
                if running_version != state.from_version {
                    return Err(AppError::new(
                        codes::UPDATE_ROLLBACK_VERIFICATION_FAILED,
                        "Rollback state does not match the running application version",
                    ));
                }
                verify_payload(&state)?;
                return Ok(());
            }
            if running_version != state.from_version {
                log::warn!(
                    "Clearing stale rolled-back update transaction {} because running version {} differs from restored version {}",
                    state.transaction_id,
                    running_version,
                    state.from_version
                );
            } else if let Err(error) = verify_payload(&state) {
                log::warn!(
                    "Clearing stale rolled-back update transaction {} because running payload no longer matches recorded install path: {error}",
                    state.transaction_id
                );
            }
            clean_terminal_transaction(paths)?;
            return Ok(());
        }
        HealthStage::RollbackFailed if running_version == state.from_version => {
            verify_payload(&state)?;
            return Ok(());
        }
        HealthStage::RollbackFailed if running_version != state.to_version => {
            // The user manually recovered by installing a version other than
            // the broken target version; clear the terminal rollback-failed
            // transaction so startup and future updates are not wedged.
            clean_terminal_transaction(paths)?;
            return Ok(());
        }
        HealthStage::RollbackFailed => {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_FAILED,
                state
                    .error
                    .clone()
                    .unwrap_or_else(|| "The previous update rollback failed".to_owned()),
            ));
        }
        HealthStage::RollingBack => {
            verify_payload(&state)?;
            if ensure_guardian_running(&paths.state, &mut state, &guardian_secret)? {
                commit_state(&paths.state, &mut state, &guardian_secret)?;
            }
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_IN_PROGRESS,
                "The previous update is still being rolled back",
            ));
        }
        HealthStage::AwaitingHealth | HealthStage::Started | HealthStage::Healthy => {}
    }
    verify_payload(&state)?;
    let process_identity = current_process_identity()?;
    let guardian_restarted = ensure_guardian_running(&paths.state, &mut state, &guardian_secret)?;
    if state.stage == HealthStage::Healthy {
        if guardian_restarted {
            commit_state(&paths.state, &mut state, &guardian_secret)?;
        }
        return Ok(());
    }
    let allow_rebind = state
        .startup_process_identity
        .as_ref()
        .is_some_and(|identity| !is_same_process(identity));
    if state.stage == HealthStage::Started
        && state.startup_process_identity.as_ref() != Some(&process_identity)
        && !allow_rebind
    {
        return Err(AppError::new(
            codes::UPDATE_HEALTH_STARTUP_ALREADY_RUNNING,
            "Another updated application process owns startup health confirmation",
        ));
    }
    let transitioned = transition_to_started(
        &mut state,
        running_version,
        process_identity,
        unix_time_ms()?,
        allow_rebind,
    );
    if !transitioned && !guardian_restarted {
        return Ok(());
    }
    commit_state(&paths.state, &mut state, &guardian_secret)
}

pub(crate) fn mark_startup_healthy(app: &tauri::AppHandle) -> AppResult<bool> {
    if crate::updater_smoke::health_failure_injection_active() {
        return Ok(false);
    }
    let paths = HealthPaths::from_app(app)?;
    paths.create()?;
    let paths = HealthPaths::new(fs::canonicalize(&paths.root)?);
    let _transaction_lock = lock_transaction(&paths)?;
    let mut state = match read_state(&paths.state) {
        Ok(state) => state,
        Err(error) if error.code == codes::NOT_FOUND => return Ok(false),
        Err(error) => return Err(error),
    };
    let guardian_secret = read_guardian_secret(&paths)?;
    verify_state_auth(&state, &guardian_secret)?;
    validate_storage_scope(&paths.state, &state)?;
    ensure_running_payload_matches(&state)?;
    let process_identity = current_process_identity()?;
    let guardian_restarted = ensure_guardian_running(&paths.state, &mut state, &guardian_secret)?;
    if state.stage == HealthStage::Healthy {
        if guardian_restarted {
            commit_state(&paths.state, &mut state, &guardian_secret)?;
        }
        return Ok(true);
    }
    if !transition_to_healthy(
        &mut state,
        &app.package_info().version.to_string(),
        &process_identity,
        unix_time_ms()?,
    ) {
        if guardian_restarted {
            commit_state(&paths.state, &mut state, &guardian_secret)?;
        }
        return Ok(false);
    }
    commit_state(&paths.state, &mut state, &guardian_secret)?;
    schedule_guardian_cleanup(paths.state, state);
    Ok(true)
}

pub(super) fn awaiting_health_deadline(state: &HealthState) -> u64 {
    state
        .created_at_unix_ms
        .saturating_add(AWAITING_HEALTH_ABSOLUTE_TIMEOUT.as_millis() as u64)
}

pub(super) fn transition_to_started(
    state: &mut HealthState,
    running_version: &str,
    process_identity: ProcessIdentity,
    now: u64,
    allow_rebind: bool,
) -> bool {
    let deadline = match state.stage {
        HealthStage::AwaitingHealth => Some(awaiting_health_deadline(state)),
        HealthStage::Started if allow_rebind => state.deadline_unix_ms,
        _ => None,
    };
    if state.to_version != running_version
        || now < state.created_at_unix_ms
        || !deadline.is_some_and(|deadline| now < deadline)
    {
        return false;
    }
    state.stage = HealthStage::Started;
    state.startup_pid = Some(process_identity.pid);
    state.startup_process_identity = Some(process_identity);
    state.startup_at_unix_ms = Some(now);
    state.deadline_unix_ms = Some(now.saturating_add(HEALTH_TIMEOUT.as_millis() as u64));
    true
}

pub(super) fn transition_to_healthy(
    state: &mut HealthState,
    running_version: &str,
    process_identity: &ProcessIdentity,
    now: u64,
) -> bool {
    if state.stage != HealthStage::Started
        || state.startup_pid != Some(process_identity.pid)
        || state.startup_process_identity.as_ref() != Some(process_identity)
        || state.to_version != running_version
        || !matches!(
            (state.startup_at_unix_ms, state.deadline_unix_ms),
            (Some(started), Some(deadline)) if started <= now && now < deadline
        )
    {
        return false;
    }
    state.stage = HealthStage::Healthy;
    state.healthy_at_unix_ms = Some(now);
    true
}

pub(crate) fn verify_rollback(
    app: &tauri::AppHandle,
    transaction_id: &str,
    expected_from: &Version,
    expected_to: &Version,
) -> AppResult<()> {
    let paths = HealthPaths::from_app(app)?;
    paths.create()?;
    let paths = HealthPaths::new(fs::canonicalize(&paths.root)?);
    let running_version = app.package_info().version.to_string();
    let state = verify_rollback_with(
        &paths,
        &running_version,
        transaction_id,
        expected_from,
        expected_to,
        ensure_running_payload_matches,
    )?;
    schedule_guardian_cleanup(paths.state, state);
    Ok(())
}

pub(super) fn verify_rollback_with(
    paths: &HealthPaths,
    running_version: &str,
    transaction_id: &str,
    expected_from: &Version,
    expected_to: &Version,
    verify_payload: impl Fn(&HealthState) -> AppResult<()>,
) -> AppResult<HealthState> {
    validate_token(transaction_id)?;
    let _transaction_lock = lock_transaction(paths)?;
    let state = read_state(&paths.state)?;
    let guardian_secret = read_guardian_secret(paths)?;
    verify_state_auth(&state, &guardian_secret)?;
    validate_storage_scope(&paths.state, &state)?;
    if state.transaction_id != transaction_id
        || state.stage != HealthStage::RolledBack
        || state.from_version != expected_from.to_string()
        || state.to_version != expected_to.to_string()
        || state.rollback_reason.as_deref() != Some("startup-health-failed")
        || running_version != expected_from.to_string()
    {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_VERIFICATION_FAILED,
            "The updater rollback record does not match the restored application",
        ));
    }
    verify_payload(&state).map_err(|_| {
        AppError::new(
            codes::UPDATE_ROLLBACK_VERIFICATION_FAILED,
            "The restored payload does not match the rollback record",
        )
    })?;
    Ok(state)
}
