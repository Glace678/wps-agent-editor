use std::path::PathBuf;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{
    error::AppResult,
    serde_util::deserialize_null_default,
    state::{
        atomic_write_json, new_recovery_notices, read_versioned_json, RecoveryNotices,
        DATA_SCHEMA_VERSION,
    },
};

pub const MAX_SESSION_DIRECTORIES: usize = 20;
pub const MAX_SESSION_FILES: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSessionPath {
    pub path: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub writable: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFileSession {
    pub main_directory: Option<StoredSessionPath>,
    pub current_directory: Option<StoredSessionPath>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub recent_directories: Vec<StoredSessionPath>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub open_files: Vec<StoredSessionPath>,
    pub active_file: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileSessionStoreFile {
    version: u32,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    session: StoredFileSession,
}

impl Default for FileSessionStoreFile {
    fn default() -> Self {
        Self {
            version: DATA_SCHEMA_VERSION,
            session: StoredFileSession::default(),
        }
    }
}

pub struct FileSessionStore {
    store_path: PathBuf,
    lock: Mutex<()>,
    notices: RecoveryNotices,
}

impl FileSessionStore {
    pub fn new(store_path: PathBuf) -> Self {
        Self::new_with_recovery(store_path, new_recovery_notices())
    }

    pub fn new_with_recovery(store_path: PathBuf, notices: RecoveryNotices) -> Self {
        Self {
            store_path,
            lock: Mutex::new(()),
            notices,
        }
    }

    pub fn load(&self) -> AppResult<StoredFileSession> {
        let _guard = self.lock.lock();
        let file: FileSessionStoreFile =
            read_versioned_json(&self.store_path, "file session", &self.notices)?;
        Ok(sanitize_counts(file.session))
    }

    pub fn save(&self, session: &StoredFileSession) -> AppResult<()> {
        let _guard = self.lock.lock();
        atomic_write_json(
            &self.store_path,
            &FileSessionStoreFile {
                version: DATA_SCHEMA_VERSION,
                session: sanitize_counts(session.clone()),
            },
        )
    }
}

fn sanitize_counts(mut session: StoredFileSession) -> StoredFileSession {
    session.recent_directories.truncate(MAX_SESSION_DIRECTORIES);
    session.open_files.truncate(MAX_SESSION_FILES);
    session
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_store_round_trips_a_versioned_snapshot() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let store = FileSessionStore::new(path.clone());
        let session = StoredFileSession {
            main_directory: Some(StoredSessionPath {
                path: temp.path().to_string_lossy().into_owned(),
                writable: true,
            }),
            open_files: vec![StoredSessionPath {
                path: temp
                    .path()
                    .join("document.txt")
                    .to_string_lossy()
                    .into_owned(),
                writable: false,
            }],
            active_file: Some(
                temp.path()
                    .join("document.txt")
                    .to_string_lossy()
                    .into_owned(),
            ),
            ..StoredFileSession::default()
        };

        store.save(&session).unwrap();
        drop(store);
        let reopened_store = FileSessionStore::new(path.clone());
        assert_eq!(reopened_store.load().unwrap(), session);

        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["version"], DATA_SCHEMA_VERSION);
        assert_eq!(value["session"]["openFiles"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn session_store_rejects_unversioned_and_future_data() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let store = FileSessionStore::new(path.clone());

        std::fs::write(&path, b"{}").unwrap();
        assert_eq!(store.load().unwrap(), StoredFileSession::default());
        std::fs::write(&path, br#"{"version":2,"session":{}}"#).unwrap();
        assert_eq!(store.load().unwrap_err().code, "unsupported-data-version");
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
    fn session_store_loads_versioned_file_missing_session_key() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let notices = new_recovery_notices();
        let store = FileSessionStore::new_with_recovery(path.clone(), notices.clone());

        std::fs::write(&path, br#"{"version":1}"#).unwrap();

        assert_eq!(store.load().unwrap(), StoredFileSession::default());
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));
    }

    #[test]
    fn session_store_defaults_missing_writable_to_read_only() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let notices = new_recovery_notices();
        let store = FileSessionStore::new_with_recovery(path.clone(), notices.clone());

        let main_dir = temp.path().to_string_lossy().into_owned();
        let open_file = temp.path().join("legacy.md").to_string_lossy().into_owned();
        let payload = serde_json::json!({
            "version": 1,
            "session": {
                "mainDirectory": { "path": main_dir },
                "openFiles": [{ "path": open_file }]
            }
        });
        std::fs::write(&path, serde_json::to_vec(&payload).unwrap()).unwrap();

        let loaded = store.load().unwrap();
        assert_eq!(
            loaded.main_directory,
            Some(StoredSessionPath {
                path: main_dir,
                writable: false,
            })
        );
        assert_eq!(
            loaded.open_files,
            vec![StoredSessionPath {
                path: open_file,
                writable: false,
            }]
        );
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));
    }

    #[test]
    fn session_store_rejects_future_version_without_quarantine() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let notices = new_recovery_notices();
        let store = FileSessionStore::new_with_recovery(path.clone(), notices.clone());

        std::fs::write(&path, br#"{"version":2}"#).unwrap();

        assert_eq!(store.load().unwrap_err().code, "unsupported-data-version");
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));
    }

    #[test]
    fn session_store_loads_explicit_null_default_fields_without_quarantine() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let notices = new_recovery_notices();
        let store = FileSessionStore::new_with_recovery(path.clone(), notices.clone());

        let main_dir = temp.path().to_string_lossy().into_owned();
        let payload = serde_json::json!({
            "version": DATA_SCHEMA_VERSION,
            "session": {
                "mainDirectory": { "path": main_dir, "writable": null },
                "currentDirectory": null,
                "recentDirectories": null,
                "openFiles": null,
                "activeFile": null
            }
        });
        std::fs::write(&path, serde_json::to_vec(&payload).unwrap()).unwrap();

        let loaded = store.load().unwrap();
        assert_eq!(
            loaded.main_directory,
            Some(StoredSessionPath {
                path: main_dir,
                writable: false,
            })
        );
        assert!(loaded.recent_directories.is_empty());
        assert!(loaded.open_files.is_empty());
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));

        // Top-level session: null also resolves cleanly to default session.
        std::fs::write(&path, br#"{"version":1,"session":null}"#).unwrap();
        assert_eq!(store.load().unwrap(), StoredFileSession::default());
        assert!(notices.lock().is_empty());
        assert!(path.exists());
        assert!(!has_quarantined_file(temp.path()));
    }

    #[test]
    fn session_store_still_quarantines_invalid_non_null_types() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file-session.json");
        let notices = new_recovery_notices();
        let store = FileSessionStore::new_with_recovery(path.clone(), notices.clone());

        std::fs::write(&path, br#"{"version":1,"session":{"openFiles":"broken"}}"#).unwrap();

        assert_eq!(store.load().unwrap(), StoredFileSession::default());
        assert_eq!(notices.lock().len(), 1);
        assert_eq!(notices.lock()[0].action, "quarantined");
        assert!(!path.exists());
        assert!(has_quarantined_file(temp.path()));
    }
}
