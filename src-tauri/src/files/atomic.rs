use std::{
    collections::HashSet,
    fs,
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

use parking_lot::Mutex;
use uuid::Uuid;

use crate::error::{codes, AppResult};

use super::app_error;

fn active_temp_files() -> &'static Mutex<HashSet<PathBuf>> {
    static ACTIVE_TEMP_FILES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    ACTIVE_TEMP_FILES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn normalize_temp_file_path(path: &Path) -> PathBuf {
    let Some(file_name) = path.file_name() else {
        return path.to_path_buf();
    };
    let Some(parent) = path.parent() else {
        return path.to_path_buf();
    };
    match fs::canonicalize(parent) {
        Ok(canonical_parent) => canonical_parent.join(file_name),
        Err(_) => path.to_path_buf(),
    }
}

pub(crate) struct ActiveTempFileGuard {
    key: PathBuf,
}

impl ActiveTempFileGuard {
    pub(crate) fn register(path: &Path) -> Self {
        let key = normalize_temp_file_path(path);
        active_temp_files().lock().insert(key.clone());
        Self { key }
    }
}

impl Drop for ActiveTempFileGuard {
    fn drop(&mut self) {
        active_temp_files().lock().remove(&self.key);
    }
}

/// Returns `true` when `path` is currently registered as an in-flight atomic
/// write temporary file in this process.
pub(crate) fn is_active_temp_file(path: &Path) -> bool {
    let registry = active_temp_files();
    {
        let active = registry.lock();
        if active.is_empty() {
            return false;
        }
        if active.contains(path) {
            return true;
        }
    }
    let normalized = normalize_temp_file_path(path);
    registry.lock().contains(&normalized)
}

pub(crate) fn write_atomic(path: &Path, data: &[u8]) -> AppResult<()> {
    write_atomic_with(path, |file| {
        file.write_all(data).map_err(|error| {
            app_error(
                codes::IO_ERROR,
                format!("Failed to write temporary file: {error}"),
            )
        })?;
        Ok(Some(()))
    })?
    .unwrap_or(());
    Ok(())
}

/// Streams bytes from `reader` into an atomic temporary file using a bounded
/// 64 KiB buffer. Returns `Ok(None)` without replacing `path` if the stream
/// exceeds `max_bytes`.
pub(crate) fn write_atomic_from_reader<R: Read>(
    path: &Path,
    reader: &mut R,
    max_bytes: u64,
) -> AppResult<Option<u64>> {
    const CHUNK_BYTES: usize = 64 * 1024;
    write_atomic_with(path, |file| {
        let mut buffer = vec![0_u8; CHUNK_BYTES];
        let mut total: u64 = 0;
        loop {
            let read = match reader.read(&mut buffer) {
                Ok(n) => n,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    return Err(app_error(
                        codes::IO_ERROR,
                        format!("Failed to read source stream: {error}"),
                    ));
                }
            };
            if read == 0 {
                break;
            }
            total = total.saturating_add(read as u64);
            if total > max_bytes {
                return Ok(None);
            }
            file.write_all(&buffer[..read]).map_err(|error| {
                app_error(
                    codes::IO_ERROR,
                    format!("Failed to write temporary file: {error}"),
                )
            })?;
        }
        Ok(Some(total))
    })
}

fn is_symlink_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn ensure_destination_not_symlink(path: &Path) -> AppResult<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if is_symlink_or_reparse(&metadata) => Err(app_error(
            codes::ACCESS_DENIED,
            format!(
                "Refusing to write through symbolic link destination {}",
                path.display()
            ),
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) if error.kind() == ErrorKind::PermissionDenied => Err(app_error(
            codes::ACCESS_DENIED,
            format!("Cannot inspect destination {}: {error}", path.display()),
        )),
        Err(error) => Err(app_error(
            codes::IO_ERROR,
            format!("Failed to inspect destination {}: {error}", path.display()),
        )),
    }
}

fn write_atomic_with<T, F>(path: &Path, write_fn: F) -> AppResult<Option<T>>
where
    F: FnOnce(&mut fs::File) -> AppResult<Option<T>>,
{
    ensure_destination_not_symlink(path)?;
    let parent = path.parent().ok_or_else(|| {
        app_error(
            codes::INVALID_PATH,
            "The destination has no parent directory",
        )
    })?;
    let file_name = path
        .file_name()
        .ok_or_else(|| app_error(codes::INVALID_PATH, "The destination has no file name"))?;
    fs::create_dir_all(parent).map_err(|error| {
        app_error(
            codes::IO_ERROR,
            format!("Failed to create {}: {error}", parent.display()),
        )
    })?;
    let parent_before = fs::canonicalize(parent).map_err(|error| {
        app_error(
            codes::IO_ERROR,
            format!("Failed to resolve {}: {error}", parent.display()),
        )
    })?;
    let destination = parent_before.join(file_name);
    ensure_destination_not_symlink(&destination)?;

    // Keep the temporary basename independent of the destination's length so a
    // perfectly valid near-NAME_MAX document can still be saved.
    let temporary_path = parent_before.join(format!(".wae.{}.tmp", Uuid::new_v4()));
    #[cfg(any(unix, windows))]
    let preserved = PreservedSecurity::capture(&destination);
    #[cfg(unix)]
    if preserved
        .as_ref()
        .is_some_and(|security| security.0.readonly())
    {
        return Err(app_error(
            codes::ACCESS_DENIED,
            format!(
                "The destination file {} is read-only",
                destination.display()
            ),
        ));
    }
    #[cfg(windows)]
    if fs::symlink_metadata(&destination)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().readonly())
    {
        return Err(app_error(
            codes::ACCESS_DENIED,
            format!(
                "The destination file {} is read-only",
                destination.display()
            ),
        ));
    }
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    if let Some(preserved) = &preserved {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(preserved.0.mode() & 0o777);
    }
    // Register the temporary path before creating the file on disk so a
    // concurrent background sweep cannot unlink an in-flight write even on
    // slow storage or when a network share's clock trails the local clock.
    // Declared before `RemoveUncommittedFile` so the guard unregisters only
    // after commit or uncommitted cleanup finishes.
    let _active_temp_guard = ActiveTempFileGuard::register(&temporary_path);
    let file = {
        #[cfg(windows)]
        let open_result = if preserved.is_some() {
            use std::os::windows::fs::OpenOptionsExt;
            const GENERIC_WRITE: u32 = 0x4000_0000;
            const WRITE_DAC: u32 = 0x0004_0000;
            let mut secured_options = fs::OpenOptions::new();
            secured_options
                .create_new(true)
                .write(true)
                .access_mode(GENERIC_WRITE | WRITE_DAC);
            secured_options
                .open(&temporary_path)
                .or_else(|_| options.open(&temporary_path))
        } else {
            options.open(&temporary_path)
        };
        #[cfg(not(windows))]
        let open_result = options.open(&temporary_path);
        open_result.map_err(|error| {
            app_error(
                codes::IO_ERROR,
                format!("Failed to create temporary file: {error}"),
            )
        })?
    };
    // Own cleanup only after successful create_new. Drop file handles before
    // removal on errors and before attempting replacement on Windows.
    let mut temporary = RemoveUncommittedFile {
        path: temporary_path,
        committed: false,
    };
    let mut file = file;
    #[cfg(windows)]
    let applied_before_replace = preserved
        .as_ref()
        .is_some_and(|security| security.apply_to_handle(&file, &temporary.path));
    let Some(result) = write_fn(&mut file)? else {
        drop(file);
        return Ok(None);
    };
    #[cfg(unix)]
    if let Some(preserved) = &preserved {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(preserved.0.mode() & 0o777))
            .map_err(|error| {
                app_error(
                    codes::IO_ERROR,
                    format!("Failed to preserve destination permissions: {error}"),
                )
            })?;
    }
    file.sync_all().map_err(|error| {
        app_error(
            codes::IO_ERROR,
            format!("Failed to flush temporary file: {error}"),
        )
    })?;
    drop(file);

    let mut attempt = 0;
    loop {
        // Recheck even between retries. A residual window remains between
        // this check and rename; use the existing grant layer as well.
        let parent_after = fs::canonicalize(parent).map_err(|error| {
            app_error(
                codes::IO_ERROR,
                format!("Failed to re-resolve {}: {error}", parent.display()),
            )
        })?;
        if parent_after != parent_before {
            return Err(app_error(
                codes::ACCESS_DENIED,
                "The destination directory changed while the file was being written",
            ));
        }
        ensure_destination_not_symlink(&destination)?;
        match replace_file(&temporary.path, &destination) {
            Ok(()) => break,
            Err(error) => {
                let Some(delay) = retry_delay(attempt, &error) else {
                    return Err(app_error(
                        replace_error_code(&error),
                        format!("Failed to replace {}: {error}", destination.display()),
                    ));
                };
                std::thread::sleep(delay);
                attempt += 1;
            }
        }
    }
    temporary.committed = true;
    #[cfg(windows)]
    if let Some(preserved) = preserved {
        if !applied_before_replace {
            preserved.restore(&destination);
        }
    }
    #[cfg(not(windows))]
    if let Err(error) = fs::File::open(&parent_before).and_then(|directory| directory.sync_all()) {
        // A sync failure cannot undo a rename that has already committed.
        log::warn!(
            "Could not sync directory {} after replacement: {error}",
            parent.display()
        );
    }
    Ok(Some(result))
}

struct RemoveUncommittedFile {
    path: std::path::PathBuf,
    committed: bool,
}

impl Drop for RemoveUncommittedFile {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        if let Err(error) = fs::remove_file(&self.path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!(
                    "Could not remove temporary file {}: {error}",
                    self.path.display()
                );
            }
        }
    }
}

fn replace_error_code(error: &std::io::Error) -> &'static str {
    if error.kind() == ErrorKind::PermissionDenied {
        codes::ACCESS_DENIED
    } else {
        codes::IO_ERROR
    }
}

fn retry_delay(attempt: usize, error: &std::io::Error) -> Option<std::time::Duration> {
    if cfg!(windows) {
        return windows_retry_delay(attempt, error.raw_os_error());
    }
    None
}

fn windows_retry_delay(attempt: usize, win32_error: Option<i32>) -> Option<std::time::Duration> {
    const DELAYS_MS: [u64; 5] = [10, 20, 40, 80, 160];
    // Match Win32 sharing/lock violations only; permission errors should be
    // returned immediately. Test the numeric policy without an OS-dependent lock.
    if matches!(win32_error, Some(32 | 33)) {
        return DELAYS_MS
            .get(attempt)
            .copied()
            .map(std::time::Duration::from_millis);
    }
    None
}

#[cfg(not(windows))]
fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::rename(source, destination)
}

#[cfg(windows)]
fn replace_file(source: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    #[link(name = "Kernel32")]
    #[allow(non_snake_case)]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new_name: *const u16, flags: u32) -> i32;
    }

    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let replaced = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if replaced == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Security attributes of an existing destination that must survive the
/// rename replacement. Apply to the Unix temporary file via its open handle
/// before it is moved into place.
#[cfg(unix)]
struct PreservedSecurity(fs::Permissions);

#[cfg(unix)]
impl PreservedSecurity {
    fn capture(path: &Path) -> Option<Self> {
        fs::metadata(path)
            .map(|metadata| Self(metadata.permissions()))
            .ok()
    }
}

/// DACL of an existing destination. The pointer belongs to the security
/// descriptor returned by `GetNamedSecurityInfoW` and is released after it has
/// been applied to the replacement file (wps_01 N-6).
#[cfg(windows)]
struct PreservedSecurity {
    dacl: *mut windows_sys::Win32::Security::ACL,
    dacl_protected: bool,
    descriptor: *mut core::ffi::c_void,
}

#[cfg(windows)]
impl PreservedSecurity {
    fn capture(path: &Path) -> Option<Self> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Security::{
            Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT},
            GetSecurityDescriptorControl, DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
        };

        let target: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut dacl = core::ptr::null_mut();
        let mut descriptor = core::ptr::null_mut();
        let status = unsafe {
            GetNamedSecurityInfoW(
                target.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                &mut dacl,
                core::ptr::null_mut(),
                &mut descriptor,
            )
        };
        if status != 0 || dacl.is_null() {
            if !descriptor.is_null() {
                unsafe { windows_sys::Win32::Foundation::LocalFree(descriptor) };
            }
            return None;
        }
        let mut control: u16 = 0;
        let mut revision: u32 = 0;
        let dacl_protected = unsafe {
            GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) != 0
                && (u32::from(control) & u32::from(SE_DACL_PROTECTED)) != 0
        };
        Some(Self {
            dacl,
            dacl_protected,
            descriptor,
        })
    }

    fn security_info_flags(&self) -> u32 {
        use windows_sys::Win32::Security::{
            DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
            UNPROTECTED_DACL_SECURITY_INFORMATION,
        };
        if self.dacl_protected {
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
        } else {
            DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION
        }
    }

    fn apply_to_handle(&self, file: &fs::File, temporary_path: &Path) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Security::Authorization::{SetSecurityInfo, SE_FILE_OBJECT};

        let status = unsafe {
            SetSecurityInfo(
                file.as_raw_handle() as _,
                SE_FILE_OBJECT,
                self.security_info_flags(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                self.dacl,
                core::ptr::null_mut(),
            )
        };
        if status != 0 {
            log::debug!(
                "Could not pre-apply DACL to temporary file {} (Win32 error {status}); will restore after replace",
                temporary_path.display()
            );
            return false;
        }
        true
    }

    fn restore(&self, path: &Path) {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Security::Authorization::{SetNamedSecurityInfoW, SE_FILE_OBJECT};

        let target: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let status = unsafe {
            SetNamedSecurityInfoW(
                target.as_ptr(),
                SE_FILE_OBJECT,
                self.security_info_flags(),
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                self.dacl,
                core::ptr::null_mut(),
            )
        };
        if status != 0 {
            log::warn!(
                "Failed to restore DACL on {} after atomic replace (Win32 error {status})",
                path.display()
            );
        }
    }
}

#[cfg(windows)]
impl Drop for PreservedSecurity {
    fn drop(&mut self) {
        // The security descriptor owns the DACL pointer. Every pre-commit
        // error and successful replacement must release it exactly once.
        unsafe { windows_sys::Win32::Foundation::LocalFree(self.descriptor) };
    }
}

#[cfg(test)]
mod tests {
    use super::write_atomic;

    #[cfg(unix)]
    #[test]
    fn preserves_existing_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("private.txt");
        std::fs::write(&target, b"old").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        write_atomic(&target, b"new contents").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new contents");
        let mode = std::fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(
            mode & 0o777,
            0o600,
            "restrictive mode must survive the replace"
        );
    }

    #[test]
    fn bounded_windows_retry_only_applies_to_sharing_and_lock_violations() {
        use super::windows_retry_delay;
        use std::time::Duration;
        assert_eq!(
            windows_retry_delay(0, Some(32)),
            Some(Duration::from_millis(10))
        );
        assert_eq!(
            windows_retry_delay(4, Some(33)),
            Some(Duration::from_millis(160))
        );
        assert_eq!(windows_retry_delay(5, Some(32)), None);
        assert_eq!(windows_retry_delay(0, Some(5)), None);
        assert_eq!(windows_retry_delay(0, None), None);
    }

    #[test]
    fn failed_replacement_leaves_no_temporary_file() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("existing-directory");
        std::fs::create_dir(&target).unwrap();
        assert!(write_atomic(&target, b"new contents").is_err());
        assert!(target.is_dir());
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn replaces_a_document_with_a_long_valid_basename() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join(format!("{}.docx", "a".repeat(240)));
        std::fs::write(&target, b"old contents").unwrap();
        write_atomic(&target, b"new contents").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new contents");
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn writes_and_replaces_existing_file() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("notes.txt");
        write_atomic(&target, b"first").unwrap();
        write_atomic(&target, b"second").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"second");
    }

    #[cfg(any(unix, windows))]
    fn assert_no_temp_files(dir: &std::path::Path) {
        let leaked: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(".wae.") && name.ends_with(".tmp"))
            .collect();
        assert!(
            leaked.is_empty(),
            "expected zero leaked .wae.*.tmp files in {}, found {leaked:?}",
            dir.display()
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_destination_without_following_or_leaking_temp_files() {
        use crate::error::codes;
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_dir = temp.path().join("real");
        let link_dir = temp.path().join("links");
        std::fs::create_dir(&real_dir).unwrap();
        std::fs::create_dir(&link_dir).unwrap();

        let target = real_dir.join("document.txt");
        std::fs::write(&target, b"original").unwrap();

        let link = link_dir.join("alias.txt");
        symlink(&target, &link).unwrap();

        let error = write_atomic(&link, b"should not escape via symlink").unwrap_err();
        assert_eq!(error.code, codes::ACCESS_DENIED);
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "symlink entry must remain untouched"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        assert_no_temp_files(&real_dir);
        assert_no_temp_files(&link_dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_dangling_symlink_without_leaking_temp_files() {
        use crate::error::codes;
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let missing_target = temp.path().join("missing.txt");
        let dangling_link = temp.path().join("dangling.txt");
        symlink(&missing_target, &dangling_link).unwrap();

        let error = write_atomic(&dangling_link, b"should fail").unwrap_err();
        assert_eq!(error.code, codes::ACCESS_DENIED);
        assert!(
            std::fs::symlink_metadata(&dangling_link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "dangling symlink must remain untouched"
        );
        assert!(
            !missing_target.exists(),
            "dangling symlink target must not be created"
        );
        assert_no_temp_files(temp.path());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_readonly_target_without_leaking_temp_files() {
        use crate::error::codes;
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("readonly.txt");
        std::fs::write(&target, b"protected").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444)).unwrap();

        let error = write_atomic(&target, b"overwritten").unwrap_err();
        assert_eq!(error.code, codes::ACCESS_DENIED);
        assert_eq!(std::fs::read(&target).unwrap(), b"protected");
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o444
        );
        assert_no_temp_files(temp.path());
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_symlinked_parent_directory() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_dir = temp.path().join("real-dir");
        std::fs::create_dir(&real_dir).unwrap();
        let link_dir = temp.path().join("link-dir");
        symlink(&real_dir, &link_dir).unwrap();

        let destination_via_link = link_dir.join("note.txt");
        write_atomic(&destination_via_link, b"via canonical parent").unwrap();

        assert_eq!(
            std::fs::read(real_dir.join("note.txt")).unwrap(),
            b"via canonical parent"
        );
        assert_no_temp_files(&real_dir);
    }

    #[test]
    fn maps_replace_permission_denied_to_access_denied() {
        use super::replace_error_code;
        use crate::error::codes;
        use std::io::{Error, ErrorKind};

        assert_eq!(
            replace_error_code(&Error::new(ErrorKind::PermissionDenied, "access denied")),
            codes::ACCESS_DENIED
        );
        assert_eq!(
            replace_error_code(&Error::other("generic io failure")),
            codes::IO_ERROR
        );
    }

    #[cfg(unix)]
    #[test]
    fn strips_special_unix_mode_bits_while_preserving_basic_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("sticky.txt");
        std::fs::write(&target, b"old").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o1644)).unwrap();
        let initial_mode = std::fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(
            initial_mode & 0o7000,
            0o1000,
            "fixture must have sticky bit set before replacement"
        );

        write_atomic(&target, b"new").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        let mode = std::fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(
            mode & 0o7000,
            0,
            "special mode bits (setuid/setgid/sticky) must not survive atomic replace"
        );
        assert_eq!(
            mode & 0o777,
            0o644,
            "basic permission bits must be preserved"
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_readonly_target_before_writing_temp_file_on_windows() {
        use crate::error::codes;

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("readonly.txt");
        std::fs::write(&target, b"protected").unwrap();
        let mut perms = std::fs::metadata(&target).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&target, perms).unwrap();

        let error = write_atomic(&target, b"overwritten").unwrap_err();
        assert_eq!(error.code, codes::ACCESS_DENIED);
        assert_eq!(std::fs::read(&target).unwrap(), b"protected");
        assert_no_temp_files(temp.path());

        let mut cleanup_perms = std::fs::metadata(&target).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        cleanup_perms.set_readonly(false);
        std::fs::set_permissions(&target, cleanup_perms).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn preserves_protected_dacl_flag_across_atomic_replace() {
        use super::PreservedSecurity;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Security::{
            Authorization::{SetNamedSecurityInfoW, SE_FILE_OBJECT},
            DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        };

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("protected.txt");
        std::fs::write(&target, b"secret-v1").unwrap();

        let initial = PreservedSecurity::capture(&target).expect("capture initial DACL");
        let wide: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        let status = unsafe {
            SetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                initial.dacl,
                core::ptr::null_mut(),
            )
        };
        assert_eq!(status, 0, "setting protected DACL on fixture failed");
        drop(initial);

        let before = PreservedSecurity::capture(&target).expect("capture protected DACL");
        assert!(
            before.dacl_protected,
            "fixture should have SE_DACL_PROTECTED"
        );
        drop(before);

        write_atomic(&target, b"secret-v2").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"secret-v2");

        let after = PreservedSecurity::capture(&target).expect("capture post-replace DACL");
        assert!(
            after.dacl_protected,
            "SE_DACL_PROTECTED must survive atomic replacement on Windows"
        );
    }

    #[test]
    fn active_temp_file_guard_registers_and_unregisters_lifecycle() {
        use super::{is_active_temp_file, ActiveTempFileGuard};

        let temp = tempfile::tempdir().unwrap();
        let temp_file = temp
            .path()
            .join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));

        assert!(!is_active_temp_file(&temp_file));
        {
            let _guard = ActiveTempFileGuard::register(&temp_file);
            assert!(is_active_temp_file(&temp_file));
        }
        assert!(!is_active_temp_file(&temp_file));
    }

    #[test]
    fn in_flight_write_atomic_with_survives_stale_temp_sweep_and_unregisters() {
        use super::{is_active_temp_file, write_atomic_with};
        use std::io::Write;
        use std::time::{Duration, SystemTime};

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("large-document.docx");
        let mut observed_temp_path = None;

        write_atomic_with(&target, |file| {
            file.write_all(b"in-flight payload").unwrap();
            let temp_entry = std::fs::read_dir(temp.path())
                .unwrap()
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.path())
                .find(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with(".wae.") && name.ends_with(".tmp"))
                })
                .expect("in-flight .wae.<uuid>.tmp must exist during write_fn");

            assert!(
                is_active_temp_file(&temp_entry),
                "in-flight temporary file must be registered as active"
            );

            // Simulate slow flush > grace window or SMB/NFS clock skew by
            // backdating mtime far earlier than the sweep cutoff.
            let stale_time = SystemTime::now() - Duration::from_secs(3600);
            file.set_modified(stale_time).unwrap();

            let future_cutoff = SystemTime::now() + Duration::from_secs(60);
            crate::files::sweep_stale_temp_files_in_dir(temp.path(), future_cutoff);

            assert!(
                temp_entry.exists(),
                "sweep must not unlink an active in-flight temporary file"
            );
            observed_temp_path = Some(temp_entry);
            Ok(Some(()))
        })
        .unwrap();

        assert_eq!(std::fs::read(&target).unwrap(), b"in-flight payload");
        let observed = observed_temp_path.expect("write_fn must have run");
        assert!(
            !is_active_temp_file(&observed),
            "temporary file must be unregistered after atomic write commits"
        );
        assert_no_temp_files(temp.path());
    }

    #[test]
    fn failed_write_atomic_with_unregisters_active_temp_file() {
        use super::{is_active_temp_file, write_atomic_with};
        use crate::error::codes;

        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("aborted.docx");
        let mut observed_temp_path = None;

        let result: crate::error::AppResult<Option<()>> = write_atomic_with(&target, |_file| {
            let temp_entry = std::fs::read_dir(temp.path())
                .unwrap()
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.path())
                .find(|path| {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| name.starts_with(".wae.") && name.ends_with(".tmp"))
                })
                .expect("in-flight .wae.<uuid>.tmp must exist during write_fn");
            assert!(is_active_temp_file(&temp_entry));
            observed_temp_path = Some(temp_entry);
            Err(super::app_error(codes::IO_ERROR, "simulated write failure"))
        });

        assert!(result.is_err());
        let observed = observed_temp_path.expect("write_fn must have run");
        assert!(
            !is_active_temp_file(&observed),
            "temporary file must be unregistered after failed atomic write"
        );
        assert_no_temp_files(temp.path());
    }
}
