use super::*;

pub(super) fn optional_attribute(
    event: &BytesStart<'_>,
    name: &[u8],
    decoder: quick_xml::Decoder,
) -> AppResult<Option<String>> {
    for attribute in event.attributes().with_checks(false) {
        let attribute = attribute.map_err(xml_error)?;
        if local_name(attribute.key.as_ref()) == name {
            return Ok(Some(
                attribute
                    .decoded_and_normalized_value(quick_xml::XmlVersion::default(), decoder)
                    .map_err(xml_error)?
                    .into_owned(),
            ));
        }
    }
    Ok(None)
}

pub(super) fn next_slide_path(package: &Package<'_>) -> AppResult<String> {
    next_slide_path_excluding(package, &HashSet::new())
}

pub(super) fn next_slide_path_from_cursor(
    package: &Package<'_>,
    reserved_lower: &HashSet<String>,
    next_index: &mut usize,
) -> AppResult<String> {
    let max_index = MAX_SLIDES.saturating_mul(4);
    let mut index = (*next_index).max(1);
    while index <= max_index {
        let candidate = format!("ppt/slides/slide{index}.xml");
        index += 1;
        if !package.contains_ignore_ascii_case(&candidate) && !reserved_lower.contains(&candidate) {
            *next_index = index;
            return Ok(candidate);
        }
    }
    *next_index = index;
    Err(invalid_presentation(
        "Cannot allocate a new slide part name",
    ))
}

pub(super) fn next_slide_path_excluding(
    package: &Package<'_>,
    reserved: &HashSet<String>,
) -> AppResult<String> {
    let reserved_lower = reserved
        .iter()
        .map(|item| item.to_ascii_lowercase())
        .collect::<HashSet<_>>();
    let mut next_index = 1_usize;
    next_slide_path_from_cursor(package, &reserved_lower, &mut next_index)
}

pub(super) fn next_collision_path(
    package: &Package<'_>,
    source_path: &str,
    mapping: &HashMap<String, String>,
) -> AppResult<String> {
    let path = Path::new(source_path);
    let parent = path.parent().unwrap_or_else(|| Path::new(""));
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| invalid_presentation("Imported part has an invalid file name"))?;
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    let parent_prefix = {
        let raw = parent.to_string_lossy().replace('\\', "/");
        if raw.is_empty() || raw.ends_with('/') {
            raw
        } else {
            format!("{raw}/")
        }
    };
    let candidate_prefix = format!("{parent_prefix}{stem}_wae");
    let mut taken_indices = HashSet::new();
    for mapped in mapping.values() {
        let Some(rest) = mapped
            .get(..candidate_prefix.len())
            .filter(|prefix| prefix.eq_ignore_ascii_case(&candidate_prefix))
            .map(|_| &mapped[candidate_prefix.len()..])
        else {
            continue;
        };
        let Some(digits_len) = rest.len().checked_sub(extension.len()) else {
            continue;
        };
        let Some(suffix) = rest.get(digits_len..) else {
            continue;
        };
        if !suffix.eq_ignore_ascii_case(&extension) {
            continue;
        }
        let digits = &rest[..digits_len];
        if !digits.is_empty()
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit())
        {
            if let Ok(index) = digits.parse::<usize>() {
                if (1..=MAX_ENTRIES).contains(&index) {
                    taken_indices.insert(index);
                }
            }
        }
    }
    for index in 1..=MAX_ENTRIES {
        if taken_indices.contains(&index) {
            continue;
        }
        let candidate = format!("{candidate_prefix}{index}{extension}");
        if !package.contains_ignore_ascii_case(&candidate)
            && !package.contains_ignore_ascii_case(&relationships_part_name(&candidate))
        {
            return Ok(candidate);
        }
    }
    Err(invalid_presentation(
        "Cannot allocate an imported part name",
    ))
}

pub(super) fn next_relationship_id(relationships: &[Relationship]) -> String {
    let used = relationships
        .iter()
        .map(|relationship| relationship.id.as_str())
        .collect::<HashSet<_>>();
    (1_usize..)
        .map(|index| format!("rId{index}"))
        .find(|candidate| !used.contains(candidate.as_str()))
        .expect("unbounded relationship id sequence")
}

pub(super) fn relationships_part_name(part: &str) -> String {
    let path = Path::new(part);
    let parent = path.parent().unwrap_or_else(|| Path::new(""));
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    parent
        .join("_rels")
        .join(format!("{file_name}.rels"))
        .to_string_lossy()
        .replace('\\', "/")
}

pub(super) fn is_internal_target_mode(mode: Option<&str>) -> AppResult<bool> {
    match mode {
        None => Ok(true),
        Some(value) if value.eq_ignore_ascii_case("internal") => Ok(true),
        Some(value) if value.eq_ignore_ascii_case("external") => Ok(false),
        Some(value) => Err(invalid_presentation(format!(
            "Unsupported relationship TargetMode: {value}"
        ))),
    }
}

pub(super) fn split_relationship_target_suffix(target: &str) -> (&str, &str) {
    match target.find(['?', '#']) {
        Some(index) => target.split_at(index),
        None => (target, ""),
    }
}

pub(super) fn resolve_relationship_target(owner: &str, target: &str) -> AppResult<String> {
    let (path_target, suffix) = split_relationship_target_suffix(target);
    if path_target.is_empty() {
        if !suffix.is_empty() && !owner.is_empty() {
            validate_part_name(owner)?;
            return Ok(owner.to_owned());
        }
        return Err(invalid_presentation(format!(
            "Unsupported internal relationship target: {target}"
        )));
    }
    if path_target.contains('\\') {
        return Err(invalid_presentation(format!(
            "Unsupported internal relationship target: {target}"
        )));
    }
    validate_percent_encoding(path_target)?;
    if !path_target.starts_with('/') {
        let raw_first_segment = path_target.split('/').next().unwrap_or("");
        if raw_first_segment.contains(':') {
            return Err(invalid_presentation(format!(
                "Internal relationship target contains a URI scheme: {target}"
            )));
        }
    }
    let decoded = percent_decode_str(path_target)
        .decode_utf8()
        .map_err(|_| invalid_presentation("Relationship target is not valid UTF-8"))?;
    if decoded.contains('\\') {
        return Err(invalid_presentation(format!(
            "Unsupported internal relationship target: {target}"
        )));
    }
    let target = decoded.as_ref();
    let mut components = Vec::<String>::new();
    if !target.starts_with('/') {
        let parent = Path::new(owner).parent().unwrap_or_else(|| Path::new(""));
        for component in parent.components() {
            if let Component::Normal(value) = component {
                components.push(value.to_string_lossy().into_owned());
            }
        }
    }
    for component in target.trim_start_matches('/').split('/') {
        match component {
            "" | "." => {}
            ".." => {
                if components.pop().is_none() {
                    return Err(invalid_presentation(
                        "Relationship target escapes the package root",
                    ));
                }
            }
            value => components.push(value.to_owned()),
        }
    }
    let resolved = components.join("/");
    validate_part_name(&resolved)?;
    Ok(resolved)
}

pub(super) fn relative_target(owner: &str, target: &str) -> AppResult<String> {
    validate_part_name(target)?;
    let owner_parent = Path::new(owner).parent().unwrap_or_else(|| Path::new(""));
    let owner_parts = owner_parent
        .components()
        .filter_map(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>();
    let target_parts = Path::new(target)
        .components()
        .filter_map(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>();
    let common = owner_parts
        .iter()
        .zip(&target_parts)
        .take_while(|(left, right)| left.eq_ignore_ascii_case(right))
        .count();
    let mut result = vec!["..".to_owned(); owner_parts.len() - common];
    result.extend(
        target_parts
            .into_iter()
            .skip(common)
            .map(|segment| encode_uri_segment(&segment)),
    );
    if result.is_empty() {
        return Err(invalid_presentation(
            "Relationship cannot target its owner part",
        ));
    }
    Ok(result.join("/"))
}

pub(super) fn rebase_relationship_target(
    source_owner: &str,
    destination_owner: &str,
    target: &str,
) -> AppResult<String> {
    let (path_target, suffix) = split_relationship_target_suffix(target);
    if path_target.is_empty() && !suffix.is_empty() {
        validate_part_name(source_owner)?;
        validate_part_name(destination_owner)?;
        return Ok(suffix.to_owned());
    }
    let resolved = resolve_relationship_target(source_owner, path_target)?;
    let rebased = relative_target(destination_owner, &resolved)?;
    if suffix.is_empty() {
        Ok(rebased)
    } else {
        Ok(format!("{rebased}{suffix}"))
    }
}

pub(super) fn validate_percent_encoding(value: &str) -> AppResult<()> {
    let bytes = value.as_bytes();
    let mut index = 0_usize;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len()
                || !bytes[index + 1].is_ascii_hexdigit()
                || !bytes[index + 2].is_ascii_hexdigit()
            {
                return Err(invalid_presentation(
                    "Invalid percent encoding in OOXML URI",
                ));
            }
            index += 3;
        } else {
            index += 1;
        }
    }
    Ok(())
}

fn encode_uri_segment(segment: &str) -> String {
    utf8_percent_encode(segment, URI_PATH_SEGMENT_ENCODE_SET).to_string()
}

pub(super) fn encode_package_path(path: &str) -> String {
    path.split('/')
        .map(encode_uri_segment)
        .collect::<Vec<_>>()
        .join("/")
}

pub(super) fn decode_content_type_part_name(value: &str) -> AppResult<String> {
    if !value.starts_with('/') || value.starts_with("//") {
        return Err(invalid_presentation(
            "Content type PartName must be an absolute package URI",
        ));
    }
    validate_percent_encoding(value)?;
    let decoded = percent_decode_str(value)
        .decode_utf8()
        .map_err(|_| invalid_presentation("Content type PartName is not valid UTF-8"))?;
    let part = decoded.trim_start_matches('/').to_owned();
    validate_part_name(&part)?;
    Ok(part)
}

pub(super) fn encode_content_type_part_name(path: &str) -> AppResult<String> {
    validate_part_name(path)?;
    Ok(format!("/{}", encode_package_path(path)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn minimal_pptx_bytes(extra_entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            let base_entries: [(&str, &[u8]); 4] = [
                (
                    CONTENT_TYPES_PART,
                    br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>"#,
                ),
                (
                    PACKAGE_RELS_PART,
                    br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>"#,
                ),
                (
                    PRESENTATION_PART,
                    br#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>"#,
                ),
                (
                    PRESENTATION_RELS_PART,
                    br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>"#,
                ),
            ];
            for (name, content) in base_entries
                .into_iter()
                .chain(extra_entries.iter().copied())
            {
                zip.start_file(name, options).unwrap();
                zip.write_all(content).unwrap();
            }
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn colon_in_same_dir_part_roundtrips_with_percent_encoding() {
        let encoded = relative_target("ppt/slides/slide1.xml", "ppt/slides/foo:bar.xml").unwrap();
        assert_eq!(encoded, "foo%3Abar.xml");
        assert_eq!(
            resolve_relationship_target("ppt/slides/slide1.xml", &encoded).unwrap(),
            "ppt/slides/foo:bar.xml"
        );
        assert_eq!(
            encode_package_path("ppt/slides/foo:bar.xml"),
            "ppt/slides/foo%3Abar.xml"
        );
    }

    #[test]
    fn resolve_relationship_target_rejects_unencoded_uri_schemes_but_allows_non_scheme_colons() {
        for raw_scheme in [
            "foo:bar.xml",
            "http:evil",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ] {
            let err = resolve_relationship_target("ppt/slides/slide1.xml", raw_scheme).unwrap_err();
            assert!(
                err.message.contains("URI scheme"),
                "expected URI scheme error for {raw_scheme}, got: {}",
                err.message
            );
        }

        // Absolute package path and non-first relative segments may contain colons per RFC 3986.
        assert_eq!(
            resolve_relationship_target("ppt/slides/slide1.xml", "/ppt/slides/foo:bar.xml")
                .unwrap(),
            "ppt/slides/foo:bar.xml"
        );
        assert_eq!(
            resolve_relationship_target("ppt/slides/slide1.xml", "../slides/foo:bar.xml").unwrap(),
            "ppt/slides/foo:bar.xml"
        );
    }

    #[test]
    fn resolve_and_rebase_relationship_target_preserve_fragment_and_query_suffixes() {
        assert_eq!(
            split_relationship_target_suffix("slide2.xml#bookmark"),
            ("slide2.xml", "#bookmark")
        );
        assert_eq!(
            split_relationship_target_suffix("slide2.xml?view=1#bookmark"),
            ("slide2.xml", "?view=1#bookmark")
        );
        assert_eq!(split_relationship_target_suffix("#top"), ("", "#top"));

        assert_eq!(
            resolve_relationship_target("ppt/slides/slide1.xml", "slide2.xml#bookmark").unwrap(),
            "ppt/slides/slide2.xml"
        );
        assert_eq!(
            resolve_relationship_target(
                "ppt/slides/slide1.xml",
                "../slides/slide2.xml?view=1#bookmark"
            )
            .unwrap(),
            "ppt/slides/slide2.xml"
        );
        assert_eq!(
            resolve_relationship_target("ppt/slides/slide2.xml", "#top").unwrap(),
            "ppt/slides/slide2.xml"
        );

        assert_eq!(
            rebase_relationship_target(
                "ppt/slides/slide1.xml",
                "ppt/slides/slide3.xml",
                "../slides/slide2.xml#bookmark"
            )
            .unwrap(),
            "slide2.xml#bookmark"
        );
        assert_eq!(
            rebase_relationship_target(
                "ppt/slides/slide1.xml",
                "ppt/notesSlides/notesSlide1.xml",
                "slide2.xml?view=1#bookmark"
            )
            .unwrap(),
            "../slides/slide2.xml?view=1#bookmark"
        );
        assert_eq!(
            rebase_relationship_target("ppt/slides/slide1.xml", "ppt/slides/slide3.xml", "#top")
                .unwrap(),
            "#top"
        );
    }

    #[test]
    fn resolve_relationship_target_rejects_malicious_targets_with_fragment_or_query() {
        for (owner, bad_target) in [
            ("ppt/presentation.xml", "../../etc/passwd#x"),
            ("ppt/slides/slide1.xml", "../../../etc/passwd#x"),
            ("ppt/slides/slide1.xml", "http://evil#x"),
            ("ppt/slides/slide1.xml", "javascript:alert(1)?a=1"),
            ("ppt/slides/slide1.xml", r"..\slides\slide2.xml#x"),
            ("ppt/slides/slide1.xml", ""),
            ("", "#top"),
        ] {
            let err = resolve_relationship_target(owner, bad_target).unwrap_err();
            assert_eq!(
                err.code,
                crate::error::codes::INVALID_PRESENTATION,
                "expected INVALID_PRESENTATION for owner={owner:?}, target={bad_target:?}, got: {err:?}"
            );
        }
    }

    #[test]
    fn relative_target_compares_directory_prefix_ascii_case_insensitively() {
        assert_eq!(
            relative_target("PPT/slides/slide1.xml", "ppt/media/image1.png").unwrap(),
            "../media/image1.png"
        );
        assert_eq!(
            relative_target("PPT/Slides/slide1.xml", "ppt/slides/slide2.xml").unwrap(),
            "slide2.xml"
        );
    }

    #[test]
    fn next_slide_path_from_cursor_and_collision_path_avoid_conflicts() {
        let bytes = minimal_pptx_bytes(&[
            ("PPT/Slides/slide1.xml", b"<p:sld/>"),
            ("ppt/media/image_wae1.png", b"png"),
            ("ppt/media/_rels/image_wae2.png.rels", b"<Relationships/>"),
        ]);
        let package = Package::open(&bytes).unwrap();

        let mut reserved_lower = HashSet::from(["ppt/slides/slide2.xml".to_owned()]);
        let mut cursor = 1_usize;
        let first = next_slide_path_from_cursor(&package, &reserved_lower, &mut cursor).unwrap();
        assert_eq!(first, "ppt/slides/slide3.xml");
        assert_eq!(cursor, 4);
        reserved_lower.insert(first);
        let second = next_slide_path_from_cursor(&package, &reserved_lower, &mut cursor).unwrap();
        assert_eq!(second, "ppt/slides/slide4.xml");
        assert_eq!(cursor, 5);

        let mixed_reserved = HashSet::from(["PPT/SLIDES/SLIDE2.XML".to_owned()]);
        assert_eq!(
            next_slide_path_excluding(&package, &mixed_reserved).unwrap(),
            "ppt/slides/slide3.xml"
        );

        let mut mapping = HashMap::new();
        mapping.insert(
            "src/media/a.png".to_owned(),
            "PPT/MEDIA/IMAGE_WAE3.PNG".to_owned(),
        );
        assert_eq!(
            next_collision_path(&package, "ppt/media/image.png", &mapping).unwrap(),
            "ppt/media/image_wae4.png"
        );
    }

    fn report_stats(label: &str, mut samples_ms: Vec<f64>) {
        samples_ms.sort_by(|a, b| a.total_cmp(b));
        let median = samples_ms[samples_ms.len() / 2];
        let p95_idx = ((samples_ms.len() as f64) * 0.95).ceil() as usize - 1;
        let p95 = samples_ms[p95_idx.min(samples_ms.len() - 1)];
        eprintln!(
            "[BENCH {label}] n={} median={median:.3} ms p95={p95:.3} ms samples={samples_ms:.3?}",
            samples_ms.len()
        );
    }

    #[test]
    #[ignore]
    fn bench_after_m600() {
        const M: usize = 600;
        const WARMUP: usize = 2;
        const SAMPLES: usize = 7;
        let bytes = minimal_pptx_bytes(&[]);
        let package = Package::open(&bytes).unwrap();

        let mut slide_samples = Vec::with_capacity(SAMPLES);
        for round in 0..(WARMUP + SAMPLES) {
            let start = Instant::now();
            let mut reserved_lower = HashSet::new();
            let mut next_index = 1_usize;
            for _ in 0..M {
                let path = next_slide_path_from_cursor(&package, &reserved_lower, &mut next_index)
                    .unwrap();
                reserved_lower.insert(path.to_ascii_lowercase());
            }
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            if round >= WARMUP {
                slide_samples.push(ms);
            }
        }
        report_stats("AFTER next_slide_path_from_cursor M=600", slide_samples);

        let mut collision_samples = Vec::with_capacity(SAMPLES);
        for round in 0..(WARMUP + SAMPLES) {
            let start = Instant::now();
            let mut mapping = HashMap::new();
            for i in 0..M {
                let path = next_collision_path(&package, "ppt/media/image.png", &mapping).unwrap();
                mapping.insert(format!("src/media/image{i}.png"), path);
            }
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            if round >= WARMUP {
                collision_samples.push(ms);
            }
        }
        report_stats("AFTER next_collision_path M=600", collision_samples);
    }
}
