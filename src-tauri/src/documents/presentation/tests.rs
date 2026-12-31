use super::*;

const RELS_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const P_NS: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

fn request(data: Vec<u8>, operation: PresentationEditOperation) -> PresentationEditRequest {
    PresentationEditRequest { data, operation }
}

#[test]
fn negative_slide_indexes_are_rejected_at_the_boundary() {
    let operations = [
        PresentationEditOperation::Inspect { slide_index: -1 },
        PresentationEditOperation::UpdateNotes {
            slide_index: -3,
            notes: "invalid".to_owned(),
        },
        PresentationEditOperation::Delete { slide_index: -2 },
        PresentationEditOperation::Add {
            after_slide_index: -1,
        },
        PresentationEditOperation::ReuseSlides {
            after_slide_index: -5,
            source_path: String::new(),
        },
    ];
    for operation in operations {
        let error = operation.validate_indexes().unwrap_err();
        assert_eq!(error.code, "presentation-node-not-found");
    }
    assert!(PresentationEditOperation::Delete { slide_index: 0 }
        .validate_indexes()
        .is_ok());
}

#[test]
fn slide_index_bounds_are_enforced_not_clamped() {
    assert_eq!(require_slide_index(0, 3).unwrap(), 0);
    assert_eq!(require_slide_index(2, 3).unwrap(), 2);
    let error = require_slide_index(3, 3).unwrap_err();
    assert_eq!(error.code, "presentation-node-not-found");
    let error = require_slide_index(99, 3).unwrap_err();
    assert_eq!(error.code, "presentation-node-not-found");
}

#[test]
fn after_anchor_allows_append_but_rejects_beyond_end() {
    assert_eq!(require_after_anchor(0, 3).unwrap(), 0);
    assert_eq!(require_after_anchor(2, 3).unwrap(), 2);
    // `slide_count` means append; it anchors to the last existing slide.
    assert_eq!(require_after_anchor(3, 3).unwrap(), 2);
    let error = require_after_anchor(4, 3).unwrap_err();
    assert_eq!(error.code, "presentation-node-not-found");
}

fn make_pptx(slides: &[(&str, &str)], marker: &[u8]) -> Vec<u8> {
    let mut entries = BTreeMap::new();
    let slide_overrides = (1..=slides.len())
        .map(|index| {
            format!(
                "<Override PartName=\"/ppt/slides/slide{index}.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/>"
            )
        })
        .collect::<String>();
    entries.insert(
        CONTENT_TYPES_PART.to_owned(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"bin\" ContentType=\"application/octet-stream\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/>{slide_overrides}<Override PartName=\"/ppt/slideLayouts/slideLayout1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml\"/></Types>"
        )
        .into_bytes(),
    );
    entries.insert(
        "_rels/.rels".to_owned(),
        format!(
            "<Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>"
        )
        .into_bytes(),
    );
    let ids = (1..=slides.len())
        .map(|index| format!("<p:sldId id=\"{}\" r:id=\"rId{}\"/>", 255 + index, index))
        .collect::<String>();
    entries.insert(
        PRESENTATION_PART.to_owned(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{A_NS}\" xmlns:r=\"{R_NS}\" xmlns:p=\"{P_NS}\"><p:sldIdLst>{ids}</p:sldIdLst><p:extLst><p:ext uri=\"unknown-pres-extension\"/></p:extLst></p:presentation>"
        )
        .into_bytes(),
    );
    let relationships = (1..=slides.len())
        .map(|index| {
            format!(
                "<Relationship Id=\"rId{index}\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide{index}.xml\"/>"
            )
        })
        .collect::<String>();
    entries.insert(
        PRESENTATION_RELS_PART.to_owned(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{RELS_NS}\">{relationships}<Relationship Id=\"rId99\" Type=\"urn:example:unknown\" Target=\"../custom/opaque.bin\"/></Relationships>"
        )
        .into_bytes(),
    );
    entries.insert(
        "ppt/slideLayouts/slideLayout1.xml".to_owned(),
        format!(
            "<p:sldLayout xmlns:a=\"{A_NS}\" xmlns:r=\"{R_NS}\" xmlns:p=\"{P_NS}\"><p:cSld><p:spTree/></p:cSld></p:sldLayout>"
        )
        .into_bytes(),
    );
    entries.insert("ppt/media/image1.bin".to_owned(), marker.to_vec());
    entries.insert(
        "ppt/customData/slide.bin".to_owned(),
        [b"custom-data:".as_slice(), marker].concat(),
    );
    entries.insert(
        "custom/opaque.bin".to_owned(),
        b"opaque-unknown-part".to_vec(),
    );
    for (offset, (title, body)) in slides.iter().enumerate() {
        let index = offset + 1;
        entries.insert(
            format!("ppt/slides/slide{index}.xml"),
            slide_xml(title, body).into_bytes(),
        );
        entries.insert(
            format!("ppt/slides/_rels/slide{index}.xml.rels"),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId1\" Type=\"{R_NS}/slideLayout\" Target=\"../slideLayouts/slideLayout1.xml\"/><Relationship Id=\"rId2\" Type=\"{R_NS}/image\" Target=\"../media/image1.bin\"/><Relationship Id=\"rId8\" Type=\"urn:example:unknown-internal\" Target=\"../customData/slide.bin\"/><Relationship Id=\"rId9\" Type=\"urn:example:unknown-external\" Target=\"https://example.invalid/kept\" TargetMode=\"External\"/></Relationships>"
            )
            .into_bytes(),
        );
    }
    write_test_zip(entries)
}

fn slide_xml(title: &str, body: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{A_NS}\" xmlns:r=\"{R_NS}\" xmlns:p=\"{P_NS}\"><p:cSld><p:spTree data-unknown=\"kept\"><p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"Title\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"title\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{}</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id=\"3\" name=\"Body\"/><p:cNvSpPr/><p:nvPr><p:ph type=\"body\"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:extLst><p:ext uri=\"unknown-slide-extension\"/></p:extLst></p:sld>",
        quick_xml::escape::escape(title),
        quick_xml::escape::escape(body),
    )
}

fn write_test_zip(entries: BTreeMap<String, Vec<u8>>) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    writer.set_comment("opaque-test-comment");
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

fn read_test_zip(data: &[u8]) -> BTreeMap<String, Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(data)).unwrap();
    let mut entries = BTreeMap::new();
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).unwrap();
        let name = file.name().to_owned();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        entries.insert(name, bytes);
    }
    entries
}

fn test_png(marker: &[u8]) -> Vec<u8> {
    test_png_with_dimensions(1, 1, marker)
}

fn test_png_with_dimensions(width: u32, height: u32, marker: &[u8]) -> Vec<u8> {
    let pixel = [
        marker.first().copied().unwrap_or(0),
        marker.get(1).copied().unwrap_or(0),
        marker.get(2).copied().unwrap_or(0),
        255,
    ];
    let mut pixels = Vec::with_capacity(width as usize * height as usize * 4);
    for _ in 0..u64::from(width) * u64::from(height) {
        pixels.extend_from_slice(&pixel);
    }
    let mut output = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut output, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&pixels)
            .unwrap();
    }
    output
}

fn corrupt_png_chunk_crc(mut data: Vec<u8>, chunk_type: &[u8; 4]) -> Vec<u8> {
    let type_offset = data
        .windows(chunk_type.len())
        .position(|window| window == chunk_type)
        .expect("PNG chunk is present");
    let length = u32::from_be_bytes(
        data[type_offset - 4..type_offset]
            .try_into()
            .expect("PNG chunk length"),
    ) as usize;
    let crc_offset = type_offset + chunk_type.len() + length;
    data[crc_offset] ^= 0xff;
    data
}

fn insert_bad_ancillary_png_chunk(mut data: Vec<u8>) -> Vec<u8> {
    let iend_type_offset = data
        .windows(4)
        .position(|window| window == b"IEND")
        .expect("PNG IEND chunk is present");
    let chunk_offset = iend_type_offset - 4;
    // The zero CRC is intentionally invalid for the tEXt payload. This
    // verifies that ancillary CRC errors are not silently skipped.
    let chunk = [0, 0, 0, 1, b't', b'E', b'X', b't', b'x', 0, 0, 0, 0];
    data.splice(chunk_offset..chunk_offset, chunk);
    data
}

fn with_cross_slide_relationships(data: Vec<u8>) -> Vec<u8> {
    let mut entries = read_test_zip(&data);
    for (from, to) in [(1, 2), (2, 1)] {
        let path = format!("ppt/slides/_rels/slide{from}.xml.rels");
        let xml = String::from_utf8(entries.remove(&path).unwrap()).unwrap();
        let relationship = format!(
            "<Relationship Id=\"rId7\" Type=\"{SLIDE_RELATIONSHIP_TYPE}\" Target=\"slide{to}.xml\"/>"
        );
        entries.insert(
            path,
            xml.replace(
                "</Relationships>",
                &format!("{relationship}</Relationships>"),
            )
            .into_bytes(),
        );
    }
    write_test_zip(entries)
}

fn with_legacy_metafiles(data: Vec<u8>) -> Vec<u8> {
    let mut entries = read_test_zip(&data);
    entries.insert("ppt/media/image1.wmf".to_owned(), b"wmf-source".to_vec());
    entries.insert("ppt/media/image2.EMF".to_owned(), b"emf-source".to_vec());
    entries.insert("ppt/media/image1.png".to_owned(), test_png(b"existing"));

    let content_types = String::from_utf8(entries.remove(CONTENT_TYPES_PART).unwrap()).unwrap();
    entries.insert(
        CONTENT_TYPES_PART.to_owned(),
        content_types
            .replace(
                "</Types>",
                "<Default Extension=\"wmf\" ContentType=\"image/x-wmf\"/><Default Extension=\"png\" ContentType=\"image/png\"/><Override PartName=\"/ppt/media/image2.EMF\" ContentType=\"image/x-emf\"/></Types>",
            )
            .into_bytes(),
    );
    let rels_path = "ppt/slides/_rels/slide1.xml.rels";
    let relationships = String::from_utf8(entries.remove(rels_path).unwrap()).unwrap();
    entries.insert(
        rels_path.to_owned(),
        relationships
            .replace(
                "</Relationships>",
                &format!(
                    "<Relationship Id=\"rId20\" Type=\"{R_NS}/image\" Target=\"../media/image1.wmf\" data-unknown=\"kept\"/><Relationship Id=\"rId21\" Type=\"{R_NS}/image\" Target=\"/ppt/media/image2.EMF\"/><Relationship Id=\"rId22\" Type=\"{R_NS}/image\" Target=\"https://example.invalid/external.wmf\" TargetMode=\"External\"/></Relationships>"
                ),
            )
            .into_bytes(),
    );
    write_test_zip(entries)
}

fn read_zip_part(data: &[u8], name: &str) -> Vec<u8> {
    let mut archive = ZipArchive::new(Cursor::new(data)).unwrap();
    let mut file = archive.by_name(name).unwrap();
    let mut output = Vec::new();
    file.read_to_end(&mut output).unwrap();
    output
}

fn inspect(data: Vec<u8>, index: isize) -> PresentationSlideText {
    edit(
        request(
            data,
            PresentationEditOperation::Inspect { slide_index: index },
        ),
        None,
    )
    .unwrap()
    .slide
    .unwrap()
}

#[test]
fn wire_shape_accepts_all_frontend_camel_case_operations() {
    let operations = [
        serde_json::json!({ "type": "inspect", "slideIndex": 2 }),
        serde_json::json!({ "type": "add", "afterSlideIndex": 2 }),
        serde_json::json!({
            "type": "updateText",
            "slideIndex": 2,
            "title": "Title",
            "body": "Body"
        }),
        serde_json::json!({
            "type": "updateNodeText",
            "slideIndex": 2,
            "nodeId": "7",
            "text": "updated"
        }),
        serde_json::json!({
            "type": "updateNodeText",
            "slideIndex": 2,
            "nodeId": "7",
            "text": "updated",
            "occurrence": 1
        }),
        serde_json::json!({ "type": "duplicate", "slideIndex": 2 }),
        serde_json::json!({ "type": "delete", "slideIndex": 2 }),
        serde_json::json!({
            "type": "importOutline",
            "afterSlideIndex": 2,
            "slides": [{ "title": "Outline", "body": "Text" }]
        }),
        serde_json::json!({
            "type": "reuseSlides",
            "afterSlideIndex": 2,
            "sourcePath": "granted-source.pptx"
        }),
    ];
    for operation in operations {
        let decoded = serde_json::from_value::<PresentationEditRequest>(serde_json::json!({
            "data": [80, 75],
            "operation": operation
        }));
        assert!(decoded.is_ok());
    }

    let encoded = serde_json::to_value(result(Some(vec![80, 75]), 3, 1, None)).unwrap();
    assert_eq!(encoded["data"], serde_json::json!([80, 75]));
    assert_eq!(encoded["slideCount"], 3);
    assert_eq!(encoded["currentSlideIndex"], 1);
    assert_eq!(encoded["converter"], "powerpoint");
    assert_eq!(encoded["normalizedWmfCount"], 0);
}

#[test]
fn text_edits_fill_valid_empty_text_bodies() {
    let xml = slide_xml("Old title", "Old body")
        .replace("<a:r><a:t>Old title</a:t></a:r>", "<a:endParaRPr/>")
        .replace("<a:r><a:t>Old body</a:t></a:r>", "<a:endParaRPr/>");
    let updated = update_slide_text(xml.as_bytes(), "New title", "New body").unwrap();
    let shapes = parse_shapes(&updated).unwrap();
    let (title, body) = select_title_and_body(&shapes);
    assert_eq!(title.unwrap().text, "New title");
    assert_eq!(body.unwrap().text, "New body");
}

#[test]
fn inspect_update_text_and_node_text_preserve_unknown_parts_and_relationships() {
    let input = make_pptx(&[("First", "One"), ("Second", "Two")], b"dest-media");
    let untouched_input = input.clone();
    let original_slide_rels = read_zip_part(&input, "ppt/slides/_rels/slide1.xml.rels");
    let result = edit(
        request(
            input,
            PresentationEditOperation::UpdateText {
                slide_index: 0,
                title: "Roadmap & goals".to_owned(),
                body: "Alpha < Beta".to_owned(),
            },
        ),
        None,
    )
    .unwrap();
    let output = result.data.unwrap();
    assert_eq!(result.slide_count, 2);
    assert_eq!(
        read_zip_part(&output, "custom/opaque.bin"),
        b"opaque-unknown-part"
    );
    assert_eq!(
        read_zip_part(&output, "ppt/slides/_rels/slide1.xml.rels"),
        original_slide_rels
    );
    let archive = ZipArchive::new(Cursor::new(&output)).unwrap();
    assert_eq!(archive.comment(), b"opaque-test-comment");
    assert_eq!(
        inspect(output.clone(), 0),
        PresentationSlideText {
            title: "Roadmap & goals".to_owned(),
            body: "Alpha < Beta".to_owned(),
            notes: String::new(),
        }
    );
    let node_result = edit(
        request(
            output,
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "3".to_owned(),
                text: "Node-specific edit".to_owned(),
                occurrence: None,
            },
        ),
        None,
    )
    .unwrap();
    assert_eq!(
        inspect(node_result.data.unwrap(), 0).body,
        "Node-specific edit"
    );
    assert_eq!(
        untouched_input,
        make_pptx(&[("First", "One"), ("Second", "Two")], b"dest-media")
    );
}

#[test]
fn duplicate_slide_copies_notes_and_relinks_the_slide_without_touching_the_original() {
    const NOTE: &str = "ppt/notesSlides/notesSlide1.xml";
    const SLIDE: &str = "ppt/slides/slide1.xml";
    let input = make_pptx(&[("First", "One")], b"media");
    let mut package = Package::open(&input).unwrap();
    let note_content = "<notes>Keep the presenter’s notes</notes>".as_bytes();
    let notes_type = "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";
    let types = modify_content_types(
        package.part(CONTENT_TYPES_PART).unwrap(),
        &[],
        &[(NOTE.to_owned(), notes_type.to_owned())],
    )
    .unwrap();
    package.set_part(CONTENT_TYPES_PART.to_owned(), types);
    let slide_rels_name = relationships_part_name(SLIDE);
    let slide_rels = modify_relationships(
        package.part(&slide_rels_name).unwrap(),
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: "rId5".to_owned(),
            relationship_type: format!("{R_NS}/notesSlide"),
            target: "../notesSlides/notesSlide1.xml".to_owned(),
            target_mode: None,
        }],
    )
    .unwrap();
    let note_rels = format!(
        r#"<Relationships xmlns="{RELS_NS}"><Relationship Id="rId1" Type="{R_NS}/slide" Target="../slides/slide1.xml"/><Relationship Id="rId2" Type="{R_NS}/notesMaster" Target="../notesMasters/notesMaster1.xml"/></Relationships>"#,
    ).into_bytes();
    package.set_part(slide_rels_name.clone(), slide_rels.clone());
    package.set_part(relationships_part_name(NOTE), note_rels.clone());
    package.set_part(NOTE.to_owned(), note_content.to_vec());
    let duplicated = edit(
        request(
            package.finish().unwrap(),
            PresentationEditOperation::Duplicate { slide_index: 0 },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let opened = Package::open(&duplicated).unwrap();
    let slides = slide_order(&opened).unwrap();
    let new_slide_rels =
        parse_relationships(opened.part(&relationships_part_name(&slides[1])).unwrap()).unwrap();
    let note_link = new_slide_rels.iter().find(|rel| rel.id == "rId5").unwrap();
    let second_note = resolve_relationship_target(&slides[1], &note_link.target).unwrap();
    assert_ne!(second_note, NOTE);
    assert_eq!(opened.part(&second_note).unwrap(), note_content);
    let cloned_note_rels =
        parse_relationships(opened.part(&relationships_part_name(&second_note)).unwrap()).unwrap();
    assert_eq!(
        resolve_relationship_target(&second_note, &cloned_note_rels[0].target).unwrap(),
        slides[1],
    );
    assert_eq!(
        cloned_note_rels[1].target,
        "../notesMasters/notesMaster1.xml"
    );
    let types = parse_content_types(opened.part(CONTENT_TYPES_PART).unwrap()).unwrap();
    assert_eq!(types.for_part(&second_note), Some(notes_type));
    assert_eq!(opened.part(&slide_rels_name).unwrap(), slide_rels);
    assert_eq!(
        opened.part(&relationships_part_name(NOTE)).unwrap(),
        note_rels
    );
}

#[test]
fn slide_list_edits_preserve_existing_extensions_and_namespace_aliases() {
    let input = make_pptx(&[("First", "One"), ("Second", "Two")], b"media");
    let mut package = Package::open(&input).unwrap();
    let second = r#"<s:sldId id="257" rel:id="rId2" xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ext:flag="keep"><s:extLst><s:ext uri="saved-extension"><ext:sldId>metadata</ext:sldId></s:ext></s:extLst></s:sldId>"#;
    let original = format!(
        r#"<s:presentation xmlns:s="{P_NS}" xmlns:rel="{R_NS}" xmlns:ext="urn:custom"><s:sldIdLst><s:sldId id="256" rel:id="rId1"/><!--keep-->{second}</s:sldIdLst><s:extLst><ext:sldIdLst/></s:extLst></s:presentation>"#,
    );
    package.set_part(PRESENTATION_PART.to_owned(), original.into_bytes());
    let input = package.finish().unwrap();
    let result = edit(
        request(
            input,
            PresentationEditOperation::Add {
                after_slide_index: 0,
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    assert_eq!(inspect(result.clone(), 0).title, "First");
    assert_eq!(inspect(result.clone(), 2).title, "Second");
    let xml = String::from_utf8(read_zip_part(&result, PRESENTATION_PART)).unwrap();
    assert!(xml.contains(second));
    assert!(xml.contains("<!--keep-->"));
    assert!(xml.contains("<s:sldId id=\"258\""));
    let result = edit(
        request(result, PresentationEditOperation::Delete { slide_index: 0 }),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    let xml = String::from_utf8(read_zip_part(&result, PRESENTATION_PART)).unwrap();
    assert!(!xml.contains("rel:id=\"rId1\""));
    assert!(xml.contains(second));
    assert_eq!(inspect(result, 1).title, "Second");
}

#[test]
fn add_duplicate_and_delete_update_slide_order_and_content_types() {
    let input = make_pptx(&[("First", "One"), ("Second", "Two")], b"media");
    let added = edit(
        request(
            input.clone(),
            PresentationEditOperation::Add {
                after_slide_index: 0,
            },
        ),
        None,
    )
    .unwrap();
    assert_eq!((added.slide_count, added.current_slide_index), (3, 1));
    let added_data = added.data.unwrap();
    assert_eq!(
        inspect(added_data.clone(), 1),
        PresentationSlideText {
            title: String::new(),
            body: String::new(),
            notes: String::new(),
        }
    );
    let content_types = String::from_utf8(read_zip_part(&added_data, CONTENT_TYPES_PART)).unwrap();
    assert!(content_types.contains("/ppt/slides/slide3.xml"));
    let added_slide =
        String::from_utf8(read_zip_part(&added_data, "ppt/slides/slide3.xml")).unwrap();
    assert!(!added_slide.contains("unknown-slide-extension"));
    let added_relationships = parse_relationships(&read_zip_part(
        &added_data,
        "ppt/slides/_rels/slide3.xml.rels",
    ))
    .unwrap();
    assert_eq!(added_relationships.len(), 1);
    assert!(added_relationships[0]
        .relationship_type
        .ends_with("/slideLayout"));
    let presentation_rels =
        String::from_utf8(read_zip_part(&added_data, PRESENTATION_RELS_PART)).unwrap();
    assert!(presentation_rels.contains("urn:example:unknown"));

    let duplicated = edit(
        request(
            input.clone(),
            PresentationEditOperation::Duplicate { slide_index: 0 },
        ),
        None,
    )
    .unwrap();
    assert_eq!(
        (duplicated.slide_count, duplicated.current_slide_index),
        (3, 1)
    );
    assert_eq!(inspect(duplicated.data.unwrap(), 1).title, "First");

    let deleted = edit(
        request(input, PresentationEditOperation::Delete { slide_index: 0 }),
        None,
    )
    .unwrap();
    assert_eq!((deleted.slide_count, deleted.current_slide_index), (1, 0));
    let deleted_data = deleted.data.unwrap();
    assert_eq!(inspect(deleted_data.clone(), 0).title, "Second");
    let content_types =
        String::from_utf8(read_zip_part(&deleted_data, CONTENT_TYPES_PART)).unwrap();
    assert!(!content_types.contains("/ppt/slides/slide1.xml"));
    assert_eq!(
        read_zip_part(&deleted_data, "custom/opaque.bin"),
        b"opaque-unknown-part"
    );
}

#[test]
fn outline_import_and_slide_reuse_preserve_order_and_remap_media_conflicts() {
    let destination = make_pptx(&[("Dest A", "A"), ("Dest B", "B")], b"dest-media");
    let outlined = edit(
        request(
            destination.clone(),
            PresentationEditOperation::ImportOutline {
                after_slide_index: 0,
                slides: vec![
                    PresentationSlideText {
                        title: "Outline 1".to_owned(),
                        body: "Body 1".to_owned(),
                        notes: String::new(),
                    },
                    PresentationSlideText {
                        title: "Outline 2".to_owned(),
                        body: "Body 2".to_owned(),
                        notes: String::new(),
                    },
                ],
            },
        ),
        None,
    )
    .unwrap();
    let outlined_data = outlined.data.unwrap();
    assert_eq!((outlined.slide_count, outlined.current_slide_index), (4, 1));
    assert_eq!(inspect(outlined_data.clone(), 1).title, "Outline 1");
    assert_eq!(inspect(outlined_data, 2).title, "Outline 2");

    let source = with_cross_slide_relationships(make_pptx(
        &[("Source 1", "Source body 1"), ("Source 2", "Source body 2")],
        b"source-media",
    ));
    let reused = edit(
        request(
            destination,
            PresentationEditOperation::ReuseSlides {
                after_slide_index: 0,
                source_path: "granted-source.pptx".to_owned(),
            },
        ),
        Some(&source),
    )
    .unwrap();
    assert_eq!((reused.slide_count, reused.current_slide_index), (4, 1));
    let reused_data = reused.data.unwrap();
    assert_eq!(inspect(reused_data.clone(), 1).title, "Source 1");
    assert_eq!(inspect(reused_data.clone(), 2).title, "Source 2");
    assert_eq!(
        read_zip_part(&reused_data, "ppt/media/image1.bin"),
        b"dest-media"
    );
    assert_eq!(
        read_zip_part(&reused_data, "ppt/media/image1_wae1.bin"),
        b"source-media"
    );
    let imported_rels = String::from_utf8(read_zip_part(
        &reused_data,
        "ppt/slides/_rels/slide3.xml.rels",
    ))
    .unwrap();
    assert!(imported_rels.contains("../media/image1_wae1.bin"));
    assert!(imported_rels.contains("../customData/slide_wae1.bin"));
    assert!(imported_rels.contains("urn:example:unknown-internal"));
    assert!(imported_rels.contains("urn:example:unknown-external"));
    assert!(imported_rels.contains("Target=\"slide4.xml\""));
    let second_imported_rels = String::from_utf8(read_zip_part(
        &reused_data,
        "ppt/slides/_rels/slide4.xml.rels",
    ))
    .unwrap();
    assert!(second_imported_rels.contains("Target=\"slide3.xml\""));
    assert_eq!(
        read_zip_part(&reused_data, "ppt/customData/slide_wae1.bin"),
        b"custom-data:source-media"
    );
}

#[test]
fn legacy_metafile_replacement_is_transactional_and_preserves_unknown_parts() {
    let input = with_legacy_metafiles(make_pptx(&[("Only", "Slide")], b"media"));
    let metafiles = extract_legacy_presentation_metafiles(&input).unwrap();
    assert_eq!(metafiles.len(), 2);
    assert!(metafiles
        .iter()
        .any(|item| item.package_path == "ppt/media/image1.wmf" && item.data == b"wmf-source"));
    assert!(metafiles
        .iter()
        .any(|item| item.package_path == "ppt/media/image2.EMF" && item.data == b"emf-source"));

    let converted = BTreeMap::from([
        ("ppt/media/image1.wmf".to_owned(), test_png(b"wmf-png")),
        ("ppt/media/image2.EMF".to_owned(), test_png(b"emf-png")),
    ]);
    let (output, count) = replace_legacy_presentation_metafiles(&input, converted).unwrap();
    assert_eq!(count, 2);

    let entries = read_test_zip(&output);
    assert!(!entries.contains_key("ppt/media/image1.wmf"));
    assert!(!entries.contains_key("ppt/media/image2.EMF"));
    assert_eq!(entries["ppt/media/image1.png"], test_png(b"existing"));
    assert_eq!(entries["ppt/media/image1_wae1.png"], test_png(b"wmf-png"));
    assert_eq!(entries["ppt/media/image2.png"], test_png(b"emf-png"));
    assert_eq!(entries["custom/opaque.bin"], b"opaque-unknown-part");
    assert_eq!(
        entries[PRESENTATION_PART],
        read_test_zip(&input)[PRESENTATION_PART]
    );

    let relationships =
        String::from_utf8(entries["ppt/slides/_rels/slide1.xml.rels"].clone()).unwrap();
    assert!(relationships.contains("Target=\"../media/image1_wae1.png\""));
    assert!(relationships.contains("Target=\"/ppt/media/image2.png\""));
    assert!(relationships.contains("data-unknown=\"kept\""));
    assert!(relationships.contains("https://example.invalid/external.wmf"));

    let content_types = String::from_utf8(entries[CONTENT_TYPES_PART].clone()).unwrap();
    assert!(!content_types.contains("PartName=\"/ppt/media/image2.EMF\""));
    assert!(content_types.contains("PartName=\"/ppt/media/image1_wae1.png\""));
    assert!(content_types.contains("PartName=\"/ppt/media/image2.png\""));
    assert!(content_types.contains("Extension=\"wmf\""));

    let archive = ZipArchive::new(Cursor::new(&output)).unwrap();
    assert_eq!(archive.comment(), b"opaque-test-comment");
}

#[test]
fn legacy_metafile_replacement_changes_only_successful_items() {
    let input = with_legacy_metafiles(make_pptx(&[("Only", "Slide")], b"media"));
    let converted = BTreeMap::from([("ppt/media/image1.wmf".to_owned(), test_png(b"wmf-png"))]);
    let (output, count) = replace_legacy_presentation_metafiles(&input, converted).unwrap();
    assert_eq!(count, 1);

    let entries = read_test_zip(&output);
    assert!(!entries.contains_key("ppt/media/image1.wmf"));
    assert!(entries.contains_key("ppt/media/image1_wae1.png"));
    assert_eq!(entries["ppt/media/image2.EMF"], b"emf-source");

    let relationships =
        String::from_utf8(entries["ppt/slides/_rels/slide1.xml.rels"].clone()).unwrap();
    assert!(relationships.contains("Target=\"../media/image1_wae1.png\""));
    assert!(relationships.contains("Target=\"/ppt/media/image2.EMF\""));
    assert!(relationships.contains("https://example.invalid/external.wmf"));
    assert!(relationships.contains("data-unknown=\"kept\""));

    let content_types = String::from_utf8(entries[CONTENT_TYPES_PART].clone()).unwrap();
    assert!(content_types.contains("PartName=\"/ppt/media/image1_wae1.png\""));
    assert!(content_types.contains("PartName=\"/ppt/media/image2.EMF\""));
    assert!(content_types.contains("ContentType=\"image/x-emf\""));
}

#[test]
fn legacy_metafile_replacement_rewrites_case_varied_and_root_level_relationship_parts() {
    let mut entries = read_test_zip(&with_legacy_metafiles(make_pptx(
        &[("Only", "Slide")],
        b"media",
    )));
    let slide_rels = entries
        .remove("ppt/slides/_rels/slide1.xml.rels")
        .expect("slide1 relationships exist");
    entries.insert("PPT/SLIDES/_RELS/SLIDE1.XML.RELS".to_owned(), slide_rels);
    entries.insert(
        "_RELS/Presentation.xml.RELS".to_owned(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId30\" Type=\"{R_NS}/image\" Target=\"ppt/media/image1.wmf\"/></Relationships>"
        )
        .into_bytes(),
    );
    let input = write_test_zip(entries);

    let converted = BTreeMap::from([("ppt/media/image1.wmf".to_owned(), test_png(b"wmf-png"))]);
    let (output, count) = replace_legacy_presentation_metafiles(&input, converted).unwrap();
    assert_eq!(count, 1);

    let out_entries = read_test_zip(&output);
    assert!(!out_entries.contains_key("ppt/media/image1.wmf"));
    assert_eq!(
        out_entries["ppt/media/image1_wae1.png"],
        test_png(b"wmf-png")
    );

    let nested_rels =
        String::from_utf8(out_entries["PPT/SLIDES/_RELS/SLIDE1.XML.RELS"].clone()).unwrap();
    assert!(!nested_rels.contains("image1.wmf"));
    assert!(nested_rels.contains("Target=\"../media/image1_wae1.png\""));

    let root_rels = String::from_utf8(out_entries["_RELS/Presentation.xml.RELS"].clone()).unwrap();
    assert!(!root_rels.contains("image1.wmf"));
    assert!(root_rels.contains("Target=\"ppt/media/image1_wae1.png\""));
}

#[test]
fn rasterized_png_validation_checks_dimensions_checksums_and_end() {
    let valid = test_png(b"valid");
    validate_rasterized_png("ppt/media/valid.wmf", &valid).unwrap();

    let oversized = test_png_with_dimensions(MAX_RASTERIZED_IMAGE_DIMENSION + 1, 1, b"wide");
    assert!(validate_rasterized_png("ppt/media/wide.wmf", &oversized).is_err());

    let corrupt_idat = corrupt_png_chunk_crc(valid.clone(), b"IDAT");
    assert!(validate_rasterized_png("ppt/media/bad-idat.wmf", &corrupt_idat).is_err());

    let corrupt_ancillary = insert_bad_ancillary_png_chunk(valid.clone());
    assert!(validate_rasterized_png("ppt/media/bad-ancillary.wmf", &corrupt_ancillary).is_err());

    let mut trailing = valid;
    trailing.extend_from_slice(b"unexpected");
    assert!(validate_rasterized_png("ppt/media/trailing.wmf", &trailing).is_err());
}

#[test]
fn invalid_or_unmatched_metafile_outputs_are_never_counted() {
    let input = with_legacy_metafiles(make_pptx(&[("Only", "Slide")], b"media"));
    let invalid = BTreeMap::from([("ppt/media/image1.wmf".to_owned(), b"not-a-png".to_vec())]);
    assert_eq!(
        replace_legacy_presentation_metafiles(&input, invalid)
            .unwrap_err()
            .code,
        "invalid-presentation"
    );

    let unmatched = BTreeMap::from([("ppt/media/missing.wmf".to_owned(), test_png(b"unused"))]);
    let (output, count) = replace_legacy_presentation_metafiles(&input, unmatched).unwrap();
    assert_eq!(count, 0);
    assert_eq!(output, input);
}

#[test]
fn unsafe_zip_names_dtds_and_merged_output_limits_are_rejected() {
    for name in ["../escape.bin", "ppt/./escape.bin", "ppt\\escape.bin"] {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(name, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(b"unsafe").unwrap();
        let data = writer.finish().unwrap().into_inner();
        let error = match Package::open(&data) {
            Ok(_) => panic!("unsafe package name was accepted: {name}"),
            Err(error) => error,
        };
        assert_eq!(error.code, "invalid-presentation");
    }

    let dtd = br#"<?xml version="1.0"?><!DOCTYPE presentation [<!ENTITY x "bad">]><p:presentation xmlns:p="urn:p"><p:sldIdLst/></p:presentation>"#;
    assert_eq!(
        parse_slide_refs(dtd).unwrap_err().code,
        "invalid-presentation"
    );

    let package = Package::from_test_parts([
        ("one.bin".to_owned(), vec![1, 2, 3]),
        ("two.bin".to_owned(), vec![4, 5, 6]),
    ]);
    package.validate_active_limits(2, 3, 6).unwrap();
    assert!(package.validate_active_limits(1, 3, 6).is_err());
    assert!(package.validate_active_limits(2, 2, 6).is_err());
    assert!(package.validate_active_limits(2, 3, 5).is_err());
}

#[test]
fn failed_edit_does_not_mutate_the_input_and_legacy_ppt_is_structured() {
    let input = make_pptx(&[("Only", "Slide")], b"media");
    let original = input.clone();
    let error = edit(
        request(input, PresentationEditOperation::Delete { slide_index: 0 }),
        None,
    )
    .unwrap_err();
    assert_eq!(error.code, "presentation-cannot-delete-only-slide");
    assert_eq!(original, make_pptx(&[("Only", "Slide")], b"media"));

    let legacy = vec![0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    let error = edit(
        request(
            legacy,
            PresentationEditOperation::Inspect { slide_index: 0 },
        ),
        None,
    )
    .unwrap_err();
    assert_eq!(error.code, "dependency-missing");
}

#[test]
fn added_text_does_not_duplicate_picture_group_or_connector_ids() {
    let xml = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name="Group"/></p:nvGrpSpPr><p:pic><p:nvPicPr><p:cNvPr id="2" name="Photo"/></p:nvPicPr></p:pic><p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4294967295" name="Line"/></p:nvCxnSpPr></p:cxnSp></p:spTree></p:cSld></p:sld>"#
    );
    let output = update_slide_text(xml.as_bytes(), "Title", "Body").unwrap();
    let shape_ids: Vec<_> = parse_shapes(&output)
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(shape_ids, ["3", "4"]);
    let saved = String::from_utf8(output).unwrap();
    assert!(saved.contains(r#"id="2" name="Photo""#));
    assert!(saved.contains(r#"id="4294967295" name="Line""#));
}

#[test]
fn adding_slide_with_highest_valid_id_uses_a_hole_not_an_invalid_value() {
    let mut parts = read_test_zip(&make_pptx(&[("high", "slide")], b"independent"));
    let manifest = String::from_utf8(parts.remove(PRESENTATION_PART).unwrap()).unwrap();
    let manifest = manifest.replace(r#"id="256""#, r#"id="2147483647""#);
    parts.insert(PRESENTATION_PART.to_owned(), manifest.into_bytes());
    let result = edit(
        request(
            write_test_zip(parts),
            PresentationEditOperation::Add {
                after_slide_index: 0,
            },
        ),
        None,
    )
    .unwrap();
    let data = result.data.unwrap();
    let manifest = read_zip_part(&data, PRESENTATION_PART);
    let ids: Vec<_> = parse_slide_refs(&manifest)
        .unwrap()
        .refs
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(ids, [2147483647, 256]);
}

#[test]
fn part_allocation_avoids_case_insensitive_zip_collisions() {
    // Rename slide1 to Slide2.xml (capital S) and include Image1.PNG so
    // case-sensitive allocators would collide with slide2.xml / image1.png.
    let mut parts = read_test_zip(&make_pptx(&[("Upper", "Slide")], b"media"));
    let slide = parts.remove("ppt/slides/slide1.xml").unwrap();
    parts.insert("ppt/slides/Slide2.xml".to_owned(), slide);
    let rels = String::from_utf8(parts.remove(PRESENTATION_RELS_PART).unwrap()).unwrap();
    parts.insert(
        PRESENTATION_RELS_PART.to_owned(),
        rels.replace("slides/slide1.xml", "slides/Slide2.xml")
            .into_bytes(),
    );
    let types = String::from_utf8(parts.remove(CONTENT_TYPES_PART).unwrap()).unwrap();
    parts.insert(
        CONTENT_TYPES_PART.to_owned(),
        types
            .replace("/ppt/slides/slide1.xml", "/ppt/slides/Slide2.xml")
            .into_bytes(),
    );
    parts.insert("ppt/media/Image1.PNG".to_owned(), b"png".to_vec());
    let pptx = write_test_zip(parts);

    // Adding a slide must not emit a colliding lowercase ppt/slides/slide2.xml.
    let added = edit(
        request(
            pptx.clone(),
            PresentationEditOperation::Add {
                after_slide_index: 0,
            },
        ),
        None,
    )
    .unwrap();
    let out = added.data.unwrap();
    let out_parts = read_test_zip(&out);
    assert!(out_parts.contains_key("ppt/slides/Slide2.xml"));
    assert!(out_parts.contains_key("ppt/slides/slide1.xml"));
    assert!(!out_parts.contains_key("ppt/slides/slide2.xml"));

    // Adding a second slide must skip Slide2.xml (case-insensitively) and allocate slide3.xml.
    let added_second = edit(
        request(
            out,
            PresentationEditOperation::Add {
                after_slide_index: 1,
            },
        ),
        None,
    )
    .unwrap();
    let out2 = read_test_zip(&added_second.data.unwrap());
    assert!(out2.contains_key("ppt/slides/Slide2.xml"));
    assert!(out2.contains_key("ppt/slides/slide3.xml"));
    assert!(!out2.contains_key("ppt/slides/slide2.xml"));

    // Normalized media allocation must avoid colliding with ppt/media/Image1.PNG.
    let package = Package::open(&pptx).unwrap();
    let allocated =
        allocate_normalized_media_path(&package, "ppt/media/image1.wmf", &HashSet::new()).unwrap();
    assert_eq!(allocated, "ppt/media/image1_wae1.png");
}

#[test]
fn rewrite_shape_text_splits_paragraphs_and_drops_trailing_empty_bullets() {
    let xml = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="5" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:rPr b="1"/><a:t>Bullet 1</a:t></a:r><a:endParaRPr lang="en-US"/></a:p><a:p><a:pPr lvl="0"/><a:r><a:rPr b="1"/><a:t>Bullet 2</a:t></a:r><a:endParaRPr lang="en-US"/></a:p><a:p><a:pPr lvl="0"/><a:r><a:rPr b="1"/><a:t>Bullet 3</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
    );

    // Shrinking 3 bullets to 1 line with leading/trailing spaces must drop trailing bullets and preserve spaces.
    let shrunk = rewrite_shape_text(
        xml.as_bytes(),
        &[("5".to_owned(), "  Only one  ".to_owned())],
    )
    .unwrap();
    let shrunk_xml = String::from_utf8(shrunk.clone()).unwrap();
    assert_eq!(shrunk_xml.matches("<a:p>").count(), 1);
    assert!(shrunk_xml.contains(r#"xml:space="preserve""#));
    let parsed_shrunk = parse_shapes(&shrunk).unwrap();
    assert_eq!(parsed_shrunk[0].text, "  Only one  ");

    // Expanding 1 paragraph into 3 lines must create 3 formatted paragraphs that round-trip identically.
    let expanded = rewrite_shape_text(
        &shrunk,
        &[("5".to_owned(), "Line A\nLine B\nLine C".to_owned())],
    )
    .unwrap();
    let expanded_xml = String::from_utf8(expanded.clone()).unwrap();
    assert_eq!(expanded_xml.matches("<a:p>").count(), 3);
    assert_eq!(expanded_xml.matches(r#"<a:rPr b="1"/>"#).count(), 3);
    let parsed_expanded = parse_shapes(&expanded).unwrap();
    assert_eq!(parsed_expanded[0].text, "Line A\nLine B\nLine C");
}

#[test]
fn duplicate_slide_clones_chart_smartart_ole_and_preserves_shared_layout_and_media() {
    let mut entries = read_test_zip(&make_pptx(&[("Chart Slide", "Body")], b"shared-media"));
    let types = String::from_utf8(entries.remove(CONTENT_TYPES_PART).unwrap()).unwrap();
    let extra_types = concat!(
        "<Default Extension=\"xlsx\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\"/>",
        "<Override PartName=\"/ppt/charts/chart1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.drawingml.chart+xml\"/>",
        "<Override PartName=\"/ppt/diagrams/data1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml\"/>",
        "<Override PartName=\"/ppt/diagrams/layout1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml\"/>",
        "<Override PartName=\"/ppt/embeddings/oleObject1.bin\" ContentType=\"application/vnd.openxmlformats-officedocument.oleObject\"/>",
    );
    entries.insert(
        CONTENT_TYPES_PART.to_owned(),
        types
            .replace("</Types>", &format!("{extra_types}</Types>"))
            .into_bytes(),
    );

    let slide1_rels =
        String::from_utf8(entries.remove("ppt/slides/_rels/slide1.xml.rels").unwrap()).unwrap();
    let extra_rels = format!(
        "<Relationship Id=\"rId20\" Type=\"{R_NS}/chart\" Target=\"../charts/chart1.xml\"/>\
<Relationship Id=\"rId21\" Type=\"{R_NS}/diagramData\" Target=\"../diagrams/data1.xml\"/>\
<Relationship Id=\"rId22\" Type=\"{R_NS}/diagramLayout\" Target=\"../diagrams/layout1.xml\"/>\
<Relationship Id=\"rId23\" Type=\"{R_NS}/oleObject\" Target=\"../embeddings/oleObject1.bin\"/>"
    );
    entries.insert(
        "ppt/slides/_rels/slide1.xml.rels".to_owned(),
        slide1_rels
            .replace("</Relationships>", &format!("{extra_rels}</Relationships>"))
            .into_bytes(),
    );
    entries.insert(
        "ppt/charts/chart1.xml".to_owned(),
        b"<c:chartSpace xmlns:c=\"http://schemas.openxmlformats.org/drawingml/2006/chart\"/>"
            .to_vec(),
    );
    entries.insert(
        "ppt/charts/_rels/chart1.xml.rels".to_owned(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId1\" Type=\"{R_NS}/package\" Target=\"../embeddings/workbook1.xlsx\"/><Relationship Id=\"rId2\" Type=\"{R_NS}/image\" Target=\"../media/image1.bin\"/></Relationships>"
        )
        .into_bytes(),
    );
    entries.insert(
        "ppt/embeddings/workbook1.xlsx".to_owned(),
        b"xlsx-payload".to_vec(),
    );
    entries.insert(
        "ppt/diagrams/data1.xml".to_owned(),
        b"<dgm:dataModel xmlns:dgm=\"http://schemas.openxmlformats.org/drawingml/2006/diagram\"/>"
            .to_vec(),
    );
    entries.insert(
        "ppt/diagrams/layout1.xml".to_owned(),
        b"<dgm:layoutDef xmlns:dgm=\"http://schemas.openxmlformats.org/drawingml/2006/diagram\"/>"
            .to_vec(),
    );
    entries.insert(
        "ppt/embeddings/oleObject1.bin".to_owned(),
        b"ole-payload".to_vec(),
    );

    let duplicated = edit(
        request(
            write_test_zip(entries),
            PresentationEditOperation::Duplicate { slide_index: 0 },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let out_entries = read_test_zip(&duplicated);
    let slide2_rels =
        String::from_utf8(out_entries["ppt/slides/_rels/slide2.xml.rels"].clone()).unwrap();
    assert!(slide2_rels.contains("Target=\"../slideLayouts/slideLayout1.xml\""));
    assert!(slide2_rels.contains("Target=\"../media/image1.bin\""));
    assert!(slide2_rels.contains("Target=\"../charts/chart1_wae1.xml\""));
    assert!(slide2_rels.contains("Target=\"../diagrams/data1_wae1.xml\""));
    assert!(slide2_rels.contains("Target=\"../diagrams/layout1_wae1.xml\""));
    assert!(slide2_rels.contains("Target=\"../embeddings/oleObject1_wae1.bin\""));

    let cloned_chart_rels =
        String::from_utf8(out_entries["ppt/charts/_rels/chart1_wae1.xml.rels"].clone()).unwrap();
    assert!(cloned_chart_rels.contains("Target=\"../embeddings/workbook1_wae1.xlsx\""));
    assert!(cloned_chart_rels.contains("Target=\"../media/image1.bin\""));
    assert_eq!(
        out_entries["ppt/embeddings/workbook1_wae1.xlsx"],
        b"xlsx-payload"
    );

    let content_types = String::from_utf8(out_entries[CONTENT_TYPES_PART].clone()).unwrap();
    assert!(content_types.contains("PartName=\"/ppt/charts/chart1_wae1.xml\""));
    assert!(content_types.contains("PartName=\"/ppt/embeddings/workbook1_wae1.xlsx\""));
    assert!(content_types.contains("PartName=\"/ppt/diagrams/data1_wae1.xml\""));
    assert!(content_types.contains("PartName=\"/ppt/diagrams/layout1_wae1.xml\""));
    assert!(content_types.contains("PartName=\"/ppt/embeddings/oleObject1_wae1.bin\""));
}

#[test]
fn legacy_metafile_replacement_rewrites_uppercase_and_root_rels_without_dangling_refs() {
    let mut entries = read_test_zip(&with_legacy_metafiles(make_pptx(
        &[("Uppercase Rels", "Slide")],
        b"media",
    )));
    let slide_rels = entries.remove("ppt/slides/_rels/slide1.xml.rels").unwrap();
    entries.insert("ppt/slides/_RELS/slide1.xml.RELS".to_owned(), slide_rels);
    entries.insert("root.xml".to_owned(), b"<root/>".to_vec());
    entries.insert(
        "_RELS/root.xml.RELS".to_owned(),
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{RELS_NS}\"><Relationship Id=\"rId1\" Type=\"{R_NS}/image\" Target=\"ppt/media/image1.wmf\"/></Relationships>"
        )
        .into_bytes(),
    );

    let input = write_test_zip(entries);
    let converted = BTreeMap::from([
        ("ppt/media/image1.wmf".to_owned(), test_png(b"wmf-png")),
        ("ppt/media/image2.EMF".to_owned(), test_png(b"emf-png")),
    ]);
    let (output, count) = replace_legacy_presentation_metafiles(&input, converted).unwrap();
    assert_eq!(count, 2);

    let out_entries = read_test_zip(&output);
    assert!(!out_entries.contains_key("ppt/media/image1.wmf"));
    assert!(!out_entries.contains_key("ppt/media/image2.EMF"));

    let slide_rels =
        String::from_utf8(out_entries["ppt/slides/_RELS/slide1.xml.RELS"].clone()).unwrap();
    assert!(slide_rels.contains("Target=\"../media/image1_wae1.png\""));
    assert!(slide_rels.contains("Target=\"/ppt/media/image2.png\""));
    assert!(!slide_rels.contains("image1.wmf"));
    assert!(!slide_rels.contains("image2.EMF"));

    let root_rels = String::from_utf8(out_entries["_RELS/root.xml.RELS"].clone()).unwrap();
    assert!(root_rels.contains("Target=\"ppt/media/image1_wae1.png\""));
    assert!(!root_rels.contains("image1.wmf"));
}

#[test]
fn inspect_and_update_preserve_math_tabs_mid_fields_and_sanitize_extra_lines() {
    const MATH_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";
    const A14_NS: &str = "http://schemas.microsoft.com/office/drawing/2010/main";

    let mut parts = read_test_zip(&make_pptx(&[("Title", "Body")], b"media"));
    let rich_slide = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}" xmlns:mc="{MARKUP_COMPATIBILITY_NS}" xmlns:a14="{A14_NS}" xmlns:m="{MATH_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Col1</a:t></a:r><a:tab/><a:r><a:t>Col2</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr b="1"/><a:t>Page </a:t></a:r><a:fld id="{{77777777-7777-7777-7777-777777777777}}" type="slidenum"><a:t>1</a:t></a:fld><a:r><a:t> Formula: </a:t></a:r><mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath></a14:m></mc:Choice><mc:Fallback><a:r><a:t>x+1</a:t></a:r></mc:Fallback></mc:AlternateContent></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
    );
    parts.insert("ppt/slides/slide1.xml".to_owned(), rich_slide.into_bytes());
    let pptx = write_test_zip(parts);

    let inspected = edit(
        request(
            pptx.clone(),
            PresentationEditOperation::Inspect { slide_index: 0 },
        ),
        None,
    )
    .unwrap();
    let slide_text = inspected.slide.unwrap();
    assert_eq!(slide_text.title, "Col1\tCol2");
    assert_eq!(slide_text.body, "Page 1 Formula: ");

    let updated = edit(
        request(
            pptx,
            PresentationEditOperation::UpdateText {
                slide_index: 0,
                title: "Header1\tHeader2".to_owned(),
                body: "Slide 1 Equation:\nSecond line\tTabbed".to_owned(),
            },
        ),
        None,
    )
    .unwrap();
    let updated_bytes = updated.data.unwrap();
    let updated_parts = read_test_zip(&updated_bytes);
    let updated_slide = String::from_utf8(updated_parts["ppt/slides/slide1.xml"].clone()).unwrap();
    assert!(updated_slide.contains("<m:t>x+1</m:t>"));
    assert_eq!(
        updated_slide
            .matches("{77777777-7777-7777-7777-777777777777}")
            .count(),
        1
    );
    assert_eq!(updated_slide.matches("<mc:AlternateContent>").count(), 1);

    let reinspected = edit(
        request(
            updated_bytes.clone(),
            PresentationEditOperation::Inspect { slide_index: 0 },
        ),
        None,
    )
    .unwrap();
    let reinspected_text = reinspected.slide.unwrap();
    assert_eq!(reinspected_text.title, "Header1\tHeader2");
    assert_eq!(
        reinspected_text.body,
        "Slide 1 Equation:\nSecond line\tTabbed"
    );

    let node_updated = edit(
        request(
            updated_bytes,
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "3".to_owned(),
                text: "Deck 1 Note:".to_owned(),
                occurrence: None,
            },
        ),
        None,
    )
    .unwrap();
    let final_inspect = edit(
        request(
            node_updated.data.unwrap(),
            PresentationEditOperation::Inspect { slide_index: 0 },
        ),
        None,
    )
    .unwrap();
    assert_eq!(final_inspect.slide.unwrap().body, "Deck 1 Note:");
}

fn sp_tree_direct_children(xml: &[u8]) -> Vec<String> {
    let mut reader = Reader::from_reader(xml);
    let mut sp_tree_depth = 0_usize;
    let mut children = Vec::new();
    loop {
        match reader.read_event().expect("valid XML") {
            Event::Start(event) => {
                let name = String::from_utf8_lossy(local_name(event.name().as_ref())).into_owned();
                if sp_tree_depth == 0 && name == "spTree" {
                    sp_tree_depth = 1;
                } else if sp_tree_depth == 1 {
                    children.push(name);
                    sp_tree_depth = 2;
                } else if sp_tree_depth > 1 {
                    sp_tree_depth += 1;
                }
            }
            Event::Empty(event) => {
                if sp_tree_depth == 1 {
                    let name =
                        String::from_utf8_lossy(local_name(event.name().as_ref())).into_owned();
                    children.push(name);
                }
            }
            Event::End(_) => {
                sp_tree_depth = sp_tree_depth.saturating_sub(1);
            }
            Event::Eof => break,
            _ => {}
        }
    }
    children
}

#[test]
fn append_text_shape_inserts_before_sp_tree_ext_lst() {
    let xml = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old Title</a:t></a:r></a:p></p:txBody></p:sp><p:extLst><p:ext uri="{{11111111-1111-1111-1111-111111111111}}"/></p:extLst></p:spTree></p:cSld></p:sld>"#
    );

    let updated = update_slide_text(xml.as_bytes(), "New Title", "Appended Body").unwrap();
    assert_eq!(
        sp_tree_direct_children(&updated),
        vec!["nvGrpSpPr", "grpSpPr", "sp", "sp", "extLst"]
    );
    let saved = String::from_utf8(updated.clone()).unwrap();
    let body_pos = saved.find("Appended Body").unwrap();
    let ext_pos = saved.find("<p:extLst>").unwrap();
    assert!(body_pos < ext_pos);

    let shapes = parse_shapes(&updated).unwrap();
    assert_eq!(shapes.len(), 2);
    assert_eq!(shapes[0].text, "New Title");
    assert_eq!(shapes[1].text, "Appended Body");
}

#[test]
fn append_text_shape_inserts_before_self_closing_sp_tree_ext_lst() {
    let xml = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:extLst/></p:spTree></p:cSld></p:sld>"#
    );

    let updated = update_slide_text(xml.as_bytes(), "New Title", "New Body").unwrap();
    assert_eq!(
        sp_tree_direct_children(&updated),
        vec!["nvGrpSpPr", "grpSpPr", "sp", "sp", "extLst"]
    );
    let saved = String::from_utf8(updated.clone()).unwrap();
    let title_pos = saved.find("New Title").unwrap();
    let body_pos = saved.find("New Body").unwrap();
    let ext_pos = saved.find("<p:extLst/>").unwrap();
    assert!(title_pos < body_pos);
    assert!(body_pos < ext_pos);

    let shapes = parse_shapes(&updated).unwrap();
    assert_eq!(shapes.len(), 2);
    assert_eq!(shapes[0].text, "New Title");
    assert_eq!(shapes[1].text, "New Body");
}

#[test]
fn append_text_shape_ignores_nested_shape_ext_lst() {
    let xml_with_tree_ext = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/><p:extLst><p:ext uri="{{nested-nvpr}}"/></p:extLst></p:nvPr></p:nvSpPr><p:spPr><p:extLst/></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old Title</a:t></a:r></a:p></p:txBody><p:extLst><p:ext uri="{{nested-sp}}"/></p:extLst></p:sp><p:grpSp><p:nvGrpSpPr><p:cNvPr id="3" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:extLst><p:ext uri="{{nested-grp}}"/></p:extLst></p:grpSp><p:extLst><p:ext uri="{{tree-ext}}"/></p:extLst></p:spTree></p:cSld></p:sld>"#
    );

    let updated =
        update_slide_text(xml_with_tree_ext.as_bytes(), "Updated Title", "New Body").unwrap();
    assert_eq!(
        sp_tree_direct_children(&updated),
        vec!["nvGrpSpPr", "grpSpPr", "sp", "grpSp", "sp", "extLst"]
    );
    let saved = String::from_utf8(updated.clone()).unwrap();
    let grp_end_pos = saved.find("</p:grpSp>").unwrap();
    let body_pos = saved.find("New Body").unwrap();
    let tree_ext_pos = saved
        .find(r#"<p:extLst><p:ext uri="{tree-ext}"/>"#)
        .unwrap();
    assert!(grp_end_pos < body_pos);
    assert!(body_pos < tree_ext_pos);

    let shapes = parse_shapes(&updated).unwrap();
    assert_eq!(shapes.len(), 2);
    assert_eq!(shapes[0].text, "Updated Title");
    assert_eq!(shapes[1].text, "New Body");

    // Also verify when nested shapes have extLst but spTree itself has no extLst.
    let xml_without_tree_ext = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old Title</a:t></a:r></a:p></p:txBody><p:extLst><p:ext uri="{{nested-sp}}"/></p:extLst></p:sp></p:spTree></p:cSld></p:sld>"#
    );
    let updated_no_ext =
        update_slide_text(xml_without_tree_ext.as_bytes(), "Updated Title", "New Body").unwrap();
    assert_eq!(
        sp_tree_direct_children(&updated_no_ext),
        vec!["nvGrpSpPr", "grpSpPr", "sp", "sp"]
    );
    let saved_no_ext = String::from_utf8(updated_no_ext.clone()).unwrap();
    let nested_ext_end = saved_no_ext
        .find(r#"<p:ext uri="{nested-sp}"/></p:extLst></p:sp>"#)
        .unwrap();
    let new_body_pos = saved_no_ext.find("New Body").unwrap();
    assert!(nested_ext_end < new_body_pos);
}

#[test]
fn append_text_shape_appends_before_sp_tree_end_without_ext_lst() {
    let xml = format!(
        r#"<p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:extLst><p:ext uri="{{slide-level-ext}}"/></p:extLst></p:sld>"#
    );

    let updated = update_slide_text(xml.as_bytes(), "Title", "Body").unwrap();
    assert_eq!(
        sp_tree_direct_children(&updated),
        vec!["nvGrpSpPr", "grpSpPr", "sp", "sp"]
    );
    let saved = String::from_utf8(updated.clone()).unwrap();
    let body_pos = saved.find("Body").unwrap();
    let tree_end_pos = saved.find("</p:spTree>").unwrap();
    let slide_ext_pos = saved
        .find(r#"<p:extLst><p:ext uri="{slide-level-ext}"/>"#)
        .unwrap();
    assert!(body_pos < tree_end_pos);
    assert!(tree_end_pos < slide_ext_pos);

    let shapes = parse_shapes(&updated).unwrap();
    assert_eq!(shapes.len(), 2);
    assert_eq!(shapes[0].text, "Title");
    assert_eq!(shapes[1].text, "Body");
}

fn read_optional_zip_part(data: &[u8], name: &str) -> Option<Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(data)).unwrap();
    let mut file = archive.by_name(name).ok()?;
    let mut out = Vec::new();
    file.read_to_end(&mut out).unwrap();
    Some(out)
}

fn with_notes_slide(pptx: Vec<u8>, notes_xml: &str, include_notes_master: bool) -> Vec<u8> {
    let mut entries = BTreeMap::new();
    {
        let mut archive = ZipArchive::new(Cursor::new(&pptx)).unwrap();
        for index in 0..archive.len() {
            let mut file = archive.by_index(index).unwrap();
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes).unwrap();
            entries.insert(file.name().to_owned(), bytes);
        }
    }
    let notes_path = "ppt/notesSlides/notesSlide1.xml".to_owned();
    entries.insert(notes_path.clone(), notes_xml.as_bytes().to_vec());

    let mut notes_rels = vec![Relationship {
        id: "rId1".to_owned(),
        relationship_type: SLIDE_RELATIONSHIP_TYPE.to_owned(),
        target: "../slides/slide1.xml".to_owned(),
        target_mode: None,
    }];
    if include_notes_master {
        entries.insert(
            "ppt/notesMasters/notesMaster1.xml".to_owned(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notesMaster xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}"><p:cSld><p:spTree/></p:cSld></p:notesMaster>"#
            )
            .into_bytes(),
        );
        let pres_rels = entries.get(PRESENTATION_RELS_PART).unwrap().clone();
        let existing_pres_rels = parse_relationships(&pres_rels).unwrap();
        let master_rel_id = next_relationship_id(&existing_pres_rels);
        let updated_pres_rels = modify_relationships(
            &pres_rels,
            &HashSet::new(),
            &HashMap::new(),
            &[Relationship {
                id: master_rel_id,
                relationship_type: NOTES_MASTER_RELATIONSHIP_TYPE.to_owned(),
                target: "notesMasters/notesMaster1.xml".to_owned(),
                target_mode: None,
            }],
        )
        .unwrap();
        entries.insert(PRESENTATION_RELS_PART.to_owned(), updated_pres_rels);
        notes_rels.push(Relationship {
            id: "rId2".to_owned(),
            relationship_type: NOTES_MASTER_RELATIONSHIP_TYPE.to_owned(),
            target: "../notesMasters/notesMaster1.xml".to_owned(),
            target_mode: None,
        });
    }
    let mut notes_rels_writer = Writer::new(Vec::new());
    notes_rels_writer
        .get_mut()
        .write_all(
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"{RELS_NS}\">"
            )
            .as_bytes(),
        )
        .unwrap();
    for rel in &notes_rels {
        write_relationship(&mut notes_rels_writer, rel).unwrap();
    }
    notes_rels_writer
        .get_mut()
        .write_all(b"</Relationships>")
        .unwrap();
    entries.insert(
        "ppt/notesSlides/_rels/notesSlide1.xml.rels".to_owned(),
        notes_rels_writer.into_inner(),
    );

    let slide_rels = entries
        .get("ppt/slides/_rels/slide1.xml.rels")
        .unwrap()
        .clone();
    let existing_slide_rels = parse_relationships(&slide_rels).unwrap();
    let notes_rel_id = next_relationship_id(&existing_slide_rels);
    let updated_slide_rels = modify_relationships(
        &slide_rels,
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: notes_rel_id,
            relationship_type: NOTES_SLIDE_RELATIONSHIP_TYPE.to_owned(),
            target: "../notesSlides/notesSlide1.xml".to_owned(),
            target_mode: None,
        }],
    )
    .unwrap();
    entries.insert(
        "ppt/slides/_rels/slide1.xml.rels".to_owned(),
        updated_slide_rels,
    );

    let content_types = entries.get(CONTENT_TYPES_PART).unwrap().clone();
    let updated_content_types = modify_content_types(
        &content_types,
        &[],
        &[(notes_path, NOTES_SLIDE_CONTENT_TYPE.to_owned())],
    )
    .unwrap();
    entries.insert(CONTENT_TYPES_PART.to_owned(), updated_content_types);

    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in entries {
        writer
            .start_file(
                name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
        writer.write_all(&bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[test]
fn inspect_and_update_existing_notes_slide_preserves_unknown_ooxml_nodes() {
    let base = make_pptx(&[("Title 1", "Body 1"), ("Title 2", "Body 2")], b"media");
    let notes_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}" customAttr="keep-me"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>IGNORE SLDIMG</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Slide Number"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="4" name="Notes Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr b="1"/><a:t>Initial note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:extLst><p:ext uri="{{1234}}"><customTag attr="preserved"/></p:ext></p:extLst></p:notes>"#
    );
    let deck = with_notes_slide(base, &notes_xml, false);

    let inspected = inspect(deck.clone(), 0);
    assert_eq!(inspected.title, "Title 1");
    assert_eq!(inspected.body, "Body 1");
    assert_eq!(inspected.notes, "Initial note");
    assert_eq!(inspect(deck.clone(), 1).notes, "");

    let updated = edit(
        request(
            deck,
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: "Line 1 & <details>\nLine 2".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    assert_eq!(
        inspect(updated.clone(), 0).notes,
        "Line 1 & <details>\nLine 2"
    );
    let updated_notes_xml =
        String::from_utf8(read_zip_part(&updated, "ppt/notesSlides/notesSlide1.xml")).unwrap();
    assert!(updated_notes_xml.contains(r#"customAttr="keep-me""#));
    assert!(updated_notes_xml.contains(r#"<customTag attr="preserved"/>"#));
    assert!(updated_notes_xml.contains(r#"<a:rPr b="1"/>"#));
    assert!(updated_notes_xml.contains("IGNORE SLDIMG"));
}

#[test]
fn update_notes_creates_minimal_ooxml_parts_only_for_non_empty_notes() {
    let base = make_pptx(&[("Slide 1", "Body 1"), ("Slide 2", "Body 2")], b"media");

    // Empty notes on a slide without notesSlide must NOT create any notesSlide part.
    let unchanged = edit(
        request(
            base.clone(),
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: String::new(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    assert!(read_optional_zip_part(&unchanged, "ppt/notesSlides/notesSlide1.xml").is_none());

    // Add a notesMaster to verify the created notesSlide .rels links to both /slide and /notesMaster.
    let with_master = {
        let mut entries = BTreeMap::new();
        {
            let mut archive = ZipArchive::new(Cursor::new(&base)).unwrap();
            for index in 0..archive.len() {
                let mut file = archive.by_index(index).unwrap();
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes).unwrap();
                entries.insert(file.name().to_owned(), bytes);
            }
        }
        entries.insert(
            "ppt/notesMasters/notesMaster1.xml".to_owned(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notesMaster xmlns:a="{A_NS}" xmlns:r="{R_NS}" xmlns:p="{P_NS}"><p:cSld><p:spTree/></p:cSld></p:notesMaster>"#
            )
            .into_bytes(),
        );
        let pres_rels = entries.get(PRESENTATION_RELS_PART).unwrap().clone();
        let existing_pres_rels = parse_relationships(&pres_rels).unwrap();
        let rel_id = next_relationship_id(&existing_pres_rels);
        let updated_pres_rels = modify_relationships(
            &pres_rels,
            &HashSet::new(),
            &HashMap::new(),
            &[Relationship {
                id: rel_id,
                relationship_type: NOTES_MASTER_RELATIONSHIP_TYPE.to_owned(),
                target: "notesMasters/notesMaster1.xml".to_owned(),
                target_mode: None,
            }],
        )
        .unwrap();
        entries.insert(PRESENTATION_RELS_PART.to_owned(), updated_pres_rels);
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, bytes) in entries {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .unwrap();
            writer.write_all(&bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    };

    let created = edit(
        request(
            with_master,
            PresentationEditOperation::UpdateNotes {
                slide_index: 1,
                notes: "Key takeaway\nQ&A prompt".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    assert_eq!(inspect(created.clone(), 0).notes, "");
    assert_eq!(
        inspect(created.clone(), 1).notes,
        "Key takeaway\nQ&A prompt"
    );
    assert!(read_optional_zip_part(&created, "ppt/notesSlides/notesSlide1.xml").is_some());

    let notes_rels = parse_relationships(&read_zip_part(
        &created,
        "ppt/notesSlides/_rels/notesSlide1.xml.rels",
    ))
    .unwrap();
    assert!(notes_rels.iter().any(|rel| {
        rel.relationship_type == SLIDE_RELATIONSHIP_TYPE && rel.target == "../slides/slide2.xml"
    }));
    assert!(notes_rels.iter().any(|rel| {
        rel.relationship_type == NOTES_MASTER_RELATIONSHIP_TYPE
            && rel.target == "../notesMasters/notesMaster1.xml"
    }));

    let slide2_rels =
        parse_relationships(&read_zip_part(&created, "ppt/slides/_rels/slide2.xml.rels")).unwrap();
    assert!(slide2_rels.iter().any(|rel| {
        rel.relationship_type == NOTES_SLIDE_RELATIONSHIP_TYPE
            && rel.target == "../notesSlides/notesSlide1.xml"
    }));

    let content_types = parse_content_types(&read_zip_part(&created, CONTENT_TYPES_PART)).unwrap();
    assert_eq!(
        content_types.for_part("ppt/notesSlides/notesSlide1.xml"),
        Some(NOTES_SLIDE_CONTENT_TYPE)
    );
}

#[test]
fn update_notes_supports_strict_ooxml_namespaces() {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let entries: [(&str, String); 6] = [
        (
            CONTENT_TYPES_PART,
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"{PACKAGE_CONTENT_TYPES_NS}\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/ppt/presentation.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml\"/><Override PartName=\"/ppt/slides/slide1.xml\" ContentType=\"{SLIDE_CONTENT_TYPE}\"/></Types>"
            ),
        ),
        (
            PACKAGE_RELS_PART,
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}\" Target=\"ppt/presentation.xml\"/></Relationships>"
            ),
        ),
        (
            PRESENTATION_PART,
            format!(
                "<p:presentation xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:sldIdLst><p:sldId id=\"256\" r:id=\"rId1\"/></p:sldIdLst></p:presentation>"
            ),
        ),
        (
            PRESENTATION_RELS_PART,
            format!(
                "<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"><Relationship Id=\"rId1\" Type=\"{STRICT_SLIDE_RELATIONSHIP_TYPE}\" Target=\"slides/slide1.xml\"/></Relationships>"
            ),
        ),
        (
            "ppt/slides/slide1.xml",
            format!(
                "<p:sld xmlns:a=\"{STRICT_DRAWING_NS}\" xmlns:r=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\" xmlns:p=\"{STRICT_PRESENTATION_NS}\"><p:cSld><p:spTree/></p:cSld></p:sld>"
            ),
        ),
        (
            "ppt/slides/_rels/slide1.xml.rels",
            format!("<Relationships xmlns=\"{PACKAGE_RELATIONSHIPS_NS}\"/>"),
        ),
    ];
    for (name, content) in entries {
        writer
            .start_file(
                name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
        writer.write_all(content.as_bytes()).unwrap();
    }
    let strict_deck = writer.finish().unwrap().into_inner();

    let updated = edit(
        request(
            strict_deck,
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: "Strict OOXML note".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    assert_eq!(inspect(updated.clone(), 0).notes, "Strict OOXML note");
    let notes_xml =
        String::from_utf8(read_zip_part(&updated, "ppt/notesSlides/notesSlide1.xml")).unwrap();
    assert!(notes_xml.contains(STRICT_PRESENTATION_NS));
    assert!(notes_xml.contains(STRICT_DRAWING_NS));
    assert!(notes_xml.contains(STRICT_OFFICE_RELATIONSHIPS_NS));

    let notes_rels = parse_relationships(&read_zip_part(
        &updated,
        "ppt/notesSlides/_rels/notesSlide1.xml.rels",
    ))
    .unwrap();
    assert!(notes_rels
        .iter()
        .any(|rel| rel.relationship_type == STRICT_SLIDE_RELATIONSHIP_TYPE));

    let slide_rels =
        parse_relationships(&read_zip_part(&updated, "ppt/slides/_rels/slide1.xml.rels")).unwrap();
    assert!(slide_rels
        .iter()
        .any(|rel| rel.relationship_type == STRICT_NOTES_SLIDE_RELATIONSHIP_TYPE));
}

#[test]
fn update_notes_enforces_size_limit_and_works_with_duplicate_and_delete() {
    let base = make_pptx(&[("Slide 1", "Body 1"), ("Slide 2", "Body 2")], b"media");
    let oversized = "x".repeat(MAX_EDIT_TEXT_BYTES + 1);
    let err = edit(
        request(
            base.clone(),
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: oversized,
            },
        ),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, crate::error::codes::PRESENTATION_TEXT_TOO_LARGE);

    // Create notes on slide 0, duplicate slide 0, modify slide 1's notes independently, then delete slide 0.
    let with_notes = edit(
        request(
            base,
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: "Original speaker note".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let duplicated = edit(
        request(
            with_notes,
            PresentationEditOperation::Duplicate { slide_index: 0 },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    assert_eq!(
        inspect(duplicated.clone(), 0).notes,
        "Original speaker note"
    );
    assert_eq!(
        inspect(duplicated.clone(), 1).notes,
        "Original speaker note"
    );

    let diverged = edit(
        request(
            duplicated,
            PresentationEditOperation::UpdateNotes {
                slide_index: 1,
                notes: "Cloned slide note edited".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    assert_eq!(inspect(diverged.clone(), 0).notes, "Original speaker note");
    assert_eq!(
        inspect(diverged.clone(), 1).notes,
        "Cloned slide note edited"
    );

    let after_delete = edit(
        request(
            diverged,
            PresentationEditOperation::Delete { slide_index: 0 },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    assert_eq!(
        inspect(after_delete.clone(), 0).notes,
        "Cloned slide note edited"
    );
    assert_eq!(inspect(after_delete.clone(), 1).notes, "");
    // Slide 0's original notesSlide1.xml and its .rels must be removed without orphans.
    assert!(read_optional_zip_part(&after_delete, "ppt/notesSlides/notesSlide1.xml").is_none());
    assert!(
        read_optional_zip_part(&after_delete, "ppt/notesSlides/_rels/notesSlide1.xml.rels")
            .is_none()
    );
    let content_types =
        String::from_utf8(read_zip_part(&after_delete, CONTENT_TYPES_PART)).unwrap();
    assert!(!content_types.contains("/ppt/notesSlides/notesSlide1.xml"));
}

#[test]
fn presentation_slide_text_deserializes_without_notes_for_backward_compatibility() {
    let parsed: PresentationSlideText =
        serde_json::from_str(r#"{"title":"Hello","body":"World"}"#).unwrap();
    assert_eq!(
        parsed,
        PresentationSlideText {
            title: "Hello".to_owned(),
            body: "World".to_owned(),
            notes: String::new(),
        }
    );
}

#[test]
fn move_slide_reorders_adjacent_multi_slide_and_boundaries() {
    let original = make_pptx(
        &[
            ("Slide 1", "Body 1"),
            ("Slide 2", "Body 2"),
            ("Slide 3", "Body 3"),
            ("Slide 4", "Body 4"),
        ],
        b"marker",
    );
    let original_parts = read_test_zip(&original);

    // Adjacent forward: 0 -> 1 => [2, 1, 3, 4]
    let res = edit(
        request(
            original.clone(),
            PresentationEditOperation::MoveSlide {
                from_index: 0,
                to_index: 1,
            },
        ),
        None,
    )
    .unwrap();
    assert_eq!(res.slide_count, 4);
    assert_eq!(res.current_slide_index, 1);
    let data = res.data.unwrap();
    let pkg = Package::open(&data).unwrap();
    assert_eq!(
        slide_order(&pkg).unwrap(),
        vec![
            "ppt/slides/slide2.xml",
            "ppt/slides/slide1.xml",
            "ppt/slides/slide3.xml",
            "ppt/slides/slide4.xml",
        ]
    );

    // Non-presentation parts must remain completely untouched byte-for-byte.
    let moved_parts = read_test_zip(&data);
    assert_eq!(
        moved_parts.get(PRESENTATION_RELS_PART),
        original_parts.get(PRESENTATION_RELS_PART)
    );
    assert_eq!(
        moved_parts.get(CONTENT_TYPES_PART),
        original_parts.get(CONTENT_TYPES_PART)
    );
    for idx in 1..=4 {
        let slide_key = format!("ppt/slides/slide{idx}.xml");
        assert_eq!(moved_parts.get(&slide_key), original_parts.get(&slide_key));
    }

    // Multi-slide backward: last (3) -> first (0) => [4, 2, 1, 3]
    let res2 = edit(
        request(
            data,
            PresentationEditOperation::MoveSlide {
                from_index: 3,
                to_index: 0,
            },
        ),
        None,
    )
    .unwrap();
    assert_eq!(res2.current_slide_index, 0);
    let data2 = res2.data.unwrap();
    let pkg2 = Package::open(&data2).unwrap();
    assert_eq!(
        slide_order(&pkg2).unwrap(),
        vec![
            "ppt/slides/slide4.xml",
            "ppt/slides/slide2.xml",
            "ppt/slides/slide1.xml",
            "ppt/slides/slide3.xml",
        ]
    );

    // Multi-slide forward: first (0) -> last (3) => [2, 1, 3, 4]
    let res3 = edit(
        request(
            data2,
            PresentationEditOperation::MoveSlide {
                from_index: 0,
                to_index: 3,
            },
        ),
        None,
    )
    .unwrap();
    assert_eq!(res3.current_slide_index, 3);
    let data3 = res3.data.unwrap();
    let inspected = edit(
        request(data3, PresentationEditOperation::Inspect { slide_index: 3 }),
        None,
    )
    .unwrap();
    assert_eq!(inspected.slide.unwrap().title, "Slide 4");
}

#[test]
fn move_slide_noop_and_invalid_indexes() {
    let original = make_pptx(&[("One", "A"), ("Two", "B"), ("Three", "C")], b"noop");

    // Negative indexes rejected by validate_indexes
    for op in [
        PresentationEditOperation::MoveSlide {
            from_index: -1,
            to_index: 0,
        },
        PresentationEditOperation::MoveSlide {
            from_index: 0,
            to_index: -2,
        },
    ] {
        let err = op.validate_indexes().unwrap_err();
        assert_eq!(err.code, "presentation-node-not-found");
    }

    // Out-of-range indexes rejected by edit_bytes (including when from == to)
    for (from_index, to_index) in [(3, 0), (0, 3), (5, 5), (-1, 1), (1, -1)] {
        let err = edit(
            request(
                original.clone(),
                PresentationEditOperation::MoveSlide {
                    from_index,
                    to_index,
                },
            ),
            None,
        )
        .unwrap_err();
        assert_eq!(err.code, "presentation-node-not-found");
    }

    // Valid no-op: from_index == to_index returns data: None without rewriting XML
    let noop = edit(
        request(
            original,
            PresentationEditOperation::MoveSlide {
                from_index: 1,
                to_index: 1,
            },
        ),
        None,
    )
    .unwrap();
    assert!(noop.data.is_none());
    assert_eq!(noop.slide_count, 3);
    assert_eq!(noop.current_slide_index, 1);
}

#[test]
fn move_slide_preserves_strict_ooxml_comments_and_unknown_extensions() {
    let base = make_pptx(&[("S1", "B1"), ("S2", "B2"), ("S3", "B3")], b"strict");
    let mut parts = read_test_zip(&base);
    parts.insert(
        PRESENTATION_PART.to_owned(),
        format!(
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
                "<pr:presentation xmlns:pr=\"{STRICT_PRESENTATION_NS}\" xmlns:rel=\"{STRICT_OFFICE_RELATIONSHIPS_NS}\">",
                "<pr:sldIdLst>",
                "<!-- leading comment -->",
                "<pr:sldId id=\"256\" rel:id=\"rId1\"><pr:extLst><pr:ext uri=\"urn:custom:slide1\"/></pr:extLst></pr:sldId>",
                "<pr:sldId id=\"257\" rel:id=\"rId2\" customAttr=\"keep\"/>",
                "<pr:sldId id=\"258\" rel:id=\"rId3\"/>",
                "</pr:sldIdLst>",
                "<pr:extLst><pr:ext uri=\"urn:custom:pres\"/></pr:extLst>",
                "</pr:presentation>"
            ),
            STRICT_PRESENTATION_NS = STRICT_PRESENTATION_NS,
            STRICT_OFFICE_RELATIONSHIPS_NS = STRICT_OFFICE_RELATIONSHIPS_NS,
        )
        .into_bytes(),
    );
    let pptx = write_test_zip(parts);

    // Move slide 0 (non-empty element with extLst) to index 2
    let moved = edit(
        request(
            pptx,
            PresentationEditOperation::MoveSlide {
                from_index: 0,
                to_index: 2,
            },
        ),
        None,
    )
    .unwrap();
    let out = moved.data.unwrap();
    let out_parts = read_test_zip(&out);
    let xml = String::from_utf8(out_parts[PRESENTATION_PART].clone()).unwrap();
    assert!(xml.contains("<!-- leading comment -->"));
    assert!(xml.contains("customAttr=\"keep\""));
    assert!(xml.contains("<pr:ext uri=\"urn:custom:slide1\"/>"));
    assert!(xml.contains("<pr:ext uri=\"urn:custom:pres\"/>"));

    let pos_257 = xml.find("id=\"257\"").unwrap();
    let pos_258 = xml.find("id=\"258\"").unwrap();
    let pos_256 = xml.find("id=\"256\"").unwrap();
    assert!(pos_257 < pos_258 && pos_258 < pos_256);

    let pkg = Package::open(&out).unwrap();
    assert_eq!(
        slide_order(&pkg).unwrap(),
        vec![
            "ppt/slides/slide2.xml",
            "ppt/slides/slide3.xml",
            "ppt/slides/slide1.xml",
        ]
    );
}

#[test]
fn move_slide_synchronizes_p14_section_list() {
    let base = make_pptx(
        &[("S1", "B1"), ("S2", "B2"), ("S3", "B3"), ("S4", "B4")],
        b"sections",
    );
    let mut parts = read_test_zip(&base);
    parts.insert(
        PRESENTATION_PART.to_owned(),
        format!(
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>",
                "<p:presentation xmlns:a=\"{A_NS}\" xmlns:r=\"{R_NS}\" xmlns:p=\"{P_NS}\">",
                "<p:sldIdLst>",
                "<p:sldId id=\"256\" r:id=\"rId1\"/>",
                "<p:sldId id=\"257\" r:id=\"rId2\"/>",
                "<p:sldId id=\"258\" r:id=\"rId3\"/>",
                "<p:sldId id=\"259\" r:id=\"rId4\"/>",
                "</p:sldIdLst>",
                "<p:extLst>",
                "<p:ext uri=\"{{521415D9-36F7-43E2-AB2F-B90AF26B5E84}}\">",
                "<p14:sectionLst xmlns:p14=\"http://schemas.microsoft.com/office/powerpoint/2010/main\">",
                "<p14:section name=\"Intro\" id=\"{{1}}\"><p14:sldIdLst><p14:sldId id=\"256\"/><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section>",
                "<p14:section name=\"Body\" id=\"{{2}}\"><p14:sldIdLst><p14:sldId id=\"258\"/><p14:sldId id=\"259\"/></p14:sldIdLst></p14:section>",
                "</p14:sectionLst>",
                "</p:ext>",
                "</p:extLst>",
                "</p:presentation>"
            ),
            A_NS = A_NS,
            R_NS = R_NS,
            P_NS = P_NS,
        )
        .into_bytes(),
    );
    let pptx = write_test_zip(parts);

    // Move slide 3 (id 259, in Body) to index 1 (before id 257, in Intro)
    let moved_back = edit(
        request(
            pptx,
            PresentationEditOperation::MoveSlide {
                from_index: 3,
                to_index: 1,
            },
        ),
        None,
    )
    .unwrap();
    let out1 = moved_back.data.unwrap();
    let xml1 = String::from_utf8(read_test_zip(&out1)[PRESENTATION_PART].clone()).unwrap();
    assert!(xml1.contains(
        "<p14:section name=\"Intro\" id=\"{1}\"><p14:sldIdLst><p14:sldId id=\"256\"/><p14:sldId id=\"259\"/><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section>"
    ));
    assert!(xml1.contains(
        "<p14:section name=\"Body\" id=\"{2}\"><p14:sldIdLst><p14:sldId id=\"258\"/></p14:sldIdLst></p14:section>"
    ));

    // Now move slide 0 (id 256, in Intro) to index 3 (after id 258, in Body)
    let moved_forward = edit(
        request(
            out1,
            PresentationEditOperation::MoveSlide {
                from_index: 0,
                to_index: 3,
            },
        ),
        None,
    )
    .unwrap();
    let out2 = moved_forward.data.unwrap();
    let xml2 = String::from_utf8(read_test_zip(&out2)[PRESENTATION_PART].clone()).unwrap();
    assert!(xml2.contains(
        "<p14:section name=\"Intro\" id=\"{1}\"><p14:sldIdLst><p14:sldId id=\"259\"/><p14:sldId id=\"257\"/></p14:sldIdLst></p14:section>"
    ));
    assert!(xml2.contains(
        "<p14:section name=\"Body\" id=\"{2}\"><p14:sldIdLst><p14:sldId id=\"258\"/><p14:sldId id=\"256\"/></p14:sldIdLst></p14:section>"
    ));
}

#[test]
fn update_node_text_with_duplicate_shape_ids_rewrites_only_target_and_preserves_other_slides() {
    let base = make_pptx(
        &[("First", "Second"), ("Slide 2 Title", "Slide 2 Body")],
        b"media",
    );
    let slide1_dup = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}" xmlns:r="{R_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Box A"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Alpha</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="2" name="Box B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Beta</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
    );
    let mut pkg = Package::open(&base).unwrap();
    pkg.set_part("ppt/slides/slide1.xml".to_owned(), slide1_dup.into_bytes());
    let input = pkg.finish().unwrap();
    let original_slide2 = read_zip_part(&input, "ppt/slides/slide2.xml");

    let edited = edit(
        request(
            input,
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "2".to_owned(),
                text: "Alpha Edited".to_owned(),
                occurrence: None,
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let updated_slide1 = read_zip_part(&edited, "ppt/slides/slide1.xml");
    let shapes = parse_shapes(&updated_slide1).unwrap();
    assert_eq!(shapes.len(), 2);
    assert_eq!(shapes[0].shape_index, 0);
    assert_eq!(shapes[0].id, "2");
    assert_eq!(shapes[0].text, "Alpha Edited");
    assert_eq!(shapes[1].shape_index, 1);
    assert_eq!(shapes[1].id, "2");
    assert_eq!(shapes[1].text, "Beta");
    assert_eq!(
        read_zip_part(&edited, "ppt/slides/slide2.xml"),
        original_slide2
    );
}

#[test]
fn update_text_with_duplicate_title_and_body_ids_updates_both_without_ghost_shape() {
    let base = make_pptx(&[("Old Title", "Old Body")], b"media");
    let slide1_dup = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}" xmlns:r="{R_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old Title</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="2" name="Body 1"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old Body</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
    );
    let mut pkg = Package::open(&base).unwrap();
    pkg.set_part("ppt/slides/slide1.xml".to_owned(), slide1_dup.into_bytes());
    let input = pkg.finish().unwrap();

    let edited = edit(
        request(
            input,
            PresentationEditOperation::UpdateText {
                slide_index: 0,
                title: "New Title".to_owned(),
                body: "New Body".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let updated_slide1 = read_zip_part(&edited, "ppt/slides/slide1.xml");
    let shapes = parse_shapes(&updated_slide1).unwrap();
    assert_eq!(shapes.len(), 2, "must not inject a third ghost shape");
    assert_eq!(shapes[0].id, "2");
    assert_eq!(shapes[0].placeholder_type.as_deref(), Some("title"));
    assert_eq!(shapes[0].text, "New Title");
    assert_eq!(shapes[1].id, "2");
    assert_eq!(shapes[1].placeholder_type.as_deref(), Some("body"));
    assert_eq!(shapes[1].text, "New Body");
}

#[test]
fn update_notes_with_duplicate_shape_ids_rewrites_only_notes_body() {
    let base = make_pptx(&[("Title", "Body")], b"media");
    let with_notes = edit(
        request(
            base,
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: "Initial Note".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let dup_notes_xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:p="{P_NS}" xmlns:a="{A_NS}" xmlns:r="{R_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="3" name="Slide Image"/><p:cNvSpPr/><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Keep Header</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Old Note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"#
    );
    let mut pkg = Package::open(&with_notes).unwrap();
    pkg.set_part(
        "ppt/notesSlides/notesSlide1.xml".to_owned(),
        dup_notes_xml.into_bytes(),
    );
    let input = pkg.finish().unwrap();

    let edited = edit(
        request(
            input,
            PresentationEditOperation::UpdateNotes {
                slide_index: 0,
                notes: "Updated Note".to_owned(),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let notes_xml = read_zip_part(&edited, "ppt/notesSlides/notesSlide1.xml");
    let shapes = parse_shapes(&notes_xml).unwrap();
    assert_eq!(shapes.len(), 2);
    assert_eq!(shapes[0].text, "Keep Header");
    assert_eq!(shapes[1].text, "Updated Note");
}

#[test]
fn update_node_text_targets_duplicate_top_level_shapes_by_occurrence_and_rejects_out_of_bounds() {
    let base = make_pptx(&[("First", "One"), ("Second", "Two")], b"media");
    let first_shape_xml = r#"<p:sp><p:nvSpPr><p:cNvPr id="5" name="Box A"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>First Box</a:t></a:r></a:p></p:txBody></p:sp>"#;
    let second_shape_xml = r#"<p:sp><p:nvSpPr><p:cNvPr id="5" name="Box B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Second Box</a:t></a:r></a:p></p:txBody></p:sp>"#;
    let slide1_dup = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}" xmlns:r="{R_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{first_shape_xml}{second_shape_xml}</p:spTree></p:cSld></p:sld>"#
    );
    let mut pkg = Package::open(&base).unwrap();
    pkg.set_part("ppt/slides/slide1.xml".to_owned(), slide1_dup.into_bytes());
    let input = pkg.finish().unwrap();
    let original_slide2 = read_zip_part(&input, "ppt/slides/slide2.xml");

    // occurrence = 0 updates only the first shape, leaving the second shape XML and slide2 untouched.
    let edited_first = edit(
        request(
            input.clone(),
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "5".to_owned(),
                text: "First Updated".to_owned(),
                occurrence: Some(0),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    let slide1_after_first = read_zip_part(&edited_first, "ppt/slides/slide1.xml");
    let slide1_after_first_str = std::str::from_utf8(&slide1_after_first).unwrap();
    assert!(slide1_after_first_str.contains(second_shape_xml));
    let shapes_after_first = parse_shapes(&slide1_after_first).unwrap();
    assert_eq!(shapes_after_first.len(), 2);
    assert_eq!(shapes_after_first[0].text, "First Updated");
    assert_eq!(shapes_after_first[1].text, "Second Box");
    assert_eq!(
        read_zip_part(&edited_first, "ppt/slides/slide2.xml"),
        original_slide2
    );

    // occurrence = 1 updates only the second shape, leaving the first shape XML and slide2 untouched.
    let edited_second = edit(
        request(
            input.clone(),
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "5".to_owned(),
                text: "Second Updated".to_owned(),
                occurrence: Some(1),
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();
    let slide1_after_second = read_zip_part(&edited_second, "ppt/slides/slide1.xml");
    let slide1_after_second_str = std::str::from_utf8(&slide1_after_second).unwrap();
    assert!(slide1_after_second_str.contains(first_shape_xml));
    let shapes_after_second = parse_shapes(&slide1_after_second).unwrap();
    assert_eq!(shapes_after_second.len(), 2);
    assert_eq!(shapes_after_second[0].text, "First Box");
    assert_eq!(shapes_after_second[1].text, "Second Updated");
    assert_eq!(
        read_zip_part(&edited_second, "ppt/slides/slide2.xml"),
        original_slide2
    );

    // Out-of-bounds occurrence returns explicit PRESENTATION_NODE_NOT_FOUND.
    let err = edit(
        request(
            input,
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "5".to_owned(),
                text: "Out of bounds".to_owned(),
                occurrence: Some(2),
            },
        ),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, crate::error::codes::PRESENTATION_NODE_NOT_FOUND);
}

#[test]
fn update_node_text_ignores_grouped_same_id_non_text_shape_before_top_level_text_shape() {
    let base = make_pptx(&[("Title", "Body")], b"media");
    let grouped_xml = r#"<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="Group 1"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="6" name="Grouped Non-Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp><p:grpSp><p:nvGrpSpPr><p:cNvPr id="11" name="Nested Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="6" name="Nested Non-Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp></p:grpSp></p:grpSp>"#;
    let slide1_grouped = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:p="{P_NS}" xmlns:a="{A_NS}" xmlns:r="{R_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>{grouped_xml}<p:sp><p:nvSpPr><p:cNvPr id="6" name="Top-Level Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Top Level Original</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
    );
    let mut pkg = Package::open(&base).unwrap();
    pkg.set_part(
        "ppt/slides/slide1.xml".to_owned(),
        slide1_grouped.into_bytes(),
    );
    let input = pkg.finish().unwrap();

    let edited = edit(
        request(
            input.clone(),
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "6".to_owned(),
                text: "Top Level Updated".to_owned(),
                occurrence: None,
            },
        ),
        None,
    )
    .unwrap()
    .data
    .unwrap();

    let updated_slide1 = read_zip_part(&edited, "ppt/slides/slide1.xml");
    let updated_slide1_str = std::str::from_utf8(&updated_slide1).unwrap();
    assert!(updated_slide1_str.contains(grouped_xml));
    let shapes = parse_shapes(&updated_slide1).unwrap();
    assert_eq!(shapes.len(), 3);
    assert!(!shapes[0].is_top_level);
    assert!(!shapes[0].has_text_body);
    assert!(!shapes[1].is_top_level);
    assert!(!shapes[1].has_text_body);
    assert!(shapes[2].is_top_level);
    assert!(shapes[2].has_text_body);
    assert_eq!(shapes[2].text, "Top Level Updated");

    // Only one top-level shape has id="6", so occurrence = 1 must return PRESENTATION_NODE_NOT_FOUND.
    let err = edit(
        request(
            input,
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "6".to_owned(),
                text: "Should Fail".to_owned(),
                occurrence: Some(1),
            },
        ),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, crate::error::codes::PRESENTATION_NODE_NOT_FOUND);
}
