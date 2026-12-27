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
        if !element.is("w:p") || !paragraph_is_invisible_text_only(element) {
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
    const FORBIDDEN: [&str; 35] = [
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
    if FORBIDDEN.iter().any(|name| has_descendant(paragraph, name)) {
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
