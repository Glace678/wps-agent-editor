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
}
