use serde::Serialize;
use serde_json::Value;
use std::fmt::{Display, Formatter};

pub type AppResult<T> = Result<T, AppError>;

/// Single source of truth for every machine-readable error code the app
/// emits. Previously these were free string literals at ~40 call sites, so a
/// typo silently produced a frontend `errors.{typo}` key with no i18n entry
/// (review report E1). Values must never change — they are part of the
/// frontend contract. Codes introduced outside `src-tauri/src` folders owned
/// by this shard are still listed here so the registry and the i18n guard
/// test cover them.
pub mod codes {
    // Common / built-in codes produced by AppError constructors and From impls.
    pub const INVALID_ARGUMENT: &str = "invalid-argument";
    pub const PERMISSION_DENIED: &str = "permission-denied";
    pub const NOT_FOUND: &str = "not-found";
    pub const ALREADY_EXISTS: &str = "already-exists";
    pub const IO_ERROR: &str = "io-error";
    pub const INVALID_DATA: &str = "invalid-data";
    pub const TIMEOUT: &str = "timeout";
    pub const CONNECTION_FAILED: &str = "connection-failed";
    pub const HTTP_ERROR: &str = "http-error";
    pub const PROVIDER_HTTP_ERROR: &str = "provider-http-error";
    pub const INVALID_URL: &str = "invalid-url";
    pub const DEPENDENCY_MISSING: &str = "dependency-missing";
    pub const UNSUPPORTED: &str = "unsupported";
    pub const INTERNAL: &str = "internal";

    // Agent runtime.
    pub const AGENT_COLLABORATION_FAILED: &str = "agent-collaboration-failed";
    pub const AGENT_COMMAND_TIMEOUT: &str = "agent-command-timeout";
    pub const AGENT_MODEL_REQUIRED: &str = "agent-model-required";
    pub const AGENT_RUN_EXPIRED: &str = "agent-run-expired";
    pub const AGENT_UNAVAILABLE: &str = "agent-unavailable";
    pub const CANCELLED: &str = "cancelled";
    pub const CONVERSATION_CONFLICT: &str = "conversation-conflict";
    pub const CONVERSATION_CORRUPT: &str = "conversation-corrupt";
    pub const DOCUMENT_PROCESSING_LIMIT: &str = "document-processing-limit";
    pub const DOCUMENT_REQUEST_EXPIRED: &str = "document-request-expired";
    pub const RUN_ALREADY_ACTIVE: &str = "run-already-active";
    pub const TOOLS_DISABLED: &str = "tools-disabled";
    pub const TOOL_ARGUMENT_TOO_LARGE: &str = "tool-argument-too-large";
    pub const TOOL_CALL_LIMIT: &str = "tool-call-limit";
    pub const TOOL_ROUND_LIMIT: &str = "tool-round-limit";
    pub const ATTACHMENT_ARCHIVE_LIMIT: &str = "attachment-archive-limit";
    pub const ATTACHMENT_DECOMPRESSION_LIMIT: &str = "attachment-decompression-limit";
    pub const ATTACHMENT_TIMEOUT: &str = "attachment-timeout";
    pub const TOO_MANY_ATTACHMENTS: &str = "too-many-attachments";
    pub const INVALID_ATTACHMENT: &str = "invalid-attachment";
    pub const INVALID_TOOL_BLOCK: &str = "invalid-tool-block";

    // Providers / credentials.
    pub const CREDENTIAL_NOT_FOUND: &str = "credential-not-found";
    pub const CREDENTIAL_STORE_FAILED: &str = "credential-store-failed";
    pub const INVALID_BASE_URL: &str = "invalid-base-url";
    pub const INVALID_CODEX_SESSION: &str = "invalid-codex-session";
    pub const INVALID_PROVIDER_RESPONSE: &str = "invalid-provider-response";
    pub const INVALID_SSE: &str = "invalid-sse";
    pub const PROVIDER_ERROR: &str = "provider-error";
    pub const PROVIDER_TIMEOUT: &str = "provider-timeout";
    pub const PROVIDER_PROTOCOL_UNSUPPORTED: &str = "provider-protocol-unsupported";
    pub const UNKNOWN_PROVIDER: &str = "unknown-provider";

    // Process / terminal / debugger.
    pub const DEBUG_START_FAILED: &str = "debug-start-failed";
    pub const DEBUG_TRANSPILE_FAILED: &str = "debug-transpile-failed";
    pub const DEBUGGER_BUSY: &str = "debugger-busy";
    pub const EVENT_BACKPRESSURE: &str = "event-backpressure";
    pub const FILE_TOO_LARGE: &str = "file-too-large";
    pub const INSPECTOR_CONNECTION_FAILED: &str = "inspector-connection-failed";
    pub const PTY_ERROR: &str = "pty-error";
    pub const PTY_WRITE_BUSY: &str = "pty-write-busy";
    pub const PTY_WRITE_TIMEOUT: &str = "pty-write-timeout";
    pub const SESSION_ALREADY_ACTIVE: &str = "session-already-active";
    pub const SESSION_ENDED: &str = "session-ended";
    pub const SESSION_LIMIT: &str = "session-limit";

    // Documents.
    pub const CONVERSION_FAILED: &str = "conversion-failed";
    pub const FILE_CONFLICT: &str = "file-conflict";
    pub const FONT_TOO_LARGE: &str = "font-too-large";
    pub const IMAGE_TOO_LARGE: &str = "image-too-large";
    pub const INVALID_BINARY: &str = "invalid-binary";
    pub const INVALID_DOCUMENT: &str = "invalid-document";
    pub const INVALID_PRESENTATION: &str = "invalid-presentation";
    pub const PRESENTATION_CANNOT_DELETE_ONLY_SLIDE: &str = "presentation-cannot-delete-only-slide";
    pub const PRESENTATION_MEDIA_LIMIT: &str = "presentation-media-limit";
    pub const PRESENTATION_NODE_NOT_FOUND: &str = "presentation-node-not-found";
    pub const PRESENTATION_NODE_NOT_TEXT: &str = "presentation-node-not-text";
    pub const PRESENTATION_REUSE_CONFORMANCE_MISMATCH: &str =
        "presentation-reuse-conformance-mismatch";
    pub const PRESENTATION_REUSE_EMPTY: &str = "presentation-reuse-empty";
    pub const PRESENTATION_REUSE_FILE_NOT_FOUND: &str = "presentation-reuse-file-not-found";
    pub const PRESENTATION_REUSE_INVALID: &str = "presentation-reuse-invalid";
    pub const PRESENTATION_TEXT_TOO_LARGE: &str = "presentation-text-too-large";
    pub const PRESENTATION_TOO_MANY_SLIDES: &str = "presentation-too-many-slides";
    pub const REQUEST_TOO_LARGE: &str = "request-too-large";
    pub const RESPONSE_TOO_LARGE: &str = "response-too-large";
    pub const UNSUPPORTED_DATA_VERSION: &str = "unsupported-data-version";

    // Files / app shell.
    pub const ACCESS_DENIED: &str = "access-denied";
    pub const CLIPBOARD_FAILED: &str = "clipboard-failed";
    pub const CLIPBOARD_UNAVAILABLE: &str = "clipboard-unavailable";
    pub const CLIPBOARD_WRITE_FAILED: &str = "clipboard-write-failed";
    pub const EXECUTABLE_FILE_BLOCKED: &str = "executable-file-blocked";
    pub const INVALID_PATH: &str = "invalid-path";
    pub const OPEN_FAILED: &str = "open-failed";
    pub const UNAVAILABLE: &str = "unavailable";

    // Update health / updater.
    pub const UPDATE_BACKUP_CHANGED: &str = "update-backup-changed";
    pub const UPDATE_BACKUP_TOO_LARGE: &str = "update-backup-too-large";
    pub const UPDATE_BACKUP_UNSUPPORTED_ENTRY: &str = "update-backup-unsupported-entry";
    pub const UPDATE_FAILED: &str = "update-failed";
    pub const UPDATE_HEALTH_CONFIRMATION_FAILED: &str = "update-health-confirmation-failed";
    pub const UPDATE_HEALTH_GUARDIAN_FAILED: &str = "update-health-guardian-failed";
    pub const UPDATE_HEALTH_PENDING: &str = "update-health-pending";
    pub const UPDATE_HEALTH_STARTUP_ALREADY_RUNNING: &str = "update-health-startup-already-running";
    pub const UPDATE_HEALTH_STATE_CONFLICT: &str = "update-health-state-conflict";
    pub const UPDATE_INVALID_INSTALL_TEST_FAILED: &str = "update-invalid-install-test-failed";
    pub const UPDATE_NETWORK_ERROR: &str = "update-network-error";
    pub const UPDATE_NOT_AVAILABLE: &str = "update-not-available";
    pub const UPDATE_ROLLBACK_BACKUP_MISSING: &str = "update-rollback-backup-missing";
    pub const UPDATE_ROLLBACK_FAILED: &str = "update-rollback-failed";
    pub const UPDATE_ROLLBACK_IN_PROGRESS: &str = "update-rollback-in-progress";
    pub const UPDATE_ROLLBACK_METADATA_MISMATCH: &str = "update-rollback-metadata-mismatch";
    pub const UPDATE_ROLLBACK_METADATA_MISSING: &str = "update-rollback-metadata-missing";
    pub const UPDATE_ROLLBACK_METADATA_READ_FAILED: &str = "update-rollback-metadata-read-failed";
    pub const UPDATE_ROLLBACK_METADATA_WRITE_FAILED: &str = "update-rollback-metadata-write-failed";
    pub const UPDATE_ROLLBACK_PERMISSION_DENIED: &str = "update-rollback-permission-denied";
    pub const UPDATE_ROLLBACK_PROCESS_QUERY_FAILED: &str = "update-rollback-process-query-failed";
    pub const UPDATE_ROLLBACK_PROCESS_SUSPEND_FAILED: &str =
        "update-rollback-process-suspend-failed";
    pub const UPDATE_ROLLBACK_PROCESS_TIMEOUT: &str = "update-rollback-process-timeout";
    pub const UPDATE_ROLLBACK_PROCESS_TREE_LIMIT: &str = "update-rollback-process-tree-limit";
    pub const UPDATE_ROLLBACK_PROCESS_TREE_UNSTABLE: &str = "update-rollback-process-tree-unstable";
    pub const UPDATE_ROLLBACK_PROCESS_WAIT_FAILED: &str = "update-rollback-process-wait-failed";
    pub const UPDATE_ROLLBACK_RELAUNCH_FAILED: &str = "update-rollback-relaunch-failed";
    pub const UPDATE_ROLLBACK_VERIFICATION_FAILED: &str = "update-rollback-verification-failed";
    pub const UPDATE_SIGNATURE_INVALID: &str = "update-signature-invalid";
    pub const UPDATE_TAMPER_TEST_FAILED: &str = "update-tamper-test-failed";
    pub const UPDATE_VERSION_INVALID: &str = "update-version-invalid";
    pub const UPDATE_VERSION_MISMATCH: &str = "update-version-mismatch";

    // Smoke acceptance (feature-gated in release builds).
    pub const RUNTIME_SMOKE_FAILED: &str = "runtime-smoke-failed";

    /// Every registered code, in registry order. Used by the i18n guard test.
    pub const ALL: &[&str] = &[
        INVALID_ARGUMENT,
        PERMISSION_DENIED,
        NOT_FOUND,
        ALREADY_EXISTS,
        IO_ERROR,
        INVALID_DATA,
        TIMEOUT,
        CONNECTION_FAILED,
        HTTP_ERROR,
        PROVIDER_HTTP_ERROR,
        INVALID_URL,
        DEPENDENCY_MISSING,
        UNSUPPORTED,
        INTERNAL,
        AGENT_COLLABORATION_FAILED,
        AGENT_COMMAND_TIMEOUT,
        AGENT_MODEL_REQUIRED,
        AGENT_RUN_EXPIRED,
        AGENT_UNAVAILABLE,
        CANCELLED,
        CONVERSATION_CONFLICT,
        CONVERSATION_CORRUPT,
        DOCUMENT_PROCESSING_LIMIT,
        DOCUMENT_REQUEST_EXPIRED,
        RUN_ALREADY_ACTIVE,
        TOOLS_DISABLED,
        TOOL_ARGUMENT_TOO_LARGE,
        TOOL_CALL_LIMIT,
        TOOL_ROUND_LIMIT,
        ATTACHMENT_ARCHIVE_LIMIT,
        ATTACHMENT_DECOMPRESSION_LIMIT,
        ATTACHMENT_TIMEOUT,
        TOO_MANY_ATTACHMENTS,
        INVALID_ATTACHMENT,
        INVALID_TOOL_BLOCK,
        CREDENTIAL_NOT_FOUND,
        CREDENTIAL_STORE_FAILED,
        INVALID_BASE_URL,
        INVALID_CODEX_SESSION,
        INVALID_PROVIDER_RESPONSE,
        INVALID_SSE,
        PROVIDER_ERROR,
        PROVIDER_PROTOCOL_UNSUPPORTED,
        PROVIDER_TIMEOUT,
        UNKNOWN_PROVIDER,
        DEBUG_START_FAILED,
        DEBUG_TRANSPILE_FAILED,
        DEBUGGER_BUSY,
        EVENT_BACKPRESSURE,
        FILE_TOO_LARGE,
        INSPECTOR_CONNECTION_FAILED,
        PTY_ERROR,
        PTY_WRITE_BUSY,
        PTY_WRITE_TIMEOUT,
        SESSION_ALREADY_ACTIVE,
        SESSION_ENDED,
        SESSION_LIMIT,
        CONVERSION_FAILED,
        FILE_CONFLICT,
        FONT_TOO_LARGE,
        IMAGE_TOO_LARGE,
        INVALID_BINARY,
        INVALID_DOCUMENT,
        INVALID_PRESENTATION,
        PRESENTATION_CANNOT_DELETE_ONLY_SLIDE,
        PRESENTATION_MEDIA_LIMIT,
        PRESENTATION_NODE_NOT_FOUND,
        PRESENTATION_NODE_NOT_TEXT,
        PRESENTATION_REUSE_CONFORMANCE_MISMATCH,
        PRESENTATION_REUSE_EMPTY,
        PRESENTATION_REUSE_FILE_NOT_FOUND,
        PRESENTATION_REUSE_INVALID,
        PRESENTATION_TEXT_TOO_LARGE,
        PRESENTATION_TOO_MANY_SLIDES,
        REQUEST_TOO_LARGE,
        RESPONSE_TOO_LARGE,
        UNSUPPORTED_DATA_VERSION,
        ACCESS_DENIED,
        CLIPBOARD_FAILED,
        CLIPBOARD_UNAVAILABLE,
        CLIPBOARD_WRITE_FAILED,
        EXECUTABLE_FILE_BLOCKED,
        INVALID_PATH,
        OPEN_FAILED,
        UNAVAILABLE,
        UPDATE_BACKUP_CHANGED,
        UPDATE_BACKUP_TOO_LARGE,
        UPDATE_BACKUP_UNSUPPORTED_ENTRY,
        UPDATE_FAILED,
        UPDATE_HEALTH_CONFIRMATION_FAILED,
        UPDATE_HEALTH_GUARDIAN_FAILED,
        UPDATE_HEALTH_PENDING,
        UPDATE_HEALTH_STARTUP_ALREADY_RUNNING,
        UPDATE_HEALTH_STATE_CONFLICT,
        UPDATE_INVALID_INSTALL_TEST_FAILED,
        UPDATE_NETWORK_ERROR,
        UPDATE_NOT_AVAILABLE,
        UPDATE_ROLLBACK_BACKUP_MISSING,
        UPDATE_ROLLBACK_FAILED,
        UPDATE_ROLLBACK_IN_PROGRESS,
        UPDATE_ROLLBACK_METADATA_MISMATCH,
        UPDATE_ROLLBACK_METADATA_MISSING,
        UPDATE_ROLLBACK_METADATA_READ_FAILED,
        UPDATE_ROLLBACK_METADATA_WRITE_FAILED,
        UPDATE_ROLLBACK_PERMISSION_DENIED,
        UPDATE_ROLLBACK_PROCESS_QUERY_FAILED,
        UPDATE_ROLLBACK_PROCESS_SUSPEND_FAILED,
        UPDATE_ROLLBACK_PROCESS_TIMEOUT,
        UPDATE_ROLLBACK_PROCESS_TREE_LIMIT,
        UPDATE_ROLLBACK_PROCESS_TREE_UNSTABLE,
        UPDATE_ROLLBACK_PROCESS_WAIT_FAILED,
        UPDATE_ROLLBACK_RELAUNCH_FAILED,
        UPDATE_ROLLBACK_VERIFICATION_FAILED,
        UPDATE_SIGNATURE_INVALID,
        UPDATE_TAMPER_TEST_FAILED,
        UPDATE_VERSION_INVALID,
        UPDATE_VERSION_MISMATCH,
        RUNTIME_SMOKE_FAILED,
    ];
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: String,
    pub message_key: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub details: Option<Value>,
    pub retryable: bool,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        let code = code.into();
        let retryable = matches!(
            code.as_str(),
            codes::TIMEOUT
                | codes::CONNECTION_FAILED
                | codes::HTTP_ERROR
                | codes::PROVIDER_HTTP_ERROR
                | codes::PROVIDER_TIMEOUT
                | codes::UPDATE_NETWORK_ERROR
                | codes::PTY_WRITE_BUSY
                | codes::PTY_WRITE_TIMEOUT
                | codes::EVENT_BACKPRESSURE
        );
        Self {
            message_key: format!("errors.{code}"),
            code,
            message: message.into(),
            details: None,
            retryable,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(crate::serde_util::stringify_unsafe_ints(details));
        self
    }

    pub fn with_retryable(mut self, retryable: bool) -> Self {
        self.retryable = retryable;
        self
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(codes::INVALID_ARGUMENT, message)
    }

    pub fn denied(message: impl Into<String>) -> Self {
        Self::new(codes::PERMISSION_DENIED, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(codes::NOT_FOUND, message)
    }

    pub fn dependency_missing(message: impl Into<String>) -> Self {
        Self::new(codes::DEPENDENCY_MISSING, message)
    }

    pub fn unsupported(feature: impl Into<String>) -> Self {
        let feature = feature.into();
        Self::new(
            codes::UNSUPPORTED,
            format!("{feature} is not implemented by the Tauri core yet"),
        )
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(codes::INTERNAL, message)
    }
}

impl Display for AppError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        let code = match error.kind() {
            std::io::ErrorKind::NotFound => codes::NOT_FOUND,
            std::io::ErrorKind::PermissionDenied => codes::PERMISSION_DENIED,
            std::io::ErrorKind::AlreadyExists => codes::ALREADY_EXISTS,
            _ => codes::IO_ERROR,
        };
        Self::new(code, error.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(error: serde_json::Error) -> Self {
        Self::new(codes::INVALID_DATA, error.to_string())
    }
}

impl From<reqwest::Error> for AppError {
    fn from(error: reqwest::Error) -> Self {
        let code = if error.is_timeout() {
            codes::TIMEOUT
        } else if error.is_connect() {
            codes::CONNECTION_FAILED
        } else {
            codes::HTTP_ERROR
        };
        Self::new(code, error.to_string())
    }
}

impl From<url::ParseError> for AppError {
    fn from(error: url::ParseError) -> Self {
        Self::new(codes::INVALID_URL, error.to_string())
    }
}

impl From<tauri::Error> for AppError {
    fn from(error: tauri::Error) -> Self {
        AppError::internal(error.to_string())
    }
}

/// Classify updater failures by their enum variant instead of substring
/// matching the rendered message (review report E2 — the same classification
/// the smoke tests already use via `is_signature_error`).
impl From<tauri_plugin_updater::Error> for AppError {
    fn from(error: tauri_plugin_updater::Error) -> Self {
        use tauri_plugin_updater::Error as UpdaterError;
        let code = if is_signature_error(&error) {
            codes::UPDATE_SIGNATURE_INVALID
        } else if matches!(error, UpdaterError::Network(_)) {
            codes::UPDATE_NETWORK_ERROR
        } else {
            codes::UPDATE_FAILED
        };
        Self::new(code, error.to_string())
    }
}

fn is_signature_error(error: &tauri_plugin_updater::Error) -> bool {
    use tauri_plugin_updater::Error as UpdaterError;
    matches!(
        error,
        UpdaterError::Minisign(_) | UpdaterError::Base64(_) | UpdaterError::SignatureUtf8(_)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_stable_error_shape() {
        let value = serde_json::to_value(AppError::invalid("bad input")).unwrap();
        assert_eq!(value["code"], "invalid-argument");
        assert_eq!(value["messageKey"], "errors.invalid-argument");
        assert_eq!(value["message"], "bad input");
        assert_eq!(value["retryable"], false);
        assert!(value.get("details").is_none());
    }

    #[test]
    fn transient_ipc_codes_are_marked_retryable() {
        for code in [
            codes::TIMEOUT,
            codes::CONNECTION_FAILED,
            codes::HTTP_ERROR,
            codes::PROVIDER_HTTP_ERROR,
            codes::PROVIDER_TIMEOUT,
            codes::UPDATE_NETWORK_ERROR,
            codes::PTY_WRITE_BUSY,
            codes::PTY_WRITE_TIMEOUT,
            codes::EVENT_BACKPRESSURE,
        ] {
            let err = AppError::new(code, "transient failure");
            assert!(err.retryable, "expected `{code}` to be marked retryable");
        }

        for code in [
            codes::INVALID_ARGUMENT,
            codes::NOT_FOUND,
            codes::PERMISSION_DENIED,
            codes::FILE_TOO_LARGE,
        ] {
            let err = AppError::new(code, "non-transient failure");
            assert!(
                !err.retryable,
                "expected `{code}` to be marked non-retryable"
            );
        }
    }

    #[test]
    fn with_retryable_overrides_default_retryable_state() {
        let non_retryable =
            AppError::new(codes::PROVIDER_HTTP_ERROR, "HTTP 400 Bad Request").with_retryable(false);
        assert!(!non_retryable.retryable);
        let non_retryable_json = serde_json::to_value(&non_retryable).unwrap();
        assert_eq!(non_retryable_json["code"], codes::PROVIDER_HTTP_ERROR);
        assert_eq!(non_retryable_json["retryable"], false);

        let retryable = AppError::new(codes::INVALID_ARGUMENT, "forced retry").with_retryable(true);
        assert!(retryable.retryable);
        let retryable_json = serde_json::to_value(&retryable).unwrap();
        assert_eq!(retryable_json["code"], codes::INVALID_ARGUMENT);
        assert_eq!(retryable_json["retryable"], true);
    }

    #[test]
    fn with_details_stringifies_unsafe_js_integers() {
        let err =
            AppError::new(codes::FILE_TOO_LARGE, "too large").with_details(serde_json::json!({
                "actualBytes": 9_007_199_254_740_993u64,
                "limitBytes": 104_857_600u64,
                "negUnsafe": -9_007_199_254_740_993i64,
                "maxSafe": crate::serde_util::MAX_SAFE_JS_INTEGER as u64,
                "ratio": 1.5,
                "retry": true,
                "extra": null,
                "note": "unchanged",
            }));
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(value["details"]["actualBytes"], "9007199254740993");
        assert_eq!(value["details"]["limitBytes"], 104_857_600u64);
        assert_eq!(value["details"]["negUnsafe"], "-9007199254740993");
        assert_eq!(
            value["details"]["maxSafe"],
            crate::serde_util::MAX_SAFE_JS_INTEGER as u64
        );
        assert_eq!(value["details"]["ratio"], 1.5);
        assert_eq!(value["details"]["retry"], true);
        assert!(value["details"]["extra"].is_null());
        assert_eq!(value["details"]["note"], "unchanged");
    }

    #[test]
    fn registry_codes_are_unique_and_kebab_case() {
        for code in codes::ALL {
            assert!(!code.is_empty(), "empty error code in registry");
            assert!(
                code.chars().all(|character| character.is_ascii_lowercase()
                    || character.is_ascii_digit()
                    || character == '-'),
                "code {code} is not kebab-case"
            );
        }
        let mut sorted = codes::ALL.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(
            sorted.len(),
            codes::ALL.len(),
            "duplicate error codes in registry"
        );
    }

    /// Verify the native contract against every locale, not just the fallback.
    #[test]
    fn registered_codes_have_all_locale_entries() {
        let locales =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/lib/i18n/locales");
        for locale in ["en", "ar", "de", "es", "fr", "ja", "pt", "ru", "zh-CN"] {
            let locale_path = locales.join(format!("{locale}.ts"));
            let source = std::fs::read_to_string(&locale_path).unwrap_or_else(|error| {
                panic!("i18n guard: cannot read {}: {error}", locale_path.display())
            });
            // Git for Windows may check out these TypeScript fixtures as CRLF.
            let source = source.replace("\r\n", "\n");
            let (_, source) = source
                .split_once("\n  errors: {\n")
                .unwrap_or_else(|| panic!("i18n guard: {locale}.ts has no errors section"));
            let (block, _) = source
                .split_once("\n  },")
                .unwrap_or_else(|| panic!("i18n guard: {locale}.ts has no closing errors section"));
            let keys: std::collections::HashSet<_> = block
                .lines()
                .filter_map(|line| line.trim().split_once(':'))
                .map(|(key, _)| key.trim().trim_matches(['\'', '"']))
                .collect();
            for code in codes::ALL {
                assert!(
                    keys.contains(code),
                    "error code `{code}` has no entry in {locale}.ts errors section"
                );
            }
        }
    }
}
