use super::*;
use std::io::Write;

#[test]
fn imported_filename_suffix_respects_utf8_boundaries() {
    let id = "019dd33c-0a04-7843-9b8e-26a7040aeb63";
    let non_id = format!("测{}.jsonl", "a".repeat(34));
    assert_eq!(codex_thread_id_from_path(Path::new(&non_id)), None);
    assert_eq!(codex_thread_id_from_path(Path::new("短.jsonl")), None);
    let valid = format!("测试-{id}.jsonl");
    assert_eq!(
        codex_thread_id_from_path(Path::new(&valid)).as_deref(),
        Some(id)
    );
}

#[test]
fn imports_portable_codex_messages_without_hidden_or_tool_content() {
    let temp = tempfile::tempdir().unwrap();
    let id = "019dd33c-0a04-7843-9b8e-26a7040aeb63";
    let path = temp
        .path()
        .join(format!("rollout-2026-04-28T16-37-00-{id}.jsonl"));
    let mut file = File::create(&path).unwrap();
    for value in [
        serde_json::json!({"type":"session_meta","payload":{"id":id,"cwd":"C:/work","model_provider":"openai"}}),
        serde_json::json!({"type":"turn_context","payload":{"model":"gpt-5"}}),
        serde_json::json!({"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"hidden"}]}}),
        serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>private</environment_context>"}]}}),
        serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"Build the feature"}}),
        serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Build the feature"},{"type":"input_image","image_url":"data:image/png;base64,secret"}]}}),
        serde_json::json!({"type":"response_item","payload":{"type":"function_call_output","output":"secret tool output"}}),
        serde_json::json!({"type":"event_msg","payload":{"type":"agent_message","message":"Done"}}),
        serde_json::json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done"}]}}),
    ] {
        writeln!(file, "{}", serde_json::to_string(&value).unwrap()).unwrap();
    }
    drop(file);

    let record = parse_codex_rollout(&path, false, &HashMap::new()).unwrap();
    assert_eq!(record.summary.id, id);
    assert_eq!(record.summary.project_path.as_deref(), Some("C:/work"));
    assert_eq!(record.summary.original_model.as_deref(), Some("gpt-5"));
    assert_eq!(record.messages.len(), 2);
    assert!(record
        .messages
        .iter()
        .all(|message| !message.content.contains("hidden")));
    assert!(record
        .messages
        .iter()
        .all(|message| !message.content.contains("secret")));
    assert!(record.messages[0].content.contains("image attachment"));
}

#[test]
fn conversation_store_round_trips_and_import_is_idempotent() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let sessions = home.join(".codex/sessions/2026/08/30");
    fs::create_dir_all(&sessions).unwrap();
    let id = "01a0508c-c581-73f1-80e2-158bf3a087f4";
    let rollout = sessions.join(format!("rollout-2026-08-30T01-00-00-{id}.jsonl"));
    fs::write(
        &rollout,
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\"}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Hello\"}}}}\n"
        ),
    )
    .unwrap();
    // Always use this disposable fixture, even when a host exports CODEX_HOME.
    let store = ConversationStore::with_codex_home(
        temp.path().join("data"),
        home.join(".codex"),
        new_recovery_notices(),
    )
    .unwrap();
    let first = store.import_codex().unwrap();
    assert_eq!(first.imported, 1);
    assert_eq!(store.get(id).unwrap().messages.len(), 1);
    let second = store.import_codex().unwrap();
    assert_eq!(second.skipped, 1);
    assert_eq!(second.imported, 0);
}

#[test]
fn attachment_only_history_survives_restart_without_grant_or_contents() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("history");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let request: ConversationSaveRequest = serde_json::from_value(serde_json::json!({
        "id": "attachment-only", "messages": [{
            "role": "user", "content": "", "attachments": [
                { "name": "notes.txt", "path": "notes.txt", "grantId": "not-a-persistent-grant" }
            ]
        }]
    }))
    .unwrap();
    store.save(request).unwrap();
    drop(store);
    let record = ConversationStore::new(root, temp.path())
        .unwrap()
        .get("attachment-only")
        .unwrap();
    assert_eq!(record.messages.len(), 1);
    let message = &record.messages[0];
    assert_eq!(message.attachments.as_ref().unwrap()[0].name, "notes.txt");
    let serialized = serde_json::to_string(message).unwrap();
    assert!(!serialized.contains("grantId"));
    assert!(!serialized.contains("not-a-persistent-grant"));
}

#[test]
fn damaged_index_is_rebuilt_from_valid_records() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    fs::create_dir_all(&root).unwrap();
    let id = "01a0508c-c581-73f1-80e2-158bf3a087f4";
    let summary = ConversationSummary {
        id: id.into(),
        title: "Recovered".into(),
        source: ConversationSource::Native,
        created_at: 1,
        updated_at: 2,
        message_count: 1,
        imported_message_count: 0,
        source_thread_id: None,
        project_path: None,
        original_provider: None,
        original_model: None,
        archived: false,
        source_size: 0,
        source_modified_at: 0,
    };
    atomic_write_json(
        &root.join(format!("{id}.json")),
        &ConversationFile {
            version: DATA_SCHEMA_VERSION,
            conversation: ConversationRecord {
                summary,
                messages: vec![ConversationMessage {
                    attachments: None,
                    role: ChatRole::User,
                    content: "hello".into(),
                    timestamp: None,
                }],
            },
        },
    )
    .unwrap();
    fs::write(root.join("index.json"), b"broken").unwrap();
    let notices = new_recovery_notices();
    let store = ConversationStore::new_with_recovery(root, temp.path(), notices.clone()).unwrap();
    assert_eq!(store.list().len(), 1);
    assert!(notices
        .lock()
        .iter()
        .any(|notice| notice.action == "rebuilt-index"));
}

#[test]
fn damaged_record_is_preserved_and_reported() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    fs::create_dir_all(&root).unwrap();
    let id = "01a0508c-c581-73f1-80e2-158bf3a087f4";
    let path = root.join(format!("{id}.json"));
    fs::write(&path, b"broken").unwrap();
    let notices = new_recovery_notices();
    let store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();

    // Startup scan quarantines the damaged file while preserving its bytes.
    assert!(!path.exists());
    let quarantined_files: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|entry_path| {
            entry_path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{id}.json.corrupt.")))
        })
        .collect();
    assert_eq!(quarantined_files.len(), 1);
    assert_eq!(fs::read(&quarantined_files[0]).unwrap(), b"broken");
    {
        let guard = notices.lock();
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].resource, "conversation record");
        assert_eq!(guard[0].action, "quarantined");
        assert_eq!(guard[0].path, quarantined_files[0].to_string_lossy());
    }

    // Runtime corruption still returns `conversation-corrupt` from `get()` and
    // preserves the damaged bytes in place.
    fs::write(&path, b"broken").unwrap();
    let error = store.get(id).unwrap_err();
    assert_eq!(error.code, "conversation-corrupt");
    assert_eq!(fs::read(&path).unwrap(), b"broken");
}

#[test]
fn delete_removes_record_and_backup_file() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-delete-bak";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap();
    // Second save triggers atomic_write_json backup creation (`{id}.json.bak`).
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2".into(),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap();
    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(record_path.is_file());
    assert!(backup_path.is_file());

    assert!(store.delete(id).unwrap());
    assert!(!record_path.exists());
    assert!(!backup_path.exists());
    assert!(store.list().is_empty());
}

#[test]
fn save_preserves_in_memory_summaries_when_index_write_fails() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let existing_id = "conv-existing";
    store
        .save(ConversationSaveRequest {
            id: existing_id.into(),
            title: Some("Original".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap();

    // Block atomic replacement of `index.json` cross-platform by replacing it with a directory.
    let index_path = root.join("index.json");
    fs::remove_file(&index_path).unwrap();
    fs::create_dir(&index_path).unwrap();

    let update_err = store
        .save(ConversationSaveRequest {
            id: existing_id.into(),
            title: Some("Unsaved Update".into()),
            messages: vec![
                ConversationMessage {
                    role: ChatRole::User,
                    content: "v1".into(),
                    attachments: None,
                    timestamp: None,
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "v2".into(),
                    attachments: None,
                    timestamp: None,
                },
            ],
        })
        .unwrap_err();
    assert!(!update_err.message.is_empty());

    let insert_err = store
        .save(ConversationSaveRequest {
            id: "conv-unsaved-new".into(),
            title: Some("Should Not Appear".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "hello".into(),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap_err();
    assert!(!insert_err.message.is_empty());

    let summaries = store.list();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, existing_id);
    assert_eq!(summaries[0].title, "Original");
    assert_eq!(summaries[0].message_count, 1);
}

#[test]
fn scan_conversation_records_skips_concurrently_deleted_records() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    fs::create_dir_all(&root).unwrap();

    let write_record_file = |id: &str, title: &str| {
        let summary = ConversationSummary {
            id: id.into(),
            title: title.into(),
            source: ConversationSource::Native,
            created_at: 1,
            updated_at: 2,
            message_count: 1,
            imported_message_count: 0,
            source_thread_id: None,
            project_path: None,
            original_provider: None,
            original_model: None,
            archived: false,
            source_size: 0,
            source_modified_at: 0,
        };
        atomic_write_json(
            &root.join(format!("{id}.json")),
            &ConversationFile {
                version: DATA_SCHEMA_VERSION,
                conversation: ConversationRecord {
                    summary,
                    messages: vec![ConversationMessage {
                        attachments: None,
                        role: ChatRole::User,
                        content: "x".repeat(4096),
                        timestamp: None,
                    }],
                },
            },
        )
        .unwrap();
    };

    let keep_id = "conv-keep";
    write_record_file(keep_id, "Keep");

    let ephemeral_ids: Vec<String> = (0..120).map(|i| format!("conv-vanish-{i:03}")).collect();
    let notices = new_recovery_notices();

    for _round in 0..8 {
        for id in &ephemeral_ids {
            write_record_file(id, id);
        }

        let barrier = Arc::new(std::sync::Barrier::new(2));
        let deleter_barrier = barrier.clone();
        let deleter_root = root.clone();
        let deleter_ids = ephemeral_ids.clone();
        let handle = std::thread::spawn(move || {
            deleter_barrier.wait();
            for id in deleter_ids {
                let _ = fs::remove_file(deleter_root.join(format!("{id}.json")));
            }
        });

        barrier.wait();
        let scanned = scan_conversation_records(&root, &notices)
            .expect("scan_conversation_records must ignore concurrently deleted files");
        handle.join().unwrap();

        assert!(
            scanned.iter().any(|summary| summary.id == keep_id),
            "non-deleted conversation must remain in scanned results"
        );
    }
    assert!(notices.lock().is_empty());
}

#[test]
fn corrupt_record_is_quarantined_once_and_second_startup_uses_fast_path() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    for index in 0..100 {
        store
            .save(ConversationSaveRequest {
                id: format!("conv-{index:03}"),
                title: Some(format!("Conversation {index}")),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: format!("hello {index}"),
                    attachments: None,
                    timestamp: Some(1_700_000_000_000 + index as u64),
                }],
            })
            .unwrap();
    }
    drop(store);

    let corrupt_id = "conv-corrupt-001";
    let corrupt_path = root.join(format!("{corrupt_id}.json"));
    fs::write(&corrupt_path, b"{not valid json").unwrap();

    // First startup scans, quarantines the damaged file, preserves its bytes,
    // and emits exactly one `quarantined` recovery notice.
    let first_notices = new_recovery_notices();
    let first_store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), first_notices.clone())
            .unwrap();
    assert_eq!(first_store.list().len(), 100);
    assert!(!corrupt_path.exists());

    let quarantined_files: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{corrupt_id}.json.corrupt.")))
        })
        .collect();
    assert_eq!(quarantined_files.len(), 1);
    assert_eq!(fs::read(&quarantined_files[0]).unwrap(), b"{not valid json");
    {
        let guard = first_notices.lock();
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].resource, "conversation record");
        assert_eq!(guard[0].action, "quarantined");
        assert_eq!(guard[0].path, quarantined_files[0].to_string_lossy());
    }
    drop(first_store);

    // Second startup sees `directory_ids_match_index == true` (fast-path) and
    // emits zero recovery notices.
    let index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert!(directory_ids_match_index(&root, &index.conversations).unwrap());

    let second_notices = new_recovery_notices();
    let second_store =
        ConversationStore::new_with_recovery(root, temp.path(), second_notices.clone()).unwrap();
    assert_eq!(second_store.list().len(), 100);
    assert!(second_notices.lock().is_empty());
}

#[test]
fn id_mismatch_is_quarantined_and_unsupported_version_is_fatal() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    fs::create_dir_all(&root).unwrap();

    // Write a valid conversation JSON under a mismatched filename.
    let mismatch_path = root.join("expected-id.json");
    atomic_write_json(
        &mismatch_path,
        &ConversationFile {
            version: DATA_SCHEMA_VERSION,
            conversation: ConversationRecord {
                summary: ConversationSummary {
                    id: "different-id".into(),
                    title: "Mismatch".into(),
                    source: ConversationSource::Native,
                    created_at: 1,
                    updated_at: 2,
                    message_count: 0,
                    imported_message_count: 0,
                    source_thread_id: None,
                    project_path: None,
                    original_provider: None,
                    original_model: None,
                    archived: false,
                    source_size: 0,
                    source_modified_at: 0,
                },
                messages: Vec::new(),
            },
        },
    )
    .unwrap();

    let notices = new_recovery_notices();
    let scanned = scan_conversation_records(&root, &notices).unwrap();
    assert!(scanned.is_empty());
    assert!(!mismatch_path.exists());
    {
        let guard = notices.lock();
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].resource, "conversation record");
        assert_eq!(guard[0].action, "quarantined");
        assert!(guard[0].path.contains("expected-id.json.corrupt."));
    }

    // Unsupported schema version must remain fatal without quarantining.
    let future_path = root.join("future-version.json");
    let future_bytes = br#"{"version":999,"conversation":{}}"#;
    fs::write(&future_path, future_bytes).unwrap();
    let version_notices = new_recovery_notices();
    let error = scan_conversation_records(&root, &version_notices).unwrap_err();
    assert_eq!(error.code, crate::error::codes::UNSUPPORTED_DATA_VERSION);
    assert!(future_path.is_file());
    assert_eq!(fs::read(&future_path).unwrap(), future_bytes);
    assert!(version_notices.lock().is_empty());
}

#[test]
fn quarantine_handles_not_found_and_io_error_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    fs::create_dir_all(&root).unwrap();

    // Disappearing file (`NotFound`) is ignored without emitting a notice.
    let missing_notices = new_recovery_notices();
    quarantine_corrupt_records(
        &[CorruptConversationRecord {
            path: root.join("already-gone.json"),
            reason: "corrupt".into(),
        }],
        &missing_notices,
    );
    assert!(missing_notices.lock().is_empty());

    // An OS I/O error during rename falls back to a `record-corrupt` notice.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let readonly_dir = temp.path().join("readonly");
        fs::create_dir_all(&readonly_dir).unwrap();
        let corrupt_path = readonly_dir.join("locked.json");
        fs::write(&corrupt_path, b"broken").unwrap();
        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o555)).unwrap();

        let fallback_notices = new_recovery_notices();
        quarantine_corrupt_records(
            &[CorruptConversationRecord {
                path: corrupt_path.clone(),
                reason: "invalid json".into(),
            }],
            &fallback_notices,
        );

        // Restore write permission before assertions/cleanup.
        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o755)).unwrap();

        let guard = fallback_notices.lock();
        assert_eq!(guard.len(), 1);
        assert_eq!(guard[0].resource, "conversation record");
        assert_eq!(guard[0].action, "record-corrupt");
        assert_eq!(guard[0].path, corrupt_path.to_string_lossy());
    }
}

#[test]
fn background_reconcile_does_not_quarantine_concurrently_saved_record() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let notices = new_recovery_notices();
    let store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();
    let id = "conv-race";
    let initial = store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Initial".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                timestamp: Some(1_700_000_000_000),
            }],
        })
        .unwrap();

    // Corrupt the file on disk while holding `write_gate`, spawn background
    // reconciliation so its lock-free scan observes the corrupt bytes and then
    // blocks on `write_gate`, and commit a fresh valid write + `write_epoch`
    // bump before releasing `write_gate`.
    let path = root.join(format!("{id}.json"));
    let gate = store.write_gate.lock();
    fs::write(&path, b"corrupt-mid-flight").unwrap();
    store.spawn_background_reconcile();
    std::thread::sleep(std::time::Duration::from_millis(40));

    let mut fresh = initial;
    fresh.summary.title = "Freshly Saved".into();
    fresh.summary.updated_at += 1000;
    fresh.messages[0].content = "fresh content".into();
    store.write_record(&fresh).unwrap();
    store.write_epoch.fetch_add(1, Ordering::AcqRel);
    store.upsert_summary(fresh.summary.clone());
    drop(gate);

    // Give the reconcile thread time to retry and finish.
    std::thread::sleep(std::time::Duration::from_millis(80));

    let loaded = store.get(id).unwrap();
    assert_eq!(loaded.summary.title, "Freshly Saved");
    assert_eq!(loaded.messages[0].content, "fresh content");
    assert!(notices.lock().is_empty());
    let has_corrupt_backup = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.contains(".corrupt."))
        });
    assert!(!has_corrupt_backup);
}

#[test]
fn delete_removes_unindexed_corrupt_files_and_advances_write_epoch() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();

    // Deleting a completely absent ID returns Ok(false) without advancing epoch.
    let epoch_before_missing = store.write_epoch.load(Ordering::Acquire);
    assert!(!store.delete("never-existed").unwrap());
    assert_eq!(
        store.write_epoch.load(Ordering::Acquire),
        epoch_before_missing
    );

    // Create an unindexed corrupt `{id}.json` and `{id}.json.bak` directly on disk.
    let orphan_id = "orphan-corrupt";
    let record_path = root.join(format!("{orphan_id}.json"));
    let backup_path = root.join(format!("{orphan_id}.json.bak"));
    fs::write(&record_path, b"corrupt-primary").unwrap();
    fs::write(&backup_path, b"corrupt-backup").unwrap();

    let epoch_before_delete = store.write_epoch.load(Ordering::Acquire);
    assert!(store.delete(orphan_id).unwrap());
    assert!(!record_path.exists());
    assert!(!backup_path.exists());
    assert_eq!(
        store.write_epoch.load(Ordering::Acquire),
        epoch_before_delete + 1
    );
}

#[test]
fn delete_updates_summaries_and_write_epoch_when_index_write_fails() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-delete-index-fail";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("To Delete".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "bye".into(),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap();

    // Block atomic replacement of `index.json` cross-platform by replacing it with a directory.
    let index_path = root.join("index.json");
    fs::remove_file(&index_path).unwrap();
    fs::create_dir(&index_path).unwrap();

    let epoch_before = store.write_epoch.load(Ordering::Acquire);
    let err = store.delete(id).unwrap_err();
    assert!(!err.message.is_empty());
    assert!(!root.join(format!("{id}.json")).exists());
    assert!(
        store.list().is_empty(),
        "deleted conversation must not remain as a ghost summary in memory"
    );
    assert_eq!(
        store.write_epoch.load(Ordering::Acquire),
        epoch_before + 1,
        "write_epoch must advance after unlinking disk files even if index.json write fails"
    );
}
