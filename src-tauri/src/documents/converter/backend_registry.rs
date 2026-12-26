use super::*;
use std::collections::HashMap;

const BACKEND_DISCOVERY_TTL: Duration = Duration::from_secs(300);

struct CachedBackends {
    discovered_at: std::time::Instant,
    backends: Vec<ConverterBackend>,
}

fn backend_cache() -> &'static parking_lot::Mutex<HashMap<DocumentKind, CachedBackends>> {
    static CACHE: OnceLock<parking_lot::Mutex<HashMap<DocumentKind, CachedBackends>>> =
        OnceLock::new();
    CACHE.get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
}

pub(super) fn invalidate_backend_cache() {
    backend_cache().lock().clear();
}

pub(super) fn invalidate_backend_cache_for(kind: DocumentKind) {
    backend_cache().lock().remove(&kind);
}

pub(super) fn discover_backends(kind: DocumentKind) -> Vec<ConverterBackend> {
    discover_backends_in_cache(backend_cache(), kind, discover_backends_uncached)
}

fn discover_backends_in_cache<F>(
    cache: &parking_lot::Mutex<HashMap<DocumentKind, CachedBackends>>,
    kind: DocumentKind,
    discover: F,
) -> Vec<ConverterBackend>
where
    F: FnOnce(DocumentKind) -> Vec<ConverterBackend>,
{
    let now = std::time::Instant::now();
    if let Some(cached) = cache.lock().get(&kind) {
        if now.duration_since(cached.discovered_at) < BACKEND_DISCOVERY_TTL
            && !cached.backends.is_empty()
        {
            return cached.backends.clone();
        }
    }
    let backends = discover(kind);
    if backends.is_empty() {
        cache.lock().remove(&kind);
    } else {
        cache.lock().insert(
            kind,
            CachedBackends {
                discovered_at: now,
                backends: backends.clone(),
            },
        );
    }
    backends
}

fn discover_backends_uncached(_kind: DocumentKind) -> Vec<ConverterBackend> {
    let mut backends = Vec::new();
    if let Some(executable) = find_libreoffice() {
        backends.push(ConverterBackend::LibreOffice { executable });
    }

    #[cfg(windows)]
    if let Some(powershell) = find_powershell() {
        for vendor in [OfficeVendor::Wps, OfficeVendor::Microsoft] {
            if office_component_path(vendor, _kind).is_some() {
                backends.push(ConverterBackend::WindowsCom {
                    id: vendor.id(),
                    powershell: powershell.clone(),
                    program_id: _kind.com_program_id(vendor),
                    save_format: _kind.com_save_format(),
                });
            }
        }
    }

    #[cfg(target_os = "macos")]
    if _kind == DocumentKind::Presentation {
        if let Some(osascript) = mac_osascript().filter(|_| mac_powerpoint_app().is_some()) {
            backends.push(ConverterBackend::MacPowerPoint { osascript });
        }
    }

    backends
}

pub(super) fn find_libreoffice() -> Option<PathBuf> {
    resolve_executable("soffice").or_else(|| resolve_executable("libreoffice"))
}

#[cfg(target_os = "macos")]
pub(super) fn mac_osascript() -> Option<PathBuf> {
    let path = PathBuf::from("/usr/bin/osascript");
    path.is_file().then_some(path)
}

#[cfg(target_os = "macos")]
pub(super) fn mac_powerpoint_app() -> Option<PathBuf> {
    let path = PathBuf::from("/Applications/Microsoft PowerPoint.app");
    path.is_dir().then_some(path)
}

#[cfg(target_os = "macos")]
pub(super) async fn mac_app_version(path: &Path) -> Option<String> {
    let mdls = Path::new("/usr/bin/mdls");
    command_version(
        mdls,
        &[
            OsString::from("-name"),
            OsString::from("kMDItemVersion"),
            OsString::from("-raw"),
            path.as_os_str().to_owned(),
        ],
    )
    .await
}

#[cfg(windows)]
pub(super) fn find_powershell() -> Option<PathBuf> {
    resolve_executable("powershell.exe").or_else(|| resolve_executable("pwsh.exe"))
}

#[cfg(windows)]
pub(super) fn office_component_paths(vendor: OfficeVendor) -> [Option<PathBuf>; 3] {
    [
        office_component_path(vendor, DocumentKind::Word),
        office_component_path(vendor, DocumentKind::Presentation),
        office_component_path(vendor, DocumentKind::Spreadsheet),
    ]
}

#[cfg(windows)]
pub(super) fn office_component_path(vendor: OfficeVendor, kind: DocumentKind) -> Option<PathBuf> {
    let executable = match (vendor, kind) {
        (OfficeVendor::Wps, DocumentKind::Word) => "wps.exe",
        (OfficeVendor::Wps, DocumentKind::Presentation) => "wpp.exe",
        (OfficeVendor::Wps, DocumentKind::Spreadsheet) => "et.exe",
        (OfficeVendor::Microsoft, DocumentKind::Word) => "WINWORD.EXE",
        (OfficeVendor::Microsoft, DocumentKind::Presentation) => "POWERPNT.EXE",
        (OfficeVendor::Microsoft, DocumentKind::Spreadsheet) => "EXCEL.EXE",
    };
    resolve_executable(executable)
        .or_else(|| registered_app_path(executable))
        .or_else(|| {
            office_search_roots(vendor)
                .into_iter()
                .find_map(|root| find_descendant(&root, OsStr::new(executable), 4, 512))
        })
}

#[cfg(windows)]
pub(super) fn registered_app_path(executable: &str) -> Option<PathBuf> {
    use std::{
        os::windows::ffi::{OsStrExt, OsStringExt},
        ptr,
    };

    type Hkey = *mut std::ffi::c_void;
    const ERROR_SUCCESS: i32 = 0;
    const HKEY_CURRENT_USER: Hkey = 0x8000_0001_usize as Hkey;
    const HKEY_LOCAL_MACHINE: Hkey = 0x8000_0002_usize as Hkey;
    const KEY_QUERY_VALUE: u32 = 0x0001;
    const KEY_WOW64_64KEY: u32 = 0x0100;
    const KEY_WOW64_32KEY: u32 = 0x0200;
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

    let sub_key = OsStr::new(&format!(
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{executable}"
    ))
    .encode_wide()
    .chain(Some(0))
    .collect::<Vec<_>>();

    /// RAII wrapper around an open registry key so the handle is closed exactly once,
    /// on every exit path (including an early return inside the query closure below).
    struct KeyGuard(Hkey);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            // SAFETY: `self.0` was returned by a successful `RegOpenKeyExW` and has not been
            // closed yet; `KeyGuard` is the single owner of the handle, so closing it here
            // cannot double-free.
            unsafe {
                RegCloseKey(self.0);
            }
        }
    }

    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for view in [0, KEY_WOW64_64KEY, KEY_WOW64_32KEY] {
            let mut key = ptr::null_mut();
            // SAFETY: `hive` is a predefined root handle, `sub_key` is a NUL-terminated wide
            // buffer owned by this function for the duration of the call, and `&mut key`
            // outlives the call. On success `key` receives a handle that must be closed; it is
            // immediately wrapped in `KeyGuard`.
            let opened = unsafe {
                RegOpenKeyExW(hive, sub_key.as_ptr(), 0, KEY_QUERY_VALUE | view, &mut key)
            };
            if opened != ERROR_SUCCESS {
                continue;
            }
            let _guard = KeyGuard(key);

            let value = (|| {
                let mut value_type = 0_u32;
                let mut byte_count = 0_u32;
                // SAFETY: `key` is still open (guard alive); the default value name is NULL, and
                // we pass NULL data / a size pointer only to probe the required byte count
                // without writing. `&mut value_type` and `&mut byte_count` outlive the call.
                let queried = unsafe {
                    RegQueryValueExW(
                        key,
                        ptr::null(),
                        ptr::null_mut(),
                        &mut value_type,
                        ptr::null_mut(),
                        &mut byte_count,
                    )
                };
                if queried != ERROR_SUCCESS || value_type != REG_SZ || byte_count < 2 {
                    return None;
                }

                // Allocate one extra `u16` unit: if the registry value grew between this probe
                // and the next read (TOCTOU), we still have slack, and we re-verify the reported
                // size against the buffer immediately after the read below.
                let mut value = vec![0_u16; (byte_count as usize).div_ceil(2) + 1];
                // SAFETY: `key` remains open; `value.as_mut_ptr()` points into a buffer of
                // `value.len() * 2` bytes, and `&mut byte_count` / `&mut value_type` outlive the
                // call. We never interpret more than `value` after the call (size check below).
                let queried = unsafe {
                    RegQueryValueExW(
                        key,
                        ptr::null(),
                        ptr::null_mut(),
                        &mut value_type,
                        value.as_mut_ptr().cast(),
                        &mut byte_count,
                    )
                };
                if queried != ERROR_SUCCESS || value_type != REG_SZ {
                    return None;
                }
                // TOCTOU guard: only trust bytes that actually fit our buffer. If the value grew
                // beyond what we allocated, bail rather than interpreting an over-large length.
                let written_bytes = byte_count as usize;
                if written_bytes > value.len() * 2 {
                    return None;
                }
                let written_units = written_bytes / 2;
                let length = value[..written_units]
                    .iter()
                    .position(|unit| *unit == 0)
                    .unwrap_or(written_units);
                let path = PathBuf::from(OsString::from_wide(&value[..length]));
                path.is_file().then_some(path)
            })();
            if value.is_some() {
                return value;
            }
        }
    }
    None
}

#[cfg(windows)]
fn office_search_roots(vendor: OfficeVendor) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for variable in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        let Some(root) = std::env::var_os(variable).map(PathBuf::from) else {
            continue;
        };
        roots.push(match vendor {
            OfficeVendor::Wps => root.join("Kingsoft").join("WPS Office"),
            OfficeVendor::Microsoft => root.join("Microsoft Office"),
        });
    }
    roots
}

#[cfg(windows)]
fn find_descendant(
    root: &Path,
    file_name: &OsStr,
    max_depth: usize,
    max_directories: usize,
) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    let mut queue = VecDeque::from([(root.to_path_buf(), 0_usize)]);
    let mut visited = 0_usize;
    while let Some((directory, depth)) = queue.pop_front() {
        if visited >= max_directories {
            break;
        }
        visited += 1;
        let Ok(entries) = std::fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case(&file_name.to_string_lossy())
                && path.is_file()
            {
                return Some(path);
            }
            if depth < max_depth && path.is_dir() {
                queue.push_back((path, depth + 1));
            }
        }
    }
    None
}

#[cfg(windows)]
pub(super) async fn file_product_version(powershell: &Path, path: &Path) -> Option<String> {
    let mut command = Command::new(powershell);
    command.env("WAE_VERSION_PROBE_PATH", path).args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-Item -LiteralPath $env:WAE_VERSION_PROBE_PATH).VersionInfo.ProductVersion",
    ]);
    read_command_version(command).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn discover_backends_does_not_cache_empty_results() {
        let cache = parking_lot::Mutex::new(HashMap::new());
        let calls = AtomicUsize::new(0);

        let first = discover_backends_in_cache(&cache, DocumentKind::Word, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        });
        assert!(first.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(cache.lock().get(&DocumentKind::Word).is_none());

        let expected_path = PathBuf::from("/fake/soffice");
        let second = discover_backends_in_cache(&cache, DocumentKind::Word, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            vec![ConverterBackend::LibreOffice {
                executable: expected_path.clone(),
            }]
        });
        assert_eq!(second.len(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(cache.lock().get(&DocumentKind::Word).is_some());

        // Subsequent lookup within TTL hits the non-empty cache without re-probing.
        let third = discover_backends_in_cache(&cache, DocumentKind::Word, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Vec::new()
        });
        assert_eq!(third.len(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_office_converters_reports_unavailable_when_version_fails() {
        use std::os::unix::fs::PermissionsExt;

        struct PathGuard(Option<OsString>);
        impl Drop for PathGuard {
            fn drop(&mut self) {
                if let Some(previous) = self.0.take() {
                    std::env::set_var("PATH", previous);
                } else {
                    std::env::remove_var("PATH");
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let soffice = dir.path().join("soffice");
        std::fs::write(&soffice, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&soffice, std::fs::Permissions::from_mode(0o755)).unwrap();

        let previous_path = std::env::var_os("PATH");
        let _guard = PathGuard(previous_path.clone());
        let mut new_path = OsString::from(dir.path().as_os_str());
        if let Some(prev) = previous_path {
            new_path.push(":");
            new_path.push(prev);
        }
        std::env::set_var("PATH", &new_path);

        let statuses = probe_office_converters().await;
        let libreoffice = statuses
            .iter()
            .find(|status| status.id == "libreoffice")
            .expect("libreoffice status");
        assert!(libreoffice.path.is_some());
        assert!(libreoffice.version.is_none());
        assert!(!libreoffice.available);

        std::fs::write(&soffice, "#!/bin/sh\necho 'LibreOffice 24.8.0'\n").unwrap();
        std::fs::set_permissions(&soffice, std::fs::Permissions::from_mode(0o755)).unwrap();

        let statuses = probe_office_converters().await;
        let libreoffice = statuses
            .iter()
            .find(|status| status.id == "libreoffice")
            .expect("libreoffice status");
        assert!(libreoffice.available);
        assert_eq!(libreoffice.version.as_deref(), Some("LibreOffice 24.8.0"));
    }
}
