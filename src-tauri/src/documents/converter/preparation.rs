use super::*;
use parking_lot::Mutex;
use std::{collections::HashMap, future::Future};
use tokio::sync::watch;

type InFlightResult = Option<AppResult<CachedPreparedDocument>>;
type InFlightPrepareMap = HashMap<PrepareCacheKey, watch::Receiver<InFlightResult>>;

pub(super) fn prepare_cache() -> &'static Mutex<PrepareCache> {
    static CACHE: OnceLock<Mutex<PrepareCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(PrepareCache::default()))
}

fn in_flight_prepares() -> &'static Mutex<InFlightPrepareMap> {
    static IN_FLIGHT: OnceLock<Mutex<InFlightPrepareMap>> = OnceLock::new();
    IN_FLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Evicts all `PrepareCache` entries associated with `path` across every
/// `DocumentKind` (`Word`, `Presentation`, `Spreadsheet`).
pub fn evict_prepare_cache_path(path: &Path) {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut guard = prepare_cache().lock();
    guard.evict_path_all_kinds(&canonical);
    if canonical != path {
        guard.evict_path_all_kinds(path);
    }
}

pub fn clear_prepare_cache() {
    prepare_cache().lock().clear();
}

#[cfg(test)]
static IN_FLIGHT_FOLLOWER_COUNT: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

#[cfg(test)]
pub(super) fn in_flight_follower_count() -> usize {
    IN_FLIGHT_FOLLOWER_COUNT.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(test)]
pub(crate) fn global_cache_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(test)]
pub(crate) fn prepare_cache_stats() -> (usize, usize) {
    let guard = prepare_cache().lock();
    (guard.entries.len(), guard.total_bytes)
}

#[cfg(test)]
pub(crate) fn prepare_cache_contains_path(path: &Path) -> bool {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let canonical_key = crate::files::path_key(&canonical);
    let raw_key = crate::files::path_key(path);
    let guard = prepare_cache().lock();
    guard.entries.iter().any(|(key, _)| {
        let entry_key = crate::files::path_key(&key.path);
        entry_key == canonical_key || entry_key == raw_key
    })
}

#[cfg(test)]
pub(crate) fn cached_bytes_for_path(path: &Path) -> usize {
    let raw_key = crate::files::path_key(path);
    let canonical = std::fs::canonicalize(path).ok();
    let canonical_key = canonical.as_deref().map(crate::files::path_key);
    let guard = prepare_cache().lock();
    guard
        .entries
        .iter()
        .filter(|(k, _)| {
            let entry_key = crate::files::path_key(&k.path);
            entry_key == raw_key || canonical_key.as_deref() == Some(entry_key.as_str())
        })
        .map(|(_, v)| v.byte_len())
        .sum()
}

struct InFlightPrepareGuard {
    key: PrepareCacheKey,
    tx: Option<watch::Sender<InFlightResult>>,
    epoch_snapshot: PrepareCacheEpochSnapshot,
}

impl InFlightPrepareGuard {
    /// Updates `prepare_cache` while holding `in_flight_prepares` (enforcing
    /// the strict `in_flight_prepares -> prepare_cache` lock order documented
    /// in `acquire_singleflight_slot`), then removes this key from the
    /// in-flight map and delivers the result to any waiting followers outside
    /// all locks. When `result` is `Ok(doc)` and `doc` is not cached, checks
    /// `tx.receiver_count()` after removing `self.key` under the in-flight lock
    /// so uncacheable single-caller loads stay `PreparedPayload::Owned` with
    /// zero `Arc::from` copy.
    fn finish(
        mut self,
        result: AppResult<CachedPreparedDocument>,
        cache_if_ok: Option<PrepareCacheKey>,
    ) -> AppResult<CachedPreparedDocument> {
        enum FinishState {
            Cacheable(CachedPreparedDocument),
            Uncacheable {
                doc: CachedPreparedDocument,
                evict_stale: bool,
            },
            Error(AppError),
        }

        let (state, cache_key_for_insert) = match result {
            Ok(doc) => {
                let budget = PrepareCacheBudget::for_tier(current_memory_tier());
                let cacheable = cache_if_ok.is_some() && budget.can_cache_entry(doc.byte_len());
                if cacheable {
                    (FinishState::Cacheable(doc.into_shared()), cache_if_ok)
                } else {
                    (
                        FinishState::Uncacheable {
                            doc,
                            evict_stale: cache_if_ok.is_some(),
                        },
                        None,
                    )
                }
            }
            Err(error) => (FinishState::Error(error), None),
        };

        let mut map = in_flight_prepares().lock();
        match &state {
            FinishState::Cacheable(shared) => {
                if let Some(cache_key) = cache_key_for_insert {
                    let mut cache = prepare_cache().lock();
                    if cache.matches_epoch(&cache_key.path, self.epoch_snapshot) {
                        cache.insert(cache_key, shared.clone());
                    }
                }
            }
            FinishState::Uncacheable {
                evict_stale: true, ..
            } => {
                prepare_cache()
                    .lock()
                    .evict_path(self.key.kind, &self.key.path);
            }
            FinishState::Uncacheable {
                evict_stale: false, ..
            }
            | FinishState::Error(_) => {}
        }
        map.remove(&self.key);
        let tx = self.tx.take();
        let has_followers = tx
            .as_ref()
            .is_some_and(|sender| sender.receiver_count() > 0);
        drop(map);

        match state {
            FinishState::Cacheable(shared) => {
                if has_followers {
                    if let Some(sender) = tx {
                        sender.send_replace(Some(Ok(shared.clone())));
                    }
                }
                Ok(shared)
            }
            FinishState::Uncacheable { doc, .. } => {
                if has_followers {
                    let shared = doc.into_shared();
                    if let Some(sender) = tx {
                        sender.send_replace(Some(Ok(shared.clone())));
                    }
                    Ok(shared)
                } else {
                    Ok(doc)
                }
            }
            FinishState::Error(error) => {
                if has_followers {
                    if let Some(sender) = tx {
                        sender.send_replace(Some(Err(error.clone())));
                    }
                }
                Err(error)
            }
        }
    }
}

impl Drop for InFlightPrepareGuard {
    fn drop(&mut self) {
        let Some(tx) = self.tx.take() else {
            return;
        };
        {
            let mut map = in_flight_prepares().lock();
            map.remove(&self.key);
        }
        drop(tx);
    }
}

enum SingleflightSlot {
    Hit(CachedPreparedDocument),
    Follower(watch::Receiver<InFlightResult>),
    Leader(InFlightPrepareGuard),
}

fn acquire_singleflight_slot(key: &PrepareCacheKey) -> SingleflightSlot {
    {
        let mut guard = prepare_cache().lock();
        if let Some(hit) = guard.get(key) {
            return SingleflightSlot::Hit(hit);
        }
    }

    let mut map = in_flight_prepares().lock();
    if let Some(rx) = map.get(key) {
        return SingleflightSlot::Follower(rx.clone());
    }

    // Re-check PrepareCache while holding the in-flight lock (strict lock order:
    // in_flight_prepares -> prepare_cache) to close the window between a leader's
    // cache insert and in-flight removal, and snapshot the invalidation epochs.
    let epoch_snapshot = {
        let mut guard = prepare_cache().lock();
        if let Some(hit) = guard.get(key) {
            return SingleflightSlot::Hit(hit);
        }
        guard.epoch_snapshot(&key.path)
    };

    let (tx, rx) = watch::channel(None);
    map.insert(key.clone(), rx);
    SingleflightSlot::Leader(InFlightPrepareGuard {
        key: key.clone(),
        tx: Some(tx),
        epoch_snapshot,
    })
}

pub(super) async fn prepare_cached<F, Fut>(
    kind: DocumentKind,
    path: &Path,
    work: F,
) -> AppResult<CachedPreparedDocument>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<CachedPreparedDocument>>,
{
    let Some(cache_key) = prepare_cache_key(kind, path).await else {
        return work().await;
    };

    let guard = loop {
        match acquire_singleflight_slot(&cache_key) {
            SingleflightSlot::Hit(hit) => return Ok(hit),
            SingleflightSlot::Follower(mut rx) => {
                #[cfg(test)]
                struct FollowerCountGuard;
                #[cfg(test)]
                impl Drop for FollowerCountGuard {
                    fn drop(&mut self) {
                        IN_FLIGHT_FOLLOWER_COUNT.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    }
                }
                #[cfg(test)]
                let _follower_guard = {
                    IN_FLIGHT_FOLLOWER_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    FollowerCountGuard
                };
                match rx.wait_for(Option::is_some).await {
                    Ok(value) => {
                        if let Some(result) = value.as_ref() {
                            return result.clone();
                        }
                    }
                    Err(_) => continue,
                }
            }
            SingleflightSlot::Leader(guard) => break guard,
        }
    };

    let result = work().await;
    let cache_if_ok = if result.is_ok() {
        // Re-verify file metadata after read/conversion so concurrent edits
        // never poison PrepareCache under the pre-read (len, modified_nanos) key.
        let post_key = prepare_cache_key(kind, path).await;
        if post_key.as_ref() == Some(&cache_key) {
            Some(cache_key)
        } else {
            None
        }
    } else {
        None
    };
    guard.finish(result, cache_if_ok)
}

pub(super) async fn prepare_cache_key(kind: DocumentKind, path: &Path) -> Option<PrepareCacheKey> {
    let metadata = tokio::fs::metadata(path).await.ok()?;
    if !metadata.is_file() {
        return None;
    }
    let modified = metadata.modified().ok()?;
    let modified_nanos = match modified.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i128,
        Err(err) => -(err.duration().as_nanos() as i128),
    };
    let canonical = tokio::fs::canonicalize(path)
        .await
        .unwrap_or_else(|_| path.to_path_buf());
    Some(PrepareCacheKey {
        kind,
        path: canonical,
        len: metadata.len(),
        modified_nanos,
    })
}

pub(super) async fn normalize_word(data: Vec<u8>) -> AppResult<word::WordNormalization> {
    tokio::task::spawn_blocking(move || word::normalize_package(data))
        .await
        .map_err(|error| AppError::internal(format!("Word normalizer task failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Barrier,
    };

    fn test_key(name: &str, len: u64, modified_nanos: i128) -> PrepareCacheKey {
        PrepareCacheKey {
            kind: DocumentKind::Spreadsheet,
            path: PathBuf::from(format!("/tmp/wae-prep-test-{name}.xlsx")),
            len,
            modified_nanos,
        }
    }

    #[test]
    fn finish_publishes_cache_before_releasing_inflight_slot() {
        let _cache_guard = global_cache_test_lock().blocking_lock();

        // Part 1: Deterministic lock-boundary invariant check.
        // While prepare_cache is locked, finish() must not have removed the key
        // from in_flight_prepares before publishing into prepare_cache.
        let key = test_key("boundary-invariant", 64, 1);
        evict_prepare_cache_path(&key.path);

        let guard = match acquire_singleflight_slot(&key) {
            SingleflightSlot::Leader(guard) => guard,
            _ => panic!("first caller must acquire Leader slot"),
        };

        let barrier = Arc::new(Barrier::new(2));
        let barrier_t1 = Arc::clone(&barrier);
        let key_t1 = key.clone();
        let handle = std::thread::spawn(move || {
            barrier_t1.wait();
            guard.finish(
                Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                    vec![0xAB; 64],
                ))),
                Some(key_t1),
            )
        });

        let mut removed_before_cache_insert = false;
        {
            let cache_guard = prepare_cache().lock();
            barrier.wait();
            let deadline = std::time::Instant::now() + Duration::from_millis(25);
            while std::time::Instant::now() < deadline {
                if let Some(map) = in_flight_prepares().try_lock() {
                    if !map.contains_key(&key) {
                        removed_before_cache_insert = true;
                        break;
                    }
                }
                std::thread::sleep(Duration::from_micros(200));
            }
            drop(cache_guard);
        }

        handle.join().unwrap().unwrap();
        assert!(
            !removed_before_cache_insert,
            "in_flight_prepares key was removed before prepare_cache insert completed"
        );

        match acquire_singleflight_slot(&key) {
            SingleflightSlot::Hit(CachedPreparedDocument::Spreadsheet(bytes)) => {
                assert_eq!(bytes.as_ref(), &[0xAB; 64]);
            }
            SingleflightSlot::Leader(_) => {
                panic!("expected SingleflightSlot::Hit after finish, got duplicate Leader")
            }
            SingleflightSlot::Follower(_) => {
                panic!("expected SingleflightSlot::Hit after finish, got Follower")
            }
            _ => panic!("expected spreadsheet cache hit"),
        }
        evict_prepare_cache_path(&key.path);

        // Part 2: Two-thread barrier race test across iterations confirming
        // Thread 2 never becomes a duplicate Leader and total_work_invocations == 1.
        for iter in 0..32 {
            let race_key = test_key(&format!("barrier-race-{iter}"), 128, iter as i128 + 1);
            evict_prepare_cache_path(&race_key.path);

            let total_work_invocations = Arc::new(AtomicUsize::new(0));
            let guard = match acquire_singleflight_slot(&race_key) {
                SingleflightSlot::Leader(guard) => {
                    total_work_invocations.fetch_add(1, Ordering::SeqCst);
                    guard
                }
                _ => panic!("Thread 1 must acquire Leader slot"),
            };

            let race_barrier = Arc::new(Barrier::new(2));
            let b1 = Arc::clone(&race_barrier);
            let k1 = race_key.clone();
            let t1 = std::thread::spawn(move || {
                b1.wait();
                guard
                    .finish(
                        Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                            vec![0xCD; 128],
                        ))),
                        Some(k1),
                    )
                    .unwrap();
            });

            let b2 = Arc::clone(&race_barrier);
            let k2 = race_key.clone();
            let work_t2 = Arc::clone(&total_work_invocations);
            let t2 = std::thread::spawn(move || {
                b2.wait();
                match acquire_singleflight_slot(&k2) {
                    SingleflightSlot::Hit(CachedPreparedDocument::Spreadsheet(bytes)) => {
                        assert_eq!(bytes.as_ref(), &[0xCD; 128]);
                    }
                    SingleflightSlot::Follower(rx) => {
                        let deadline = std::time::Instant::now() + Duration::from_secs(2);
                        loop {
                            if let Some(res) = rx.borrow().as_ref() {
                                match res.as_ref().unwrap() {
                                    CachedPreparedDocument::Spreadsheet(bytes) => {
                                        assert_eq!(bytes.as_ref(), &[0xCD; 128]);
                                    }
                                    _ => panic!("expected spreadsheet result"),
                                }
                                break;
                            }
                            assert!(
                                std::time::Instant::now() < deadline,
                                "follower timed out waiting for leader result"
                            );
                            std::thread::yield_now();
                        }
                    }
                    SingleflightSlot::Leader(_) => {
                        work_t2.fetch_add(1, Ordering::SeqCst);
                        panic!("Thread 2 became a duplicate Leader during finish cache gap");
                    }
                    _ => panic!("expected spreadsheet payload"),
                }
            });

            t1.join().unwrap();
            t2.join().unwrap();
            assert_eq!(total_work_invocations.load(Ordering::SeqCst), 1);
            evict_prepare_cache_path(&race_key.path);
        }
    }

    #[test]
    fn finish_preserves_owned_payload_for_uncacheable_single_caller() {
        let _cache_guard = global_cache_test_lock().blocking_lock();
        let budget = PrepareCacheBudget::for_tier(current_memory_tier());
        let stale_key = test_key("uncacheable-owned", 32, 1);
        evict_prepare_cache_path(&stale_key.path);

        // Seed a stale small entry for the same path to confirm oversized finish evicts it.
        prepare_cache().lock().insert(
            stale_key.clone(),
            CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(Arc::from(vec![1u8; 32]))),
        );
        assert!(prepare_cache_contains_path(&stale_key.path));

        let huge_len = budget.max_entry_bytes + 1;
        let huge_key = test_key("uncacheable-owned", huge_len as u64, 2);
        let guard = match acquire_singleflight_slot(&huge_key) {
            SingleflightSlot::Leader(guard) => guard,
            _ => panic!("expected Leader slot for oversized key"),
        };

        let huge_vec = vec![0x5Au8; huge_len];
        let original_ptr = huge_vec.as_ptr();
        let result = guard
            .finish(
                Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                    huge_vec,
                ))),
                Some(huge_key.clone()),
            )
            .unwrap();

        match result {
            CachedPreparedDocument::Spreadsheet(payload) => {
                assert!(
                    payload.is_owned(),
                    "uncacheable single-caller payload must remain PreparedPayload::Owned"
                );
                assert_eq!(
                    payload.as_slice().as_ptr(),
                    original_ptr,
                    "uncacheable single-caller payload must not incur an Arc::from copy"
                );
            }
            _ => panic!("expected spreadsheet payload"),
        }

        assert!(
            !prepare_cache_contains_path(&huge_key.path),
            "oversized finish must evict stale cache entries for the same path"
        );
        assert!(
            !in_flight_prepares().lock().contains_key(&huge_key),
            "in-flight entry must be removed after finish"
        );
    }

    #[test]
    fn finish_broadcasts_error_and_clears_inflight_entry() {
        let _cache_guard = global_cache_test_lock().blocking_lock();
        let key = test_key("error-broadcast", 64, 1);
        evict_prepare_cache_path(&key.path);

        let guard = match acquire_singleflight_slot(&key) {
            SingleflightSlot::Leader(guard) => guard,
            _ => panic!("first caller must acquire Leader slot"),
        };
        let rx = match acquire_singleflight_slot(&key) {
            SingleflightSlot::Follower(rx) => rx,
            _ => panic!("second caller must join as Follower"),
        };

        let err = guard
            .finish(Err(AppError::internal("simulated prepare failure")), None)
            .err()
            .expect("finish must return the error");
        assert_eq!(err.code, codes::INTERNAL);

        let follower_result = rx
            .borrow()
            .clone()
            .expect("follower must receive error notification");
        let follower_err = follower_result.err().expect("follower must see Err");
        assert_eq!(follower_err.code, codes::INTERNAL);

        assert!(
            !in_flight_prepares().lock().contains_key(&key),
            "in-flight entry must be removed on error"
        );

        // Subsequent caller must be able to acquire Leader and retry.
        match acquire_singleflight_slot(&key) {
            SingleflightSlot::Leader(retry_guard) => {
                let recovered = retry_guard
                    .finish(
                        Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                            vec![0x77; 64],
                        ))),
                        Some(key.clone()),
                    )
                    .unwrap();
                match recovered {
                    CachedPreparedDocument::Spreadsheet(bytes) => {
                        assert_eq!(bytes.as_ref(), &[0x77; 64]);
                    }
                    _ => panic!("expected spreadsheet payload"),
                }
            }
            _ => panic!("subsequent caller after error must acquire Leader slot"),
        }
        evict_prepare_cache_path(&key.path);
    }

    #[test]
    fn concurrent_acquire_and_finish_stress_has_no_deadlock() {
        let _cache_guard = global_cache_test_lock().blocking_lock();
        let keys: Vec<PrepareCacheKey> = (0..4)
            .map(|i| test_key(&format!("stress-{i}"), 64, i as i128 + 1))
            .collect();
        for key in &keys {
            evict_prepare_cache_path(&key.path);
        }

        let thread_count = 8;
        let barrier = Arc::new(Barrier::new(thread_count));
        let mut handles = Vec::with_capacity(thread_count);

        for tid in 0..thread_count {
            let keys = keys.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for iter in 0..100 {
                    let key = &keys[(tid + iter) % keys.len()];
                    match acquire_singleflight_slot(key) {
                        SingleflightSlot::Hit(_) => {}
                        SingleflightSlot::Follower(rx) => {
                            let deadline = std::time::Instant::now() + Duration::from_secs(5);
                            while rx.borrow().is_none() {
                                assert!(
                                    std::time::Instant::now() < deadline,
                                    "stress test follower timed out (possible deadlock)"
                                );
                                std::thread::yield_now();
                            }
                        }
                        SingleflightSlot::Leader(guard) => {
                            if iter % 7 == 0 {
                                let _ = guard.finish(Err(AppError::internal("transient")), None);
                            } else {
                                let _ = guard.finish(
                                    Ok(CachedPreparedDocument::Spreadsheet(
                                        PreparedPayload::Owned(vec![(iter & 0xFF) as u8; 64]),
                                    )),
                                    Some(key.clone()),
                                );
                            }
                        }
                    }
                    if iter % 5 == 0 {
                        evict_prepare_cache_path(&key.path);
                    }
                }
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }

        let map = in_flight_prepares().lock();
        for key in &keys {
            assert!(
                !map.contains_key(key),
                "in-flight map must not leak keys after stress test"
            );
        }
        drop(map);
        for key in &keys {
            evict_prepare_cache_path(&key.path);
        }
    }

    #[test]
    fn guard_drop_removes_inflight_entry_before_closing_sender() {
        let _cache_guard = global_cache_test_lock().blocking_lock();
        let key = test_key("drop-before-remove", 64, 1);
        evict_prepare_cache_path(&key.path);

        let guard = match acquire_singleflight_slot(&key) {
            SingleflightSlot::Leader(guard) => guard,
            _ => panic!("first caller must acquire Leader slot"),
        };
        let rx = match acquire_singleflight_slot(&key) {
            SingleflightSlot::Follower(rx) => rx,
            _ => panic!("second caller must join as Follower"),
        };

        let barrier = Arc::new(Barrier::new(2));
        let barrier_drop = Arc::clone(&barrier);
        let drop_handle = std::thread::spawn(move || {
            barrier_drop.wait();
            drop(guard);
        });

        let mut sender_closed_while_map_locked = false;
        {
            let map_guard = in_flight_prepares().lock();
            barrier.wait();
            let deadline = std::time::Instant::now() + Duration::from_millis(25);
            while std::time::Instant::now() < deadline {
                if rx.has_changed().is_err() {
                    sender_closed_while_map_locked = true;
                    break;
                }
                std::thread::sleep(Duration::from_micros(200));
            }
            assert!(
                map_guard.contains_key(&key),
                "key must remain present while in_flight_prepares lock is held"
            );
            drop(map_guard);
        }

        drop_handle.join().unwrap();
        assert!(
            !sender_closed_while_map_locked,
            "watch::Sender must not be dropped before self.key is removed from in_flight_prepares"
        );
        assert!(
            !in_flight_prepares().lock().contains_key(&key),
            "in_flight_prepares must be cleared immediately when leader guard drops"
        );
        assert!(
            rx.has_changed().is_err(),
            "follower receiver must observe closed channel after guard drop completes"
        );

        // Next caller must immediately acquire Leader without seeing a stale Receiver.
        match acquire_singleflight_slot(&key) {
            SingleflightSlot::Leader(new_guard) => {
                let completed = new_guard
                    .finish(
                        Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                            vec![0x55; 64],
                        ))),
                        Some(key.clone()),
                    )
                    .unwrap();
                match completed {
                    CachedPreparedDocument::Spreadsheet(bytes) => {
                        assert_eq!(bytes.as_ref(), &[0x55; 64]);
                    }
                    _ => panic!("expected spreadsheet payload"),
                }
            }
            _ => panic!("follower re-entry after leader drop must acquire Leader slot"),
        }
        evict_prepare_cache_path(&key.path);
    }

    #[tokio::test]
    async fn dropped_leader_allows_waiting_follower_to_take_over_and_complete() {
        let _cache_guard = global_cache_test_lock().lock().await;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("leader-cancel-takeover.xlsx");
        let payload = vec![0x42u8; 128];
        tokio::fs::write(&path, &payload).await.unwrap();
        evict_prepare_cache_path(&path);

        let leader_started = Arc::new(tokio::sync::Notify::new());
        let leader_started_tx = Arc::clone(&leader_started);
        let leader_path = path.clone();
        let leader_task = tokio::spawn(async move {
            prepare_cached(
                DocumentKind::Spreadsheet,
                &leader_path,
                move || async move {
                    leader_started_tx.notify_one();
                    std::future::pending::<AppResult<CachedPreparedDocument>>().await
                },
            )
            .await
        });

        leader_started.notified().await;

        let follower_work_calls = Arc::new(AtomicUsize::new(0));
        let follower_work_calls_inner = Arc::clone(&follower_work_calls);
        let follower_path = path.clone();
        let expected_payload = payload.clone();
        let follower_task = tokio::spawn(async move {
            prepare_cached(
                DocumentKind::Spreadsheet,
                &follower_path,
                move || async move {
                    follower_work_calls_inner.fetch_add(1, Ordering::SeqCst);
                    Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                        expected_payload,
                    )))
                },
            )
            .await
        });

        let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
        while in_flight_follower_count() == 0 {
            assert!(
                std::time::Instant::now() < wait_deadline,
                "timed out waiting for follower to join in-flight leader"
            );
            tokio::task::yield_now().await;
        }

        // Cancel the leader task so InFlightPrepareGuard::drop runs without finish().
        leader_task.abort();
        let _ = leader_task.await;

        let follower_result = tokio::time::timeout(Duration::from_secs(2), follower_task)
            .await
            .expect("follower must not livelock after leader cancellation")
            .unwrap()
            .unwrap();
        match follower_result {
            CachedPreparedDocument::Spreadsheet(bytes) => {
                assert_eq!(bytes.as_ref(), payload.as_slice());
            }
            _ => panic!("expected spreadsheet payload"),
        }
        assert_eq!(
            follower_work_calls.load(Ordering::SeqCst),
            1,
            "follower must take over as new leader and execute prepare work once"
        );
        assert!(
            in_flight_prepares().lock().is_empty(),
            "in_flight_prepares must be empty after follower completes preparation"
        );
        evict_prepare_cache_path(&path);
    }
}
