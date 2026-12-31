use super::*;

const TEST_SECRET: &str = "1111111111111111111111111111111111111111111111111111111111111111";

fn identity(root: &Path, pid: u32, marker: &str) -> ProcessIdentity {
    ProcessIdentity {
        pid,
        executable_path: root.join(format!("process-{pid}")),
        started_marker: marker.to_owned(),
    }
}

fn test_state(root: &Path, kind: PayloadKind) -> (HealthPaths, HealthState) {
    let initial_paths = HealthPaths::new(root.join("data/updater-health"));
    initial_paths.create().unwrap();
    let paths = HealthPaths::new(fs::canonicalize(&initial_paths.root).unwrap());
    let transaction_id = "0123456789abcdef0123456789abcdef".to_owned();
    let target = root.join("installed");
    let backup_path = paths.backups.join(&transaction_id).join("payload");
    let (launch_path, guardian_kind) = match kind {
        PayloadKind::File => (target.clone(), GuardianKind::AppImage),
        PayloadKind::Directory => (target.join("app.exe"), GuardianKind::StandaloneExecutable),
    };
    let guardian_path = expected_guardian_path(&paths.guardians, &transaction_id, &guardian_kind);
    let mut state = HealthState {
        schema_version: HEALTH_SCHEMA_VERSION,
        revision: 0,
        authentication_tag: String::new(),
        transaction_id,
        from_version: "2.0.0".to_owned(),
        to_version: "2.0.1".to_owned(),
        stage: HealthStage::AwaitingHealth,
        payload_kind: kind,
        target_path: target,
        backup_path,
        backup_digest_sha256: "2222222222222222222222222222222222222222222222222222222222222222"
            .to_owned(),
        launch_path,
        guardian_kind,
        guardian_path: guardian_path.clone(),
        guardian_launch_path: guardian_path,
        guardian_digest_sha256: "3333333333333333333333333333333333333333333333333333333333333333"
            .to_owned(),
        platform_metadata: None,
        relaunch_args: Vec::new(),
        created_at_unix_ms: 1,
        deadline_unix_ms: None,
        owner_process_identity: identity(root, 31, "owner-start"),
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
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    (paths, state)
}

fn persist(paths: &HealthPaths, state: &HealthState) {
    write_guardian_secret(paths, TEST_SECRET).unwrap();
    write_initial_state(&paths.state, state, TEST_SECRET).unwrap();
}

fn make_started(state: &mut HealthState, process: ProcessIdentity, at: u64) {
    state.stage = HealthStage::Started;
    state.startup_pid = Some(process.pid);
    state.startup_process_identity = Some(process);
    state.startup_at_unix_ms = Some(at);
    state.deadline_unix_ms = Some(at + HEALTH_TIMEOUT.as_millis() as u64);
}

#[test]
fn recursive_process_tree_rejects_cycles_duplicates_and_impossible_time_edges() {
    let descendants = recursive_process_descendants(
        10,
        &[
            ProcessLink {
                pid: 20,
                parent_pid: 10,
            },
            ProcessLink {
                pid: 20,
                parent_pid: 10,
            },
            ProcessLink {
                pid: 30,
                parent_pid: 20,
            },
            ProcessLink {
                pid: 40,
                parent_pid: 20,
            },
            ProcessLink {
                pid: 10,
                parent_pid: 30,
            },
            ProcessLink {
                pid: 50,
                parent_pid: 50,
            },
        ],
    );
    assert_eq!(
        descendants,
        vec![
            ProcessDescendant {
                pid: 20,
                parent_pid: 10,
                depth: 1,
            },
            ProcessDescendant {
                pid: 30,
                parent_pid: 20,
                depth: 2,
            },
            ProcessDescendant {
                pid: 40,
                parent_pid: 20,
                depth: 2,
            },
        ]
    );
    assert!(process_tree_edge_is_possible(10, 100, 10, 101));
    assert!(!process_tree_edge_is_possible(10, 100, 99, 101));
    assert!(!process_tree_edge_is_possible(10, 100, 10, 100));
    assert!(!process_tree_edge_is_possible(10, 100, 10, 99));
}

#[cfg(windows)]
const WINDOWS_TREE_FIXTURE_FILTER: &str = "wae_update_tree_fixture_entrypoint";
#[cfg(windows)]
const WINDOWS_TREE_ROLE_ENV: &str = "WAE_UPDATE_TREE_TEST_ROLE";
#[cfg(windows)]
const WINDOWS_TREE_CHILD_PID_ENV: &str = "WAE_UPDATE_TREE_CHILD_PID_FILE";
#[cfg(windows)]
const WINDOWS_TREE_GRANDCHILD_PID_ENV: &str = "WAE_UPDATE_TREE_GRANDCHILD_PID_FILE";

#[cfg(windows)]
fn spawn_windows_tree_fixture(role: &str) -> std::process::Child {
    let executable = std::env::current_exe().unwrap();
    let mut command = Command::new(executable);
    command
        .arg(WINDOWS_TREE_FIXTURE_FILTER)
        .arg("--nocapture")
        .env(WINDOWS_TREE_ROLE_ENV, role)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for variable in [WINDOWS_TREE_CHILD_PID_ENV, WINDOWS_TREE_GRANDCHILD_PID_ENV] {
        if let Some(value) = std::env::var_os(variable) {
            command.env(variable, value);
        }
    }
    command.spawn().unwrap()
}

#[cfg(windows)]
fn wait_for_fixture_pid(path: &Path) -> u32 {
    let started = Instant::now();
    loop {
        if let Ok(value) = fs::read_to_string(path) {
            if let Ok(pid) = value.trim().parse::<u32>() {
                if valid_process_id(pid) {
                    return pid;
                }
            }
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "timed out waiting for fixture PID at {}",
            path.display()
        );
        thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(windows)]
fn wait_until_process_identity_exits(identity: &ProcessIdentity) {
    let started = Instant::now();
    while is_same_process(identity) {
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "fixture process {} did not exit",
            identity.pid
        );
        thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(windows)]
#[test]
fn wae_update_tree_fixture_entrypoint() {
    let Some(role) = std::env::var_os(WINDOWS_TREE_ROLE_ENV) else {
        return;
    };
    match role.to_string_lossy().as_ref() {
        "root" => {
            let mut child = spawn_windows_tree_fixture("child");
            let pid_file = PathBuf::from(
                std::env::var_os(WINDOWS_TREE_CHILD_PID_ENV).expect("child PID file"),
            );
            fs::write(pid_file, child.id().to_string()).unwrap();
            loop {
                if child.try_wait().unwrap().is_some() {
                    return;
                }
                thread::sleep(Duration::from_secs(1));
            }
        }
        "child" => {
            let mut child = spawn_windows_tree_fixture("grandchild");
            let pid_file = PathBuf::from(
                std::env::var_os(WINDOWS_TREE_GRANDCHILD_PID_ENV).expect("grandchild PID file"),
            );
            fs::write(pid_file, child.id().to_string()).unwrap();
            loop {
                if child.try_wait().unwrap().is_some() {
                    return;
                }
                thread::sleep(Duration::from_secs(1));
            }
        }
        "grandchild" => loop {
            thread::sleep(Duration::from_secs(1));
        },
        _ => panic!("unknown process tree fixture role"),
    }
}

#[cfg(windows)]
#[test]
fn windows_process_tree_termination_stops_real_descendants() {
    let root = tempfile::tempdir().unwrap();
    let child_pid_file = root.path().join("child.pid");
    let grandchild_pid_file = root.path().join("grandchild.pid");
    let mut process = Command::new(std::env::current_exe().unwrap())
        .arg(WINDOWS_TREE_FIXTURE_FILTER)
        .arg("--nocapture")
        .env(WINDOWS_TREE_ROLE_ENV, "root")
        .env(WINDOWS_TREE_CHILD_PID_ENV, &child_pid_file)
        .env(WINDOWS_TREE_GRANDCHILD_PID_ENV, &grandchild_pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let root_identity = wait_for_process_identity(process.id()).unwrap();
    let child_identity = wait_for_process_identity(wait_for_fixture_pid(&child_pid_file)).unwrap();
    let grandchild_identity =
        wait_for_process_identity(wait_for_fixture_pid(&grandchild_pid_file)).unwrap();

    let result = terminate_process_tree_if_same(&root_identity);
    if result.is_err() {
        let _ = terminate_process_tree_if_same(&child_identity);
        let _ = terminate_process_tree_if_same(&grandchild_identity);
        let _ = process.kill();
    }
    result.unwrap();
    wait_until_process_identity_exits(&root_identity);
    wait_until_process_identity_exits(&child_identity);
    wait_until_process_identity_exits(&grandchild_identity);
    assert!(process.try_wait().unwrap().is_some());
}

#[test]
fn file_restore_preserves_backup_until_verification() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::File);
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.target_path, b"new-version").unwrap();
    fs::write(&state.backup_path, b"old-version").unwrap();
    state.backup_digest_sha256 = payload_digest(&state.backup_path).unwrap();

    restore_payload(&state).unwrap();

    assert_eq!(fs::read(&state.target_path).unwrap(), b"old-version");
    assert_eq!(fs::read(&state.backup_path).unwrap(), b"old-version");
}

#[test]
fn file_restore_resumes_after_previous_target_was_displaced() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::File);
    let failed = root
        .path()
        .join(format!(".wae-rollback-{}.failed", state.transaction_id));
    let staging = root
        .path()
        .join(format!(".wae-rollback-{}.new", state.transaction_id));
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.backup_path, b"old-version").unwrap();
    state.backup_digest_sha256 = payload_digest(&state.backup_path).unwrap();
    fs::write(&failed, b"displaced-version").unwrap();
    fs::write(&staging, b"partial-copy").unwrap();

    let error = restore_payload_with(&state, |source, destination| {
        if source == staging {
            return Err(std::io::Error::other("fixture: staging rename failed").into());
        }
        fs::rename(source, destination).map_err(Into::into)
    })
    .unwrap_err();
    assert_eq!(error.code, codes::IO_ERROR);
    assert_eq!(fs::read(&state.target_path).unwrap(), b"displaced-version");
    assert_eq!(fs::read(&state.backup_path).unwrap(), b"old-version");
    assert!(!staging.exists() && !failed.exists());

    fs::rename(&state.target_path, &failed).unwrap();
    restore_payload(&state).unwrap();

    assert_eq!(fs::read(&state.target_path).unwrap(), b"old-version");
    assert_eq!(fs::read(&state.backup_path).unwrap(), b"old-version");
    assert!(!staging.exists() && !failed.exists());
}

#[test]
fn directory_restore_replaces_all_files() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::Directory);
    fs::create_dir_all(state.target_path.join("resources")).unwrap();
    fs::write(&state.launch_path, b"new").unwrap();
    fs::write(state.target_path.join("resources/current"), b"new").unwrap();
    fs::create_dir_all(state.backup_path.join("resources")).unwrap();
    fs::write(state.backup_path.join("app.exe"), b"old").unwrap();
    fs::write(state.backup_path.join("resources/current"), b"old").unwrap();
    state.backup_digest_sha256 = payload_digest(&state.backup_path).unwrap();

    restore_payload(&state).unwrap();

    assert_eq!(fs::read(&state.launch_path).unwrap(), b"old");
    assert_eq!(
        fs::read(state.target_path.join("resources/current")).unwrap(),
        b"old"
    );
}

#[test]
fn tampered_file_backup_is_rejected_before_target_changes() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::File);
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.target_path, b"new-version").unwrap();
    fs::write(&state.backup_path, b"old-version").unwrap();
    state.backup_digest_sha256 = payload_digest(&state.backup_path).unwrap();
    fs::write(&state.backup_path, b"forged-old").unwrap();

    assert_eq!(
        restore_payload(&state).unwrap_err().code,
        "permission-denied"
    );
    assert_eq!(fs::read(&state.target_path).unwrap(), b"new-version");
}

#[test]
fn added_directory_entry_is_rejected_before_target_changes() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::Directory);
    fs::create_dir_all(&state.target_path).unwrap();
    fs::write(&state.launch_path, b"new-version").unwrap();
    fs::create_dir_all(&state.backup_path).unwrap();
    fs::write(state.backup_path.join("app.exe"), b"old-version").unwrap();
    state.backup_digest_sha256 = payload_digest(&state.backup_path).unwrap();
    fs::write(state.backup_path.join("injected.dll"), b"forged").unwrap();

    assert_eq!(
        restore_payload(&state).unwrap_err().code,
        "permission-denied"
    );
    assert_eq!(fs::read(&state.launch_path).unwrap(), b"new-version");
}

#[test]
fn tampered_guardian_is_rejected_before_rearm() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::Directory);
    fs::write(&state.guardian_path, b"guardian-original").unwrap();
    state.guardian_digest_sha256 = payload_digest(&state.guardian_path).unwrap();
    fs::write(&state.guardian_path, b"guardian-tampered").unwrap();

    assert_eq!(
        verify_guardian_payload(&state).unwrap_err().code,
        "permission-denied"
    );
}

#[test]
fn healthy_transaction_finalizes_without_touching_new_payload() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    let startup = identity(root.path(), 41, "startup");
    make_started(&mut state, startup, 2);
    state.stage = HealthStage::Healthy;
    state.healthy_at_unix_ms = Some(3);
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.target_path, b"new-version").unwrap();
    fs::write(&state.backup_path, b"old-version").unwrap();
    persist(&paths, &state);

    finalize_healthy(&paths.state, state, TEST_SECRET).unwrap();

    assert_eq!(
        fs::read(root.path().join("installed")).unwrap(),
        b"new-version"
    );
    assert_eq!(
        read_state(&paths.state).unwrap().stage,
        HealthStage::Finalized
    );
    assert!(!paths
        .backups
        .join("0123456789abcdef0123456789abcdef/payload")
        .exists());
}

#[test]
fn health_confirmation_is_version_process_and_start_time_bound() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::File);
    let first = identity(root.path(), 41, "first-start");
    let reused_pid = identity(root.path(), 41, "reused-start");

    assert!(!transition_to_started(
        &mut state,
        "2.0.2",
        first.clone(),
        10,
        false
    ));
    assert!(transition_to_started(
        &mut state,
        "2.0.1",
        first.clone(),
        11,
        false
    ));
    assert!(!transition_to_healthy(&mut state, "2.0.1", &reused_pid, 12));
    assert!(transition_to_healthy(&mut state, "2.0.1", &first, 13));
}

#[test]
fn expired_health_deadlines_cannot_be_bypassed_between_guardian_polls() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::File);
    let process = identity(root.path(), 41, "first-start");
    let expiry = awaiting_health_deadline(&state);
    assert!(!transition_to_started(
        &mut state,
        "2.0.1",
        process.clone(),
        expiry,
        false
    ));
    assert_eq!(state.stage, HealthStage::AwaitingHealth);
    assert!(transition_to_started(
        &mut state,
        "2.0.1",
        process.clone(),
        10,
        false
    ));
    let expiry = state.deadline_unix_ms.unwrap();
    assert!(!transition_to_healthy(&mut state, "2.0.1", &process, 9));
    assert!(!transition_to_healthy(
        &mut state, "2.0.1", &process, expiry
    ));
    let replacement = identity(root.path(), 42, "second-start");
    assert!(!transition_to_started(
        &mut state,
        "2.0.1",
        replacement,
        expiry,
        true
    ));
    assert_eq!(state.stage, HealthStage::Started);
    assert_eq!(state.healthy_at_unix_ms, None);
    assert!(transition_to_healthy(
        &mut state,
        "2.0.1",
        &process,
        expiry - 1
    ));
}

#[test]
fn reboot_rebind_resets_startup_identity_and_deadline() {
    let root = tempfile::tempdir().unwrap();
    let (_, mut state) = test_state(root.path(), PayloadKind::File);
    let before_reboot = identity(root.path(), 41, "old-boot");
    let after_reboot = identity(root.path(), 42, "new-boot");
    assert!(transition_to_started(
        &mut state,
        "2.0.1",
        before_reboot,
        10,
        false
    ));
    assert!(transition_to_started(
        &mut state,
        "2.0.1",
        after_reboot.clone(),
        30,
        true
    ));
    assert_eq!(state.startup_process_identity, Some(after_reboot));
    assert_eq!(state.startup_at_unix_ms, Some(30));
    assert_eq!(
        state.deadline_unix_ms,
        Some(30 + HEALTH_TIMEOUT.as_millis() as u64)
    );
}

#[test]
fn state_mac_rejects_stage_revision_and_identity_tampering() {
    let root = tempfile::tempdir().unwrap();
    let (_, state) = test_state(root.path(), PayloadKind::File);

    let mut revision = state.clone();
    revision.revision += 1;
    assert_eq!(
        verify_state_auth(&revision, TEST_SECRET).unwrap_err().code,
        "permission-denied"
    );

    let mut stage = state.clone();
    make_started(&mut stage, identity(root.path(), 43, "startup"), 2);
    assert_eq!(
        verify_state_auth(&stage, TEST_SECRET).unwrap_err().code,
        "permission-denied"
    );

    let mut guardian = state.clone();
    guardian.guardian_pid = Some(44);
    guardian.guardian_process_identity = Some(identity(root.path(), 44, "guardian"));
    assert_eq!(
        verify_state_auth(&guardian, TEST_SECRET).unwrap_err().code,
        "permission-denied"
    );

    let mut owner = state;
    owner.owner_process_identity.started_marker = "forged".to_owned();
    assert_eq!(
        verify_state_auth(&owner, TEST_SECRET).unwrap_err().code,
        "permission-denied"
    );
}

#[test]
fn stale_revision_cannot_overwrite_a_newer_transition() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    persist(&paths, &state);
    let mut first = state.clone();
    let mut stale = state;
    first.error = Some("first writer".to_owned());
    commit_state(&paths.state, &mut first, TEST_SECRET).unwrap();
    stale.error = Some("stale writer".to_owned());

    assert_eq!(
        commit_state(&paths.state, &mut stale, TEST_SECRET)
            .unwrap_err()
            .code,
        codes::UPDATE_HEALTH_STATE_CONFLICT
    );
}

#[test]
fn cleanup_never_deletes_a_healthy_but_unfinalized_guardian() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    make_started(&mut state, identity(root.path(), 61, "startup"), 2);
    state.stage = HealthStage::Healthy;
    state.healthy_at_unix_ms = Some(3);
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.backup_path, b"backup").unwrap();
    fs::write(&state.guardian_path, b"guardian").unwrap();
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    persist(&paths, &state);

    assert!(!cleanup_terminal_payloads(&paths.state, &state.transaction_id).unwrap());
    assert!(state.backup_path.exists());
    assert!(state.guardian_path.exists());
}

#[test]
fn rolling_back_stage_is_eligible_for_dead_guardian_rearm() {
    assert!(stage_needs_guardian(&HealthStage::RollingBack));
    assert!(!stage_needs_guardian(&HealthStage::RolledBack));
    assert!(!stage_needs_guardian(&HealthStage::RollbackFailed));
}

#[test]
fn orphan_secret_and_payloads_are_recovered_without_state() {
    let root = tempfile::tempdir().unwrap();
    let paths = HealthPaths::new(root.path().to_path_buf());
    paths.create().unwrap();
    write_guardian_secret(&paths, TEST_SECRET).unwrap();
    let backup = paths.backups.join("orphan");
    let guardian = paths.guardians.join("orphan.exe");
    fs::create_dir(&backup).unwrap();
    fs::write(backup.join("payload"), b"old").unwrap();
    fs::write(&guardian, b"guardian").unwrap();

    clean_terminal_transaction(&paths).unwrap();

    assert!(!paths.secret.exists());
    assert_eq!(fs::read_dir(&paths.backups).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&paths.guardians).unwrap().count(), 0);
}

#[test]
fn corrupt_transaction_state_is_quarantined_and_does_not_block_recovery() {
    let root = tempfile::tempdir().unwrap();
    let paths = HealthPaths::new(root.path().to_path_buf());
    paths.create().unwrap();
    // Half-written JSON, as a crash mid-update could leave behind.
    fs::write(&paths.state, br#"{ "transaction_id": "abc", "stage": "#).unwrap();
    let backup = paths.backups.join("stale");
    fs::create_dir(&backup).unwrap();
    fs::write(backup.join("payload"), b"old").unwrap();
    write_guardian_secret(&paths, TEST_SECRET).unwrap();

    assert!(read_state(&paths.state).is_err());
    assert!(read_startup_state(&paths).unwrap().is_none());

    assert!(!paths.state.exists());
    let recovery = fs::read_dir(&paths.root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("recovery-")
        })
        .unwrap();
    assert_eq!(
        fs::read(recovery.join("transaction.json")).unwrap(),
        br#"{ "transaction_id": "abc", "stage": "#
    );
    clean_terminal_transaction(&paths).unwrap();
    assert_eq!(
        fs::read(recovery.join("backups/stale/payload")).unwrap(),
        b"old"
    );
    assert_eq!(fs::read_dir(&paths.backups).unwrap().count(), 0);
    assert!(!paths.secret.exists());
}

#[test]
fn startup_read_error_or_newer_schema_leaves_recovery_material_in_place() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let backup = &state.backup_path;
    fs::create_dir_all(backup.parent().unwrap()).unwrap();
    fs::write(backup, b"old").unwrap();
    write_guardian_secret(&paths, TEST_SECRET).unwrap();

    // Trying to read a directory as a file is a portable I/O failure.
    fs::create_dir(&paths.state).unwrap();
    let error = read_startup_state(&paths).err().unwrap();
    assert_ne!(error.code, codes::INVALID_DATA);
    assert!(paths.state.is_dir());
    assert_eq!(fs::read(backup).unwrap(), b"old");

    fs::remove_dir(&paths.state).unwrap();
    let future_state = serde_json::json!({
        "schemaVersion": HEALTH_SCHEMA_VERSION + 1,
        "updatedFields": true,
    });
    fs::write(&paths.state, serde_json::to_vec(&future_state).unwrap()).unwrap();
    let error = read_startup_state(&paths).err().unwrap();
    assert_eq!(error.code, codes::UNSUPPORTED_DATA_VERSION);
    assert!(paths.state.is_file());
    assert!(paths.secret.is_file());
    assert_eq!(fs::read(backup).unwrap(), b"old");
}

#[test]
fn relaunch_failure_remains_rolled_back_and_retains_backup() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    state.stage = HealthStage::RolledBack;
    state.rollback_reason = Some("startup-health-failed".to_owned());
    state.rolled_back_at_unix_ms = Some(2);
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.backup_path, b"old").unwrap();
    persist(&paths, &state);
    let error = AppError::new(codes::UPDATE_ROLLBACK_RELAUNCH_FAILED, "fixture");

    record_relaunch_failure(&paths.state, &mut state, TEST_SECRET, &error).unwrap();

    let stored = read_state(&paths.state).unwrap();
    assert_eq!(stored.stage, HealthStage::RolledBack);
    assert!(stored
        .error
        .as_deref()
        .is_some_and(|value| value.contains("fixture")));
    assert!(state.backup_path.exists());
}

#[test]
fn platform_guardians_copy_complete_linux_and_macos_payloads() {
    let root = tempfile::tempdir().unwrap();
    let backup = root.path().join("backup-payload");
    let target = root.path().join("Office Agentic.app");
    let launch = target.join("Contents/MacOS/office-agentic");
    let linux = guardian_plan(
        GuardianPlatform::Linux,
        root.path(),
        "0123456789abcdef0123456789abcdef",
        &backup,
        &target,
        &launch,
        &launch,
    )
    .unwrap();
    assert_eq!(linux.source_path, backup);
    assert_eq!(linux.kind, GuardianKind::AppImage);

    let macos = guardian_plan(
        GuardianPlatform::Macos,
        root.path(),
        "0123456789abcdef0123456789abcdef",
        &backup,
        &target,
        &launch,
        &launch,
    )
    .unwrap();
    assert_eq!(macos.source_path, backup);
    assert_eq!(macos.kind, GuardianKind::MacAppBundle);
    assert!(macos.launch_path.ends_with("Contents/MacOS/office-agentic"));
}

#[test]
fn current_process_identity_rejects_pid_reuse_marker() {
    let current = current_process_identity().unwrap();
    assert!(is_same_process(&current));
    let mut reused = current;
    reused.started_marker.push_str("-different");
    assert!(!is_same_process(&reused));
}

#[test]
fn linux_boot_identity_is_strict_and_part_of_process_identity() {
    let first_boot = validate_linux_boot_id("11111111-1111-1111-1111-111111111111").unwrap();
    let second_boot = validate_linux_boot_id("22222222-2222-2222-2222-222222222222").unwrap();
    assert!(validate_linux_boot_id("../not-a-boot-id").is_err());
    let root = tempfile::tempdir().unwrap();
    let first = identity(root.path(), 51, &format!("linux-boot:{first_boot}:ticks:7"));
    let second = identity(
        root.path(),
        51,
        &format!("linux-boot:{second_boot}:ticks:7"),
    );
    assert_ne!(first, second);
}

#[test]
fn clean_terminal_transaction_clears_rollback_failed_state() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    state.stage = HealthStage::RollbackFailed;
    state.rollback_reason = Some("startup-health-failed".to_owned());
    state.error = Some("simulated rollback error".to_owned());
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.backup_path, b"old").unwrap();
    fs::write(&state.guardian_path, b"guardian").unwrap();
    persist(&paths, &state);

    clean_terminal_transaction(&paths).unwrap();

    assert!(!paths.state.exists());
    assert!(!paths.secret.exists());
    assert!(!state.backup_path.exists());
    assert!(!state.guardian_path.exists());
}

#[test]
fn build_guardian_command_omits_seal_flag_and_secret_from_argv() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let command = build_guardian_command(
        &state.guardian_launch_path,
        &state.guardian_path,
        &state.guardian_kind,
        &paths.state,
        &state.transaction_id,
    );
    let args = command
        .get_args()
        .map(OsStr::to_os_string)
        .collect::<Vec<_>>();

    assert!(args.iter().any(|arg| arg == GUARDIAN_FLAG));
    assert_eq!(
        required_guardian_value(&args, GUARDIAN_STATE_FLAG).unwrap(),
        paths.state.as_os_str()
    );
    assert_eq!(
        required_guardian_value(&args, GUARDIAN_TOKEN_FLAG).unwrap(),
        OsStr::new(&state.transaction_id)
    );
    assert!(!args.iter().any(|arg| arg == GUARDIAN_SEAL_FLAG));
    assert!(!args.iter().any(|arg| arg == TEST_SECRET));
}

#[test]
fn guardian_startup_loads_secret_from_key_file_and_rejects_missing_or_invalid_key() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    persist(&paths, &state);

    let command = build_guardian_command(
        &state.guardian_launch_path,
        &state.guardian_path,
        &state.guardian_kind,
        &paths.state,
        &state.transaction_id,
    );
    let args = command
        .get_args()
        .map(OsStr::to_os_string)
        .collect::<Vec<_>>();

    // Without GUARDIAN_SEAL_FLAG in argv, guardian startup reads transaction.key.
    let (resolved_state_path, resolved_token, resolved_seal) =
        resolve_guardian_startup(&args).unwrap().unwrap();
    assert_eq!(resolved_state_path, paths.state);
    assert_eq!(resolved_token, state.transaction_id);
    assert_eq!(resolved_seal, TEST_SECRET);

    // Invalid key contents are rejected.
    fs::write(&paths.secret, b"not-a-valid-64-hex-seal").unwrap();
    assert!(resolve_guardian_startup(&args).is_err());

    // Missing transaction.key is rejected.
    fs::remove_file(&paths.secret).unwrap();
    assert!(resolve_guardian_startup(&args).is_err());

    // Non-updater-health directory is rejected even when transaction.key exists.
    let outside = root.path().join("other-dir");
    fs::create_dir_all(&outside).unwrap();
    let outside_state = outside.join("transaction.json");
    fs::write(&outside_state, b"{}").unwrap();
    fs::write(outside.join("transaction.key"), TEST_SECRET).unwrap();
    assert!(load_guardian_secret_from_state_path(&outside_state).is_err());

    // Wrong filename inside updater-health is rejected.
    let wrong_name = paths.root.join("other.json");
    fs::write(&wrong_name, b"{}").unwrap();
    write_guardian_secret(&paths, TEST_SECRET).unwrap();
    assert!(load_guardian_secret_from_state_path(&wrong_name).is_err());
}

#[test]
fn backup_cleanup_target_falls_back_safely_for_non_payload_paths() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let tx_dir = paths.backups.join(&state.transaction_id);

    assert_eq!(backup_cleanup_target(&state.backup_path), tx_dir.as_path());
    assert_ne!(
        backup_cleanup_target(&state.backup_path),
        paths.backups.as_path()
    );

    let non_payload = tx_dir.join("other");
    assert_eq!(backup_cleanup_target(&non_payload), non_payload.as_path());
    assert_eq!(
        backup_cleanup_target(&paths.backups),
        paths.backups.as_path()
    );
    let direct_under_backups = paths.backups.join("payload");
    assert_eq!(
        backup_cleanup_target(&direct_under_backups),
        direct_under_backups.as_path()
    );
    assert_eq!(
        backup_cleanup_target(Path::new("payload")),
        Path::new("payload")
    );
}

#[test]
fn prepared_transaction_guard_aborts_unaborted_persisted_state_on_implicit_drop() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let tx_dir = state.backup_path.parent().unwrap().to_path_buf();

    fs::create_dir_all(&tx_dir).unwrap();
    fs::write(&state.backup_path, b"backup-payload").unwrap();
    fs::write(&state.guardian_path, b"guardian-payload").unwrap();
    persist(&paths, &state);

    {
        let mut guard = PreparedTransactionGuard::new(&paths);
        guard.track_backup(state.backup_path.clone());
        guard.track_guardian(state.guardian_path.clone());
        guard.mark_secret_written();
        guard.track_state(state.clone(), TEST_SECRET.to_owned());
        // Simulate an early `?` return (e.g. validate_storage_scope or verify_guardian_payload).
    }

    let stored = read_state(&paths.state).unwrap();
    assert_eq!(stored.stage, HealthStage::Aborted);
    assert!(paths.secret.exists());
    assert!(!tx_dir.exists());
    assert!(paths.backups.exists());
    assert!(!state.guardian_path.exists());
}

#[test]
fn prepared_transaction_guard_cleans_backup_guardian_and_secret_on_early_drop() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let tx_dir = state.backup_path.parent().unwrap().to_path_buf();

    fs::create_dir_all(&tx_dir).unwrap();
    fs::write(&state.backup_path, b"backup-payload").unwrap();
    fs::write(&state.guardian_path, b"guardian-payload").unwrap();
    write_guardian_secret(&paths, TEST_SECRET).unwrap();

    {
        let mut guard = PreparedTransactionGuard::new(&paths);
        guard.track_backup(state.backup_path.clone());
        guard.track_guardian(state.guardian_path.clone());
        guard.mark_secret_written();
        // Simulate an early `?` return before write_initial_state.
    }

    assert!(!state.backup_path.exists());
    assert!(!tx_dir.exists());
    assert!(paths.backups.exists());
    assert!(!state.guardian_path.exists());
    assert!(!paths.secret.exists());
    assert!(!paths.state.exists());
}

#[test]
fn prepared_transaction_guard_aborts_persisted_state_and_cleans_payloads_on_drop() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let tx_dir = state.backup_path.parent().unwrap().to_path_buf();

    fs::create_dir_all(&tx_dir).unwrap();
    fs::write(&state.backup_path, b"backup-payload").unwrap();
    fs::write(&state.guardian_path, b"guardian-payload").unwrap();
    persist(&paths, &state);

    #[cfg(unix)]
    let child_identity = {
        let child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let identity = wait_for_process_identity(child.id()).unwrap();
        assert!(is_same_process(&identity));
        {
            let mut guard = PreparedTransactionGuard::new(&paths);
            guard.track_backup(state.backup_path.clone());
            guard.track_guardian(state.guardian_path.clone());
            guard.mark_secret_written();
            guard.track_state(state.clone(), TEST_SECRET.to_owned());
            guard.track_guardian_child(child);
            guard.abort_prepare_state(
                "final state commit failure",
                Some("simulated commit failure".to_owned()),
            );
        }
        identity
    };
    #[cfg(not(unix))]
    {
        let mut guard = PreparedTransactionGuard::new(&paths);
        guard.track_backup(state.backup_path.clone());
        guard.track_guardian(state.guardian_path.clone());
        guard.mark_secret_written();
        guard.track_state(state.clone(), TEST_SECRET.to_owned());
        guard.abort_prepare_state(
            "final state commit failure",
            Some("simulated commit failure".to_owned()),
        );
    }

    #[cfg(unix)]
    assert!(!is_same_process(&child_identity));

    let stored = read_state(&paths.state).unwrap();
    assert_eq!(stored.stage, HealthStage::Aborted);
    assert_eq!(stored.error.as_deref(), Some("simulated commit failure"));
    assert!(paths.secret.exists());
    assert!(!tx_dir.exists());
    assert!(paths.backups.exists());
    assert!(!state.guardian_path.exists());
}

#[test]
fn prepared_transaction_guard_commit_preserves_artifacts() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    let tx_dir = state.backup_path.parent().unwrap().to_path_buf();

    fs::create_dir_all(&tx_dir).unwrap();
    fs::write(&state.backup_path, b"backup-payload").unwrap();
    fs::write(&state.guardian_path, b"guardian-payload").unwrap();
    persist(&paths, &state);

    {
        let mut guard = PreparedTransactionGuard::new(&paths);
        guard.track_backup(state.backup_path.clone());
        guard.track_guardian(state.guardian_path.clone());
        guard.mark_secret_written();
        guard.track_state(state.clone(), TEST_SECRET.to_owned());
        guard.commit();
    }

    let stored = read_state(&paths.state).unwrap();
    assert_eq!(stored.stage, HealthStage::AwaitingHealth);
    assert!(state.backup_path.exists());
    assert!(tx_dir.exists());
    assert!(state.guardian_path.exists());
    assert!(paths.secret.exists());
}

#[test]
fn terminal_cleanup_paths_remove_empty_transaction_backup_directories() {
    // 1. finalize_healthy removes <backups>/<tx_id>
    {
        let root = tempfile::tempdir().unwrap();
        let (paths, mut state) = test_state(root.path(), PayloadKind::File);
        let tx_dir = state.backup_path.parent().unwrap().to_path_buf();
        make_started(&mut state, identity(root.path(), 71, "startup"), 2);
        state.stage = HealthStage::Healthy;
        state.healthy_at_unix_ms = Some(3);
        state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
        fs::create_dir_all(&tx_dir).unwrap();
        fs::write(&state.backup_path, b"backup").unwrap();
        fs::write(&state.guardian_path, b"guardian").unwrap();
        persist(&paths, &state);

        finalize_healthy(&paths.state, state, TEST_SECRET).unwrap();

        assert!(!tx_dir.exists());
        assert!(paths.backups.exists());
        assert_eq!(fs::read_dir(&paths.backups).unwrap().count(), 0);
    }

    // 2. clean_terminal_transaction removes <backups>/<tx_id>
    {
        let root = tempfile::tempdir().unwrap();
        let (paths, mut state) = test_state(root.path(), PayloadKind::File);
        let tx_dir = state.backup_path.parent().unwrap().to_path_buf();
        state.stage = HealthStage::Aborted;
        state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
        fs::create_dir_all(&tx_dir).unwrap();
        fs::write(&state.backup_path, b"backup").unwrap();
        fs::write(&state.guardian_path, b"guardian").unwrap();
        persist(&paths, &state);

        clean_terminal_transaction(&paths).unwrap();

        assert!(!tx_dir.exists());
        assert!(paths.backups.exists());
        assert_eq!(fs::read_dir(&paths.backups).unwrap().count(), 0);
    }

    // 3. cleanup_terminal_payloads removes <backups>/<tx_id>
    {
        let root = tempfile::tempdir().unwrap();
        let (paths, mut state) = test_state(root.path(), PayloadKind::File);
        let tx_dir = state.backup_path.parent().unwrap().to_path_buf();
        make_started(&mut state, identity(root.path(), 72, "startup"), 2);
        state.stage = HealthStage::Finalized;
        state.healthy_at_unix_ms = Some(3);
        state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
        fs::create_dir_all(&tx_dir).unwrap();
        fs::write(&state.backup_path, b"backup").unwrap();
        fs::write(&state.guardian_path, b"guardian").unwrap();
        persist(&paths, &state);

        assert!(cleanup_terminal_payloads(&paths.state, &state.transaction_id).unwrap());

        assert!(!tx_dir.exists());
        assert!(paths.backups.exists());
        assert_eq!(fs::read_dir(&paths.backups).unwrap().count(), 0);
        assert!(!state.guardian_path.exists());
    }
}

#[test]
fn abort_logged_transitions_to_aborted_and_handles_missing_state_without_panic() {
    let root = tempfile::tempdir().unwrap();
    let (paths, state) = test_state(root.path(), PayloadKind::File);
    persist(&paths, &state);
    let transaction = UpdateHealthTransaction {
        state_path: paths.state.clone(),
        transaction_id: state.transaction_id.clone(),
    };

    transaction.abort_logged("install failed");

    let stored = read_state(&paths.state).unwrap();
    assert_eq!(stored.stage, HealthStage::Aborted);
    assert_eq!(stored.error.as_deref(), Some("install failed"));

    fs::remove_file(&paths.state).unwrap();
    transaction.abort_logged("install failed after state removed");
    assert_eq!(
        transaction.abort("still missing").unwrap_err().code,
        codes::NOT_FOUND
    );
}

#[test]
fn record_startup_recovers_from_missing_empty_corrupt_and_mismatched_transaction_key() {
    enum KeyFault {
        Missing,
        Empty,
        InvalidUtf8,
        WrongKey,
    }

    for fault in [
        KeyFault::Missing,
        KeyFault::Empty,
        KeyFault::InvalidUtf8,
        KeyFault::WrongKey,
    ] {
        let root = tempfile::tempdir().unwrap();
        let (paths, state) = test_state(root.path(), PayloadKind::File);
        fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
        fs::write(&state.backup_path, b"backup-v0.1.0").unwrap();
        fs::write(&state.guardian_path, b"guardian-bin").unwrap();
        persist(&paths, &state);
        let original_state_bytes = fs::read(&paths.state).unwrap();

        match fault {
            KeyFault::Missing => fs::remove_file(&paths.secret).unwrap(),
            KeyFault::Empty => fs::write(&paths.secret, b"").unwrap(),
            KeyFault::InvalidUtf8 => fs::write(&paths.secret, [0xff_u8, 0xfe, 0xfd]).unwrap(),
            KeyFault::WrongKey => fs::write(
                &paths.secret,
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )
            .unwrap(),
        }

        let notices = record_startup_in_paths(&paths, "2.0.0").unwrap();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].resource, "update health transaction");
        assert_eq!(notices[0].action, "quarantined");
        assert!(!paths.state.exists());

        // Rebuilt key must be present, valid 64-hex, and private on Unix.
        let rebuilt = read_guardian_secret(&paths).unwrap();
        assert_eq!(rebuilt.len(), 64);
        assert_ne!(rebuilt, TEST_SECRET);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&paths.secret).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Recovery directory preserves the original state, backup, and corrupt key if present.
        let recovery = PathBuf::from(&notices[0].path);
        assert!(recovery.is_dir());
        assert_eq!(
            fs::read(recovery.join("transaction.json")).unwrap(),
            original_state_bytes
        );
        assert_eq!(
            fs::read(
                recovery
                    .join("backups")
                    .join(&state.transaction_id)
                    .join("payload")
            )
            .unwrap(),
            b"backup-v0.1.0"
        );
        match fault {
            KeyFault::Missing => assert!(!recovery.join("transaction.key").exists()),
            KeyFault::Empty => assert_eq!(fs::read(recovery.join("transaction.key")).unwrap(), b""),
            KeyFault::InvalidUtf8 => {
                assert_eq!(
                    fs::read(recovery.join("transaction.key")).unwrap(),
                    [0xff_u8, 0xfe, 0xfd]
                );
            }
            KeyFault::WrongKey => {
                assert_eq!(
                    fs::read(recovery.join("transaction.key")).unwrap(),
                    b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                );
            }
        }

        // Subsequent prepare pre-check (clean_terminal_transaction) succeeds cleanly.
        clean_terminal_transaction(&paths).unwrap();
        assert_eq!(read_state(&paths.state).unwrap_err().code, codes::NOT_FOUND);
    }
}

#[test]
fn record_startup_clears_pre_install_awaiting_health_when_running_from_version() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    state.from_version = "0.1.0".to_owned();
    state.to_version = "0.2.0".to_owned();
    state.stage = HealthStage::AwaitingHealth;
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.backup_path, b"old-0.1.0").unwrap();
    fs::write(&state.guardian_path, b"guardian-0.1.0").unwrap();
    persist(&paths, &state);

    let notices = record_startup_in_paths(&paths, "0.1.0").unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].resource, "update health transaction");
    assert_eq!(notices[0].action, "aborted-pre-install");

    // No guardian restarted and transaction storage is cleaned so prepare() is unblocked.
    assert!(!paths.state.exists());
    assert!(!paths.secret.exists());
    assert!(!state.backup_path.exists());
    assert!(!state.guardian_path.exists());

    // Guardian timeout confirmation refuses rollback once transaction is cleaned.
    assert!(confirm_timeout_rollback_state(
        &paths.state,
        &state,
        &state.transaction_id,
        TEST_SECRET
    )
    .unwrap()
    .is_none());
}

#[test]
fn record_startup_aborts_awaiting_health_for_live_guardian_and_blocks_timeout_rollback() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    let live_guardian = current_process_identity().unwrap();
    state.from_version = "0.1.0".to_owned();
    state.to_version = "0.2.0".to_owned();
    state.stage = HealthStage::AwaitingHealth;
    state.guardian_pid = Some(live_guardian.pid);
    state.guardian_process_identity = Some(live_guardian.clone());
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    fs::create_dir_all(state.backup_path.parent().unwrap()).unwrap();
    fs::write(&state.backup_path, b"old-0.1.0").unwrap();
    fs::write(&state.guardian_path, b"guardian-0.1.0").unwrap();
    persist(&paths, &state);

    let stale_snapshot = state.clone();
    let notices = record_startup_in_paths(&paths, "0.1.0").unwrap();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].action, "aborted-pre-install");

    // Persisted state transitioned to Aborted without replacing the live guardian.
    let stored = read_state(&paths.state).unwrap();
    assert_eq!(stored.stage, HealthStage::Aborted);
    assert_eq!(stored.guardian_process_identity, Some(live_guardian));

    // Guardian re-verification before timeout rollback refuses rollback on both
    // the stale pre-abort snapshot and the Aborted state itself.
    assert!(confirm_timeout_rollback_state(
        &paths.state,
        &stale_snapshot,
        &stale_snapshot.transaction_id,
        TEST_SECRET
    )
    .unwrap()
    .is_none());
    assert!(confirm_timeout_rollback_state(
        &paths.state,
        &stored,
        &stored.transaction_id,
        TEST_SECRET
    )
    .unwrap()
    .is_none());
    assert_eq!(
        rollback(&paths.state, stored, TEST_SECRET)
            .unwrap_err()
            .code,
        codes::UPDATE_HEALTH_STATE_CONFLICT
    );
}

#[test]
fn awaiting_health_to_version_preserves_observation_and_timeout_rollback_eligibility() {
    let root = tempfile::tempdir().unwrap();
    let (paths, mut state) = test_state(root.path(), PayloadKind::File);
    state.from_version = "0.1.0".to_owned();
    state.to_version = "0.2.0".to_owned();
    state.stage = HealthStage::AwaitingHealth;
    state.authentication_tag = state_authentication_tag(&state, TEST_SECRET).unwrap();
    persist(&paths, &state);

    // Active AwaitingHealth for to_version remains eligible for timeout rollback.
    let confirmed_awaiting =
        confirm_timeout_rollback_state(&paths.state, &state, &state.transaction_id, TEST_SECRET)
            .unwrap();
    assert!(confirmed_awaiting.is_some());

    // Starting to_version=0.2.0 transitions to Started with a health deadline.
    let started_process = identity(root.path(), 88, "new-version-0.2.0");
    assert!(transition_to_started(
        &mut state,
        "0.2.0",
        started_process,
        10,
        false
    ));
    assert_eq!(state.stage, HealthStage::Started);
    assert!(state.deadline_unix_ms.is_some());
    commit_state(&paths.state, &mut state, TEST_SECRET).unwrap();

    // Unhealthy Started state remains eligible for timeout rollback.
    let confirmed_started =
        confirm_timeout_rollback_state(&paths.state, &state, &state.transaction_id, TEST_SECRET)
            .unwrap();
    assert!(confirmed_started.is_some());
}
