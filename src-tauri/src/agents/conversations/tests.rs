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
    let store = ConversationStore::new_with_recovery(root, temp.path(), notices).unwrap();
    let error = store.get(id).unwrap_err();
    assert_eq!(error.code, "conversation-corrupt");
    assert_eq!(fs::read(path).unwrap(), b"broken");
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

    // 1. Message count cap.
    let too_many_messages: Vec<ConversationMessage> = (0..=MAX_MESSAGES_PER_CONVERSATION)
        .map(|index| ConversationMessage {
            role: ChatRole::User,
            content: format!("m-{index}"),
            attachments: None,
            timestamp: None,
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

    // 2. Per-message content length cap.
    let err = store
        .save(ConversationSaveRequest {
            id: "oversized-content".into(),
            title: Some("Huge msg".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "a".repeat(MAX_MESSAGE_CONTENT_BYTES + 1),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::REQUEST_TOO_LARGE);
    assert_eq!(err.details.as_ref().unwrap()["kind"], "message-content");

    // 3. Per-message attachment count cap.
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
                timestamp: None,
            }],
        })
        .unwrap_err();
    assert_eq!(err.code, crate::error::codes::TOO_MANY_ATTACHMENTS);

    // 4. Normal saves succeed up to max_conversations, updates to existing still succeed,
    //    and a new conversation beyond the cap is rejected cleanly.
    for id in ["conv-1", "conv-2"] {
        store
            .save(ConversationSaveRequest {
                id: id.into(),
                title: Some(format!("Title {id}")),
                messages: vec![ConversationMessage {
                    role: ChatRole::User,
                    content: "normal message".into(),
                    attachments: None,
                    timestamp: None,
                }],
            })
            .unwrap();
    }
    assert_eq!(store.list().len(), 2);

    // Updating an existing conversation at the cap must still succeed.
    store
        .save(ConversationSaveRequest {
            id: "conv-1".into(),
            title: Some("Updated conv-1".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "updated content".into(),
                attachments: None,
                timestamp: None,
            }],
        })
        .unwrap();

    // Adding a 3rd distinct conversation exceeds max_conversations (2).
    let err = store
        .save(ConversationSaveRequest {
            id: "conv-3".into(),
            title: Some("Third".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "should fail".into(),
                attachments: None,
                timestamp: None,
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
                    timestamp: None,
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

    // Saving an unrelated conversation reuses the existing Arc for `alpha`.
    store
        .save(ConversationSaveRequest {
            id: "gamma".into(),
            title: Some("Title gamma".into()),
            messages: vec![ConversationMessage {
                role: ChatRole::User,
                content: "hello gamma".into(),
                attachments: None,
                timestamp: None,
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

    // Deleting `beta` also reuses the existing Arc for `alpha`.
    assert!(store.delete("beta").unwrap());
    let after_delete = store.list();
    let alpha_after_delete = after_delete
        .iter()
        .find(|summary| summary.id == "alpha")
        .unwrap();
    assert!(Arc::ptr_eq(&alpha_before, alpha_after_delete));
}
