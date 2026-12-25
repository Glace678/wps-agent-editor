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
    let mut in_text_body = false;
    let mut txbody_depth = 0_usize;
    let mut capturing_p_depth = 0_usize;
    let mut current_p: Vec<Event<'static>> = Vec::new();
    let mut captured_paragraphs: Vec<Vec<Event<'static>>> = Vec::new();
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        if capturing_p_depth > 0 {
            match event {
                Event::Start(start) => {
                    shape_depth += 1;
                    txbody_depth += 1;
                    capturing_p_depth += 1;
                    current_p.push(Event::Start(start.into_owned()));
                }
                Event::End(end) => {
                    shape_depth = shape_depth.saturating_sub(1);
                    txbody_depth = txbody_depth.saturating_sub(1);
                    capturing_p_depth -= 1;
                    current_p.push(Event::End(end.into_owned()));
                    if capturing_p_depth == 0 {
                        captured_paragraphs.push(std::mem::take(&mut current_p));
                    }
                }
                Event::DocType(_) => {
                    return Err(invalid_presentation(
                        "DTD declarations are not allowed in OOXML",
                    ));
                }
                Event::Eof => return Err(invalid_presentation("Unexpected end of slide XML")),
                other => current_p.push(other.into_owned()),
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
                    in_text_body = false;
                    txbody_depth = 0;
                    captured_paragraphs.clear();
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                } else {
                    if shape_depth > 0 {
                        shape_depth += 1;
                        if name == b"cNvPr" && shape_id.is_none() {
                            shape_id = Some(required_attribute(&event, b"id", reader.decoder())?);
                        }
                    }
                    if in_text_body {
                        txbody_depth += 1;
                        if txbody_depth == 2 && name == b"p" {
                            capturing_p_depth = 1;
                            current_p.clear();
                            current_p.push(Event::Start(event.into_owned()));
                            continue;
                        }
                    } else if name == b"txBody"
                        && shape_id
                            .as_ref()
                            .is_some_and(|id| replacements.contains_key(id))
                    {
                        in_text_body = true;
                        txbody_depth = 1;
                        captured_paragraphs.clear();
                    }
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                }
            }
            Event::Empty(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if shape_depth > 0 && name == b"cNvPr" && shape_id.is_none() {
                    shape_id = Some(required_attribute(&event, b"id", reader.decoder())?);
                }
                if in_text_body && txbody_depth == 1 && name == b"p" {
                    captured_paragraphs.push(vec![Event::Empty(event.into_owned())]);
                } else if name == b"txBody"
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
                } else {
                    writer.write_event(Event::Empty(event)).map_err(xml_error)?;
                }
            }
            Event::End(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if in_text_body {
                    txbody_depth = txbody_depth.saturating_sub(1);
                    if name == b"txBody" && txbody_depth == 0 {
                        let replacement = &replacements[shape_id.as_ref().expect("shape id")];
                        write_rewritten_paragraphs(
                            &mut writer,
                            &captured_paragraphs,
                            replacement,
                            reader.decoder(),
                        )?;
                        captured_paragraphs.clear();
                        in_text_body = false;
                    }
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

fn split_text_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return vec![""];
    }
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

fn write_rewritten_paragraphs(
    writer: &mut Writer<Vec<u8>>,
    captured_paragraphs: &[Vec<Event<'static>>],
    replacement: &str,
    decoder: quick_xml::Decoder,
) -> AppResult<()> {
    let lines = split_text_lines(replacement);
    if captured_paragraphs.is_empty() {
        if !replacement.is_empty() {
            for line in lines {
                write_generated_text_paragraph(writer, line)?;
                ensure_xml_limit(writer.get_ref())?;
            }
        }
        return Ok(());
    }
    for (index, line) in lines.iter().enumerate() {
        let template = captured_paragraphs
            .get(index)
            .unwrap_or_else(|| captured_paragraphs.last().expect("non-empty paragraphs"));
        write_paragraph_with_line(writer, template, line, decoder)?;
        ensure_xml_limit(writer.get_ref())?;
    }
    Ok(())
}

fn write_inline_text_run(writer: &mut Writer<Vec<u8>>, line: &str) -> AppResult<()> {
    let escaped = quick_xml::escape::escape(line);
    writer
        .get_mut()
        .write_all(format!("<a:r><a:t xml:space=\"preserve\">{escaped}</a:t></a:r>").as_bytes())
        .map_err(AppError::from)
}

fn write_paragraph_with_line(
    writer: &mut Writer<Vec<u8>>,
    events: &[Event<'static>],
    line: &str,
    decoder: quick_xml::Decoder,
) -> AppResult<()> {
    if let [Event::Empty(empty)] = events {
        if line.is_empty() {
            return writer
                .write_event(Event::Empty(empty.clone()))
                .map_err(xml_error);
        }
        let name = String::from_utf8_lossy(empty.name().as_ref()).into_owned();
        writer
            .write_event(Event::Start(empty.clone()))
            .map_err(xml_error)?;
        write_inline_text_run(writer, line)?;
        return writer
            .write_event(Event::End(BytesEnd::new(name)))
            .map_err(xml_error);
    }

    let mut wrote_text = false;
    let mut skip_depth = 0_usize;
    let last_index = events.len().saturating_sub(1);
    for (index, event) in events.iter().enumerate() {
        if skip_depth > 0 {
            match event {
                Event::Start(_) => skip_depth += 1,
                Event::End(_) => skip_depth -= 1,
                _ => {}
            }
            continue;
        }
        match event {
            Event::Start(start) if local_name(start.name().as_ref()) == b"t" => {
                let tag_name = String::from_utf8_lossy(start.name().as_ref()).into_owned();
                if !wrote_text {
                    let preserved = replace_attribute(start, b"xml:space", "preserve", decoder)?;
                    writer
                        .write_event(Event::Start(preserved))
                        .map_err(xml_error)?;
                    writer
                        .write_event(Event::Text(BytesText::new(line)))
                        .map_err(xml_error)?;
                    writer
                        .write_event(Event::End(BytesEnd::new(tag_name)))
                        .map_err(xml_error)?;
                    wrote_text = true;
                } else {
                    writer
                        .write_event(Event::Start(start.clone()))
                        .map_err(xml_error)?;
                    writer
                        .write_event(Event::End(BytesEnd::new(tag_name)))
                        .map_err(xml_error)?;
                }
                skip_depth = 1;
            }
            Event::Start(start) if local_name(start.name().as_ref()) == b"br" => {
                skip_depth = 1;
            }
            Event::Empty(empty) if local_name(empty.name().as_ref()) == b"br" => {}
            Event::Empty(empty) if local_name(empty.name().as_ref()) == b"t" => {
                if !wrote_text {
                    let tag_name = String::from_utf8_lossy(empty.name().as_ref()).into_owned();
                    let preserved = replace_attribute(empty, b"xml:space", "preserve", decoder)?;
                    writer
                        .write_event(Event::Start(preserved))
                        .map_err(xml_error)?;
                    writer
                        .write_event(Event::Text(BytesText::new(line)))
                        .map_err(xml_error)?;
                    writer
                        .write_event(Event::End(BytesEnd::new(tag_name)))
                        .map_err(xml_error)?;
                    wrote_text = true;
                } else {
                    writer
                        .write_event(Event::Empty(empty.clone()))
                        .map_err(xml_error)?;
                }
            }
            Event::Start(start)
                if !wrote_text && local_name(start.name().as_ref()) == b"endParaRPr" =>
            {
                if !line.is_empty() {
                    write_inline_text_run(writer, line)?;
                    wrote_text = true;
                }
                writer
                    .write_event(Event::Start(start.clone()))
                    .map_err(xml_error)?;
            }
            Event::Empty(empty)
                if !wrote_text && local_name(empty.name().as_ref()) == b"endParaRPr" =>
            {
                if !line.is_empty() {
                    write_inline_text_run(writer, line)?;
                    wrote_text = true;
                }
                writer
                    .write_event(Event::Empty(empty.clone()))
                    .map_err(xml_error)?;
            }
            Event::End(end) if index == last_index && local_name(end.name().as_ref()) == b"p" => {
                if !wrote_text && !line.is_empty() {
                    write_inline_text_run(writer, line)?;
                    wrote_text = true;
                }
                writer
                    .write_event(Event::End(end.clone()))
                    .map_err(xml_error)?;
            }
            other => writer.write_event(other.clone()).map_err(xml_error)?,
        }
    }
    Ok(())
}

fn write_generated_text_body_children(writer: &mut Writer<Vec<u8>>, text: &str) -> AppResult<()> {
    writer
        .get_mut()
        .write_all(b"<a:bodyPr/><a:lstStyle/>")
        .map_err(AppError::from)?;
    for line in split_text_lines(text) {
        write_generated_text_paragraph(writer, line)?;
        ensure_xml_limit(writer.get_ref())?;
    }
    Ok(())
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
    let paragraphs = split_text_lines(text)
        .into_iter()
        .map(|line| {
            let escaped = quick_xml::escape::escape(line);
            format!(
                "<a:p><a:r><a:rPr lang=\"zh-CN\"/><a:t xml:space=\"preserve\">{escaped}</a:t></a:r><a:endParaRPr lang=\"zh-CN\"/></a:p>"
            )
        })
        .collect::<String>();
    let xml = format!(
        "<p:sp><p:nvSpPr><p:cNvPr id=\"{id}\" name=\"Office Agentic Text {id}\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr><p:ph type=\"{placeholder_type}\"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"457200\" y=\"{y}\"/><a:ext cx=\"8229600\" cy=\"{height}\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>{paragraphs}</p:txBody></p:sp>"
    );
    writer
        .get_mut()
        .write_all(xml.as_bytes())
        .map_err(AppError::from)
}
