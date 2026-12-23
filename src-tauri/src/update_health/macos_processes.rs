use super::*;

#[cfg(target_os = "macos")]
pub(super) fn terminate_process_tree_if_same(expected: &ProcessIdentity) -> AppResult<()> {
    terminate_macos_process_tree(expected)
}

#[cfg(target_os = "macos")]
pub(super) fn query_process_identity(pid: u32) -> AppResult<ProcessIdentity> {
    macos_process_record(pid).map(|(identity, _)| identity)
}

#[cfg(target_os = "macos")]
fn macos_process_record(pid: u32) -> AppResult<(ProcessIdentity, u32)> {
    use std::os::unix::ffi::OsStringExt;
    const PROC_PIDTBSDINFO: i32 = 3;
    let pid_i32 = i32::try_from(pid)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Invalid macOS process ID"))?;
    if pid_i32 <= 0 {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Invalid macOS process ID",
        ));
    }
    let mut path = vec![0_u8; 4096];
    let path_length = unsafe {
        proc_pidpath(
            pid_i32,
            path.as_mut_ptr().cast(),
            u32::try_from(path.len()).unwrap_or(u32::MAX),
        )
    };
    if path_length <= 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    path.truncate(path_length as usize);
    let executable_path = fs::canonicalize(PathBuf::from(OsString::from_vec(path)))?;
    let mut info: MacosProcBsdInfo = unsafe { std::mem::zeroed() };
    let info_size = i32::try_from(std::mem::size_of::<MacosProcBsdInfo>())
        .map_err(|_| AppError::internal("macOS process metadata size overflow"))?;
    let read = unsafe {
        proc_pidinfo(
            pid_i32,
            PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut MacosProcBsdInfo).cast(),
            info_size,
        )
    };
    if read < info_size || info.pid != pid {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok((
        ProcessIdentity {
            pid,
            executable_path,
            started_marker: format!(
                "macos-timeval:{}:{}",
                info.start_seconds, info.start_microseconds
            ),
        },
        info.ppid,
    ))
}

#[cfg(target_os = "macos")]
fn terminate_macos_process_tree(expected: &ProcessIdentity) -> AppResult<()> {
    if !valid_process_id(expected.pid) || !is_same_process(expected) {
        return Ok(());
    }
    let mut root = MacosTreeProcess {
        identity: expected.clone(),
        depth: 0,
        suspended: false,
        terminated: false,
    };
    if !signal_macos_process_if_same(&root.identity, libc::SIGSTOP)? {
        return Ok(());
    }
    root.suspended = true;
    let mut processes = vec![root];
    let mut quiet_passes = 0_usize;
    for _ in 0..MAX_PROCESS_TREE_PASSES {
        let mut candidates = BTreeMap::<u32, (u32, usize)>::new();
        for process in &processes {
            if !process.suspended {
                continue;
            }
            for pid in macos_child_pids(process.identity.pid)? {
                candidates
                    .entry(pid)
                    .or_insert((process.identity.pid, process.depth.saturating_add(1)));
            }
        }
        let mut added = false;
        for (pid, (parent_pid, depth)) in candidates {
            if processes.iter().any(|process| process.identity.pid == pid) {
                continue;
            }
            let (identity, actual_parent_pid) = match macos_process_record(pid) {
                Ok(record) => record,
                Err(_) => continue,
            };
            if actual_parent_pid != parent_pid {
                continue;
            }
            let mut process = MacosTreeProcess {
                identity,
                depth,
                suspended: false,
                terminated: false,
            };
            if !signal_macos_process_if_same(&process.identity, libc::SIGSTOP)? {
                continue;
            }
            process.suspended = true;
            processes.push(process);
            added = true;
            if processes.len() >= MAX_PROCESS_TREE_PROCESSES {
                return Err(AppError::new(
                    codes::UPDATE_ROLLBACK_PROCESS_TREE_LIMIT,
                    "The unhealthy application process tree exceeds the rollback safety limit",
                ));
            }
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
        let _ = signal_macos_process_if_same(&process.identity, libc::SIGKILL)?;
        process.terminated = true;
        process.suspended = false;
    }
    for process in &processes {
        let started = Instant::now();
        while is_same_process(&process.identity) {
            if started.elapsed() >= Duration::from_secs(10) {
                return Err(AppError::new(
                    codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT,
                    "Timed out stopping the unhealthy updated application process tree",
                ));
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_child_pids(parent_pid: u32) -> AppResult<Vec<u32>> {
    let parent_pid = i32::try_from(parent_pid)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Invalid macOS parent process ID"))?;
    let mut pids = vec![0_i32; MAX_PROCESS_TREE_PROCESSES];
    let buffer_size = i32::try_from(pids.len() * std::mem::size_of::<i32>())
        .map_err(|_| AppError::internal("macOS child process buffer size overflow"))?;
    let count = unsafe { proc_listchildpids(parent_pid, pids.as_mut_ptr().cast(), buffer_size) };
    if count < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let count = usize::try_from(count)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "macOS child process count overflow"))?;
    if count >= pids.len() {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_TREE_LIMIT,
            "The unhealthy application has too many direct child processes",
        ));
    }
    pids.truncate(count);
    Ok(pids
        .into_iter()
        .filter_map(|pid| u32::try_from(pid).ok())
        .filter(|pid| valid_process_id(*pid))
        .collect())
}

#[cfg(target_os = "macos")]
fn signal_macos_process_if_same(expected: &ProcessIdentity, signal: i32) -> AppResult<bool> {
    // wps_01 N-12: a duplicated identity query used to be ORed here; one
    // check suffices (a second query before the signal adds nothing).
    if query_process_identity(expected.pid).as_ref().ok() != Some(expected) {
        return Ok(false);
    }
    let pid = libc::pid_t::try_from(expected.pid)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Invalid macOS process identifier"))?;
    if unsafe { libc::kill(pid, signal) } != 0 {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(libc::ESRCH) {
            Ok(false)
        } else {
            Err(error.into())
        };
    }
    if signal != libc::SIGKILL
        && query_process_identity(expected.pid).as_ref().ok() != Some(expected)
    {
        return Ok(false);
    }
    Ok(true)
}
