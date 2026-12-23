use super::*;

pub(super) fn next_document_property_id(document: &XmlDocument) -> AppResult<u32> {
    let mut maximum = 0_u32;
    document.visit_elements(&mut |element| {
        if element.is("wp:docPr") {
            if let Some(id) = element.attribute("id").and_then(|value| value.parse().ok()) {
                maximum = maximum.max(id);
            }
        }
    });
    maximum
        .checked_add(1)
        .ok_or_else(|| invalid_word("Drawing document property ID space is exhausted"))
}

pub(super) fn normalize_vml_images(
    nodes: &mut [XmlNode],
    image_relationship_ids: &HashSet<String>,
    next_document_property_id: &mut u32,
) -> AppResult<usize> {
    let mut count = 0_usize;
    for node in nodes {
        let XmlNode::Element(element) = node else {
            continue;
        };
        if matches!(element.name(), b"w:pict" | b"w:object") {
            if let Some(candidate) = simple_vml_image(element, image_relationship_ids) {
                let replacement = drawing_element(candidate, *next_document_property_id)?;
                *next_document_property_id =
                    next_document_property_id.checked_add(1).ok_or_else(|| {
                        invalid_word("Drawing document property ID space is exhausted")
                    })?;
                *node = XmlNode::Element(replacement);
                count += 1;
                continue;
            }
        }
        count += normalize_vml_images(
            &mut element.children,
            image_relationship_ids,
            next_document_property_id,
        )?;
    }
    Ok(count)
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
            "o:ole",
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
                    ) => {}
            XmlNode::Element(element)
                if element.is("v:stroke")
                    && element.is_empty_element()
                    && attributes_allowed(element, &["on", "color", "weight", "opacity"]) => {}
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
    let mut shape_count = 0_usize;
    let mut ole_count = 0_usize;
    for child in &object.children {
        match child {
            XmlNode::Element(element) if element.is("v:shape") => shape_count += 1,
            XmlNode::Element(element) if element.is("o:OLEObject") => {
                ole_count += 1;
                if !ole_object_is_safe(element) {
                    return false;
                }
            }
            XmlNode::Raw(event) if raw_event_is_whitespace(event) => {}
            XmlNode::Element(_) | XmlNode::Raw(_) => return false,
        }
    }
    shape_count == 1 && ole_count <= 1
}

fn ole_object_is_safe(object: &XmlElement) -> bool {
    if !attributes_allowed(
        object,
        &[
            "Type",
            "ProgID",
            "ShapeID",
            "DrawAspect",
            "ObjectID",
            "r:id",
        ],
    ) {
        return false;
    }
    if object
        .attribute("Type")
        .is_some_and(|value| value != "Embed")
        || object
            .attribute("DrawAspect")
            .is_some_and(|value| value != "Content")
    {
        return false;
    }
    object.children.iter().all(|child| match child {
        XmlNode::Element(element) if element.is("o:LockedField") => {
            if !attributes_allowed(element, &[]) {
                return false;
            }
            element_text(element).is_some_and(|value| matches!(value.as_str(), "true" | "false"))
        }
        XmlNode::Raw(event) if raw_event_is_whitespace(event) => true,
        _ => false,
    })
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
        "" | "pt" => 12_700_f64,
        "in" => 914_400_f64,
        "cm" => 360_000_f64,
        "mm" => 36_000_f64,
        "px" => 9_525_f64,
        _ => return None,
    };
    let emu = number * multiplier;
    (emu.is_finite() && emu >= 1.0 && emu <= u32::MAX as f64).then(|| emu.round() as u64)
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
