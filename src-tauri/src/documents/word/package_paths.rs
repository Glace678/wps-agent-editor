use super::*;

pub(super) fn relationship_part_name(owner: &str) -> Option<String> {
    let (directory, file_name) = owner.rsplit_once('/')?;
    Some(format!("{directory}/_rels/{file_name}.rels"))
}

pub(super) fn resolve_relationship_target(owner: &str, target: &str) -> Option<String> {
    if target.is_empty()
        || target.contains('\\')
        || target.contains(['?', '#'])
        || target.contains("://")
    {
        return None;
    }
    let decoded = percent_encoding::percent_decode_str(target)
        .decode_utf8()
        .ok()?;
    let mut segments = if decoded.starts_with('/') {
        Vec::new()
    } else {
        owner
            .rsplit_once('/')?
            .0
            .split('/')
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    for segment in decoded.trim_start_matches('/').split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop()?;
            }
            value => segments.push(value.to_owned()),
        }
    }
    let resolved = segments.join("/");
    validate_part_name(&resolved).ok()?;
    Some(resolved)
}

pub(super) fn is_processed_xml_part(name: &str) -> bool {
    name == "word/settings.xml"
        || is_word_content_part(name)
        || name.ends_with(".xml.rels") && name.starts_with("word/_rels/")
        || name.contains("/_rels/") && name.ends_with(".xml.rels") && name.starts_with("word/")
}

pub(super) fn is_word_content_part(name: &str) -> bool {
    if matches!(
        name,
        "word/document.xml" | "word/footnotes.xml" | "word/endnotes.xml"
    ) {
        return true;
    }
    ["word/header", "word/footer"].iter().any(|prefix| {
        name.strip_prefix(prefix)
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
