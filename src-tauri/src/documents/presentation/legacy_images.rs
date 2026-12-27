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

#[cfg(any(test, windows))]
pub(super) fn allocate_normalized_media_path(
    package: &Package<'_>,
    source_path: &str,
    allocated: &HashSet<String>,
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
        if !package.contains_ignore_ascii_case(&candidate)
            && !allocated
                .iter()
                .any(|item| item.eq_ignore_ascii_case(&candidate))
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
    if relationship_part.eq_ignore_ascii_case("_rels/.rels") {
        return Some(String::new());
    }
    let lowered = relationship_part.to_ascii_lowercase();
    if !lowered.ends_with(".rels") {
        return None;
    }
    let owner_end = relationship_part.len() - ".rels".len();
    if let Some(marker_start) = lowered.rfind("/_rels/") {
        let parent = &relationship_part[..marker_start];
        let owner_name = relationship_part.get(marker_start + "/_rels/".len()..owner_end)?;
        if parent.is_empty() || owner_name.is_empty() || owner_name.contains('/') {
            return None;
        }
        return Some(format!("{parent}/{owner_name}"));
    }
    if lowered.starts_with("_rels/") {
        let owner_name = relationship_part.get("_rels/".len()..owner_end)?;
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
    fn relationship_owner_path_matches_ascii_case_insensitively_and_preserves_casing() {
        assert_eq!(relationship_owner_path("_rels/.rels").as_deref(), Some(""));
        assert_eq!(relationship_owner_path("_RELS/.RELS").as_deref(), Some(""));
        assert_eq!(
            relationship_owner_path("ppt/slides/_rels/slide1.xml.rels").as_deref(),
            Some("ppt/slides/slide1.xml")
        );
        assert_eq!(
            relationship_owner_path("PPT/SLIDES/_RELS/SLIDE1.XML.RELS").as_deref(),
            Some("PPT/SLIDES/SLIDE1.XML")
        );
        assert_eq!(
            relationship_owner_path("_rels/presentation.xml.rels").as_deref(),
            Some("presentation.xml")
        );
        assert_eq!(
            relationship_owner_path("_RELS/Presentation.xml.RELS").as_deref(),
            Some("Presentation.xml")
        );
        assert_eq!(
            relationship_owner_path("ppt/幻灯片/_RELS/第一页.xml.RELS").as_deref(),
            Some("ppt/幻灯片/第一页.xml")
        );

        assert_eq!(relationship_owner_path("ppt/_rels/.rels"), None);
        assert_eq!(relationship_owner_path("PPT/_RELS/.RELS"), None);
        assert_eq!(relationship_owner_path("_rels/nested/a.xml.rels"), None);
        assert_eq!(
            relationship_owner_path("ppt/_rels/sub/slide1.xml.rels"),
            None
        );
        assert_eq!(
            relationship_owner_path("/_rels/presentation.xml.rels"),
            None
        );
        assert_eq!(relationship_owner_path("ppt/slides/slide1.xml"), None);
    }
}
