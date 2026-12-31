use crate::{
    error::{AppError, AppResult},
    serde_util::deserialize_null_default,
    state::{
        atomic_write_json, new_recovery_notices, read_versioned_json, RecoveryNotices,
        DATA_SCHEMA_VERSION,
    },
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Deserializer, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub id: String,
    pub name: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub role: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub system_prompt: String,
    #[serde(
        default,
        alias = "provider",
        deserialize_with = "deserialize_null_default"
    )]
    pub provider_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub model: String,
    #[serde(default)]
    pub reasoning: Option<serde_json::Value>,
    #[serde(
        default = "default_agent_color",
        deserialize_with = "deserialize_null_agent_color"
    )]
    pub color: String,
    #[serde(
        default = "default_enabled",
        deserialize_with = "deserialize_null_enabled"
    )]
    pub enabled: bool,
    #[serde(default)]
    pub description: Option<String>,
}

fn default_agent_color() -> String {
    "#6366f1".to_owned()
}

fn deserialize_null_agent_color<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::deserialize(deserializer)?.unwrap_or_else(default_agent_color))
}

fn default_enabled() -> bool {
    true
}

fn deserialize_null_enabled<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::deserialize(deserializer)?.unwrap_or_else(default_enabled))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentFile {
    version: u32,
    #[serde(default, deserialize_with = "deserialize_null_default")]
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
        Ok(Self {
            path,
            agents: RwLock::new(file.agents),
            write_lock: Mutex::new(()),
        })
    }

    pub fn list(&self) -> Vec<AgentConfig> {
        self.agents.read().clone()
    }

    pub fn save(&self, mut config: AgentConfig) -> AppResult<AgentConfig> {
        config.id = config.id.trim().to_owned();
        config.name = config.name.trim().to_owned();
        if config.id.is_empty() || config.name.is_empty() {
            return Err(AppError::invalid("Agent id and name are required"));
        }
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

    fn has_quarantined_file(dir: &std::path::Path) -> bool {
        std::fs::read_dir(dir).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".corrupt.")
        })
    }

    #[test]
    fn agent_store_loads_explicit_null_default_fields_without_quarantine() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let notices = new_recovery_notices();

        let payload = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "agents": [
                {
                    "id": "writer",
                    "name": "Writer",
                    "role": null,
                    "systemPrompt": null,
                    "providerId": null,
                    "model": null,
                    "color": null,
                    "enabled": null,
                    "reasoning": null,
                    "description": null
                }
            ]
        });
        std::fs::write(&path, serde_json::to_vec(&payload).unwrap()).unwrap();

        let store = AgentStore::new_with_recovery(path.clone(), notices.clone()).unwrap();
        let agents = store.list();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "writer");
        assert_eq!(agents[0].role, "");
        assert_eq!(agents[0].system_prompt, "");
        assert_eq!(agents[0].provider_id, "");
        assert_eq!(agents[0].model, "");
        assert_eq!(agents[0].color, "#6366f1");
        assert!(agents[0].enabled);
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));

        // Top-level agents: null also resolves cleanly to empty Vec.
        std::fs::write(&path, br#"{"version":1,"agents":null}"#).unwrap();
        let empty_store = AgentStore::new_with_recovery(path.clone(), notices.clone()).unwrap();
        assert!(empty_store.list().is_empty());
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));
    }

    #[test]
    fn agent_store_still_quarantines_invalid_non_null_types() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("agents.json");
        let notices = new_recovery_notices();

        std::fs::write(&path, br#"{"version":1,"agents":"broken"}"#).unwrap();

        let store = AgentStore::new_with_recovery(path.clone(), notices.clone()).unwrap();
        assert!(store.list().is_empty());
        assert_eq!(notices.lock().len(), 1);
        assert_eq!(notices.lock()[0].action, "quarantined");
        assert!(!path.exists());
        assert!(has_quarantined_file(temp.path()));
    }
}
