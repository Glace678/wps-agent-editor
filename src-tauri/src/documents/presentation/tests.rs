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
        }
    );
    let node_result = edit(
        request(
            output,
            PresentationEditOperation::UpdateNodeText {
                slide_index: 0,
                node_id: "3".to_owned(),
                text: "Node-specific edit".to_owned(),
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
                    },
                    PresentationSlideText {
                        title: "Outline 2".to_owned(),
                        body: "Body 2".to_owned(),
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
    let (output, count) = replace_legacy_presentation_metafiles(&input, &converted).unwrap();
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
    let (output, count) = replace_legacy_presentation_metafiles(&input, &converted).unwrap();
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
        replace_legacy_presentation_metafiles(&input, &invalid)
            .unwrap_err()
            .code,
        "invalid-presentation"
    );

    let unmatched = BTreeMap::from([("ppt/media/missing.wmf".to_owned(), test_png(b"unused"))]);
    let (output, count) = replace_legacy_presentation_metafiles(&input, &unmatched).unwrap();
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

    let package = Package {
        source: &[],
        original: BTreeMap::from([
            ("one.bin".to_owned(), vec![1, 2, 3]),
            ("two.bin".to_owned(), vec![4, 5, 6]),
        ]),
        replacements: BTreeMap::new(),
        additions: BTreeMap::new(),
        removals: HashSet::new(),
    };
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
fn target_mode_helpers_classify_internal_external_and_unknown() {
    assert!(is_internal_target_mode(None));
    assert!(is_internal_target_mode(Some("Internal")));
    assert!(is_internal_target_mode(Some("internal")));
    assert!(is_internal_target_mode(Some("INTERNAL")));
    assert!(!is_internal_target_mode(Some("External")));
    assert!(!is_internal_target_mode(Some("Bogus")));

    assert!(!is_external_target_mode(None));
    assert!(is_external_target_mode(Some("External")));
    assert!(is_external_target_mode(Some("external")));
    assert!(is_external_target_mode(Some("EXTERNAL")));
    assert!(!is_external_target_mode(Some("Internal")));
    assert!(!is_external_target_mode(Some("Bogus")));
}

fn attach_notes_slide(
    package: &mut Package<'_>,
    slide_path: &str,
    notes_path: &str,
    notes_xml: &[u8],
    target_mode: Option<&str>,
) {
    const NOTES_TYPE: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";
    const NOTES_MASTER: &str = "ppt/notesMasters/notesMaster1.xml";
    const NOTES_MASTER_TYPE: &str =
        "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml";
    if !package.contains(NOTES_MASTER) {
        package.set_part(NOTES_MASTER.to_owned(), b"<p:notesMaster/>".to_vec());
    }
    let types = modify_content_types(
        package.part(CONTENT_TYPES_PART).unwrap(),
        &[],
        &[
            (notes_path.to_owned(), NOTES_TYPE.to_owned()),
            (NOTES_MASTER.to_owned(), NOTES_MASTER_TYPE.to_owned()),
        ],
    )
    .unwrap();
    package.set_part(CONTENT_TYPES_PART.to_owned(), types);

    let slide_rels_name = relationships_part_name(slide_path);
    let existing_rels = parse_relationships(package.part(&slide_rels_name).unwrap()).unwrap();
    let rel_id = next_relationship_id(&existing_rels);
    let slide_rels = modify_relationships(
        package.part(&slide_rels_name).unwrap(),
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: rel_id,
            relationship_type: format!("{R_NS}/notesSlide"),
            target: relative_target(slide_path, notes_path).unwrap(),
            target_mode: target_mode.map(str::to_owned),
        }],
    )
    .unwrap();
    package.set_part(slide_rels_name, slide_rels);

    let mode_attr = target_mode
        .map(|mode| format!(" TargetMode=\"{mode}\""))
        .unwrap_or_default();
    let note_rels = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="{RELS_NS}"><Relationship Id="rId1" Type="{R_NS}/slide" Target="{}"{mode_attr}/><Relationship Id="rId2" Type="{R_NS}/notesMaster" Target="../notesMasters/notesMaster1.xml"{mode_attr}/><Relationship Id="rId3" Type="{R_NS}/image" Target="../media/image1.bin"{mode_attr}/></Relationships>"#,
        relative_target(notes_path, slide_path).unwrap(),
    )
    .into_bytes();
    package.set_part(notes_path.to_owned(), notes_xml.to_vec());
    package.set_part(relationships_part_name(notes_path), note_rels);
}

#[test]
fn target_mode_internal_is_accepted_across_inspect_add_duplicate_import_and_delete() {
    let base = make_pptx(
        &[("Alpha", "First body"), ("Beta", "Second body")],
        b"media",
    );
    let mut parts = read_test_zip(&base);

    // Add explicit TargetMode="Internal" / "internal" on presentation slide rels and slide1 rels.
    let pres_rels = String::from_utf8(parts.remove(PRESENTATION_RELS_PART).unwrap()).unwrap();
    let pres_rels = pres_rels
        .replace(
            r#"Target="slides/slide1.xml"/>"#,
            r#"Target="slides/slide1.xml" TargetMode="Internal"/>"#,
        )
        .replace(
            r#"Target="slides/slide2.xml"/>"#,
            r#"Target="slides/slide2.xml" TargetMode="internal"/>"#,
        );
    parts.insert(PRESENTATION_RELS_PART.to_owned(), pres_rels.into_bytes());

    let slide1_rels =
        String::from_utf8(parts.remove("ppt/slides/_rels/slide1.xml.rels").unwrap()).unwrap();
    let slide1_rels = slide1_rels
        .replace(
            r#"Target="../slideLayouts/slideLayout1.xml"/>"#,
            r#"Target="../slideLayouts/slideLayout1.xml" TargetMode="Internal"/>"#,
        )
        .replace(
            r#"Target="../media/image1.bin"/>"#,
            r#"Target="../media/image1.bin" TargetMode="Internal"/>"#,
        );
    parts.insert(
        "ppt/slides/_rels/slide1.xml.rels".to_owned(),
        slide1_rels.into_bytes(),
    );

    let with_internal = write_test_zip(parts);
    let mut package = Package::open(&with_internal).unwrap();
    attach_notes_slide(
        &mut package,
        "ppt/slides/slide1.xml",
        "ppt/notesSlides/notesSlide1.xml",
        b"<p:notes>Speaker note 1</p:notes>",
        Some("Internal"),
    );
    let deck = package.finish().unwrap();

    // 1. Inspect
    let inspected = edit(
        request(
            deck.clone(),
            PresentationEditOperation::Inspect { slide_index: 0 },
        ),
        None,
    )
    .unwrap();
    assert_eq!(inspected.slide_count, 2);
    assert_eq!(inspected.slide.as_ref().unwrap().title, "Alpha");

    // 2. Add (uses new_slide_relationships to copy slideLayout with TargetMode="Internal")
    let added = edit(
        request(
            deck.clone(),
            PresentationEditOperation::Add {
                after_slide_index: 0,
            },
        ),
        None,
    )
    .unwrap();
    let added_pkg = Package::open(added.data.as_ref().unwrap()).unwrap();
    let added_slides = slide_order(&added_pkg).unwrap();
    assert_eq!(added_slides.len(), 3);
    let added_slide_rels = parse_relationships(
        added_pkg
            .part(&relationships_part_name(&added_slides[1]))
            .unwrap(),
    )
    .unwrap();
    let added_layout = added_slide_rels
        .iter()
        .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
        .unwrap();
    assert_eq!(
        resolve_relationship_target(&added_slides[1], &added_layout.target).unwrap(),
        "ppt/slideLayouts/slideLayout1.xml"
    );

    // 3. Duplicate (clones notesSlide and rewrites slide backlink with TargetMode="Internal")
    let duplicated = edit(
        request(
            deck.clone(),
            PresentationEditOperation::Duplicate { slide_index: 0 },
        ),
        None,
    )
    .unwrap();
    let dup_pkg = Package::open(duplicated.data.as_ref().unwrap()).unwrap();
    let dup_slides = slide_order(&dup_pkg).unwrap();
    assert_eq!(dup_slides.len(), 3);
    let dup_slide_rels = parse_relationships(
        dup_pkg
            .part(&relationships_part_name(&dup_slides[1]))
            .unwrap(),
    )
    .unwrap();
    let dup_note_rel = dup_slide_rels
        .iter()
        .find(|rel| rel.relationship_type.ends_with("/notesSlide"))
        .unwrap();
    let dup_note_path = resolve_relationship_target(&dup_slides[1], &dup_note_rel.target).unwrap();
    assert_ne!(dup_note_path, "ppt/notesSlides/notesSlide1.xml");
    let dup_note_rels = parse_relationships(
        dup_pkg
            .part(&relationships_part_name(&dup_note_path))
            .unwrap(),
    )
    .unwrap();
    let backlink = dup_note_rels
        .iter()
        .find(|rel| is_slide_relationship(&rel.relationship_type))
        .unwrap();
    assert_eq!(
        resolve_relationship_target(&dup_note_path, &backlink.target).unwrap(),
        dup_slides[1]
    );

    // 4. ReuseSlides / import (copy_part_graph and find_slide_layout accept TargetMode="Internal" and skip External)
    let mut dest_parts = read_test_zip(&make_pptx(&[("Dest", "Body")], b"dest-media"));
    let dest_slide1_rels = String::from_utf8(
        dest_parts
            .remove("ppt/slides/_rels/slide1.xml.rels")
            .unwrap(),
    )
    .unwrap();
    dest_parts.insert(
        "ppt/slides/_rels/slide1.xml.rels".to_owned(),
        dest_slide1_rels
            .replace(
                r#"Target="../slideLayouts/slideLayout1.xml"/>"#,
                r#"Target="../slideLayouts/slideLayout1.xml" TargetMode="Internal"/>"#,
            )
            .into_bytes(),
    );
    let dest = write_test_zip(dest_parts);
    let imported = edit(
        request(
            dest,
            PresentationEditOperation::ReuseSlides {
                after_slide_index: 0,
                source_path: "source.pptx".to_owned(),
            },
        ),
        Some(&deck),
    )
    .unwrap();
    let imp_pkg = Package::open(imported.data.as_ref().unwrap()).unwrap();
    let imp_slides = slide_order(&imp_pkg).unwrap();
    assert_eq!(imp_slides.len(), 3);
    let imp_rels = parse_relationships(
        imp_pkg
            .part(&relationships_part_name(&imp_slides[1]))
            .unwrap(),
    )
    .unwrap();
    let imp_layout = imp_rels
        .iter()
        .find(|rel| rel.relationship_type.ends_with("/slideLayout"))
        .unwrap();
    assert_eq!(
        resolve_relationship_target(&imp_slides[1], &imp_layout.target).unwrap(),
        "ppt/slideLayouts/slideLayout1.xml"
    );

    // 5. Delete (deletes slide1 and cascade-deletes notesSlide1 declared with TargetMode="Internal")
    let deleted = edit(
        request(deck, PresentationEditOperation::Delete { slide_index: 0 }),
        None,
    )
    .unwrap();
    let del_pkg = Package::open(deleted.data.as_ref().unwrap()).unwrap();
    assert_eq!(
        slide_order(&del_pkg).unwrap(),
        vec!["ppt/slides/slide2.xml"]
    );
    assert!(!del_pkg.contains("ppt/slides/slide1.xml"));
    assert!(!del_pkg.contains("ppt/notesSlides/notesSlide1.xml"));
    assert!(!del_pkg.contains("ppt/notesSlides/_rels/notesSlide1.xml.rels"));
    let del_types = parse_content_types(del_pkg.part(CONTENT_TYPES_PART).unwrap()).unwrap();
    assert!(!del_types
        .overrides
        .contains_key("ppt/notesSlides/notesSlide1.xml"));
}

#[test]
fn unknown_target_mode_is_rejected_in_slide_order_and_import() {
    // Unknown TargetMode in presentation.xml.rels must fail slide_order.
    let base = make_pptx(&[("One", "Body")], b"media");
    let mut parts = read_test_zip(&base);
    let pres_rels = String::from_utf8(parts.remove(PRESENTATION_RELS_PART).unwrap()).unwrap();
    parts.insert(
        PRESENTATION_RELS_PART.to_owned(),
        pres_rels
            .replace(
                r#"Target="slides/slide1.xml"/>"#,
                r#"Target="slides/slide1.xml" TargetMode="Bogus"/>"#,
            )
            .into_bytes(),
    );
    let err = edit(
        request(
            write_test_zip(parts),
            PresentationEditOperation::Inspect { slide_index: 0 },
        ),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid-presentation");
    assert!(err.message.contains("Invalid slide relationship"));

    // Unknown TargetMode in slide1.xml.rels must fail ReuseSlides (copy_part_graph).
    let mut source_parts = read_test_zip(&base);
    let slide1_rels = String::from_utf8(
        source_parts
            .remove("ppt/slides/_rels/slide1.xml.rels")
            .unwrap(),
    )
    .unwrap();
    source_parts.insert(
        "ppt/slides/_rels/slide1.xml.rels".to_owned(),
        slide1_rels
            .replace(
                r#"Target="../media/image1.bin"/>"#,
                r#"Target="../media/image1.bin" TargetMode="Bogus"/>"#,
            )
            .into_bytes(),
    );
    let source = write_test_zip(source_parts);
    let dest = make_pptx(&[("Dest", "Body")], b"dest");
    let err = edit(
        request(
            dest,
            PresentationEditOperation::ReuseSlides {
                after_slide_index: 0,
                source_path: "source.pptx".to_owned(),
            },
        ),
        Some(&source),
    )
    .unwrap_err();
    assert_eq!(err.code, "invalid-presentation");
    assert!(err
        .message
        .contains("Unsupported relationship TargetMode Bogus"));
}

#[test]
fn delete_slide_removes_unreferenced_notes_slide_and_preserves_shared_resources() {
    let base = make_pptx(&[("Slide 1", "Body 1"), ("Slide 2", "Body 2")], b"shared");
    let mut package = Package::open(&base).unwrap();
    attach_notes_slide(
        &mut package,
        "ppt/slides/slide1.xml",
        "ppt/notesSlides/notesSlide1.xml",
        b"<p:notes>Notes 1</p:notes>",
        None,
    );
    attach_notes_slide(
        &mut package,
        "ppt/slides/slide2.xml",
        "ppt/notesSlides/notesSlide2.xml",
        b"<p:notes>Notes 2</p:notes>",
        None,
    );
    let deck = package.finish().unwrap();

    let deleted = edit(
        request(deck, PresentationEditOperation::Delete { slide_index: 0 }),
        None,
    )
    .unwrap();
    let opened = Package::open(deleted.data.as_ref().unwrap()).unwrap();
    assert_eq!(slide_order(&opened).unwrap(), vec!["ppt/slides/slide2.xml"]);

    // Deleted slide and its unreferenced notesSlide + .rels + content-type override are gone.
    assert!(!opened.contains("ppt/slides/slide1.xml"));
    assert!(!opened.contains("ppt/slides/_rels/slide1.xml.rels"));
    assert!(!opened.contains("ppt/notesSlides/notesSlide1.xml"));
    assert!(!opened.contains("ppt/notesSlides/_rels/notesSlide1.xml.rels"));
    let types = parse_content_types(opened.part(CONTENT_TYPES_PART).unwrap()).unwrap();
    assert!(!types.overrides.contains_key("ppt/slides/slide1.xml"));
    assert!(!types
        .overrides
        .contains_key("ppt/notesSlides/notesSlide1.xml"));

    // Remaining slide's notesSlide, notesMaster, and shared media remain intact.
    assert!(opened.contains("ppt/notesSlides/notesSlide2.xml"));
    assert!(opened.contains("ppt/notesSlides/_rels/notesSlide2.xml.rels"));
    assert!(types
        .overrides
        .contains_key("ppt/notesSlides/notesSlide2.xml"));
    assert!(opened.contains("ppt/notesMasters/notesMaster1.xml"));
    assert!(opened.contains("ppt/media/image1.bin"));
}

#[test]
fn delete_slide_preserves_notes_slide_still_referenced_by_another_slide() {
    let base = make_pptx(&[("Slide 1", "Body 1"), ("Slide 2", "Body 2")], b"shared");
    let mut package = Package::open(&base).unwrap();
    attach_notes_slide(
        &mut package,
        "ppt/slides/slide1.xml",
        "ppt/notesSlides/notesSlide1.xml",
        b"<p:notes>Shared Notes</p:notes>",
        None,
    );
    // Malformed deck where slide2 also references notesSlide1.xml.
    let slide2_rels_name = relationships_part_name("ppt/slides/slide2.xml");
    let slide2_rels = modify_relationships(
        package.part(&slide2_rels_name).unwrap(),
        &HashSet::new(),
        &HashMap::new(),
        &[Relationship {
            id: "rId20".to_owned(),
            relationship_type: format!("{R_NS}/notesSlide"),
            target: "../notesSlides/notesSlide1.xml".to_owned(),
            target_mode: None,
        }],
    )
    .unwrap();
    package.set_part(slide2_rels_name, slide2_rels);
    let deck = package.finish().unwrap();

    let deleted = edit(
        request(deck, PresentationEditOperation::Delete { slide_index: 0 }),
        None,
    )
    .unwrap();
    let opened = Package::open(deleted.data.as_ref().unwrap()).unwrap();
    assert!(!opened.contains("ppt/slides/slide1.xml"));
    assert!(opened.contains("ppt/notesSlides/notesSlide1.xml"));
    assert!(opened.contains("ppt/notesSlides/_rels/notesSlide1.xml.rels"));
    let types = parse_content_types(opened.part(CONTENT_TYPES_PART).unwrap()).unwrap();
    assert!(types
        .overrides
        .contains_key("ppt/notesSlides/notesSlide1.xml"));
}
