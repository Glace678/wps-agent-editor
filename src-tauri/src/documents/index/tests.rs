use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio::sync::Barrier;

use crate::{
    agents::runtime::AgentRuntime,
    commands::documents::{save_binary_with_grant, save_text_with_grant},
    documents::{
        index::{
            evict_document_index_for_path,
            store::{
                EditorVersionState, DISK_CACHE_SUBDIR, MAX_DISK_ENTRY_BYTES, MAX_DISK_TOTAL_BYTES,
            },
            DocVersionKey, DocumentFormat, DocumentIndex, DocumentIndexService, IndexAccessContext,
            IndexError, IndexErrorCode, IndexSearchQuery, IndexSliceRequest, IndexedNode,
            NodeLocator, StableNodeRef, WordBlockKind,
        },
        memory_tier::{IndexCacheBudget, MemoryTier},
    },
    files::{
        access::{AccessRegistry, GrantSource},
        models::GrantedPath,
        path_key, FileServices,
    },
    state::AppState,
};

fn sample_word_nodes(text: &str) -> Vec<IndexedNode> {
    vec![IndexedNode {
        node_key: "w:h1:0".to_owned(),
        title: "Overview".to_owned(),
        text: text.to_owned(),
        locator: NodeLocator::Word {
            node_id: Some("node-overview".to_owned()),
            heading_path: vec!["Chapter 1".to_owned(), "Overview".to_owned()],
            block_kind: WordBlockKind::Paragraph,
            occurrence: 0,
            context_hash: "ctx-abc123".to_owned(),
            fallback_block_index: 1,
        },
    }]
}

fn sample_pdf_nodes(text: &str) -> Vec<IndexedNode> {
    vec![IndexedNode {
        node_key: "pdf:p1:0".to_owned(),
        title: "Page 1".to_owned(),
        text: text.to_owned(),
        locator: NodeLocator::Pdf {
            page: 1,
            outline_path: vec!["Summary".to_owned()],
            match_index: Some(0),
            bbox: Some([12.0, 24.5, 300.0, 48.0]),
        },
    }]
}

fn sample_excel_nodes(text: &str) -> Vec<IndexedNode> {
    vec![IndexedNode {
        node_key: "xlsx:Sheet1:A1:C3".to_owned(),
        title: "Sheet1!A1:C3".to_owned(),
        text: text.to_owned(),
        locator: NodeLocator::Excel {
            sheet: "Sheet1".to_owned(),
            range_a1: "A1:C3".to_owned(),
            header_hash: Some("hdr-999".to_owned()),
        },
    }]
}

fn write_test_file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let path = dir.join(name);
    fs::write(&path, bytes).expect("write test fixture");
    path
}

fn grant_read_write(access: &AccessRegistry, owner: &str, path: &Path) -> GrantedPath {
    access
        .grant_existing(owner, path, true, GrantSource::CurrentDocument)
        .expect("grant test fixture")
}

#[tokio::test]
async fn rejects_missing_cross_window_and_revoked_grants_with_unauthorized() {
    let temp = tempfile::tempdir().unwrap();
    let doc_path = write_test_file(temp.path(), "contract.docx", b"word-v1");
    let access = AccessRegistry::default();
    let granted = grant_read_write(&access, "win-a", &doc_path);
    let service = DocumentIndexService::new(
        temp.path().join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Medium),
    );

    let built = service
        .build_or_load(
            &access,
            "win-a",
            &granted.path,
            &granted.grant_id,
            DocumentFormat::Word,
            |_path, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("Quarterly revenue analysis"),
                ))
            },
        )
        .await
        .expect("authorized build should succeed");

    // 1. Empty / missing grant_id -> UNAUTHORIZED
    let missing_err = service
        .search(
            &access,
            &IndexAccessContext {
                owner: "win-a",
                path: &granted.path,
                grant_id: "",
                expected_version: Some(&built.doc_version),
            },
            &IndexSearchQuery {
                query: "revenue".to_owned(),
                limit: 5,
            },
        )
        .expect_err("empty grant_id must be rejected");
    assert_eq!(missing_err.code(), IndexErrorCode::Unauthorized);

    // 2. Cross-window grant_id -> UNAUTHORIZED
    let cross_window_err = service
        .search(
            &access,
            &IndexAccessContext {
                owner: "win-b",
                path: &granted.path,
                grant_id: &granted.grant_id,
                expected_version: Some(&built.doc_version),
            },
            &IndexSearchQuery {
                query: "revenue".to_owned(),
                limit: 5,
            },
        )
        .expect_err("cross-window grant_id must be rejected");
    assert_eq!(cross_window_err.code(), IndexErrorCode::Unauthorized);

    // 3. Revoked grant_id -> UNAUTHORIZED
    access.revoke("win-a", &granted.grant_id);
    let revoked_err = service
        .search(
            &access,
            &IndexAccessContext {
                owner: "win-a",
                path: &granted.path,
                grant_id: &granted.grant_id,
                expected_version: Some(&built.doc_version),
            },
            &IndexSearchQuery {
                query: "revenue".to_owned(),
                limit: 5,
            },
        )
        .expect_err("revoked grant_id must be rejected");
    assert_eq!(revoked_err.code(), IndexErrorCode::Unauthorized);
}

#[tokio::test]
async fn external_modification_evicts_stale_index_and_returns_stale_version() {
    let temp = tempfile::tempdir().unwrap();
    let doc_path = write_test_file(temp.path(), "report.docx", b"initial-body");
    let access = AccessRegistry::default();
    let granted = grant_read_write(&access, "main", &doc_path);
    let service = DocumentIndexService::new(
        temp.path().join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Medium),
    );

    let index_v1 = service
        .build_or_load(
            &access,
            "main",
            &granted.path,
            &granted.grant_id,
            DocumentFormat::Word,
            |_path, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("Initial version paragraph"),
                ))
            },
        )
        .await
        .expect("build v1");

    // External process mutates the file on disk (different length).
    fs::write(&doc_path, b"externally-modified-body-longer").unwrap();

    let err = service
        .search(
            &access,
            &IndexAccessContext {
                owner: "main",
                path: &granted.path,
                grant_id: &granted.grant_id,
                expected_version: Some(&index_v1.doc_version),
            },
            &IndexSearchQuery {
                query: "Initial".to_owned(),
                limit: 5,
            },
        )
        .expect_err("external disk change must return STALE_VERSION");

    match err {
        IndexError::StaleVersion {
            expected_version,
            current_version,
            ..
        } => {
            assert_eq!(*expected_version, index_v1.doc_version);
            let current = current_version.expect("current_version should be populated");
            assert_ne!(current.file_len, expected_version.file_len);
        }
        other => panic!("expected StaleVersion, got {other:?}"),
    }

    // Stale index must have been evicted from both memory and disk.
    let stats = service.stats();
    assert_eq!(stats.memory_entries, 0);
    assert_eq!(stats.disk_entries, 0);
}

#[tokio::test]
async fn edit_revision_save_and_eviction_invalidate_old_versions() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("app-data");
    let home_dir = temp.path().join("home");
    fs::create_dir_all(&home_dir).unwrap();
    let doc_path = write_test_file(&home_dir, "notes.txt", b"hello v1");

    let files = FileServices::new(app_data.clone(), home_dir).unwrap();
    let runtime = AgentRuntime::default();
    let granted = grant_read_write(&files.access, "main", &doc_path);
    let service = DocumentIndexService::new(
        app_data.join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Medium),
    );

    // Put dirty index at (gen=1, rev=1).
    let ctx = IndexAccessContext {
        owner: "main",
        path: &granted.path,
        grant_id: &granted.grant_id,
        expected_version: None,
    };
    let dirty_v1 = service
        .put_dirty_index(
            &files.access,
            &ctx,
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 1,
                dirty: true,
            },
            DocumentFormat::Word,
            sample_word_nodes("unsaved edit 1"),
        )
        .await
        .expect("put dirty v1");
    assert!(dirty_v1.doc_version.dirty);
    assert_eq!(
        service.stats().disk_entries,
        0,
        "dirty indexes must never be persisted to disk"
    );

    // Editor increments revision (markUserEdit / agent write).
    let updated_ver = service
        .notify_editor_revision(
            &files.access,
            &ctx,
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 2,
                dirty: true,
            },
        )
        .expect("notify editor revision");
    assert_eq!(updated_ver.editor_revision, 2);

    let stale_after_edit = service
        .search(
            &files.access,
            &IndexAccessContext {
                owner: "main",
                path: &granted.path,
                grant_id: &granted.grant_id,
                expected_version: Some(&dirty_v1.doc_version),
            },
            &IndexSearchQuery {
                query: "unsaved".to_owned(),
                limit: 5,
            },
        )
        .expect_err("old editor revision must return STALE_VERSION");
    assert_eq!(stale_after_edit.code(), IndexErrorCode::StaleVersion);

    // Clean save via save_text_with_grant triggers evict_document_index_for_path.
    save_text_with_grant(
        &files,
        &runtime,
        "main",
        &granted.path,
        &granted.grant_id,
        "saved text v2".to_owned(),
        "utf-8".to_owned(),
    )
    .await
    .expect("save text v2");

    let index_v2 = service
        .build_or_load(
            &files.access,
            "main",
            &granted.path,
            &granted.grant_id,
            DocumentFormat::Word,
            |_path, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("saved text v2"),
                ))
            },
        )
        .await
        .expect("build after text save");
    assert!(!index_v2.doc_version.dirty);
    assert_eq!(service.stats().disk_entries, 1);

    // Binary save triggers evict_document_index_for_path and invalidates v2.
    save_binary_with_grant(
        &files,
        &runtime,
        "main",
        &granted.grant_id,
        b"saved binary v3 payload",
    )
    .await
    .expect("save binary v3");

    assert_eq!(service.stats().memory_entries, 0);
    assert_eq!(service.stats().disk_entries, 0);

    let stale_after_save = service
        .search(
            &files.access,
            &IndexAccessContext {
                owner: "main",
                path: &granted.path,
                grant_id: &granted.grant_id,
                expected_version: Some(&index_v2.doc_version),
            },
            &IndexSearchQuery {
                query: "saved".to_owned(),
                limit: 5,
            },
        )
        .expect_err("v2 must be stale after binary save");
    assert_eq!(stale_after_save.code(), IndexErrorCode::StaleVersion);
}

#[tokio::test]
async fn epoch_fence_prevents_concurrent_build_from_backfilling_stale_index() {
    let temp = tempfile::tempdir().unwrap();
    let doc_path = write_test_file(temp.path(), "concurrent.docx", b"version-one");
    let access = Arc::new(AccessRegistry::default());
    let granted = grant_read_write(&access, "main", &doc_path);
    let service = DocumentIndexService::new(
        temp.path().join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Medium),
    );

    let started = Arc::new(Barrier::new(2));
    let proceed = Arc::new(Barrier::new(2));

    let svc_build = service.clone();
    let access_build = Arc::clone(&access);
    let path_str = granted.path.clone();
    let grant_id = granted.grant_id.clone();
    let started_build = Arc::clone(&started);
    let proceed_build = Arc::clone(&proceed);

    let build_task = tokio::spawn(async move {
        svc_build
            .build_or_load(
                &access_build,
                "main",
                &path_str,
                &grant_id,
                DocumentFormat::Word,
                move |_path, version| async move {
                    started_build.wait().await;
                    proceed_build.wait().await;
                    Ok(DocumentIndex::new(
                        version,
                        DocumentFormat::Word,
                        sample_word_nodes("stale concurrent build"),
                    ))
                },
            )
            .await
    });

    // Wait until builder has started after capturing initial epoch_snapshot.
    started.wait().await;
    // Simulate concurrent rename/delete/restore/save eviction bumping path_epoch
    // (even with identical file length and mtime!).
    evict_document_index_for_path(&doc_path);
    proceed.wait().await;

    let build_err = build_task
        .await
        .unwrap()
        .expect_err("concurrent eviction must abort stale backfill with STALE_VERSION");
    assert_eq!(build_err.code(), IndexErrorCode::StaleVersion);
    assert_eq!(
        service.stats().memory_entries,
        0,
        "stale build must not backfill memory cache"
    );
    assert_eq!(
        service.stats().disk_entries,
        0,
        "stale build must not backfill disk cache"
    );
}

#[tokio::test]
async fn closing_tab_and_revoking_window_release_refs_and_unreferenced_dirty_indexes() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("v2");
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let state = AppState::for_test(app_data, home.clone()).unwrap();

    let doc_a = write_test_file(&home, "a.docx", b"doc-a");
    let doc_b = write_test_file(&home, "b.docx", b"doc-b");
    let grant_a_w1 = grant_read_write(&state.files.access, "win-1", &doc_a);
    let grant_b_w1 = grant_read_write(&state.files.access, "win-1", &doc_b);
    let grant_b_w2 = grant_read_write(&state.files.access, "win-2", &doc_b);

    state.set_window_open_files("win-1", vec![grant_a_w1.clone(), grant_b_w1.clone()]);
    state.set_window_open_files("win-2", vec![grant_b_w2.clone()]);

    // Dirty index for doc_a (only in win-1) and doc_b (shared by win-1 & win-2).
    state
        .document_index
        .put_dirty_index(
            &state.files.access,
            &IndexAccessContext {
                owner: "win-1",
                path: &grant_a_w1.path,
                grant_id: &grant_a_w1.grant_id,
                expected_version: None,
            },
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 1,
                dirty: true,
            },
            DocumentFormat::Word,
            sample_word_nodes("dirty a"),
        )
        .await
        .unwrap();
    state
        .document_index
        .put_dirty_index(
            &state.files.access,
            &IndexAccessContext {
                owner: "win-1",
                path: &grant_b_w1.path,
                grant_id: &grant_b_w1.grant_id,
                expected_version: None,
            },
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 1,
                dirty: true,
            },
            DocumentFormat::Word,
            sample_word_nodes("dirty b"),
        )
        .await
        .unwrap();
    // Record win-2 reference to doc_b as well.
    let key_a = path_key(dunce::simplified(&fs::canonicalize(&doc_a).unwrap()));
    let key_b = path_key(dunce::simplified(&fs::canonicalize(&doc_b).unwrap()));
    state
        .document_index
        .store
        .lock()
        .record_window_ref("win-2", &key_b);

    // Closing doc_a in win-1 (via set_window_open_files) must immediately release doc_a dirty index.
    state.set_window_open_files("win-1", vec![grant_b_w1.clone()]);
    {
        let store = state.document_index.store.lock();
        assert!(!store.contains_window_ref("win-1", &key_a));
        assert!(
            !store.contains_memory_path(&key_a),
            "unreferenced dirty index for closed tab must be evicted"
        );
        assert!(
            store.contains_memory_path(&key_b),
            "still-open doc_b must remain in memory"
        );
    }

    // Revoking win-1 keeps doc_b alive because win-2 still references it.
    state.revoke_window("win-1");
    {
        let store = state.document_index.store.lock();
        assert!(!store.contains_window_ref("win-1", &key_b));
        assert!(store.contains_window_ref("win-2", &key_b));
        assert!(store.contains_memory_path(&key_b));
    }

    // Revoking the last window (win-2) clears all memory indexes.
    state.revoke_window("win-2");
    assert_eq!(state.document_index.stats().memory_entries, 0);
}

#[tokio::test]
async fn memory_lru_and_disk_snapshot_enforce_budgets_and_atomic_persistence() {
    assert_eq!(MAX_DISK_ENTRY_BYTES, 2 * 1024 * 1024);
    assert_eq!(MAX_DISK_TOTAL_BYTES, 32 * 1024 * 1024);

    let temp = tempfile::tempdir().unwrap();
    let cache_dir = temp.path().join(DISK_CACHE_SUBDIR);
    let access = AccessRegistry::default();

    // Small custom budgets to exercise deterministic LRU eviction in memory & disk.
    let mem_budget = IndexCacheBudget {
        max_entries: 2,
        max_entry_bytes: 4096,
        max_total_bytes: 8192,
    };
    let service = DocumentIndexService::with_limits(cache_dir.clone(), mem_budget, 2048, 3000);

    let f1 = write_test_file(temp.path(), "d1.docx", b"f1");
    let f2 = write_test_file(temp.path(), "d2.docx", b"f2");
    let f3 = write_test_file(temp.path(), "d3.docx", b"f3");
    let g1 = grant_read_write(&access, "main", &f1);
    let g2 = grant_read_write(&access, "main", &f2);
    let g3 = grant_read_write(&access, "main", &f3);

    let payload = "x".repeat(900);
    let idx1 = service
        .build_or_load(
            &access,
            "main",
            &g1.path,
            &g1.grant_id,
            DocumentFormat::Word,
            |_, v| {
                let text = payload.clone();
                async move {
                    Ok(DocumentIndex::new(
                        v,
                        DocumentFormat::Word,
                        sample_word_nodes(&text),
                    ))
                }
            },
        )
        .await
        .unwrap();

    let _idx2 = service
        .build_or_load(
            &access,
            "main",
            &g2.path,
            &g2.grant_id,
            DocumentFormat::Word,
            |_, v| {
                let text = payload.clone();
                async move {
                    Ok(DocumentIndex::new(
                        v,
                        DocumentFormat::Word,
                        sample_word_nodes(&text),
                    ))
                }
            },
        )
        .await
        .unwrap();

    // Touch d1 so d2 becomes LRU.
    let _ = service
        .search(
            &access,
            &IndexAccessContext {
                owner: "main",
                path: &g1.path,
                grant_id: &g1.grant_id,
                expected_version: Some(&idx1.doc_version),
            },
            &IndexSearchQuery {
                query: "xxx".to_owned(),
                limit: 1,
            },
        )
        .unwrap();

    // Insert d3 -> evicts d2 from 2-entry memory LRU and evicts oldest from 3000-byte disk cache.
    let _idx3 = service
        .build_or_load(
            &access,
            "main",
            &g3.path,
            &g3.grant_id,
            DocumentFormat::Word,
            |_, v| {
                let text = payload.clone();
                async move {
                    Ok(DocumentIndex::new(
                        v,
                        DocumentFormat::Word,
                        sample_word_nodes(&text),
                    ))
                }
            },
        )
        .await
        .unwrap();

    let stats = service.stats();
    assert_eq!(stats.memory_entries, 2);
    assert!(stats.disk_bytes <= 3000);

    let key1 = path_key(dunce::simplified(&fs::canonicalize(&f1).unwrap()));
    let key2 = path_key(dunce::simplified(&fs::canonicalize(&f2).unwrap()));
    let key3 = path_key(dunce::simplified(&fs::canonicalize(&f3).unwrap()));
    {
        let store = service.store.lock();
        assert!(
            store.contains_memory_path(&key1),
            "recently touched d1 must stay"
        );
        assert!(!store.contains_memory_path(&key2), "LRU d2 must be evicted");
        assert!(store.contains_memory_path(&key3), "new d3 must be present");
    }

    // Verify zero leftover `.wae.*.tmp` files from atomic writes.
    let leaked_temps: Vec<_> = fs::read_dir(&cache_dir)
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".wae.") && name.ends_with(".tmp"))
        .collect();
    assert!(leaked_temps.is_empty());

    // A fresh service pointing at the same cache_dir loads d3 from disk without rebuilding.
    let reloaded = DocumentIndexService::with_limits(cache_dir.clone(), mem_budget, 2048, 3000);
    let mut builder_ran = false;
    let loaded_d3 = reloaded
        .build_or_load(
            &access,
            "main",
            &g3.path,
            &g3.grant_id,
            DocumentFormat::Word,
            |_, _| {
                builder_ran = true;
                async { panic!("builder should not run on valid disk snapshot hit") }
            },
        )
        .await
        .unwrap();
    assert!(!builder_ran);
    assert_eq!(loaded_d3.nodes[0].text.len(), 900);

    // Corrupting the disk snapshot self-heals cleanly on reload.
    let snapshot_path = reloaded.store.lock().disk_snapshot_path(&key3);
    fs::write(&snapshot_path, b"{not-valid-json").unwrap();
    reloaded.clear_memory();
    let rebuilt = reloaded
        .build_or_load(
            &access,
            "main",
            &g3.path,
            &g3.grant_id,
            DocumentFormat::Word,
            |_, v| async move {
                Ok(DocumentIndex::new(
                    v,
                    DocumentFormat::Word,
                    sample_word_nodes("rebuilt cleanly"),
                ))
            },
        )
        .await
        .unwrap();
    assert_eq!(rebuilt.nodes[0].text, "rebuilt cleanly");
}

#[tokio::test]
async fn stable_node_refs_locate_across_formats_and_slice_never_silently_truncates() {
    let temp = tempfile::tempdir().unwrap();
    let access = AccessRegistry::default();
    let service = DocumentIndexService::new(
        temp.path().join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Low),
    );

    let pdf_path = write_test_file(temp.path(), "manual.pdf", b"%PDF-1.7");
    let excel_path = write_test_file(temp.path(), "budget.xlsx", b"PK\x03\x04");
    let pdf_grant = grant_read_write(&access, "main", &pdf_path);
    let excel_grant = grant_read_write(&access, "main", &excel_path);

    let long_chinese_text = "合同条款汇总：第一条付款周期与验收标准。".repeat(20);
    let pdf_idx = service
        .build_or_load(
            &access,
            "main",
            &pdf_grant.path,
            &pdf_grant.grant_id,
            DocumentFormat::Pdf,
            |_, v| {
                let text = long_chinese_text.clone();
                async move {
                    Ok(DocumentIndex::new(
                        v,
                        DocumentFormat::Pdf,
                        sample_pdf_nodes(&text),
                    ))
                }
            },
        )
        .await
        .unwrap();

    let excel_idx = service
        .build_or_load(
            &access,
            "main",
            &excel_grant.path,
            &excel_grant.grant_id,
            DocumentFormat::Excel,
            |_, v| async move {
                Ok(DocumentIndex::new(
                    v,
                    DocumentFormat::Excel,
                    sample_excel_nodes("Q1: 1200, Q2: 1450"),
                ))
            },
        )
        .await
        .unwrap();

    // Locate Excel StableNodeRef
    let excel_ref = StableNodeRef {
        doc_version: excel_idx.doc_version.clone(),
        format: DocumentFormat::Excel,
        locator: excel_idx.nodes[0].locator.clone(),
    };
    let located = service
        .locate_node(
            &access,
            &IndexAccessContext {
                owner: "main",
                path: &excel_grant.path,
                grant_id: &excel_grant.grant_id,
                expected_version: Some(&excel_idx.doc_version),
            },
            &excel_ref,
        )
        .expect("locate excel node");
    assert_eq!(located.node_key, "xlsx:Sheet1:A1:C3");

    // Missing locator -> NOT_FOUND
    let missing_ref = StableNodeRef {
        doc_version: excel_idx.doc_version.clone(),
        format: DocumentFormat::Excel,
        locator: NodeLocator::Excel {
            sheet: "MissingSheet".to_owned(),
            range_a1: "Z99".to_owned(),
            header_hash: None,
        },
    };
    let not_found_err = service
        .locate_node(
            &access,
            &IndexAccessContext {
                owner: "main",
                path: &excel_grant.path,
                grant_id: &excel_grant.grant_id,
                expected_version: Some(&excel_idx.doc_version),
            },
            &missing_ref,
        )
        .expect_err("missing sheet must return NOT_FOUND");
    assert_eq!(not_found_err.code(), IndexErrorCode::NotFound);

    // Oversized slice request -> LIMIT_EXCEEDED with UTF-8 safe SuggestedPageRange
    let limit_err = service
        .slice_node(
            &access,
            &IndexAccessContext {
                owner: "main",
                path: &pdf_grant.path,
                grant_id: &pdf_grant.grant_id,
                expected_version: Some(&pdf_idx.doc_version),
            },
            &IndexSliceRequest::bounded("pdf:p1:0", 0, 128),
        )
        .expect_err("oversized unpaginated slice must return LIMIT_EXCEEDED");

    let suggested = match limit_err {
        IndexError::LimitExceeded {
            requested_bytes,
            max_bytes,
            suggested_range,
            ..
        } => {
            assert_eq!(requested_bytes, long_chinese_text.len());
            assert_eq!(max_bytes, 128);
            assert_eq!(suggested_range.start_offset, 0);
            assert!(suggested_range.end_offset <= 128);
            assert!(suggested_range.end_offset > 0);
            assert_eq!(suggested_range.total_bytes, long_chinese_text.len());
            suggested_range
        }
        other => panic!("expected LimitExceeded, got {other:?}"),
    };

    // Paginating via suggested ranges reconstructs the entire UTF-8 string losslessly.
    let mut reconstructed = String::new();
    let mut offset = suggested.start_offset;
    let page_budget = suggested.max_slice_bytes;
    loop {
        let remaining = long_chinese_text.len().saturating_sub(offset);
        let chunk_req = remaining.min(page_budget);
        let page = service
            .slice_node(
                &access,
                &IndexAccessContext {
                    owner: "main",
                    path: &pdf_grant.path,
                    grant_id: &pdf_grant.grant_id,
                    expected_version: Some(&pdf_idx.doc_version),
                },
                &IndexSliceRequest {
                    node_key: "pdf:p1:0".to_owned(),
                    byte_offset: offset,
                    requested_bytes: Some(chunk_req),
                    max_slice_bytes: page_budget,
                },
            )
            .expect("paginated slice should succeed");
        reconstructed.push_str(&page.content);
        offset = page.byte_offset + page.byte_len;
        if !page.has_more {
            break;
        }
    }
    assert_eq!(reconstructed, long_chinese_text);
}

#[test]
fn doc_version_key_separates_clean_disk_state_from_dirty_editor_state() {
    let disk_a = DocVersionKey::from_disk("/tmp/a.docx".to_owned(), 100, 500);
    let disk_b = DocVersionKey::from_disk("/tmp/a.docx".to_owned(), 100, 500);
    assert!(disk_a.matches_version(&disk_b));

    let dirty_rev1 = disk_a.clone().with_editor_state(1, 1, true);
    let dirty_rev2 = disk_a.clone().with_editor_state(1, 2, true);
    let dirty_gen2 = disk_a.clone().with_editor_state(2, 1, true);
    assert!(!disk_a.matches_version(&dirty_rev1));
    assert!(!dirty_rev1.matches_version(&dirty_rev2));
    assert!(!dirty_rev1.matches_version(&dirty_gen2));
    assert!(dirty_rev1.matches_version(&dirty_rev1));
}

#[tokio::test]
async fn mid_build_grant_revocation_returns_unauthorized_and_never_caches() {
    let temp = tempfile::tempdir().unwrap();
    let doc_path = write_test_file(temp.path(), "secret.docx", b"confidential");
    let access = Arc::new(AccessRegistry::default());
    let granted = grant_read_write(&access, "win-sec", &doc_path);
    let service = DocumentIndexService::new(
        temp.path().join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Medium),
    );

    let started = Arc::new(Barrier::new(2));
    let proceed = Arc::new(Barrier::new(2));

    let svc = service.clone();
    let access_task = Arc::clone(&access);
    let path_str = granted.path.clone();
    let grant_id = granted.grant_id.clone();
    let started_task = Arc::clone(&started);
    let proceed_task = Arc::clone(&proceed);

    let handle = tokio::spawn(async move {
        svc.build_or_load(
            &access_task,
            "win-sec",
            &path_str,
            &grant_id,
            DocumentFormat::Word,
            move |_, version| async move {
                started_task.wait().await;
                proceed_task.wait().await;
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("confidential body"),
                ))
            },
        )
        .await
    });

    started.wait().await;
    access.revoke("win-sec", &granted.grant_id);
    proceed.wait().await;

    let err = handle
        .await
        .unwrap()
        .expect_err("revoking grant mid-build must return UNAUTHORIZED");
    assert_eq!(err.code(), IndexErrorCode::Unauthorized);
    assert_eq!(service.stats().memory_entries, 0);
    assert_eq!(service.stats().disk_entries, 0);
}

#[tokio::test]
async fn oversized_disk_entry_skips_disk_persistence_and_deleted_file_returns_stale_version() {
    let temp = tempfile::tempdir().unwrap();
    let doc_path = write_test_file(temp.path(), "ephemeral.docx", b"payload");
    let access = AccessRegistry::default();
    let granted = grant_read_write(&access, "main", &doc_path);

    // Disk entry limit smaller than the serialized JSON so disk write is skipped,
    // while memory budget still admits the entry.
    let mem_budget = IndexCacheBudget {
        max_entries: 4,
        max_entry_bytes: 16 * 1024,
        max_total_bytes: 32 * 1024,
    };
    let service = DocumentIndexService::with_limits(
        temp.path().join(DISK_CACHE_SUBDIR),
        mem_budget,
        128,
        1024,
    );

    let idx = service
        .build_or_load(
            &access,
            "main",
            &granted.path,
            &granted.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes(&"a".repeat(512)),
                ))
            },
        )
        .await
        .expect("build should succeed in memory even when disk cap skips snapshot");
    assert_eq!(service.stats().memory_entries, 1);
    assert_eq!(service.stats().disk_entries, 0);

    // Deleting the file externally while grant is still held must return STALE_VERSION
    // with current_version: None rather than serving cached memory content.
    fs::remove_file(&doc_path).unwrap();
    let err = service
        .search(
            &access,
            &IndexAccessContext {
                owner: "main",
                path: &granted.path,
                grant_id: &granted.grant_id,
                expected_version: Some(&idx.doc_version),
            },
            &IndexSearchQuery {
                query: "aaa".to_owned(),
                limit: 5,
            },
        )
        .expect_err("deleted file must return STALE_VERSION");
    match err {
        IndexError::StaleVersion {
            expected_version,
            current_version,
            ..
        } => {
            assert_eq!(*expected_version, idx.doc_version);
            assert!(current_version.is_none());
        }
        other => panic!("expected StaleVersion, got {other:?}"),
    }
}

#[tokio::test]
async fn closing_tab_evicts_unreferenced_clean_index_from_memory_and_reloads_from_disk() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("v2");
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let state = AppState::for_test(app_data, home.clone()).unwrap();

    let doc_a = write_test_file(&home, "a.docx", b"clean-doc-a");
    let doc_b = write_test_file(&home, "b.docx", b"clean-doc-b");
    let grant_a = grant_read_write(&state.files.access, "win-1", &doc_a);
    let grant_b = grant_read_write(&state.files.access, "win-1", &doc_b);

    state.set_window_open_files("win-1", vec![grant_a.clone(), grant_b.clone()]);

    state
        .document_index
        .build_or_load(
            &state.files.access,
            "win-1",
            &grant_a.path,
            &grant_a.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("clean content a"),
                ))
            },
        )
        .await
        .expect("build clean index a");
    state
        .document_index
        .build_or_load(
            &state.files.access,
            "win-1",
            &grant_b.path,
            &grant_b.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("clean content b"),
                ))
            },
        )
        .await
        .expect("build clean index b");

    let key_a = path_key(dunce::simplified(&fs::canonicalize(&doc_a).unwrap()));
    let key_b = path_key(dunce::simplified(&fs::canonicalize(&doc_b).unwrap()));
    {
        let store = state.document_index.store.lock();
        assert!(store.contains_memory_path(&key_a));
        assert!(store.contains_memory_path(&key_b));
        assert!(store.contains_window_ref("win-1", &key_a));
        assert!(store.contains_window_ref("win-1", &key_b));
        assert!(store.disk_snapshot_path(&key_a).exists());
        assert!(store.disk_snapshot_path(&key_b).exists());
    }

    // Closing a.docx must immediately evict its clean memory entry while keeping its disk snapshot.
    state.set_window_open_files("win-1", vec![grant_b.clone()]);
    {
        let store = state.document_index.store.lock();
        assert!(!store.contains_memory_path(&key_a));
        assert!(!store.contains_window_ref("win-1", &key_a));
        assert!(store.disk_snapshot_path(&key_a).exists());
        assert!(store.contains_memory_path(&key_b));
        assert!(store.contains_window_ref("win-1", &key_b));
    }

    // Reopening / reloading a.docx hits the preserved disk snapshot without re-running builder.
    let mut builder_ran = false;
    let reloaded_a = state
        .document_index
        .build_or_load(
            &state.files.access,
            "win-1",
            &grant_a.path,
            &grant_a.grant_id,
            DocumentFormat::Word,
            |_, _| {
                builder_ran = true;
                async { panic!("builder must not run on preserved disk snapshot hit") }
            },
        )
        .await
        .expect("reload clean index a from disk snapshot");
    assert!(!builder_ran);
    assert_eq!(reloaded_a.nodes[0].text, "clean content a");

    // Re-bind a.docx as open tab, then close all tabs and confirm memory converges to zero.
    state.set_window_open_files("win-1", vec![grant_a, grant_b]);
    state.set_window_open_files("win-1", Vec::new());
    let stats = state.document_index.stats();
    assert_eq!(stats.memory_entries, 0);
    assert_eq!(stats.memory_bytes, 0);
    assert!(state.document_index.store.lock().window_refs_is_empty());
}

#[tokio::test]
async fn set_window_current_file_none_protects_shared_clean_index_and_evicts_last_window() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("v2");
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let state = AppState::for_test(app_data, home.clone()).unwrap();

    let shared_doc = write_test_file(&home, "shared.docx", b"shared-clean-doc");
    let grant_w1 = grant_read_write(&state.files.access, "win-1", &shared_doc);
    let grant_w2 = grant_read_write(&state.files.access, "win-2", &shared_doc);

    assert!(state.set_window_current_file_with_seq("win-1", Some(grant_w1.clone()), Some(1)));
    assert!(state.set_window_current_file_with_seq("win-2", Some(grant_w2.clone()), Some(2)));

    state
        .document_index
        .build_or_load(
            &state.files.access,
            "win-1",
            &grant_w1.path,
            &grant_w1.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("shared clean body"),
                ))
            },
        )
        .await
        .expect("build shared clean index");

    let shared_key = path_key(dunce::simplified(&fs::canonicalize(&shared_doc).unwrap()));
    state.document_index.store.lock().set_editor_state(
        "win-1",
        &shared_key,
        EditorVersionState {
            editor_generation: 1,
            editor_revision: 1,
            dirty: false,
        },
    );

    // Clearing win-1 removes win-1's ref and editor_state while preserving memory for win-2.
    assert!(state.set_window_current_file_with_seq("win-1", None, Some(2)));
    {
        let store = state.document_index.store.lock();
        assert!(!store.contains_window_ref("win-1", &shared_key));
        assert!(store.editor_state("win-1", &shared_key).is_none());
        assert!(store.contains_window_ref("win-2", &shared_key));
        assert!(store.contains_memory_path(&shared_key));
    }

    // Stale seq on win-2 must return false and leave win-2's ref and memory entry untouched.
    assert!(!state.set_window_current_file_with_seq("win-2", None, Some(1)));
    {
        let store = state.document_index.store.lock();
        assert!(store.contains_window_ref("win-2", &shared_key));
        assert!(store.contains_memory_path(&shared_key));
    }

    // Valid seq clears win-2 and immediately evicts the now-unreferenced clean index from memory.
    assert!(state.set_window_current_file_with_seq("win-2", None, Some(3)));
    {
        let store = state.document_index.store.lock();
        assert!(!store.contains_window_ref("win-2", &shared_key));
        assert!(!store.contains_memory_path(&shared_key));
        assert!(store.disk_snapshot_path(&shared_key).exists());
        assert!(store.window_refs_is_empty());
    }
    let stats = state.document_index.stats();
    assert_eq!(stats.memory_entries, 0);
    assert_eq!(stats.memory_bytes, 0);
}

#[tokio::test]
async fn evict_path_key_and_clear_memory_clean_window_refs_and_editor_states() {
    let temp = tempfile::tempdir().unwrap();
    let doc_path = write_test_file(temp.path(), "doc.docx", b"evict-test");
    let access = AccessRegistry::default();
    let granted = grant_read_write(&access, "win-1", &doc_path);
    let service = DocumentIndexService::new(
        temp.path().join(DISK_CACHE_SUBDIR),
        IndexCacheBudget::for_tier(MemoryTier::Medium),
    );

    service
        .build_or_load(
            &access,
            "win-1",
            &granted.path,
            &granted.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("indexed body"),
                ))
            },
        )
        .await
        .expect("build index");

    let key = path_key(dunce::simplified(&fs::canonicalize(&doc_path).unwrap()));
    {
        let mut store = service.store.lock();
        store.set_editor_state(
            "win-1",
            &key,
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 1,
                dirty: true,
            },
        );
        store.set_editor_state(
            "win-2",
            &key,
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 2,
                dirty: false,
            },
        );
        assert!(store.contains_window_ref("win-1", &key));
        assert!(store.contains_window_ref("win-2", &key));

        store.evict_path_key(&key);
        assert!(!store.contains_memory_path(&key));
        assert!(!store.contains_window_ref("win-1", &key));
        assert!(!store.contains_window_ref("win-2", &key));
        assert!(!store.has_window_bucket("win-1"));
        assert!(!store.has_window_bucket("win-2"));
        assert!(store.editor_state("win-1", &key).is_none());
        assert!(store.editor_state("win-2", &key).is_none());
        assert!(store.window_refs_is_empty());
        assert!(store.editor_states_is_empty());
    }

    // Re-populate and verify clear_memory wipes entries, path_epochs, window_refs, and editor_states.
    service
        .build_or_load(
            &access,
            "win-1",
            &granted.path,
            &granted.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("rebuilt body"),
                ))
            },
        )
        .await
        .expect("rebuild index");
    {
        let mut store = service.store.lock();
        store.set_editor_state(
            "win-1",
            &key,
            EditorVersionState {
                editor_generation: 2,
                editor_revision: 1,
                dirty: true,
            },
        );
        store.bump_path_epoch(&key);
        store.clear_memory();
        assert_eq!(store.stats().memory_entries, 0);
        assert_eq!(store.stats().memory_bytes, 0);
        assert!(store.path_epochs_is_empty());
        assert!(store.window_refs_is_empty());
        assert!(store.editor_states_is_empty());
    }
}

#[tokio::test]
async fn non_tab_readonly_index_queries_do_not_leak_window_refs() {
    let temp = tempfile::tempdir().unwrap();
    let app_data = temp.path().join("v2");
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let state = AppState::for_test(app_data, home.clone()).unwrap();

    let ref_doc = write_test_file(&home, "ref_doc.docx", b"reference-doc-body");
    let grant_w1 = grant_read_write(&state.files.access, "win-1", &ref_doc);
    let grant_w2 = grant_read_write(&state.files.access, "win-2", &ref_doc);
    let ref_key = path_key(dunce::simplified(&fs::canonicalize(&ref_doc).unwrap()));

    // win-1 does NOT open ref_doc as a tab; it only performs read-only index operations.
    let built = state
        .document_index
        .build_or_load(
            &state.files.access,
            "win-1",
            &grant_w1.path,
            &grant_w1.grant_id,
            DocumentFormat::Word,
            |_, version| async move {
                Ok(DocumentIndex::new(
                    version,
                    DocumentFormat::Word,
                    sample_word_nodes("Reference architecture overview"),
                ))
            },
        )
        .await
        .expect("readonly build_or_load");

    let ctx = IndexAccessContext {
        owner: "win-1",
        path: &grant_w1.path,
        grant_id: &grant_w1.grant_id,
        expected_version: Some(&built.doc_version),
    };
    let hits = state
        .document_index
        .search(
            &state.files.access,
            &ctx,
            &IndexSearchQuery {
                query: "architecture".to_owned(),
                limit: 5,
            },
        )
        .expect("readonly search");
    assert_eq!(hits.len(), 1);

    let sliced = state
        .document_index
        .slice_node(
            &state.files.access,
            &ctx,
            &IndexSliceRequest::bounded("w:h1:0", 0, 256),
        )
        .expect("readonly slice_node");
    assert!(sliced.content.contains("Reference"));

    let located = state
        .document_index
        .locate_node(&state.files.access, &ctx, &hits[0].stable_ref)
        .expect("readonly locate_node");
    assert_eq!(located.node_key, "w:h1:0");

    assert!(
        !state
            .document_index
            .store
            .lock()
            .contains_window_ref("win-1", &ref_key),
        "non-tab readonly queries must never record persistent window_refs"
    );

    // Subsequently opening ref_doc in win-2 with a dirty index and closing win-2's tab
    // must evict the dirty index without being blocked by win-1's earlier readonly reads.
    state.set_window_open_files("win-2", vec![grant_w2.clone()]);
    state
        .document_index
        .put_dirty_index(
            &state.files.access,
            &IndexAccessContext {
                owner: "win-2",
                path: &grant_w2.path,
                grant_id: &grant_w2.grant_id,
                expected_version: None,
            },
            EditorVersionState {
                editor_generation: 1,
                editor_revision: 1,
                dirty: true,
            },
            DocumentFormat::Word,
            sample_word_nodes("dirty edit in win-2"),
        )
        .await
        .expect("put dirty index in win-2");

    state.set_window_open_files("win-2", Vec::new());
    let store = state.document_index.store.lock();
    assert!(!store.contains_memory_path(&ref_key));
    assert!(store.window_refs_is_empty());
}
