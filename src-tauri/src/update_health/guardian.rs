use super::*;

pub(super) fn required_guardian_value(arguments: &[OsString], flag: &str) -> AppResult<OsString> {
    let positions = arguments
        .iter()
        .enumerate()
        .filter_map(|(index, argument)| (argument == flag).then_some(index))
        .collect::<Vec<_>>();
    if positions.len() != 1 {
        return Err(AppError::invalid(format!(
            "Guardian argument {flag} must occur exactly once"
        )));
    }
    arguments
        .get(positions[0] + 1)
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or_else(|| AppError::invalid(format!("Guardian argument {flag} has no value")))
}

pub(super) fn run_guardian(
    state_path: &Path,
    transaction_id: &str,
    guardian_secret: &str,
) -> AppResult<()> {
    let root = state_path
        .parent()
        .ok_or_else(|| AppError::invalid("Guardian state has no parent directory"))?;
    let paths = HealthPaths::new(fs::canonicalize(root)?);
    let mut owner_exit_observed = None;
    loop {
        let transaction_lock = lock_transaction(&paths)?;
        let state = match read_state(state_path) {
            Ok(state) => state,
            Err(error) if error.code == codes::NOT_FOUND => return Ok(()),
            Err(error) => return Err(error),
        };
        verify_state_auth(&state, guardian_secret)?;
        validate_guardian_execution(state_path, &state)?;
        if state.transaction_id != transaction_id {
            return Err(AppError::denied("Guardian transaction token mismatch"));
        }
        match state.stage {
            HealthStage::Healthy => {
                finalize_healthy(state_path, state, guardian_secret)?;
                return Ok(());
            }
            HealthStage::Finalized | HealthStage::RolledBack | HealthStage::RollbackFailed => {
                return Ok(())
            }
            HealthStage::Aborted => {
                validate_storage_scope(state_path, &state)?;
                remove_path_logged(backup_cleanup_target(&state.backup_path));
                return Ok(());
            }
            HealthStage::AwaitingHealth => {
                // Absolute deadline first: even while the owner process is
                // still alive (hung new version) and independent of this
                // guardian's process lifetime (the timer is anchored in the
                // persisted state, not in owner_exit_observed).
                let absolute_deadline = awaiting_health_deadline(&state);
                if unix_time_ms().is_ok_and(|now| now >= absolute_deadline) {
                    if let Some(confirmed) = confirm_timeout_rollback_state(
                        state_path,
                        &state,
                        transaction_id,
                        guardian_secret,
                    )? {
                        rollback(state_path, confirmed, guardian_secret)?;
                    }
                    return Ok(());
                }
                if is_same_process(&state.owner_process_identity) {
                    owner_exit_observed = None;
                } else if owner_exit_observed
                    .get_or_insert_with(Instant::now)
                    .elapsed()
                    >= HEALTH_TIMEOUT
                {
                    if let Some(confirmed) = confirm_timeout_rollback_state(
                        state_path,
                        &state,
                        transaction_id,
                        guardian_secret,
                    )? {
                        rollback(state_path, confirmed, guardian_secret)?;
                    }
                    return Ok(());
                }
            }
            HealthStage::Started => {
                let startup_exited = state
                    .startup_process_identity
                    .as_ref()
                    .is_some_and(|identity| !is_same_process(identity));
                if startup_exited
                    || state
                        .deadline_unix_ms
                        .is_some_and(|deadline| unix_time_ms().is_ok_and(|now| now >= deadline))
                {
                    if let Some(confirmed) = confirm_timeout_rollback_state(
                        state_path,
                        &state,
                        transaction_id,
                        guardian_secret,
                    )? {
                        rollback(state_path, confirmed, guardian_secret)?;
                    }
                    return Ok(());
                }
            }
            HealthStage::RollingBack => {
                rollback(state_path, state, guardian_secret)?;
                return Ok(());
            }
        }
        drop(transaction_lock);
        thread::sleep(POLL_INTERVAL);
    }
}

pub(super) fn confirm_timeout_rollback_state(
    state_path: &Path,
    expected: &HealthState,
    transaction_id: &str,
    guardian_secret: &str,
) -> AppResult<Option<HealthState>> {
    let latest = match read_state(state_path) {
        Ok(state) => state,
        Err(error) if error.code == codes::NOT_FOUND => return Ok(None),
        Err(error) => return Err(error),
    };
    verify_state_auth(&latest, guardian_secret)?;
    if latest.transaction_id != transaction_id || latest.revision != expected.revision {
        return Ok(None);
    }
    match latest.stage {
        HealthStage::AwaitingHealth | HealthStage::Started if latest.stage == expected.stage => {
            Ok(Some(latest))
        }
        HealthStage::Aborted => {
            validate_storage_scope(state_path, &latest)?;
            remove_path_logged(backup_cleanup_target(&latest.backup_path));
            Ok(None)
        }
        HealthStage::Healthy
        | HealthStage::Finalized
        | HealthStage::RolledBack
        | HealthStage::RollbackFailed
        | HealthStage::AwaitingHealth
        | HealthStage::Started
        | HealthStage::RollingBack => Ok(None),
    }
}

fn validate_guardian_execution(state_path: &Path, state: &HealthState) -> AppResult<()> {
    validate_storage_scope(state_path, state)?;
    if state.guardian_kind != current_guardian_kind() {
        return Err(AppError::denied(
            "Guardian payload kind does not match the current platform",
        ));
    }
    let current_identity = current_process_identity()?;
    if state.guardian_process_identity.as_ref() != Some(&current_identity) {
        return Err(AppError::denied(
            "Guardian process identity does not match the active transaction",
        ));
    }
    match state.guardian_kind {
        GuardianKind::StandaloneExecutable | GuardianKind::MacAppBundle => {
            if fs::canonicalize(&state.guardian_launch_path)?
                != fs::canonicalize(std::env::current_exe()?)?
            {
                return Err(AppError::denied(
                    "Only the transaction's copied guardian may perform rollback",
                ));
            }
        }
        GuardianKind::AppImage => {
            let payload = std::env::var_os(GUARDIAN_PAYLOAD_ENV)
                .map(PathBuf::from)
                .ok_or_else(|| AppError::denied("AppImage guardian payload is not bound"))?;
            let appimage = std::env::var_os("APPIMAGE")
                .map(PathBuf::from)
                .ok_or_else(|| AppError::denied("AppImage guardian identity is unavailable"))?;
            if fs::canonicalize(payload)? != fs::canonicalize(&state.guardian_path)?
                || fs::canonicalize(appimage)? != fs::canonicalize(&state.guardian_path)?
            {
                return Err(AppError::denied(
                    "Only the transaction's copied AppImage may perform rollback",
                ));
            }
        }
    }
    Ok(())
}

pub(super) fn validate_storage_scope(state_path: &Path, state: &HealthState) -> AppResult<()> {
    if fs::symlink_metadata(state_path)?.file_type().is_symlink()
        || state_path.file_name() != Some(OsStr::new("transaction.json"))
    {
        return Err(AppError::denied(
            "Guardian state must be the updater's regular transaction file",
        ));
    }
    let root = fs::canonicalize(
        state_path
            .parent()
            .ok_or_else(|| AppError::invalid("Guardian state has no parent directory"))?,
    )?;
    let backup_directory = root.join("backups");
    let guardian_directory = root.join("guardians");
    let secret_path = root.join("transaction.key");
    let expected_guardian = expected_guardian_path(
        &guardian_directory,
        &state.transaction_id,
        &state.guardian_kind,
    );
    if root.file_name() != Some(OsStr::new("updater-health"))
        || state.backup_path != backup_directory.join(&state.transaction_id).join("payload")
        || state.guardian_path != expected_guardian
        || root.starts_with(&state.target_path)
        || state.target_path.starts_with(&root)
    {
        return Err(AppError::denied(
            "Guardian state contains paths outside its update transaction",
        ));
    }
    for storage_path in [
        state_path,
        backup_directory.as_path(),
        guardian_directory.as_path(),
        secret_path.as_path(),
        state.backup_path.as_path(),
        state.guardian_path.as_path(),
        state.guardian_launch_path.as_path(),
    ] {
        reject_storage_path_components(&root, storage_path)?;
    }
    match (&state.payload_kind, &state.guardian_kind) {
        (PayloadKind::File, GuardianKind::AppImage)
            if state.launch_path == state.target_path
                && state.guardian_launch_path == state.guardian_path =>
        {
            validate_platform_metadata(state.platform_metadata.as_ref())
        }
        (PayloadKind::Directory, GuardianKind::MacAppBundle)
            if state.launch_path.starts_with(&state.target_path)
                && state
                    .launch_path
                    .strip_prefix(&state.target_path)
                    .is_ok_and(|relative| {
                        state.guardian_launch_path == state.guardian_path.join(relative)
                    }) =>
        {
            validate_platform_metadata(state.platform_metadata.as_ref())
        }
        (PayloadKind::Directory, GuardianKind::StandaloneExecutable)
            if state.launch_path.starts_with(&state.target_path)
                && state.guardian_launch_path == state.guardian_path =>
        {
            validate_platform_metadata(state.platform_metadata.as_ref())
        }
        (PayloadKind::File, _) if state.launch_path != state.target_path => Err(AppError::denied(
            "File payload launch path must match its rollback target",
        )),
        _ => Err(AppError::denied(
            "Guardian payload and launch paths do not match the installation payload",
        )),
    }
}

pub(super) fn build_guardian_command(
    guardian_launch_path: &Path,
    guardian_payload_path: &Path,
    guardian_kind: &GuardianKind,
    state_path: &Path,
    transaction_id: &str,
) -> Command {
    let mut command = Command::new(guardian_launch_path);
    command
        .arg(GUARDIAN_FLAG)
        .arg(GUARDIAN_STATE_FLAG)
        .arg(state_path)
        .arg(GUARDIAN_TOKEN_FLAG)
        .arg(transaction_id)
        .env(GUARDIAN_PAYLOAD_ENV, guardian_payload_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if guardian_kind == &GuardianKind::AppImage {
        command.env("APPIMAGE_EXTRACT_AND_RUN", "1");
    }
    detach_command(&mut command);
    command
}

pub(super) fn spawn_guardian(
    guardian_launch_path: &Path,
    guardian_payload_path: &Path,
    guardian_kind: &GuardianKind,
    state_path: &Path,
    transaction_id: &str,
    _seal: &str,
) -> std::io::Result<std::process::Child> {
    build_guardian_command(
        guardian_launch_path,
        guardian_payload_path,
        guardian_kind,
        state_path,
        transaction_id,
    )
    .spawn()
}

pub(super) fn ensure_guardian_running(
    state_path: &Path,
    state: &mut HealthState,
    guardian_secret: &str,
) -> AppResult<bool> {
    if !stage_needs_guardian(&state.stage) {
        return Ok(false);
    }
    if state
        .guardian_process_identity
        .as_ref()
        .is_some_and(is_same_process)
    {
        return Ok(false);
    }
    validate_storage_scope(state_path, state)?;
    verify_state_auth(state, guardian_secret)?;
    verify_guardian_payload(state)?;
    let mut child = spawn_guardian(
        &state.guardian_launch_path,
        &state.guardian_path,
        &state.guardian_kind,
        state_path,
        &state.transaction_id,
        guardian_secret,
    )
    .map_err(|error| {
        AppError::new(
            codes::UPDATE_HEALTH_GUARDIAN_FAILED,
            format!("Cannot restart update health guardian: {error}"),
        )
    })?;
    let identity = match wait_for_process_identity(child.id()) {
        Ok(identity) => identity,
        Err(error) => {
            // wps_10 D1: record why the half-started guardian could not be cleaned up.
            if let Err(kill_error) = child.kill() {
                log::warn!("kill of unidentified restarted guardian failed: {kill_error}");
            }
            if let Err(wait_error) = child.wait() {
                log::warn!("reap of unidentified restarted guardian failed: {wait_error}");
            }
            return Err(AppError::new(
                codes::UPDATE_HEALTH_GUARDIAN_FAILED,
                format!("Cannot identify restarted update health guardian: {error}"),
            ));
        }
    };
    state.guardian_pid = Some(identity.pid);
    state.guardian_process_identity = Some(identity);
    Ok(true)
}

pub(super) fn stage_needs_guardian(stage: &HealthStage) -> bool {
    matches!(
        stage,
        HealthStage::AwaitingHealth
            | HealthStage::Started
            | HealthStage::Healthy
            | HealthStage::RollingBack
    )
}

#[cfg(windows)]
pub(super) fn detach_command(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
}

#[cfg(unix)]
pub(super) fn detach_command(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(not(any(unix, windows)))]
pub(super) fn detach_command(_command: &mut Command) {}

pub(super) fn filtered_relaunch_args() -> Vec<OsString> {
    let arguments = std::env::args_os().skip(1).collect::<Vec<_>>();
    let mut filtered = Vec::with_capacity(arguments.len());
    let mut index = 0;
    while index < arguments.len() {
        if arguments[index] == GUARDIAN_FLAG {
            index += 1;
            continue;
        }
        if arguments[index] == crate::updater_smoke::HEALTH_FAILURE_FLAG {
            index += 1;
            continue;
        }
        if arguments[index] == GUARDIAN_STATE_FLAG
            || arguments[index] == GUARDIAN_TOKEN_FLAG
            || arguments[index] == GUARDIAN_SEAL_FLAG
        {
            index += 2;
            continue;
        }
        if arguments[index]
            .to_str()
            .is_some_and(|argument| argument.starts_with(ROLLBACK_PREFIX))
        {
            index += 1;
            continue;
        }
        filtered.push(arguments[index].clone());
        index += 1;
    }
    filtered
}

pub(super) fn guardian_plan(
    platform: GuardianPlatform,
    guardian_directory: &Path,
    transaction_id: &str,
    backup_path: &Path,
    installed_target: &Path,
    installed_launch: &Path,
    current_exe: &Path,
) -> AppResult<GuardianPlan> {
    validate_token(transaction_id)?;
    match platform {
        GuardianPlatform::Windows => {
            let payload_path = expected_guardian_path(
                guardian_directory,
                transaction_id,
                &GuardianKind::StandaloneExecutable,
            );
            Ok(GuardianPlan {
                kind: GuardianKind::StandaloneExecutable,
                source_path: current_exe.to_path_buf(),
                launch_path: payload_path.clone(),
                payload_path,
            })
        }
        GuardianPlatform::Linux => {
            let payload_path =
                expected_guardian_path(guardian_directory, transaction_id, &GuardianKind::AppImage);
            Ok(GuardianPlan {
                kind: GuardianKind::AppImage,
                source_path: backup_path.to_path_buf(),
                launch_path: payload_path.clone(),
                payload_path,
            })
        }
        GuardianPlatform::Macos => {
            let relative_launch =
                installed_launch
                    .strip_prefix(installed_target)
                    .map_err(|_| {
                        AppError::denied(
                            "macOS guardian executable must stay inside the installed app bundle",
                        )
                    })?;
            let payload_path = expected_guardian_path(
                guardian_directory,
                transaction_id,
                &GuardianKind::MacAppBundle,
            );
            Ok(GuardianPlan {
                kind: GuardianKind::MacAppBundle,
                source_path: backup_path.to_path_buf(),
                launch_path: payload_path.join(relative_launch),
                payload_path,
            })
        }
        GuardianPlatform::Other => Err(AppError::unsupported(
            "update health guardian on this platform",
        )),
    }
}

pub(super) fn expected_guardian_path(
    guardian_directory: &Path,
    transaction_id: &str,
    kind: &GuardianKind,
) -> PathBuf {
    let suffix = match kind {
        GuardianKind::StandaloneExecutable => ".exe",
        GuardianKind::AppImage => ".AppImage",
        GuardianKind::MacAppBundle => ".app",
    };
    guardian_directory.join(format!("guardian-{transaction_id}{suffix}"))
}

#[cfg(target_os = "windows")]
pub(super) fn current_guardian_platform() -> GuardianPlatform {
    GuardianPlatform::Windows
}

#[cfg(target_os = "linux")]
pub(super) fn current_guardian_platform() -> GuardianPlatform {
    GuardianPlatform::Linux
}

#[cfg(target_os = "macos")]
pub(super) fn current_guardian_platform() -> GuardianPlatform {
    GuardianPlatform::Macos
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub(super) fn current_guardian_platform() -> GuardianPlatform {
    GuardianPlatform::Other
}

fn current_guardian_kind() -> GuardianKind {
    match current_guardian_platform() {
        GuardianPlatform::Windows => GuardianKind::StandaloneExecutable,
        GuardianPlatform::Linux => GuardianKind::AppImage,
        GuardianPlatform::Macos => GuardianKind::MacAppBundle,
        GuardianPlatform::Other => GuardianKind::StandaloneExecutable,
    }
}
