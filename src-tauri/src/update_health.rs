mod storage_lock;
use storage_lock::*;
mod guardian;
use guardian::*;
mod rollback;
use rollback::*;
mod payload_files;
use payload_files::*;
mod process_identity;
use process_identity::*;
#[cfg(target_os = "linux")]
mod linux_processes;
#[cfg(target_os = "linux")]
use linux_processes::*;
#[cfg(target_os = "macos")]
mod macos_processes;
#[cfg(target_os = "macos")]
use macos_processes::*;
#[cfg(windows)]
mod windows_processes;
#[cfg(windows)]
use windows_processes::*;
mod platform_metadata;
use platform_metadata::*;

use crate::{
    error::{codes, AppError, AppResult},
    state::atomic_write_json,
};
use hmac::{Hmac, Mac};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    ffi::{OsStr, OsString},
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;
use uuid::Uuid;

const GUARDIAN_FLAG: &str = "--wae-update-health-guardian";
const GUARDIAN_STATE_FLAG: &str = "--wae-update-health-state";
const GUARDIAN_TOKEN_FLAG: &str = "--wae-update-health-token";
const GUARDIAN_SEAL_FLAG: &str = "--wae-update-health-seal";
const GUARDIAN_PAYLOAD_ENV: &str = "WAE_UPDATE_GUARDIAN_PAYLOAD";
pub(crate) const ROLLBACK_PREFIX: &str = "--wae-update-rollback=";
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Absolute ceiling for a transaction stuck in AwaitingHealth, measured from
/// `created_at_unix_ms`. Survives guardian restarts and bounds the case where
/// the new version hangs *alive* (deadlocked UI never reports healthy)
/// (wps_02 D-7).
const AWAITING_HEALTH_ABSOLUTE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const POLL_INTERVAL: Duration = Duration::from_millis(250);
const MAX_BACKUP_BYTES: u64 = 512 * 1024 * 1024;
const MAX_BACKUP_ENTRIES: u64 = 20_000;
const HEALTH_SCHEMA_VERSION: u32 = 1;
const WINDOWS_UNINSTALL_KEY: &str =
    "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Office Agentic";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum HealthStage {
    AwaitingHealth,
    Started,
    Healthy,
    Finalized,
    Aborted,
    RollingBack,
    RolledBack,
    RollbackFailed,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum PayloadKind {
    File,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum GuardianKind {
    StandaloneExecutable,
    AppImage,
    MacAppBundle,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GuardianPlatform {
    Windows,
    Linux,
    Macos,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct GuardianPlan {
    kind: GuardianKind,
    source_path: PathBuf,
    payload_path: PathBuf,
    launch_path: PathBuf,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProcessIdentity {
    pid: u32,
    executable_path: PathBuf,
    started_marker: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum RegistryHive {
    CurrentUser,
    LocalMachine,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum PlatformRollbackMetadata {
    WindowsRegistry {
        hive: RegistryHive,
        key: String,
        display_version: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HealthState {
    schema_version: u32,
    revision: u64,
    authentication_tag: String,
    transaction_id: String,
    from_version: String,
    to_version: String,
    stage: HealthStage,
    payload_kind: PayloadKind,
    target_path: PathBuf,
    backup_path: PathBuf,
    backup_digest_sha256: String,
    launch_path: PathBuf,
    guardian_kind: GuardianKind,
    guardian_path: PathBuf,
    guardian_launch_path: PathBuf,
    guardian_digest_sha256: String,
    platform_metadata: Option<PlatformRollbackMetadata>,
    relaunch_args: Vec<OsString>,
    created_at_unix_ms: u64,
    deadline_unix_ms: Option<u64>,
    owner_process_identity: ProcessIdentity,
    guardian_pid: Option<u32>,
    guardian_process_identity: Option<ProcessIdentity>,
    startup_pid: Option<u32>,
    startup_process_identity: Option<ProcessIdentity>,
    startup_at_unix_ms: Option<u64>,
    healthy_at_unix_ms: Option<u64>,
    rolled_back_at_unix_ms: Option<u64>,
    rollback_reason: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct UpdateHealthTransaction {
    state_path: PathBuf,
    transaction_id: String,
}

#[derive(Clone, Debug)]
struct Payload {
    kind: PayloadKind,
    target: PathBuf,
    launch: PathBuf,
}

#[derive(Clone, Debug)]
struct HealthPaths {
    root: PathBuf,
    state: PathBuf,
    lock: PathBuf,
    secret: PathBuf,
    backups: PathBuf,
    guardians: PathBuf,
}

impl HealthPaths {
    fn from_app(app: &tauri::AppHandle) -> AppResult<Self> {
        let root = app
            .path()
            .app_data_dir()
            .map_err(|error| {
                AppError::internal(format!("Cannot resolve updater health directory: {error}"))
            })?
            .join("v2")
            .join("updater-health");
        Ok(Self::new(root))
    }

    fn new(root: PathBuf) -> Self {
        Self {
            state: root.join("transaction.json"),
            lock: root.join("transaction.lock"),
            secret: root.join("transaction.key"),
            backups: root.join("backups"),
            guardians: root.join("guardians"),
            root,
        }
    }

    fn create(&self) -> AppResult<()> {
        reject_platform_parent_reparse_points(&self.root)?;
        reject_symlink_or_reparse(&self.root)?;
        fs::create_dir_all(&self.backups)?;
        fs::create_dir_all(&self.guardians)?;
        reject_platform_parent_reparse_points(&self.root)?;
        for path in [
            &self.root,
            &self.backups,
            &self.guardians,
            &self.state,
            &self.lock,
            &self.secret,
        ] {
            reject_symlink_or_reparse(path)?;
        }
        restrict_health_directory(&self.root)?;
        restrict_health_directory(&self.backups)?;
        restrict_health_directory(&self.guardians)?;
        Ok(())
    }
}

struct TransactionLock(fs::File);

impl Drop for TransactionLock {
    fn drop(&mut self) {
        unlock_transaction_file(&self.0);
    }
}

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
                    HealthStage::Finalized | HealthStage::Aborted | HealthStage::RolledBack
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

pub(crate) fn record_startup(app: &tauri::AppHandle) -> AppResult<()> {
    let paths = HealthPaths::from_app(app)?;
    paths.create()?;
    let paths = HealthPaths::new(fs::canonicalize(&paths.root)?);
    let _transaction_lock = lock_transaction(&paths)?;
    let Some(mut state) = read_startup_state(&paths)? else {
        return Ok(());
    };
    let guardian_secret = read_guardian_secret(&paths)?;
    verify_state_auth(&state, &guardian_secret)?;
    validate_storage_scope(&paths.state, &state)?;
    let running_version = app.package_info().version.to_string();
    match state.stage {
        HealthStage::Finalized | HealthStage::Aborted => {
            clean_terminal_transaction(&paths)?;
            return Ok(());
        }
        HealthStage::RolledBack | HealthStage::RollbackFailed
            if running_version == state.from_version =>
        {
            ensure_running_payload_matches(&state)?;
            return Ok(());
        }
        HealthStage::RolledBack => {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_VERIFICATION_FAILED,
                "Rollback state does not match the running application version",
            ));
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
            ensure_running_payload_matches(&state)?;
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
    ensure_running_payload_matches(&state)?;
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
        &running_version,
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

fn awaiting_health_deadline(state: &HealthState) -> u64 {
    state
        .created_at_unix_ms
        .saturating_add(AWAITING_HEALTH_ABSOLUTE_TIMEOUT.as_millis() as u64)
}

fn transition_to_started(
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

fn transition_to_healthy(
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
    validate_token(transaction_id)?;
    let paths = HealthPaths::from_app(app)?;
    paths.create()?;
    let paths = HealthPaths::new(fs::canonicalize(&paths.root)?);
    let _transaction_lock = lock_transaction(&paths)?;
    let state = read_state(&paths.state)?;
    let guardian_secret = read_guardian_secret(&paths)?;
    verify_state_auth(&state, &guardian_secret)?;
    validate_storage_scope(&paths.state, &state)?;
    if state.transaction_id != transaction_id
        || state.stage != HealthStage::RolledBack
        || state.from_version != expected_from.to_string()
        || state.to_version != expected_to.to_string()
        || state.rollback_reason.as_deref() != Some("startup-health-failed")
        || app.package_info().version.to_string() != expected_from.to_string()
    {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_VERIFICATION_FAILED,
            "The updater rollback record does not match the restored application",
        ));
    }
    ensure_running_payload_matches(&state).map_err(|_| {
        AppError::new(
            codes::UPDATE_ROLLBACK_VERIFICATION_FAILED,
            "The restored payload does not match the rollback record",
        )
    })?;
    schedule_guardian_cleanup(paths.state, state);
    Ok(())
}

pub(crate) fn run_guardian_from_process() -> AppResult<bool> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    if !args.iter().any(|argument| argument == GUARDIAN_FLAG) {
        return Ok(false);
    }
    let state_path = required_guardian_value(&args, GUARDIAN_STATE_FLAG)?;
    let token = required_guardian_value(&args, GUARDIAN_TOKEN_FLAG)?;
    let token = token
        .to_str()
        .ok_or_else(|| AppError::invalid("Guardian token must be valid UTF-8"))?;
    validate_token(token)?;
    let seal = required_guardian_value(&args, GUARDIAN_SEAL_FLAG)?;
    let seal = seal
        .to_str()
        .ok_or_else(|| AppError::invalid("Guardian seal must be valid UTF-8"))?;
    validate_seal(seal)?;
    run_guardian(Path::new(&state_path), token, seal)?;
    Ok(true)
}

fn installation_payload() -> AppResult<Payload> {
    let current_exe = fs::canonicalize(std::env::current_exe()?)?;
    #[cfg(target_os = "linux")]
    if let Some(appimage) = std::env::var_os("APPIMAGE").map(PathBuf::from) {
        if appimage.is_file() {
            if fs::symlink_metadata(&appimage)?.file_type().is_symlink() {
                return Err(AppError::denied(
                    "Updater rollback does not accept a symbolic-link AppImage path",
                ));
            }
            return Ok(Payload {
                kind: PayloadKind::File,
                target: appimage.clone(),
                launch: appimage,
            });
        }
    }

    #[cfg(target_os = "macos")]
    if let Some(bundle) = current_exe
        .ancestors()
        .find(|path| path.extension() == Some(OsStr::new("app")))
    {
        return Ok(Payload {
            kind: PayloadKind::Directory,
            target: bundle.to_path_buf(),
            launch: current_exe,
        });
    }

    #[cfg(target_os = "windows")]
    {
        let target = current_exe
            .parent()
            .ok_or_else(|| AppError::invalid("Installed executable has no parent directory"))?
            .to_path_buf();
        return Ok(Payload {
            kind: PayloadKind::Directory,
            target,
            launch: current_exe,
        });
    }

    #[allow(unreachable_code)]
    Ok(Payload {
        kind: PayloadKind::File,
        target: current_exe.clone(),
        launch: current_exe,
    })
}

#[derive(Default)]
struct CopyBudget {
    bytes: u64,
    entries: u64,
}

impl CopyBudget {
    fn add(&mut self, bytes: u64) -> AppResult<()> {
        self.bytes = self.bytes.saturating_add(bytes);
        self.entries = self.entries.saturating_add(1);
        if self.bytes > MAX_BACKUP_BYTES || self.entries > MAX_BACKUP_ENTRIES {
            return Err(AppError::new(
                codes::UPDATE_BACKUP_TOO_LARGE,
                "The installed payload exceeds the rollback backup limits",
            ));
        }
        Ok(())
    }
}

fn write_initial_state(path: &Path, state: &HealthState, guardian_secret: &str) -> AppResult<()> {
    validate_state(state)?;
    verify_state_auth(state, guardian_secret)?;
    if path.exists() {
        return Err(AppError::new(
            codes::UPDATE_HEALTH_PENDING,
            "Updater health state already exists",
        ));
    }
    atomic_write_json(path, state)
}

fn read_state(path: &Path) -> AppResult<HealthState> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Header {
        schema_version: u32,
    }

    let bytes = fs::read(path)?;
    // Detect incompatible versions before applying the current DTO shape:
    // a future format may add, remove, or change fields and is not corruption.
    let header: Header = serde_json::from_slice(&bytes)?;
    validate_state_schema(header.schema_version)?;
    let state: HealthState = serde_json::from_slice(&bytes)?;
    validate_state(&state)?;
    Ok(state)
}

fn read_startup_state(paths: &HealthPaths) -> AppResult<Option<HealthState>> {
    match read_state(&paths.state) {
        Ok(state) => Ok(Some(state)),
        Err(error) if error.code == codes::NOT_FOUND => {
            clean_orphan_storage(paths)?;
            Ok(None)
        }
        Err(error) if error.code == codes::INVALID_DATA => {
            // Invalid state cannot authorize rollback, but retain the last
            // install backup for manual recovery. An I/O or schema error is
            // not evidence of corruption and must not change the transaction.
            let recovery = recover_from_corrupt_state(paths)?;
            log::warn!(
                "Quarantined corrupt update transaction in {}: {error}",
                recovery.display()
            );
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// Preserve the unusable record and every possible rollback backup without
/// interpreting paths from corrupt state. Later orphan cleanup must not
/// remove this manual recovery material.
fn recover_from_corrupt_state(paths: &HealthPaths) -> AppResult<PathBuf> {
    let recovery = paths.root.join(format!("recovery-{}", Uuid::new_v4()));
    fs::create_dir(&recovery)?;
    restrict_health_directory(&recovery)?;
    reject_storage_path_components(&paths.root, &paths.backups)?;
    // Move backups first: if interrupted, the next attempt can safely retry
    // with a new recovery directory; previously archived bytes survive.
    fs::rename(&paths.backups, recovery.join("backups"))?;
    fs::create_dir(&paths.backups)?;
    restrict_health_directory(&paths.backups)?;
    fs::rename(&paths.state, recovery.join("transaction.json"))?;
    clean_orphan_storage(paths)?;
    Ok(recovery)
}

fn commit_state(path: &Path, state: &mut HealthState, guardian_secret: &str) -> AppResult<()> {
    let current = read_state(path)?;
    verify_state_auth(&current, guardian_secret)?;
    if current.transaction_id != state.transaction_id
        || current.revision != state.revision
        || current.authentication_tag != state.authentication_tag
    {
        return Err(AppError::new(
            codes::UPDATE_HEALTH_STATE_CONFLICT,
            "Updater health state changed concurrently",
        ));
    }
    state.revision = state.revision.checked_add(1).ok_or_else(|| {
        AppError::new(
            codes::UPDATE_HEALTH_STATE_CONFLICT,
            "Updater health state revision overflowed",
        )
    })?;
    state.authentication_tag = state_authentication_tag(state, guardian_secret)?;
    validate_state(state)?;
    atomic_write_json(path, state)
}

fn state_without_auth_tag(state: &HealthState) -> AppResult<serde_json::Value> {
    let mut authenticated = serde_json::to_value(state)?;
    let object = authenticated
        .as_object_mut()
        .ok_or_else(|| AppError::internal("Updater health state is not a JSON object"))?;
    object
        .remove("authenticationTag")
        .ok_or_else(|| AppError::internal("Updater health authentication field is unavailable"))?;
    Ok(authenticated)
}

fn hmac_key(secret: &str) -> AppResult<Vec<u8>> {
    hex::decode(secret).map_err(|error| AppError::new(codes::INVALID_DATA, error.to_string()))
}

fn state_authentication_tag(state: &HealthState, guardian_secret: &str) -> AppResult<String> {
    validate_seal(guardian_secret)?;
    let key = hmac_key(guardian_secret)?;
    let payload = serde_json::to_vec(&state_without_auth_tag(state)?)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key)
        .map_err(|error| AppError::new(codes::INVALID_DATA, error.to_string()))?;
    mac.update(&payload);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn verify_state_auth(state: &HealthState, guardian_secret: &str) -> AppResult<()> {
    validate_seal(guardian_secret)?;
    let key = hmac_key(guardian_secret)?;
    let payload = serde_json::to_vec(&state_without_auth_tag(state)?)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key)
        .map_err(|error| AppError::new(codes::INVALID_DATA, error.to_string()))?;
    mac.update(&payload);
    let stored = hex::decode(&state.authentication_tag)
        .map_err(|_| AppError::denied("Updater health state authentication failed"))?;
    // `verify_slice` performs a constant-time comparison; it replaces the old
    // `constant_time_equal`-over-hex-strings path for state authentication.
    // (RFC 2104 key hashing for keys > 64 bytes is handled by the hmac crate;
    // the previous hand-rolled ipad/opad loop silently truncated longer keys.)
    mac.verify_slice(&stored)
        .map_err(|_| AppError::denied("Updater health state authentication failed"))
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

fn new_guardian_secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn write_guardian_secret(paths: &HealthPaths, secret: &str) -> AppResult<()> {
    use std::io::Write;

    validate_seal(secret)?;
    reject_storage_path_components(&paths.root, &paths.secret)?;
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(&paths.secret)?;
    ensure_lock_handle_is_regular(&file)?;
    file.write_all(secret.as_bytes())?;
    file.sync_all()?;
    reject_storage_path_components(&paths.root, &paths.secret)
}

fn read_guardian_secret(paths: &HealthPaths) -> AppResult<String> {
    reject_storage_path_components(&paths.root, &paths.secret)?;
    let bytes = fs::read(&paths.secret)?;
    let secret = std::str::from_utf8(&bytes)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Guardian key is not valid UTF-8"))?;
    validate_seal(secret)?;
    Ok(secret.to_owned())
}

fn validate_seal(seal: &str) -> AppResult<()> {
    if seal.len() == 64
        && seal
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(())
    } else {
        Err(AppError::invalid(
            "Guardian seal must be 64 lowercase hexadecimal characters",
        ))
    }
}

fn validate_state_schema(actual: u32) -> AppResult<()> {
    if actual != HEALTH_SCHEMA_VERSION {
        return Err(AppError::new(
            codes::UNSUPPORTED_DATA_VERSION,
            format!("Unsupported updater health data version {actual}; expected {HEALTH_SCHEMA_VERSION}"),
        ));
    }
    Ok(())
}

fn validate_state(state: &HealthState) -> AppResult<()> {
    validate_state_schema(state.schema_version)?;
    validate_seal(&state.authentication_tag)?;
    validate_token(&state.transaction_id)?;
    let from_version = Version::parse(&state.from_version)
        .map_err(|error| AppError::new(codes::INVALID_DATA, error.to_string()))?;
    let to_version = Version::parse(&state.to_version)
        .map_err(|error| AppError::new(codes::INVALID_DATA, error.to_string()))?;
    if to_version <= from_version {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Updater health target version must be newer than its source version",
        ));
    }
    if state.target_path.as_os_str().is_empty()
        || state.backup_path.as_os_str().is_empty()
        || state.launch_path.as_os_str().is_empty()
        || state.guardian_path.as_os_str().is_empty()
        || state.guardian_launch_path.as_os_str().is_empty()
        || !state.target_path.is_absolute()
        || !state.backup_path.is_absolute()
        || !state.launch_path.is_absolute()
        || !state.guardian_path.is_absolute()
        || !state.guardian_launch_path.is_absolute()
    {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Updater health state contains invalid paths or timestamps",
        ));
    }
    validate_seal(&state.backup_digest_sha256).map_err(|_| {
        AppError::new(
            codes::INVALID_DATA,
            "Updater rollback payload digest must be lowercase SHA-256",
        )
    })?;
    validate_seal(&state.guardian_digest_sha256).map_err(|_| {
        AppError::new(
            codes::INVALID_DATA,
            "Updater guardian digest must be lowercase SHA-256",
        )
    })?;
    validate_process_identity(&state.owner_process_identity)?;
    match (state.guardian_pid, state.guardian_process_identity.as_ref()) {
        (Some(pid), Some(identity)) if pid == identity.pid => {
            validate_process_identity(identity)?;
        }
        (None, None) => {}
        _ => {
            return Err(AppError::new(
                codes::INVALID_DATA,
                "Updater guardian process state is incomplete",
            ))
        }
    }
    let has_complete_startup = match (
        state.startup_pid,
        state.startup_process_identity.as_ref(),
        state.startup_at_unix_ms,
        state.deadline_unix_ms,
    ) {
        (Some(pid), Some(identity), Some(started), Some(deadline)) => {
            validate_process_identity(identity)?;
            pid == identity.pid
                && started >= state.created_at_unix_ms
                && deadline == started.saturating_add(HEALTH_TIMEOUT.as_millis() as u64)
        }
        (None, None, None, None) => false,
        _ => {
            return Err(AppError::new(
                codes::INVALID_DATA,
                "Updater startup process state is incomplete",
            ))
        }
    };
    let has_no_startup = state.startup_pid.is_none()
        && state.startup_process_identity.is_none()
        && state.startup_at_unix_ms.is_none()
        && state.deadline_unix_ms.is_none();
    let no_healthy_or_rollback = state.healthy_at_unix_ms.is_none()
        && state.rolled_back_at_unix_ms.is_none()
        && state.rollback_reason.is_none();
    let valid_stage = match state.stage {
        HealthStage::AwaitingHealth => has_no_startup && no_healthy_or_rollback,
        HealthStage::Started => has_complete_startup && no_healthy_or_rollback,
        HealthStage::Healthy | HealthStage::Finalized => {
            has_complete_startup
                && state.rollback_reason.is_none()
                && state.rolled_back_at_unix_ms.is_none()
                && state.healthy_at_unix_ms.is_some_and(|healthy| {
                    state
                        .startup_at_unix_ms
                        .is_some_and(|started| healthy >= started)
                })
        }
        HealthStage::Aborted => has_no_startup && no_healthy_or_rollback,
        HealthStage::RollingBack => {
            (has_no_startup || has_complete_startup)
                && state.rollback_reason.as_deref() == Some("startup-health-failed")
                && state.healthy_at_unix_ms.is_none()
                && state.rolled_back_at_unix_ms.is_none()
        }
        HealthStage::RolledBack => {
            (has_no_startup || has_complete_startup)
                && state.rollback_reason.as_deref() == Some("startup-health-failed")
                && state.healthy_at_unix_ms.is_none()
                && state
                    .rolled_back_at_unix_ms
                    .is_some_and(|rolled| rolled >= state.created_at_unix_ms)
        }
        HealthStage::RollbackFailed => {
            (has_no_startup || has_complete_startup)
                && state.rollback_reason.as_deref() == Some("startup-health-failed")
                && state.healthy_at_unix_ms.is_none()
                && state.error.as_ref().is_some_and(|error| !error.is_empty())
        }
    };
    if !valid_stage {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Updater health stage has inconsistent process or timestamp fields",
        ));
    }
    validate_platform_metadata(state.platform_metadata.as_ref())
}

const MAX_PROCESS_TREE_PROCESSES: usize = 4_096;
const MAX_PROCESS_TREE_PASSES: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ProcessLink {
    pid: u32,
    parent_pid: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ProcessDescendant {
    pid: u32,
    parent_pid: u32,
    depth: usize,
}

/// Fallback for kernels older than 5.3 (no pidfd). Same overall shape as the
/// pidfd path — freeze the tree depth-first via /proc snapshots, re-check
/// each node's reported parent before touching it, SIGKILL deepest first,
/// then wait for /proc/<pid> to disappear — but with plain `kill(2)` instead
/// of pidfd_send_signal(2) and a polling wait instead of polling the pidfd.
/// A process frozen with SIGSTOP by the /proc rollback fallback. Drop resumes
/// it: any early-return error between freeze and SIGKILL (snapshot failure,
/// tree limit, instability, …) would otherwise leave the application tree
/// stopped forever (wps_02 D-2; mirrors the pidfd path's LinuxTreeProcess).
#[cfg(target_os = "linux")]
struct FrozenProc {
    pid: u32,
    depth: usize,
    suspended: bool,
}

#[cfg(target_os = "linux")]
impl Drop for FrozenProc {
    fn drop(&mut self) {
        if self.suspended {
            // wps_10 D1: a failed resume would leave the process stopped; trace it.
            if let Err(error) = kill_linux_pid(self.pid, libc::SIGCONT) {
                log::debug!("SIGCONT resume failed for frozen pid {}: {error}", self.pid);
            }
        }
    }
}

#[cfg(target_os = "linux")]
struct LinuxTreeProcess {
    identity: ProcessIdentity,
    pidfd: std::os::fd::OwnedFd,
    depth: usize,
    suspended: bool,
    terminated: bool,
}

#[cfg(target_os = "linux")]
impl Drop for LinuxTreeProcess {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        if self.suspended && !self.terminated {
            // wps_10 D1: failed resume leaves the process suspended; trace it.
            if let Err(error) = pidfd_send_signal(self.pidfd.as_raw_fd(), libc::SIGCONT) {
                log::debug!("SIGCONT resume failed for suspended pidfd process: {error}");
            }
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn terminate_process_tree_if_same(_expected: &ProcessIdentity) -> AppResult<()> {
    Err(AppError::unsupported("stable process-tree termination"))
}

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct MacosProcBsdInfo {
    flags: u32,
    status: u32,
    xstatus: u32,
    pid: u32,
    ppid: u32,
    uid: u32,
    gid: u32,
    ruid: u32,
    rgid: u32,
    svuid: u32,
    svgid: u32,
    reserved: u32,
    command: [u8; 16],
    name: [u8; 32],
    files: u32,
    process_group: u32,
    job_control: u32,
    controlling_device: u32,
    terminal_process_group: u32,
    nice: i32,
    start_seconds: u64,
    start_microseconds: u64,
}

#[cfg(target_os = "macos")]
#[link(name = "proc")]
extern "C" {
    fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, size: u32) -> i32;
    fn proc_pidinfo(
        pid: i32,
        flavor: i32,
        argument: u64,
        buffer: *mut std::ffi::c_void,
        size: i32,
    ) -> i32;
    fn proc_listchildpids(pid: i32, buffer: *mut std::ffi::c_void, size: i32) -> i32;
}

#[cfg(target_os = "macos")]
struct MacosTreeProcess {
    identity: ProcessIdentity,
    depth: usize,
    suspended: bool,
    terminated: bool,
}

#[cfg(target_os = "macos")]
impl Drop for MacosTreeProcess {
    fn drop(&mut self) {
        if self.suspended && !self.terminated && is_same_process(&self.identity) {
            if let Ok(pid) = libc::pid_t::try_from(self.identity.pid) {
                unsafe {
                    libc::kill(pid, libc::SIGCONT);
                }
            }
        }
    }
}

#[cfg(windows)]
type WindowsProcessHandle = *mut std::ffi::c_void;

#[cfg(windows)]
const WINDOWS_PROCESS_TERMINATE: u32 = 0x0001;
#[cfg(windows)]
const WINDOWS_PROCESS_SUSPEND_RESUME: u32 = 0x0800;
#[cfg(windows)]
const WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
#[cfg(windows)]
const WINDOWS_SYNCHRONIZE: u32 = 0x0010_0000;
#[cfg(windows)]
const WINDOWS_WAIT_OBJECT_0: u32 = 0;
#[cfg(windows)]
const WINDOWS_WAIT_TIMEOUT: u32 = 258;
#[cfg(windows)]
const WINDOWS_WAIT_FAILED: u32 = u32::MAX;

#[cfg(windows)]
#[repr(C)]
struct WindowsFileTime {
    low: u32,
    high: u32,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsProcessBasicInformation {
    exit_status: i32,
    peb_base_address: *mut std::ffi::c_void,
    affinity_mask: usize,
    base_priority: i32,
    unique_process_id: usize,
    inherited_from_unique_process_id: usize,
}

#[cfg(windows)]
#[repr(C)]
struct WindowsProcessEntry32 {
    size: u32,
    usage: u32,
    process_id: u32,
    default_heap_id: usize,
    module_id: u32,
    thread_count: u32,
    parent_process_id: u32,
    base_priority: i32,
    flags: u32,
    executable_name: [u16; 260],
}

#[cfg(windows)]
#[link(name = "Kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, process_id: u32) -> WindowsProcessHandle;
    fn QueryFullProcessImageNameW(
        process: WindowsProcessHandle,
        flags: u32,
        path: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn GetProcessTimes(
        process: WindowsProcessHandle,
        creation: *mut WindowsFileTime,
        exit: *mut WindowsFileTime,
        kernel: *mut WindowsFileTime,
        user: *mut WindowsFileTime,
    ) -> i32;
    fn TerminateProcess(process: WindowsProcessHandle, exit_code: u32) -> i32;
    fn WaitForSingleObject(handle: WindowsProcessHandle, milliseconds: u32) -> u32;
    fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> WindowsProcessHandle;
    fn Process32FirstW(snapshot: WindowsProcessHandle, entry: *mut WindowsProcessEntry32) -> i32;
    fn Process32NextW(snapshot: WindowsProcessHandle, entry: *mut WindowsProcessEntry32) -> i32;
    fn CloseHandle(handle: WindowsProcessHandle) -> i32;
}

#[cfg(windows)]
#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(
        process: WindowsProcessHandle,
        information_class: u32,
        information: *mut std::ffi::c_void,
        information_length: u32,
        return_length: *mut u32,
    ) -> i32;
    fn NtSuspendProcess(process: WindowsProcessHandle) -> i32;
    fn NtResumeProcess(process: WindowsProcessHandle) -> i32;
}

#[cfg(windows)]
struct WindowsTreeProcess {
    identity: ProcessIdentity,
    handle: WindowsProcessHandle,
    parent_pid: u32,
    creation_ticks: u64,
    depth: usize,
    suspended: bool,
    terminated: bool,
}

#[cfg(windows)]
impl Drop for WindowsTreeProcess {
    fn drop(&mut self) {
        if self.suspended && !self.terminated {
            unsafe {
                NtResumeProcess(self.handle);
            }
        }
        unsafe {
            CloseHandle(self.handle);
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn query_process_identity(_pid: u32) -> AppResult<ProcessIdentity> {
    Err(AppError::unsupported("process identity verification"))
}

fn cleanup_terminal_payloads(state_path: &Path, transaction_id: &str) -> AppResult<bool> {
    let root = state_path
        .parent()
        .ok_or_else(|| AppError::invalid("Updater health state has no parent directory"))?;
    let paths = HealthPaths::new(fs::canonicalize(root)?);
    let _transaction_lock = lock_transaction(&paths)?;
    let state = read_state(state_path)?;
    let guardian_secret = read_guardian_secret(&paths)?;
    verify_state_auth(&state, &guardian_secret)?;
    validate_storage_scope(state_path, &state)?;
    if state.transaction_id != transaction_id
        || !matches!(
            state.stage,
            HealthStage::Finalized | HealthStage::RolledBack
        )
    {
        return Ok(false);
    }
    remove_path(&state.backup_path)?;
    remove_path(&state.guardian_path)?;
    Ok(true)
}

fn unix_time_ms() -> AppResult<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .map_err(|error| AppError::internal(format!("System clock is before Unix epoch: {error}")))
}

#[cfg(test)]
mod tests;
