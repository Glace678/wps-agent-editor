use super::*;

pub(super) const OFFICE_DOCUMENT_REL_TYPES: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
];

pub(super) const WORD_CONTENT_REL_TYPES: [&str; 10] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/header",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/footer",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/comments",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/footnotes",
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/endnotes",
];

pub(super) const SETTINGS_REL_TYPES: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/settings",
];

pub(super) fn is_office_document_relationship_type(kind: &str) -> bool {
    OFFICE_DOCUMENT_REL_TYPES.contains(&kind)
}

pub(super) fn is_word_content_relationship_type(kind: &str) -> bool {
    WORD_CONTENT_REL_TYPES.contains(&kind)
}

pub(super) fn is_settings_relationship_type(kind: &str) -> bool {
    SETTINGS_REL_TYPES.contains(&kind)
}

pub(super) fn relationship_part_name(owner: &str) -> Option<String> {
    if owner.is_empty() {
        return None;
    }
    match owner.rsplit_once('/') {
        Some((directory, file_name)) if !file_name.is_empty() => {
            Some(format!("{directory}/_rels/{file_name}.rels"))
        }
        Some(_) => None,
        None => Some(format!("_rels/{owner}.rels")),
    }
}

pub(super) fn resolve_relationship_target(owner: &str, target: &str) -> Option<String> {
    if target.is_empty()
        || target.contains('\\')
        || target.contains(['?', '#'])
        || target.contains("://")
        || target.starts_with("//")
        || (!target.starts_with('/')
            && target
                .split('/')
                .next()
                .is_some_and(|segment| segment.contains(':')))
    {
        return None;
    }
    let (is_root_relative, raw_path) = match target.strip_prefix('/') {
        Some(rest) => (true, rest),
        None => (false, target),
    };
    if raw_path.is_empty() || raw_path.ends_with('/') {
        return None;
    }
    let mut segments = if is_root_relative {
        Vec::new()
    } else if let Some((directory, _)) = owner.rsplit_once('/') {
        directory.split('/').map(str::to_owned).collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    for raw_segment in raw_path.split('/') {
        match raw_segment {
            "" => return None,
            "." => {}
            ".." => {
                segments.pop()?;
            }
            value => {
                let decoded = percent_encoding::percent_decode_str(value)
                    .decode_utf8()
                    .ok()?;
                if decoded.is_empty()
                    || decoded == "."
                    || decoded == ".."
                    || decoded
                        .chars()
                        .any(|ch| matches!(ch, '/' | '\\' | '?' | '#') || ch.is_ascii_control())
                {
                    return None;
                }
                segments.push(decoded.into_owned());
            }
        }
    }
    let resolved = segments.join("/");
    validate_part_name(&resolved).ok()?;
    Some(resolved)
}

pub(super) fn is_processed_xml_part(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "_rels/.rels"
        || lower == "word/settings.xml"
        || is_word_content_part(&lower)
        || (lower.ends_with(".xml.rels")
            && (lower.starts_with("_rels/") || lower.contains("/_rels/")))
}

pub(super) fn is_word_content_part(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "word/document.xml" | "word/footnotes.xml" | "word/endnotes.xml" | "word/comments.xml"
    ) {
        return true;
    }
    ["word/header", "word/footer"].iter().any(|prefix| {
        lower
            .strip_prefix(prefix)
            .and_then(|suffix| suffix.strip_suffix(".xml"))
            .is_some_and(|number| {
                !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
            })
    })
}

pub(super) fn validate_part_name(name: &str) -> AppResult<()> {
    let path_name = name.strip_suffix('/').unwrap_or(name);
    if path_name.is_empty()
        || name.len() > MAX_PART_NAME_BYTES
        || name.starts_with('/')
        || name.contains('\0')
        || name.contains("//")
        || path_name
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
        || path_name
            .split('/')
            .next()
            .is_some_and(|segment| segment.as_bytes().get(1) == Some(&b':'))
    {
        return Err(invalid_word("Invalid ZIP part name"));
    }
    if Path::new(path_name).components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err(invalid_word(format!("Unsafe ZIP part name: {name}")));
    }
    Ok(())
}
