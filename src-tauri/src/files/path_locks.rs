use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, OnceLock, Weak},
};

/// Serializes overlapping cross-command mutations (binary saves, history
/// restores, and deletes) on the same canonical path across disk I/O and
/// `PrepareCache` updates so an earlier operation cannot overwrite or leave
/// stale bytes in the cache after a later operation commits to disk.
///
/// Lock-ordering invariant: always acquire this async mutex before entering
/// `HistoryStore`'s blocking mutex or `PrepareCache`'s synchronous mutex.
/// Never hold a `parking_lot::Mutex` or `std::sync::Mutex` across `.await`.
static PATH_LOCKS: OnceLock<parking_lot::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

pub(crate) fn path_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = super::path_key(path);
    let mut locks = PATH_LOCKS
        .get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
        .lock();
    locks.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = locks.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_path_shares_mutex_and_prunes_dead_weak_entries() {
        let path_a = Path::new("/tmp/wae-path-lock-test-a.docx");
        let path_b = Path::new("/tmp/wae-path-lock-test-b.docx");

        let lock_a1 = path_lock(path_a);
        let lock_a2 = path_lock(path_a);
        let lock_b = path_lock(path_b);

        assert!(Arc::ptr_eq(&lock_a1, &lock_a2));
        assert!(!Arc::ptr_eq(&lock_a1, &lock_b));

        let dropped_ptr = Arc::as_ptr(&lock_a1) as usize;
        drop(lock_a1);
        drop(lock_a2);

        // Acquiring any lock prunes dead weak entries for path_a.
        let _lock_b2 = path_lock(path_b);
        {
            let locks = PATH_LOCKS
                .get()
                .expect("PATH_LOCKS should be initialized")
                .lock();
            assert!(!locks.contains_key(&crate::files::path_key(path_a)));
        }

        // Re-acquiring path_a creates a fresh mutex.
        let lock_a3 = path_lock(path_a);
        assert_eq!(Arc::strong_count(&lock_a3), 1);
        let _ = dropped_ptr;
    }
}
