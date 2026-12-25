use crate::{
    agents::{conversations::ConversationStore, runtime::AgentRuntime, store::AgentStore},
    error::{codes, AppError, AppResult},
    files::FileServices,
    providers::store::ProviderStore,
};
use parking_lot::RwLock;
use serde::{de::DeserializeOwned, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

pub(crate) const DATA_SCHEMA_VERSION: u32 = 1;
pub(crate) type RecoveryNotices = Arc<parking_lot::Mutex<Vec<RecoveryNotice>>>;

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct RecoveryNotice {
    pub resource: String,
    pub action: String,
    pub path: String,
    pub message: String,
}

pub struct AppState {
    pub files: FileServices,
    pub agents: AgentStore,
    pub conversations: ConversationStore,
    pub agent_runtime: AgentRuntime,
    pub providers: ProviderStore,
    pub language: RwLock<String>,
    pub theme: RwLock<String>,
    recovery_notices: RecoveryNotices,
    startup_files: parking_lot::Mutex<StartupFileQueue>,
    pub current_files: parking_lot::Mutex<HashMap<String, crate::files::models::GrantedPath>>,
    pub(crate) window_guard: parking_lot::Mutex<crate::window_guard::WindowGuard>,
}

impl AppState {
    pub fn initialize(app: &AppHandle) -> AppResult<Self> {
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|error| {
                AppError::internal(format!("Cannot resolve app data directory: {error}"))
            })?
            .join("v2");
        std::fs::create_dir_all(&app_data_dir)?;
        let home_dir = dirs::home_dir().ok_or_else(|| {
            AppError::not_found("Cannot resolve the current user's home directory")
        })?;
        let recovery_notices = Arc::new(parking_lot::Mutex::new(Vec::new()));

        Ok(Self {
            files: FileServices::new_with_recovery(
                app_data_dir.clone(),
                home_dir.clone(),
                recovery_notices.clone(),
            )?,
            agents: AgentStore::new_with_recovery(
                app_data_dir.join("agents.json"),
                recovery_notices.clone(),
            )?,
            conversations: ConversationStore::new_with_recovery(
                app_data_dir.join("conversations"),
                &home_dir,
                recovery_notices.clone(),
            )?,
            agent_runtime: AgentRuntime::default(),
            providers: ProviderStore::new_with_recovery(app_data_dir, recovery_notices.clone())?,
            language: RwLock::new("zh-CN".to_owned()),
            theme: RwLock::new("system".to_owned()),
            recovery_notices,
            startup_files: parking_lot::Mutex::new(StartupFileQueue::default()),
            current_files: parking_lot::Mutex::new(HashMap::new()),
            window_guard: parking_lot::Mutex::new(crate::window_guard::WindowGuard::default()),
        })
    }

    pub fn enqueue_startup_file(
        &self,
        window_label: impl Into<String>,
        grant: crate::files::models::GrantedPath,
    ) {
        self.startup_files.lock().push(window_label.into(), grant);
    }

    pub fn take_startup_files(&self, window_label: &str) -> Vec<crate::files::models::GrantedPath> {
        self.startup_files.lock().take(window_label)
    }

    pub fn take_recovery_notices(&self) -> Vec<RecoveryNotice> {
        std::mem::take(&mut *self.recovery_notices.lock())
    }

    pub fn revoke_window(&self, window_label: &str) {
        crate::process::terminal::kill_window(window_label);
        crate::process::debugger::stop_window(window_label);
        self.agent_runtime.cancel_window(window_label);
        self.files.access.revoke_owner(window_label);
        self.startup_files.lock().discard(window_label);
        self.current_files.lock().remove(window_label);
        self.window_guard.lock().take_close_allowed(window_label);
    }
}

#[derive(Default)]
struct StartupFileQueue {
    by_window: HashMap<String, VecDeque<crate::files::models::GrantedPath>>,
}

impl StartupFileQueue {
    fn push(&mut self, window_label: String, grant: crate::files::models::GrantedPath) {
        self.by_window
            .entry(window_label)
            .or_default()
            .push_back(grant);
    }

    fn take(&mut self, window_label: &str) -> Vec<crate::files::models::GrantedPath> {
        self.by_window
            .remove(window_label)
            .map(|queue| queue.into_iter().collect())
            .unwrap_or_default()
    }

    fn discard(&mut self, window_label: &str) {
        self.by_window.remove(window_label);
    }
}

pub(crate) fn new_recovery_notices() -> RecoveryNotices {
    Arc::new(parking_lot::Mutex::new(Vec::new()))
}

pub(crate) fn read_versioned_json<T>(
    path: &Path,
    resource: &str,
    notices: &RecoveryNotices,
) -> AppResult<T>
where
    T: DeserializeOwned + Default,
{
    match std::fs::read(path) {
        Ok(bytes) => match decode_versioned_json(&bytes, resource) {
            Ok(value) => Ok(value),
            Err(error) if error.code == codes::UNSUPPORTED_DATA_VERSION => Err(error),
            Err(primary_error) => recover_versioned_json(path, resource, notices, primary_error),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // A prior recovery may have quarantined the primary before an interrupted write.
            let backup = backup_path(path);
            match std::fs::read(&backup) {
                Ok(bytes) => match decode_versioned_json(&bytes, resource) {
                    Ok(value) => {
                        crate::files::atomic::write_atomic(path, &bytes)?;
                        push_recovery_notice(
                            notices,
                            resource,
                            "restored-backup",
                            &backup,
                            format!("Restored missing {resource} from a validated backup"),
                        );
                        Ok(value)
                    }
                    Err(error) if error.code == codes::UNSUPPORTED_DATA_VERSION => Err(error),
                    Err(error) => {
                        let quarantined = quarantine(&backup)?;
                        push_recovery_notice(
                            notices,
                            resource,
                            "quarantined",
                            &quarantined,
                            format!("Isolated damaged backup: {error}"),
                        );
                        Ok(T::default())
                    }
                },
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
                Err(error) => Err(error.into()),
            }
        }
        Err(error) => Err(error.into()),
    }
}

#[derive(serde::Deserialize)]
struct VersionHeader {
    #[serde(default)]
    version: Option<u64>,
}

#[derive(Clone, Copy, Default)]
enum CapturedVersion {
    #[default]
    Missing,
    Valid(u64),
    Invalid,
}

pub(crate) fn decode_versioned_json<T: DeserializeOwned>(
    bytes: &[u8],
    resource: &str,
) -> AppResult<T> {
    // Capture the top-level `"version"` field while deserializing `T` in a
    // single pass so large payloads are never parsed twice.
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let mut captured = CapturedVersion::Missing;
    let value = match T::deserialize(VersionCapturingDeserializer {
        inner: &mut deserializer,
        captured: &mut captured,
    }) {
        Ok(value) => value,
        Err(error) => {
            match captured {
                CapturedVersion::Valid(version) => {
                    if let Ok(version) = u32::try_from(version) {
                        ensure_data_version(resource, version)?;
                    }
                }
                CapturedVersion::Missing => {
                    // If `T::deserialize` failed before seeing `"version"` (for example
                    // on an incompatible field from a newer schema), inspect the header
                    // so future schemas still fail hard with `UNSUPPORTED_DATA_VERSION`.
                    if let Ok(header) = serde_json::from_slice::<VersionHeader>(bytes) {
                        if let Some(version) = header.version.and_then(|v| u32::try_from(v).ok()) {
                            ensure_data_version(resource, version)?;
                        }
                    }
                }
                CapturedVersion::Invalid => {}
            }
            return Err(error.into());
        }
    };
    deserializer.end()?;

    let version = match captured {
        CapturedVersion::Valid(version) => u32::try_from(version).ok(),
        CapturedVersion::Missing | CapturedVersion::Invalid => None,
    }
    .ok_or_else(|| {
        AppError::new(
            codes::INVALID_DATA,
            format!("{resource} has no valid version"),
        )
    })?;
    ensure_data_version(resource, version)?;
    Ok(value)
}

struct VersionCapturingDeserializer<'a, D> {
    inner: D,
    captured: &'a mut CapturedVersion,
}

impl<'de, 'a, D> serde::Deserializer<'de> for VersionCapturingDeserializer<'a, D>
where
    D: serde::Deserializer<'de>,
{
    type Error = D::Error;

    fn is_human_readable(&self) -> bool {
        self.inner.is_human_readable()
    }

    fn deserialize_any<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_any(TopLevelVisitor {
            inner: visitor,
            captured: self.captured,
        })
    }

    fn deserialize_map<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_map(TopLevelVisitor {
            inner: visitor,
            captured: self.captured,
        })
    }

    fn deserialize_struct<V>(
        self,
        name: &'static str,
        fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_struct(
            name,
            fields,
            TopLevelVisitor {
                inner: visitor,
                captured: self.captured,
            },
        )
    }

    fn deserialize_newtype_struct<V>(
        self,
        name: &'static str,
        visitor: V,
    ) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_newtype_struct(
            name,
            TopLevelVisitor {
                inner: visitor,
                captured: self.captured,
            },
        )
    }

    fn deserialize_option<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_option(TopLevelVisitor {
            inner: visitor,
            captured: self.captured,
        })
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 char str string bytes
        byte_buf unit unit_struct seq tuple tuple_struct enum identifier
        ignored_any
    }
}

struct TopLevelVisitor<'a, V> {
    inner: V,
    captured: &'a mut CapturedVersion,
}

impl<'de, 'a, V> serde::de::Visitor<'de> for TopLevelVisitor<'a, V>
where
    V: serde::de::Visitor<'de>,
{
    type Value = V::Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.inner.expecting(formatter)
    }

    fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::MapAccess<'de>,
    {
        self.inner.visit_map(VersionCapturingMapAccess {
            inner: map,
            captured: self.captured,
            next_is_version: false,
        })
    }

    fn visit_newtype_struct<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        self.inner
            .visit_newtype_struct(VersionCapturingDeserializer {
                inner: deserializer,
                captured: self.captured,
            })
    }

    fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        self.inner.visit_some(VersionCapturingDeserializer {
            inner: deserializer,
            captured: self.captured,
        })
    }

    fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Self::Value, E> {
        self.inner.visit_bool(v)
    }

    fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
        self.inner.visit_i64(v)
    }

    fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
        self.inner.visit_u64(v)
    }

    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
        self.inner.visit_f64(v)
    }

    fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
        self.inner.visit_str(v)
    }

    fn visit_borrowed_str<E: serde::de::Error>(self, v: &'de str) -> Result<Self::Value, E> {
        self.inner.visit_borrowed_str(v)
    }

    fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
        self.inner.visit_string(v)
    }

    fn visit_bytes<E: serde::de::Error>(self, v: &[u8]) -> Result<Self::Value, E> {
        self.inner.visit_bytes(v)
    }

    fn visit_borrowed_bytes<E: serde::de::Error>(self, v: &'de [u8]) -> Result<Self::Value, E> {
        self.inner.visit_borrowed_bytes(v)
    }

    fn visit_byte_buf<E: serde::de::Error>(self, v: Vec<u8>) -> Result<Self::Value, E> {
        self.inner.visit_byte_buf(v)
    }

    fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
        self.inner.visit_none()
    }

    fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
        self.inner.visit_unit()
    }

    fn visit_seq<A>(self, seq: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::SeqAccess<'de>,
    {
        self.inner.visit_seq(seq)
    }

    fn visit_enum<A>(self, data: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::EnumAccess<'de>,
    {
        self.inner.visit_enum(data)
    }
}

struct VersionCapturingMapAccess<'a, A> {
    inner: A,
    captured: &'a mut CapturedVersion,
    next_is_version: bool,
}

impl<'de, 'a, A> serde::de::MapAccess<'de> for VersionCapturingMapAccess<'a, A>
where
    A: serde::de::MapAccess<'de>,
{
    type Error = A::Error;

    fn next_key_seed<K>(&mut self, seed: K) -> Result<Option<K::Value>, Self::Error>
    where
        K: serde::de::DeserializeSeed<'de>,
    {
        self.next_is_version = false;
        self.inner.next_key_seed(KeyInspectSeed {
            inner: seed,
            is_version: &mut self.next_is_version,
        })
    }

    fn next_value_seed<V>(&mut self, seed: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::DeserializeSeed<'de>,
    {
        if std::mem::take(&mut self.next_is_version) {
            self.inner.next_value_seed(VersionValueSeed {
                inner: seed,
                captured: self.captured,
            })
        } else {
            self.inner.next_value_seed(seed)
        }
    }

    fn size_hint(&self) -> Option<usize> {
        self.inner.size_hint()
    }
}

struct KeyInspectSeed<'a, S> {
    inner: S,
    is_version: &'a mut bool,
}

impl<'de, 'a, S> serde::de::DeserializeSeed<'de> for KeyInspectSeed<'a, S>
where
    S: serde::de::DeserializeSeed<'de>,
{
    type Value = S::Value;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        self.inner.deserialize(KeyInspectDeserializer {
            inner: deserializer,
            is_version: self.is_version,
        })
    }
}

struct KeyInspectDeserializer<'a, D> {
    inner: D,
    is_version: &'a mut bool,
}

impl<'de, 'a, D> serde::Deserializer<'de> for KeyInspectDeserializer<'a, D>
where
    D: serde::Deserializer<'de>,
{
    type Error = D::Error;

    fn is_human_readable(&self) -> bool {
        self.inner.is_human_readable()
    }

    fn deserialize_any<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_any(KeyInspectVisitor {
            inner: visitor,
            is_version: self.is_version,
        })
    }

    fn deserialize_identifier<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_identifier(KeyInspectVisitor {
            inner: visitor,
            is_version: self.is_version,
        })
    }

    fn deserialize_str<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_str(KeyInspectVisitor {
            inner: visitor,
            is_version: self.is_version,
        })
    }

    fn deserialize_string<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_string(KeyInspectVisitor {
            inner: visitor,
            is_version: self.is_version,
        })
    }

    fn deserialize_bytes<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_bytes(KeyInspectVisitor {
            inner: visitor,
            is_version: self.is_version,
        })
    }

    fn deserialize_byte_buf<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_byte_buf(KeyInspectVisitor {
            inner: visitor,
            is_version: self.is_version,
        })
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 char
        option unit unit_struct newtype_struct seq tuple tuple_struct map struct
        enum ignored_any
    }
}

struct KeyInspectVisitor<'a, V> {
    inner: V,
    is_version: &'a mut bool,
}

impl<'de, 'a, V> serde::de::Visitor<'de> for KeyInspectVisitor<'a, V>
where
    V: serde::de::Visitor<'de>,
{
    type Value = V::Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.inner.expecting(formatter)
    }

    fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
        *self.is_version = v == "version";
        self.inner.visit_str(v)
    }

    fn visit_borrowed_str<E: serde::de::Error>(self, v: &'de str) -> Result<Self::Value, E> {
        *self.is_version = v == "version";
        self.inner.visit_borrowed_str(v)
    }

    fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
        *self.is_version = v == "version";
        self.inner.visit_string(v)
    }

    fn visit_bytes<E: serde::de::Error>(self, v: &[u8]) -> Result<Self::Value, E> {
        *self.is_version = v == b"version";
        self.inner.visit_bytes(v)
    }

    fn visit_borrowed_bytes<E: serde::de::Error>(self, v: &'de [u8]) -> Result<Self::Value, E> {
        *self.is_version = v == b"version";
        self.inner.visit_borrowed_bytes(v)
    }

    fn visit_byte_buf<E: serde::de::Error>(self, v: Vec<u8>) -> Result<Self::Value, E> {
        *self.is_version = v == b"version";
        self.inner.visit_byte_buf(v)
    }
}

struct VersionValueSeed<'a, S> {
    inner: S,
    captured: &'a mut CapturedVersion,
}

impl<'de, 'a, S> serde::de::DeserializeSeed<'de> for VersionValueSeed<'a, S>
where
    S: serde::de::DeserializeSeed<'de>,
{
    type Value = S::Value;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        self.inner.deserialize(VersionValueDeserializer {
            inner: deserializer,
            captured: self.captured,
        })
    }
}

struct VersionValueDeserializer<'a, D> {
    inner: D,
    captured: &'a mut CapturedVersion,
}

impl<'de, 'a, D> serde::Deserializer<'de> for VersionValueDeserializer<'a, D>
where
    D: serde::Deserializer<'de>,
{
    type Error = D::Error;

    fn is_human_readable(&self) -> bool {
        self.inner.is_human_readable()
    }

    fn deserialize_any<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_any(VersionValueVisitor {
            inner: visitor,
            captured: self.captured,
        })
    }

    fn deserialize_ignored_any<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        // Even when `T` ignores the `"version"` field, inspect the scalar value
        // so the top-level schema version is still captured and validated.
        self.inner.deserialize_any(VersionValueVisitor {
            inner: visitor,
            captured: self.captured,
        })
    }

    fn deserialize_option<V>(self, visitor: V) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_option(VersionValueVisitor {
            inner: visitor,
            captured: self.captured,
        })
    }

    fn deserialize_newtype_struct<V>(
        self,
        name: &'static str,
        visitor: V,
    ) -> Result<V::Value, Self::Error>
    where
        V: serde::de::Visitor<'de>,
    {
        self.inner.deserialize_newtype_struct(
            name,
            VersionValueVisitor {
                inner: visitor,
                captured: self.captured,
            },
        )
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 char str string bytes
        byte_buf unit unit_struct seq tuple tuple_struct map struct enum
        identifier
    }
}

struct VersionValueVisitor<'a, V> {
    inner: V,
    captured: &'a mut CapturedVersion,
}

impl<'de, 'a, V> serde::de::Visitor<'de> for VersionValueVisitor<'a, V>
where
    V: serde::de::Visitor<'de>,
{
    type Value = V::Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.inner.expecting(formatter)
    }

    fn visit_u8<E: serde::de::Error>(self, v: u8) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Valid(u64::from(v));
        self.inner.visit_u8(v)
    }

    fn visit_u16<E: serde::de::Error>(self, v: u16) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Valid(u64::from(v));
        self.inner.visit_u16(v)
    }

    fn visit_u32<E: serde::de::Error>(self, v: u32) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Valid(u64::from(v));
        self.inner.visit_u32(v)
    }

    fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Valid(v);
        self.inner.visit_u64(v)
    }

    fn visit_i8<E: serde::de::Error>(self, v: i8) -> Result<Self::Value, E> {
        *self.captured = u64::try_from(v)
            .map(CapturedVersion::Valid)
            .unwrap_or(CapturedVersion::Invalid);
        self.inner.visit_i8(v)
    }

    fn visit_i16<E: serde::de::Error>(self, v: i16) -> Result<Self::Value, E> {
        *self.captured = u64::try_from(v)
            .map(CapturedVersion::Valid)
            .unwrap_or(CapturedVersion::Invalid);
        self.inner.visit_i16(v)
    }

    fn visit_i32<E: serde::de::Error>(self, v: i32) -> Result<Self::Value, E> {
        *self.captured = u64::try_from(v)
            .map(CapturedVersion::Valid)
            .unwrap_or(CapturedVersion::Invalid);
        self.inner.visit_i32(v)
    }

    fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
        *self.captured = u64::try_from(v)
            .map(CapturedVersion::Valid)
            .unwrap_or(CapturedVersion::Invalid);
        self.inner.visit_i64(v)
    }

    fn visit_some<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        self.inner.visit_some(VersionValueDeserializer {
            inner: deserializer,
            captured: self.captured,
        })
    }

    fn visit_newtype_struct<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        self.inner.visit_newtype_struct(VersionValueDeserializer {
            inner: deserializer,
            captured: self.captured,
        })
    }

    fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_bool(v)
    }

    fn visit_f32<E: serde::de::Error>(self, v: f32) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_f32(v)
    }

    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_f64(v)
    }

    fn visit_char<E: serde::de::Error>(self, v: char) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_char(v)
    }

    fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_str(v)
    }

    fn visit_borrowed_str<E: serde::de::Error>(self, v: &'de str) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_borrowed_str(v)
    }

    fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_string(v)
    }

    fn visit_bytes<E: serde::de::Error>(self, v: &[u8]) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_bytes(v)
    }

    fn visit_borrowed_bytes<E: serde::de::Error>(self, v: &'de [u8]) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_borrowed_bytes(v)
    }

    fn visit_byte_buf<E: serde::de::Error>(self, v: Vec<u8>) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_byte_buf(v)
    }

    fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_none()
    }

    fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_unit()
    }

    fn visit_seq<A>(self, seq: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::SeqAccess<'de>,
    {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_seq(seq)
    }

    fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::MapAccess<'de>,
    {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_map(map)
    }

    fn visit_enum<A>(self, data: A) -> Result<Self::Value, A::Error>
    where
        A: serde::de::EnumAccess<'de>,
    {
        *self.captured = CapturedVersion::Invalid;
        self.inner.visit_enum(data)
    }
}

fn recover_versioned_json<T: DeserializeOwned + Default>(
    path: &Path,
    resource: &str,
    notices: &RecoveryNotices,
    primary_error: AppError,
) -> AppResult<T> {
    let backup = backup_path(path);
    match std::fs::read(&backup) {
        Ok(bytes) => match decode_versioned_json::<T>(&bytes, resource) {
            Ok(value) => {
                let quarantined = quarantine(path)?;
                crate::files::atomic::write_atomic(path, &bytes)?;
                push_recovery_notice(
                    notices,
                    resource,
                    "restored-backup",
                    &quarantined,
                    format!("Restored {resource} from a validated backup"),
                );
                return Ok(value);
            }
            Err(error) if error.code == codes::UNSUPPORTED_DATA_VERSION => return Err(error),
            Err(error) => {
                let quarantined = quarantine(&backup)?;
                push_recovery_notice(
                    notices,
                    resource,
                    "quarantined",
                    &quarantined,
                    format!("Isolated damaged backup: {error}"),
                );
            }
        },
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        Err(_) => log::debug!("No backup exists for {resource}"),
    }

    let quarantined = quarantine(path)?;
    push_recovery_notice(
        notices,
        resource,
        "quarantined",
        &quarantined,
        format!("Isolated damaged {resource}: {primary_error}"),
    );
    Ok(T::default())
}

/// Hard ceiling on recovery notices held for the lifetime of the process.
/// Damaged-file batches (a directory full of forged .json files) would
/// otherwise grow the list without bound (wps_02 D-9).
const MAX_RECOVERY_NOTICES: usize = 256;

pub(crate) fn push_recovery_notice(
    notices: &RecoveryNotices,
    resource: &str,
    action: &str,
    path: &Path,
    message: impl Into<String>,
) {
    let mut guard = notices.lock();
    let path_text = path.to_string_lossy();
    // The same damaged file can be reported repeatedly during index rebuilds;
    // an identical (resource, action, path) notice carries no new information.
    if guard.iter().any(|notice| {
        notice.resource == resource && notice.action == action && notice.path == path_text
    }) {
        return;
    }
    // Ring eviction: drop the oldest entry once the cap is reached.
    if guard.len() >= MAX_RECOVERY_NOTICES {
        guard.remove(0);
    }
    guard.push(RecoveryNotice {
        resource: resource.to_owned(),
        action: action.to_owned(),
        path: path_text.into_owned(),
        message: message.into(),
    });
}

fn backup_path(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "state.json".to_owned());
    path.with_file_name(format!("{name}.bak"))
}

pub(crate) fn quarantine(path: &Path) -> AppResult<PathBuf> {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "state.json".to_owned());
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let mut destination = path.with_file_name(format!("{name}.corrupt.{timestamp}"));
    let mut suffix = 0_u32;
    while destination.exists() {
        suffix = suffix.saturating_add(1);
        destination = path.with_file_name(format!("{name}.corrupt.{timestamp}.{suffix}"));
    }
    std::fs::rename(path, &destination)?;
    Ok(destination)
}

pub(crate) fn atomic_write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> AppResult<()> {
    let mut data = serde_json::to_vec_pretty(value)?;
    data.push(b'\n');
    if let Ok(existing) = std::fs::read(path) {
        if existing == data {
            return Ok(());
        }
        let current = serde_json::from_slice::<VersionHeader>(&existing)
            .ok()
            .and_then(|header| header.version)
            == Some(u64::from(DATA_SCHEMA_VERSION));
        if current {
            crate::files::atomic::write_atomic(&backup_path(path), &existing)?;
        }
    }
    crate::files::atomic::write_atomic(path, &data)
}

pub(crate) fn ensure_data_version(resource: &str, actual: u32) -> AppResult<()> {
    if actual == DATA_SCHEMA_VERSION {
        return Ok(());
    }
    Err(AppError::new(
        codes::UNSUPPORTED_DATA_VERSION,
        format!("Unsupported {resource} data version {actual}; expected {DATA_SCHEMA_VERSION}"),
    )
    .with_details(serde_json::json!({
        "resource": resource,
        "actual": actual,
        "expected": DATA_SCHEMA_VERSION,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::models::GrantedPath;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, Deserialize, Serialize)]
    struct TestFile {
        #[serde(default = "test_version")]
        version: u32,
        #[serde(default)]
        value: String,
    }

    impl Default for TestFile {
        fn default() -> Self {
            Self {
                version: DATA_SCHEMA_VERSION,
                value: String::new(),
            }
        }
    }

    fn test_version() -> u32 {
        DATA_SCHEMA_VERSION
    }

    #[test]
    fn startup_files_are_window_scoped_and_taken_once() {
        let mut queue = StartupFileQueue::default();
        queue.push(
            "main".to_owned(),
            GrantedPath {
                path: "main.txt".to_owned(),
                grant_id: "main-grant".to_owned(),
            },
        );
        queue.push(
            "other".to_owned(),
            GrantedPath {
                path: "other.txt".to_owned(),
                grant_id: "other-grant".to_owned(),
            },
        );

        let main = queue.take("main");
        assert_eq!(main.len(), 1);
        assert_eq!(main[0].grant_id, "main-grant");
        assert!(queue.take("main").is_empty());
        assert_eq!(queue.take("other")[0].grant_id, "other-grant");
    }

    #[test]
    fn damaged_primary_restores_a_valid_backup() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, b"broken").unwrap();
        std::fs::write(backup_path(&path), br#"{"version":1,"value":"backup"}"#).unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.value, "backup");
        assert_eq!(notices.lock()[0].action, "restored-backup");
        assert!(std::fs::read_dir(temp.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt.")));
    }

    #[test]
    fn damaged_primary_and_backup_are_quarantined_to_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, b"broken").unwrap();
        std::fs::write(backup_path(&path), b"also broken").unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.version, DATA_SCHEMA_VERSION);
        assert_eq!(notices.lock()[0].action, "quarantined");
        assert!(!path.exists());
        assert!(!backup_path(&path).exists());
        let clean: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(clean.version, DATA_SCHEMA_VERSION);
    }

    #[test]
    fn missing_primary_recovers_the_remaining_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let data = br#"{"version":1,"value":"survives"}"#;
        std::fs::write(backup_path(&path), data).unwrap();
        let notices = new_recovery_notices();
        let state: TestFile = read_versioned_json(&path, "test", &notices).unwrap();
        assert_eq!(state.value, "survives");
        assert_eq!(std::fs::read(&path).unwrap(), data);
        assert_eq!(notices.lock()[0].action, "restored-backup");
    }

    #[test]
    fn future_schema_is_a_hard_failure() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(&path, br#"{"version":2,"value":"future"}"#).unwrap();
        let notices = new_recovery_notices();
        let error = read_versioned_json::<TestFile>(&path, "test state", &notices).unwrap_err();
        assert_eq!(error.code, codes::UNSUPPORTED_DATA_VERSION);
        assert!(path.exists());
        assert!(notices.lock().is_empty());
    }

    #[test]
    fn missing_primary_quarantines_corrupt_backup_to_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(backup_path(&path), b"{corrupt").unwrap();
        let notices = new_recovery_notices();
        let value: TestFile = read_versioned_json(&path, "test state", &notices).unwrap();
        assert_eq!(value.version, DATA_SCHEMA_VERSION);
        assert!(value.value.is_empty());
        assert!(!path.exists());
        assert!(!backup_path(&path).exists());
        let recorded = notices.lock();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].action, "quarantined");
        assert_eq!(recorded[0].resource, "test state");
        assert!(std::fs::read_dir(temp.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".corrupt.")));
    }

    #[test]
    fn missing_primary_with_future_version_backup_is_hard_failure() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        std::fs::write(backup_path(&path), br#"{"version":2,"value":"future"}"#).unwrap();
        let notices = new_recovery_notices();
        let error = read_versioned_json::<TestFile>(&path, "test state", &notices).unwrap_err();
        assert_eq!(error.code, codes::UNSUPPORTED_DATA_VERSION);
        assert!(!path.exists());
        assert!(backup_path(&path).exists());
        assert!(notices.lock().is_empty());
    }

    #[test]
    fn single_pass_decode_rejects_unversioned_payload() {
        let missing = decode_versioned_json::<TestFile>(br#"{"value":"no-version"}"#, "test state")
            .unwrap_err();
        assert_eq!(missing.code, codes::INVALID_DATA);

        let null_version = decode_versioned_json::<TestFile>(
            br#"{"version":null,"value":"null-version"}"#,
            "test state",
        )
        .unwrap_err();
        assert_eq!(null_version.code, codes::INVALID_DATA);

        let overflow = decode_versioned_json::<TestFile>(
            br#"{"version":4294967296,"value":"overflow"}"#,
            "test state",
        )
        .unwrap_err();
        assert_eq!(overflow.code, codes::INVALID_DATA);

        let trailing = decode_versioned_json::<TestFile>(
            br#"{"version":1,"value":"ok"} trailing"#,
            "test state",
        )
        .unwrap_err();
        assert_eq!(trailing.code, codes::INVALID_DATA);
    }

    #[test]
    fn single_pass_decode_handles_nested_versions_and_future_schemas() {
        #[derive(Debug, Deserialize)]
        struct StrictFile {
            #[allow(dead_code)]
            version: u32,
            required: String,
            nested: serde_json::Value,
        }

        #[derive(Debug, Deserialize)]
        struct NoVersionFieldFile {
            value: String,
        }

        let valid: StrictFile = decode_versioned_json(
            br#"{"version":1,"required":"ok","nested":{"version":99}}"#,
            "strict",
        )
        .unwrap();
        assert_eq!(valid.required, "ok");
        assert_eq!(valid.nested["version"], 99);

        let future_version_first = decode_versioned_json::<StrictFile>(
            br#"{"version":2,"required":123,"nested":{}}"#,
            "strict",
        )
        .unwrap_err();
        assert_eq!(future_version_first.code, codes::UNSUPPORTED_DATA_VERSION);

        let future_version_last = decode_versioned_json::<StrictFile>(
            br#"{"required":123,"nested":{},"version":2}"#,
            "strict",
        )
        .unwrap_err();
        assert_eq!(future_version_last.code, codes::UNSUPPORTED_DATA_VERSION);

        let ignored_ok: NoVersionFieldFile =
            decode_versioned_json(br#"{"version":1,"value":"ok"}"#, "ignored").unwrap();
        assert_eq!(ignored_ok.value, "ok");

        let ignored_missing =
            decode_versioned_json::<NoVersionFieldFile>(br#"{"value":"missing"}"#, "ignored")
                .unwrap_err();
        assert_eq!(ignored_missing.code, codes::INVALID_DATA);

        let ignored_future = decode_versioned_json::<NoVersionFieldFile>(
            br#"{"version":2,"value":"future"}"#,
            "ignored",
        )
        .unwrap_err();
        assert_eq!(ignored_future.code, codes::UNSUPPORTED_DATA_VERSION);
    }

    #[test]
    fn atomic_write_json_skips_disk_writes_when_bytes_unchanged() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("state.json");
        let initial = TestFile {
            version: DATA_SCHEMA_VERSION,
            value: "same".to_owned(),
        };
        atomic_write_json(&path, &initial).unwrap();
        assert!(!backup_path(&path).exists());

        let mtime_before = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));

        atomic_write_json(&path, &initial).unwrap();
        let mtime_after = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(mtime_after, mtime_before);
        assert!(!backup_path(&path).exists());

        let updated = TestFile {
            version: DATA_SCHEMA_VERSION,
            value: "updated".to_owned(),
        };
        atomic_write_json(&path, &updated).unwrap();
        assert!(backup_path(&path).exists());
        let backup: TestFile =
            decode_versioned_json(&std::fs::read(backup_path(&path)).unwrap(), "backup").unwrap();
        assert_eq!(backup.value, "same");
        let primary: TestFile =
            decode_versioned_json(&std::fs::read(&path).unwrap(), "primary").unwrap();
        assert_eq!(primary.value, "updated");
    }
}
