use super::*;
#[cfg(windows)]
use std::io::Read as _;
use std::io::{Cursor, Write as _};
#[cfg(windows)]
use zip::ZipArchive;
use zip::{write::SimpleFileOptions, ZipWriter};

fn minimal_pptx_with_metafile(extension: &str, data: &[u8]) -> Vec<u8> {
    let media_path = format!("ppt/media/image1.{extension}");
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in [
        (
            "[Content_Types].xml".to_owned(),
            format!(
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"{extension}\" ContentType=\"image/x-{extension}\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/></Types>"
            )
            .into_bytes(),
        ),
        (
            "ppt/presentation.xml".to_owned(),
            b"<p:presentation xmlns:p=\"urn:p\"/>".to_vec(),
        ),
        (
            "ppt/_rels/presentation.xml.rels".to_owned(),
            b"<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"/>".to_vec(),
        ),
        (
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/image\" Target=\"../media/image1.{extension}\"/></Relationships>"
            )
            .into_bytes(),
        ),
        (media_path, data.to_vec()),
    ] {
        writer
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(&bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[cfg(windows)]
fn zip_part(data: &[u8], name: &str) -> Option<Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(data)).unwrap();
    let mut file = archive.by_name(name).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).unwrap();
    Some(bytes)
}

fn minimal_unchanged_docx() -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in [
        (
            "[Content_Types].xml",
            b"<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"/>"
                .as_slice(),
        ),
        (
            "word/document.xml",
            b"<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>"
                .as_slice(),
        ),
    ] {
        writer
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[cfg(windows)]
fn long_running_command() -> (PathBuf, Vec<OsString>) {
    (
        resolve_executable("cmd.exe").expect("Windows command processor"),
        vec![
            OsString::from("/D"),
            OsString::from("/C"),
            OsString::from("ping -n 6 127.0.0.1 >NUL"),
        ],
    )
}

#[cfg(windows)]
const WINDOWS_TEST_EMF_SCRIPT: &str = r#"param(
    [Parameter(Mandatory = $true)][string]$Destination
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$bitmap = [System.Drawing.Bitmap]::new(16, 16)
$reference = [System.Drawing.Graphics]::FromImage($bitmap)
$hdc = $reference.GetHdc()
$metafile = $null
try {
    $frame = [System.Drawing.RectangleF]::new(0, 0, 16, 16)
    $metafile = [System.Drawing.Imaging.Metafile]::new(
        $Destination,
        $hdc,
        $frame,
        [System.Drawing.Imaging.MetafileFrameUnit]::Pixel,
        [System.Drawing.Imaging.EmfType]::EmfPlusDual
    )
}
finally {
    $reference.ReleaseHdc($hdc)
    $reference.Dispose()
    $bitmap.Dispose()
}
try {
    $graphics = [System.Drawing.Graphics]::FromImage($metafile)
    try {
        $graphics.Clear([System.Drawing.Color]::White)
        $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::Red, 2)
        try { $graphics.DrawLine($pen, 1, 1, 14, 14) } finally { $pen.Dispose() }
    }
    finally { $graphics.Dispose() }
}
finally { $metafile.Dispose() }
"#;

#[cfg(unix)]
fn long_running_command() -> (PathBuf, Vec<OsString>) {
    (
        PathBuf::from("/bin/sh"),
        vec![OsString::from("-c"), OsString::from("sleep 5")],
    )
}

#[cfg(windows)]
#[tokio::test]
async fn version_info_reads_a_literal_unicode_path() {
    let windows = std::env::var_os("SystemRoot").expect("Windows system directory");
    let system32 = PathBuf::from(windows).join("System32");
    let shell = system32.join("WindowsPowerShell/v1.0/powershell.exe");
    let source = system32.join("cmd.exe");
    let dir = tempfile::tempdir().unwrap();
    let sample = dir.path().join("版本 ‘测试’ O’Brien.exe");
    // System32 may resolve localized .mui version resources. Compare two
    // identical standalone copies so only the quoted path differs.
    let plain = dir.path().join("plain.exe");
    std::fs::copy(&source, &plain).unwrap();
    std::fs::copy(&plain, &sample).unwrap();
    let expected = file_product_version(&shell, &plain)
        .await
        .expect("system version");
    assert_eq!(
        file_product_version(&shell, &sample).await.as_deref(),
        Some(expected.as_str())
    );
}

#[test]
fn extension_is_case_insensitive() {
    assert_eq!(extension(Path::new("deck.PPT")), "ppt");
    assert_eq!(extension(Path::new("book.ODS")), "ods");
}

#[test]
fn conversion_destination_preserves_multi_dot_stems() {
    let temp = Path::new("/tmp/wae-convert");
    assert_eq!(
        conversion_destination(temp, Path::new("Q1.2026.doc"), "docx"),
        Some(temp.join("Q1.2026.docx"))
    );
    assert_eq!(
        conversion_destination(temp, Path::new("a.b.c.xls"), "xlsx"),
        Some(temp.join("a.b.c.xlsx"))
    );
    assert_eq!(
        conversion_destination(temp, Path::new("report.ppt"), "pptx"),
        Some(temp.join("report.pptx"))
    );
}

#[test]
fn ooxml_magic_accepts_normal_and_empty_zip_packages() {
    assert!(looks_like_ooxml(b"PK\x03\x04payload"));
    assert!(looks_like_ooxml(b"PK\x05\x06empty"));
    assert!(!looks_like_ooxml(b"not a zip"));
}

#[test]
fn converter_backend_ids_match_the_renderer_contract() {
    assert_eq!(
        wire_converter_id("libreoffice", DocumentKind::Word),
        Some(PreparedOfficeConverter::Libreoffice)
    );
    assert_eq!(
        wire_converter_id("wps-office", DocumentKind::Presentation),
        Some(PreparedOfficeConverter::Wps)
    );
    assert_eq!(
        wire_converter_id("microsoft-office", DocumentKind::Word),
        Some(PreparedOfficeConverter::Word)
    );
    assert_eq!(
        wire_converter_id("microsoft-office", DocumentKind::Presentation),
        Some(PreparedOfficeConverter::Powerpoint)
    );
    assert_eq!(
        wire_converter_id("microsoft-powerpoint", DocumentKind::Presentation),
        Some(PreparedOfficeConverter::Powerpoint)
    );
}

#[test]
fn dependency_error_is_structured() {
    let error = dependency_missing_error("ppt", PPTX_TARGET);
    assert_eq!(error.code, "dependency-missing");
    let details = error.details.expect("dependency details");
    assert_eq!(details["dependency"], "office-converter");
    assert_eq!(details["capability"], "presentation-convert");
    assert_eq!(details["sourceFormat"], "ppt");
    assert_eq!(details["targetFormat"], "pptx");
    assert_eq!(details["outputLimitBytes"], MAX_DOCUMENT_INPUT_BYTES);
}

#[tokio::test]
async fn modern_document_bytes_are_not_rewritten() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("sample.docx");
    let expected = minimal_unchanged_docx();
    tokio::fs::write(&path, &expected).await.unwrap();
    assert_eq!(prepare_word(&path).await.unwrap(), expected);

    let prepared = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(prepared.data.as_ref(), expected.as_slice());
    assert!(!prepared.converted_from_legacy);
    assert_eq!(prepared.converter, None);
    assert!(!prepared.native_conversion_failed);
    assert_eq!(prepared.normalized_legacy_image_count, 0);
    assert_eq!(prepared.normalized_table_count, 0);
    assert_eq!(prepared.removed_underline_run_count, 0);
}

#[tokio::test]
async fn failed_metafile_rasterization_is_a_byte_exact_safe_fallback() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("invalid-media.pptx");
    let expected = minimal_pptx_with_metafile("wmf", b"not-a-real-metafile");
    tokio::fs::write(&path, &expected).await.unwrap();

    let prepared = prepare_presentation_with_metadata(&path).await.unwrap();
    assert_eq!(prepared.data.as_ref(), expected.as_slice());
    assert_eq!(prepared.normalized_wmf_count, 0);
    assert!(!prepared.converted_from_legacy);
    assert_eq!(prepared.converter, None);
    assert_eq!(
        prepare_presentation_for_reuse(&path).await.unwrap(),
        expected
    );
}

#[cfg(windows)]
#[tokio::test]
async fn windows_system_drawing_rasterization_reports_a_real_count() {
    let Some(powershell) = find_powershell() else {
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let emf_path = temp.path().join("source.emf");
    let script_path = temp.path().join("generate-emf.ps1");
    tokio::fs::write(&script_path, WINDOWS_TEST_EMF_SCRIPT)
        .await
        .unwrap();
    let args = vec![
        OsString::from("-NoLogo"),
        OsString::from("-NoProfile"),
        OsString::from("-NonInteractive"),
        OsString::from("-ExecutionPolicy"),
        OsString::from("Bypass"),
        OsString::from("-File"),
        script_path.into_os_string(),
        OsString::from("-Destination"),
        emf_path.as_os_str().to_owned(),
    ];
    let generated = run_process(&powershell, &args, Duration::from_secs(10), Some(&emf_path))
        .await
        .unwrap();
    if !generated
        .status
        .is_some_and(|status| status.success() && emf_path.is_file())
    {
        // Minimal Windows images may disable System.Drawing. Production
        // behavior in that environment is the tested byte-exact fallback.
        return;
    }

    let emf = tokio::fs::read(&emf_path).await.unwrap();
    let source = minimal_pptx_with_metafile("emf", &emf);
    let (normalized, count) = normalize_presentation_media(source).await.unwrap();
    assert_eq!(count, 1);
    assert!(zip_part(&normalized, "ppt/media/image1.emf").is_none());
    assert!(zip_part(&normalized, "ppt/media/image1.png")
        .is_some_and(|png| png.starts_with(b"\x89PNG\r\n\x1a\n")));
    let relationships = zip_part(&normalized, "ppt/slides/_rels/slide1.xml.rels").unwrap();
    assert!(String::from_utf8(relationships)
        .unwrap()
        .contains("../media/image1.png"));
}

#[tokio::test]
async fn oversized_input_is_rejected_before_conversion() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("oversized.doc");
    let file = std::fs::File::create(&path).unwrap();
    file.set_len(MAX_DOCUMENT_INPUT_BYTES + 1).unwrap();
    let error = prepare_word(&path).await.unwrap_err();
    assert_eq!(error.code, "file-too-large");
    assert_eq!(error.details.unwrap()["stage"], "input");
}

#[tokio::test]
async fn invalid_spreadsheet_extension_is_rejected() {
    let error = prepare_spreadsheet(Path::new("book.csv"))
        .await
        .unwrap_err();
    assert_eq!(error.code, "invalid-argument");
}

#[tokio::test]
async fn capped_reader_discards_excess_without_growing_buffer() {
    let bytes = vec![b'x'; MAX_DIAGNOSTIC_BYTES + 8192];
    let (kept, truncated) =
        crate::process::read_capped_stream(std::io::Cursor::new(bytes), MAX_DIAGNOSTIC_BYTES).await;
    assert_eq!(kept.len(), MAX_DIAGNOSTIC_BYTES);
    assert!(truncated);
}

#[tokio::test]
async fn converter_process_is_killed_at_timeout() {
    let (executable, args) = long_running_command();
    let result = run_process(&executable, &args, Duration::from_millis(50), None)
        .await
        .unwrap();
    assert!(result.timed_out);
    assert!(result.status.is_none());
}

#[tokio::test]
async fn converter_process_is_killed_when_output_limit_is_observed() {
    let temp = tempfile::tempdir().unwrap();
    let output_path = temp.path().join("oversized-output.bin");
    let file = std::fs::File::create(&output_path).unwrap();
    file.set_len(MAX_DOCUMENT_INPUT_BYTES + 1).unwrap();
    let (executable, args) = long_running_command();
    let result = run_process(
        &executable,
        &args,
        Duration::from_secs(5),
        Some(&output_path),
    )
    .await
    .unwrap();
    assert_eq!(
        result.output_limit_bytes,
        Some(MAX_DOCUMENT_INPUT_BYTES + 1)
    );
    assert!(!result.timed_out);
    assert!(result.status.is_none());
}

#[tokio::test]
async fn converter_probe_reports_paths_versions_and_capabilities_shape() {
    let statuses = probe_office_converters().await;
    let libreoffice = statuses
        .iter()
        .find(|status| status.id == "libreoffice")
        .expect("LibreOffice probe entry");
    assert!(libreoffice.capabilities.contains(&"word-convert"));
    assert!(libreoffice.capabilities.contains(&"presentation-convert"));
    assert!(libreoffice.capabilities.contains(&"spreadsheet-convert"));
    for status in &statuses {
        if status.available {
            assert!(status.path.is_some());
            assert!(!status.capabilities.is_empty());
        }
        if let Some(version) = &status.version {
            assert!(status.available);
            assert!(!version.trim().is_empty());
            assert!(version.chars().count() <= 240);
        }
    }
}

#[cfg(windows)]
#[test]
fn registered_office_components_are_discovered() {
    for (vendor, kind, executable) in [
        (OfficeVendor::Wps, DocumentKind::Word, "wps.exe"),
        (OfficeVendor::Wps, DocumentKind::Presentation, "wpp.exe"),
        (OfficeVendor::Wps, DocumentKind::Spreadsheet, "et.exe"),
        (OfficeVendor::Microsoft, DocumentKind::Word, "WINWORD.EXE"),
        (
            OfficeVendor::Microsoft,
            DocumentKind::Presentation,
            "POWERPNT.EXE",
        ),
        (
            OfficeVendor::Microsoft,
            DocumentKind::Spreadsheet,
            "EXCEL.EXE",
        ),
    ] {
        let Some(registered) = registered_app_path(executable) else {
            continue;
        };
        if resolve_executable(executable).is_some() {
            continue;
        }
        assert_eq!(office_component_path(vendor, kind), Some(registered));
    }
}

#[tokio::test]
async fn word_prepare_cache_hits_and_invalidates_on_change() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let build_docx = |text: &str| {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        writer.start_file("[Content_Types].xml", opts).unwrap();
        std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
        writer.start_file("word/document.xml", opts).unwrap();
        let xml = format!(
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
        );
        std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
        writer.finish().unwrap().into_inner()
    };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("cached.docx");
    let first_bytes = build_docx("alpha");
    tokio::fs::write(&path, &first_bytes).await.unwrap();

    let first = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(first.data.as_ref(), first_bytes.as_slice());
    assert!(first.data.is_shared());
    let second = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(second.data.as_ref(), first_bytes.as_slice());
    // Zero-copy Arc<[u8]> hit shares the exact underlying buffer allocation.
    assert!(Arc::ptr_eq(
        first.data.as_shared().expect("cacheable word payload"),
        second.data.as_shared().expect("cached word payload"),
    ));

    let updated_bytes = build_docx("beta-longer-content");
    tokio::fs::write(&path, &updated_bytes).await.unwrap();
    let third = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(third.data.as_ref(), updated_bytes.as_slice());

    // Pre-seeding after save yields an immediate cache hit.
    let saved_bytes = build_docx("saved-by-editor-content");
    tokio::fs::write(&path, &saved_bytes).await.unwrap();
    seed_word_cache(&path, &saved_bytes).await;
    let fourth = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(fourth.data.as_ref(), saved_bytes.as_slice());
}

#[tokio::test]
async fn repeated_docx_saves_retain_at_most_one_prepare_cache_entry_per_kind_and_path() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let build_docx = |text: &str| {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        writer.start_file("[Content_Types].xml", opts).unwrap();
        std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
        writer.start_file("word/document.xml", opts).unwrap();
        let xml = format!(
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
        );
        std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
        writer.finish().unwrap().into_inner()
    };

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("repeated-save.docx");
    let mut last_bytes = Vec::new();
    for version in 0..10 {
        let payload = build_docx(&format!(
            "save-iteration-{version}-{}",
            "x".repeat(version * 128)
        ));
        tokio::fs::write(&path, &payload).await.unwrap();
        seed_word_cache(&path, &payload).await;
        last_bytes = payload;
    }

    let canonical = tokio::fs::canonicalize(&path).await.unwrap();
    let target_key = crate::files::path_key(&canonical);
    let (matching_count, matching_bytes) = {
        let guard = prepare_cache().lock().unwrap();
        let matching: Vec<usize> = guard
            .entries
            .iter()
            .filter(|(k, _)| {
                k.kind == DocumentKind::Word && crate::files::path_key(&k.path) == target_key
            })
            .map(|(_, v)| v.byte_len())
            .collect();
        (matching.len(), matching.into_iter().sum::<usize>())
    };
    assert_eq!(
        matching_count, 1,
        "PrepareCache must evict stale versions of the same (kind, path)"
    );
    assert_eq!(matching_bytes, last_bytes.len());

    // Direct unit check on an isolated PrepareCache instance for exact total_bytes accounting.
    let mut cache = PrepareCache::default();
    let dummy_path = temp.path().join("isolated.docx");
    for version in 1..=5_i128 {
        let data: Arc<[u8]> = vec![version as u8; (version as usize) * 1024].into();
        let key = PrepareCacheKey {
            kind: DocumentKind::Word,
            path: dummy_path.clone(),
            len: data.len() as u64,
            modified_nanos: version * 1_000_000,
        };
        cache.insert(
            key,
            CachedPreparedDocument::Word(PreparedWord {
                data: PreparedPayload::Shared(data),
                converted_from_legacy: false,
                converter: None,
                native_conversion_failed: false,
                normalized_legacy_image_count: 0,
                normalized_table_count: 0,
                removed_underline_run_count: 0,
            }),
        );
        assert_eq!(cache.entries.len(), 1);
        assert_eq!(cache.total_bytes, (version as usize) * 1024);
    }
}

#[test]
fn prepare_cache_enforces_tier_scaled_budgets() {
    use crate::documents::memory_tier::MemoryTier;

    let make_key = |name: &str| PrepareCacheKey {
        kind: DocumentKind::Spreadsheet,
        path: PathBuf::from(name),
        len: 1024,
        modified_nanos: 1,
    };

    let low_budget = PrepareCacheBudget::for_tier(MemoryTier::Low);
    let mut low_cache = PrepareCache::with_budget(low_budget);
    // Single entry above Low max_entry_bytes (8 MiB) is rejected.
    let huge = CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(Arc::from(vec![
        0u8;
        low_budget.max_entry_bytes
            + 1
    ])));
    low_cache.insert(make_key("huge.xlsx"), huge);
    assert_eq!(low_cache.entries.len(), 0);

    // Three 6 MiB entries exceed Low max_total_bytes (16 MiB), keeping at most 2 (12 MiB).
    let six_mib = Arc::<[u8]>::from(vec![1u8; 6 * 1024 * 1024]);
    low_cache.insert(
        make_key("a.xlsx"),
        CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(Arc::clone(&six_mib))),
    );
    low_cache.insert(
        make_key("b.xlsx"),
        CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(Arc::clone(&six_mib))),
    );
    low_cache.insert(
        make_key("c.xlsx"),
        CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(Arc::clone(&six_mib))),
    );
    assert!(low_cache.total_bytes <= low_budget.max_total_bytes);
    assert_eq!(low_cache.entries.len(), 2);
    assert!(low_cache.get(&make_key("a.xlsx")).is_none());
    assert!(low_cache.get(&make_key("c.xlsx")).is_some());

    // High tier (64 MiB total) retains all three 6 MiB entries (18 MiB).
    let high_budget = PrepareCacheBudget::for_tier(MemoryTier::High);
    let mut high_cache = PrepareCache::with_budget(high_budget);
    for name in ["a.xlsx", "b.xlsx", "c.xlsx"] {
        high_cache.insert(
            make_key(name),
            CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(Arc::clone(&six_mib))),
        );
    }
    assert_eq!(high_cache.entries.len(), 3);
    assert_eq!(high_cache.total_bytes, 18 * 1024 * 1024);
}

#[tokio::test]
async fn seed_word_cache_rejects_mismatched_disk_length_and_evicts_stale_entry() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let build_docx = |text: &str| {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default();
        writer.start_file("[Content_Types].xml", opts).unwrap();
        std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
        writer.start_file("word/document.xml", opts).unwrap();
        let xml = format!(
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"#
        );
        std::io::Write::write_all(&mut writer, xml.as_bytes()).unwrap();
        writer.finish().unwrap().into_inner()
    };

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("stale-seed.docx");

    let save1_bytes = build_docx("save-1-short");
    tokio::fs::write(&path, &save1_bytes).await.unwrap();
    seed_word_cache(&path, &save1_bytes).await;

    let save2_bytes = build_docx("save-2-much-longer-document-body-content");
    assert_ne!(save1_bytes.len(), save2_bytes.len());
    tokio::fs::write(&path, &save2_bytes).await.unwrap();

    seed_word_cache(&path, &save1_bytes).await;

    let prepared = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(
        prepared.data.as_ref(),
        save2_bytes.as_slice(),
        "stale seed_word_cache call must not poison subsequent reads"
    );
}

#[test]
fn cache_or_own_payload_keeps_uncacheable_buffers_owned_and_evicts_stale_entries() {
    let _cache_guard = global_cache_test_lock().blocking_lock();
    let budget = PrepareCacheBudget::for_tier(current_memory_tier());
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("oversized-check.docx");

    let small_key = PrepareCacheKey {
        kind: DocumentKind::Word,
        path: path.clone(),
        len: 16,
        modified_nanos: 1,
    };
    let small_payload = cache_or_own_payload(Some(small_key), vec![1u8; 16], |shared| {
        CachedPreparedDocument::Word(PreparedWord {
            data: PreparedPayload::Shared(shared),
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 0,
            normalized_table_count: 0,
            removed_underline_run_count: 0,
        })
    });
    assert!(small_payload.is_shared());

    let huge_len = budget.max_entry_bytes + 1;
    let huge_key = PrepareCacheKey {
        kind: DocumentKind::Word,
        path: path.clone(),
        len: huge_len as u64,
        modified_nanos: 2,
    };
    let huge_vec = vec![2u8; huge_len];
    let original_ptr = huge_vec.as_ptr();
    let huge_payload = cache_or_own_payload(Some(huge_key), huge_vec, |_| {
        panic!("oversized payload must not build a cached Arc entry");
    });
    assert!(huge_payload.is_owned());
    assert_eq!(huge_payload.as_slice().as_ptr(), original_ptr);

    let unkeyed_vec = vec![3u8; 32];
    let unkeyed_ptr = unkeyed_vec.as_ptr();
    let unkeyed_payload = cache_or_own_payload(None, unkeyed_vec, |_| {
        panic!("unkeyed payload must not build a cached Arc entry");
    });
    assert!(unkeyed_payload.is_owned());
    assert_eq!(unkeyed_payload.as_slice().as_ptr(), unkeyed_ptr);

    let target_key = crate::files::path_key(&path);
    let guard = prepare_cache().lock().unwrap();
    assert!(
        !guard
            .entries
            .iter()
            .any(|(k, _)| k.kind == DocumentKind::Word
                && crate::files::path_key(&k.path) == target_key),
        "oversized prepare must evict stale cache entries for the same path"
    );
}

#[tokio::test]
async fn prepare_cache_evict_path_all_kinds_and_clear_drop_payloads_and_reset_bytes() {
    let _cache_guard = global_cache_test_lock().lock().await;

    let mut cache = PrepareCache::default();
    let path_a = PathBuf::from("/tmp/cache-purge-a.docx");
    let path_b = PathBuf::from("/tmp/cache-purge-b.xlsx");

    let payload_a_word: Arc<[u8]> = vec![1u8; 4096].into();
    let payload_a_sheet: Arc<[u8]> = vec![2u8; 2048].into();
    let payload_b_sheet: Arc<[u8]> = vec![3u8; 8192].into();
    let weak_a_word = Arc::downgrade(&payload_a_word);
    let weak_a_sheet = Arc::downgrade(&payload_a_sheet);
    let weak_b_sheet = Arc::downgrade(&payload_b_sheet);

    cache.insert(
        PrepareCacheKey {
            kind: DocumentKind::Word,
            path: path_a.clone(),
            len: 4096,
            modified_nanos: 1,
        },
        CachedPreparedDocument::Word(PreparedWord {
            data: PreparedPayload::Shared(payload_a_word),
            converted_from_legacy: false,
            converter: None,
            native_conversion_failed: false,
            normalized_legacy_image_count: 0,
            normalized_table_count: 0,
            removed_underline_run_count: 0,
        }),
    );
    cache.insert(
        PrepareCacheKey {
            kind: DocumentKind::Spreadsheet,
            path: path_a.clone(),
            len: 2048,
            modified_nanos: 2,
        },
        CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(payload_a_sheet)),
    );
    cache.insert(
        PrepareCacheKey {
            kind: DocumentKind::Spreadsheet,
            path: path_b.clone(),
            len: 8192,
            modified_nanos: 3,
        },
        CachedPreparedDocument::Spreadsheet(PreparedPayload::Shared(payload_b_sheet)),
    );
    assert_eq!(cache.entries.len(), 3);
    assert_eq!(cache.total_bytes, 4096 + 2048 + 8192);

    cache.evict_path_all_kinds(&path_a);
    assert_eq!(cache.entries.len(), 1);
    assert_eq!(cache.total_bytes, 8192);
    assert!(weak_a_word.upgrade().is_none());
    assert!(weak_a_sheet.upgrade().is_none());
    assert!(weak_b_sheet.upgrade().is_some());

    cache.clear();
    assert!(cache.entries.is_empty());
    assert_eq!(cache.total_bytes, 0);
    assert!(weak_b_sheet.upgrade().is_none());

    clear_prepare_cache();
    let temp = tempfile::tempdir().unwrap();
    let doc_path = temp.path().join("global-purge.docx");
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let opts = zip::write::SimpleFileOptions::default();
    writer.start_file("[Content_Types].xml", opts).unwrap();
    std::io::Write::write_all(&mut writer, b"<Types/>").unwrap();
    writer.start_file("word/document.xml", opts).unwrap();
    std::io::Write::write_all(
        &mut writer,
        br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>purge</w:t></w:r></w:p></w:body></w:document>"#,
    )
    .unwrap();
    let bytes = writer.finish().unwrap().into_inner();
    tokio::fs::write(&doc_path, &bytes).await.unwrap();
    seed_word_cache(&doc_path, &bytes).await;
    assert!(prepare_cache_contains_path(&doc_path));
    assert!(prepare_cache_stats().1 > 0);

    evict_prepare_cache_path(&doc_path);
    assert!(!prepare_cache_contains_path(&doc_path));

    seed_word_cache(&doc_path, &bytes).await;
    assert!(prepare_cache_stats().0 > 0);
    clear_prepare_cache();
    assert_eq!(prepare_cache_stats(), (0, 0));
}

#[tokio::test]
async fn prepare_cache_skips_insert_when_file_mutates_during_read() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("toctou.xlsx");
    let v1 = vec![b'A'; 1024];
    let v2 = vec![b'B'; 2048];
    tokio::fs::write(&path, &v1).await.unwrap();

    let path_for_work = path.clone();
    let v2_for_work = v2.clone();
    let first = prepare_cached(DocumentKind::Spreadsheet, &path, move || async move {
        tokio::fs::write(&path_for_work, &v2_for_work)
            .await
            .unwrap();
        Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
            v2_for_work,
        )))
    })
    .await
    .unwrap();
    match first {
        CachedPreparedDocument::Spreadsheet(bytes) => {
            assert!(bytes.is_owned());
            assert_eq!(bytes.as_ref(), v2.as_slice());
        }
        _ => panic!("expected spreadsheet result"),
    }

    assert_eq!(
        cached_bytes_for_path(&path),
        0,
        "TOCTOU mismatch must not poison PrepareCache"
    );

    let second = prepare_spreadsheet(&path).await.unwrap();
    assert_eq!(second, v2);
    assert_eq!(cached_bytes_for_path(&path), v2.len());
    evict_prepare_cache_path(&path);
}

#[tokio::test]
async fn seed_word_cache_evicts_non_docx_entries() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let pptx = temp.path().join("deck.pptx");
    let xlsx = temp.path().join("sheet.xlsx");
    let pptx_bytes = minimal_pptx_with_metafile("wmf", b"not-a-metafile");
    let xlsx_bytes = b"PK\x03\x04fake-xlsx-payload".to_vec();
    tokio::fs::write(&pptx, &pptx_bytes).await.unwrap();
    tokio::fs::write(&xlsx, &xlsx_bytes).await.unwrap();

    let _ = prepare_presentation_with_metadata(&pptx).await.unwrap();
    let _ = prepare_spreadsheet(&xlsx).await.unwrap();
    assert!(cached_bytes_for_path(&pptx) > 0);
    assert!(cached_bytes_for_path(&xlsx) > 0);

    seed_word_cache(&pptx, b"updated-pptx").await;
    seed_word_cache(&xlsx, b"updated-xlsx").await;
    assert_eq!(cached_bytes_for_path(&pptx), 0);
    assert_eq!(cached_bytes_for_path(&xlsx), 0);
}

#[tokio::test]
async fn prepare_cached_singleflight_coalesces_eight_concurrent_callers_and_cleans_up_on_error() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let conversions = Arc::new(AtomicUsize::new(0));

    for trial in 0..5 {
        let path = temp.path().join(format!("singleflight-{trial}.xlsx"));
        let payload = vec![(trial + 1) as u8; 4096];
        tokio::fs::write(&path, &payload).await.unwrap();

        let barrier = Arc::new(tokio::sync::Barrier::new(8));
        let mut handles = Vec::with_capacity(8);
        for _ in 0..8 {
            let path = path.clone();
            let payload = payload.clone();
            let barrier = Arc::clone(&barrier);
            let conversions = Arc::clone(&conversions);
            handles.push(tokio::spawn(async move {
                barrier.wait().await;
                prepare_cached(DocumentKind::Spreadsheet, &path, move || async move {
                    conversions.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                        payload,
                    )))
                })
                .await
            }));
        }

        let mut results = Vec::with_capacity(8);
        for handle in handles {
            let cached = handle.await.unwrap().unwrap();
            match cached {
                CachedPreparedDocument::Spreadsheet(bytes) => results.push(bytes),
                _ => panic!("expected spreadsheet result"),
            }
        }
        let first_shared = results[0].as_shared().expect("shared cached spreadsheet");
        for bytes in &results {
            assert_eq!(bytes.as_ref(), payload.as_slice());
            assert!(Arc::ptr_eq(
                first_shared,
                bytes.as_shared().expect("shared cached spreadsheet")
            ));
        }
        evict_prepare_cache_path(&path);
    }

    assert_eq!(
        conversions.load(Ordering::SeqCst),
        5,
        "8 concurrent prepares per trial across 5 trials must execute 5 conversions total"
    );

    let err_path = temp.path().join("singleflight-error.xlsx");
    tokio::fs::write(&err_path, b"retry-me").await.unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let barrier = Arc::new(tokio::sync::Barrier::new(4));
    let mut err_handles = Vec::with_capacity(4);
    for _ in 0..4 {
        let err_path = err_path.clone();
        let barrier = Arc::clone(&barrier);
        let attempts = Arc::clone(&attempts);
        err_handles.push(tokio::spawn(async move {
            barrier.wait().await;
            prepare_cached(DocumentKind::Spreadsheet, &err_path, move || async move {
                attempts.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                Err(AppError::internal("simulated conversion failure"))
            })
            .await
        }));
    }
    for handle in err_handles {
        let err = handle.await.unwrap().err().expect("expected shared error");
        assert_eq!(err.code, codes::INTERNAL);
    }
    assert_eq!(attempts.load(Ordering::SeqCst), 1);

    let recovered = prepare_cached(DocumentKind::Spreadsheet, &err_path, || async {
        Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
            b"recovered".to_vec(),
        )))
    })
    .await
    .unwrap();
    match recovered {
        CachedPreparedDocument::Spreadsheet(bytes) => assert_eq!(bytes.as_ref(), b"recovered"),
        _ => panic!("expected spreadsheet result"),
    }
    evict_prepare_cache_path(&err_path);
}

#[tokio::test]
async fn prepare_cached_skips_insert_when_cleared_while_in_flight() {
    let _cache_guard = global_cache_test_lock().lock().await;
    clear_prepare_cache();

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("in-flight-clear.xlsx");
    let payload = vec![b'C'; 4096];
    tokio::fs::write(&path, &payload).await.unwrap();

    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());

    let leader_path = path.clone();
    let leader_payload = payload.clone();
    let leader_started = Arc::clone(&started);
    let leader_release = Arc::clone(&release);
    let leader = tokio::spawn(async move {
        prepare_cached(
            DocumentKind::Spreadsheet,
            &leader_path,
            move || async move {
                leader_started.notify_one();
                leader_release.notified().await;
                Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                    leader_payload,
                )))
            },
        )
        .await
    });

    started.notified().await;

    let follower_path = path.clone();
    let follower = tokio::spawn(async move {
        prepare_cached(DocumentKind::Spreadsheet, &follower_path, || async {
            panic!("follower must coalesce with in-flight leader")
        })
        .await
    });
    while in_flight_follower_count() == 0 {
        tokio::task::yield_now().await;
    }

    clear_prepare_cache();
    release.notify_one();

    let leader_doc = leader.await.unwrap().unwrap();
    let follower_doc = follower.await.unwrap().unwrap();
    for doc in [leader_doc, follower_doc] {
        match doc {
            CachedPreparedDocument::Spreadsheet(bytes) => {
                assert_eq!(bytes.as_ref(), payload.as_slice());
            }
            _ => panic!("expected spreadsheet result"),
        }
    }

    assert_eq!(
        cached_bytes_for_path(&path),
        0,
        "in-flight prepare must not insert into PrepareCache after clear_prepare_cache"
    );
    assert_eq!(prepare_cache_stats(), (0, 0));
}

#[tokio::test]
async fn prepare_cached_skips_insert_when_path_evicted_while_in_flight() {
    let _cache_guard = global_cache_test_lock().lock().await;
    clear_prepare_cache();

    let temp = tempfile::tempdir().unwrap();
    let path_a = temp.path().join("in-flight-evict-a.xlsx");
    let path_b = temp.path().join("in-flight-keep-b.xlsx");
    let payload_a = vec![b'A'; 4096];
    let payload_b = vec![b'B'; 3072];
    tokio::fs::write(&path_a, &payload_a).await.unwrap();
    tokio::fs::write(&path_b, &payload_b).await.unwrap();

    let started_a = Arc::new(tokio::sync::Notify::new());
    let release_a = Arc::new(tokio::sync::Notify::new());
    let started_b = Arc::new(tokio::sync::Notify::new());
    let release_b = Arc::new(tokio::sync::Notify::new());

    let path_a_task = path_a.clone();
    let payload_a_task = payload_a.clone();
    let started_a_task = Arc::clone(&started_a);
    let release_a_task = Arc::clone(&release_a);
    let handle_a = tokio::spawn(async move {
        prepare_cached(
            DocumentKind::Spreadsheet,
            &path_a_task,
            move || async move {
                started_a_task.notify_one();
                release_a_task.notified().await;
                Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                    payload_a_task,
                )))
            },
        )
        .await
    });

    let path_b_task = path_b.clone();
    let payload_b_task = payload_b.clone();
    let started_b_task = Arc::clone(&started_b);
    let release_b_task = Arc::clone(&release_b);
    let handle_b = tokio::spawn(async move {
        prepare_cached(
            DocumentKind::Spreadsheet,
            &path_b_task,
            move || async move {
                started_b_task.notify_one();
                release_b_task.notified().await;
                Ok(CachedPreparedDocument::Spreadsheet(PreparedPayload::Owned(
                    payload_b_task,
                )))
            },
        )
        .await
    });

    started_a.notified().await;
    started_b.notified().await;

    evict_prepare_cache_path(&path_a);
    release_a.notify_one();
    release_b.notify_one();

    match handle_a.await.unwrap().unwrap() {
        CachedPreparedDocument::Spreadsheet(bytes) => {
            assert_eq!(bytes.as_ref(), payload_a.as_slice());
        }
        _ => panic!("expected spreadsheet result for path_a"),
    }
    match handle_b.await.unwrap().unwrap() {
        CachedPreparedDocument::Spreadsheet(bytes) => {
            assert_eq!(bytes.as_ref(), payload_b.as_slice());
        }
        _ => panic!("expected spreadsheet result for path_b"),
    }

    assert_eq!(
        cached_bytes_for_path(&path_a),
        0,
        "evicted path must not be inserted into PrepareCache after in-flight work finishes"
    );
    assert_eq!(
        cached_bytes_for_path(&path_b),
        payload_b.len(),
        "unrelated path must still be cached when another path is evicted"
    );
    clear_prepare_cache();
}

#[test]
fn prepare_cache_path_invalidation_epochs_stay_bounded() {
    let mut cache = PrepareCache::default();
    let initial_global = cache.global_epoch;

    for i in 0..(MAX_PATH_INVALIDATION_EPOCHS + 64) {
        let path = PathBuf::from(format!("/tmp/epoch-bound-{i}.docx"));
        cache.evict_path_all_kinds(&path);
        assert!(
            cache.path_epochs.len() <= MAX_PATH_INVALIDATION_EPOCHS,
            "per-path epoch map must never exceed MAX_PATH_INVALIDATION_EPOCHS"
        );
    }
    assert!(
        cache.global_epoch > initial_global,
        "overflowing per-path epoch map must bump global_epoch"
    );

    let before_clear_global = cache.global_epoch;
    cache.clear();
    assert_eq!(cache.global_epoch, before_clear_global.wrapping_add(1));
    assert!(
        cache.path_epochs.is_empty(),
        "clear() must reset per-path epoch storage"
    );
}

#[cfg(unix)]
#[test]
fn evict_prepare_cache_path_bumps_both_canonical_and_raw_keys() {
    let _cache_guard = global_cache_test_lock().blocking_lock();
    clear_prepare_cache();

    let temp = tempfile::tempdir().unwrap();
    let real_path = temp.path().join("real-target.docx");
    std::fs::write(&real_path, minimal_unchanged_docx()).unwrap();
    let symlink_path = temp.path().join("alias-target.docx");
    std::os::unix::fs::symlink(&real_path, &symlink_path).unwrap();
    let canonical = std::fs::canonicalize(&symlink_path).unwrap();
    assert_ne!(canonical, symlink_path);

    let (canonical_snap, raw_snap) = {
        let guard = prepare_cache().lock().unwrap();
        (
            guard.epoch_snapshot(&canonical),
            guard.epoch_snapshot(&symlink_path),
        )
    };

    evict_prepare_cache_path(&symlink_path);

    let guard = prepare_cache().lock().unwrap();
    assert!(!guard.matches_epoch(&canonical, canonical_snap));
    assert!(!guard.matches_epoch(&symlink_path, raw_snap));
}

#[tokio::test]
async fn seed_word_cache_skips_insert_when_invalidated_during_lookup() {
    let _cache_guard = global_cache_test_lock().lock().await;
    clear_prepare_cache();

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("seed-epoch.docx");
    let bytes = minimal_unchanged_docx();
    tokio::fs::write(&path, &bytes).await.unwrap();

    // 1. Global clear during metadata lookup skips insert.
    seed_word_cache_with_key_lookup(&path, &bytes, |canonical| async move {
        let key = prepare_cache_key(DocumentKind::Word, &canonical).await;
        clear_prepare_cache();
        key
    })
    .await;
    assert_eq!(cached_bytes_for_path(&path), 0);

    // 2. Per-path eviction during metadata lookup skips insert.
    let path_for_evict = path.clone();
    seed_word_cache_with_key_lookup(&path, &bytes, |canonical| async move {
        let key = prepare_cache_key(DocumentKind::Word, &canonical).await;
        evict_prepare_cache_path(&path_for_evict);
        key
    })
    .await;
    assert_eq!(cached_bytes_for_path(&path), 0);

    // 3. Normal seed without invalidation still populates PrepareCache.
    seed_word_cache(&path, &bytes).await;
    assert_eq!(cached_bytes_for_path(&path), bytes.len());
    clear_prepare_cache();
}

fn docx_with_document_xml(document_xml: &str) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let opts = SimpleFileOptions::default();
    writer.start_file("[Content_Types].xml", opts).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#,
        )
        .unwrap();
    writer.start_file("word/document.xml", opts).unwrap();
    writer.write_all(document_xml.as_bytes()).unwrap();
    writer.finish().unwrap().into_inner()
}

fn table_border_override_docx() -> Vec<u8> {
    docx_with_document_xml(
        r#"<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
    )
}

#[tokio::test]
async fn seed_word_cache_normalizes_table_borders_and_records_counts() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("table-borders.docx");
    let source = table_border_override_docx();
    let expected = normalize_word(source.clone()).await.unwrap();
    assert_eq!(expected.normalized_table_count, 1);
    assert_ne!(expected.data, source);

    tokio::fs::write(&path, &source).await.unwrap();
    seed_word_cache(&path, &source).await;
    assert!(prepare_cache_contains_path(&path));

    let prepared = prepare_word_with_metadata(&path).await.unwrap();
    assert!(prepared.data.is_shared());
    assert_eq!(prepared.data.as_ref(), expected.data.as_slice());
    assert_eq!(prepared.normalized_table_count, 1);
    assert_eq!(
        prepared.normalized_legacy_image_count,
        expected.normalized_legacy_image_count
    );
    assert_eq!(
        prepared.removed_underline_run_count,
        expected.removed_underline_run_count
    );
    evict_prepare_cache_path(&path);
}

#[tokio::test]
async fn seed_word_cache_rejects_dtd_and_evicts_entry() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("dtd-rejected.docx");

    let valid = minimal_unchanged_docx();
    tokio::fs::write(&path, &valid).await.unwrap();
    seed_word_cache(&path, &valid).await;
    assert!(prepare_cache_contains_path(&path));

    let dtd_docx = docx_with_document_xml(
        r#"<!DOCTYPE x [<!ENTITY x "boom">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>"#,
    );
    tokio::fs::write(&path, &dtd_docx).await.unwrap();
    seed_word_cache(&path, &dtd_docx).await;
    assert!(!prepare_cache_contains_path(&path));

    let error = prepare_word_with_metadata(&path).await.unwrap_err();
    assert_eq!(error.code, codes::INVALID_DOCUMENT);
    assert!(!prepare_cache_contains_path(&path));
}

#[tokio::test]
async fn seed_word_cache_rejects_corrupt_zip_magic_buffer() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("corrupt-zip.docx");

    let valid = minimal_unchanged_docx();
    tokio::fs::write(&path, &valid).await.unwrap();
    seed_word_cache(&path, &valid).await;
    assert!(prepare_cache_contains_path(&path));

    let corrupt = b"PK\x03\x04truncated-not-a-valid-docx";
    tokio::fs::write(&path, corrupt).await.unwrap();
    seed_word_cache(&path, corrupt).await;
    assert!(!prepare_cache_contains_path(&path));

    let error = prepare_word_with_metadata(&path).await.unwrap_err();
    assert_eq!(error.code, codes::INVALID_DOCUMENT);
    assert!(!prepare_cache_contains_path(&path));
}

#[tokio::test]
async fn seed_word_cache_skips_stale_key_after_concurrent_overwrite() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("concurrent-overwrite.docx");

    let v1 = docx_with_document_xml(
        r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>v1</w:t></w:r></w:p></w:body></w:document>"#,
    );
    let v2 = table_border_override_docx();
    let v3 = docx_with_document_xml(
        r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>v3-newer-concurrent-save-payload</w:t></w:r></w:p></w:body></w:document>"#,
    );
    assert_ne!(v2.len(), v3.len());

    tokio::fs::write(&path, &v1).await.unwrap();
    seed_word_cache(&path, &v1).await;
    assert!(prepare_cache_contains_path(&path));

    tokio::fs::write(&path, &v2).await.unwrap();
    let path_for_overwrite = path.clone();
    let v3_for_overwrite = v3.clone();
    seed_word_cache_with(
        &path,
        &v2,
        PrepareCacheBudget::for_tier(current_memory_tier()),
        |canonical| async move { prepare_cache_key(DocumentKind::Word, &canonical).await },
        move |bytes| async move {
            tokio::fs::write(&path_for_overwrite, &v3_for_overwrite)
                .await
                .unwrap();
            normalize_word(bytes).await
        },
    )
    .await;
    assert!(
        !prepare_cache_contains_path(&path),
        "concurrent overwrite during normalization must evict prior entry and skip stale insertion"
    );

    let prepared = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(prepared.data.as_ref(), v3.as_slice());
    evict_prepare_cache_path(&path);
}

#[tokio::test]
async fn seed_word_cache_evicts_entry_when_normalized_payload_exceeds_budget() {
    let _cache_guard = global_cache_test_lock().lock().await;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("budget-overflow.docx");

    let valid = minimal_unchanged_docx();
    tokio::fs::write(&path, &valid).await.unwrap();
    seed_word_cache(&path, &valid).await;
    assert!(prepare_cache_contains_path(&path));

    let source = table_border_override_docx();
    let expected = normalize_word(source.clone()).await.unwrap();
    assert!(
        expected.data.len() > source.len(),
        "normalized table-border DOCX should grow past its raw saved size"
    );

    let tight_budget = PrepareCacheBudget {
        max_entries: 4,
        max_entry_bytes: source.len(),
        max_total_bytes: source.len(),
    };
    tokio::fs::write(&path, &source).await.unwrap();
    seed_word_cache_with(
        &path,
        &source,
        tight_budget,
        |canonical| async move { prepare_cache_key(DocumentKind::Word, &canonical).await },
        normalize_word,
    )
    .await;
    assert!(
        !prepare_cache_contains_path(&path),
        "post-normalization budget overflow must evict prior cache entry"
    );

    let prepared = prepare_word_with_metadata(&path).await.unwrap();
    assert_eq!(prepared.data.as_ref(), expected.data.as_slice());
    assert_eq!(prepared.normalized_table_count, 1);
    evict_prepare_cache_path(&path);
}

#[test]
fn windows_com_script_enforces_fail_closed_macro_disable_before_open() {
    assert!(
        !WINDOWS_COM_SCRIPT.contains("try { $application.AutomationSecurity = 3 } catch {}"),
        "WINDOWS_COM_SCRIPT must not swallow AutomationSecurity assignment failures"
    );

    let assign_idx = WINDOWS_COM_SCRIPT
        .find("$application.AutomationSecurity = 3")
        .expect("WINDOWS_COM_SCRIPT must set AutomationSecurity = 3");
    let readback_idx = WINDOWS_COM_SCRIPT
        .find("[int]$application.AutomationSecurity")
        .expect("WINDOWS_COM_SCRIPT must read back AutomationSecurity as an integer");
    let check_idx = WINDOWS_COM_SCRIPT
        .find("if ($effectiveSecurity -ne 3)")
        .expect("WINDOWS_COM_SCRIPT must assert effective AutomationSecurity equals 3");
    let throw_idx = WINDOWS_COM_SCRIPT[check_idx..]
        .find("throw ")
        .map(|offset| check_idx + offset)
        .expect("WINDOWS_COM_SCRIPT must throw when AutomationSecurity is not 3");

    assert!(
        assign_idx < readback_idx && readback_idx < check_idx && check_idx < throw_idx,
        "AutomationSecurity assignment, readback, and fail-closed throw must appear in order"
    );

    for open_call in [
        "$application.Documents.Open(",
        "$application.Presentations.Open(",
        "$application.Workbooks.Open(",
    ] {
        let open_idx = WINDOWS_COM_SCRIPT
            .find(open_call)
            .unwrap_or_else(|| panic!("missing expected open call {open_call}"));
        assert!(
            throw_idx < open_idx,
            "fail-closed macro security verification must occur before {open_call}"
        );
    }
}

#[cfg(windows)]
#[tokio::test]
async fn windows_com_script_aborts_before_open_when_macro_disable_fails() {
    let windows = std::env::var_os("SystemRoot").expect("Windows system directory");
    let shell = PathBuf::from(windows)
        .join("System32")
        .join("WindowsPowerShell/v1.0/powershell.exe");

    let harness_script = r#"param(
    [Parameter(Mandatory = $true)][string]$TargetScript,
    [Parameter(Mandatory = $true)][ValidateSet('throw', 'ignore', 'accept-enum')][string]$Mode,
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [Parameter(Mandatory = $true)][string]$OpenMarker,
    [Parameter(Mandatory = $true)][string]$QuitMarker
)
$ErrorActionPreference = 'Stop'
$docs = [pscustomobject]@{ _openMarker = $OpenMarker }
$docs | Add-Member -MemberType ScriptMethod -Name Open -Value {
    param($src, $confirm, $readOnly)
    Set-Content -LiteralPath $this._openMarker -Value 'OPENED' -Encoding UTF8
    $doc = [pscustomobject]@{}
    $doc | Add-Member -MemberType ScriptMethod -Name SaveAs -Value {
        param($dest, $fmt)
        Set-Content -LiteralPath $dest -Value 'SAVED' -Encoding UTF8
    }
    $doc | Add-Member -MemberType ScriptMethod -Name Close -Value { param($save) }
    return $doc
}
$stub = [pscustomobject]@{
    Visible = $true
    DisplayAlerts = 1
    Documents = $docs
    _mode = $Mode
    _security = 1
    _quitMarker = $QuitMarker
}
$stub | Add-Member -MemberType ScriptMethod -Name Quit -Value {
    Set-Content -LiteralPath $this._quitMarker -Value 'QUIT' -Encoding UTF8
}
$securityProp = [System.Management.Automation.PSScriptProperty]::new(
    'AutomationSecurity',
    {
        if ($this._mode -eq 'accept-enum' -and $this._security -eq 3) {
            return [System.DayOfWeek]::Wednesday
        }
        return $this._security
    },
    {
        param($value)
        if ($this._mode -eq 'throw') {
            throw 'COM AutomationSecurity setter rejected'
        }
        if ($this._mode -eq 'accept-enum') {
            $this._security = [int]$value
        }
    }
)
$stub.PSObject.Properties.Add($securityProp)
$global:waeTestComStub = $stub

function New-Object {
    param([string]$ComObject)
    return $global:waeTestComStub
}

& $TargetScript -Source $Source -Destination $Destination -ProgramId 'Stub.Word' -Kind 'word' -SaveFormat 16
"#;

    let temp = tempfile::tempdir().unwrap();
    let target_script = temp.path().join("convert.ps1");
    let harness_path = temp.path().join("harness.ps1");
    let source_path = temp.path().join("untrusted.doc");
    tokio::fs::write(&target_script, WINDOWS_COM_SCRIPT)
        .await
        .unwrap();
    tokio::fs::write(&harness_path, harness_script)
        .await
        .unwrap();
    tokio::fs::write(&source_path, b"dummy").await.unwrap();

    for (mode, expected_err) in [
        ("throw", "Failed to force-disable Office macros"),
        (
            "ignore",
            "Failed to force-disable Office macros (AutomationSecurity=1)",
        ),
    ] {
        let dest = temp.path().join(format!("out-{mode}.docx"));
        let open_marker = temp.path().join(format!("opened-{mode}.flag"));
        let quit_marker = temp.path().join(format!("quit-{mode}.flag"));
        let args = vec![
            OsString::from("-NoLogo"),
            OsString::from("-NoProfile"),
            OsString::from("-NonInteractive"),
            OsString::from("-ExecutionPolicy"),
            OsString::from("Bypass"),
            OsString::from("-File"),
            harness_path.as_os_str().to_owned(),
            OsString::from("-TargetScript"),
            target_script.as_os_str().to_owned(),
            OsString::from("-Mode"),
            OsString::from(mode),
            OsString::from("-Source"),
            source_path.as_os_str().to_owned(),
            OsString::from("-Destination"),
            dest.as_os_str().to_owned(),
            OsString::from("-OpenMarker"),
            open_marker.as_os_str().to_owned(),
            OsString::from("-QuitMarker"),
            quit_marker.as_os_str().to_owned(),
        ];
        let result = run_process(&shell, &args, Duration::from_secs(30), None)
            .await
            .unwrap();
        assert!(
            !result.timed_out,
            "mode {mode} should terminate cleanly without timing out"
        );
        assert!(
            !result.status.is_some_and(|status| status.success()),
            "mode {mode} must fail closed with a non-zero exit code"
        );
        assert!(
            !open_marker.exists(),
            "mode {mode} must abort before calling Documents.Open"
        );
        assert!(
            quit_marker.exists(),
            "mode {mode} must still execute finally cleanup ($application.Quit())"
        );
        let combined = format!("{}\n{}", result.stdout.text(), result.stderr.text());
        assert!(
            combined.contains(expected_err),
            "mode {mode} expected error containing {expected_err:?}, got: {combined}"
        );
    }

    // Positive control: enum value 3 (msoAutomationSecurityForceDisable) succeeds.
    let ok_dest = temp.path().join("out-accept-enum.docx");
    let ok_open = temp.path().join("opened-accept-enum.flag");
    let ok_quit = temp.path().join("quit-accept-enum.flag");
    let ok_args = vec![
        OsString::from("-NoLogo"),
        OsString::from("-NoProfile"),
        OsString::from("-NonInteractive"),
        OsString::from("-ExecutionPolicy"),
        OsString::from("Bypass"),
        OsString::from("-File"),
        harness_path.as_os_str().to_owned(),
        OsString::from("-TargetScript"),
        target_script.as_os_str().to_owned(),
        OsString::from("-Mode"),
        OsString::from("accept-enum"),
        OsString::from("-Source"),
        source_path.as_os_str().to_owned(),
        OsString::from("-Destination"),
        ok_dest.as_os_str().to_owned(),
        OsString::from("-OpenMarker"),
        ok_open.as_os_str().to_owned(),
        OsString::from("-QuitMarker"),
        ok_quit.as_os_str().to_owned(),
    ];
    let ok_result = run_process(&shell, &ok_args, Duration::from_secs(30), None)
        .await
        .unwrap();
    assert!(!ok_result.timed_out);
    assert!(
        ok_result.status.is_some_and(|status| status.success()),
        "accept-enum mode should succeed, stderr: {}",
        ok_result.stderr.text()
    );
    assert!(ok_open.exists(), "accept-enum mode should call Open");
    assert!(ok_dest.exists(), "accept-enum mode should write output");
    assert!(ok_quit.exists(), "accept-enum mode should call Quit");
}

#[cfg(not(windows))]
#[test]
fn non_windows_presentation_dependency_error_requires_libreoffice_only() {
    let error = dependency_missing_error("ppt", PPTX_TARGET);
    assert_eq!(error.code, codes::DEPENDENCY_MISSING);
    let details = error.details.expect("dependency details");
    let accepted = details["acceptedDependencies"]
        .as_array()
        .expect("acceptedDependencies array");
    assert_eq!(
        accepted,
        &[json!("libreoffice")],
        "non-Windows platforms (including macOS) must require headless LibreOffice instead of microsoft-powerpoint"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn macos_presentation_backend_discovery_never_registers_microsoft_powerpoint() {
    let backends = discover_backends_uncached(DocumentKind::Presentation);
    assert!(
        backends
            .iter()
            .all(|backend| backend.id() != "microsoft-powerpoint"),
        "macOS presentation conversion must not auto-register Microsoft PowerPoint AppleScript backend"
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_office_converter_probe_does_not_report_microsoft_powerpoint() {
    let statuses = probe_office_converters().await;
    assert!(
        statuses
            .iter()
            .all(|status| status.id != "microsoft-powerpoint"),
        "macOS converter probe must not report Microsoft PowerPoint as an available converter"
    );
}
