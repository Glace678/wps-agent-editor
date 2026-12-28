use super::*;

impl UpdateHealthTransaction {
    pub(crate) fn prepare(app: &tauri::AppHandle, to_version: &str) -> AppResult<Self> {
        let to_version_parsed = Version::parse(to_version).map_err(|error| {
            AppError::new(
                codes::UPDATE_VERSION_INVALID,
                format!("Updater offered an invalid version: {error}"),
            )
        })?;
        if to_version_parsed <= app.package_info().version.clone() {
            return Err(AppError::new(
                codes::UPDATE_VERSION_INVALID,
                "Update health transactions require a newer application version",
            ));
        }
        let paths = HealthPaths::from_app(app)?;
        paths.create()?;
        let paths = HealthPaths::new(fs::canonicalize(&paths.root)?);
        let _transaction_lock = lock_transaction(&paths)?;
        clean_terminal_transaction(&paths)?;

        match read_state(&paths.state) {
            Ok(existing)
                if !matches!(
                    existing.stage,
                    HealthStage::Finalized
                        | HealthStage::Aborted
                        | HealthStage::RolledBack
                        | HealthStage::RollbackFailed
                ) =>
            {
                return Err(AppError::new(
                    codes::UPDATE_HEALTH_PENDING,
                    "Another update health transaction is still active",
                ));
            }
            Ok(_) => {}
            Err(error) if error.code == codes::NOT_FOUND => {}
            Err(error) => return Err(error),
        }

        let payload = installation_payload()?;
        let canonical_root = fs::canonicalize(&paths.root)?;
        let canonical_target = fs::canonicalize(&payload.target)?;
        let canonical_launch = if payload.kind == PayloadKind::File {
            canonical_target.clone()
        } else {
            fs::canonicalize(&payload.launch)?
        };
        if canonical_root.starts_with(&canonical_target)
            || canonical_target.starts_with(&canonical_root)
        {
            return Err(AppError::denied(
                "The updater backup directory must be outside the installed payload",
            ));
        }
        verify_restore_permissions(&canonical_target)?;
        let from_version = app.package_info().version.to_string();
        let platform_metadata = capture_platform_metadata(&from_version)?;

        let transaction_id = Uuid::new_v4().simple().to_string();
        let backup_path = paths.backups.join(&transaction_id).join("payload");
        let current_exe = std::env::current_exe()?;

        let mut budget = CopyBudget::default();
        if let Err(error) = copy_path(&canonical_target, &backup_path, &mut budget) {
            remove_path_logged(backup_path.parent().unwrap_or(backup_path.as_path()));
            return Err(error);
        }
        let backup_digest_sha256 = payload_digest(&backup_path)?;
        let guardian = guardian_plan(
            current_guardian_platform(),
            &paths.guardians,
            &transaction_id,
            &backup_path,
            &canonical_target,
            &canonical_launch,
            &current_exe,
        )?;
        let mut guardian_budget = CopyBudget::default();
        if let Err(error) = copy_path(
            &guardian.source_path,
            &guardian.payload_path,
            &mut guardian_budget,
        ) {
            remove_path_logged(backup_path.parent().unwrap_or(backup_path.as_path()));
            remove_path_logged(&guardian.payload_path);
            return Err(error);
        }
        let guardian_digest_sha256 = payload_digest(&guardian.payload_path)?;

        let now = unix_time_ms()?;
        let owner_process_identity = current_process_identity()?;
        let guardian_secret = new_guardian_secret();
        write_guardian_secret(&paths, &guardian_secret)?;
        let mut state = HealthState {
            schema_version: HEALTH_SCHEMA_VERSION,
            revision: 0,
            authentication_tag: String::new(),
            transaction_id: transaction_id.clone(),
            from_version,
            to_version: to_version.to_owned(),
            stage: HealthStage::AwaitingHealth,
            payload_kind: payload.kind,
            target_path: canonical_target,
            backup_path,
            backup_digest_sha256,
            launch_path: canonical_launch,
            guardian_kind: guardian.kind.clone(),
            guardian_path: guardian.payload_path.clone(),
            guardian_launch_path: guardian.launch_path.clone(),
            guardian_digest_sha256,
            platform_metadata,
            relaunch_args: filtered_relaunch_args(),
            created_at_unix_ms: now,
            deadline_unix_ms: None,
            owner_process_identity,
            guardian_pid: None,
            guardian_process_identity: None,
            startup_pid: None,
            startup_process_identity: None,
            startup_at_unix_ms: None,
            healthy_at_unix_ms: None,
            rolled_back_at_unix_ms: None,
            rollback_reason: None,
            error: None,
        };
        state.authentication_tag = state_authentication_tag(&state, &guardian_secret)?;
        write_initial_state(&paths.state, &state, &guardian_secret)?;
        validate_storage_scope(&paths.state, &state)?;
        verify_guardian_payload(&state)?;

        let mut child = spawn_guardian(
            &guardian.launch_path,
            &guardian.payload_path,
            &guardian.kind,
            &paths.state,
            &transaction_id,
            &guardian_secret,
        )
        .map_err(|error| {
            state.stage = HealthStage::Aborted;
            state.error = Some(format!("Cannot start update health guardian: {error}"));
            // wps_10 D1: if even the abort state cannot be persisted, the on-disk
            // transaction lies about what happened; make that loud.
            if let Err(commit_error) = commit_state(&paths.state, &mut state, &guardian_secret) {
                log::error!(
                    "failed to persist aborted update-health state after guardian spawn failure: {commit_error}"
                );
            }
            remove_path_logged(&state.backup_path);
            remove_path_logged(&guardian.payload_path);
            AppError::new(
                codes::UPDATE_HEALTH_GUARDIAN_FAILED,
                format!("Cannot start update health guardian: {error}"),
            )
        })?;
        let guardian_identity = match wait_for_process_identity(child.id()) {
            Ok(identity) => identity,
            Err(error) => {
                if let Err(kill_error) = child.kill() {
                    log::warn!("kill of unidentified guardian failed: {kill_error}");
                }
                if let Err(wait_error) = child.wait() {
                    log::warn!("reap of unidentified guardian failed: {wait_error}");
                }
                state.stage = HealthStage::Aborted;
                state.error = Some(format!("Cannot identify update health guardian: {error}"));
                if let Err(commit_error) = commit_state(&paths.state, &mut state, &guardian_secret)
                {
                    log::error!(
                        "failed to persist aborted update-health state after guardian identity failure: {commit_error}"
                    );
                }
                remove_path_logged(&state.backup_path);
                remove_path_logged(&guardian.payload_path);
                return Err(AppError::new(
                    codes::UPDATE_HEALTH_GUARDIAN_FAILED,
                    format!("Cannot identify update health guardian: {error}"),
                ));
            }
        };
        state.guardian_pid = Some(guardian_identity.pid);
        state.guardian_process_identity = Some(guardian_identity);
        commit_state(&paths.state, &mut state, &guardian_secret)?;

        Ok(Self {
            state_path: paths.state,
            transaction_id,
        })
    }

    pub(crate) fn abort(&self, message: impl Into<String>) -> AppResult<()> {
        let root = self
            .state_path
            .parent()
            .ok_or_else(|| AppError::invalid("Update health state has no parent directory"))?;
        let paths = HealthPaths::new(fs::canonicalize(root)?);
        let _transaction_lock = lock_transaction(&paths)?;
        let mut state = self.read_owned()?;
        let guardian_secret = read_guardian_secret(&paths)?;
        verify_state_auth(&state, &guardian_secret)?;
        state.stage = HealthStage::Aborted;
        state.error = Some(message.into());
        commit_state(&self.state_path, &mut state, &guardian_secret)
    }

    pub(crate) fn abort_logged(&self, message: impl Into<String>) {
        if let Err(abort_error) = self.abort(message) {
            log::error!(
                "failed to abort update-health transaction {}: {abort_error}",
                self.transaction_id
            );
        }
    }

    pub(crate) fn id(&self) -> &str {
        &self.transaction_id
    }

    fn read_owned(&self) -> AppResult<HealthState> {
        let state = read_state(&self.state_path)?;
        if state.transaction_id != self.transaction_id {
            return Err(AppError::denied(
                "The update health transaction token no longer matches",
            ));
        }
        Ok(state)
    }
}
