use super::*;

const MARKUP_COMPATIBILITY_NS: &str = "http://schemas.openxmlformats.org/markup-compatibility/2006";

pub(super) fn normalize_vml_images(
    nodes: &mut [XmlNode],
    image_relationship_ids: &HashSet<String>,
    drawing_ids: &mut DrawingIds,
) -> AppResult<usize> {
    let mut ns_stack = Vec::new();
    normalize_vml_images_with_namespaces(nodes, image_relationship_ids, drawing_ids, &mut ns_stack)
}

fn normalize_vml_images_with_namespaces(
    nodes: &mut [XmlNode],
    image_relationship_ids: &HashSet<String>,
    drawing_ids: &mut DrawingIds,
    ns_stack: &mut Vec<(Option<String>, String)>,
) -> AppResult<usize> {
    let mut count = 0_usize;
    for node in nodes {
        let XmlNode::Element(element) = node else {
            continue;
        };
        let saved_len = ns_stack.len();
        push_namespace_bindings(element, ns_stack);
        let result = if is_mc_fallback(element, ns_stack) {
            Ok(0)
        } else if matches!(element.name(), b"w:pict" | b"w:object") {
            if let Some(candidate) = simple_vml_image(element, image_relationship_ids) {
                drawing_ids
                    .allocate()
                    .and_then(|id| drawing_element(candidate, id))
                    .map(|replacement| {
                        *node = XmlNode::Element(replacement);
                        1
                    })
            } else {
                normalize_vml_images_with_namespaces(
                    &mut element.children,
                    image_relationship_ids,
                    drawing_ids,
                    ns_stack,
                )
            }
        } else {
            normalize_vml_images_with_namespaces(
                &mut element.children,
                image_relationship_ids,
                drawing_ids,
                ns_stack,
            )
        };
        ns_stack.truncate(saved_len);
        count += result?;
    }
    Ok(count)
}

fn push_namespace_bindings(element: &XmlElement, ns_stack: &mut Vec<(Option<String>, String)>) {
    for (name, value) in &element.attributes {
        if name == "xmlns" {
            ns_stack.push((None, value.clone()));
        } else if let Some(prefix) = name.strip_prefix("xmlns:") {
            if !prefix.is_empty() {
                ns_stack.push((Some(prefix.to_owned()), value.clone()));
            }
        }
    }
}

fn resolve_namespace<'a>(
    prefix: Option<&str>,
    ns_stack: &'a [(Option<String>, String)],
) -> Option<&'a str> {
    ns_stack
        .iter()
        .rev()
        .find(|(bound_prefix, _)| bound_prefix.as_deref() == prefix)
        .map(|(_, uri)| uri.as_str())
}

fn is_mc_fallback(element: &XmlElement, ns_stack: &[(Option<String>, String)]) -> bool {
    let Ok(name) = std::str::from_utf8(element.name()) else {
        return false;
    };
    let (prefix, local) = match name.split_once(':') {
        Some((prefix, local)) => (Some(prefix), local),
        None => (None, name),
    };
    if local != "Fallback" {
        return false;
    }
    match resolve_namespace(prefix, ns_stack) {
        Some(uri) => uri == MARKUP_COMPATIBILITY_NS,
        None => prefix == Some("mc"),
    }
}

fn simple_vml_image<'a>(
    container: &'a XmlElement,
    image_relationship_ids: &HashSet<String>,
) -> Option<VmlImage<'a>> {
    if container.is("w:pict") {
        if !only_element_and_whitespace(&container.children, "v:shape") {
            return None;
        }
    } else if container.is("w:object") {
        if !object_children_are_safe(container) {
            return None;
        }
    } else {
        return None;
    }
    let shape = container.direct_element("v:shape")?;
    if !attributes_allowed(
        shape,
        &[
            "id",
            "o:spid",
            "o:spt",
            "type",
            "style",
            "alt",
            "stroked",
            "filled",
            "o:preferrelative",
            "coordsize",
        ],
    ) {
        return None;
    }
    if shape.attribute("type") != Some("#_x0000_t75") {
        return None;
    }
    if !shape
        .attribute("stroked")
        .is_some_and(|value| matches!(value, "f" | "false" | "0"))
    {
        return None;
    }
    let (width_emu, height_emu) = parse_simple_image_style(shape.attribute("style")?)?;
    if !shape_children_are_safe(shape) {
        return None;
    }
    let image_data = shape.direct_element("v:imagedata")?;
    if !image_data.is_empty_element()
        || !attributes_allowed(image_data, &["r:id", "o:title", "embosscolor"])
    {
        return None;
    }
    let relationship_id = image_data.attribute("r:id")?;
    if relationship_id.len() > 256 || !image_relationship_ids.contains(relationship_id) {
        return None;
    }
    let description = shape
        .attribute("alt")
        .or_else(|| image_data.attribute("o:title"))
        .unwrap_or("Embedded image");
    if description.len() > 4_096 || !description.chars().all(valid_xml_char) {
        return None;
    }
    Some(VmlImage {
        relationship_id,
        width_emu,
        height_emu,
        description,
    })
}

fn shape_children_are_safe(shape: &XmlElement) -> bool {
    let mut image_count = 0_usize;
    let mut lock_count = 0_usize;
    for child in &shape.children {
        match child {
            XmlNode::Element(element) if element.is("v:imagedata") => image_count += 1,
            XmlNode::Element(element) if element.is("o:lock") => {
                lock_count += 1;
                if !element.is_empty_element()
                    || !attributes_allowed(
                        element,
                        &["v:ext", "aspectratio", "grouping", "rotation", "text"],
                    )
                    || element
                        .attribute("aspectratio")
                        .is_some_and(|value| !matches!(value, "t" | "true" | "1"))
                {
                    return false;
                }
            }
            XmlNode::Element(element)
                if element.is("v:path")
                    && element.is_empty_element()
                    && attributes_allowed(element, &["v:ext", "limo", "textboxrect"]) => {}
            XmlNode::Element(element)
                if element.is("v:fill")
                    && element.is_empty_element()
                    && attributes_allowed(
                        element,
                        &["on", "color", "color2", "focussize", "opacity"],
                    )
                    && element
                        .attribute("on")
                        .is_some_and(|value| matches!(value, "f" | "false" | "0")) => {}
            XmlNode::Element(element)
                if element.is("v:stroke")
                    && element.is_empty_element()
                    && attributes_allowed(element, &["on", "color", "weight", "opacity"])
                    && element
                        .attribute("on")
                        .is_some_and(|value| matches!(value, "f" | "false" | "0")) => {}
            XmlNode::Element(element)
                if element.is("w10:wrap")
                    && element.is_empty_element()
                    && attributes_allowed(element, &["type", "side", "anchorx", "anchory"])
                    && matches!(element.attribute("type"), None | Some("none")) => {}
            XmlNode::Element(element)
                if element.is("w10:anchorlock")
                    && element.is_empty_element()
                    && attributes_allowed(element, &[]) => {}
            XmlNode::Element(_) => return false,
            XmlNode::Raw(event) if raw_event_is_whitespace(event) => {}
            XmlNode::Raw(_) => return false,
        }
    }
    image_count == 1 && lock_count <= 1
}

fn object_children_are_safe(object: &XmlElement) -> bool {
    attributes_allowed(object, &["w:dxaOrig", "w:dyaOrig"])
        && only_element_and_whitespace(&object.children, "v:shape")
}

fn parse_simple_image_style(style: &str) -> Option<(u64, u64)> {
    let mut width = None;
    let mut height = None;
    for declaration in style.split(';').filter(|value| !value.trim().is_empty()) {
        let (name, value) = declaration.split_once(':')?;
        let slot = match name.trim().to_ascii_lowercase().as_str() {
            "width" => &mut width,
            "height" => &mut height,
            _ => return None,
        };
        if slot.is_some() {
            return None;
        }
        *slot = Some(css_length_to_emu(value.trim())?);
    }
    Some((width?, height?))
}

fn css_length_to_emu(value: &str) -> Option<u64> {
    let split = value
        .find(|character: char| !character.is_ascii_digit() && character != '.')
        .unwrap_or(value.len());
    let number = value[..split].parse::<f64>().ok()?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    let unit = value[split..].trim().to_ascii_lowercase();
    let multiplier = match unit.as_str() {
        "pt" => 12_700_f64,
        "in" => 914_400_f64,
        "cm" => 360_000_f64,
        "mm" => 36_000_f64,
        "" | "px" => 9_525_f64,
        _ => return None,
    };
    let emu = number * multiplier;
    (emu.is_finite() && emu >= 1.0 && emu <= i32::MAX as f64).then(|| emu.round() as u64)
}

fn drawing_element(candidate: VmlImage<'_>, document_property_id: u32) -> AppResult<XmlElement> {
    let relationship_id = escape(candidate.relationship_id);
    let description = escape(candidate.description);
    let name = format!("Converted image {document_property_id}");
    let safe_name = escape(&name);
    let xml = format!(
        "<w:drawing xmlns:w=\"{WORD_NS}\" xmlns:wp=\"{DRAWING_WORD_NS}\" xmlns:a=\"{DRAWING_NS}\" xmlns:pic=\"{PICTURE_NS}\" xmlns:r=\"{RELATIONSHIPS_NS}\"><wp:inline distT=\"0\" distB=\"0\" distL=\"0\" distR=\"0\"><wp:extent cx=\"{}\" cy=\"{}\"/><wp:effectExtent l=\"0\" t=\"0\" r=\"0\" b=\"0\"/><wp:docPr id=\"{}\" name=\"{}\" descr=\"{}\"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect=\"1\"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri=\"http://schemas.openxmlformats.org/drawingml/2006/picture\"><pic:pic><pic:nvPicPr><pic:cNvPr id=\"0\" name=\"{}\" descr=\"{}\"/><pic:cNvPicPr><a:picLocks noChangeAspect=\"1\"/></pic:cNvPicPr></pic:nvPicPr><pic:blipFill><a:blip r:embed=\"{}\"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"{}\" cy=\"{}\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>",
        candidate.width_emu,
        candidate.height_emu,
        document_property_id,
        safe_name,
        description,
        safe_name,
        description,
        relationship_id,
        candidate.width_emu,
        candidate.height_emu,
    );
    let mut document = XmlDocument::parse(xml.as_bytes())?;
    match document.nodes.pop() {
        Some(XmlNode::Element(element)) if document.nodes.is_empty() => Ok(element),
        _ => Err(invalid_word("Generated DrawingML did not have one root")),
    }
}
