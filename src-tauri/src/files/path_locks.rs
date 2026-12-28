use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, OnceLock, Weak},
};

/// Serializes overlapping cross-command mutations (text/binary saves, history
/// restores, renames, and deletes) on the same canonical path across disk I/O
/// and `PrepareCache` updates so an earlier operation cannot overwrite or leave
/// stale bytes in the cache after a later operation commits to disk.
///
/// Lock-ordering invariant: always acquire this async mutex before entering
/// `HistoryStore`'s blocking mutex or `PrepareCache`'s synchronous mutex.
/// Never hold a `parking_lot::Mutex` or `std::sync::Mutex` across `.await`.
/// When acquiring locks for two paths simultaneously (such as rename), always
/// use `path_locks_ordered` / `lock_paths_ordered` so locks are acquired in
/// deterministic `path_key` order without deadlocking.
static PATH_LOCKS: OnceLock<parking_lot::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

fn get_or_insert_lock(
    locks: &mut HashMap<String, Weak<tokio::sync::Mutex<()>>>,
    key: String,
) -> Arc<tokio::sync::Mutex<()>> {
    if let Some(existing) = locks.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

pub(crate) fn path_lock(path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let key = super::path_key(path);
    let mut locks = PATH_LOCKS
        .get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
        .lock();
    locks.retain(|_, weak| weak.strong_count() > 0);
    get_or_insert_lock(&mut locks, key)
}

/// Returns the mutexes for `first` and `second` sorted by `path_key` so
/// concurrent two-path operations (e.g. `A -> B` vs `B -> A`) always acquire
/// locks in the same global order. When both paths map to the same `path_key`
/// (e.g. same-path or case-only renames on case-folding keys), returns only a
/// single lock to prevent self-deadlock.
pub(crate) fn path_locks_ordered(
    first: &Path,
    second: &Path,
) -> (
    Arc<tokio::sync::Mutex<()>>,
    Option<Arc<tokio::sync::Mutex<()>>>,
) {
    let first_key = super::path_key(first);
    let second_key = super::path_key(second);
    let mut locks = PATH_LOCKS
        .get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
        .lock();
    locks.retain(|_, weak| weak.strong_count() > 0);
    match first_key.cmp(&second_key) {
        std::cmp::Ordering::Equal => (get_or_insert_lock(&mut locks, first_key), None),
        std::cmp::Ordering::Less => (
            get_or_insert_lock(&mut locks, first_key),
            Some(get_or_insert_lock(&mut locks, second_key)),
        ),
        std::cmp::Ordering::Greater => (
            get_or_insert_lock(&mut locks, second_key),
            Some(get_or_insert_lock(&mut locks, first_key)),
        ),
    }
}

pub(crate) struct OrderedPathGuard {
    _first: tokio::sync::OwnedMutexGuard<()>,
    _second: Option<tokio::sync::OwnedMutexGuard<()>>,
}

pub(crate) async fn lock_paths_ordered(first: &Path, second: &Path) -> OrderedPathGuard {
    let (first_lock, second_lock) = path_locks_ordered(first, second);
    let first_guard = first_lock.lock_owned().await;
    let second_guard = match second_lock {
        Some(lock) => Some(lock.lock_owned().await),
        None => None,
    };
    OrderedPathGuard {
        _first: first_guard,
        _second: second_guard,
    }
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

    #[test]
    fn path_locks_ordered_sorts_by_path_key_and_deduplicates_identical_keys() {
        let path_a = Path::new("/tmp/wae-ordered-lock-a.txt");
        let path_b = Path::new("/tmp/wae-ordered-lock-b.txt");

        let (ab_first, ab_second) = path_locks_ordered(path_a, path_b);
        let (ba_first, ba_second) = path_locks_ordered(path_b, path_a);

        let ab_second = ab_second.expect("distinct paths must return two locks");
        let ba_second = ba_second.expect("distinct paths must return two locks");
        assert!(Arc::ptr_eq(&ab_first, &ba_first));
        assert!(Arc::ptr_eq(&ab_second, &ba_second));
        assert!(!Arc::ptr_eq(&ab_first, &ab_second));

        let (same_first, same_second) = path_locks_ordered(path_a, path_a);
        assert!(Arc::ptr_eq(&same_first, &ab_first));
        assert!(
            same_second.is_none(),
            "identical path keys must return only a single lock to avoid self-deadlock"
        );
    }

    #[tokio::test]
    async fn lock_paths_ordered_concurrent_opposite_directions_does_not_deadlock() {
        use std::time::Duration;

        let path_a = Path::new("/tmp/wae-deadlock-check-a.txt");
        let path_b = Path::new("/tmp/wae-deadlock-check-b.txt");

        tokio::time::timeout(Duration::from_secs(5), async {
            for _ in 0..64 {
                let barrier = Arc::new(tokio::sync::Barrier::new(2));
                let b1 = Arc::clone(&barrier);
                let t1 = tokio::spawn(async move {
                    b1.wait().await;
                    let _guard = lock_paths_ordered(path_a, path_b).await;
                    tokio::task::yield_now().await;
                });
                let b2 = Arc::clone(&barrier);
                let t2 = tokio::spawn(async move {
                    b2.wait().await;
                    let _guard = lock_paths_ordered(path_b, path_a).await;
                    tokio::task::yield_now().await;
                });
                t1.await.unwrap();
                t2.await.unwrap();
            }
        })
        .await
        .expect("ordered dual-path locking must never deadlock");
    }
}
