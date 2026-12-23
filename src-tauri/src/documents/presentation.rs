#[cfg(any(windows, test))]
mod legacy_images;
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
    collections::{BTreeMap, HashMap, HashSet},
    io::{Cursor, Read, Write},
    path::{Component, Path},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const CONTENT_TYPES_PART: &str = "[Content_Types].xml";
const PRESENTATION_PART: &str = "ppt/presentation.xml";
const PRESENTATION_RELS_PART: &str = "ppt/_rels/presentation.xml.rels";
const SLIDE_CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
const SLIDE_RELATIONSHIP_TYPE: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide";
const PACKAGE_RELATIONSHIPS_NS: &str =
    "http://schemas.openxmlformats.org/package/2006/relationships";
const PACKAGE_CONTENT_TYPES_NS: &str =
    "http://schemas.openxmlformats.org/package/2006/content-types";
const PRESENTATION_NS: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DRAWING_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const OFFICE_RELATIONSHIPS_NS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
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
            | Self::Duplicate { slide_index }
            | Self::Delete { slide_index } => require_non_negative(*slide_index, "slideIndex"),
            Self::Add { after_slide_index }
            | Self::ImportOutline {
                after_slide_index, ..
            }
            | Self::ReuseSlides {
                after_slide_index, ..
            } => require_non_negative(*after_slide_index, "afterSlideIndex"),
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
    id: String,
    placeholder_type: Option<String>,
    text: String,
    has_text_body: bool,
}

struct Package<'a> {
    source: &'a [u8],
    original: BTreeMap<String, Vec<u8>>,
    replacements: BTreeMap<String, Vec<u8>>,
    additions: BTreeMap<String, Vec<u8>>,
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
    if request.data.starts_with(&[0xd0, 0xcf, 0x11, 0xe0]) {
        return Err(AppError::dependency_missing(
            "Legacy .ppt files must be converted with LibreOffice, WPS Presentation, or PowerPoint before editing",
        ));
    }

    validate_operation_limits(&request.operation)?;

    let mut package = Package::open(&request.data)?;
    let initial_order = slide_order(&package)?;
    if initial_order.is_empty() {
        return Err(invalid_presentation("The presentation contains no slides"));
    }

    match request.operation {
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
            package.set_part(path, update_slide_text(&xml, &title, &body)?);
            finish_result(package, initial_order.len(), index)
        }
        PresentationEditOperation::UpdateNodeText {
            slide_index,
            node_id,
            text,
        } => {
            let index = require_slide_index(slide_index, initial_order.len())?;
            let path = initial_order[index].clone();
            let xml = package.part(&path)?.to_vec();
            let shapes = parse_shapes(&xml)?;
            let target = shapes.iter().find(|shape| shape.id == node_id);
            if target.is_none() {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_NODE_NOT_FOUND,
                    format!("PRESENTATION_NODE_NOT_FOUND: shape {node_id} does not exist"),
                ));
            }
            if !target.is_some_and(|shape| shape.has_text_body) {
                return Err(AppError::new(
                    crate::error::codes::PRESENTATION_NODE_NOT_TEXT,
                    format!("PRESENTATION_NODE_NOT_TEXT: shape {node_id} has no text body"),
                ));
            }
            package.set_part(path, rewrite_shape_text(&xml, &[(node_id, text)])?);
            finish_result(package, initial_order.len(), index)
        }
        PresentationEditOperation::Add { after_slide_index } => {
            let after = require_after_anchor(after_slide_index, initial_order.len())?;
            let template_index = after.min(initial_order.len() - 1);
            let template = initial_order[template_index].clone();
            let new_index = insert_cloned_slide(&mut package, Some(after), &template, true, None)?;
            finish_result(package, initial_order.len() + 1, new_index)
        }
        PresentationEditOperation::Duplicate { slide_index } => {
            let index = require_slide_index(slide_index, initial_order.len())?;
            let template = initial_order[index].clone();
            let new_index = insert_cloned_slide(&mut package, Some(index), &template, false, None)?;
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
            let mut first_inserted = after.map_or(0, |value| value + 1);
            for (offset, slide) in slides.iter().enumerate() {
                let new_index =
                    insert_cloned_slide(&mut package, after, &template, true, Some(slide))?;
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

            // Allocate every imported slide path up front. A single mapping for
            // the whole source deck preserves hyperlinks and other cross-slide
            // relationships without recursively creating hidden duplicate slides.
            let mut mapping = HashMap::new();
            let mut reserved = HashSet::new();
            for source_slide in &source_order {
                let destination_slide = next_slide_path_excluding(&package, &reserved)?;
                reserved.insert(destination_slide.clone());
                mapping.insert(source_slide.clone(), destination_slide);
            }
            for source_slide in &source_order {
                let new_index =
                    import_slide(&source, &mut package, source_slide, after, &mut mapping)?;
                after = Some(new_index);
            }
            finish_result(
                package,
                initial_order.len() + inserted_count,
                first_inserted,
            )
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
        PresentationEditOperation::ImportOutline { slides, .. } => {
            let total = slides.iter().try_fold(0_usize, |total, slide| {
                check_text(&slide.title)?;
                check_text(&slide.body)?;
                total
                    .checked_add(slide.title.len())
                    .and_then(|value| value.checked_add(slide.body.len()))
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

impl<'a> Package<'a> {
    fn open(source: &'a [u8]) -> AppResult<Self> {
        if source.len() > MAX_ARCHIVE_BYTES {
            return Err(AppError::new(
                crate::error::codes::FILE_TOO_LARGE,
                "Presentation exceeds the 100 MiB processing limit",
            ));
        }
        let mut archive = ZipArchive::new(Cursor::new(source)).map_err(zip_error)?;
        if archive.len() > MAX_ENTRIES {
            return Err(invalid_presentation(format!(
                "Presentation contains more than {MAX_ENTRIES} ZIP entries"
            )));
        }
        let mut total = 0_u64;
        let mut original = BTreeMap::new();
        let mut folded_names = HashSet::with_capacity(archive.len());
        for index in 0..archive.len() {
            let mut file = archive.by_index(index).map_err(zip_error)?;
            if file.encrypted() {
                return Err(invalid_presentation(
                    "Encrypted PPTX parts are not supported",
                ));
            }
            if file.name_raw().contains(&b'\\') {
                return Err(invalid_presentation(
                    "OOXML ZIP part names must use forward slashes",
                ));
            }
            let name = file.name().to_owned();
            validate_part_name(&name)?;
            if original.contains_key(&name) || !folded_names.insert(name.to_ascii_lowercase()) {
                return Err(invalid_presentation(format!("Duplicate ZIP part: {name}")));
            }
            if file.size() > MAX_PART_BYTES {
                return Err(invalid_presentation(format!(
                    "ZIP part exceeds the 64 MiB limit: {name}"
                )));
            }
            let declared_size = file.size();
            let mut bytes = Vec::with_capacity(declared_size as usize);
            (&mut file)
                .take(MAX_PART_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| {
                    invalid_presentation(format!("Cannot read ZIP part {name}: {error}"))
                })?;
            if bytes.len() as u64 > MAX_PART_BYTES {
                return Err(invalid_presentation(format!(
                    "ZIP part exceeds the 64 MiB limit while expanding: {name}"
                )));
            }
            if bytes.len() as u64 != declared_size {
                return Err(invalid_presentation(format!(
                    "Expanded size does not match ZIP metadata for part: {name}"
                )));
            }
            total = total
                .checked_add(bytes.len() as u64)
                .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
            if total > MAX_EXPANDED_BYTES {
                return Err(invalid_presentation(
                    "Expanded presentation exceeds the 256 MiB limit",
                ));
            }
            original.insert(name, bytes);
        }
        for required in [
            CONTENT_TYPES_PART,
            PRESENTATION_PART,
            PRESENTATION_RELS_PART,
        ] {
            if !original.contains_key(required) {
                return Err(invalid_presentation(format!(
                    "Required OOXML part is missing: {required}"
                )));
            }
        }
        Ok(Self {
            source,
            original,
            replacements: BTreeMap::new(),
            additions: BTreeMap::new(),
            removals: HashSet::new(),
        })
    }

    fn part(&self, name: &str) -> AppResult<&[u8]> {
        if self.removals.contains(name) {
            return Err(invalid_presentation(format!(
                "OOXML part was removed: {name}"
            )));
        }
        self.replacements
            .get(name)
            .or_else(|| self.additions.get(name))
            .or_else(|| self.original.get(name))
            .map(Vec::as_slice)
            .ok_or_else(|| invalid_presentation(format!("OOXML part is missing: {name}")))
    }

    fn optional_part(&self, name: &str) -> Option<&[u8]> {
        if self.removals.contains(name) {
            return None;
        }
        self.replacements
            .get(name)
            .or_else(|| self.additions.get(name))
            .or_else(|| self.original.get(name))
            .map(Vec::as_slice)
    }

    fn contains(&self, name: &str) -> bool {
        self.optional_part(name).is_some()
    }

    fn active_names(&self) -> impl Iterator<Item = &str> {
        self.original
            .keys()
            .chain(self.additions.keys())
            .filter(|name| !self.removals.contains(name.as_str()))
            .map(String::as_str)
    }

    fn set_part(&mut self, name: String, data: Vec<u8>) {
        self.removals.remove(&name);
        if self.original.contains_key(&name) {
            self.replacements.insert(name, data);
        } else {
            self.additions.insert(name, data);
        }
    }

    fn remove_part(&mut self, name: &str) {
        self.replacements.remove(name);
        self.additions.remove(name);
        if self.original.contains_key(name) {
            self.removals.insert(name.to_owned());
        }
    }

    fn finish(mut self) -> AppResult<Vec<u8>> {
        self.validate_active_limits(MAX_ENTRIES, MAX_PART_BYTES, MAX_EXPANDED_BYTES)?;

        let mut source = ZipArchive::new(Cursor::new(self.source)).map_err(zip_error)?;
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer.set_raw_comment(source.comment().to_vec().into_boxed_slice());
        for index in 0..source.len() {
            let file = source.by_index(index).map_err(zip_error)?;
            let name = file.name().to_owned();
            if self.removals.contains(&name) {
                continue;
            }
            if let Some(data) = self.replacements.remove(&name) {
                let permissions = file.unix_mode().unwrap_or(0o644);
                drop(file);
                writer
                    .start_file(
                        &name,
                        SimpleFileOptions::default()
                            .compression_method(CompressionMethod::Deflated)
                            .unix_permissions(permissions),
                    )
                    .map_err(zip_error)?;
                writer.write_all(&data).map_err(AppError::from)?;
            } else {
                writer.raw_copy_file(file).map_err(zip_error)?;
            }
        }
        if !self.replacements.is_empty() {
            return Err(invalid_presentation(
                "Not every edited OOXML part was written",
            ));
        }
        for (name, data) in self.additions {
            writer
                .start_file(
                    name,
                    SimpleFileOptions::default()
                        .compression_method(CompressionMethod::Deflated)
                        .unix_permissions(0o644),
                )
                .map_err(zip_error)?;
            writer.write_all(&data).map_err(AppError::from)?;
        }
        let output = writer.finish().map_err(zip_error)?.into_inner();
        if output.len() > MAX_ARCHIVE_BYTES {
            return Err(AppError::new(
                crate::error::codes::FILE_TOO_LARGE,
                "Edited presentation exceeds the 100 MiB processing limit",
            ));
        }
        // A final central-directory parse ensures no partial/corrupt archive can
        // escape the in-memory transaction.
        ZipArchive::new(Cursor::new(&output)).map_err(zip_error)?;
        Ok(output)
    }

    fn validate_active_limits(
        &self,
        max_entries: usize,
        max_part_bytes: u64,
        max_expanded_bytes: u64,
    ) -> AppResult<()> {
        let mut count = 0_usize;
        let mut total = 0_u64;
        let mut folded_names = HashSet::new();
        for name in self.active_names() {
            validate_part_name(name)?;
            if !folded_names.insert(name.to_ascii_lowercase()) {
                return Err(invalid_presentation(format!(
                    "Duplicate edited ZIP part: {name}"
                )));
            }
            count = count
                .checked_add(1)
                .ok_or_else(|| invalid_presentation("ZIP entry count overflow"))?;
            if count > max_entries {
                return Err(invalid_presentation(format!(
                    "Edited presentation contains more than {max_entries} ZIP entries"
                )));
            }
            let size = self.part(name)?.len() as u64;
            if size > max_part_bytes {
                return Err(invalid_presentation(format!(
                    "Edited ZIP part exceeds the {max_part_bytes}-byte limit: {name}"
                )));
            }
            total = total
                .checked_add(size)
                .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
            if total > max_expanded_bytes {
                return Err(invalid_presentation(format!(
                    "Edited presentation exceeds the {max_expanded_bytes}-byte expanded limit"
                )));
            }
        }
        Ok(())
    }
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
    converted: &BTreeMap<String, Vec<u8>>,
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
    let mut path_updates = BTreeMap::<String, String>::new();
    let mut allocated = HashSet::new();
    for (source_path, png) in converted {
        if !is_legacy_metafile_path(source_path) || !package.contains(source_path) {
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
        let target_path = allocate_normalized_media_path(&package, source_path, &allocated)?;
        allocated.insert(target_path.clone());
        path_updates.insert(source_path.clone(), target_path);
    }
    if path_updates.is_empty() {
        return Ok((source.to_vec(), 0));
    }

    let relationship_parts = package
        .active_names()
        .filter(|name| name.ends_with(".rels"))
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
            let Some(target_path) = path_updates.get(&resolved) else {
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

    let removed_parts = path_updates.keys().cloned().collect::<Vec<_>>();
    let added_parts = path_updates
        .values()
        .cloned()
        .map(|path| (path, "image/png".to_owned()))
        .collect::<Vec<_>>();
    let content_types = package.part(CONTENT_TYPES_PART)?.to_vec();
    package.set_part(
        CONTENT_TYPES_PART.to_owned(),
        modify_content_types(&content_types, &removed_parts, &added_parts)?,
    );

    for (source_path, target_path) in &path_updates {
        package.set_part(
            target_path.clone(),
            converted
                .get(source_path)
                .expect("validated conversion map entry")
                .clone(),
        );
        package.remove_part(source_path);
    }

    let count = path_updates.len();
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
        self.overrides.get(part).map(String::as_str).or_else(|| {
            Path::new(part)
                .extension()
                .and_then(|extension| extension.to_str())
                .and_then(|extension| self.defaults.get(&extension.to_ascii_lowercase()))
                .map(String::as_str)
        })
    }
}

fn is_slide_relationship(value: &str) -> bool {
    value == SLIDE_RELATIONSHIP_TYPE || value.ends_with("/relationships/slide")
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
