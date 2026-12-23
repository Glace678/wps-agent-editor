use super::*;
use crate::documents::ids::NumericIds;

pub(super) fn inspect_slide(
    package: &Package<'_>,
    slide_path: &str,
) -> AppResult<PresentationSlideText> {
    let shapes = parse_shapes(package.part(slide_path)?)?;
    let (title, body) = select_title_and_body(&shapes);
    Ok(PresentationSlideText {
        title: title.map_or_else(String::new, |shape| shape.text.clone()),
        body: body.map_or_else(String::new, |shape| shape.text.clone()),
    })
}

pub(super) fn parse_shapes(xml: &[u8]) -> AppResult<Vec<ShapeInfo>> {
    ensure_xml_limit(xml)?;
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut shapes = Vec::new();
    let mut current: Option<ShapeInfo> = None;
    let mut shape_depth = 0_usize;
    let mut in_text_body = false;
    let mut in_text = false;
    let mut paragraph_has_text = false;
    loop {
        match reader.read_event().map_err(xml_error)? {
            Event::Start(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if name == b"sp" && current.is_none() {
                    current = Some(ShapeInfo {
                        id: String::new(),
                        placeholder_type: None,
                        text: String::new(),
                        has_text_body: false,
                    });
                    shape_depth = 1;
                } else if let Some(shape) = current.as_mut() {
                    shape_depth += 1;
                    if name == b"cNvPr" && shape.id.is_empty() {
                        shape.id = required_attribute(&event, b"id", reader.decoder())?;
                    } else if name == b"ph" {
                        shape.placeholder_type =
                            optional_attribute(&event, b"type", reader.decoder())?
                                .or_else(|| Some("body".to_owned()));
                    } else if name == b"txBody" {
                        shape.has_text_body = true;
                        in_text_body = true;
                    } else if name == b"p" && in_text_body {
                        paragraph_has_text = false;
                    } else if name == b"t" && in_text_body {
                        in_text = true;
                    }
                }
            }
            Event::Empty(event) => {
                if let Some(shape) = current.as_mut() {
                    let qualified_name = event.name();
                    let name = local_name(qualified_name.as_ref());
                    if name == b"cNvPr" && shape.id.is_empty() {
                        shape.id = required_attribute(&event, b"id", reader.decoder())?;
                    } else if name == b"ph" {
                        shape.placeholder_type =
                            optional_attribute(&event, b"type", reader.decoder())?
                                .or_else(|| Some("body".to_owned()));
                    } else if name == b"txBody" {
                        shape.has_text_body = true;
                    }
                }
            }
            Event::Text(event) if in_text => {
                if let Some(shape) = current.as_mut() {
                    let decoded = event.decode().map_err(xml_error)?;
                    let text = quick_xml::escape::unescape(&decoded)
                        .map_err(xml_error)?
                        .into_owned();
                    append_shape_text(shape, &text, &mut paragraph_has_text);
                }
            }
            Event::GeneralRef(event) if in_text => {
                if let Some(shape) = current.as_mut() {
                    let text = if let Some(value) = event.resolve_char_ref().map_err(xml_error)? {
                        value.to_string()
                    } else {
                        match event.decode().map_err(xml_error)?.as_ref() {
                            "amp" => "&".to_owned(),
                            "lt" => "<".to_owned(),
                            "gt" => ">".to_owned(),
                            "apos" => "'".to_owned(),
                            "quot" => "\"".to_owned(),
                            entity => {
                                return Err(invalid_presentation(format!(
                                    "Unknown XML entity reference: &{entity};"
                                )))
                            }
                        }
                    };
                    append_shape_text(shape, &text, &mut paragraph_has_text);
                }
            }
            Event::End(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if current.is_some() {
                    if name == b"t" {
                        in_text = false;
                    } else if name == b"txBody" {
                        in_text_body = false;
                    }
                    shape_depth = shape_depth.saturating_sub(1);
                    if shape_depth == 0 {
                        let shape = current.take().expect("shape state");
                        if !shape.id.is_empty() {
                            shapes.push(shape);
                        }
                    }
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
    Ok(shapes)
}

fn append_shape_text(shape: &mut ShapeInfo, text: &str, paragraph_has_text: &mut bool) {
    if text.is_empty() {
        return;
    }
    if !*paragraph_has_text && !shape.text.is_empty() {
        shape.text.push('\n');
    }
    shape.text.push_str(text);
    *paragraph_has_text = true;
}

pub(super) fn select_title_and_body(
    shapes: &[ShapeInfo],
) -> (Option<&ShapeInfo>, Option<&ShapeInfo>) {
    let title = shapes
        .iter()
        .find(|shape| {
            shape.has_text_body
                && matches!(
                    shape.placeholder_type.as_deref(),
                    Some("title" | "ctrTitle")
                )
        })
        .or_else(|| {
            shapes
                .iter()
                .find(|shape| shape.has_text_body && !shape.text.is_empty())
        });
    let body = shapes
        .iter()
        .find(|shape| {
            shape.has_text_body
                && matches!(
                    shape.placeholder_type.as_deref(),
                    Some("body" | "obj" | "subTitle")
                )
                && title.map(|title| title.id.as_str()) != Some(shape.id.as_str())
        })
        .or_else(|| {
            shapes.iter().find(|shape| {
                shape.has_text_body
                    && title.map(|title| title.id.as_str()) != Some(shape.id.as_str())
            })
        });
    (title, body)
}

fn slide_drawing_ids(xml: &[u8]) -> AppResult<NumericIds> {
    let mut ids = NumericIds::new(1, u32::MAX);
    let mut reader = Reader::from_reader(xml);
    loop {
        match reader.read_event().map_err(xml_error)? {
            Event::Start(element) | Event::Empty(element)
                if element.local_name().as_ref() == b"cNvPr" =>
            {
                if let Some(raw) = optional_attribute_exact(&element, b"id", reader.decoder())? {
                    if let Ok(id) = raw.parse::<u32>() {
                        ids.reserve(id);
                    }
                }
            }
            Event::Eof => return Ok(ids),
            _ => {}
        }
    }
}

pub(super) fn update_slide_text(xml: &[u8], title: &str, body: &str) -> AppResult<Vec<u8>> {
    let shapes = parse_shapes(xml)?;
    let (title_shape, body_shape) = select_title_and_body(&shapes);
    let mut replacements = Vec::new();
    if let Some(shape) = title_shape {
        replacements.push((shape.id.clone(), title.to_owned()));
    }
    if let Some(shape) = body_shape {
        replacements.push((shape.id.clone(), body.to_owned()));
    }
    let mut output = rewrite_shape_text(xml, &replacements)?;
    if title_shape.is_none() || body_shape.is_none() {
        // Pictures, graphic frames, connectors and groups also own cNvPr IDs, not just text shapes.
        let mut ids = slide_drawing_ids(xml)?;
        for (missing, kind, text, y) in [
            (title_shape.is_none(), "title", title, 300_000),
            (body_shape.is_none(), "body", body, 1_300_000),
        ] {
            if missing {
                let id = ids
                    .allocate()
                    .ok_or_else(|| invalid_presentation("Shape ID space is full"))?;
                output = append_text_shape(&output, id, kind, text, y)?;
            }
        }
    }
    ensure_xml_limit(&output)?;
    Ok(output)
}

pub(super) fn rewrite_shape_text(
    xml: &[u8],
    replacements: &[(String, String)],
) -> AppResult<Vec<u8>> {
    if replacements.is_empty() {
        return Ok(xml.to_vec());
    }
    ensure_xml_limit(xml)?;
    let replacements = replacements.iter().cloned().collect::<HashMap<_, _>>();
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
    let mut shape_id = None::<String>;
    let mut shape_depth = 0_usize;
    let mut first_text_written = false;
    let mut in_text_body = false;
    let mut skip_text_depth = 0_usize;
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        if skip_text_depth > 0 {
            match event {
                Event::Start(_) => skip_text_depth += 1,
                Event::End(_) => skip_text_depth -= 1,
                Event::Eof => return Err(invalid_presentation("Unexpected end of slide XML")),
                _ => {}
            }
            continue;
        }
        match event {
            Event::Start(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if name == b"sp" && shape_depth == 0 {
                    shape_depth = 1;
                    shape_id = None;
                    first_text_written = false;
                    in_text_body = false;
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                } else {
                    if shape_depth > 0 {
                        shape_depth += 1;
                        if name == b"cNvPr" && shape_id.is_none() {
                            shape_id = Some(required_attribute(&event, b"id", reader.decoder())?);
                        }
                    }
                    if name == b"txBody"
                        && shape_id
                            .as_ref()
                            .is_some_and(|id| replacements.contains_key(id))
                    {
                        in_text_body = true;
                    }
                    if name == b"t"
                        && in_text_body
                        && shape_id
                            .as_ref()
                            .is_some_and(|id| replacements.contains_key(id))
                    {
                        let text_element_name =
                            String::from_utf8_lossy(event.name().as_ref()).into_owned();
                        writer
                            .write_event(Event::Start(event.to_owned()))
                            .map_err(xml_error)?;
                        if !first_text_written {
                            let text = &replacements[shape_id.as_ref().expect("shape id")];
                            writer
                                .write_event(Event::Text(BytesText::new(text)))
                                .map_err(xml_error)?;
                            first_text_written = true;
                        }
                        writer
                            .write_event(Event::End(BytesEnd::new(text_element_name)))
                            .map_err(xml_error)?;
                        // The matching closing event is consumed by `skip_text_depth`,
                        // so keep the surrounding shape depth balanced here.
                        shape_depth = shape_depth.saturating_sub(1);
                        skip_text_depth = 1;
                    } else {
                        writer.write_event(Event::Start(event)).map_err(xml_error)?;
                    }
                }
            }
            Event::Empty(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if shape_depth > 0 && name == b"cNvPr" && shape_id.is_none() {
                    shape_id = Some(required_attribute(&event, b"id", reader.decoder())?);
                }
                if name == b"txBody"
                    && shape_id
                        .as_ref()
                        .is_some_and(|id| replacements.contains_key(id))
                {
                    let replacement = &replacements[shape_id.as_ref().expect("shape id")];
                    let element_name = String::from_utf8_lossy(event.name().as_ref()).into_owned();
                    writer
                        .write_event(Event::Start(event.to_owned()))
                        .map_err(xml_error)?;
                    if !replacement.is_empty() {
                        write_generated_text_body_children(&mut writer, replacement)?;
                    }
                    writer
                        .write_event(Event::End(BytesEnd::new(element_name)))
                        .map_err(xml_error)?;
                    first_text_written = !replacement.is_empty();
                } else if name == b"t"
                    && in_text_body
                    && shape_id
                        .as_ref()
                        .is_some_and(|id| replacements.contains_key(id))
                {
                    if !first_text_written {
                        writer
                            .write_event(Event::Start(BytesStart::new("a:t")))
                            .map_err(xml_error)?;
                        let text = &replacements[shape_id.as_ref().expect("shape id")];
                        writer
                            .write_event(Event::Text(BytesText::new(text)))
                            .map_err(xml_error)?;
                        writer
                            .write_event(Event::End(BytesEnd::new("a:t")))
                            .map_err(xml_error)?;
                        first_text_written = true;
                    }
                } else {
                    writer.write_event(Event::Empty(event)).map_err(xml_error)?;
                }
            }
            Event::End(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if name == b"txBody" && in_text_body {
                    if !first_text_written {
                        let replacement = &replacements[shape_id.as_ref().expect("shape id")];
                        if !replacement.is_empty() {
                            write_generated_text_paragraph(&mut writer, replacement)?;
                            first_text_written = true;
                        }
                    }
                    in_text_body = false;
                }
                if shape_depth > 0 {
                    shape_depth -= 1;
                    if shape_depth == 0 {
                        shape_id = None;
                    }
                }
                writer.write_event(Event::End(event)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof => break,
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

fn write_generated_text_body_children(writer: &mut Writer<Vec<u8>>, text: &str) -> AppResult<()> {
    writer
        .get_mut()
        .write_all(b"<a:bodyPr/><a:lstStyle/>")
        .map_err(AppError::from)?;
    write_generated_text_paragraph(writer, text)
}

fn write_generated_text_paragraph(writer: &mut Writer<Vec<u8>>, text: &str) -> AppResult<()> {
    let escaped = quick_xml::escape::escape(text);
    writer
        .get_mut()
        .write_all(
            format!("<a:p><a:r><a:t xml:space=\"preserve\">{escaped}</a:t></a:r></a:p>").as_bytes(),
        )
        .map_err(AppError::from)
}

fn append_text_shape(
    xml: &[u8],
    id: u32,
    placeholder_type: &str,
    text: &str,
    y: u32,
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + text.len() + 512));
    let mut inserted = false;
    loop {
        match reader.read_event().map_err(xml_error)? {
            Event::End(event) if local_name(event.name().as_ref()) == b"spTree" => {
                let height = if placeholder_type == "title" {
                    800_000
                } else {
                    4_000_000
                };
                write_generated_text_shape(&mut writer, id, placeholder_type, text, y, height)?;
                writer.write_event(Event::End(event)).map_err(xml_error)?;
                inserted = true;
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
    if !inserted {
        return Err(invalid_presentation("Slide shape tree is missing"));
    }
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

pub(super) fn write_generated_text_shape(
    writer: &mut Writer<Vec<u8>>,
    id: u32,
    placeholder_type: &str,
    text: &str,
    y: u32,
    height: u32,
) -> AppResult<()> {
    let escaped = quick_xml::escape::escape(text);
    let xml = format!(
        "<p:sp><p:nvSpPr><p:cNvPr id=\"{id}\" name=\"Office Agentic Text {id}\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr><p:ph type=\"{placeholder_type}\"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"457200\" y=\"{y}\"/><a:ext cx=\"8229600\" cy=\"{height}\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang=\"zh-CN\"/><a:t xml:space=\"preserve\">{escaped}</a:t></a:r><a:endParaRPr lang=\"zh-CN\"/></a:p></p:txBody></p:sp>"
    );
    writer
        .get_mut()
        .write_all(xml.as_bytes())
        .map_err(AppError::from)
}
