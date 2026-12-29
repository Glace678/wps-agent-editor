use super::*;

#[cfg(any(test, windows))]
pub(super) fn may_contain_legacy_metafile(source: &[u8]) -> bool {
    source
        .windows(4)
        .any(|window| window.eq_ignore_ascii_case(b".wmf") || window.eq_ignore_ascii_case(b".emf"))
}

#[cfg(any(test, windows))]
pub(super) fn is_legacy_metafile_path(name: &str) -> bool {
    const PREFIX: &str = "ppt/media/";
    let Some(prefix) = name.get(..PREFIX.len()) else {
        return false;
    };
    if !prefix.eq_ignore_ascii_case(PREFIX) {
        return false;
    }
    let file_name = &name[PREFIX.len()..];
    !file_name.is_empty()
        && !file_name.contains('/')
        && Path::new(file_name)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                extension.eq_ignore_ascii_case("wmf") || extension.eq_ignore_ascii_case("emf")
            })
}

#[cfg(any(test, windows))]
pub(super) fn target_may_reference_legacy_metafile(target: &str) -> bool {
    let path = target.split(['?', '#']).next().unwrap_or(target);
    if validate_percent_encoding(path).is_err() {
        return false;
    }
    let Ok(path) = percent_decode_str(path).decode_utf8() else {
        return false;
    };
    Path::new(path.as_ref())
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("wmf") || extension.eq_ignore_ascii_case("emf")
        })
}

#[cfg(test)]
pub(super) fn allocate_normalized_media_path(
    package: &Package<'_>,
    source_path: &str,
    allocated: &HashSet<String>,
) -> AppResult<String> {
    let allocated_lower = allocated
        .iter()
        .map(|item| item.to_ascii_lowercase())
        .collect::<HashSet<_>>();
    allocate_normalized_media_path_lower(package, source_path, &allocated_lower)
}

#[cfg(any(test, windows))]
pub(super) fn allocate_normalized_media_path_lower(
    package: &Package<'_>,
    source_path: &str,
    allocated_lower: &HashSet<String>,
) -> AppResult<String> {
    let path = Path::new(source_path);
    let parent = path.parent().unwrap_or_else(|| Path::new(""));
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid_presentation("Legacy media part has no file stem"))?;
    for index in 0..=MAX_ENTRIES {
        let name = if index == 0 {
            format!("{stem}.png")
        } else {
            format!("{stem}_wae{index}.png")
        };
        let candidate = parent.join(name).to_string_lossy().replace('\\', "/");
        let candidate_lower = candidate.to_ascii_lowercase();
        if !package.contains_ignore_ascii_case(&candidate_lower)
            && !allocated_lower.contains(&candidate_lower)
        {
            return Ok(candidate);
        }
    }
    Err(invalid_presentation(
        "Cannot allocate a normalized presentation media part name",
    ))
}

#[cfg(any(test, windows))]
pub(super) fn relationship_owner_path(relationship_part: &str) -> Option<String> {
    const RELS_EXT: &str = ".rels";
    const NESTED_RELS: &[u8] = b"/_rels/";
    const ROOT_RELS: &[u8] = b"_rels/";

    if relationship_part.eq_ignore_ascii_case("_rels/.rels") {
        return Some(String::new());
    }
    let without_ext_len = relationship_part.len().checked_sub(RELS_EXT.len())?;
    if !relationship_part
        .get(without_ext_len..)?
        .eq_ignore_ascii_case(RELS_EXT)
    {
        return None;
    }
    let without_ext = &relationship_part[..without_ext_len];
    let bytes = without_ext.as_bytes();
    if let Some(pos) = bytes
        .windows(NESTED_RELS.len())
        .rposition(|window| window.eq_ignore_ascii_case(NESTED_RELS))
    {
        let parent = &without_ext[..pos];
        let owner_name = &without_ext[pos + NESTED_RELS.len()..];
        if parent.is_empty() || owner_name.is_empty() || owner_name.contains('/') {
            return None;
        }
        return Some(format!("{parent}/{owner_name}"));
    }
    if bytes
        .get(..ROOT_RELS.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(ROOT_RELS))
    {
        let owner_name = &without_ext[ROOT_RELS.len()..];
        if owner_name.is_empty() || owner_name.contains('/') {
            return None;
        }
        return Some(owner_name.to_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minimal_1x1_png() -> Vec<u8> {
        let mut bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[255, 0, 0, 255]).unwrap();
        }
        bytes
    }

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut cursor);
            let options =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            for (name, content) in entries {
                zip.start_file(*name, options).unwrap();
                zip.write_all(content).unwrap();
            }
            zip.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn is_legacy_metafile_path_matches_ascii_case_insensitively() {
        assert!(is_legacy_metafile_path("ppt/media/image1.wmf"));
        assert!(is_legacy_metafile_path("PPT/Media/image1.wmf"));
        assert!(is_legacy_metafile_path("PPT/MEDIA/IMAGE2.EMF"));
        assert!(!is_legacy_metafile_path("PPT/Media/nested/image1.wmf"));
        assert!(!is_legacy_metafile_path("PPT/Media/image1.png"));
        assert!(!is_legacy_metafile_path("PPT/Media/.wmf"));
        assert!(!is_legacy_metafile_path("中文路径/image1.wmf"));
    }

    #[test]
    fn relationship_owner_path_matches_case_insensitively_and_supports_root_parts() {
        assert_eq!(relationship_owner_path("_rels/.rels"), Some(String::new()));
        assert_eq!(relationship_owner_path("_RELS/.RELS"), Some(String::new()));
        assert_eq!(relationship_owner_path("_Rels/.Rels"), Some(String::new()));
        assert_eq!(
            relationship_owner_path("_rels/custom.xml.rels"),
            Some("custom.xml".to_owned())
        );
        assert_eq!(
            relationship_owner_path("_RELS/Custom.XML.RELS"),
            Some("Custom.XML".to_owned())
        );
        assert_eq!(
            relationship_owner_path("ppt/slides/_rels/slide1.xml.rels"),
            Some("ppt/slides/slide1.xml".to_owned())
        );
        assert_eq!(
            relationship_owner_path("ppt/slides/_RELS/slide1.xml.RELS"),
            Some("ppt/slides/slide1.xml".to_owned())
        );
        assert_eq!(
            relationship_owner_path("_RELS/root.xml.RELS"),
            Some("root.xml".to_owned())
        );
        assert_eq!(
            relationship_owner_path("_rels/root.xml.rels"),
            Some("root.xml".to_owned())
        );
        assert_eq!(
            relationship_owner_path("ppt/中文/_RELS/幻灯片1.xml.RELS"),
            Some("ppt/中文/幻灯片1.xml".to_owned())
        );

        assert_eq!(relationship_owner_path("ppt/slides/_RELS/.RELS"), None);
        assert_eq!(relationship_owner_path("_RELS/.xml"), None);
        assert_eq!(relationship_owner_path("_RELS/nested/root.xml.RELS"), None);
        assert_eq!(
            relationship_owner_path("ppt/slides/_RELS/nested/slide1.xml.RELS"),
            None
        );
        assert_eq!(relationship_owner_path("/_RELS/root.xml.RELS"), None);
        assert_eq!(relationship_owner_path("ppt/slides/slide1.xml"), None);
        assert_eq!(relationship_owner_path("中文"), None);
    }

    #[test]
    fn resolves_case_mismatched_and_package_rels_image_targets() {
        assert_eq!(
            relationship_owner_path("PPT/Slides/_ReLs/Slide1.xml.ReLs"),
            Some("PPT/Slides/Slide1.xml".to_owned())
        );
        assert_eq!(
            relationship_owner_path("中文/_RELS/图1.xml.RELS"),
            Some("中文/图1.xml".to_owned())
        );

        // Malformed or empty-owner relationship paths must return None without panicking.
        assert_eq!(relationship_owner_path(""), None);
        assert_eq!(relationship_owner_path("中文"), None);
        assert_eq!(relationship_owner_path("_rels/"), None);
        assert_eq!(relationship_owner_path("_rels/no_suffix"), None);
        assert_eq!(relationship_owner_path("_rels/a/b.rels"), None);
        assert_eq!(relationship_owner_path("/_rels/slide1.xml.rels"), None);
        assert_eq!(relationship_owner_path("ppt/slides/_rels/.rels"), None);
        assert_eq!(relationship_owner_path("ppt/slides/_RELS/.RELS"), None);
        assert_eq!(
            relationship_owner_path("ppt/slides/_rels/nested/slide1.xml.rels"),
            None
        );
        assert_eq!(relationship_owner_path("ppt/slides/slide1.xml.rels"), None);
    }

    #[test]
    fn allocate_normalized_media_path_deduplicates_case_insensitively() {
        let pptx = build_zip(&[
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
            ("PPT/Media/image1.PNG", b"existing"),
        ]);
        let package = Package::open(&pptx).unwrap();
        let allocated = HashSet::from(["PPT/MEDIA/IMAGE1_WAE1.PNG".to_owned()]);
        let allocated_path =
            allocate_normalized_media_path(&package, "ppt/media/image1.wmf", &allocated).unwrap();
        assert_eq!(allocated_path, "ppt/media/image1_wae2.png");
    }

    #[test]
    fn replace_legacy_metafiles_rewrites_mixed_case_and_root_rels_without_dangling_refs() {
        let pptx = build_zip(&[
            (
                CONTENT_TYPES_PART,
                br#"<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="wmf" ContentType="image/x-wmf"/></Types>"#,
            ),
            (
                "_RELS/.RELS",
                br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="urn:example:pkg-media" Target="ppt/media/image1.wmf"/></Relationships>"#,
            ),
            (
                "_rels/custom.xml.rels",
                br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="urn:example:root-media" Target="ppt/media/image1.wmf"/></Relationships>"#,
            ),
            ("custom.xml", b"<custom/>"),
            (
                PRESENTATION_PART,
                br#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>"#,
            ),
            (
                PRESENTATION_RELS_PART,
                br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                br#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>"#,
            ),
            (
                "ppt/slides/_RELS/slide1.xml.RELS",
                br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.wmf"/></Relationships>"#,
            ),
            ("ppt/media/image1.wmf", b"fake-wmf"),
        ]);

        let mut converted = BTreeMap::new();
        converted.insert("ppt/media/image1.wmf".to_owned(), minimal_1x1_png());

        let (updated_bytes, count) =
            replace_legacy_presentation_metafiles(&pptx, converted).unwrap();
        assert_eq!(count, 1);

        let updated = Package::open(&updated_bytes).unwrap();
        assert!(!updated.contains_ignore_ascii_case("ppt/media/image1.wmf"));
        assert!(updated.contains_ignore_ascii_case("ppt/media/image1.png"));

        let slide_rels =
            parse_relationships(updated.part("ppt/slides/_RELS/slide1.xml.RELS").unwrap()).unwrap();
        assert_eq!(slide_rels[0].target, "../media/image1.png");

        let custom_rels =
            parse_relationships(updated.part("_rels/custom.xml.rels").unwrap()).unwrap();
        assert_eq!(custom_rels[0].target, "ppt/media/image1.png");

        let pkg_rels = parse_relationships(updated.part("_RELS/.RELS").unwrap()).unwrap();
        let pkg_media = pkg_rels.iter().find(|rel| rel.id == "rId2").unwrap();
        assert_eq!(pkg_media.target, "ppt/media/image1.png");
    }
}
