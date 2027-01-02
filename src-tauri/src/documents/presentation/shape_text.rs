use super::*;
use crate::documents::ids::NumericIds;
use std::borrow::Cow;

const MAX_CAPTURED_PARAGRAPH_EVENTS: usize = 65_536;

struct XmlLoopGuard {
    events: usize,
    depth: usize,
}

impl XmlLoopGuard {
    fn new() -> Self {
        Self {
            events: 0,
            depth: 0,
        }
    }

    fn observe(&mut self, event: &Event<'_>) -> AppResult<()> {
        self.events = self
            .events
            .checked_add(1)
            .ok_or_else(|| invalid_presentation("XML event count overflow"))?;
        if self.events > MAX_XML_EVENTS {
            return Err(invalid_presentation(format!(
                "OOXML part contains more than {MAX_XML_EVENTS} XML events"
            )));
        }
        match event {
            Event::Start(_) => {
                self.depth = self
                    .depth
                    .checked_add(1)
                    .ok_or_else(|| invalid_presentation("XML depth overflow"))?;
                if self.depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(format!(
                        "OOXML part exceeds the {MAX_XML_DEPTH}-level XML depth limit"
                    )));
                }
            }
            Event::End(_) => {
                self.depth = self.depth.saturating_sub(1);
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            _ => {}
        }
        Ok(())
    }
}

fn record_captured_paragraph_event(count: &mut usize) -> AppResult<()> {
    *count = count
        .checked_add(1)
        .ok_or_else(|| invalid_presentation("Captured paragraph event count overflow"))?;
    if *count > MAX_CAPTURED_PARAGRAPH_EVENTS {
        return Err(invalid_presentation(format!(
            "OOXML text body contains more than {MAX_CAPTURED_PARAGRAPH_EVENTS} captured paragraph events"
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NamespaceBinding {
    Prefixed(String),
    Default,
    Local(String, &'static str),
}

impl NamespaceBinding {
    fn tag(&self, local: &str) -> String {
        match self {
            Self::Prefixed(prefix) | Self::Local(prefix, _) => format!("{prefix}:{local}"),
            Self::Default => local.to_owned(),
        }
    }

    fn local_xmlns_attr(&self) -> String {
        match self {
            Self::Local(prefix, namespace_uri) => format!(" xmlns:{prefix}=\"{namespace_uri}\""),
            Self::Prefixed(_) | Self::Default => String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SlideNamespaces {
    presentation: NamespaceBinding,
    drawing: NamespaceBinding,
    conformance: OoxmlConformance,
}

impl SlideNamespaces {
    fn standard() -> Self {
        Self {
            presentation: NamespaceBinding::Prefixed("p".to_owned()),
            drawing: NamespaceBinding::Prefixed("a".to_owned()),
            conformance: OoxmlConformance::Transitional,
        }
    }
}

fn is_valid_xml_1_0_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000D}'
            | '\u{0020}'..='\u{D7FF}'
            | '\u{E000}'..='\u{FFFD}'
            | '\u{10000}'..='\u{10FFFF}'
    )
}

fn sanitize_xml_text(input: &str) -> Cow<'_, str> {
    if input.chars().all(is_valid_xml_1_0_char) {
        Cow::Borrowed(input)
    } else {
        Cow::Owned(
            input
                .chars()
                .filter(|&ch| is_valid_xml_1_0_char(ch))
                .collect(),
        )
    }
}

fn choose_unused_prefix(
    preferred: &str,
    fallback: &str,
    bound_prefixes: &HashSet<String>,
) -> String {
    if !bound_prefixes.contains(preferred) {
        return preferred.to_owned();
    }
    if !bound_prefixes.contains(fallback) {
        return fallback.to_owned();
    }
    for index in 1.. {
        let candidate = format!("{preferred}{index}");
        if !bound_prefixes.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!("unbounded prefix search")
}

fn resolve_slide_namespaces(xml: &[u8]) -> AppResult<SlideNamespaces> {
    let mut reader = NsReader::from_reader(xml);
    let mut bound_prefixes = HashSet::new();
    let mut presentation_prefixed = None::<String>;
    let mut presentation_default = false;
    let mut drawing_prefixed = None::<String>;
    let mut drawing_default = false;
    let mut conformance = OoxmlConformance::Transitional;
    let mut guard = XmlLoopGuard::new();

    loop {
        let event = reader.read_event().map_err(xml_error)?;
        guard.observe(&event)?;
        match event {
            Event::Start(root) | Event::Empty(root) => {
                for attribute in root.attributes() {
                    let attribute = attribute.map_err(xml_error)?;
                    let key = attribute.key.as_ref();
                    if key == b"xmlns" {
                        let value = attribute
                            .decoded_and_normalized_value(
                                quick_xml::XmlVersion::default(),
                                reader.decoder(),
                            )
                            .map_err(xml_error)?;
                        if matches!(
                            value.as_ref(),
                            STRICT_PRESENTATION_NS
                                | STRICT_DRAWING_NS
                                | STRICT_OFFICE_RELATIONSHIPS_NS
                        ) {
                            conformance = OoxmlConformance::Strict;
                        }
                        if is_presentation_namespace(value.as_ref()) {
                            presentation_default = true;
                        } else if is_drawing_namespace(value.as_ref()) {
                            drawing_default = true;
                        }
                    } else if let Some(prefix_bytes) = key.strip_prefix(b"xmlns:") {
                        let prefix = reader
                            .decoder()
                            .decode(prefix_bytes)
                            .map_err(xml_error)?
                            .into_owned();
                        let value = attribute
                            .decoded_and_normalized_value(
                                quick_xml::XmlVersion::default(),
                                reader.decoder(),
                            )
                            .map_err(xml_error)?;
                        if matches!(
                            value.as_ref(),
                            STRICT_PRESENTATION_NS
                                | STRICT_DRAWING_NS
                                | STRICT_OFFICE_RELATIONSHIPS_NS
                        ) {
                            conformance = OoxmlConformance::Strict;
                        }
                        bound_prefixes.insert(prefix.clone());
                        if is_presentation_namespace(value.as_ref())
                            && (presentation_prefixed.is_none() || prefix == "p")
                        {
                            presentation_prefixed = Some(prefix);
                        } else if is_drawing_namespace(value.as_ref())
                            && (drawing_prefixed.is_none() || prefix == "a")
                        {
                            drawing_prefixed = Some(prefix);
                        }
                    }
                }
                break;
            }
            Event::Eof => break,
            _ => {}
        }
    }

    let presentation = if let Some(prefix) = presentation_prefixed {
        NamespaceBinding::Prefixed(prefix)
    } else if presentation_default {
        NamespaceBinding::Default
    } else {
        let prefix = choose_unused_prefix("p", "pml", &bound_prefixes);
        bound_prefixes.insert(prefix.clone());
        NamespaceBinding::Local(prefix, conformance.presentation_ns())
    };

    let drawing = if let Some(prefix) = drawing_prefixed {
        NamespaceBinding::Prefixed(prefix)
    } else if drawing_default {
        NamespaceBinding::Default
    } else {
        let prefix = choose_unused_prefix("a", "dml", &bound_prefixes);
        NamespaceBinding::Local(prefix, conformance.drawing_ns())
    };

    Ok(SlideNamespaces {
        presentation,
        drawing,
        conformance,
    })
}

fn find_slide_notes_part(package: &Package<'_>, slide_path: &str) -> AppResult<Option<String>> {
    let rels_path = relationships_part_name(slide_path);
    let Some(rels_xml) = package.optional_part(&rels_path)? else {
        return Ok(None);
    };
    for relationship in parse_relationships(rels_xml)? {
        if !is_internal_target_mode(relationship.target_mode.as_deref())? {
            continue;
        }
        if !relationship.relationship_type.ends_with("/notesSlide") {
            continue;
        }
        let target = resolve_relationship_target(slide_path, &relationship.target)?;
        if package.contains(&target) {
            return Ok(Some(target));
        }
    }
    Ok(None)
}

fn is_non_notes_body_placeholder(placeholder_type: Option<&str>) -> bool {
    matches!(
        placeholder_type,
        Some("sldImg" | "sldNum" | "hdr" | "ftr" | "dt")
    )
}

fn select_notes_body(shapes: &[ShapeInfo]) -> Option<&ShapeInfo> {
    shapes
        .iter()
        .find(|shape| shape.has_text_body && shape.placeholder_type.as_deref() == Some("body"))
        .or_else(|| {
            shapes.iter().find(|shape| {
                shape.has_text_body
                    && !is_non_notes_body_placeholder(shape.placeholder_type.as_deref())
            })
        })
}

fn is_strict_ooxml_xml(xml: &[u8]) -> AppResult<bool> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut guard = XmlLoopGuard::new();
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        guard.observe(&event)?;
        match event {
            Event::Start(root) | Event::Empty(root) => {
                for attribute in root.attributes() {
                    let attribute = attribute.map_err(xml_error)?;
                    let key = attribute.key.as_ref();
                    if key == b"xmlns" || key.starts_with(b"xmlns:") {
                        let value = attribute
                            .decoded_and_normalized_value(
                                quick_xml::XmlVersion::default(),
                                reader.decoder(),
                            )
                            .map_err(xml_error)?;
                        if matches!(
                            value.as_ref(),
                            STRICT_PRESENTATION_NS
                                | STRICT_DRAWING_NS
                                | STRICT_OFFICE_RELATIONSHIPS_NS
                        ) {
                            return Ok(true);
                        }
                    }
                }
                return Ok(false);
            }
            Event::Eof => return Ok(false),
            _ => {}
        }
    }
}

fn next_notes_slide_path(package: &Package<'_>) -> AppResult<String> {
    for index in 1..=MAX_ENTRIES {
        let candidate = format!("ppt/notesSlides/notesSlide{index}.xml");
        if !package.contains_ignore_ascii_case(&candidate)
            && !package.contains_ignore_ascii_case(&relationships_part_name(&candidate))
        {
            return Ok(candidate);
        }
    }
    Err(invalid_presentation(
        "Cannot allocate a new notesSlide part name",
    ))
}

fn new_notes_slide_xml(notes: &str, strict: bool) -> AppResult<Vec<u8>> {
    let presentation_ns = if strict {
        STRICT_PRESENTATION_NS
    } else {
        PRESENTATION_NS
    };
    let drawing_ns = if strict {
        STRICT_DRAWING_NS
    } else {
        DRAWING_NS
    };
    let rels_ns = if strict {
        STRICT_OFFICE_RELATIONSHIPS_NS
    } else {
        OFFICE_RELATIONSHIPS_NS
    };

    let paragraphs = split_text_lines(notes)
        .into_iter()
        .map(|line| {
            let sanitized = sanitize_xml_text(line);
            let escaped = quick_xml::escape::escape(sanitized.as_ref());
            format!("<a:p><a:r><a:t xml:space=\"preserve\">{escaped}</a:t></a:r></a:p>")
        })
        .collect::<String>();

    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:notes xmlns:a=\"{drawing_ns}\" xmlns:r=\"{rels_ns}\" xmlns:p=\"{presentation_ns}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Slide Image Placeholder 1\"/><p:cNvSpPr><a:spLocks noGrp=\"1\" noRot=\"1\" noChangeAspect=\"1\"/></p:cNvSpPr><p:nvPr><p:ph type=\"sldImg\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Notes Placeholder 2\"/><p:cNvSpPr><a:spLocks noGrp=\"1\"/></p:cNvSpPr><p:nvPr><p:ph type=\"body\" idx=\"1\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>{paragraphs}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>"
    );
    let bytes = xml.into_bytes();
    ensure_xml_limit(&bytes)?;
    Ok(bytes)
}

fn new_relationships_xml(relationships: &[Relationship]) -> AppResult<Vec<u8>> {
    let mut writer = Writer::new(Vec::with_capacity(256 + relationships.len() * 160));
    writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">"
            )
            .as_bytes(),
        )
        .map_err(AppError::from)?;
    for relationship in relationships {
        write_relationship(&mut writer, relationship)?;
    }
    writer
        .get_mut()
        .write_all(b"</Relationships>")
        .map_err(AppError::from)?;
    let bytes = writer.into_inner();
    ensure_xml_limit(&bytes)?;
    Ok(bytes)
}

pub(super) fn update_slide_notes(
    package: &mut Package<'_>,
    slide_path: &str,
    notes: &str,
) -> AppResult<()> {
    if let Some(notes_path) = find_slide_notes_part(package, slide_path)? {
        let notes_xml = package.part(&notes_path)?.to_vec();
        let shapes = parse_shapes(&notes_xml)?;
        let updated = if let Some(body_shape) = select_notes_body(&shapes) {
            rewrite_shape_text_by_index(&notes_xml, &[(body_shape.shape_index, notes.to_owned())])?
        } else {
            let mut ids = slide_drawing_ids(&notes_xml)?;
            let id = ids
                .allocate()
                .ok_or_else(|| invalid_presentation("Shape ID space is full"))?;
            append_text_shape(&notes_xml, id, "body", notes, 3_600_000)?
        };
        package.try_set_part(notes_path, updated)?;
        return Ok(());
    }

    if notes.is_empty() {
        return Ok(());
    }

    let strict = is_strict_ooxml_xml(package.part(slide_path)?)?
        || is_strict_ooxml_xml(package.part(package.presentation_part())?)?;
    let notes_path = next_notes_slide_path(package)?;
    let notes_xml = new_notes_slide_xml(notes, strict)?;

    let slide_rel_type = if strict {
        STRICT_SLIDE_RELATIONSHIP_TYPE
    } else {
        SLIDE_RELATIONSHIP_TYPE
    };
    let notes_slide_rel_type = if strict {
        STRICT_NOTES_SLIDE_RELATIONSHIP_TYPE
    } else {
        NOTES_SLIDE_RELATIONSHIP_TYPE
    };
    let notes_master_rel_type = if strict {
        STRICT_NOTES_MASTER_RELATIONSHIP_TYPE
    } else {
        NOTES_MASTER_RELATIONSHIP_TYPE
    };

    let mut notes_rels = vec![Relationship {
        id: "rId1".to_owned(),
        relationship_type: slide_rel_type.to_owned(),
        target: relative_target(&notes_path, slide_path)?,
        target_mode: None,
    }];
    if let Some(notes_master_path) = find_presentation_notes_master(package)? {
        notes_rels.push(Relationship {
            id: "rId2".to_owned(),
            relationship_type: notes_master_rel_type.to_owned(),
            target: relative_target(&notes_path, &notes_master_path)?,
            target_mode: None,
        });
    }
    let notes_rels_xml = new_relationships_xml(&notes_rels)?;

    let slide_rels_path = relationships_part_name(slide_path);
    let updated_slide_rels = if let Some(existing_rels_xml) = package
        .optional_part(&slide_rels_path)?
        .map(ToOwned::to_owned)
    {
        let existing = parse_relationships(&existing_rels_xml)?;
        let rel_id = next_relationship_id(&existing);
        let new_rel = Relationship {
            id: rel_id,
            relationship_type: notes_slide_rel_type.to_owned(),
            target: relative_target(slide_path, &notes_path)?,
            target_mode: None,
        };
        let modified = modify_relationships(
            &existing_rels_xml,
            &HashSet::new(),
            &HashMap::new(),
            &[new_rel],
        )?;
        ensure_xml_limit(&modified)?;
        modified
    } else {
        new_relationships_xml(&[Relationship {
            id: "rId1".to_owned(),
            relationship_type: notes_slide_rel_type.to_owned(),
            target: relative_target(slide_path, &notes_path)?,
            target_mode: None,
        }])?
    };

    let updated_content_types = modify_content_types(
        package.part(CONTENT_TYPES_PART)?,
        &[],
        &[(notes_path.clone(), NOTES_SLIDE_CONTENT_TYPE.to_owned())],
    )?;
    ensure_xml_limit(&updated_content_types)?;

    package.try_set_part(notes_path.clone(), notes_xml)?;
    package.try_set_part(relationships_part_name(&notes_path), notes_rels_xml)?;
    package.try_set_part(slide_rels_path, updated_slide_rels)?;
    package.try_set_part(CONTENT_TYPES_PART.to_owned(), updated_content_types)?;
    Ok(())
}

pub(super) fn inspect_slide(
    package: &Package<'_>,
    slide_path: &str,
) -> AppResult<PresentationSlideText> {
    let shapes = parse_shapes(package.part(slide_path)?)?;
    let (title, body) = select_title_and_body(&shapes);
    let notes = if let Some(notes_path) = find_slide_notes_part(package, slide_path)? {
        let notes_shapes = parse_shapes(package.part(&notes_path)?)?;
        select_notes_body(&notes_shapes).map_or_else(String::new, |shape| shape.text.clone())
    } else {
        String::new()
    };
    Ok(PresentationSlideText {
        title: title.map_or_else(String::new, |shape| shape.text.clone()),
        body: body.map_or_else(String::new, |shape| shape.text.clone()),
        notes,
    })
}

fn resolve_namespace<'a>(resolved: &'a ResolveResult<'a>) -> Option<&'a str> {
    match resolved {
        ResolveResult::Bound(ns) => std::str::from_utf8(ns.as_ref()).ok(),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CapturedNamespace {
    Drawing,
    Presentation,
    MarkupCompatibility,
    Other,
}

impl CapturedNamespace {
    fn from_resolved(resolved: &ResolveResult<'_>) -> Self {
        match resolve_namespace(resolved) {
            Some(ns) if is_drawing_namespace(ns) => Self::Drawing,
            Some(ns) if is_presentation_namespace(ns) => Self::Presentation,
            Some(ns) if is_markup_compatibility_namespace(ns) => Self::MarkupCompatibility,
            _ => Self::Other,
        }
    }
}

#[derive(Clone)]
struct CapturedEvent {
    namespace: CapturedNamespace,
    event: Event<'static>,
}

struct AltContentState {
    saw_choice: bool,
    element_depth: usize,
}

enum AltContentAction {
    Continue,
    SkipSubtree,
}

fn track_alt_content_start(
    stack: &mut Vec<AltContentState>,
    namespace: CapturedNamespace,
    local: &[u8],
) -> AltContentAction {
    if namespace == CapturedNamespace::MarkupCompatibility {
        if local == b"AlternateContent" {
            stack.push(AltContentState {
                saw_choice: false,
                element_depth: 1,
            });
            return AltContentAction::Continue;
        }
        if let Some(top) = stack.last_mut() {
            if top.element_depth == 1 {
                if local == b"Choice" {
                    if top.saw_choice {
                        return AltContentAction::SkipSubtree;
                    }
                    top.saw_choice = true;
                    top.element_depth += 1;
                    return AltContentAction::Continue;
                }
                if local == b"Fallback" {
                    if top.saw_choice {
                        return AltContentAction::SkipSubtree;
                    }
                    top.element_depth += 1;
                    return AltContentAction::Continue;
                }
            }
        }
    }
    if let Some(top) = stack.last_mut() {
        top.element_depth += 1;
    }
    AltContentAction::Continue
}

fn track_alt_content_empty(
    stack: &mut [AltContentState],
    namespace: CapturedNamespace,
    local: &[u8],
) {
    if namespace == CapturedNamespace::MarkupCompatibility && local == b"Choice" {
        if let Some(top) = stack.last_mut() {
            if top.element_depth == 1 {
                top.saw_choice = true;
            }
        }
    }
}

fn track_alt_content_end(stack: &mut Vec<AltContentState>) {
    if let Some(top) = stack.last_mut() {
        top.element_depth = top.element_depth.saturating_sub(1);
        if top.element_depth == 0 {
            stack.pop();
        }
    }
}

pub(super) fn parse_shapes(xml: &[u8]) -> AppResult<Vec<ShapeInfo>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut shapes = Vec::new();
    let mut next_shape_index = 0_usize;
    let mut current: Option<ShapeInfo> = None;
    let mut shape_depth = 0_usize;
    let mut in_text_body = false;
    let mut paragraph_depth = 0_usize;
    let mut ppr_depth = 0_usize;
    let mut in_text = false;
    let mut paragraphs: Vec<String> = Vec::new();
    let mut alt_content_stack: Vec<AltContentState> = Vec::new();
    let mut skip_alt_depth = 0_usize;
    let mut guard = XmlLoopGuard::new();
    loop {
        let (resolved, event) = reader.read_resolved_event().map_err(xml_error)?;
        let namespace = CapturedNamespace::from_resolved(&resolved);
        guard.observe(&event)?;
        if skip_alt_depth > 0 {
            match event {
                Event::Start(_) => skip_alt_depth += 1,
                Event::End(_) => skip_alt_depth -= 1,
                Event::Eof => break,
                _ => {}
            }
            continue;
        }
        match event {
            Event::Start(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if matches!(
                    track_alt_content_start(&mut alt_content_stack, namespace, name),
                    AltContentAction::SkipSubtree
                ) {
                    skip_alt_depth = 1;
                    continue;
                }
                if namespace == CapturedNamespace::Presentation
                    && name == b"sp"
                    && current.is_none()
                {
                    let shape_index = next_shape_index;
                    next_shape_index += 1;
                    current = Some(ShapeInfo {
                        shape_index,
                        id: String::new(),
                        placeholder_type: None,
                        text: String::new(),
                        has_text_body: false,
                    });
                    shape_depth = 1;
                    in_text_body = false;
                    paragraph_depth = 0;
                    ppr_depth = 0;
                    in_text = false;
                    paragraphs.clear();
                } else if let Some(shape) = current.as_mut() {
                    shape_depth += 1;
                    if ppr_depth > 0 {
                        ppr_depth += 1;
                    } else if namespace == CapturedNamespace::Presentation
                        && name == b"cNvPr"
                        && shape.id.is_empty()
                    {
                        shape.id = required_attribute(&event, b"id", reader.decoder())?;
                    } else if namespace == CapturedNamespace::Presentation && name == b"ph" {
                        shape.placeholder_type =
                            optional_attribute(&event, b"type", reader.decoder())?
                                .or_else(|| Some("body".to_owned()));
                    } else if namespace == CapturedNamespace::Presentation && name == b"txBody" {
                        shape.has_text_body = true;
                        in_text_body = true;
                        paragraph_depth = 0;
                        ppr_depth = 0;
                        paragraphs.clear();
                    } else if in_text_body && namespace == CapturedNamespace::Drawing {
                        if name == b"p" {
                            paragraphs.push(String::new());
                            paragraph_depth += 1;
                        } else if name == b"pPr" && paragraph_depth > 0 {
                            ppr_depth = 1;
                        } else if name == b"t" {
                            in_text = true;
                        } else if name == b"br" {
                            append_paragraph_text(&mut paragraphs, "\n");
                        } else if name == b"tab" && paragraph_depth > 0 {
                            append_paragraph_text(&mut paragraphs, "\t");
                        }
                    }
                }
            }
            Event::Empty(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                track_alt_content_empty(&mut alt_content_stack, namespace, name);
                if let Some(shape) = current.as_mut() {
                    if ppr_depth > 0 {
                        continue;
                    }
                    if namespace == CapturedNamespace::Presentation
                        && name == b"cNvPr"
                        && shape.id.is_empty()
                    {
                        shape.id = required_attribute(&event, b"id", reader.decoder())?;
                    } else if namespace == CapturedNamespace::Presentation && name == b"ph" {
                        shape.placeholder_type =
                            optional_attribute(&event, b"type", reader.decoder())?
                                .or_else(|| Some("body".to_owned()));
                    } else if namespace == CapturedNamespace::Presentation && name == b"txBody" {
                        shape.has_text_body = true;
                    } else if in_text_body && namespace == CapturedNamespace::Drawing {
                        if name == b"p" {
                            paragraphs.push(String::new());
                        } else if name == b"br" {
                            append_paragraph_text(&mut paragraphs, "\n");
                        } else if name == b"tab" && paragraph_depth > 0 {
                            append_paragraph_text(&mut paragraphs, "\t");
                        }
                    }
                }
            }
            Event::Text(event) if in_text => {
                if current.is_some() {
                    let decoded = event.decode().map_err(xml_error)?;
                    let text = quick_xml::escape::unescape(&decoded)
                        .map_err(xml_error)?
                        .into_owned();
                    append_paragraph_text(&mut paragraphs, &text);
                }
            }
            Event::CData(event) if in_text => {
                if current.is_some() {
                    let text = event.decode().map_err(xml_error)?;
                    append_paragraph_text(&mut paragraphs, &text);
                }
            }
            Event::GeneralRef(event) if in_text => {
                if current.is_some() {
                    let text = decode_general_ref(&event)?;
                    append_paragraph_text(&mut paragraphs, &text);
                }
            }
            Event::End(event) => {
                track_alt_content_end(&mut alt_content_stack);
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if current.is_some() {
                    if ppr_depth > 0 {
                        ppr_depth -= 1;
                    } else if namespace == CapturedNamespace::Drawing && name == b"t" {
                        in_text = false;
                    } else if namespace == CapturedNamespace::Drawing
                        && name == b"p"
                        && paragraph_depth > 0
                    {
                        paragraph_depth -= 1;
                    } else if namespace == CapturedNamespace::Presentation && name == b"txBody" {
                        if let Some(shape) = current.as_mut() {
                            shape.text = paragraphs.join("\n");
                        }
                        paragraphs.clear();
                        in_text_body = false;
                        paragraph_depth = 0;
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
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(shapes)
}

fn decode_general_ref(event: &quick_xml::events::BytesRef<'_>) -> AppResult<String> {
    if let Some(value) = event.resolve_char_ref().map_err(xml_error)? {
        Ok(value.to_string())
    } else {
        match event.decode().map_err(xml_error)?.as_ref() {
            "amp" => Ok("&".to_owned()),
            "lt" => Ok("<".to_owned()),
            "gt" => Ok(">".to_owned()),
            "apos" => Ok("'".to_owned()),
            "quot" => Ok("\"".to_owned()),
            entity => Err(invalid_presentation(format!(
                "Unknown XML entity reference: &{entity};"
            ))),
        }
    }
}

fn append_paragraph_text(paragraphs: &mut Vec<String>, text: &str) {
    if text.is_empty() {
        return;
    }
    if let Some(current) = paragraphs.last_mut() {
        current.push_str(text);
    } else {
        paragraphs.push(text.to_owned());
    }
}

fn is_chrome_placeholder(placeholder_type: Option<&str>) -> bool {
    matches!(placeholder_type, Some("ftr" | "dt" | "sldNum" | "hdr"))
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
            shapes.iter().find(|shape| {
                shape.has_text_body
                    && !is_chrome_placeholder(shape.placeholder_type.as_deref())
                    && !shape.text.is_empty()
            })
        });
    let body = shapes
        .iter()
        .find(|shape| {
            shape.has_text_body
                && matches!(
                    shape.placeholder_type.as_deref(),
                    Some("body" | "obj" | "subTitle")
                )
                && title.map(|title| title.shape_index) != Some(shape.shape_index)
        })
        .or_else(|| {
            shapes.iter().find(|shape| {
                shape.has_text_body
                    && !is_chrome_placeholder(shape.placeholder_type.as_deref())
                    && title.map(|title| title.shape_index) != Some(shape.shape_index)
            })
        });
    (title, body)
}

fn slide_drawing_ids(xml: &[u8]) -> AppResult<NumericIds> {
    ensure_xml_limit(xml)?;
    let mut ids = NumericIds::new(1, u32::MAX);
    let mut reader = Reader::from_reader(xml);
    let mut guard = XmlLoopGuard::new();
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        guard.observe(&event)?;
        match event {
            Event::Start(element) | Event::Empty(element)
                if element.local_name().as_ref() == b"cNvPr" =>
            {
                if let Some(raw) = optional_attribute_exact(&element, b"id", reader.decoder())? {
                    if let Ok(id) = raw.parse::<u32>() {
                        ids.reserve(id);
                    }
                }
            }
            Event::Empty(element) if element.local_name().as_ref() == b"spTree" => {
                ids.reserve(1);
            }
            Event::Eof => return Ok(ids),
            _ => {}
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ShapeRect {
    pub(super) x: u32,
    pub(super) y: u32,
    pub(super) cx: u32,
    pub(super) cy: u32,
}

fn scale_emu(value: u32, actual_dim: u32, default_dim: u32) -> u32 {
    let scaled = (u64::from(value) * u64::from(actual_dim)) / u64::from(default_dim);
    u32::try_from(scaled).unwrap_or(u32::MAX)
}

pub(super) fn fallback_text_rect(placeholder_type: &str, slide_size: SlideSize) -> ShapeRect {
    let (default_y, default_cy) = if placeholder_type == "title" {
        (300_000_u32, 800_000_u32)
    } else {
        (1_300_000_u32, 4_000_000_u32)
    };
    ShapeRect {
        x: scale_emu(457_200, slide_size.cx, DEFAULT_SLIDE_CX),
        y: scale_emu(default_y, slide_size.cy, DEFAULT_SLIDE_CY),
        cx: scale_emu(8_229_600, slide_size.cx, DEFAULT_SLIDE_CX).max(1),
        cy: scale_emu(default_cy, slide_size.cy, DEFAULT_SLIDE_CY).max(1),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PlaceholderSpec {
    pub(super) placeholder_type: Option<String>,
    pub(super) idx: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct SlideLayoutInfo {
    pub(super) layout_type: Option<String>,
    pub(super) title_placeholder: Option<PlaceholderSpec>,
    pub(super) body_placeholder: Option<PlaceholderSpec>,
    has_content_title: bool,
    has_content_body: bool,
}

impl SlideLayoutInfo {
    pub(super) fn is_content_layout(&self) -> bool {
        if matches!(
            self.layout_type.as_deref(),
            Some("title" | "blank" | "secHead" | "titleOnly")
        ) {
            return false;
        }
        self.layout_type.as_deref() == Some("obj")
            || (self.has_content_title && self.has_content_body)
    }
}

pub(super) fn parse_slide_layout_info(xml: &[u8]) -> AppResult<SlideLayoutInfo> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut info = SlideLayoutInfo::default();
    let mut fallback_title: Option<PlaceholderSpec> = None;
    let mut fallback_body: Option<PlaceholderSpec> = None;
    let mut shape_depth = 0_usize;
    let mut alt_content_stack: Vec<AltContentState> = Vec::new();
    let mut skip_alt_depth = 0_usize;
    let mut guard = XmlLoopGuard::new();
    loop {
        let (resolved, event) = reader.read_resolved_event().map_err(xml_error)?;
        let namespace = CapturedNamespace::from_resolved(&resolved);
        guard.observe(&event)?;
        if skip_alt_depth > 0 {
            match event {
                Event::Start(_) => skip_alt_depth += 1,
                Event::End(_) => skip_alt_depth -= 1,
                Event::Eof => break,
                _ => {}
            }
            continue;
        }
        match event {
            Event::Start(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if matches!(
                    track_alt_content_start(&mut alt_content_stack, namespace, name),
                    AltContentAction::SkipSubtree
                ) {
                    skip_alt_depth = 1;
                    continue;
                }
                if namespace == CapturedNamespace::Presentation && name == b"sldLayout" {
                    info.layout_type = optional_attribute_exact(&event, b"type", reader.decoder())?;
                } else if namespace == CapturedNamespace::Presentation
                    && name == b"sp"
                    && shape_depth == 0
                {
                    shape_depth = 1;
                } else if shape_depth > 0 {
                    shape_depth += 1;
                    if namespace == CapturedNamespace::Presentation && name == b"ph" {
                        record_layout_placeholder(
                            &mut info,
                            &mut fallback_title,
                            &mut fallback_body,
                            optional_attribute_exact(&event, b"type", reader.decoder())?,
                            optional_attribute_exact(&event, b"idx", reader.decoder())?,
                        );
                    }
                }
            }
            Event::Empty(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                track_alt_content_empty(&mut alt_content_stack, namespace, name);
                if namespace == CapturedNamespace::Presentation && name == b"sldLayout" {
                    info.layout_type = optional_attribute_exact(&event, b"type", reader.decoder())?;
                } else if shape_depth > 0
                    && namespace == CapturedNamespace::Presentation
                    && name == b"ph"
                {
                    record_layout_placeholder(
                        &mut info,
                        &mut fallback_title,
                        &mut fallback_body,
                        optional_attribute_exact(&event, b"type", reader.decoder())?,
                        optional_attribute_exact(&event, b"idx", reader.decoder())?,
                    );
                }
            }
            Event::End(_) => {
                track_alt_content_end(&mut alt_content_stack);
                if shape_depth > 0 {
                    shape_depth = shape_depth.saturating_sub(1);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if info.title_placeholder.is_none() {
        info.title_placeholder = fallback_title;
    }
    if info.body_placeholder.is_none() {
        info.body_placeholder = fallback_body;
    }
    Ok(info)
}

fn record_layout_placeholder(
    info: &mut SlideLayoutInfo,
    fallback_title: &mut Option<PlaceholderSpec>,
    fallback_body: &mut Option<PlaceholderSpec>,
    placeholder_type: Option<String>,
    idx: Option<String>,
) {
    let spec = PlaceholderSpec {
        placeholder_type,
        idx,
    };
    match spec.placeholder_type.as_deref() {
        Some("title") => {
            info.has_content_title = true;
            if info.title_placeholder.is_none() {
                info.title_placeholder = Some(spec);
            }
        }
        Some("ctrTitle") if fallback_title.is_none() => {
            *fallback_title = Some(spec);
        }
        None | Some("body" | "obj") => {
            info.has_content_body = true;
            if info.body_placeholder.is_none() {
                info.body_placeholder = Some(spec);
            }
        }
        Some("subTitle") if fallback_body.is_none() => {
            *fallback_body = Some(spec);
        }
        _ => {}
    }
}

#[cfg(test)]
pub(super) fn update_slide_text(xml: &[u8], title: &str, body: &str) -> AppResult<Vec<u8>> {
    update_slide_text_with_size(xml, title, body, SlideSize::default())
}

pub(super) fn update_slide_text_with_size(
    xml: &[u8],
    title: &str,
    body: &str,
    slide_size: SlideSize,
) -> AppResult<Vec<u8>> {
    let shapes = parse_shapes(xml)?;
    let (title_shape, body_shape) = select_title_and_body(&shapes);
    let mut replacements = Vec::new();
    if let Some(shape) = title_shape {
        replacements.push((shape.shape_index, title.to_owned()));
    }
    if let Some(shape) = body_shape {
        replacements.push((shape.shape_index, body.to_owned()));
    }
    let mut output = rewrite_shape_text_by_index(xml, &replacements)?;
    if title_shape.is_none() || body_shape.is_none() {
        // Pictures, graphic frames, connectors and groups also own cNvPr IDs, not just text shapes.
        let mut ids = slide_drawing_ids(xml)?;
        for (missing, kind, text) in [
            (title_shape.is_none(), "title", title),
            (body_shape.is_none(), "body", body),
        ] {
            if missing {
                let id = ids
                    .allocate()
                    .ok_or_else(|| invalid_presentation("Shape ID space is full"))?;
                let rect = fallback_text_rect(kind, slide_size);
                output = append_text_shape_with_rect(&output, id, kind, text, rect)?;
            }
        }
    }
    ensure_xml_limit(&output)?;
    Ok(output)
}

#[cfg(test)]
pub(super) fn rewrite_shape_text(
    xml: &[u8],
    replacements: &[(String, String)],
) -> AppResult<Vec<u8>> {
    if replacements.is_empty() {
        return Ok(xml.to_vec());
    }
    let shapes = parse_shapes(xml)?;
    let mut used_indices = HashSet::new();
    let mut indexed = Vec::with_capacity(replacements.len());
    for (id, text) in replacements {
        if let Some(shape) = shapes
            .iter()
            .find(|shape| shape.id == *id && !used_indices.contains(&shape.shape_index))
        {
            used_indices.insert(shape.shape_index);
            indexed.push((shape.shape_index, text.clone()));
        }
    }
    rewrite_shape_text_by_index(xml, &indexed)
}

pub(super) fn rewrite_shape_text_by_index(
    xml: &[u8],
    replacements: &[(usize, String)],
) -> AppResult<Vec<u8>> {
    if replacements.is_empty() {
        return Ok(xml.to_vec());
    }
    ensure_xml_limit(xml)?;
    let namespaces = resolve_slide_namespaces(xml)?;
    let replacements = replacements.iter().cloned().collect::<HashMap<_, _>>();
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
    let mut next_shape_index = 0_usize;
    let mut current_shape_index = None::<usize>;
    let mut shape_depth = 0_usize;
    let mut in_text_body = false;
    let mut txbody_depth = 0_usize;
    let mut capturing_p_depth = 0_usize;
    let mut current_p: Vec<CapturedEvent> = Vec::new();
    let mut captured_paragraphs: Vec<Vec<CapturedEvent>> = Vec::new();
    let mut captured_paragraph_events = 0_usize;
    let mut alt_content_stack: Vec<AltContentState> = Vec::new();
    let mut passthrough_alt_depth = 0_usize;
    let mut guard = XmlLoopGuard::new();
    loop {
        let (resolved, event) = reader.read_resolved_event().map_err(xml_error)?;
        let namespace = CapturedNamespace::from_resolved(&resolved);
        guard.observe(&event)?;
        if capturing_p_depth > 0 {
            match event {
                Event::Start(start) => {
                    shape_depth += 1;
                    txbody_depth += 1;
                    capturing_p_depth += 1;
                    record_captured_paragraph_event(&mut captured_paragraph_events)?;
                    current_p.push(CapturedEvent {
                        namespace,
                        event: Event::Start(start.into_owned()),
                    });
                }
                Event::End(end) => {
                    shape_depth = shape_depth.saturating_sub(1);
                    txbody_depth = txbody_depth.saturating_sub(1);
                    capturing_p_depth -= 1;
                    record_captured_paragraph_event(&mut captured_paragraph_events)?;
                    current_p.push(CapturedEvent {
                        namespace,
                        event: Event::End(end.into_owned()),
                    });
                    if capturing_p_depth == 0 {
                        captured_paragraphs.push(std::mem::take(&mut current_p));
                    }
                }
                Event::Eof => return Err(invalid_presentation("Unexpected end of slide XML")),
                other => {
                    record_captured_paragraph_event(&mut captured_paragraph_events)?;
                    current_p.push(CapturedEvent {
                        namespace,
                        event: other.into_owned(),
                    });
                }
            }
            continue;
        }
        if passthrough_alt_depth > 0 {
            match event {
                Event::Start(start) => {
                    passthrough_alt_depth += 1;
                    writer.write_event(Event::Start(start)).map_err(xml_error)?;
                }
                Event::End(end) => {
                    passthrough_alt_depth -= 1;
                    writer.write_event(Event::End(end)).map_err(xml_error)?;
                }
                Event::Eof => break,
                other => writer.write_event(other).map_err(xml_error)?,
            }
            continue;
        }
        match event {
            Event::Start(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if shape_depth == 0
                    && matches!(
                        track_alt_content_start(&mut alt_content_stack, namespace, name),
                        AltContentAction::SkipSubtree
                    )
                {
                    passthrough_alt_depth = 1;
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                    continue;
                }
                if namespace == CapturedNamespace::Presentation && name == b"sp" && shape_depth == 0
                {
                    shape_depth = 1;
                    current_shape_index = Some(next_shape_index);
                    next_shape_index += 1;
                    in_text_body = false;
                    txbody_depth = 0;
                    captured_paragraphs.clear();
                    captured_paragraph_events = 0;
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                } else {
                    if shape_depth > 0 {
                        shape_depth += 1;
                    }
                    if in_text_body {
                        txbody_depth += 1;
                        if txbody_depth == 2
                            && namespace == CapturedNamespace::Drawing
                            && name == b"p"
                        {
                            capturing_p_depth = 1;
                            current_p.clear();
                            record_captured_paragraph_event(&mut captured_paragraph_events)?;
                            current_p.push(CapturedEvent {
                                namespace: CapturedNamespace::Drawing,
                                event: Event::Start(event.into_owned()),
                            });
                            continue;
                        }
                    } else if namespace == CapturedNamespace::Presentation
                        && name == b"txBody"
                        && current_shape_index
                            .is_some_and(|index| replacements.contains_key(&index))
                    {
                        in_text_body = true;
                        txbody_depth = 1;
                        captured_paragraphs.clear();
                        captured_paragraph_events = 0;
                    }
                    writer.write_event(Event::Start(event)).map_err(xml_error)?;
                }
            }
            Event::Empty(event) => {
                let qualified_name = event.name();
                let name = local_name(qualified_name.as_ref());
                if shape_depth == 0 {
                    track_alt_content_empty(&mut alt_content_stack, namespace, name);
                }
                if in_text_body
                    && txbody_depth == 1
                    && namespace == CapturedNamespace::Drawing
                    && name == b"p"
                {
                    record_captured_paragraph_event(&mut captured_paragraph_events)?;
                    captured_paragraphs.push(vec![CapturedEvent {
                        namespace: CapturedNamespace::Drawing,
                        event: Event::Empty(event.into_owned()),
                    }]);
                } else if namespace == CapturedNamespace::Presentation
                    && name == b"txBody"
                    && current_shape_index.is_some_and(|index| replacements.contains_key(&index))
                {
                    let replacement = &replacements[&current_shape_index.expect("shape index")];
                    let element_name = String::from_utf8_lossy(event.name().as_ref()).into_owned();
                    writer
                        .write_event(Event::Start(event.to_owned()))
                        .map_err(xml_error)?;
                    if !replacement.is_empty() {
                        write_generated_text_body_children(
                            &mut writer,
                            replacement,
                            &namespaces.drawing,
                        )?;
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
                    if namespace == CapturedNamespace::Presentation
                        && name == b"txBody"
                        && txbody_depth == 0
                    {
                        let replacement = &replacements[&current_shape_index.expect("shape index")];
                        write_rewritten_paragraphs(
                            &mut writer,
                            &captured_paragraphs,
                            replacement,
                            reader.decoder(),
                            &namespaces.drawing,
                        )?;
                        captured_paragraphs.clear();
                        captured_paragraph_events = 0;
                        in_text_body = false;
                    }
                }
                if shape_depth > 0 {
                    shape_depth -= 1;
                    if shape_depth == 0 {
                        current_shape_index = None;
                        track_alt_content_end(&mut alt_content_stack);
                    }
                } else {
                    track_alt_content_end(&mut alt_content_stack);
                }
                writer.write_event(Event::End(event)).map_err(xml_error)?;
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

fn sanitize_cloned_paragraph_template(template: &[CapturedEvent]) -> Vec<CapturedEvent> {
    if matches!(
        template,
        [CapturedEvent {
            event: Event::Empty(_),
            ..
        }]
    ) {
        return template.to_vec();
    }
    let mut sanitized = Vec::with_capacity(template.len());
    let mut skip_depth = 0_usize;
    let mut ppr_depth = 0_usize;
    let mut in_kept_run = false;
    let mut run_depth = 0_usize;
    let mut kept_first_run = false;
    let last_index = template.len().saturating_sub(1);

    for (index, captured) in template.iter().enumerate() {
        if index == 0 || index == last_index {
            sanitized.push(captured.clone());
            continue;
        }
        if skip_depth > 0 {
            match &captured.event {
                Event::Start(_) => skip_depth += 1,
                Event::End(_) => skip_depth -= 1,
                _ => {}
            }
            continue;
        }
        if ppr_depth > 0 {
            match &captured.event {
                Event::Start(_) => ppr_depth += 1,
                Event::End(_) => ppr_depth -= 1,
                _ => {}
            }
            sanitized.push(captured.clone());
            continue;
        }

        match &captured.event {
            Event::Start(start) => {
                let qualified_name = start.name();
                let name = local_name(qualified_name.as_ref());
                if captured.namespace == CapturedNamespace::MarkupCompatibility
                    && name == b"AlternateContent"
                {
                    skip_depth = 1;
                } else if captured.namespace == CapturedNamespace::Drawing {
                    match name {
                        b"pPr" => {
                            ppr_depth = 1;
                            sanitized.push(captured.clone());
                        }
                        b"fld" | b"tab" | b"br" => {
                            skip_depth = 1;
                        }
                        b"r" if !in_kept_run => {
                            if !kept_first_run {
                                kept_first_run = true;
                                in_kept_run = true;
                                run_depth = 1;
                                sanitized.push(captured.clone());
                            } else {
                                skip_depth = 1;
                            }
                        }
                        _ => {
                            if in_kept_run {
                                run_depth += 1;
                            }
                            sanitized.push(captured.clone());
                        }
                    }
                } else {
                    if in_kept_run {
                        run_depth += 1;
                    }
                    sanitized.push(captured.clone());
                }
            }
            Event::Empty(empty) => {
                let qualified_name = empty.name();
                let name = local_name(qualified_name.as_ref());
                if captured.namespace == CapturedNamespace::MarkupCompatibility
                    && name == b"AlternateContent"
                {
                    continue;
                }
                if captured.namespace == CapturedNamespace::Drawing
                    && matches!(name, b"fld" | b"tab" | b"br")
                {
                    continue;
                }
                if captured.namespace == CapturedNamespace::Drawing && name == b"r" && !in_kept_run
                {
                    continue;
                }
                sanitized.push(captured.clone());
            }
            Event::End(_) => {
                if in_kept_run {
                    run_depth = run_depth.saturating_sub(1);
                    if run_depth == 0 {
                        in_kept_run = false;
                    }
                }
                sanitized.push(captured.clone());
            }
            _ => {
                sanitized.push(captured.clone());
            }
        }
    }
    sanitized
}

fn write_rewritten_paragraphs(
    writer: &mut Writer<Vec<u8>>,
    captured_paragraphs: &[Vec<CapturedEvent>],
    replacement: &str,
    decoder: quick_xml::Decoder,
    drawing: &NamespaceBinding,
) -> AppResult<()> {
    let lines = split_text_lines(replacement);
    if captured_paragraphs.is_empty() {
        if !replacement.is_empty() {
            for line in lines {
                write_generated_text_paragraph(writer, line, drawing)?;
                ensure_xml_limit(writer.get_ref())?;
            }
        }
        return Ok(());
    }
    let cloned_template = if lines.len() > captured_paragraphs.len() {
        Some(sanitize_cloned_paragraph_template(
            captured_paragraphs.last().expect("non-empty paragraphs"),
        ))
    } else {
        None
    };
    for (index, line) in lines.iter().enumerate() {
        let template = captured_paragraphs
            .get(index)
            .map(Vec::as_slice)
            .unwrap_or_else(|| cloned_template.as_deref().expect("sanitized template"));
        write_paragraph_with_line(writer, template, line, decoder, drawing)?;
        ensure_xml_limit(writer.get_ref())?;
    }
    Ok(())
}

fn write_inline_text_run(
    writer: &mut Writer<Vec<u8>>,
    line: &str,
    drawing: &NamespaceBinding,
) -> AppResult<()> {
    let sanitized = sanitize_xml_text(line);
    let escaped = quick_xml::escape::escape(sanitized.as_ref());
    let r = drawing.tag("r");
    let t = drawing.tag("t");
    let xmlns = drawing.local_xmlns_attr();
    writer
        .get_mut()
        .write_all(
            format!("<{r}{xmlns}><{t} xml:space=\"preserve\">{escaped}</{t}></{r}>").as_bytes(),
        )
        .map_err(AppError::from)
}

struct ParagraphFieldLayout {
    field_texts: Vec<String>,
    slot_has_editable: Vec<bool>,
}

fn extract_paragraph_field_layout(events: &[CapturedEvent]) -> AppResult<ParagraphFieldLayout> {
    let mut field_texts: Vec<String> = Vec::new();
    let mut slot_has_editable: Vec<bool> = vec![false];
    let mut fld_depth = 0_usize;
    let mut alt_content_depth = 0_usize;
    let mut ppr_depth = 0_usize;
    let mut in_text = false;

    for captured in events {
        if alt_content_depth > 0 {
            match &captured.event {
                Event::Start(_) => alt_content_depth += 1,
                Event::End(_) => alt_content_depth -= 1,
                _ => {}
            }
            continue;
        }
        if ppr_depth > 0 {
            match &captured.event {
                Event::Start(_) => ppr_depth += 1,
                Event::End(_) => ppr_depth -= 1,
                _ => {}
            }
            continue;
        }
        match &captured.event {
            Event::Start(start) => {
                let qualified_name = start.name();
                let name = local_name(qualified_name.as_ref());
                if captured.namespace == CapturedNamespace::MarkupCompatibility
                    && name == b"AlternateContent"
                {
                    alt_content_depth = 1;
                } else if captured.namespace == CapturedNamespace::Drawing {
                    if name == b"pPr" && fld_depth == 0 {
                        ppr_depth = 1;
                    } else if name == b"fld" {
                        if fld_depth == 0 {
                            field_texts.push(String::new());
                            slot_has_editable.push(false);
                        }
                        fld_depth += 1;
                    } else if fld_depth > 0 && name == b"t" {
                        in_text = true;
                    } else if fld_depth == 0 && name == b"t" {
                        if let Some(slot) = slot_has_editable.last_mut() {
                            *slot = true;
                        }
                    }
                }
            }
            Event::Empty(empty) => {
                let qualified_name = empty.name();
                let name = local_name(qualified_name.as_ref());
                if captured.namespace == CapturedNamespace::Drawing {
                    if fld_depth == 0 && name == b"fld" {
                        field_texts.push(String::new());
                        slot_has_editable.push(false);
                    } else if fld_depth == 0 && name == b"t" {
                        if let Some(slot) = slot_has_editable.last_mut() {
                            *slot = true;
                        }
                    }
                }
            }
            Event::End(end) if fld_depth > 0 => {
                let qualified_name = end.name();
                let name = local_name(qualified_name.as_ref());
                if captured.namespace == CapturedNamespace::Drawing {
                    if name == b"t" {
                        in_text = false;
                    } else if name == b"fld" {
                        fld_depth -= 1;
                        if fld_depth == 0 {
                            in_text = false;
                        }
                    }
                }
            }
            Event::Text(text) if fld_depth > 0 && in_text => {
                let decoded = text.decode().map_err(xml_error)?;
                let unescaped = quick_xml::escape::unescape(&decoded).map_err(xml_error)?;
                if let Some(field) = field_texts.last_mut() {
                    field.push_str(unescaped.as_ref());
                }
            }
            Event::CData(cdata) if fld_depth > 0 && in_text => {
                let decoded = cdata.decode().map_err(xml_error)?;
                if let Some(field) = field_texts.last_mut() {
                    field.push_str(decoded.as_ref());
                }
            }
            Event::GeneralRef(gref) if fld_depth > 0 && in_text => {
                let decoded = decode_general_ref(gref)?;
                if let Some(field) = field_texts.last_mut() {
                    field.push_str(&decoded);
                }
            }
            _ => {}
        }
    }
    Ok(ParagraphFieldLayout {
        field_texts,
        slot_has_editable,
    })
}

fn distribute_line_across_field_slots<'a>(
    line: &'a str,
    layout: &ParagraphFieldLayout,
) -> Vec<&'a str> {
    let field_count = layout.field_texts.len();
    if field_count == 0 {
        return vec![line];
    }

    let mut slots = vec![""; field_count + 1];
    let mut rest = line;
    let mut start_field = 0_usize;

    while start_field < field_count && !layout.slot_has_editable[start_field] {
        let field_text = layout.field_texts[start_field].as_str();
        if !field_text.is_empty() {
            rest = rest.strip_prefix(field_text).unwrap_or(rest);
        }
        start_field += 1;
    }

    let mut end_field = field_count;
    while end_field > start_field && !layout.slot_has_editable[end_field] {
        let field_text = layout.field_texts[end_field - 1].as_str();
        if !field_text.is_empty() {
            rest = rest.strip_suffix(field_text).unwrap_or(rest);
        }
        end_field -= 1;
    }

    if start_field == end_field {
        slots[start_field] = rest;
        return slots;
    }

    let mut cursor = rest;
    let mut matched = Vec::with_capacity(end_field - start_field + 1);
    let mut all_matched = true;
    for field_text in &layout.field_texts[start_field..end_field] {
        if field_text.is_empty() {
            matched.push("");
        } else if let Some(pos) = cursor.find(field_text.as_str()) {
            matched.push(&cursor[..pos]);
            cursor = &cursor[pos + field_text.len()..];
        } else {
            all_matched = false;
            break;
        }
    }

    if all_matched {
        matched.push(cursor);
        for (offset, segment) in matched.into_iter().enumerate() {
            slots[start_field + offset] = segment;
        }
    } else {
        slots[start_field] = rest;
    }
    slots
}

fn write_slot_text_in_t_element(
    writer: &mut Writer<Vec<u8>>,
    t_start: &BytesStart<'_>,
    slot_text: &str,
    decoder: quick_xml::Decoder,
) -> AppResult<()> {
    let t_tag_name = String::from_utf8_lossy(t_start.name().as_ref()).into_owned();
    let preserved_t = replace_attribute(t_start, b"xml:space", "preserve", decoder)?;
    writer
        .write_event(Event::Start(preserved_t))
        .map_err(xml_error)?;
    writer
        .write_event(Event::Text(BytesText::new(slot_text)))
        .map_err(xml_error)?;
    writer
        .write_event(Event::End(BytesEnd::new(t_tag_name)))
        .map_err(xml_error)
}

fn write_paragraph_with_line(
    writer: &mut Writer<Vec<u8>>,
    events: &[CapturedEvent],
    line: &str,
    decoder: quick_xml::Decoder,
    drawing: &NamespaceBinding,
) -> AppResult<()> {
    let sanitized_line = sanitize_xml_text(line);
    if let [CapturedEvent {
        event: Event::Empty(empty),
        ..
    }] = events
    {
        if sanitized_line.is_empty() {
            return writer
                .write_event(Event::Empty(empty.clone()))
                .map_err(xml_error);
        }
        let name = String::from_utf8_lossy(empty.name().as_ref()).into_owned();
        writer
            .write_event(Event::Start(empty.clone()))
            .map_err(xml_error)?;
        write_inline_text_run(writer, sanitized_line.as_ref(), drawing)?;
        return writer
            .write_event(Event::End(BytesEnd::new(name)))
            .map_err(xml_error);
    }

    let layout = extract_paragraph_field_layout(events)?;
    let slots = distribute_line_across_field_slots(sanitized_line.as_ref(), &layout);
    let mut slot_written = vec![false; slots.len()];
    let mut slot_index = 0_usize;

    let mut skip_depth = 0_usize;
    let mut fld_depth = 0_usize;
    let mut alt_content_depth = 0_usize;
    let mut ppr_depth = 0_usize;
    let last_index = events.len().saturating_sub(1);

    for (index, captured) in events.iter().enumerate() {
        let event = &captured.event;
        if skip_depth > 0 {
            match event {
                Event::Start(_) => skip_depth += 1,
                Event::End(_) => skip_depth -= 1,
                _ => {}
            }
            continue;
        }
        if alt_content_depth > 0 {
            match event {
                Event::Start(_) => alt_content_depth += 1,
                Event::End(_) => alt_content_depth -= 1,
                _ => {}
            }
            writer.write_event(event.clone()).map_err(xml_error)?;
            continue;
        }
        if ppr_depth > 0 {
            match event {
                Event::Start(_) => ppr_depth += 1,
                Event::End(_) => ppr_depth -= 1,
                _ => {}
            }
            writer.write_event(event.clone()).map_err(xml_error)?;
            continue;
        }
        if fld_depth > 0 {
            match event {
                Event::Start(start)
                    if captured.namespace == CapturedNamespace::Drawing
                        && local_name(start.name().as_ref()) == b"fld" =>
                {
                    fld_depth += 1;
                }
                Event::End(end)
                    if captured.namespace == CapturedNamespace::Drawing
                        && local_name(end.name().as_ref()) == b"fld" =>
                {
                    fld_depth -= 1;
                    if fld_depth == 0 {
                        slot_index += 1;
                    }
                }
                _ => {}
            }
            writer.write_event(event.clone()).map_err(xml_error)?;
            continue;
        }

        match event {
            Event::Start(start)
                if captured.namespace == CapturedNamespace::MarkupCompatibility
                    && local_name(start.name().as_ref()) == b"AlternateContent" =>
            {
                alt_content_depth = 1;
                writer
                    .write_event(Event::Start(start.clone()))
                    .map_err(xml_error)?;
            }
            Event::Empty(empty)
                if captured.namespace == CapturedNamespace::MarkupCompatibility
                    && local_name(empty.name().as_ref()) == b"AlternateContent" =>
            {
                writer
                    .write_event(Event::Empty(empty.clone()))
                    .map_err(xml_error)?;
            }
            Event::Start(start)
                if captured.namespace == CapturedNamespace::Drawing
                    && local_name(start.name().as_ref()) == b"pPr" =>
            {
                ppr_depth = 1;
                writer
                    .write_event(Event::Start(start.clone()))
                    .map_err(xml_error)?;
            }
            Event::Start(start)
                if captured.namespace == CapturedNamespace::Drawing
                    && local_name(start.name().as_ref()) == b"fld" =>
            {
                if !slot_written[slot_index] && !slots[slot_index].is_empty() {
                    write_inline_text_run(writer, slots[slot_index], drawing)?;
                    slot_written[slot_index] = true;
                }
                fld_depth = 1;
                writer
                    .write_event(Event::Start(start.clone()))
                    .map_err(xml_error)?;
            }
            Event::Empty(empty)
                if captured.namespace == CapturedNamespace::Drawing
                    && local_name(empty.name().as_ref()) == b"fld" =>
            {
                if !slot_written[slot_index] && !slots[slot_index].is_empty() {
                    write_inline_text_run(writer, slots[slot_index], drawing)?;
                    slot_written[slot_index] = true;
                }
                writer
                    .write_event(Event::Empty(empty.clone()))
                    .map_err(xml_error)?;
                slot_index += 1;
            }
            Event::Start(start)
                if captured.namespace == CapturedNamespace::Drawing
                    && local_name(start.name().as_ref()) == b"t" =>
            {
                let tag_name = String::from_utf8_lossy(start.name().as_ref()).into_owned();
                if !slot_written[slot_index] {
                    write_slot_text_in_t_element(writer, start, slots[slot_index], decoder)?;
                    slot_written[slot_index] = true;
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
            Event::Start(start)
                if captured.namespace == CapturedNamespace::Drawing
                    && matches!(local_name(start.name().as_ref()), b"br" | b"tab") =>
            {
                skip_depth = 1;
            }
            Event::Empty(empty)
                if captured.namespace == CapturedNamespace::Drawing
                    && matches!(local_name(empty.name().as_ref()), b"br" | b"tab") => {}
            Event::Empty(empty)
                if captured.namespace == CapturedNamespace::Drawing
                    && local_name(empty.name().as_ref()) == b"t" =>
            {
                if !slot_written[slot_index] {
                    write_slot_text_in_t_element(writer, empty, slots[slot_index], decoder)?;
                    slot_written[slot_index] = true;
                } else {
                    writer
                        .write_event(Event::Empty(empty.clone()))
                        .map_err(xml_error)?;
                }
            }
            Event::Start(start)
                if !slot_written[slot_index]
                    && captured.namespace == CapturedNamespace::Drawing
                    && local_name(start.name().as_ref()) == b"endParaRPr" =>
            {
                if !slots[slot_index].is_empty() {
                    write_inline_text_run(writer, slots[slot_index], drawing)?;
                    slot_written[slot_index] = true;
                }
                writer
                    .write_event(Event::Start(start.clone()))
                    .map_err(xml_error)?;
            }
            Event::Empty(empty)
                if !slot_written[slot_index]
                    && captured.namespace == CapturedNamespace::Drawing
                    && local_name(empty.name().as_ref()) == b"endParaRPr" =>
            {
                if !slots[slot_index].is_empty() {
                    write_inline_text_run(writer, slots[slot_index], drawing)?;
                    slot_written[slot_index] = true;
                }
                writer
                    .write_event(Event::Empty(empty.clone()))
                    .map_err(xml_error)?;
            }
            Event::End(end)
                if index == last_index
                    && captured.namespace == CapturedNamespace::Drawing
                    && local_name(end.name().as_ref()) == b"p" =>
            {
                if !slot_written[slot_index] && !slots[slot_index].is_empty() {
                    write_inline_text_run(writer, slots[slot_index], drawing)?;
                    slot_written[slot_index] = true;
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

fn write_generated_text_body_children(
    writer: &mut Writer<Vec<u8>>,
    text: &str,
    drawing: &NamespaceBinding,
) -> AppResult<()> {
    let body_pr = drawing.tag("bodyPr");
    let lst_style = drawing.tag("lstStyle");
    let xmlns = drawing.local_xmlns_attr();
    writer
        .get_mut()
        .write_all(format!("<{body_pr}{xmlns}/><{lst_style}{xmlns}/>").as_bytes())
        .map_err(AppError::from)?;
    for line in split_text_lines(text) {
        write_generated_text_paragraph(writer, line, drawing)?;
        ensure_xml_limit(writer.get_ref())?;
    }
    Ok(())
}

fn write_generated_text_paragraph(
    writer: &mut Writer<Vec<u8>>,
    text: &str,
    drawing: &NamespaceBinding,
) -> AppResult<()> {
    let sanitized = sanitize_xml_text(text);
    let escaped = quick_xml::escape::escape(sanitized.as_ref());
    let p = drawing.tag("p");
    let r = drawing.tag("r");
    let t = drawing.tag("t");
    let xmlns = drawing.local_xmlns_attr();
    writer
        .get_mut()
        .write_all(
            format!("<{p}{xmlns}><{r}><{t} xml:space=\"preserve\">{escaped}</{t}></{r}></{p}>")
                .as_bytes(),
        )
        .map_err(AppError::from)
}

fn write_minimal_group_shape_properties(
    writer: &mut Writer<Vec<u8>>,
    shape_id: u32,
    presentation: &NamespaceBinding,
) -> AppResult<()> {
    let group_id = if shape_id == 1 { 0 } else { 1 };
    let xmlns = presentation.local_xmlns_attr();
    let nv_grp_sp_pr = presentation.tag("nvGrpSpPr");
    let c_nv_pr = presentation.tag("cNvPr");
    let c_nv_grp_sp_pr = presentation.tag("cNvGrpSpPr");
    let nv_pr = presentation.tag("nvPr");
    let grp_sp_pr = presentation.tag("grpSpPr");
    writer
        .get_mut()
        .write_all(
            format!(
                "<{nv_grp_sp_pr}{xmlns}><{c_nv_pr} id=\"{group_id}\" name=\"\"/><{c_nv_grp_sp_pr}/><{nv_pr}/></{nv_grp_sp_pr}><{grp_sp_pr}{xmlns}/>"
            )
            .as_bytes(),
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
    let cy = if placeholder_type == "title" {
        800_000
    } else {
        4_000_000
    };
    append_text_shape_with_rect(
        xml,
        id,
        placeholder_type,
        text,
        ShapeRect {
            x: 457_200,
            y,
            cx: 8_229_600,
            cy,
        },
    )
}

fn append_text_shape_with_rect(
    xml: &[u8],
    id: u32,
    placeholder_type: &str,
    text: &str,
    rect: ShapeRect,
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let namespaces = resolve_slide_namespaces(xml)?;
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + text.len() + 512));
    let mut inserted = false;
    let mut sp_tree_depth = 0_usize;
    let mut guard = XmlLoopGuard::new();
    loop {
        let event = reader.read_event().map_err(xml_error)?;
        guard.observe(&event)?;
        match event {
            Event::Start(event)
                if sp_tree_depth == 0 && local_name(event.name().as_ref()) == b"spTree" =>
            {
                sp_tree_depth = 1;
                writer.write_event(Event::Start(event)).map_err(xml_error)?;
            }
            Event::Start(event)
                if sp_tree_depth == 1
                    && !inserted
                    && local_name(event.name().as_ref()) == b"extLst" =>
            {
                write_generated_text_shape_with_prefixes(
                    &mut writer,
                    id,
                    placeholder_type,
                    text,
                    rect,
                    &namespaces,
                )?;
                inserted = true;
                sp_tree_depth += 1;
                writer.write_event(Event::Start(event)).map_err(xml_error)?;
            }
            Event::Start(event) => {
                if sp_tree_depth > 0 {
                    sp_tree_depth += 1;
                }
                writer.write_event(Event::Start(event)).map_err(xml_error)?;
            }
            Event::Empty(event)
                if sp_tree_depth == 0
                    && !inserted
                    && local_name(event.name().as_ref()) == b"spTree" =>
            {
                let tag_name = String::from_utf8_lossy(event.name().as_ref()).into_owned();
                writer.write_event(Event::Start(event)).map_err(xml_error)?;
                write_minimal_group_shape_properties(&mut writer, id, &namespaces.presentation)?;
                write_generated_text_shape_with_prefixes(
                    &mut writer,
                    id,
                    placeholder_type,
                    text,
                    rect,
                    &namespaces,
                )?;
                writer
                    .write_event(Event::End(BytesEnd::new(tag_name)))
                    .map_err(xml_error)?;
                inserted = true;
            }
            Event::Empty(event)
                if sp_tree_depth == 1
                    && !inserted
                    && local_name(event.name().as_ref()) == b"extLst" =>
            {
                write_generated_text_shape_with_prefixes(
                    &mut writer,
                    id,
                    placeholder_type,
                    text,
                    rect,
                    &namespaces,
                )?;
                inserted = true;
                writer.write_event(Event::Empty(event)).map_err(xml_error)?;
            }
            Event::End(event)
                if sp_tree_depth == 1 && local_name(event.name().as_ref()) == b"spTree" =>
            {
                if !inserted {
                    write_generated_text_shape_with_prefixes(
                        &mut writer,
                        id,
                        placeholder_type,
                        text,
                        rect,
                        &namespaces,
                    )?;
                    inserted = true;
                }
                sp_tree_depth = 0;
                writer.write_event(Event::End(event)).map_err(xml_error)?;
            }
            Event::End(event) => {
                sp_tree_depth = sp_tree_depth.saturating_sub(1);
                writer.write_event(Event::End(event)).map_err(xml_error)?;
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

fn format_text_paragraphs(text: &str, drawing: &NamespaceBinding) -> String {
    let a_p = drawing.tag("p");
    let a_r = drawing.tag("r");
    let a_r_pr = drawing.tag("rPr");
    let a_t = drawing.tag("t");
    let a_end_para_r_pr = drawing.tag("endParaRPr");
    split_text_lines(text)
        .into_iter()
        .map(|line| {
            let sanitized = sanitize_xml_text(line);
            let escaped = quick_xml::escape::escape(sanitized.as_ref());
            format!(
                "<{a_p}><{a_r}><{a_r_pr} lang=\"zh-CN\"/><{a_t} xml:space=\"preserve\">{escaped}</{a_t}></{a_r}><{a_end_para_r_pr} lang=\"zh-CN\"/></{a_p}>"
            )
        })
        .collect::<String>()
}

pub(super) fn write_inheriting_placeholder_shape(
    writer: &mut Writer<Vec<u8>>,
    id: u32,
    placeholder: &PlaceholderSpec,
    text: &str,
) -> AppResult<()> {
    write_inheriting_placeholder_shape_with_prefixes(
        writer,
        id,
        placeholder,
        text,
        &SlideNamespaces::standard(),
    )
}

fn write_inheriting_placeholder_shape_with_prefixes(
    writer: &mut Writer<Vec<u8>>,
    id: u32,
    placeholder: &PlaceholderSpec,
    text: &str,
    namespaces: &SlideNamespaces,
) -> AppResult<()> {
    let p = &namespaces.presentation;
    let a = &namespaces.drawing;
    let sp_xmlns = format!("{}{}", p.local_xmlns_attr(), a.local_xmlns_attr());
    let paragraphs = format_text_paragraphs(text, a);

    let p_sp = p.tag("sp");
    let p_nv_sp_pr = p.tag("nvSpPr");
    let p_c_nv_pr = p.tag("cNvPr");
    let p_c_nv_sp_pr = p.tag("cNvSpPr");
    let p_nv_pr = p.tag("nvPr");
    let p_ph = p.tag("ph");
    let p_sp_pr = p.tag("spPr");
    let p_tx_body = p.tag("txBody");

    let a_body_pr = a.tag("bodyPr");
    let a_lst_style = a.tag("lstStyle");

    let mut ph_attrs = String::new();
    if let Some(placeholder_type) = placeholder.placeholder_type.as_deref() {
        let sanitized = sanitize_xml_text(placeholder_type);
        let escaped = quick_xml::escape::escape(sanitized.as_ref());
        ph_attrs.push_str(&format!(" type=\"{escaped}\""));
    }
    if let Some(idx) = placeholder.idx.as_deref() {
        let sanitized = sanitize_xml_text(idx);
        let escaped = quick_xml::escape::escape(sanitized.as_ref());
        ph_attrs.push_str(&format!(" idx=\"{escaped}\""));
    }

    let xml = format!(
        "<{p_sp}{sp_xmlns}><{p_nv_sp_pr}><{p_c_nv_pr} id=\"{id}\" name=\"Office Agentic Text {id}\"/><{p_c_nv_sp_pr}/><{p_nv_pr}><{p_ph}{ph_attrs}/></{p_nv_pr}></{p_nv_sp_pr}><{p_sp_pr}/><{p_tx_body}><{a_body_pr}/><{a_lst_style}/>{paragraphs}</{p_tx_body}></{p_sp}>"
    );
    writer
        .get_mut()
        .write_all(xml.as_bytes())
        .map_err(AppError::from)
}

pub(super) fn write_generated_text_shape(
    writer: &mut Writer<Vec<u8>>,
    id: u32,
    placeholder_type: &str,
    text: &str,
    rect: ShapeRect,
) -> AppResult<()> {
    write_generated_text_shape_with_prefixes(
        writer,
        id,
        placeholder_type,
        text,
        rect,
        &SlideNamespaces::standard(),
    )
}

fn write_generated_text_shape_with_prefixes(
    writer: &mut Writer<Vec<u8>>,
    id: u32,
    placeholder_type: &str,
    text: &str,
    rect: ShapeRect,
    namespaces: &SlideNamespaces,
) -> AppResult<()> {
    let p = &namespaces.presentation;
    let a = &namespaces.drawing;
    let sp_xmlns = format!("{}{}", p.local_xmlns_attr(), a.local_xmlns_attr());
    let sanitized_placeholder = sanitize_xml_text(placeholder_type);
    let escaped_placeholder = quick_xml::escape::escape(sanitized_placeholder.as_ref());
    let paragraphs = format_text_paragraphs(text, a);

    let p_sp = p.tag("sp");
    let p_nv_sp_pr = p.tag("nvSpPr");
    let p_c_nv_pr = p.tag("cNvPr");
    let p_c_nv_sp_pr = p.tag("cNvSpPr");
    let p_nv_pr = p.tag("nvPr");
    let p_ph = p.tag("ph");
    let p_sp_pr = p.tag("spPr");
    let p_tx_body = p.tag("txBody");

    let a_xfrm = a.tag("xfrm");
    let a_off = a.tag("off");
    let a_ext = a.tag("ext");
    let a_prst_geom = a.tag("prstGeom");
    let a_av_lst = a.tag("avLst");
    let a_no_fill = a.tag("noFill");
    let a_ln = a.tag("ln");
    let a_body_pr = a.tag("bodyPr");
    let a_lst_style = a.tag("lstStyle");

    let xml = format!(
        "<{p_sp}{sp_xmlns}><{p_nv_sp_pr}><{p_c_nv_pr} id=\"{id}\" name=\"Office Agentic Text {id}\"/><{p_c_nv_sp_pr} txBox=\"1\"/><{p_nv_pr}><{p_ph} type=\"{escaped_placeholder}\"/></{p_nv_pr}></{p_nv_sp_pr}><{p_sp_pr}><{a_xfrm}><{a_off} x=\"{}\" y=\"{}\"/><{a_ext} cx=\"{}\" cy=\"{}\"/></{a_xfrm}><{a_prst_geom} prst=\"rect\"><{a_av_lst}/></{a_prst_geom}><{a_no_fill}/><{a_ln}><{a_no_fill}/></{a_ln}></{p_sp_pr}><{p_tx_body}><{a_body_pr}/><{a_lst_style}/>{paragraphs}</{p_tx_body}></{p_sp}>",
        rect.x, rect.y, rect.cx, rect.cy
    );
    writer
        .get_mut()
        .write_all(xml.as_bytes())
        .map_err(AppError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_valid_ns_xml(xml: &[u8]) {
        let text = std::str::from_utf8(xml).expect("valid UTF-8 XML");
        assert!(
            text.chars().all(is_valid_xml_1_0_char),
            "XML contains forbidden XML 1.0 control character: {text:?}"
        );
        let mut reader = NsReader::from_reader(xml);
        reader.config_mut().check_end_names = true;
        loop {
            let (resolved, event) = reader.read_resolved_event().expect("well-formed XML");
            match event {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    assert!(
                        !matches!(resolved, ResolveResult::Unknown(_)),
                        "unbound prefix on element: {}",
                        String::from_utf8_lossy(tag.name().as_ref())
                    );
                }
                Event::Eof => break,
                _ => {}
            }
        }
    }

    fn assert_valid_paragraph_children(xml: &[u8]) {
        let mut reader = NsReader::from_reader(xml);
        reader.config_mut().check_end_names = true;
        let mut stack: Vec<(bool, Vec<u8>)> = Vec::new();
        loop {
            let (resolved, event) = reader.read_resolved_event().expect("well-formed XML");
            let ns_bytes = match resolved {
                ResolveResult::Bound(ns) => Some(ns.as_ref().to_vec()),
                _ => None,
            };
            let is_drawing_ns = matches!(
                ns_bytes.as_deref(),
                Some(ns) if ns == DRAWING_NS.as_bytes() || ns == STRICT_DRAWING_NS.as_bytes()
            );
            let is_mc_ns = matches!(
                ns_bytes.as_deref(),
                Some(ns) if ns == MARKUP_COMPATIBILITY_NS.as_bytes()
            );
            match event {
                Event::Start(ref tag) => {
                    let local = local_name(tag.name().as_ref()).to_vec();
                    if let Some((parent_is_drawing, parent_local)) = stack.last() {
                        if *parent_is_drawing && parent_local.as_slice() == b"p" {
                            let allowed = (is_drawing_ns
                                && matches!(
                                    local.as_slice(),
                                    b"pPr" | b"r" | b"br" | b"fld" | b"endParaRPr"
                                ))
                                || (is_mc_ns && local.as_slice() == b"AlternateContent");
                            assert!(
                                allowed,
                                "illegal direct child <{}> under DrawingML <p> in XML: {}",
                                String::from_utf8_lossy(tag.name().as_ref()),
                                String::from_utf8_lossy(xml)
                            );
                        }
                    }
                    stack.push((is_drawing_ns, local));
                }
                Event::Empty(ref tag) => {
                    let local = local_name(tag.name().as_ref()).to_vec();
                    if let Some((parent_is_drawing, parent_local)) = stack.last() {
                        if *parent_is_drawing && parent_local.as_slice() == b"p" {
                            let allowed = (is_drawing_ns
                                && matches!(
                                    local.as_slice(),
                                    b"pPr" | b"r" | b"br" | b"fld" | b"endParaRPr"
                                ))
                                || (is_mc_ns && local.as_slice() == b"AlternateContent");
                            assert!(
                                allowed,
                                "illegal direct child <{}/> under DrawingML <p> in XML: {}",
                                String::from_utf8_lossy(tag.name().as_ref()),
                                String::from_utf8_lossy(xml)
                            );
                        }
                    }
                }
                Event::End(_) => {
                    stack.pop();
                }
                Event::Eof => break,
                _ => {}
            }
        }
    }

    #[test]
    fn sanitize_xml_text_strips_forbidden_control_chars_and_keeps_valid_whitespace() {
        assert!(matches!(
            sanitize_xml_text("Hello\tWorld\r\n"),
            Cow::Borrowed(_)
        ));
        let dirty = "A\u{0000}B\u{0008}C\tD\nE\u{000B}F\u{000C}G\rH\u{001F}I\u{FFFE}J\u{FFFF}K";
        assert_eq!(sanitize_xml_text(dirty), "ABC\tD\nEFG\rHIJK");
    }

    #[test]
    fn write_paths_strip_control_characters_and_produce_valid_xml() {
        let dirty = "Title\u{0000}\u{000B}\u{000C}\u{001F}\tKeep\nLine2\u{FFFE}End";
        let slide_with_runs = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="EmptyP"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let rewritten = update_slide_text(slide_with_runs.as_bytes(), dirty, dirty).unwrap();
        assert_valid_ns_xml(&rewritten);
        let parsed = parse_shapes(&rewritten).unwrap();
        assert_eq!(parsed[0].text, "Title\tKeep\nLine2End");
        assert_eq!(parsed[1].text, "Title\tKeep\nLine2End");

        // Also test empty <p:txBody/> and appended new shapes.
        let slide_empty_body = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="EmptyTx"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody/></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let updated = update_slide_text(slide_empty_body.as_bytes(), dirty, dirty).unwrap();
        assert_valid_ns_xml(&updated);
        let parsed_updated = parse_shapes(&updated).unwrap();
        assert_eq!(parsed_updated.len(), 2);
        assert_eq!(parsed_updated[0].text, "Title\tKeep\nLine2End");
        assert_eq!(parsed_updated[1].text, "Title\tKeep\nLine2End");
    }

    #[test]
    fn alternative_prefixes_emit_bound_prefixes_only() {
        let slide = format!(
            r#"<pml:sld xmlns:pml="{PRESENTATION_NS}" xmlns:dml="{DRAWING_NS}"><pml:cSld><pml:spTree><pml:sp><pml:nvSpPr><pml:cNvPr id="2" name="Title"/><pml:cNvSpPr/><pml:nvPr><pml:ph type="title"/></pml:nvPr></pml:nvSpPr><pml:spPr/><pml:txBody><dml:bodyPr/><dml:lstStyle/><dml:p/></pml:txBody></pml:sp></pml:spTree></pml:cSld></pml:sld>"#
        );
        let updated = update_slide_text(slide.as_bytes(), "Custom Title", "Custom Body").unwrap();
        assert_valid_ns_xml(&updated);
        let xml_str = std::str::from_utf8(&updated).unwrap();
        assert!(
            xml_str.contains("<dml:r><dml:t xml:space=\"preserve\">Custom Title</dml:t></dml:r>")
        );
        assert!(xml_str.contains("<pml:sp>"));
        assert!(xml_str.contains("<dml:p>"));
        assert!(!xml_str.contains("<a:"));
        assert!(!xml_str.contains("<p:"));

        let parsed = parse_shapes(&updated).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].text, "Custom Title");
        assert_eq!(parsed[1].text, "Custom Body");
    }

    #[test]
    fn default_and_unbound_namespaces_emit_valid_ns_xml_without_collisions() {
        // Default PresentationML namespace on root, DrawingML unbound on root.
        let slide = format!(
            r#"<sld xmlns="{PRESENTATION_NS}"><cSld><spTree><sp><nvSpPr><cNvPr id="2" name="Title"/><cNvSpPr/><nvPr><ph type="title"/></nvPr></nvSpPr><spPr/><txBody/></sp></spTree></cSld></sld>"#
        );
        let updated =
            update_slide_text(slide.as_bytes(), "Default Title", "Appended Body").unwrap();
        assert_valid_ns_xml(&updated);
        let xml_str = std::str::from_utf8(&updated).unwrap();
        assert!(xml_str.contains(&format!(r#"xmlns:a="{DRAWING_NS}""#)));
        assert!(xml_str.contains(&format!(r#"<sp xmlns:a="{DRAWING_NS}">"#)));

        let parsed = parse_shapes(&updated).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].text, "Default Title");
        assert_eq!(parsed[1].text, "Appended Body");

        // Prefix `a` already bound to PresentationML while DrawingML is unbound:
        // local DrawingML binding must choose a non-colliding prefix (`dml`).
        let colliding = format!(
            r#"<a:sld xmlns:a="{PRESENTATION_NS}"><a:cSld><a:spTree><a:nvGrpSpPr><a:cNvPr id="1" name=""/><a:cNvGrpSpPr/><a:nvPr/></a:nvGrpSpPr><a:grpSpPr/></a:spTree></a:cSld></a:sld>"#
        );
        let updated_colliding = update_slide_text(
            colliding.as_bytes(),
            "Safe\u{000B}Title",
            "Safe\u{000C}Body",
        )
        .unwrap();
        assert_valid_ns_xml(&updated_colliding);
        let colliding_str = std::str::from_utf8(&updated_colliding).unwrap();
        assert!(colliding_str.contains(&format!(r#"<a:sp xmlns:dml="{DRAWING_NS}">"#)));
        let parsed_colliding = parse_shapes(&updated_colliding).unwrap();
        assert_eq!(parsed_colliding.len(), 2);
        assert_eq!(parsed_colliding[0].text, "SafeTitle");
        assert_eq!(parsed_colliding[1].text, "SafeBody");

        // Default DrawingML namespace with prefixed PresentationML.
        let default_drawing = format!(
            r#"<pml:sld xmlns:pml="{PRESENTATION_NS}" xmlns="{DRAWING_NS}"><pml:cSld><pml:spTree><pml:sp><pml:nvSpPr><pml:cNvPr id="2" name="Title"/><pml:cNvSpPr/><pml:nvPr><pml:ph type="title"/></pml:nvPr></pml:nvSpPr><pml:spPr/><pml:txBody><bodyPr/><lstStyle/><p><endParaRPr lang="en-US"/></p></pml:txBody></pml:sp></pml:spTree></pml:cSld></pml:sld>"#
        );
        let updated_default_drawing =
            update_slide_text(default_drawing.as_bytes(), "Unprefixed Run", "Body").unwrap();
        assert_valid_ns_xml(&updated_default_drawing);
        let default_drawing_str = std::str::from_utf8(&updated_default_drawing).unwrap();
        assert!(default_drawing_str.contains("<r><t xml:space=\"preserve\">Unprefixed Run</t></r>"));
        let parsed_default_drawing = parse_shapes(&updated_default_drawing).unwrap();
        assert_eq!(parsed_default_drawing.len(), 2);
        assert_eq!(parsed_default_drawing[0].text, "Unprefixed Run");
        assert_eq!(parsed_default_drawing[1].text, "Body");
    }

    #[test]
    fn dynamic_fld_elements_are_preserved_when_editing_paragraphs() {
        // Case 1: Paragraph contains <a:fld> followed by <a:r> and <a:extLst>.
        let xml = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="4" name="Footer"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{{11111111-1111-1111-1111-111111111111}}" type="slidenum"><a:rPr lang="en-US" smtClean="0"/><a:t>1</a:t></a:fld><a:r><a:rPr b="1"/><a:t>Footer</a:t></a:r><a:extLst><a:ext uri="{{custom}}"/></a:extLst></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let rewritten = rewrite_shape_text(
            xml.as_bytes(),
            &[("4".to_owned(), "Updated Footer".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&rewritten);
        let rewritten_str = String::from_utf8(rewritten).unwrap();
        assert!(rewritten_str.contains(
            r#"<a:fld id="{11111111-1111-1111-1111-111111111111}" type="slidenum"><a:rPr lang="en-US" smtClean="0"/><a:t>1</a:t></a:fld>"#
        ));
        assert!(rewritten_str.contains(
            r#"<a:r><a:rPr b="1"/><a:t xml:space="preserve">Updated Footer</a:t></a:r>"#
        ));
        assert!(rewritten_str.contains(r#"<a:extLst><a:ext uri="{custom}"/></a:extLst>"#));

        // Case 2: Paragraph contains ONLY <dml:fld> (no <dml:r>) on a non-default-prefix slide.
        let fld_only_xml = format!(
            r#"<ns0:sld xmlns:ns0="{PRESENTATION_NS}" xmlns:dml="{DRAWING_NS}"><ns0:cSld><ns0:spTree><ns0:sp><ns0:nvSpPr><ns0:cNvPr id="5" name="SlideNum"/><ns0:cNvSpPr/><ns0:nvPr><ns0:ph type="body"/></ns0:nvPr></ns0:nvSpPr><ns0:spPr/><ns0:txBody><dml:bodyPr/><dml:lstStyle/><dml:p><dml:fld id="{{22222222-2222-2222-2222-222222222222}}" type="slidenum"><dml:t>7</dml:t></dml:fld><dml:endParaRPr lang="en-US"/></dml:p></ns0:txBody></ns0:sp></ns0:spTree></ns0:cSld></ns0:sld>"#
        );

        let fld_only_out = rewrite_shape_text(
            fld_only_xml.as_bytes(),
            &[("5".to_owned(), " - Confidential".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&fld_only_out);
        let fld_only_str = String::from_utf8(fld_only_out).unwrap();
        assert!(fld_only_str.contains(r#"<dml:fld id="{22222222-2222-2222-2222-222222222222}" type="slidenum"><dml:t>7</dml:t></dml:fld>"#));
        assert!(fld_only_str
            .contains(r#"<dml:r><dml:t xml:space="preserve"> - Confidential</dml:t></dml:r>"#));
        assert!(!fld_only_str.contains("<a:"));
    }

    #[test]
    fn parse_shapes_reads_cdata_verbatim_and_br_line_breaks() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t><![CDATA[a < b & c > d]]></a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Line 1</a:t></a:r><a:br/><a:r><a:t>Line 2</a:t></a:r><a:br><a:rPr lang="en-US"/></a:br><a:r><a:t><![CDATA[Line 3 & <raw>]]></a:t></a:r></a:p><a:p><a:br/><a:r><a:t>After leading br</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let shapes = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(shapes.len(), 2);
        assert_eq!(shapes[0].text, "a < b & c > d");
        assert_eq!(
            shapes[1].text,
            "Line 1\nLine 2\nLine 3 & <raw>\n\nAfter leading br"
        );
    }

    #[test]
    fn rejects_excessive_xml_depth_across_shape_text_loops() {
        let depth = MAX_XML_DEPTH + 4;
        let open_tags = "<x>".repeat(depth);
        let close_tags = "</x>".repeat(depth);
        let deep_slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree>{open_tags}{close_tags}</p:spTree></p:cSld></p:sld>"#
        );

        let err = parse_shapes(deep_slide.as_bytes()).unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("depth"), "unexpected error: {err:?}");

        let err = slide_drawing_ids(deep_slide.as_bytes())
            .err()
            .expect("expected depth error");
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("depth"), "unexpected error: {err:?}");

        let err =
            append_text_shape(deep_slide.as_bytes(), 10, "body", "Hello", 1_000_000).unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("depth"), "unexpected error: {err:?}");

        let deep_in_paragraph = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p>{open_tags}{close_tags}</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let err = rewrite_shape_text(
            deep_in_paragraph.as_bytes(),
            &[("2".to_owned(), "Updated".to_owned())],
        )
        .unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("depth"), "unexpected error: {err:?}");
    }

    #[test]
    fn rejects_excessive_xml_events_across_shape_text_loops() {
        let padding = "<x/>".repeat(MAX_XML_EVENTS + 1);
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old</a:t></a:r></a:p></p:txBody></p:sp>{padding}</p:spTree></p:cSld></p:sld>"#
        );
        assert!(slide.len() <= MAX_XML_BYTES);

        let err = parse_shapes(slide.as_bytes()).unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("events"), "unexpected error: {err:?}");

        let err = slide_drawing_ids(slide.as_bytes())
            .err()
            .expect("expected event limit error");
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("events"), "unexpected error: {err:?}");

        let err = rewrite_shape_text(slide.as_bytes(), &[("2".to_owned(), "Updated".to_owned())])
            .unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("events"), "unexpected error: {err:?}");

        let err = append_text_shape(slide.as_bytes(), 10, "body", "Hello", 1_000_000).unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("events"), "unexpected error: {err:?}");
    }

    #[test]
    fn slide_drawing_ids_rejects_doctype_and_oversized_xml() {
        let doctype_xml = br#"<!DOCTYPE p:sld [<!ENTITY a "b">]><p:sld/>"#;
        let err = slide_drawing_ids(doctype_xml)
            .err()
            .expect("expected DTD error");
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("DTD"), "unexpected error: {err:?}");

        let oversized = vec![b' '; MAX_XML_BYTES + 1];
        let err = slide_drawing_ids(&oversized)
            .err()
            .expect("expected XML size limit error");
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(err.message.contains("16 MiB"), "unexpected error: {err:?}");
    }

    #[test]
    fn rewrite_shape_text_bounds_captured_paragraph_events_and_resets_per_txbody() {
        let many_empty_paragraphs = "<a:p/>".repeat(65_537);
        let slide_empty_p = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>{many_empty_paragraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let err = rewrite_shape_text(
            slide_empty_p.as_bytes(),
            &[("2".to_owned(), "Updated".to_owned())],
        )
        .unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(
            err.message.contains("captured paragraph events"),
            "unexpected error: {err:?}"
        );

        let many_brs = "<a:br/>".repeat(65_536);
        let slide_nested_p = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p>{many_brs}</a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let err = rewrite_shape_text(
            slide_nested_p.as_bytes(),
            &[("2".to_owned(), "Updated".to_owned())],
        )
        .unwrap_err();
        assert_eq!(err.code, crate::error::codes::INVALID_PRESENTATION);
        assert!(
            err.message.contains("captured paragraph events"),
            "unexpected error: {err:?}"
        );

        let per_shape_paragraphs = "<a:p/>".repeat(40_000);
        let multi_shape_slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>{per_shape_paragraphs}</p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>{per_shape_paragraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let rewritten = rewrite_shape_text(
            multi_shape_slide.as_bytes(),
            &[
                ("2".to_owned(), "New Title".to_owned()),
                ("3".to_owned(), "New Body".to_owned()),
            ],
        )
        .unwrap();
        let parsed = parse_shapes(&rewritten).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].text, "New Title");
        assert_eq!(parsed[1].text, "New Body");
    }

    #[test]
    fn valid_slide_read_and_rewrite_round_trip_within_limits() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Initial Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let mut ids = slide_drawing_ids(slide.as_bytes()).unwrap();
        assert_eq!(ids.allocate(), Some(3));

        let updated =
            update_slide_text(slide.as_bytes(), "Updated Title", "Appended Body").unwrap();
        assert_valid_ns_xml(&updated);
        let shapes = parse_shapes(&updated).unwrap();
        assert_eq!(shapes.len(), 2);
        assert_eq!(shapes[0].text, "Updated Title");
        assert_eq!(shapes[1].text, "Appended Body");
    }

    #[test]
    fn select_title_and_body_ignores_footer_date_header_and_slide_num_placeholders() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Deck Title</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Footer"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Confidential Footer</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="4" name="Date"/><p:cNvSpPr/><p:nvPr><p:ph type="dt"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>2026-12-26</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="5" name="SlideNum"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="6" name="Header"/><p:cNvSpPr/><p:nvPr><p:ph type="hdr"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Section Header</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let shapes = parse_shapes(slide.as_bytes()).unwrap();
        let (title, body) = select_title_and_body(&shapes);
        assert_eq!(title.map(|shape| shape.text.as_str()), Some("Deck Title"));
        assert!(body.is_none());

        let updated = update_slide_text(slide.as_bytes(), "Updated Title", "New Body").unwrap();
        assert_valid_ns_xml(&updated);
        let updated_shapes = parse_shapes(&updated).unwrap();
        let (updated_title, updated_body) = select_title_and_body(&updated_shapes);
        assert_eq!(
            updated_title.map(|shape| shape.text.as_str()),
            Some("Updated Title")
        );
        assert_eq!(
            updated_body.map(|shape| shape.text.as_str()),
            Some("New Body")
        );
        assert_eq!(
            updated_shapes
                .iter()
                .find(|shape| shape.id == "3")
                .map(|shape| shape.text.as_str()),
            Some("Confidential Footer")
        );
        assert_eq!(
            updated_shapes
                .iter()
                .find(|shape| shape.id == "4")
                .map(|shape| shape.text.as_str()),
            Some("2026-12-26")
        );
        assert_eq!(
            updated_shapes
                .iter()
                .find(|shape| shape.id == "5")
                .map(|shape| shape.text.as_str()),
            Some("1")
        );
        assert_eq!(
            updated_shapes
                .iter()
                .find(|shape| shape.id == "6")
                .map(|shape| shape.text.as_str()),
            Some("Section Header")
        );
    }

    #[test]
    fn parse_shapes_preserves_empty_paragraphs_between_lines() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Line 1</a:t></a:r></a:p><a:p/><a:p><a:r><a:t>Line 3</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="SingleEmpty"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="4" name="SingleEndPara"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let shapes = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(shapes.len(), 3);
        assert_eq!(shapes[0].text, "Line 1\n\nLine 3");
        assert_eq!(shapes[1].text, "");
        assert_eq!(shapes[2].text, "");
    }

    #[test]
    fn round_trip_field_paragraph_does_not_duplicate_field_text() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="4" name="FieldText"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{{11111111-1111-1111-1111-111111111111}}" type="slidenum"><a:t>1</a:t></a:fld><a:r><a:t> Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let initial_shapes = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(initial_shapes[0].text, "1 Slide");

        let rewritten = rewrite_shape_text(
            slide.as_bytes(),
            &[("4".to_owned(), initial_shapes[0].text.clone())],
        )
        .unwrap();
        assert_valid_ns_xml(&rewritten);
        let rewritten_str = std::str::from_utf8(&rewritten).unwrap();
        assert!(rewritten_str.contains(
            r#"<a:fld id="{11111111-1111-1111-1111-111111111111}" type="slidenum"><a:t>1</a:t></a:fld>"#
        ));

        let reparsed = parse_shapes(&rewritten).unwrap();
        assert_eq!(reparsed[0].text, "1 Slide");

        // Trailing field must not strip a matching leading prefix from new text,
        // and round-tripping the trailing field must not duplicate its suffix.
        let trailing_slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="5" name="TrailingField"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Page </a:t></a:r><a:fld id="{{22222222-2222-2222-2222-222222222222}}" type="slidenum"><a:t>1</a:t></a:fld></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let edited_prefix = rewrite_shape_text(
            trailing_slide.as_bytes(),
            &[("5".to_owned(), "100% Complete".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&edited_prefix);
        assert_eq!(
            parse_shapes(&edited_prefix).unwrap()[0].text,
            "100% Complete1"
        );

        let round_trip_trailing = rewrite_shape_text(
            trailing_slide.as_bytes(),
            &[("5".to_owned(), "Page 1".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&round_trip_trailing);
        assert_eq!(
            parse_shapes(&round_trip_trailing).unwrap()[0].text,
            "Page 1"
        );
    }

    #[test]
    fn update_slide_text_supports_self_closing_sp_tree() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree/></p:cSld></p:sld>"#
        );

        let updated = update_slide_text(slide.as_bytes(), "New Title", "New Body").unwrap();
        assert_valid_ns_xml(&updated);
        let shapes = parse_shapes(&updated).unwrap();
        assert_eq!(shapes.len(), 2);
        assert_eq!(shapes[0].id, "2");
        assert_eq!(shapes[0].text, "New Title");
        assert_eq!(shapes[1].id, "3");
        assert_eq!(shapes[1].text, "New Body");

        let default_ns_slide =
            format!(r#"<sld xmlns="{PRESENTATION_NS}"><cSld><spTree/></cSld></sld>"#);
        let updated_default =
            update_slide_text(default_ns_slide.as_bytes(), "Default Title", "Default Body")
                .unwrap();
        assert_valid_ns_xml(&updated_default);
        let default_shapes = parse_shapes(&updated_default).unwrap();
        assert_eq!(default_shapes.len(), 2);
        assert_eq!(default_shapes[0].text, "Default Title");
        assert_eq!(default_shapes[1].text, "Default Body");

        let custom_ns_slide = format!(
            r#"<pml:sld xmlns:pml="{PRESENTATION_NS}" xmlns:dml="{DRAWING_NS}"><pml:cSld><pml:spTree/></pml:cSld></pml:sld>"#
        );
        let updated_custom =
            update_slide_text(custom_ns_slide.as_bytes(), "Custom Title", "Custom Body").unwrap();
        assert_valid_ns_xml(&updated_custom);
        let custom_shapes = parse_shapes(&updated_custom).unwrap();
        assert_eq!(custom_shapes.len(), 2);
        assert_eq!(custom_shapes[0].text, "Custom Title");
        assert_eq!(custom_shapes[1].text, "Custom Body");
    }

    #[test]
    fn strict_slide_text_edits_emit_strict_local_xmlns_bindings() {
        // Strict slide with default presentation namespace and unbound drawing prefix:
        // update_slide_text appends shapes and group shape properties.
        let strict_default_empty =
            format!(r#"<sld xmlns="{STRICT_PRESENTATION_NS}"><cSld><spTree/></cSld></sld>"#);
        let updated = update_slide_text(
            strict_default_empty.as_bytes(),
            "Strict Title",
            "Strict Body",
        )
        .unwrap();
        assert_valid_ns_xml(&updated);
        let updated_str = std::str::from_utf8(&updated).unwrap();
        assert!(updated_str.contains(STRICT_DRAWING_NS));
        assert!(!updated_str.contains(DRAWING_NS));
        assert!(!updated_str.contains(PRESENTATION_NS));
        let shapes = parse_shapes(&updated).unwrap();
        assert_eq!(shapes.len(), 2);
        assert_eq!(shapes[0].text, "Strict Title");
        assert_eq!(shapes[1].text, "Strict Body");

        // Strict slide with unbound drawing prefix: rewrite_shape_text on empty txBody,
        // empty paragraph, and paragraph with endParaRPr.
        let strict_unbound_drawing = format!(
            r#"<sld xmlns="{STRICT_PRESENTATION_NS}"><cSld><spTree><sp><nvSpPr><cNvPr id="2" name="EmptyBody"/><cNvSpPr/><nvPr/></nvSpPr><spPr/><txBody/></sp><sp><nvSpPr><cNvPr id="3" name="EmptyPara"/><cNvSpPr/><nvPr/></nvSpPr><spPr/><txBody><a:bodyPr xmlns:a="{STRICT_DRAWING_NS}"/><a:lstStyle xmlns:a="{STRICT_DRAWING_NS}"/><a:p xmlns:a="{STRICT_DRAWING_NS}"/></txBody></sp><sp><nvSpPr><cNvPr id="4" name="EndPara"/><cNvSpPr/><nvPr/></nvSpPr><spPr/><txBody><a:bodyPr xmlns:a="{STRICT_DRAWING_NS}"/><a:lstStyle xmlns:a="{STRICT_DRAWING_NS}"/><a:p xmlns:a="{STRICT_DRAWING_NS}"><a:endParaRPr lang="en-US"/></a:p></txBody></sp></spTree></cSld></sld>"#
        );
        let rewritten = rewrite_shape_text(
            strict_unbound_drawing.as_bytes(),
            &[
                ("2".to_owned(), "Generated Body".to_owned()),
                ("3".to_owned(), "Inline Empty".to_owned()),
                ("4".to_owned(), "Inline EndPara".to_owned()),
            ],
        )
        .unwrap();
        assert_valid_ns_xml(&rewritten);
        let rewritten_str = std::str::from_utf8(&rewritten).unwrap();
        assert!(rewritten_str.contains(STRICT_DRAWING_NS));
        assert!(!rewritten_str.contains(DRAWING_NS));
        assert!(!rewritten_str.contains(PRESENTATION_NS));
        let rewritten_shapes = parse_shapes(&rewritten).unwrap();
        assert_eq!(rewritten_shapes[0].text, "Generated Body");
        assert_eq!(rewritten_shapes[1].text, "Inline Empty");
        assert_eq!(rewritten_shapes[2].text, "Inline EndPara");

        // Strict slide with bound drawing prefix and unbound presentation prefix:
        // append_text_shape emits STRICT_PRESENTATION_NS on generated group/shape elements.
        let strict_unbound_pres =
            format!(r#"<sld xmlns:a="{STRICT_DRAWING_NS}"><cSld><spTree/></cSld></sld>"#);
        let appended = append_text_shape(
            strict_unbound_pres.as_bytes(),
            2,
            "title",
            "Strict Append",
            300_000,
        )
        .unwrap();
        assert_valid_ns_xml(&appended);
        let appended_str = std::str::from_utf8(&appended).unwrap();
        assert!(appended_str.contains(STRICT_PRESENTATION_NS));
        assert!(!appended_str.contains(PRESENTATION_NS));
        assert!(!appended_str.contains(DRAWING_NS));

        // Transitional regression check: default presentation namespace still emits DRAWING_NS.
        let trans_default =
            format!(r#"<sld xmlns="{PRESENTATION_NS}"><cSld><spTree/></cSld></sld>"#);
        let trans_updated =
            update_slide_text(trans_default.as_bytes(), "Trans Title", "Trans Body").unwrap();
        assert_valid_ns_xml(&trans_updated);
        let trans_str = std::str::from_utf8(&trans_updated).unwrap();
        assert!(trans_str.contains(DRAWING_NS));
        assert!(!trans_str.contains(STRICT_DRAWING_NS));
        assert!(!trans_str.contains(STRICT_PRESENTATION_NS));
    }

    #[test]
    fn alternate_content_math_and_wrapped_shapes_are_parsed_and_preserved() {
        const MATH_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";
        const A14_NS: &str = "http://schemas.microsoft.com/office/drawing/2010/main";

        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}" xmlns:mc="{MARKUP_COMPATIBILITY_NS}" xmlns:a14="{A14_NS}" xmlns:m="{MATH_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="EqShape"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Formula: </a:t></a:r><mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath></a14:m></mc:Choice><mc:Fallback><a:r><a:t>x+1</a:t></a:r></mc:Fallback></mc:AlternateContent></a:p></p:txBody></p:sp><mc:AlternateContent><mc:Choice Requires="a14"><p:sp><p:nvSpPr><p:cNvPr id="3" name="WrappedChoice"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Choice Text</a:t></a:r></a:p></p:txBody></p:sp></mc:Choice><mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="3" name="WrappedFallback"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Fallback Text</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent><mc:AlternateContent><mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="4" name="FallbackOnly"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Only Fallback</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent></p:spTree></p:cSld></p:sld>"#
        );

        let shapes = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(shapes.len(), 3);
        assert_eq!(shapes[0].id, "2");
        assert_eq!(shapes[0].text, "Formula: ");
        assert_eq!(shapes[1].id, "3");
        assert_eq!(shapes[1].text, "Choice Text");
        assert_eq!(shapes[2].id, "4");
        assert_eq!(shapes[2].text, "Only Fallback");

        let rewritten = rewrite_shape_text(
            slide.as_bytes(),
            &[
                ("2".to_owned(), "Updated Formula: ".to_owned()),
                ("3".to_owned(), "Updated Choice".to_owned()),
                ("4".to_owned(), "Updated Fallback".to_owned()),
            ],
        )
        .unwrap();
        assert_valid_ns_xml(&rewritten);
        let rewritten_str = std::str::from_utf8(&rewritten).unwrap();
        assert!(rewritten_str.contains("<m:t>x+1</m:t>"));
        assert!(rewritten_str.contains("<mc:Fallback><a:r><a:t>x+1</a:t></a:r></mc:Fallback>"));
        assert!(rewritten_str.contains("Fallback Text"));
        assert!(rewritten_str.contains("Updated Choice"));
        assert!(rewritten_str.contains("Updated Fallback"));

        let reparsed = parse_shapes(&rewritten).unwrap();
        assert_eq!(reparsed.len(), 3);
        assert_eq!(reparsed[0].text, "Updated Formula: ");
        assert_eq!(reparsed[1].text, "Updated Choice");
        assert_eq!(reparsed[2].text, "Updated Fallback");
    }

    #[test]
    fn tab_elements_round_trip_and_preserve_tab_stops() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:tabLst><a:tab pos="914400" algn="l"/></a:tabLst></a:pPr><a:r><a:rPr b="1"/><a:t>Col1</a:t></a:r><a:tab/><a:r><a:t>Col2</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="EmptyTx"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody/></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let initial = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(initial[0].text, "Col1\tCol2");

        let updated =
            update_slide_text(slide.as_bytes(), "A\tB\tC", "Row1\tVal1\nRow2\tVal2").unwrap();
        assert_valid_ns_xml(&updated);
        assert_valid_paragraph_children(&updated);
        let xml_str = std::str::from_utf8(&updated).unwrap();
        assert!(xml_str.contains(r#"<a:tabLst><a:tab pos="914400" algn="l"/></a:tabLst>"#));
        assert!(!xml_str.contains("<a:tab/>"));
        assert!(xml_str.contains("<a:t xml:space=\"preserve\">A\tB\tC</a:t>"));
        assert!(xml_str.contains("<a:t xml:space=\"preserve\">Row1\tVal1</a:t>"));
        assert!(xml_str.contains("<a:t xml:space=\"preserve\">Row2\tVal2</a:t>"));

        let reparsed = parse_shapes(&updated).unwrap();
        assert_eq!(reparsed[0].text, "A\tB\tC");
        assert_eq!(reparsed[1].text, "Row1\tVal1\nRow2\tVal2");

        let no_tabs =
            rewrite_shape_text(&updated, &[("2".to_owned(), "Plain text".to_owned())]).unwrap();
        assert_valid_ns_xml(&no_tabs);
        let reparsed_no_tabs = parse_shapes(&no_tabs).unwrap();
        assert_eq!(reparsed_no_tabs[0].text, "Plain text");
    }

    #[test]
    fn mid_paragraph_fld_edits_round_trip_without_duplication() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="4" name="MidField"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Page </a:t></a:r><a:fld id="{{33333333-3333-3333-3333-333333333333}}" type="slidenum"><a:t>1</a:t></a:fld><a:r><a:t> of 10</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let initial = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(initial[0].text, "Page 1 of 10");

        let round_trip = rewrite_shape_text(
            slide.as_bytes(),
            &[("4".to_owned(), "Page 1 of 10".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&round_trip);
        assert_eq!(parse_shapes(&round_trip).unwrap()[0].text, "Page 1 of 10");

        let edited = rewrite_shape_text(
            slide.as_bytes(),
            &[("4".to_owned(), "Slide 1 of 20".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&edited);
        let edited_str = std::str::from_utf8(&edited).unwrap();
        assert!(edited_str.contains(
            r#"<a:fld id="{33333333-3333-3333-3333-333333333333}" type="slidenum"><a:t>1</a:t></a:fld>"#
        ));
        assert_eq!(parse_shapes(&edited).unwrap()[0].text, "Slide 1 of 20");

        let replaced = rewrite_shape_text(
            slide.as_bytes(),
            &[("4".to_owned(), "Summary note".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&replaced);
        let replaced_str = std::str::from_utf8(&replaced).unwrap();
        assert!(replaced_str.contains(
            r#"<a:fld id="{33333333-3333-3333-3333-333333333333}" type="slidenum"><a:t>1</a:t></a:fld>"#
        ));
        assert_eq!(parse_shapes(&replaced).unwrap()[0].text, "Summary note1");
    }

    #[test]
    fn multiline_expansion_sanitizes_cloned_templates_and_emits_valid_runs() {
        const MATH_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";
        const A14_NS: &str = "http://schemas.microsoft.com/office/drawing/2010/main";

        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}" xmlns:mc="{MARKUP_COMPATIBILITY_NS}" xmlns:a14="{A14_NS}" xmlns:m="{MATH_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Rich"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr lvl="1"/><a:r><a:rPr b="1"/><a:t>Page </a:t></a:r><a:tab/><a:fld id="{{44444444-4444-4444-4444-444444444444}}" type="slidenum"><a:t>1</a:t></a:fld><mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath><m:r><m:t>y</m:t></m:r></m:oMath></a14:m></mc:Choice><mc:Fallback><a:r><a:t>y</a:t></a:r></mc:Fallback></mc:AlternateContent><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="FldOnly"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="{{55555555-5555-5555-5555-555555555555}}" type="slidenum"><a:t>9</a:t></a:fld><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let expanded = rewrite_shape_text(
            slide.as_bytes(),
            &[
                ("2".to_owned(), "Page 1\nLine Two\nLine Three".to_owned()),
                ("3".to_owned(), "9\nExtra Line".to_owned()),
            ],
        )
        .unwrap();
        assert_valid_ns_xml(&expanded);
        let xml_str = std::str::from_utf8(&expanded).unwrap();

        assert_eq!(
            xml_str
                .matches("{44444444-4444-4444-4444-444444444444}")
                .count(),
            1
        );
        assert_eq!(
            xml_str
                .matches("{55555555-5555-5555-5555-555555555555}")
                .count(),
            1
        );
        assert_eq!(xml_str.matches("<mc:AlternateContent>").count(), 1);
        assert_eq!(xml_str.matches("<a:tab/>").count(), 0);
        assert_eq!(xml_str.matches(r#"<a:pPr lvl="1"/>"#).count(), 3);
        assert_eq!(xml_str.matches(r#"<a:rPr b="1"/>"#).count(), 3);

        let reparsed = parse_shapes(&expanded).unwrap();
        assert_eq!(reparsed[0].text, "Page 1\nLine Two\nLine Three");
        assert_eq!(reparsed[1].text, "9\nExtra Line");
    }

    #[test]
    fn strict_and_custom_prefix_namespaces_handle_alt_content_tabs_and_fields() {
        const MATH_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";
        const A14_NS: &str = "http://schemas.microsoft.com/office/drawing/2010/main";

        let strict_slide = format!(
            r#"<pml:sld xmlns:pml="{STRICT_PRESENTATION_NS}" xmlns:dml="{STRICT_DRAWING_NS}" xmlns:mc2="{MARKUP_COMPATIBILITY_NS}" xmlns:a14="{A14_NS}" xmlns:m="{MATH_NS}"><pml:cSld><pml:spTree><pml:sp><pml:nvSpPr><pml:cNvPr id="2" name="StrictBody"/><pml:cNvSpPr/><pml:nvPr><pml:ph type="body"/></pml:nvPr></pml:nvSpPr><pml:spPr/><pml:txBody><dml:bodyPr/><dml:lstStyle/><dml:p><dml:r><dml:t>A</dml:t></dml:r><dml:tab/><dml:fld id="{{66666666-6666-6666-6666-666666666666}}" type="slidenum"><dml:t>3</dml:t></dml:fld><dml:r><dml:t> B</dml:t></dml:r><mc2:AlternateContent><mc2:Choice Requires="a14"><a14:m><m:oMath><m:r><m:t>z</m:t></m:r></m:oMath></a14:m></mc2:Choice><mc2:Fallback><dml:r><dml:t>z</dml:t></dml:r></mc2:Fallback></mc2:AlternateContent></dml:p></pml:txBody></pml:sp></pml:spTree></pml:cSld></pml:sld>"#
        );

        let shapes = parse_shapes(strict_slide.as_bytes()).unwrap();
        assert_eq!(shapes.len(), 1);
        assert_eq!(shapes[0].text, "A\t3 B");

        let rewritten = rewrite_shape_text(
            strict_slide.as_bytes(),
            &[("2".to_owned(), "X\t3 Y\nZ\tW".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&rewritten);
        assert_valid_paragraph_children(&rewritten);
        let xml_str = std::str::from_utf8(&rewritten).unwrap();
        assert!(xml_str.contains("<m:t>z</m:t>"));
        assert!(!xml_str.contains("<dml:tab/>"));
        assert!(xml_str.contains("<dml:t xml:space=\"preserve\">X\t</dml:t>"));
        assert!(xml_str.contains("<dml:t xml:space=\"preserve\">Z\tW</dml:t>"));
        assert!(!xml_str.contains("<a:"));
        assert_eq!(
            xml_str
                .matches("{66666666-6666-6666-6666-666666666666}")
                .count(),
            1
        );

        let reparsed = parse_shapes(&rewritten).unwrap();
        assert_eq!(reparsed[0].text, "X\t3 Y\nZ\tW");
    }

    #[test]
    fn duplicate_shape_ids_target_only_selected_shape_index() {
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Title Old</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Body Old</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let shapes = parse_shapes(slide.as_bytes()).unwrap();
        assert_eq!(shapes.len(), 2);
        assert_eq!(shapes[0].shape_index, 0);
        assert_eq!(shapes[1].shape_index, 1);

        let (title, body) = select_title_and_body(&shapes);
        assert_eq!(title.map(|s| s.shape_index), Some(0));
        assert_eq!(body.map(|s| s.shape_index), Some(1));

        let updated_both = update_slide_text(slide.as_bytes(), "Title New", "Body New").unwrap();
        assert_valid_ns_xml(&updated_both);
        let reparsed_both = parse_shapes(&updated_both).unwrap();
        assert_eq!(reparsed_both.len(), 2);
        assert_eq!(reparsed_both[0].text, "Title New");
        assert_eq!(reparsed_both[1].text, "Body New");

        let updated_second_only =
            rewrite_shape_text_by_index(slide.as_bytes(), &[(1, "Only Body".to_owned())]).unwrap();
        assert_valid_ns_xml(&updated_second_only);
        let reparsed_second = parse_shapes(&updated_second_only).unwrap();
        assert_eq!(reparsed_second.len(), 2);
        assert_eq!(reparsed_second[0].text, "Title Old");
        assert_eq!(reparsed_second[1].text, "Only Body");

        let updated_first_compat = rewrite_shape_text(
            slide.as_bytes(),
            &[("2".to_owned(), "Only Title".to_owned())],
        )
        .unwrap();
        assert_valid_ns_xml(&updated_first_compat);
        let reparsed_first = parse_shapes(&updated_first_compat).unwrap();
        assert_eq!(reparsed_first.len(), 2);
        assert_eq!(reparsed_first[0].text, "Only Title");
        assert_eq!(reparsed_first[1].text, "Body Old");
    }

    #[test]
    fn all_write_paths_and_notes_serialize_literal_tabs_without_illegal_paragraph_tab_elements() {
        // 1. write_slot_text_in_t_element (existing <a:t> and empty <a:t/>),
        //    write_inline_text_run (empty <a:p/> and <a:p><a:endParaRPr/></a:p>),
        //    write_generated_text_paragraph (empty <p:txBody/>),
        //    and format_text_paragraphs (appended new placeholder shape).
        let slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="SlotText"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:tabLst><a:tab pos="457200" algn="l"/></a:tabLst></a:pPr><a:r><a:rPr b="1"/><a:t>Old</a:t></a:r><a:tab/><a:r><a:t>Legacy</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="EmptyT"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t/></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="4" name="EmptyP"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="5" name="EndParaOnly"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="6" name="EmptyTxBody"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody/></p:sp></p:spTree></p:cSld></p:sld>"#
        );

        let rewritten = rewrite_shape_text(
            slide.as_bytes(),
            &[
                ("2".to_owned(), "\tLeading\t\tMiddle\t".to_owned()),
                ("3".to_owned(), "\t".to_owned()),
                ("4".to_owned(), "Inline\tTab".to_owned()),
                ("5".to_owned(), "Trailing\t".to_owned()),
                ("6".to_owned(), "Gen1\tA\n\tGen2".to_owned()),
            ],
        )
        .unwrap();
        assert_valid_ns_xml(&rewritten);
        assert_valid_paragraph_children(&rewritten);
        let rewritten_str = std::str::from_utf8(&rewritten).unwrap();
        assert!(!rewritten_str.contains("<a:tab/>"));
        assert!(rewritten_str.contains(r#"<a:tabLst><a:tab pos="457200" algn="l"/></a:tabLst>"#));
        assert!(rewritten_str.contains("<a:t xml:space=\"preserve\">\tLeading\t\tMiddle\t</a:t>"));
        assert!(rewritten_str.contains("<a:t xml:space=\"preserve\">\t</a:t>"));
        assert!(rewritten_str.contains("<a:t xml:space=\"preserve\">Inline\tTab</a:t>"));
        assert!(rewritten_str.contains("<a:t xml:space=\"preserve\">Trailing\t</a:t>"));
        assert!(rewritten_str.contains("<a:t xml:space=\"preserve\">Gen1\tA</a:t>"));
        assert!(rewritten_str.contains("<a:t xml:space=\"preserve\">\tGen2</a:t>"));
        let reparsed = parse_shapes(&rewritten).unwrap();
        assert_eq!(reparsed[0].text, "\tLeading\t\tMiddle\t");
        assert_eq!(reparsed[1].text, "\t");
        assert_eq!(reparsed[2].text, "Inline\tTab");
        assert_eq!(reparsed[3].text, "Trailing\t");
        assert_eq!(reparsed[4].text, "Gen1\tA\n\tGen2");

        // 2. format_text_paragraphs via update_slide_text appending a missing body placeholder.
        let title_only_slide = format!(
            r#"<p:sld xmlns:p="{PRESENTATION_NS}" xmlns:a="{DRAWING_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        );
        let with_appended_body = update_slide_text(
            title_only_slide.as_bytes(),
            "Title\t1",
            "Appended\tBody\n\tIndented",
        )
        .unwrap();
        assert_valid_ns_xml(&with_appended_body);
        assert_valid_paragraph_children(&with_appended_body);
        let appended_str = std::str::from_utf8(&with_appended_body).unwrap();
        assert!(!appended_str.contains("<a:tab/>"));
        assert!(appended_str.contains("<a:t xml:space=\"preserve\">Appended\tBody</a:t>"));
        assert!(appended_str.contains("<a:t xml:space=\"preserve\">\tIndented</a:t>"));
        let reparsed_appended = parse_shapes(&with_appended_body).unwrap();
        assert_eq!(reparsed_appended.len(), 2);
        assert_eq!(reparsed_appended[0].text, "Title\t1");
        assert_eq!(reparsed_appended[1].text, "Appended\tBody\n\tIndented");

        // 3. update_slide_notes: updating existing notes (with legacy <a:tab/> and tabLst),
        //    appending a missing notes body shape, and creating a brand-new notes part.
        let existing_notes = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="{DRAWING_NS}" xmlns:p="{PRESENTATION_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:tabLst><a:tab pos="914400" algn="l"/></a:tabLst></a:pPr><a:r><a:t>Old</a:t></a:r><a:tab/><a:r><a:t>Note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"#
        );
        let slide_rels = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="{NOTES_SLIDE_RELATIONSHIP_TYPE}" Target="../notesSlides/notesSlide1.xml"/></Relationships>"#
        );
        let mut pkg_existing = Package::from_test_parts([
            (
                "ppt/slides/slide1.xml".to_owned(),
                slide.as_bytes().to_vec(),
            ),
            (
                "ppt/slides/_rels/slide1.xml.rels".to_owned(),
                slide_rels.as_bytes().to_vec(),
            ),
            (
                "ppt/notesSlides/notesSlide1.xml".to_owned(),
                existing_notes.into_bytes(),
            ),
        ]);
        update_slide_notes(
            &mut pkg_existing,
            "ppt/slides/slide1.xml",
            "Note1\tCol2\n\tNote2",
        )
        .unwrap();
        let updated_notes = pkg_existing
            .part("ppt/notesSlides/notesSlide1.xml")
            .unwrap();
        assert_valid_ns_xml(updated_notes);
        assert_valid_paragraph_children(updated_notes);
        let updated_notes_str = std::str::from_utf8(updated_notes).unwrap();
        assert!(!updated_notes_str.contains("<a:tab/>"));
        assert!(
            updated_notes_str.contains(r#"<a:tabLst><a:tab pos="914400" algn="l"/></a:tabLst>"#)
        );
        assert!(updated_notes_str.contains("<a:t xml:space=\"preserve\">Note1\tCol2</a:t>"));
        assert!(updated_notes_str.contains("<a:t xml:space=\"preserve\">\tNote2</a:t>"));
        assert_eq!(
            parse_shapes(updated_notes).unwrap()[0].text,
            "Note1\tCol2\n\tNote2"
        );

        let notes_without_body = format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="{DRAWING_NS}" xmlns:p="{PRESENTATION_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:notes>"#
        );
        let mut pkg_notes_append = Package::from_test_parts([
            (
                "ppt/slides/slide1.xml".to_owned(),
                slide.as_bytes().to_vec(),
            ),
            (
                "ppt/slides/_rels/slide1.xml.rels".to_owned(),
                slide_rels.as_bytes().to_vec(),
            ),
            (
                "ppt/notesSlides/notesSlide1.xml".to_owned(),
                notes_without_body.into_bytes(),
            ),
        ]);
        update_slide_notes(
            &mut pkg_notes_append,
            "ppt/slides/slide1.xml",
            "AppendedNote\tTab",
        )
        .unwrap();
        let appended_notes = pkg_notes_append
            .part("ppt/notesSlides/notesSlide1.xml")
            .unwrap();
        assert_valid_ns_xml(appended_notes);
        assert_valid_paragraph_children(appended_notes);
        let appended_notes_str = std::str::from_utf8(appended_notes).unwrap();
        assert!(!appended_notes_str.contains("<a:tab/>"));
        assert!(appended_notes_str.contains("<a:t xml:space=\"preserve\">AppendedNote\tTab</a:t>"));
        assert_eq!(
            parse_shapes(appended_notes).unwrap()[0].text,
            "AppendedNote\tTab"
        );
    }
}
