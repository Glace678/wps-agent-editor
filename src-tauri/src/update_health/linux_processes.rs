use super::*;
#[cfg(target_os = "linux")]
use std::collections::HashSet;

#[cfg(target_os = "linux")]
fn kernel_supports_pidfd() -> bool {
    // pidfd_open(2) / pidfd_send_signal(2) require Linux >= 5.3. Query the
    // running kernel once; older kernels get the /proc-based fallback below
    // instead of failing the rollback outright (review report Top10 #6).
    static CACHE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *CACHE.get_or_init(|| {
        parse_linux_kernel_version()
            .map(|(major, minor)| (major, minor) >= (5, 3))
            .unwrap_or(true)
    })
}

#[cfg(target_os = "linux")]
fn parse_linux_kernel_version() -> Option<(u32, u32)> {
    let release = fs::read_to_string("/proc/sys/kernel/osrelease").ok()?;
    let mut digits = release.split(|c: char| !c.is_ascii_digit());
    let major = digits.next()?.parse().ok()?;
    let minor = digits
        .find(|candidate| !candidate.is_empty())?
        .parse()
        .ok()?;
    Some((major, minor))
}

#[cfg(target_os = "linux")]
pub(super) fn terminate_process_tree_if_same(expected: &ProcessIdentity) -> AppResult<()> {
    if kernel_supports_pidfd() {
        terminate_tree_with_pidfd(expected)
    } else {
        terminate_tree_with_proc(expected)
    }
}

#[cfg(target_os = "linux")]
fn terminate_tree_with_proc(expected: &ProcessIdentity) -> AppResult<()> {
    if !valid_process_id(expected.pid) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Refusing to terminate an invalid process identifier",
        ));
    }
    if query_process_identity(expected.pid).ok().as_ref() != Some(expected) {
        return Ok(());
    }
    kill_linux_pid(expected.pid, libc::SIGSTOP)?;
    let mut frozen: Vec<FrozenProc> = vec![FrozenProc {
        pid: expected.pid,
        depth: 0,
        suspended: true,
    }];
    let mut frozen_pids = HashSet::from([expected.pid]);
    let mut quiet_passes = 0_usize;
    for _ in 0..MAX_PROCESS_TREE_PASSES {
        let links = snapshot_linux_process_links()?;
        let descendants = recursive_process_descendants(expected.pid, &links);
        if descendants.len() >= MAX_PROCESS_TREE_PROCESSES {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_PROCESS_TREE_LIMIT,
                "The unhealthy application process tree exceeds the rollback safety limit",
            ));
        }
        let mut added = false;
        for descendant in descendants {
            if frozen_pids.contains(&descendant.pid) {
                continue;
            }
            if !frozen_pids.contains(&descendant.parent_pid) {
                continue;
            }
            if linux_process_parent_pid(descendant.pid)? != Some(descendant.parent_pid) {
                continue;
            }
            kill_linux_pid(descendant.pid, libc::SIGSTOP)?;
            frozen.push(FrozenProc {
                pid: descendant.pid,
                depth: descendant.depth,
                suspended: true,
            });
            frozen_pids.insert(descendant.pid);
            added = true;
        }
        if added {
            quiet_passes = 0;
        } else {
            quiet_passes += 1;
            if quiet_passes >= 2 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
    if quiet_passes < 2 {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_TREE_UNSTABLE,
            "The unhealthy application process tree did not stabilize before rollback",
        ));
    }
    frozen.sort_by_key(|process| std::cmp::Reverse(process.depth));
    for process in &mut frozen {
        kill_linux_pid(process.pid, libc::SIGKILL)?;
        // SIGKILL delivered; Drop must not attempt a resume of a dying process.
        process.suspended = false;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    for process in &frozen {
        let remaining = remaining_wait_timeout(deadline)?;
        wait_for_linux_process_exit(process.pid, remaining)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn kill_linux_pid(pid: u32, signal: i32) -> AppResult<()> {
    let pid_t = libc::pid_t::try_from(pid)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Invalid Linux process identifier"))?;
    let result = unsafe { libc::kill(pid_t, signal) };
    if result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().into())
    }
}

#[cfg(target_os = "linux")]
fn remaining_wait_timeout(deadline: Instant) -> AppResult<Duration> {
    match deadline.checked_duration_since(Instant::now()) {
        Some(remaining) if !remaining.is_zero() => Ok(remaining),
        _ => Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT,
            "Timed out stopping the unhealthy updated application process tree",
        )),
    }
}

#[cfg(target_os = "linux")]
fn parse_linux_proc_stat_state(stat: &str) -> AppResult<&str> {
    stat.rsplit_once(')')
        .and_then(|(_, rest)| rest.split_whitespace().next())
        .ok_or_else(|| AppError::new(codes::INVALID_DATA, "Malformed Linux process metadata"))
}

#[cfg(target_os = "linux")]
fn linux_process_has_exited(pid: u32) -> AppResult<bool> {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => Ok(matches!(parse_linux_proc_stat_state(&stat)?, "Z" | "X")),
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                || error.raw_os_error() == Some(libc::ESRCH) =>
        {
            Ok(true)
        }
        Err(error) => Err(error.into()),
    }
}

#[cfg(target_os = "linux")]
fn wait_for_linux_process_exit(pid: u32, timeout: Duration) -> AppResult<()> {
    let deadline = Instant::now() + timeout;
    loop {
        if linux_process_has_exited(pid)? {
            return Ok(());
        }
        let remaining = remaining_wait_timeout(deadline)?;
        thread::sleep(remaining.min(Duration::from_millis(50)));
    }
}

#[cfg(target_os = "linux")]
fn terminate_tree_with_pidfd(expected: &ProcessIdentity) -> AppResult<()> {
    if !valid_process_id(expected.pid) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Refusing to terminate an invalid process identifier",
        ));
    }
    let Some(mut root) = open_linux_tree_process(expected.pid, 0)? else {
        return Ok(());
    };
    if root.identity != *expected {
        return Ok(());
    }
    suspend_linux_tree_process(&mut root)?;
    let mut known_pids = HashSet::from([root.identity.pid]);
    let mut suspended_pids = HashSet::new();
    if root.suspended {
        suspended_pids.insert(root.identity.pid);
    }
    let mut processes = vec![root];
    let mut quiet_passes = 0_usize;
    for _ in 0..MAX_PROCESS_TREE_PASSES {
        let links = snapshot_linux_process_links()?;
        let descendants = recursive_process_descendants(expected.pid, &links);
        if descendants.len() >= MAX_PROCESS_TREE_PROCESSES {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_PROCESS_TREE_LIMIT,
                "The unhealthy application process tree exceeds the rollback safety limit",
            ));
        }
        let mut added = false;
        for descendant in descendants {
            if known_pids.contains(&descendant.pid) {
                continue;
            }
            if !suspended_pids.contains(&descendant.parent_pid) {
                continue;
            }
            let Some(mut process) = open_linux_tree_process(descendant.pid, descendant.depth)?
            else {
                continue;
            };
            if linux_process_parent_pid(descendant.pid)? != Some(descendant.parent_pid) {
                continue;
            }
            suspend_linux_tree_process(&mut process)?;
            known_pids.insert(process.identity.pid);
            if process.suspended {
                suspended_pids.insert(process.identity.pid);
            }
            processes.push(process);
            added = true;
        }
        if added {
            quiet_passes = 0;
        } else {
            quiet_passes += 1;
            if quiet_passes >= 2 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }
    if quiet_passes < 2 {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_TREE_UNSTABLE,
            "The unhealthy application process tree did not stabilize before rollback",
        ));
    }
    processes.sort_by_key(|process| std::cmp::Reverse(process.depth));
    for process in &mut processes {
        use std::os::fd::AsRawFd;
        pidfd_send_signal(process.pidfd.as_raw_fd(), libc::SIGKILL)?;
        process.terminated = true;
        process.suspended = false;
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    for process in &processes {
        let remaining = remaining_wait_timeout(deadline)?;
        wait_for_linux_pidfd(&process.pidfd, remaining)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn open_linux_tree_process(pid: u32, depth: usize) -> AppResult<Option<LinuxTreeProcess>> {
    use std::os::fd::{FromRawFd, OwnedFd};
    let pid = libc::pid_t::try_from(pid)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Invalid Linux process identifier"))?;
    let raw_fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0_u32) as i32 };
    if raw_fd < 0 {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(libc::ESRCH) {
            Ok(None)
        } else {
            Err(error.into())
        };
    }
    let pidfd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    if linux_pidfd_exited(&pidfd)? {
        return Ok(None);
    }
    let identity = match query_process_identity(pid as u32) {
        Ok(identity) => identity,
        Err(_) if linux_pidfd_exited(&pidfd)? => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(Some(LinuxTreeProcess {
        identity,
        pidfd,
        depth,
        suspended: false,
        terminated: false,
    }))
}

#[cfg(target_os = "linux")]
fn suspend_linux_tree_process(process: &mut LinuxTreeProcess) -> AppResult<()> {
    use std::os::fd::AsRawFd;
    pidfd_send_signal(process.pidfd.as_raw_fd(), libc::SIGSTOP)?;
    // Mark suspended immediately after SIGSTOP succeeds so any subsequent error
    // path still resumes the process with SIGCONT instead of leaving it frozen.
    process.suspended = true;
    if linux_pidfd_exited(&process.pidfd)? {
        process.suspended = false;
        return Ok(());
    }
    if query_process_identity(process.identity.pid).as_ref().ok() != Some(&process.identity) {
        return Err(AppError::denied(
            "Linux process identity changed while freezing the rollback process tree",
        ));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn linux_pidfd_exited(pidfd: &std::os::fd::OwnedFd) -> AppResult<bool> {
    use std::os::fd::AsRawFd;
    let mut descriptor = libc::pollfd {
        fd: pidfd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let result = unsafe { libc::poll(&mut descriptor, 1, 0) };
        if result >= 0 {
            return Ok(result > 0);
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error.into());
        }
    }
}

#[cfg(target_os = "linux")]
fn wait_for_linux_pidfd(pidfd: &std::os::fd::OwnedFd, timeout: Duration) -> AppResult<()> {
    use std::os::fd::AsRawFd;
    let deadline = Instant::now() + timeout;
    let mut descriptor = libc::pollfd {
        fd: pidfd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let milliseconds = i32::try_from(remaining.as_millis()).unwrap_or(i32::MAX);
        let result = unsafe { libc::poll(&mut descriptor, 1, milliseconds) };
        if result > 0 {
            return Ok(());
        }
        if result == 0 {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT,
                "Timed out stopping the unhealthy updated application process tree",
            ));
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error.into());
        }
        if Instant::now() >= deadline {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT,
                "Timed out stopping the unhealthy updated application process tree",
            ));
        }
    }
}

#[cfg(target_os = "linux")]
fn snapshot_linux_process_links() -> AppResult<Vec<ProcessLink>> {
    let mut links = Vec::new();
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|value| value.parse::<u32>().ok())
        else {
            continue;
        };
        match linux_process_parent_pid(pid) {
            Ok(Some(parent_pid)) => links.push(ProcessLink { pid, parent_pid }),
            Ok(None) => continue,
            Err(error) if matches!(error.code.as_str(), "not-found" | "io-error") => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(links)
}

#[cfg(target_os = "linux")]
fn linux_process_parent_pid(pid: u32) -> AppResult<Option<u32>> {
    linux_process_parent_pid_from_path(&PathBuf::from(format!("/proc/{pid}/stat")))
}

#[cfg(target_os = "linux")]
fn linux_process_parent_pid_from_path(path: &Path) -> AppResult<Option<u32>> {
    let stat = match fs::read_to_string(path) {
        Ok(stat) => stat,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                || error.raw_os_error() == Some(libc::ESRCH) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };
    let fields = stat
        .rsplit_once(')')
        .ok_or_else(|| AppError::new(codes::INVALID_DATA, "Malformed Linux process metadata"))?
        .1
        .split_whitespace()
        .collect::<Vec<_>>();
    let parent_pid = fields
        .get(1)
        .ok_or_else(|| AppError::new(codes::INVALID_DATA, "Linux parent process is unavailable"))?
        .parse::<u32>()
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Linux parent process is malformed"))?;
    Ok(Some(parent_pid))
}

#[cfg(target_os = "linux")]
pub(super) fn pidfd_send_signal(pidfd: i32, signal: i32) -> AppResult<()> {
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pidfd,
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0_u32,
        )
    };
    if result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().into())
    }
}

#[cfg(target_os = "linux")]
fn linux_boot_id() -> AppResult<&'static str> {
    static BOOT_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    if let Some(boot_id) = BOOT_ID.get() {
        return Ok(boot_id.as_str());
    }
    let raw = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let validated = validate_linux_boot_id(raw.trim())?.to_owned();
    Ok(BOOT_ID.get_or_init(|| validated).as_str())
}

#[cfg(target_os = "linux")]
pub(super) fn query_process_identity(pid: u32) -> AppResult<ProcessIdentity> {
    if !valid_process_id(pid) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Invalid Linux process ID",
        ));
    }
    let process_root = PathBuf::from(format!("/proc/{pid}"));
    let executable_path = fs::canonicalize(process_root.join("exe"))?;
    let stat = fs::read_to_string(process_root.join("stat"))?;
    let fields = stat
        .rsplit_once(')')
        .ok_or_else(|| AppError::new(codes::INVALID_DATA, "Malformed Linux process metadata"))?
        .1
        .split_whitespace()
        .collect::<Vec<_>>();
    let started = fields.get(19).ok_or_else(|| {
        AppError::new(
            codes::INVALID_DATA,
            "Linux process start time is unavailable",
        )
    })?;
    if !started.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Linux process start time is malformed",
        ));
    }
    let boot_id = linux_boot_id()?;
    Ok(ProcessIdentity {
        pid,
        executable_path,
        started_marker: format!("linux-boot:{boot_id}:ticks:{started}"),
    })
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn parse_proc_stat_state_detects_zombie_dead_and_parentheses() {
        assert_eq!(
            parse_linux_proc_stat_state("1234 (worker (sub)) Z 1 1234").unwrap(),
            "Z"
        );
        assert_eq!(
            parse_linux_proc_stat_state("1234 (worker) X 1 1234").unwrap(),
            "X"
        );
        assert_eq!(
            parse_linux_proc_stat_state("1234 (worker) S 1 1234").unwrap(),
            "S"
        );
        let error = parse_linux_proc_stat_state("1234 malformed").unwrap_err();
        assert_eq!(error.code, codes::INVALID_DATA);
    }

    #[test]
    fn wait_for_linux_process_exit_returns_immediately_for_unreaped_zombie() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn short-lived child");
        let pid = child.id();

        let wait_zombie_deadline = Instant::now() + Duration::from_secs(2);
        let mut observed_zombie = false;
        while Instant::now() < wait_zombie_deadline {
            if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
                if parse_linux_proc_stat_state(&stat).ok() == Some("Z") {
                    observed_zombie = true;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            observed_zombie,
            "child process did not enter zombie state Z"
        );

        let started = Instant::now();
        let result = wait_for_linux_process_exit(pid, Duration::from_secs(2));
        let elapsed = started.elapsed();

        let _ = child.wait();

        assert!(result.is_ok(), "zombie wait failed: {result:?}");
        assert!(
            elapsed < Duration::from_millis(500),
            "zombie wait took too long: {elapsed:?}"
        );
    }

    #[test]
    fn linux_process_parent_pid_skips_not_found_and_propagates_other_errors() {
        let temp_dir = tempfile::tempdir().expect("create tempdir");

        let missing = temp_dir.path().join("missing_stat");
        assert_eq!(linux_process_parent_pid_from_path(&missing).unwrap(), None);

        let valid = temp_dir.path().join("valid_stat");
        fs::write(&valid, "4321 (app (child)) S 1234 4321").unwrap();
        assert_eq!(
            linux_process_parent_pid_from_path(&valid).unwrap(),
            Some(1234)
        );

        let malformed = temp_dir.path().join("malformed_stat");
        fs::write(&malformed, "4321 no_closing_paren").unwrap();
        let malformed_err = linux_process_parent_pid_from_path(&malformed).unwrap_err();
        assert_eq!(malformed_err.code, codes::INVALID_DATA);

        if unsafe { libc::geteuid() } != 0 {
            let denied = temp_dir.path().join("denied_stat");
            fs::write(&denied, "4321 (app) S 1234 4321").unwrap();
            fs::set_permissions(&denied, fs::Permissions::from_mode(0o000)).unwrap();
            let denied_err = linux_process_parent_pid_from_path(&denied).unwrap_err();
            fs::set_permissions(&denied, fs::Permissions::from_mode(0o600)).unwrap();
            assert_eq!(denied_err.code, codes::PERMISSION_DENIED);
        }

        assert_eq!(linux_process_parent_pid(u32::MAX).unwrap(), None);
    }

    #[test]
    fn remaining_wait_timeout_enforces_shared_deadline() {
        let future = Instant::now() + Duration::from_millis(250);
        let remaining = remaining_wait_timeout(future).unwrap();
        assert!(!remaining.is_zero());

        let expired = Instant::now() - Duration::from_millis(1);
        let error = remaining_wait_timeout(expired).unwrap_err();
        assert_eq!(error.code, codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT);
    }

    #[test]
    fn hashset_membership_matches_linear_scan_for_proc_and_pidfd_rules() {
        let root_pid = 100_u32;
        let descendants = vec![
            ProcessDescendant {
                pid: 101,
                parent_pid: 100,
                depth: 1,
            },
            ProcessDescendant {
                pid: 102,
                parent_pid: 100,
                depth: 1,
            },
            ProcessDescendant {
                pid: 101,
                parent_pid: 100,
                depth: 1,
            },
            ProcessDescendant {
                pid: 201,
                parent_pid: 101,
                depth: 2,
            },
            ProcessDescendant {
                pid: 202,
                parent_pid: 102,
                depth: 2,
            },
            ProcessDescendant {
                pid: 301,
                parent_pid: 999,
                depth: 2,
            },
        ];

        // Proc path parity: all frozen processes are treated as suspended parents.
        let mut vec_frozen = vec![root_pid];
        let mut set_frozen = HashSet::from([root_pid]);
        for descendant in &descendants {
            let vec_skip = vec_frozen.contains(&descendant.pid)
                || !vec_frozen.contains(&descendant.parent_pid);
            let set_skip = set_frozen.contains(&descendant.pid)
                || !set_frozen.contains(&descendant.parent_pid);
            assert_eq!(vec_skip, set_skip);
            if !vec_skip {
                vec_frozen.push(descendant.pid);
                set_frozen.insert(descendant.pid);
            }
        }
        assert_eq!(vec_frozen.len(), set_frozen.len());

        // Pidfd path parity: pid 102 exited during suspend (suspended = false),
        // so descendant 202 must be skipped while 102 stays in known_pids.
        let mut vec_processes = vec![(root_pid, true)];
        let mut known_pids = HashSet::from([root_pid]);
        let mut suspended_pids = HashSet::from([root_pid]);
        for descendant in &descendants {
            let vec_skip = vec_processes.iter().any(|(pid, _)| *pid == descendant.pid)
                || !vec_processes
                    .iter()
                    .any(|(pid, suspended)| *pid == descendant.parent_pid && *suspended);
            let set_skip = known_pids.contains(&descendant.pid)
                || !suspended_pids.contains(&descendant.parent_pid);
            assert_eq!(vec_skip, set_skip);
            if !vec_skip {
                let suspended = descendant.pid != 102;
                vec_processes.push((descendant.pid, suspended));
                known_pids.insert(descendant.pid);
                if suspended {
                    suspended_pids.insert(descendant.pid);
                }
            }
        }
        assert!(known_pids.contains(&102));
        assert!(!suspended_pids.contains(&102));
        assert!(!known_pids.contains(&202));
    }

    #[test]
    fn linux_boot_id_caches_validated_boot_id() {
        let first = linux_boot_id().expect("read first cached boot_id");
        let second = linux_boot_id().expect("read second cached boot_id");
        let raw = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
        assert_eq!(first, raw.trim());
        assert_eq!(first, second);
        assert_eq!(first.as_ptr(), second.as_ptr());
    }
}
