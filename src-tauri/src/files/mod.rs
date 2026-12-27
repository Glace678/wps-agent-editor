pub mod access;
pub(crate) mod atomic;
pub mod dialogs;
pub mod history;
pub mod models;
pub mod operations;
pub mod recent;
pub mod session;

use crate::{
    error::{codes, AppResult},
    state::{new_recovery_notices, RecoveryNotices},
};
use std::{ffi::OsStr, path::PathBuf};

pub struct FileServices {
    pub access: access::AccessRegistry,
    pub history: history::HistoryStore,
    pub recent: recent::RecentStore,
    pub session: session::FileSessionStore,
    home_dir: PathBuf,
}

impl FileServices {
    pub fn new(app_data_dir: PathBuf, home_dir: PathBuf) -> AppResult<Self> {
        Self::new_with_recovery(app_data_dir, home_dir, new_recovery_notices())
    }

    pub fn new_with_recovery(
        app_data_dir: PathBuf,
        home_dir: PathBuf,
        notices: RecoveryNotices,
    ) -> AppResult<Self> {
        std::fs::create_dir_all(&app_data_dir)?;
        // wps_10 B4: a previous instance killed by crash/power loss can leave
        // atomic-write `.wae.<uuid>.tmp` files behind. Sweep off the startup
        // critical path while skipping any file modified within the grace window
        // so concurrent in-process atomic writes are never touched.
        let sweep_root = app_data_dir.clone();
        let sweep_cutoff = std::time::SystemTime::now()
            .checked_sub(std::time::Duration::from_secs(2))
            .unwrap_or(std::time::UNIX_EPOCH);
        let _ = std::thread::Builder::new()
            .name("wae-temp-sweep".to_owned())
            .spawn(move || sweep_stale_temp_files(&sweep_root, sweep_cutoff));
        Ok(Self {
            access: access::AccessRegistry::default(),
            history: history::HistoryStore::new_with_recovery(
                app_data_dir.join("file-history"),
                notices.clone(),
            ),
            recent: recent::RecentStore::new_with_recovery(
                app_data_dir.join("recent-files.json"),
                notices.clone(),
            ),
            session: session::FileSessionStore::new_with_recovery(
                app_data_dir.join("file-session.json"),
                notices,
            ),
            home_dir,
        })
    }

    pub fn home_dir(&self) -> &std::path::Path {
        &self.home_dir
    }
}

pub(crate) fn app_error(code: &'static str, message: impl Into<String>) -> crate::error::AppError {
    crate::error::AppError::new(code, message.into())
}

/// Windows executable-like extensions we refuse to open directly. This deliberately
/// excludes `.bat`/`.cmd`/`.ps1`/`.vbs`: those are script types the code runner product
/// intentionally executes, not "application binaries" this guard is meant to block.
#[cfg(windows)]
const BLOCKED_WINDOWS_EXTENSIONS: &[&str] = &["exe", "msi", "scr", "com", "pif", "cpl"];

/// Extensions that Windows Explorer / ShellExecute can execute directly as
/// binaries, scripts, shortcuts, or installers. Shared by Windows external
/// launch and cross-platform rename validation so writable documents cannot be
/// turned into launchers or executed externally.
pub(crate) const BLOCKED_LAUNCHER_EXTENSIONS: &[&str] = &[
    "exe",
    "msi",
    "scr",
    "com",
    "pif",
    "cpl",
    "bat",
    "cmd",
    "ps1",
    "psm1",
    "psd1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "hta",
    "lnk",
    "url",
    "jar",
    "msc",
    "reg",
    "inf",
    "msp",
    "mst",
    "appref-ms",
    "gadget",
    "scf",
    "shb",
    "shs",
    "chm",
];

pub(crate) fn is_blocked_launcher_extension(path: &std::path::Path) -> bool {
    let extension = match path.extension().and_then(OsStr::to_str) {
        Some(extension) => extension,
        None => return false,
    };
    BLOCKED_LAUNCHER_EXTENSIONS
        .iter()
        .any(|blocked| extension.eq_ignore_ascii_case(blocked))
}

#[cfg(any(windows, test))]
fn ensure_not_blocked_launcher_extension(path: &std::path::Path) -> AppResult<()> {
    if is_blocked_launcher_extension(path) {
        return Err(app_error(
            codes::EXECUTABLE_FILE_BLOCKED,
            "Executable files cannot be opened",
        ));
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn is_executable_file(path: &std::path::Path) -> bool {
    let extension = match path.extension().and_then(OsStr::to_str) {
        Some(extension) => extension,
        None => return false,
    };
    BLOCKED_WINDOWS_EXTENSIONS
        .iter()
        .any(|blocked| extension.eq_ignore_ascii_case(blocked))
}

#[cfg(unix)]
pub(crate) fn is_executable_file(path: &std::path::Path) -> bool {
    use crate::process::runner;
    use std::os::unix::fs::MetadataExt;
    // On Unix-like systems extension is not a reliable signal; a file that
    // actually carries an executable bit is normally a binary and is refused.
    // Exception: script types the code runner product intentionally executes
    // (.sh/.py/.pl/…) are chmod +x in normal use — blocking them would break
    // run/debug and stop the agent from reading them, so they are treated as
    // openable text files (wps_09 A-1).
    let runner_script = path
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| {
            runner::is_runner_supported_extension(&extension.to_ascii_lowercase())
        });
    if runner_script {
        return false;
    }
    std::fs::metadata(path)
        .map(|metadata| metadata.mode() & 0o111 != 0)
        .unwrap_or(false)
}

pub(crate) fn ensure_file_can_be_opened(path: &std::path::Path) -> AppResult<()> {
    if is_executable_file(path) {
        return Err(app_error(
            codes::EXECUTABLE_FILE_BLOCKED,
            "Executable files cannot be opened",
        ));
    }
    Ok(())
}

pub(crate) fn ensure_file_can_be_launched_externally(path: &std::path::Path) -> AppResult<()> {
    ensure_file_can_be_opened(path)?;
    #[cfg(windows)]
    ensure_not_blocked_launcher_extension(path)?;
    Ok(())
}

pub(crate) fn path_string(path: &std::path::Path) -> AppResult<String> {
    dunce::simplified(path)
        .to_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| app_error(codes::INVALID_PATH, "The path is not valid UTF-8"))
}

/// Identity key used for grant comparison and for hashing indexes/dedup.
///
/// The input MUST already be in canonical form (`std::fs::canonicalize`):
/// grant paths and resolved paths always are, and stored recent/session paths
/// are the string form of canonical grants. No case folding is performed.
/// Folding correctness depends on the semantics of the underlying volume,
/// which cannot be determined from a path: APFS volumes and Windows
/// directories (since the per-directory case-sensitivity flag) may be
/// case-sensitive even on platforms whose default volume is not. Folding on
/// such a volume would make two different files share one key (wps_01 N-2);
/// two paths that name the same file canonicalize to identical bytes on every
/// platform, so the canonical form alone is sufficient.
pub(crate) fn path_key(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

const MAX_SWEEP_ENTRIES: usize = 10_000;

/// Returns `true` only for atomic-write temporary files written by
/// [`crate::files::atomic::write_atomic`]: `.wae.<hyphenated-uuid>.tmp`.
fn is_wae_temp_file_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(".wae.") else {
        return false;
    };
    let Some(uuid) = rest.strip_suffix(".tmp") else {
        return false;
    };
    uuid.len() == 36 && uuid::Uuid::parse_str(uuid).is_ok()
}

fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT covers directory junctions
        // (IO_REPARSE_TAG_MOUNT_POINT) and symlinks; std's is_symlink() is
        // false for junctions, so the attribute bit is required.
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn remove_if_stale_wae_temp_file(entry: &std::fs::DirEntry, cutoff: std::time::SystemTime) {
    let Ok(kind) = entry.file_type() else {
        return;
    };
    if !kind.is_file() || kind.is_symlink() {
        return;
    }
    let name = entry.file_name();
    let Some(name) = name.to_str() else {
        return;
    };
    if !is_wae_temp_file_name(name) {
        return;
    }
    let path = entry.path();
    let is_stale_regular_file = std::fs::symlink_metadata(&path)
        .ok()
        .filter(|meta| meta.is_file() && !is_reparse_point(meta))
        .and_then(|meta| meta.modified().ok())
        .is_some_and(|mtime| mtime <= cutoff);
    if !is_stale_regular_file {
        return;
    }
    match std::fs::remove_file(&path) {
        Ok(()) => log::info!("removed stale temporary file {}", path.display()),
        Err(error) => log::warn!(
            "failed to remove stale temporary file {}: {error}",
            path.display()
        ),
    }
}

/// Remove stale atomic-write temporary files (`.wae.<uuid>.tmp`) directly inside
/// a single already-granted directory without recursing into subdirectories or
/// following symlinks/reparse points. Bounded in entry count so a large folder
/// cannot stall callers.
pub fn sweep_stale_temp_files_in_dir(directory: &std::path::Path, cutoff: std::time::SystemTime) {
    let Ok(dir_meta) = std::fs::symlink_metadata(directory) else {
        return;
    };
    if is_reparse_point(&dir_meta) || !dir_meta.is_dir() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for (visited, entry) in entries.flatten().enumerate() {
        if visited >= MAX_SWEEP_ENTRIES {
            log::warn!(
                "stale temp sweep hit entry cap at {}, stopping early",
                directory.display()
            );
            return;
        }
        remove_if_stale_wae_temp_file(&entry, cutoff);
    }
}

/// Recursively remove atomic-write temporary files (`.wae.<uuid>.tmp`,
/// written dotfile-style by [`crate::files::atomic::write_atomic`]) left over
/// when a previous instance crashed or lost power. Bounded in depth and file
/// count so an unexpectedly huge data tree cannot stall startup (wps_10 B4).
fn sweep_stale_temp_files(root: &std::path::Path, cutoff: std::time::SystemTime) {
    const MAX_DEPTH: u8 = 6;

    let mut visited = 0usize;
    let mut queue = std::collections::VecDeque::from([(root.to_path_buf(), 0_u8)]);
    while let Some((directory, depth)) = queue.pop_front() {
        if visited >= MAX_SWEEP_ENTRIES {
            log::warn!(
                "stale temp sweep hit entry cap at {}, stopping early",
                directory.display()
            );
            return;
        }
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= MAX_SWEEP_ENTRIES {
                log::warn!(
                    "stale temp sweep hit entry cap at {}, stopping early",
                    directory.display()
                );
                return;
            }
            visited += 1;
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                // Never follow a directory symlink/junction out of app_data: a
                // planted reparse point would otherwise let the sweep walk outside
                // its storage root. Depth/entry caps bound runaway recursion as a
                // backstop.
                let is_link = std::fs::symlink_metadata(&path)
                    .map(|meta| is_reparse_point(&meta))
                    .unwrap_or(false);
                if !is_link && depth < MAX_DEPTH {
                    queue.push_back((path, depth + 1));
                }
            } else if kind.is_file() {
                remove_if_stale_wae_temp_file(&entry, cutoff);
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn path_string_hides_safe_windows_verbatim_prefix() {
        assert_eq!(
            path_string(Path::new(r"\\?\C:\workspace\project")).unwrap(),
            r"C:\workspace\project"
        );
    }

    #[test]
    fn path_string_preserves_verbatim_prefix_when_required() {
        assert_eq!(
            path_string(Path::new(r"\\?\C:\workspace\CON")).unwrap(),
            r"\\?\C:\workspace\CON"
        );
    }
}

#[cfg(test)]
mod executable_policy_tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn launcher_blocklist_blocks_scripts_and_shortcuts_case_insensitively() {
        for ext in BLOCKED_LAUNCHER_EXTENSIONS {
            let lower = format!("payload.{ext}");
            let upper = format!("payload.{}", ext.to_ascii_uppercase());
            assert!(
                is_blocked_launcher_extension(Path::new(&lower)),
                "{lower} must be blocked by launcher policy"
            );
            assert!(
                is_blocked_launcher_extension(Path::new(&upper)),
                "{upper} must be blocked by launcher policy"
            );
        }

        for name in [
            "script.bat",
            "script.ps1",
            "script.vbs",
            "script.VbS",
            "app.hta",
            "shortcut.lnk",
            "shortcut.LnK",
            "job.wsf",
            "code.js",
            "bundle.jar",
            "console.msc",
            "import.reg",
        ] {
            let path = Path::new(name);
            assert!(is_blocked_launcher_extension(path), "{name} must match");
            let error = ensure_not_blocked_launcher_extension(path).unwrap_err();
            assert_eq!(error.code, codes::EXECUTABLE_FILE_BLOCKED);
            assert_eq!(error.message_key, "errors.executable-file-blocked");
            #[cfg(windows)]
            {
                let launch_err = ensure_file_can_be_launched_externally(path).unwrap_err();
                assert_eq!(launch_err.code, codes::EXECUTABLE_FILE_BLOCKED);
            }
        }

        for allowed in [
            "report.docx",
            "sheet.xlsx",
            "slides.pptx",
            "manual.pdf",
            "notes.txt",
            "installer.exe.txt",
            "script.vbs.md",
            "README",
        ] {
            let path = Path::new(allowed);
            assert!(
                !is_blocked_launcher_extension(path),
                "{allowed} must not be blocked by launcher policy"
            );
            assert!(ensure_not_blocked_launcher_extension(path).is_ok());
            #[cfg(windows)]
            assert!(ensure_file_can_be_launched_externally(path).is_ok());
        }
    }

    #[test]
    fn editor_open_policy_keeps_allowing_scripts_and_documents() {
        let temp = tempfile::tempdir().unwrap();
        for name in [
            "build.bat",
            "deploy.cmd",
            "run.ps1",
            "open.vbs",
            "report.docx",
            "installer.exe.txt",
        ] {
            let path = temp.path().join(name);
            std::fs::write(&path, b"content").unwrap();
            assert!(
                ensure_file_can_be_opened(&path).is_ok(),
                "{name} must remain openable in the editor"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn executable_policy_is_case_insensitive_and_extension_specific() {
        assert!(is_executable_file(Path::new("installer.exe")));
        assert!(is_executable_file(Path::new("INSTALLER.EXE")));
        assert!(is_executable_file(Path::new("setup.msi")));
        assert!(is_executable_file(Path::new("setup.MSI")));
        assert!(is_executable_file(Path::new("tool.scr")));
        assert!(is_executable_file(Path::new("run.com")));
        assert!(is_executable_file(Path::new("patch.pif")));
        assert!(is_executable_file(Path::new("applet.cpl")));
        // Decoy / double-extension names are allowed.
        assert!(!is_executable_file(Path::new("installer.exe.txt")));
        assert!(!is_executable_file(Path::new("installer.msi.txt")));
        assert!(!is_executable_file(Path::new("notes.txt")));
        // Runner script types are intentionally NOT blocked here.
        assert!(!is_executable_file(Path::new("build.bat")));
        assert!(!is_executable_file(Path::new("deploy.cmd")));
        assert!(!is_executable_file(Path::new("run.ps1")));
        assert!(!is_executable_file(Path::new("open.vbs")));
    }

    #[cfg(windows)]
    #[test]
    fn executable_policy_returns_a_stable_error() {
        let error = ensure_file_can_be_opened(Path::new("tool.ExE")).unwrap_err();
        assert_eq!(error.code, "executable-file-blocked");
        assert_eq!(error.message_key, "errors.executable-file-blocked");
    }

    #[cfg(unix)]
    #[test]
    fn unix_executable_bit_blocks_file_but_plain_file_is_allowed() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("run-me");
        std::fs::write(&executable, b"#!/bin/sh\necho hi\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable_file(&executable));

        let plain = temp.path().join("notes.txt");
        std::fs::write(&plain, b"hello").unwrap();
        std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(!is_executable_file(&plain));

        // A nonexistent path is not blocked here; the caller handles missing-file errors.
        assert!(!is_executable_file(&temp.path().join("missing")));
    }

    #[cfg(unix)]
    #[test]
    fn unix_executable_runner_scripts_are_not_blocked() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        for name in ["run.sh", "script.py", "build.zsh"] {
            let path = temp.path().join(name);
            std::fs::write(&path, b"echo hi\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(!is_executable_file(&path), "{name} must stay openable");
            assert!(ensure_file_can_be_opened(&path).is_ok());
        }
        // A chmod +x extensionless binary is still refused.
        let binary = temp.path().join("program");
        std::fs::write(&binary, b"\x7fELF").unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_executable_file(&binary));
    }
}

#[cfg(test)]
mod temp_sweep_tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    const VALID_UUID: &str = "550e8400-e29b-41d4-a716-446655440000";
    const ALL_HYPHENS: &str = "------------------------------------";

    #[test]
    fn is_wae_temp_file_name_matches_only_strict_wae_uuids() {
        assert!(is_wae_temp_file_name(&format!(".wae.{VALID_UUID}.tmp")));
        assert!(is_wae_temp_file_name(&format!(
            ".wae.{}.tmp",
            uuid::Uuid::new_v4()
        )));

        // Foreign app temp files must never match.
        assert!(!is_wae_temp_file_name(&format!(
            ".otherapp.{VALID_UUID}.tmp"
        )));
        assert!(!is_wae_temp_file_name(&format!(
            ".notes.txt.{VALID_UUID}.tmp"
        )));
        // All-hyphen and invalid UUID tokens must never match.
        assert!(!is_wae_temp_file_name(&format!(".wae.{ALL_HYPHENS}.tmp")));
        assert!(!is_wae_temp_file_name(&format!(
            ".otherapp.{ALL_HYPHENS}.tmp"
        )));
        assert!(!is_wae_temp_file_name(
            ".wae.550e8400-e29b-41d4-a716-44665544000g.tmp"
        ));
        // Non-hyphenated, braced, and URN UUID forms are not produced by atomic.rs.
        assert!(!is_wae_temp_file_name(
            ".wae.550e8400e29b41d4a716446655440000.tmp"
        ));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.{{{VALID_UUID}}}.tmp"
        )));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.urn:uuid:{VALID_UUID}.tmp"
        )));
        // Missing dot prefix, extra segment, or extra suffix must not match.
        assert!(!is_wae_temp_file_name(&format!("wae.{VALID_UUID}.tmp")));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.extra.{VALID_UUID}.tmp"
        )));
        assert!(!is_wae_temp_file_name(&format!(
            ".wae.{VALID_UUID}.tmp.bak"
        )));
    }

    #[test]
    fn sweep_stale_temp_files_removes_only_stale_wae_uuid_files() {
        let temp = tempfile::tempdir().unwrap();
        let nested = temp.path().join("nested");
        std::fs::create_dir(&nested).unwrap();

        let stale_wae = temp.path().join(format!(".wae.{VALID_UUID}.tmp"));
        let stale_nested_wae = nested.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        let foreign_tmp = temp.path().join(format!(".otherapp.{VALID_UUID}.tmp"));
        let nested_foreign_tmp = nested.join(format!(".otherapp.{VALID_UUID}.tmp"));
        let all_hyphens = temp.path().join(format!(".wae.{ALL_HYPHENS}.tmp"));
        let regular_doc = temp.path().join("notes.txt");

        for path in [
            &stale_wae,
            &stale_nested_wae,
            &foreign_tmp,
            &nested_foreign_tmp,
            &all_hyphens,
            &regular_doc,
        ] {
            std::fs::write(path, b"data").unwrap();
        }

        let future_cutoff = SystemTime::now() + Duration::from_secs(60);
        sweep_stale_temp_files(temp.path(), future_cutoff);

        assert!(!stale_wae.exists(), "stale .wae.<uuid>.tmp must be removed");
        assert!(
            !stale_nested_wae.exists(),
            "stale nested .wae.<uuid>.tmp must be removed"
        );
        assert!(
            foreign_tmp.exists(),
            "foreign .otherapp.<uuid>.tmp must never be deleted"
        );
        assert!(
            nested_foreign_tmp.exists(),
            "nested foreign .otherapp.<uuid>.tmp must never be deleted"
        );
        assert!(
            all_hyphens.exists(),
            "all-hyphen temp filename must never be deleted"
        );
        assert!(regular_doc.exists(), "regular files must never be deleted");
    }

    #[test]
    fn sweep_stale_temp_files_preserves_fresh_in_flight_temp_files() {
        let temp = tempfile::tempdir().unwrap();
        let fresh_wae = temp.path().join(format!(".wae.{VALID_UUID}.tmp"));
        std::fs::write(&fresh_wae, b"in-flight").unwrap();

        sweep_stale_temp_files(temp.path(), UNIX_EPOCH);
        assert!(
            fresh_wae.exists(),
            "fresh .wae.<uuid>.tmp newer than cutoff must not be deleted"
        );
    }

    #[test]
    fn sweep_stale_temp_files_in_dir_is_non_recursive_and_strict() {
        let temp = tempfile::tempdir().unwrap();
        let subdir = temp.path().join("subdir");
        std::fs::create_dir(&subdir).unwrap();

        let top_stale_wae = temp.path().join(format!(".wae.{VALID_UUID}.tmp"));
        let top_foreign = temp.path().join(format!(".otherapp.{VALID_UUID}.tmp"));
        let top_hyphens = temp.path().join(format!(".wae.{ALL_HYPHENS}.tmp"));
        let top_doc = temp.path().join("report.docx");
        let sub_stale_wae = subdir.join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));

        for path in [
            &top_stale_wae,
            &top_foreign,
            &top_hyphens,
            &top_doc,
            &sub_stale_wae,
        ] {
            std::fs::write(path, b"data").unwrap();
        }

        // Fresh cutoff preserves everything.
        sweep_stale_temp_files_in_dir(temp.path(), UNIX_EPOCH);
        assert!(
            top_stale_wae.exists(),
            "fresh .wae.<uuid>.tmp must not be deleted"
        );

        // Stale cutoff removes only top-level .wae.<uuid>.tmp.
        let future_cutoff = SystemTime::now() + Duration::from_secs(60);
        sweep_stale_temp_files_in_dir(temp.path(), future_cutoff);

        assert!(
            !top_stale_wae.exists(),
            "stale top-level .wae.<uuid>.tmp must be removed"
        );
        assert!(
            top_foreign.exists(),
            "foreign .otherapp.<uuid>.tmp must never be deleted"
        );
        assert!(
            top_hyphens.exists(),
            "all-hyphen temp filename must never be deleted"
        );
        assert!(top_doc.exists(), "regular document must never be deleted");
        assert!(
            sub_stale_wae.exists(),
            "single-directory sweep must not recurse into subdirectories"
        );
    }

    #[cfg(unix)]
    #[test]
    fn sweep_stale_temp_files_in_dir_never_follows_symlinks() {
        use std::os::unix::fs::symlink;

        let granted = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();

        let outside_secret = outside.path().join("secret.txt");
        std::fs::write(&outside_secret, b"keep-me").unwrap();
        let file_symlink = granted.path().join(format!(".wae.{VALID_UUID}.tmp"));
        symlink(&outside_secret, &file_symlink).unwrap();

        let outside_wae = outside
            .path()
            .join(format!(".wae.{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&outside_wae, b"outside-temp").unwrap();
        let dir_symlink = granted.path().join("linked-dir");
        symlink(outside.path(), &dir_symlink).unwrap();

        let future_cutoff = SystemTime::now() + Duration::from_secs(60);
        sweep_stale_temp_files_in_dir(granted.path(), future_cutoff);
        sweep_stale_temp_files_in_dir(&dir_symlink, future_cutoff);

        assert!(
            file_symlink.symlink_metadata().is_ok(),
            "symlink named .wae.<uuid>.tmp must not be removed"
        );
        assert!(
            outside_secret.exists(),
            "target of symlink must not be touched"
        );
        assert!(
            outside_wae.exists(),
            "sweep_stale_temp_files_in_dir must refuse a symlinked directory"
        );
    }
}
