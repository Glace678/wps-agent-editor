use std::{
    collections::VecDeque,
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::error::{codes, AppResult};

use super::{
    access::AccessRegistry,
    app_error,
    models::{FileEntry, FileOperationResult, FileStatInfo},
    path_string,
};

const SUPPORTED_EXTENSIONS: &[&str] = &[
    "docx",
    "doc",
    "xlsx",
    "xls",
    "pptx",
    "ppt",
    "pdf",
    "txt",
    "md",
    "markdown",
    "csv",
    "odt",
    "ods",
    "log",
    "c",
    "h",
    "cc",
    "cpp",
    "cxx",
    "hh",
    "hpp",
    "hxx",
    "ipp",
    "tpp",
    "inl",
    "cu",
    "cuh",
    "m",
    "mm",
    "cs",
    "fs",
    "fsx",
    "vb",
    "java",
    "kt",
    "kts",
    "scala",
    "groovy",
    "ts",
    "tsx",
    "mts",
    "cts",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "pyw",
    "pyi",
    "go",
    "rs",
    "swift",
    "dart",
    "rb",
    "php",
    "pl",
    "pm",
    "lua",
    "r",
    "jl",
    "ex",
    "exs",
    "clj",
    "cljs",
    "coffee",
    "sol",
    "pas",
    "asm",
    "s",
    "sql",
    "mysql",
    "pgsql",
    "graphql",
    "gql",
    "html",
    "htm",
    "xhtml",
    "vue",
    "svelte",
    "css",
    "scss",
    "sass",
    "less",
    "json",
    "jsonc",
    "xml",
    "svg",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "properties",
    "proto",
    "tf",
    "hcl",
    "dockerfile",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "bat",
    "cmd",
    "tcl",
    "sv",
    "svh",
    "wgsl",
];

const SPECIAL_FILE_NAMES: &[&str] = &[
    "dockerfile",
    "makefile",
    "cmakelists.txt",
    "jenkinsfile",
    "rakefile",
    "gemfile",
    "podfile",
];

/// Hard cap on entries returned (and granted) from a single directory listing,
/// so enumerating an enormous directory cannot mint unbounded child grants.
const MAX_LIST_DIRECTORY_ENTRIES: usize = 2000;

pub fn list_directory(
    owner: &str,
    parent_grant_id: &str,
    path: &Path,
    access: &AccessRegistry,
) -> AppResult<Vec<FileEntry>> {
    let mut output = Vec::new();
    let entries = std::fs::read_dir(path)?;
    for entry in entries.flatten() {
        if output.len() >= MAX_LIST_DIRECTORY_ENTRIES {
            break;
        }
        if entry
            .file_type()
            .map(|kind| kind.is_symlink())
            .unwrap_or(true)
        {
            continue;
        }
        let entry_path = entry.path();
        let Ok(metadata) = std::fs::metadata(&entry_path) else {
            continue;
        };
        if !metadata.is_dir() && !is_supported(&entry_path) {
            continue;
        }
        let granted = match access.grant_child(owner, parent_grant_id, path, &entry_path) {
            Ok(granted) => granted,
            Err(_) => continue,
        };
        output.push(to_entry(entry_path, metadata, granted.grant_id)?);
    }
    output.sort_by(|left, right| {
        right
            .is_directory
            .cmp(&left.is_directory)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    Ok(output)
}

pub fn search_files(
    owner: &str,
    parent_grant_id: &str,
    root: &Path,
    query: &str,
    access: &AccessRegistry,
) -> AppResult<Vec<FileEntry>> {
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        return Ok(Vec::new());
    }

    let mut output = Vec::new();
    let mut queue = VecDeque::from([(root.to_path_buf(), 0_u8)]);
    while let Some((directory, depth)) = queue.pop_front() {
        if output.len() >= 100 || depth > 4 {
            break;
        }
        let Ok(entries) = std::fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            if output.len() >= 100 {
                break;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry
                .file_type()
                .map(|kind| kind.is_symlink())
                .unwrap_or(true)
            {
                continue;
            }
            let Ok(metadata) = std::fs::metadata(&path) else {
                continue;
            };
            if metadata.is_dir() {
                if depth < 4 && !name.starts_with('.') && name != "node_modules" {
                    queue.push_back((path, depth + 1));
                }
            } else if name.to_lowercase().contains(&query) && is_supported(&path) {
                if let Ok(granted) = access.grant_child(owner, parent_grant_id, root, &path) {
                    output.push(to_entry(path, metadata, granted.grant_id)?);
                }
            }
        }
    }
    Ok(output)
}

pub fn stat_file(path: &Path) -> AppResult<FileStatInfo> {
    let extension = extension(path);
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(FileStatInfo {
            exists: metadata.is_file(),
            size: metadata.len(),
            modified_at: system_time_ms(metadata.modified().ok()),
            created_at: system_time_ms(
                metadata.created().ok().or_else(|| metadata.modified().ok()),
            ),
            extension,
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(FileStatInfo {
            exists: false,
            size: 0,
            modified_at: 0,
            created_at: 0,
            extension,
        }),
        Err(error) => Err(error.into()),
    }
}

/// Renaming must not turn a writable document into a launcher. This check is
/// independent of the native open policy (which allows editing existing scripts).
fn ensure_rename_destination(source: &Path, target: &Path) -> AppResult<()> {
    let blocked = || {
        app_error(
            codes::EXECUTABLE_FILE_BLOCKED,
            "Cannot rename a document into an executable",
        )
    };
    if source != target && super::is_blocked_launcher_extension(target) {
        return Err(blocked());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let extension = target
            .extension()
            .and_then(OsStr::to_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !crate::process::runner::is_runner_supported_extension(&extension)
            && std::fs::metadata(source)?.permissions().mode() & 0o111 != 0
        {
            return Err(blocked());
        }
    }
    super::ensure_file_can_be_opened(target)
}

pub fn rename_file(
    path: &Path,
    new_name: &str,
) -> AppResult<(FileOperationResult, Option<PathBuf>)> {
    let trimmed = new_name.trim();
    if !valid_file_name(trimmed) {
        return Ok((FileOperationResult::failure("invalid-name"), None));
    }
    if !path.is_file() {
        return Ok((FileOperationResult::failure("not-found"), None));
    }
    let target = path
        .parent()
        .ok_or_else(|| app_error(codes::INVALID_PATH, "The file has no parent directory"))?
        .join(trimmed);
    ensure_rename_destination(path, &target)?;
    if target == path {
        return Ok((
            FileOperationResult {
                success: true,
                error_code: None,
                path: Some(path_string(path)?),
                grant_id: None,
                recent: None,
            },
            Some(path.to_path_buf()),
        ));
    }
    if let Ok(target_meta) = std::fs::symlink_metadata(&target) {
        if !is_case_only_rename(path, &target, &target_meta) {
            return Ok((FileOperationResult::failure("name-exists"), None));
        }
    }
    match std::fs::rename(path, &target) {
        Ok(()) => Ok((
            FileOperationResult {
                success: true,
                error_code: None,
                path: Some(path_string(&target)?),
                grant_id: None,
                recent: None,
            },
            Some(target),
        )),
        Err(_) => Ok((FileOperationResult::failure("failed"), None)),
    }
}

pub fn trash_file(path: &Path) -> AppResult<FileOperationResult> {
    if !path.exists() {
        return Ok(FileOperationResult {
            success: true,
            error_code: None,
            path: None,
            grant_id: None,
            recent: None,
        });
    }
    if !path.is_file() {
        return Ok(FileOperationResult::failure("failed"));
    }
    match trash::delete(path) {
        Ok(()) => Ok(FileOperationResult {
            success: true,
            error_code: None,
            path: None,
            grant_id: None,
            recent: None,
        }),
        Err(_) => Ok(FileOperationResult::failure("failed")),
    }
}

#[cfg(any(windows, test))]
fn build_windows_explorer_select_arg(path: &Path) -> AppResult<String> {
    let simplified = path_string(path)?;
    if simplified.chars().any(|ch| ch == '"' || ch.is_control()) {
        return Err(app_error(
            codes::INVALID_PATH,
            "The path contains characters that cannot be passed to explorer.exe",
        ));
    }
    Ok(format!("/select,\"{simplified}\""))
}

pub fn show_in_folder(path: &Path) -> AppResult<()> {
    if !path.exists() {
        return Err(app_error(codes::NOT_FOUND, "The file no longer exists"));
    }
    #[cfg(target_os = "windows")]
    let command = {
        use std::os::windows::process::CommandExt;
        let select_arg = build_windows_explorer_select_arg(path)?;
        let mut command = Command::new("explorer.exe");
        // explorer.exe /select fails to highlight files given as `\\?\` verbatim paths
        // and splits unquoted paths on commas, so pass a pre-quoted raw argument.
        command.raw_arg(select_arg);
        command
    };
    #[cfg(target_os = "macos")]
    let command = {
        let mut command = Command::new("open");
        command.arg("-R").arg(path);
        command
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let command = {
        let mut command = Command::new("xdg-open");
        command.arg(path.parent().unwrap_or(path));
        command
    };
    launch_desktop_command(command).map_err(|error| {
        app_error(
            codes::OPEN_FAILED,
            format!("Failed to reveal the file: {error}"),
        )
    })
}

/// Report launch errors to the caller; do not keep it waiting while a GUI is open.
pub(crate) fn launch_desktop_command(mut command: Command) -> std::io::Result<()> {
    let (started, result) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("desktop-child".into())
        .spawn(move || match command.spawn() {
            Ok(mut child) => {
                if started.send(Ok(())).is_err() {
                    log::debug!("Desktop launch caller already closed");
                }
                if let Err(error) = child.wait() {
                    log::warn!("Failed to reap desktop process: {error}");
                }
            }
            Err(error) => {
                if let Err(undelivered) = started.send(Err(error)) {
                    log::debug!("Desktop launch failed after caller closed: {undelivered}");
                }
            }
        })?;
    result.recv().map_err(std::io::Error::other)?
}

fn to_entry(path: PathBuf, metadata: std::fs::Metadata, grant_id: String) -> AppResult<FileEntry> {
    Ok(FileEntry {
        name: path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        path: path_string(&path)?,
        grant_id,
        is_directory: metadata.is_dir(),
        size: metadata.len(),
        modified_at: system_time_ms(metadata.modified().ok()),
        extension: if metadata.is_dir() {
            String::new()
        } else {
            extension(&path)
        },
    })
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(OsStr::to_str)
        .map(|extension| format!(".{}", extension.to_lowercase()))
        .unwrap_or_default()
}

fn is_supported(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_lowercase();
    if SPECIAL_FILE_NAMES.contains(&name.as_str()) || name == ".env" || name.starts_with(".env.") {
        return true;
    }
    path.extension()
        .and_then(OsStr::to_str)
        .map(|extension| SUPPORTED_EXTENSIONS.contains(&extension.to_lowercase().as_str()))
        .unwrap_or(false)
}

#[cfg(windows)]
fn is_case_only_rename(path: &Path, target: &Path, _target_meta: &std::fs::Metadata) -> bool {
    path.to_string_lossy().to_lowercase() == target.to_string_lossy().to_lowercase()
}

#[cfg(target_os = "macos")]
fn is_case_only_rename(path: &Path, target: &Path, target_meta: &std::fs::Metadata) -> bool {
    if path.to_string_lossy().to_lowercase() != target.to_string_lossy().to_lowercase() {
        return false;
    }
    is_same_inode(path, target_meta)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn is_case_only_rename(_path: &Path, _target: &Path, _target_meta: &std::fs::Metadata) -> bool {
    false
}

#[cfg(all(unix, any(target_os = "macos", test)))]
fn is_same_inode(path: &Path, target_meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;

    std::fs::symlink_metadata(path)
        .map(|source_meta| {
            source_meta.dev() == target_meta.dev() && source_meta.ino() == target_meta.ino()
        })
        .unwrap_or(false)
}

fn valid_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.ends_with('.')
        && !name.ends_with(' ')
        && !name
            .chars()
            .any(|character| character.is_control() || "\\/:*?\"<>|".contains(character))
        && !matches!(
            name.split('.')
                .next()
                .unwrap_or_default()
                .to_uppercase()
                .as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
}

fn system_time_ms(time: Option<SystemTime>) -> u64 {
    time.and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().try_into().unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod rename_tests {
    use super::*;

    #[test]
    fn rename_policy_preserves_original_while_rejecting_a_blocked_name() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("notes.txt");
        std::fs::write(&original, "notes").unwrap();
        let error = rename_file(&original, "notes.EXE").unwrap_err();
        assert_eq!(error.code, codes::EXECUTABLE_FILE_BLOCKED);
        assert_eq!(std::fs::read_to_string(&original).unwrap(), "notes");
        assert!(!dir.path().join("notes.EXE").exists());
    }

    #[cfg(unix)]
    #[test]
    fn rename_rejects_collision_with_broken_symlink() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("source.txt");
        let broken_link = dir.path().join("target.txt");
        std::fs::write(&original, "keep-me").unwrap();
        symlink(dir.path().join("does-not-exist.txt"), &broken_link).unwrap();
        assert!(!broken_link.exists());
        assert!(std::fs::symlink_metadata(&broken_link).is_ok());

        let (result, renamed_path) = rename_file(&original, "target.txt").unwrap();
        assert!(!result.success);
        assert_eq!(result.error_code, Some("name-exists"));
        assert!(renamed_path.is_none());
        assert_eq!(std::fs::read_to_string(&original).unwrap(), "keep-me");
        assert!(std::fs::symlink_metadata(&broken_link)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn is_same_inode_distinguishes_same_file_from_distinct_entries() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("Notes.txt");
        let second = dir.path().join("other.txt");
        let broken = dir.path().join("broken.txt");
        std::fs::write(&first, "first").unwrap();
        std::fs::write(&second, "second").unwrap();
        symlink(dir.path().join("missing.txt"), &broken).unwrap();

        let first_meta = std::fs::symlink_metadata(&first).unwrap();
        let second_meta = std::fs::symlink_metadata(&second).unwrap();
        let broken_meta = std::fs::symlink_metadata(&broken).unwrap();

        assert!(is_same_inode(&first, &first_meta));
        assert!(!is_same_inode(&first, &second_meta));
        assert!(!is_same_inode(&first, &broken_meta));
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    #[test]
    fn rename_rejects_case_only_collision_with_distinct_file_on_linux() {
        let dir = tempfile::tempdir().unwrap();
        let upper = dir.path().join("Notes.txt");
        let lower = dir.path().join("notes.txt");
        std::fs::write(&upper, "upper").unwrap();
        std::fs::write(&lower, "lower").unwrap();

        let (result, renamed_path) = rename_file(&upper, "notes.txt").unwrap();
        assert!(!result.success);
        assert_eq!(result.error_code, Some("name-exists"));
        assert!(renamed_path.is_none());
        assert_eq!(std::fs::read_to_string(&upper).unwrap(), "upper");
        assert_eq!(std::fs::read_to_string(&lower).unwrap(), "lower");
    }

    #[test]
    fn rename_allows_case_only_rename_without_collision() {
        let dir = tempfile::tempdir().unwrap();
        let upper = dir.path().join("Notes.txt");
        std::fs::write(&upper, "hello").unwrap();

        let (result, renamed_path) = rename_file(&upper, "notes.txt").unwrap();
        assert!(result.success);
        assert_eq!(result.error_code, None);
        let expected = dir.path().join("notes.txt");
        assert_eq!(renamed_path.as_deref(), Some(expected.as_path()));
        assert_eq!(std::fs::read_to_string(&expected).unwrap(), "hello");
    }

    #[test]
    fn valid_file_name_rejects_control_characters_and_oversized_names() {
        assert!(!valid_file_name("bad\0name.txt"));
        assert!(!valid_file_name("bad\x01name.txt"));
        assert!(!valid_file_name("bad\x1fname.txt"));
        assert!(!valid_file_name("bad\x7fname.txt"));
        assert!(!valid_file_name("bad\nname.txt"));
        assert!(!valid_file_name("bad\rname.txt"));
        assert!(!valid_file_name("bad\tname.txt"));

        let max_len = format!("{}.txt", "a".repeat(251));
        assert_eq!(max_len.len(), 255);
        assert!(valid_file_name(&max_len));

        let too_long_256 = format!("{}.txt", "a".repeat(252));
        assert_eq!(too_long_256.len(), 256);
        assert!(!valid_file_name(&too_long_256));

        let too_long_300 = format!("{}.txt", "a".repeat(296));
        assert_eq!(too_long_300.len(), 300);
        assert!(!valid_file_name(&too_long_300));

        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("notes.txt");
        std::fs::write(&original, "notes").unwrap();

        let (ctrl_result, ctrl_path) = rename_file(&original, "bad\0name.txt").unwrap();
        assert!(!ctrl_result.success);
        assert_eq!(ctrl_result.error_code, Some("invalid-name"));
        assert!(ctrl_path.is_none());

        let (len_result, len_path) = rename_file(&original, &too_long_300).unwrap();
        assert!(!len_result.success);
        assert_eq!(len_result.error_code, Some("invalid-name"));
        assert!(len_path.is_none());
        assert_eq!(std::fs::read_to_string(&original).unwrap(), "notes");
    }

    #[test]
    fn valid_file_name_preserves_valid_unicode_filenames() {
        assert!(valid_file_name("会议纪要.docx"));
        assert!(valid_file_name("résumé-2026.md"));
        assert!(valid_file_name("日本語ファイル.txt"));
        assert!(valid_file_name("🚀 notes.md"));

        // 85 CJK chars * 3 bytes = 255 bytes (allowed); 86 * 3 = 258 bytes (rejected)
        let unicode_255 = "文".repeat(85);
        assert_eq!(unicode_255.len(), 255);
        assert!(valid_file_name(&unicode_255));

        let unicode_258 = "文".repeat(86);
        assert_eq!(unicode_258.len(), 258);
        assert!(!valid_file_name(&unicode_258));
    }

    #[test]
    fn rename_policy_blocks_all_launcher_extensions_and_preserves_source() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("notes.txt");
        std::fs::write(&original, "notes").unwrap();

        for blocked_name in [
            "notes.vbs",
            "notes.VbS",
            "notes.hta",
            "notes.lnk",
            "notes.LnK",
            "notes.ps1",
            "notes.js",
            "notes.wsf",
            "notes.jar",
            "notes.msc",
            "notes.reg",
        ] {
            let error = rename_file(&original, blocked_name).unwrap_err();
            assert_eq!(
                error.code,
                codes::EXECUTABLE_FILE_BLOCKED,
                "renaming to {blocked_name} must be blocked"
            );
            assert_eq!(std::fs::read_to_string(&original).unwrap(), "notes");
            assert!(
                !dir.path().join(blocked_name).exists(),
                "blocked target {blocked_name} must not be created"
            );
        }
    }

    #[test]
    fn windows_explorer_select_arg_quotes_commas_and_rejects_unsafe_chars() {
        let comma_path = Path::new(r"C:\dir\a,b.txt");
        assert_eq!(
            build_windows_explorer_select_arg(comma_path).unwrap(),
            r#"/select,"C:\dir\a,b.txt""#
        );

        let quote_err =
            build_windows_explorer_select_arg(Path::new(r#"C:\dir\a"b.txt"#)).unwrap_err();
        assert_eq!(quote_err.code, codes::INVALID_PATH);

        let control_err =
            build_windows_explorer_select_arg(Path::new("C:\\dir\\a\nb.txt")).unwrap_err();
        assert_eq!(control_err.code, codes::INVALID_PATH);
    }
}
