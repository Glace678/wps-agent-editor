use super::*;

#[cfg(windows)]
pub(super) fn reject_platform_parent_reparse_points(path: &Path) -> AppResult<()> {
    let mut ancestors = path.ancestors().collect::<Vec<_>>();
    ancestors.reverse();
    for ancestor in ancestors {
        reject_symlink_or_reparse(ancestor)?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub(super) fn reject_platform_parent_reparse_points(_path: &Path) -> AppResult<()> {
    Ok(())
}

pub(super) fn lock_transaction(paths: &HealthPaths) -> AppResult<TransactionLock> {
    reject_platform_parent_reparse_points(&paths.root)?;
    reject_symlink_or_reparse(&paths.lock)?;
    let file = open_lock_file_no_follow(&paths.lock)?;
    if metadata_is_symlink_or_reparse(&fs::symlink_metadata(&paths.lock)?) {
        return Err(AppError::denied(
            "Updater health transaction lock cannot be a symbolic link or reparse point",
        ));
    }
    reject_platform_parent_reparse_points(&paths.root)?;
    lock_transaction_file(&file)?;
    ensure_lock_handle_is_regular(&file)?;
    Ok(TransactionLock(file))
}

#[cfg(unix)]
fn open_lock_file_no_follow(path: &Path) -> AppResult<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(Into::into)
}

#[cfg(windows)]
fn open_lock_file_no_follow(path: &Path) -> AppResult<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(Into::into)
}

#[cfg(not(any(unix, windows)))]
fn open_lock_file_no_follow(path: &Path) -> AppResult<fs::File> {
    fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(path)
        .map_err(Into::into)
}

pub(super) fn ensure_lock_handle_is_regular(file: &fs::File) -> AppResult<()> {
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata_is_symlink_or_reparse(&metadata) {
        return Err(AppError::denied(
            "Updater health transaction lock must be a regular file",
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn lock_transaction_file(file: &fs::File) -> AppResult<()> {
    use std::os::fd::AsRawFd;
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } == 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error.into());
        }
    }
}

#[cfg(unix)]
pub(super) fn unlock_transaction_file(file: &fs::File) {
    use std::os::fd::AsRawFd;
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) } == 0 {
            return;
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return;
        }
    }
}

#[cfg(windows)]
fn lock_transaction_file(file: &fs::File) -> AppResult<()> {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        event: *mut std::ffi::c_void,
    }
    #[link(name = "Kernel32")]
    extern "system" {
        fn LockFileEx(
            file: *mut std::ffi::c_void,
            flags: u32,
            reserved: u32,
            bytes_low: u32,
            bytes_high: u32,
            overlapped: *mut Overlapped,
        ) -> i32;
    }
    const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
    let mut overlapped: Overlapped = unsafe { std::mem::zeroed() };
    let locked = unsafe {
        LockFileEx(
            file.as_raw_handle(),
            LOCKFILE_EXCLUSIVE_LOCK,
            0,
            u32::MAX,
            u32::MAX,
            &mut overlapped,
        )
    };
    if locked != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().into())
    }
}

#[cfg(windows)]
pub(super) fn unlock_transaction_file(file: &fs::File) {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        event: *mut std::ffi::c_void,
    }
    #[link(name = "Kernel32")]
    extern "system" {
        fn UnlockFileEx(
            file: *mut std::ffi::c_void,
            reserved: u32,
            bytes_low: u32,
            bytes_high: u32,
            overlapped: *mut Overlapped,
        ) -> i32;
    }
    let mut overlapped: Overlapped = unsafe { std::mem::zeroed() };
    unsafe {
        UnlockFileEx(file.as_raw_handle(), 0, u32::MAX, u32::MAX, &mut overlapped);
    }
}

#[cfg(not(any(unix, windows)))]
fn lock_transaction_file(_file: &fs::File) -> AppResult<()> {
    Err(AppError::unsupported(
        "cross-process updater transaction locking",
    ))
}

#[cfg(not(any(unix, windows)))]
pub(super) fn unlock_transaction_file(_file: &fs::File) {}

pub(super) fn reject_symlink_or_reparse(path: &Path) -> AppResult<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata_is_symlink_or_reparse(&metadata) => Err(AppError::denied(
            "Updater health storage cannot contain symbolic links or reparse points",
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn metadata_is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        metadata.file_type().is_symlink()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

pub(super) fn reject_storage_path_components(root: &Path, path: &Path) -> AppResult<()> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| AppError::denied("Updater health path leaves its storage root"))?;
    reject_symlink_or_reparse(root)?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        current.push(component);
        reject_symlink_or_reparse(&current)?;
    }
    Ok(())
}

#[cfg(unix)]
pub(super) fn restrict_health_directory(path: &Path) -> AppResult<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path)?.permissions();
    permissions.set_mode(0o700);
    fs::set_permissions(path, permissions)?;
    Ok(())
}

#[cfg(not(unix))]
pub(super) fn restrict_health_directory(_path: &Path) -> AppResult<()> {
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    };

    static SIGUSR1_LOCK: Mutex<()> = Mutex::new(());
    static SIGUSR1_DELIVERIES: AtomicUsize = AtomicUsize::new(0);

    extern "C" fn handle_sigusr1(_signal: libc::c_int) {
        SIGUSR1_DELIVERIES.fetch_add(1, Ordering::SeqCst);
    }

    struct SigUsr1Guard {
        previous: libc::sigaction,
    }

    impl SigUsr1Guard {
        fn install_without_restart() -> Self {
            let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
            action.sa_sigaction = handle_sigusr1 as *const () as libc::sighandler_t;
            action.sa_flags = 0;
            let empty_result = unsafe { libc::sigemptyset(&mut action.sa_mask) };
            assert_eq!(empty_result, 0, "sigemptyset failed");

            let mut previous: libc::sigaction = unsafe { std::mem::zeroed() };
            let install_result = unsafe { libc::sigaction(libc::SIGUSR1, &action, &mut previous) };
            assert_eq!(
                install_result,
                0,
                "sigaction install failed: {}",
                std::io::Error::last_os_error()
            );
            Self { previous }
        }
    }

    impl Drop for SigUsr1Guard {
        fn drop(&mut self) {
            let _ = unsafe { libc::sigaction(libc::SIGUSR1, &self.previous, std::ptr::null_mut()) };
        }
    }

    struct SendPthread(libc::pthread_t);

    // SAFETY: pthread_t is an opaque thread identifier safe to pass across threads
    // for signaling via libc::pthread_kill while the target thread is alive.
    unsafe impl Send for SendPthread {}

    #[test]
    fn lock_transaction_file_retries_after_eintr_signal() {
        let _signal_test_lock = SIGUSR1_LOCK.lock().expect("acquire SIGUSR1 test mutex");
        let _sig_guard = SigUsr1Guard::install_without_restart();

        let temp_dir = tempfile::tempdir().expect("create tempdir");
        let lock_path = temp_dir.path().join("transaction.lock");
        let holder_file = open_lock_file_no_follow(&lock_path).expect("open holder lock file");
        let waiter_file = open_lock_file_no_follow(&lock_path).expect("open waiter lock file");

        lock_transaction_file(&holder_file).expect("holder acquires exclusive lock");

        let (tid_tx, tid_rx) = mpsc::channel();
        let waiter_finished = Arc::new(AtomicBool::new(false));
        let waiter_finished_clone = Arc::clone(&waiter_finished);

        let waiter = thread::spawn(move || {
            let tid = SendPthread(unsafe { libc::pthread_self() });
            tid_tx.send(tid).expect("send waiter thread id");
            let result = lock_transaction_file(&waiter_file);
            waiter_finished_clone.store(true, Ordering::Release);
            if result.is_ok() {
                unlock_transaction_file(&waiter_file);
            }
            result
        });

        let waiter_tid = tid_rx.recv().expect("receive waiter thread id");
        thread::sleep(Duration::from_millis(50));

        let deliveries_before = SIGUSR1_DELIVERIES.load(Ordering::SeqCst);
        let kill_result = unsafe { libc::pthread_kill(waiter_tid.0, libc::SIGUSR1) };
        assert_eq!(kill_result, 0, "pthread_kill failed with {kill_result}");

        thread::sleep(Duration::from_millis(50));
        assert!(
            SIGUSR1_DELIVERIES.load(Ordering::SeqCst) > deliveries_before,
            "SIGUSR1 handler should have been invoked"
        );
        assert!(
            !waiter_finished.load(Ordering::Acquire),
            "waiter should still be blocked retrying flock until holder unlocks"
        );

        unlock_transaction_file(&holder_file);

        let waiter_result = waiter.join().expect("waiter thread panicked");
        assert!(
            waiter_result.is_ok(),
            "lock_transaction_file should retry on EINTR and succeed, got: {waiter_result:?}"
        );
    }
}
