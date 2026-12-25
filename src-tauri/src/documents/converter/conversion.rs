use super::*;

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

    let deadline = Instant::now() + CONVERSION_TIMEOUT;
    let mut attempts = Vec::new();
    for backend in backends {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            attempts.push(json!({
                "backend": backend.id(),
                "code": "timeout",
                "message": "The total conversion time limit was exhausted",
            }));
            break;
        }
        match convert_with_backend(source, target, &backend, remaining).await {
            Ok(data) => {
                return Ok(ConvertedDocument {
                    data,
                    converter: backend.wire_id(target.kind),
                })
            }
            Err(error) => attempts.push(error),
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
        "timeLimitSeconds": CONVERSION_TIMEOUT.as_secs(),
        "outputLimitBytes": MAX_DOCUMENT_INPUT_BYTES,
    })))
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
