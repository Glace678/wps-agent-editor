use super::*;

pub(super) fn normalize_tables(nodes: &mut [XmlNode]) -> usize {
    let mut count = 0_usize;
    for node in nodes {
        let XmlNode::Element(element) = node else {
            continue;
        };
        count += normalize_tables(&mut element.children);
        if element.is("w:tbl") && normalize_table(element) {
            count += 1;
        }
    }
    count
}

fn normalize_table(table: &mut XmlElement) -> bool {
    let Some((sources, row_spans, column_count, needs_normalization)) = analyze_table(table) else {
        return false;
    };
    if !needs_normalization {
        return false;
    }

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
            let inherited = [
                if row_index == 0 { "top" } else { "insideH" },
                if column_index == 0 { "left" } else { "insideV" },
                if row_index + 1 == row_spans.len() {
                    "bottom"
                } else {
                    "insideH"
                },
                if last_column == column_count {
                    "right"
                } else {
                    "insideV"
                },
            ];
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

fn analyze_table(table: &XmlElement) -> Option<(TableBorderSources, Vec<Vec<usize>>, usize, bool)> {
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
        value.is_empty_element().then(|| value.clone())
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
    // Reject tables with row-wrapping containers (content controls, tracked
    // changes, custom XML): wiping w:tblBorders without materializing those
    // wrapped rows would strip their borders.
    const ROW_WRAPPER_ELEMENTS: [&str; 6] = [
        "w:sdt",
        "w:ins",
        "w:del",
        "w:customXml",
        "w:moveFrom",
        "w:moveTo",
    ];
    if table.children.iter().any(|node| match node {
        XmlNode::Element(element) => ROW_WRAPPER_ELEMENTS.iter().any(|name| element.is(name)),
        XmlNode::Raw(_) => false,
    }) {
        return None;
    }
    let mut row_spans = Vec::with_capacity(rows.len());
    let mut needs_normalization = false;
    for row in rows {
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
            occupied = occupied.checked_add(span)?;
            spans.push(span);

            if properties.is_some_and(|value| value.direct_elements("w:tcBorders").len() > 1) {
                return None;
            }
            if let Some(cell_borders) =
                properties.and_then(|value| value.direct_element("w:tcBorders"))
            {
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
        }
        if occupied != column_count {
            return None;
        }
        row_spans.push(spans);
    }
    Some((sources, row_spans, column_count, needs_normalization))
}

const CT_TC_BORDERS_ORDER: [&str; 10] = [
    "top", "left", "start", "bottom", "right", "end", "insideH", "insideV", "tl2br", "tr2bl",
];

fn ensure_end_tag(element: &mut XmlElement) {
    if element.end.is_none() {
        let tag_name = std::str::from_utf8(element.name())
            .expect("parsed XML element name is valid UTF-8")
            .to_owned();
        element.end = Some(BytesEnd::new(tag_name));
    }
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
        ensure_end_tag(cell);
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
        ensure_end_tag(properties);
        return;
    }

    const FOLLOWING_PROPERTIES: [&str; 9] = [
        "w:shd",
        "w:noWrap",
        "w:tcMar",
        "w:textDirection",
        "w:tcFitText",
        "w:vAlign",
        "w:hideMark",
        "w:headers",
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
    ensure_end_tag(properties);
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
    if !output.children.is_empty() {
        ensure_end_tag(&mut output);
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
    let order = if parent.is("w:tblBorders") {
        &TABLE_BORDER_SIDES[..]
    } else if parent.is("w:tcBorders") {
        &CT_TC_BORDERS_ORDER[..]
    } else {
        &CELL_BORDER_SIDES[..]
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
