use super::*;
use crate::documents::ids::NumericIds;

pub(super) fn insert_cloned_slide(
    package: &mut Package<'_>,
    after: Option<usize>,
    template_path: &str,
    blank: bool,
    text: Option<&PresentationSlideText>,
) -> AppResult<usize> {
    let xml = if blank {
        let title = text.map_or("", |slide| slide.title.as_str());
        let body = text.map_or("", |slide| slide.body.as_str());
        new_text_slide(title, body)?
    } else {
        package.part(template_path)?.to_vec()
    };
    let new_path = next_slide_path(package)?;
    package.set_part(new_path.clone(), xml);
    let template_rels = relationships_part_name(template_path);
    let new_rels = relationships_part_name(&new_path);
    if let Some(rels) = package.optional_part(&template_rels).map(ToOwned::to_owned) {
        let rels = if blank {
            new_slide_relationships(&rels)?
        } else {
            clone_slide_notes(package, template_path, &new_path, &rels)?
        };
        package.set_part(new_rels, rels);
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
    let mut content_overrides = Vec::new();
    for notes in parse_relationships(slide_rels)?.into_iter().filter(|rel| {
        rel.relationship_type.ends_with("/notesSlide")
            && is_internal_target_mode(rel.target_mode.as_deref())
    }) {
        let source_part = resolve_relationship_target(source_slide, &notes.target)?;
        let notes_xml = package.part(&source_part)?.to_vec();
        let destination = next_collision_path(package, &source_part, &HashMap::new())?;
        if let Some(notes_rels) = package.optional_part(&relationships_part_name(&source_part)) {
            let mut backlinks = HashMap::new();
            for relationship in parse_relationships(notes_rels)?.into_iter().filter(|rel| {
                is_slide_relationship(&rel.relationship_type)
                    && is_internal_target_mode(rel.target_mode.as_deref())
            }) {
                // A notes page's backlink identifies its slide. Retain all
                // independent relationships (notes master, media, hyperlinks).
                if resolve_relationship_target(&source_part, &relationship.target)? == source_slide
                {
                    backlinks.insert(
                        relationship.id,
                        relative_target(&destination, destination_slide)?,
                    );
                }
            }
            let rewritten = modify_relationships(notes_rels, &HashSet::new(), &backlinks, &[])?;
            package.set_part(relationships_part_name(&destination), rewritten);
        }
        let content_types = parse_content_types(package.part(CONTENT_TYPES_PART)?)?;
        if let Some(content_type) = content_types.for_part(&source_part) {
            content_overrides.push((destination.clone(), content_type.to_owned()));
        }
        package.set_part(destination.clone(), notes_xml);
        targets.insert(notes.id, relative_target(destination_slide, &destination)?);
    }
    if targets.is_empty() {
        return Ok(slide_rels.to_vec());
    }
    if !content_overrides.is_empty() {
        let content_types =
            modify_content_types(package.part(CONTENT_TYPES_PART)?, &[], &content_overrides)?;
        package.set_part(CONTENT_TYPES_PART.to_owned(), content_types);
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
    let layout = relationships.into_iter().find(|relationship| {
        relationship.relationship_type.ends_with("/slideLayout")
            && is_internal_target_mode(relationship.target_mode.as_deref())
    });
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
    package.set_part(PRESENTATION_PART.to_owned(), presentation);
    package.set_part(PRESENTATION_RELS_PART.to_owned(), rels);
    package.set_part(CONTENT_TYPES_PART.to_owned(), content_types);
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
        || !is_internal_target_mode(relationship.target_mode.as_deref())
    {
        return Err(invalid_presentation(format!(
            "Invalid slide relationship: {}",
            relationship.id
        )));
    }
    let slide_path = resolve_relationship_target(PRESENTATION_PART, &relationship.target)?;
    let unreferenced_notes =
        collect_unreferenced_notes_slides(package, &list.refs, &relationships, index, &slide_path)?;
    let presentation = splice_presentation_xml(xml, removed_ref.span.clone(), &[])?;
    let rels = modify_relationships(
        package.part(PRESENTATION_RELS_PART)?,
        &HashSet::from([removed_ref.relationship_id.clone()]),
        &HashMap::new(),
        &[],
    )?;
    let mut removed_parts = Vec::with_capacity(1 + unreferenced_notes.len());
    removed_parts.push(slide_path.clone());
    removed_parts.extend(unreferenced_notes.iter().cloned());
    let content_types =
        modify_content_types(package.part(CONTENT_TYPES_PART)?, &removed_parts, &[])?;
    package.set_part(PRESENTATION_PART.to_owned(), presentation);
    package.set_part(PRESENTATION_RELS_PART.to_owned(), rels);
    package.set_part(CONTENT_TYPES_PART.to_owned(), content_types);
    package.remove_part(&slide_path);
    package.remove_part(&relationships_part_name(&slide_path));
    for notes_path in &unreferenced_notes {
        package.remove_part(notes_path);
        package.remove_part(&relationships_part_name(notes_path));
    }
    Ok(())
}

fn collect_slide_notes_targets(package: &Package<'_>, slide_path: &str) -> AppResult<Vec<String>> {
    let Some(rels_xml) = package.optional_part(&relationships_part_name(slide_path)) else {
        return Ok(Vec::new());
    };
    let mut targets = Vec::new();
    for relationship in parse_relationships(rels_xml)? {
        if relationship.relationship_type.ends_with("/notesSlide")
            && is_internal_target_mode(relationship.target_mode.as_deref())
        {
            targets.push(resolve_relationship_target(
                slide_path,
                &relationship.target,
            )?);
        }
    }
    Ok(targets)
}

fn collect_unreferenced_notes_slides(
    package: &Package<'_>,
    slide_refs: &[SlideRef],
    presentation_rels: &[Relationship],
    deleted_index: usize,
    deleted_slide_path: &str,
) -> AppResult<Vec<String>> {
    let candidates = collect_slide_notes_targets(package, deleted_slide_path)?;
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let by_id = presentation_rels
        .iter()
        .map(|relationship| (relationship.id.as_str(), relationship))
        .collect::<HashMap<_, _>>();
    let mut referenced_by_others = HashSet::new();
    for (idx, slide_ref) in slide_refs.iter().enumerate() {
        if idx == deleted_index {
            continue;
        }
        let Some(relationship) = by_id.get(slide_ref.relationship_id.as_str()) else {
            continue;
        };
        if !is_slide_relationship(&relationship.relationship_type)
            || !is_internal_target_mode(relationship.target_mode.as_deref())
        {
            continue;
        }
        let other_slide_path =
            resolve_relationship_target(PRESENTATION_PART, &relationship.target)?;
        for notes_path in collect_slide_notes_targets(package, &other_slide_path)? {
            referenced_by_others.insert(notes_path.to_ascii_lowercase());
        }
    }
    let mut seen = HashSet::new();
    let mut unreferenced = Vec::new();
    for notes_path in candidates {
        let folded = notes_path.to_ascii_lowercase();
        if !referenced_by_others.contains(&folded) && seen.insert(folded) {
            unreferenced.push(notes_path);
        }
    }
    Ok(unreferenced)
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
    let mut content_overrides = Vec::new();
    copy_part_graph(
        source,
        destination,
        source_slide,
        &destination_slide,
        destination_layout.as_deref(),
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
        destination.set_part(CONTENT_TYPES_PART.to_owned(), content_types);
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
    let data = source.part(source_part)?.to_vec();
    destination.set_part(destination_part.to_owned(), data);
    if !destination_part.ends_with(".rels") {
        if let Some(content_type) = source_types.for_part(source_part) {
            content_overrides.push((destination_part.to_owned(), content_type.to_owned()));
        }
    }

    let source_rels_name = relationships_part_name(source_part);
    let Some(source_rels) = source.optional_part(&source_rels_name) else {
        return Ok(());
    };
    let relationships = parse_relationships(source_rels)?;
    let mut target_updates = HashMap::new();
    for relationship in relationships {
        if is_external_target_mode(relationship.target_mode.as_deref()) {
            continue;
        }
        if !is_internal_target_mode(relationship.target_mode.as_deref()) {
            let mode = relationship.target_mode.as_deref().unwrap_or_default();
            return Err(invalid_presentation(format!(
                "Unsupported relationship TargetMode {mode} in {source_rels_name}"
            )));
        }
        let dependency_source = resolve_relationship_target(source_part, &relationship.target)?;
        if !source.contains(&dependency_source) {
            return Err(invalid_presentation(format!(
                "Imported relationship target is missing: {dependency_source}"
            )));
        }
        let dependency_destination = if relationship.relationship_type.ends_with("/slideLayout") {
            if let Some(layout) = destination_layout {
                layout.to_owned()
            } else {
                mapped_dependency_path(destination, &dependency_source, mapping)?
            }
        } else {
            mapped_dependency_path(destination, &dependency_source, mapping)?
        };
        target_updates.insert(
            relationship.id.clone(),
            relative_target(destination_part, &dependency_destination)?,
        );
        if dependency_destination != destination_layout.unwrap_or_default()
            && !destination.contains(&dependency_destination)
        {
            copy_part_graph(
                source,
                destination,
                &dependency_source,
                &dependency_destination,
                destination_layout,
                source_types,
                mapping,
                content_overrides,
                depth + 1,
            )?;
        }
    }
    let rewritten = modify_relationships(source_rels, &HashSet::new(), &target_updates, &[])?;
    destination.set_part(relationships_part_name(destination_part), rewritten);
    Ok(())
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
    let Some(rels) = package.optional_part(&rels_name) else {
        return Ok(None);
    };
    parse_relationships(rels)?
        .into_iter()
        .find(|relationship| {
            relationship.relationship_type.ends_with("/slideLayout")
                && is_internal_target_mode(relationship.target_mode.as_deref())
        })
        .map(|relationship| resolve_relationship_target(slide, &relationship.target))
        .transpose()
}
