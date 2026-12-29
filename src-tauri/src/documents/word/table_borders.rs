use super::*;

const ALLOWED_BORDER_ATTRIBUTES: [&str; 9] = [
    "w:val",
    "w:color",
    "w:themeColor",
    "w:themeTint",
    "w:themeShade",
    "w:sz",
    "w:space",
    "w:shadow",
    "w:frame",
];
const MAX_BORDER_ELEMENT_BYTES: usize = 512;
pub(super) const MAX_TABLE_BORDER_EXPANSION_BYTES: usize = MAX_XML_BYTES / 4;

pub(super) fn normalize_tables(nodes: &mut [XmlNode]) -> usize {
    let mut remaining_bytes = MAX_TABLE_BORDER_EXPANSION_BYTES;
    normalize_tables_with_budget(nodes, &mut remaining_bytes)
}

fn normalize_tables_with_budget(nodes: &mut [XmlNode], remaining_bytes: &mut usize) -> usize {
    let mut count = 0_usize;
    for node in nodes {
        let XmlNode::Element(element) = node else {
            continue;
        };
        count += normalize_tables_with_budget(&mut element.children, remaining_bytes);
        if element.is("w:tbl") && normalize_table(element, remaining_bytes) {
            count += 1;
        }
    }
    count
}

fn inherited_border_sides(
    row_index: usize,
    row_count: usize,
    column_index: usize,
    last_column: usize,
    column_count: usize,
) -> [&'static str; 4] {
    [
        if row_index == 0 { "top" } else { "insideH" },
        if column_index == 0 { "left" } else { "insideV" },
        if row_index + 1 == row_count {
            "bottom"
        } else {
            "insideH"
        },
        if last_column == column_count {
            "right"
        } else {
            "insideV"
        },
    ]
}

fn normalize_table(table: &mut XmlElement, remaining_bytes: &mut usize) -> bool {
    let Some((sources, row_spans, column_count, projected_bytes)) =
        analyze_table(table, *remaining_bytes)
    else {
        return false;
    };
    *remaining_bytes -= projected_bytes;

    let row_count = row_spans.len();
    let mut row_index = 0_usize;
    for child in &mut table.children {
        let XmlNode::Element(row) = child else {
            continue;
        };
        if !row.is("w:tr") {
            continue;
        }
        let spans = &row_spans[row_index];
        let mut cell_index = 0_usize;
        let mut column_index = 0_usize;
        for row_child in &mut row.children {
            let XmlNode::Element(cell) = row_child else {
                continue;
            };
            if !cell.is("w:tc") {
                continue;
            }
            let span = spans[cell_index];
            let last_column = column_index + span;
            let inherited = inherited_border_sides(
                row_index,
                row_count,
                column_index,
                last_column,
                column_count,
            );
            materialize_cell_borders(cell, &sources, inherited);
            column_index = last_column;
            cell_index += 1;
        }
        row_index += 1;
    }

    let table_properties = table
        .direct_element_mut("w:tblPr")
        .expect("table was analyzed");
    let table_borders = table_properties
        .direct_element_mut("w:tblBorders")
        .expect("table borders were analyzed");
    for side in TABLE_BORDER_SIDES {
        replace_or_insert_border(table_borders, side, nil_border(&format!("w:{side}")));
    }
    true
}

fn analyze_table(
    table: &XmlElement,
    remaining_bytes: usize,
) -> Option<(TableBorderSources, Vec<Vec<usize>>, usize, usize)> {
    let properties = table.direct_element("w:tblPr")?;
    if properties.direct_element("w:bidiVisual").is_some() {
        return None;
    }
    let borders = properties.direct_element("w:tblBorders")?;
    if borders.direct_element("w:start").is_some() || borders.direct_element("w:end").is_some() {
        return None;
    }
    let border = |name: &str| -> Option<XmlElement> {
        let value = borders.direct_element(&format!("w:{name}"))?;
        if !value.is_empty_element()
            || value.start.len() > MAX_BORDER_ELEMENT_BYTES
            || !attributes_allowed(value, &ALLOWED_BORDER_ATTRIBUTES)
        {
            return None;
        }
        Some(value.clone())
    };
    let sources = TableBorderSources {
        top: border("top")?,
        left: border("left")?,
        bottom: border("bottom")?,
        right: border("right")?,
        inside_h: border("insideH")?,
        inside_v: border("insideV")?,
    };
    if TABLE_BORDER_SIDES
        .iter()
        .any(|side| sources.get(side).attribute("w:val").is_none())
    {
        return None;
    }
    let table_has_visible_border = TABLE_BORDER_SIDES.iter().any(|side| {
        !sources
            .get(side)
            .attribute("w:val")
            .is_some_and(|value| value == "nil" || value == "none")
    });
    if !table_has_visible_border {
        return None;
    }

    let grid = table.direct_element("w:tblGrid")?;
    let column_count = grid.direct_elements("w:gridCol").len();
    if column_count == 0 {
        return None;
    }
    let rows = table.direct_elements("w:tr");
    if rows.is_empty() {
        return None;
    }
    // Reject tables with row- or cell-wrapping containers (content controls,
    // tracked changes, custom XML): wiping w:tblBorders without materializing
    // those wrapped rows or cells would strip their borders.
    const TABLE_WRAPPER_ELEMENTS: [&str; 6] = [
        "w:sdt",
        "w:ins",
        "w:del",
        "w:customXml",
        "w:moveFrom",
        "w:moveTo",
    ];
    let has_wrapper_child = |parent: &XmlElement| {
        parent.children.iter().any(|node| match node {
            XmlNode::Element(element) => TABLE_WRAPPER_ELEMENTS.iter().any(|name| element.is(name)),
            XmlNode::Raw(_) => false,
        })
    };
    if has_wrapper_child(table) {
        return None;
    }
    let mut projected_bytes = 0_usize;
    for side in TABLE_BORDER_SIDES {
        let nil_len = "<w: w:val=\"nil\"/>".len().checked_add(side.len())?;
        let orig_len = sources.get(side).start.len().checked_add(3)?;
        projected_bytes = projected_bytes.checked_add(nil_len.saturating_sub(orig_len))?;
    }
    if projected_bytes > remaining_bytes {
        return None;
    }

    let row_count = rows.len();
    let mut row_spans = Vec::with_capacity(row_count);
    let mut needs_normalization = false;
    for (row_index, row) in rows.into_iter().enumerate() {
        if has_wrapper_child(row) {
            return None;
        }
        if row.direct_element("w:trPr").is_some_and(|properties| {
            properties.direct_element("w:gridBefore").is_some()
                || properties.direct_element("w:gridAfter").is_some()
        }) {
            return None;
        }
        if row
            .direct_elements("w:tblPrEx")
            .iter()
            .any(|exception| exception.direct_element("w:tblBorders").is_some())
        {
            return None;
        }

        let cells = row.direct_elements("w:tc");
        if cells.is_empty() {
            return None;
        }
        let mut spans = Vec::with_capacity(cells.len());
        let mut occupied = 0_usize;
        for cell in cells {
            if cell.direct_elements("w:tcPr").len() > 1 {
                return None;
            }
            let properties = cell.direct_element("w:tcPr");
            if properties.is_some_and(|properties| {
                properties.direct_element("w:hMerge").is_some()
                    || properties.direct_element("w:vMerge").is_some()
            }) {
                return None;
            }
            let span =
                match properties.and_then(|properties| properties.direct_element("w:gridSpan")) {
                    Some(span) => span.attribute("w:val")?.parse::<usize>().ok()?,
                    None => 1,
                };
            if span == 0 || span > column_count {
                return None;
            }
            let column_index = occupied;
            occupied = occupied.checked_add(span)?;
            if occupied > column_count {
                return None;
            }
            spans.push(span);

            if properties.is_some_and(|value| value.direct_elements("w:tcBorders").len() > 1) {
                return None;
            }
            let cell_borders = properties.and_then(|value| value.direct_element("w:tcBorders"));
            if let Some(cell_borders) = cell_borders {
                if cell_borders.direct_element("w:start").is_some()
                    || cell_borders.direct_element("w:end").is_some()
                {
                    return None;
                }
                for side in CELL_BORDER_SIDES {
                    if cell_borders.direct_elements(&format!("w:{side}")).len() > 1 {
                        return None;
                    }
                    if let Some(border) = cell_borders.direct_element(&format!("w:{side}")) {
                        if !border.is_empty_element() {
                            return None;
                        }
                        needs_normalization |= border
                            .attribute("w:val")
                            .is_some_and(|value| value == "nil" || value == "none");
                    }
                }
            }

            let tc_pr_growth = match properties {
                None => "<w:tcPr></w:tcPr>".len(),
                Some(props) if props.is_empty_element() => "</w:tcPr>".len() - 1,
                Some(_) => 0,
            };
            let tc_borders_growth = match cell_borders {
                None => "<w:tcBorders></w:tcBorders>".len(),
                Some(borders) if borders.is_empty_element() => "</w:tcBorders>".len() - 1,
                Some(_) => 0,
            };
            projected_bytes = projected_bytes
                .checked_add(tc_pr_growth)?
                .checked_add(tc_borders_growth)?;

            let inherited =
                inherited_border_sides(row_index, row_count, column_index, occupied, column_count);
            for (side, inherited_side) in CELL_BORDER_SIDES.into_iter().zip(inherited) {
                let already_present = cell_borders
                    .and_then(|borders| borders.direct_element(&format!("w:{side}")))
                    .is_some();
                if !already_present {
                    let source = sources.get(inherited_side);
                    let renamed_len = source
                        .start
                        .len()
                        .saturating_sub(inherited_side.len())
                        .checked_add(side.len())?
                        .checked_add(3)?;
                    projected_bytes = projected_bytes.checked_add(renamed_len)?;
                }
            }
            if projected_bytes > remaining_bytes {
                return None;
            }
        }
        if occupied != column_count {
            return None;
        }
        row_spans.push(spans);
    }
    if !needs_normalization {
        return None;
    }
    Some((sources, row_spans, column_count, projected_bytes))
}

fn materialize_cell_borders(
    cell: &mut XmlElement,
    sources: &TableBorderSources,
    inherited: [&str; 4],
) {
    let properties_index = cell
        .children
        .iter()
        .position(|node| matches!(node, XmlNode::Element(element) if element.is("w:tcPr")));
    if properties_index.is_none() {
        cell.children.insert(
            0,
            XmlNode::Element(nonempty_element(
                "w:tcPr",
                vec![XmlNode::Element(cell_borders_from_sources(
                    None, sources, inherited,
                ))],
            )),
        );
        return;
    }
    let XmlNode::Element(properties) = &mut cell.children[properties_index.expect("checked")]
    else {
        unreachable!();
    };
    let borders_index = properties
        .children
        .iter()
        .position(|node| matches!(node, XmlNode::Element(element) if element.is("w:tcBorders")));
    let existing = borders_index.and_then(|index| match &properties.children[index] {
        XmlNode::Element(element) => Some(element),
        XmlNode::Raw(_) => None,
    });
    let materialized = cell_borders_from_sources(existing, sources, inherited);
    if let Some(index) = borders_index {
        properties.children[index] = XmlNode::Element(materialized);
        return;
    }

    const FOLLOWING_PROPERTIES: [&str; 12] = [
        "w:shd",
        "w:noWrap",
        "w:tcMar",
        "w:textDirection",
        "w:tcFitText",
        "w:vAlign",
        "w:hideMark",
        "w:headers",
        "w:cellIns",
        "w:cellDel",
        "w:cellMerge",
        "w:tcPrChange",
    ];
    let insertion = properties
        .children
        .iter()
        .position(|node| match node {
            XmlNode::Element(element) => FOLLOWING_PROPERTIES.iter().any(|name| element.is(name)),
            XmlNode::Raw(_) => false,
        })
        .unwrap_or(properties.children.len());
    properties
        .children
        .insert(insertion, XmlNode::Element(materialized));
}

fn cell_borders_from_sources(
    existing: Option<&XmlElement>,
    sources: &TableBorderSources,
    inherited: [&str; 4],
) -> XmlElement {
    let mut output = existing
        .cloned()
        .unwrap_or_else(|| nonempty_element("w:tcBorders", Vec::new()));
    for (side, inherited_side) in CELL_BORDER_SIDES.into_iter().zip(inherited) {
        let replacement = existing
            .and_then(|borders| borders.direct_element(&format!("w:{side}")))
            .cloned()
            .unwrap_or_else(|| renamed_element(sources.get(inherited_side), &format!("w:{side}")));
        replace_or_insert_border(&mut output, side, replacement);
    }
    output
}

fn replace_or_insert_border(parent: &mut XmlElement, side: &str, replacement: XmlElement) {
    let qualified = format!("w:{side}");
    if let Some(index) = parent
        .children
        .iter()
        .position(|node| matches!(node, XmlNode::Element(element) if element.is(&qualified)))
    {
        parent.children[index] = XmlNode::Element(replacement);
        return;
    }
    const TBL_BORDERS_ORDER: [&str; 8] = [
        "top", "start", "left", "bottom", "end", "right", "insideH", "insideV",
    ];
    const TC_BORDERS_ORDER: [&str; 10] = [
        "top", "start", "left", "bottom", "end", "right", "insideH", "insideV", "tl2br", "tr2bl",
    ];
    let order = if parent.is("w:tblBorders") {
        &TBL_BORDERS_ORDER[..]
    } else {
        &TC_BORDERS_ORDER[..]
    };
    let side_index = order
        .iter()
        .position(|candidate| *candidate == side)
        .expect("known border side");
    let insertion = parent
        .children
        .iter()
        .position(|node| match node {
            XmlNode::Element(element) => order[side_index + 1..]
                .iter()
                .any(|candidate| element.is(&format!("w:{candidate}"))),
            XmlNode::Raw(_) => false,
        })
        .unwrap_or(parent.children.len());
    parent
        .children
        .insert(insertion, XmlNode::Element(replacement));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn child_tag_names(element: &XmlElement) -> Vec<String> {
        element
            .children
            .iter()
            .filter_map(|node| match node {
                XmlNode::Element(child) => {
                    Some(String::from_utf8(child.name().to_vec()).expect("utf8 tag name"))
                }
                XmlNode::Raw(_) => None,
            })
            .collect()
    }

    #[test]
    fn expands_self_closing_tcpr_and_orders_tcborders_before_diagonals() {
        let source = format!(
            r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr/><w:p/></w:tc><w:tc><w:tcPr xmlns:ext="urn:example" ext:flag="1"/><w:p/></w:tc><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/><w:tl2br w:val="single" w:sz="6"/><w:tr2bl w:val="single" w:sz="6"/></w:tcBorders></w:tcPr><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
        );

        let mut doc = XmlDocument::parse(source.as_bytes()).expect("valid input xml");
        let normalized_tables = normalize_tables(&mut doc.nodes);
        assert_eq!(normalized_tables, 1);

        let serialized_bytes = doc.serialize().expect("valid serialized xml");
        let serialized = String::from_utf8(serialized_bytes.clone()).expect("utf8 xml");

        assert!(
            !serialized.contains("<w:tcPr/>"),
            "self-closing <w:tcPr/> must be expanded when borders are inserted: {serialized}"
        );
        assert!(
            serialized.contains(r#"<w:tcPr><w:tcBorders>"#),
            "first cell must have expanded <w:tcPr><w:tcBorders>...: {serialized}"
        );
        assert!(
            serialized.contains(r#"<w:tcPr xmlns:ext="urn:example" ext:flag="1"><w:tcBorders>"#),
            "attributes and namespace declarations on self-closing <w:tcPr .../> must be preserved: {serialized}"
        );
        assert!(
            serialized.contains("</w:tcPr>"),
            "expanded tcPr must have closing </w:tcPr> tag: {serialized}"
        );
        assert!(serialized.contains("<w:p/>"));
        assert!(serialized.contains("<w:gridCol/>"));

        let reparsed = XmlDocument::parse(&serialized_bytes).expect("serialized xml must reparse");
        let cells = descendants(reparsed.root(), "w:tc");
        assert_eq!(cells.len(), 3);

        for (idx, cell) in cells.iter().enumerate() {
            let tc_pr = cell
                .direct_element("w:tcPr")
                .unwrap_or_else(|| panic!("cell {idx} missing w:tcPr"));
            let tc_borders = tc_pr
                .direct_element("w:tcBorders")
                .unwrap_or_else(|| panic!("cell {idx} missing materialized w:tcBorders"));
            let names = child_tag_names(tc_borders);
            if idx < 2 {
                assert_eq!(names, vec!["w:top", "w:left", "w:bottom", "w:right"]);
            } else {
                assert_eq!(
                    names,
                    vec!["w:top", "w:left", "w:bottom", "w:right", "w:tl2br", "w:tr2bl"]
                );
            }
        }
    }

    #[test]
    fn expands_self_closing_tcborders_element() {
        let source = format!(
            r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single"/><w:left w:val="single"/><w:bottom w:val="single"/><w:right w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders/></w:tcPr><w:p/></w:tc><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
        );

        let mut doc = XmlDocument::parse(source.as_bytes()).expect("valid input xml");
        assert_eq!(normalize_tables(&mut doc.nodes), 1);

        let serialized_bytes = doc.serialize().expect("valid serialized xml");
        let serialized = String::from_utf8(serialized_bytes.clone()).expect("utf8 xml");
        assert!(
            !serialized.contains("<w:tcBorders/>"),
            "self-closing <w:tcBorders/> must expand when borders are inserted: {serialized}"
        );

        let reparsed = XmlDocument::parse(&serialized_bytes).expect("serialized xml must reparse");
        let first_cell = descendants(reparsed.root(), "w:tc")[0];
        let tc_borders = first_cell
            .direct_element("w:tcPr")
            .unwrap()
            .direct_element("w:tcBorders")
            .unwrap();
        assert_eq!(
            child_tag_names(tc_borders),
            vec!["w:top", "w:left", "w:bottom", "w:right"]
        );
    }

    #[test]
    fn replace_or_insert_border_respects_ct_tcborders_order_with_start_end_and_inside() {
        let xml = format!(
            r#"<w:tcBorders xmlns:w="{WORD_NS}"><w:start w:val="single"/><w:end w:val="single"/><w:insideH w:val="single"/><w:tl2br w:val="single"/></w:tcBorders>"#
        );
        let mut doc = XmlDocument::parse(xml.as_bytes()).expect("valid tcBorders");
        let XmlNode::Element(tc_borders) = &mut doc.nodes[0] else {
            panic!("expected root element");
        };

        for side in ["right", "bottom", "left", "top", "insideV", "tr2bl"] {
            replace_or_insert_border(tc_borders, side, nil_border(&format!("w:{side}")));
        }

        assert_eq!(
            child_tag_names(tc_borders),
            vec![
                "w:top",
                "w:start",
                "w:left",
                "w:bottom",
                "w:end",
                "w:right",
                "w:insideH",
                "w:insideV",
                "w:tl2br",
                "w:tr2bl",
            ]
        );
    }

    #[test]
    fn skips_tables_with_cell_wrappers_in_tr() {
        let cases = [
            (
                "del",
                r#"<w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc><w:del w:id="1" w:author="a"><w:tc><w:p/></w:tc></w:del></w:tr>"#,
            ),
            (
                "sdt",
                r#"<w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc><w:sdt><w:sdtContent><w:tc><w:p/></w:tc></w:sdtContent></w:sdt></w:tr>"#,
            ),
            (
                "ins",
                r#"<w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:p/></w:tc><w:ins w:id="2" w:author="a"><w:tc><w:p/></w:tc></w:ins></w:tr>"#,
            ),
        ];

        for (label, row_xml) in cases {
            let source = format!(
                r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>{row_xml}</w:tbl></w:body></w:document>"#,
            );

            let mut doc = XmlDocument::parse(source.as_bytes()).expect("valid input xml");
            let normalized = normalize_tables(&mut doc.nodes);
            assert_eq!(
                normalized, 0,
                "table with {label} cell wrapper in w:tr must skip border wiping"
            );

            let serialized = String::from_utf8(doc.serialize().expect("valid serialized xml"))
                .expect("utf8 xml");
            assert_eq!(
                serialized, source,
                "table with {label} cell wrapper in w:tr must remain unchanged"
            );
        }
    }

    #[test]
    fn inserts_tcborders_before_cell_markup_elements_in_tcpr() {
        let source = format!(
            r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:left w:val="nil"/></w:tcBorders></w:tcPr><w:p/></w:tc><w:tc><w:tcPr><w:cellIns w:id="1" w:author="a"/></w:tcPr><w:p/></w:tc><w:tc><w:tcPr><w:cellDel w:id="2" w:author="a"/></w:tcPr><w:p/></w:tc><w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/><w:cellMerge w:id="3" w:author="a" w:vMerge="cont"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl></w:body></w:document>"#,
        );

        let mut doc = XmlDocument::parse(source.as_bytes()).expect("valid input xml");
        assert_eq!(normalize_tables(&mut doc.nodes), 1);

        let serialized_bytes = doc.serialize().expect("valid serialized xml");
        let reparsed = XmlDocument::parse(&serialized_bytes).expect("serialized xml must reparse");
        let cells = descendants(reparsed.root(), "w:tc");
        assert_eq!(cells.len(), 4);

        assert_eq!(
            child_tag_names(cells[1].direct_element("w:tcPr").unwrap()),
            vec!["w:tcBorders", "w:cellIns"]
        );
        assert_eq!(
            child_tag_names(cells[2].direct_element("w:tcPr").unwrap()),
            vec!["w:tcBorders", "w:cellDel"]
        );
        assert_eq!(
            child_tag_names(cells[3].direct_element("w:tcPr").unwrap()),
            vec!["w:tcW", "w:tcBorders", "w:cellMerge"]
        );
    }
}
