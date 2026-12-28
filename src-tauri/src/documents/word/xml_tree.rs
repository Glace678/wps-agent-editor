use super::*;

pub(super) fn append_xml_node(roots: &mut Vec<XmlNode>, stack: &mut [XmlElement], node: XmlNode) {
    if let Some(parent) = stack.last_mut() {
        parent.children.push(node);
    } else {
        roots.push(node);
    }
}

pub(super) fn parse_attributes(start: &BytesStart<'_>) -> AppResult<Vec<(String, String)>> {
    let mut attributes = Vec::new();
    for attribute in start.attributes().with_checks(true) {
        let attribute =
            attribute.map_err(|error| invalid_word(format!("Invalid OOXML attribute: {error}")))?;
        if attributes.len() >= MAX_XML_ATTRIBUTES {
            return Err(limit_error(
                "xml-attributes",
                (attributes.len() + 1) as u64,
                MAX_XML_ATTRIBUTES as u64,
            ));
        }
        let key = std::str::from_utf8(attribute.key.as_ref())
            .map_err(|_| invalid_word("OOXML attribute name is not UTF-8"))?
            .to_owned();
        let raw_value = std::str::from_utf8(attribute.value.as_ref())
            .map_err(|_| invalid_word("OOXML attribute value is not UTF-8"))?;
        let value = unescape(raw_value)
            .map_err(|error| invalid_word(format!("Invalid OOXML entity: {error}")))?
            .into_owned();
        attributes.push((key, value));
    }
    Ok(attributes)
}

pub(super) fn attributes_allowed(element: &XmlElement, allowed: &[&str]) -> bool {
    element
        .attributes
        .iter()
        .all(|(name, _)| name.starts_with("xmlns") || allowed.iter().any(|allowed| name == allowed))
}

pub(super) fn only_element_and_whitespace(children: &[XmlNode], name: &str) -> bool {
    let mut count = 0_usize;
    for child in children {
        match child {
            XmlNode::Element(element) if element.is(name) => count += 1,
            XmlNode::Element(_) => return false,
            XmlNode::Raw(event) if raw_event_is_whitespace(event) => {}
            XmlNode::Raw(_) => return false,
        }
    }
    count == 1
}

pub(super) fn nonempty_element(name: &str, children: Vec<XmlNode>) -> XmlElement {
    XmlElement {
        start: BytesStart::new(name).into_owned(),
        end: Some(BytesEnd::new(name).into_owned()),
        attributes: Vec::new(),
        children,
    }
}

pub(super) fn nil_border(name: &str) -> XmlElement {
    let mut start = BytesStart::new(name);
    start.push_attribute(("w:val", "nil"));
    XmlElement {
        start: start.into_owned(),
        end: None,
        attributes: vec![("w:val".to_owned(), "nil".to_owned())],
        children: Vec::new(),
    }
}

pub(super) fn renamed_element(source: &XmlElement, name: &str) -> XmlElement {
    let mut output = source.clone();
    output.start.set_name(name.as_bytes());
    if output.end.is_some() {
        output.end = Some(BytesEnd::new(name).into_owned());
    }
    output
}

pub(super) fn has_descendant(element: &XmlElement, name: &str) -> bool {
    element.children.iter().any(|node| match node {
        XmlNode::Element(child) => child.is(name) || has_descendant(child, name),
        XmlNode::Raw(_) => false,
    })
}

#[cfg(test)]
pub(super) fn descendants<'a>(element: &'a XmlElement, name: &str) -> Vec<&'a XmlElement> {
    fn collect<'a>(nodes: &'a [XmlNode], name: &str, output: &mut Vec<&'a XmlElement>) {
        for node in nodes {
            if let XmlNode::Element(element) = node {
                if element.is(name) {
                    output.push(element);
                }
                collect(&element.children, name, output);
            }
        }
    }
    let mut output = Vec::new();
    collect(&element.children, name, &mut output);
    output
}

pub(super) fn element_text(element: &XmlElement) -> Option<String> {
    let mut output = String::new();
    for child in &element.children {
        match child {
            XmlNode::Raw(Event::Text(text)) => {
                let decoded = text.decode().ok()?;
                output.push_str(&unescape(&decoded).ok()?);
            }
            XmlNode::Raw(Event::CData(text)) => output.push_str(&text.decode().ok()?),
            XmlNode::Raw(event) if raw_event_is_whitespace(event) => {}
            XmlNode::Raw(_) | XmlNode::Element(_) => return None,
        }
    }
    Some(output)
}

pub(super) fn raw_event_is_whitespace(event: &Event<'_>) -> bool {
    match event {
        Event::Text(text) => text.decode().ok().is_some_and(|value| {
            unescape(&value)
                .ok()
                .is_some_and(|value| xml_whitespace_only(&value))
        }),
        Event::CData(text) => text
            .decode()
            .ok()
            .is_some_and(|value| xml_whitespace_only(&value)),
        _ => false,
    }
}

pub(super) fn xml_whitespace_only(value: &str) -> bool {
    value
        .chars()
        .all(|character| matches!(character, ' ' | '\t' | '\r' | '\n'))
}

pub(super) const UTF8_BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

pub(super) fn strip_utf8_bom(source: &[u8]) -> &[u8] {
    source.strip_prefix(&UTF8_BOM).unwrap_or(source)
}

pub(super) fn is_utf8_xml(source: &[u8]) -> bool {
    // XML 1.0 cannot contain NUL. Rejecting it here also distinguishes
    // BOM-less UTF-16/UTF-32 whose ASCII markup bytes would otherwise form a
    // technically valid UTF-8 byte sequence and reach the UTF-8-only parser.
    !source.contains(&0) && std::str::from_utf8(source).is_ok()
}
