use super::*;

pub(super) fn payload_digest(path: &Path) -> AppResult<String> {
    let mut digest = Sha256::new();
    digest.update(b"WAE-PAYLOAD-DIGEST-V1\0");
    let mut budget = CopyBudget::default();
    let mut buffer = vec![0_u8; 64 * 1024];
    digest_payload_tree(path, &mut digest, &mut budget, &mut buffer)?;
    Ok(hex::encode(digest.finalize()))
}

pub(super) fn verify_guardian_payload(state: &HealthState) -> AppResult<()> {
    verify_payload_digest(&state.guardian_path, &state.guardian_digest_sha256).map_err(|error| {
        AppError::denied(format!("Update guardian authentication failed: {error}"))
    })
}

fn digest_payload_tree(
    root: &Path,
    digest: &mut Sha256,
    budget: &mut CopyBudget,
    buffer: &mut [u8],
) -> AppResult<()> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(current) = stack.pop() {
        let metadata = fs::symlink_metadata(&current)?;
        #[cfg(windows)]
        if metadata_is_symlink_or_reparse(&metadata) {
            return Err(AppError::new(
                codes::UPDATE_BACKUP_UNSUPPORTED_ENTRY,
                format!(
                    "Rollback digest refuses a reparse point: {}",
                    current.display()
                ),
            ));
        }
        let relative = current
            .strip_prefix(root)
            .map_err(|_| AppError::denied("Rollback digest path escaped its payload root"))?;
        let relative_bytes = os_str_bytes(relative.as_os_str());
        if metadata.file_type().is_symlink() {
            budget.add(0)?;
            digest_record(digest, b'L', &relative_bytes);
            let target = fs::read_link(&current)?;
            let target_bytes = os_str_bytes(target.as_os_str());
            digest.update((target_bytes.len() as u64).to_le_bytes());
            digest.update(target_bytes);
            continue;
        }
        if metadata.is_dir() {
            budget.add(0)?;
            digest_record(digest, b'D', &relative_bytes);
            digest_metadata_mode(digest, &metadata);
            // Collect child paths and drop ReadDir + all DirEntry handles before
            // sorting and pushing so open directory FDs remain O(1).
            let mut children = {
                let mut entries = Vec::new();
                for entry in fs::read_dir(&current)? {
                    let entry = entry?;
                    entries.push((os_str_bytes(&entry.file_name()), entry.path()));
                }
                entries
            };
            children.sort_by(|left, right| left.0.cmp(&right.0));
            for (_, child_path) in children.into_iter().rev() {
                stack.push(child_path);
            }
            continue;
        }
        if !metadata.is_file() {
            return Err(AppError::new(
                codes::UPDATE_BACKUP_UNSUPPORTED_ENTRY,
                format!("Unsupported rollback digest entry: {}", current.display()),
            ));
        }
        budget.add(metadata.len())?;
        digest_record(digest, b'F', &relative_bytes);
        digest_metadata_mode(digest, &metadata);
        digest.update(metadata.len().to_le_bytes());
        let mut file = fs::File::open(&current)?;
        let mut read_total = 0_u64;
        loop {
            let read = file.read(buffer)?;
            if read == 0 {
                break;
            }
            read_total = read_total.saturating_add(read as u64);
            if read_total > metadata.len() || read_total > MAX_BACKUP_BYTES {
                return Err(AppError::new(
                    codes::UPDATE_BACKUP_CHANGED,
                    "Rollback payload changed while it was being authenticated",
                ));
            }
            digest.update(&buffer[..read]);
        }
        if read_total != metadata.len() {
            return Err(AppError::new(
                codes::UPDATE_BACKUP_CHANGED,
                "Rollback payload changed while it was being authenticated",
            ));
        }
    }
    Ok(())
}

fn digest_record(digest: &mut Sha256, kind: u8, path: &[u8]) {
    digest.update([kind]);
    digest.update((path.len() as u64).to_le_bytes());
    digest.update(path);
}

#[cfg(unix)]
fn digest_metadata_mode(digest: &mut Sha256, metadata: &fs::Metadata) {
    use std::os::unix::fs::PermissionsExt;
    digest.update((metadata.permissions().mode() & 0o7777).to_le_bytes());
}

#[cfg(not(unix))]
fn digest_metadata_mode(digest: &mut Sha256, metadata: &fs::Metadata) {
    digest.update([u8::from(metadata.permissions().readonly())]);
}

#[cfg(unix)]
fn os_str_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    value.as_bytes().to_vec()
}

#[cfg(windows)]
fn os_str_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;
    value
        .encode_wide()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>()
}

#[cfg(not(any(unix, windows)))]
fn os_str_bytes(value: &OsStr) -> Vec<u8> {
    value.to_string_lossy().as_bytes().to_vec()
}

enum CopyStep {
    Visit {
        source: PathBuf,
        destination: PathBuf,
    },
    SetPermissions {
        destination: PathBuf,
        permissions: fs::Permissions,
    },
}

pub(super) fn copy_path(
    source: &Path,
    destination: &Path,
    budget: &mut CopyBudget,
) -> AppResult<()> {
    let mut stack = vec![CopyStep::Visit {
        source: source.to_path_buf(),
        destination: destination.to_path_buf(),
    }];
    while let Some(step) = stack.pop() {
        match step {
            CopyStep::SetPermissions {
                destination,
                permissions,
            } => {
                fs::set_permissions(&destination, permissions)?;
            }
            CopyStep::Visit {
                source,
                destination,
            } => {
                let metadata = fs::symlink_metadata(&source)?;
                #[cfg(windows)]
                if metadata_is_symlink_or_reparse(&metadata) {
                    return Err(AppError::new(
                        codes::UPDATE_BACKUP_UNSUPPORTED_ENTRY,
                        format!(
                            "Windows rollback backup refuses a reparse point: {}",
                            source.display()
                        ),
                    ));
                }
                if metadata.file_type().is_symlink() {
                    budget.add(0)?;
                    let target = fs::read_link(&source)?;
                    if let Some(parent) = destination.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    create_symlink(&target, &destination, source.is_dir())?;
                    continue;
                }
                if metadata.is_dir() {
                    budget.add(0)?;
                    fs::create_dir_all(&destination)?;
                    // Restore directory permissions in post-order after all children
                    // are copied so read-only source directories do not block writes.
                    stack.push(CopyStep::SetPermissions {
                        destination: destination.clone(),
                        permissions: metadata.permissions(),
                    });
                    // Collect child paths and drop ReadDir + DirEntry handles
                    // immediately so open directory FDs remain O(1).
                    let children = {
                        let mut entries = Vec::new();
                        for entry in fs::read_dir(&source)? {
                            let entry = entry?;
                            entries.push((entry.path(), destination.join(entry.file_name())));
                        }
                        entries
                    };
                    for (child_source, child_destination) in children.into_iter().rev() {
                        stack.push(CopyStep::Visit {
                            source: child_source,
                            destination: child_destination,
                        });
                    }
                    continue;
                }
                if !metadata.is_file() {
                    return Err(AppError::new(
                        codes::UPDATE_BACKUP_UNSUPPORTED_ENTRY,
                        format!("Unsupported installed payload entry: {}", source.display()),
                    ));
                }
                budget.add(metadata.len())?;
                if let Some(parent) = destination.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(&source, &destination)?;
                fs::set_permissions(&destination, metadata.permissions())?;
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn create_symlink(target: &Path, destination: &Path, _directory: bool) -> AppResult<()> {
    std::os::unix::fs::symlink(target, destination).map_err(Into::into)
}

#[cfg(windows)]
fn create_symlink(target: &Path, destination: &Path, directory: bool) -> AppResult<()> {
    if directory {
        std::os::windows::fs::symlink_dir(target, destination).map_err(Into::into)
    } else {
        std::os::windows::fs::symlink_file(target, destination).map_err(Into::into)
    }
}

#[cfg(not(any(unix, windows)))]
fn create_symlink(_target: &Path, _destination: &Path, _directory: bool) -> AppResult<()> {
    Err(AppError::unsupported("symbolic-link rollback backup"))
}

pub(super) fn backup_cleanup_target(backup_path: &Path) -> &Path {
    if backup_path.file_name() == Some(OsStr::new("payload")) {
        backup_path
            .parent()
            .filter(|parent| {
                !parent.as_os_str().is_empty() && parent.file_name() != Some(OsStr::new("backups"))
            })
            .unwrap_or(backup_path)
    } else {
        backup_path
    }
}

pub(super) fn remove_path(path: &Path) -> AppResult<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata_is_symlink_or_reparse(&metadata) && metadata.is_dir() => {
            fs::remove_dir(path)?
        }
        Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(path)?,
        Ok(_) => fs::remove_file(path)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

/// Best-effort cleanup that records its cause (wps_10 D1). Dozens of
/// `remove_path_logged(..)` sites previously made failed guardian/rollback
/// cleanups invisible; a missing path is still a silent no-op.
pub(super) fn remove_path_logged(path: &Path) {
    if let Err(error) = remove_path(path) {
        log::warn!(
            "update-health cleanup failed for {}: {error}",
            path.display()
        );
    }
}

pub(super) fn verify_restore_permissions(target: &Path) -> AppResult<()> {
    use std::io::Write;

    let parent = target
        .parent()
        .ok_or_else(|| AppError::invalid("Installed payload has no parent directory"))?;
    let probe = parent.join(format!(
        ".wae-update-write-probe-{}",
        Uuid::new_v4().simple()
    ));
    let result = (|| -> AppResult<()> {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&probe)
            .map_err(|error| {
                AppError::new(
                    codes::UPDATE_ROLLBACK_PERMISSION_DENIED,
                    format!(
                        "Cannot prepare rollback beside {}: {error}",
                        target.display()
                    ),
                )
            })?;
        file.write_all(b"WAE2")?;
        file.sync_all()?;
        Ok(())
    })();
    // wps_10 D1: a leftover write probe is harmless but worth a debug trace.
    if let Err(error) = fs::remove_file(&probe) {
        log::debug!(
            "could not remove rollback write probe {}: {error}",
            probe.display()
        );
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference_payload_digest_iterative(root: &Path) -> String {
        let mut digest = Sha256::new();
        digest.update(b"WAE-PAYLOAD-DIGEST-V1\0");

        let mut stack = vec![root.to_path_buf()];
        while let Some(path) = stack.pop() {
            let metadata = fs::symlink_metadata(&path).unwrap();
            let relative = path.strip_prefix(root).unwrap();
            let relative_bytes = os_str_bytes(relative.as_os_str());
            if metadata.is_dir() {
                digest_record(&mut digest, b'D', &relative_bytes);
                digest_metadata_mode(&mut digest, &metadata);
                let mut entries = fs::read_dir(&path)
                    .unwrap()
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap();
                entries.sort_by(|left, right| {
                    os_str_bytes(&left.file_name()).cmp(&os_str_bytes(&right.file_name()))
                });
                for entry in entries.into_iter().rev() {
                    stack.push(entry.path());
                }
            } else {
                let bytes = fs::read(&path).unwrap();
                digest_record(&mut digest, b'F', &relative_bytes);
                digest_metadata_mode(&mut digest, &metadata);
                digest.update(metadata.len().to_le_bytes());
                digest.update(&bytes);
            }
        }
        hex::encode(digest.finalize())
    }

    #[test]
    fn payload_digest_handles_25_level_nested_tree_on_1mib_stack_with_exact_parity() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("payload");
        fs::create_dir(&root).unwrap();

        // Write a >64 KiB file followed lexicographically by a smaller file so
        // the shared heap buffer is exercised across multi-chunk and short reads.
        fs::write(root.join("a-large.bin"), vec![0xA5_u8; 70 * 1024 + 13]).unwrap();
        fs::write(root.join("b-small.bin"), b"small-payload").unwrap();

        let mut current = root.clone();
        for depth in 0..25 {
            current = current.join(format!("level-{depth:02}"));
            fs::create_dir(&current).unwrap();
        }
        fs::write(current.join("leaf.txt"), b"deep-leaf-payload").unwrap();

        let expected = reference_payload_digest_iterative(&root);
        let root_for_thread = root.clone();
        let actual = thread::Builder::new()
            .name("payload-digest-1mib-stack".to_owned())
            .stack_size(1024 * 1024)
            .spawn(move || payload_digest(&root_for_thread))
            .unwrap()
            .join()
            .expect("payload_digest thread should not overflow 1 MiB stack")
            .unwrap();

        assert_eq!(actual, expected);
    }

    #[test]
    fn copy_path_and_payload_digest_handle_deep_nested_tree_on_512kib_stack() {
        // Keep the full path under Linux PATH_MAX (4096 bytes) while exceeding
        // both typical FD soft limits (e.g. 256) and recursive stack depth.
        #[cfg(unix)]
        const DEPTH: usize = 1500;
        #[cfg(not(unix))]
        const DEPTH: usize = 60;

        let temp = tempfile::tempdir().unwrap();
        let src_root = temp.path().join("s");
        let dst_root = temp.path().join("d");
        fs::create_dir(&src_root).unwrap();

        let mut current = src_root.clone();
        for _ in 0..DEPTH {
            current = current.join("a");
            fs::create_dir(&current).unwrap();
        }
        fs::write(current.join("leaf.txt"), b"deep-iterative-payload").unwrap();

        let src_for_thread = src_root.clone();
        let dst_for_thread = dst_root.clone();
        let (src_digest, dst_digest) = thread::Builder::new()
            .name("payload-deep-512kib-stack".to_owned())
            .stack_size(512 * 1024)
            .spawn(move || -> AppResult<(String, String)> {
                let mut budget = CopyBudget::default();
                copy_path(&src_for_thread, &dst_for_thread, &mut budget)?;
                let src_digest = payload_digest(&src_for_thread)?;
                let dst_digest = payload_digest(&dst_for_thread)?;
                Ok((src_digest, dst_digest))
            })
            .unwrap()
            .join()
            .expect("copy_path and payload_digest should not overflow 512 KiB stack")
            .unwrap();

        assert_eq!(src_digest, dst_digest);
    }

    #[test]
    fn copy_path_copies_readonly_directory_contents_and_restores_permissions() {
        let temp = tempfile::tempdir().unwrap();
        let src_root = temp.path().join("src");
        let src_nested = src_root.join("nested");
        let dst_root = temp.path().join("dst");
        let dst_nested = dst_root.join("nested");
        fs::create_dir_all(&src_nested).unwrap();
        fs::write(src_root.join("top.txt"), b"top-level").unwrap();
        fs::write(src_nested.join("inner.txt"), b"inner-level").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&src_nested, fs::Permissions::from_mode(0o555)).unwrap();
            fs::set_permissions(&src_root, fs::Permissions::from_mode(0o555)).unwrap();
        }
        #[cfg(not(unix))]
        {
            for dir in [&src_nested, &src_root] {
                let mut perms = fs::metadata(dir).unwrap().permissions();
                perms.set_readonly(true);
                fs::set_permissions(dir, perms).unwrap();
            }
        }

        let mut budget = CopyBudget::default();
        let copy_result = copy_path(&src_root, &dst_root, &mut budget);

        // Verify before restoring writable permissions for TempDir cleanup.
        let check_result = copy_result.and_then(|()| {
            assert_eq!(fs::read(dst_root.join("top.txt")).unwrap(), b"top-level");
            assert_eq!(
                fs::read(dst_nested.join("inner.txt")).unwrap(),
                b"inner-level"
            );

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    fs::metadata(&dst_root).unwrap().permissions().mode() & 0o777,
                    0o555
                );
                assert_eq!(
                    fs::metadata(&dst_nested).unwrap().permissions().mode() & 0o777,
                    0o555
                );
            }
            #[cfg(not(unix))]
            {
                assert!(fs::metadata(&dst_root).unwrap().permissions().readonly());
                assert!(fs::metadata(&dst_nested).unwrap().permissions().readonly());
            }

            let src_digest = payload_digest(&src_root)?;
            let dst_digest = payload_digest(&dst_root)?;
            assert_eq!(src_digest, dst_digest);
            Ok(())
        });

        // Restore writable permissions so tempfile::TempDir cleanup succeeds for non-root users.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for dir in [&src_root, &src_nested, &dst_root, &dst_nested] {
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o755));
            }
        }
        #[cfg(not(unix))]
        {
            for dir in [&src_root, &src_nested, &dst_root, &dst_nested] {
                if let Ok(meta) = fs::metadata(dir) {
                    let mut perms = meta.permissions();
                    #[allow(clippy::permissions_set_readonly_false)]
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(dir, perms);
                }
            }
        }

        check_result.unwrap();
    }
}
