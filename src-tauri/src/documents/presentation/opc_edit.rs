use super::*;

pub(super) fn splice_presentation_xml(
    xml: &[u8],
    span: std::ops::Range<usize>,
    replacement: &[u8],
) -> AppResult<Vec<u8>> {
    let mut output = Vec::with_capacity(xml.len() - span.len() + replacement.len());
    output.extend_from_slice(&xml[..span.start]);
    output.extend_from_slice(replacement);
    output.extend_from_slice(&xml[span.end..]);
    ensure_xml_limit(&output)?;
    Ok(output)
}

pub(super) fn modify_relationships(
    xml: &[u8],
    remove_ids: &HashSet<String>,
    target_updates: &HashMap<String, String>,
    additions: &[Relationship],
) -> AppResult<Vec<u8>> {
    parse_relationships(xml)?;
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + additions.len() * 160));
    let mut skip_depth = 0_usize;
    let mut found_root = false;
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        if skip_depth > 0 {
            match event {
                Event::Start(_) => skip_depth += 1,
                Event::End(_) => skip_depth -= 1,
                Event::Eof => {
                    return Err(invalid_presentation("Unexpected end of relationships XML"))
                }
                _ => {}
            }
            continue;
        }
        match event {
            Event::Empty(event) if local_name(event.name().as_ref()) == b"Relationships" => {
                let name = String::from_utf8_lossy(event.name().as_ref()).into_owned();
                writer.write_event(Event::Start(event)).map_err(xml_error)?;
                for relationship in additions {
                    write_relationship(&mut writer, relationship)?;
                }
                writer
                    .write_event(Event::End(BytesEnd::new(name)))
                    .map_err(xml_error)?;
                found_root = true;
            }
            Event::Empty(event) if local_name(event.name().as_ref()) == b"Relationship" => {
                let id = required_attribute_exact(&event, b"Id", reader.decoder())?;
                if remove_ids.contains(&id) {
                    continue;
                }
                if let Some(target) = target_updates.get(&id) {
                    writer
                        .write_event(Event::Empty(replace_attribute(
                            &event,
                            b"Target",
                            target,
                            reader.decoder(),
                        )?))
                        .map_err(xml_error)?;
                } else {
                    writer.write_event(Event::Empty(event)).map_err(xml_error)?;
                }
            }
            Event::Start(event) if local_name(event.name().as_ref()) == b"Relationship" => {
                let id = required_attribute_exact(&event, b"Id", reader.decoder())?;
                if remove_ids.contains(&id) {
                    skip_depth = 1;
                    continue;
                }
                if let Some(target) = target_updates.get(&id) {
                    writer
                        .write_event(Event::Start(replace_attribute(
                            &event,
                            b"Target",
                            target,
                            reader.decoder(),
                        )?))
                        .map_err(xml_error)?;
                } else {
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                }
            }
            Event::End(event) if local_name(event.name().as_ref()) == b"Relationships" => {
                for relationship in additions {
                    write_relationship(&mut writer, relationship)?;
                }
                writer.write_event(Event::End(event)).map_err(xml_error)?;
                found_root = true;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof => break,
            event => writer.write_event(event).map_err(xml_error)?,
        }
    }
    if !found_root {
        return Err(invalid_presentation(
            "Relationships root element is missing",
        ));
    }
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

pub(super) fn write_relationship(
    writer: &mut Writer<Vec<u8>>,
    relationship: &Relationship,
) -> AppResult<()> {
    let mut event = BytesStart::new("Relationship");
    event.push_attribute(("xmlns", PACKAGE_RELATIONSHIPS_NS));
    event.push_attribute(("Id", relationship.id.as_str()));
    event.push_attribute(("Type", relationship.relationship_type.as_str()));
    event.push_attribute(("Target", relationship.target.as_str()));
    if let Some(mode) = &relationship.target_mode {
        event.push_attribute(("TargetMode", mode.as_str()));
    }
    writer.write_event(Event::Empty(event)).map_err(xml_error)
}

pub(super) fn new_relationships_xml(relationships: &[Relationship]) -> AppResult<Vec<u8>> {
    let mut writer = Writer::new(Vec::with_capacity(256 + relationships.len() * 160));
    writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">"
            )
            .as_bytes(),
        )
        .map_err(AppError::from)?;
    for relationship in relationships {
        write_relationship(&mut writer, relationship)?;
    }
    writer
        .get_mut()
        .write_all(b"</Relationships>")
        .map_err(AppError::from)?;
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

fn write_missing_content_type_overrides(
    writer: &mut Writer<Vec<u8>>,
    additions: &[(String, String)],
    emitted: &mut HashSet<String>,
) -> AppResult<()> {
    for (part, content_type) in additions {
        let normalized = part.trim_start_matches('/');
        if !emitted.insert(normalized.to_ascii_lowercase()) {
            continue;
        }
        let part_name = encode_content_type_part_name(normalized)?;
        let mut item = BytesStart::new("Override");
        item.push_attribute(("xmlns", PACKAGE_CONTENT_TYPES_NS));
        item.push_attribute(("PartName", part_name.as_str()));
        item.push_attribute(("ContentType", content_type.as_str()));
        writer.write_event(Event::Empty(item)).map_err(xml_error)?;
    }
    Ok(())
}

pub(super) fn modify_content_types(
    xml: &[u8],
    remove_parts: &[String],
    additions: &[(String, String)],
) -> AppResult<Vec<u8>> {
    let remove = remove_parts
        .iter()
        .map(|part| part.trim_start_matches('/').to_ascii_lowercase())
        .collect::<HashSet<_>>();
    parse_content_types(xml)?;
    let additions_by_part = additions
        .iter()
        .map(|(part, content_type)| {
            (
                part.trim_start_matches('/').to_ascii_lowercase(),
                content_type.as_str(),
            )
        })
        .collect::<HashMap<_, _>>();
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + additions.len() * 140));
    let mut skip_depth = 0_usize;
    let mut found_root = false;
    let mut emitted = HashSet::new();
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        if skip_depth > 0 {
            match event {
                Event::Start(_) => skip_depth += 1,
                Event::End(_) => skip_depth -= 1,
                Event::Eof => {
                    return Err(invalid_presentation("Unexpected end of content types XML"))
                }
                _ => {}
            }
            continue;
        }
        match event {
            Event::Empty(event) if local_name(event.name().as_ref()) == b"Types" => {
                let name = String::from_utf8_lossy(event.name().as_ref()).into_owned();
                writer.write_event(Event::Start(event)).map_err(xml_error)?;
                write_missing_content_type_overrides(&mut writer, additions, &mut emitted)?;
                writer
                    .write_event(Event::End(BytesEnd::new(name)))
                    .map_err(xml_error)?;
                found_root = true;
            }
            Event::Empty(event) if local_name(event.name().as_ref()) == b"Override" => {
                let encoded_part = required_attribute_exact(&event, b"PartName", reader.decoder())?;
                let part = decode_content_type_part_name(&encoded_part)?;
                let folded_part = part.to_ascii_lowercase();
                if let Some(content_type) = additions_by_part.get(&folded_part) {
                    writer
                        .write_event(Event::Empty(replace_attribute(
                            &event,
                            b"ContentType",
                            content_type,
                            reader.decoder(),
                        )?))
                        .map_err(xml_error)?;
                    emitted.insert(folded_part);
                } else if !remove.contains(&folded_part) {
                    writer.write_event(Event::Empty(event)).map_err(xml_error)?;
                }
            }
            Event::Start(event) if local_name(event.name().as_ref()) == b"Override" => {
                let encoded_part = required_attribute_exact(&event, b"PartName", reader.decoder())?;
                let part = decode_content_type_part_name(&encoded_part)?;
                let folded_part = part.to_ascii_lowercase();
                if let Some(content_type) = additions_by_part.get(&folded_part) {
                    writer
                        .write_event(Event::Start(replace_attribute(
                            &event,
                            b"ContentType",
                            content_type,
                            reader.decoder(),
                        )?))
                        .map_err(xml_error)?;
                    emitted.insert(folded_part);
                } else if remove.contains(&folded_part) {
                    skip_depth = 1;
                } else {
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                }
            }
            Event::End(event) if local_name(event.name().as_ref()) == b"Types" => {
                write_missing_content_type_overrides(&mut writer, additions, &mut emitted)?;
                writer.write_event(Event::End(event)).map_err(xml_error)?;
                found_root = true;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof => break,
            event => writer.write_event(event).map_err(xml_error)?,
        }
    }
    if !found_root {
        return Err(invalid_presentation(
            "Content types root element is missing",
        ));
    }
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

pub(super) fn replace_attribute(
    event: &BytesStart<'_>,
    target_name: &[u8],
    replacement: &str,
    decoder: quick_xml::Decoder,
) -> AppResult<BytesStart<'static>> {
    let name = String::from_utf8_lossy(event.name().as_ref()).into_owned();
    let mut output = BytesStart::new(name);
    let mut replaced = false;
    for attribute in event.attributes().with_checks(false) {
        let attribute = attribute.map_err(xml_error)?;
        let key = String::from_utf8_lossy(attribute.key.as_ref()).into_owned();
        if attribute.key.as_ref() == target_name {
            output.push_attribute((key.as_str(), replacement));
            replaced = true;
        } else {
            let value = attribute
                .decoded_and_normalized_value(quick_xml::XmlVersion::default(), decoder)
                .map_err(xml_error)?
                .into_owned();
            output.push_attribute((key.as_str(), value.as_str()));
        }
    }
    if !replaced {
        let key = String::from_utf8_lossy(target_name);
        output.push_attribute((key.as_ref(), replacement));
    }
    Ok(output)
}

pub(super) fn required_attribute(
    event: &BytesStart<'_>,
    name: &[u8],
    decoder: quick_xml::Decoder,
) -> AppResult<String> {
    optional_attribute(event, name, decoder)?.ok_or_else(|| {
        invalid_presentation(format!(
            "Required XML attribute is missing: {}",
            String::from_utf8_lossy(name)
        ))
    })
}

pub(super) fn required_attribute_exact(
    event: &BytesStart<'_>,
    name: &[u8],
    decoder: quick_xml::Decoder,
) -> AppResult<String> {
    for attribute in event.attributes().with_checks(false) {
        let attribute = attribute.map_err(xml_error)?;
        if attribute.key.as_ref() == name {
            return attribute
                .decoded_and_normalized_value(quick_xml::XmlVersion::default(), decoder)
                .map(|value| value.into_owned())
                .map_err(xml_error);
        }
    }
    Err(invalid_presentation(format!(
        "Required XML attribute is missing: {}",
        String::from_utf8_lossy(name)
    )))
}

pub(super) fn optional_attribute_exact(
    event: &BytesStart<'_>,
    name: &[u8],
    decoder: quick_xml::Decoder,
) -> AppResult<Option<String>> {
    for attribute in event.attributes().with_checks(true) {
        let attribute = attribute.map_err(xml_error)?;
        if attribute.key.as_ref() == name {
            return attribute
                .decoded_and_normalized_value(quick_xml::XmlVersion::default(), decoder)
                .map(|value| Some(value.into_owned()))
                .map_err(xml_error);
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modify_content_types_matches_overrides_case_insensitively() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/PPT/Slides/Slide1.XML" ContentType="application/octet-stream"/>
  <Override PartName="/PPT/Media/Image2.EMF" ContentType="image/x-emf"></Override>
</Types>"#;

        let updated = modify_content_types(
            xml,
            &["ppt/media/image2.emf".to_owned()],
            &[
                (
                    "ppt/slides/slide1.xml".to_owned(),
                    SLIDE_CONTENT_TYPE.to_owned(),
                ),
                ("ppt/media/image2.png".to_owned(), "image/png".to_owned()),
            ],
        )
        .unwrap();

        let parsed = parse_content_types(&updated).unwrap();
        assert_eq!(
            parsed.for_part("/PPT/SLIDES/SLIDE1.XML"),
            Some(SLIDE_CONTENT_TYPE)
        );
        assert_eq!(parsed.for_part("ppt/media/image2.EMF"), None);
        assert_eq!(parsed.for_part("/PPT/MEDIA/IMAGE2.PNG"), Some("image/png"));
        // Verify no duplicate override was emitted for slide1.xml.
        let xml_str = std::str::from_utf8(&updated).unwrap();
        assert_eq!(
            xml_str
                .to_ascii_lowercase()
                .matches("ppt/slides/slide1.xml")
                .count(),
            1
        );
    }

    #[test]
    fn modify_relationships_rejects_output_exceeding_xml_limit() {
        let base = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"/>"#
        );
        let long_target = format!("slides/{}.xml", "a".repeat(200));
        let count = (MAX_XML_BYTES / long_target.len()) + 100;
        let additions: Vec<Relationship> = (0..count)
            .map(|i| Relationship {
                id: format!("rId{i}"),
                relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
                target: long_target.clone(),
                target_mode: None,
            })
            .collect();

        let Err(err) = modify_relationships(
            base.as_bytes(),
            &HashSet::new(),
            &HashMap::new(),
            &additions,
        ) else {
            panic!("expected XML limit error");
        };
        assert_eq!(err.code, "invalid-presentation");
        assert!(err.message.contains("16 MiB XML parsing limit"));
    }

    #[test]
    fn modify_content_types_rejects_output_exceeding_xml_limit() {
        let base = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="{PACKAGE_CONTENT_TYPES_NS}"/>"#
        );
        let prefix = "ppt/slides/".to_owned() + &"s".repeat(200);
        let count = (MAX_XML_BYTES / (prefix.len() + SLIDE_CONTENT_TYPE.len())) + 100;
        let additions: Vec<(String, String)> = (0..count)
            .map(|i| (format!("{prefix}_{i}.xml"), SLIDE_CONTENT_TYPE.to_owned()))
            .collect();

        let Err(err) = modify_content_types(base.as_bytes(), &[], &additions) else {
            panic!("expected XML limit error");
        };
        assert_eq!(err.code, "invalid-presentation");
        assert!(err.message.contains("16 MiB XML parsing limit"));
    }
}
