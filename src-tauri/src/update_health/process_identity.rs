use super::*;

pub(super) fn validate_process_identity(identity: &ProcessIdentity) -> AppResult<()> {
    if !valid_process_id(identity.pid)
        || !identity.executable_path.is_absolute()
        || identity.started_marker.is_empty()
        || identity.started_marker.len() > 256
    {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Updater process identity is invalid",
        ));
    }
    Ok(())
}

pub(super) fn valid_process_id(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        i32::try_from(pid).is_ok()
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(super) fn current_process_identity() -> AppResult<ProcessIdentity> {
    query_process_identity(std::process::id())
}

pub(super) fn wait_for_process_identity(pid: u32) -> AppResult<ProcessIdentity> {
    if !valid_process_id(pid) {
        return Err(AppError::new(
            codes::INVALID_DATA,
            "Guardian returned an invalid process identifier",
        ));
    }
    let mut last_error = None;
    let mut previous = None;
    for _ in 0..80 {
        match query_process_identity(pid) {
            Ok(identity) if previous.as_ref() == Some(&identity) => return Ok(identity),
            Ok(identity) => previous = Some(identity),
            Err(error) => last_error = Some(error),
        }
        thread::sleep(Duration::from_millis(25));
    }
    Err(last_error.unwrap_or_else(|| {
        AppError::new(
            codes::UPDATE_HEALTH_GUARDIAN_FAILED,
            "Cannot identify the update health guardian process",
        )
    }))
}

pub(super) fn is_same_process(expected: &ProcessIdentity) -> bool {
    valid_process_id(expected.pid)
        && query_process_identity(expected.pid).is_ok_and(|actual| actual == *expected)
}

#[cfg(any(test, windows, target_os = "linux"))]
pub(super) fn recursive_process_descendants(
    root_pid: u32,
    links: &[ProcessLink],
) -> Vec<ProcessDescendant> {
    let mut children = BTreeMap::<u32, BTreeSet<u32>>::new();
    for link in links {
        if valid_process_id(link.pid)
            && valid_process_id(link.parent_pid)
            && link.pid != link.parent_pid
        {
            children
                .entry(link.parent_pid)
                .or_default()
                .insert(link.pid);
        }
    }
    let mut visited = BTreeSet::from([root_pid]);
    let mut queue = VecDeque::from([(root_pid, 0_usize)]);
    let mut descendants = Vec::new();
    while let Some((parent_pid, parent_depth)) = queue.pop_front() {
        let Some(direct_children) = children.get(&parent_pid) else {
            continue;
        };
        for &pid in direct_children {
            if !visited.insert(pid) || descendants.len() >= MAX_PROCESS_TREE_PROCESSES {
                continue;
            }
            let depth = parent_depth.saturating_add(1);
            descendants.push(ProcessDescendant {
                pid,
                parent_pid,
                depth,
            });
            queue.push_back((pid, depth));
        }
    }
    descendants
}

#[cfg(any(test, windows))]
pub(super) fn process_tree_edge_is_possible(
    parent_pid: u32,
    parent_started: u64,
    child_parent_pid: u32,
    child_started: u64,
) -> bool {
    valid_process_id(parent_pid) && parent_pid == child_parent_pid && child_started > parent_started
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn validate_linux_boot_id(value: &str) -> AppResult<&str> {
    let valid = value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        });
    if valid {
        Ok(value)
    } else {
        Err(AppError::new(
            codes::INVALID_DATA,
            "Linux boot identity is malformed",
        ))
    }
}
