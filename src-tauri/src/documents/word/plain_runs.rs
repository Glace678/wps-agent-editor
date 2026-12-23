use super::*;

pub(super) fn normalize_wordprocessing_xml(
    source: &[u8],
    remove_trailing_underline_spaces: bool,
    image_relationship_ids: &HashSet<String>,
) -> AppResult<XmlNormalization> {
    let mut document = XmlDocument::parse(source)?;
    if document.root().attribute("xmlns:w") != Some(WORD_NS)
        || !namespace_binding_is_stable(&document, "xmlns:w", WORD_NS)
    {
        return Ok(XmlNormalization {
            data: source.to_vec(),
            ..XmlNormalization::default()
        });
    }
    let has_vml_namespaces = document.root().attribute("xmlns:v") == Some(VML_NS)
        && document.root().attribute("xmlns:o") == Some(OFFICE_NS)
        && document.root().attribute("xmlns:r") == Some(RELATIONSHIPS_NS)
        && namespace_binding_is_stable(&document, "xmlns:v", VML_NS)
        && namespace_binding_is_stable(&document, "xmlns:o", OFFICE_NS)
        && namespace_binding_is_stable(&document, "xmlns:r", RELATIONSHIPS_NS);
    let underline_runs = if remove_trailing_underline_spaces {
        normalize_underlines(&mut document.nodes)
    } else {
        0
    };
    let tables = normalize_tables(&mut document.nodes);
    let mut next_document_property_id = next_document_property_id(&document)?;
    let legacy_images = if has_vml_namespaces {
        normalize_vml_images(
            &mut document.nodes,
            image_relationship_ids,
            &mut next_document_property_id,
        )?
    } else {
        0
    };

    if legacy_images == 0 && tables == 0 && underline_runs == 0 {
        return Ok(XmlNormalization {
            data: source.to_vec(),
            ..XmlNormalization::default()
        });
    }
    Ok(XmlNormalization {
        data: document.serialize()?,
        legacy_images,
        tables,
        underline_runs,
    })
}

pub(super) fn contains_element(source: &[u8], name: &str) -> AppResult<bool> {
    let document = XmlDocument::parse(source)?;
    if document.root().attribute("xmlns:w") != Some(WORD_NS)
        || !namespace_binding_is_stable(&document, "xmlns:w", WORD_NS)
    {
        return Ok(false);
    }
    let mut found = false;
    document.visit_elements(&mut |element| found |= element.is(name));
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
        let removable = element
            .children
            .iter()
            .enumerate()
            .filter_map(|(index, child)| match child {
                XmlNode::Element(run) if removable_underlined_run(run) => Some(index),
                _ => None,
            })
            .collect::<Vec<_>>();
        for index in removable.iter().rev() {
            element.children.remove(*index);
        }
        removed += removable.len();
    }
    removed
}

fn paragraph_is_invisible_text_only(paragraph: &XmlElement) -> bool {
    const FORBIDDEN: [&str; 14] = [
        "w:tab",
        "w:br",
        "w:cr",
        "w:drawing",
        "w:object",
        "w:pict",
        "w:fldChar",
        "w:instrText",
        "w:delText",
        "w:sym",
        "w:noBreakHyphen",
        "w:softHyphen",
        "w:pgNum",
        "w:lastRenderedPageBreak",
    ];
    if FORBIDDEN.iter().any(|name| has_descendant(paragraph, name)) {
        return false;
    }
    let texts = descendants(paragraph, "w:t");
    !texts.is_empty()
        && texts
            .into_iter()
            .all(|text| element_text(text).is_some_and(|value| xml_whitespace_only(&value)))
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
    if has_descendant(properties, "w:rPrChange") {
        return false;
    }
    let Some(underline) = properties.direct_element("w:u") else {
        return false;
    };
    !underline
        .attribute("w:val")
        .is_some_and(|value| value == "nil" || value == "none")
}
