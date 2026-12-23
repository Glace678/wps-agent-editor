use super::*;

pub(super) fn validate_platform_metadata(
    metadata: Option<&PlatformRollbackMetadata>,
) -> AppResult<()> {
    match metadata {
        Some(PlatformRollbackMetadata::WindowsRegistry {
            key,
            display_version,
            ..
        }) if key == WINDOWS_UNINSTALL_KEY
            && !display_version.is_empty()
            && !display_version.contains('\0') =>
        {
            Ok(())
        }
        Some(_) => Err(AppError::denied(
            "Updater rollback metadata is outside the application registry scope",
        )),
        None => Ok(()),
    }
}

#[cfg(windows)]
pub(super) fn capture_platform_metadata(
    expected_version: &str,
) -> AppResult<Option<PlatformRollbackMetadata>> {
    for hive in [RegistryHive::CurrentUser, RegistryHive::LocalMachine] {
        if let Some(display_version) = registry_read_display_version(&hive)? {
            if display_version != expected_version {
                return Err(AppError::new(
                    codes::UPDATE_ROLLBACK_METADATA_MISMATCH,
                    format!(
                        "Installed registry version {display_version} does not match application version {expected_version}"
                    ),
                ));
            }
            // Writing the same value is a permission preflight. A guardian
            // cannot promise rollback for an elevated system-wide install.
            registry_write_display_version(&hive, &display_version)?;
            return Ok(Some(PlatformRollbackMetadata::WindowsRegistry {
                hive,
                key: WINDOWS_UNINSTALL_KEY.to_owned(),
                display_version,
            }));
        }
    }
    Err(AppError::new(
        codes::UPDATE_ROLLBACK_METADATA_MISSING,
        "Cannot capture the Windows uninstall metadata required for rollback",
    ))
}

#[cfg(not(windows))]
pub(super) fn capture_platform_metadata(
    _expected_version: &str,
) -> AppResult<Option<PlatformRollbackMetadata>> {
    Ok(None)
}

#[cfg(windows)]
pub(super) fn restore_platform_metadata(
    metadata: Option<&PlatformRollbackMetadata>,
) -> AppResult<()> {
    let Some(PlatformRollbackMetadata::WindowsRegistry {
        hive,
        key,
        display_version,
    }) = metadata
    else {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_METADATA_MISSING,
            "Windows rollback state has no uninstall metadata",
        ));
    };
    if key != WINDOWS_UNINSTALL_KEY {
        return Err(AppError::denied(
            "Rollback refused an unexpected Windows uninstall key",
        ));
    }
    registry_write_display_version(hive, display_version)
}

#[cfg(not(windows))]
pub(super) fn restore_platform_metadata(
    metadata: Option<&PlatformRollbackMetadata>,
) -> AppResult<()> {
    if metadata.is_some() {
        return Err(AppError::denied(
            "Rollback state contains metadata for another operating system",
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn registry_read_display_version(hive: &RegistryHive) -> AppResult<Option<String>> {
    use std::{os::windows::ffi::OsStrExt, ptr};

    type Hkey = *mut std::ffi::c_void;
    const ERROR_SUCCESS: i32 = 0;
    const KEY_QUERY_VALUE: u32 = 0x0001;
    const REG_SZ: u32 = 1;
    #[link(name = "Advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            key: Hkey,
            sub_key: *const u16,
            options: u32,
            desired: u32,
            result: *mut Hkey,
        ) -> i32;
        fn RegQueryValueExW(
            key: Hkey,
            value_name: *const u16,
            reserved: *mut u32,
            value_type: *mut u32,
            data: *mut u8,
            data_size: *mut u32,
        ) -> i32;
        fn RegCloseKey(key: Hkey) -> i32;
    }

    let sub_key = OsStr::new(WINDOWS_UNINSTALL_KEY)
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let value_name = OsStr::new("DisplayVersion")
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut key = ptr::null_mut();
    let opened = unsafe {
        RegOpenKeyExW(
            registry_hive_handle(hive),
            sub_key.as_ptr(),
            0,
            KEY_QUERY_VALUE,
            &mut key,
        )
    };
    if opened != ERROR_SUCCESS {
        return Ok(None);
    }
    let result = (|| {
        let mut value_type = 0_u32;
        let mut byte_count = 0_u32;
        let queried = unsafe {
            RegQueryValueExW(
                key,
                value_name.as_ptr(),
                ptr::null_mut(),
                &mut value_type,
                ptr::null_mut(),
                &mut byte_count,
            )
        };
        if queried != ERROR_SUCCESS || value_type != REG_SZ || byte_count < 2 {
            return Ok(None);
        }
        let mut value = vec![0_u16; (byte_count as usize).div_ceil(2)];
        let queried = unsafe {
            RegQueryValueExW(
                key,
                value_name.as_ptr(),
                ptr::null_mut(),
                &mut value_type,
                value.as_mut_ptr().cast(),
                &mut byte_count,
            )
        };
        if queried != ERROR_SUCCESS || value_type != REG_SZ {
            return Err(AppError::new(
                codes::UPDATE_ROLLBACK_METADATA_READ_FAILED,
                format!("Cannot read Windows uninstall metadata (error {queried})"),
            ));
        }
        let length = value
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(value.len());
        String::from_utf16(&value[..length])
            .map(Some)
            .map_err(|error| AppError::new(codes::INVALID_DATA, error.to_string()))
    })();
    unsafe {
        RegCloseKey(key);
    }
    result
}

#[cfg(windows)]
fn registry_write_display_version(hive: &RegistryHive, display_version: &str) -> AppResult<()> {
    use std::{os::windows::ffi::OsStrExt, ptr};

    type Hkey = *mut std::ffi::c_void;
    const ERROR_SUCCESS: i32 = 0;
    const KEY_SET_VALUE: u32 = 0x0002;
    const REG_SZ: u32 = 1;
    #[link(name = "Advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            key: Hkey,
            sub_key: *const u16,
            options: u32,
            desired: u32,
            result: *mut Hkey,
        ) -> i32;
        fn RegSetValueExW(
            key: Hkey,
            value_name: *const u16,
            reserved: u32,
            value_type: u32,
            data: *const u8,
            data_size: u32,
        ) -> i32;
        fn RegCloseKey(key: Hkey) -> i32;
    }

    let sub_key = OsStr::new(WINDOWS_UNINSTALL_KEY)
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let value_name = OsStr::new("DisplayVersion")
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let value = OsStr::new(display_version)
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut key = ptr::null_mut();
    let opened = unsafe {
        RegOpenKeyExW(
            registry_hive_handle(hive),
            sub_key.as_ptr(),
            0,
            KEY_SET_VALUE,
            &mut key,
        )
    };
    if opened != ERROR_SUCCESS {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_METADATA_WRITE_FAILED,
            format!("Cannot open Windows uninstall metadata (error {opened})"),
        ));
    }
    let written = unsafe {
        RegSetValueExW(
            key,
            value_name.as_ptr(),
            0,
            REG_SZ,
            value.as_ptr().cast(),
            (value.len() * std::mem::size_of::<u16>()) as u32,
        )
    };
    unsafe {
        RegCloseKey(key);
    }
    if written != ERROR_SUCCESS {
        return Err(AppError::new(
            codes::UPDATE_ROLLBACK_METADATA_WRITE_FAILED,
            format!("Cannot restore Windows uninstall metadata (error {written})"),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn registry_hive_handle(hive: &RegistryHive) -> *mut std::ffi::c_void {
    let value = match hive {
        RegistryHive::CurrentUser => 0x8000_0001_usize,
        RegistryHive::LocalMachine => 0x8000_0002_usize,
    };
    value as *mut std::ffi::c_void
}
