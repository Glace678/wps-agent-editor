use super::*;

pub(super) fn payload_digest(path: &Path) -> AppResult<String> {
    let mut digest = Sha256::new();
    digest.update(b"WAE-PAYLOAD-DIGEST-V1\0");
    let mut budget = CopyBudget::default();
    let mut buffer = vec![0_u8; 64 * 1024];
    digest_payload_entry(path, path, &mut digest, &mut budget, &mut buffer)?;
    Ok(hex::encode(digest.finalize()))
}

pub(super) fn verify_guardian_payload(state: &HealthState) -> AppResult<()> {
    verify_payload_digest(&state.guardian_path, &state.guardian_digest_sha256).map_err(|error| {
        AppError::denied(format!("Update guardian authentication failed: {error}"))
    })
}

fn digest_payload_entry(
    root: &Path,
    path: &Path,
    digest: &mut Sha256,
    budget: &mut CopyBudget,
    buffer: &mut [u8],
) -> AppResult<()> {
    let metadata = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    if metadata_is_symlink_or_reparse(&metadata) {
        return Err(AppError::new(
            codes::UPDATE_BACKUP_UNSUPPORTED_ENTRY,
            format!(
                "Rollback digest refuses a reparse point: {}",
                path.display()
            ),
        ));
    }
    let relative = path
        .strip_prefix(root)
        .map_err(|_| AppError::denied("Rollback digest path escaped its payload root"))?;
    let relative_bytes = os_str_bytes(relative.as_os_str());
    if metadata.file_type().is_symlink() {
        budget.add(0)?;
        digest_record(digest, b'L', &relative_bytes);
        let target = fs::read_link(path)?;
        let target_bytes = os_str_bytes(target.as_os_str());
        digest.update((target_bytes.len() as u64).to_le_bytes());
        digest.update(target_bytes);
        return Ok(());
    }
    if metadata.is_dir() {
        budget.add(0)?;
        digest_record(digest, b'D', &relative_bytes);
        digest_metadata_mode(digest, &metadata);
        let mut entries = fs::read_dir(path)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_cached_key(|entry| os_str_bytes(&entry.file_name()));
        for entry in entries {
            digest_payload_entry(root, &entry.path(), digest, budget, buffer)?;
        }
        return Ok(());
    }
    if !metadata.is_file() {
        return Err(AppError::new(
            codes::UPDATE_BACKUP_UNSUPPORTED_ENTRY,
            format!("Unsupported rollback digest entry: {}", path.display()),
        ));
    }
    budget.add(metadata.len())?;
    digest_record(digest, b'F', &relative_bytes);
    digest_metadata_mode(digest, &metadata);
    digest.update(metadata.len().to_le_bytes());
    let mut file = fs::File::open(path)?;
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

pub(super) fn copy_path(
    source: &Path,
    destination: &Path,
    budget: &mut CopyBudget,
) -> AppResult<()> {
    let metadata = fs::symlink_metadata(source)?;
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
        let target = fs::read_link(source)?;
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        create_symlink(&target, destination, source.is_dir())?;
        return Ok(());
    }
    if metadata.is_dir() {
        budget.add(0)?;
        fs::create_dir_all(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_path(&entry.path(), &destination.join(entry.file_name()), budget)?;
        }
        fs::set_permissions(destination, metadata.permissions())?;
        return Ok(());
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
    fs::copy(source, destination)?;
    fs::set_permissions(destination, metadata.permissions())?;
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
            .filter(|parent| !parent.as_os_str().is_empty())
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
}
