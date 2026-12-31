use crate::{
    error::{AppError, AppResult},
    state::{
        atomic_write_json, new_recovery_notices, persist_sanitized_state_file,
        push_recovery_notice, read_versioned_json, RecoveryNotices, DATA_SCHEMA_VERSION,
    },
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default, alias = "provider")]
    pub provider_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub reasoning: Option<serde_json::Value>,
    #[serde(default = "default_agent_color")]
    pub color: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub description: Option<String>,
}

fn default_agent_color() -> String {
    "#6366f1".to_owned()
}

fn default_enabled() -> bool {
    true
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentFile {
    version: u32,
    #[serde(default)]
    agents: Vec<AgentConfig>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentFileRef<'a> {
    version: u32,
    agents: &'a [AgentConfig],
}

impl Default for AgentFile {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            agents: Vec::new(),
        }
    }
}

pub struct AgentStore {
    path: PathBuf,
    agents: RwLock<Vec<AgentConfig>>,
    write_lock: Mutex<()>,
}

impl AgentStore {
    pub fn new(path: PathBuf) -> AppResult<Self> {
        Self::new_with_recovery(path, new_recovery_notices())
    }

    pub fn new_with_recovery(path: PathBuf, notices: RecoveryNotices) -> AppResult<Self> {
        let file: AgentFile = read_versioned_json(&path, "agent configuration", &notices)?;
        let mut valid_agents: Vec<AgentConfig> = Vec::with_capacity(file.agents.len());
        let mut seen_ids: HashMap<String, (usize, bool)> =
            HashMap::with_capacity(file.agents.len());
        let mut dropped_invalid_agents = Vec::new();
        let mut duplicate_agent_ids = Vec::new();
        let mut normalized_agent_ids = Vec::new();

        for agent in file.agents {
            let raw_id = agent.id.clone();
            let raw_name = agent.name.clone();
            let normalized = match normalize_agent_config(agent) {
                Ok(agent) => agent,
                Err(_) => {
                    log::warn!(
                        "Dropping agent configuration '{}' with empty id or name on startup",
                        raw_id
                    );
                    dropped_invalid_agents.push(if raw_id.trim().is_empty() {
                        "(empty)".to_owned()
                    } else {
                        raw_id
                    });
                    continue;
                }
            };
            let is_canonical_id = normalized.id == raw_id;
            let was_trimmed = !is_canonical_id || normalized.name != raw_name;

            if let Some((existing_idx, existing_canonical)) = seen_ids.get_mut(&normalized.id) {
                log::warn!(
                    "Deduplicating agent configuration '{}' on startup",
                    normalized.id
                );
                duplicate_agent_ids.push(normalized.id.clone());
                if !*existing_canonical && is_canonical_id {
                    valid_agents[*existing_idx] = normalized;
                    *existing_canonical = true;
                }
            } else {
                let idx = valid_agents.len();
                let id = normalized.id.clone();
                seen_ids.insert(id.clone(), (idx, is_canonical_id));
                if was_trimmed {
                    normalized_agent_ids.push(id);
                }
                valid_agents.push(normalized);
            }
        }

        if !dropped_invalid_agents.is_empty()
            || !duplicate_agent_ids.is_empty()
            || !normalized_agent_ids.is_empty()
        {
            let (notice_path, persistence_note) = persist_sanitized_state_file(
                &path,
                "agent configuration",
                &AgentFileRef {
                    version: DATA_SCHEMA_VERSION,
                    agents: &valid_agents,
                },
            );
            if !dropped_invalid_agents.is_empty() {
                push_recovery_notice(
                    &notices,
                    "agent configuration",
                    "skipped-invalid-entry",
                    &notice_path,
                    format!(
                        "Skipped {} agent configuration(s) with empty id or name: {}{}",
                        dropped_invalid_agents.len(),
                        dropped_invalid_agents.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !duplicate_agent_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "agent configuration",
                    "deduplicated-id",
                    &notice_path,
                    format!(
                        "Removed {} duplicate agent configuration(s): {}{}",
                        duplicate_agent_ids.len(),
                        duplicate_agent_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
            if !normalized_agent_ids.is_empty() {
                push_recovery_notice(
                    &notices,
                    "agent configuration",
                    "normalized-entries",
                    &notice_path,
                    format!(
                        "Normalized {} agent configuration(s): {}{}",
                        normalized_agent_ids.len(),
                        normalized_agent_ids.join(", "),
                        persistence_note,
                    ),
                );
            }
        }

        Ok(Self {
            path,
            agents: RwLock::new(valid_agents),
            write_lock: Mutex::new(()),
        })
    }

    pub fn list(&self) -> Vec<AgentConfig> {
        self.agents.read().clone()
    }

    pub fn save(&self, config: AgentConfig) -> AppResult<AgentConfig> {
        let config = normalize_agent_config(config)?;
        let _write_guard = self.write_lock.lock();
        let mut candidate = self.agents.read().clone();
        if let Some(existing) = candidate.iter_mut().find(|agent| agent.id == config.id) {
            *existing = config.clone();
        } else {
            candidate.push(config.clone());
        }
        atomic_write_json(
            &self.path,
            &AgentFileRef {
                version: DATA_SCHEMA_VERSION,
                agents: &candidate,
            },
        )?;
        *self.agents.write() = candidate;
        Ok(config)
    }

    pub fn delete(&self, id: &str) -> AppResult<bool> {
        let _write_guard = self.write_lock.lock();
        let mut candidate = self.agents.read().clone();
        let original_len = candidate.len();
        let target_id = id.trim();
        candidate.retain(|agent| agent.id != target_id);
        if candidate.len() == original_len {
            return Ok(false);
        }
        atomic_write_json(
            &self.path,
            &AgentFileRef {
                version: DATA_SCHEMA_VERSION,
                agents: &candidate,
            },
        )?;
        *self.agents.write() = candidate;
        Ok(true)
    }
}

fn normalize_agent_config(mut config: AgentConfig) -> AppResult<AgentConfig> {
    config.id = config.id.trim().to_owned();
    config.name = config.name.trim().to_owned();
    if config.id.is_empty() || config.name.is_empty() {
        return Err(AppError::invalid("Agent id and name are required"));
    }
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_store_round_trips() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let store = AgentStore::new(path.clone()).unwrap();
        store
            .save(AgentConfig {
                id: "writer".into(),
                name: "Writer".into(),
                role: "writer".into(),
                provider_id: "openai".into(),
                model: "gpt".into(),
                system_prompt: String::new(),
                reasoning: None,
                color: "#6366f1".into(),
                enabled: true,
                description: None,
            })
            .unwrap();
        let reopened = AgentStore::new(path.clone()).unwrap();
        assert_eq!(reopened.list().len(), 1);
        assert!(reopened.delete(" writer  ").unwrap());
        assert!(AgentStore::new(path).unwrap().list().is_empty());
    }

    #[test]
    fn agent_store_recovers_unversioned_and_rejects_future_data() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        std::fs::write(&path, b"[]").unwrap();
        let notices = new_recovery_notices();
        let recovered = AgentStore::new_with_recovery(path.clone(), notices.clone()).unwrap();
        assert!(recovered.list().is_empty());
        assert_eq!(notices.lock()[0].action, "quarantined");
        assert!(!path.exists());

        std::fs::write(&path, br#"{"version":2,"agents":[]}"#).unwrap();
        assert_eq!(
            AgentStore::new(path).err().unwrap().code,
            "unsupported-data-version"
        );
    }

    fn sample_agent(id: &str, name: &str) -> AgentConfig {
        AgentConfig {
            id: id.into(),
            name: name.into(),
            role: "writer".into(),
            provider_id: "openai".into(),
            model: "gpt-4o".into(),
            system_prompt: "You are a helpful assistant.".into(),
            reasoning: None,
            color: "#6366f1".into(),
            enabled: true,
            description: Some("Sample description".into()),
        }
    }

    #[test]
    fn agent_file_ref_matches_agent_file_json_parity() {
        let agents = vec![
            sample_agent("writer", "Writer"),
            AgentConfig {
                id: "reviewer".into(),
                name: "Reviewer".into(),
                role: "reviewer".into(),
                provider_id: "anthropic".into(),
                model: "claude".into(),
                system_prompt: String::new(),
                reasoning: Some(serde_json::json!({ "effort": "high" })),
                color: "#10b981".into(),
                enabled: false,
                description: None,
            },
        ];

        let owned = serde_json::to_vec_pretty(&AgentFile {
            version: DATA_SCHEMA_VERSION,
            agents: agents.clone(),
        })
        .unwrap();
        let borrowed = serde_json::to_vec_pretty(&AgentFileRef {
            version: DATA_SCHEMA_VERSION,
            agents: &agents,
        })
        .unwrap();

        assert_eq!(borrowed, owned);
    }

    #[test]
    fn agent_store_failed_write_preserves_in_memory_state() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let store = AgentStore::new(path.clone()).unwrap();
        store.save(sample_agent("writer", "Writer")).unwrap();

        // Replace target file with a non-empty directory so atomic rename fails across platforms.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("blocker"), b"lock").unwrap();

        assert!(store.save(sample_agent("reviewer", "Reviewer")).is_err());
        let after_insert_err = store.list();
        assert_eq!(after_insert_err.len(), 1);
        assert_eq!(after_insert_err[0].id, "writer");
        assert_eq!(after_insert_err[0].name, "Writer");

        assert!(store
            .save(sample_agent("writer", "Updated Writer"))
            .is_err());
        let after_update_err = store.list();
        assert_eq!(after_update_err.len(), 1);
        assert_eq!(after_update_err[0].name, "Writer");

        assert!(store.delete("writer").is_err());
        let after_delete_err = store.list();
        assert_eq!(after_delete_err.len(), 1);
        assert_eq!(after_delete_err[0].id, "writer");

        // Deleting a non-existent id should still short-circuit without touching disk.
        assert!(!store.delete("missing").unwrap());
    }

    #[test]
    fn agent_store_serializes_concurrent_saves_and_deletes() {
        use std::collections::BTreeSet;
        use std::sync::{Arc, Barrier};

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let store = Arc::new(AgentStore::new(path.clone()).unwrap());

        for idx in 0..4 {
            store
                .save(sample_agent(
                    &format!("delete-{idx}"),
                    &format!("Delete {idx}"),
                ))
                .unwrap();
        }

        let barrier = Arc::new(Barrier::new(6));
        let mut handles = Vec::new();

        for thread_idx in 0..4 {
            let store = Arc::clone(&store);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for item_idx in 0..3 {
                    let id = format!("writer-{thread_idx}-{item_idx}");
                    let name = format!("Writer {thread_idx}-{item_idx}");
                    store.save(sample_agent(&id, &name)).unwrap();
                }
            }));
        }

        for deleter_idx in 0..2 {
            let store = Arc::clone(&store);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for offset in 0..2 {
                    let id = format!("delete-{}", deleter_idx * 2 + offset);
                    assert!(store.delete(&id).unwrap());
                }
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }

        let expected: BTreeSet<String> = (0..4)
            .flat_map(|t| (0..3).map(move |i| format!("writer-{t}-{i}")))
            .collect();

        let in_memory: BTreeSet<String> = store.list().into_iter().map(|a| a.id).collect();
        assert_eq!(in_memory, expected);

        let reopened: BTreeSet<String> = AgentStore::new(path)
            .unwrap()
            .list()
            .into_iter()
            .map(|a| a.id)
            .collect();
        assert_eq!(reopened, expected);
    }

    #[test]
    fn agent_store_list_observes_consistent_snapshots_during_concurrent_writes() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Barrier,
        };

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let store = Arc::new(AgentStore::new(path).unwrap());

        for idx in 0..4 {
            store
                .save(sample_agent(&format!("seed-{idx}"), &format!("Seed {idx}")))
                .unwrap();
        }

        let barrier = Arc::new(Barrier::new(2));
        let done = Arc::new(AtomicBool::new(false));

        let writer_store = Arc::clone(&store);
        let writer_barrier = Arc::clone(&barrier);
        let writer_done = Arc::clone(&done);
        let writer = std::thread::spawn(move || {
            writer_barrier.wait();
            for rev in 0..8 {
                writer_store
                    .save(sample_agent("seed-0", &format!("Seed 0 rev {rev}")))
                    .unwrap();
            }
            assert!(writer_store.delete("seed-3").unwrap());
            writer_done.store(true, Ordering::Release);
        });

        let reader_store = Arc::clone(&store);
        let reader_barrier = Arc::clone(&barrier);
        let reader_done = Arc::clone(&done);
        let reader = std::thread::spawn(move || {
            let mut reads = 0usize;
            reader_barrier.wait();
            while !reader_done.load(Ordering::Acquire) {
                let snapshot = reader_store.list();
                assert!(snapshot.len() == 4 || snapshot.len() == 3);
                reads += 1;
                std::thread::yield_now();
            }
            reads
        });

        writer.join().unwrap();
        let reads = reader.join().unwrap();
        assert!(reads > 0);
        assert_eq!(store.list().len(), 3);
    }

    #[test]
    fn agent_store_cold_start_normalizes_trimmed_id_and_allows_delete() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "agents": [
                sample_agent(" writer ", "  Writer Name  ")
            ]
        }))
        .unwrap();
        std::fs::write(&path, &raw).unwrap();

        let first_notices = new_recovery_notices();
        let store = AgentStore::new_with_recovery(path.clone(), first_notices.clone()).unwrap();
        let agents = store.list();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "writer");
        assert_eq!(agents[0].name, "Writer Name");

        let recorded = first_notices.lock().clone();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].resource, "agent configuration");
        assert_eq!(recorded[0].action, "normalized-entries");
        let backup = PathBuf::from(&recorded[0].path);
        assert_ne!(backup, path);
        assert_eq!(std::fs::read(&backup).unwrap(), raw);

        // Second cold start on normalized file: zero notices, zero writes.
        let mtime_before = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        let second_notices = new_recovery_notices();
        let second_store =
            AgentStore::new_with_recovery(path.clone(), second_notices.clone()).unwrap();
        assert!(second_notices.lock().is_empty());
        assert_eq!(
            std::fs::metadata(&path).unwrap().modified().unwrap(),
            mtime_before
        );

        // Deleting by canonical id succeeds and persists across restart.
        assert!(second_store.delete("writer").unwrap());
        let after_delete = AgentStore::new(path).unwrap();
        assert!(after_delete.list().is_empty());
    }

    #[test]
    fn agent_store_cold_start_drops_empty_and_deduplicates_preserving_canonical() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "agents": [
                sample_agent(" writer ", "Padded Writer"),
                sample_agent("writer", "Canonical Writer"),
                sample_agent("   ", "Empty ID"),
                sample_agent("no-name", "   ")
            ]
        }))
        .unwrap();
        std::fs::write(&path, &raw).unwrap();

        let notices = new_recovery_notices();
        let store = AgentStore::new_with_recovery(path.clone(), notices.clone()).unwrap();
        let agents = store.list();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "writer");
        assert_eq!(agents[0].name, "Canonical Writer");

        let recorded = notices.lock().clone();
        assert!(recorded
            .iter()
            .any(|n| n.resource == "agent configuration" && n.action == "skipped-invalid-entry"));
        assert!(recorded
            .iter()
            .any(|n| n.resource == "agent configuration" && n.action == "deduplicated-id"));

        // Second cold start is idempotent.
        let second_notices = new_recovery_notices();
        let second_store = AgentStore::new_with_recovery(path, second_notices.clone()).unwrap();
        assert!(second_notices.lock().is_empty());
        assert_eq!(second_store.list().len(), 1);
        assert_eq!(second_store.list()[0].name, "Canonical Writer");
    }

    #[test]
    fn agent_store_cold_start_preserves_primary_when_rewrite_fails() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let raw = serde_json::to_vec_pretty(&serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "agents": [
                sample_agent(" writer ", "Writer")
            ]
        }))
        .unwrap();
        std::fs::write(&path, &raw).unwrap();

        let original_perms = std::fs::metadata(&path).unwrap().permissions();
        let mut readonly_perms = original_perms.clone();
        readonly_perms.set_readonly(true);
        std::fs::set_permissions(&path, readonly_perms).unwrap();

        let notices = new_recovery_notices();
        let store_result = AgentStore::new_with_recovery(path.clone(), notices.clone());

        std::fs::set_permissions(&path, original_perms).unwrap();

        let store =
            store_result.expect("startup should still succeed with normalized in-memory state");
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.list()[0].id, "writer");
        assert_eq!(std::fs::read(&path).unwrap(), raw);

        let recorded = notices.lock().clone();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0].message.contains("preserved unchanged"));
    }
}
