use super::*;
use crate::documents::ids::NumericIds;

const SLIDE_MASTER_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml";
const COMMENT_AUTHORS_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.commentAuthors+xml";
const MODERN_COMMENTS_RELATIONSHIP_TYPE: &str =
    "http://schemas.microsoft.com/office/2018/10/relationships/comments";
const MODERN_AUTHORS_RELATIONSHIP_TYPE: &str =
    "http://schemas.microsoft.com/office/2018/10/relationships/authors";
const MODERN_AUTHORS_CONTENT_TYPE: &str = "application/vnd.ms-powerpoint.authors+xml";
const P14_PRESENTATION_NS: &str = "http://schemas.microsoft.com/office/powerpoint/2010/main";
const P188_PRESENTATION_NS: &str = "http://schemas.microsoft.com/office/powerpoint/2018/8/main";
const MIN_SLIDE_MASTER_ID: u32 = 2_147_483_648;

fn is_modern_comments_relationship(relationship_type: &str) -> bool {
    relationship_type.eq_ignore_ascii_case(MODERN_COMMENTS_RELATIONSHIP_TYPE)
}

fn is_legacy_comments_relationship(relationship_type: &str) -> bool {
    relationship_type.ends_with("/comments") && !is_modern_comments_relationship(relationship_type)
}

fn is_modern_authors_relationship(relationship_type: &str) -> bool {
    relationship_type.eq_ignore_ascii_case(MODERN_AUTHORS_RELATIONSHIP_TYPE)
}

pub(super) fn insert_cloned_slide(
    package: &mut Package<'_>,
    after: Option<usize>,
    template_path: &str,
    blank: bool,
    text: Option<&PresentationSlideText>,
    conformance: OoxmlConformance,
) -> AppResult<usize> {
    let new_path = next_slide_path(package)?;
    let template_rels_path = relationships_part_name(template_path);
    let new_rels_path = relationships_part_name(&new_path);
    let template_rels = package
        .optional_part(&template_rels_path)?
        .map(ToOwned::to_owned);
    if blank {
        let (new_rels, layout_info) = match template_rels.as_deref() {
            Some(rels) => {
                let (rels_xml, info) =
                    new_slide_relationships(package, template_path, &new_path, rels)?;
                (Some(rels_xml), info)
            }
            None => (None, SlideLayoutInfo::default()),
        };
        let slide_size = parse_slide_size(package.part(package.presentation_part())?)?;
        let title = text.map_or("", |slide| slide.title.as_str());
        let body = text.map_or("", |slide| slide.body.as_str());
        let xml = new_text_slide(title, body, conformance, &layout_info, slide_size)?;
        package.try_set_part(new_path.clone(), xml)?;
        if let Some(rels) = new_rels {
            package.try_set_part(new_rels_path, rels)?;
        }
    } else {
        let source_len = package.part_len(template_path)?;
        package.check_part_budget(&new_path, source_len)?;
        let xml = package.part(template_path)?.to_vec();
        package.try_set_part(new_path.clone(), xml)?;
        if let Some(rels) = template_rels {
            let rels = clone_slide_notes(package, template_path, &new_path, &rels)?;
            package.try_set_part(new_rels_path, rels)?;
        }
    }
    register_slide(package, after, &new_path, conformance)
}

fn is_slide_exclusive_relationship(relationship_type: &str) -> bool {
    const EXCLUSIVE_SUFFIXES: &[&str] = &[
        "/notesSlide",
        "/comments",
        "/chart",
        "/chartEx",
        "/diagramData",
        "/diagramLayout",
        "/diagramQuickStyle",
        "/diagramColors",
        "/diagramDrawing",
        "/oleObject",
        "/control",
        "/vmlDrawing",
        "/package",
        "/themeOverride",
        "/tags",
    ];
    EXCLUSIVE_SUFFIXES
        .iter()
        .any(|suffix| relationship_type.ends_with(suffix))
}

fn is_shared_part_relationship(relationship_type: &str) -> bool {
    const SHARED_SUFFIXES: &[&str] = &[
        "/slideLayout",
        "/slideMaster",
        "/notesMaster",
        "/theme",
        "/image",
        "/video",
        "/audio",
    ];
    SHARED_SUFFIXES
        .iter()
        .any(|suffix| relationship_type.ends_with(suffix))
}

fn clone_slide_notes(
    package: &mut Package<'_>,
    source_slide: &str,
    destination_slide: &str,
    slide_rels: &[u8],
) -> AppResult<Vec<u8>> {
    let content_types = parse_content_types(package.part(CONTENT_TYPES_PART)?)?;
    let mut targets = HashMap::new();
    let mut cloned_targets: HashMap<String, String> = HashMap::new();
    let mut content_overrides = Vec::new();
    for relationship in parse_relationships(slide_rels)? {
        if !is_internal_target_mode(relationship.target_mode.as_deref())? {
            continue;
        }
        if !is_slide_exclusive_relationship(&relationship.relationship_type) {
            let rebased =
                rebase_relationship_target(source_slide, destination_slide, &relationship.target)?;
            if rebased != relationship.target {
                targets.insert(relationship.id, rebased);
            }
            continue;
        }
        let source_part = resolve_relationship_target(source_slide, &relationship.target)?;
        if source_part.eq_ignore_ascii_case(source_slide) {
            targets.insert(
                relationship.id,
                relative_target(destination_slide, destination_slide)?,
            );
            continue;
        }
        let source_key = source_part.to_ascii_lowercase();
        if let Some(existing_destination) = cloned_targets.get(&source_key) {
            targets.insert(
                relationship.id,
                relative_target(destination_slide, existing_destination)?,
            );
            continue;
        }
        let destination = next_collision_path(package, &source_part, &cloned_targets)?;
        cloned_targets.insert(source_key, destination.clone());
        clone_part_graph_in_package(
            package,
            source_slide,
            destination_slide,
            &source_part,
            &destination,
            is_modern_comments_relationship(&relationship.relationship_type),
            &content_types,
            &mut cloned_targets,
            &mut content_overrides,
            0,
        )?;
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

#[allow(clippy::too_many_arguments)]
fn clone_part_graph_in_package(
    package: &mut Package<'_>,
    source_slide: &str,
    destination_slide: &str,
    source_part: &str,
    destination_part: &str,
    is_modern_comment: bool,
    content_types: &ContentTypes,
    cloned_targets: &mut HashMap<String, String>,
    content_overrides: &mut Vec<(String, String)>,
    depth: usize,
) -> AppResult<()> {
    if depth > MAX_RELATIONSHIP_DEPTH {
        return Err(invalid_presentation(format!(
            "Cloned relationship graph exceeds {MAX_RELATIONSHIP_DEPTH} levels"
        )));
    }
    if package.contains(destination_part) {
        return Ok(());
    }
    let source_len = package.part_len(source_part)?;
    package.check_part_budget(destination_part, source_len)?;
    let raw_data = package.part(source_part)?.to_vec();
    let part_data = if is_modern_comment {
        let rewritten = rewrite_modern_comment_guids(&raw_data)?;
        package.check_part_budget(destination_part, rewritten.len() as u64)?;
        rewritten
    } else {
        raw_data
    };
    package.try_set_part(destination_part.to_owned(), part_data)?;
    if !destination_part.ends_with(".rels") {
        if let Some(content_type) = content_types.for_part(source_part) {
            content_overrides.push((destination_part.to_owned(), content_type.to_owned()));
        }
    }

    let Some(part_rels) = package
        .optional_part(&relationships_part_name(source_part))?
        .map(ToOwned::to_owned)
    else {
        return Ok(());
    };

    let mut target_updates = HashMap::new();
    for rel in parse_relationships(&part_rels)? {
        if !is_internal_target_mode(rel.target_mode.as_deref())? {
            continue;
        }
        let dependency_source = resolve_relationship_target(source_part, &rel.target)?;
        if dependency_source.eq_ignore_ascii_case(source_slide) {
            target_updates.insert(
                rel.id,
                relative_target(destination_part, destination_slide)?,
            );
            continue;
        }
        if is_slide_relationship(&rel.relationship_type)
            || is_shared_part_relationship(&rel.relationship_type)
        {
            let rebased = relative_target(destination_part, &dependency_source)?;
            if rebased != rel.target {
                target_updates.insert(rel.id, rebased);
            }
            continue;
        }
        let dependency_key = dependency_source.to_ascii_lowercase();
        if let Some(existing_destination) = cloned_targets.get(&dependency_key) {
            target_updates.insert(
                rel.id,
                relative_target(destination_part, existing_destination)?,
            );
            continue;
        }
        if !package.contains(&dependency_source) {
            return Err(invalid_presentation(format!(
                "Cloned relationship target is missing: {dependency_source}"
            )));
        }
        let dependency_destination =
            next_collision_path(package, &dependency_source, cloned_targets)?;
        cloned_targets.insert(dependency_key, dependency_destination.clone());
        target_updates.insert(
            rel.id,
            relative_target(destination_part, &dependency_destination)?,
        );
        clone_part_graph_in_package(
            package,
            source_slide,
            destination_slide,
            &dependency_source,
            &dependency_destination,
            is_modern_comments_relationship(&rel.relationship_type),
            content_types,
            cloned_targets,
            content_overrides,
            depth + 1,
        )?;
    }
    let rewritten = modify_relationships(&part_rels, &HashSet::new(), &target_updates, &[])?;
    package.try_set_part(relationships_part_name(destination_part), rewritten)?;
    Ok(())
}

fn new_text_slide(
    title: &str,
    body: &str,
    conformance: OoxmlConformance,
    layout: &SlideLayoutInfo,
    slide_size: SlideSize,
) -> AppResult<Vec<u8>> {
    let drawing_ns = conformance.drawing_ns();
    let office_relationships_ns = conformance.office_relationships_ns();
    let presentation_ns = conformance.presentation_ns();
    let mut writer = Writer::new(Vec::with_capacity(title.len() + body.len() + 1_500));
    writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{drawing_ns}\" xmlns:r=\"{office_relationships_ns}\" xmlns:p=\"{presentation_ns}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"
            )
            .as_bytes(),
        )
        .map_err(AppError::from)?;
    if let Some(title_ph) = layout.title_placeholder.as_ref() {
        write_inheriting_placeholder_shape(&mut writer, 2, title_ph, title)?;
    } else {
        write_generated_text_shape(
            &mut writer,
            2,
            "title",
            title,
            fallback_text_rect("title", slide_size),
        )?;
    }
    if let Some(body_ph) = layout.body_placeholder.as_ref() {
        write_inheriting_placeholder_shape(&mut writer, 3, body_ph, body)?;
    } else {
        write_generated_text_shape(
            &mut writer,
            3,
            "body",
            body,
            fallback_text_rect("body", slide_size),
        )?;
    }
    writer
        .get_mut()
        .write_all(b"</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>")
        .map_err(AppError::from)?;
    let output = writer.into_inner();
    ensure_xml_limit(&output)?;
    Ok(output)
}

fn select_slide_layout(
    package: &Package<'_>,
    template_path: &str,
    anchor_layout_target: &str,
) -> AppResult<(String, SlideLayoutInfo)> {
    let anchor_layout_path = resolve_relationship_target(template_path, anchor_layout_target)?;
    let Some(anchor_xml) = package.optional_part(&anchor_layout_path)? else {
        return Ok((anchor_layout_path, SlideLayoutInfo::default()));
    };
    let anchor_info = parse_slide_layout_info(anchor_xml)?;
    if anchor_info.is_content_layout() {
        return Ok((anchor_layout_path, anchor_info));
    }

    let anchor_rels_path = relationships_part_name(&anchor_layout_path);
    let Some(anchor_rels_xml) = package.optional_part(&anchor_rels_path)? else {
        return Ok((anchor_layout_path, anchor_info));
    };
    let Some(master_rel) = parse_relationships(anchor_rels_xml)?
        .into_iter()
        .find(|rel| {
            rel.relationship_type.ends_with("/slideMaster")
                && is_internal_target_mode(rel.target_mode.as_deref()).unwrap_or(false)
        })
    else {
        return Ok((anchor_layout_path, anchor_info));
    };
    let master_path = resolve_relationship_target(&anchor_layout_path, &master_rel.target)?;
    let master_rels_path = relationships_part_name(&master_path);
    let Some(master_rels_xml) = package.optional_part(&master_rels_path)? else {
        return Ok((anchor_layout_path, anchor_info));
    };

    let mut fallback_content: Option<(String, SlideLayoutInfo)> = None;
    for rel in parse_relationships(master_rels_xml)? {
        if !rel.relationship_type.ends_with("/slideLayout")
            || !is_internal_target_mode(rel.target_mode.as_deref())?
        {
            continue;
        }
        let candidate_path = resolve_relationship_target(&master_path, &rel.target)?;
        if candidate_path.eq_ignore_ascii_case(&anchor_layout_path) {
            continue;
        }
        let Some(candidate_xml) = package.optional_part(&candidate_path)? else {
            continue;
        };
        let candidate_info = parse_slide_layout_info(candidate_xml)?;
        if !candidate_info.is_content_layout() {
            continue;
        }
        if candidate_info.layout_type.as_deref() == Some("obj") {
            return Ok((candidate_path, candidate_info));
        }
        if fallback_content.is_none() {
            fallback_content = Some((candidate_path, candidate_info));
        }
    }

    if let Some(selected) = fallback_content {
        return Ok(selected);
    }
    Ok((anchor_layout_path, anchor_info))
}

fn new_slide_relationships(
    package: &Package<'_>,
    template_path: &str,
    new_path: &str,
    template_rels: &[u8],
) -> AppResult<(Vec<u8>, SlideLayoutInfo)> {
    let relationships = parse_relationships(template_rels)?;
    let mut layout = None;
    let mut layout_info = SlideLayoutInfo::default();
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/slideLayout")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let (selected_layout_path, selected_info) =
                select_slide_layout(package, template_path, &relationship.target)?;
            let mut rebased = relationship;
            rebased.target = relative_target(new_path, &selected_layout_path)?;
            layout = Some(rebased);
            layout_info = selected_info;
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
    Ok((writer.into_inner(), layout_info))
}

fn register_slide(
    package: &mut Package<'_>,
    after: Option<usize>,
    new_path: &str,
    conformance: OoxmlConformance,
) -> AppResult<usize> {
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
    item.push_attribute((declaration, conformance.office_relationships_ns()));
    item.push_attribute((attribute, relationship_id.as_str()));
    let mut writer = Writer::new(Vec::new());
    writer.write_event(Event::Empty(item)).map_err(xml_error)?;
    let after_slide_id = after.and_then(|idx| refs.get(idx).map(|slide| slide.id));
    let before_slide_id = if after.is_none() {
        refs.first().map(|slide| slide.id)
    } else {
        None
    };
    let presentation = splice_presentation_xml(xml, offset..offset, &writer.into_inner())?;
    let presentation = sync_section_list_on_insert(
        &presentation,
        slide_id,
        after_slide_id,
        before_slide_id,
        after.is_none(),
    )?;
    let target = relative_target(&presentation_part, new_path)?;
    let rels = modify_relationships(
        package.part(&presentation_rels_part)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id,
            relationship_type: conformance.slide_relationship_type().to_owned(),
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
    let exclusive_parts_to_remove = find_unreferenced_slide_exclusive_parts(package, &slide_path)?;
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

pub(super) fn move_slide(
    package: &mut Package<'_>,
    from_index: usize,
    to_index: usize,
) -> AppResult<()> {
    if from_index == to_index {
        return Ok(());
    }
    let presentation_part = package.presentation_part().to_owned();
    let xml = package.part(&presentation_part)?;
    let list = parse_slide_refs(xml)?;
    let moved_ref = list
        .refs
        .get(from_index)
        .ok_or_else(|| invalid_presentation("Moved slide index is out of range"))?;
    let target_ref = list
        .refs
        .get(to_index)
        .ok_or_else(|| invalid_presentation("Target slide index is out of range"))?;
    let insert_after = from_index < to_index;
    let insert_offset = if insert_after {
        target_ref.span.end
    } else {
        target_ref.span.start
    };
    let presentation = relocate_xml_span(xml, moved_ref.span.clone(), insert_offset)?;
    let presentation =
        reorder_section_slide_id(&presentation, moved_ref.id, target_ref.id, insert_after)?;
    package.try_set_part(presentation_part, presentation)?;
    Ok(())
}

fn relocate_xml_span(
    xml: &[u8],
    span: std::ops::Range<usize>,
    insert_offset: usize,
) -> AppResult<Vec<u8>> {
    if span.start > span.end || span.end > xml.len() || insert_offset > xml.len() {
        return Err(invalid_presentation("Slide XML span is out of bounds"));
    }
    if insert_offset > span.start && insert_offset < span.end {
        return Ok(xml.to_vec());
    }
    let mut output = Vec::with_capacity(xml.len());
    if insert_offset <= span.start {
        output.extend_from_slice(&xml[..insert_offset]);
        output.extend_from_slice(&xml[span.start..span.end]);
        output.extend_from_slice(&xml[insert_offset..span.start]);
        output.extend_from_slice(&xml[span.end..]);
    } else {
        output.extend_from_slice(&xml[..span.start]);
        output.extend_from_slice(&xml[span.end..insert_offset]);
        output.extend_from_slice(&xml[span.start..span.end]);
        output.extend_from_slice(&xml[insert_offset..]);
    }
    ensure_xml_limit(&output)?;
    Ok(output)
}

fn reorder_section_slide_id(
    xml: &[u8],
    moved_slide_id: u32,
    target_slide_id: u32,
    insert_after: bool,
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut stack: Vec<(bool, Vec<u8>)> = Vec::new();
    let mut moved_span: Option<std::ops::Range<usize>> = None;
    let mut target_span: Option<std::ops::Range<usize>> = None;
    let mut open_slide: Option<(usize, u32, usize)> = None;

    for _ in 0..MAX_XML_EVENTS {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let ns = reader.resolver().resolve_element(tag.name()).0;
                let in_p14_ns = bound_namespace(ns, P14_PRESENTATION_NS);
                let local = tag.local_name().as_ref().to_vec();

                if open_slide.is_none()
                    && in_p14_ns
                    && local.as_slice() == b"sldId"
                    && stack
                        .last()
                        .is_some_and(|(p14, name)| *p14 && name.as_slice() == b"sldIdLst")
                    && stack
                        .iter()
                        .any(|(p14, name)| *p14 && name.as_slice() == b"sectionLst")
                {
                    if let Some(id) = optional_attribute_exact(tag, b"id", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok())
                    {
                        if id == moved_slide_id || id == target_slide_id {
                            if is_start {
                                open_slide = Some((depth + 1, id, start));
                            } else {
                                let span = start..reader.buffer_position() as usize;
                                if id == moved_slide_id && moved_span.is_none() {
                                    moved_span = Some(span);
                                } else if id == target_slide_id && target_span.is_none() {
                                    target_span = Some(span);
                                }
                            }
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
                    stack.push((in_p14_ns, local));
                }
            }
            Event::End(_) => {
                if let Some((target_depth, id, span_start)) = open_slide {
                    if depth == target_depth {
                        let span = span_start..reader.buffer_position() as usize;
                        if id == moved_slide_id && moved_span.is_none() {
                            moved_span = Some(span);
                        } else if id == target_slide_id && target_span.is_none() {
                            target_span = Some(span);
                        }
                        open_slide = None;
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
                let (Some(moved), Some(target)) = (moved_span, target_span) else {
                    return Ok(xml.to_vec());
                };
                let insert_offset = if insert_after {
                    target.end
                } else {
                    target.start
                };
                return relocate_xml_span(xml, moved, insert_offset);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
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

fn sync_section_list_on_insert(
    xml: &[u8],
    slide_id: u32,
    after_slide_id: Option<u32>,
    before_slide_id: Option<u32>,
    insert_at_start: bool,
) -> AppResult<Vec<u8>> {
    struct SectionSlideList {
        list_name: String,
        child_name: String,
        empty_span: Option<std::ops::Range<usize>>,
        open_end_offset: usize,
        close_start_offset: usize,
    }

    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut stack: Vec<(bool, Vec<u8>)> = Vec::new();
    let mut section_lists: Vec<SectionSlideList> = Vec::new();
    let mut open_section_list: Option<(usize, usize)> = None;
    let mut after_anchor: Option<(std::ops::Range<usize>, String)> = None;
    let mut open_after_anchor: Option<(usize, usize, String)> = None;
    let mut before_anchor: Option<(usize, String)> = None;

    for _ in 0..MAX_XML_EVENTS {
        let start = reader.buffer_position() as usize;
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let ns = reader.resolver().resolve_element(tag.name()).0;
                let in_p14_ns = bound_namespace(ns, P14_PRESENTATION_NS);
                let local = tag.local_name().as_ref().to_vec();
                let in_section_lst = stack
                    .iter()
                    .any(|(p14, name)| *p14 && name.as_slice() == b"sectionLst");

                if in_p14_ns
                    && local.as_slice() == b"sldIdLst"
                    && in_section_lst
                    && stack
                        .last()
                        .is_some_and(|(p14, name)| *p14 && name.as_slice() == b"section")
                {
                    let list_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    let child_name = list_name.rsplit_once(':').map_or_else(
                        || "sldId".to_owned(),
                        |(prefix, _)| format!("{prefix}:sldId"),
                    );
                    let end = reader.buffer_position() as usize;
                    section_lists.push(SectionSlideList {
                        list_name,
                        child_name,
                        empty_span: if is_start { None } else { Some(start..end) },
                        open_end_offset: end,
                        close_start_offset: end,
                    });
                    if is_start {
                        open_section_list = Some((depth + 1, section_lists.len() - 1));
                    }
                } else if in_p14_ns
                    && local.as_slice() == b"sldId"
                    && in_section_lst
                    && stack
                        .last()
                        .is_some_and(|(p14, name)| *p14 && name.as_slice() == b"sldIdLst")
                    && stack
                        .len()
                        .checked_sub(2)
                        .and_then(|idx| stack.get(idx))
                        .is_some_and(|(p14, name)| *p14 && name.as_slice() == b"section")
                {
                    let parsed_id = optional_attribute_exact(tag, b"id", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok());
                    if after_anchor.is_none()
                        && open_after_anchor.is_none()
                        && after_slide_id.is_some()
                        && parsed_id == after_slide_id
                    {
                        let elem_name = reader
                            .decoder()
                            .decode(tag.name().as_ref())
                            .map_err(xml_error)?
                            .into_owned();
                        if is_start {
                            open_after_anchor = Some((depth + 1, start, elem_name));
                        } else {
                            after_anchor =
                                Some((start..reader.buffer_position() as usize, elem_name));
                        }
                    } else if before_anchor.is_none()
                        && before_slide_id.is_some()
                        && parsed_id == before_slide_id
                    {
                        let elem_name = reader
                            .decoder()
                            .decode(tag.name().as_ref())
                            .map_err(xml_error)?
                            .into_owned();
                        before_anchor = Some((start, elem_name));
                    }
                }

                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation(
                            "Presentation XML depth limit exceeded",
                        ));
                    }
                    stack.push((in_p14_ns, local));
                }
            }
            Event::End(_) => {
                if let Some((target_depth, span_start, elem_name)) = open_after_anchor.as_ref() {
                    if depth == *target_depth {
                        after_anchor = Some((
                            *span_start..reader.buffer_position() as usize,
                            elem_name.clone(),
                        ));
                        open_after_anchor = None;
                    }
                }
                if let Some((target_depth, list_idx)) = open_section_list {
                    if depth == target_depth {
                        section_lists[list_idx].close_start_offset = start;
                        open_section_list = None;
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
                if section_lists.is_empty() {
                    return Ok(xml.to_vec());
                }
                let id_str = slide_id.to_string();
                let format_entry = |elem_name: &str| -> AppResult<Vec<u8>> {
                    let mut item = BytesStart::new(elem_name);
                    item.push_attribute(("id", id_str.as_str()));
                    let mut writer = Writer::new(Vec::new());
                    writer.write_event(Event::Empty(item)).map_err(xml_error)?;
                    Ok(writer.into_inner())
                };
                if let Some((span, elem_name)) = after_anchor {
                    let entry = format_entry(&elem_name)?;
                    return splice_presentation_xml(xml, span.end..span.end, &entry);
                }
                if let Some((offset, elem_name)) = before_anchor {
                    let entry = format_entry(&elem_name)?;
                    return splice_presentation_xml(xml, offset..offset, &entry);
                }
                let target_list = if insert_at_start {
                    &section_lists[0]
                } else {
                    section_lists.last().expect("section_lists is non-empty")
                };
                let entry = format_entry(&target_list.child_name)?;
                if let Some(span) = target_list.empty_span.clone() {
                    let raw = &xml[span.start..span.end];
                    let prefix_bytes = raw.strip_suffix(b"/>").ok_or_else(|| {
                        invalid_presentation("Malformed empty p14:sldIdLst element")
                    })?;
                    let mut replacement = Vec::with_capacity(
                        prefix_bytes.len() + 1 + entry.len() + target_list.list_name.len() + 3,
                    );
                    replacement.extend_from_slice(prefix_bytes);
                    replacement.push(b'>');
                    replacement.extend_from_slice(&entry);
                    replacement.extend_from_slice(b"</");
                    replacement.extend_from_slice(target_list.list_name.as_bytes());
                    replacement.push(b'>');
                    return splice_presentation_xml(xml, span, &replacement);
                }
                let offset = if insert_at_start {
                    target_list.open_end_offset
                } else {
                    target_list.close_start_offset
                };
                return splice_presentation_xml(xml, offset..offset, &entry);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

fn scrub_relationship_references(xml: &[u8], remove_ids: &HashSet<String>) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    if remove_ids.is_empty() {
        return Ok(xml.to_vec());
    }
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len()));
    let mut depth = 0_usize;
    let mut skip_depth = 0_usize;
    let mut modified = false;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        if skip_depth > 0 {
            match event {
                Event::Start(_) => {
                    skip_depth += 1;
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation("Slide XML depth limit exceeded"));
                    }
                }
                Event::End(_) => {
                    skip_depth -= 1;
                    depth = depth.checked_sub(1).ok_or_else(|| {
                        invalid_presentation("Unexpected closing tag in slide XML")
                    })?;
                }
                Event::DocType(_) => {
                    return Err(invalid_presentation(
                        "DTD declarations are not allowed in OOXML",
                    ));
                }
                Event::Eof => return Err(invalid_presentation("Unexpected end of slide XML")),
                _ => {}
            }
            continue;
        }

        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let is_start = matches!(event, Event::Start(_));
                let mut has_removed_rel_id = false;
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
                            has_removed_rel_id = true;
                            break;
                        }
                    }
                }

                if !has_removed_rel_id {
                    if is_start {
                        depth += 1;
                        if depth > MAX_XML_DEPTH {
                            return Err(invalid_presentation("Slide XML depth limit exceeded"));
                        }
                    }
                    writer.write_event(event).map_err(xml_error)?;
                    continue;
                }

                modified = true;
                let elem_ns = reader.resolver().resolve_element(tag.name()).0;
                let in_drawing_ns = bound_namespace_matches(elem_ns, is_drawing_namespace);
                let is_hlink = in_drawing_ns
                    && matches!(tag.local_name().as_ref(), b"hlinkClick" | b"hlinkMouseOver");
                if is_hlink {
                    if is_start {
                        skip_depth = 1;
                        depth += 1;
                        if depth > MAX_XML_DEPTH {
                            return Err(invalid_presentation("Slide XML depth limit exceeded"));
                        }
                    }
                    continue;
                }

                let name = String::from_utf8_lossy(tag.name().as_ref()).into_owned();
                let mut rebuilt = BytesStart::new(name);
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
                            continue;
                        }
                    }
                    rebuilt.push_attribute(attribute);
                }
                if is_start {
                    depth += 1;
                    if depth > MAX_XML_DEPTH {
                        return Err(invalid_presentation("Slide XML depth limit exceeded"));
                    }
                    writer
                        .write_event(Event::Start(rebuilt))
                        .map_err(xml_error)?;
                } else {
                    writer
                        .write_event(Event::Empty(rebuilt))
                        .map_err(xml_error)?;
                }
            }
            Event::End(tag) => {
                depth = depth
                    .checked_sub(1)
                    .ok_or_else(|| invalid_presentation("Unexpected closing tag in slide XML"))?;
                writer.write_event(Event::End(tag)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                if !modified {
                    return Ok(xml.to_vec());
                }
                let output = writer.into_inner();
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of slide XML")),
            other => {
                writer.write_event(other).map_err(xml_error)?;
            }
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
    let mut seen_notes = HashSet::new();
    let mut notes_paths = Vec::new();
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
            } else if rel.relationship_type.ends_with("/notesSlide")
                && seen_notes.insert(target.to_ascii_lowercase())
            {
                notes_paths.push(target);
            }
        }
        if !remove_ids.is_empty() {
            let rewritten =
                modify_relationships(&other_rels_xml, &remove_ids, &HashMap::new(), &[])?;
            package.try_set_part(other_rels_path, rewritten)?;
            if let Some(slide_xml) = package
                .optional_part(&other_slide_path)?
                .map(ToOwned::to_owned)
            {
                let scrubbed = scrub_relationship_references(&slide_xml, &remove_ids)?;
                package.try_set_part(other_slide_path, scrubbed)?;
            }
        }
    }

    for notes_path in notes_paths {
        let notes_rels_path = relationships_part_name(&notes_path);
        let Some(notes_rels_xml) = package
            .optional_part(&notes_rels_path)?
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let mut remove_ids = HashSet::new();
        for rel in parse_relationships(&notes_rels_xml)? {
            if !is_internal_target_mode(rel.target_mode.as_deref())? {
                continue;
            }
            let target = resolve_relationship_target(&notes_path, &rel.target)?;
            if target.eq_ignore_ascii_case(removed_slide_path) {
                remove_ids.insert(rel.id);
            }
        }
        if !remove_ids.is_empty() {
            let rewritten =
                modify_relationships(&notes_rels_xml, &remove_ids, &HashMap::new(), &[])?;
            package.try_set_part(notes_rels_path, rewritten)?;
            if let Some(notes_xml) = package.optional_part(&notes_path)?.map(ToOwned::to_owned) {
                let scrubbed = scrub_relationship_references(&notes_xml, &remove_ids)?;
                package.try_set_part(notes_path, scrubbed)?;
            }
        }
    }
    Ok(())
}

fn owner_part_from_rels_path(rels_path: &str) -> Option<String> {
    if rels_path.eq_ignore_ascii_case(PACKAGE_RELS_PART) {
        return Some(String::new());
    }
    let lower = rels_path.to_ascii_lowercase();
    if !lower.ends_with(".rels") {
        return None;
    }
    let without_ext = &rels_path[..rels_path.len() - ".rels".len()];
    if let Some(pos) = lower.rfind("/_rels/") {
        let parent = &rels_path[..pos];
        let file = &without_ext[pos + "/_rels/".len()..];
        if file.is_empty() {
            return None;
        }
        return Some(format!("{parent}/{file}"));
    }
    if lower.starts_with("_rels/") {
        let file = &without_ext["_rels/".len()..];
        if file.is_empty() {
            return None;
        }
        return Some(file.to_owned());
    }
    None
}

fn find_unreferenced_slide_exclusive_parts(
    package: &Package<'_>,
    removed_slide_path: &str,
) -> AppResult<Vec<String>> {
    let slide_rels_path = relationships_part_name(removed_slide_path);
    let Some(slide_rels) = package.optional_part(&slide_rels_path)? else {
        return Ok(Vec::new());
    };
    let presentation_part = package.presentation_part();
    let is_protected_part = |target: &str| {
        target.eq_ignore_ascii_case(removed_slide_path)
            || target.eq_ignore_ascii_case(presentation_part)
            || target.eq_ignore_ascii_case(CONTENT_TYPES_PART)
    };

    let mut candidates = Vec::new();
    let mut candidate_keys = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    for rel in parse_relationships(slide_rels)? {
        if !is_internal_target_mode(rel.target_mode.as_deref())? {
            continue;
        }
        if !is_slide_exclusive_relationship(&rel.relationship_type) {
            continue;
        }
        let target = resolve_relationship_target(removed_slide_path, &rel.target)?;
        if is_protected_part(&target) {
            continue;
        }
        if candidate_keys.insert(target.to_ascii_lowercase()) {
            candidates.push(target.clone());
            queue.push_back((target, 0_usize));
        }
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    // Recursively collect non-shared child parts of exclusive candidates, bounded by
    // MAX_RELATIONSHIP_DEPTH and the visited candidate_keys set.
    while let Some((part, depth)) = queue.pop_front() {
        if depth >= MAX_RELATIONSHIP_DEPTH {
            continue;
        }
        let Some(part_rels) = package.optional_part(&relationships_part_name(&part))? else {
            continue;
        };
        for rel in parse_relationships(part_rels)? {
            if !is_internal_target_mode(rel.target_mode.as_deref())? {
                continue;
            }
            if is_slide_relationship(&rel.relationship_type)
                || is_shared_part_relationship(&rel.relationship_type)
            {
                continue;
            }
            let target = resolve_relationship_target(&part, &rel.target)?;
            if is_protected_part(&target) {
                continue;
            }
            if candidate_keys.insert(target.to_ascii_lowercase()) {
                candidates.push(target.clone());
                queue.push_back((target, depth + 1));
            }
        }
    }

    // Scan all surviving non-candidate .rels in the package to find any external references
    // into the candidate subgraph.
    let mut surviving = HashSet::new();
    let mut survive_queue = std::collections::VecDeque::new();
    for rels_name in package.active_names() {
        let Some(owner) = owner_part_from_rels_path(rels_name) else {
            continue;
        };
        if owner.eq_ignore_ascii_case(removed_slide_path)
            || candidate_keys.contains(&owner.to_ascii_lowercase())
        {
            continue;
        }
        for rel in parse_relationships(package.part(rels_name)?)? {
            if !is_internal_target_mode(rel.target_mode.as_deref())? {
                continue;
            }
            let target = resolve_relationship_target(&owner, &rel.target)?;
            let target_key = target.to_ascii_lowercase();
            if candidate_keys.contains(&target_key) && surviving.insert(target_key) {
                survive_queue.push_back((target, 0_usize));
            }
        }
    }

    // Propagate survival through candidate .rels so children of a surviving candidate
    // (for example, a chart shared with another slide) are also preserved.
    while let Some((part, depth)) = survive_queue.pop_front() {
        if depth >= MAX_RELATIONSHIP_DEPTH {
            continue;
        }
        let Some(part_rels) = package.optional_part(&relationships_part_name(&part))? else {
            continue;
        };
        for rel in parse_relationships(part_rels)? {
            if !is_internal_target_mode(rel.target_mode.as_deref())? {
                continue;
            }
            let target = resolve_relationship_target(&part, &rel.target)?;
            let target_key = target.to_ascii_lowercase();
            if candidate_keys.contains(&target_key) && surviving.insert(target_key) {
                survive_queue.push_back((target, depth + 1));
            }
        }
    }

    Ok(candidates
        .into_iter()
        .filter(|path| !surviving.contains(&path.to_ascii_lowercase()))
        .collect())
}

pub(super) struct ReuseImportState {
    mapping: HashMap<String, String>,
    master_and_layout_ids: NumericIds,
    comment_authors_merged: bool,
    comment_author_id_map: HashMap<u32, u32>,
    modern_authors_merged: bool,
}

impl ReuseImportState {
    pub(super) fn new(
        destination: &Package<'_>,
        mapping: HashMap<String, String>,
    ) -> AppResult<Self> {
        let master_and_layout_ids = seed_master_and_layout_ids(destination)?;
        Ok(Self {
            mapping,
            master_and_layout_ids,
            comment_authors_merged: false,
            comment_author_id_map: HashMap::new(),
            modern_authors_merged: false,
        })
    }
}

pub(super) fn import_slide(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_slide: &str,
    after: Option<usize>,
    state: &mut ReuseImportState,
    conformance: OoxmlConformance,
) -> AppResult<usize> {
    let destination_slide = lookup_mapped_path(&state.mapping, source_slide)
        .cloned()
        .ok_or_else(|| invalid_presentation("Imported slide path was not allocated"))?;
    let source_types = parse_content_types(source.part(CONTENT_TYPES_PART)?)?;
    let mut destination_notes_master = find_presentation_notes_master(destination)?;
    let mut notes_master_to_register = None;
    let mut slide_masters_to_register = Vec::new();
    let mut copied_comment_parts = Vec::new();
    let mut copied_modern_comment_parts = Vec::new();
    let mut content_overrides = Vec::new();
    copy_part_graph(
        source,
        destination,
        source_slide,
        &destination_slide,
        &mut destination_notes_master,
        &mut notes_master_to_register,
        &mut slide_masters_to_register,
        &mut copied_comment_parts,
        &mut copied_modern_comment_parts,
        &source_types,
        &mut state.mapping,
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
        remap_slide_master_layout_ids(
            destination,
            &slide_master_path,
            &mut state.master_and_layout_ids,
        )?;
        register_slide_master(
            destination,
            &slide_master_path,
            &mut state.master_and_layout_ids,
            conformance,
        )?;
    }
    if !copied_comment_parts.is_empty() {
        if !state.comment_authors_merged {
            merge_comment_authors(source, destination, &source_types, state)?;
            state.comment_authors_merged = true;
        }
        if !state.comment_author_id_map.is_empty() {
            for comment_path in copied_comment_parts {
                remap_comment_author_ids(destination, &comment_path, &state.comment_author_id_map)?;
            }
        }
    }
    if !copied_modern_comment_parts.is_empty() {
        if !state.modern_authors_merged {
            merge_modern_comment_authors(source, destination, &source_types, state)?;
            state.modern_authors_merged = true;
        }
        for comment_path in copied_modern_comment_parts {
            reassign_modern_comment_guids(destination, &comment_path)?;
        }
    }
    if let Some(notes_master_path) = notes_master_to_register {
        register_notes_master(destination, &notes_master_path, conformance)?;
    }
    register_slide(destination, after, &destination_slide, conformance)
}

#[allow(clippy::too_many_arguments)]
fn copy_part_graph(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_part: &str,
    destination_part: &str,
    destination_notes_master: &mut Option<String>,
    notes_master_to_register: &mut Option<String>,
    slide_masters_to_register: &mut Vec<String>,
    copied_comment_parts: &mut Vec<String>,
    copied_modern_comment_parts: &mut Vec<String>,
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
    let data = source.part(source_part)?.to_vec();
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
        } else if is_modern_comments_relationship(&relationship.relationship_type) {
            let allocated = mapped_dependency_path(destination, &dependency_source, mapping)?;
            if !destination.contains(&allocated)
                && !copied_modern_comment_parts
                    .iter()
                    .any(|existing| existing.eq_ignore_ascii_case(&allocated))
            {
                copied_modern_comment_parts.push(allocated.clone());
            }
            allocated
        } else if is_legacy_comments_relationship(&relationship.relationship_type) {
            let allocated = mapped_dependency_path(destination, &dependency_source, mapping)?;
            if !destination.contains(&allocated)
                && !copied_comment_parts
                    .iter()
                    .any(|existing| existing.eq_ignore_ascii_case(&allocated))
            {
                copied_comment_parts.push(allocated.clone());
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
                destination_notes_master,
                notes_master_to_register,
                slide_masters_to_register,
                copied_comment_parts,
                copied_modern_comment_parts,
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

fn seed_master_and_layout_ids(package: &Package<'_>) -> AppResult<NumericIds> {
    let mut ids = NumericIds::new(MIN_SLIDE_MASTER_ID, u32::MAX);
    let presentation_part = package.presentation_part();
    collect_presentation_master_ids(package.part(presentation_part)?, &mut ids)?;

    let mut seen_masters = HashSet::new();
    let mut master_paths = Vec::new();
    let relationships = parse_relationships(package.part(package.presentation_rels_part())?)?;
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/slideMaster")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(presentation_part, &relationship.target)?;
            if package.contains(&target) && seen_masters.insert(target.to_ascii_lowercase()) {
                master_paths.push(target);
            }
        }
    }
    let content_types = parse_content_types(package.part(CONTENT_TYPES_PART)?)?;
    for name in package.active_names() {
        if content_types
            .for_part(name)
            .is_some_and(|ct| ct.eq_ignore_ascii_case(SLIDE_MASTER_CONTENT_TYPE))
            && seen_masters.insert(name.to_ascii_lowercase())
        {
            master_paths.push(name.to_owned());
        }
    }
    for master_path in master_paths {
        collect_slide_master_layout_ids(package.part(&master_path)?, &mut ids)?;
    }
    Ok(ids)
}

fn collect_presentation_master_ids(xml: &[u8], ids: &mut NumericIds) -> AppResult<()> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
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
            Event::Eof if depth == 0 => return Ok(()),
            Event::Eof => return Err(invalid_presentation("Unexpected end of presentation XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Presentation XML event limit exceeded",
    ))
}

fn collect_slide_master_layout_ids(xml: &[u8], ids: &mut NumericIds) -> AppResult<()> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    let mut depth = 0_usize;
    let mut in_sld_layout_id_lst = false;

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
                    && tag.local_name().as_ref() == b"sldLayoutIdLst"
                {
                    if is_start {
                        in_sld_layout_id_lst = true;
                    }
                } else if depth == 2
                    && in_sld_layout_id_lst
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldLayoutId"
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
                            "Slide master XML depth limit exceeded",
                        ));
                    }
                }
            }
            Event::End(_) => {
                if depth == 2 && in_sld_layout_id_lst {
                    in_sld_layout_id_lst = false;
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in slide master XML")
                })?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => return Ok(()),
            Event::Eof => return Err(invalid_presentation("Unexpected end of slide master XML")),
            _ => {}
        }
    }
    Err(invalid_presentation(
        "Slide master XML event limit exceeded",
    ))
}

fn remap_slide_master_layout_ids(
    package: &mut Package<'_>,
    slide_master_path: &str,
    ids: &mut NumericIds,
) -> AppResult<()> {
    let xml = package.part(slide_master_path)?;
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + 64));
    let mut depth = 0_usize;
    let mut in_sld_layout_id_lst = false;
    let mut changed = false;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(tag) => {
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 1
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldLayoutIdLst"
                {
                    in_sld_layout_id_lst = true;
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                } else if depth == 2
                    && in_sld_layout_id_lst
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldLayoutId"
                {
                    let new_id = ids
                        .allocate()
                        .ok_or_else(|| invalid_presentation("Slide layout ID space is full"))?;
                    let updated =
                        replace_attribute(&tag, b"id", &new_id.to_string(), reader.decoder())?;
                    writer
                        .write_event(Event::Start(updated))
                        .map_err(xml_error)?;
                    changed = true;
                } else {
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                }
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(
                        "Slide master XML depth limit exceeded",
                    ));
                }
            }
            Event::Empty(tag) => {
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 2
                    && in_sld_layout_id_lst
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"sldLayoutId"
                {
                    let new_id = ids
                        .allocate()
                        .ok_or_else(|| invalid_presentation("Slide layout ID space is full"))?;
                    let updated =
                        replace_attribute(&tag, b"id", &new_id.to_string(), reader.decoder())?;
                    writer
                        .write_event(Event::Empty(updated))
                        .map_err(xml_error)?;
                    changed = true;
                } else {
                    writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                }
            }
            Event::End(tag) => {
                if depth == 2 && in_sld_layout_id_lst {
                    in_sld_layout_id_lst = false;
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in slide master XML")
                })?;
                writer.write_event(Event::End(tag)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                if changed {
                    let rewritten = writer.into_inner();
                    ensure_xml_limit(&rewritten)?;
                    package.try_set_part(slide_master_path.to_owned(), rewritten)?;
                }
                return Ok(());
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of slide master XML")),
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation(
        "Slide master XML event limit exceeded",
    ))
}

struct CommentAuthor {
    id: u32,
    name: String,
    initials: String,
    last_idx: u32,
    clr_idx: u32,
}

fn find_presentation_comment_authors(package: &Package<'_>) -> AppResult<Option<(String, String)>> {
    let presentation_part = package.presentation_part();
    let relationships = parse_relationships(package.part(package.presentation_rels_part())?)?;
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/commentAuthors")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(presentation_part, &relationship.target)?;
            if package.contains(&target) {
                return Ok(Some((target, relationship.relationship_type)));
            }
        }
    }
    Ok(None)
}

fn merge_comment_authors(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_types: &ContentTypes,
    state: &mut ReuseImportState,
) -> AppResult<()> {
    let Some((source_authors_path, source_rel_type)) = find_presentation_comment_authors(source)?
    else {
        return Ok(());
    };

    if let Some((dest_authors_path, _)) = find_presentation_comment_authors(destination)? {
        let source_authors = parse_comment_authors(source.part(&source_authors_path)?)?;
        let dest_authors = parse_comment_authors(destination.part(&dest_authors_path)?)?;

        let mut used_ids = NumericIds::new(0, u32::MAX);
        let mut used_clr_idxs = NumericIds::new(0, u32::MAX);
        let mut matched_by_identity: HashMap<(String, String), (u32, u32)> = HashMap::new();
        for author in &dest_authors {
            used_ids.reserve(author.id);
            used_clr_idxs.reserve(author.clr_idx);
            matched_by_identity
                .entry((author.name.clone(), author.initials.clone()))
                .or_insert((author.id, author.last_idx));
        }

        let mut updated_last_idx: HashMap<u32, u32> = HashMap::new();
        let mut new_authors: Vec<CommentAuthor> = Vec::new();
        for src in source_authors {
            let key = (src.name.clone(), src.initials.clone());
            if let Some((dest_id, current_last_idx)) = matched_by_identity.get_mut(&key) {
                let merged_last_idx = (*current_last_idx).max(src.last_idx);
                if merged_last_idx != *current_last_idx {
                    *current_last_idx = merged_last_idx;
                    updated_last_idx.insert(*dest_id, merged_last_idx);
                }
                state.comment_author_id_map.insert(src.id, *dest_id);
            } else {
                let new_id = used_ids
                    .allocate()
                    .ok_or_else(|| invalid_presentation("Comment author ID space is full"))?;
                let new_clr_idx = used_clr_idxs.allocate().ok_or_else(|| {
                    invalid_presentation("Comment author color index space is full")
                })?;
                state.comment_author_id_map.insert(src.id, new_id);
                matched_by_identity.insert(key, (new_id, src.last_idx));
                new_authors.push(CommentAuthor {
                    id: new_id,
                    name: src.name,
                    initials: src.initials,
                    last_idx: src.last_idx,
                    clr_idx: new_clr_idx,
                });
            }
        }

        if !updated_last_idx.is_empty() || !new_authors.is_empty() {
            let dest_xml = destination.part(&dest_authors_path)?;
            let updated_xml =
                rewrite_comment_authors_xml(dest_xml, &updated_last_idx, &new_authors)?;
            destination.try_set_part(dest_authors_path, updated_xml)?;
        }
        return Ok(());
    }

    let dest_authors_path =
        mapped_dependency_path(destination, &source_authors_path, &mut state.mapping)?;
    let source_len = source.part_len(&source_authors_path)?;
    destination.check_part_budget(&dest_authors_path, source_len)?;
    let data = source.part(&source_authors_path)?.to_vec();
    destination.try_set_part(dest_authors_path.clone(), data)?;

    let presentation_part = destination.presentation_part().to_owned();
    let presentation_rels_part = destination.presentation_rels_part().to_owned();
    let relationships = parse_relationships(destination.part(&presentation_rels_part)?)?;
    let relationship_id = next_relationship_id(&relationships);
    let target = relative_target(&presentation_part, &dest_authors_path)?;
    let rels = modify_relationships(
        destination.part(&presentation_rels_part)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id,
            relationship_type: source_rel_type,
            target,
            target_mode: None,
        }],
    )?;
    destination.try_set_part(presentation_rels_part, rels)?;

    let content_type = source_types
        .for_part(&source_authors_path)
        .unwrap_or(COMMENT_AUTHORS_CONTENT_TYPE)
        .to_owned();
    let content_types = modify_content_types(
        destination.part(CONTENT_TYPES_PART)?,
        &[],
        &[(dest_authors_path, content_type)],
    )?;
    destination.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    Ok(())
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
                if depth == 1 && in_presentation_ns && tag.local_name().as_ref() == b"cmAuthor" {
                    let id = optional_attribute_exact(tag, b"id", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok())
                        .ok_or_else(|| {
                            invalid_presentation("Comment author entry is missing a valid id")
                        })?;
                    let name = optional_attribute_exact(tag, b"name", reader.decoder())?
                        .unwrap_or_default();
                    let initials = optional_attribute_exact(tag, b"initials", reader.decoder())?
                        .unwrap_or_default();
                    let last_idx = optional_attribute_exact(tag, b"lastIdx", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok())
                        .unwrap_or(0);
                    let clr_idx = optional_attribute_exact(tag, b"clrIdx", reader.decoder())?
                        .and_then(|value| value.parse::<u32>().ok())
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

fn write_comment_author(
    writer: &mut Writer<Vec<u8>>,
    entry_tag: &str,
    author: &CommentAuthor,
) -> AppResult<()> {
    let id = author.id.to_string();
    let last_idx = author.last_idx.to_string();
    let clr_idx = author.clr_idx.to_string();
    let mut entry = BytesStart::new(entry_tag);
    entry.push_attribute(("id", id.as_str()));
    entry.push_attribute(("name", author.name.as_str()));
    entry.push_attribute(("initials", author.initials.as_str()));
    entry.push_attribute(("lastIdx", last_idx.as_str()));
    entry.push_attribute(("clrIdx", clr_idx.as_str()));
    writer.write_event(Event::Empty(entry)).map_err(xml_error)
}

fn rewrite_comment_authors_xml(
    xml: &[u8],
    updated_last_idx: &HashMap<u32, u32>,
    new_authors: &[CommentAuthor],
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + new_authors.len() * 128));
    let mut depth = 0_usize;
    let mut entry_tag = "p:cmAuthor".to_owned();
    let mut found_root = false;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(tag) => {
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 0 && in_presentation_ns && tag.local_name().as_ref() == b"cmAuthorLst" {
                    let full_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    entry_tag = full_name.rsplit_once(':').map_or_else(
                        || "cmAuthor".to_owned(),
                        |(prefix, _)| format!("{prefix}:cmAuthor"),
                    );
                    found_root = true;
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                } else if depth == 1
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"cmAuthor"
                {
                    if let Some(new_last_idx) =
                        optional_attribute_exact(&tag, b"id", reader.decoder())?
                            .and_then(|value| value.parse::<u32>().ok())
                            .and_then(|id| updated_last_idx.get(&id))
                    {
                        let updated = replace_attribute(
                            &tag,
                            b"lastIdx",
                            &new_last_idx.to_string(),
                            reader.decoder(),
                        )?;
                        writer
                            .write_event(Event::Start(updated))
                            .map_err(xml_error)?;
                    } else {
                        writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                    }
                } else {
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                }
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(
                        "Comment authors XML depth limit exceeded",
                    ));
                }
            }
            Event::Empty(tag) => {
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if depth == 0 && in_presentation_ns && tag.local_name().as_ref() == b"cmAuthorLst" {
                    let full_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    entry_tag = full_name.rsplit_once(':').map_or_else(
                        || "cmAuthor".to_owned(),
                        |(prefix, _)| format!("{prefix}:cmAuthor"),
                    );
                    found_root = true;
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                    for author in new_authors {
                        write_comment_author(&mut writer, &entry_tag, author)?;
                    }
                    writer
                        .write_event(Event::End(BytesEnd::new(full_name)))
                        .map_err(xml_error)?;
                } else if depth == 1
                    && in_presentation_ns
                    && tag.local_name().as_ref() == b"cmAuthor"
                {
                    if let Some(new_last_idx) =
                        optional_attribute_exact(&tag, b"id", reader.decoder())?
                            .and_then(|value| value.parse::<u32>().ok())
                            .and_then(|id| updated_last_idx.get(&id))
                    {
                        let updated = replace_attribute(
                            &tag,
                            b"lastIdx",
                            &new_last_idx.to_string(),
                            reader.decoder(),
                        )?;
                        writer
                            .write_event(Event::Empty(updated))
                            .map_err(xml_error)?;
                    } else {
                        writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                    }
                } else {
                    writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                }
            }
            Event::End(tag) => {
                if depth == 1 && found_root {
                    for author in new_authors {
                        write_comment_author(&mut writer, &entry_tag, author)?;
                    }
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in comment authors XML")
                })?;
                writer.write_event(Event::End(tag)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                if !found_root {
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

fn remap_comment_author_ids(
    package: &mut Package<'_>,
    comment_path: &str,
    author_id_map: &HashMap<u32, u32>,
) -> AppResult<()> {
    let xml = package.part(comment_path)?;
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + 32));
    let mut depth = 0_usize;
    let mut changed = false;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(tag) => {
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if in_presentation_ns && tag.local_name().as_ref() == b"cm" {
                    if let Some(new_id) =
                        optional_attribute_exact(&tag, b"authorId", reader.decoder())?
                            .and_then(|value| value.parse::<u32>().ok())
                            .and_then(|old_id| {
                                author_id_map
                                    .get(&old_id)
                                    .copied()
                                    .filter(|new_id| *new_id != old_id)
                            })
                    {
                        let updated = replace_attribute(
                            &tag,
                            b"authorId",
                            &new_id.to_string(),
                            reader.decoder(),
                        )?;
                        writer
                            .write_event(Event::Start(updated))
                            .map_err(xml_error)?;
                        changed = true;
                    } else {
                        writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                    }
                } else {
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                }
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation("Comments XML depth limit exceeded"));
                }
            }
            Event::Empty(tag) => {
                let in_presentation_ns = bound_namespace_matches(
                    reader.resolver().resolve_element(tag.name()).0,
                    is_presentation_namespace,
                );
                if in_presentation_ns && tag.local_name().as_ref() == b"cm" {
                    if let Some(new_id) =
                        optional_attribute_exact(&tag, b"authorId", reader.decoder())?
                            .and_then(|value| value.parse::<u32>().ok())
                            .and_then(|old_id| {
                                author_id_map
                                    .get(&old_id)
                                    .copied()
                                    .filter(|new_id| *new_id != old_id)
                            })
                    {
                        let updated = replace_attribute(
                            &tag,
                            b"authorId",
                            &new_id.to_string(),
                            reader.decoder(),
                        )?;
                        writer
                            .write_event(Event::Empty(updated))
                            .map_err(xml_error)?;
                        changed = true;
                    } else {
                        writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                    }
                } else {
                    writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                }
            }
            Event::End(tag) => {
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in comments XML")
                })?;
                writer.write_event(Event::End(tag)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                if changed {
                    let rewritten = writer.into_inner();
                    ensure_xml_limit(&rewritten)?;
                    package.try_set_part(comment_path.to_owned(), rewritten)?;
                }
                return Ok(());
            }
            Event::Eof => return Err(invalid_presentation("Unexpected end of comments XML")),
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation("Comments XML event limit exceeded"))
}

struct ModernCommentAuthor {
    id: String,
    attributes: Vec<(String, String)>,
    children: Vec<ModernAuthorChildEvent>,
}

enum ModernAuthorChildEvent {
    P188Start {
        local_name: String,
        attributes: Vec<(String, String)>,
    },
    P188Empty {
        local_name: String,
        attributes: Vec<(String, String)>,
    },
    P188End {
        local_name: String,
    },
    Raw(Event<'static>),
}

fn find_presentation_modern_authors(package: &Package<'_>) -> AppResult<Option<(String, String)>> {
    let presentation_part = package.presentation_part();
    let relationships = parse_relationships(package.part(package.presentation_rels_part())?)?;
    for relationship in relationships {
        if is_modern_authors_relationship(&relationship.relationship_type)
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(presentation_part, &relationship.target)?;
            if package.contains(&target) {
                return Ok(Some((target, relationship.relationship_type)));
            }
        }
    }
    Ok(None)
}

fn merge_modern_comment_authors(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_types: &ContentTypes,
    state: &mut ReuseImportState,
) -> AppResult<()> {
    let Some((source_authors_path, source_rel_type)) = find_presentation_modern_authors(source)?
    else {
        return Ok(());
    };

    if let Some((dest_authors_path, _)) = find_presentation_modern_authors(destination)? {
        let source_authors = parse_modern_comment_authors(source.part(&source_authors_path)?)?;
        let dest_authors = parse_modern_comment_authors(destination.part(&dest_authors_path)?)?;

        let mut existing_ids: HashSet<String> = dest_authors
            .into_iter()
            .map(|author| author.id.to_ascii_lowercase())
            .collect();
        let mut new_authors = Vec::new();
        for author in source_authors {
            if existing_ids.insert(author.id.to_ascii_lowercase()) {
                new_authors.push(author);
            }
        }

        if !new_authors.is_empty() {
            let dest_xml = destination.part(&dest_authors_path)?;
            let updated_xml = rewrite_modern_authors_xml(dest_xml, &new_authors)?;
            destination.check_part_budget(&dest_authors_path, updated_xml.len() as u64)?;
            destination.try_set_part(dest_authors_path, updated_xml)?;
        }
        return Ok(());
    }

    let dest_authors_path =
        mapped_dependency_path(destination, &source_authors_path, &mut state.mapping)?;
    let source_len = source.part_len(&source_authors_path)?;
    destination.check_part_budget(&dest_authors_path, source_len)?;
    let data = source.part(&source_authors_path)?.to_vec();
    destination.try_set_part(dest_authors_path.clone(), data)?;

    let presentation_part = destination.presentation_part().to_owned();
    let presentation_rels_part = destination.presentation_rels_part().to_owned();
    let relationships = parse_relationships(destination.part(&presentation_rels_part)?)?;
    let relationship_id = next_relationship_id(&relationships);
    let target = relative_target(&presentation_part, &dest_authors_path)?;
    let rels = modify_relationships(
        destination.part(&presentation_rels_part)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id,
            relationship_type: source_rel_type,
            target,
            target_mode: None,
        }],
    )?;
    destination.try_set_part(presentation_rels_part, rels)?;

    let content_type = source_types
        .for_part(&source_authors_path)
        .unwrap_or(MODERN_AUTHORS_CONTENT_TYPE)
        .to_owned();
    let content_types = modify_content_types(
        destination.part(CONTENT_TYPES_PART)?,
        &[],
        &[(dest_authors_path, content_type)],
    )?;
    destination.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    Ok(())
}

fn collect_decoded_attributes(
    tag: &BytesStart<'_>,
    decoder: quick_xml::Decoder,
) -> AppResult<Vec<(String, String)>> {
    let mut attributes = Vec::new();
    for attribute in tag.attributes().with_checks(false) {
        let attribute = attribute.map_err(xml_error)?;
        let key = String::from_utf8_lossy(attribute.key.as_ref()).into_owned();
        let value = attribute
            .decoded_and_normalized_value(quick_xml::XmlVersion::default(), decoder)
            .map_err(xml_error)?
            .into_owned();
        attributes.push((key, value));
    }
    Ok(attributes)
}

fn parse_modern_comment_authors(xml: &[u8]) -> AppResult<Vec<ModernCommentAuthor>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut depth = 0_usize;
    let mut authors = Vec::new();
    let mut current_author: Option<ModernCommentAuthor> = None;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(tag) => {
                let in_p188 = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    P188_PRESENTATION_NS,
                );
                if depth == 1 && in_p188 && tag.local_name().as_ref() == b"author" {
                    let id = optional_attribute_exact(&tag, b"id", reader.decoder())?
                        .filter(|value| !value.is_empty())
                        .ok_or_else(|| {
                            invalid_presentation("Modern comment author entry is missing an id")
                        })?;
                    let attributes = collect_decoded_attributes(&tag, reader.decoder())?;
                    current_author = Some(ModernCommentAuthor {
                        id,
                        attributes,
                        children: Vec::new(),
                    });
                } else if let Some(author) = current_author.as_mut() {
                    if in_p188 {
                        let local_name =
                            String::from_utf8_lossy(tag.local_name().as_ref()).into_owned();
                        let attributes = collect_decoded_attributes(&tag, reader.decoder())?;
                        author.children.push(ModernAuthorChildEvent::P188Start {
                            local_name,
                            attributes,
                        });
                    } else {
                        author
                            .children
                            .push(ModernAuthorChildEvent::Raw(Event::Start(tag).into_owned()));
                    }
                }
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(
                        "Modern comment authors XML depth limit exceeded",
                    ));
                }
            }
            Event::Empty(tag) => {
                let in_p188 = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    P188_PRESENTATION_NS,
                );
                if depth == 1 && in_p188 && tag.local_name().as_ref() == b"author" {
                    let id = optional_attribute_exact(&tag, b"id", reader.decoder())?
                        .filter(|value| !value.is_empty())
                        .ok_or_else(|| {
                            invalid_presentation("Modern comment author entry is missing an id")
                        })?;
                    let attributes = collect_decoded_attributes(&tag, reader.decoder())?;
                    authors.push(ModernCommentAuthor {
                        id,
                        attributes,
                        children: Vec::new(),
                    });
                } else if let Some(author) = current_author.as_mut() {
                    if in_p188 {
                        let local_name =
                            String::from_utf8_lossy(tag.local_name().as_ref()).into_owned();
                        let attributes = collect_decoded_attributes(&tag, reader.decoder())?;
                        author.children.push(ModernAuthorChildEvent::P188Empty {
                            local_name,
                            attributes,
                        });
                    } else {
                        author
                            .children
                            .push(ModernAuthorChildEvent::Raw(Event::Empty(tag).into_owned()));
                    }
                }
            }
            Event::End(tag) => {
                if depth == 2 {
                    if let Some(author) = current_author.take() {
                        authors.push(author);
                    }
                } else if let Some(author) = current_author.as_mut() {
                    let in_p188 = bound_namespace(
                        reader.resolver().resolve_element(tag.name()).0,
                        P188_PRESENTATION_NS,
                    );
                    if in_p188 {
                        let local_name =
                            String::from_utf8_lossy(tag.local_name().as_ref()).into_owned();
                        author
                            .children
                            .push(ModernAuthorChildEvent::P188End { local_name });
                    } else {
                        author
                            .children
                            .push(ModernAuthorChildEvent::Raw(Event::End(tag).into_owned()));
                    }
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in modern comment authors XML")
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
                    "Unexpected end of modern comment authors XML",
                ))
            }
            other => {
                if let Some(author) = current_author.as_mut() {
                    author
                        .children
                        .push(ModernAuthorChildEvent::Raw(other.into_owned()));
                }
            }
        }
    }
    Err(invalid_presentation(
        "Modern comment authors XML event limit exceeded",
    ))
}

fn format_prefixed_tag(prefix: Option<&str>, local_name: &str) -> String {
    match prefix {
        Some(prefix) => format!("{prefix}:{local_name}"),
        None => local_name.to_owned(),
    }
}

fn write_modern_comment_author(
    writer: &mut Writer<Vec<u8>>,
    dest_prefix: Option<&str>,
    author: &ModernCommentAuthor,
) -> AppResult<()> {
    let entry_tag = format_prefixed_tag(dest_prefix, "author");
    let mut entry = BytesStart::new(entry_tag.as_str());
    for (key, value) in &author.attributes {
        entry.push_attribute((key.as_str(), value.as_str()));
    }
    if author.children.is_empty() {
        return writer.write_event(Event::Empty(entry)).map_err(xml_error);
    }
    writer.write_event(Event::Start(entry)).map_err(xml_error)?;
    for child in &author.children {
        match child {
            ModernAuthorChildEvent::P188Start {
                local_name,
                attributes,
            } => {
                let name = format_prefixed_tag(dest_prefix, local_name);
                let mut tag = BytesStart::new(name.as_str());
                for (key, value) in attributes {
                    tag.push_attribute((key.as_str(), value.as_str()));
                }
                writer.write_event(Event::Start(tag)).map_err(xml_error)?;
            }
            ModernAuthorChildEvent::P188Empty {
                local_name,
                attributes,
            } => {
                let name = format_prefixed_tag(dest_prefix, local_name);
                let mut tag = BytesStart::new(name.as_str());
                for (key, value) in attributes {
                    tag.push_attribute((key.as_str(), value.as_str()));
                }
                writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
            }
            ModernAuthorChildEvent::P188End { local_name } => {
                let name = format_prefixed_tag(dest_prefix, local_name);
                writer
                    .write_event(Event::End(BytesEnd::new(name)))
                    .map_err(xml_error)?;
            }
            ModernAuthorChildEvent::Raw(event) => {
                writer.write_event(event.borrow()).map_err(xml_error)?;
            }
        }
    }
    writer
        .write_event(Event::End(BytesEnd::new(entry_tag)))
        .map_err(xml_error)
}

fn rewrite_modern_authors_xml(
    xml: &[u8],
    new_authors: &[ModernCommentAuthor],
) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + new_authors.len() * 192));
    let mut depth = 0_usize;
    let mut dest_prefix: Option<String> = Some("p188".to_owned());
    let mut found_root = false;

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(tag) => {
                let in_p188 = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    P188_PRESENTATION_NS,
                );
                if depth == 0 && in_p188 && tag.local_name().as_ref() == b"authorLst" {
                    let full_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    dest_prefix = full_name
                        .rsplit_once(':')
                        .map(|(prefix, _)| prefix.to_owned());
                    found_root = true;
                }
                writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(
                        "Modern comment authors XML depth limit exceeded",
                    ));
                }
            }
            Event::Empty(tag) => {
                let in_p188 = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    P188_PRESENTATION_NS,
                );
                if depth == 0 && in_p188 && tag.local_name().as_ref() == b"authorLst" {
                    let full_name = reader
                        .decoder()
                        .decode(tag.name().as_ref())
                        .map_err(xml_error)?
                        .into_owned();
                    dest_prefix = full_name
                        .rsplit_once(':')
                        .map(|(prefix, _)| prefix.to_owned());
                    found_root = true;
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                    for author in new_authors {
                        write_modern_comment_author(&mut writer, dest_prefix.as_deref(), author)?;
                    }
                    writer
                        .write_event(Event::End(BytesEnd::new(full_name)))
                        .map_err(xml_error)?;
                } else {
                    writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                }
            }
            Event::End(tag) => {
                if depth == 1 && found_root {
                    for author in new_authors {
                        write_modern_comment_author(&mut writer, dest_prefix.as_deref(), author)?;
                    }
                }
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in modern comment authors XML")
                })?;
                writer.write_event(Event::End(tag)).map_err(xml_error)?;
            }
            Event::DocType(_) => {
                return Err(invalid_presentation(
                    "DTD declarations are not allowed in OOXML",
                ));
            }
            Event::Eof if depth == 0 => {
                if !found_root {
                    return Err(invalid_presentation(
                        "Modern comment authors root element is missing",
                    ));
                }
                let output = writer.into_inner();
                ensure_xml_limit(&output)?;
                return Ok(output);
            }
            Event::Eof => {
                return Err(invalid_presentation(
                    "Unexpected end of modern comment authors XML",
                ))
            }
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation(
        "Modern comment authors XML event limit exceeded",
    ))
}

fn generate_braced_guid(used_ids: &mut HashSet<String>) -> String {
    loop {
        let candidate = format!(
            "{{{}}}",
            uuid::Uuid::new_v4()
                .hyphenated()
                .to_string()
                .to_ascii_uppercase()
        );
        if used_ids.insert(candidate.to_ascii_lowercase()) {
            return candidate;
        }
    }
}

fn rewrite_modern_comment_guids(xml: &[u8]) -> AppResult<Vec<u8>> {
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    reader.config_mut().trim_text(false);
    let mut writer = Writer::new(Vec::with_capacity(xml.len() + 64));
    let mut depth = 0_usize;
    let mut used_ids = HashSet::new();

    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(tag) => {
                let in_p188 = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    P188_PRESENTATION_NS,
                );
                let is_target = in_p188 && matches!(tag.local_name().as_ref(), b"cm" | b"reply");
                if is_target {
                    if let Some(old_id) = optional_attribute_exact(&tag, b"id", reader.decoder())? {
                        used_ids.insert(old_id.to_ascii_lowercase());
                        let new_id = generate_braced_guid(&mut used_ids);
                        let updated = replace_attribute(&tag, b"id", &new_id, reader.decoder())?;
                        writer
                            .write_event(Event::Start(updated))
                            .map_err(xml_error)?;
                    } else {
                        writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                    }
                } else {
                    writer.write_event(Event::Start(tag)).map_err(xml_error)?;
                }
                depth += 1;
                if depth > MAX_XML_DEPTH {
                    return Err(invalid_presentation(
                        "Modern comments XML depth limit exceeded",
                    ));
                }
            }
            Event::Empty(tag) => {
                let in_p188 = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    P188_PRESENTATION_NS,
                );
                let is_target = in_p188 && matches!(tag.local_name().as_ref(), b"cm" | b"reply");
                if is_target {
                    if let Some(old_id) = optional_attribute_exact(&tag, b"id", reader.decoder())? {
                        used_ids.insert(old_id.to_ascii_lowercase());
                        let new_id = generate_braced_guid(&mut used_ids);
                        let updated = replace_attribute(&tag, b"id", &new_id, reader.decoder())?;
                        writer
                            .write_event(Event::Empty(updated))
                            .map_err(xml_error)?;
                    } else {
                        writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                    }
                } else {
                    writer.write_event(Event::Empty(tag)).map_err(xml_error)?;
                }
            }
            Event::End(tag) => {
                depth = depth.checked_sub(1).ok_or_else(|| {
                    invalid_presentation("Unexpected closing tag in modern comments XML")
                })?;
                writer.write_event(Event::End(tag)).map_err(xml_error)?;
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
            Event::Eof => {
                return Err(invalid_presentation(
                    "Unexpected end of modern comments XML",
                ))
            }
            other => writer.write_event(other).map_err(xml_error)?,
        }
    }
    Err(invalid_presentation(
        "Modern comments XML event limit exceeded",
    ))
}

fn reassign_modern_comment_guids(package: &mut Package<'_>, comment_path: &str) -> AppResult<()> {
    let rewritten = rewrite_modern_comment_guids(package.part(comment_path)?)?;
    package.check_part_budget(comment_path, rewritten.len() as u64)?;
    package.try_set_part(comment_path.to_owned(), rewritten)?;
    Ok(())
}

fn register_slide_master(
    package: &mut Package<'_>,
    slide_master_path: &str,
    master_ids: &mut NumericIds,
    conformance: OoxmlConformance,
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
            relationship_type: conformance.slide_master_relationship_type().to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let xml = package.part(&presentation_part)?;
    let presentation = insert_slide_master_id(xml, &relationship_id, master_ids, conformance)?;
    package.try_set_part(presentation_part, presentation)?;
    package.try_set_part(presentation_rels_part, rels)?;
    Ok(())
}

fn insert_slide_master_id(
    xml: &[u8],
    relationship_id: &str,
    master_ids: &mut NumericIds,
    conformance: OoxmlConformance,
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
                entry.push_attribute((declaration, conformance.office_relationships_ns()));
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

pub(super) fn find_presentation_notes_master(package: &Package<'_>) -> AppResult<Option<String>> {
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
    conformance: OoxmlConformance,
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
            relationship_type: conformance.notes_master_relationship_type().to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let xml = package.part(&presentation_part)?;
    let presentation = insert_notes_master_id_lst(xml, &relationship_id, conformance)?;
    package.try_set_part(presentation_part, presentation)?;
    package.try_set_part(presentation_rels_part, rels)?;
    Ok(())
}

fn insert_notes_master_id_lst(
    xml: &[u8],
    relationship_id: &str,
    conformance: OoxmlConformance,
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
                entry.push_attribute((declaration, conformance.office_relationships_ns()));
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
        let new_index = insert_cloned_slide(
            &mut pkg,
            Some(0),
            "ppt/slides/slide1.xml",
            false,
            None,
            OoxmlConformance::Transitional,
        )
        .unwrap();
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
        let slide2_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Jump\"><a:hlinkClick r:id=\"rId20\" action=\"ppaction://hlinksldjump\"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:hlinkClick r:id=\"rId9\"/></a:rPr><a:t>External</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
        );
        pkg.set_part("ppt/slides/slide2.xml".to_owned(), slide2_xml.into_bytes());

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
        assert!(
            after_slide2_rels.iter().any(|rel| rel.id == "rId9"),
            "external hyperlink relationship must remain in slide2.xml.rels"
        );
        let after_slide2_xml =
            String::from_utf8_lossy(after.part("ppt/slides/slide2.xml").unwrap());
        assert!(
            !after_slide2_xml.contains("rId20"),
            "dangling cross-slide r:id must be scrubbed from slide2.xml"
        );
        assert!(
            !after_slide2_xml.contains("ppaction://hlinksldjump"),
            "dangling cross-slide hlinkClick element must be removed from slide2.xml"
        );
        assert!(
            after_slide2_xml.contains("r:id=\"rId9\""),
            "surviving external hyperlink r:id must be preserved in slide2.xml"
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
                        notes: String::new(),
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

    fn build_strict_deck(
        with_conformance_attr: bool,
        with_notes_master: bool,
        with_slide_master_part: bool,
    ) -> Vec<u8> {
        let mut entries = BTreeMap::new();
        let conformance_attr = if with_conformance_attr {
            " conformance=\"strict\""
        } else {
            ""
        };
        let mut overrides = String::from(
            "<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/><Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/>",
        );
        if with_slide_master_part {
            overrides.push_str(
                "<Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml\"/>",
            );
        }
        if with_notes_master {
            overrides.push_str(
                "<Override PartName=\"/ppt/notesSlides/notesSlide1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml\"/><Override PartName=\"/ppt/notesMasters/notesMaster1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml\"/>",
            );
        }
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/>{overrides}</Types>"
            )
            .into_bytes(),
        );
        entries.insert(
            PACKAGE_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );

        let mut pres_rels = format!(
            "<Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>"
        );
        let mut pres_masters = String::new();
        if with_slide_master_part {
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId2\" Type=\"{STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"slideMasters/slideMaster1.xml\"/>"
            ));
            pres_masters.push_str(
                "<p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId2\"/></p:sldMasterIdLst>",
            );
        }
        if with_notes_master {
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId3\" Type=\"{STRICT_NOTES_MASTER_RELATIONSHIP_TYPE}\" Target=\"notesMasters/notesMaster1.xml\"/>"
            ));
            pres_masters.push_str(
                "<p:notesMasterIdLst><p:notesMasterId r:id=\"rId3\"/></p:notesMasterIdLst>",
            );
        }

        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"{conformance_attr}>{pres_masters}<p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Strict Slide 1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
            )
            .into_bytes(),
        );
        let mut slide1_rels = format!(
            "<Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>"
        );
        if with_notes_master {
            slide1_rels.push_str(&format!(
                "<Relationship Id=\"rId2\" Type=\"{STRICT_OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide1.xml\"/>"
            ));
            entries.insert(
                "ppt/notesSlides/notesSlide1.xml".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:notes xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notes>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"../slides/slide1.xml\"/><Relationship Id=\"rId2\" Type=\"{STRICT_NOTES_MASTER_RELATIONSHIP_TYPE}\" Target=\"../notesMasters/notesMaster1.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/notesMasters/notesMaster1.xml".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:notesMaster xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notesMaster>"
                )
                .into_bytes(),
            );
        }
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{slide1_rels}</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideLayouts/slideLayout1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
            )
            .into_bytes(),
        );
        if with_slide_master_part {
            entries.insert(
                "ppt/slideLayouts/_rels/slideLayout1.xml.rels".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
            entries.insert(
                "ppt/slideMasters/slideMaster1.xml".to_owned(),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldMaster>"
                )
                .into_bytes(),
            );
        }
        zip_entries(entries)
    }

    #[test]
    fn detect_presentation_conformance_handles_all_strict_signals_and_transitional() {
        let strict_with_attr = build_strict_deck(true, false, false);
        let pkg = Package::open(&strict_with_attr).unwrap();
        assert_eq!(
            detect_presentation_conformance(&pkg).unwrap(),
            OoxmlConformance::Strict
        );

        let strict_without_attr = build_strict_deck(false, false, false);
        let pkg = Package::open(&strict_without_attr).unwrap();
        assert_eq!(
            detect_presentation_conformance(&pkg).unwrap(),
            OoxmlConformance::Strict
        );

        // Fallback to _rels/.rels STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE when
        // presentation.xml does not carry STRICT_PRESENTATION_NS or conformance="strict".
        let mut fallback_entries = BTreeMap::new();
        fallback_entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"/>"
            )
            .into_bytes(),
        );
        fallback_entries.insert(
            PACKAGE_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        fallback_entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst/></p:presentation>"
            )
            .into_bytes(),
        );
        fallback_entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"/>"
            )
            .into_bytes(),
        );
        let fallback_deck = zip_entries(fallback_entries);
        let pkg = Package::open(&fallback_deck).unwrap();
        assert_eq!(
            detect_presentation_conformance(&pkg).unwrap(),
            OoxmlConformance::Strict
        );

        let transitional = build_deck(1, false, false, false, false, false);
        let pkg = Package::open(&transitional).unwrap();
        assert_eq!(
            detect_presentation_conformance(&pkg).unwrap(),
            OoxmlConformance::Transitional
        );
    }

    #[test]
    fn add_duplicate_and_import_outline_preserve_strict_and_transitional_conformance() {
        let strict_deck = build_strict_deck(true, false, true);

        // Add on Strict deck
        let added = edit(
            PresentationEditRequest {
                data: strict_deck.clone(),
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&added).unwrap();
        let pres_xml = std::str::from_utf8(pkg.part(PRESENTATION_PART).unwrap()).unwrap();
        let pres_rels = std::str::from_utf8(pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        let slide2_xml = std::str::from_utf8(pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(pres_xml.contains(STRICT_OFFICE_RELATIONSHIPS_NS));
        assert!(!pres_xml.contains(OFFICE_RELATIONSHIPS_NS));
        assert!(pres_rels.contains(STRICT_SLIDE_RELATIONSHIP_TYPE));
        assert!(!pres_rels.contains(SLIDE_RELATIONSHIP_TYPE));
        assert!(pres_rels.contains(PACKAGE_RELATIONSHIPS_NS));
        assert!(slide2_xml.contains(STRICT_PRESENTATION_NS));
        assert!(slide2_xml.contains(STRICT_DRAWING_NS));
        assert!(slide2_xml.contains(STRICT_OFFICE_RELATIONSHIPS_NS));
        assert!(!slide2_xml.contains(PRESENTATION_NS));
        assert!(!slide2_xml.contains(DRAWING_NS));
        assert!(!slide2_xml.contains(OFFICE_RELATIONSHIPS_NS));
        assert_no_dangling_internal_relationships(&added);

        // ImportOutline on Strict deck (omitting conformance="strict" attribute)
        let strict_no_attr = build_strict_deck(false, false, true);
        let outlined = edit(
            PresentationEditRequest {
                data: strict_no_attr,
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 0,
                    slides: vec![PresentationSlideText {
                        title: "Outline Title".to_owned(),
                        body: "Outline Body".to_owned(),
                        notes: String::new(),
                    }],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let outlined_pkg = Package::open(&outlined).unwrap();
        let outlined_pres =
            std::str::from_utf8(outlined_pkg.part(PRESENTATION_PART).unwrap()).unwrap();
        let outlined_rels =
            std::str::from_utf8(outlined_pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        let outlined_slide2 =
            std::str::from_utf8(outlined_pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(!outlined_pres.contains(OFFICE_RELATIONSHIPS_NS));
        assert!(!outlined_rels.contains(SLIDE_RELATIONSHIP_TYPE));
        assert!(outlined_slide2.contains(STRICT_PRESENTATION_NS));
        assert!(!outlined_slide2.contains(PRESENTATION_NS));
        assert_no_dangling_internal_relationships(&outlined);

        // Duplicate on Strict deck
        let duplicated = edit(
            PresentationEditRequest {
                data: strict_deck,
                operation: PresentationEditOperation::Duplicate { slide_index: 0 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let dup_pkg = Package::open(&duplicated).unwrap();
        let dup_pres = std::str::from_utf8(dup_pkg.part(PRESENTATION_PART).unwrap()).unwrap();
        let dup_rels = std::str::from_utf8(dup_pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        assert!(!dup_pres.contains(OFFICE_RELATIONSHIPS_NS));
        assert!(!dup_rels.contains(SLIDE_RELATIONSHIP_TYPE));
        assert_no_dangling_internal_relationships(&duplicated);

        // Transitional regression check
        let transitional = build_deck(1, false, false, false, false, false);
        let trans_added = edit(
            PresentationEditRequest {
                data: transitional,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let trans_pkg = Package::open(&trans_added).unwrap();
        let trans_pres = std::str::from_utf8(trans_pkg.part(PRESENTATION_PART).unwrap()).unwrap();
        let trans_rels =
            std::str::from_utf8(trans_pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        let trans_slide2 =
            std::str::from_utf8(trans_pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(trans_pres.contains(OFFICE_RELATIONSHIPS_NS));
        assert!(!trans_pres.contains(STRICT_OFFICE_RELATIONSHIPS_NS));
        assert!(trans_rels.contains(SLIDE_RELATIONSHIP_TYPE));
        assert!(!trans_rels.contains(STRICT_SLIDE_RELATIONSHIP_TYPE));
        assert!(trans_slide2.contains(PRESENTATION_NS));
        assert!(trans_slide2.contains(DRAWING_NS));
        assert!(trans_slide2.contains(OFFICE_RELATIONSHIPS_NS));
        assert!(!trans_slide2.contains(STRICT_PRESENTATION_NS));
        assert_no_dangling_internal_relationships(&trans_added);
    }

    #[test]
    fn reuse_slides_preserves_strict_host_registration_for_slides_and_masters() {
        // Strict destination (has slideMaster1, no notesMaster) + Strict source (has slideMaster1 + notesSlide1 + notesMaster1)
        let strict_dest = build_strict_deck(true, false, true);
        let strict_source = build_strict_deck(true, true, true);
        let reused_strict = edit(
            PresentationEditRequest {
                data: strict_dest.clone(),
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "strict-source.pptx".to_owned(),
                },
            },
            Some(&strict_source),
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&reused_strict).unwrap();
        let pres_xml = std::str::from_utf8(pkg.part(PRESENTATION_PART).unwrap()).unwrap();
        let pres_rels = std::str::from_utf8(pkg.part(PRESENTATION_RELS_PART).unwrap()).unwrap();
        assert!(pres_xml.contains(STRICT_OFFICE_RELATIONSHIPS_NS));
        assert!(!pres_xml.contains(OFFICE_RELATIONSHIPS_NS));
        assert!(pres_rels.contains(STRICT_SLIDE_RELATIONSHIP_TYPE));
        assert!(pres_rels.contains(STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE));
        assert!(pres_rels.contains(STRICT_NOTES_MASTER_RELATIONSHIP_TYPE));
        assert!(!pres_rels.contains(SLIDE_RELATIONSHIP_TYPE));
        assert!(!pres_rels.contains(SLIDE_MASTER_RELATIONSHIP_TYPE));
        assert!(!pres_rels.contains(NOTES_MASTER_RELATIONSHIP_TYPE));
        assert_no_dangling_internal_relationships(&reused_strict);
    }

    #[test]
    fn reuse_slides_rejects_strict_into_transitional_without_mutating_destination() {
        let trans_dest = build_deck(1, true, false, false, false, false);
        let strict_source = build_strict_deck(true, true, true);
        let err = edit(
            PresentationEditRequest {
                data: trans_dest.clone(),
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "strict-source.pptx".to_owned(),
                },
            },
            Some(&strict_source),
        )
        .unwrap_err();
        assert_eq!(
            err.code,
            crate::error::codes::PRESENTATION_REUSE_CONFORMANCE_MISMATCH
        );
        assert!(err.message.contains("Strict OOXML"));
        assert!(err.message.contains("Transitional OOXML"));
        let details = err
            .details
            .as_ref()
            .expect("mismatch error should include structured details");
        assert_eq!(details["sourceConformance"], "strict");
        assert_eq!(details["destinationConformance"], "transitional");

        // Destination bytes remain untouched and still Transitional.
        let pkg = Package::open(&trans_dest).unwrap();
        assert_eq!(
            detect_presentation_conformance(&pkg).unwrap(),
            OoxmlConformance::Transitional
        );
        assert_eq!(slide_order(&pkg).unwrap().len(), 1);
    }

    #[test]
    fn reuse_slides_rejects_transitional_into_strict_without_mutating_destination() {
        let strict_dest = build_strict_deck(true, false, true);
        let trans_source = build_deck(1, true, true, false, true, false);
        let err = edit(
            PresentationEditRequest {
                data: strict_dest.clone(),
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "trans-source.pptx".to_owned(),
                },
            },
            Some(&trans_source),
        )
        .unwrap_err();
        assert_eq!(
            err.code,
            crate::error::codes::PRESENTATION_REUSE_CONFORMANCE_MISMATCH
        );
        assert!(err.message.contains("Transitional OOXML"));
        assert!(err.message.contains("Strict OOXML"));
        let details = err
            .details
            .as_ref()
            .expect("mismatch error should include structured details");
        assert_eq!(details["sourceConformance"], "transitional");
        assert_eq!(details["destinationConformance"], "strict");

        // Destination bytes remain untouched and still Strict.
        let pkg = Package::open(&strict_dest).unwrap();
        assert_eq!(
            detect_presentation_conformance(&pkg).unwrap(),
            OoxmlConformance::Strict
        );
        assert_eq!(slide_order(&pkg).unwrap().len(), 1);
    }
    fn section_slide_ids(xml: &[u8]) -> Vec<Vec<u32>> {
        let mut reader = NsReader::from_reader(xml);
        let mut sections: Vec<Vec<u32>> = Vec::new();
        let mut current: Option<Vec<u32>> = None;
        let mut depth = 0_usize;
        let mut section_depth: Option<usize> = None;
        loop {
            match reader.read_event().unwrap() {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    let is_start = matches!(
                        reader
                            .resolver()
                            .resolve_element(tag.name())
                            .0,
                        ResolveResult::Bound(ns) if ns.as_ref() == P14_PRESENTATION_NS.as_bytes()
                    );
                    let local = tag.local_name();
                    let local = local.as_ref();
                    let event_is_start = matches!(xml.get(reader.buffer_position() as usize - 2), Some(b) if *b != b'/');
                    if is_start && local == b"section" && event_is_start {
                        current = Some(Vec::new());
                        section_depth = Some(depth + 1);
                    } else if is_start && local == b"sldId" {
                        if let Some(list) = current.as_mut() {
                            if let Some(id) = optional_attribute_exact(tag, b"id", reader.decoder())
                                .unwrap()
                                .and_then(|v| v.parse::<u32>().ok())
                            {
                                list.push(id);
                            }
                        }
                    }
                    if event_is_start {
                        depth += 1;
                    }
                }
                Event::End(_) => {
                    if section_depth == Some(depth) {
                        if let Some(list) = current.take() {
                            sections.push(list);
                        }
                        section_depth = None;
                    }
                    depth -= 1;
                }
                Event::Eof => break,
                _ => {}
            }
        }
        sections
    }

    #[test]
    fn delete_slide_scrubs_slide_and_notes_hlinks_and_non_hlink_rids() {
        let base = build_deck(3, true, false, false, false, true);
        let mut pkg = Package::open(&base).unwrap();

        // Add cross-slide relationships from slide1 to slide2.
        let slide1_rels = modify_relationships(
            pkg.part("ppt/slides/_rels/slide1.xml.rels").unwrap(),
            &HashSet::new(),
            &HashMap::new(),
            &[
                Relationship {
                    id: "rId20".to_owned(),
                    relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
                    target: "slide2.xml".to_owned(),
                    target_mode: None,
                },
                Relationship {
                    id: "rId21".to_owned(),
                    relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
                    target: "slide2.xml".to_owned(),
                    target_mode: Some("Internal".to_owned()),
                },
            ],
        )
        .unwrap();
        pkg.set_part("ppt/slides/_rels/slide1.xml.rels".to_owned(), slide1_rels);

        // Also make slide3 reference notesSlide1.xml (mixed case) to verify notesSlide deduplication.
        let slide3_rels = modify_relationships(
            pkg.part("ppt/slides/_rels/slide3.xml.rels").unwrap(),
            &HashSet::new(),
            &HashMap::new(),
            &[Relationship {
                id: "rId25".to_owned(),
                relationship_type: format!("{OFFICE_RELATIONSHIPS_NS}/notesSlide"),
                target: "../notesSlides/NotesSlide1.xml".to_owned(),
                target_mode: None,
            }],
        )
        .unwrap();
        pkg.set_part("ppt/slides/_rels/slide3.xml.rels".to_owned(), slide3_rels);

        // Put hlinkClick, hlinkMouseOver (with child), non-hlink r:id, and surviving links in slide1.xml.
        let slide1_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Link\"><a:hlinkClick r:id=\"rId20\" action=\"ppaction://hlinksldjump\"/><a:hlinkMouseOver r:id=\"rId21\" action=\"ppaction://hlinksldjump\"><a:snd r:embed=\"rId2\"/></a:hlinkMouseOver></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:hlinkClick r:id=\"rId9\"/></a:rPr><a:t>Keep Ext</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:blipFill><a:blip r:embed=\"rId2\"/></p:blipFill></p:pic><p:extLst><p:ext uri=\"custom\"><p:customRef r:id=\"rId20\" keep=\"yes\"/></p:ext></p:extLst></p:spTree></p:cSld></p:sld>"
        );
        pkg.set_part("ppt/slides/slide1.xml".to_owned(), slide1_xml.into_bytes());

        // Add cross-slide relationship from notesSlide1 to slide2.
        let notes1_rels = modify_relationships(
            pkg.part("ppt/notesSlides/_rels/notesSlide1.xml.rels")
                .unwrap(),
            &HashSet::new(),
            &HashMap::new(),
            &[Relationship {
                id: "rId30".to_owned(),
                relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
                target: "../slides/slide2.xml".to_owned(),
                target_mode: None,
            }],
        )
        .unwrap();
        pkg.set_part(
            "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
            notes1_rels,
        );
        let notes1_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:notes xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"NotesLink\"><a:hlinkClick r:id=\"rId30\" action=\"ppaction://hlinksldjump\"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Notes 1</a:t></a:r></a:p></p:txBody></p:sp><p:extLst><p:ext uri=\"notes-custom\"><p:notesRef r:id=\"rId30\" tag=\"kept\"/></p:ext></p:extLst></p:spTree></p:cSld></p:notes>"
        );
        pkg.set_part(
            "ppt/notesSlides/notesSlide1.xml".to_owned(),
            notes1_xml.into_bytes(),
        );
        let pptx = pkg.finish().unwrap();

        let deleted = edit(
            PresentationEditRequest {
                data: pptx,
                operation: PresentationEditOperation::Delete { slide_index: 1 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after = Package::open(&deleted).unwrap();
        let after_slide1_rels =
            parse_relationships(after.part("ppt/slides/_rels/slide1.xml.rels").unwrap()).unwrap();
        assert!(!after_slide1_rels
            .iter()
            .any(|rel| rel.id == "rId20" || rel.id == "rId21"));
        assert!(after_slide1_rels.iter().any(|rel| rel.id == "rId1"));
        assert!(after_slide1_rels.iter().any(|rel| rel.id == "rId2"));
        assert!(after_slide1_rels.iter().any(|rel| rel.id == "rId3"));
        assert!(after_slide1_rels.iter().any(|rel| rel.id == "rId9"));

        let after_slide1_xml =
            String::from_utf8_lossy(after.part("ppt/slides/slide1.xml").unwrap());
        assert!(!after_slide1_xml.contains("rId20"));
        assert!(!after_slide1_xml.contains("rId21"));
        assert!(!after_slide1_xml.contains("hlinkMouseOver"));
        assert!(after_slide1_xml.contains("<p:customRef keep=\"yes\"/>"));
        assert!(after_slide1_xml.contains("<a:hlinkClick r:id=\"rId9\"/>"));
        assert!(after_slide1_xml.contains("<a:blip r:embed=\"rId2\"/>"));

        let after_notes1_rels = parse_relationships(
            after
                .part("ppt/notesSlides/_rels/notesSlide1.xml.rels")
                .unwrap(),
        )
        .unwrap();
        assert!(!after_notes1_rels.iter().any(|rel| rel.id == "rId30"));
        assert!(after_notes1_rels
            .iter()
            .any(|rel| rel.id == "rId1" && is_slide_relationship(&rel.relationship_type)));
        assert!(
            after_notes1_rels
                .iter()
                .any(|rel| rel.id == "rId2"
                    && rel.relationship_type == NOTES_MASTER_RELATIONSHIP_TYPE)
        );

        let after_notes1_xml =
            String::from_utf8_lossy(after.part("ppt/notesSlides/notesSlide1.xml").unwrap());
        assert!(!after_notes1_xml.contains("rId30"));
        assert!(!after_notes1_xml.contains("hlinkClick"));
        assert!(after_notes1_xml.contains("<p:notesRef tag=\"kept\"/>"));
        assert!(after_notes1_xml.contains("Notes 1"));

        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn scrub_relationship_references_handles_strict_and_custom_prefixes() {
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><pres:sld xmlns:d=\"{STRICT_DRAWING_NS}\" xmlns:rel=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:pres=\"{STRICT_PRESENTATION_NS}\"><pres:cSld><pres:spTree><pres:sp><pres:nvSpPr><pres:cNvPr id=\"2\" name=\"Strict\"><d:hlinkClick rel:id=\"rId7\" action=\"ppaction://hlinksldjump\"/><d:hlinkMouseOver rel:id=\"rId8\"><d:extLst/></d:hlinkMouseOver><d:hlinkClick rel:id=\"rId9\"/></pres:cNvPr></pres:nvSpPr><pres:custom rel:id=\"rId7\" keep=\"1\"/></pres:sp></pres:spTree></pres:cSld></pres:sld>"
        );
        let remove = HashSet::from(["rId7".to_owned(), "rId8".to_owned()]);
        let scrubbed = scrub_relationship_references(xml.as_bytes(), &remove).unwrap();
        let scrubbed_str = String::from_utf8_lossy(&scrubbed);
        assert!(!scrubbed_str.contains("rId7"));
        assert!(!scrubbed_str.contains("rId8"));
        assert!(!scrubbed_str.contains("hlinkMouseOver"));
        assert!(scrubbed_str.contains("<d:hlinkClick rel:id=\"rId9\"/>"));
        assert!(scrubbed_str.contains("<pres:custom keep=\"1\"/>"));

        // When no IDs match, original bytes are returned untouched.
        let untouched =
            scrub_relationship_references(xml.as_bytes(), &HashSet::from(["rId99".to_owned()]))
                .unwrap();
        assert_eq!(untouched, xml.as_bytes());
    }

    #[test]
    fn register_slide_operations_sync_p14_section_lst_single_and_multi_section() {
        let with_sections = |slide_count: usize, sections_xml: &str| -> Vec<u8> {
            let base = build_deck(slide_count, false, false, false, false, false);
            let mut pkg = Package::open(&base).unwrap();
            let mut sld_ids = String::new();
            for idx in 1..=slide_count {
                sld_ids.push_str(&format!(
                    "<p:sldId id=\"{}\" r:id=\"rId{idx}\"/>",
                    255 + idx
                ));
            }
            let pres_xml = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst>{sld_ids}</p:sldIdLst><p:extLst><p:ext uri=\"{{521415D9-36F7-43E2-AB2F-B90AF26B5E84}}\"><p14:sectionLst xmlns:p14=\"{P14_PRESENTATION_NS}\">{sections_xml}</p14:sectionLst></p:ext></p:extLst></p:presentation>"
            );
            pkg.set_part(PRESENTATION_PART.to_owned(), pres_xml.into_bytes());
            pkg.finish().unwrap()
        };

        // 1. Single-section deck: Add after slide 0 inserts 258 between 256 and 257.
        let single_deck = with_sections(
            2,
            "<p14:section name=\"Section 1\" id=\"{11111111-1111-1111-1111-111111111111}\"><p14:sldIdLst><p14:sldId id=\"256\"/><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section>",
        );
        let added_single = edit(
            PresentationEditRequest {
                data: single_deck,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&added_single).unwrap();
        assert_eq!(
            section_slide_ids(pkg.part(PRESENTATION_PART).unwrap()),
            vec![vec![256, 258, 257]]
        );
        assert_no_dangling_internal_relationships(&added_single);

        // 2. Multi-section deck: Section 1 = [256, 257], Section 2 = [258, 259].
        let multi_deck = with_sections(
            4,
            "<p14:section name=\"Sec 1\" id=\"{11111111-1111-1111-1111-111111111111}\"><p14:sldIdLst><p14:sldId id=\"256\"/><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section><p14:section name=\"Sec 2\" id=\"{22222222-2222-2222-2222-222222222222}\"><p14:sldIdLst><p14:sldId id=\"258\"/><p14:sldId id=\"259\"/></p14:sldIdLst></p14:section>",
        );

        // Add after index 0 -> Section 1 gets 260 after 256.
        let added_multi = edit(
            PresentationEditRequest {
                data: multi_deck.clone(),
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&added_multi).unwrap();
        assert_eq!(
            section_slide_ids(pkg.part(PRESENTATION_PART).unwrap()),
            vec![vec![256, 260, 257], vec![258, 259]]
        );

        // Duplicate index 2 (slide 258) -> Section 2 gets 260 after 258.
        let duplicated = edit(
            PresentationEditRequest {
                data: multi_deck.clone(),
                operation: PresentationEditOperation::Duplicate { slide_index: 2 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&duplicated).unwrap();
        assert_eq!(
            section_slide_ids(pkg.part(PRESENTATION_PART).unwrap()),
            vec![vec![256, 257], vec![258, 260, 259]]
        );

        // ImportOutline after index 1 (slide 257) -> Section 1 gets [260, 261] in order after 257.
        let outlined = edit(
            PresentationEditRequest {
                data: multi_deck.clone(),
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 1,
                    slides: vec![
                        PresentationSlideText {
                            title: "O1".to_owned(),
                            body: "B1".to_owned(),
                            notes: String::new(),
                        },
                        PresentationSlideText {
                            title: "O2".to_owned(),
                            body: "B2".to_owned(),
                            notes: String::new(),
                        },
                    ],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&outlined).unwrap();
        assert_eq!(
            section_slide_ids(pkg.part(PRESENTATION_PART).unwrap()),
            vec![vec![256, 257, 260, 261], vec![258, 259]]
        );

        // ReuseSlides after index 0 (slide 256) importing 2 slides -> Section 1 gets [260, 261] between 256 and 257.
        let source = build_deck(2, false, false, false, false, false);
        let reused = edit(
            PresentationEditRequest {
                data: multi_deck,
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
        assert_eq!(
            section_slide_ids(pkg.part(PRESENTATION_PART).unwrap()),
            vec![vec![256, 260, 261, 257], vec![258, 259]]
        );
        assert_no_dangling_internal_relationships(&reused);
    }

    #[test]
    fn sync_section_list_on_insert_handles_custom_prefix_self_closing_and_fallbacks() {
        // 1. Custom prefix and after-anchor match.
        let custom_prefix_xml = format!(
            "<p:presentation xmlns:p=\"{PRESENTATION_NS}\"><p:extLst><p:ext uri=\"sec\"><sec:sectionLst xmlns:sec=\"{P14_PRESENTATION_NS}\"><sec:section name=\"S1\" id=\"{{1}}\"><sec:sldIdLst><sec:sldId id=\"256\"/></sec:sldIdLst></sec:section></sec:sectionLst></p:ext></p:extLst></p:presentation>"
        );
        let updated =
            sync_section_list_on_insert(custom_prefix_xml.as_bytes(), 258, Some(256), None, false)
                .unwrap();
        let updated_str = String::from_utf8_lossy(&updated);
        assert!(updated_str.contains("<sec:sldId id=\"256\"/><sec:sldId id=\"258\"/>"));

        // 2. Self-closing <p14:sldIdLst/> expansion on fallback append.
        let empty_section_xml = format!(
            "<p:presentation xmlns:p=\"{PRESENTATION_NS}\"><p:extLst><p:ext uri=\"sec\"><p14:sectionLst xmlns:p14=\"{P14_PRESENTATION_NS}\"><p14:section name=\"Empty\" id=\"{{1}}\"><p14:sldIdLst/></p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>"
        );
        let expanded =
            sync_section_list_on_insert(empty_section_xml.as_bytes(), 258, Some(999), None, false)
                .unwrap();
        let expanded_str = String::from_utf8_lossy(&expanded);
        assert!(expanded_str.contains("<p14:sldIdLst><p14:sldId id=\"258\"/></p14:sldIdLst>"));

        // 3. after = None inserts before next slide ID (before_slide_id).
        let two_sections_xml = format!(
            "<p:presentation xmlns:p=\"{PRESENTATION_NS}\"><p:extLst><p:ext uri=\"sec\"><p14:sectionLst xmlns:p14=\"{P14_PRESENTATION_NS}\"><p14:section name=\"S1\" id=\"{{1}}\"><p14:sldIdLst><p14:sldId id=\"256\"/></p14:sldIdLst></p14:section><p14:section name=\"S2\" id=\"{{2}}\"><p14:sldIdLst><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst></p:presentation>"
        );
        let before_first =
            sync_section_list_on_insert(two_sections_xml.as_bytes(), 260, None, Some(256), true)
                .unwrap();
        assert_eq!(
            section_slide_ids(&before_first),
            vec![vec![260, 256], vec![257]]
        );

        // 4. after = None with absent anchor falls back to prepending to the first section.
        let prepend_fallback =
            sync_section_list_on_insert(two_sections_xml.as_bytes(), 260, None, Some(999), true)
                .unwrap();
        assert_eq!(
            section_slide_ids(&prepend_fallback),
            vec![vec![260, 256], vec![257]]
        );

        // 5. after = Some(...) with absent anchor falls back to appending to the last section.
        let append_fallback =
            sync_section_list_on_insert(two_sections_xml.as_bytes(), 260, Some(999), None, false)
                .unwrap();
        assert_eq!(
            section_slide_ids(&append_fallback),
            vec![vec![256], vec![257, 260]]
        );

        // 6. No <p14:sectionLst> leaves XML unchanged.
        let no_sections = format!(
            "<p:presentation xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\"/></p:sldIdLst></p:presentation>"
        );
        let untouched =
            sync_section_list_on_insert(no_sections.as_bytes(), 258, Some(256), None, false)
                .unwrap();
        assert_eq!(untouched, no_sections.as_bytes());
    }
    #[test]
    fn duplicate_deep_clones_exclusive_part_graphs_and_keeps_shared_assets_shared() {
        const CHART_CT: &str = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml";
        const XLSX_CT: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        const DIAGRAM_DATA_CT: &str =
            "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml";
        const DIAGRAM_LAYOUT_CT: &str =
            "application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml";
        const DIAGRAM_DRAWING_CT: &str = "application/vnd.ms-office.drawingml.diagramDrawing+xml";
        const OLE_CT: &str = "application/vnd.openxmlformats-officedocument.oleObject";
        const VML_CT: &str = "application/vnd.openxmlformats-officedocument.vmlDrawing";

        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Default Extension=\"bin\" ContentType=\"application/octet-stream\"/>\
<Default Extension=\"xlsx\" ContentType=\"{XLSX_CT}\"/>\
<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\
<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>\
<Override PartName=\"/ppt/charts/chart1.xml\" ContentType=\"{CHART_CT}\"/>\
<Override PartName=\"/ppt/diagrams/data1.xml\" ContentType=\"{DIAGRAM_DATA_CT}\"/>\
<Override PartName=\"/ppt/diagrams/layout1.xml\" ContentType=\"{DIAGRAM_LAYOUT_CT}\"/>\
<Override PartName=\"/ppt/diagrams/drawing1.xml\" ContentType=\"{DIAGRAM_DRAWING_CT}\"/>\
<Override PartName=\"/ppt/embeddings/oleObject1.bin\" ContentType=\"{OLE_CT}\"/>\
<Override PartName=\"/ppt/drawings/vmlDrawing1.vml\" ContentType=\"{VML_CT}\"/>\
</Types>"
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
            "ppt/slides/slide1.xml".to_owned(),
            simple_slide_xml("Rich Slide"),
        );
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.bin\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/chart\" Target=\"../charts/chart1.xml\"/>\
<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/diagramData\" Target=\"../diagrams/data1.xml\"/>\
<Relationship Id=\"rId5\" Type=\"{OFFICE_RELATIONSHIPS_NS}/diagramLayout\" Target=\"../diagrams/layout1.xml\"/>\
<Relationship Id=\"rId6\" Type=\"{OFFICE_RELATIONSHIPS_NS}/oleObject\" Target=\"../embeddings/oleObject1.bin\"/>\
<Relationship Id=\"rId7\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"../drawings/vmlDrawing1.vml\"/>\
</Relationships>"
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
            "ppt/media/image1.bin".to_owned(),
            b"shared-image-bytes".to_vec(),
        );
        entries.insert(
            "ppt/charts/chart1.xml".to_owned(),
            b"<c:chartSpace xmlns:c=\"http://schemas.openxmlformats.org/drawingml/2006/chart\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/charts/_rels/chart1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/package\" Target=\"../embeddings/Microsoft_Excel_Worksheet1.xlsx\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.bin\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/hyperlink\" Target=\"https://example.invalid/chart\" TargetMode=\"External\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx".to_owned(),
            b"embedded-xlsx-bytes".to_vec(),
        );
        entries.insert(
            "ppt/diagrams/data1.xml".to_owned(),
            b"<dgm:dataModel xmlns:dgm=\"http://schemas.openxmlformats.org/drawingml/2006/diagram\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/diagrams/_rels/data1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"http://schemas.microsoft.com/office/2007/relationships/diagramDrawing\" Target=\"drawing1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.bin\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/diagrams/layout1.xml".to_owned(),
            b"<dgm:layoutDef xmlns:dgm=\"http://schemas.openxmlformats.org/drawingml/2006/diagram\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/diagrams/drawing1.xml".to_owned(),
            b"<dsp:drawing xmlns:dsp=\"http://schemas.microsoft.com/office/drawing/2008/diagram\"/>"
                .to_vec(),
        );
        // Add a cycle back from drawing1 -> data1 to verify cycle termination.
        entries.insert(
            "ppt/diagrams/_rels/drawing1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/diagramData\" Target=\"data1.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/embeddings/oleObject1.bin".to_owned(),
            b"ole-object-bytes".to_vec(),
        );
        entries.insert(
            "ppt/drawings/vmlDrawing1.vml".to_owned(),
            b"<xml/>".to_vec(),
        );

        let deck = zip_entries(entries);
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

        let slide2_rels =
            parse_relationships(pkg.part(&relationships_part_name(&slides[1])).unwrap()).unwrap();
        let target_for = |rels: &[Relationship], owner: &str, suffix: &str| -> String {
            let rel = rels
                .iter()
                .find(|r| r.relationship_type.ends_with(suffix))
                .unwrap_or_else(|| panic!("missing relationship {suffix}"));
            resolve_relationship_target(owner, &rel.target).unwrap()
        };

        // Shared targets must stay shared.
        assert_eq!(
            target_for(&slide2_rels, &slides[1], "/slideLayout"),
            "ppt/slideLayouts/slideLayout1.xml"
        );
        assert_eq!(
            target_for(&slide2_rels, &slides[1], "/image"),
            "ppt/media/image1.bin"
        );

        // Exclusive targets must be deep-cloned to distinct paths.
        let cloned_chart = target_for(&slide2_rels, &slides[1], "/chart");
        assert_ne!(cloned_chart, "ppt/charts/chart1.xml");
        assert!(pkg.contains(&cloned_chart));

        let cloned_diagram_data = target_for(&slide2_rels, &slides[1], "/diagramData");
        assert_ne!(cloned_diagram_data, "ppt/diagrams/data1.xml");
        assert!(pkg.contains(&cloned_diagram_data));

        let cloned_diagram_layout = target_for(&slide2_rels, &slides[1], "/diagramLayout");
        assert_ne!(cloned_diagram_layout, "ppt/diagrams/layout1.xml");
        assert!(pkg.contains(&cloned_diagram_layout));

        let cloned_ole = target_for(&slide2_rels, &slides[1], "/oleObject");
        assert_ne!(cloned_ole, "ppt/embeddings/oleObject1.bin");
        assert!(pkg.contains(&cloned_ole));

        let cloned_vml = target_for(&slide2_rels, &slides[1], "/vmlDrawing");
        assert_ne!(cloned_vml, "ppt/drawings/vmlDrawing1.vml");
        assert!(pkg.contains(&cloned_vml));

        // Chart child workbook must be cloned, while chart's shared image stays shared.
        let cloned_chart_rels =
            parse_relationships(pkg.part(&relationships_part_name(&cloned_chart)).unwrap())
                .unwrap();
        let cloned_xlsx = target_for(&cloned_chart_rels, &cloned_chart, "/package");
        assert_ne!(
            cloned_xlsx,
            "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx"
        );
        assert_eq!(pkg.part(&cloned_xlsx).unwrap(), b"embedded-xlsx-bytes");
        assert_eq!(
            target_for(&cloned_chart_rels, &cloned_chart, "/image"),
            "ppt/media/image1.bin"
        );

        // Diagram child drawing must be cloned and its cycle backlink must point to cloned data.
        let cloned_data_rels = parse_relationships(
            pkg.part(&relationships_part_name(&cloned_diagram_data))
                .unwrap(),
        )
        .unwrap();
        let cloned_drawing = target_for(&cloned_data_rels, &cloned_diagram_data, "/diagramDrawing");
        assert_ne!(cloned_drawing, "ppt/diagrams/drawing1.xml");
        assert_eq!(
            target_for(&cloned_data_rels, &cloned_diagram_data, "/image"),
            "ppt/media/image1.bin"
        );
        let cloned_drawing_rels =
            parse_relationships(pkg.part(&relationships_part_name(&cloned_drawing)).unwrap())
                .unwrap();
        assert_eq!(
            target_for(&cloned_drawing_rels, &cloned_drawing, "/diagramData"),
            cloned_diagram_data
        );

        // [Content_Types].xml must register overrides for all cloned parts.
        let content_types = parse_content_types(pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert_eq!(
            content_types
                .overrides
                .get(&cloned_chart)
                .map(String::as_str),
            Some(CHART_CT)
        );
        assert_eq!(
            content_types
                .overrides
                .get(&cloned_xlsx)
                .map(String::as_str),
            Some(XLSX_CT)
        );
        assert_eq!(
            content_types
                .overrides
                .get(&cloned_diagram_data)
                .map(String::as_str),
            Some(DIAGRAM_DATA_CT)
        );
        assert_eq!(
            content_types
                .overrides
                .get(&cloned_diagram_layout)
                .map(String::as_str),
            Some(DIAGRAM_LAYOUT_CT)
        );
        assert_eq!(
            content_types
                .overrides
                .get(&cloned_drawing)
                .map(String::as_str),
            Some(DIAGRAM_DRAWING_CT)
        );
        assert_eq!(
            content_types.overrides.get(&cloned_ole).map(String::as_str),
            Some(OLE_CT)
        );
        assert_eq!(
            content_types.overrides.get(&cloned_vml).map(String::as_str),
            Some(VML_CT)
        );

        assert_no_dangling_internal_relationships(&duplicated);
    }

    fn extract_presentation_master_ids(xml: &[u8]) -> Vec<u32> {
        let mut reader = NsReader::from_reader(xml);
        let mut ids = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    if tag.local_name().as_ref() == b"sldMasterId" {
                        if let Some(id) =
                            optional_attribute_exact(tag, b"id", reader.decoder()).unwrap()
                        {
                            ids.push(id.parse::<u32>().unwrap());
                        }
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        ids
    }

    fn extract_slide_master_layout_ids(xml: &[u8]) -> Vec<u32> {
        let mut reader = NsReader::from_reader(xml);
        let mut ids = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    if tag.local_name().as_ref() == b"sldLayoutId" {
                        if let Some(id) =
                            optional_attribute_exact(tag, b"id", reader.decoder()).unwrap()
                        {
                            ids.push(id.parse::<u32>().unwrap());
                        }
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        ids
    }

    fn extract_comment_author_ids(xml: &[u8]) -> Vec<u32> {
        let mut reader = NsReader::from_reader(xml);
        let mut ids = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    if tag.local_name().as_ref() == b"cm" {
                        if let Some(id) =
                            optional_attribute_exact(tag, b"authorId", reader.decoder()).unwrap()
                        {
                            ids.push(id.parse::<u32>().unwrap());
                        }
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        ids
    }

    fn build_deck_with_master_and_comments(
        slide_count: usize,
        master_id: u32,
        layout_ids: &[u32],
        slide_comments: &[Option<&str>],
        comment_authors: Option<(&str, &str)>,
    ) -> Vec<u8> {
        let mut entries = BTreeMap::new();
        let mut overrides = String::new();
        let mut pres_rels = String::new();
        let mut sld_ids = String::new();

        overrides.push_str(&format!(
            "<Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"{SLIDE_MASTER_CONTENT_TYPE}\"/>"
        ));
        pres_rels.push_str(&format!(
            "<Relationship Id=\"rId50\" Type=\"{SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"slideMasters/slideMaster1.xml\"/>"
        ));

        let mut master_rels = String::new();
        let mut master_layout_id_entries = String::new();
        for (i, layout_id) in layout_ids.iter().enumerate() {
            let layout_num = i + 1;
            let layout_path = format!("ppt/slideLayouts/slideLayout{layout_num}.xml");
            overrides.push_str(&format!(
                "<Override PartName=\"/{layout_path}\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>"
            ));
            master_rels.push_str(&format!(
                "<Relationship Id=\"rId{layout_num}\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout{layout_num}.xml\"/>"
            ));
            master_layout_id_entries.push_str(&format!(
                "<p:sldLayoutId id=\"{layout_id}\" r:id=\"rId{layout_num}\"/>"
            ));
            entries.insert(
                layout_path,
                format!(
                    "<p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
                )
                .into_bytes(),
            );
            entries.insert(
                format!("ppt/slideLayouts/_rels/slideLayout{layout_num}.xml.rels"),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
        }
        entries.insert(
            "ppt/slideMasters/slideMaster1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld><p:sldLayoutIdLst>{master_layout_id_entries}</p:sldLayoutIdLst></p:sldMaster>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideMasters/_rels/slideMaster1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{master_rels}</Relationships>"
            )
            .into_bytes(),
        );

        for idx in 1..=slide_count {
            overrides.push_str(&format!(
                "<Override PartName=\"/ppt/slides/slide{idx}.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>"
            ));
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId{idx}\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide{idx}.xml\"/>"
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
                "<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>"
            );
            if let Some(Some(comment_xml)) = slide_comments.get(idx - 1) {
                let comment_path = format!("ppt/comments/comment{idx}.xml");
                overrides.push_str(&format!(
                    "<Override PartName=\"/{comment_path}\" ContentType=\"{COMMENTS_CT}\"/>"
                ));
                slide_rels.push_str(&format!(
                    "<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/comments\" Target=\"../comments/comment{idx}.xml\"/>"
                ));
                entries.insert(comment_path, comment_xml.as_bytes().to_vec());
            }
            entries.insert(
                format!("ppt/slides/_rels/slide{idx}.xml.rels"),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{slide_rels}</Relationships>"
                )
                .into_bytes(),
            );
        }

        if let Some((authors_path, authors_xml)) = comment_authors {
            let rel_target = relative_target(PRESENTATION_PART, authors_path).unwrap();
            overrides.push_str(&format!(
                "<Override PartName=\"/{authors_path}\" ContentType=\"{COMMENT_AUTHORS_CONTENT_TYPE}\"/>"
            ));
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId70\" Type=\"{OFFICE_RELATIONSHIPS_NS}/commentAuthors\" Target=\"{rel_target}\"/>"
            ));
            entries.insert(authors_path.to_owned(), authors_xml.as_bytes().to_vec());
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldMasterIdLst><p:sldMasterId id=\"{master_id}\" r:id=\"rId50\"/></p:sldMasterIdLst><p:sldIdLst>{sld_ids}</p:sldIdLst></p:presentation>"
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

        zip_entries(entries)
    }

    #[test]
    fn reuse_slides_remaps_colliding_slide_layout_and_master_ids() {
        let destination = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649, 2_147_483_650],
            &[],
            None,
        );
        let source = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649, 2_147_483_650],
            &[],
            None,
        );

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
        let master_ids = extract_presentation_master_ids(pkg.part(PRESENTATION_PART).unwrap());
        assert_eq!(master_ids.len(), 2);

        let orig_layout_ids =
            extract_slide_master_layout_ids(pkg.part("ppt/slideMasters/slideMaster1.xml").unwrap());
        assert_eq!(
            orig_layout_ids,
            vec![2_147_483_649, 2_147_483_650],
            "existing destination layout IDs must remain unchanged"
        );

        let imported_layout_ids = extract_slide_master_layout_ids(
            pkg.part("ppt/slideMasters/slideMaster1_wae1.xml").unwrap(),
        );
        assert_eq!(imported_layout_ids.len(), 2);

        let mut all_ids = Vec::new();
        all_ids.extend(&master_ids);
        all_ids.extend(&orig_layout_ids);
        all_ids.extend(&imported_layout_ids);
        let unique: HashSet<u32> = all_ids.iter().copied().collect();
        assert_eq!(
            unique.len(),
            all_ids.len(),
            "all sldMasterId and sldLayoutId values must be globally unique: {all_ids:?}"
        );
        assert!(
            all_ids.iter().all(|id| *id >= MIN_SLIDE_MASTER_ID),
            "all master and layout IDs must be >= {MIN_SLIDE_MASTER_ID}: {all_ids:?}"
        );
        assert_no_dangling_internal_relationships(&reused);
    }

    #[test]
    fn reuse_slides_copies_comment_authors_when_missing_in_destination() {
        let destination =
            build_deck_with_master_and_comments(1, 2_147_483_648, &[2_147_483_649], &[], None);
        let comment_xml = format!(
            "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Note</p:text></p:cm></p:cmLst>"
        );
        let authors_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"Alice\" initials=\"A\" lastIdx=\"1\" clrIdx=\"0\"/></p:cmAuthorLst>"
        );
        let source = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649],
            &[Some(comment_xml.as_str())],
            Some(("ppt/CustomAuthors.XML", authors_xml.as_str())),
        );

        let reused = edit(
            PresentationEditRequest {
                data: destination.clone(),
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
        let (dest_authors_path, _) = find_presentation_comment_authors(&pkg)
            .unwrap()
            .expect("commentAuthors part must be copied and linked from presentation.xml.rels");
        let authors = parse_comment_authors(pkg.part(&dest_authors_path).unwrap()).unwrap();
        assert_eq!(authors.len(), 1);
        assert_eq!(authors[0].id, 0);
        assert_eq!(authors[0].name, "Alice");
        assert_eq!(authors[0].initials, "A");

        let content_types = parse_content_types(pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert_eq!(
            content_types.for_part(&dest_authors_path),
            Some(COMMENT_AUTHORS_CONTENT_TYPE)
        );
        let copied_comment_ids =
            extract_comment_author_ids(pkg.part("ppt/comments/comment1.xml").unwrap());
        assert_eq!(copied_comment_ids, vec![0]);
        assert_no_dangling_internal_relationships(&reused);

        // Source deck with comments but no commentAuthors.xml must succeed without failing.
        let source_without_authors = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649],
            &[Some(comment_xml.as_str())],
            None,
        );
        let reused_no_authors = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source_no_authors.pptx".to_owned(),
                },
            },
            Some(&source_without_authors),
        )
        .unwrap()
        .data
        .unwrap();
        let pkg_no_authors = Package::open(&reused_no_authors).unwrap();
        assert!(find_presentation_comment_authors(&pkg_no_authors)
            .unwrap()
            .is_none());
        assert!(pkg_no_authors.contains("ppt/comments/comment1.xml"));
        assert_no_dangling_internal_relationships(&reused_no_authors);
    }

    #[test]
    fn reuse_slides_merges_comment_authors_and_remaps_colliding_author_ids() {
        let dest_comment = format!(
            "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Dest</p:text></p:cm></p:cmLst>"
        );
        let dest_authors = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"Alice\" initials=\"A\" lastIdx=\"1\" clrIdx=\"0\"/><p:cmAuthor id=\"1\" name=\"Bob\" initials=\"B\" lastIdx=\"2\" clrIdx=\"1\"/></p:cmAuthorLst>"
        );
        let destination = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649],
            &[Some(dest_comment.as_str())],
            Some(("ppt/commentAuthors.xml", dest_authors.as_str())),
        );

        let src_comment = format!(
            "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>From Carol</p:text></p:cm><p:cm authorId=\"1\" idx=\"4\"><p:text>From Alice</p:text></p:cm></p:cmLst>"
        );
        let src_authors = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"Carol\" initials=\"C\" lastIdx=\"1\" clrIdx=\"0\"/><p:cmAuthor id=\"1\" name=\"Alice\" initials=\"A\" lastIdx=\"4\" clrIdx=\"1\"/></p:cmAuthorLst>"
        );
        let source = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649],
            &[Some(src_comment.as_str())],
            Some(("ppt/commentAuthors.xml", src_authors.as_str())),
        );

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
        let authors = parse_comment_authors(pkg.part("ppt/commentAuthors.xml").unwrap()).unwrap();
        assert_eq!(authors.len(), 3);
        let alice = authors.iter().find(|a| a.name == "Alice").unwrap();
        let bob = authors.iter().find(|a| a.name == "Bob").unwrap();
        let carol = authors.iter().find(|a| a.name == "Carol").unwrap();
        assert_eq!(alice.id, 0);
        assert_eq!(alice.last_idx, 4);
        assert_eq!(bob.id, 1);
        assert_eq!(bob.last_idx, 2);
        assert_eq!(carol.id, 2);
        assert_eq!(carol.clr_idx, 2);
        assert_eq!(carol.last_idx, 1);

        // Destination's own comment must stay untouched; imported comment must be remapped.
        assert_eq!(
            extract_comment_author_ids(pkg.part("ppt/comments/comment1.xml").unwrap()),
            vec![0]
        );
        assert_eq!(
            extract_comment_author_ids(pkg.part("ppt/comments/comment1_wae1.xml").unwrap()),
            vec![2, 0]
        );
        assert_no_dangling_internal_relationships(&reused);

        // Destination with self-closing <p:cmAuthorLst/> must also merge cleanly.
        let empty_dest_authors = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"/>"
        );
        let dest_self_closing = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649],
            &[],
            Some(("ppt/commentAuthors.xml", empty_dest_authors.as_str())),
        );
        let reused_self_closing = edit(
            PresentationEditRequest {
                data: dest_self_closing,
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
        let pkg_sc = Package::open(&reused_self_closing).unwrap();
        let sc_authors =
            parse_comment_authors(pkg_sc.part("ppt/commentAuthors.xml").unwrap()).unwrap();
        assert_eq!(sc_authors.len(), 2);
        assert_eq!(
            extract_comment_author_ids(pkg_sc.part("ppt/comments/comment1.xml").unwrap()),
            vec![0, 1]
        );
        assert_no_dangling_internal_relationships(&reused_self_closing);
    }

    #[test]
    fn reuse_slides_multi_slide_shares_remapped_master_and_merges_comment_authors_once() {
        let dest_authors = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"Alice\" initials=\"A\" lastIdx=\"1\" clrIdx=\"0\"/></p:cmAuthorLst>"
        );
        let destination = build_deck_with_master_and_comments(
            1,
            2_147_483_648,
            &[2_147_483_649],
            &[],
            Some(("ppt/commentAuthors.xml", dest_authors.as_str())),
        );

        let src_comment1 = format!(
            "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Slide 1</p:text></p:cm></p:cmLst>"
        );
        let src_comment2 = format!(
            "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"2\"><p:text>Slide 2</p:text></p:cm></p:cmLst>"
        );
        let src_authors = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:cmAuthorLst xmlns:p=\"{PRESENTATION_NS}\"><p:cmAuthor id=\"0\" name=\"Bob\" initials=\"B\" lastIdx=\"2\" clrIdx=\"0\"/></p:cmAuthorLst>"
        );
        let source = build_deck_with_master_and_comments(
            2,
            2_147_483_648,
            &[2_147_483_649],
            &[Some(src_comment1.as_str()), Some(src_comment2.as_str())],
            Some(("ppt/commentAuthors.xml", src_authors.as_str())),
        );

        let reused = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "multi.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        assert_eq!(slide_order(&pkg).unwrap().len(), 3);

        // Only one imported slide master should be registered and shared by both imported slides.
        let master_ids = extract_presentation_master_ids(pkg.part(PRESENTATION_PART).unwrap());
        assert_eq!(master_ids.len(), 2);
        assert!(pkg.contains("ppt/slideMasters/slideMaster1_wae1.xml"));
        assert!(!pkg.contains("ppt/slideMasters/slideMaster1_wae2.xml"));

        let mut all_ids = Vec::new();
        all_ids.extend(&master_ids);
        all_ids.extend(extract_slide_master_layout_ids(
            pkg.part("ppt/slideMasters/slideMaster1.xml").unwrap(),
        ));
        all_ids.extend(extract_slide_master_layout_ids(
            pkg.part("ppt/slideMasters/slideMaster1_wae1.xml").unwrap(),
        ));
        let unique: HashSet<u32> = all_ids.iter().copied().collect();
        assert_eq!(unique.len(), all_ids.len());

        // Comment authors merged once: Alice (id=0) and Bob (id=1), no duplicates.
        let authors = parse_comment_authors(pkg.part("ppt/commentAuthors.xml").unwrap()).unwrap();
        assert_eq!(authors.len(), 2);
        let bob = authors.iter().find(|a| a.name == "Bob").unwrap();
        assert_eq!(bob.id, 1);
        assert_eq!(bob.clr_idx, 1);

        // Both copied comment parts must reference Bob's remapped id (1).
        assert_eq!(
            extract_comment_author_ids(pkg.part("ppt/comments/comment1.xml").unwrap()),
            vec![1]
        );
        assert_eq!(
            extract_comment_author_ids(pkg.part("ppt/comments/comment2.xml").unwrap()),
            vec![1]
        );
        assert_no_dangling_internal_relationships(&reused);
    }

    fn build_deck_with_layouts(
        sld_sz_cx: u32,
        sld_sz_cy: u32,
        layouts: &[(&str, &str)],
        anchor_layout_name: &str,
        slide1_xml: Option<&str>,
        strict: bool,
    ) -> Vec<u8> {
        let p_ns = if strict {
            STRICT_PRESENTATION_NS
        } else {
            PRESENTATION_NS
        };
        let a_ns = if strict {
            STRICT_DRAWING_NS
        } else {
            DRAWING_NS
        };
        let r_ns = if strict {
            STRICT_OFFICE_RELATIONSHIPS_NS
        } else {
            OFFICE_RELATIONSHIPS_NS
        };
        let slide_rel_type = if strict {
            STRICT_SLIDE_RELATIONSHIP_TYPE
        } else {
            SLIDE_RELATIONSHIP_TYPE
        };
        let master_rel_type = if strict {
            STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE
        } else {
            SLIDE_MASTER_RELATIONSHIP_TYPE
        };
        let conformance_attr = if strict {
            " conformance=\"strict\""
        } else {
            ""
        };

        let mut entries = BTreeMap::new();
        let mut overrides = String::new();
        let mut master_rels = String::new();
        let mut master_layout_ids = String::new();

        overrides.push_str(&format!(
            "<Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"{SLIDE_MASTER_CONTENT_TYPE}\"/>"
        ));
        for (index, (layout_name, layout_xml)) in layouts.iter().enumerate() {
            let num = index + 1;
            let layout_path = format!("ppt/slideLayouts/{layout_name}");
            overrides.push_str(&format!(
                "<Override PartName=\"/{layout_path}\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>"
            ));
            master_rels.push_str(&format!(
                "<Relationship Id=\"rId{num}\" Type=\"{r_ns}/slideLayout\" Target=\"../slideLayouts/{layout_name}\"/>"
            ));
            master_layout_ids.push_str(&format!(
                "<p:sldLayoutId id=\"{}\" r:id=\"rId{num}\"/>",
                2_147_483_649_u32 + index as u32
            ));
            entries.insert(layout_path, layout_xml.as_bytes().to_vec());
            entries.insert(
                format!("ppt/slideLayouts/_rels/{layout_name}.rels"),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{master_rel_type}\" Target=\"../slideMasters/slideMaster1.xml\"/></Relationships>"
                )
                .into_bytes(),
            );
        }

        entries.insert(
            "ppt/slideMasters/slideMaster1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{a_ns}\" xmlns:r=\"{r_ns}\" xmlns:p=\"{p_ns}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:sldLayoutIdLst>{master_layout_ids}</p:sldLayoutIdLst></p:sldMaster>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slideMasters/_rels/slideMaster1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{master_rels}</Relationships>"
            )
            .into_bytes(),
        );

        let default_slide1 = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{a_ns}\" xmlns:r=\"{r_ns}\" xmlns:p=\"{p_ns}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"ctrTitle\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Cover</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
        );
        entries.insert(
            "ppt/slides/slide1.xml".to_owned(),
            slide1_xml.unwrap_or(&default_slide1).as_bytes().to_vec(),
        );
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{r_ns}/slideLayout\" Target=\"../slideLayouts/{anchor_layout_name}\"/></Relationships>"
            )
            .into_bytes(),
        );

        let office_doc_rel = if strict {
            STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE
        } else {
            OFFICE_DOCUMENT_RELATIONSHIP_TYPE
        };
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{office_doc_rel}\" Target=\"ppt/presentation.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{a_ns}\" xmlns:r=\"{r_ns}\" xmlns:p=\"{p_ns}\"{conformance_attr}><p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId50\"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst><p:sldSz cx=\"{sld_sz_cx}\" cy=\"{sld_sz_cy}\"/></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{slide_rel_type}\" Target=\"slides/slide1.xml\"/><Relationship Id=\"rId50\" Type=\"{master_rel_type}\" Target=\"slideMasters/slideMaster1.xml\"/></Relationships>"
            )
            .into_bytes(),
        );
        zip_entries(entries)
    }

    #[test]
    fn widescreen_cover_add_and_import_outline_prefer_content_layout_with_inheriting_placeholders()
    {
        let cover_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\" type=\"title\"><p:cSld name=\"Title Slide\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title 1\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"ctrTitle\"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"609600\" y=\"1800000\"/><a:ext cx=\"10972800\" cy=\"1400000\"/></a:xfrm></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Subtitle 2\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"subTitle\" idx=\"1\"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"609600\" y=\"3400000\"/><a:ext cx=\"10972800\" cy=\"1000000\"/></a:xfrm></p:spPr></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let content_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\" type=\"obj\"><p:cSld name=\"Title and Content\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title 1\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"609600\" y=\"365125\"/><a:ext cx=\"10972800\" cy=\"1143000\"/></a:xfrm></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Content Placeholder 2\"/><p:cNvSpPr/><p:nvPr><p:ph idx=\"1\"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"609600\" y=\"1600200\"/><a:ext cx=\"10972800\" cy=\"4525963\"/></a:xfrm></p:spPr></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let deck = build_deck_with_layouts(
            12_192_000,
            6_858_000,
            &[
                ("slideLayout1.xml", cover_layout.as_str()),
                ("slideLayout2.xml", content_layout.as_str()),
            ],
            "slideLayout1.xml",
            None,
            false,
        );
        let original_pkg = Package::open(&deck).unwrap();
        let original_slide1 = original_pkg.part("ppt/slides/slide1.xml").unwrap().to_vec();
        let original_layout1 = original_pkg
            .part("ppt/slideLayouts/slideLayout1.xml")
            .unwrap()
            .to_vec();
        let original_layout2 = original_pkg
            .part("ppt/slideLayouts/slideLayout2.xml")
            .unwrap()
            .to_vec();
        let original_master = original_pkg
            .part("ppt/slideMasters/slideMaster1.xml")
            .unwrap()
            .to_vec();

        // 1) ImportOutline after cover slide
        let imported = edit(
            PresentationEditRequest {
                data: deck.clone(),
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 0,
                    slides: vec![PresentationSlideText {
                        title: "Q4 Roadmap".to_owned(),
                        body: "Milestone A\nMilestone B".to_owned(),
                        notes: String::new(),
                    }],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let imported_pkg = Package::open(&imported).unwrap();
        let imported_rels = parse_relationships(
            imported_pkg
                .part("ppt/slides/_rels/slide2.xml.rels")
                .unwrap(),
        )
        .unwrap();
        let layout_rel = imported_rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
            .expect("slideLayout relationship");
        assert_eq!(layout_rel.target, "../slideLayouts/slideLayout2.xml");

        let slide2_xml =
            std::str::from_utf8(imported_pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(!slide2_xml.contains("txBox=\"1\""));
        assert!(!slide2_xml.contains("cx=\"8229600\""));
        assert!(!slide2_xml.contains("<a:xfrm"));
        assert!(slide2_xml.contains("<p:spPr/>"));
        assert!(slide2_xml.contains("<p:ph type=\"title\"/>"));
        assert!(slide2_xml.contains("<p:ph idx=\"1\"/>"));

        // Untouched parts must remain byte-for-byte identical.
        assert_eq!(
            imported_pkg.part("ppt/slides/slide1.xml").unwrap(),
            original_slide1.as_slice()
        );
        assert_eq!(
            imported_pkg
                .part("ppt/slideLayouts/slideLayout1.xml")
                .unwrap(),
            original_layout1.as_slice()
        );
        assert_eq!(
            imported_pkg
                .part("ppt/slideLayouts/slideLayout2.xml")
                .unwrap(),
            original_layout2.as_slice()
        );
        assert_eq!(
            imported_pkg
                .part("ppt/slideMasters/slideMaster1.xml")
                .unwrap(),
            original_master.as_slice()
        );

        let inspected = edit(
            PresentationEditRequest {
                data: imported.clone(),
                operation: PresentationEditOperation::Inspect { slide_index: 1 },
            },
            None,
        )
        .unwrap()
        .slide
        .unwrap();
        assert_eq!(inspected.title, "Q4 Roadmap");
        assert_eq!(inspected.body, "Milestone A\nMilestone B");
        assert_no_dangling_internal_relationships(&imported);

        // 2) Add after cover slide
        let added = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let added_pkg = Package::open(&added).unwrap();
        let added_rels =
            parse_relationships(added_pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap())
                .unwrap();
        assert_eq!(
            added_rels
                .iter()
                .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
                .unwrap()
                .target,
            "../slideLayouts/slideLayout2.xml"
        );
        let added_xml =
            std::str::from_utf8(added_pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(!added_xml.contains("txBox=\"1\""));
        assert!(!added_xml.contains("cx=\"8229600\""));
        assert!(added_xml.contains("<p:spPr/>"));
        assert_no_dangling_internal_relationships(&added);
    }

    #[test]
    fn widescreen_blank_layout_import_outline_and_update_text_scale_fallback_geometry() {
        let blank_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\" type=\"blank\"><p:cSld name=\"Blank\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>"
        );
        let empty_slide1 = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>"
        );
        let deck = build_deck_with_layouts(
            12_192_000,
            6_858_000,
            &[("slideLayout1.xml", blank_layout.as_str())],
            "slideLayout1.xml",
            Some(empty_slide1.as_str()),
            false,
        );

        let imported = edit(
            PresentationEditRequest {
                data: deck.clone(),
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 0,
                    slides: vec![PresentationSlideText {
                        title: "Blank Slide Title".to_owned(),
                        body: "Blank Slide Body".to_owned(),
                        notes: String::new(),
                    }],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let imported_pkg = Package::open(&imported).unwrap();
        let imported_rels = parse_relationships(
            imported_pkg
                .part("ppt/slides/_rels/slide2.xml.rels")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            imported_rels
                .iter()
                .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
                .unwrap()
                .target,
            "../slideLayouts/slideLayout1.xml"
        );
        let slide2_xml =
            std::str::from_utf8(imported_pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(slide2_xml.contains("x=\"609600\""));
        assert!(slide2_xml.contains("cx=\"10972800\""));
        assert!(!slide2_xml.contains("cx=\"8229600\""));

        // UpdateText on a slide with missing shapes also uses sldSz-scaled fallback geometry.
        let updated = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::UpdateText {
                    slide_index: 0,
                    title: "Updated Title".to_owned(),
                    body: "Updated Body".to_owned(),
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let updated_pkg = Package::open(&updated).unwrap();
        let slide1_xml =
            std::str::from_utf8(updated_pkg.part("ppt/slides/slide1.xml").unwrap()).unwrap();
        assert!(slide1_xml.contains("x=\"609600\""));
        assert!(slide1_xml.contains("cx=\"10972800\""));
        assert!(!slide1_xml.contains("cx=\"8229600\""));
    }

    #[test]
    fn sec_head_anchor_prefers_same_master_title_body_content_layout() {
        let sec_head_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\" type=\"secHead\"><p:cSld name=\"Section Header\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Text\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"body\" idx=\"1\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let custom_content_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\" type=\"cust\"><p:cSld name=\"Custom Content\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Body\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"body\" idx=\"2\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let deck = build_deck_with_layouts(
            12_192_000,
            6_858_000,
            &[
                ("slideLayout1.xml", sec_head_layout.as_str()),
                ("slideLayout2.xml", custom_content_layout.as_str()),
            ],
            "slideLayout1.xml",
            None,
            false,
        );

        let added = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::Add {
                    after_slide_index: 0,
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&added).unwrap();
        let rels =
            parse_relationships(pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap()).unwrap();
        assert_eq!(
            rels.iter()
                .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
                .unwrap()
                .target,
            "../slideLayouts/slideLayout2.xml"
        );
        let slide2_xml = std::str::from_utf8(pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(slide2_xml.contains("<p:ph type=\"body\" idx=\"2\"/>"));
        assert!(!slide2_xml.contains("txBox=\"1\""));
    }

    #[test]
    fn partial_title_only_layout_inherits_title_and_scales_fallback_body() {
        let title_only_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\" type=\"titleOnly\"><p:cSld name=\"Title Only\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let deck = build_deck_with_layouts(
            12_192_000,
            6_858_000,
            &[("slideLayout1.xml", title_only_layout.as_str())],
            "slideLayout1.xml",
            None,
            false,
        );

        let imported = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 0,
                    slides: vec![PresentationSlideText {
                        title: "Inherited Title".to_owned(),
                        body: "Fallback Body".to_owned(),
                        notes: String::new(),
                    }],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&imported).unwrap();
        let slide2_xml = std::str::from_utf8(pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(slide2_xml.contains("<p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/>"));
        assert!(slide2_xml.contains("cx=\"10972800\""));
        assert!(!slide2_xml.contains("cx=\"8229600\""));
    }

    #[test]
    fn strict_ooxml_cover_import_outline_prefers_content_layout_with_strict_namespaces() {
        let cover_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\" type=\"title\"><p:cSld name=\"Title Slide\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"ctrTitle\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let content_layout = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\" type=\"obj\"><p:cSld name=\"Title and Content\"><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Content\"/><p:cNvSpPr/><p:nvPr><p:ph idx=\"1\"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp></p:spTree></p:cSld></p:sldLayout>"
        );
        let deck = build_deck_with_layouts(
            12_192_000,
            6_858_000,
            &[
                ("slideLayout1.xml", cover_layout.as_str()),
                ("slideLayout2.xml", content_layout.as_str()),
            ],
            "slideLayout1.xml",
            None,
            true,
        );

        let imported = edit(
            PresentationEditRequest {
                data: deck,
                operation: PresentationEditOperation::ImportOutline {
                    after_slide_index: 0,
                    slides: vec![PresentationSlideText {
                        title: "Strict Title".to_owned(),
                        body: "Strict Body".to_owned(),
                        notes: String::new(),
                    }],
                },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();
        let pkg = Package::open(&imported).unwrap();
        let rels =
            parse_relationships(pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap()).unwrap();
        let layout_rel = rels
            .iter()
            .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
            .unwrap();
        assert_eq!(layout_rel.target, "../slideLayouts/slideLayout2.xml");
        assert_eq!(
            layout_rel.relationship_type,
            format!("{STRICT_OFFICE_RELATIONSHIPS_NS}/slideLayout")
        );
        let slide2_xml = std::str::from_utf8(pkg.part("ppt/slides/slide2.xml").unwrap()).unwrap();
        assert!(slide2_xml.contains(STRICT_PRESENTATION_NS));
        assert!(slide2_xml.contains(STRICT_DRAWING_NS));
        assert!(!slide2_xml.contains("txBox=\"1\""));
        assert!(!slide2_xml.contains("<a:xfrm"));
        assert!(slide2_xml.contains("<p:spPr/>"));
        assert_no_dangling_internal_relationships(&imported);
    }

    #[test]
    fn duplicate_then_delete_reclaims_exclusive_subgraph_and_preserves_shared_assets() {
        const CHART_CT: &str = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml";
        const CHART_STYLE_CT: &str = "application/vnd.ms-office.chartstyle+xml";
        const XLSX_CT: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        const DIAGRAM_DATA_CT: &str =
            "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml";
        const DIAGRAM_DRAWING_CT: &str = "application/vnd.ms-office.drawingml.diagramDrawing+xml";
        const OLE_CT: &str = "application/vnd.openxmlformats-officedocument.oleObject";
        const VML_CT: &str = "application/vnd.openxmlformats-officedocument.vmlDrawing";
        const NOTES_SLIDE_CT: &str =
            "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";
        const NOTES_MASTER_CT: &str =
            "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml";
        const COMMENTS_CT: &str =
            "application/vnd.openxmlformats-officedocument.presentationml.comments+xml";

        let shared_image = b"\x89PNG\r\n\x1a\nshared-image-payload".to_vec();
        let slide1_bytes = simple_slide_xml("Rich Slide 1");
        let chart1_bytes =
            b"<c:chartSpace xmlns:c=\"http://schemas.openxmlformats.org/drawingml/2006/chart\"/>"
                .to_vec();
        let xlsx1_bytes = b"embedded-xlsx-payload".to_vec();

        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Default Extension=\"png\" ContentType=\"image/png\"/>\
<Default Extension=\"bin\" ContentType=\"application/octet-stream\"/>\
<Default Extension=\"xlsx\" ContentType=\"{XLSX_CT}\"/>\
<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\
<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>\
<Override PartName=\"/ppt/notesMasters/notesMaster1.xml\" ContentType=\"{NOTES_MASTER_CT}\"/>\
<Override PartName=\"/ppt/charts/chart1.xml\" ContentType=\"{CHART_CT}\"/>\
<Override PartName=\"/ppt/charts/style1.xml\" ContentType=\"{CHART_STYLE_CT}\"/>\
<Override PartName=\"/ppt/diagrams/data1.xml\" ContentType=\"{DIAGRAM_DATA_CT}\"/>\
<Override PartName=\"/ppt/diagrams/drawing1.xml\" ContentType=\"{DIAGRAM_DRAWING_CT}\"/>\
<Override PartName=\"/ppt/embeddings/oleObject1.bin\" ContentType=\"{OLE_CT}\"/>\
<Override PartName=\"/ppt/drawings/vmlDrawing1.vml\" ContentType=\"{VML_CT}\"/>\
<Override PartName=\"/ppt/notesSlides/notesSlide1.xml\" ContentType=\"{NOTES_SLIDE_CT}\"/>\
<Override PartName=\"/ppt/comments/comment1.xml\" ContentType=\"{COMMENTS_CT}\"/>\
</Types>"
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:notesMasterIdLst><p:notesMasterId r:id=\"rId2\"/></p:notesMasterIdLst><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesMaster\" Target=\"notesMasters/notesMaster1.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/slides/slide1.xml".to_owned(), slide1_bytes.clone());
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/chart\" Target=\"../charts/chart1.xml\"/>\
<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/diagramData\" Target=\"../diagrams/data1.xml\"/>\
<Relationship Id=\"rId5\" Type=\"{OFFICE_RELATIONSHIPS_NS}/oleObject\" Target=\"../embeddings/oleObject1.bin\"/>\
<Relationship Id=\"rId6\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"../drawings/vmlDrawing1.vml\"/>\
<Relationship Id=\"rId7\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesSlide\" Target=\"../notesSlides/notesSlide1.xml\"/>\
<Relationship Id=\"rId8\" Type=\"{OFFICE_RELATIONSHIPS_NS}/comments\" Target=\"../comments/comment1.xml\"/>\
</Relationships>"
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
            "ppt/notesMasters/notesMaster1.xml".to_owned(),
            format!(
                "<p:notesMaster xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:notesMaster>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/media/image1.png".to_owned(), shared_image.clone());
        entries.insert("ppt/charts/chart1.xml".to_owned(), chart1_bytes.clone());
        entries.insert(
            "ppt/charts/_rels/chart1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/package\" Target=\"../embeddings/Microsoft_Excel_Worksheet1.xlsx\"/>\
<Relationship Id=\"rId2\" Type=\"http://schemas.microsoft.com/office/2011/relationships/chartStyle\" Target=\"style1.xml\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx".to_owned(),
            xlsx1_bytes.clone(),
        );
        entries.insert(
            "ppt/charts/style1.xml".to_owned(),
            b"<cs:chartStyle xmlns:cs=\"http://schemas.microsoft.com/office/drawing/2012/chartStyle\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/diagrams/data1.xml".to_owned(),
            b"<dgm:dataModel xmlns:dgm=\"http://schemas.openxmlformats.org/drawingml/2006/diagram\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/diagrams/_rels/data1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"http://schemas.microsoft.com/office/2007/relationships/diagramDrawing\" Target=\"drawing1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/diagrams/drawing1.xml".to_owned(),
            b"<dsp:drawing xmlns:dsp=\"http://schemas.microsoft.com/office/drawing/2008/diagram\"/>"
                .to_vec(),
        );
        // Cycle backlink drawing1 -> data1 must terminate cleanly during delete.
        entries.insert(
            "ppt/diagrams/_rels/drawing1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/diagramData\" Target=\"data1.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/embeddings/oleObject1.bin".to_owned(),
            b"ole-object-bytes".to_vec(),
        );
        entries.insert(
            "ppt/drawings/vmlDrawing1.vml".to_owned(),
            b"<xml/>".to_vec(),
        );
        entries.insert(
            "ppt/drawings/_rels/vmlDrawing1.vml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
</Relationships>"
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"../slides/slide1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/notesMaster\" Target=\"../notesMasters/notesMaster1.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/comments/comment1.xml".to_owned(),
            format!(
                "<p:cmLst xmlns:p=\"{PRESENTATION_NS}\"><p:cm authorId=\"0\" idx=\"1\"><p:text>Keep me</p:text></p:cm></p:cmLst>"
            )
            .into_bytes(),
        );

        let original_part_names: std::collections::BTreeSet<String> =
            entries.keys().cloned().collect();
        let deck = zip_entries(entries);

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

        let dup_pkg = Package::open(&duplicated).unwrap();
        assert_eq!(slide_order(&dup_pkg).unwrap().len(), 2);
        assert!(dup_pkg.active_names().count() > original_part_names.len());

        let deleted = edit(
            PresentationEditRequest {
                data: duplicated,
                operation: PresentationEditOperation::Delete { slide_index: 1 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after_pkg = Package::open(&deleted).unwrap();
        let after_part_names: std::collections::BTreeSet<String> =
            after_pkg.active_names().map(ToOwned::to_owned).collect();
        assert_eq!(
            after_part_names, original_part_names,
            "Duplicate -> Delete must leave zero orphaned parts or .rels"
        );

        // [Content_Types].xml must contain no stale overrides for any removed part.
        let ct = parse_content_types(after_pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        for override_part in ct.overrides.keys() {
            assert!(
                after_pkg.contains(override_part),
                "stale [Content_Types].xml override left behind for {override_part}"
            );
        }

        // Shared media and untouched slide1 + exclusive parts must remain byte-for-byte intact.
        assert_eq!(
            after_pkg.part("ppt/media/image1.png").unwrap(),
            shared_image
        );
        assert_eq!(
            after_pkg.part("ppt/slides/slide1.xml").unwrap(),
            slide1_bytes
        );
        assert_eq!(
            after_pkg.part("ppt/charts/chart1.xml").unwrap(),
            chart1_bytes
        );
        assert_eq!(
            after_pkg
                .part("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx")
                .unwrap(),
            xlsx1_bytes
        );
        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn delete_slide_preserves_shared_exclusive_subgraphs_and_surviving_non_slide_refs() {
        const CHART_CT: &str = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml";
        const CHART_STYLE_CT: &str = "application/vnd.ms-office.chartstyle+xml";
        const XLSX_CT: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        const VML_CT: &str = "application/vnd.openxmlformats-officedocument.vmlDrawing";

        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Default Extension=\"png\" ContentType=\"image/png\"/>\
<Default Extension=\"xlsx\" ContentType=\"{XLSX_CT}\"/>\
<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\
<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slides/slide2.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>\
<Override PartName=\"/ppt/charts/chart1.xml\" ContentType=\"{CHART_CT}\"/>\
<Override PartName=\"/ppt/charts/style1.xml\" ContentType=\"{CHART_STYLE_CT}\"/>\
<Override PartName=\"/ppt/drawings/vmlSharedByLayout.vml\" ContentType=\"{VML_CT}\"/>\
<Override PartName=\"/ppt/drawings/vmlCycleA.vml\" ContentType=\"{VML_CT}\"/>\
<Override PartName=\"/ppt/drawings/vmlCycleB.vml\" ContentType=\"{VML_CT}\"/>\
</Types>"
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide2.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide1.xml".to_owned(),
            simple_slide_xml("Slide 1"),
        );
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/chart\" Target=\"../charts/chart1.xml\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"../drawings/vmlSharedByLayout.vml\"/>\
<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"../drawings/vmlCycleA.vml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide2.xml".to_owned(),
            simple_slide_xml("Slide 2"),
        );
        // Corrupted deck: slide2 also references chart1.xml directly.
        entries.insert(
            "ppt/slides/_rels/slide2.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/chart\" Target=\"../charts/chart1.xml\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
</Relationships>"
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
        // Non-slide surviving part (slideLayout1) references vmlSharedByLayout.vml.
        entries.insert(
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"../drawings/vmlSharedByLayout.vml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/media/image1.png".to_owned(), b"shared-img".to_vec());
        entries.insert(
            "ppt/charts/chart1.xml".to_owned(),
            b"<c:chartSpace xmlns:c=\"http://schemas.openxmlformats.org/drawingml/2006/chart\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/charts/_rels/chart1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/package\" Target=\"../embeddings/Microsoft_Excel_Worksheet1.xlsx\"/>\
<Relationship Id=\"rId2\" Type=\"http://schemas.microsoft.com/office/2011/relationships/chartStyle\" Target=\"style1.xml\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx".to_owned(),
            b"shared-chart-xlsx".to_vec(),
        );
        entries.insert(
            "ppt/charts/style1.xml".to_owned(),
            b"<cs:chartStyle xmlns:cs=\"http://schemas.microsoft.com/office/drawing/2012/chartStyle\"/>"
                .to_vec(),
        );
        entries.insert(
            "ppt/drawings/vmlSharedByLayout.vml".to_owned(),
            b"<xml id=\"layout-shared\"/>".to_vec(),
        );
        // Unreferenced cyclic subgraph on slide1: vmlCycleA <-> vmlCycleB, with a shared image edge.
        entries.insert(
            "ppt/drawings/vmlCycleA.vml".to_owned(),
            b"<xml id=\"cycle-a\"/>".to_vec(),
        );
        entries.insert(
            "ppt/drawings/_rels/vmlCycleA.vml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"vmlCycleB.vml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/drawings/vmlCycleB.vml".to_owned(),
            b"<xml id=\"cycle-b\"/>".to_vec(),
        );
        entries.insert(
            "ppt/drawings/_rels/vmlCycleB.vml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/vmlDrawing\" Target=\"vmlCycleA.vml\"/>\
</Relationships>"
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
        // Shared chart1 and its entire child subgraph must be preserved for slide2.
        assert!(pkg.contains("ppt/charts/chart1.xml"));
        assert!(pkg.contains("ppt/charts/_rels/chart1.xml.rels"));
        assert!(pkg.contains("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx"));
        assert!(pkg.contains("ppt/charts/style1.xml"));
        // Non-slide surviving reference from slideLayout1 must preserve vmlSharedByLayout.vml.
        assert!(pkg.contains("ppt/drawings/vmlSharedByLayout.vml"));
        // Shared media must be preserved.
        assert_eq!(pkg.part("ppt/media/image1.png").unwrap(), b"shared-img");
        // Unreferenced cyclic subgraph on deleted slide1 must be completely reclaimed.
        assert!(!pkg.contains("ppt/drawings/vmlCycleA.vml"));
        assert!(!pkg.contains("ppt/drawings/_rels/vmlCycleA.vml.rels"));
        assert!(!pkg.contains("ppt/drawings/vmlCycleB.vml"));
        assert!(!pkg.contains("ppt/drawings/_rels/vmlCycleB.vml.rels"));

        let ct = parse_content_types(pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert!(ct.overrides.contains_key("ppt/charts/chart1.xml"));
        assert!(ct.overrides.contains_key("ppt/charts/style1.xml"));
        assert!(ct
            .overrides
            .contains_key("ppt/drawings/vmlSharedByLayout.vml"));
        assert!(!ct.overrides.contains_key("ppt/drawings/vmlCycleA.vml"));
        assert!(!ct.overrides.contains_key("ppt/drawings/vmlCycleB.vml"));
        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn duplicate_then_delete_slide_clones_and_reclaims_package_theme_override_and_tags() {
        const XLSX_CT: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        const THEME_OVERRIDE_CT: &str =
            "application/vnd.openxmlformats-officedocument.themeOverride+xml";
        const TAGS_CT: &str =
            "application/vnd.openxmlformats-officedocument.presentationml.tags+xml";

        let shared_image = b"shared-png-bytes".to_vec();
        let slide1_bytes = simple_slide_xml("Slide with package, themeOverride, and tags");
        let xlsx_bytes = b"embedded-package-xlsx-bytes".to_vec();
        let theme_override_bytes = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><a:themeOverride xmlns:a=\"{DRAWING_NS}\"/>"
        )
        .into_bytes();
        let tags_bytes = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:tagLst xmlns:p=\"{PRESENTATION_NS}\"><p:tag name=\"k\" val=\"v\"/></p:tagLst>"
        )
        .into_bytes();

        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Default Extension=\"png\" ContentType=\"image/png\"/>\
<Default Extension=\"xlsx\" ContentType=\"{XLSX_CT}\"/>\
<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\
<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>\
<Override PartName=\"/ppt/theme/themeOverride1.xml\" ContentType=\"{THEME_OVERRIDE_CT}\"/>\
<Override PartName=\"/ppt/tags/tag1.xml\" ContentType=\"{TAGS_CT}\"/>\
</Types>"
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert("ppt/slides/slide1.xml".to_owned(), slide1_bytes.clone());
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/image\" Target=\"../media/image1.png\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/package\" Target=\"../embeddings/Microsoft_Excel_Worksheet1.xlsx\"/>\
<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/themeOverride\" Target=\"../theme/themeOverride1.xml\"/>\
<Relationship Id=\"rId5\" Type=\"{OFFICE_RELATIONSHIPS_NS}/tags\" Target=\"../tags/tag1.xml\"/>\
</Relationships>"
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
        entries.insert("ppt/media/image1.png".to_owned(), shared_image.clone());
        entries.insert(
            "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx".to_owned(),
            xlsx_bytes.clone(),
        );
        entries.insert(
            "ppt/theme/themeOverride1.xml".to_owned(),
            theme_override_bytes.clone(),
        );
        entries.insert("ppt/tags/tag1.xml".to_owned(), tags_bytes.clone());

        let original_part_names: std::collections::BTreeSet<String> =
            entries.keys().cloned().collect();
        let deck = zip_entries(entries);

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

        let dup_pkg = Package::open(&duplicated).unwrap();
        let slides = slide_order(&dup_pkg).unwrap();
        assert_eq!(
            slides,
            vec!["ppt/slides/slide1.xml", "ppt/slides/slide2.xml"]
        );

        let slide1_rels =
            parse_relationships(dup_pkg.part("ppt/slides/_rels/slide1.xml.rels").unwrap()).unwrap();
        let slide2_rels =
            parse_relationships(dup_pkg.part("ppt/slides/_rels/slide2.xml.rels").unwrap()).unwrap();
        let target_by_suffix = |rels: &[Relationship], suffix: &str| -> String {
            rels.iter()
                .find(|rel| rel.relationship_type.ends_with(suffix))
                .map(|rel| rel.target.clone())
                .unwrap()
        };

        assert_eq!(
            target_by_suffix(&slide1_rels, "/package"),
            "../embeddings/Microsoft_Excel_Worksheet1.xlsx"
        );
        assert_eq!(
            target_by_suffix(&slide2_rels, "/package"),
            "../embeddings/Microsoft_Excel_Worksheet1_wae1.xlsx"
        );
        assert_eq!(
            target_by_suffix(&slide1_rels, "/themeOverride"),
            "../theme/themeOverride1.xml"
        );
        assert_eq!(
            target_by_suffix(&slide2_rels, "/themeOverride"),
            "../theme/themeOverride1_wae1.xml"
        );
        assert_eq!(target_by_suffix(&slide1_rels, "/tags"), "../tags/tag1.xml");
        assert_eq!(
            target_by_suffix(&slide2_rels, "/tags"),
            "../tags/tag1_wae1.xml"
        );
        assert_eq!(
            target_by_suffix(&slide2_rels, "/image"),
            "../media/image1.png"
        );
        assert!(!dup_pkg.contains("ppt/media/image1_wae1.png"));

        assert_eq!(
            dup_pkg
                .part("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx")
                .unwrap(),
            xlsx_bytes
        );
        assert_eq!(
            dup_pkg
                .part("ppt/embeddings/Microsoft_Excel_Worksheet1_wae1.xlsx")
                .unwrap(),
            xlsx_bytes
        );
        assert_eq!(
            dup_pkg.part("ppt/theme/themeOverride1.xml").unwrap(),
            theme_override_bytes
        );
        assert_eq!(
            dup_pkg.part("ppt/theme/themeOverride1_wae1.xml").unwrap(),
            theme_override_bytes
        );
        assert_eq!(dup_pkg.part("ppt/tags/tag1.xml").unwrap(), tags_bytes);
        assert_eq!(dup_pkg.part("ppt/tags/tag1_wae1.xml").unwrap(), tags_bytes);

        let dup_ct = parse_content_types(dup_pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert_eq!(
            dup_ct.for_part("ppt/embeddings/Microsoft_Excel_Worksheet1_wae1.xlsx"),
            Some(XLSX_CT)
        );
        assert_eq!(
            dup_ct.for_part("ppt/theme/themeOverride1_wae1.xml"),
            Some(THEME_OVERRIDE_CT)
        );
        assert_eq!(dup_ct.for_part("ppt/tags/tag1_wae1.xml"), Some(TAGS_CT));
        assert_no_dangling_internal_relationships(&duplicated);

        let deleted = edit(
            PresentationEditRequest {
                data: duplicated,
                operation: PresentationEditOperation::Delete { slide_index: 1 },
            },
            None,
        )
        .unwrap()
        .data
        .unwrap();

        let after_pkg = Package::open(&deleted).unwrap();
        let after_part_names: std::collections::BTreeSet<String> =
            after_pkg.active_names().map(ToOwned::to_owned).collect();
        assert_eq!(
            after_part_names, original_part_names,
            "Deleting duplicated slide must reclaim cloned /package, /themeOverride, and /tags parts"
        );

        let after_ct = parse_content_types(after_pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        for override_part in after_ct.overrides.keys() {
            assert!(
                after_pkg.contains(override_part),
                "stale [Content_Types].xml override left behind for {override_part}"
            );
        }
        assert_eq!(
            after_pkg.part("ppt/slides/slide1.xml").unwrap(),
            slide1_bytes
        );
        assert_eq!(
            after_pkg
                .part("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx")
                .unwrap(),
            xlsx_bytes
        );
        assert_eq!(
            after_pkg.part("ppt/theme/themeOverride1.xml").unwrap(),
            theme_override_bytes
        );
        assert_eq!(after_pkg.part("ppt/tags/tag1.xml").unwrap(), tags_bytes);
        assert_eq!(
            after_pkg.part("ppt/media/image1.png").unwrap(),
            shared_image
        );
        assert_no_dangling_internal_relationships(&deleted);
    }

    #[test]
    fn delete_slide_preserves_shared_package_and_theme_override_referenced_by_another_slide() {
        const XLSX_CT: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        const THEME_OVERRIDE_CT: &str =
            "application/vnd.openxmlformats-officedocument.themeOverride+xml";
        const TAGS_CT: &str =
            "application/vnd.openxmlformats-officedocument.presentationml.tags+xml";

        let xlsx_bytes = b"shared-legacy-package-xlsx".to_vec();
        let theme_override_bytes = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><a:themeOverride xmlns:a=\"{DRAWING_NS}\"/>"
        )
        .into_bytes();

        let mut entries = BTreeMap::new();
        entries.insert(
            CONTENT_TYPES_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\">\
<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
<Default Extension=\"xml\" ContentType=\"application/xml\"/>\
<Default Extension=\"xlsx\" ContentType=\"{XLSX_CT}\"/>\
<Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>\
<Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slides/slide2.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>\
<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>\
<Override PartName=\"/ppt/theme/themeOverride1.xml\" ContentType=\"{THEME_OVERRIDE_CT}\"/>\
<Override PartName=\"/ppt/tags/tag1.xml\" ContentType=\"{TAGS_CT}\"/>\
</Types>"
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/><p:sldId id=\"257\" r:id=\"rId2\"/></p:sldIdLst></p:presentation>"
            )
            .into_bytes(),
        );
        entries.insert(
            PRESENTATION_RELS_PART.to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide2.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide1.xml".to_owned(),
            simple_slide_xml("Slide 1"),
        );
        entries.insert(
            "ppt/slides/_rels/slide1.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/package\" Target=\"../embeddings/Microsoft_Excel_Worksheet1.xlsx\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/themeOverride\" Target=\"../theme/themeOverride1.xml\"/>\
<Relationship Id=\"rId4\" Type=\"{OFFICE_RELATIONSHIPS_NS}/tags\" Target=\"../tags/tag1.xml\"/>\
</Relationships>"
            )
            .into_bytes(),
        );
        entries.insert(
            "ppt/slides/slide2.xml".to_owned(),
            simple_slide_xml("Slide 2"),
        );
        entries.insert(
            "ppt/slides/_rels/slide2.xml.rels".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">\
<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>\
<Relationship Id=\"rId2\" Type=\"{OFFICE_RELATIONSHIPS_NS}/package\" Target=\"../embeddings/Microsoft_Excel_Worksheet1.xlsx\"/>\
<Relationship Id=\"rId3\" Type=\"{OFFICE_RELATIONSHIPS_NS}/themeOverride\" Target=\"../theme/themeOverride1.xml\"/>\
</Relationships>"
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
            "ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx".to_owned(),
            xlsx_bytes.clone(),
        );
        entries.insert(
            "ppt/theme/themeOverride1.xml".to_owned(),
            theme_override_bytes.clone(),
        );
        entries.insert(
            "ppt/tags/tag1.xml".to_owned(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:tagLst xmlns:p=\"{PRESENTATION_NS}\"><p:tag name=\"only\" val=\"slide1\"/></p:tagLst>"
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
        assert_eq!(
            pkg.part("ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx")
                .unwrap(),
            xlsx_bytes
        );
        assert_eq!(
            pkg.part("ppt/theme/themeOverride1.xml").unwrap(),
            theme_override_bytes
        );
        assert!(!pkg.contains("ppt/tags/tag1.xml"));

        let ct = parse_content_types(pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert!(ct.overrides.contains_key("ppt/theme/themeOverride1.xml"));
        assert!(!ct.overrides.contains_key("ppt/tags/tag1.xml"));
        assert_no_dangling_internal_relationships(&deleted);
    }

    const MODERN_COMMENTS_CT: &str = "application/vnd.ms-powerpoint.comments+xml";

    fn build_deck_with_modern_comments(
        slide_comments: &[Option<&str>],
        modern_authors: Option<(&str, &str)>,
    ) -> Vec<u8> {
        let slide_count = slide_comments.len().max(1);
        let mut entries = BTreeMap::new();
        let mut overrides = String::new();
        let mut pres_rels = String::new();
        let mut sld_ids = String::new();

        overrides.push_str(&format!(
            "<Override PartName=\"/ppt/slideMasters/slideMaster1.xml\" ContentType=\"{SLIDE_MASTER_CONTENT_TYPE}\"/>"
        ));
        pres_rels.push_str(&format!(
            "<Relationship Id=\"rId50\" Type=\"{SLIDE_MASTER_RELATIONSHIP_TYPE}\" Target=\"slideMasters/slideMaster1.xml\"/>"
        ));
        overrides.push_str(&format!(
            "<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"{SLIDE_LAYOUT_CT}\"/>"
        ));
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld><p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst></p:sldMaster>"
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

        for idx in 1..=slide_count {
            overrides.push_str(&format!(
                "<Override PartName=\"/ppt/slides/slide{idx}.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>"
            ));
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId{idx}\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide{idx}.xml\"/>"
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
                "<Relationship Id=\"rId1\" Type=\"{OFFICE_RELATIONSHIPS_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/>"
            );
            if let Some(Some(comment_xml)) = slide_comments.get(idx - 1) {
                let comment_path = format!("ppt/comments/modernComment_{idx}_0.xml");
                overrides.push_str(&format!(
                    "<Override PartName=\"/{comment_path}\" ContentType=\"{MODERN_COMMENTS_CT}\"/>"
                ));
                slide_rels.push_str(&format!(
                    "<Relationship Id=\"rId2\" Type=\"{MODERN_COMMENTS_RELATIONSHIP_TYPE}\" Target=\"../comments/modernComment_{idx}_0.xml\"/>"
                ));
                entries.insert(comment_path, comment_xml.as_bytes().to_vec());
            }
            entries.insert(
                format!("ppt/slides/_rels/slide{idx}.xml.rels"),
                format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\">{slide_rels}</Relationships>"
                )
                .into_bytes(),
            );
        }

        if let Some((authors_path, authors_xml)) = modern_authors {
            let rel_target = relative_target(PRESENTATION_PART, authors_path).unwrap();
            overrides.push_str(&format!(
                "<Override PartName=\"/{authors_path}\" ContentType=\"{MODERN_AUTHORS_CONTENT_TYPE}\"/>"
            ));
            pres_rels.push_str(&format!(
                "<Relationship Id=\"rId71\" Type=\"{MODERN_AUTHORS_RELATIONSHIP_TYPE}\" Target=\"{rel_target}\"/>"
            ));
            entries.insert(authors_path.to_owned(), authors_xml.as_bytes().to_vec());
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
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId50\"/></p:sldMasterIdLst><p:sldIdLst>{sld_ids}</p:sldIdLst></p:presentation>"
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

        zip_entries(entries)
    }

    fn extract_modern_comment_ids(xml: &[u8]) -> (Vec<String>, Vec<String>, Vec<String>) {
        let mut reader = NsReader::from_reader(xml);
        let mut cm_ids = Vec::new();
        let mut reply_ids = Vec::new();
        let mut author_ids = Vec::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    let in_p188 = bound_namespace(
                        reader.resolver().resolve_element(tag.name()).0,
                        P188_PRESENTATION_NS,
                    );
                    if !in_p188 {
                        continue;
                    }
                    match tag.local_name().as_ref() {
                        b"cm" => {
                            if let Some(id) =
                                optional_attribute_exact(tag, b"id", reader.decoder()).unwrap()
                            {
                                cm_ids.push(id);
                            }
                            if let Some(author_id) =
                                optional_attribute_exact(tag, b"authorId", reader.decoder())
                                    .unwrap()
                            {
                                author_ids.push(author_id);
                            }
                        }
                        b"reply" => {
                            if let Some(id) =
                                optional_attribute_exact(tag, b"id", reader.decoder()).unwrap()
                            {
                                reply_ids.push(id);
                            }
                            if let Some(author_id) =
                                optional_attribute_exact(tag, b"authorId", reader.decoder())
                                    .unwrap()
                            {
                                author_ids.push(author_id);
                            }
                        }
                        _ => {}
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        (cm_ids, reply_ids, author_ids)
    }

    fn is_braced_guid(value: &str) -> bool {
        value.starts_with('{')
            && value.ends_with('}')
            && value.len() == 38
            && uuid::Uuid::parse_str(&value[1..value.len() - 1]).is_ok()
    }

    #[test]
    fn reuse_slides_copies_modern_comment_authors_when_missing_in_destination() {
        let destination = build_deck_with_modern_comments(&[None], None);
        let src_cm_id = "{11111111-1111-1111-1111-111111111111}";
        let src_reply_id = "{22222222-2222-2222-2222-222222222222}";
        let alice_id = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
        let bob_id = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}";
        let modern_comment_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:cmLst xmlns:a=\"{DRAWING_NS}\" xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:cm id=\"{src_cm_id}\" authorId=\"{alice_id}\" created=\"2025-01-01T00:00:00.00\" status=\"active\"><p188:pos x=\"100\" y=\"200\"/><p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Modern note</a:t></a:r></a:p></p188:txBody><p188:replyLst><p188:reply id=\"{src_reply_id}\" authorId=\"{bob_id}\" created=\"2025-01-01T00:05:00.00\"><p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Reply note</a:t></a:r></a:p></p188:txBody></p188:reply></p188:replyLst></p188:cm></p188:cmLst>"
        );
        let authors_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:authorLst xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:author id=\"{alice_id}\" name=\"Alice\" initials=\"A\" userId=\"alice@example.com\" providerId=\"AD\"/><p188:author id=\"{bob_id}\" name=\"Bob\" initials=\"B\"/></p188:authorLst>"
        );
        let source = build_deck_with_modern_comments(
            &[Some(modern_comment_xml.as_str())],
            Some(("ppt/authors.xml", authors_xml.as_str())),
        );

        let reused = edit(
            PresentationEditRequest {
                data: destination.clone(),
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source_modern.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg = Package::open(&reused).unwrap();
        let (dest_authors_path, rel_type) = find_presentation_modern_authors(&pkg)
            .unwrap()
            .expect("modern authors.xml must be copied and linked from presentation.xml.rels");
        assert_eq!(rel_type, MODERN_AUTHORS_RELATIONSHIP_TYPE);
        let content_types = parse_content_types(pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
        assert_eq!(
            content_types.for_part(&dest_authors_path),
            Some(MODERN_AUTHORS_CONTENT_TYPE)
        );

        let dest_authors =
            parse_modern_comment_authors(pkg.part(&dest_authors_path).unwrap()).unwrap();
        let dest_author_ids: HashSet<String> = dest_authors
            .iter()
            .map(|a| a.id.to_ascii_lowercase())
            .collect();
        assert_eq!(dest_author_ids.len(), 2);

        let copied_xml = pkg.part("ppt/comments/modernComment_1_0.xml").unwrap();
        let (cm_ids, reply_ids, referenced_author_ids) = extract_modern_comment_ids(copied_xml);
        assert_eq!(cm_ids.len(), 1);
        assert_eq!(reply_ids.len(), 1);
        assert!(is_braced_guid(&cm_ids[0]));
        assert!(is_braced_guid(&reply_ids[0]));
        assert_ne!(
            cm_ids[0].to_ascii_lowercase(),
            src_cm_id.to_ascii_lowercase()
        );
        assert_ne!(
            reply_ids[0].to_ascii_lowercase(),
            src_reply_id.to_ascii_lowercase()
        );
        assert_ne!(
            cm_ids[0].to_ascii_lowercase(),
            reply_ids[0].to_ascii_lowercase()
        );
        for author_id in &referenced_author_ids {
            assert!(
                dest_author_ids.contains(&author_id.to_ascii_lowercase()),
                "modern comment authorId {author_id} must exist in destination authors.xml"
            );
        }
        assert_no_dangling_internal_relationships(&reused);

        // Source with modernComment_*.xml but missing authors.xml must succeed tolerances gracefully.
        let source_without_authors =
            build_deck_with_modern_comments(&[Some(modern_comment_xml.as_str())], None);
        let reused_no_authors = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source_modern_no_authors.pptx".to_owned(),
                },
            },
            Some(&source_without_authors),
        )
        .unwrap()
        .data
        .unwrap();
        let pkg_no_authors = Package::open(&reused_no_authors).unwrap();
        assert!(find_presentation_modern_authors(&pkg_no_authors)
            .unwrap()
            .is_none());
        assert!(pkg_no_authors.contains("ppt/comments/modernComment_1_0.xml"));
        assert_no_dangling_internal_relationships(&reused_no_authors);
    }

    #[test]
    fn reuse_slides_merges_modern_comment_authors_and_deduplicates_case_insensitively() {
        let alice_lower = "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}";
        let alice_upper = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
        let bob_id = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}";
        let carol_id = "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}";
        let src_cm_id = "{33333333-3333-3333-3333-333333333333}";

        let dest_authors_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:authorLst xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:author id=\"{alice_lower}\" name=\"Alice\" initials=\"A\"/><p188:author id=\"{bob_id}\" name=\"Bob\" initials=\"B\"/></p188:authorLst>"
        );
        let destination = build_deck_with_modern_comments(
            &[None],
            Some(("ppt/authors.xml", dest_authors_xml.as_str())),
        );

        let src_comment_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:cmLst xmlns:a=\"{DRAWING_NS}\" xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:cm id=\"{src_cm_id}\" authorId=\"{carol_id}\" created=\"2025-02-01T00:00:00.00\"><p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Carol comment</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>"
        );
        let src_authors_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:authorLst xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:author id=\"{alice_upper}\" name=\"Alice Upper\" initials=\"A\"/><p188:author id=\"{carol_id}\" name=\"Carol\" initials=\"C\" userId=\"carol@example.com\" providerId=\"AD\"/></p188:authorLst>"
        );
        let source = build_deck_with_modern_comments(
            &[Some(src_comment_xml.as_str())],
            Some(("ppt/authors.xml", src_authors_xml.as_str())),
        );

        let reused_once = edit(
            PresentationEditRequest {
                data: destination,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source_merge.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();

        let pkg_once = Package::open(&reused_once).unwrap();
        let merged_authors =
            parse_modern_comment_authors(pkg_once.part("ppt/authors.xml").unwrap()).unwrap();
        assert_eq!(
            merged_authors.len(),
            3,
            "overlapping author GUID (case-insensitive) must be deduplicated"
        );
        let carol = merged_authors
            .iter()
            .find(|a| a.id.eq_ignore_ascii_case(carol_id))
            .expect("Carol must be appended to destination authors.xml");
        assert!(carol
            .attributes
            .iter()
            .any(|(k, v)| k == "userId" && v == "carol@example.com"));
        let (first_cm_ids, _, first_author_ids) = extract_modern_comment_ids(
            pkg_once.part("ppt/comments/modernComment_1_0.xml").unwrap(),
        );
        assert_eq!(first_author_ids, vec![carol_id.to_owned()]);
        assert_no_dangling_internal_relationships(&reused_once);

        // Reusing the same source deck a second time must not duplicate authors or collide cm/@id GUIDs.
        let reused_twice = edit(
            PresentationEditRequest {
                data: reused_once,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 1,
                    source_path: "source_merge.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();
        let pkg_twice = Package::open(&reused_twice).unwrap();
        let authors_twice =
            parse_modern_comment_authors(pkg_twice.part("ppt/authors.xml").unwrap()).unwrap();
        assert_eq!(authors_twice.len(), 3);
        let (second_cm_ids, _, _) = extract_modern_comment_ids(
            pkg_twice
                .part("ppt/comments/modernComment_1_0_wae1.xml")
                .unwrap(),
        );
        assert_ne!(
            first_cm_ids[0].to_ascii_lowercase(),
            second_cm_ids[0].to_ascii_lowercase(),
            "repeated ReuseSlides must assign distinct modern comment GUIDs"
        );
        assert_no_dangling_internal_relationships(&reused_twice);

        // Destination with self-closing <p188:authorLst/> must also merge cleanly.
        let empty_dest_authors = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:authorLst xmlns:p188=\"{P188_PRESENTATION_NS}\"/>"
        );
        let dest_self_closing = build_deck_with_modern_comments(
            &[None],
            Some(("ppt/authors.xml", empty_dest_authors.as_str())),
        );
        let reused_sc = edit(
            PresentationEditRequest {
                data: dest_self_closing,
                operation: PresentationEditOperation::ReuseSlides {
                    after_slide_index: 0,
                    source_path: "source_merge.pptx".to_owned(),
                },
            },
            Some(&source),
        )
        .unwrap()
        .data
        .unwrap();
        let pkg_sc = Package::open(&reused_sc).unwrap();
        let sc_authors =
            parse_modern_comment_authors(pkg_sc.part("ppt/authors.xml").unwrap()).unwrap();
        assert_eq!(sc_authors.len(), 2);
        assert_no_dangling_internal_relationships(&reused_sc);
    }

    #[test]
    fn duplicate_slide_reassigns_modern_comment_and_reply_guids() {
        let orig_cm_id = "{11111111-1111-1111-1111-111111111111}";
        let orig_reply_id = "{22222222-2222-2222-2222-222222222222}";
        let alice_id = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}";
        let bob_id = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}";
        let modern_comment_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:cmLst xmlns:a=\"{DRAWING_NS}\" xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:cm id=\"{orig_cm_id}\" authorId=\"{alice_id}\" created=\"2025-03-01T12:00:00.00\" status=\"active\"><p188:pos x=\"123\" y=\"456\"/><p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Root comment text</a:t></a:r></a:p></p188:txBody><p188:replyLst><p188:reply id=\"{orig_reply_id}\" authorId=\"{bob_id}\" created=\"2025-03-01T12:05:00.00\"><p188:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Reply comment text</a:t></a:r></a:p></p188:txBody></p188:reply></p188:replyLst></p188:cm></p188:cmLst>"
        );
        let authors_xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p188:authorLst xmlns:p188=\"{P188_PRESENTATION_NS}\"><p188:author id=\"{alice_id}\" name=\"Alice\" initials=\"A\"/><p188:author id=\"{bob_id}\" name=\"Bob\" initials=\"B\"/></p188:authorLst>"
        );
        let deck = build_deck_with_modern_comments(
            &[Some(modern_comment_xml.as_str())],
            Some(("ppt/authors.xml", authors_xml.as_str())),
        );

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
        let orig_bytes = pkg.part("ppt/comments/modernComment_1_0.xml").unwrap();
        let cloned_bytes = pkg.part("ppt/comments/modernComment_1_0_wae1.xml").unwrap();

        let (orig_cm_ids, orig_reply_ids, orig_author_ids) = extract_modern_comment_ids(orig_bytes);
        assert_eq!(orig_cm_ids, vec![orig_cm_id.to_owned()]);
        assert_eq!(orig_reply_ids, vec![orig_reply_id.to_owned()]);

        let (cloned_cm_ids, cloned_reply_ids, cloned_author_ids) =
            extract_modern_comment_ids(cloned_bytes);
        assert_eq!(cloned_cm_ids.len(), 1);
        assert_eq!(cloned_reply_ids.len(), 1);
        assert!(is_braced_guid(&cloned_cm_ids[0]));
        assert!(is_braced_guid(&cloned_reply_ids[0]));

        let all_ids: HashSet<String> = [
            orig_cm_ids[0].to_ascii_lowercase(),
            orig_reply_ids[0].to_ascii_lowercase(),
            cloned_cm_ids[0].to_ascii_lowercase(),
            cloned_reply_ids[0].to_ascii_lowercase(),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            all_ids.len(),
            4,
            "original and duplicated modern comment/reply GUIDs must all be distinct"
        );

        // Non-id attributes and body content must be preserved verbatim.
        assert_eq!(cloned_author_ids, orig_author_ids);
        let cloned_str = std::str::from_utf8(cloned_bytes).unwrap();
        assert!(cloned_str.contains("created=\"2025-03-01T12:00:00.00\""));
        assert!(cloned_str.contains("status=\"active\""));
        assert!(cloned_str.contains("<p188:pos x=\"123\" y=\"456\"/>"));
        assert!(cloned_str.contains("Root comment text"));
        assert!(cloned_str.contains("Reply comment text"));
        assert_no_dangling_internal_relationships(&duplicated);
    }
}
