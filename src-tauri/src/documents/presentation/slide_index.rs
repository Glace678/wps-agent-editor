use super::*;

pub(super) fn slide_order(package: &Package<'_>) -> AppResult<Vec<String>> {
    let presentation_part = package.presentation_part();
    let refs = parse_slide_refs(package.part(presentation_part)?)?.refs;
    if refs.len() > MAX_SLIDES {
        return Err(invalid_presentation(format!(
            "Presentation contains more than {MAX_SLIDES} slides"
        )));
    }
    let relationships = parse_relationships(package.part(package.presentation_rels_part())?)?;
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
                || !is_internal_target_mode(relationship.target_mode.as_deref())?
            {
                return Err(invalid_presentation(format!(
                    "Invalid slide relationship: {}",
                    relationship.id
                )));
            }
            let target = resolve_relationship_target(presentation_part, &relationship.target)?;
            if !seen.insert(target.to_ascii_lowercase()) {
                return Err(invalid_presentation(format!(
                    "Multiple slide IDs reference the same part: {target}"
                )));
            }
            if !package.contains(&target) {
                return Err(invalid_presentation(format!(
                    "OOXML part is missing: {target}"
                )));
            }
            Ok(target)
        })
        .collect()
}

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

pub(super) fn utf8_bom_len(xml: &[u8]) -> usize {
    if xml.starts_with(UTF8_BOM) {
        UTF8_BOM.len()
    } else {
        0
    }
}

pub(super) fn ns_reader_with_base_offset(xml: &[u8]) -> (NsReader<&[u8]>, usize) {
    let base_offset = utf8_bom_len(xml);
    (NsReader::from_reader(&xml[base_offset..]), base_offset)
}

pub(super) fn parse_slide_refs(xml: &[u8]) -> AppResult<SlideList> {
    ensure_xml_limit(xml)?;
    let (mut reader, base_offset) = ns_reader_with_base_offset(xml);
    let mut refs = Vec::new();
    let mut slide_ids = HashSet::new();
    let mut relationship_ids = HashSet::new();
    let mut depth = 0_usize;
    let mut list_name = None;
    let mut end_offset = None;
    let mut open_slide = None;
    for _ in 0..MAX_XML_EVENTS {
        let start = base_offset + reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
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
                            && bound_namespace_matches(namespace, is_office_relationships_namespace)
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
                        span: start..(base_offset + reader.buffer_position() as usize),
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
                        refs[index].span.end = base_offset + reader.buffer_position() as usize;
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

pub(super) const DEFAULT_SLIDE_CX: u32 = 9_144_000;
pub(super) const DEFAULT_SLIDE_CY: u32 = 6_858_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct SlideSize {
    pub(super) cx: u32,
    pub(super) cy: u32,
}

impl Default for SlideSize {
    fn default() -> Self {
        Self {
            cx: DEFAULT_SLIDE_CX,
            cy: DEFAULT_SLIDE_CY,
        }
    }
}

pub(super) fn parse_slide_size(xml: &[u8]) -> AppResult<SlideSize> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 1 && in_presentation_ns && tag.local_name().as_ref() == b"sldSz" {
                    let cx = optional_attribute_exact(tag, b"cx", reader.decoder())?
                        .and_then(|raw| raw.parse::<u32>().ok())
                        .filter(|&value| value > 0)
                        .unwrap_or(DEFAULT_SLIDE_CX);
                    let cy = optional_attribute_exact(tag, b"cy", reader.decoder())?
                        .and_then(|raw| raw.parse::<u32>().ok())
                        .filter(|&value| value > 0)
                        .unwrap_or(DEFAULT_SLIDE_CY);
                    return Ok(SlideSize { cx, cy });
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
                depth = depth.saturating_sub(1);
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof => return Ok(SlideSize::default()),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

pub(super) fn bound_namespace(namespace: ResolveResult<'_>, expected: &str) -> bool {
    matches!(namespace, ResolveResult::Bound(namespace) if namespace.as_ref() == expected.as_bytes())
}

pub(super) fn bound_namespace_matches(
    namespace: ResolveResult<'_>,
    predicate: impl Fn(&str) -> bool,
) -> bool {
    matches!(
        namespace,
        ResolveResult::Bound(namespace)
            if std::str::from_utf8(namespace.as_ref()).is_ok_and(&predicate)
    )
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
    let mut seen_overrides = HashSet::new();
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
                if !seen_overrides.insert(part.to_ascii_lowercase())
                    || result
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

#[cfg(test)]
mod tests {
    use super::*;

    fn build_minimal_pptx(slide_rel_attr: &str) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let entries: [(&str, String); 5] = [
            (
                CONTENT_TYPES_PART,
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/></Types>"
                ),
            ),
            (
                "_rels/.rels",
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
                ),
            ),
            (
                PRESENTATION_PART,
                format!(
                    "<p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
                ),
            ),
            (
                PRESENTATION_RELS_PART,
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"{slide_rel_attr}/></Relationships>"
                ),
            ),
            (
                "ppt/slides/slide1.xml",
                format!(
                    "<p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
                ),
            ),
        ];
        for (name, content) in entries {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn slide_order_accepts_explicit_internal_target_mode() {
        for attr in [
            " TargetMode=\"Internal\"",
            " TargetMode=\"internal\"",
            " TargetMode=\"INTERNAL\"",
        ] {
            let pptx = build_minimal_pptx(attr);
            let package = Package::open(&pptx).unwrap();
            let slides = slide_order(&package).unwrap();
            assert_eq!(slides, vec!["ppt/slides/slide1.xml".to_owned()]);
        }
    }

    #[test]
    fn slide_order_rejects_external_and_invalid_target_mode() {
        for attr in [" TargetMode=\"External\"", " TargetMode=\"Bogus\""] {
            let pptx = build_minimal_pptx(attr);
            let package = Package::open(&pptx).unwrap();
            assert!(
                slide_order(&package).is_err(),
                "expected error for slide relationship with{attr}"
            );
        }
    }

    #[test]
    fn strict_ooxml_slide_order_and_namespace_helpers_succeed() {
        assert!(is_presentation_namespace(PRESENTATION_NS));
        assert!(is_presentation_namespace(STRICT_PRESENTATION_NS));
        assert!(is_drawing_namespace(DRAWING_NS));
        assert!(is_drawing_namespace(STRICT_DRAWING_NS));
        assert!(is_office_relationships_namespace(OFFICE_RELATIONSHIPS_NS));
        assert!(is_office_relationships_namespace(
            STRICT_OFFICE_RELATIONSHIPS_NS
        ));

        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let entries: [(&str, String); 6] = [
            (
                CONTENT_TYPES_PART,
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/slides/slide2.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/></Types>"
                ),
            ),
            (
                PACKAGE_RELS_PART,
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
                ),
            ),
            (
                PRESENTATION_PART,
                format!(
                    "<p:presentation xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst></p:presentation>"
                ),
            ),
            (
                PRESENTATION_RELS_PART,
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId2\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide2.xml\"/></Relationships>"
                ),
            ),
            (
                "ppt/slides/slide1.xml",
                format!(
                    "<p:sld xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
                ),
            ),
            (
                "ppt/slides/slide2.xml",
                format!(
                    "<p:sld xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
                ),
            ),
        ];
        for (name, content) in entries {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }
        let pptx = writer.finish().unwrap().into_inner();

        let package = Package::open(&pptx).unwrap();
        let slides = slide_order(&package).unwrap();
        assert_eq!(
            slides,
            vec![
                "ppt/slides/slide1.xml".to_owned(),
                "ppt/slides/slide2.xml".to_owned()
            ]
        );
    }

    #[test]
    fn strict_ooxml_rejects_missing_and_duplicate_slide_list() {
        let missing_list = format!(
            "<p:presentation xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"/>"
        );
        let err = parse_slide_refs(missing_list.as_bytes()).unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert_eq!(err.message, "Presentation slide list is missing");

        let duplicate_list = format!(
            "<p:presentation xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst><p:sldIdLst><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst></p:presentation>"
        );
        let err = parse_slide_refs(duplicate_list.as_bytes()).unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert_eq!(err.message, "Duplicate presentation slide list");
    }

    #[test]
    fn slide_order_keeps_twenty_slides_uninflated_and_checks_existence() {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        let mut ct_overrides = String::new();
        let mut sld_ids = String::new();
        let mut rels = String::new();
        for index in 1..=20 {
            ct_overrides.push_str(&format!(
                "<Override PartName=\"/ppt/slides/slide{index}.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>"
            ));
            sld_ids.push_str(&format!(
                "<p:sldId id=\"{}\" r:id=\"rId{index}\"/>",
                255 + index
            ));
            rels.push_str(&format!(
                "<Relationship Id=\"rId{index}\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide{index}.xml\"/>"
            ));
        }

        let content_types = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>{ct_overrides}</Types>"
        );
        let presentation_xml = format!(
            "<p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst>{sld_ids}</p:sldIdLst></p:presentation>"
        );
        let presentation_rels =
            format!("<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{rels}</Relationships>");

        for (name, content) in [
            (CONTENT_TYPES_PART, content_types.as_bytes()),
            (PRESENTATION_PART, presentation_xml.as_bytes()),
            (PRESENTATION_RELS_PART, presentation_rels.as_bytes()),
        ] {
            writer.start_file(name, opts).unwrap();
            writer.write_all(content).unwrap();
        }
        let slide_xml = format!(
            "<p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
        );
        for index in 1..=20 {
            writer
                .start_file(format!("ppt/slides/slide{index}.xml"), opts)
                .unwrap();
            writer.write_all(slide_xml.as_bytes()).unwrap();
        }
        let pptx = writer.finish().unwrap().into_inner();

        let package = Package::open(&pptx).unwrap();
        let order = slide_order(&package).unwrap();
        assert_eq!(order.len(), 20);
        for slide in &order {
            assert!(
                !package.is_inflated(slide),
                "slide_order must not inflate {slide}"
            );
        }

        // Removing one slide makes slide_order report the exact missing-part error.
        let mut missing_pkg = package;
        missing_pkg.remove_part("ppt/slides/slide20.xml");
        let err = slide_order(&missing_pkg).unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert_eq!(err.message, "OOXML part is missing: ppt/slides/slide20.xml");
    }

    #[test]
    fn slide_order_rejects_case_variant_duplicate_slide_targets() {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let content_types = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/></Types>"
        );
        let presentation_xml = format!(
            "<p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst></p:presentation>"
        );
        let presentation_rels = format!(
            "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId2\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/Slide1.xml\"/></Relationships>"
        );
        let slide_xml = format!(
            "<p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
        );
        for (name, bytes) in [
            (CONTENT_TYPES_PART, content_types.as_bytes()),
            (PRESENTATION_PART, presentation_xml.as_bytes()),
            (PRESENTATION_RELS_PART, presentation_rels.as_bytes()),
            ("ppt/slides/slide1.xml", slide_xml.as_bytes()),
        ] {
            writer.start_file(name, opts).unwrap();
            writer.write_all(bytes).unwrap();
        }
        let pptx = writer.finish().unwrap().into_inner();
        let package = Package::open(&pptx).unwrap();
        let err = slide_order(&package).unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert!(err
            .message
            .contains("Multiple slide IDs reference the same part"));
    }

    #[test]
    fn parse_content_types_rejects_case_variant_duplicate_overrides() {
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="{PACKAGE_CONTENT_TYPES_NS}">
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="{SLIDE_CONTENT_TYPE}"/>
  <Override PartName="/ppt/slides/Slide1.xml" ContentType="{SLIDE_CONTENT_TYPE}"/>
</Types>"#
        );
        let err = parse_content_types(xml.as_bytes()).unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert!(err.message.contains("Duplicate content type override"));
    }

    #[test]
    fn utf8_bom_len_handles_empty_short_plain_and_bom_slices() {
        assert_eq!(utf8_bom_len(b""), 0);
        assert_eq!(utf8_bom_len(&[0xEF, 0xBB]), 0);
        assert_eq!(utf8_bom_len(b"<?xml version=\"1.0\"?>"), 0);
        assert_eq!(utf8_bom_len(&[0xEF, 0xBB, 0xBF]), 3);
        assert_eq!(utf8_bom_len("\u{FEFF}<p:presentation/>".as_bytes()), 3);
    }

    #[test]
    fn parse_slide_refs_with_utf8_bom_returns_exact_byte_spans() {
        let slide1 = r#"<p:sldId id="256" r:id="rId1"/>"#;
        let slide2 = r#"<p:sldId id="257" r:id="rId2"></p:sldId>"#;
        let xml = format!(
            "\u{FEFF}<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst>{slide1}{slide2}</p:sldIdLst></p:presentation>"
        );
        let bytes = xml.as_bytes();
        assert!(bytes.starts_with(&[0xEF, 0xBB, 0xBF]));

        let list = parse_slide_refs(bytes).unwrap();
        assert_eq!(list.refs.len(), 2);
        assert_eq!(&bytes[list.refs[0].span.clone()], slide1.as_bytes());
        assert_eq!(&bytes[list.refs[1].span.clone()], slide2.as_bytes());
        assert!(
            bytes[list.end_offset..].starts_with(b"</p:sldIdLst>"),
            "expected end_offset to point at </p:sldIdLst>, got: {:?}",
            String::from_utf8_lossy(&bytes[list.end_offset..])
        );
    }
}
