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
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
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
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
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
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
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
fn save_commits_primary_and_syncs_memory_when_index_write_fails() {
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
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    // Block atomic replacement of `index.json` cross-platform by replacing it with a directory.
    let index_path = root.join("index.json");
    fs::remove_file(&index_path).unwrap();
    fs::create_dir(&index_path).unwrap();

    let updated = store
        .save(ConversationSaveRequest {
            id: existing_id.into(),
            title: Some("Committed Update".into()),
            messages: vec![
                ConversationMessage {
                    role: ChatRole::User,
                    content: "v1".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "v2".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
            ],
        })
        .unwrap();
    assert_eq!(updated.summary.title, "Committed Update");
    assert_eq!(updated.summary.message_count, 2);

    let inserted = store
        .save(ConversationSaveRequest {
            id: "conv-committed-new".into(),
            title: Some("Committed New".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "hello".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    assert_eq!(inserted.summary.title, "Committed New");

    // Primary records on disk and in-memory summaries must both reflect the committed writes.
    assert_eq!(
        store.get(existing_id).unwrap().summary.title,
        "Committed Update"
    );
    assert_eq!(
        store.get("conv-committed-new").unwrap().summary.title,
        "Committed New"
    );
    let summaries = store.list();
    assert_eq!(summaries.len(), 2);
    let existing_summary = summaries
        .iter()
        .find(|summary| summary.id == existing_id)
        .expect("updated conversation must be in memory");
    assert_eq!(existing_summary.title, "Committed Update");
    assert_eq!(existing_summary.message_count, 2);
    let new_summary = summaries
        .iter()
        .find(|summary| summary.id == "conv-committed-new")
        .expect("new conversation must be in memory");
    assert_eq!(new_summary.title, "Committed New");

    // Restore `index.json` writability and save another conversation; the rebuilt index
    // must persist all latest summaries without overwriting with stale data.
    fs::remove_dir(&index_path).unwrap();
    store
        .save(ConversationSaveRequest {
            id: "conv-after-recovery".into(),
            title: Some("After Recovery".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "recovered".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let persisted_index: ConversationIndex =
        read_versioned_json(&index_path, "conversation index", &new_recovery_notices()).unwrap();
    assert_eq!(persisted_index.conversations.len(), 3);
    assert!(persisted_index
        .conversations
        .iter()
        .any(|summary| summary.id == existing_id && summary.title == "Committed Update"));
    assert!(persisted_index
        .conversations
        .iter()
        .any(|summary| summary.id == "conv-committed-new" && summary.title == "Committed New"));
    assert!(persisted_index
        .conversations
        .iter()
        .any(|summary| summary.id == "conv-after-recovery" && summary.title == "After Recovery"));
}

#[test]
fn save_returns_err_and_leaves_summaries_unchanged_when_primary_record_write_fails() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let blocked_id = "conv-blocked-primary";
    fs::create_dir(root.join(format!("{blocked_id}.json"))).unwrap();

    let epoch_before = store.write_epoch.load(Ordering::Acquire);
    let err = store
        .save(ConversationSaveRequest {
            id: blocked_id.into(),
            title: Some("Must Fail".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "cannot write".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert!(!err.message.is_empty());
    assert!(store.list().is_empty());
    assert_eq!(store.write_epoch.load(Ordering::Acquire), epoch_before);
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
                        tool_calls: None,
                        timestamp: None,
                        cache_usage: None,
                        provider_id: None,
                        model: None,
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
fn get_recovers_corrupt_record_from_valid_backup_and_restores_primary() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let notices = new_recovery_notices();
    let store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();
    let id = "conv-recover-bak";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    // Second save populates `{id}.json.bak` with v1 before replacing `{id}.json` with v2.
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(backup_path.is_file());

    // Corrupt primary record while leaving valid `.bak` intact.
    fs::write(&record_path, b"{corrupt-json").unwrap();

    let recovered = store.get(id).unwrap();
    assert_eq!(recovered.summary.id, id);
    assert_eq!(recovered.summary.title, "First Version");
    assert_eq!(recovered.messages.len(), 1);
    assert_eq!(recovered.messages[0].content, "v1 message");

    // Primary record should be atomically restored from the validated backup,
    // while the damaged original is preserved in a `.corrupt.*` quarantine file.
    assert_eq!(
        fs::read(&record_path).unwrap(),
        fs::read(&backup_path).unwrap()
    );
    let quarantined_files: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{id}.json.corrupt.")))
        })
        .collect();
    assert_eq!(quarantined_files.len(), 1);
    assert_eq!(fs::read(&quarantined_files[0]).unwrap(), b"{corrupt-json");
    assert!(notices.lock().iter().any(
        |notice| notice.resource == "conversation record" && notice.action == "restored-backup"
    ));

    // In-memory `list()` and on-disk `index.json` should reflect the restored summary.
    let listed = store.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, id);
    assert_eq!(listed[0].title, "First Version");
    let persisted_index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert_eq!(persisted_index.conversations.len(), 1);
    assert_eq!(persisted_index.conversations[0].id, id);
    assert_eq!(persisted_index.conversations[0].title, "First Version");

    // Subsequent read succeeds directly from the restored primary even without `.bak`.
    fs::remove_file(&backup_path).unwrap();
    let reloaded = store.get(id).unwrap();
    assert_eq!(reloaded.summary.title, "First Version");
    assert_eq!(reloaded.messages[0].content, "v1 message");
}

#[cfg(unix)]
#[test]
fn get_preserves_corrupt_primary_when_quarantine_fails_before_backup_restore() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let notices = new_recovery_notices();
    let store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();
    let id = "conv-quarantine-fail-bak";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(backup_path.is_file());
    fs::write(&record_path, b"{corrupt-readonly").unwrap();

    // Prevent rename/quarantine in `root` while keeping read access to `.json` and `.json.bak`.
    fs::set_permissions(&root, fs::Permissions::from_mode(0o555)).unwrap();
    let recovered = store.get(id);
    fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();

    let recovered = recovered.unwrap();
    assert_eq!(recovered.summary.id, id);
    assert_eq!(recovered.summary.title, "First Version");
    assert_eq!(recovered.messages[0].content, "v1 message");

    // Damaged primary must not be overwritten when quarantine fails.
    assert_eq!(fs::read(&record_path).unwrap(), b"{corrupt-readonly");
    let quarantined_files: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{id}.json.corrupt.")))
        })
        .collect();
    assert!(quarantined_files.is_empty());
    assert!(notices.lock().iter().any(
        |notice| notice.resource == "conversation record" && notice.action == "restored-backup"
    ));
}

#[test]
fn get_does_not_fall_back_to_backup_on_unsupported_data_version() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-future-version";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V1".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V2".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let record_path = root.join(format!("{id}.json"));
    let future_payload = serde_json::json!({
        "version": DATA_SCHEMA_VERSION + 1,
        "conversation": {}
    })
    .to_string();
    fs::write(&record_path, &future_payload).unwrap();

    let error = store.get(id).unwrap_err();
    assert_eq!(error.code, crate::error::codes::UNSUPPORTED_DATA_VERSION);
    assert_eq!(fs::read_to_string(&record_path).unwrap(), future_payload);
}

#[test]
fn get_does_not_fall_back_to_backup_when_primary_is_missing() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let notices = new_recovery_notices();
    let store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();
    let id = "conv-missing-primary";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V1".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V2".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    fs::remove_file(&record_path).unwrap();
    assert!(backup_path.is_file());

    let error = store.get(id).unwrap_err();
    assert_eq!(error.code, crate::error::codes::NOT_FOUND);
    assert!(
        !record_path.exists(),
        "missing primary record must never be resurrected from .bak"
    );
    assert!(notices.lock().iter().all(|notice| {
        !(notice.resource == "conversation record" && notice.action == "restored-backup")
    }));

    assert!(store.delete(id).unwrap());
    let missing_error = store.get("never-existed-id").unwrap_err();
    assert_eq!(missing_error.code, crate::error::codes::NOT_FOUND);
}

#[test]
fn get_returns_corrupt_when_both_primary_and_backup_are_corrupt() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    fs::create_dir_all(&root).unwrap();
    let id = "conv-both-corrupt";
    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    let store = ConversationStore::new(root, temp.path()).unwrap();
    // Write both corrupt files after startup so startup quarantine does not move them first.
    fs::write(&record_path, b"broken-primary").unwrap();
    fs::write(&backup_path, b"broken-backup").unwrap();

    let error = store.get(id).unwrap_err();
    assert_eq!(error.code, crate::error::codes::CONVERSATION_CORRUPT);
    assert_eq!(fs::read(&record_path).unwrap(), b"broken-primary");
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
                    tool_calls: None,
                    timestamp: Some(1_700_000_000_000 + index as u64),
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();
    }
    drop(store);

    let corrupt_id = "conv-corrupt-001";
    let corrupt_path = root.join(format!("{corrupt_id}.json"));
    fs::write(&corrupt_path, b"{not valid json").unwrap();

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

    let index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    let index_arcs: Vec<Arc<ConversationSummary>> =
        index.conversations.into_iter().map(Arc::new).collect();
    assert!(directory_ids_match_index(&root, &index_arcs).unwrap());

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

    let missing_notices = new_recovery_notices();
    assert!(quarantine_corrupt_records(
        &[CorruptConversationRecord {
            path: root.join("already-gone.json"),
            reason: "corrupt".into(),
        }],
        &missing_notices,
    )
    .unwrap()
    .is_empty());
    assert!(missing_notices.lock().is_empty());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let readonly_dir = temp.path().join("readonly");
        fs::create_dir_all(&readonly_dir).unwrap();
        let corrupt_path = readonly_dir.join("locked.json");
        fs::write(&corrupt_path, b"broken").unwrap();
        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o555)).unwrap();

        let fallback_notices = new_recovery_notices();
        assert!(quarantine_corrupt_records(
            &[CorruptConversationRecord {
                path: corrupt_path.clone(),
                reason: "invalid json".into(),
            }],
            &fallback_notices,
        )
        .unwrap()
        .is_empty());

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
                tool_calls: None,
                timestamp: Some(1_700_000_000_000),
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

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

    let epoch_before_missing = store.write_epoch.load(Ordering::Acquire);
    assert!(!store.delete("never-existed").unwrap());
    assert_eq!(
        store.write_epoch.load(Ordering::Acquire),
        epoch_before_missing
    );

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
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let index_path = root.join("index.json");
    fs::remove_file(&index_path).unwrap();
    fs::create_dir(&index_path).unwrap();

    let epoch_before = store.write_epoch.load(Ordering::Acquire);
    assert!(
        store.delete(id).unwrap(),
        "delete must return Ok(true) once the primary record files are removed even if index.json write fails"
    );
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

#[test]
fn import_codex_commits_and_syncs_memory_when_index_write_fails() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let sessions = home.join(".codex/sessions/2026/08/30");
    fs::create_dir_all(&sessions).unwrap();
    let id = "01a0508c-c581-73f1-80e2-158bf3a087f5";
    let rollout = sessions.join(format!("rollout-2026-08-30T01-00-00-{id}.jsonl"));
    fs::write(
        &rollout,
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\"}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Imported hello\"}}}}\n"
        ),
    )
    .unwrap();

    let root = temp.path().join("conversations");
    let store = ConversationStore::with_codex_home(
        root.clone(),
        home.join(".codex"),
        new_recovery_notices(),
    )
    .unwrap();

    // Block atomic replacement of `index.json` cross-platform by placing a directory there.
    let index_path = root.join("index.json");
    if index_path.exists() {
        fs::remove_file(&index_path).unwrap();
    }
    fs::create_dir(&index_path).unwrap();

    let result = store.import_codex().unwrap();
    assert_eq!(result.imported, 1);
    assert_eq!(result.failed, 0);
    assert!(root.join(format!("{id}.json")).is_file());
    assert!(
        store.list().iter().any(|summary| summary.id == id),
        "imported conversation must be synced into in-memory summaries even if index.json write fails"
    );

    // Restore index writability and verify the next save flushes both summaries.
    fs::remove_dir(&index_path).unwrap();
    store
        .save(ConversationSaveRequest {
            id: "conv-post-import".into(),
            title: Some("Post Import".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "after import".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let persisted_index: ConversationIndex =
        read_versioned_json(&index_path, "conversation index", &new_recovery_notices()).unwrap();
    assert_eq!(persisted_index.conversations.len(), 2);
    assert!(persisted_index
        .conversations
        .iter()
        .any(|summary| summary.id == id));
    assert!(persisted_index
        .conversations
        .iter()
        .any(|summary| summary.id == "conv-post-import"));
}

struct CountingReader {
    remaining: usize,
    total_read: Arc<std::sync::atomic::AtomicUsize>,
}

impl Read for CountingReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.remaining == 0 {
            return Ok(0);
        }
        let count = buf.len().min(self.remaining);
        buf[..count].fill(b'a');
        self.remaining -= count;
        self.total_read.fetch_add(count, Ordering::SeqCst);
        Ok(count)
    }
}

#[test]
fn read_capped_reader_stops_at_limit_plus_one_bytes() {
    let limit = 1024usize;
    let total_read = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let reader = CountingReader {
        remaining: limit + 100_000,
        total_read: Arc::clone(&total_read),
    };
    match read_capped_reader(reader, limit) {
        Err(CappedReadError::TooLarge { read_bytes }) => {
            assert_eq!(read_bytes, limit + 1);
        }
        other => panic!("expected TooLarge error, got {:?}", other.is_ok()),
    }
    assert_eq!(total_read.load(Ordering::SeqCst), limit + 1);
}

#[test]
fn get_rejects_oversized_record_with_structured_error_without_reading_past_cap() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "oversized-record";
    let path = root.join(format!("{id}.json"));
    fs::write(&path, vec![b'x'; 2048]).unwrap();

    let err = store.get_with_limit(id, 512).unwrap_err();
    assert_eq!(err.code, crate::error::codes::FILE_TOO_LARGE);
    let details = err.details.as_ref().expect("structured details expected");
    assert_eq!(details["limitBytes"], 512);
    assert_eq!(details["readBytes"], 513);
}

#[test]
fn save_enforces_message_content_attachment_and_summary_caps() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root, temp.path())
        .unwrap()
        .with_max_conversations(2);

    let too_many_messages: Vec<ConversationMessage> = (0..=MAX_MESSAGES_PER_CONVERSATION)
        .map(|index| ConversationMessage {
            role: ChatRole::User,
            content: format!("m-{index}"),
            attachments: None,
            tool_calls: None,
            timestamp: None,
            cache_usage: None,
            provider_id: None,
            model: None,
        })
        .collect();
    let err = store
        .save(ConversationSaveRequest {
            id: "too-many-msgs".into(),
            title: Some("Overflow".into()),
            messages: too_many_messages,
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(
        err.details.as_ref().unwrap()["kind"],
        "conversation-messages"
    );

    let err = store
        .save(ConversationSaveRequest {
            id: "oversized-content".into(),
            title: Some("Huge msg".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "a".repeat(MAX_MESSAGE_CONTENT_BYTES + 1),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(err.details.as_ref().unwrap()["kind"], "message-content");

    let too_many_attachments: Vec<ConversationAttachment> = (0..=MAX_ATTACHMENTS_PER_MESSAGE)
        .map(|index| ConversationAttachment {
            name: format!("file-{index}.txt"),
            path: format!("file-{index}.txt"),
        })
        .collect();
    let err = store
        .save(ConversationSaveRequest {
            id: "too-many-attachments".into(),
            title: Some("Attachments".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "with attachments".into(),
                attachments: Some(too_many_attachments),
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::TOO_MANY_ATTACHMENTS);

    for id in ["conv-1", "conv-2"] {
        store
            .save(ConversationSaveRequest {
                id: id.into(),
                title: Some(format!("Title {id}")),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: "normal message".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();
    }
    assert_eq!(store.list().len(), 2);

    store
        .save(ConversationSaveRequest {
            id: "conv-1".into(),
            title: Some("Updated conv-1".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "updated content".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let err = store
        .save(ConversationSaveRequest {
            id: "conv-3".into(),
            title: Some("Third".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "should fail".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(err.details.as_ref().unwrap()["kind"], "conversation-count");
    assert_eq!(store.list().len(), 2);
}

#[test]
fn list_shares_arc_snapshots_without_deep_cloning_summaries() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationStore::new(temp.path().join("conversations"), temp.path()).unwrap();
    for id in ["alpha", "beta"] {
        store
            .save(ConversationSaveRequest {
                id: id.into(),
                title: Some(format!("Title {id}")),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: format!("hello {id}"),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();
    }

    let first = store.list();
    let second = store.list();
    assert!(Arc::ptr_eq(&first, &second));
    assert!(Arc::ptr_eq(&first[0], &second[0]));

    let alpha_before = first
        .iter()
        .find(|summary| summary.id == "alpha")
        .cloned()
        .unwrap();

    store
        .save(ConversationSaveRequest {
            id: "gamma".into(),
            title: Some("Title gamma".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "hello gamma".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let after_save = store.list();
    assert!(!Arc::ptr_eq(&first, &after_save));
    let alpha_after = after_save
        .iter()
        .find(|summary| summary.id == "alpha")
        .unwrap();
    assert!(Arc::ptr_eq(&alpha_before, alpha_after));

    assert!(store.delete("beta").unwrap());
    let after_delete = store.list();
    let alpha_after_delete = after_delete
        .iter()
        .find(|summary| summary.id == "alpha")
        .unwrap();
    assert!(Arc::ptr_eq(&alpha_before, alpha_after_delete));
}

#[test]
fn reopen_with_corrupt_primary_and_valid_backup_recovers_via_startup_scan() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-reopen-startup-scan";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    drop(store);

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(backup_path.is_file());
    fs::write(&record_path, b"{corrupt-primary").unwrap();
    // Force non-fast-path synchronous startup scan by removing index.json.
    fs::remove_file(root.join("index.json")).unwrap();
    let _ = fs::remove_file(root.join("index.json.bak"));

    let notices = new_recovery_notices();
    let reopened =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();

    // Corrupt primary should be quarantined for forensics and restored from `.bak`.
    let quarantined: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{id}.json.corrupt.")))
        })
        .collect();
    assert_eq!(quarantined.len(), 1);
    assert_eq!(fs::read(&quarantined[0]).unwrap(), b"{corrupt-primary");
    assert_eq!(
        fs::read(&record_path).unwrap(),
        fs::read(&backup_path).unwrap()
    );
    assert!(notices.lock().iter().any(
        |notice| notice.resource == "conversation record" && notice.action == "restored-backup"
    ));

    let listed = reopened.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, id);
    assert_eq!(listed[0].title, "First Version");

    let loaded = reopened.get(id).unwrap();
    assert_eq!(loaded.summary.title, "First Version");
    assert_eq!(loaded.messages[0].content, "v1 message");
}

#[test]
fn reopen_with_corrupt_primary_and_valid_backup_recovers_via_background_reconcile() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-reopen-fast-path";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    drop(store);

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(backup_path.is_file());
    fs::write(&record_path, b"{corrupt-primary").unwrap();

    // Keep `index.json` intact so `directory_ids_match_index` returns true and
    // startup takes the fast path + `spawn_background_reconcile`.
    let notices = new_recovery_notices();
    let reopened =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let restored_in_list = reopened
            .list()
            .iter()
            .any(|summary| summary.id == id && summary.title == "First Version");
        let has_notice = notices.lock().iter().any(|notice| {
            notice.resource == "conversation record" && notice.action == "restored-backup"
        });
        if restored_in_list && has_notice {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for background reconcile to restore {id} from .bak"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    let quarantined: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{id}.json.corrupt.")))
        })
        .collect();
    assert_eq!(quarantined.len(), 1);
    assert_eq!(fs::read(&quarantined[0]).unwrap(), b"{corrupt-primary");
    assert_eq!(
        fs::read(&record_path).unwrap(),
        fs::read(&backup_path).unwrap()
    );

    let loaded = reopened.get(id).unwrap();
    assert_eq!(loaded.summary.title, "First Version");
    assert_eq!(loaded.messages[0].content, "v1 message");

    let persisted_index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert_eq!(persisted_index.conversations.len(), 1);
    assert_eq!(persisted_index.conversations[0].id, id);
    assert_eq!(persisted_index.conversations[0].title, "First Version");
}

#[test]
fn directory_ids_match_index_rejects_duplicate_ids_and_reopen_preserves_all_conversations() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    for (id, title) in [("conv-a", "Alpha"), ("conv-b", "Beta")] {
        store
            .save(ConversationSaveRequest {
                id: id.into(),
                title: Some(title.into()),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: format!("hello {id}"),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                }],
            })
            .unwrap();
    }
    let summary_a = store
        .list()
        .iter()
        .find(|summary| summary.id == "conv-a")
        .cloned()
        .unwrap();
    drop(store);

    // Duplicate `conv-a` in index so `index=[a, a]` while `disk={a, b}`.
    let duplicate_indexed = vec![Arc::clone(&summary_a), Arc::clone(&summary_a)];
    assert!(!directory_ids_match_index(&root, &duplicate_indexed).unwrap());

    atomic_write_json(
        &root.join("index.json"),
        &ConversationIndexRef {
            version: DATA_SCHEMA_VERSION,
            conversations: &duplicate_indexed,
        },
    )
    .unwrap();

    let notices = new_recovery_notices();
    let reopened =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();
    let ids: Vec<String> = reopened
        .list()
        .iter()
        .map(|summary| summary.id.clone())
        .collect();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&"conv-a".to_owned()));
    assert!(ids.contains(&"conv-b".to_owned()));
    assert!(reopened.get("conv-b").is_ok());
    assert!(notices
        .lock()
        .iter()
        .any(|notice| notice.action == "rebuilt-index"));
}

#[test]
fn get_backup_restore_succeeds_when_index_rewrite_fails() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-bak-index-fail";

    let v1 = store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V1".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    let v2 = store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V2".into()),
            messages: vec![
                ConversationMessage {
                    role: ChatRole::User,
                    content: "v1".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "v2".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: None,
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
            ],
        })
        .unwrap();

    // Block atomic replacement of `index.json` by turning it into a directory.
    let index_path = root.join("index.json");
    fs::remove_file(&index_path).unwrap();
    fs::create_dir(&index_path).unwrap();

    fs::write(root.join(format!("{id}.json")), b"{corrupt").unwrap();

    let recovered = store.get(id).unwrap();
    assert_eq!(recovered.summary, v1.summary);
    // In-memory summaries remain unchanged when `index.json` write fails.
    let listed = store.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(*listed[0], v2.summary);
}

#[test]
fn summaries_match_detects_drift_in_any_metadata_field() {
    let base = ConversationSummary {
        id: "conv-drift".into(),
        title: "Original Title".into(),
        source: ConversationSource::Codex,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_010_000,
        message_count: 4,
        imported_message_count: 2,
        source_thread_id: Some("thread-1".into()),
        project_path: Some("/repo/original".into()),
        original_provider: Some("openai".into()),
        original_model: Some("gpt-5".into()),
        archived: false,
        source_size: 1024,
        source_modified_at: 1_700_000_005_000,
    };

    let left = vec![Arc::new(base.clone())];
    assert!(summaries_match(&left, &[Arc::new(base.clone())]));

    let drifted_cases: Vec<(&str, ConversationSummary)> = vec![
        ("title", {
            let mut s = base.clone();
            s.title = "Drifted Title".into();
            s
        }),
        ("source", {
            let mut s = base.clone();
            s.source = ConversationSource::Native;
            s
        }),
        ("created_at", {
            let mut s = base.clone();
            s.created_at += 1;
            s
        }),
        ("imported_message_count", {
            let mut s = base.clone();
            s.imported_message_count += 1;
            s
        }),
        ("source_thread_id", {
            let mut s = base.clone();
            s.source_thread_id = Some("thread-2".into());
            s
        }),
        ("project_path", {
            let mut s = base.clone();
            s.project_path = Some("/repo/drifted".into());
            s
        }),
        ("original_provider", {
            let mut s = base.clone();
            s.original_provider = Some("anthropic".into());
            s
        }),
        ("original_model", {
            let mut s = base.clone();
            s.original_model = Some("gpt-5-mini".into());
            s
        }),
        ("archived", {
            let mut s = base.clone();
            s.archived = true;
            s
        }),
        ("source_size", {
            let mut s = base.clone();
            s.source_size += 128;
            s
        }),
        ("source_modified_at", {
            let mut s = base.clone();
            s.source_modified_at += 500;
            s
        }),
    ];

    for (field, drifted) in drifted_cases {
        assert_eq!(drifted.updated_at, base.updated_at);
        assert_eq!(drifted.message_count, base.message_count);
        assert!(
            !summaries_match(&left, &[Arc::new(drifted)]),
            "summaries_match must return false when `{field}` drifts"
        );
    }
}

#[test]
fn save_and_reload_preserves_cache_usage_provider_id_and_model() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationStore::new(temp.path().join("conversations"), temp.path()).unwrap();

    let usage = AgentCacheUsage {
        measured: true,
        requests: 1,
        prompt_tokens: 12_000,
        cache_read_tokens: 9_500,
        cache_miss_tokens: 2_500,
        cache_write_tokens: 0,
        completion_tokens: 250,
        reasoning_tokens: 0,
        total_tokens: 12_250,
        hit_rate: 9_500.0 / 12_000.0,
    };

    store
        .save(ConversationSaveRequest {
            id: "conv-cache-meta".into(),
            title: Some("Gemini cache test".into()),
            messages: vec![
                ConversationMessage {
                    role: ChatRole::User,
                    content: "Hello Gemini".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: Some(1_700_000_000_001),
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "Cached reply".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: Some(1_700_000_000_002),
                    cache_usage: Some(usage),
                    provider_id: Some("google".into()),
                    model: Some("gemini-2.5-pro".into()),
                },
            ],
        })
        .unwrap();

    let reloaded = store.get("conv-cache-meta").unwrap();
    assert_eq!(reloaded.messages.len(), 2);
    assert!(reloaded.messages[0].cache_usage.is_none());
    assert!(reloaded.messages[0].provider_id.is_none());
    assert!(reloaded.messages[0].model.is_none());

    let assistant = &reloaded.messages[1];
    assert_eq!(assistant.provider_id.as_deref(), Some("google"));
    assert_eq!(assistant.model.as_deref(), Some("gemini-2.5-pro"));
    let restored_usage = assistant
        .cache_usage
        .as_ref()
        .expect("cache_usage preserved");
    assert!(restored_usage.measured);
    assert_eq!(restored_usage.requests, 1);
    assert_eq!(restored_usage.prompt_tokens, 12_000);
    assert_eq!(restored_usage.cache_read_tokens, 9_500);
    assert_eq!(restored_usage.cache_miss_tokens, 2_500);
    assert_eq!(restored_usage.cache_write_tokens, 0);
    assert_eq!(restored_usage.completion_tokens, 250);
    assert_eq!(restored_usage.total_tokens, 12_250);

    let on_disk = fs::read_to_string(store.record_path("conv-cache-meta")).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&on_disk).unwrap();
    let user_msg = &parsed["conversation"]["messages"][0];
    assert!(user_msg.get("cacheUsage").is_none());
    assert!(user_msg.get("providerId").is_none());
    assert!(user_msg.get("model").is_none());
}

#[test]
fn legacy_conversation_message_without_cache_fields_deserializes_cleanly() {
    let legacy_json = serde_json::json!({
        "role": "assistant",
        "content": "Legacy reply",
        "timestamp": 1_700_000_000_000u64
    });
    let message: ConversationMessage = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(message.role, ChatRole::Assistant);
    assert_eq!(message.content, "Legacy reply");
    assert_eq!(message.timestamp, Some(1_700_000_000_000));
    assert!(message.attachments.is_none());
    assert!(message.cache_usage.is_none());
    assert!(message.provider_id.is_none());
    assert!(message.model.is_none());
}

#[test]
fn save_and_load_preserves_structured_tool_calls_and_legacy_messages_deserialize() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationStore::new(temp.path().join("conversations"), temp.path()).unwrap();

    let saved = store
        .save(ConversationSaveRequest {
            id: "conv-tool-calls".into(),
            title: Some("Tool Calls".into()),
            messages: vec![
                ConversationMessage {
                    role: ChatRole::User,
                    content: "Update the first paragraph".into(),
                    attachments: None,
                    tool_calls: None,
                    timestamp: Some(1_700_000_000_001),
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
                ConversationMessage {
                    role: ChatRole::Assistant,
                    content: "Updated paragraph 1.".into(),
                    attachments: None,
                    tool_calls: Some(vec![
                        ConversationToolCall {
                            tool: "read_document".into(),
                            action: None,
                        },
                        ConversationToolCall {
                            tool: "replace_paragraph".into(),
                            action: Some("replace_paragraph".into()),
                        },
                    ]),
                    timestamp: Some(1_700_000_000_002),
                    cache_usage: None,
                    provider_id: None,
                    model: None,
                },
            ],
        })
        .unwrap();

    assert_eq!(saved.messages[0].tool_calls, None);
    assert_eq!(
        saved.messages[1].tool_calls,
        Some(vec![
            ConversationToolCall {
                tool: "read_document".into(),
                action: None,
            },
            ConversationToolCall {
                tool: "replace_paragraph".into(),
                action: Some("replace_paragraph".into()),
            },
        ])
    );

    let reloaded = store.get("conv-tool-calls").unwrap();
    assert_eq!(reloaded.messages[0].tool_calls, None);
    assert_eq!(
        reloaded.messages[1].tool_calls,
        saved.messages[1].tool_calls
    );

    // Ensure None tool_calls is omitted from JSON and legacy JSON without toolCalls deserializes.
    let serialized_user = serde_json::to_string(&reloaded.messages[0]).unwrap();
    assert!(!serialized_user.contains("toolCalls"));
    let legacy_json = r#"{"role":"assistant","content":"Legacy reply","timestamp":1700000000003}"#;
    let legacy_msg: ConversationMessage = serde_json::from_str(legacy_json).unwrap();
    assert_eq!(legacy_msg.content, "Legacy reply");
    assert_eq!(legacy_msg.tool_calls, None);
}

#[test]
fn save_enforces_tool_call_count_and_name_caps() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationStore::new(temp.path().join("conversations"), temp.path()).unwrap();

    let too_many_tools: Vec<ConversationToolCall> = (0..=MAX_TOOL_CALLS_PER_MESSAGE)
        .map(|index| ConversationToolCall {
            tool: format!("tool_{index}"),
            action: None,
        })
        .collect();
    let err = store
        .save(ConversationSaveRequest {
            id: "too-many-tools".into(),
            title: Some("Too many tools".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::Assistant,
                content: "Done".into(),
                attachments: None,
                tool_calls: Some(too_many_tools),
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(err.details.as_ref().unwrap()["kind"], "message-tool-calls");

    let err = store
        .save(ConversationSaveRequest {
            id: "oversized-tool-name".into(),
            title: Some("Long tool name".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::Assistant,
                content: "Done".into(),
                attachments: None,
                tool_calls: Some(vec![ConversationToolCall {
                    tool: "t".repeat(MAX_TOOL_NAME_BYTES + 1),
                    action: None,
                }]),
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(err.details.as_ref().unwrap()["kind"], "message-tool-name");

    let err = store
        .save(ConversationSaveRequest {
            id: "oversized-tool-action".into(),
            title: Some("Long tool action".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::Assistant,
                content: "Done".into(),
                attachments: None,
                tool_calls: Some(vec![ConversationToolCall {
                    tool: "write_document".into(),
                    action: Some("a".repeat(MAX_TOOL_NAME_BYTES + 1)),
                }]),
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(err.details.as_ref().unwrap()["kind"], "message-tool-action");
}

#[test]
fn startup_slow_path_restores_corrupt_primary_from_valid_backup() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-startup-bak";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    drop(store);

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(backup_path.is_file());
    fs::write(&record_path, b"{corrupt-startup-primary").unwrap();
    // Removing index.json forces the startup slow path.
    fs::remove_file(root.join("index.json")).unwrap();

    let notices = new_recovery_notices();
    let reopened =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();

    let summaries = reopened.list();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].id, id);
    assert_eq!(summaries[0].title, "First Version");
    assert_eq!(
        fs::read(&record_path).unwrap(),
        fs::read(&backup_path).unwrap()
    );

    let quarantined: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&format!("{id}.json.corrupt.")))
        })
        .collect();
    assert_eq!(quarantined.len(), 1);
    assert_eq!(
        fs::read(&quarantined[0]).unwrap(),
        b"{corrupt-startup-primary"
    );

    let index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert_eq!(index.conversations.len(), 1);
    assert_eq!(index.conversations[0].title, "First Version");

    assert!(notices.lock().iter().any(|notice| {
        notice.resource == "conversation record" && notice.action == "restored-backup"
    }));
}

#[test]
fn background_reconcile_restores_corrupt_primary_from_valid_backup() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let store = ConversationStore::new(root.clone(), temp.path()).unwrap();
    let id = "conv-reconcile-bak";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    drop(store);

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    assert!(backup_path.is_file());
    // Keep index.json intact so startup takes the fast path and triggers background reconcile.
    fs::write(&record_path, b"{corrupt-reconcile-primary").unwrap();

    let notices = new_recovery_notices();
    let reopened =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if reopened
            .list()
            .first()
            .is_some_and(|summary| summary.title == "First Version")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }

    let summaries = reopened.list();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].title, "First Version");
    assert_eq!(
        fs::read(&record_path).unwrap(),
        fs::read(&backup_path).unwrap()
    );

    let index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert_eq!(index.conversations.len(), 1);
    assert_eq!(index.conversations[0].title, "First Version");

    assert!(notices.lock().iter().any(|notice| {
        notice.resource == "conversation record" && notice.action == "restored-backup"
    }));
}

#[test]
fn runtime_get_backup_restore_syncs_index_and_only_notifies_on_write_success() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversations");
    let notices = new_recovery_notices();
    let store =
        ConversationStore::new_with_recovery(root.clone(), temp.path(), notices.clone()).unwrap();
    let id = "conv-runtime-sync";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("First Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Second Version".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2 message".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let record_path = root.join(format!("{id}.json"));
    fs::write(&record_path, b"{corrupt-runtime").unwrap();

    let recovered = store.get(id).unwrap();
    assert_eq!(recovered.summary.title, "First Version");
    assert_eq!(store.list()[0].title, "First Version");

    let index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert_eq!(index.conversations[0].title, "First Version");
    assert!(notices.lock().iter().any(|notice| {
        notice.resource == "conversation record" && notice.action == "restored-backup"
    }));
}

#[test]
fn import_codex_backup_restore_does_not_deadlock_and_syncs_index() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let sessions = home.join(".codex/sessions/2026/08/30");
    fs::create_dir_all(&sessions).unwrap();
    let id = "01a0508c-c581-73f1-80e2-158bf3a08701";
    let rollout = sessions.join(format!("rollout-2026-08-30T01-00-00-{id}.jsonl"));
    fs::write(
        &rollout,
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\"}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Initial codex turn\"}}}}\n"
        ),
    )
    .unwrap();

    let root = temp.path().join("data");
    let notices = new_recovery_notices();
    let store =
        ConversationStore::with_codex_home(root.clone(), home.join(".codex"), notices.clone())
            .unwrap();
    assert_eq!(store.import_codex().unwrap().imported, 1);

    // Trigger a local save so `{id}.json.bak` holds the v1 codex record and primary holds v2.
    let mut local_messages = store.get(id).unwrap().messages;
    local_messages.push(ConversationMessage {
        role: ChatRole::User,
        content: "Local continuation".into(),
        attachments: None,
        tool_calls: None,
        timestamp: None,
        cache_usage: None,
        provider_id: None,
        model: None,
    });
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Local V2 Title".into()),
            messages: local_messages,
        })
        .unwrap();

    // Corrupt primary while keeping valid `.bak` (v1), and update rollout so `import_codex`
    // enters `get_with_limit_inner(..., false)` while holding `write_gate`.
    let record_path = root.join(format!("{id}.json"));
    fs::write(&record_path, b"{corrupt-during-import").unwrap();

    // Make the updated rollout exceed 32 MiB so `write_record` rejects the new payload,
    // verifying both no-deadlock during `.bak` restore AND that summaries + index.json
    // reflect the restored `.bak` record.
    let mut big_rollout =
        format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\"}}}}\n");
    let pad = "x".repeat(MAX_MESSAGE_CONTENT_BYTES - 16);
    for index in 0..34 {
        big_rollout.push_str(&format!(
            "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"m{index:02}-{pad}\"}}}}\n"
        ));
    }
    fs::write(&rollout, big_rollout).unwrap();

    let (tx, rx) = std::sync::mpsc::channel();
    let import_store = store.clone();
    std::thread::spawn(move || {
        let _ = tx.send(import_store.import_codex());
    });
    let import_result = rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("import_codex must not deadlock when restoring .bak under write_gate")
        .unwrap();
    assert_eq!(import_result.failed, 1);

    // Primary was restored from `.bak`, and both summaries & index.json were synced to `.bak`.
    assert_eq!(store.list()[0].message_count, 1);
    let index: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert_eq!(index.conversations[0].message_count, 1);
    assert!(notices.lock().iter().any(|notice| {
        notice.resource == "conversation record" && notice.action == "restored-backup"
    }));
}

#[test]
fn save_and_import_codex_reject_records_exceeding_32mib_without_corrupting_existing() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let sessions = home.join(".codex/sessions/2026/08/30");
    fs::create_dir_all(&sessions).unwrap();

    let root = temp.path().join("conversations");
    let store = ConversationStore::with_codex_home(
        root.clone(),
        home.join(".codex"),
        new_recovery_notices(),
    )
    .unwrap();

    let id = "conv-size-cap";
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V1".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v1".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();
    store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("V2".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "v2".into(),
                attachments: None,
                tool_calls: None,
                timestamp: None,
                cache_usage: None,
                provider_id: None,
                model: None,
            }],
        })
        .unwrap();

    let record_path = root.join(format!("{id}.json"));
    let backup_path = root.join(format!("{id}.json.bak"));
    let index_path = root.join("index.json");
    let primary_before = fs::read(&record_path).unwrap();
    let backup_before = fs::read(&backup_path).unwrap();
    let index_before = fs::read(&index_path).unwrap();

    let oversized_messages: Vec<ConversationMessage> = (0..34)
        .map(|_| ConversationMessage {
            role: ChatRole::User,
            content: "a".repeat(MAX_MESSAGE_CONTENT_BYTES),
            attachments: None,
            tool_calls: None,
            timestamp: None,
            cache_usage: None,
            provider_id: None,
            model: None,
        })
        .collect();
    let err = store
        .save(ConversationSaveRequest {
            id: id.into(),
            title: Some("Oversized".into()),
            messages: oversized_messages,
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(fs::read(&record_path).unwrap(), primary_before);
    assert_eq!(fs::read(&backup_path).unwrap(), backup_before);
    assert_eq!(fs::read(&index_path).unwrap(), index_before);
    assert_eq!(store.get(id).unwrap().summary.title, "V2");

    // Verify `import_codex` also rejects >32 MiB serialized records before writing to disk.
    let codex_id = "01a0508c-c581-73f1-80e2-158bf3a08702";
    let rollout = sessions.join(format!("rollout-2026-08-30T01-00-00-{codex_id}.jsonl"));
    let mut big_rollout =
        format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{codex_id}\"}}}}\n");
    let pad = "b".repeat(MAX_MESSAGE_CONTENT_BYTES - 16);
    for index in 0..34 {
        big_rollout.push_str(&format!(
            "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"b{index:02}-{pad}\"}}}}\n"
        ));
    }
    fs::write(&rollout, big_rollout).unwrap();

    let import_result = store.import_codex().unwrap();
    assert_eq!(import_result.failed, 1);
    assert_eq!(import_result.imported, 0);
    assert!(!root.join(format!("{codex_id}.json")).exists());
    assert!(store.list().iter().all(|summary| summary.id != codex_id));
}

#[test]
fn import_codex_syncs_archived_state_and_flushes_index_on_partial_write_failure() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let sessions = home.join(".codex/sessions/2026/08/30");
    let archived_sessions = home.join(".codex/archived_sessions");
    fs::create_dir_all(&sessions).unwrap();
    fs::create_dir_all(&archived_sessions).unwrap();

    let id_a = "01a0508c-c581-73f1-80e2-158bf3a08711";
    let rollout_a = sessions.join(format!("rollout-2026-08-30T01-00-01-{id_a}.jsonl"));
    fs::write(
        &rollout_a,
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id_a}\"}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Hello A\"}}}}\n"
        ),
    )
    .unwrap();

    let root = temp.path().join("data");
    let store = ConversationStore::with_codex_home(
        root.clone(),
        home.join(".codex"),
        new_recovery_notices(),
    )
    .unwrap();

    let first = store.import_codex().unwrap();
    assert_eq!(first.imported, 1);
    assert!(!store.list()[0].archived);

    // Move rollout_a to archived_sessions preserving file size and mtime.
    let archived_a = archived_sessions.join(format!("rollout-2026-08-30T01-00-01-{id_a}.jsonl"));
    fs::rename(&rollout_a, &archived_a).unwrap();

    let second = store.import_codex().unwrap();
    assert_eq!(second.updated, 1);
    assert_eq!(second.skipped, 0);
    assert!(store.list()[0].archived);
    let index_after_archive: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    assert!(index_after_archive.conversations[0].archived);

    // Batch import with a failing middle record (>32 MiB) must still import the
    // preceding and following valid records and flush all of them to `index.json`.
    let id_b = "01a0508c-c581-73f1-80e2-158bf3a08712";
    let id_c = "01a0508c-c581-73f1-80e2-158bf3a08713";
    let id_d = "01a0508c-c581-73f1-80e2-158bf3a08714";

    fs::write(
        sessions.join(format!("rollout-2026-08-30T01-00-02-{id_b}.jsonl")),
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id_b}\"}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Hello B\"}}}}\n"
        ),
    )
    .unwrap();

    let mut big_c = format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id_c}\"}}}}\n");
    let pad = "c".repeat(MAX_MESSAGE_CONTENT_BYTES - 16);
    for index in 0..34 {
        big_c.push_str(&format!(
            "{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"c{index:02}-{pad}\"}}}}\n"
        ));
    }
    fs::write(
        sessions.join(format!("rollout-2026-08-30T01-00-03-{id_c}.jsonl")),
        big_c,
    )
    .unwrap();

    fs::write(
        sessions.join(format!("rollout-2026-08-30T01-00-04-{id_d}.jsonl")),
        format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id_d}\"}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Hello D\"}}}}\n"
        ),
    )
    .unwrap();

    let batch = store.import_codex().unwrap();
    assert_eq!(batch.imported, 2);
    assert_eq!(batch.failed, 1);

    let index_after_batch: ConversationIndex = read_versioned_json(
        &root.join("index.json"),
        "conversation index",
        &new_recovery_notices(),
    )
    .unwrap();
    let indexed_ids: std::collections::HashSet<&str> = index_after_batch
        .conversations
        .iter()
        .map(|summary| summary.id.as_str())
        .collect();
    assert!(indexed_ids.contains(id_a));
    assert!(indexed_ids.contains(id_b));
    assert!(!indexed_ids.contains(id_c));
    assert!(indexed_ids.contains(id_d));
}
