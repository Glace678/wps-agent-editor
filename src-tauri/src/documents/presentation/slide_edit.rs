use super::*;
use crate::documents::ids::NumericIds;

const NOTES_MASTER_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster";
const STRICT_NOTES_MASTER_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/notesMaster";
const SLIDE_MASTER_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster";
const STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/slideMaster";
const COMMENT_AUTHORS_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/commentAuthors";
const STRICT_COMMENT_AUTHORS_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/commentAuthors";
const COMMENT_AUTHORS_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml";
const SLIDE_MASTER_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml";
const P14_PRESENTATION_NS: &str = "http://schemas.microsoft.com/office/powerpoint/2010/main";
const MIN_SLIDE_MASTER_ID: u32 = 2_147_483_648;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OoxmlDialect {
    Transitional,
    Strict,
}

impl OoxmlDialect {
    fn detect(package: &Package<'_>) -> AppResult<Self> {
        let presentation_xml = package.part(package.presentation_part())?;
        ensure_xml_limit(presentation_xml)?;
        let mut reader = NsReader::from_reader(presentation_xml);
        let mut depth = 0_usize;
        for _ in 0..MAX_XML_EVENTS {
            match reader.read_event().map_err(xml_error)? {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    let ns = reader.resolver().resolve_element(tag.name()).0;
                    if bound_namespace(ns, STRICT_PRESENTATION_NS) {
                        return Ok(Self::Strict);
                    }
                    break;
                }
                Event::End(_) => {
                    depth = depth.checked_sub(1).ok_or_else(|| {
                        invalid_presentation("Unexpected closing tag in presentation XML")
                    })?;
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
        let presentation_rels =
            parse_relationships(package.part(package.presentation_rels_part())?)?;
        if presentation_rels.iter().any(|rel| {
            rel.relationship_type
                .starts_with(STRICT_OFFICE_RELATIONSHIPS_NS)
        }) {
            return Ok(Self::Strict);
        }
        if let Some(root_rels_xml) = package.optional_part(PACKAGE_RELS_PART)? {
            let root_rels = parse_relationships(root_rels_xml)?;
            if root_rels.iter().any(|rel| {
                rel.relationship_type == STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE
                    || rel
                        .relationship_type
                        .starts_with(STRICT_OFFICE_RELATIONSHIPS_NS)
            }) {
                return Ok(Self::Strict);
            }
        }
        Ok(Self::Transitional)
    }

    fn presentation_ns(self) -> &'static str {
        match self {
            Self::Transitional => PRESENTATION_NS,
            Self::Strict => STRICT_PRESENTATION_NS,
        }
    }

    fn drawing_ns(self) -> &'static str {
        match self {
            Self::Transitional => DRAWING_NS,
            Self::Strict => STRICT_DRAWING_NS,
        }
    }

    fn office_relationships_ns(self) -> &'static str {
        match self {
            Self::Transitional => OFFICE_RELATIONSHIPS_NS,
            Self::Strict => STRICT_OFFICE_RELATIONSHIPS_NS,
        }
    }

    fn slide_relationship_type(self) -> &'static str {
        match self {
            Self::Transitional => SLIDE_RELATIONSHIP_TYPE,
            Self::Strict => STRICT_SLIDE_RELATIONSHIP_TYPE,
        }
    }

    fn slide_master_relationship_type(self) -> &'static str {
        match self {
            Self::Transitional => SLIDE_MASTER_RELATIONSHIP_TYPE,
            Self::Strict => STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE,
        }
    }

    fn notes_master_relationship_type(self) -> &'static str {
        match self {
            Self::Transitional => NOTES_MASTER_RELATIONSHIP_TYPE,
            Self::Strict => STRICT_NOTES_MASTER_RELATIONSHIP_TYPE,
        }
    }

    fn comment_authors_relationship_type(self) -> &'static str {
        match self {
            Self::Transitional => COMMENT_AUTHORS_RELATIONSHIP_TYPE,
            Self::Strict => STRICT_COMMENT_AUTHORS_RELATIONSHIP_TYPE,
        }
    }
}

#[derive(Debug, Clone)]
struct CommentAuthor {
    id: u32,
    name: String,
    initials: String,
    last_idx: u32,
    clr_idx: u32,
}

pub(super) fn insert_cloned_slide(
    package: &mut Package<'_>,
    after: Option<usize>,
    template_path: &str,
    blank: bool,
    text: Option<&PresentationSlideText>,
) -> AppResult<usize> {
    let dialect = OoxmlDialect::detect(package)?;
    let new_path = next_slide_path(package)?;
    let xml = if blank {
        let title = text.map_or("", |slide| slide.title.as_str());
        let body = text.map_or("", |slide| slide.body.as_str());
        new_text_slide(title, body, dialect)?
    } else {
        let source_len = package.part_len(template_path)?;
        package.check_part_budget(&new_path, source_len)?;
        package.part(template_path)?.to_vec()
    };
    package.try_set_part(new_path.clone(), xml)?;
    let template_rels = relationships_part_name(template_path);
    let new_rels = relationships_part_name(&new_path);
    if let Some(rels) = package
        .optional_part(&template_rels)?
        .map(ToOwned::to_owned)
    {
        let rels = if blank {
            new_slide_relationships(template_path, &new_path, &rels)?
        } else {
            clone_slide_notes(package, template_path, &new_path, &rels)?
        };
        package.try_set_part(new_rels, rels)?;
    }
    register_slide(package, after, &new_path)
}

fn clone_slide_notes(
    package: &mut Package<'_>,
    source_slide: &str,
    destination_slide: &str,
    slide_rels: &[u8],
) -> AppResult<Vec<u8>> {
    let mut targets = HashMap::new();
    let mut cloned_targets: HashMap<String, String> = HashMap::new();
    let mut content_overrides = Vec::new();
    for relationship in parse_relationships(slide_rels)? {
        if !is_internal_target_mode(relationship.target_mode.as_deref())? {
            continue;
        }
        let is_notes = relationship.relationship_type.ends_with("/notesSlide");
        let is_comments = relationship.relationship_type.ends_with("/comments");
        if !is_notes && !is_comments {
            let rebased =
                rebase_relationship_target(source_slide, destination_slide, &relationship.target)?;
            if rebased != relationship.target {
                targets.insert(relationship.id, rebased);
            }
            continue;
        }
        let source_part = resolve_relationship_target(source_slide, &relationship.target)?;
        let source_key = source_part.to_ascii_lowercase();
        if let Some(existing_destination) = cloned_targets.get(&source_key) {
            targets.insert(
                relationship.id,
                relative_target(destination_slide, existing_destination)?,
            );
            continue;
        }
        let destination = next_collision_path(package, &source_part, &HashMap::new())?;
        let source_len = package.part_len(&source_part)?;
        package.check_part_budget(&destination, source_len)?;
        let part_xml = package.part(&source_part)?.to_vec();
        if let Some(part_rels) = package
            .optional_part(&relationships_part_name(&source_part))?
            .map(ToOwned::to_owned)
        {
            let mut backlinks = HashMap::new();
            for rel in parse_relationships(&part_rels)? {
                if !is_internal_target_mode(rel.target_mode.as_deref())? {
                    continue;
                }
                if is_slide_relationship(&rel.relationship_type)
                    && resolve_relationship_target(&source_part, &rel.target)?
                        .eq_ignore_ascii_case(source_slide)
                {
                    // A notes page's backlink identifies its slide. Retain all
                    // independent relationships (notes master, media, hyperlinks).
                    backlinks.insert(rel.id, relative_target(&destination, destination_slide)?);
                }
            }
            let rewritten = modify_relationships(&part_rels, &HashSet::new(), &backlinks, &[])?;
            package.try_set_part(relationships_part_name(&destination), rewritten)?;
        }
        let content_types = parse_content_types(package.part(CONTENT_TYPES_PART)?)?;
        if let Some(content_type) = content_types.for_part(&source_part) {
            content_overrides.push((destination.clone(), content_type.to_owned()));
        }
        package.try_set_part(destination.clone(), part_xml)?;
        cloned_targets.insert(source_key, destination.clone());
        targets.insert(
            relationship.id,
            relative_target(destination_slide, &destination)?,
        );
    }
    if targets.is_empty() {
        return Ok(slide_rels.to_vec());
    }
    if !content_overrides.is_empty() {
        let content_types =
            modify_content_types(package.part(CONTENT_TYPES_PART)?, &[], &content_overrides)?;
        package.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    }
    modify_relationships(slide_rels, &HashSet::new(), &targets, &[])
}

fn new_text_slide(title: &str, body: &str, dialect: OoxmlDialect) -> AppResult<Vec<u8>> {
    let drawing_ns = dialect.drawing_ns();
    let office_rel_ns = dialect.office_relationships_ns();
    let presentation_ns = dialect.presentation_ns();
    let mut writer = Writer::new(Vec::with_capacity(title.len() + body.len() + 1_500));
    writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{drawing_ns}\" xmlns:r=\"{office_rel_ns}\" xmlns:p=\"{presentation_ns}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"
            )
            .as_bytes(),
        )
        .map_err(AppError::from)?;
    write_generated_text_shape(&mut writer, 2, "title", title, 300_000, 800_000)?;
    write_generated_text_shape(&mut writer, 3, "body", body, 1_300_000, 4_000_000)?;
    writer
        .get_mut()
        .write_all(b"</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>")
        .map_err(AppError::from)?;
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

fn new_slide_relationships(
    template_path: &str,
    new_path: &str,
    template_rels: &[u8],
) -> AppResult<Vec<u8>> {
    let relationships = parse_relationships(template_rels)?;
    let mut layout = None;
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/slideLayout")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let mut rebased = relationship;
            rebased.target = rebase_relationship_target(template_path, new_path, &rebased.target)?;
            layout = Some(rebased);
            break;
        }
    }
    let mut writer = Writer::new(Vec::with_capacity(512));
    writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">"
            )
            .as_bytes(),
        )
        .map_err(AppError::from)?;
    if let Some(layout) = layout {
        write_relationship(&mut writer, &layout)?;
    }
    writer
        .get_mut()
        .write_all(b"</Relationships>")
        .map_err(AppError::from)?;
    Ok(writer.into_inner())
}

fn register_slide(
    package: &mut Package<'_>,
    after: Option<usize>,
    new_path: &str,
) -> AppResult<usize> {
    let dialect = OoxmlDialect::detect(package)?;
    let presentation_part = package.presentation_part().to_owned();
    let presentation_rels_part = package.presentation_rels_part().to_owned();
    let xml = package.part(&presentation_part)?;
    let list = parse_slide_refs(xml)?;
    let refs = list.refs;
    let relationships = parse_relationships(package.part(&presentation_rels_part)?)?;
    if refs.len() >= MAX_SLIDES {
        return Err(AppError::new(
            crate::error::codes::PRESENTATION_TOO_MANY_SLIDES,
            format!("A presentation may contain at most {MAX_SLIDES} slides"),
        ));
    }
    let relationship_id = next_relationship_id(&relationships);
    // ST_SlideId permits 256 through 2^31-1. A highest assigned value does not exhaust the holes.
    let mut slide_ids = NumericIds::new(256, i32::MAX as u32);
    for slide in &refs {
        slide_ids.reserve(slide.id);
    }
    let slide_id = slide_ids
        .allocate()
        .ok_or_else(|| invalid_presentation("Slide ID space is full"))?;
    let insert_at = after
        .map_or(0, |value| value.saturating_add(1))
        .min(refs.len());
    let offset = refs
        .get(insert_at)
        .map_or(list.end_offset, |slide| slide.span.start);
    let id = slide_id.to_string();
    let mut item = BytesStart::new(&list.child_name);
    item.push_attribute(("id", id.as_str()));
    // The source may use an alias, a default namespace, or a local prefix
    // declaration on individual slide IDs. Give the inserted attribute its
    // own binding without changing any of the source document's bindings.
    let (declaration, attribute) = if list.child_name.starts_with("r:") {
        ("xmlns:rel", "rel:id")
    } else {
        ("xmlns:r", "r:id")
    };
    item.push_attribute((declaration, dialect.office_relationships_ns()));
    item.push_attribute((attribute, relationship_id.as_str()));
    let mut writer = Writer::new(Vec::new());
    writer.write_event(Event::Empty(item)).map_err(xml_error)?;
    let presentation = splice_presentation_xml(xml, offset..offset, &writer.into_inner())?;
    let target = relative_target(&presentation_part, new_path)?;
    let rels = modify_relationships(
        package.part(&presentation_rels_part)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id,
            relationship_type: dialect.slide_relationship_type().to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let content_types = modify_content_types(
        package.part(CONTENT_TYPES_PART)?,
        &[],
        &[(new_path.to_owned(), SLIDE_CONTENT_TYPE.to_owned())],
    )?;
    package.try_set_part(presentation_part, presentation)?;
    package.try_set_part(presentation_rels_part, rels)?;
    package.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    Ok(insert_at)
}

pub(super) fn delete_slide(package: &mut Package<'_>, index: usize) -> AppResult<()> {
    let presentation_part = package.presentation_part().to_owned();
    let presentation_rels_part = package.presentation_rels_part().to_owned();
    let xml = package.part(&presentation_part)?;
    let list = parse_slide_refs(xml)?;
    let relationships = parse_relationships(package.part(&presentation_rels_part)?)?;
    let removed_ref = list
        .refs
        .get(index)
        .ok_or_else(|| invalid_presentation("Deleted slide index is out of range"))?;
    let relationship = relationships
        .iter()
        .find(|relationship| relationship.id == removed_ref.relationship_id)
        .ok_or_else(|| invalid_presentation("Deleted slide relationship is missing"))?;
    if !is_slide_relationship(&relationship.relationship_type)
        || !is_internal_target_mode(relationship.target_mode.as_deref())?
    {
        return Err(invalid_presentation(format!(
            "Invalid slide relationship: {}",
            relationship.id
        )));
    }
    let slide_path = resolve_relationship_target(&presentation_part, &relationship.target)?;
    let exclusive_parts_to_remove = find_unreferenced_slide_exclusive_parts(
        package,
        &list.refs,
        &relationships,
        index,
        &slide_path,
    )?;
    let presentation = splice_presentation_xml(xml, removed_ref.span.clone(), &[])?;
    let presentation = scrub_deleted_slide_references(
        &presentation,
        removed_ref.id,
        &removed_ref.relationship_id,
    )?;
    let rels = modify_relationships(
        package.part(&presentation_rels_part)?,
        &HashSet::from([removed_ref.relationship_id.clone()]),
        &HashMap::new(),
        &[],
    )?;
    let mut removed_content_types = Vec::with_capacity(1 + exclusive_parts_to_remove.len());
    removed_content_types.push(slide_path.clone());
    removed_content_types.extend(exclusive_parts_to_remove.iter().cloned());
    let content_types = modify_content_types(
        package.part(CONTENT_TYPES_PART)?,
        &removed_content_types,
        &[],
    )?;
    package.try_set_part(presentation_part, presentation)?;
    package.try_set_part(presentation_rels_part, rels)?;
    package.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    remove_cross_slide_references(package, &list.refs, &relationships, index, &slide_path)?;
    package.remove_part(&slide_path);
    package.remove_part(&relationships_part_name(&slide_path));
    for exclusive_part in &exclusive_parts_to_remove {
        package.remove_part(exclusive_part);
        package.remove_part(&relationships_part_name(exclusive_part));
    }
    Ok(())
}

fn scrub_deleted_slide_references(
    xml: &[u8],
    slide_id: u32,
    relationship_id: &str,
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut stack: Vec<(bool, bool, Vec<u8>)> = Vec::new();
    let mut removal_spans: Vec<std::ops::Range<usize>> = Vec::new();
    let mut open_removal: Option<(usize, usize)> = None;

    for _ in 0..MAX_XML_EVENTS {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let ns = reader.resolver().resolve_element(tag.name()).0;
                let in_presentation_ns =
                    bound_namespace_matches(ns.clone(), is_presentation_namespace);
                let in_p14_ns = bound_namespace(ns, P14_PRESENTATION_NS);
                let local = tag.local_name().as_ref().to_vec();

                if open_removal.is_none() {
                    let remove_cust_show_slide = in_presentation_ns
                        && local.as_slice() == b"sld"
                        && stack
                            .last()
                            .is_some_and(|(pres, _, name)| *pres && name.as_slice() == b"sldLst")
                        && stack
                            .iter()
                            .any(|(pres, _, name)| *pres && name.as_slice() == b"custShowLst")
                        && {
                            let mut matches_rel_id = false;
                            for attribute in tag.attributes() {
                                let attribute = attribute.map_err(xml_error)?;
                                let (attr_ns, attr_local) =
                                    reader.resolver().resolve_attribute(attribute.key);
                                if attr_local.as_ref() == b"id"
                                    && bound_namespace_matches(
                                        attr_ns,
                                        is_office_relationships_namespace,
                                    )
                                {
                                    let value = attribute
                                        .decoded_and_normalized_value(
                                            quick_xml::XmlVersion::default(),
                                            reader.decoder(),
                                        )
                                        .map_err(xml_error)?;
                                    if value.as_ref() == relationship_id {
                                        matches_rel_id = true;
                                        break;
                                    }
                                }
                            }
                            matches_rel_id
                        };

                    let remove_section_slide = !remove_cust_show_slide
                        && in_p14_ns
                        && local.as_slice() == b"sldId"
                        && stack
                            .last()
                            .is_some_and(|(_, p14, name)| *p14 && name.as_slice() == b"sldIdLst")
                        && stack
                            .iter()
                            .any(|(_, p14, name)| *p14 && name.as_slice() == b"sectionLst")
                        && optional_attribute_exact(tag, b"id", reader.decoder())?
                            .and_then(|value| value.parse::<u32>().ok())
                            == Some(slide_id);

                    if remove_cust_show_slide || remove_section_slide {
                        if is_start {
                            open_removal = Some((depth + 1, start));
                        } else {
                            removal_spans.push(start..reader.buffer_position() as usize);
                        }
                    }
                }

                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation(
                            "Presentation XML depth limit exceeded",
                        ));
                    }
                    stack.push((in_presentation_ns, in_p14_ns, local));
                }
            }
            Event::End(_) => {
                if let Some((target_depth, span_start)) = open_removal {
                    if depth == target_depth {
                        removal_spans.push(span_start..reader.buffer_position() as usize);
                        open_removal = None;
                    }
                }
                stack.pop();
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
                if removal_spans.is_empty() {
                    return Ok(xml.to_vec());
                }
                let mut output = Vec::with_capacity(xml.len());
                let mut cursor = 0_usize;
                for span in removal_spans {
                    output.extend_from_slice(&xml[cursor..span.start]);
                    cursor = span.end;
                }
                output.extend_from_slice(&xml[cursor..]);
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

fn scrub_removed_relationship_ids(xml: &[u8], remove_ids: &HashSet<String>) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    if remove_ids.is_empty() {
        return Ok(xml.to_vec());
    }
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
    let mut depth = 0_usize;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let mut has_removed_attr = false;
                for attribute in tag.attributes() {
                    let attribute = attribute.map_err(xml_error)?;
                    let (attr_ns, attr_local) = reader.resolver().resolve_attribute(attribute.key);
                    if attr_local.as_ref() == b"id"
                        && bound_namespace_matches(attr_ns, is_office_relationships_namespace)
                    {
                        let value = attribute
                            .decoded_and_normalized_value(
                                quick_xml::XmlVersion::default(),
                                reader.decoder(),
                            )
                            .map_err(xml_error)?;
                        if remove_ids.contains(value.as_ref()) {
                            has_removed_attr = true;
                            break;
                        }
                    }
                }
                let out_tag = if has_removed_attr {
                    let name = String::from_utf8_lossy(tag.name().as_ref()).into_owned();
                    let mut rebuilt = BytesStart::new(name);
                    for attribute in tag.attributes() {
                        let attribute = attribute.map_err(xml_error)?;
                        let (attr_ns, attr_local) =
                            reader.resolver().resolve_attribute(attribute.key);
                        let value = attribute
                            .decoded_and_normalized_value(
                                quick_xml::XmlVersion::default(),
                                reader.decoder(),
                            )
                            .map_err(xml_error)?;
                        if attr_local.as_ref() == b"id"
                            && bound_namespace_matches(attr_ns, is_office_relationships_namespace)
                            && remove_ids.contains(value.as_ref())
                        {
                            continue;
                        }
                        let key = String::from_utf8_lossy(attribute.key.as_ref()).into_owned();
                        rebuilt.push_attribute((key.as_str(), value.as_ref()));
                    }
                    rebuilt
                } else {
                    tag.to_owned()
                };
                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation("Slide XML depth limit exceeded"));
                    }
                    writer
                        .write_event(Event::Start(out_tag))
                        .map_err(xml_error)?;
                } else {
                    writer
                        .write_event(Event::Empty(out_tag))
                        .map_err(xml_error)?;
                }
            }
            Event::End(end) => {
                depth = depth
                    .checked_sub(1)
                    .ok_or_else(|| invalid_presentation("Unexpected closing tag in slide XML"))?;
                writer.write_event(Event::End(end)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                let output = writer.into_inner();
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of slide XML")),
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation("Slide XML event limit exceeded"))
}

fn remove_cross_slide_references(
    package: &mut Package<'_>,
    slide_refs: &[SlideRef],
    presentation_rels: &[Relationship],
    removed_index: usize,
    removed_slide_path: &str,
) -> AppResult<()> {
    let presentation_part = package.presentation_part().to_owned();
    let rels_by_id = presentation_rels
        .iter()
        .map(|rel| (rel.id.as_str(), rel))
        .collect::<HashMap<_, _>>();
    let mut shared_notes_owners: HashMap<String, String> = HashMap::new();
    for (slide_idx, slide_ref) in slide_refs.iter().enumerate() {
        if slide_idx == removed_index {
            continue;
        }
        let Some(other_rel) = rels_by_id.get(slide_ref.relationship_id.as_str()) else {
            continue;
        };
        if !is_slide_relationship(&other_rel.relationship_type)
            || !is_internal_target_mode(other_rel.target_mode.as_deref())?
        {
            continue;
        }
        let other_slide_path = resolve_relationship_target(&presentation_part, &other_rel.target)?;
        let other_rels_path = relationships_part_name(&other_slide_path);
        let Some(other_rels_xml) = package
            .optional_part(&other_rels_path)?
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let mut remove_ids = HashSet::new();
        for rel in parse_relationships(&other_rels_xml)? {
            if !is_internal_target_mode(rel.target_mode.as_deref())? {
                continue;
            }
            let target = resolve_relationship_target(&other_slide_path, &rel.target)?;
            if target.eq_ignore_ascii_case(removed_slide_path) {
                remove_ids.insert(rel.id);
            } else if rel.relationship_type.ends_with("/notesSlide") {
                shared_notes_owners
                    .entry(target.to_ascii_lowercase())
                    .or_insert_with(|| other_slide_path.clone());
            }
        }
        if !remove_ids.is_empty() {
            let rewritten =
                modify_relationships(&other_rels_xml, &remove_ids, &HashMap::new(), &[])?;
            package.try_set_part(other_rels_path, rewritten)?;
            let other_slide_xml = package.part(&other_slide_path)?.to_vec();
            let scrubbed_slide_xml = scrub_removed_relationship_ids(&other_slide_xml, &remove_ids)?;
            if scrubbed_slide_xml != other_slide_xml {
                package.try_set_part(other_slide_path, scrubbed_slide_xml)?;
            }
        }
    }

    if !shared_notes_owners.is_empty() {
        let removed_rels_path = relationships_part_name(removed_slide_path);
        if let Some(removed_rels_xml) = package
            .optional_part(&removed_rels_path)?
            .map(ToOwned::to_owned)
        {
            let mut visited_notes = HashSet::new();
            for rel in parse_relationships(&removed_rels_xml)? {
                if !is_internal_target_mode(rel.target_mode.as_deref())?
                    || !rel.relationship_type.ends_with("/notesSlide")
                {
                    continue;
                }
                let notes_path = resolve_relationship_target(removed_slide_path, &rel.target)?;
                let notes_key = notes_path.to_ascii_lowercase();
                if !visited_notes.insert(notes_key.clone()) {
                    continue;
                }
                let Some(surviving_slide_path) = shared_notes_owners.get(&notes_key) else {
                    continue;
                };
                let notes_rels_path = relationships_part_name(&notes_path);
                let Some(notes_rels_xml) = package
                    .optional_part(&notes_rels_path)?
                    .map(ToOwned::to_owned)
                else {
                    continue;
                };
                let notes_rels = parse_relationships(&notes_rels_xml)?;
                let mut has_surviving_backlink = false;
                for notes_rel in &notes_rels {
                    if is_internal_target_mode(notes_rel.target_mode.as_deref())?
                        && is_slide_relationship(&notes_rel.relationship_type)
                        && resolve_relationship_target(&notes_path, &notes_rel.target)?
                            .eq_ignore_ascii_case(surviving_slide_path)
                    {
                        has_surviving_backlink = true;
                        break;
                    }
                }
                let mut notes_remove_ids = HashSet::new();
                let mut notes_target_updates = HashMap::new();
                for notes_rel in notes_rels {
                    if !is_internal_target_mode(notes_rel.target_mode.as_deref())?
                        || !is_slide_relationship(&notes_rel.relationship_type)
                    {
                        continue;
                    }
                    let backlink_target =
                        resolve_relationship_target(&notes_path, &notes_rel.target)?;
                    if backlink_target.eq_ignore_ascii_case(removed_slide_path) {
                        if has_surviving_backlink {
                            notes_remove_ids.insert(notes_rel.id);
                        } else {
                            notes_target_updates.insert(
                                notes_rel.id,
                                relative_target(&notes_path, surviving_slide_path)?,
                            );
                            has_surviving_backlink = true;
                        }
                    }
                }
                if !notes_remove_ids.is_empty() || !notes_target_updates.is_empty() {
                    let rewritten = modify_relationships(
                        &notes_rels_xml,
                        &notes_remove_ids,
                        &notes_target_updates,
                        &[],
                    )?;
                    package.try_set_part(notes_rels_path, rewritten)?;
                }
            }
        }
    }
    Ok(())
}

fn find_unreferenced_slide_exclusive_parts(
    package: &Package<'_>,
    slide_refs: &[SlideRef],
    presentation_rels: &[Relationship],
    removed_index: usize,
    removed_slide_path: &str,
) -> AppResult<Vec<String>> {
    let slide_rels_path = relationships_part_name(removed_slide_path);
    let Some(slide_rels) = package.optional_part(&slide_rels_path)? else {
        return Ok(Vec::new());
    };
    let mut candidates = Vec::new();
    let mut seen_candidates = HashSet::new();
    for rel in parse_relationships(slide_rels)? {
        if !is_internal_target_mode(rel.target_mode.as_deref())? {
            continue;
        }
        if !rel.relationship_type.ends_with("/notesSlide")
            && !rel.relationship_type.ends_with("/comments")
        {
            continue;
        }
        let target = resolve_relationship_target(removed_slide_path, &rel.target)?;
        if seen_candidates.insert(target.to_ascii_lowercase()) {
            candidates.push(target);
        }
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let rels_by_id = presentation_rels
        .iter()
        .map(|rel| (rel.id.as_str(), rel))
        .collect::<HashMap<_, _>>();
    let mut referenced_by_other_slides = HashSet::new();
    for (slide_idx, slide_ref) in slide_refs.iter().enumerate() {
        if slide_idx == removed_index {
            continue;
        }
        let Some(other_rel) = rels_by_id.get(slide_ref.relationship_id.as_str()) else {
            continue;
        };
        if !is_slide_relationship(&other_rel.relationship_type)
            || !is_internal_target_mode(other_rel.target_mode.as_deref())?
        {
            continue;
        }
        let other_slide_path =
            resolve_relationship_target(package.presentation_part(), &other_rel.target)?;
        let Some(other_rels_xml) =
            package.optional_part(&relationships_part_name(&other_slide_path))?
        else {
            continue;
        };
        for rel in parse_relationships(other_rels_xml)? {
            if !is_internal_target_mode(rel.target_mode.as_deref())? {
                continue;
            }
            let target = resolve_relationship_target(&other_slide_path, &rel.target)?;
            referenced_by_other_slides.insert(target.to_ascii_lowercase());
        }
    }

    Ok(candidates
        .into_iter()
        .filter(|path| !referenced_by_other_slides.contains(&path.to_ascii_lowercase()))
        .collect())
}

fn collect_used_master_and_layout_ids(package: &Package<'_>) -> AppResult<NumericIds> {
    let mut ids = NumericIds::new(MIN_SLIDE_MASTER_ID, u32::MAX);
    let pres_xml = package.part(package.presentation_part())?;
    ensure_xml_limit(pres_xml)?;
    let mut reader = NsReader::from_reader(pres_xml);
    let mut depth = 0_usize;
    let mut in_sld_master = false;
    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 1
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldMasterIdLst"
                {
                    if is_start {
                        in_sld_master = true;
                    }
                } else if depth == 2
                    && in_sld_master
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldMasterId"
                {
                    if let Some(id) = optional_attribute_exact(tag, b"id", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok())
                    {
                        ids.reserve(id);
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
                if depth == 2 && in_sld_master {
                    in_sld_master = false;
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
            Event::Eof if depth == 0 => break,
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }

    let mut slide_master_parts = Vec::new();
    let mut seen_masters = HashSet::new();
    let presentation_part = package.presentation_part();
    for rel in parse_relationships(package.part(package.presentation_rels_part())?)? {
        if rel.relationship_type.ends_with("/slideMaster")
            && is_internal_target_mode(rel.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(presentation_part, &rel.target)?;
            if package.contains(&target) && seen_masters.insert(target.to_ascii_lowercase()) {
                slide_master_parts.push(target);
            }
        }
    }
    let content_types = parse_content_types(package.part(CONTENT_TYPES_PART)?)?;
    for name in package.active_names() {
        if content_types.for_part(name) == Some(SLIDE_MASTER_CONTENT_TYPE)
            && seen_masters.insert(name.to_ascii_lowercase())
        {
            slide_master_parts.push(name.to_owned());
        }
    }

    for master_path in slide_master_parts {
        let master_xml = package.part(&master_path)?;
        ensure_xml_limit(master_xml)?;
        let mut master_reader = NsReader::from_reader(master_xml);
        let mut master_depth = 0_usize;
        let mut finished = false;
        for _ in 0..MAX_XML_EVENTS {
            let event = master_reader.read_event().map_err(xml_error)?;
            match event {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    let is_start = matches!(event, Event::Start(_));
                    let in_presentation_ns = bound_namespace_matches(
                        master_reader.resolver().resolve_element(tag.name()).0,
                        is_presentation_namespace,
                    );
                    if in_presentation_ns && tag.local_name().as_ref() == b"sldLayoutId" {
                        if let Some(id) =
                            optional_attribute_exact(tag, b"id", master_reader.decoder())?
                                .and_then(|value| value.parse::<u32>().ok())
                        {
                            ids.reserve(id);
                        }
                    }
                    if is_start {
                        master_depth += 1;
                        if master_depth > MAX_XML_DEPTH {
                            return Err(invalid_presentation(
                                "Slide master XML depth limit exceeded",
                            ));
                        }
                    }
                }
                Event::End(_) => {
                    master_depth = master_depth.checked_sub(1).ok_or_else(|| {
                        invalid_presentation("Unexpected closing tag in slide master XML")
                    })?;
                }
                Event::DocType(_) => {
                    return Err(invalid_presentation(
                        "DTD declarations are not allowed in OOXML",
                    ));
                }
                Event::Eof if master_depth == 0 => {
                    finished = true;
                    break;
                }
                Event::Eof => {
                    return Err(invalid_presentation("Unexpected end of slide master XML"))
                }
                _ => {}
            }
        }
        if !finished {
            return Err(invalid_presentation(
                "Slide master XML event limit exceeded",
            ));
        }
    }

    Ok(ids)
}

fn remap_slide_master_layout_ids(xml: &[u8], ids: &mut NumericIds) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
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
                let out_tag = if in_presentation_ns && tag.local_name().as_ref() == b"sldLayoutId" {
                    let new_id = ids.allocate().ok_or_else(|| {
                        invalid_presentation("Slide master/layout ID space is full")
                    })?;
                    replace_attribute(tag, b"id", &new_id.to_string(), reader.decoder())?
                } else {
                    tag.to_owned()
                };
                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation(
                            "Slide master XML depth limit exceeded",
                        ));
                    }
                    writer
                        .write_event(Event::Start(out_tag))
                        .map_err(xml_error)?;
                } else {
                    writer
                        .write_event(Event::Empty(out_tag))
                        .map_err(xml_error)?;
                }
            }
            Event::End(end) => {
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in slide master XML")
                })?;
                writer.write_event(Event::End(end)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                let output = writer.into_inner();
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of slide master XML")),
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation(
        "Slide master XML event limit exceeded",
    ))
}

fn find_comment_authors_part(package: &Package<'_>) -> AppResult<Option<String>> {
    let presentation_part = package.presentation_part();
    for rel in parse_relationships(package.part(package.presentation_rels_part())?)? {
        if rel.relationship_type.ends_with("/commentAuthors")
            && is_internal_target_mode(rel.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(presentation_part, &rel.target)?;
            if package.contains(&target) {
                return Ok(Some(target));
            }
        }
    }
    if package.contains("ppt/commentAuthors.xml") {
        return Ok(Some("ppt/commentAuthors.xml".to_owned()));
    }
    Ok(None)
}

fn parse_comment_authors(xml: &[u8]) -> AppResult<Vec<CommentAuthor>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut authors = Vec::new();
    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if in_presentation_ns && tag.local_name().as_ref() == b"cmAuthor" {
                    let id = required_attribute_exact(tag, b"id", reader.decoder())?
                        .parse::<u32>()
                        .map_err(|_| {
                            invalid_presentation("Comment author ID is not an unsigned integer")
                        })?;
                    let name = optional_attribute_exact(tag, b"name", reader.decoder())?
                        .unwrap_or_default();
                    let initials = optional_attribute_exact(tag, b"initials", reader.decoder())?
                        .unwrap_or_default();
                    let last_idx = optional_attribute_exact(tag, b"lastIdx", reader.decoder())?
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(0);
                    let clr_idx = optional_attribute_exact(tag, b"clrIdx", reader.decoder())?
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(0);
                    authors.push(CommentAuthor {
                        id,
                        name,
                        initials,
                        last_idx,
                        clr_idx,
                    });
                }
                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation(
                            "Comment authors XML depth limit exceeded",
                        ));
                    }
                }
            }
            Event::End(_) => {
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in comment authors XML")
                })?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => return Ok(authors),
            Event::Eof => {
                return Err(invalid_presentation(
                    "Unexpected end of comment authors XML",
                ))
            }
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Comment authors XML event limit exceeded",
    ))
}

fn write_comment_author_element(
    writer: &mut Writer<Vec<u8>>,
    tag_name: &str,
    author: &CommentAuthor,
) -> AppResult<()> {
    let id = author.id.to_string();
    let last_idx = author.last_idx.to_string();
    let clr_idx = author.clr_idx.to_string();
    let mut elem = BytesStart::new(tag_name);
    elem.push_attribute(("id", id.as_str()));
    elem.push_attribute(("name", author.name.as_str()));
    elem.push_attribute(("initials", author.initials.as_str()));
    elem.push_attribute(("lastIdx", last_idx.as_str()));
    elem.push_attribute(("clrIdx", clr_idx.as_str()));
    writer.write_event(Event::Empty(elem)).map_err(xml_error)
}

fn append_comment_authors_xml(
    existing_xml: Option<&[u8]>,
    new_authors: &[CommentAuthor],
    dialect: OoxmlDialect,
) -> AppResult<Vec<u8>> {
    let Some(xml) = existing_xml else {
        let mut writer = Writer::new(Vec::with_capacity(256 + new_authors.len() * 128));
        writer
            .get_mut()
            .write_all(
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{}\">",
                    dialect.presentation_ns()
                )
                .as_bytes(),
            )
            .map_err(AppError::from)?;
        for author in new_authors {
            write_comment_author_element(&mut writer, "p:cmAuthor", author)?;
        }
        writer
            .get_mut()
            .write_all(b"</p:cmAuthorLst>")
            .map_err(AppError::from)?;
        let output = writer.into_inner();
        ensure_xml_limit(&output)?;
        return Ok(output);
    };

    ensure_xml_limit(xml)?;
    if new_authors.is_empty() {
        return Ok(xml.to_vec());
    }
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + new_authors.len() * 128));
    let mut depth = 0_usize;
    let mut author_tag = "p:cmAuthor".to_owned();
    let mut inserted = false;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Empty(tag)
                if depth == 0
                    && bound_namespace_matches(
                        reader.resolver().resolve_element(tag.name()).0,
                        is_presentation_namespace,
                    )
                    && tag.local_name().as_ref() == b"cmAuthorLst" =>
            {
                let root_name = reader
                    .decoder()
                    .decode(tag.name().as_ref())
                    .map_err(xml_error)?
                    .into_owned();
                author_tag = root_name.rsplit_once(':').map_or_else(
                    || "cmAuthor".to_owned(),
                    |(prefix, _)| format!("{prefix}:cmAuthor"),
                );
                writer
                    .write_event(Event::Start(tag.into_owned()))
                    .map_err(xml_error)?;
                for author in new_authors {
                    write_comment_author_element(&mut writer, &author_tag, author)?;
                }
                writer
                    .write_event(Event::End(BytesEnd::new(root_name)))
                    .map_err(xml_error)?;
                inserted = true;
            }
            Event::Start(tag) => {
                if depth == 0
                    && bound_namespace_matches(
                        reader.resolver().resolve_element(tag.name()).0,
                        is_presentation_namespace,
                    )
                    && tag.local_name().as_ref() == b"cmAuthorLst"
                {
                    let root_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    author_tag = root_name.rsplit_once(':').map_or_else(
                        || "cmAuthor".to_owned(),
                        |(prefix, _)| format!("{prefix}:cmAuthor"),
                    );
                }
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(
                        "Comment authors XML depth limit exceeded",
                    ));
                }
                writer
                    .write_event(Event::Start(tag.into_owned()))
                    .map_err(xml_error)?;
            }
            Event::End(end) => {
                if depth == 1 && end.local_name().as_ref() == b"cmAuthorLst" && !inserted {
                    for author in new_authors {
                        write_comment_author_element(&mut writer, &author_tag, author)?;
                    }
                    inserted = true;
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in comment authors XML")
                })?;
                writer.write_event(Event::End(end)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                if !inserted {
                    return Err(invalid_presentation(
                        "Comment authors root element is missing",
                    ));
                }
                let output = writer.into_inner();
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => {
                return Err(invalid_presentation(
                    "Unexpected end of comment authors XML",
                ))
            }
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation(
        "Comment authors XML event limit exceeded",
    ))
}

fn merge_comment_authors(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    dialect: OoxmlDialect,
) -> AppResult<HashMap<u32, u32>> {
    let Some(source_authors_path) = find_comment_authors_part(source)? else {
        return Ok(HashMap::new());
    };
    let source_authors = parse_comment_authors(source.part(&source_authors_path)?)?;
    if source_authors.is_empty() {
        return Ok(HashMap::new());
    }

    let existing_dest_path = find_comment_authors_part(destination)?;
    let existing_dest_xml = match existing_dest_path.as_deref() {
        Some(path) => Some(destination.part(path)?.to_vec()),
        None => None,
    };
    let dest_authors = match existing_dest_xml.as_deref() {
        Some(xml) => parse_comment_authors(xml)?,
        None => Vec::new(),
    };

    let mut author_ids = NumericIds::new(0, u32::MAX);
    let mut clr_ids = NumericIds::new(0, u32::MAX);
    for author in &dest_authors {
        author_ids.reserve(author.id);
        clr_ids.reserve(author.clr_idx);
    }

    let mut author_map = HashMap::new();
    let mut claimed_existing_ids = HashSet::new();
    let mut new_authors = Vec::new();
    for src in source_authors {
        if let Some(existing) = dest_authors.iter().find(|candidate| {
            candidate.name == src.name
                && candidate.initials == src.initials
                && !claimed_existing_ids.contains(&candidate.id)
        }) {
            claimed_existing_ids.insert(existing.id);
            author_map.insert(src.id, existing.id);
        } else {
            let new_id = author_ids
                .allocate()
                .ok_or_else(|| invalid_presentation("Comment author ID space is full"))?;
            let new_clr_idx = clr_ids
                .allocate()
                .ok_or_else(|| invalid_presentation("Comment author color ID space is full"))?;
            author_map.insert(src.id, new_id);
            new_authors.push(CommentAuthor {
                id: new_id,
                name: src.name,
                initials: src.initials,
                last_idx: src.last_idx,
                clr_idx: new_clr_idx,
            });
        }
    }

    if let Some(dest_path) = existing_dest_path {
        if !new_authors.is_empty() {
            let merged_xml =
                append_comment_authors_xml(existing_dest_xml.as_deref(), &new_authors, dialect)?;
            destination.try_set_part(dest_path, merged_xml)?;
        }
    } else {
        let dest_path = "ppt/commentAuthors.xml".to_owned();
        let merged_xml = append_comment_authors_xml(None, &new_authors, dialect)?;
        destination.try_set_part(dest_path.clone(), merged_xml)?;

        let presentation_part = destination.presentation_part().to_owned();
        let presentation_rels_part = destination.presentation_rels_part().to_owned();
        let pres_rels = parse_relationships(destination.part(&presentation_rels_part)?)?;
        let has_rel = pres_rels.iter().any(|rel| {
            rel.relationship_type.ends_with("/commentAuthors")
                && is_internal_target_mode(rel.target_mode.as_deref()).unwrap_or(false)
                && resolve_relationship_target(&presentation_part, &rel.target)
                    .is_ok_and(|target| target.eq_ignore_ascii_case(&dest_path))
        });
        if !has_rel {
            let relationship_id = next_relationship_id(&pres_rels);
            let target = relative_target(&presentation_part, &dest_path)?;
            let updated_rels = modify_relationships(
                destination.part(&presentation_rels_part)?,
                &HashSet::new(),
                &HashMap::new(),
                &[Relationship {
                    id: relationship_id,
                    relationship_type: dialect.comment_authors_relationship_type().to_owned(),
                    target,
                    target_mode: None,
                }],
            )?;
            destination.try_set_part(presentation_rels_part, updated_rels)?;
        }
        let updated_ct = modify_content_types(
            destination.part(CONTENT_TYPES_PART)?,
            &[],
            &[(dest_path, COMMENT_AUTHORS_CONTENT_TYPE.to_owned())],
        )?;
        destination.try_set_part(CONTENT_TYPES_PART.to_owned(), updated_ct)?;
    }

    Ok(author_map)
}

fn remap_comment_author_ids(xml: &[u8], author_map: &HashMap<u32, u32>) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    if author_map.is_empty() {
        return Ok(xml.to_vec());
    }
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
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
                let out_tag = if in_presentation_ns && tag.local_name().as_ref() == b"cm" {
                    if let Some(mapped_id) =
                        optional_attribute_exact(tag, b"authorId", reader.decoder())?
                            .and_then(|value| value.parse::<u32>().ok())
                            .and_then(|old_id| author_map.get(&old_id).copied())
                    {
                        replace_attribute(
                            tag,
                            b"authorId",
                            &mapped_id.to_string(),
                            reader.decoder(),
                        )?
                    } else {
                        tag.to_owned()
                    }
                } else {
                    tag.to_owned()
                };
                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation("Comments XML depth limit exceeded"));
                    }
                    writer
                        .write_event(Event::Start(out_tag))
                        .map_err(xml_error)?;
                } else {
                    writer
                        .write_event(Event::Empty(out_tag))
                        .map_err(xml_error)?;
                }
            }
            Event::End(end) => {
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in comments XML")
                })?;
                writer.write_event(Event::End(end)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                let output = writer.into_inner();
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of comments XML")),
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation("Comments XML event limit exceeded"))
}

pub(super) fn import_slide(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_slide: &str,
    after: Option<usize>,
    mapping: &mut HashMap<String, String>,
) -> AppResult<usize> {
    let dialect = OoxmlDialect::detect(destination)?;
    let destination_slide = lookup_mapped_path(mapping, source_slide)
        .cloned()
        .ok_or_else(|| invalid_presentation("Imported slide path was not allocated"))?;
    let source_types = parse_content_types(source.part(CONTENT_TYPES_PART)?)?;
    let mut destination_notes_master = find_presentation_notes_master(destination)?;
    let mut notes_master_to_register = None;
    let mut slide_masters_to_register = Vec::new();
    let mut content_overrides = Vec::new();
    let mut master_and_layout_ids = collect_used_master_and_layout_ids(destination)?;
    let mut comment_author_map: Option<HashMap<u32, u32>> = None;
    copy_part_graph(
        source,
        destination,
        source_slide,
        &destination_slide,
        None,
        dialect,
        &mut destination_notes_master,
        &mut notes_master_to_register,
        &mut slide_masters_to_register,
        &mut master_and_layout_ids,
        &mut comment_author_map,
        &source_types,
        mapping,
        &mut content_overrides,
        0,
    )?;
    if !content_overrides.is_empty() {
        let content_types = modify_content_types(
            destination.part(CONTENT_TYPES_PART)?,
            &[],
            &content_overrides,
        )?;
        destination.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    }
    for slide_master_path in slide_masters_to_register {
        register_slide_master(
            destination,
            &slide_master_path,
            &mut master_and_layout_ids,
            dialect,
        )?;
    }
    if let Some(notes_master_path) = notes_master_to_register {
        register_notes_master(destination, &notes_master_path, dialect)?;
    }
    register_slide(destination, after, &destination_slide)
}

#[allow(clippy::too_many_arguments)]
fn copy_part_graph(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_part: &str,
    destination_part: &str,
    relationship_type: Option<&str>,
    dialect: OoxmlDialect,
    destination_notes_master: &mut Option<String>,
    notes_master_to_register: &mut Option<String>,
    slide_masters_to_register: &mut Vec<String>,
    master_and_layout_ids: &mut NumericIds,
    comment_author_map: &mut Option<HashMap<u32, u32>>,
    source_types: &ContentTypes,
    mapping: &mut HashMap<String, String>,
    content_overrides: &mut Vec<(String, String)>,
    depth: usize,
) -> AppResult<()> {
    if depth > MAX_RELATIONSHIP_DEPTH {
        return Err(invalid_presentation(format!(
            "Imported relationship graph exceeds {MAX_RELATIONSHIP_DEPTH} levels"
        )));
    }
    if destination.contains(destination_part) {
        return Ok(());
    }
    let source_len = source.part_len(source_part)?;
    destination.check_part_budget(destination_part, source_len)?;
    let raw_data = source.part(source_part)?;
    let is_slide_master = relationship_type.is_some_and(|rel| rel.ends_with("/slideMaster"))
        || source_types.for_part(source_part) == Some(SLIDE_MASTER_CONTENT_TYPE);
    let is_comments = relationship_type.is_some_and(|rel| rel.ends_with("/comments"));
    let data = if is_slide_master {
        remap_slide_master_layout_ids(raw_data, master_and_layout_ids)?
    } else if is_comments {
        let author_map = match comment_author_map {
            Some(existing) => existing,
            None => {
                let merged = merge_comment_authors(source, destination, dialect)?;
                comment_author_map.insert(merged)
            }
        };
        remap_comment_author_ids(raw_data, author_map)?
    } else {
        raw_data.to_vec()
    };
    destination.try_set_part(destination_part.to_owned(), data)?;
    if !destination_part.ends_with(".rels") {
        if let Some(content_type) = source_types.for_part(source_part) {
            content_overrides.push((destination_part.to_owned(), content_type.to_owned()));
        }
    }

    let source_rels_name = relationships_part_name(source_part);
    let Some(source_rels) = source.optional_part(&source_rels_name)? else {
        return Ok(());
    };
    let relationships = parse_relationships(source_rels)?;
    let mut target_updates = HashMap::new();
    for relationship in relationships {
        if !is_internal_target_mode(relationship.target_mode.as_deref())? {
            continue;
        }
        let dependency_source = resolve_relationship_target(source_part, &relationship.target)?;
        if !source.contains(&dependency_source) {
            return Err(invalid_presentation(format!(
                "Imported relationship target is missing: {dependency_source}"
            )));
        }
        let mut reused_existing_target = false;
        let dependency_destination = if relationship.relationship_type.ends_with("/notesMaster") {
            if let Some(notes_master) = destination_notes_master.as_deref() {
                reused_existing_target = true;
                notes_master.to_owned()
            } else {
                let allocated = mapped_dependency_path(destination, &dependency_source, mapping)?;
                *destination_notes_master = Some(allocated.clone());
                *notes_master_to_register = Some(allocated.clone());
                allocated
            }
        } else if relationship.relationship_type.ends_with("/slideMaster") {
            let allocated = mapped_dependency_path(destination, &dependency_source, mapping)?;
            if !destination.contains(&allocated)
                && !slide_masters_to_register
                    .iter()
                    .any(|existing| existing.eq_ignore_ascii_case(&allocated))
            {
                slide_masters_to_register.push(allocated.clone());
            }
            allocated
        } else {
            mapped_dependency_path(destination, &dependency_source, mapping)?
        };
        target_updates.insert(
            relationship.id.clone(),
            relative_target(destination_part, &dependency_destination)?,
        );
        if !reused_existing_target && !destination.contains(&dependency_destination) {
            copy_part_graph(
                source,
                destination,
                &dependency_source,
                &dependency_destination,
                Some(&relationship.relationship_type),
                dialect,
                destination_notes_master,
                notes_master_to_register,
                slide_masters_to_register,
                master_and_layout_ids,
                comment_author_map,
                source_types,
                mapping,
                content_overrides,
                depth + 1,
            )?;
        }
    }
    let rewritten = modify_relationships(source_rels, &HashSet::new(), &target_updates, &[])?;
    destination.try_set_part(relationships_part_name(destination_part), rewritten)?;
    Ok(())
}

fn register_slide_master(
    package: &mut Package<'_>,
    slide_master_path: &str,
    master_and_layout_ids: &mut NumericIds,
    dialect: OoxmlDialect,
) -> AppResult<()> {
    let presentation_part = package.presentation_part().to_owned();
    let presentation_rels_part = package.presentation_rels_part().to_owned();
    let relationships = parse_relationships(package.part(&presentation_rels_part)?)?;
    for relationship in &relationships {
        if relationship.relationship_type.ends_with("/slideMaster")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(&presentation_part, &relationship.target)?;
            if target.eq_ignore_ascii_case(slide_master_path) {
                return Ok(());
            }
        }
    }
    let relationship_id = next_relationship_id(&relationships);
    let target = relative_target(&presentation_part, slide_master_path)?;
    let rels = modify_relationships(
        package.part(&presentation_rels_part)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id.clone(),
            relationship_type: dialect.slide_master_relationship_type().to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let xml = package.part(&presentation_part)?;
    let presentation =
        insert_slide_master_id(xml, &relationship_id, master_and_layout_ids, dialect)?;
    package.try_set_part(presentation_part, presentation)?;
    package.try_set_part(presentation_rels_part, rels)?;
    Ok(())
}

fn insert_slide_master_id(
    xml: &[u8],
    relationship_id: &str,
    master_ids: &mut NumericIds,
    dialect: OoxmlDialect,
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut prefix: Option<String> = None;
    let mut list_name: Option<String> = None;
    let mut in_sld_master = false;
    let mut empty_list_span: Option<std::ops::Range<usize>> = None;
    let mut list_end_offset: Option<usize> = None;
    let mut before_notes_master: Option<usize> = None;
    let mut before_handout_master: Option<usize> = None;
    let mut before_sld_id_lst: Option<usize> = None;
    let mut first_child_start: Option<usize> = None;
    let mut root_end_offset: Option<usize> = None;

    for _ in 0..MAX_XML_EVENTS {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 0 && in_presentation_ns && tag.local_name().as_ref() == b"presentation"
                {
                    let full_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    prefix = Some(
                        full_name
                            .rsplit_once(':')
                            .map_or_else(String::new, |(p, _)| format!("{p}:")),
                    );
                } else if depth == 1 {
                    if first_child_start.is_none() {
                        first_child_start = Some(start);
                    }
                    if in_presentation_ns {
                        match tag.local_name().as_ref() {
                            b"sldMasterIdLst" => {
                                list_name = Some(
                                    reader
                                        .decoder()
                                        .decode(tag.name().as_ref())
                                        .map_err(xml_error)?
                                        .into_owned(),
                                );
                                if is_start {
                                    in_sld_master = true;
                                } else {
                                    empty_list_span =
                                        Some(start..reader.buffer_position() as usize);
                                }
                            }
                            b"notesMasterIdLst" if before_notes_master.is_none() => {
                                before_notes_master = Some(start);
                            }
                            b"handoutMasterIdLst" if before_handout_master.is_none() => {
                                before_handout_master = Some(start);
                            }
                            b"sldIdLst" if before_sld_id_lst.is_none() => {
                                before_sld_id_lst = Some(start);
                            }
                            _ => {}
                        }
                    }
                } else if depth == 2
                    && in_sld_master
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldMasterId"
                {
                    if let Some(id) = optional_attribute_exact(tag, b"id", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok())
                    {
                        master_ids.reserve(id);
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
                if depth == 2 && in_sld_master {
                    list_end_offset = Some(start);
                    in_sld_master = false;
                } else if depth == 1 && root_end_offset.is_none() {
                    root_end_offset = Some(start);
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
                let prefix = prefix
                    .ok_or_else(|| invalid_presentation("Presentation root element is missing"))?;
                let master_id = master_ids
                    .allocate()
                    .ok_or_else(|| invalid_presentation("Slide master ID space is full"))?;
                let list_tag = list_name.unwrap_or_else(|| format!("{prefix}sldMasterIdLst"));
                let entry_tag = list_tag.rsplit_once(':').map_or_else(
                    || "sldMasterId".to_owned(),
                    |(p, _)| format!("{p}:sldMasterId"),
                );
                let (declaration, attribute) = if entry_tag.starts_with("r:") {
                    ("xmlns:rel", "rel:id")
                } else {
                    ("xmlns:r", "r:id")
                };
                let id_str = master_id.to_string();
                let mut entry = BytesStart::new(entry_tag.as_str());
                entry.push_attribute(("id", id_str.as_str()));
                entry.push_attribute((declaration, dialect.office_relationships_ns()));
                entry.push_attribute((attribute, relationship_id));

                if let Some(offset) = list_end_offset {
                    let mut writer = Writer::new(Vec::with_capacity(128));
                    writer.write_event(Event::Empty(entry)).map_err(xml_error)?;
                    return splice_presentation_xml(xml, offset..offset, &writer.into_inner());
                }

                let mut writer = Writer::new(Vec::with_capacity(192));
                writer
                    .write_event(Event::Start(BytesStart::new(list_tag.as_str())))
                    .map_err(xml_error)?;
                writer.write_event(Event::Empty(entry)).map_err(xml_error)?;
                writer
                    .write_event(Event::End(BytesEnd::new(list_tag.as_str())))
                    .map_err(xml_error)?;
                let snippet = writer.into_inner();
                let span = if let Some(existing) = empty_list_span {
                    existing
                } else {
                    let offset = before_notes_master
                        .or(before_handout_master)
                        .or(before_sld_id_lst)
                        .or(first_child_start)
                        .or(root_end_offset)
                        .ok_or_else(|| {
                            invalid_presentation(
                                "Presentation XML has no valid insertion point for sldMasterIdLst",
                            )
                        })?;
                    offset..offset
                };
                return splice_presentation_xml(xml, span, &snippet);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

fn find_presentation_notes_master(package: &Package<'_>) -> AppResult<Option<String>> {
    let presentation_part = package.presentation_part();
    let relationships = parse_relationships(package.part(package.presentation_rels_part())?)?;
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/notesMaster")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(presentation_part, &relationship.target)?;
            if package.contains(&target) {
                return Ok(Some(target));
            }
        }
    }
    Ok(None)
}

fn register_notes_master(
    package: &mut Package<'_>,
    notes_master_path: &str,
    dialect: OoxmlDialect,
) -> AppResult<()> {
    let presentation_part = package.presentation_part().to_owned();
    let presentation_rels_part = package.presentation_rels_part().to_owned();
    let relationships = parse_relationships(package.part(&presentation_rels_part)?)?;
    let relationship_id = next_relationship_id(&relationships);
    let target = relative_target(&presentation_part, notes_master_path)?;
    let rels = modify_relationships(
        package.part(&presentation_rels_part)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id.clone(),
            relationship_type: dialect.notes_master_relationship_type().to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let xml = package.part(&presentation_part)?;
    let presentation = insert_notes_master_id_lst(xml, &relationship_id, dialect)?;
    package.try_set_part(presentation_part, presentation)?;
    package.try_set_part(presentation_rels_part, rels)?;
    Ok(())
}

fn insert_notes_master_id_lst(
    xml: &[u8],
    relationship_id: &str,
    dialect: OoxmlDialect,
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut prefix: Option<String> = None;
    let mut after_sld_master: Option<usize> = None;
    let mut in_sld_master = false;
    let mut existing_notes_master_span: Option<std::ops::Range<usize>> = None;
    let mut in_notes_master = false;
    let mut before_handout_master: Option<usize> = None;
    let mut before_sld_id_lst: Option<usize> = None;

    for _ in 0..MAX_XML_EVENTS {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 0 && in_presentation_ns && tag.local_name().as_ref() == b"presentation"
                {
                    let full_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    prefix = Some(
                        full_name
                            .rsplit_once(':')
                            .map_or_else(String::new, |(p, _)| format!("{p}:")),
                    );
                } else if depth == 1 && in_presentation_ns {
                    match tag.local_name().as_ref() {
                        b"sldMasterIdLst" => {
                            if is_start {
                                in_sld_master = true;
                            } else {
                                after_sld_master = Some(reader.buffer_position() as usize);
                            }
                        }
                        b"notesMasterIdLst" => {
                            let end = reader.buffer_position() as usize;
                            existing_notes_master_span = Some(start..end);
                            if is_start {
                                in_notes_master = true;
                            }
                        }
                        b"handoutMasterIdLst" if before_handout_master.is_none() => {
                            before_handout_master = Some(start);
                        }
                        b"sldIdLst" if before_sld_id_lst.is_none() => {
                            before_sld_id_lst = Some(start);
                        }
                        _ => {}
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
                if depth == 2 {
                    if in_sld_master {
                        after_sld_master = Some(reader.buffer_position() as usize);
                        in_sld_master = false;
                    } else if in_notes_master {
                        if let Some(span) = existing_notes_master_span.as_mut() {
                            span.end = reader.buffer_position() as usize;
                        }
                        in_notes_master = false;
                    }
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
                let prefix = prefix
                    .ok_or_else(|| invalid_presentation("Presentation root element is missing"))?;
                let list_tag = format!("{prefix}notesMasterIdLst");
                let entry_tag = format!("{prefix}notesMasterId");
                let (declaration, attribute) = if prefix == "r:" {
                    ("xmlns:rel", "rel:id")
                } else {
                    ("xmlns:r", "r:id")
                };
                let mut writer = Writer::new(Vec::with_capacity(160));
                writer
                    .write_event(Event::Start(BytesStart::new(list_tag.as_str())))
                    .map_err(xml_error)?;
                let mut entry = BytesStart::new(entry_tag.as_str());
                entry.push_attribute((declaration, dialect.office_relationships_ns()));
                entry.push_attribute((attribute, relationship_id));
                writer.write_event(Event::Empty(entry)).map_err(xml_error)?;
                writer
                    .write_event(Event::End(BytesEnd::new(list_tag.as_str())))
                    .map_err(xml_error)?;
                let snippet = writer.into_inner();
                let span = if let Some(existing) = existing_notes_master_span {
                    existing
                } else {
                    let offset = after_sld_master
                        .or(before_handout_master)
                        .or(before_sld_id_lst)
                        .ok_or_else(|| {
                            invalid_presentation(
                                "Presentation XML has no valid insertion point for notesMasterIdLst",
                            )
                        })?;
                    offset..offset
                };
                return splice_presentation_xml(xml, span, &snippet);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

fn lookup_mapped_path<'a>(
    mapping: &'a HashMap<String, String>,
    source_path: &str,
) -> Option<&'a String> {
    mapping.get(source_path).or_else(|| {
        mapping
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(source_path))
            .map(|(_, value)| value)
    })
}

fn mapped_dependency_path(
    destination: &Package<'_>,
    source_path: &str,
    mapping: &mut HashMap<String, String>,
) -> AppResult<String> {
    if let Some(path) = lookup_mapped_path(mapping, source_path) {
        return Ok(path.clone());
    }
    let selected = if !destination.contains_ignore_ascii_case(source_path)
        && !destination.contains_ignore_ascii_case(&relationships_part_name(source_path))
        && !mapping
            .values()
            .any(|path| path.eq_ignore_ascii_case(source_path))
    {
        source_path.to_owned()
    } else {
        next_collision_path(destination, source_path, mapping)?
    };
    mapping.insert(source_path.to_owned(), selected.clone());
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTES_SLIDE_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";
    const NOTES_MASTER_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml";
    const COMMENTS_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.comments+xml";
    const SLIDE_LAYOUT_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml";

    fn zip_entries(entries: BTreeMap<String, Vec<u8>>) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in entries {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .unwrap();
            writer.write_all(&data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn simple_slide_xml(title: &str) -> Vec<u8> {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
        )
        .into_bytes()
    }

    fn assert_no_dangling_internal_relationships(pptx: &[u8]) {
        let package = Package::open(pptx).unwrap();
        for name in package.active_names() {
            if !name.ends_with(".rels") {
                continue;
            }
            let owner = if name == "_rels/.rels" {
                String::new()
            } else if let Some((parent, file)) = name.rsplit_once("/_rels/") {
                let stem = file.strip_suffix(".rels").unwrap();
                format!("{parent}/{stem}")
            } else {
                continue;
            };
            let rels = parse_relationships(package.part(name).unwrap()).unwrap();
            for rel in rels {
                if is_internal_target_mode(rel.target_mode.as_deref()).unwrap() {
                    let target = resolve_relationship_target(&owner, &rel.target).unwrap();
                    assert!(
                        package.contains(&target),
                        "dangling relationship in {name} (id={}): target {target} missing",
                        rel.id
                    );
                }
            }
        }
    }

    fn presentation_child_local_names(xml: &[u8]) -> Vec<String> {
        let mut reader = NsReader::from_reader(xml);
        let mut depth = 0_usize;
        let mut children = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(tag) => {
                    if depth == 1 {
                        children
                            .push(String::from_utf8_lossy(tag.local_name().as_ref()).into_owned());
                    }
                    depth += 1;
                }
                Event::Empty(tag) => {
                    if depth == 1 {
                        children
                            .push(String::from_utf8_lossy(tag.local_name().as_ref()).into_owned());
                    }
                }
                Event::End(_) => depth -= 1,
                Event::Eof => break,
                _ => {}
            }
        }
        children
    }

    fn build_deck(
        slide_count: usize,
        with_notes_master: bool,
        with_sld_and_handout_masters: bool,
        explicit_internal_mode: bool,
        slide1_notes_and_comments: bool,
        all_slides_notes: bool,
    ) -> Vec<u8> {
        let mode_attr = if explicit_internal_mode {
            " TargetMode=\"Internal\""
        } else {
            ""
        };
        let mut entries = BTreeMap::new();
        let mut overrides = String::new();
        let mut pres_rels = String::new();
        let mut sld_ids = String::new();

        for idx in 1..=slide_count {
            overrides.push_str(&format!(
                "<Override PartName=\"/ppt/slides/slide{idx}.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>"
            ));
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId{idx}\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide{idx}.xml\"{mode_attr}/>"
            ));
            sld_ids.push_str(&format!(
                "<p:sldId id=\"{}\" r:id=\"rId{idx}\"/>",
                255 + idx
            ));
            entries.insert(
                format!("ppt/slides/slide{idx}.xml"),
                simple_slide_xml(&format!("Slide {idx}")),
            );
            let mut slide_rels = format!(
                "<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"{mode_attr}/><Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/shared.bin\"{mode_attr}/><Relationship Id=\"rId9\" Type=\"{OFFICE_RELATIONSHIPS_NS}/hyperlink\" Target=\"https://example.invalid/doc\" TargetMode=\"External\"/>"
            );
            let has_notes = all_slides_notes || (slide1_notes_and_comments && idx == 1);
            let has_comments = slide1_notes_and_comments && idx == 1;
            if has_notes {
                let notes_path = format!("ppt/notesSlides/notesSlide{idx}.xml");
                overrides.push_str(&format!(
                    "<Override PartName=\"/{notes_path}\" ContentType=\"{NOTES_SLIDE_CT}\"/>"
                ));
                slide_rels.push_str(&format!(
                    "<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide{idx}.xml\"{mode_attr}/>"
                ));
                entries.insert(
                    notes_path,
                    format!(
                        "<p:notes xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Notes {idx}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"
                    )
                    .into_bytes(),
                );
                let mut notes_rels = format!(
                    "<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"../slides/slide{idx}.xml\"{mode_attr}/>"
                );
                if with_notes_master {
                    notes_rels.push_str(&format!(
                        "<Relationship Id=\"rId2\" Type=\"{NOTES_MASTER_RELATIONSHIP_TYPE}\" Target=\"../notesMasters/notesMaster1.xml\"{mode_attr}/>"
                    ));
                }
                entries.insert(
                    format!("ppt/notesSlides/_rels/notesSlide{idx}.xml.rels"),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{notes_rels}</Relationships>"
                    )
                    .into_bytes(),
                );
            }
            if has_comments {
                let comment_path = format!("ppt/comments/comment{idx}.xml");
                overrides.push_str(&format!(
                    "<Override PartName=\"/{comment_path}\" ContentType=\"{COMMENTS_CT}\"/>"
                ));
                slide_rels.push_str(&format!(
                    "<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/comments\" Target=\"../comments/comment{idx}.xml\"{mode_attr}/>"
                ));
                entries.insert(
                    comment_path,
                    format!(
                        "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Comment {idx}</p:text></p:cm></p:cmLst>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    format!("ppt/comments/_rels/comment{idx}.xml.rels"),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"/>"
                    )
                    .into_bytes(),
                );
            }
            entries.insert(
                format!("ppt/slides/_rels/slide{idx}.xml.rels"),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{slide_rels}</Relationships>"
                )
                .into_bytes(),
            );
        }

        let mut pres_prefix_children = String::new();
        if with_sld_and_handout_masters {
            pres_prefix_children.push_str("<p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId50\"/></p:sldMasterIdLst>");
        }
        if with_notes_master {
            overrides.push_str(&format!(
                "<Override PartName=\"/ppt/notesMasters/notesMaster1.xml\" ContentType=\"{NOTES_MASTER_CT}\"/>"
            ));
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId60\" Type=\"{NOTES_MASTER_RELATIONSHIP_TYPE}\" Target=\"notesMasters/notesMaster1.xml\"{mode_attr}/>"
            ));
            pres_prefix_children.push_str(
                "<p:notesMasterIdLst><p:notesMasterId r:id=\"rId60\"/></p:notesMasterIdLst>",
            );
            entries.insert(
                "ppt/notesMasters/notesMaster1.xml".to_owned(),
                format!(
                    "<p:notesMaster xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notesMaster>"
                )
                .into_bytes(),
            );
        }
        if with_sld_and_handout_masters {
            pres_prefix_children.push_str(
                "<p:handoutMasterIdLst><p:handoutMasterId r:id=\"rId51\"/></p:handoutMasterIdLst>",
            );
        }

        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"bin\" ContentType=\"application/octet-stream\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>{overrides}</Types>"
            )
            .into_bytes(),
        );
        entries.insert(
            "_rels/.rels".to_owned(),
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\">{pres_prefix_children}<p:sldIdLst>{sld_ids}</p:sldIdLst><p:extLst><p:ext uri=\"kept-ext\"/></p:extLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{pres_rels}</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideLayouts/slideLayout1.xml".to_owned(),
            format!(
                "<p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/media/shared.bin".to_owned(), b"shared-media".to_vec());
        entries.insert(
            "customXml/item1.xml".to_owned(),
            b"<custom>preserved</custom>".to_vec(),
        );
        zip_entries(entries)
    }

    #[test]
    fn delete_slide_cleans_up_exclusive_notes_and_comments_and_add_slide_is_clean() {
        let pptx = build_deck(2, true, false, false, true, false);
        let deleted = edit(
            PresentationEditRequest {
                data: pptx,
                operation: PresentationEditOperation::Delete { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after_delete = Package::open(&deleted).unwrap();
        assert!(!after_delete.contains("ppt/slides/slide1.xml"));
        assert!(!after_delete.contains("ppt/slides/_rels/slide1.xml.rels"));
        assert!(!after_delete.contains("ppt/notesSlides/notesSlide1.xml"));
        assert!(!after_delete.contains("ppt/notesSlides/_rels/notesSlide1.xml.rels"));
        assert!(!after_delete.contains("ppt/comments/comment1.xml"));
        assert!(!after_delete.contains("ppt/comments/_rels/comment1.xml.rels"));
        // Shared parts and unknown custom parts must remain untouched.
        assert!(after_delete.contains("ppt/notesMasters/notesMaster1.xml"));
        assert!(after_delete.contains("ppt/slideLayouts/slideLayout1.xml"));
        assert!(after_delete.contains("ppt/media/shared.bin"));
        assert!(after_delete.contains("customXml/item1.xml"));

        let ct = parse_content_types(after_delete.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert!(!ct.overrides.contains_key("ppt/notesSlides/notesSlide1.xml"));
        assert!(!ct.overrides.contains_key("ppt/comments/comment1.xml"));
        assert!(!ct.overrides.contains_key("ppt/slides/slide1.xml"));
        assert_no_dangling_internal_relationships(&deleted);

        // Adding a new slide reuses ppt/slides/slide1.xml and must not inherit any notes/comments.
        let added = edit(
            PresentationEditRequest {
                data: deleted,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after_add = Package::open(&added).unwrap();
        assert!(after_add.contains("ppt/slides/slide1.xml"));
        assert!(!after_add.contains("ppt/notesSlides/notesSlide1.xml"));
        assert!(!after_add.contains("ppt/comments/comment1.xml"));
        let new_slide_rels =
            parse_relationships(after_add.part("ppt/slides/_rels/slide1.xml.rels").unwrap())
                .unwrap();
        assert!(!new_slide_rels
            .iter()
            .any(|rel| rel.relationship_type.ends_with("/notesSlide")
                || rel.relationship_type.ends_with("/comments")));
        assert!(new_slide_rels
            .iter()
            .any(|rel| rel.relationship_type.ends_with("/slideLayout")));
        assert_no_dangling_internal_relationships(&added);
    }

    #[test]
    fn delete_slide_preserves_notes_and_comments_still_referenced_by_another_slide() {
        let pptx = build_deck(2, true, false, false, true, false);
        // Make slide2 also reference notesSlide1.xml and comment1.xml.
        let mut pkg = Package::open(&pptx).unwrap();
        let slide2_rels = modify_relationships(
            pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap(),
            &HashSet::new(),
            &HashMap::new(),
            &[
                Relationship {
                    id: "rId20".to_owned(),
                    relationship_type: format!("{OFFICE_RELATIONSHIPS_NS}/notesSlide"),
                    target: "../notesSlides/notesSlide1.xml".to_owned(),
                    target_mode: Some("Internal".to_owned()),
                },
                Relationship {
                    id: "rId21".to_owned(),
                    relationship_type: format!("{OFFICE_RELATIONSHIPS_NS}/comments"),
                    target: "../comments/comment1.xml".to_owned(),
                    target_mode: None,
                },
            ],
        )
        .unwrap();
        pkg.set_part("ppt/slides/_rels/slide2.xml.rels".to_owned(), slide2_rels);
        // Point notesSlide1's backlink at slide2 so the surviving shared notes part is self-consistent.
        let notes1_rels = modify_relationships(
            pkg.part("ppt/notesSlides/_rels/notesSlide1.xml.rels")
                .unwrap(),
            &HashSet::new(),
            &HashMap::from([("rId1".to_owned(), "../slides/slide2.xml".to_owned())]),
            &[],
        )
        .unwrap();
        pkg.set_part(
            "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
            notes1_rels,
        );
        let shared_pptx = pkg.finish().unwrap();

        let deleted = edit(
            PresentationEditRequest {
                data: shared_pptx,
                operation: PresentationEditOperation::Delete { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after_delete = Package::open(&deleted).unwrap();
        assert!(after_delete.contains("ppt/notesSlides/notesSlide1.xml"));
        assert!(after_delete.contains("ppt/comments/comment1.xml"));
        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn explicit_internal_target_mode_works_across_load_edit_duplicate_and_reuse() {
        let deck = build_deck(1, true, false, true, true, false);

        // Load / Inspect
        let inspected = edit(
            PresentationEditRequest {
                data: deck.clone(),
                operation: PresentationEditOperation::Inspect { slide_index: 0 },
            },
            None,
        )
        .unwrap();
        assert_eq!(inspected.slide_count, 1);

        // Edit text
        let edited = edit(
            PresentationEditRequest {
                data: deck.clone(),
                operation: PresentationEditOperation::UpdateText {
                    slide_index: 0,
                    title: "Updated".to_owned(),
                    body: "Body".to_owned(),
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        // Duplicate (exercises slide_rels notesSlide/comments + notesSlide backlink)
        let duplicated = edit(
            PresentationEditRequest {
                data: edited,
                operation: PresentationEditOperation::Duplicate { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        assert_no_dangling_internal_relationships(&duplicated);

        // Add (exercises new_slide_relationships layout lookup with TargetMode="Internal")
        let added = edit(
            PresentationEditRequest {
                data: duplicated,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 1,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        assert_no_dangling_internal_relationships(&added);

        // ReuseSlides (exercises copy_part_graph + find_slide_layout with TargetMode="Internal")
        let source = build_deck(1, true, false, true, true, false);
        let reused = edit(
            PresentationEditRequest {
                data: added,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 2,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();
        assert_no_dangling_internal_relationships(&reused);
        let final_pkg = Package::open(&reused).unwrap();
        assert_eq!(slide_order(&final_pkg).unwrap().len(), 4);
    }

    #[test]
    fn duplicate_slide_clones_comments_with_unique_part_and_override() {
        let deck = build_deck(1, true, false, false, true, false);
        let duplicated = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::Duplicate { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&duplicated).unwrap();
        let slides = slide_order(&pkg).unwrap();
        assert_eq!(slides.len(), 2);

        let comment_target = |slide: &str| -> String {
            let rels =
                parse_relationships(pkg.part(&relationships_part_name(slide)).unwrap()).unwrap();
            let rel = rels
                .into_iter()
                .find(|r| r.relationship_type.ends_with("/comments"))
                .expect("slide should have comments relationship");
            resolve_relationship_target(slide, &rel.target).unwrap()
        };
        let first_comment = comment_target(&slides[0]);
        let second_comment = comment_target(&slides[1]);
        assert_ne!(first_comment, second_comment);
        assert_eq!(first_comment, "ppt/comments/comment1.xml");
        assert!(pkg.contains(&first_comment));
        assert!(pkg.contains(&second_comment));
        assert_eq!(
            pkg.part(&first_comment).unwrap(),
            pkg.part(&second_comment).unwrap()
        );

        let ct = parse_content_types(pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert_eq!(
            ct.overrides.get(&first_comment).map(String::as_str),
            Some(COMMENTS_CT)
        );
        assert_eq!(
            ct.overrides.get(&second_comment).map(String::as_str),
            Some(COMMENTS_CT)
        );
        assert_no_dangling_internal_relationships(&duplicated);
    }

    #[test]
    fn reuse_slides_remaps_notes_master_when_destination_has_one() {
        let destination = build_deck(1, true, false, false, false, false);
        let source = build_deck(1, true, false, false, true, false);

        let reused = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        let notes_masters: Vec<&str> = pkg
            .active_names()
            .filter(|name| name.starts_with("ppt/notesMasters/") && name.ends_with(".xml"))
            .collect();
        assert_eq!(notes_masters, vec!["ppt/notesMasters/notesMaster1.xml"]);

        let slides = slide_order(&pkg).unwrap();
        let imported_slide_rels =
            parse_relationships(pkg.part(&relationships_part_name(&slides[1])).unwrap()).unwrap();
        let notes_rel = imported_slide_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/notesSlide"))
            .unwrap();
        let notes_path = resolve_relationship_target(&slides[1], &notes_rel.target).unwrap();
        let notes_rels =
            parse_relationships(pkg.part(&relationships_part_name(&notes_path)).unwrap()).unwrap();
        let master_rel = notes_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/notesMaster"))
            .unwrap();
        assert_eq!(
            resolve_relationship_target(&notes_path, &master_rel.target).unwrap(),
            "ppt/notesMasters/notesMaster1.xml"
        );
        assert_no_dangling_internal_relationships(&reused);
    }

    #[test]
    fn reuse_slides_registers_notes_master_in_valid_xsd_order_when_destination_lacks_one() {
        // Case A: Destination has <p:sldMasterIdLst> and <p:handoutMasterIdLst> before <p:sldIdLst>.
        let destination_with_masters = build_deck(1, false, true, false, false, false);
        let source = build_deck(2, true, false, false, false, true);

        let reused = edit(
            PresentationEditRequest {
                data: destination_with_masters,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        let notes_masters: Vec<&str> = pkg
            .active_names()
            .filter(|name| name.starts_with("ppt/notesMasters/") && name.ends_with(".xml"))
            .collect();
        assert_eq!(notes_masters, vec!["ppt/notesMasters/notesMaster1.xml"]);

        let pres_rels = parse_relationships(pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        let master_rels: Vec<_> = pres_rels
            .iter()
            .filter(|rel| rel.relationship_type.ends_with("/notesMaster"))
            .collect();
        assert_eq!(master_rels.len(), 1);
        assert_eq!(
            resolve_relationship_target(PRESENTATION_PART, &master_rels[0].target).unwrap(),
            "ppt/notesMasters/notesMaster1.xml"
        );

        let children = presentation_child_local_names(pkg.part(PRESENTATION_PART).unwrap());
        assert_eq!(
            children,
            vec![
                "sldMasterIdLst",
                "notesMasterIdLst",
                "handoutMasterIdLst",
                "sldIdLst",
                "extLst",
            ]
        );
        let pres_xml = String::from_utf8_lossy(pkg.part(PRESENTATION_PART).unwrap());
        assert!(pres_xml.contains(&format!("r:id=\"{}\"", master_rels[0].id)));
        assert_no_dangling_internal_relationships(&reused);

        // Case B: Destination has neither <p:sldMasterIdLst> nor <p:handoutMasterIdLst>.
        let destination_minimal = build_deck(1, false, false, false, false, false);
        let reused_minimal = edit(
            PresentationEditRequest {
                data: destination_minimal,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg_minimal = Package::open(&reused_minimal).unwrap();
        let children_minimal =
            presentation_child_local_names(pkg_minimal.part(PRESENTATION_PART).unwrap());
        assert_eq!(
            children_minimal,
            vec!["notesMasterIdLst", "sldIdLst", "extLst"]
        );
        assert_no_dangling_internal_relationships(&reused_minimal);
    }

    #[test]
    fn duplicate_slide_deduplicates_repeated_notes_relationships() {
        let base_deck = build_deck(1, true, false, false, true, false);
        let mut setup_pkg = Package::open(&base_deck).unwrap();
        let extra_notes_rels = [
            ("rId30", "../notesSlides/notesSlide1.xml"),
            ("rId31", "../notesSlides/notesSlide1.xml"),
            ("rId32", "../notesSlides/notesSlide1.xml"),
            ("rId33", "../notesSlides/notesSlide1.xml"),
        ]
        .into_iter()
        .map(|(id, target)| Relationship {
            id: id.to_owned(),
            relationship_type: format!("{OFFICE_RELATIONSHIPS_NS}/notesSlide"),
            target: target.to_owned(),
            target_mode: None,
        })
        .collect::<Vec<_>>();
        let updated_slide1_rels = modify_relationships(
            setup_pkg.part("ppt/slides/_rels/slide1.xml.rels").unwrap(),
            &HashSet::new(),
            &HashMap::new(),
            &extra_notes_rels,
        )
        .unwrap();
        setup_pkg.set_part(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            updated_slide1_rels,
        );
        let repeated_deck = setup_pkg.finish().unwrap();

        let mut pkg = Package::open(&repeated_deck).unwrap();
        let new_index =
            insert_cloned_slide(&mut pkg, Some(0), "ppt/slides/slide1.xml", false, None).unwrap();
        assert_eq!(new_index, 1);

        let added_notes_parts: Vec<&str> = pkg
            .additions
            .values()
            .map(|(name, _)| name.as_str())
            .filter(|name| name.starts_with("ppt/notesSlides/") && name.ends_with(".xml"))
            .collect();
        assert_eq!(
            added_notes_parts.len(),
            1,
            "5 repeated /notesSlide relationships must clone only 1 notes part, got {added_notes_parts:?}"
        );
        let cloned_notes_path = added_notes_parts[0].to_owned();
        assert_ne!(cloned_notes_path, "ppt/notesSlides/notesSlide1.xml");

        let duplicated = pkg.finish().unwrap();
        let reopened = Package::open(&duplicated).unwrap();
        let slides = slide_order(&reopened).unwrap();
        assert_eq!(slides.len(), 2);

        let duplicated_rels =
            parse_relationships(reopened.part(&relationships_part_name(&slides[1])).unwrap())
                .unwrap();
        let notes_rels: Vec<&Relationship> = duplicated_rels
            .iter()
            .filter(|rel| rel.relationship_type.ends_with("/notesSlide"))
            .collect();
        assert_eq!(notes_rels.len(), 5);
        for rel in notes_rels {
            let resolved = resolve_relationship_target(&slides[1], &rel.target).unwrap();
            assert_eq!(resolved, cloned_notes_path);
        }

        let cloned_notes_rels = parse_relationships(
            reopened
                .part(&relationships_part_name(&cloned_notes_path))
                .unwrap(),
        )
        .unwrap();
        let slide_backlink = cloned_notes_rels
            .iter()
            .find(|rel| is_slide_relationship(&rel.relationship_type))
            .expect("cloned notes part should retain its slide backlink");
        assert_eq!(
            resolve_relationship_target(&cloned_notes_path, &slide_backlink.target).unwrap(),
            slides[1]
        );
        assert_no_dangling_internal_relationships(&duplicated);
    }

    #[test]
    fn duplicate_slide_preserves_single_notes_duplication() {
        let deck = build_deck(1, true, false, false, true, false);
        let duplicated = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::Duplicate { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&duplicated).unwrap();
        let slides = slide_order(&pkg).unwrap();
        assert_eq!(slides.len(), 2);

        let notes_target = |slide: &str| -> String {
            let rels =
                parse_relationships(pkg.part(&relationships_part_name(slide)).unwrap()).unwrap();
            let rel = rels
                .into_iter()
                .find(|r| r.relationship_type.ends_with("/notesSlide"))
                .expect("slide should have notesSlide relationship");
            resolve_relationship_target(slide, &rel.target).unwrap()
        };
        let first_notes = notes_target(&slides[0]);
        let second_notes = notes_target(&slides[1]);
        assert_eq!(first_notes, "ppt/notesSlides/notesSlide1.xml");
        assert_ne!(first_notes, second_notes);
        assert_eq!(
            pkg.part(&first_notes).unwrap(),
            pkg.part(&second_notes).unwrap()
        );
        assert_no_dangling_internal_relationships(&duplicated);
    }

    #[test]
    fn clone_slide_notes_rejects_over_budget_clone_before_allocation() {
        let deck = build_deck(1, true, false, false, true, false);
        let mut pkg = Package::open(&deck).unwrap();
        let slide1_rels = pkg
            .part("ppt/slides/_rels/slide1.xml.rels")
            .unwrap()
            .to_vec();
        let notes_len = pkg.part_len("ppt/notesSlides/notesSlide1.xml").unwrap();
        assert!(notes_len > 16);

        let current_total: u64 = pkg
            .active_names()
            .map(|name| pkg.part_len(name).unwrap())
            .sum();
        let mut remaining = MAX_EXPANDED_BYTES - current_total - (notes_len - 1);
        let mut filler_idx = 0_usize;
        while remaining > 0 {
            let chunk = remaining.min(MAX_PART_BYTES);
            let name = format!("ppt/media/budget_filler_{filler_idx}.bin");
            pkg.original.insert(
                name.to_ascii_lowercase(),
                OriginalEntry {
                    name,
                    index: 1000 + filler_idx,
                    declared_size: chunk,
                    bytes: OnceCell::new(),
                },
            );
            remaining -= chunk;
            filler_idx += 1;
        }

        let err = clone_slide_notes(
            &mut pkg,
            "ppt/slides/slide1.xml",
            "ppt/slides/slide2.xml",
            &slide1_rels,
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert!(pkg.additions.is_empty());
        assert!(
            pkg.original
                .get("ppt/notesslides/notesslide1.xml")
                .unwrap()
                .bytes
                .get()
                .is_none(),
            "over-budget notes part must be rejected before inflation or cloning"
        );
    }

    #[test]
    fn reuse_slides_preserves_source_layout_and_registers_slide_master() {
        const SLIDE_MASTER_CT: &str =
            "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml";
        const SLIDE_MASTER_REL: &str =
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster";

        let build_deck_with_layout_and_master = |layout_name: &str,
                                                 master_name: &str,
                                                 with_master_id_lst: bool,
                                                 with_notes_and_handout_lists: bool|
         -> Vec<u8> {
            let mut entries = BTreeMap::new();
            let layout_path = format!("ppt/slideLayouts/{layout_name}");
            let master_path = format!("ppt/slideMasters/{master_name}");
            let mut overrides = format!(
                "<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>"
            );
            let mut pres_rels = format!(
                "<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>"
            );
            let mut pres_prefix = String::new();
            if with_master_id_lst {
                overrides.push_str(&format!(
                    "<Override PartName=\"/{layout_path}\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>\
                     <Override PartName=\"/{master_path}\" ContentType=\"{SLIDE_MASTER_CT}\"/>"
                ));
                pres_rels.push_str(&format!(
                    "<Relationship Id=\"rId50\" Type=\"{SLIDE_MASTER_REL}\" Target=\"slideMasters/{master_name}\"/>"
                ));
                pres_prefix.push_str(
                    "<p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId50\"/></p:sldMasterIdLst>",
                );
                entries.insert(
                    layout_path.clone(),
                    format!(
                        "<p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    relationships_part_name(&layout_path),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_MASTER_REL}\" Target=\"../slideMasters/{master_name}\"/></Relationships>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    master_path.clone(),
                    format!(
                        "<p:sldMaster xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldMaster>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    relationships_part_name(&master_path),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/{layout_name}\"/></Relationships>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/slides/_rels/slide1.xml.rels".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/{layout_name}\"/></Relationships>"
                    )
                    .into_bytes(),
                );
            } else {
                entries.insert(
                    "ppt/slides/_rels/slide1.xml.rels".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"/>"
                    )
                    .into_bytes(),
                );
            }
            if with_notes_and_handout_lists {
                pres_prefix.push_str("<p:notesMasterIdLst/><p:handoutMasterIdLst/>");
            }
            entries.insert(
                CONTENT_TYPES_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>{overrides}</Types>"
                )
                .into_bytes(),
            );
            entries.insert(
                "_rels/.rels".to_owned(),
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                PRESENTATION_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\">{pres_prefix}<p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
                )
                .into_bytes(),
            );
            entries.insert(
                PRESENTATION_RELS_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{pres_rels}</Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slides/slide1.xml".to_owned(),
                simple_slide_xml("Slide"),
            );
            zip_entries(entries)
        };

        let destination =
            build_deck_with_layout_and_master("slideLayout1.xml", "slideMaster1.xml", true, false);
        let source =
            build_deck_with_layout_and_master("slideLayout2.xml", "slideMaster1.xml", true, false);

        let reused = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        let slides = slide_order(&pkg).unwrap();
        assert_eq!(slides.len(), 2);
        let imported_slide_rels =
            parse_relationships(pkg.part(&relationships_part_name(&slides[1])).unwrap()).unwrap();
        let layout_rel = imported_slide_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
            .expect("imported slide must have slideLayout relationship");
        let imported_layout = resolve_relationship_target(&slides[1], &layout_rel.target).unwrap();
        assert_eq!(imported_layout, "ppt/slideLayouts/slideLayout2.xml");

        let pres_rels = parse_relationships(pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        let master_rels: Vec<_> = pres_rels
            .iter()
            .filter(|rel| rel.relationship_type.ends_with("/slideMaster"))
            .collect();
        assert_eq!(master_rels.len(), 2);
        let copied_master_rel = master_rels
            .iter()
            .find(|rel| {
                resolve_relationship_target(PRESENTATION_PART, &rel.target).unwrap()
                    == "ppt/slideMasters/slideMaster1_wae1.xml"
            })
            .expect("copied slideMaster must be registered in presentation.xml.rels");
        let pres_xml = String::from_utf8_lossy(pkg.part(PRESENTATION_PART).unwrap());
        assert!(
            pres_xml.contains(&format!("r:id=\"{}\"", copied_master_rel.id)),
            "p:sldMasterIdLst must reference copied master rel {}",
            copied_master_rel.id
        );
        assert!(
            pres_xml.contains("id=\"2147483649\""),
            "copied slideMaster must receive unique ST_SlideMasterId >= 2147483648"
        );
        assert_no_dangling_internal_relationships(&reused);

        let dest_no_master =
            build_deck_with_layout_and_master("slideLayout1.xml", "slideMaster1.xml", false, true);
        let reused_no_master = edit(
            PresentationEditRequest {
                data: dest_no_master,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg_no_master = Package::open(&reused_no_master).unwrap();
        assert_eq!(
            presentation_child_local_names(pkg_no_master.part(PRESENTATION_PART).unwrap()),
            vec![
                "sldMasterIdLst",
                "notesMasterIdLst",
                "handoutMasterIdLst",
                "sldIdLst",
            ]
        );
        let no_master_pres_xml =
            String::from_utf8_lossy(pkg_no_master.part(PRESENTATION_PART).unwrap());
        assert!(no_master_pres_xml.contains("id=\"2147483648\""));
        let no_master_rels =
            parse_relationships(pkg_no_master.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        assert!(no_master_rels.iter().any(|rel| {
            rel.relationship_type.ends_with("/slideMaster")
                && resolve_relationship_target(PRESENTATION_PART, &rel.target).unwrap()
                    == "ppt/slideMasters/slideMaster1.xml"
        }));
        assert_no_dangling_internal_relationships(&reused_no_master);
    }

    #[test]
    fn delete_slide_scrubs_cross_slide_rels_custom_shows_and_sections() {
        let base = build_deck(2, false, false, false, false, false);
        let mut pkg = Package::open(&base).unwrap();
        let slide2_rels = modify_relationships(
            pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap(),
            &HashSet::new(),
            &HashMap::new(),
            &[Relationship {
                id: "rId20".to_owned(),
                relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
                target: "slide1.xml".to_owned(),
                target_mode: None,
            }],
        )
        .unwrap();
        pkg.set_part("ppt/slides/_rels/slide2.xml.rels".to_owned(), slide2_rels);

        let pres_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst><p:custShowLst><p:custShow name=\"Show 1\" id=\"0\"><p:sldLst><p:sld r:id=\"rId1\"/><p:sld r:id=\"rId2\"/></p:sldLst></p:custShow></p:custShowLst><p:extLst><p:ext uri=\"{{521415D9-36F7-43E2-AB2F-B90AF26B5E84}}\"><p14:sectionLst xmlns:p14=\"http://schemas.microsoft.com/office/powerpoint/2010/main\"><p14:section name=\"Section 1\" id=\"{{11111111-1111-1111-1111-111111111111}}\"><p14:sldIdLst><p14:sldId id=\"256\"/><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>"
        );
        pkg.set_part(PRESENTATION_PART.to_owned(), pres_xml.into_bytes());
        let pptx = pkg.finish().unwrap();

        let deleted = edit(
            PresentationEditRequest {
                data: pptx,
                operation: PresentationEditOperation::Delete { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after = Package::open(&deleted).unwrap();
        let after_slide2_rels =
            parse_relationships(after.part("ppt/slides/_rels/slide2.xml.rels").unwrap()).unwrap();
        assert!(
            !after_slide2_rels.iter().any(|rel| rel.id == "rId20"),
            "cross-slide relationship to deleted slide1 must be removed from slide2.xml.rels"
        );
        let after_pres_xml = String::from_utf8_lossy(after.part(PRESENTATION_PART).unwrap());
        assert!(
            !after_pres_xml.contains("rId1"),
            "deleted slide r:id must be scrubbed from p:sldIdLst and p:custShowLst"
        );
        assert!(
            after_pres_xml.contains("<p:sld r:id=\"rId2\"/>"),
            "remaining slide in p:custShowLst must be preserved"
        );
        assert!(
            !after_pres_xml.contains("id=\"256\""),
            "deleted slide id must be scrubbed from p14:sectionLst"
        );
        assert!(
            after_pres_xml.contains("<p14:sldId id=\"257\"/>"),
            "remaining slide in p14:sectionLst must be preserved"
        );
        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn clone_and_add_rebase_relative_targets_from_non_standard_slide_dir() {
        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"png\" ContentType=\"image/png\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/></Types>"
            )
            .into_bytes(),
        );
        entries.insert(
            "_rels/.rels".to_owned(),
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/slide1.xml".to_owned(), simple_slide_xml("NonStandard"));
        entries.insert(
            "ppt/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"slideLayouts/slideLayout1.xml\"/><Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"media/img.png\"/><Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/hyperlink\" Target=\"https://example.invalid/ext\" TargetMode=\"External\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideLayouts/slideLayout1.xml".to_owned(),
            format!(
                "<p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/media/img.png".to_owned(), b"fake-png".to_vec());
        let deck = zip_entries(entries);

        let duplicated = edit(
            PresentationEditRequest {
                data: deck.clone(),
                operation: PresentationEditOperation::Duplicate { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let dup_pkg = Package::open(&duplicated).unwrap();
        let dup_rels =
            parse_relationships(dup_pkg.part("ppt/slides/_rels/slide1.xml.rels").unwrap()).unwrap();
        assert!(dup_rels.iter().any(|r| {
            r.relationship_type.ends_with("/slideLayout")
                && r.target == "../slideLayouts/slideLayout1.xml"
        }));
        assert!(dup_rels
            .iter()
            .any(|r| r.relationship_type.ends_with("/image") && r.target == "../media/img.png"));
        assert_no_dangling_internal_relationships(&duplicated);

        let added = edit(
            PresentationEditRequest {
                data: deck.clone(),
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let add_pkg = Package::open(&added).unwrap();
        let add_rels =
            parse_relationships(add_pkg.part("ppt/slides/_rels/slide1.xml.rels").unwrap()).unwrap();
        assert!(add_rels.iter().any(|r| {
            r.relationship_type.ends_with("/slideLayout")
                && r.target == "../slideLayouts/slideLayout1.xml"
        }));
        assert_no_dangling_internal_relationships(&added);

        let outlined = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 0,
                    slides: vec![PresentationSlideText {
                        title: "Outline".to_owned(),
                        body: "Body".to_owned(),
                    }],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let outline_pkg = Package::open(&outlined).unwrap();
        let outline_rels = parse_relationships(
            outline_pkg
                .part("ppt/slides/_rels/slide1.xml.rels")
                .unwrap(),
        )
        .unwrap();
        assert!(outline_rels.iter().any(|r| {
            r.relationship_type.ends_with("/slideLayout")
                && r.target == "../slideLayouts/slideLayout1.xml"
        }));
        assert_no_dangling_internal_relationships(&outlined);
    }

    #[test]
    fn duplicate_and_reuse_handle_case_varied_notes_backlinks_without_ghosts() {
        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/Slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/notesSlides/notesSlide1.xml\" ContentType=\"{NOTES_SLIDE_CT}\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/></Types>"
            )
            .into_bytes(),
        );
        entries.insert(
            "_rels/.rels".to_owned(),
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/Slide1.xml".to_owned(),
            simple_slide_xml("Mixed Case"),
        );
        entries.insert(
            "ppt/slides/_rels/Slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/><Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/notesSlides/notesSlide1.xml".to_owned(),
            format!(
                "<p:notes xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notes>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"../slides/Slide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideLayouts/slideLayout1.xml".to_owned(),
            format!(
                "<p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
            )
            .into_bytes(),
        );
        let mixed_case_deck = zip_entries(entries);

        let duplicated = edit(
            PresentationEditRequest {
                data: mixed_case_deck.clone(),
                operation: PresentationEditOperation::Duplicate { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let dup_pkg = Package::open(&duplicated).unwrap();
        let dup_slides = slide_order(&dup_pkg).unwrap();
        assert_eq!(dup_slides.len(), 2);
        let dup_slide2_rels = parse_relationships(
            dup_pkg
                .part(&relationships_part_name(&dup_slides[1]))
                .unwrap(),
        )
        .unwrap();
        let dup_notes_rel = dup_slide2_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/notesSlide"))
            .unwrap();
        let dup_notes_path =
            resolve_relationship_target(&dup_slides[1], &dup_notes_rel.target).unwrap();
        let dup_notes_rels = parse_relationships(
            dup_pkg
                .part(&relationships_part_name(&dup_notes_path))
                .unwrap(),
        )
        .unwrap();
        let dup_backlink = dup_notes_rels
            .iter()
            .find(|rel| is_slide_relationship(&rel.relationship_type))
            .unwrap();
        assert_eq!(
            resolve_relationship_target(&dup_notes_path, &dup_backlink.target).unwrap(),
            dup_slides[1]
        );
        assert_no_dangling_internal_relationships(&duplicated);

        let destination = build_deck(1, false, false, false, false, false);
        let reused = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "mixed.pptx".to_owned(),
                },
            },
            Some(&mixed_case_deck),
        )
        .unwrap()
        .data
        .unwrap();
        let reused_pkg = Package::open(&reused).unwrap();
        assert!(
            !reused_pkg.contains_ignore_ascii_case("ppt/slides/Slide1_wae1.xml"),
            "reuse must not create a ghost Slide1_wae1.xml entry"
        );
        let reused_slides = slide_order(&reused_pkg).unwrap();
        assert_eq!(reused_slides.len(), 2);
        let imported_rels = parse_relationships(
            reused_pkg
                .part(&relationships_part_name(&reused_slides[1]))
                .unwrap(),
        )
        .unwrap();
        let imported_notes_rel = imported_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/notesSlide"))
            .unwrap();
        let imported_notes_path =
            resolve_relationship_target(&reused_slides[1], &imported_notes_rel.target).unwrap();
        let imported_notes_rels = parse_relationships(
            reused_pkg
                .part(&relationships_part_name(&imported_notes_path))
                .unwrap(),
        )
        .unwrap();
        let imported_backlink = imported_notes_rels
            .iter()
            .find(|rel| is_slide_relationship(&rel.relationship_type))
            .unwrap();
        assert_eq!(
            resolve_relationship_target(&imported_notes_path, &imported_backlink.target).unwrap(),
            reused_slides[1]
        );
        assert_no_dangling_internal_relationships(&reused);
    }
}

#[cfg(test)]
mod ooxml_integrity_tests {
    use super::*;

    const SLIDE_MASTER_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml";
    const SLIDE_LAYOUT_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml";
    const NOTES_SLIDE_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";
    const NOTES_MASTER_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml";
    const COMMENTS_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.comments+xml";
    const COMMENT_AUTHORS_CT: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml";

    fn zip_entries(entries: BTreeMap<String, Vec<u8>>) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in entries {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .unwrap();
            writer.write_all(&data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn assert_no_dangling_internal_relationships(pptx: &[u8]) {
        let package = Package::open(pptx).unwrap();
        for name in package.active_names() {
            if !name.ends_with(".rels") {
                continue;
            }
            let owner = if name == "_rels/.rels" {
                String::new()
            } else if let Some((parent, file)) = name.rsplit_once("/_rels/") {
                let stem = file.strip_suffix(".rels").unwrap();
                format!("{parent}/{stem}")
            } else {
                continue;
            };
            let rels = parse_relationships(package.part(name).unwrap()).unwrap();
            for rel in rels {
                if is_internal_target_mode(rel.target_mode.as_deref()).unwrap() {
                    let target = resolve_relationship_target(&owner, &rel.target).unwrap();
                    assert!(
                        package.contains(&target),
                        "dangling relationship in {name} (id={}): target {target} missing",
                        rel.id
                    );
                }
            }
        }
    }

    fn extract_element_u32_ids(xml: &[u8], element_local_name: &[u8]) -> Vec<u32> {
        let mut reader = NsReader::from_reader(xml);
        let mut ids = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(tag) | Event::Empty(tag) => {
                    if bound_namespace_matches(
                        reader.resolver().resolve_element(tag.name()).0,
                        is_presentation_namespace,
                    ) && tag.local_name().as_ref() == element_local_name
                    {
                        if let Some(id) = optional_attribute_exact(&tag, b"id", reader.decoder())
                            .unwrap()
                            .and_then(|v| v.parse::<u32>().ok())
                        {
                            ids.push(id);
                        }
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        ids
    }

    fn extract_comment_author_entries(xml: &[u8]) -> Vec<(u32, String, String)> {
        let mut reader = NsReader::from_reader(xml);
        let mut out = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(tag) | Event::Empty(tag) => {
                    if bound_namespace_matches(
                        reader.resolver().resolve_element(tag.name()).0,
                        is_presentation_namespace,
                    ) && tag.local_name().as_ref() == b"cmAuthor"
                    {
                        let id = required_attribute_exact(&tag, b"id", reader.decoder())
                            .unwrap()
                            .parse::<u32>()
                            .unwrap();
                        let name = optional_attribute_exact(&tag, b"name", reader.decoder())
                            .unwrap()
                            .unwrap_or_default();
                        let initials =
                            optional_attribute_exact(&tag, b"initials", reader.decoder())
                                .unwrap()
                                .unwrap_or_default();
                        out.push((id, name, initials));
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        out
    }

    fn extract_comment_author_ids(xml: &[u8]) -> Vec<u32> {
        let mut reader = NsReader::from_reader(xml);
        let mut out = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(tag) | Event::Empty(tag) => {
                    if bound_namespace_matches(
                        reader.resolver().resolve_element(tag.name()).0,
                        is_presentation_namespace,
                    ) && tag.local_name().as_ref() == b"cm"
                    {
                        let id = required_attribute_exact(&tag, b"authorId", reader.decoder())
                            .unwrap()
                            .parse::<u32>()
                            .unwrap();
                        out.push(id);
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        out
    }

    fn build_master_layout_deck(layout_id: u32, master_id: u32) -> Vec<u8> {
        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/><Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"{SLIDE_MASTER_CT}\"/></Types>"
            )
            .into_bytes(),
        );
        entries.insert(
            PACKAGE_RELS_PART.to_owned(),
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldMasterIdLst><p:sldMasterId id=\"{master_id}\" r:id=\"rId50\"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId50\" Type=\"{SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"slideMasters/slideMaster1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideLayouts/slideLayout1.xml".to_owned(),
            format!(
                "<p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideMasters/slideMaster1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld><p:sldLayoutIdLst><p:sldLayoutId id=\"{layout_id}\" r:id=\"rId1\"/></p:sldLayoutIdLst></p:sldMaster>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideMasters/_rels/slideMaster1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        zip_entries(entries)
    }

    #[test]
    fn reuse_slides_allocates_globally_unique_master_and_layout_ids() {
        let destination = build_master_layout_deck(2_147_483_649, 2_147_483_648);
        let source = build_master_layout_deck(2_147_483_649, 2_147_483_648);

        let reused = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        let master_ids =
            extract_element_u32_ids(pkg.part(PRESENTATION_PART).unwrap(), b"sldMasterId");
        assert_eq!(master_ids.len(), 2, "expected 2 slide masters");

        let mut layout_ids = Vec::new();
        for name in pkg.active_names() {
            if name.starts_with("ppt/slideMasters/") && name.ends_with(".xml") {
                layout_ids.extend(extract_element_u32_ids(
                    pkg.part(name).unwrap(),
                    b"sldLayoutId",
                ));
            }
        }
        assert_eq!(
            layout_ids.len(),
            2,
            "expected 2 slide layout IDs across masters"
        );

        let all_ids: Vec<u32> = master_ids
            .iter()
            .chain(layout_ids.iter())
            .copied()
            .collect();
        for &id in &all_ids {
            assert!(
                id >= MIN_SLIDE_MASTER_ID,
                "ID {id} must be >= {MIN_SLIDE_MASTER_ID}"
            );
        }
        let unique: HashSet<u32> = all_ids.iter().copied().collect();
        assert_eq!(
            unique.len(),
            all_ids.len(),
            "master and layout IDs must be globally unique, got masters={master_ids:?}, layouts={layout_ids:?}"
        );
        assert_no_dangling_internal_relationships(&reused);
    }

    #[test]
    fn delete_slide_scrubs_dangling_r_ids_and_updates_shared_notes_backlink() {
        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/slides/slide2.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/notesSlides/notesSlide1.xml\" ContentType=\"{NOTES_SLIDE_CT}\"/></Types>"
            )
            .into_bytes(),
        );
        entries.insert(
            PACKAGE_RELS_PART.to_owned(),
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId2\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide2.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide2.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Link\"><a:hlinkClick r:id=\"rId9\" action=\"ppaction://hlinksldjump\"/><a:hlinkHover r:id=\"rId9\"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp></p:spTree></p:cSld></p:sld>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/_rels/slide2.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide1.xml\"/><Relationship Id=\"rId9\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/notesSlides/notesSlide1.xml".to_owned(),
            format!(
                "<p:notes xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notes>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"../slides/slide1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        let deck = zip_entries(entries);

        let deleted = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::Delete { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&deleted).unwrap();
        let slide2_xml = String::from_utf8_lossy(pkg.part("ppt/slides/slide2.xml").unwrap());
        assert!(
            !slide2_xml.contains("rId9"),
            "surviving slide2.xml must not retain dangling rId9: {slide2_xml}"
        );
        let slide2_rels =
            parse_relationships(pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap()).unwrap();
        assert!(!slide2_rels.iter().any(|rel| rel.id == "rId9"));

        assert!(pkg.contains("ppt/notesSlides/notesSlide1.xml"));
        let notes_rels = parse_relationships(
            pkg.part("ppt/notesSlides/_rels/notesSlide1.xml.rels")
                .unwrap(),
        )
        .unwrap();
        let slide_backlinks: Vec<_> = notes_rels
            .iter()
            .filter(|rel| is_slide_relationship(&rel.relationship_type))
            .collect();
        assert_eq!(slide_backlinks.len(), 1);
        assert_eq!(
            resolve_relationship_target(
                "ppt/notesSlides/notesSlide1.xml",
                &slide_backlinks[0].target
            )
            .unwrap(),
            "ppt/slides/slide2.xml"
        );
        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn reuse_slides_merges_comment_authors_and_remaps_comment_author_ids() {
        let build_comment_deck = |author: Option<(&str, &str)>, with_comment: bool| -> Vec<u8> {
            let mut entries = BTreeMap::new();
            let mut overrides = String::new();
            let mut pres_rels = format!(
                "<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>"
            );
            let mut slide_rels = String::new();
            if let Some((name, initials)) = author {
                overrides.push_str(&format!(
                    "<Override PartName=\"/ppt/commentAuthors.xml\" ContentType=\"{COMMENT_AUTHORS_CT}\"/>"
                ));
                pres_rels.push_str(&format!(
                    "<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/commentAuthors\" Target=\"commentAuthors.xml\"/>"
                ));
                entries.insert(
                    "ppt/commentAuthors.xml".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"{name}\" initials=\"{initials}\" lastIdx=\"1\" clrIdx=\"0\"/></p:cmAuthorLst>"
                    )
                    .into_bytes(),
                );
            }
            if with_comment {
                overrides.push_str(&format!(
                    "<Override PartName=\"/ppt/comments/comment1.xml\" ContentType=\"{COMMENTS_CT}\"/>"
                ));
                slide_rels.push_str(&format!(
                    "<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/comments\" Target=\"../comments/comment1.xml\"/>"
                ));
                entries.insert(
                    "ppt/comments/comment1.xml".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Review note</p:text></p:cm></p:cmLst>"
                    )
                    .into_bytes(),
                );
            }
            entries.insert(
                CONTENT_TYPES_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>{overrides}</Types>"
                )
                .into_bytes(),
            );
            entries.insert(
                PACKAGE_RELS_PART.to_owned(),
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                PRESENTATION_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
                )
                .into_bytes(),
            );
            entries.insert(
                PRESENTATION_RELS_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{pres_rels}</Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slides/slide1.xml".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slides/_rels/slide1.xml.rels".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{slide_rels}</Relationships>"
                )
                .into_bytes(),
            );
            zip_entries(entries)
        };

        // Case A: destination already has Alice (id=0), source has Bob (id=0).
        let dest_with_alice = build_comment_deck(Some(("Alice", "A")), false);
        let source_with_bob = build_comment_deck(Some(("Bob", "B")), true);
        let reused = edit(
            PresentationEditRequest {
                data: dest_with_alice,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "bob.pptx".to_owned(),
                },
            },
            Some(&source_with_bob),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        let authors = extract_comment_author_entries(pkg.part("ppt/commentAuthors.xml").unwrap());
        let alice = authors
            .iter()
            .find(|(_, name, _)| name == "Alice")
            .expect("Alice must remain in commentAuthors.xml");
        let bob = authors
            .iter()
            .find(|(_, name, _)| name == "Bob")
            .expect("Bob must be merged into commentAuthors.xml");
        assert_ne!(alice.0, bob.0, "Alice and Bob must have distinct authorIds");

        let slides = slide_order(&pkg).unwrap();
        let imported_rels =
            parse_relationships(pkg.part(&relationships_part_name(&slides[1])).unwrap()).unwrap();
        let cm_rel = imported_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/comments"))
            .expect("imported slide must have comments relationship");
        let cm_path = resolve_relationship_target(&slides[1], &cm_rel.target).unwrap();
        let cm_author_ids = extract_comment_author_ids(pkg.part(&cm_path).unwrap());
        assert_eq!(cm_author_ids, vec![bob.0]);
        assert_no_dangling_internal_relationships(&reused);

        // Case B: destination has NO commentAuthors.xml initially.
        let dest_without_authors = build_comment_deck(None, false);
        let reused_new = edit(
            PresentationEditRequest {
                data: dest_without_authors,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "bob.pptx".to_owned(),
                },
            },
            Some(&source_with_bob),
        )
        .unwrap()
        .data
        .unwrap();
        let pkg_new = Package::open(&reused_new).unwrap();
        assert!(pkg_new.contains("ppt/commentAuthors.xml"));
        let pres_rels = parse_relationships(pkg_new.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        assert!(pres_rels
            .iter()
            .any(|rel| rel.relationship_type.ends_with("/commentAuthors")));
        let ct = parse_content_types(pkg_new.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert_eq!(
            ct.for_part("ppt/commentAuthors.xml"),
            Some(COMMENT_AUTHORS_CT)
        );
        let new_authors =
            extract_comment_author_entries(pkg_new.part("ppt/commentAuthors.xml").unwrap());
        assert_eq!(new_authors.len(), 1);
        assert_eq!(new_authors[0].1, "Bob");
        assert_no_dangling_internal_relationships(&reused_new);
    }

    #[test]
    fn strict_ooxml_add_and_reuse_emit_zero_transitional_uris() {
        let build_strict_deck = |with_extras: bool| -> Vec<u8> {
            let mut entries = BTreeMap::new();
            let mut overrides = String::new();
            let mut pres_rels = format!(
                "<Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>"
            );
            let mut slide_rels = format!(
                "<Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>"
            );
            let mut pres_prefix = String::new();
            if with_extras {
                overrides.push_str(&format!(
                    "<Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"{SLIDE_MASTER_CT}\"/><Override PartName=\"/ppt/notesSlides/notesSlide1.xml\" ContentType=\"{NOTES_SLIDE_CT}\"/><Override PartName=\"/ppt/notesMasters/notesMaster1.xml\" ContentType=\"{NOTES_MASTER_CT}\"/><Override PartName=\"/ppt/comments/comment1.xml\" ContentType=\"{COMMENTS_CT}\"/><Override PartName=\"/ppt/commentAuthors.xml\" ContentType=\"{COMMENT_AUTHORS_CT}\"/>"
                ));
                pres_rels.push_str(&format!(
                    "<Relationship Id=\"rId50\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/slideMaster\" Target=\"slideMasters/slideMaster1.xml\"/><Relationship Id=\"rId60\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/notesMaster\" Target=\"notesMasters/notesMaster1.xml\"/><Relationship Id=\"rId70\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/commentAuthors\" Target=\"commentAuthors.xml\"/>"
                ));
                pres_prefix.push_str(
                    "<p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId50\"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id=\"rId60\"/></p:notesMasterIdLst>",
                );
                slide_rels.push_str(&format!(
                    "<Relationship Id=\"rId3\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide1.xml\"/><Relationship Id=\"rId4\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/comments\" Target=\"../comments/comment1.xml\"/>"
                ));
                entries.insert(
                    "ppt/slideLayouts/_rels/slideLayout1.xml.rels".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/slideMaster\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/slideMasters/slideMaster1.xml".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld><p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst></p:sldMaster>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/slideMasters/_rels/slideMaster1.xml.rels".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/></Relationships>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/notesSlides/notesSlide1.xml".to_owned(),
                    format!(
                        "<p:notes xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notes>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"../slides/slide1.xml\"/><Relationship Id=\"rId2\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/notesMaster\" Target=\"../notesMasters/notesMaster1.xml\"/></Relationships>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/notesMasters/notesMaster1.xml".to_owned(),
                    format!(
                        "<p:notesMaster xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notesMaster>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/comments/comment1.xml".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmLst xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Strict comment</p:text></p:cm></p:cmLst>"
                    )
                    .into_bytes(),
                );
                entries.insert(
                    "ppt/commentAuthors.xml".to_owned(),
                    format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"StrictAuthor\" initials=\"SA\" lastIdx=\"1\" clrIdx=\"0\"/></p:cmAuthorLst>"
                    )
                    .into_bytes(),
                );
            }
            entries.insert(
                CONTENT_TYPES_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>{overrides}</Types>"
                )
                .into_bytes(),
            );
            entries.insert(
                PACKAGE_RELS_PART.to_owned(),
                format!(
                    "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                PRESENTATION_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\">{pres_prefix}<p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
                )
                .into_bytes(),
            );
            entries.insert(
                PRESENTATION_RELS_PART.to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{pres_rels}</Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slides/slide1.xml".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slides/_rels/slide1.xml.rels".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{slide_rels}</Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slideLayouts/slideLayout1.xml".to_owned(),
                format!(
                    "<p:sldLayout xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
                )
                .into_bytes(),
            );
            zip_entries(entries)
        };

        let assert_zero_transitional = |pptx: &[u8]| {
            let pkg = Package::open(pptx).unwrap();
            for name in pkg.active_names() {
                if !name.ends_with(".xml") && !name.ends_with(".rels") {
                    continue;
                }
                let text = String::from_utf8_lossy(pkg.part(name).unwrap());
                for forbidden in [
                    "http://schemas.openxmlformats.org/officeDocument/2006/",
                    "http://schemas.openxmlformats.org/presentationml/2006/main",
                    "http://schemas.openxmlformats.org/drawingml/2006/main",
                ] {
                    assert!(
                        !text.contains(forbidden),
                        "part {name} leaked Transitional URI {forbidden}:\n{text}"
                    );
                }
            }
            assert_no_dangling_internal_relationships(pptx);
        };

        let strict_dest = build_strict_deck(false);
        let strict_source = build_strict_deck(true);

        let after_add = edit(
            PresentationEditRequest {
                data: strict_dest,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        assert_zero_transitional(&after_add);

        let after_reuse = edit(
            PresentationEditRequest {
                data: after_add,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 1,
                    source_path: "strict-source.pptx".to_owned(),
                },
            },
            Some(&strict_source),
        )
        .unwrap()
        .data
        .unwrap();
        assert_zero_transitional(&after_reuse);
    }
}
