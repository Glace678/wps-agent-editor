use super::*;

use std::future::Future;

const MAX_TOTAL_CONVERSION_TIMEOUT: Duration = Duration::from_secs(270);

pub(super) async fn convert(
    source: &Path,
    target: ConversionTarget,
) -> AppResult<ConvertedDocument> {
    validate_source(source).await?;
    let source_extension = extension(source);
    let backends = discover_backends(target.kind);
    if backends.is_empty() {
        return Err(dependency_missing_error(&source_extension, target));
    }

    convert_with_backends(
        source,
        &source_extension,
        target,
        &backends,
        CONVERSION_TIMEOUT,
        MAX_TOTAL_CONVERSION_TIMEOUT,
        convert_with_backend,
    )
    .await
}

async fn convert_with_backends<'a, F, Fut>(
    source: &'a Path,
    source_extension: &str,
    target: ConversionTarget,
    backends: &'a [ConverterBackend],
    per_backend_timeout: Duration,
    total_timeout: Duration,
    mut run_backend: F,
) -> AppResult<ConvertedDocument>
where
    F: FnMut(&'a Path, ConversionTarget, &'a ConverterBackend, Duration) -> Fut,
    Fut: Future<Output = Result<Vec<u8>, Value>> + 'a,
{
    let total_deadline = Instant::now() + total_timeout;
    let mut attempts = Vec::new();
    for backend in backends {
        let total_remaining = total_deadline.saturating_duration_since(Instant::now());
        if total_remaining.is_zero() {
            attempts.push(json!({
                "backend": backend.id(),
                "code": "timeout",
                "message": "The total conversion time limit was exhausted",
            }));
            break;
        }
        let backend_timeout = per_backend_timeout.min(total_remaining);
        match run_backend(source, target, backend, backend_timeout).await {
            Ok(data) => {
                return Ok(ConvertedDocument {
                    data,
                    converter: backend.wire_id(target.kind),
                })
            }
            Err(error) => {
                if should_invalidate_backend_cache(&error) {
                    invalidate_backend_cache_for(target.kind);
                }
                attempts.push(error);
            }
        }
    }

    let timed_out = attempts.iter().any(|attempt| attempt["code"] == "timeout");
    let output_too_large = attempts
        .iter()
        .any(|attempt| attempt["code"] == "file-too-large");
    let code = if timed_out {
        codes::TIMEOUT
    } else if output_too_large {
        codes::FILE_TOO_LARGE
    } else {
        codes::CONVERSION_FAILED
    };
    Err(AppError::new(
        code,
        if timed_out {
            "Document conversion exceeded the 90 second processing limit"
        } else if output_too_large {
            "Converted document exceeds the 100 MiB processing limit"
        } else {
            "Every available Office converter failed"
        },
    )
    .with_details(json!({
        "sourceFormat": source_extension,
        "targetFormat": target.extension,
        "attempts": attempts,
        "timeLimitSeconds": per_backend_timeout.as_secs(),
        "totalTimeLimitSeconds": total_timeout.as_secs(),
        "outputLimitBytes": MAX_DOCUMENT_INPUT_BYTES,
    })))
}

fn should_invalidate_backend_cache(error: &Value) -> bool {
    matches!(
        error["code"].as_str(),
        Some(
            "conversion-start-failed"
                | "timeout"
                | "conversion-failed"
                | "invalid-conversion-output"
        )
    )
}

pub(super) fn conversion_destination(
    temp_dir: &Path,
    source: &Path,
    target_extension: &str,
) -> Option<PathBuf> {
    let file_stem = source.file_stem().filter(|value| !value.is_empty())?;
    // Append `.ext` onto the full stem instead of `Path::with_extension`,
    // which truncates multi-dot stems (e.g. `Q1.2026.doc` -> `Q1.docx`) while
    // LibreOffice writes `Q1.2026.docx`.
    let mut file_name = OsString::from(file_stem);
    file_name.push(".");
    file_name.push(target_extension);
    Some(temp_dir.join(file_name))
}

async fn convert_with_backend(
    source: &Path,
    target: ConversionTarget,
    backend: &ConverterBackend,
    timeout: Duration,
) -> Result<Vec<u8>, Value> {
    let temp = tempfile::tempdir()
        .map_err(|error| attempt_error(backend.id(), "io-error", &error.to_string(), None, None))?;
    // Host grants resolve to canonical `\\?\` verbatim paths on Windows;
    // LibreOffice and Office/WPS COM (`Documents.Open`, `Workbooks.Open`,
    // `Presentations.Open`) reject verbatim prefixes.
    let runtime_source = dunce::simplified(source);
    let runtime_temp_dir = dunce::simplified(temp.path());
    let destination = conversion_destination(runtime_temp_dir, runtime_source, target.extension)
        .ok_or_else(|| {
            attempt_error(
                backend.id(),
                "invalid-argument",
                "Document path has no file name",
                None,
                None,
            )
        })?;

    let result = match backend {
        ConverterBackend::LibreOffice { executable } => {
            let profile = runtime_temp_dir.join("profile");
            std::fs::create_dir_all(&profile).map_err(|error| {
                attempt_error(backend.id(), "io-error", &error.to_string(), None, None)
            })?;
            let profile_url = url::Url::from_directory_path(&profile).map_err(|_| {
                attempt_error(
                    backend.id(),
                    codes::INVALID_PATH,
                    "Cannot build an isolated LibreOffice profile URL",
                    None,
                    None,
                )
            })?;
            let args = vec![
                OsString::from("--headless"),
                OsString::from("--nologo"),
                OsString::from("--nodefault"),
                OsString::from("--nofirststartwizard"),
                OsString::from(format!("-env:UserInstallation={profile_url}")),
                OsString::from("--convert-to"),
                OsString::from(target.libreoffice_filter),
                OsString::from("--outdir"),
                runtime_temp_dir.as_os_str().to_owned(),
                runtime_source.as_os_str().to_owned(),
            ];
            run_process(executable, &args, timeout, Some(&destination))
                .await
                .map_err(|error| {
                    attempt_error(
                        backend.id(),
                        "conversion-start-failed",
                        &error.to_string(),
                        None,
                        None,
                    )
                })?
        }
        #[cfg(windows)]
        ConverterBackend::WindowsCom {
            powershell,
            program_id,
            save_format,
            ..
        } => {
            let script_path = runtime_temp_dir.join("convert.ps1");
            tokio::fs::write(&script_path, WINDOWS_COM_SCRIPT)
                .await
                .map_err(|error| {
                    attempt_error(backend.id(), "io-error", &error.to_string(), None, None)
                })?;
            let args = vec![
                OsString::from("-NoLogo"),
                OsString::from("-NoProfile"),
                OsString::from("-NonInteractive"),
                OsString::from("-ExecutionPolicy"),
                OsString::from("Bypass"),
                OsString::from("-File"),
                script_path.into_os_string(),
                OsString::from("-Source"),
                runtime_source.as_os_str().to_owned(),
                OsString::from("-Destination"),
                destination.as_os_str().to_owned(),
                OsString::from("-ProgramId"),
                OsString::from(program_id),
                OsString::from("-Kind"),
                OsString::from(target.kind.id()),
                OsString::from("-SaveFormat"),
                OsString::from(save_format.to_string()),
            ];
            run_process(powershell, &args, timeout, Some(&destination))
                .await
                .map_err(|error| {
                    attempt_error(
                        backend.id(),
                        "conversion-start-failed",
                        &error.to_string(),
                        None,
                        None,
                    )
                })?
        }
        #[cfg(target_os = "macos")]
        ConverterBackend::MacPowerPoint { osascript } => {
            let args = vec![
                OsString::from("-e"),
                OsString::from(MAC_POWERPOINT_SCRIPT),
                runtime_source.as_os_str().to_owned(),
                destination.as_os_str().to_owned(),
            ];
            run_process(osascript, &args, timeout, Some(&destination))
                .await
                .map_err(|error| {
                    attempt_error(
                        backend.id(),
                        "conversion-start-failed",
                        &error.to_string(),
                        None,
                        None,
                    )
                })?
        }
    };

    if result.timed_out {
        return Err(attempt_error(
            backend.id(),
            "timeout",
            "Converter exceeded the remaining time limit",
            Some(&result),
            None,
        ));
    }
    if let Some(actual_bytes) = result.output_limit_bytes {
        let mut error = attempt_error(
            backend.id(),
            "file-too-large",
            "Converter output exceeded the 100 MiB processing limit",
            Some(&result),
            None,
        );
        error["actualBytes"] = Value::from(actual_bytes);
        error["limitBytes"] = Value::from(MAX_DOCUMENT_INPUT_BYTES);
        return Err(error);
    }
    if !result.status.is_some_and(|status| status.success()) {
        return Err(attempt_error(
            backend.id(),
            "conversion-failed",
            "Converter exited unsuccessfully",
            Some(&result),
            result.status.and_then(|status| status.code()),
        ));
    }
    if !destination.is_file() {
        return Err(attempt_error(
            backend.id(),
            "conversion-failed",
            "Converter did not produce the expected output file",
            Some(&result),
            result.status.and_then(|status| status.code()),
        ));
    }

    let data = read_limited(&destination, "output")
        .await
        .map_err(|error| {
            attempt_error(
                backend.id(),
                &error.code,
                &error.message,
                Some(&result),
                result.status.and_then(|status| status.code()),
            )
        })?;
    if !looks_like_ooxml(&data) {
        return Err(attempt_error(
            backend.id(),
            "invalid-conversion-output",
            "Converted OOXML output is not a ZIP package",
            Some(&result),
            result.status.and_then(|status| status.code()),
        ));
    }
    Ok(data)
}

fn attempt_error(
    backend: &str,
    code: &str,
    message: &str,
    result: Option<&ProcessResult>,
    exit_code: Option<i32>,
) -> Value {
    let mut detail = json!({
        "backend": backend,
        "code": code,
        "message": message,
    });
    if let Some(result) = result {
        detail["stdout"] = Value::String(result.stdout.text());
        detail["stderr"] = Value::String(result.stderr.text());
    }
    if let Some(exit_code) = exit_code {
        detail["exitCode"] = Value::from(exit_code);
    }
    detail
}

pub(super) fn dependency_missing_error(
    source_extension: &str,
    target: ConversionTarget,
) -> AppError {
    #[cfg(windows)]
    let platform_dependencies = &["wps-office", "microsoft-office"][..];
    #[cfg(target_os = "macos")]
    let platform_dependencies = if target.kind == DocumentKind::Presentation {
        &["microsoft-powerpoint"][..]
    } else {
        &[]
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let platform_dependencies = &[][..];
    let dependencies = std::iter::once("libreoffice")
        .chain(platform_dependencies.iter().copied())
        .collect::<Vec<_>>();
    AppError::dependency_missing(
        "A supported Office application is required to convert this document format",
    )
    .with_details(json!({
        "dependency": "office-converter",
        "capability": target.kind.capability(),
        "sourceFormat": source_extension,
        "targetFormat": target.extension,
        "acceptedDependencies": dependencies,
        "timeLimitSeconds": CONVERSION_TIMEOUT.as_secs(),
        "inputLimitBytes": MAX_DOCUMENT_INPUT_BYTES,
        "outputLimitBytes": MAX_DOCUMENT_INPUT_BYTES,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn fallback_backend_is_invoked_after_first_backend_times_out() {
        let backends = vec![
            ConverterBackend::LibreOffice {
                executable: PathBuf::from("/fake/primary"),
            },
            ConverterBackend::LibreOffice {
                executable: PathBuf::from("/fake/fallback"),
            },
        ];
        let invocations = Arc::new(AtomicUsize::new(0));
        let invocations_ref = Arc::clone(&invocations);

        let converted = convert_with_backends(
            Path::new("legacy.doc"),
            "doc",
            DOCX_TARGET,
            &backends,
            Duration::from_millis(80),
            Duration::from_millis(400),
            move |_src, _target, backend, timeout| {
                let invocations = Arc::clone(&invocations_ref);
                async move {
                    let index = invocations.fetch_add(1, Ordering::SeqCst);
                    if index == 0 {
                        // Simulate the primary backend hanging for its full per-backend budget.
                        tokio::time::sleep(timeout + Duration::from_millis(10)).await;
                        Err(attempt_error(
                            backend.id(),
                            "timeout",
                            "Converter exceeded the remaining time limit",
                            None,
                            None,
                        ))
                    } else {
                        assert!(
                            timeout >= Duration::from_millis(40),
                            "fallback backend should receive its own budget, got {timeout:?}"
                        );
                        Ok(b"PK\x03\x04fallback-docx".to_vec())
                    }
                }
            },
        )
        .await
        .expect("fallback backend should succeed after primary times out");

        assert_eq!(invocations.load(Ordering::SeqCst), 2);
        assert_eq!(converted.data, b"PK\x03\x04fallback-docx");
    }

    #[tokio::test]
    async fn total_timeout_ceiling_bounds_multi_backend_conversion() {
        let backends = vec![
            ConverterBackend::LibreOffice {
                executable: PathBuf::from("/fake/primary"),
            },
            ConverterBackend::LibreOffice {
                executable: PathBuf::from("/fake/fallback"),
            },
        ];
        let invocations = Arc::new(AtomicUsize::new(0));
        let invocations_ref = Arc::clone(&invocations);

        let error = convert_with_backends(
            Path::new("legacy.doc"),
            "doc",
            DOCX_TARGET,
            &backends,
            Duration::from_millis(80),
            Duration::from_millis(60),
            move |_src, _target, backend, timeout| {
                let invocations = Arc::clone(&invocations_ref);
                async move {
                    invocations.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(timeout + Duration::from_millis(15)).await;
                    Err(attempt_error(
                        backend.id(),
                        "timeout",
                        "Converter exceeded the remaining time limit",
                        None,
                        None,
                    ))
                }
            },
        )
        .await
        .expect_err("total ceiling should stop further fallback attempts");

        assert_eq!(error.code, codes::TIMEOUT);
        assert_eq!(invocations.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn convert_with_backends_invalidates_cache_on_timeout_and_failure() {
        let backends = vec![ConverterBackend::LibreOffice {
            executable: PathBuf::from("/fake/soffice"),
        }];

        // Timeout invalidates backend discovery cache
        seed_backend_cache_for_test(DocumentKind::Word, backends.clone());
        assert!(has_cached_backends_for_test(DocumentKind::Word));
        let err = convert_with_backends(
            Path::new("legacy.doc"),
            "doc",
            DOCX_TARGET,
            &backends,
            Duration::from_millis(50),
            Duration::from_millis(100),
            |_src, _target, backend, _timeout| async move {
                Err(attempt_error(
                    backend.id(),
                    "timeout",
                    "Converter exceeded the remaining time limit",
                    None,
                    None,
                ))
            },
        )
        .await
        .expect_err("timeout should fail conversion");
        assert_eq!(err.code, codes::TIMEOUT);
        assert!(
            !has_cached_backends_for_test(DocumentKind::Word),
            "backend cache must be invalidated on timeout"
        );

        // Converter execution failure invalidates backend discovery cache
        seed_backend_cache_for_test(DocumentKind::Spreadsheet, backends.clone());
        assert!(has_cached_backends_for_test(DocumentKind::Spreadsheet));
        let err = convert_with_backends(
            Path::new("legacy.xls"),
            "xls",
            XLSX_TARGET,
            &backends,
            Duration::from_millis(50),
            Duration::from_millis(100),
            |_src, _target, backend, _timeout| async move {
                Err(attempt_error(
                    backend.id(),
                    "conversion-failed",
                    "Converter exited with non-zero status",
                    None,
                    None,
                ))
            },
        )
        .await
        .expect_err("conversion-failed should fail conversion");
        assert_eq!(err.code, codes::CONVERSION_FAILED);
        assert!(
            !has_cached_backends_for_test(DocumentKind::Spreadsheet),
            "backend cache must be invalidated on conversion-failed"
        );

        // Output size limit error does not invalidate a healthy backend cache
        seed_backend_cache_for_test(DocumentKind::Presentation, backends.clone());
        assert!(has_cached_backends_for_test(DocumentKind::Presentation));
        let err = convert_with_backends(
            Path::new("huge.ppt"),
            "ppt",
            PPTX_TARGET,
            &backends,
            Duration::from_millis(50),
            Duration::from_millis(100),
            |_src, _target, backend, _timeout| async move {
                Err(attempt_error(
                    backend.id(),
                    "file-too-large",
                    "Converted document exceeds output limit",
                    None,
                    None,
                ))
            },
        )
        .await
        .expect_err("file-too-large should fail conversion");
        assert_eq!(err.code, codes::FILE_TOO_LARGE);
        assert!(
            has_cached_backends_for_test(DocumentKind::Presentation),
            "file-too-large should not invalidate a healthy backend cache"
        );
    }
}
