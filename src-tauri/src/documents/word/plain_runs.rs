use super::*;

#[derive(Debug, Default)]
pub(super) struct XmlProbe {
    pub(super) word_ns_stable: bool,
    pub(super) maybe_underline: bool,
    pub(super) maybe_table_border_override: bool,
    pub(super) maybe_vml: bool,
}

impl XmlProbe {
    pub(super) fn needs_dom(&self) -> bool {
        self.word_ns_stable
            && (self.maybe_underline || self.maybe_table_border_override || self.maybe_vml)
    }
}

/// Single-pass zero-DOM XML validator and capability probe.
/// Enforces 100% of `XmlDocument::parse` structural & security invariants
/// (UTF-8, well-formed end tags, DTD ban, depth/event/attribute bounds,
/// attribute entity checks, single root, at most one XML decl) in O(depth)
/// memory, allocating a full `XmlDocument` DOM only when a normalization rule
/// can actually apply.
pub(super) fn validate_and_probe_xml(
    source: &[u8],
    check_underlines: bool,
    check_vml: bool,
) -> AppResult<XmlProbe> {
    if source.len() > MAX_XML_BYTES {
        return Err(limit_error(
            "xml",
            source.len() as u64,
            MAX_XML_BYTES as u64,
        ));
    }
    std::str::from_utf8(source)
        .map_err(|_| invalid_word("Only UTF-8 OOXML parts can be normalized"))?;

    let source = strip_utf8_bom(source);
    if source.starts_with(&UTF8_BOM) {
        return Err(invalid_word(
            "OOXML contains non-whitespace data outside the root element",
        ));
    }
    let mut reader = Reader::from_reader(source);
    reader.config_mut().check_end_names = true;
    let mut buffer = Vec::new();
    let mut depth = 0_usize;
    let mut roots = 0_usize;
    let mut declarations = 0_usize;
    let mut events = 0_usize;

    let mut has_root_word_ns = false;
    let mut word_ns_shadowed = false;
    let mut has_tbl_borders = false;
    let mut has_tc_borders = false;
    let mut has_u = false;
    let mut has_vml = false;

    let validate_start = |start: &BytesStart<'_>,
                          is_root: bool,
                          has_root_word_ns: &mut bool,
                          word_ns_shadowed: &mut bool|
     -> AppResult<()> {
        for (attr_count, attribute) in start.attributes().with_checks(true).enumerate() {
            let attribute = attribute
                .map_err(|error| invalid_word(format!("Invalid OOXML attribute: {error}")))?;
            if attr_count >= MAX_XML_ATTRIBUTES {
                return Err(limit_error(
                    "xml-attributes",
                    (attr_count + 1) as u64,
                    MAX_XML_ATTRIBUTES as u64,
                ));
            }
            let key = std::str::from_utf8(attribute.key.as_ref())
                .map_err(|_| invalid_word("OOXML attribute name is not UTF-8"))?;
            let raw_value = std::str::from_utf8(attribute.value.as_ref())
                .map_err(|_| invalid_word("OOXML attribute value is not UTF-8"))?;
            let value = unescape(raw_value)
                .map_err(|error| invalid_word(format!("Invalid OOXML entity: {error}")))?;
            if key == "xmlns:w" {
                if is_root {
                    *has_root_word_ns = value.as_ref() == WORD_NS;
                }
                if value.as_ref() != WORD_NS {
                    *word_ns_shadowed = true;
                }
            }
        }
        Ok(())
    };

    loop {
        let event = reader
            .read_event_into(&mut buffer)
            .map_err(|error| invalid_word(format!("Invalid WordprocessingML XML: {error}")))?;
        events = events
            .checked_add(1)
            .ok_or_else(|| invalid_word("XML event count overflow"))?;
        if events > MAX_XML_EVENTS {
            return Err(limit_error(
                "xml-events",
                events as u64,
                MAX_XML_EVENTS as u64,
            ));
        }
        match event {
            Event::Start(start) => {
                if depth >= MAX_XML_DEPTH {
                    return Err(limit_error(
                        "xml-depth",
                        (depth + 1) as u64,
                        MAX_XML_DEPTH as u64,
                    ));
                }
                let is_root = depth == 0;
                if is_root {
                    roots += 1;
                }
                validate_start(
                    &start,
                    is_root,
                    &mut has_root_word_ns,
                    &mut word_ns_shadowed,
                )?;
                let name = start.name();
                let name_bytes = name.as_ref();
                if check_underlines && name_bytes == b"w:u" {
                    has_u = true;
                } else if name_bytes == b"w:tblBorders" {
                    has_tbl_borders = true;
                } else if name_bytes == b"w:tcBorders" {
                    has_tc_borders = true;
                } else if check_vml && matches!(name_bytes, b"w:pict" | b"w:object") {
                    has_vml = true;
                }
                depth += 1;
            }
            Event::Empty(start) => {
                let is_root = depth == 0;
                if is_root {
                    roots += 1;
                }
                validate_start(
                    &start,
                    is_root,
                    &mut has_root_word_ns,
                    &mut word_ns_shadowed,
                )?;
                let name = start.name();
                let name_bytes = name.as_ref();
                if check_underlines && name_bytes == b"w:u" {
                    has_u = true;
                } else if name_bytes == b"w:tblBorders" {
                    has_tbl_borders = true;
                } else if name_bytes == b"w:tcBorders" {
                    has_tc_borders = true;
                } else if check_vml && matches!(name_bytes, b"w:pict" | b"w:object") {
                    has_vml = true;
                }
            }
            Event::End(_) => {
                if depth == 0 {
                    return Err(invalid_word("Unexpected XML end element"));
                }
                depth -= 1;
            }
            Event::DocType(_) => {
                return Err(invalid_word("DTD declarations are not allowed in OOXML"))
            }
            Event::Eof => break,
            other => {
                if depth == 0 {
                    match &other {
                        Event::Decl(_) => declarations += 1,
                        Event::Comment(_) | Event::PI(_) => {}
                        _ if raw_event_is_whitespace(&other) => {}
                        _ => {
                            return Err(invalid_word(
                                "OOXML contains non-whitespace data outside the root element",
                            ))
                        }
                    }
                }
            }
        }
        buffer.clear();
    }
    if depth != 0 {
        return Err(invalid_word("Unclosed XML element"));
    }
    if roots != 1 {
        return Err(invalid_word(
            "OOXML part must contain exactly one root element",
        ));
    }
    if declarations > 1 {
        return Err(invalid_word("OOXML contains multiple XML declarations"));
    }
    let word_ns_stable = has_root_word_ns && !word_ns_shadowed;
    Ok(XmlProbe {
        word_ns_stable,
        maybe_underline: has_u,
        maybe_table_border_override: has_tbl_borders && has_tc_borders,
        maybe_vml: has_vml,
    })
}

pub(super) fn normalize_wordprocessing_xml(
    source: &[u8],
    remove_trailing_underline_spaces: bool,
    image_relationship_ids: &HashSet<String>,
    drawing_ids: Option<&mut DrawingIds>,
) -> AppResult<XmlNormalization> {
    let probe = validate_and_probe_xml(
        source,
        remove_trailing_underline_spaces,
        drawing_ids.is_some(),
    )?;
    if !probe.needs_dom() {
        return Ok(XmlNormalization::default());
    }

    let mut document = XmlDocument::parse(source)?;
    if document.root().attribute("xmlns:w") != Some(WORD_NS)
        || !namespace_binding_is_stable(&document, "xmlns:w", WORD_NS)
    {
        return Ok(XmlNormalization::default());
    }
    let has_vml_namespaces = probe.maybe_vml
        && document.root().attribute("xmlns:v") == Some(VML_NS)
        && document.root().attribute("xmlns:o") == Some(OFFICE_NS)
        && document.root().attribute("xmlns:r") == Some(RELATIONSHIPS_NS)
        && namespace_binding_is_stable(&document, "xmlns:v", VML_NS)
        && namespace_binding_is_stable(&document, "xmlns:o", OFFICE_NS)
        && namespace_binding_is_stable(&document, "xmlns:r", RELATIONSHIPS_NS);
    let underline_runs = if remove_trailing_underline_spaces && probe.maybe_underline {
        normalize_underlines(&mut document.nodes)
    } else {
        0
    };
    let tables = if probe.maybe_table_border_override {
        normalize_tables(&mut document.nodes)
    } else {
        0
    };
    let legacy_images = match drawing_ids {
        Some(ids) if has_vml_namespaces => {
            normalize_vml_images(&mut document.nodes, image_relationship_ids, ids)?
        }
        _ => 0,
    };

    if legacy_images == 0 && tables == 0 && underline_runs == 0 {
        return Ok(XmlNormalization::default());
    }
    Ok(XmlNormalization {
        data: Some(document.serialize_validated()?),
        legacy_images,
        tables,
        underline_runs,
    })
}

fn is_word_namespace(namespace: &ResolveResult<'_>) -> bool {
    matches!(
        namespace,
        ResolveResult::Bound(uri)
            if uri.as_ref() == WORD_NS.as_bytes() || uri.as_ref() == WORD_STRICT_NS.as_bytes()
    )
}

fn on_off_disabled(value: &str) -> bool {
    matches!(value, "0" | "false" | "off")
}

pub(super) fn contains_element(source: &[u8], name: &str) -> AppResult<bool> {
    if source.len() > MAX_XML_BYTES {
        return Err(limit_error(
            "xml",
            source.len() as u64,
            MAX_XML_BYTES as u64,
        ));
    }
    std::str::from_utf8(source)
        .map_err(|_| invalid_word("Only UTF-8 OOXML parts can be normalized"))?;

    let local_target = name.rsplit(':').next().unwrap_or(name).as_bytes();
    let source = strip_utf8_bom(source);
    if source.starts_with(&UTF8_BOM) {
        return Err(invalid_word(
            "OOXML contains non-whitespace data outside the root element",
        ));
    }
    let mut reader = NsReader::from_reader(source);
    reader.config_mut().check_end_names = true;
    let mut buffer = Vec::new();
    let mut depth = 0_usize;
    let mut roots = 0_usize;
    let mut declarations = 0_usize;
    let mut events = 0_usize;
    let mut found = false;

    let inspect_start = |reader: &NsReader<&[u8]>,
                         in_word_ns: bool,
                         start: &BytesStart<'_>,
                         found: &mut bool|
     -> AppResult<()> {
        let matches_target = in_word_ns && start.local_name().as_ref() == local_target;
        let mut disabled = false;
        for (attr_count, attribute) in start.attributes().with_checks(true).enumerate() {
            let attribute = attribute
                .map_err(|error| invalid_word(format!("Invalid OOXML attribute: {error}")))?;
            if attr_count >= MAX_XML_ATTRIBUTES {
                return Err(limit_error(
                    "xml-attributes",
                    (attr_count + 1) as u64,
                    MAX_XML_ATTRIBUTES as u64,
                ));
            }
            std::str::from_utf8(attribute.key.as_ref())
                .map_err(|_| invalid_word("OOXML attribute name is not UTF-8"))?;
            let raw_value = std::str::from_utf8(attribute.value.as_ref())
                .map_err(|_| invalid_word("OOXML attribute value is not UTF-8"))?;
            let value = unescape(raw_value)
                .map_err(|error| invalid_word(format!("Invalid OOXML entity: {error}")))?;
            if matches_target {
                let (attr_ns, attr_local) = reader.resolver().resolve_attribute(attribute.key);
                if attr_local.as_ref() == b"val"
                    && (is_word_namespace(&attr_ns) || matches!(attr_ns, ResolveResult::Unbound))
                    && on_off_disabled(value.as_ref())
                {
                    disabled = true;
                }
            }
        }
        if matches_target && !disabled {
            *found = true;
        }
        Ok(())
    };

    loop {
        let (namespace, event) = reader
            .read_resolved_event_into(&mut buffer)
            .map_err(|error| invalid_word(format!("Invalid WordprocessingML XML: {error}")))?;
        let in_word_ns = is_word_namespace(&namespace);
        events = events
            .checked_add(1)
            .ok_or_else(|| invalid_word("XML event count overflow"))?;
        if events > MAX_XML_EVENTS {
            return Err(limit_error(
                "xml-events",
                events as u64,
                MAX_XML_EVENTS as u64,
            ));
        }
        match event {
            Event::Start(start) => {
                if depth >= MAX_XML_DEPTH {
                    return Err(limit_error(
                        "xml-depth",
                        (depth + 1) as u64,
                        MAX_XML_DEPTH as u64,
                    ));
                }
                if depth == 0 {
                    roots += 1;
                }
                inspect_start(&reader, in_word_ns, &start, &mut found)?;
                depth += 1;
            }
            Event::Empty(start) => {
                if depth == 0 {
                    roots += 1;
                }
                inspect_start(&reader, in_word_ns, &start, &mut found)?;
            }
            Event::End(_) => {
                if depth == 0 {
                    return Err(invalid_word("Unexpected XML end element"));
                }
                depth -= 1;
            }
            Event::DocType(_) => {
                return Err(invalid_word("DTD declarations are not allowed in OOXML"))
            }
            Event::Eof => break,
            other => {
                if depth == 0 {
                    match &other {
                        Event::Decl(_) => declarations += 1,
                        Event::Comment(_) | Event::PI(_) => {}
                        _ if raw_event_is_whitespace(&other) => {}
                        _ => {
                            return Err(invalid_word(
                                "OOXML contains non-whitespace data outside the root element",
                            ))
                        }
                    }
                }
            }
        }
        buffer.clear();
    }
    if depth != 0 {
        return Err(invalid_word("Unclosed XML element"));
    }
    if roots != 1 {
        return Err(invalid_word(
            "OOXML part must contain exactly one root element",
        ));
    }
    if declarations > 1 {
        return Err(invalid_word("OOXML contains multiple XML declarations"));
    }
    Ok(found)
}

pub(super) fn namespace_binding_is_stable(
    document: &XmlDocument,
    attribute: &str,
    expected: &str,
) -> bool {
    let mut stable = true;
    document.visit_elements(&mut |element| {
        if element
            .attribute(attribute)
            .is_some_and(|value| value != expected)
        {
            stable = false;
        }
    });
    stable
}

fn normalize_underlines(nodes: &mut [XmlNode]) -> usize {
    let mut removed = 0_usize;
    for node in nodes.iter_mut() {
        let XmlNode::Element(element) = node else {
            continue;
        };
        removed += normalize_underlines(&mut element.children);
        if !element.is("w:p")
            || !element.children.iter().any(
                |child| matches!(child, XmlNode::Element(run) if removable_underlined_run(run)),
            )
            || !paragraph_is_invisible_text_only(element)
        {
            continue;
        }
        for child in &mut element.children {
            let XmlNode::Element(run) = child else {
                continue;
            };
            if !removable_underlined_run(run) {
                continue;
            }
            if let Some(properties) = run.direct_element_mut("w:rPr") {
                properties
                    .children
                    .retain(|node| !matches!(node, XmlNode::Element(el) if el.is("w:u")));
                let properties_empty = properties.attributes.is_empty()
                    && properties
                        .children
                        .iter()
                        .all(|node| matches!(node, XmlNode::Raw(event) if raw_event_is_whitespace(event)));
                if properties_empty {
                    run.children
                        .retain(|node| !matches!(node, XmlNode::Element(el) if el.is("w:rPr")));
                }
                removed += 1;
            }
        }
    }
    removed
}

fn paragraph_is_invisible_text_only(paragraph: &XmlElement) -> bool {
    fn scan(nodes: &[XmlNode], has_text: &mut bool) -> bool {
        for node in nodes {
            let XmlNode::Element(child) = node else {
                continue;
            };
            if matches!(
                child.start.local_name().as_ref(),
                b"oMath" | b"oMathPara" | b"AlternateContent"
            ) {
                return false;
            }
            match child.name() {
                b"w:tab"
                | b"w:br"
                | b"w:cr"
                | b"w:ptab"
                | b"w:drawing"
                | b"w:object"
                | b"w:pict"
                | b"w:fldChar"
                | b"w:fldSimple"
                | b"w:instrText"
                | b"w:delText"
                | b"w:sym"
                | b"w:noBreakHyphen"
                | b"w:softHyphen"
                | b"w:pgNum"
                | b"w:dayShort"
                | b"w:dayLong"
                | b"w:monthShort"
                | b"w:monthLong"
                | b"w:yearShort"
                | b"w:yearLong"
                | b"w:control"
                | b"w:contentPart"
                | b"w:lastRenderedPageBreak"
                | b"w:footnoteReference"
                | b"w:endnoteReference"
                | b"w:commentReference"
                | b"w:footnoteRef"
                | b"w:endnoteRef"
                | b"w:annotationRef"
                | b"w:separator"
                | b"w:continuationSeparator" => return false,
                b"w:rPr" => {
                    if has_visible_run_formatting(child) {
                        return false;
                    }
                }
                b"w:t" => {
                    *has_text = true;
                    if !element_text(child).is_some_and(|value| xml_whitespace_only(&value)) {
                        return false;
                    }
                }
                _ => {}
            }
            if !scan(&child.children, has_text) {
                return false;
            }
        }
        true
    }

    let mut has_text = false;
    scan(&paragraph.children, &mut has_text) && has_text
}

fn has_visible_run_formatting(properties: &XmlElement) -> bool {
    properties.children.iter().any(|child| {
        let XmlNode::Element(element) = child else {
            return false;
        };
        match element.name() {
            b"w:rStyle" => true,
            b"w:highlight" => element.attribute("w:val") != Some("none"),
            b"w:shd" => {
                let val = element.attribute("w:val");
                if val == Some("nil") {
                    return false;
                }
                !(val == Some("clear")
                    && matches!(element.attribute("w:fill"), None | Some("auto"))
                    && matches!(element.attribute("w:color"), None | Some("auto")))
            }
            b"w:bdr" => !matches!(element.attribute("w:val"), Some("nil" | "none")),
            b"w:strike" | b"w:dstrike" => !element.attribute("w:val").is_some_and(on_off_disabled),
            _ => false,
        }
    })
}

fn removable_underlined_run(run: &XmlElement) -> bool {
    if !run.is("w:r") {
        return false;
    }
    let mut has_text = false;
    for child in &run.children {
        match child {
            XmlNode::Element(element) if element.is("w:rPr") => {}
            XmlNode::Element(element) if element.is("w:t") => {
                has_text = true;
                if !element_text(element).is_some_and(|value| xml_whitespace_only(&value)) {
                    return false;
                }
            }
            XmlNode::Element(_) => return false,
            XmlNode::Raw(event) if raw_event_is_whitespace(event) => {}
            XmlNode::Raw(_) => return false,
        }
    }
    if !has_text {
        return false;
    }
    let Some(properties) = run.direct_element("w:rPr") else {
        return false;
    };
    if has_descendant(properties, "w:rPrChange") || has_visible_run_formatting(properties) {
        return false;
    }
    let Some(underline) = properties.direct_element("w:u") else {
        return false;
    };
    !underline
        .attribute("w:val")
        .is_some_and(|value| value == "nil" || value == "none")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    const ALL_FORBIDDEN_TAGS: [&str; 35] = [
        "w:tab",
        "w:br",
        "w:cr",
        "w:ptab",
        "w:drawing",
        "w:object",
        "w:pict",
        "w:fldChar",
        "w:fldSimple",
        "w:instrText",
        "w:delText",
        "w:sym",
        "w:noBreakHyphen",
        "w:softHyphen",
        "w:pgNum",
        "w:dayShort",
        "w:dayLong",
        "w:monthShort",
        "w:monthLong",
        "w:yearShort",
        "w:yearLong",
        "w:control",
        "w:contentPart",
        "w:lastRenderedPageBreak",
        "m:oMath",
        "m:oMathPara",
        "mc:AlternateContent",
        "w:footnoteReference",
        "w:endnoteReference",
        "w:commentReference",
        "w:footnoteRef",
        "w:endnoteRef",
        "w:annotationRef",
        "w:separator",
        "w:continuationSeparator",
    ];

    fn baseline_paragraph_is_invisible_text_only(paragraph: &XmlElement) -> bool {
        if ALL_FORBIDDEN_TAGS
            .iter()
            .any(|name| has_descendant(paragraph, name))
        {
            return false;
        }
        if descendants(paragraph, "w:rPr")
            .into_iter()
            .any(has_visible_run_formatting)
        {
            return false;
        }
        let texts = descendants(paragraph, "w:t");
        !texts.is_empty()
            && texts
                .into_iter()
                .all(|text| element_text(text).is_some_and(|value| xml_whitespace_only(&value)))
    }

    fn baseline_normalize_underlines(nodes: &mut [XmlNode]) -> usize {
        let mut removed = 0_usize;
        for node in nodes.iter_mut() {
            let XmlNode::Element(element) = node else {
                continue;
            };
            removed += baseline_normalize_underlines(&mut element.children);
            if !element.is("w:p") || !baseline_paragraph_is_invisible_text_only(element) {
                continue;
            }
            for child in &mut element.children {
                let XmlNode::Element(run) = child else {
                    continue;
                };
                if !removable_underlined_run(run) {
                    continue;
                }
                if let Some(properties) = run.direct_element_mut("w:rPr") {
                    properties
                        .children
                        .retain(|node| !matches!(node, XmlNode::Element(el) if el.is("w:u")));
                    let properties_empty = properties.attributes.is_empty()
                        && properties.children.iter().all(|node| {
                            matches!(node, XmlNode::Raw(event) if raw_event_is_whitespace(event))
                        });
                    if properties_empty {
                        run.children
                            .retain(|node| !matches!(node, XmlNode::Element(el) if el.is("w:rPr")));
                    }
                    removed += 1;
                }
            }
        }
        removed
    }

    fn parse_paragraph(inner_xml: &str) -> XmlDocument {
        let xml = format!(
            r#"<w:p xmlns:w="{WORD_NS}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">{inner_xml}</w:p>"#
        );
        XmlDocument::parse(xml.as_bytes()).expect("valid paragraph xml")
    }

    fn build_large_docx(normal_paragraphs: usize) -> (Vec<u8>, Vec<u8>) {
        let mut document = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="{WORD_NS}"><w:body>"#
        );
        document.push_str(
            r#"<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#,
        );
        for index in 0..normal_paragraphs {
            document.push_str(&format!(
                r#"<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Paragraph {index} body text with normal content.</w:t></w:r></w:p>"#
            ));
        }
        document.push_str("</w:body></w:document>");
        let xml_bytes = document.into_bytes();

        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let content_types = br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#;
        for (name, data) in [
            ("[Content_Types].xml", content_types.as_slice()),
            ("word/document.xml", xml_bytes.as_slice()),
        ] {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .expect("start zip entry");
            writer.write_all(data).expect("write zip entry");
        }
        let zip_bytes = writer.finish().expect("finish zip").into_inner();
        (zip_bytes, xml_bytes)
    }

    #[test]
    fn paragraph_is_invisible_text_only_rejects_every_forbidden_tag() {
        let baseline_valid = parse_paragraph(r#"<w:r><w:t xml:space="preserve">   </w:t></w:r>"#);
        assert!(paragraph_is_invisible_text_only(baseline_valid.root()));

        for tag in ALL_FORBIDDEN_TAGS {
            let depth_one = parse_paragraph(&format!(
                r#"<{tag}/><w:r><w:t xml:space="preserve">   </w:t></w:r>"#
            ));
            assert!(
                !paragraph_is_invisible_text_only(depth_one.root()),
                "expected depth-1 forbidden tag {tag} to be rejected"
            );

            let depth_two = parse_paragraph(&format!(
                r#"<w:r><{tag}/><w:t xml:space="preserve">   </w:t></w:r>"#
            ));
            assert!(
                !paragraph_is_invisible_text_only(depth_two.root()),
                "expected depth-2 forbidden tag {tag} to be rejected"
            );
        }
    }

    #[test]
    fn paragraph_is_invisible_text_only_rejects_visible_formatting_and_empty_text() {
        let cases = [
            (
                "rStyle",
                r#"<w:r><w:rPr><w:rStyle w:val="Emphasis"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>"#,
            ),
            (
                "highlight",
                r#"<w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>"#,
            ),
            (
                "shd",
                r#"<w:r><w:rPr><w:shd w:val="clear" w:fill="FFFF00"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>"#,
            ),
            (
                "bdr",
                r#"<w:r><w:rPr><w:bdr w:val="single"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>"#,
            ),
            (
                "strike",
                r#"<w:r><w:rPr><w:strike/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>"#,
            ),
            (
                "dstrike",
                r#"<w:r><w:rPr><w:dstrike w:val="true"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>"#,
            ),
            (
                "nested rPr inside hyperlink",
                r#"<w:hyperlink><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r></w:hyperlink>"#,
            ),
            (
                "nested rPr inside ins",
                r#"<w:ins><w:r><w:rPr><w:strike/></w:rPr><w:t xml:space="preserve"> </w:t></w:r></w:ins>"#,
            ),
            ("non-whitespace text", r#"<w:r><w:t>visible</w:t></w:r>"#),
            (
                "no w:t elements",
                r#"<w:r><w:rPr><w:u w:val="single"/></w:rPr></w:r>"#,
            ),
        ];

        for (label, inner) in cases {
            let doc = parse_paragraph(inner);
            assert!(
                !paragraph_is_invisible_text_only(doc.root()),
                "expected case '{label}' to return false"
            );
            assert_eq!(
                paragraph_is_invisible_text_only(doc.root()),
                baseline_paragraph_is_invisible_text_only(doc.root()),
                "mismatch with baseline for case '{label}'"
            );
        }

        // Disabled/invisible run formatting with whitespace-only text still returns true.
        let benign = parse_paragraph(
            r#"<w:r><w:rPr><w:highlight w:val="none"/><w:shd w:val="nil"/><w:bdr w:val="none"/><w:strike w:val="0"/><w:dstrike w:val="false"/><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r>"#,
        );
        assert!(paragraph_is_invisible_text_only(benign.root()));
    }

    #[test]
    fn normalize_underlines_matches_reference_output_byte_for_byte() {
        let xml = format!(
            r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body>
<w:p><w:r><w:t>Normal text</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/><w:u w:val="single"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r><w:r><w:rPr><w:u w:val="double"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r><w:r><w:tab/></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r><w:hyperlink><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r></w:hyperlink></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>Keep underline</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>"#
        );

        let mut optimized_doc = XmlDocument::parse(xml.as_bytes()).expect("valid fixture xml");
        let mut baseline_doc = XmlDocument::parse(xml.as_bytes()).expect("valid fixture xml");

        let optimized_removed = normalize_underlines(&mut optimized_doc.nodes);
        let baseline_removed = baseline_normalize_underlines(&mut baseline_doc.nodes);

        assert_eq!(optimized_removed, baseline_removed);
        assert_eq!(optimized_removed, 4);
        assert_eq!(
            optimized_doc.serialize().expect("serialize optimized"),
            baseline_doc.serialize().expect("serialize baseline")
        );
    }

    #[test]
    #[ignore = "release A/B latency benchmark; run with cargo test --release -- --ignored --nocapture"]
    fn normalize_underlines_release_ab_benchmark() {
        let (docx_bytes, xml_bytes) = build_large_docx(1_999);
        let normalized_pkg = normalize_package(docx_bytes).expect("normalize_package succeeds");
        assert_eq!(normalized_pkg.removed_underline_run_count, 1);

        let trials = 15_usize;
        let mut baseline_ns = Vec::with_capacity(trials);
        let mut optimized_ns = Vec::with_capacity(trials);
        let mut expected_output: Option<Vec<u8>> = None;

        for trial in 0..trials {
            let run_baseline = || -> (u128, Vec<u8>, usize) {
                let start = Instant::now();
                let mut doc = XmlDocument::parse(&xml_bytes).expect("parse xml");
                let removed = baseline_normalize_underlines(&mut doc.nodes);
                let out = doc.serialize_validated().expect("serialize xml").0;
                (start.elapsed().as_nanos(), out, removed)
            };
            let run_optimized = || -> (u128, Vec<u8>, usize) {
                let start = Instant::now();
                let mut doc = XmlDocument::parse(&xml_bytes).expect("parse xml");
                let removed = normalize_underlines(&mut doc.nodes);
                let out = doc.serialize_validated().expect("serialize xml").0;
                (start.elapsed().as_nanos(), out, removed)
            };

            let ((b_ns, b_out, b_rem), (o_ns, o_out, o_rem)) = if trial % 2 == 0 {
                (run_baseline(), run_optimized())
            } else {
                let o = run_optimized();
                let b = run_baseline();
                (b, o)
            };

            assert_eq!(o_rem, 1);
            assert_eq!(b_rem, o_rem);
            assert_eq!(b_out, o_out);
            if let Some(ref prev) = expected_output {
                assert_eq!(prev, &o_out);
            } else {
                expected_output = Some(o_out);
            }
            baseline_ns.push(b_ns);
            optimized_ns.push(o_ns);
        }

        baseline_ns.sort_unstable();
        optimized_ns.sort_unstable();
        let median_idx = trials / 2;
        let p95_idx = (trials * 95) / 100;
        let base_med_ms = baseline_ns[median_idx] as f64 / 1_000_000.0;
        let opt_med_ms = optimized_ns[median_idx] as f64 / 1_000_000.0;
        let base_p95_ms = baseline_ns[p95_idx] as f64 / 1_000_000.0;
        let opt_p95_ms = optimized_ns[p95_idx] as f64 / 1_000_000.0;
        let reduction_pct = (base_med_ms - opt_med_ms) / base_med_ms * 100.0;
        let p95_reduction_pct = (base_p95_ms - opt_p95_ms) / base_p95_ms * 100.0;

        eprintln!(
            "A/B benchmark ({trials} trials, 2000 paragraphs): baseline median={base_med_ms:.3}ms p95={base_p95_ms:.3}ms | optimized median={opt_med_ms:.3}ms p95={opt_p95_ms:.3}ms | median reduction={reduction_pct:.2}% p95 reduction={p95_reduction_pct:.2}%"
        );
        assert!(
            reduction_pct >= 15.0,
            "expected at least 15% median latency reduction, got {reduction_pct:.2}% (baseline {base_med_ms:.3}ms -> optimized {opt_med_ms:.3}ms)"
        );
    }

    #[test]
    fn paragraph_is_invisible_text_only_rejects_math_and_compat_with_custom_or_default_ns() {
        let cases = [
            (
                "custom prefix omml:oMath",
                format!(
                    r#"<w:p xmlns:w="{WORD_NS}" xmlns:omml="http://schemas.openxmlformats.org/officeDocument/2006/math"><omml:oMath><omml:r><omml:t>x</omml:t></omml:r></omml:oMath><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#
                ),
            ),
            (
                "custom prefix omml:oMathPara",
                format!(
                    r#"<w:p xmlns:w="{WORD_NS}" xmlns:omml="http://schemas.openxmlformats.org/officeDocument/2006/math"><omml:oMathPara><omml:oMath><omml:r><omml:t>y</omml:t></omml:r></omml:oMath></omml:oMathPara><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#
                ),
            ),
            (
                "custom prefix mce:AlternateContent",
                format!(
                    r#"<w:p xmlns:w="{WORD_NS}" xmlns:mce="http://schemas.openxmlformats.org/markup-compatibility/2006"><mce:AlternateContent><mce:Choice Requires="wps"/><mce:Fallback/></mce:AlternateContent><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#
                ),
            ),
            (
                "default namespace oMath",
                format!(
                    r#"<w:p xmlns:w="{WORD_NS}"><oMath xmlns="http://schemas.openxmlformats.org/officeDocument/2006/math"><r><t>z</t></r></oMath><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#
                ),
            ),
            (
                "nested omml:oMath inside w:hyperlink",
                format!(
                    r#"<w:p xmlns:w="{WORD_NS}" xmlns:omml="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:hyperlink><omml:oMath><omml:r><omml:t>x</omml:t></omml:r></omml:oMath></w:hyperlink><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#
                ),
            ),
            (
                "nested mce:AlternateContent inside w:r",
                format!(
                    r#"<w:p xmlns:w="{WORD_NS}" xmlns:mce="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:r><mce:AlternateContent><mce:Choice Requires="wps"/><mce:Fallback/></mce:AlternateContent><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>"#
                ),
            ),
        ];

        for (label, xml) in cases {
            let doc = XmlDocument::parse(xml.as_bytes()).expect("valid paragraph xml");
            assert!(
                !paragraph_is_invisible_text_only(doc.root()),
                "expected case '{label}' to return false"
            );
        }
    }

    #[test]
    fn normalize_underlines_preserves_blank_underline_with_custom_math_and_compat_prefixes() {
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:omml="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:mce="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><omml:oMath><omml:r><omml:t>x+1</omml:t></omml:r></omml:oMath><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><omml:oMathPara><omml:oMath><omml:r><omml:t>y=2</omml:t></omml:r></omml:oMath></omml:oMathPara><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><mce:AlternateContent><mce:Choice Requires="wps"/><mce:Fallback/></mce:AlternateContent><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><oMath xmlns="http://schemas.openxmlformats.org/officeDocument/2006/math"><r><t>z</t></r></oMath><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
</w:body></w:document>"#
        );

        let mut doc = XmlDocument::parse(xml.as_bytes()).expect("valid document xml");
        let removed = normalize_underlines(&mut doc.nodes);
        assert_eq!(removed, 0);

        let serialized = String::from_utf8(doc.serialize().expect("serialize xml")).expect("utf8");
        assert_eq!(serialized.matches(r#"<w:u w:val="single"/>"#).count(), 4);
    }
}
