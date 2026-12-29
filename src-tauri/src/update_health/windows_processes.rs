use super::*;

#[cfg(windows)]
struct OwnedWindowsHandle(WindowsProcessHandle);

#[cfg(windows)]
impl OwnedWindowsHandle {
    fn as_raw(&self) -> WindowsProcessHandle {
        self.0
    }

    fn into_raw(self) -> WindowsProcessHandle {
        let this = std::mem::ManuallyDrop::new(self);
        this.0
    }
}

#[cfg(windows)]
impl Drop for OwnedWindowsHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn windows_process_identity_from_handle(
    pid: u32,
    process: WindowsProcessHandle,
) -> AppResult<ProcessIdentity> {
    use std::os::windows::ffi::OsStringExt;
    let mut path = vec![0_u16; 32_768];
    let mut path_length = u32::try_from(path.len()).unwrap_or(u32::MAX);
    if unsafe { QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut path_length) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    path.truncate(path_length as usize);
    let executable_path = fs::canonicalize(PathBuf::from(OsString::from_wide(path.as_slice())))?;
    let creation_ticks = windows_process_creation_ticks(process)?;
    Ok(ProcessIdentity {
        pid,
        executable_path,
        started_marker: format!("windows-filetime:{creation_ticks:016x}"),
    })
}

#[cfg(windows)]
fn windows_process_creation_ticks(process: WindowsProcessHandle) -> AppResult<u64> {
    let mut creation: WindowsFileTime = unsafe { std::mem::zeroed() };
    let mut exit: WindowsFileTime = unsafe { std::mem::zeroed() };
    let mut kernel: WindowsFileTime = unsafe { std::mem::zeroed() };
    let mut user: WindowsFileTime = unsafe { std::mem::zeroed() };
    if unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok((u64::from(creation.high) << 32) | u64::from(creation.low))
}

#[cfg(windows)]
pub(super) fn query_process_identity(pid: u32) -> AppResult<ProcessIdentity> {
    if !valid_process_id(pid) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Invalid Windows process ID",
        ));
    }
    let process = unsafe { OpenProcess(WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    let process = OwnedWindowsHandle(process);
    windows_process_identity_from_handle(pid, process.as_raw())
}

#[cfg(windows)]
pub(super) fn terminate_process_tree_if_same(expected: &ProcessIdentity) -> AppResult<()> {
    if !valid_process_id(expected.pid) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Refusing to terminate an invalid Windows process identifier",
        ));
    }
    let Some(mut root) = open_windows_tree_process(expected.pid, 0)? else {
        return Ok(());
    };
    if root.identity != *expected {
        return Ok(());
    }
    if !suspend_windows_tree_process(&mut root)? {
        return Ok(());
    }
    let mut processes = vec![root];
    let mut quiet_passes = 0_usize;
    for _ in 0..MAX_PROCESS_TREE_PASSES {
        let links = snapshot_windows_process_links()?;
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
            let Some(parent_started) = processes
                .iter()
                .find(|process| process.identity.pid == descendant.parent_pid && process.suspended)
                .map(|process| process.creation_ticks)
            else {
                continue;
            };
            let Some(mut process) = open_windows_tree_process(descendant.pid, descendant.depth)?
            else {
                continue;
            };
            if !process_tree_edge_is_possible(
                descendant.parent_pid,
                parent_started,
                process.parent_pid,
                process.creation_ticks,
            ) {
                continue;
            }
            if !suspend_windows_tree_process(&mut process)? {
                continue;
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
        if windows_process_has_exited(process.handle)? {
            process.terminated = true;
            process.suspended = false;
            continue;
        }
        if windows_process_identity_from_handle(process.identity.pid, process.handle)?
            != process.identity
        {
            return Err(AppError::denied(
                "Windows process identity changed before rollback termination",
            ));
        }
        if unsafe { TerminateProcess(process.handle, 70) } == 0 {
            let terminate_error = std::io::Error::last_os_error();
            if !windows_process_has_exited(process.handle)? {
                return Err(terminate_error.into());
            }
        }
        process.terminated = true;
        process.suspended = false;
    }
    for process in &processes {
        wait_for_windows_process(process.handle, 10_000)?;
    }
    Ok(())
}

#[cfg(windows)]
fn open_windows_tree_process(pid: u32, depth: usize) -> AppResult<Option<WindowsTreeProcess>> {
    const ERROR_INVALID_PARAMETER: i32 = 87;
    let process = unsafe {
        OpenProcess(
            WINDOWS_PROCESS_TERMINATE
                | WINDOWS_PROCESS_SUSPEND_RESUME
                | WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION
                | WINDOWS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if process.is_null() {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER) {
            Ok(None)
        } else {
            Err(error.into())
        };
    }
    let process = OwnedWindowsHandle(process);
    if windows_process_has_exited(process.as_raw())? {
        return Ok(None);
    }
    let identity = match windows_process_identity_from_handle(pid, process.as_raw()) {
        Ok(identity) => identity,
        Err(_) if windows_process_has_exited(process.as_raw())? => return Ok(None),
        Err(error) => return Err(error),
    };
    let parent_pid = windows_process_parent_pid(process.as_raw())?;
    let creation_ticks = windows_process_creation_ticks(process.as_raw())?;
    Ok(Some(WindowsTreeProcess {
        identity,
        handle: process.into_raw(),
        parent_pid,
        creation_ticks,
        depth,
        suspended: false,
        terminated: false,
    }))
}

#[cfg(windows)]
fn suspend_windows_tree_process(process: &mut WindowsTreeProcess) -> AppResult<bool> {
    if windows_process_has_exited(process.handle)? {
        return Ok(false);
    }
    let status = unsafe { NtSuspendProcess(process.handle) };
    if status < 0 {
        if windows_process_has_exited(process.handle)? {
            return Ok(false);
        }
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_SUSPEND_FAILED,
            format!("Cannot suspend rollback process (NTSTATUS 0x{status:08x})"),
        ));
    }
    process.suspended = true;
    if windows_process_has_exited(process.handle)? {
        process.suspended = false;
        return Ok(false);
    }
    if windows_process_identity_from_handle(process.identity.pid, process.handle)?
        != process.identity
    {
        return Err(AppError::denied(
            "Windows process identity changed while freezing the rollback process tree",
        ));
    }
    Ok(true)
}

#[cfg(windows)]
fn windows_process_parent_pid(process: WindowsProcessHandle) -> AppResult<u32> {
    let mut information: WindowsProcessBasicInformation = unsafe { std::mem::zeroed() };
    let information_length =
        u32::try_from(std::mem::size_of::<WindowsProcessBasicInformation>())
            .map_err(|_| AppError::internal("Windows process metadata size overflow"))?;
    let mut returned = 0_u32;
    let status = unsafe {
        NtQueryInformationProcess(
            process,
            0,
            (&mut information as *mut WindowsProcessBasicInformation).cast(),
            information_length,
            &mut returned,
        )
    };
    if status < 0 || returned < information_length {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_QUERY_FAILED,
            format!("Cannot query rollback process parent (NTSTATUS 0x{status:08x})"),
        ));
    }
    u32::try_from(information.inherited_from_unique_process_id)
        .map_err(|_| AppError::new(codes::INVALID_DATA, "Windows parent process ID overflow"))
}

#[cfg(windows)]
fn snapshot_windows_process_links() -> AppResult<Vec<ProcessLink>> {
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const ERROR_NO_MORE_FILES: i32 = 18;
    let invalid_handle = -1_isize as WindowsProcessHandle;
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == invalid_handle {
        return Err(std::io::Error::last_os_error().into());
    }
    let snapshot = OwnedWindowsHandle(snapshot);
    let mut entry: WindowsProcessEntry32 = unsafe { std::mem::zeroed() };
    entry.size = u32::try_from(std::mem::size_of::<WindowsProcessEntry32>())
        .map_err(|_| AppError::internal("Windows process snapshot entry size overflow"))?;
    if unsafe { Process32FirstW(snapshot.as_raw(), &mut entry) } == 0 {
        let error = std::io::Error::last_os_error();
        return if error.raw_os_error() == Some(ERROR_NO_MORE_FILES) {
            Ok(Vec::new())
        } else {
            Err(error.into())
        };
    }
    let mut links = Vec::new();
    loop {
        links.push(ProcessLink {
            pid: entry.process_id,
            parent_pid: entry.parent_process_id,
        });
        entry.size = u32::try_from(std::mem::size_of::<WindowsProcessEntry32>())
            .map_err(|_| AppError::internal("Windows process snapshot entry size overflow"))?;
        if unsafe { Process32NextW(snapshot.as_raw(), &mut entry) } == 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_NO_MORE_FILES) {
                break;
            }
            return Err(error.into());
        }
    }
    Ok(links)
}

#[cfg(windows)]
fn windows_process_has_exited(process: WindowsProcessHandle) -> AppResult<bool> {
    match unsafe { WaitForSingleObject(process, 0) } {
        WINDOWS_WAIT_OBJECT_0 => Ok(true),
        WINDOWS_WAIT_TIMEOUT => Ok(false),
        WINDOWS_WAIT_FAILED => Err(std::io::Error::last_os_error().into()),
        status => Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_WAIT_FAILED,
            format!("Unexpected Windows process wait status {status}"),
        )),
    }
}

#[cfg(windows)]
fn wait_for_windows_process(process: WindowsProcessHandle, timeout_ms: u32) -> AppResult<()> {
    match unsafe { WaitForSingleObject(process, timeout_ms) } {
        WINDOWS_WAIT_OBJECT_0 => Ok(()),
        WINDOWS_WAIT_TIMEOUT => Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_TIMEOUT,
            "Timed out stopping the unhealthy updated application process tree",
        )),
        WINDOWS_WAIT_FAILED => Err(std::io::Error::last_os_error().into()),
        status => Err(AppError::new(
            codes::UPDATE_ROLLBACK_PROCESS_WAIT_FAILED,
            format!("Unexpected Windows process wait status {status}"),
        )),
    }
}
