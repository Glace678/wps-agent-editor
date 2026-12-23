use super::*;

pub(super) fn ensure_xml_limit(xml: &[u8]) -> AppResult<()> {
    if xml.len() > MAX_XML_BYTES {
        Err(invalid_presentation(
            "OOXML part exceeds the 16 MiB XML parsing limit",
        ))
    } else {
        Ok(())
    }
}

pub(super) fn validate_opc_list_xml(
    xml: &[u8],
    root_name: &[u8],
    item_names: &[&[u8]],
    expected_namespace: &str,
) -> AppResult<()> {
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().check_end_names = true;
    let mut depth = 0_usize;
    let mut events = 0_usize;
    let mut saw_root = false;
    loop {
        let (namespace, event) = reader.read_resolved_event().map_err(xml_error)?;
        events = events
            .checked_add(1)
            .ok_or_else(|| invalid_presentation("XML event count overflow"))?;
        if events > MAX_XML_EVENTS {
            return Err(invalid_presentation(format!(
                "OOXML part contains more than {MAX_XML_EVENTS} XML events"
            )));
        }
        let namespace_matches = matches!(
            namespace,
            ResolveResult::Bound(namespace)
                if namespace.as_ref() == expected_namespace.as_bytes()
        );
        match event {
            Event::Start(event) => {
                let local = event.local_name();
                let local = local.as_ref();
                if depth == 0 {
                    if saw_root || local != root_name || !namespace_matches {
                        return Err(invalid_presentation(
                            "OOXML list has an unexpected root namespace or element",
                        ));
                    }
                    saw_root = true;
                } else if local == root_name
                    || item_names.contains(&local) && (depth != 1 || !namespace_matches)
                {
                    return Err(invalid_presentation(
                        "OOXML list item has an unexpected namespace or nesting level",
                    ));
                }
                depth = depth
                    .checked_add(1)
                    .ok_or_else(|| invalid_presentation("XML depth overflow"))?;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(format!(
                        "OOXML part exceeds the {MAX_XML_DEPTH}-level XML depth limit"
                    )));
                }
            }
            Event::Empty(event) => {
                let local = event.local_name();
                let local = local.as_ref();
                if depth == 0 {
                    if saw_root || local != root_name || !namespace_matches {
                        return Err(invalid_presentation(
                            "OOXML list has an unexpected root namespace or element",
                        ));
                    }
                    saw_root = true;
                } else if local == root_name
                    || item_names.contains(&local) && (depth != 1 || !namespace_matches)
                {
                    return Err(invalid_presentation(
                        "OOXML list item has an unexpected namespace or nesting level",
                    ));
                }
            }
            Event::End(_) => {
                depth = depth
                    .checked_sub(1)
                    .ok_or_else(|| invalid_presentation("Unexpected XML end element"))?;
            }
            Event::Text(text) if depth == 0 => {
                if !text.decode().map_err(xml_error)?.trim().is_empty() {
                    return Err(invalid_presentation(
                        "OOXML contains data outside its root element",
                    ));
                }
            }
            Event::CData(text) if depth == 0 => {
                if !text.decode().map_err(xml_error)?.trim().is_empty() {
                    return Err(invalid_presentation(
                        "OOXML contains data outside its root element",
                    ));
                }
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !saw_root || depth != 0 {
        return Err(invalid_presentation(
            "OOXML list root element is missing or incomplete",
        ));
    }
    Ok(())
}

pub(super) fn local_name(name: &[u8]) -> &[u8] {
    name.rsplit(|byte| *byte == b':').next().unwrap_or(name)
}

pub(super) fn invalid_presentation(message: impl Into<String>) -> AppError {
    AppError::new(crate::error::codes::INVALID_PRESENTATION, message)
}

pub(super) fn zip_error(error: impl std::fmt::Display) -> AppError {
    invalid_presentation(format!("Invalid PPTX ZIP package: {error}"))
}

pub(super) fn xml_error(error: impl std::fmt::Display) -> AppError {
    invalid_presentation(format!("Invalid OOXML: {error}"))
}
