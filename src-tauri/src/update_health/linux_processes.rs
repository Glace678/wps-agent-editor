use super::*;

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
            if frozen.iter().any(|process| process.pid == descendant.pid) {
                continue;
            }
            if !frozen
                .iter()
                .any(|process| process.pid == descendant.parent_pid)
            {
                continue;
            }
            if linux_process_parent_pid(descendant.pid)? != descendant.parent_pid {
                continue;
            }
            kill_linux_pid(descendant.pid, libc::SIGSTOP)?;
            frozen.push(FrozenProc {
                pid: descendant.pid,
                depth: descendant.depth,
                suspended: true,
            });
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
    for process in &frozen {
        wait_for_linux_process_exit(process.pid, Duration::from_secs(10))?;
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
fn wait_for_linux_process_exit(pid: u32, timeout: Duration) -> AppResult<()> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if fs::metadata(format!("/proc/{pid}")).is_err() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(50));
    }
    Err(AppError::new(
        codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT,
        "Timed out stopping the unhealthy updated application process tree",
    ))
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
            if processes
                .iter()
                .any(|process| process.identity.pid == descendant.pid)
            {
                continue;
            }
            if !processes
                .iter()
                .any(|process| process.identity.pid == descendant.parent_pid && process.suspended)
            {
                continue;
            }
            let Some(mut process) = open_linux_tree_process(descendant.pid, descendant.depth)?
            else {
                continue;
            };
            if linux_process_parent_pid(descendant.pid)? != descendant.parent_pid {
                continue;
            }
            suspend_linux_tree_process(&mut process)?;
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
    for process in &processes {
        wait_for_linux_pidfd(&process.pidfd, Duration::from_secs(10))?;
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
    if linux_pidfd_exited(&process.pidfd)? {
        return Ok(());
    }
    if query_process_identity(process.identity.pid).as_ref().ok() != Some(&process.identity) {
        return Err(AppError::denied(
            "Linux process identity changed while freezing the rollback process tree",
        ));
    }
    process.suspended = true;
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
    let milliseconds = i32::try_from(timeout.as_millis()).unwrap_or(i32::MAX);
    let mut descriptor = libc::pollfd {
        fd: pidfd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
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
            Ok(parent_pid) => links.push(ProcessLink { pid, parent_pid }),
            Err(error) if matches!(error.code.as_str(), "not-found" | "io-error") => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(links)
}

#[cfg(target_os = "linux")]
fn linux_process_parent_pid(pid: u32) -> AppResult<u32> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat"))?;
    let fields = stat
        .rsplit_once(')')
        .ok_or_else(|| AppError::new(codes::INVALID_DATA, "Malformed Linux process metadata"))?
        .1
        .split_whitespace()
        .collect::<Vec<_>>();
    fields
        .get(1)
        .ok_or_else(|| AppError::new(codes::INVALID_DATA, "Linux parent process is unavailable"))?
        .parse::<u32>()
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Linux parent process is malformed"))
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
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let boot_id = validate_linux_boot_id(boot_id.trim())?;
    Ok(ProcessIdentity {
        pid,
        executable_path,
        started_marker: format!("linux-boot:{boot_id}:ticks:{started}"),
    })
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn validate_linux_boot_id(value: &str) -> AppResult<&str> {
    let valid = value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        });
    if valid {
        Ok(value)
    } else {
        Err(AppError::new(
            codes::INVALID_DATA,
            "Linux boot identity is malformed",
        ))
    }
}
