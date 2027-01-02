use super::*;

fn package(parts: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in parts {
        writer
            .start_file(
                *name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
        writer.write_all(data).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn minimal_package(document: &str, extra: &[(&str, &[u8])]) -> Vec<u8> {
    let mut parts = vec![
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#.as_slice(),
            ),
            ("word/document.xml", document.as_bytes()),
        ];
    parts.extend_from_slice(extra);
    package(&parts)
}

fn utf16le_xml(source: &str) -> Vec<u8> {
    let mut output = vec![0xff, 0xfe];
    for unit in source.encode_utf16() {
        output.extend_from_slice(&unit.to_le_bytes());
    }
    output
}

fn utf16_xml_without_bom(source: &str, little_endian: bool) -> Vec<u8> {
    let mut output = Vec::new();
    for unit in source.encode_utf16() {
        let bytes = if little_endian {
            unit.to_le_bytes()
        } else {
            unit.to_be_bytes()
        };
        output.extend_from_slice(&bytes);
    }
    output
}

fn read_part(data: &[u8], name: &str) -> Vec<u8> {
    let mut archive = ZipArchive::new(Cursor::new(data)).unwrap();
    let mut file = archive.by_name(name).unwrap();
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).unwrap();
    bytes
}

const RELS: &[u8] = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rIdUnknown" Type="urn:unknown" Target="../custom/item.bin"/></Relationships>"#;

#[test]
fn normalizes_safe_vml_table_and_invisible_underline() {
    let document = format!(
        r##"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape id="_x0000_i1025" o:spid="_x0000_s1025" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage" o:title="Legacy &amp; image"/><o:lock v:ext="edit" aspectratio="t"/></v:shape></w:pict></w:r></w:p>
<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>
<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
</w:body></w:document>"##,
    );
    let source = minimal_package(
        &document,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"opaque-image"),
            ("custom/item.bin", b"unknown-part"),
        ],
    );
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.normalized_legacy_image_count, 1);
    assert_eq!(normalized.normalized_table_count, 1);
    assert_eq!(normalized.removed_underline_run_count, 1);

    let xml = String::from_utf8(read_part(&normalized.data, "word/document.xml")).unwrap();
    assert!(xml.contains("<w:drawing"));
    assert!(!xml.contains("<w:pict"));
    assert!(xml.contains("r:embed=\"rIdImage\""));
    assert!(xml.contains("cx=\"914400\" cy=\"457200\""));
    assert!(xml.contains("descr=\"Legacy &amp; image\""));
    assert!(xml.contains("<w:tblBorders><w:top w:val=\"nil\""));
    assert!(xml.matches("<w:tcBorders>").count() >= 2);
    assert!(!xml.contains("<w:u"));
    assert!(xml.contains(r#"<w:r><w:t xml:space="preserve">   </w:t></w:r>"#));

    assert_eq!(
        read_part(&normalized.data, "custom/item.bin"),
        b"unknown-part"
    );
    assert_eq!(
        read_part(&normalized.data, "word/_rels/document.xml.rels"),
        RELS
    );
    let second = normalize_package(normalized.data.clone()).unwrap();
    assert_eq!(second.normalized_legacy_image_count, 0);
    assert_eq!(second.normalized_table_count, 0);
    assert_eq!(second.removed_underline_run_count, 0);
    assert_eq!(second.data, normalized.data);
}

#[test]
fn respects_ul_trail_space_compatibility_setting() {
    let document = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:body></w:document>"#,
    );
    let settings = format!(r#"<w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace/></w:settings>"#,);
    let source = minimal_package(&document, &[("word/settings.xml", settings.as_bytes())]);
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 0);
    assert_eq!(normalized.data, source);
}

#[test]
fn skips_positioned_vml_and_complex_merged_tables() {
    let document = format!(
        r##"<w:document xmlns:w="{WORD_NS}" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape type="#_x0000_t75" style="position:absolute;width:72pt;height:36pt"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p>
<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:vMerge/><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc></w:tr></w:tbl>
</w:body></w:document>"##,
    );
    let source = minimal_package(&document, &[("word/_rels/document.xml.rels", RELS)]);
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.normalized_legacy_image_count, 0);
    assert_eq!(normalized.normalized_table_count, 0);
    assert_eq!(normalized.data, source);
}

#[test]
fn malformed_xml_fails_without_mutating_the_source_buffer() {
    let source = minimal_package(
        &format!(r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p></w:body></w:document>"#),
        &[],
    );
    let original = source.clone();
    let error = normalize_package(source.clone()).unwrap_err();
    assert_eq!(error.code, "invalid-document");
    assert_eq!(source, original);
}

#[test]
fn rejects_dtd_depth_and_unsafe_zip_names() {
    let dtd = minimal_package(
        &format!(r#"<!DOCTYPE x [<!ENTITY x "boom">]><w:document xmlns:w="{WORD_NS}"/>"#),
        &[],
    );
    assert_eq!(normalize_package(dtd).unwrap_err().code, "invalid-document");

    let mut deep = format!(r#"<w:document xmlns:w="{WORD_NS}">"#);
    for _ in 0..MAX_XML_DEPTH {
        deep.push_str("<w:p>");
    }
    for _ in 0..MAX_XML_DEPTH {
        deep.push_str("</w:p>");
    }
    deep.push_str("</w:document>");
    let error = normalize_package(minimal_package(&deep, &[])).unwrap_err();
    assert_eq!(error.code, "document-processing-limit");
    assert_eq!(error.details.unwrap()["stage"], "xml-depth");

    let unsafe_package = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("word/document.xml", b"<document/>"),
        ("word/../outside.bin", b"bad"),
    ]);
    assert_eq!(
        normalize_package(unsafe_package).unwrap_err().code,
        "invalid-document"
    );
}

#[test]
fn unchanged_valid_package_is_byte_identical() {
    let source = minimal_package(
        &format!(
            r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>"#
        ),
        &[("custom/opaque.bin", b"opaque")],
    );
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.data, source);
    assert_eq!(normalized.normalized_legacy_image_count, 0);
    assert_eq!(normalized.normalized_table_count, 0);
    assert_eq!(normalized.removed_underline_run_count, 0);
}

#[test]
fn utf16_wordprocessing_parts_are_preserved_instead_of_rejected() {
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-16"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>UTF-16</w:t></w:r></w:p></w:body></w:document>"#
    );
    for document in [
        utf16le_xml(&xml),
        utf16_xml_without_bom(&xml, true),
        utf16_xml_without_bom(&xml, false),
    ] {
        let source = package(&[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#,
                ),
                ("word/document.xml", &document),
            ]);

        let normalized = normalize_package(source.clone()).unwrap();
        assert_eq!(normalized.data, source);
        assert_eq!(normalized.normalized_legacy_image_count, 0);
        assert_eq!(normalized.normalized_table_count, 0);
        assert_eq!(normalized.removed_underline_run_count, 0);
    }
}

#[test]
fn accepts_directory_entries_and_rejects_corrupt_part_crc() {
    let document = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>CRC</w:t></w:r></w:p></w:body></w:document>"#
    );
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    writer
        .add_directory("word/", SimpleFileOptions::default())
        .unwrap();
    for (name, data) in [
        ("[Content_Types].xml", b"<Types/>".as_slice()),
        ("word/document.xml", document.as_bytes()),
        ("custom/crc.bin", b"crc-payload-unique".as_slice()),
    ] {
        writer
            .start_file(
                name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .unwrap();
        writer.write_all(data).unwrap();
    }
    let source = writer.finish().unwrap().into_inner();
    assert_eq!(normalize_package(source.clone()).unwrap().data, source);

    let mut corrupt = source;
    let payload = b"crc-payload-unique";
    let offset = corrupt
        .windows(payload.len())
        .position(|window| window == payload)
        .expect("stored test payload");
    corrupt[offset] ^= 0xff;
    let error = normalize_package(corrupt).unwrap_err();
    assert_eq!(error.code, "invalid-document");
    assert!(error.message.contains("Cannot validate DOCX part"));
}

#[test]
fn drawing_ids_respect_other_parts_and_sparse_maximum_without_changing_relationships() {
    let vml = format!(
        r##"<w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:p><w:r><w:pict><v:shape id="picture" type="#_x0000_t75" stroked="f" style="width:12pt;height:12pt"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p></w:document>"##
    );
    let header = format!(
        r#"<w:hdr xmlns:w="{WORD_NS}" xmlns:alias="{DRAWING_WORD_NS}"><alias:docPr id="1"/><alias:docPr id="4294967295"/></w:hdr>"#
    );
    let data = minimal_package(
        &vml,
        &[
            ("word/header1.xml", header.as_bytes()),
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"owned-fixture"),
            ("custom/unchanged.bin", b"raw"),
        ],
    );
    let output = normalize_package(data).unwrap();
    assert_eq!(output.normalized_legacy_image_count, 1);
    let body = String::from_utf8(read_part(&output.data, "word/document.xml")).unwrap();
    assert!(body.contains(r#"<wp:docPr id="2""#));
    assert_eq!(
        read_part(&output.data, "word/header1.xml"),
        header.as_bytes()
    );
    assert_eq!(
        read_part(&output.data, "word/_rels/document.xml.rels"),
        RELS
    );
    assert_eq!(read_part(&output.data, "custom/unchanged.bin"), b"raw");

    let max_only = format!(
        r#"<w:document xmlns:w="{WORD_NS}" xmlns:wp="{DRAWING_WORD_NS}"><wp:docPr id="4294967295"/></w:document>"#
    );
    let untouched = minimal_package(&max_only, &[]);
    assert_eq!(
        normalize_package(untouched.clone()).unwrap().data,
        untouched
    );
}

#[test]
fn numeric_ids_empty_and_singleton_ranges() {
    use crate::documents::ids::NumericIds;

    let mut inverted = NumericIds::new(10, 5);
    assert_eq!(inverted.allocate(), None);

    let mut singleton = NumericIds::new(5, 5);
    assert_eq!(singleton.allocate(), Some(5));
    assert_eq!(singleton.allocate(), None);
}

#[test]
fn skips_tables_with_row_wrappers_or_logical_cell_borders() {
    let wrapped_rows = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body>
<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr><w:sdt><w:sdtContent><w:tr><w:tc><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:sdtContent></w:sdt></w:tbl>
</w:body></w:document>"#,
    );
    let wrapped_source = minimal_package(&wrapped_rows, &[]);
    let wrapped_result = normalize_package(wrapped_source.clone()).unwrap();
    assert_eq!(wrapped_result.normalized_table_count, 0);
    assert_eq!(wrapped_result.data, wrapped_source);

    let logical_cell_borders = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body>
<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:start w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>
</w:body></w:document>"#,
    );
    let logical_source = minimal_package(&logical_cell_borders, &[]);
    let logical_result = normalize_package(logical_source.clone()).unwrap();
    assert_eq!(logical_result.normalized_table_count, 0);
    assert_eq!(logical_result.data, logical_source);
}

#[test]
fn streaming_probe_fast_path_skips_dom_on_clean_docx_and_enforces_security_invariants() {
    // Clean modern DOCX with regular table (no w:tcBorders override, no w:u, no VML)
    // must bypass full XmlDocument DOM allocation while validating structure.
    let clean_doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>Hello World</w:t></w:r></w:p><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/></w:tblBorders></w:tblPr><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>"#,
    );
    let probe = plain_runs::validate_and_probe_xml(clean_doc.as_bytes(), true, true)
        .expect("clean document should pass streaming probe");
    assert!(probe.word_ns_stable);
    assert!(
        !probe.needs_dom(),
        "clean table without w:tcBorders must not allocate full DOM"
    );

    // Table with BOTH w:tblBorders and w:tcBorders must trigger DOM path.
    let override_doc = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/></w:tblBorders></w:tblPr><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
    );
    let override_probe = plain_runs::validate_and_probe_xml(override_doc.as_bytes(), true, false)
        .expect("override table should pass probe");
    assert!(override_probe.maybe_table_border_override);
    assert!(override_probe.needs_dom());

    // Malformed entity in attribute must be rejected on streaming fast-path.
    let bad_entity = format!(r#"<w:document xmlns:w="{WORD_NS}" foo="&bogus;"/>"#);
    let err = normalize_package(minimal_package(&bad_entity, &[])).unwrap_err();
    assert_eq!(err.code, "invalid-document");

    // Duplicate XML declarations must be rejected on streaming fast-path.
    let dup_decl =
        format!(r#"<?xml version="1.0"?><?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"/>"#,);
    let err = normalize_package(minimal_package(&dup_decl, &[])).unwrap_err();
    assert_eq!(err.code, "invalid-document");

    // Shadowed xmlns:w must disable normalization safely.
    let shadowed_ns = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body xmlns:w="urn:other"><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:body></w:document>"#,
    );
    let shadowed_pkg = minimal_package(&shadowed_ns, &[]);
    let shadowed_res = normalize_package(shadowed_pkg.clone()).unwrap();
    assert_eq!(shadowed_res.removed_underline_run_count, 0);
    assert_eq!(shadowed_res.data, shadowed_pkg);
}

#[test]
fn table_border_normalization_serializes_self_closing_tcpr_and_tcborders() {
    let document = format!(
        r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body>
<w:tbl>
  <w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>
  <w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>
  <w:tr>
    <w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc>
    <w:tc><w:tcPr xmlns:custom="urn:tcpr"/><w:p/></w:tc>
    <w:tc><w:tcPr><w:tcBorders xmlns:custom="urn:tcborders"/></w:tcPr><w:p/></w:tc>
  </w:tr>
</w:tbl>
</w:body></w:document>"#,
    );
    let source = minimal_package(&document, &[]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.normalized_table_count, 1);

    let xml_bytes = read_part(&normalized.data, "word/document.xml");
    let xml = String::from_utf8(xml_bytes.clone()).unwrap();
    assert!(
        !xml.contains("<w:tcPr xmlns:custom=\"urn:tcpr\"/>"),
        "self-closing w:tcPr must become open/close element: {xml}"
    );
    assert!(
        !xml.contains("<w:tcBorders xmlns:custom=\"urn:tcborders\"/>"),
        "self-closing w:tcBorders must become open/close element: {xml}"
    );
    assert!(
        xml.contains("<w:tcPr xmlns:custom=\"urn:tcpr\"><w:tcBorders>"),
        "existing attributes on w:tcPr must be preserved: {xml}"
    );
    assert!(
        xml.contains("<w:tcBorders xmlns:custom=\"urn:tcborders\"><w:top"),
        "existing attributes on w:tcBorders must be preserved: {xml}"
    );

    let parsed = XmlDocument::parse(&xml_bytes).unwrap();
    let table = descendants(parsed.root(), "w:tbl")[0];
    let row = table.direct_element("w:tr").unwrap();
    let cells = row.direct_elements("w:tc");
    assert_eq!(cells.len(), 3);

    for (idx, cell) in cells.iter().enumerate() {
        let tc_pr = cell
            .direct_element("w:tcPr")
            .unwrap_or_else(|| panic!("cell {idx} missing w:tcPr"));
        assert!(tc_pr.end.is_some(), "cell {idx} w:tcPr must have end tag");
        let tc_borders = tc_pr
            .direct_element("w:tcBorders")
            .unwrap_or_else(|| panic!("cell {idx} missing w:tcBorders"));
        assert!(
            tc_borders.end.is_some(),
            "cell {idx} w:tcBorders must have end tag"
        );
        for side in CELL_BORDER_SIDES {
            assert!(
                tc_borders.direct_element(&format!("w:{side}")).is_some(),
                "cell {idx} missing w:{side}"
            );
        }
    }

    let cell0_borders = cells[0]
        .direct_element("w:tcPr")
        .unwrap()
        .direct_element("w:tcBorders")
        .unwrap();
    assert_eq!(
        cell0_borders
            .direct_element("w:left")
            .unwrap()
            .attribute("w:val"),
        Some("nil")
    );
    for cell in &cells[1..] {
        let borders = cell
            .direct_element("w:tcPr")
            .unwrap()
            .direct_element("w:tcBorders")
            .unwrap();
        for side in CELL_BORDER_SIDES {
            assert_eq!(
                borders
                    .direct_element(&format!("w:{side}"))
                    .unwrap()
                    .attribute("w:val"),
                Some("single")
            );
        }
    }

    let second = normalize_package(normalized.data.clone()).unwrap();
    assert_eq!(second.normalized_table_count, 0);
    assert_eq!(second.data, normalized.data);
}

#[test]
fn table_border_normalization_preserves_ct_tcborders_xsd_order_with_diagonals() {
    let document = format!(
        r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body>
<w:tbl>
  <w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>
  <w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>
  <w:tr>
    <w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/><w:tl2br w:val="single" w:sz="6"/><w:tr2bl w:val="dashed" w:sz="6"/></w:tcBorders></w:tcPr><w:p/></w:tc>
    <w:tc><w:tcPr><w:tcBorders><w:top w:val="double" w:sz="8"/><w:insideH w:val="dotted"/><w:tl2br w:val="single"/></w:tcBorders></w:tcPr><w:p/></w:tc>
  </w:tr>
</w:tbl>
</w:body></w:document>"#,
    );
    let source = minimal_package(&document, &[]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.normalized_table_count, 1);

    let xml_bytes = read_part(&normalized.data, "word/document.xml");
    let parsed = XmlDocument::parse(&xml_bytes).unwrap();
    let table = descendants(parsed.root(), "w:tbl")[0];
    let row = table.direct_element("w:tr").unwrap();
    let cells = row.direct_elements("w:tc");

    let child_names = |cell: &XmlElement| -> Vec<String> {
        cell.direct_element("w:tcPr")
            .unwrap()
            .direct_element("w:tcBorders")
            .unwrap()
            .children
            .iter()
            .filter_map(|node| match node {
                XmlNode::Element(element) => {
                    Some(std::str::from_utf8(element.name()).unwrap().to_owned())
                }
                XmlNode::Raw(_) => None,
            })
            .collect()
    };

    assert_eq!(
        child_names(cells[0]),
        vec!["w:top", "w:left", "w:bottom", "w:right", "w:tl2br", "w:tr2bl"]
    );
    assert_eq!(
        child_names(cells[1]),
        vec![
            "w:top",
            "w:left",
            "w:bottom",
            "w:right",
            "w:insideH",
            "w:tl2br"
        ]
    );
}

#[test]
fn preserves_visible_styled_and_non_empty_underlined_runs() {
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:bdr w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:strike/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:dstrike w:val="true"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>Visible text</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">Name: </w:t></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">     </w:t></w:r></w:p>
<w:p><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><m:oMathPara><m:oMath><m:r><m:t>y</m:t></m:r></m:oMath></m:oMathPara><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><mc:AlternateContent><mc:Choice Requires="wps"/><mc:Fallback/></mc:AlternateContent><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:fldSimple w:instr="PAGE"/><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:endnoteReference w:id="1"/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:commentReference w:id="1"/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
</w:body></w:document>"#,
    );
    let source = minimal_package(&document, &[]);
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 0);
    assert_eq!(normalized.data, source);
}

#[test]
fn removes_invisible_underlined_runs_with_disabled_formatting() {
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:highlight w:val="none"/><w:shd w:val="nil"/><w:bdr w:val="none"/><w:strike w:val="0"/><w:dstrike w:val="off"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:u w:val="single"/><w:shd w:val="clear" w:fill="auto" w:color="auto"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
</w:body></w:document>"#,
    );
    let source = minimal_package(&document, &[]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 2);
    let xml = String::from_utf8(read_part(&normalized.data, "word/document.xml")).unwrap();
    assert!(!xml.contains("<w:u"));
    assert_eq!(xml.matches("xml:space=\"preserve\">   </w:t>").count(), 2);
    assert!(xml.contains("<w:highlight w:val=\"none\"/>"));
    assert!(xml.contains("<w:shd w:val=\"clear\" w:fill=\"auto\" w:color=\"auto\"/>"));
    let second = normalize_package(normalized.data.clone()).unwrap();
    assert_eq!(second.removed_underline_run_count, 0);
    assert_eq!(second.data, normalized.data);
}

#[test]
fn strips_underline_in_place_preserving_spacer_run_formatting() {
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body>
<w:p><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="48"/><w:szCs w:val="48"/><w:position w:val="6"/><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
</w:body></w:document>"#,
    );
    let source = minimal_package(&document, &[]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 1);

    let xml = String::from_utf8(read_part(&normalized.data, "word/document.xml")).unwrap();
    assert!(!xml.contains("<w:u"));
    assert!(xml.contains(r#"<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>"#));
    assert!(xml.contains(r#"<w:sz w:val="48"/>"#));
    assert!(xml.contains(r#"<w:szCs w:val="48"/>"#));
    assert!(xml.contains(r#"<w:position w:val="6"/>"#));
    assert!(xml.contains(r#"<w:t xml:space="preserve">   </w:t></w:r>"#));

    let second = normalize_package(normalized.data.clone()).unwrap();
    assert_eq!(second.removed_underline_run_count, 0);
    assert_eq!(second.data, normalized.data);
}

#[test]
fn preserves_underlined_runs_with_character_style_or_date_and_control_elements() {
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:rPr><w:rStyle w:val="HighlightStyle"/><w:sz w:val="48"/><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:dayShort/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:dayLong/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:monthShort/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:monthLong/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:yearShort/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:yearLong/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:control r:id="rIdCtrl"/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
<w:p><w:r><w:contentPart r:id="rIdPart"/></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p>
</w:body></w:document>"#,
    );
    let source = minimal_package(&document, &[]);
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 0);
    assert_eq!(normalized.data, source);
}

#[test]
fn respects_namespace_aware_ul_trail_space_and_on_off_values() {
    let document = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:body></w:document>"#,
    );

    let preserving_settings = [
        format!(r#"<settings xmlns="{WORD_NS}"><compat><ulTrailSpace/></compat></settings>"#),
        format!(
            r#"<wml:settings xmlns:wml="{WORD_NS}"><wml:compat><wml:ulTrailSpace/></wml:compat></wml:settings>"#
        ),
        format!(
            r#"<settings xmlns="{WORD_STRICT_NS}"><compat><ulTrailSpace/></compat></settings>"#
        ),
        format!(
            r#"<wml:settings xmlns:wml="{WORD_STRICT_NS}"><wml:ulTrailSpace wml:val="true"/></wml:settings>"#
        ),
        format!(
            r#"<w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace></w:ulTrailSpace></w:settings>"#
        ),
    ];
    for settings in preserving_settings {
        let source = minimal_package(&document, &[("word/settings.xml", settings.as_bytes())]);
        let normalized = normalize_package(source.clone()).unwrap();
        assert_eq!(
            normalized.removed_underline_run_count, 0,
            "expected settings {settings} to preserve trailing underlined spaces"
        );
        assert_eq!(normalized.data, source);
    }

    let non_preserving_settings = [
        format!(r#"<w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace w:val="0"/></w:settings>"#),
        format!(r#"<w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace w:val="false"/></w:settings>"#),
        format!(r#"<w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace w:val="off"/></w:settings>"#),
        format!(r#"<settings xmlns="{WORD_NS}"><ulTrailSpace val="0"/></settings>"#),
        format!(
            r#"<settings xmlns="urn:other"><wml:ulTrailSpace xmlns:wml="{WORD_NS}" wml:val="0"/></settings>"#
        ),
        format!(
            r#"<w:settings xmlns:w="{WORD_NS}" xmlns:x="urn:other"><x:ulTrailSpace/></w:settings>"#
        ),
    ];
    for settings in non_preserving_settings {
        let source = minimal_package(&document, &[("word/settings.xml", settings.as_bytes())]);
        let normalized = normalize_package(source).unwrap();
        assert_eq!(
            normalized.removed_underline_run_count, 1,
            "expected settings {settings} not to block underline removal"
        );
    }

    let dtd_settings = format!(
        r#"<!DOCTYPE settings [<!ENTITY x "boom">]><settings xmlns="{WORD_NS}"><ulTrailSpace/></settings>"#
    );
    let dtd_source = minimal_package(&document, &[("word/settings.xml", dtd_settings.as_bytes())]);
    assert_eq!(
        normalize_package(dtd_source).unwrap_err().code,
        "invalid-document"
    );
}

#[test]
fn vml_scan_skips_boilerplate_namespace_and_normalizes_actual_vml_shapes() {
    let modern_doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body><w:p><w:r><w:t>Modern DOCX</w:t></w:r></w:p></w:body></w:document>"#,
    );
    let modern_pkg_bytes = minimal_package(
        &modern_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"unused-image"),
        ],
    );
    let modern_pkg = Package::open(&modern_pkg_bytes).unwrap();
    assert!(
        DrawingIds::for_package(&modern_pkg).unwrap().is_none(),
        "boilerplate xmlns:v without VML element tags must skip VML scanning"
    );
    let modern_normalized = normalize_package(modern_pkg_bytes.clone()).unwrap();
    assert_eq!(modern_normalized.normalized_legacy_image_count, 0);
    assert_eq!(modern_normalized.data, modern_pkg_bytes);

    let legacy_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body><w:p><w:r><w:pict><v:shape id="_x0000_i1025" type="#_x0000_t75" style="width:48pt;height:24pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p></w:body></w:document>"##,
    );
    let legacy_pkg_bytes = minimal_package(
        &legacy_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"legacy-image"),
        ],
    );
    let legacy_pkg = Package::open(&legacy_pkg_bytes).unwrap();
    assert!(
        DrawingIds::for_package(&legacy_pkg).unwrap().is_some(),
        "document containing <w:pict>/<v:shape must enable VML drawing ID inventory"
    );
    let legacy_normalized = normalize_package(legacy_pkg_bytes).unwrap();
    assert_eq!(legacy_normalized.normalized_legacy_image_count, 1);
    let xml = String::from_utf8(read_part(&legacy_normalized.data, "word/document.xml")).unwrap();
    assert!(xml.contains("<w:drawing"));
    assert!(!xml.contains("<v:shape"));
}

#[test]
fn skips_tables_with_disallowed_or_oversized_tbl_border_attributes() {
    let disallowed_doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:custom="1"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
    );
    let disallowed_pkg = minimal_package(&disallowed_doc, &[]);
    let disallowed_result = normalize_package(disallowed_pkg.clone()).unwrap();
    assert_eq!(disallowed_result.normalized_table_count, 0);
    assert_eq!(disallowed_result.data, disallowed_pkg);

    // Oversized allowed attribute on w:tblBorders with enough cells that naive
    // materialization exceeds MAX_XML_BYTES in XmlDocument::serialize.
    let huge_color = "A".repeat(20_000);
    let mut oversized_doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:color="{huge_color}"/><w:left w:val="single" w:color="{huge_color}"/><w:bottom w:val="single" w:color="{huge_color}"/><w:right w:val="single" w:color="{huge_color}"/><w:insideH w:val="single" w:color="{huge_color}"/><w:insideV w:val="single" w:color="{huge_color}"/></w:tblBorders></w:tblPr><w:tblGrid>"#,
    );
    for _ in 0..10 {
        oversized_doc.push_str("<w:gridCol/>");
    }
    oversized_doc.push_str("</w:tblGrid>");
    for row in 0..100 {
        oversized_doc.push_str("<w:tr>");
        for col in 0..10 {
            if row == 0 && col == 0 {
                oversized_doc.push_str(
                    r#"<w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc>"#,
                );
            } else {
                oversized_doc.push_str("<w:tc><w:p/></w:tc>");
            }
        }
        oversized_doc.push_str("</w:tr>");
    }
    oversized_doc.push_str("</w:tbl></w:body></w:document>");

    let oversized_pkg = minimal_package(&oversized_doc, &[]);
    let oversized_result = normalize_package(oversized_pkg.clone()).unwrap();
    assert_eq!(oversized_result.normalized_table_count, 0);
    assert_eq!(oversized_result.data, oversized_pkg);
}

#[test]
fn skips_large_cell_count_table_exceeding_border_expansion_budget() {
    // Valid short CT_Border attributes (~400 bytes per side, under the per-border cap),
    // but 12,000 cells (~19.7 MiB materialized) would exceed both the expansion budget
    // and MAX_XML_BYTES if normalized.
    let padded_color = "F".repeat(380);
    let mut doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:color="{padded_color}"/><w:left w:val="single" w:color="{padded_color}"/><w:bottom w:val="single" w:color="{padded_color}"/><w:right w:val="single" w:color="{padded_color}"/><w:insideH w:val="single" w:color="{padded_color}"/><w:insideV w:val="single" w:color="{padded_color}"/></w:tblBorders></w:tblPr><w:tblGrid>"#,
    );
    let cols = 100;
    let rows = 120;
    for _ in 0..cols {
        doc.push_str("<w:gridCol/>");
    }
    doc.push_str("</w:tblGrid>");
    for row in 0..rows {
        doc.push_str("<w:tr>");
        for col in 0..cols {
            if row == 0 && col == 0 {
                doc.push_str(
                    r#"<w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc>"#,
                );
            } else {
                doc.push_str("<w:tc><w:p/></w:tc>");
            }
        }
        doc.push_str("</w:tr>");
    }
    doc.push_str("</w:tbl></w:body></w:document>");

    let pkg = minimal_package(&doc, &[]);
    let result = normalize_package(pkg.clone()).unwrap();
    assert_eq!(result.normalized_table_count, 0);
    assert_eq!(result.data, pkg);
}

#[test]
fn normalizes_tables_with_standard_ct_border_attributes_and_shared_budget() {
    let standard_attrs = r#"w:val="single" w:color="336699" w:themeColor="accent1" w:themeTint="80" w:themeShade="BF" w:sz="6" w:space="0" w:shadow="0" w:frame="0""#;
    let valid_doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top {standard_attrs}/><w:left {standard_attrs}/><w:bottom {standard_attrs}/><w:right {standard_attrs}/><w:insideH {standard_attrs}/><w:insideV {standard_attrs}/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
    );
    let valid_pkg = minimal_package(&valid_doc, &[]);
    let normalized = normalize_package(valid_pkg).unwrap();
    assert_eq!(normalized.normalized_table_count, 1);
    let xml = String::from_utf8(read_part(&normalized.data, "word/document.xml")).unwrap();
    assert!(xml.contains(r#"w:themeColor="accent1""#));
    assert!(xml.contains(r#"w:frame="0""#));

    // Two tables in the same document each using ~2.5 MiB of expansion:
    // the first fits inside the 4 MiB cumulative budget, the second is skipped.
    let padded_color = "C".repeat(380);
    let make_table = || {
        let mut tbl = format!(
            r#"<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:color="{padded_color}"/><w:left w:val="single" w:color="{padded_color}"/><w:bottom w:val="single" w:color="{padded_color}"/><w:right w:val="single" w:color="{padded_color}"/><w:insideH w:val="single" w:color="{padded_color}"/><w:insideV w:val="single" w:color="{padded_color}"/></w:tblBorders></w:tblPr><w:tblGrid>"#,
        );
        let cols = 50;
        let rows = 32; // 1,600 cells * ~1,650 bytes ~= 2.64 MiB
        for _ in 0..cols {
            tbl.push_str("<w:gridCol/>");
        }
        tbl.push_str("</w:tblGrid>");
        for row in 0..rows {
            tbl.push_str("<w:tr>");
            for col in 0..cols {
                if row == 0 && col == 0 {
                    tbl.push_str(
                        r#"<w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc>"#,
                    );
                } else {
                    tbl.push_str("<w:tc><w:p/></w:tc>");
                }
            }
            tbl.push_str("</w:tr>");
        }
        tbl.push_str("</w:tbl>");
        tbl
    };
    let multi_doc = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body>{}{}</w:body></w:document>"#,
        make_table(),
        make_table(),
    );
    let multi_pkg = minimal_package(&multi_doc, &[]);
    let multi_result = normalize_package(multi_pkg).unwrap();
    assert_eq!(multi_result.normalized_table_count, 1);
}

#[test]
fn preserves_ole_objects_and_mc_fallback_vml_images() {
    let ole_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:object w:dxaOrig="1440" w:dyaOrig="720"><v:shape id="_x0000_i1025" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f" o:ole=""><v:imagedata r:id="rIdImage" o:title=""/></v:shape><o:OLEObject Type="Embed" ProgID="Excel.Sheet.12" ShapeID="_x0000_i1025" DrawAspect="Content" ObjectID="_12345" r:id="rIdUnknown"/></w:object></w:r></w:p>
<w:p><w:r><w:object><v:shape id="_x0000_i1026" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f" o:ole=""><v:imagedata r:id="rIdImage"/></v:shape></w:object></w:r></w:p>
<w:p><w:r><w:object><v:shape id="_x0000_i1027" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape><w:control r:id="rIdUnknown"/></w:object></w:r></w:p>
</w:body></w:document>"##,
    );
    let ole_source = minimal_package(
        &ole_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"ole-preview"),
            ("custom/item.bin", b"ole-binary"),
        ],
    );
    let ole_result = normalize_package(ole_source.clone()).unwrap();
    assert_eq!(ole_result.normalized_legacy_image_count, 0);
    assert_eq!(ole_result.data, ole_source);

    let fallback_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:t>Modern</w:t></mc:Choice><mc:Fallback><w:pict><v:shape id="_x0000_i1028" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>
</w:body></w:document>"##,
    );
    let fallback_source = minimal_package(
        &fallback_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"fallback-image"),
        ],
    );
    let fallback_result = normalize_package(fallback_source.clone()).unwrap();
    assert_eq!(fallback_result.normalized_legacy_image_count, 0);
    assert_eq!(fallback_result.data, fallback_source);
}

#[test]
fn preserves_mc_fallback_vml_images_by_namespace_uri() {
    let pict = r##"<w:pict><v:shape id="_x0000_i1029" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict>"##;
    let assets: &[(&str, &[u8])] = &[
        ("word/_rels/document.xml.rels", RELS),
        ("word/media/image1.png", b"fallback-image"),
    ];

    // Custom prefixes (mce, ns1) and default namespace bound to Markup Compatibility URI.
    let preserved_cases = [
        (
            "mce prefix",
            format!(
                r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:mce="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:r><mce:AlternateContent><mce:Choice Requires="wps"><w:t>Modern</w:t></mce:Choice><mce:Fallback>{pict}</mce:Fallback></mce:AlternateContent></w:r></w:p>
</w:body></w:document>"##
            ),
        ),
        (
            "ns1 prefix",
            format!(
                r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:ns1="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:r><ns1:AlternateContent><ns1:Choice Requires="wps"><w:t>Modern</w:t></ns1:Choice><ns1:Fallback>{pict}</ns1:Fallback></ns1:AlternateContent></w:r></w:p>
</w:body></w:document>"##
            ),
        ),
        (
            "default namespace",
            format!(
                r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><AlternateContent xmlns="http://schemas.openxmlformats.org/markup-compatibility/2006"><Choice Requires="wps"><w:t>Modern</w:t></Choice><Fallback>{pict}</Fallback></AlternateContent></w:r></w:p>
</w:body></w:document>"##
            ),
        ),
        (
            "default namespace on Fallback element itself",
            format!(
                r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><Fallback xmlns="http://schemas.openxmlformats.org/markup-compatibility/2006">{pict}</Fallback></w:r></w:p>
</w:body></w:document>"##
            ),
        ),
    ];

    for (label, doc) in preserved_cases {
        let source = minimal_package(&doc, assets);
        let result = normalize_package(source.clone()).unwrap();
        assert_eq!(
            result.normalized_legacy_image_count, 0,
            "expected {label} Fallback VML image to be preserved"
        );
        assert_eq!(
            result.data, source,
            "expected {label} package to remain unchanged"
        );
    }

    // Same document with both a custom-prefix Fallback <w:pict> and a regular <w:pict>.
    let mixed_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:mce="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:r><mce:AlternateContent><mce:Choice Requires="wps"><w:t>Modern</w:t></mce:Choice><mce:Fallback>{pict}</mce:Fallback></mce:AlternateContent></w:r></w:p>
<w:p><w:r>{pict}</w:r></w:p>
</w:body></w:document>"##
    );
    let mixed_result = normalize_package(minimal_package(&mixed_doc, assets)).unwrap();
    assert_eq!(mixed_result.normalized_legacy_image_count, 1);
    let mixed_xml = String::from_utf8(read_part(&mixed_result.data, "word/document.xml")).unwrap();
    assert!(mixed_xml.contains("<mce:Fallback><w:pict"));
    assert!(mixed_xml.contains("<w:drawing"));

    // Explicit rebinding of xmlns:mc to an unrelated URI must NOT skip conversion.
    let rebound_mc_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:mc="http://example.com/other"><w:body>
<w:p><w:r><mc:Fallback>{pict}</mc:Fallback></w:r></w:p>
</w:body></w:document>"##
    );
    let rebound_mc_result = normalize_package(minimal_package(&rebound_mc_doc, assets)).unwrap();
    assert_eq!(rebound_mc_result.normalized_legacy_image_count, 1);
    let rebound_mc_xml =
        String::from_utf8(read_part(&rebound_mc_result.data, "word/document.xml")).unwrap();
    assert!(rebound_mc_xml.contains("<mc:Fallback><w:drawing"));
    assert!(!rebound_mc_xml.contains("<w:pict"));

    // Nested scope override (rebound to other URI) and unbinding (xmlns:mce="") must NOT skip.
    let nested_override_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:mce="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
<w:p><w:r xmlns:mce="http://example.com/other"><mce:Fallback>{pict}</mce:Fallback></w:r></w:p>
<w:p><w:r xmlns:mce=""><mce:Fallback>{pict}</mce:Fallback></w:r></w:p>
<w:p><w:r><mce:Fallback>{pict}</mce:Fallback></w:r></w:p>
</w:body></w:document>"##
    );
    let nested_result = normalize_package(minimal_package(&nested_override_doc, assets)).unwrap();
    assert_eq!(nested_result.normalized_legacy_image_count, 2);
    let nested_xml =
        String::from_utf8(read_part(&nested_result.data, "word/document.xml")).unwrap();
    assert_eq!(nested_xml.matches("<w:drawing").count(), 2);
    assert_eq!(nested_xml.matches("<w:pict").count(), 1);

    // Sibling scope isolation: xmlns:ns1 declared on an earlier sibling does not leak.
    let sibling_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><ns1:AlternateContent xmlns:ns1="http://schemas.openxmlformats.org/markup-compatibility/2006"><ns1:Fallback>{pict}</ns1:Fallback></ns1:AlternateContent></w:r></w:p>
<w:p><w:r><ns1:Fallback xmlns:ns1="http://example.com/other">{pict}</ns1:Fallback></w:r></w:p>
</w:body></w:document>"##
    );
    let sibling_result = normalize_package(minimal_package(&sibling_doc, assets)).unwrap();
    assert_eq!(sibling_result.normalized_legacy_image_count, 1);
    let sibling_xml =
        String::from_utf8(read_part(&sibling_result.data, "word/document.xml")).unwrap();
    assert_eq!(sibling_xml.matches("<w:drawing").count(), 1);
    assert_eq!(sibling_xml.matches("<w:pict").count(), 1);

    // Undeclared mc:Fallback retains backward-compatible skip behavior.
    let undeclared_mc_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><mc:Fallback>{pict}</mc:Fallback></w:r></w:p>
</w:body></w:document>"##
    );
    let undeclared_mc_source = minimal_package(&undeclared_mc_doc, assets);
    let undeclared_mc_result = normalize_package(undeclared_mc_source.clone()).unwrap();
    assert_eq!(undeclared_mc_result.normalized_legacy_image_count, 0);
    assert_eq!(undeclared_mc_result.data, undeclared_mc_source);
}

#[test]
fn skips_active_vml_strokes_and_fills_but_converts_explicitly_disabled_ones() {
    let active_cases = [
        r#"<v:stroke on="t" color="red"/>"#,
        r#"<v:stroke color="red"/>"#,
        r#"<v:fill on="t" color="yellow"/>"#,
        r#"<v:fill color="yellow"/>"#,
    ];
    for child in active_cases {
        let doc = format!(
            r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape id="_x0000_i1030" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/>{child}</v:shape></w:pict></w:r></w:p>
</w:body></w:document>"##,
        );
        let source = minimal_package(
            &doc,
            &[
                ("word/_rels/document.xml.rels", RELS),
                ("word/media/image1.png", b"styled-image"),
            ],
        );
        let result = normalize_package(source.clone()).unwrap();
        assert_eq!(
            result.normalized_legacy_image_count, 0,
            "expected {child} to prevent VML conversion"
        );
        assert_eq!(result.data, source);
    }

    let disabled_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape id="_x0000_i1031" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/><v:stroke on="f" color="red"/><v:fill on="false" color="yellow"/></v:shape></w:pict></w:r></w:p>
<w:p><w:r><w:pict><v:shape id="_x0000_i1032" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/><v:stroke on="0"/><v:fill on="0"/></v:shape></w:pict></w:r></w:p>
</w:body></w:document>"##,
    );
    let disabled_source = minimal_package(
        &disabled_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"disabled-style-image"),
        ],
    );
    let disabled_result = normalize_package(disabled_source).unwrap();
    assert_eq!(disabled_result.normalized_legacy_image_count, 2);
    let xml = String::from_utf8(read_part(&disabled_result.data, "word/document.xml")).unwrap();
    assert!(!xml.contains("<w:pict"));
    assert_eq!(xml.matches("<w:drawing").count(), 2);
}

#[test]
fn converts_unitless_vml_css_lengths_as_pixels_and_enforces_i32_emu_bound() {
    let unitless_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape id="_x0000_i1040" type="#_x0000_t75" style="width:100;height:50" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p>
</w:body></w:document>"##,
    );
    let unitless_source = minimal_package(
        &unitless_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"unitless-image"),
        ],
    );
    let unitless_result = normalize_package(unitless_source).unwrap();
    assert_eq!(unitless_result.normalized_legacy_image_count, 1);
    let xml = String::from_utf8(read_part(&unitless_result.data, "word/document.xml")).unwrap();
    assert!(
        xml.contains(r#"cx="952500" cy="476250""#),
        "expected unitless 100x50 to convert as 96 DPI px: {xml}"
    );

    // 300000 * 9525 = 2_857_500_000 > i32::MAX (2_147_483_647)
    let oversized_doc = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape id="_x0000_i1041" type="#_x0000_t75" style="width:300000;height:50" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p>
</w:body></w:document>"##,
    );
    let oversized_source = minimal_package(
        &oversized_doc,
        &[
            ("word/_rels/document.xml.rels", RELS),
            ("word/media/image1.png", b"oversized-image"),
        ],
    );
    let oversized_result = normalize_package(oversized_source.clone()).unwrap();
    assert_eq!(oversized_result.normalized_legacy_image_count, 0);
    assert_eq!(oversized_result.data, oversized_source);
}

#[test]
fn accepts_cased_document_and_content_types_preserving_original_entry_casing() {
    let document = format!(
        r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p></w:body></w:document>"#,
    );
    let source = package(&[
        (
            "[CONTENT_TYPES].XML",
            br#"<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#,
        ),
        ("word/Document.xml", document.as_bytes()),
    ]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 1);

    let archive = ZipArchive::new(Cursor::new(&normalized.data)).unwrap();
    let entry_names: HashSet<String> = archive.file_names().map(str::to_owned).collect();
    assert!(entry_names.contains("[CONTENT_TYPES].XML"));
    assert!(entry_names.contains("word/Document.xml"));
    assert!(!entry_names.contains("word/document.xml"));

    let xml = String::from_utf8(read_part(&normalized.data, "word/Document.xml")).unwrap();
    assert!(!xml.contains("<w:u"));

    let second = normalize_package(normalized.data.clone()).unwrap();
    assert_eq!(second.removed_underline_run_count, 0);
    assert_eq!(second.data, normalized.data);
}

#[test]
fn resolves_custom_main_document_from_package_rels_transitional_and_strict() {
    let document = format!(
        r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p></w:body></w:document>"#,
    );

    let transitional_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/custom/MainBody.xml"/></Relationships>"#;
    let transitional_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_RELS/.RELS", transitional_rels),
        ("custom/mainbody.xml", document.as_bytes()),
    ]);
    let normalized = normalize_package(transitional_pkg).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 1);
    let xml = String::from_utf8(read_part(&normalized.data, "custom/mainbody.xml")).unwrap();
    assert!(!xml.contains("<w:u"));

    let strict_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument" Target="MainDoc.xml"/></Relationships>"#;
    let strict_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", strict_rels),
        ("MainDoc.xml", document.as_bytes()),
    ]);
    let strict_normalized = normalize_package(strict_pkg).unwrap();
    assert_eq!(strict_normalized.removed_underline_run_count, 1);
    let strict_xml = String::from_utf8(read_part(&strict_normalized.data, "MainDoc.xml")).unwrap();
    assert!(!strict_xml.contains("<w:u"));
}

#[test]
fn respects_cased_settings_xml_ul_trail_space() {
    let document = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p></w:body></w:document>"#,
    );
    let settings = format!(r#"<w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace/></w:settings>"#);
    let source = minimal_package(&document, &[("word/Settings.xml", settings.as_bytes())]);
    let normalized = normalize_package(source.clone()).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 0);
    assert_eq!(normalized.data, source);
}

#[test]
fn converts_vml_images_with_mixed_case_rels_and_image_targets() {
    let document = format!(
        r##"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body>
<w:p><w:r><w:pict><v:shape id="_x0000_i1025" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p>
</w:body></w:document>"##,
    );
    let cased_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/Image1.PNG"/></Relationships>"#;
    let source = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("word/Document.xml", document.as_bytes()),
        ("WORD/_RELS/document.xml.rels", cased_rels),
        ("word/media/image1.png", b"opaque-image"),
    ]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.normalized_legacy_image_count, 1);

    let xml = String::from_utf8(read_part(&normalized.data, "word/Document.xml")).unwrap();
    assert!(xml.contains("<w:drawing"));
    assert!(!xml.contains("<w:pict"));
    assert!(xml.contains(r#"r:embed="rIdImage""#));
    assert_eq!(
        read_part(&normalized.data, "word/media/image1.png"),
        b"opaque-image"
    );
}

#[test]
fn normalizes_comments_and_custom_relationship_headers_and_footers() {
    let document = format!(
        r#"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p></w:body></w:document>"#,
    );
    let comments = format!(
        r#"<?xml version="1.0"?><w:comments xmlns:w="{WORD_NS}"><w:comment w:id="0"><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:comment></w:comments>"#,
    );
    let custom_header = format!(
        r#"<?xml version="1.0"?><w:hdr xmlns:w="{WORD_NS}"><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:hdr>"#,
    );
    let custom_footer = format!(
        r#"<?xml version="1.0"?><w:ftr xmlns:w="{WORD_NS}"><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:ftr>"#,
    );
    let doc_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdHdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="CustomHeader.XML"/><Relationship Id="rIdFtr" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/footer" Target="footers/MyFooter.xml"/></Relationships>"#;
    let source = minimal_package(
        &document,
        &[
            ("word/_rels/document.xml.rels", doc_rels),
            ("word/comments.xml", comments.as_bytes()),
            ("word/customheader.xml", custom_header.as_bytes()),
            ("word/footers/MyFooter.xml", custom_footer.as_bytes()),
        ],
    );

    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.removed_underline_run_count, 3);
    for part in [
        "word/comments.xml",
        "word/customheader.xml",
        "word/footers/MyFooter.xml",
    ] {
        let xml = String::from_utf8(read_part(&normalized.data, part)).unwrap();
        assert!(!xml.contains("<w:u"), "expected {part} to be normalized");
    }
}

#[test]
fn drawing_ids_inventory_includes_mixed_case_word_xml_parts() {
    let vml = format!(
        r##"<w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:p><w:r><w:pict><v:shape id="picture" type="#_x0000_t75" stroked="f" style="width:12pt;height:12pt"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p></w:document>"##,
    );
    let header = format!(
        r#"<w:hdr xmlns:w="{WORD_NS}" xmlns:wp="{DRAWING_WORD_NS}"><wp:docPr id="1"/></w:hdr>"#,
    );
    let comments = format!(
        r#"<w:comments xmlns:w="{WORD_NS}" xmlns:wp="{DRAWING_WORD_NS}"><wp:docPr id="2"/></w:comments>"#,
    );
    let source = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("Word/Document.XML", vml.as_bytes()),
        ("Word/Header1.XML", header.as_bytes()),
        ("word/Comments.XML", comments.as_bytes()),
        ("word/_rels/document.xml.rels", RELS),
        ("word/media/image1.png", b"owned-fixture"),
    ]);

    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.normalized_legacy_image_count, 1);
    let body = String::from_utf8(read_part(&normalized.data, "Word/Document.XML")).unwrap();
    assert!(
        body.contains(r#"<wp:docPr id="3""#),
        "expected allocated docPr id to avoid mixed-case header/comments ids: {body}"
    );
}

#[test]
fn rejects_opc_edge_cases_cleanly_with_invalid_document() {
    let doc = format!(r#"<w:document xmlns:w="{WORD_NS}"><w:body/></w:document>"#);

    let duplicate_folded = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("word/document.xml", doc.as_bytes()),
        ("word/Document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(duplicate_folded).unwrap_err().code,
        "invalid-document"
    );

    let missing_content_types = package(&[("word/document.xml", doc.as_bytes())]);
    assert_eq!(
        normalize_package(missing_content_types).unwrap_err().code,
        "invalid-document"
    );

    let missing_main_target = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        (
            "_rels/.rels",
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/missing.xml"/></Relationships>"#,
        ),
    ]);
    assert_eq!(
        normalize_package(missing_main_target).unwrap_err().code,
        "invalid-document"
    );

    let malformed_rels = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", b"<Relationships><Relationship"),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(malformed_rels).unwrap_err().code,
        "invalid-document"
    );

    let external_main = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        (
            "_rels/.rels",
            br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="https://example.com/doc.xml" TargetMode="External"/></Relationships>"#,
        ),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(external_main).unwrap_err().code,
        "invalid-document"
    );
}

#[test]
fn vml_scan_sink_detects_tags_across_chunk_boundaries() {
    for tag in [
        b"<v:shape".as_slice(),
        b"<w:pict>".as_slice(),
        b"<o:lock".as_slice(),
    ] {
        for split in 1..tag.len() {
            let mut sink = VmlScanSink::new();
            sink.write_all(b"prefix").unwrap();
            sink.write_all(&tag[..split]).unwrap();
            sink.write_all(&tag[split..]).unwrap();
            sink.write_all(b"suffix").unwrap();
            assert!(
                sink.found_vml,
                "VmlScanSink must detect {:?} split at {split}",
                std::str::from_utf8(tag)
            );
        }
    }

    let mut clean = VmlScanSink::new();
    clean
        .write_all(br#"<w:document xmlns:v="urn:schemas-microsoft-com:vml"><w:body/></w:document>"#)
        .unwrap();
    assert!(!clean.found_vml);
}

#[test]
fn package_open_validates_lazily_and_optional_part_reads_accurately() {
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>Lazy</w:t></w:r></w:p></w:body></w:document>"#
    );
    let settings = format!(r#"<w:settings xmlns:w="{WORD_NS}"/>"#);
    let source = minimal_package(&document, &[("word/settings.xml", settings.as_bytes())]);
    let pkg = Package::open(&source).unwrap();
    assert!(!pkg.has_vml_markup);
    assert_eq!(
        pkg.optional_part("word/settings.xml").unwrap().as_deref(),
        Some(settings.as_bytes())
    );
    assert_eq!(
        pkg.optional_part("word/document.xml").unwrap().as_deref(),
        Some(document.as_bytes())
    );
    assert_eq!(pkg.optional_part("word/missing.xml").unwrap(), None);
}

#[test]
fn vml_scan_sink_scans_discovered_custom_main_and_header_parts() {
    let custom_main = format!(
        r##"<?xml version="1.0"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:wp="{DRAWING_WORD_NS}"><w:body><w:p><wp:docPr id="1"/></w:p><w:p><w:r><w:pict><v:shape id="_x0000_i1050" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p></w:body></w:document>"##,
    );
    let custom_header = format!(
        r##"<?xml version="1.0"?><w:hdr xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}" xmlns:wp="{DRAWING_WORD_NS}"><w:p><wp:docPr id="2"/></w:p><w:p><w:r><w:pict><v:shape id="_x0000_i1051" type="#_x0000_t75" style="width:48pt;height:24pt" stroked="f"><v:imagedata r:id="rIdHdrImg"/></v:shape></w:pict></w:r></w:p></w:hdr>"##,
    );
    let pkg_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="custom/MainBody.xml"/></Relationships>"#;
    let main_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rIdHdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="headers/CustomHdr.xml"/></Relationships>"#;
    let hdr_rels = br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdHdrImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>"#;

    let source = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", pkg_rels),
        ("custom/MainBody.xml", custom_main.as_bytes()),
        ("custom/_rels/MainBody.xml.rels", main_rels),
        ("custom/headers/CustomHdr.xml", custom_header.as_bytes()),
        ("custom/headers/_rels/CustomHdr.xml.rels", hdr_rels),
        ("custom/media/image1.png", b"custom-vml-image"),
    ]);

    let pkg = Package::open(&source).unwrap();
    assert!(pkg.has_vml_markup);
    drop(pkg);

    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.normalized_legacy_image_count, 2);

    let main_xml = String::from_utf8(read_part(&normalized.data, "custom/MainBody.xml")).unwrap();
    assert!(main_xml.contains("<w:drawing"));
    assert!(!main_xml.contains("<w:pict"));
    assert!(
        main_xml.contains(r#"<wp:docPr id="3""#) || main_xml.contains(r#"<wp:docPr id="4""#),
        "custom main doc should avoid existing docPr ids 1 and 2: {main_xml}"
    );

    let hdr_xml =
        String::from_utf8(read_part(&normalized.data, "custom/headers/CustomHdr.xml")).unwrap();
    assert!(hdr_xml.contains("<w:drawing"));
    assert!(!hdr_xml.contains("<w:pict"));
    assert!(
        hdr_xml.contains(r#"<wp:docPr id="3""#) || hdr_xml.contains(r#"<wp:docPr id="4""#),
        "custom header should avoid existing docPr ids 1 and 2: {hdr_xml}"
    );
}

fn with_utf8_bom(bytes: &[u8]) -> Vec<u8> {
    let mut output = Vec::with_capacity(3 + bytes.len());
    output.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    output.extend_from_slice(bytes);
    output
}

#[test]
fn utf8_bom_xml_parts_open_and_normalize_cleanly() {
    let pkg_rels = with_utf8_bom(
        br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#,
    );
    let doc_rels = with_utf8_bom(
        br#"<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>"#,
    );
    let document = with_utf8_bom(
        format!(
            r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body><w:p><w:r><w:pict><v:shape id="_x0000_i1025" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p></w:body></w:document>"##
        )
        .as_bytes(),
    );
    let empty_settings = with_utf8_bom(
        format!(r#"<?xml version="1.0" encoding="UTF-8"?><w:settings xmlns:w="{WORD_NS}"/>"#)
            .as_bytes(),
    );

    let source = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", &pkg_rels),
        ("word/document.xml", &document),
        ("word/_rels/document.xml.rels", &doc_rels),
        ("word/settings.xml", &empty_settings),
        ("word/media/image1.png", b"bom-image"),
    ]);
    let normalized = normalize_package(source).unwrap();
    assert_eq!(normalized.normalized_legacy_image_count, 1);
    assert_eq!(normalized.removed_underline_run_count, 1);
    let xml = String::from_utf8(read_part(&normalized.data, "word/document.xml")).unwrap();
    assert!(xml.contains("<w:drawing"));
    assert!(!xml.contains("<w:pict"));
    assert!(!xml.contains("<w:u"));

    // BOM-prefixed settings.xml with w:ulTrailSpace and clean BOM-prefixed document.xml
    let trail_settings = with_utf8_bom(
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace/></w:settings>"#
        )
        .as_bytes(),
    );
    let underline_only_doc = with_utf8_bom(
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:body></w:document>"#
        )
        .as_bytes(),
    );
    let preserved_source = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", &pkg_rels),
        ("word/document.xml", &underline_only_doc),
        ("word/_rels/document.xml.rels", &doc_rels),
        ("word/settings.xml", &trail_settings),
    ]);
    let preserved = normalize_package(preserved_source.clone()).unwrap();
    assert_eq!(preserved.removed_underline_run_count, 0);
    assert_eq!(preserved.data, preserved_source);

    // Double UTF-8 BOM must NOT be stripped and must fail with invalid-document
    let double_bom_doc = with_utf8_bom(&underline_only_doc);
    let double_bom_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("word/document.xml", &double_bom_doc),
    ]);
    assert_eq!(
        normalize_package(double_bom_pkg).unwrap_err().code,
        "invalid-document"
    );

    let double_bom_rels = with_utf8_bom(&pkg_rels);
    let double_bom_rels_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", &double_bom_rels),
        ("word/document.xml", &underline_only_doc),
    ]);
    assert_eq!(
        normalize_package(double_bom_rels_pkg).unwrap_err().code,
        "invalid-document"
    );
}

#[test]
fn prefixed_rels_resolve_main_settings_related_content_and_images() {
    let custom_main = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:body><w:p><w:r><w:pict><v:shape id="_x0000_i1060" type="#_x0000_t75" style="width:72pt;height:36pt" stroked="f"><v:imagedata r:id="rIdImage"/></v:shape></w:pict></w:r></w:p><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">   </w:t></w:r></w:p></w:body></w:document>"##
    );
    let custom_header = format!(
        r##"<?xml version="1.0" encoding="UTF-8"?><w:hdr xmlns:w="{WORD_NS}" xmlns:v="{VML_NS}" xmlns:o="{OFFICE_NS}" xmlns:r="{RELATIONSHIPS_NS}"><w:p><w:r><w:pict><v:shape id="_x0000_i1061" type="#_x0000_t75" style="width:48pt;height:24pt" stroked="f"><v:imagedata r:id="rIdHdrImg"/></v:shape></w:pict></w:r></w:p><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">  </w:t></w:r></w:p></w:hdr>"##
    );
    let custom_settings = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><w:settings xmlns:w="{WORD_NS}"><w:ulTrailSpace/></w:settings>"#
    );
    let pkg_rels = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"><ns0:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="custom/MainBody.xml"/></ns0:Relationships>"#
    );
    let main_rels = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"><ns0:Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><ns0:Relationship Id="rIdHdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="headers/CustomHdr.xml"/><ns0:Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="customSettings.xml"/></ns0:Relationships>"#
    );
    let hdr_rels = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"><ns0:Relationship Id="rIdHdrImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></ns0:Relationships>"#
    );

    let source = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", pkg_rels.as_bytes()),
        ("custom/MainBody.xml", custom_main.as_bytes()),
        ("custom/_rels/MainBody.xml.rels", main_rels.as_bytes()),
        ("custom/customSettings.xml", custom_settings.as_bytes()),
        ("custom/headers/CustomHdr.xml", custom_header.as_bytes()),
        (
            "custom/headers/_rels/CustomHdr.xml.rels",
            hdr_rels.as_bytes(),
        ),
        ("custom/media/image1.png", b"prefixed-rels-image"),
    ]);

    let normalized = normalize_package(source).unwrap();
    // Both main doc and custom header VML images converted via prefixed .rels
    assert_eq!(normalized.normalized_legacy_image_count, 2);
    // Custom settings resolved via prefixed .rels preserved trailing underline spaces
    assert_eq!(normalized.removed_underline_run_count, 0);

    let main_xml = String::from_utf8(read_part(&normalized.data, "custom/MainBody.xml")).unwrap();
    assert!(main_xml.contains("<w:drawing"));
    assert!(!main_xml.contains("<w:pict"));
    assert!(main_xml.contains("<w:u"));

    let hdr_xml =
        String::from_utf8(read_part(&normalized.data, "custom/headers/CustomHdr.xml")).unwrap();
    assert!(hdr_xml.contains("<w:drawing"));
    assert!(!hdr_xml.contains("<w:pict"));
    assert!(hdr_xml.contains("<w:u"));
}

#[test]
fn prefixed_rels_reject_external_targets_and_malformed_namespaces() {
    let doc = format!(r#"<w:document xmlns:w="{WORD_NS}"><w:body/></w:document>"#);

    let external_prefixed = format!(
        r#"<?xml version="1.0"?><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"><ns0:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="https://example.com/doc.xml" TargetMode="External"/></ns0:Relationships>"#
    );
    let external_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", external_prefixed.as_bytes()),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(external_pkg).unwrap_err().code,
        "invalid-document"
    );

    let wrong_ns_rels = br#"<?xml version="1.0"?><ns0:Relationships xmlns:ns0="http://example.com/wrong"><ns0:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></ns0:Relationships>"#;
    let wrong_pkg_rels = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", wrong_ns_rels),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(wrong_pkg_rels).unwrap_err().code,
        "invalid-document"
    );

    let wrong_doc_rels = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("word/document.xml", doc.as_bytes()),
        ("word/_rels/document.xml.rels", wrong_ns_rels),
    ]);
    assert_eq!(
        normalize_package(wrong_doc_rels).unwrap_err().code,
        "invalid-document"
    );

    let wrong_child_ns = format!(
        r#"<?xml version="1.0"?><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></ns0:Relationships>"#
    );
    let wrong_child_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", wrong_child_ns.as_bytes()),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(wrong_child_pkg).unwrap_err().code,
        "invalid-document"
    );

    let dtd_rels = format!(
        r#"<?xml version="1.0"?><!DOCTYPE Relationships [<!ENTITY x "boom">]><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"/>"#
    );
    let dtd_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", dtd_rels.as_bytes()),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(dtd_pkg).unwrap_err().code,
        "invalid-document"
    );

    let mismatched_tag_rels = format!(
        r#"<?xml version="1.0"?><ns0:Relationships xmlns:ns0="{PACKAGE_RELATIONSHIPS_NS}"></ns0:Wrong>"#
    );
    let mismatched_pkg = package(&[
        ("[Content_Types].xml", b"<Types/>"),
        ("_rels/.rels", mismatched_tag_rels.as_bytes()),
        ("word/document.xml", doc.as_bytes()),
    ]);
    assert_eq!(
        normalize_package(mismatched_pkg).unwrap_err().code,
        "invalid-document"
    );
}
