use super::*;

pub(super) fn is_internal_target_mode(mode: Option<&str>) -> bool {
    match mode {
        None => true,
        Some(value) => value.eq_ignore_ascii_case("internal"),
    }
}

pub(super) fn is_external_target_mode(mode: Option<&str>) -> bool {
    mode.is_some_and(|value| value.eq_ignore_ascii_case("external"))
}

pub(super) fn slide_order(package: &Package<'_>) -> AppResult<Vec<String>> {
    let refs = parse_slide_refs(package.part(PRESENTATION_PART)?)?.refs;
    if refs.len() > MAX_SLIDES {
        return Err(invalid_presentation(format!(
            "Presentation contains more than {MAX_SLIDES} slides"
        )));
    }
    let relationships = parse_relationships(package.part(PRESENTATION_RELS_PART)?)?;
    let by_id = relationships
        .iter()
        .map(|relationship| (relationship.id.as_str(), relationship))
        .collect::<HashMap<_, _>>();
    let mut seen = HashSet::new();
    refs.iter()
        .map(|slide| {
            let relationship = by_id.get(slide.relationship_id.as_str()).ok_or_else(|| {
                invalid_presentation(format!(
                    "Slide relationship is missing: {}",
                    slide.relationship_id
                ))
            })?;
            if !is_slide_relationship(&relationship.relationship_type)
                || !is_internal_target_mode(relationship.target_mode.as_deref())
            {
                return Err(invalid_presentation(format!(
                    "Invalid slide relationship: {}",
                    relationship.id
                )));
            }
            let target = resolve_relationship_target(PRESENTATION_PART, &relationship.target)?;
            if !seen.insert(target.clone()) {
                return Err(invalid_presentation(format!(
                    "Multiple slide IDs reference the same part: {target}"
                )));
            }
            package.part(&target)?;
            Ok(target)
        })
        .collect()
}

pub(super) fn parse_slide_refs(xml: &[u8]) -> AppResult<SlideList> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut refs = Vec::new();
    let mut slide_ids = HashSet::new();
    let mut relationship_ids = HashSet::new();
    let mut depth = 0_usize;
    let mut list_name = None;
    let mut end_offset = None;
    let mut open_slide = None;
    for _ in 0..MAX_XML_EVENTS {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    PRESENTATION_NS,
                );
                if depth == 1 && in_presentation_ns && tag.local_name().as_ref() == b"sldIdLst" {
                    if list_name.is_some() {
                        return Err(invalid_presentation("Duplicate presentation slide list"));
                    }
                    if !is_start {
                        return Err(invalid_presentation("Presentation slide list is empty"));
                    }
                    list_name = Some(
                        reader
                            .decoder()
                            .decode(tag.name().as_ref())
                            .map_err(xml_error)?
                            .into_owned(),
                    );
                } else if depth == 2
                    && list_name.is_some()
                    && end_offset.is_none()
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldId"
                {
                    let id = required_attribute_exact(tag, b"id", reader.decoder())?
                        .parse::<u32>()
                        .map_err(|_| invalid_presentation("Slide ID is not an unsigned integer"))?;
                    let mut relationship_id = None;
                    for attribute in tag.attributes() {
                        let attribute = attribute.map_err(xml_error)?;
                        let (namespace, local) = reader.resolver().resolve_attribute(attribute.key);
                        if local.as_ref() == b"id"
                            && bound_namespace(namespace, OFFICE_RELATIONSHIPS_NS)
                        {
                            if relationship_id.is_some() {
                                return Err(invalid_presentation(
                                    "Duplicate slide relationship attribute",
                                ));
                            }
                            relationship_id = Some(
                                attribute
                                    .decoded_and_normalized_value(
                                        quick_xml::XmlVersion::default(),
                                        reader.decoder(),
                                    )
                                    .map_err(xml_error)?
                                    .into_owned(),
                            );
                        }
                    }
                    let relationship_id = relationship_id
                        .ok_or_else(|| invalid_presentation("Slide relationship ID is missing"))?;
                    if !slide_ids.insert(id) || !relationship_ids.insert(relationship_id.clone()) {
                        return Err(invalid_presentation(
                            "Duplicate presentation slide ID or relationship ID",
                        ));
                    }
                    refs.push(SlideRef {
                        id,
                        relationship_id,
                        span: start..reader.buffer_position() as usize,
                    });
                    if is_start {
                        open_slide = Some(refs.len() - 1);
                    }
                }
                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation(
                            "Presentation XML depth limit exceeded",
                        ));
                    }
                }
            }
            Event::End(_) => {
                if depth == 3 {
                    if let Some(index) = open_slide.take() {
                        refs[index].span.end = reader.buffer_position() as usize;
                    }
                } else if depth == 2 && list_name.is_some() && end_offset.is_none() {
                    end_offset = Some(start);
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in presentation XML")
                })?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                let list_name = list_name
                    .ok_or_else(|| invalid_presentation("Presentation slide list is missing"))?;
                let child_name = list_name.rsplit_once(':').map_or_else(
                    || "sldId".to_owned(),
                    |(prefix, _)| format!("{prefix}:sldId"),
                );
                let end_offset = end_offset
                    .ok_or_else(|| invalid_presentation("Presentation slide list is unclosed"))?;
                return Ok(SlideList {
                    refs,
                    child_name,
                    end_offset,
                });
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

fn bound_namespace(namespace: ResolveResult<'_>, expected: &str) -> bool {
    matches!(namespace, ResolveResult::Bound(namespace) if namespace.as_ref() == expected.as_bytes())
}

pub(super) fn parse_relationships(xml: &[u8]) -> AppResult<Vec<Relationship>> {
    ensure_xml_limit(xml)?;
    validate_opc_list_xml(
        xml,
        b"Relationships",
        &[b"Relationship"],
        PACKAGE_RELATIONSHIPS_NS,
    )?;
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut relationships = Vec::new();
    let mut ids = HashSet::new();
    loop {
        match reader.read_event().map_err(xml_error)? {
            Event::Empty(event) | Event::Start(event)
                if local_name(event.name().as_ref()) == b"Relationship" =>
            {
                let id = required_attribute_exact(&event, b"Id", reader.decoder())?;
                if !ids.insert(id.clone()) {
                    return Err(invalid_presentation(format!(
                        "Duplicate relationship ID: {id}"
                    )));
                }
                relationships.push(Relationship {
                    id,
                    relationship_type: required_attribute_exact(&event, b"Type", reader.decoder())?,
                    target: required_attribute_exact(&event, b"Target", reader.decoder())?,
                    target_mode: optional_attribute_exact(&event, b"TargetMode", reader.decoder())?,
                });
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
    Ok(relationships)
}

pub(super) fn parse_content_types(xml: &[u8]) -> AppResult<ContentTypes> {
    ensure_xml_limit(xml)?;
    validate_opc_list_xml(
        xml,
        b"Types",
        &[b"Default", b"Override"],
        PACKAGE_CONTENT_TYPES_NS,
    )?;
    let mut reader = Reader::from_reader(xml);
    let mut result = ContentTypes::default();
    loop {
        match reader.read_event().map_err(xml_error)? {
            Event::Empty(event) | Event::Start(event)
                if local_name(event.name().as_ref()) == b"Default" =>
            {
                let extension = required_attribute_exact(&event, b"Extension", reader.decoder())?
                    .to_ascii_lowercase();
                let content_type =
                    required_attribute_exact(&event, b"ContentType", reader.decoder())?;
                if result
                    .defaults
                    .insert(extension.clone(), content_type)
                    .is_some()
                {
                    return Err(invalid_presentation(format!(
                        "Duplicate content type default: {extension}"
                    )));
                }
            }
            Event::Empty(event) | Event::Start(event)
                if local_name(event.name().as_ref()) == b"Override" =>
            {
                let encoded_part = required_attribute_exact(&event, b"PartName", reader.decoder())?;
                let part = decode_content_type_part_name(&encoded_part)?;
                let content_type =
                    required_attribute_exact(&event, b"ContentType", reader.decoder())?;
                if result
                    .overrides
                    .insert(part.clone(), content_type)
                    .is_some()
                {
                    return Err(invalid_presentation(format!(
                        "Duplicate content type override: {part}"
                    )));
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
    Ok(result)
}
