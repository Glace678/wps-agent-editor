use super::*;
use crate::documents::ids::NumericIds;

const NOTES_MASTER_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster";

pub(super) fn insert_cloned_slide(
    package: &mut Package<'_>,
    after: Option<usize>,
    template_path: &str,
    blank: bool,
    text: Option<&PresentationSlideText>,
) -> AppResult<usize> {
    let new_path = next_slide_path(package)?;
    let xml = if blank {
        let title = text.map_or("", |slide| slide.title.as_str());
        let body = text.map_or("", |slide| slide.body.as_str());
        new_text_slide(title, body)?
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
            new_slide_relationships(&rels)?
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
                    && resolve_relationship_target(&source_part, &rel.target)? == source_slide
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

fn new_text_slide(title: &str, body: &str) -> AppResult<Vec<u8>> {
    let mut writer = Writer::new(Vec::with_capacity(title.len() + body.len() + 1_500));
    writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{DRAWING_NS}\" xmlns:r=\"{OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{PRESENTATION_NS}\"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"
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

fn new_slide_relationships(template_rels: &[u8]) -> AppResult<Vec<u8>> {
    let relationships = parse_relationships(template_rels)?;
    let mut layout = None;
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/slideLayout")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            layout = Some(relationship);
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
    let xml = package.part(PRESENTATION_PART)?;
    let list = parse_slide_refs(xml)?;
    let refs = list.refs;
    let relationships = parse_relationships(package.part(PRESENTATION_RELS_PART)?)?;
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
    item.push_attribute((declaration, OFFICE_RELATIONSHIPS_NS));
    item.push_attribute((attribute, relationship_id.as_str()));
    let mut writer = Writer::new(Vec::new());
    writer.write_event(Event::Empty(item)).map_err(xml_error)?;
    let presentation = splice_presentation_xml(xml, offset..offset, &writer.into_inner())?;
    let target = relative_target(PRESENTATION_PART, new_path)?;
    let rels = modify_relationships(
        package.part(PRESENTATION_RELS_PART)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id,
            relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let content_types = modify_content_types(
        package.part(CONTENT_TYPES_PART)?,
        &[],
        &[(new_path.to_owned(), SLIDE_CONTENT_TYPE.to_owned())],
    )?;
    package.try_set_part(PRESENTATION_PART.to_owned(), presentation)?;
    package.try_set_part(PRESENTATION_RELS_PART.to_owned(), rels)?;
    package.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    Ok(insert_at)
}

pub(super) fn delete_slide(package: &mut Package<'_>, index: usize) -> AppResult<()> {
    let xml = package.part(PRESENTATION_PART)?;
    let list = parse_slide_refs(xml)?;
    let relationships = parse_relationships(package.part(PRESENTATION_RELS_PART)?)?;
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
    let slide_path = resolve_relationship_target(PRESENTATION_PART, &relationship.target)?;
    let exclusive_parts_to_remove = find_unreferenced_slide_exclusive_parts(
        package,
        &list.refs,
        &relationships,
        index,
        &slide_path,
    )?;
    let presentation = splice_presentation_xml(xml, removed_ref.span.clone(), &[])?;
    let rels = modify_relationships(
        package.part(PRESENTATION_RELS_PART)?,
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
    package.try_set_part(PRESENTATION_PART.to_owned(), presentation)?;
    package.try_set_part(PRESENTATION_RELS_PART.to_owned(), rels)?;
    package.try_set_part(CONTENT_TYPES_PART.to_owned(), content_types)?;
    package.remove_part(&slide_path);
    package.remove_part(&relationships_part_name(&slide_path));
    for exclusive_part in &exclusive_parts_to_remove {
        package.remove_part(exclusive_part);
        package.remove_part(&relationships_part_name(exclusive_part));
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
        let other_slide_path = resolve_relationship_target(PRESENTATION_PART, &other_rel.target)?;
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

pub(super) fn import_slide(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_slide: &str,
    after: Option<usize>,
    mapping: &mut HashMap<String, String>,
) -> AppResult<usize> {
    let destination_slide = mapping
        .get(source_slide)
        .cloned()
        .ok_or_else(|| invalid_presentation("Imported slide path was not allocated"))?;
    let source_types = parse_content_types(source.part(CONTENT_TYPES_PART)?)?;
    let destination_layout = slide_order(destination)?
        .first()
        .and_then(|slide| find_slide_layout(destination, slide).ok().flatten());
    let mut destination_notes_master = find_presentation_notes_master(destination)?;
    let mut notes_master_to_register = None;
    let mut content_overrides = Vec::new();
    copy_part_graph(
        source,
        destination,
        source_slide,
        &destination_slide,
        destination_layout.as_deref(),
        &mut destination_notes_master,
        &mut notes_master_to_register,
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
    if let Some(notes_master_path) = notes_master_to_register {
        register_notes_master(destination, &notes_master_path)?;
    }
    register_slide(destination, after, &destination_slide)
}

#[allow(clippy::too_many_arguments)]
fn copy_part_graph(
    source: &Package<'_>,
    destination: &mut Package<'_>,
    source_part: &str,
    destination_part: &str,
    destination_layout: Option<&str>,
    destination_notes_master: &mut Option<String>,
    notes_master_to_register: &mut Option<String>,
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
        let dependency_destination = if relationship.relationship_type.ends_with("/slideLayout") {
            if let Some(layout) = destination_layout {
                reused_existing_target = true;
                layout.to_owned()
            } else {
                mapped_dependency_path(destination, &dependency_source, mapping)?
            }
        } else if relationship.relationship_type.ends_with("/notesMaster") {
            if let Some(notes_master) = destination_notes_master.as_deref() {
                reused_existing_target = true;
                notes_master.to_owned()
            } else {
                let allocated = mapped_dependency_path(destination, &dependency_source, mapping)?;
                *destination_notes_master = Some(allocated.clone());
                *notes_master_to_register = Some(allocated.clone());
                allocated
            }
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
                destination_layout,
                destination_notes_master,
                notes_master_to_register,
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

fn find_presentation_notes_master(package: &Package<'_>) -> AppResult<Option<String>> {
    let relationships = parse_relationships(package.part(PRESENTATION_RELS_PART)?)?;
    for relationship in relationships {
        if relationship.relationship_type.ends_with("/notesMaster")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            let target = resolve_relationship_target(PRESENTATION_PART, &relationship.target)?;
            if package.contains(&target) {
                return Ok(Some(target));
            }
        }
    }
    Ok(None)
}

fn register_notes_master(package: &mut Package<'_>, notes_master_path: &str) -> AppResult<()> {
    let relationships = parse_relationships(package.part(PRESENTATION_RELS_PART)?)?;
    let relationship_id = next_relationship_id(&relationships);
    let target = relative_target(PRESENTATION_PART, notes_master_path)?;
    let rels = modify_relationships(
        package.part(PRESENTATION_RELS_PART)?,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: relationship_id.clone(),
            relationship_type: NOTES_MASTER_RELATIONSHIP_TYPE.to_owned(),
            target,
            target_mode: None,
        }],
    )?;
    let xml = package.part(PRESENTATION_PART)?;
    let presentation = insert_notes_master_id_lst(xml, &relationship_id)?;
    package.try_set_part(PRESENTATION_PART.to_owned(), presentation)?;
    package.try_set_part(PRESENTATION_RELS_PART.to_owned(), rels)?;
    Ok(())
}

fn insert_notes_master_id_lst(xml: &[u8], relationship_id: &str) -> AppResult<Vec<u8>> {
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
                let in_presentation_ns = bound_namespace(
                    reader.resolver().resolve_element(tag.name()).0,
                    PRESENTATION_NS,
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
                entry.push_attribute((declaration, OFFICE_RELATIONSHIPS_NS));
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

fn mapped_dependency_path(
    destination: &Package<'_>,
    source_path: &str,
    mapping: &mut HashMap<String, String>,
) -> AppResult<String> {
    if let Some(path) = mapping.get(source_path) {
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

fn find_slide_layout(package: &Package<'_>, slide: &str) -> AppResult<Option<String>> {
    let rels_name = relationships_part_name(slide);
    let Some(rels) = package.optional_part(&rels_name)? else {
        return Ok(None);
    };
    for relationship in parse_relationships(rels)? {
        if relationship.relationship_type.ends_with("/slideLayout")
            && is_internal_target_mode(relationship.target_mode.as_deref())?
        {
            return resolve_relationship_target(slide, &relationship.target).map(Some);
        }
    }
    Ok(None)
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
}
