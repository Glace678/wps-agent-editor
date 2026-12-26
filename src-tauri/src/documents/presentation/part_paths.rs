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

pub(super) fn next_slide_path_excluding(
    package: &Package<'_>,
    reserved: &HashSet<String>,
) -> AppResult<String> {
    for index in 1..=MAX_SLIDES.saturating_mul(4) {
        let candidate = format!("ppt/slides/slide{index}.xml");
        if !package.contains_ignore_ascii_case(&candidate)
            && !reserved
                .iter()
                .any(|item| item.eq_ignore_ascii_case(&candidate))
        {
            return Ok(candidate);
        }
    }
    Err(invalid_presentation(
        "Cannot allocate a new slide part name",
    ))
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
    for index in 1..=MAX_ENTRIES {
        let candidate = parent
            .join(format!("{stem}_wae{index}{extension}"))
            .to_string_lossy()
            .replace('\\', "/");
        if !package.contains_ignore_ascii_case(&candidate)
            && !package.contains_ignore_ascii_case(&relationships_part_name(&candidate))
            && !mapping
                .values()
                .any(|path| path.eq_ignore_ascii_case(&candidate))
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

pub(super) fn resolve_relationship_target(owner: &str, target: &str) -> AppResult<String> {
    if target.contains('\\') || target.contains('?') || target.contains('#') {
        return Err(invalid_presentation(format!(
            "Unsupported internal relationship target: {target}"
        )));
    }
    validate_percent_encoding(target)?;
    let decoded = percent_decode_str(target)
        .decode_utf8()
        .map_err(|_| invalid_presentation("Relationship target is not valid UTF-8"))?;
    if decoded.contains('\\') {
        return Err(invalid_presentation(format!(
            "Unsupported internal relationship target: {target}"
        )));
    }
    let target = decoded.as_ref();
    let first_segment = target
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or("");
    if first_segment.contains(':') {
        return Err(invalid_presentation(format!(
            "Internal relationship target contains a URI scheme: {target}"
        )));
    }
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
        .take_while(|(left, right)| left == right)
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
    let resolved = resolve_relationship_target(source_owner, target)?;
    relative_target(destination_owner, &resolved)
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
