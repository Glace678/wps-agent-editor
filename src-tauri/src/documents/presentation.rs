#[cfg(any(windows, test))]
mod legacy_images;
mod package;
#[cfg(any(windows, test))]
use legacy_images::*;
mod slide_index;
use slide_index::*;
mod shape_text;
use shape_text::*;
mod slide_edit;
use slide_edit::*;
mod opc_edit;
use opc_edit::*;
mod part_paths;
use part_paths::*;
mod xml_validation;
use xml_validation::*;

use crate::documents::limits::{MAX_EXPANDED_BYTES, MAX_PART_BYTES, MAX_XML_BYTES};
use crate::error::{AppError, AppResult};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use quick_xml::{
    events::{BytesEnd, BytesStart, BytesText, Event},
    name::ResolveResult,
    reader::NsReader,
    Reader, Writer,
};
use serde::{Deserialize, Serialize};
use std::{
    cell::{Cell, OnceCell, RefCell},
    collections::{BTreeMap, HashMap, HashSet},
    io::{Cursor, Read, Write},
    path::{Component, Path},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const CONTENT_TYPES_PART: &str = "[Content_Types].xml";
const PACKAGE_RELS_PART: &str = "_rels/.rels";
const PRESENTATION_PART: &str = "ppt/presentation.xml";
const PRESENTATION_RELS_PART: &str = "ppt/_rels/presentation.xml.rels";
const SLIDE_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
const NOTES_SLIDE_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";
const OFFICE_DOCUMENT_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
const STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument";
const SLIDE_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide";
const STRICT_SLIDE_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/slide";
const SLIDE_MASTER_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster";
const STRICT_SLIDE_MASTER_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/slideMaster";
const NOTES_SLIDE_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide";
const STRICT_NOTES_SLIDE_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/notesSlide";
const NOTES_MASTER_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster";
const STRICT_NOTES_MASTER_RELATIONSHIP_TYPE: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships/notesMaster";
const PACKAGE_RELATIONSHIPS_NS: &str =
    "http://schemas.openxmlformats.org/package/2006/relationships";
const PACKAGE_CONTENT_TYPES_NS: &str =
    "http://schemas.openxmlformats.org/package/2006/content-types";
const PRESENTATION_NS: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const STRICT_PRESENTATION_NS: &str = "http://purl.oclc.org/ooxml/presentationml/main";
const DRAWING_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const STRICT_DRAWING_NS: &str = "http://purl.oclc.org/ooxml/drawingml/main";
const OFFICE_RELATIONSHIPS_NS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const STRICT_OFFICE_RELATIONSHIPS_NS: &str =
    "http://purl.oclc.org/ooxml/officeDocument/relationships";
const MARKUP_COMPATIBILITY_NS: &str = "http://schemas.openxmlformats.org/markup-compatibility/2006";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OoxmlConformance {
    Transitional,
    Strict,
}

impl OoxmlConformance {
    fn as_str(self) -> &'static str {
        match self {
            Self::Transitional => "transitional",
            Self::Strict => "strict",
        }
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Transitional => "Transitional OOXML",
            Self::Strict => "Strict OOXML",
        }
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
}
/// 100 MiB input/archive cap. Local `usize` alias over the shared value so existing call
/// sites (`source.len() > MAX_ARCHIVE_BYTES`) keep their name and type.
const MAX_ARCHIVE_BYTES: usize = super::limits::MAX_DOCUMENT_INPUT_BYTES as usize;
const MAX_XML_DEPTH: usize = 256;
const MAX_XML_EVENTS: usize = 500_000;
const MAX_PART_NAME_BYTES: usize = 512;
const MAX_ENTRIES: usize = 16_384;
const MAX_SLIDES: usize = 2_000;
const MAX_RELATIONSHIP_DEPTH: usize = 256;
const MAX_EDIT_TEXT_BYTES: usize = 4 * 1024 * 1024;
const MAX_OUTLINE_TEXT_BYTES: usize = 16 * 1024 * 1024;
#[cfg(any(test, windows))]
const MAX_LEGACY_METAFILES: usize = 512;
#[cfg(any(test, windows))]
const MAX_RASTERIZED_IMAGE_DIMENSION: u32 = 4_096;
#[cfg(any(test, windows))]
const MAX_RASTERIZED_IMAGE_PIXELS: u64 = 16_777_216;
#[cfg(any(test, windows))]
const MAX_PNG_DECODER_BYTES: usize = 8 * 1024 * 1024;
const URI_PATH_SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b':')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentationEditRequest {
    pub data: Vec<u8>,
    pub operation: PresentationEditOperation,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PresentationEditOperation {
    Inspect {
        slide_index: isize,
    },
    Add {
        after_slide_index: isize,
    },
    UpdateText {
        slide_index: isize,
        title: String,
        body: String,
    },
    UpdateNodeText {
        slide_index: isize,
        node_id: String,
        text: String,
        #[serde(default)]
        #[cfg_attr(test, ts(optional))]
        occurrence: Option<usize>,
    },
    UpdateNotes {
        slide_index: isize,
        notes: String,
    },
    Duplicate {
        slide_index: isize,
    },
    Delete {
        slide_index: isize,
    },
    ImportOutline {
        after_slide_index: isize,
        slides: Vec<PresentationSlideText>,
    },
    ReuseSlides {
        after_slide_index: isize,
        source_path: String,
    },
    MoveSlide {
        from_index: isize,
        to_index: isize,
    },
}

impl PresentationEditOperation {
    /// IPC-entry validation (wps_03 D6): a negative index must be rejected
    /// here instead of silently acting on slide 0. Upper bounds are checked
    /// against the open presentation in [`require_slide_index`].
    pub fn validate_indexes(&self) -> AppResult<()> {
        fn require_non_negative(index: isize, field: &str) -> AppResult<()> {
            if index < 0 {
                Err(AppError::new(
                    crate::error::codes::PRESENTATION_NODE_NOT_FOUND,
                    format!("{field} must not be negative: {index}"),
                ))
            } else {
                Ok(())
            }
        }
        match self {
            Self::Inspect { slide_index }
            | Self::UpdateText { slide_index, .. }
            | Self::UpdateNodeText { slide_index, .. }
            | Self::UpdateNotes { slide_index, .. }
            | Self::Duplicate { slide_index }
            | Self::Delete { slide_index } => require_non_negative(*slide_index, "slideIndex"),
            Self::Add { after_slide_index }
            | Self::ImportOutline {
                after_slide_index, ..
            }
            | Self::ReuseSlides {
                after_slide_index, ..
            } => require_non_negative(*after_slide_index, "afterSlideIndex"),
            Self::MoveSlide {
                from_index,
                to_index,
            } => {
                require_non_negative(*from_index, "fromIndex")?;
                require_non_negative(*to_index, "toIndex")
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct PresentationSlideText {
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentationEditResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Vec<u8>>,
    pub slide_count: usize,
    pub current_slide_index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slide: Option<PresentationSlideText>,
    // Kept for wire compatibility with the Electron implementation. No external
    // converter is involved in OOXML edits.
    pub converter: &'static str,
    pub normalized_wmf_count: usize,
}

#[derive(Debug, Clone)]
struct SlideRef {
    id: u32,
    relationship_id: String,
    span: std::ops::Range<usize>,
}

#[derive(Debug)]
struct SlideList {
    refs: Vec<SlideRef>,
    child_name: String,
    end_offset: usize,
}

#[derive(Debug, Clone)]
struct Relationship {
    id: String,
    relationship_type: String,
    target: String,
    target_mode: Option<String>,
}

#[derive(Debug, Default)]
struct ContentTypes {
    defaults: HashMap<String, String>,
    overrides: HashMap<String, String>,
}

#[derive(Debug, Clone)]
struct ShapeInfo {
    shape_index: usize,
    id: String,
    placeholder_type: Option<String>,
    text: String,
    has_text_body: bool,
    is_top_level: bool,
}

struct OriginalEntry {
    name: String,
    index: usize,
    declared_size: u64,
    bytes: OnceCell<Vec<u8>>,
}

struct Package<'a> {
    source: &'a [u8],
    archive: RefCell<Option<ZipArchive<Cursor<&'a [u8]>>>>,
    inflated_bytes: Cell<u64>,
    active_bytes: Cell<Option<u64>>,
    presentation_part: String,
    presentation_rels_part: String,
    /// Keyed by ASCII-lowercase part name; each entry preserves its canonical ZIP name.
    original: BTreeMap<String, OriginalEntry>,
    /// Keyed by ASCII-lowercase part name; canonical ZIP name is preserved in `original`.
    replacements: BTreeMap<String, Vec<u8>>,
    /// Keyed by ASCII-lowercase part name -> `(canonical_name, bytes)`.
    additions: BTreeMap<String, (String, Vec<u8>)>,
    /// Keyed by ASCII-lowercase part name.
    removals: HashSet<String>,
}

#[derive(Debug, Clone)]
#[cfg(any(test, windows))]
pub(crate) struct LegacyPresentationMetafile {
    pub package_path: String,
    pub data: Vec<u8>,
}

pub fn edit(
    request: PresentationEditRequest,
    reuse_data: Option<&[u8]>,
) -> AppResult<PresentationEditResult> {
    edit_bytes(&request.data, request.operation, reuse_data)
}

pub fn edit_bytes(
    data: &[u8],
    operation: PresentationEditOperation,
    reuse_data: Option<&[u8]>,
) -> AppResult<PresentationEditResult> {
    if data.starts_with(&[0xd0, 0xcf, 0x11, 0xe0]) {
        return Err(AppError::dependency_missing(
            "Legacy .ppt files must be converted with LibreOffice, WPS Presentation, or PowerPoint before editing",
        ));
    }

    validate_operation_limits(&operation)?;

    let mut package = Package::open(data)?;
    let initial_order = slide_order(&package)?;
    if initial_order.is_empty() {
        return Err(invalid_presentation("The presentation contains no slides"));
    }

    match operation {
        PresentationEditOperation::Inspect { slide_index } => {
            let index = clamp_slide_index(slide_index, initial_order.len());
            let text = inspect_slide(&package, &initial_order[index])?;
            Ok(result(None, initial_order.len(), index, Some(text)))
        }
        PresentationEditOperation::UpdateText {
            slide_index,
            title,
            body,
        } => {
            let index = require_slide_index(slide_index, initial_order.len())?;
            let path = initial_order[index].clone();
            let xml = package.part(&path)?.to_vec();
            let slide_size = parse_slide_size(package.part(package.presentation_part())?)?;
            package.set_part(
                path,
                update_slide_text_with_size(&xml, &title, &body, slide_size)?,
            );
            finish_result(package, initial_order.len(), index)
        }
        PresentationEditOperation::UpdateNodeText {
            slide_index,
            node_id,
            text,
            occurrence,
        } => {
            let index = require_slide_index(slide_index, initial_order.len())?;
            let path = initial_order[index].clone();
            let xml = package.part(&path)?.to_vec();
            let shapes = parse_shapes(&xml)?;
            let target_occurrence = occurrence.unwrap_or(0);
            let Some(target) = shapes
                .iter()
                .filter(|shape| shape.is_top_level && shape.id == node_id)
                .nth(target_occurrence)
            else {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_NODE_NOT_FOUND,
                    format!(
                        "PRESENTATION_NODE_NOT_FOUND: shape {node_id} (occurrence {target_occurrence}) does not exist"
                    ),
                ));
            };
            if !target.has_text_body {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_NODE_NOT_TEXT,
                    format!("PRESENTATION_NODE_NOT_TEXT: shape {node_id} has no text body"),
                ));
            }
            package.set_part(
                path,
                rewrite_shape_text_by_index(&xml, &[(target.shape_index, text)])?,
            );
            finish_result(package, initial_order.len(), index)
        }
        PresentationEditOperation::UpdateNotes { slide_index, notes } => {
            let index = require_slide_index(slide_index, initial_order.len())?;
            let path = initial_order[index].clone();
            update_slide_notes(&mut package, &path, &notes)?;
            finish_result(package, initial_order.len(), index)
        }
        PresentationEditOperation::Add { after_slide_index } => {
            let after = require_after_anchor(after_slide_index, initial_order.len())?;
            let template_index = after.min(initial_order.len() - 1);
            let template = initial_order[template_index].clone();
            let conformance = detect_presentation_conformance(&package)?;
            let new_index = insert_cloned_slide(
                &mut package,
                Some(after),
                &template,
                true,
                None,
                conformance,
            )?;
            finish_result(package, initial_order.len() + 1, new_index)
        }
        PresentationEditOperation::Duplicate { slide_index } => {
            let index = require_slide_index(slide_index, initial_order.len())?;
            let template = initial_order[index].clone();
            let conformance = detect_presentation_conformance(&package)?;
            let new_index = insert_cloned_slide(
                &mut package,
                Some(index),
                &template,
                false,
                None,
                conformance,
            )?;
            finish_result(package, initial_order.len() + 1, new_index)
        }
        PresentationEditOperation::Delete { slide_index } => {
            if initial_order.len() == 1 {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_CANNOT_DELETE_ONLY_SLIDE,
                    "PRESENTATION_CANNOT_DELETE_ONLY_SLIDE",
                ));
            }
            let index = require_slide_index(slide_index, initial_order.len())?;
            delete_slide(&mut package, index)?;
            finish_result(
                package,
                initial_order.len() - 1,
                index.min(initial_order.len() - 2),
            )
        }
        PresentationEditOperation::ImportOutline {
            after_slide_index,
            slides,
        } => {
            if slides.len() > MAX_SLIDES.saturating_sub(initial_order.len()) {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_TOO_MANY_SLIDES,
                    format!("A presentation may contain at most {MAX_SLIDES} slides"),
                ));
            }
            let mut after = Some(require_after_anchor(
                after_slide_index,
                initial_order.len(),
            )?);
            let template_index = after.unwrap_or(0).min(initial_order.len() - 1);
            let template = initial_order[template_index].clone();
            let conformance = detect_presentation_conformance(&package)?;
            let mut first_inserted = after.map_or(0, |value| value + 1);
            for (offset, slide) in slides.iter().enumerate() {
                let new_index = insert_cloned_slide(
                    &mut package,
                    after,
                    &template,
                    true,
                    Some(slide),
                    conformance,
                )?;
                if offset == 0 {
                    first_inserted = new_index;
                }
                after = Some(new_index);
            }
            if slides.is_empty() {
                return finish_result(
                    package,
                    initial_order.len(),
                    require_slide_index(after_slide_index, initial_order.len())?,
                );
            }
            finish_result(package, initial_order.len() + slides.len(), first_inserted)
        }
        PresentationEditOperation::ReuseSlides {
            after_slide_index, ..
        } => {
            let source_data = reuse_data.ok_or_else(|| {
                AppError::new(
                    crate::error::codes::PRESENTATION_REUSE_FILE_NOT_FOUND,
                    "PRESENTATION_REUSE_FILE_NOT_FOUND",
                )
            })?;
            let source = Package::open(source_data).map_err(|error| {
                AppError::new(
                    crate::error::codes::PRESENTATION_REUSE_INVALID,
                    format!("PRESENTATION_REUSE_INSERT_FAILED: {error}"),
                )
            })?;
            let conformance = detect_presentation_conformance(&package)?;
            let source_conformance = detect_presentation_conformance(&source)?;
            if source_conformance != conformance {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_REUSE_CONFORMANCE_MISMATCH,
                    format!(
                        "Cannot reuse slides across incompatible OOXML conformance formats: source is {} while destination is {}. Save both presentations in the same OOXML format before importing.",
                        source_conformance.display_name(),
                        conformance.display_name(),
                    ),
                )
                .with_details(serde_json::json!({
                    "sourceConformance": source_conformance.as_str(),
                    "destinationConformance": conformance.as_str(),
                })));
            }
            let source_order = slide_order(&source)?;
            if source_order.is_empty() {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_REUSE_EMPTY,
                    "PRESENTATION_REUSE_INSERT_FAILED: source presentation has no slides",
                ));
            }
            if source_order.len() > MAX_SLIDES.saturating_sub(initial_order.len()) {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_TOO_MANY_SLIDES,
                    format!("A presentation may contain at most {MAX_SLIDES} slides"),
                ));
            }
            let inserted_count = source_order.len();
            let mut after = Some(require_after_anchor(
                after_slide_index,
                initial_order.len(),
            )?);
            let first_inserted = after.map_or(0, |value| value + 1);

            // Allocate every imported slide path up front. A single import state for
            // the whole source deck preserves hyperlinks and cross-slide relationships,
            // keeps slide master/layout IDs globally unique, and merges comment
            // authors once per source presentation.
            let mut mapping = HashMap::new();
            let mut reserved_lower = HashSet::new();
            let mut next_slide_index = 1_usize;
            for source_slide in &source_order {
                let destination_slide =
                    next_slide_path_from_cursor(&package, &reserved_lower, &mut next_slide_index)?;
                reserved_lower.insert(destination_slide.to_ascii_lowercase());
                mapping.insert(source_slide.clone(), destination_slide);
            }
            let mut import_state = ReuseImportState::new(&package, mapping)?;
            for source_slide in &source_order {
                let new_index = import_slide(
                    &source,
                    &mut package,
                    source_slide,
                    after,
                    &mut import_state,
                    conformance,
                )?;
                after = Some(new_index);
            }
            finish_result(
                package,
                initial_order.len() + inserted_count,
                first_inserted,
            )
        }
        PresentationEditOperation::MoveSlide {
            from_index,
            to_index,
        } => {
            let from = require_slide_index(from_index, initial_order.len())?;
            let to = require_slide_index(to_index, initial_order.len())?;
            if from == to {
                return Ok(result(None, initial_order.len(), to, None));
            }
            move_slide(&mut package, from, to)?;
            finish_result(package, initial_order.len(), to)
        }
    }
}

fn validate_operation_limits(operation: &PresentationEditOperation) -> AppResult<()> {
    let check_text = |value: &str| {
        if value.len() > MAX_EDIT_TEXT_BYTES {
            Err(AppError::new(
                crate::error::codes::PRESENTATION_TEXT_TOO_LARGE,
                "A presentation text edit may not exceed 4 MiB",
            ))
        } else {
            Ok(())
        }
    };

    match operation {
        PresentationEditOperation::UpdateText { title, body, .. } => {
            check_text(title)?;
            check_text(body)
        }
        PresentationEditOperation::UpdateNodeText { text, .. } => check_text(text),
        PresentationEditOperation::UpdateNotes { notes, .. } => check_text(notes),
        PresentationEditOperation::ImportOutline { slides, .. } => {
            let total = slides.iter().try_fold(0_usize, |total, slide| {
                check_text(&slide.title)?;
                check_text(&slide.body)?;
                check_text(&slide.notes)?;
                total
                    .checked_add(slide.title.len())
                    .and_then(|value| value.checked_add(slide.body.len()))
                    .and_then(|value| value.checked_add(slide.notes.len()))
                    .ok_or_else(|| {
                        AppError::new(
                            crate::error::codes::PRESENTATION_TEXT_TOO_LARGE,
                            "The presentation outline text size overflowed",
                        )
                    })
            })?;
            if total > MAX_OUTLINE_TEXT_BYTES {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_TEXT_TOO_LARGE,
                    "A presentation outline import may not exceed 16 MiB",
                ));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn result(
    data: Option<Vec<u8>>,
    slide_count: usize,
    current_slide_index: usize,
    slide: Option<PresentationSlideText>,
) -> PresentationEditResult {
    PresentationEditResult {
        data,
        slide_count,
        current_slide_index,
        slide,
        converter: "powerpoint",
        normalized_wmf_count: 0,
    }
}

fn finish_result(
    package: Package<'_>,
    slide_count: usize,
    current_slide_index: usize,
) -> AppResult<PresentationEditResult> {
    Ok(result(
        Some(package.finish()?),
        slide_count,
        current_slide_index,
        None,
    ))
}

#[cfg(any(test, windows))]
pub(crate) fn extract_legacy_presentation_metafiles(
    source: &[u8],
) -> AppResult<Vec<LegacyPresentationMetafile>> {
    if !may_contain_legacy_metafile(source) {
        return Ok(Vec::new());
    }

    let package = Package::open(source)?;
    let paths = package
        .active_names()
        .filter(|name| is_legacy_metafile_path(name))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if paths.len() > MAX_LEGACY_METAFILES {
        return Err(AppError::new(
            crate::error::codes::PRESENTATION_MEDIA_LIMIT,
            format!("Presentation contains more than {MAX_LEGACY_METAFILES} WMF/EMF media parts"),
        )
        .with_details(serde_json::json!({
            "actualCount": paths.len(),
            "limitCount": MAX_LEGACY_METAFILES,
        })));
    }

    paths
        .into_iter()
        .map(|package_path| {
            Ok(LegacyPresentationMetafile {
                data: package.part(&package_path)?.to_vec(),
                package_path,
            })
        })
        .collect()
}

/// Replaces only successfully rasterized metafiles. All other ZIP parts are
/// copied verbatim, and relationship XML is rewritten only when it targets a
/// converted part.
#[cfg(any(test, windows))]
pub(crate) fn replace_legacy_presentation_metafiles(
    source: &[u8],
    mut converted: BTreeMap<String, Vec<u8>>,
) -> AppResult<(Vec<u8>, usize)> {
    if converted.is_empty() {
        return Ok((source.to_vec(), 0));
    }
    if converted.len() > MAX_LEGACY_METAFILES {
        return Err(AppError::new(
            crate::error::codes::PRESENTATION_MEDIA_LIMIT,
            "Too many converted presentation media parts",
        )
        .with_details(serde_json::json!({
            "actualCount": converted.len(),
            "limitCount": MAX_LEGACY_METAFILES,
        })));
    }

    let mut package = Package::open(source)?;
    // Keyed by ASCII-lowercase normalized part path -> (canonical source path, target PNG path)
    // so relationship targets with differing ASCII case still resolve to the converted PNG.
    let mut path_updates = BTreeMap::<String, (String, String)>::new();
    let mut allocated_lower = HashSet::new();
    for (source_path, png) in &converted {
        if !is_legacy_metafile_path(source_path) || !package.contains(source_path) {
            continue;
        }
        let folded_source = source_path.to_ascii_lowercase();
        if path_updates.contains_key(&folded_source) {
            continue;
        }
        if png.len() as u64 > MAX_PART_BYTES {
            return Err(AppError::new(
                crate::error::codes::FILE_TOO_LARGE,
                "Rasterized presentation image exceeds the per-part limit",
            )
            .with_details(serde_json::json!({
                "part": source_path,
                "actualBytes": png.len(),
                "limitBytes": MAX_PART_BYTES,
            })));
        }
        validate_rasterized_png(source_path, png)?;
        let target_path =
            allocate_normalized_media_path_lower(&package, source_path, &allocated_lower)?;
        allocated_lower.insert(target_path.to_ascii_lowercase());
        path_updates.insert(folded_source, (source_path.clone(), target_path));
    }
    if path_updates.is_empty() {
        return Ok((source.to_vec(), 0));
    }

    let relationship_parts = package
        .active_names()
        .filter(|name| name.len() >= 5 && name[name.len() - 5..].eq_ignore_ascii_case(".rels"))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    for relationship_part in relationship_parts {
        let Some(owner) = relationship_owner_path(&relationship_part) else {
            continue;
        };
        let xml = package.part(&relationship_part)?.to_vec();
        let relationships = parse_relationships(&xml)?;
        let mut target_updates = HashMap::new();
        for relationship in relationships {
            if relationship
                .target_mode
                .as_deref()
                .is_some_and(|mode| mode.eq_ignore_ascii_case("external"))
                || !target_may_reference_legacy_metafile(&relationship.target)
            {
                continue;
            }
            let resolved = resolve_relationship_target(&owner, &relationship.target)?;
            let Some((_, target_path)) = path_updates.get(&resolved.to_ascii_lowercase()) else {
                continue;
            };
            let target = if relationship.target.starts_with('/') {
                format!("/{}", encode_package_path(target_path))
            } else {
                relative_target(&owner, target_path)?
            };
            target_updates.insert(relationship.id, target);
        }
        if !target_updates.is_empty() {
            package.set_part(
                relationship_part,
                modify_relationships(&xml, &HashSet::new(), &target_updates, &[])?,
            );
        }
    }

    let removed_parts = path_updates
        .values()
        .map(|(source_path, _)| source_path.clone())
        .collect::<Vec<_>>();
    let added_parts = path_updates
        .values()
        .map(|(_, target_path)| (target_path.clone(), "image/png".to_owned()))
        .collect::<Vec<_>>();
    let content_types = package.part(CONTENT_TYPES_PART)?.to_vec();
    package.set_part(
        CONTENT_TYPES_PART.to_owned(),
        modify_content_types(&content_types, &removed_parts, &added_parts)?,
    );

    let count = path_updates.len();
    for (_, (source_path, target_path)) in path_updates {
        let png = converted
            .remove(&source_path)
            .expect("validated conversion map entry");
        package.set_part(target_path, png);
        package.remove_part(&source_path);
    }

    Ok((package.finish()?, count))
}

#[cfg(any(test, windows))]
pub(crate) fn validate_rasterized_png(source_path: &str, data: &[u8]) -> AppResult<()> {
    let mut options = png::DecodeOptions::default();
    options.set_ignore_adler32(false);
    options.set_ignore_crc(false);
    options.set_skip_ancillary_crc_failures(false);
    let mut cursor = Cursor::new(data);
    let mut decoder = png::Decoder::new_with_options(&mut cursor, options);
    decoder.set_limits(png::Limits {
        bytes: MAX_PNG_DECODER_BYTES,
    });
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|error| {
        invalid_presentation(format!(
            "Rasterized media is not a valid PNG image ({source_path}): {error}"
        ))
    })?;
    let info = reader.info();
    let pixels = u64::from(info.width)
        .checked_mul(u64::from(info.height))
        .ok_or_else(|| invalid_presentation("Rasterized PNG pixel count overflow"))?;
    if info.width == 0
        || info.height == 0
        || info.width > MAX_RASTERIZED_IMAGE_DIMENSION
        || info.height > MAX_RASTERIZED_IMAGE_DIMENSION
        || pixels > MAX_RASTERIZED_IMAGE_PIXELS
    {
        return Err(invalid_presentation(format!(
            "Rasterized PNG dimensions exceed the normalization limit: {source_path}"
        )));
    }
    let output_size = reader
        .output_buffer_size()
        .ok_or_else(|| invalid_presentation("Rasterized PNG decoded size overflow"))?;
    let max_output_size = usize::try_from(pixels)
        .ok()
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| invalid_presentation("Rasterized PNG decoded size overflow"))?;
    if output_size > max_output_size {
        return Err(invalid_presentation(format!(
            "Rasterized PNG decoded size exceeds the normalization limit: {source_path}"
        )));
    }
    let mut decoded = vec![0_u8; output_size];
    reader.next_frame(&mut decoded).map_err(|error| {
        invalid_presentation(format!(
            "Rasterized PNG pixels are invalid ({source_path}): {error}"
        ))
    })?;
    reader.finish().map_err(|error| {
        invalid_presentation(format!(
            "Rasterized PNG trailing chunks are invalid ({source_path}): {error}"
        ))
    })?;
    drop(reader);
    if cursor.position() != data.len() as u64 {
        return Err(invalid_presentation(format!(
            "Rasterized PNG contains data after IEND: {source_path}"
        )));
    }
    Ok(())
}

fn validate_part_name(name: &str) -> AppResult<()> {
    if name.is_empty()
        || name.len() > MAX_PART_NAME_BYTES
        || name.starts_with('/')
        || name.contains('\0')
        || name.contains("//")
        || name
            .split('/')
            .any(|segment| segment == "." || segment == "..")
        || name
            .split('/')
            .next()
            .is_some_and(|segment| segment.as_bytes().get(1) == Some(&b':'))
    {
        return Err(invalid_presentation("Invalid ZIP part name"));
    }
    let path = Path::new(name);
    if path.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    }) {
        return Err(invalid_presentation(format!(
            "Unsafe ZIP part name: {name}"
        )));
    }
    Ok(())
}

impl ContentTypes {
    fn for_part(&self, part: &str) -> Option<&str> {
        let normalized = part.trim_start_matches('/');
        self.overrides
            .get(normalized)
            .or_else(|| {
                self.overrides
                    .iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case(normalized))
                    .map(|(_, value)| value)
            })
            .map(String::as_str)
            .or_else(|| {
                Path::new(part)
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .and_then(|extension| self.defaults.get(&extension.to_ascii_lowercase()))
                    .map(String::as_str)
            })
    }
}

fn detect_presentation_conformance(package: &Package<'_>) -> AppResult<OoxmlConformance> {
    let xml = package.part(package.presentation_part())?;
    ensure_xml_limit(xml)?;
    let mut reader = NsReader::from_reader(xml);
    for _ in 0..MAX_XML_EVENTS {
        let event = reader.read_event().map_err(xml_error)?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                let ns = reader.resolver().resolve_element(tag.name()).0;
                if bound_namespace(ns, STRICT_PRESENTATION_NS) {
                    return Ok(OoxmlConformance::Strict);
                }
                if optional_attribute_exact(tag, b"conformance", reader.decoder())?
                    .is_some_and(|value| value.eq_ignore_ascii_case("strict"))
                {
                    return Ok(OoxmlConformance::Strict);
                }
                break;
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

    if let Some(rels_xml) = package.optional_part(PACKAGE_RELS_PART)? {
        for relationship in parse_relationships(rels_xml)? {
            if relationship.relationship_type == STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE {
                return Ok(OoxmlConformance::Strict);
            }
        }
    }

    Ok(OoxmlConformance::Transitional)
}

fn is_presentation_namespace(value: &str) -> bool {
    matches!(value, PRESENTATION_NS | STRICT_PRESENTATION_NS)
}

fn is_drawing_namespace(value: &str) -> bool {
    matches!(value, DRAWING_NS | STRICT_DRAWING_NS)
}

fn is_office_relationships_namespace(value: &str) -> bool {
    matches!(
        value,
        OFFICE_RELATIONSHIPS_NS | STRICT_OFFICE_RELATIONSHIPS_NS
    )
}

fn is_markup_compatibility_namespace(value: &str) -> bool {
    value == MARKUP_COMPATIBILITY_NS
}

fn is_office_document_relationship(value: &str) -> bool {
    matches!(
        value,
        OFFICE_DOCUMENT_RELATIONSHIP_TYPE | STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE
    )
}

fn is_slide_relationship(value: &str) -> bool {
    matches!(
        value,
        SLIDE_RELATIONSHIP_TYPE | STRICT_SLIDE_RELATIONSHIP_TYPE
    ) || value.ends_with("/relationships/slide")
}

fn clamp_slide_index(index: isize, slide_count: usize) -> usize {
    if index <= 0 {
        0
    } else {
        (index as usize).min(slide_count.saturating_sub(1))
    }
}

/// Resolve an index that must identify an existing slide (wps_03 D6):
/// out-of-range is an error, not a silent clamp. Negatives were already
/// rejected at the IPC boundary by [`PresentationEditOperation::validate_indexes`].
fn require_slide_index(index: isize, slide_count: usize) -> AppResult<usize> {
    let index = index as usize;
    if index < slide_count {
        Ok(index)
    } else {
        Err(AppError::new(
            crate::error::codes::PRESENTATION_NODE_NOT_FOUND,
            format!("slideIndex {index} is out of range for {slide_count} slides"),
        ))
    }
}

/// Resolve an insertion anchor. Valid values are an existing slide index
/// (`0..slide_count-1`) or `slide_count` to append at the end; larger values
/// are rejected instead of being clamped to the last slide (wps_03 D6).
fn require_after_anchor(index: isize, slide_count: usize) -> AppResult<usize> {
    let value = index as usize;
    if value > slide_count {
        Err(AppError::new(
            crate::error::codes::PRESENTATION_NODE_NOT_FOUND,
            format!("afterSlideIndex {value} is out of range for {slide_count} slides"),
        ))
    } else {
        Ok(value.min(slide_count.saturating_sub(1)))
    }
}

#[cfg(test)]
mod tests;
