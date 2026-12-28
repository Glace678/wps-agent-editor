mod xml_tree;
use xml_tree::*;
mod plain_runs;
use plain_runs::*;
mod table_borders;
use table_borders::*;
mod drawing_ids;
use drawing_ids::DrawingIds;
mod vml_images;
use vml_images::*;
mod package_paths;
use package_paths::*;

use crate::documents::limits::{MAX_EXPANDED_BYTES, MAX_PART_BYTES, MAX_XML_BYTES};
use crate::error::{AppError, AppResult};
use quick_xml::{
    escape::{escape, unescape},
    events::{BytesEnd, BytesStart, Event},
    name::ResolveResult,
    reader::NsReader,
    Reader, Writer,
};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, HashSet},
    io::{Cursor, Read, Write},
    path::{Component, Path},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

/// 100 MiB input/archive cap. Local `usize` alias over the shared value so existing call
/// sites (`source.len() > MAX_ARCHIVE_BYTES`) keep their name and type.
const MAX_ARCHIVE_BYTES: usize = super::limits::MAX_DOCUMENT_INPUT_BYTES as usize;
const MAX_ENTRIES: usize = 4_096;
const MAX_XML_DEPTH: usize = 256;
const MAX_XML_EVENTS: usize = 500_000;
const MAX_XML_ATTRIBUTES: usize = 256;
const MAX_PART_NAME_BYTES: usize = 512;

const WORD_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const WORD_STRICT_NS: &str = "http://purl.oclc.org/ooxml/wordprocessingml/main";
const DRAWING_WORD_NS: &str =
    "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";
const DRAWING_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const PICTURE_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/picture";
const RELATIONSHIPS_NS: &str =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_RELATIONSHIPS_NS: &str =
    "http://schemas.openxmlformats.org/package/2006/relationships";
const VML_NS: &str = "urn:schemas-microsoft-com:vml";
const OFFICE_NS: &str = "urn:schemas-microsoft-com:office:office";

const CELL_BORDER_SIDES: [&str; 4] = ["top", "left", "bottom", "right"];
const TABLE_BORDER_SIDES: [&str; 6] = ["top", "left", "bottom", "right", "insideH", "insideV"];

#[derive(Debug)]
pub struct WordNormalization {
    pub data: Vec<u8>,
    pub normalized_legacy_image_count: usize,
    pub normalized_table_count: usize,
    pub removed_underline_run_count: usize,
}

/// Serialized XML produced directly from a validated `XmlDocument` tree within
/// `MAX_XML_BYTES`, allowing `Package::finish` to skip redundant DOM re-parsing.
#[derive(Debug)]
struct ValidatedXml(Vec<u8>);

impl ValidatedXml {
    fn len(&self) -> usize {
        self.0.len()
    }

    fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

#[derive(Debug, Default)]
struct XmlNormalization {
    data: Option<ValidatedXml>,
    legacy_images: usize,
    tables: usize,
    underline_runs: usize,
}

/// Normalizes only compatibility constructs whose effective appearance can be
/// materialized without changing package relationships or unrelated parts.
/// The source Vec is returned byte-for-byte when no rule applies.
pub fn normalize_package(source: Vec<u8>) -> AppResult<WordNormalization> {
    if source.len() > MAX_ARCHIVE_BYTES {
        return Err(limit_error(
            "archive",
            source.len() as u64,
            MAX_ARCHIVE_BYTES as u64,
        ));
    }

    let package = Package::open(&source)?;
    let preserve_trailing_underline_spaces = match package.settings_part()? {
        Some(settings) if is_utf8_xml(&settings) => contains_element(&settings, "w:ulTrailSpace")?,
        // OOXML also permits UTF-16 XML. The compatibility normalizer is
        // deliberately UTF-8-only, so an unparsed settings part must choose
        // the appearance-preserving behavior instead of rejecting the DOCX.
        Some(_) => true,
        None => false,
    };

    let mut drawing_ids = DrawingIds::for_package(&package)?;
    let empty_image_rels = HashSet::new();
    let mut replacements: BTreeMap<String, ValidatedXml> = BTreeMap::new();
    let mut normalized_legacy_image_count = 0_usize;
    let mut normalized_table_count = 0_usize;
    let mut removed_underline_run_count = 0_usize;

    for part_name in package.word_content_parts() {
        let source_xml = package.required_part(&part_name)?;
        // Leave supported-but-unhandled XML encodings byte-for-byte intact.
        // This normalizer is optional; it must never make a valid UTF-16 DOCX
        // impossible to open merely because no compatibility rule can run.
        if !is_utf8_xml(&source_xml) {
            continue;
        }
        // Only parse word/_rels/*.rels when VML images exist in the package.
        let owned_rels;
        let image_relationship_ids = if drawing_ids.is_some() {
            owned_rels = package.image_relationship_ids(&part_name)?;
            &owned_rels
        } else {
            &empty_image_rels
        };
        let normalized = normalize_wordprocessing_xml(
            &source_xml,
            !preserve_trailing_underline_spaces,
            image_relationship_ids,
            drawing_ids.as_mut(),
        )?;
        let Some(normalized_xml) = normalized.data else {
            continue;
        };
        normalized_legacy_image_count = normalized_legacy_image_count
            .checked_add(normalized.legacy_images)
            .ok_or_else(|| invalid_word("Legacy image normalization count overflow"))?;
        normalized_table_count = normalized_table_count
            .checked_add(normalized.tables)
            .ok_or_else(|| invalid_word("Table normalization count overflow"))?;
        removed_underline_run_count = removed_underline_run_count
            .checked_add(normalized.underline_runs)
            .ok_or_else(|| invalid_word("Underline normalization count overflow"))?;
        replacements.insert(part_name, normalized_xml);
    }

    // Release temporary inventory state before building the output ZIP archive.
    drop(drawing_ids);
    drop(empty_image_rels);

    let data = if replacements.is_empty() {
        drop(package);
        source
    } else {
        package.finish(replacements)?
    };
    Ok(WordNormalization {
        data,
        normalized_legacy_image_count,
        normalized_table_count,
        removed_underline_run_count,
    })
}

/// Streaming sink that scans word content XML for VML markup tags (`<v:`,
/// `<w:pict`, `<o:`) in O(1) stack memory while `Package::open` validates part
/// CRCs and expanded sizes.
struct VmlScanSink {
    found_vml: bool,
    tail: [u8; 6],
    tail_len: usize,
}

impl VmlScanSink {
    fn new() -> Self {
        Self {
            found_vml: false,
            tail: [0; 6],
            tail_len: 0,
        }
    }
}

impl Write for VmlScanSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if !self.found_vml && !buf.is_empty() {
            if self.tail_len > 0 {
                let take = buf.len().min(6);
                let mut boundary = [0u8; 12];
                boundary[..self.tail_len].copy_from_slice(&self.tail[..self.tail_len]);
                boundary[self.tail_len..self.tail_len + take].copy_from_slice(&buf[..take]);
                if drawing_ids::contains_vml_markup_bytes(&boundary[..self.tail_len + take]) {
                    self.found_vml = true;
                }
            }
            if !self.found_vml && drawing_ids::contains_vml_markup_bytes(buf) {
                self.found_vml = true;
            }
            if !self.found_vml {
                if buf.len() >= 6 {
                    self.tail.copy_from_slice(&buf[buf.len() - 6..]);
                    self.tail_len = 6;
                } else {
                    let keep = (self.tail_len + buf.len()).min(6);
                    let drop_from_tail = (self.tail_len + buf.len()).saturating_sub(6);
                    let remaining_tail = self.tail_len - drop_from_tail;
                    if remaining_tail > 0 && drop_from_tail > 0 {
                        self.tail.copy_within(drop_from_tail..self.tail_len, 0);
                    }
                    self.tail[remaining_tail..remaining_tail + buf.len()].copy_from_slice(buf);
                    self.tail_len = keep;
                }
            }
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Package<'a> {
    archive: RefCell<ZipArchive<Cursor<&'a [u8]>>>,
    names: HashSet<String>,
    folded_names: HashMap<String, String>,
    part_indices: HashMap<String, usize>,
    main_document_part: String,
    discovered_content_parts: HashSet<String>,
    has_vml_markup: bool,
}

impl<'a> Package<'a> {
    fn open(source: &'a [u8]) -> AppResult<Self> {
        let mut archive = ZipArchive::new(Cursor::new(source)).map_err(zip_error)?;
        if archive.len() > MAX_ENTRIES {
            return Err(limit_error(
                "entry-count",
                archive.len() as u64,
                MAX_ENTRIES as u64,
            ));
        }

        let mut names = HashSet::with_capacity(archive.len());
        let mut folded_names = HashMap::with_capacity(archive.len());
        let mut part_indices = HashMap::with_capacity(archive.len());
        let mut has_vml_markup = false;
        let mut total = 0_u64;
        for index in 0..archive.len() {
            let mut file = archive.by_index(index).map_err(zip_error)?;
            if file.encrypted() {
                return Err(invalid_word("Encrypted DOCX parts are not supported"));
            }
            if file.name_raw().contains(&b'\\') {
                return Err(invalid_word(
                    "OOXML ZIP part names must use forward slashes",
                ));
            }
            let name = file.name().to_owned();
            validate_part_name(&name)?;
            if !names.insert(name.clone())
                || folded_names
                    .insert(name.to_ascii_lowercase(), name.clone())
                    .is_some()
            {
                return Err(invalid_word(format!("Duplicate ZIP part: {name}")));
            }
            if file.size() > MAX_PART_BYTES {
                return Err(limit_error("part", file.size(), MAX_PART_BYTES)
                    .with_details(serde_json::json!({ "part": name })));
            }
            total = total
                .checked_add(file.size())
                .ok_or_else(|| invalid_word("Expanded DOCX size overflow"))?;
            if total > MAX_EXPANDED_BYTES {
                return Err(limit_error("expanded-archive", total, MAX_EXPANDED_BYTES));
            }
            let processed_xml = is_processed_xml_part(&name);
            if processed_xml && file.size() > MAX_XML_BYTES as u64 {
                return Err(limit_error("xml-part", file.size(), MAX_XML_BYTES as u64)
                    .with_details(serde_json::json!({ "part": name })));
            }
            if !file.is_dir() {
                let declared_size = file.size();
                let limit = if processed_xml {
                    MAX_XML_BYTES as u64
                } else {
                    MAX_PART_BYTES
                };
                let expanded = if is_word_content_part(&name) && !has_vml_markup {
                    let mut sink = VmlScanSink::new();
                    let expanded = std::io::copy(&mut file.by_ref().take(limit + 1), &mut sink)
                        .map_err(|error| {
                            invalid_word(format!("Cannot validate DOCX part {name}: {error}"))
                        })?;
                    has_vml_markup |= sink.found_vml;
                    expanded
                } else {
                    std::io::copy(&mut file.by_ref().take(limit + 1), &mut std::io::sink())
                        .map_err(|error| {
                            invalid_word(format!("Cannot validate DOCX part {name}: {error}"))
                        })?
                };
                if expanded > limit {
                    return Err(limit_error("expanded-part", expanded, limit)
                        .with_details(serde_json::json!({ "part": name })));
                }
                if expanded != declared_size {
                    return Err(invalid_word(format!(
                        "Expanded size does not match ZIP metadata for part: {name}"
                    )));
                }
            }
            part_indices.insert(name, index);
        }

        if !folded_names.contains_key("[content_types].xml") {
            return Err(invalid_word(
                "Required OOXML part is missing: [Content_Types].xml",
            ));
        }

        let mut package = Self {
            archive: RefCell::new(archive),
            names,
            folded_names,
            part_indices,
            main_document_part: String::new(),
            discovered_content_parts: HashSet::new(),
            has_vml_markup,
        };
        let main_document_part = package.resolve_main_document_part()?;
        package.main_document_part = main_document_part.clone();
        package.discovered_content_parts.insert(main_document_part);
        package.discover_related_content_parts()?;
        package.validate_and_scan_discovered_content_parts()?;
        Ok(package)
    }

    fn resolve_part_name(&self, name: &str) -> Option<&str> {
        self.folded_names
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }

    fn resolve_main_document_part(&self) -> AppResult<String> {
        if let Some(rels_bytes) = self.optional_part("_rels/.rels")? {
            if is_utf8_xml(&rels_bytes) {
                let relationships = parse_relationships(&rels_bytes)?;
                let mut resolved_main = None;
                for relationship in relationships {
                    let Some(kind) = relationship.kind.as_deref() else {
                        continue;
                    };
                    if !is_office_document_relationship_type(kind) {
                        continue;
                    }
                    if relationship.external {
                        return Err(invalid_word(
                            "Main document relationship target cannot be external",
                        ));
                    }
                    let Some(target) = relationship.target.as_deref() else {
                        return Err(invalid_word("Main document relationship is missing Target"));
                    };
                    let Some(resolved) = resolve_relationship_target("", target) else {
                        return Err(invalid_word(format!(
                            "Invalid main document relationship target: {target}"
                        )));
                    };
                    let Some(canonical) = self.resolve_part_name(&resolved) else {
                        return Err(invalid_word(format!(
                            "Required OOXML part is missing: {resolved}"
                        )));
                    };
                    if resolved_main.is_none() {
                        resolved_main = Some(canonical.to_owned());
                    }
                }
                if let Some(main_part) = resolved_main {
                    return Ok(main_part);
                }
            }
        }
        self.resolve_part_name("word/document.xml")
            .map(str::to_owned)
            .ok_or_else(|| invalid_word("Required OOXML part is missing: word/document.xml"))
    }

    fn discover_related_content_parts(&mut self) -> AppResult<()> {
        let Some(relationship_name) = relationship_part_name(&self.main_document_part) else {
            return Ok(());
        };
        let Some(xml) = self.optional_part(&relationship_name)? else {
            return Ok(());
        };
        if !is_utf8_xml(&xml) {
            return Ok(());
        }
        let relationships = parse_relationships(&xml)?;
        let mut discovered = Vec::new();
        for relationship in relationships {
            let Some(kind) = relationship.kind.as_deref() else {
                continue;
            };
            if !is_word_content_relationship_type(kind) || relationship.external {
                continue;
            }
            let Some(target) = relationship.target.as_deref() else {
                continue;
            };
            if let Some(canonical) = resolve_relationship_target(&self.main_document_part, target)
                .and_then(|resolved| self.resolve_part_name(&resolved))
            {
                discovered.push(canonical.to_owned());
            }
        }
        self.discovered_content_parts.extend(discovered);
        Ok(())
    }

    fn validate_and_scan_discovered_content_parts(&mut self) -> AppResult<()> {
        let mut custom_parts: Vec<String> = self
            .discovered_content_parts
            .iter()
            .filter(|name| !is_word_content_part(name))
            .cloned()
            .collect();
        custom_parts.sort();
        if custom_parts.is_empty() {
            return Ok(());
        }
        let mut archive = self.archive.borrow_mut();
        for name in custom_parts {
            let Some(&index) = self.part_indices.get(&name) else {
                continue;
            };
            let mut file = archive.by_index(index).map_err(zip_error)?;
            if file.is_dir() {
                continue;
            }
            let limit = MAX_XML_BYTES as u64;
            let declared_size = file.size();
            if declared_size > limit {
                return Err(limit_error("xml-part", declared_size, limit)
                    .with_details(serde_json::json!({ "part": name })));
            }
            if !self.has_vml_markup {
                let mut sink = VmlScanSink::new();
                let expanded = std::io::copy(&mut file.by_ref().take(limit + 1), &mut sink)
                    .map_err(|error| {
                        invalid_word(format!("Cannot validate DOCX part {name}: {error}"))
                    })?;
                if expanded > limit {
                    return Err(limit_error("expanded-part", expanded, limit)
                        .with_details(serde_json::json!({ "part": name })));
                }
                if expanded != declared_size {
                    return Err(invalid_word(format!(
                        "Expanded size does not match ZIP metadata for part: {name}"
                    )));
                }
                self.has_vml_markup |= sink.found_vml;
            }
        }
        Ok(())
    }

    fn is_word_content_part(&self, name: &str) -> bool {
        is_word_content_part(name) || self.discovered_content_parts.contains(name)
    }

    fn word_content_parts(&self) -> Vec<String> {
        let mut names = self
            .names
            .iter()
            .filter(|name| self.is_word_content_part(name))
            .cloned()
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    fn settings_part(&self) -> AppResult<Option<Vec<u8>>> {
        if let Some(relationship_name) = relationship_part_name(&self.main_document_part) {
            if let Some(xml) = self.optional_part(&relationship_name)? {
                if is_utf8_xml(&xml) {
                    let relationships = parse_relationships(&xml)?;
                    for relationship in relationships {
                        let Some(kind) = relationship.kind.as_deref() else {
                            continue;
                        };
                        if !is_settings_relationship_type(kind) || relationship.external {
                            continue;
                        }
                        if let Some(target) = relationship.target.as_deref() {
                            if let Some(resolved) =
                                resolve_relationship_target(&self.main_document_part, target)
                            {
                                if let Some(bytes) = self.optional_xml_part(&resolved)? {
                                    return Ok(Some(bytes));
                                }
                            }
                        }
                    }
                }
            }
        }
        self.optional_xml_part("word/settings.xml")
    }

    fn required_part(&self, name: &str) -> AppResult<Vec<u8>> {
        self.optional_part(name)?
            .ok_or_else(|| invalid_word(format!("Required OOXML part is missing: {name}")))
    }

    fn optional_part(&self, name: &str) -> AppResult<Option<Vec<u8>>> {
        self.read_optional_part(name, None)
    }

    fn optional_xml_part(&self, name: &str) -> AppResult<Option<Vec<u8>>> {
        self.read_optional_part(name, Some(MAX_XML_BYTES as u64))
    }

    /// Lazily inflates a single part into a move-once buffer without retaining
    /// eager XML caches or cloning cached bytes across reads.
    fn read_optional_part(
        &self,
        name: &str,
        limit_override: Option<u64>,
    ) -> AppResult<Option<Vec<u8>>> {
        let Some(canonical_name) = self.resolve_part_name(name) else {
            return Ok(None);
        };
        let Some(&index) = self.part_indices.get(canonical_name) else {
            return Ok(None);
        };
        let mut archive = self.archive.borrow_mut();
        let mut file = archive.by_index(index).map_err(zip_error)?;
        if file.is_dir() {
            return Ok(None);
        }
        let limit = limit_override.unwrap_or_else(|| {
            if is_processed_xml_part(canonical_name)
                || self.discovered_content_parts.contains(canonical_name)
            {
                MAX_XML_BYTES as u64
            } else {
                MAX_PART_BYTES
            }
        });
        if file.size() > limit {
            return Err(limit_error("expanded-part", file.size(), limit)
                .with_details(serde_json::json!({ "part": canonical_name })));
        }
        let mut bytes = Vec::with_capacity(file.size().min(limit) as usize);
        file.by_ref()
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| {
                invalid_word(format!("Cannot expand DOCX part {canonical_name}: {error}"))
            })?;
        if bytes.len() as u64 > limit {
            return Err(limit_error("expanded-part", bytes.len() as u64, limit)
                .with_details(serde_json::json!({ "part": canonical_name })));
        }
        Ok(Some(bytes))
    }

    fn image_relationship_ids(&self, owner_part: &str) -> AppResult<HashSet<String>> {
        let Some(relationship_name) = relationship_part_name(owner_part) else {
            return Ok(HashSet::new());
        };
        let Some(xml) = self.optional_part(&relationship_name)? else {
            return Ok(HashSet::new());
        };
        if !is_utf8_xml(&xml) {
            return Ok(HashSet::new());
        }
        let relationships = parse_relationships(&xml)?;
        let mut ids = HashSet::new();
        for relationship in relationships {
            let Some(id) = relationship.id else {
                continue;
            };
            let Some(kind) = relationship.kind.as_deref() else {
                continue;
            };
            let Some(target) = relationship.target.as_deref() else {
                continue;
            };
            let target_exists = resolve_relationship_target(owner_part, target)
                .is_some_and(|target| self.resolve_part_name(&target).is_some());
            if !relationship.external && kind.ends_with("/image") && target_exists {
                ids.insert(id);
            }
        }
        Ok(ids)
    }

    fn finish(self, mut replacements: BTreeMap<String, ValidatedXml>) -> AppResult<Vec<u8>> {
        for (name, xml) in &replacements {
            if !self.names.contains(name) {
                return Err(invalid_word(format!(
                    "Cannot replace missing OOXML part: {name}"
                )));
            }
            if xml.len() > MAX_XML_BYTES {
                return Err(limit_error(
                    "normalized-xml",
                    xml.len() as u64,
                    MAX_XML_BYTES as u64,
                ));
            }
        }

        let replaced_names: Vec<String> = replacements.keys().cloned().collect();
        let mut source = self.archive.into_inner();
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer.set_raw_comment(source.comment().to_vec().into_boxed_slice());
        for index in 0..source.len() {
            let file = source.by_index(index).map_err(zip_error)?;
            let name = file.name().to_owned();
            if let Some(data) = replacements.remove(&name) {
                let permissions = file.unix_mode().unwrap_or(0o644);
                drop(file);
                writer
                    .start_file(
                        name,
                        SimpleFileOptions::default()
                            .compression_method(CompressionMethod::Deflated)
                            .unix_permissions(permissions),
                    )
                    .map_err(zip_error)?;
                writer.write_all(data.as_bytes()).map_err(AppError::from)?;
                // Drop each replacement buffer as soon as it is compressed into the output ZIP.
                drop(data);
            } else {
                // Unknown parts and all relationship parts retain their original
                // compressed payload and metadata.
                writer.raw_copy_file(file).map_err(zip_error)?;
            }
        }
        drop(source);
        if !replacements.is_empty() {
            return Err(invalid_word("Not every normalized OOXML part was written"));
        }
        let output = writer.finish().map_err(zip_error)?.into_inner();
        if output.len() > MAX_ARCHIVE_BYTES {
            return Err(limit_error(
                "normalized-archive",
                output.len() as u64,
                MAX_ARCHIVE_BYTES as u64,
            ));
        }
        // Parsing the completed central directory makes the in-memory rewrite
        // atomic without re-decompressing already-validated raw-copied media.
        let mut completed = ZipArchive::new(Cursor::new(&output)).map_err(zip_error)?;
        let completed_names: HashSet<String> = completed.file_names().map(str::to_owned).collect();
        if completed_names != self.names {
            return Err(invalid_word(
                "Normalized DOCX did not preserve the original part set",
            ));
        }
        for name in &replaced_names {
            let mut entry = completed.by_name(name).map_err(zip_error)?;
            std::io::copy(&mut entry, &mut std::io::sink()).map_err(|error| {
                invalid_word(format!(
                    "Cannot validate rewritten DOCX part {name}: {error}"
                ))
            })?;
        }
        Ok(output)
    }
}

#[derive(Debug, Clone)]
struct Relationship {
    id: Option<String>,
    kind: Option<String>,
    target: Option<String>,
    external: bool,
}

fn parse_relationships(source: &[u8]) -> AppResult<Vec<Relationship>> {
    if source.len() > MAX_XML_BYTES {
        return Err(limit_error(
            "xml",
            source.len() as u64,
            MAX_XML_BYTES as u64,
        ));
    }
    if !is_utf8_xml(source) {
        return Err(invalid_word("Only UTF-8 OOXML parts can be normalized"));
    }

    let source = strip_utf8_bom(source);
    if source.starts_with(&UTF8_BOM) {
        return Err(invalid_word(
            "OOXML contains non-whitespace data outside the root element",
        ));
    }
    let mut reader = NsReader::from_reader(source);
    reader.config_mut().check_end_names = true;
    let mut buffer = Vec::new();
    let mut depth = 0_usize;
    let mut saw_root = false;
    let mut declarations = 0_usize;
    let mut events = 0_usize;
    let mut relationships = Vec::new();

    let parse_start = |reader: &NsReader<&[u8]>,
                       start: &BytesStart<'_>,
                       extract_relationship: bool|
     -> AppResult<Option<Relationship>> {
        let mut id = None;
        let mut kind = None;
        let mut target = None;
        let mut external = false;
        for (attr_count, attribute) in start.attributes().with_checks(true).enumerate() {
            let attribute = attribute
                .map_err(|error| invalid_word(format!("Invalid OOXML attribute: {error}")))?;
            if attr_count >= MAX_XML_ATTRIBUTES {
                return Err(limit_error(
                    "xml-attributes",
                    (attr_count + 1) as u64,
                    MAX_XML_ATTRIBUTES as u64,
                ));
            }
            std::str::from_utf8(attribute.key.as_ref())
                .map_err(|_| invalid_word("OOXML attribute name is not UTF-8"))?;
            let raw_value = std::str::from_utf8(attribute.value.as_ref())
                .map_err(|_| invalid_word("OOXML attribute value is not UTF-8"))?;
            let value = unescape(raw_value)
                .map_err(|error| invalid_word(format!("Invalid OOXML entity: {error}")))?;
            if extract_relationship {
                let (attr_ns, attr_local) = reader.resolver().resolve_attribute(attribute.key);
                if matches!(attr_ns, ResolveResult::Unbound) {
                    match attr_local.as_ref() {
                        b"Id" if id.is_none() => id = Some(value.into_owned()),
                        b"Type" if kind.is_none() => kind = Some(value.into_owned()),
                        b"Target" if target.is_none() => target = Some(value.into_owned()),
                        b"TargetMode" => {
                            external = value.eq_ignore_ascii_case("external");
                        }
                        _ => {}
                    }
                }
            }
        }
        if extract_relationship {
            Ok(Some(Relationship {
                id,
                kind,
                target,
                external,
            }))
        } else {
            Ok(None)
        }
    };

    loop {
        let (namespace, event) = reader
            .read_resolved_event_into(&mut buffer)
            .map_err(|error| invalid_word(format!("Invalid package relationships XML: {error}")))?;
        events = events
            .checked_add(1)
            .ok_or_else(|| invalid_word("XML event count overflow"))?;
        if events > MAX_XML_EVENTS {
            return Err(limit_error(
                "xml-events",
                events as u64,
                MAX_XML_EVENTS as u64,
            ));
        }
        let namespace_matches = matches!(
            namespace,
            ResolveResult::Bound(uri) if uri.as_ref() == PACKAGE_RELATIONSHIPS_NS.as_bytes()
        );
        match event {
            Event::Start(start) => {
                if depth >= MAX_XML_DEPTH {
                    return Err(limit_error(
                        "xml-depth",
                        (depth + 1) as u64,
                        MAX_XML_DEPTH as u64,
                    ));
                }
                let local = start.local_name();
                let local = local.as_ref();
                let extract_relationship = if depth == 0 {
                    if saw_root || local != b"Relationships" || !namespace_matches {
                        return Err(invalid_word("Invalid package relationships XML"));
                    }
                    saw_root = true;
                    false
                } else if local == b"Relationships"
                    || (local == b"Relationship" && (depth != 1 || !namespace_matches))
                {
                    return Err(invalid_word("Invalid package relationships XML"));
                } else {
                    depth == 1 && local == b"Relationship"
                };
                if let Some(relationship) = parse_start(&reader, &start, extract_relationship)? {
                    relationships.push(relationship);
                }
                depth += 1;
            }
            Event::Empty(start) => {
                let local = start.local_name();
                let local = local.as_ref();
                let extract_relationship = if depth == 0 {
                    if saw_root || local != b"Relationships" || !namespace_matches {
                        return Err(invalid_word("Invalid package relationships XML"));
                    }
                    saw_root = true;
                    false
                } else if local == b"Relationships"
                    || (local == b"Relationship" && (depth != 1 || !namespace_matches))
                {
                    return Err(invalid_word("Invalid package relationships XML"));
                } else {
                    depth == 1 && local == b"Relationship"
                };
                if let Some(relationship) = parse_start(&reader, &start, extract_relationship)? {
                    relationships.push(relationship);
                }
            }
            Event::End(_) => {
                if depth == 0 {
                    return Err(invalid_word("Unexpected XML end element"));
                }
                depth -= 1;
            }
            Event::DocType(_) => {
                return Err(invalid_word("DTD declarations are not allowed in OOXML"))
            }
            Event::Eof => break,
            other => {
                if depth == 0 {
                    match &other {
                        Event::Decl(_) => declarations += 1,
                        Event::Comment(_) | Event::PI(_) => {}
                        _ if raw_event_is_whitespace(&other) => {}
                        _ => {
                            return Err(invalid_word(
                                "OOXML contains non-whitespace data outside the root element",
                            ))
                        }
                    }
                }
            }
        }
        buffer.clear();
    }
    if depth != 0 {
        return Err(invalid_word("Unclosed XML element"));
    }
    if !saw_root {
        return Err(invalid_word(
            "OOXML part must contain exactly one root element",
        ));
    }
    if declarations > 1 {
        return Err(invalid_word("OOXML contains multiple XML declarations"));
    }
    Ok(relationships)
}

#[derive(Debug, Clone)]
enum XmlNode {
    Element(XmlElement),
    Raw(Event<'static>),
}

#[derive(Debug, Clone)]
struct XmlElement {
    start: BytesStart<'static>,
    end: Option<BytesEnd<'static>>,
    attributes: Vec<(String, String)>,
    children: Vec<XmlNode>,
}

impl XmlElement {
    fn name(&self) -> &[u8] {
        self.start.name().into_inner()
    }

    fn is(&self, name: &str) -> bool {
        self.name() == name.as_bytes()
    }

    fn attribute(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find_map(|(key, value)| (key == name).then_some(value.as_str()))
    }

    fn direct_element(&self, name: &str) -> Option<&XmlElement> {
        let mut matches = self.children.iter().filter_map(|node| match node {
            XmlNode::Element(element) if element.is(name) => Some(element),
            _ => None,
        });
        let first = matches.next()?;
        matches.next().is_none().then_some(first)
    }

    fn direct_element_mut(&mut self, name: &str) -> Option<&mut XmlElement> {
        let indexes = self
            .children
            .iter()
            .enumerate()
            .filter_map(|(index, node)| match node {
                XmlNode::Element(element) if element.is(name) => Some(index),
                _ => None,
            })
            .collect::<Vec<_>>();
        if indexes.len() != 1 {
            return None;
        }
        match &mut self.children[indexes[0]] {
            XmlNode::Element(element) => Some(element),
            XmlNode::Raw(_) => None,
        }
    }

    fn direct_elements(&self, name: &str) -> Vec<&XmlElement> {
        self.children
            .iter()
            .filter_map(|node| match node {
                XmlNode::Element(element) if element.is(name) => Some(element),
                _ => None,
            })
            .collect()
    }

    fn is_empty_element(&self) -> bool {
        self.end.is_none() && self.children.is_empty()
    }
}

#[derive(Debug)]
struct XmlDocument {
    nodes: Vec<XmlNode>,
}

impl XmlDocument {
    fn parse(source: &[u8]) -> AppResult<Self> {
        if source.len() > MAX_XML_BYTES {
            return Err(limit_error(
                "xml",
                source.len() as u64,
                MAX_XML_BYTES as u64,
            ));
        }
        std::str::from_utf8(source)
            .map_err(|_| invalid_word("Only UTF-8 OOXML parts can be normalized"))?;

        let source = strip_utf8_bom(source);
        if source.starts_with(&UTF8_BOM) {
            return Err(invalid_word(
                "OOXML contains non-whitespace data outside the root element",
            ));
        }
        let mut reader = Reader::from_reader(source);
        reader.config_mut().check_end_names = true;
        let mut buffer = Vec::new();
        let mut nodes = Vec::new();
        let mut stack: Vec<XmlElement> = Vec::new();
        let mut events = 0_usize;
        loop {
            let event = reader
                .read_event_into(&mut buffer)
                .map_err(|error| invalid_word(format!("Invalid WordprocessingML XML: {error}")))?;
            events = events
                .checked_add(1)
                .ok_or_else(|| invalid_word("XML event count overflow"))?;
            if events > MAX_XML_EVENTS {
                return Err(limit_error(
                    "xml-events",
                    events as u64,
                    MAX_XML_EVENTS as u64,
                ));
            }
            match event {
                Event::Start(start) => {
                    if stack.len() >= MAX_XML_DEPTH {
                        return Err(limit_error(
                            "xml-depth",
                            (stack.len() + 1) as u64,
                            MAX_XML_DEPTH as u64,
                        ));
                    }
                    let attributes = parse_attributes(&start)?;
                    stack.push(XmlElement {
                        start: start.into_owned(),
                        end: None,
                        attributes,
                        children: Vec::new(),
                    });
                }
                Event::Empty(start) => {
                    let attributes = parse_attributes(&start)?;
                    append_xml_node(
                        &mut nodes,
                        &mut stack,
                        XmlNode::Element(XmlElement {
                            start: start.into_owned(),
                            end: None,
                            attributes,
                            children: Vec::new(),
                        }),
                    );
                }
                Event::End(end) => {
                    let mut element = stack
                        .pop()
                        .ok_or_else(|| invalid_word("Unexpected XML end element"))?;
                    element.end = Some(end.into_owned());
                    append_xml_node(&mut nodes, &mut stack, XmlNode::Element(element));
                }
                Event::DocType(_) => {
                    return Err(invalid_word("DTD declarations are not allowed in OOXML"))
                }
                Event::Eof => break,
                other => append_xml_node(&mut nodes, &mut stack, XmlNode::Raw(other.into_owned())),
            }
            buffer.clear();
        }
        if !stack.is_empty() {
            return Err(invalid_word("Unclosed XML element"));
        }
        let roots = nodes
            .iter()
            .filter(|node| matches!(node, XmlNode::Element(_)))
            .count();
        if roots != 1 {
            return Err(invalid_word(
                "OOXML part must contain exactly one root element",
            ));
        }
        let mut declarations = 0_usize;
        for node in &nodes {
            match node {
                XmlNode::Element(_) => {}
                XmlNode::Raw(Event::Decl(_)) => declarations += 1,
                XmlNode::Raw(Event::Comment(_) | Event::PI(_)) => {}
                XmlNode::Raw(event) if raw_event_is_whitespace(event) => {}
                XmlNode::Raw(_) => {
                    return Err(invalid_word(
                        "OOXML contains non-whitespace data outside the root element",
                    ))
                }
            }
        }
        if declarations > 1 {
            return Err(invalid_word("OOXML contains multiple XML declarations"));
        }
        Ok(Self { nodes })
    }

    fn root(&self) -> &XmlElement {
        self.nodes
            .iter()
            .find_map(|node| match node {
                XmlNode::Element(element) => Some(element),
                XmlNode::Raw(_) => None,
            })
            .expect("XML parser guarantees one root")
    }

    fn visit_elements(&self, visitor: &mut impl FnMut(&XmlElement)) {
        fn visit(nodes: &[XmlNode], visitor: &mut impl FnMut(&XmlElement)) {
            for node in nodes {
                if let XmlNode::Element(element) = node {
                    visitor(element);
                    visit(&element.children, visitor);
                }
            }
        }
        visit(&self.nodes, visitor);
    }

    fn serialize_validated(&self) -> AppResult<ValidatedXml> {
        self.serialize().map(ValidatedXml)
    }

    fn serialize(&self) -> AppResult<Vec<u8>> {
        fn write_node(writer: &mut Writer<Vec<u8>>, node: &XmlNode) -> AppResult<()> {
            match node {
                XmlNode::Raw(event) => writer
                    .write_event(event.borrow())
                    .map_err(|error| invalid_word(format!("Cannot serialize OOXML: {error}")))?,
                XmlNode::Element(element) => {
                    if element.end.is_some() || !element.children.is_empty() {
                        writer
                            .write_event(Event::Start(element.start.borrow()))
                            .map_err(|error| {
                                invalid_word(format!("Cannot serialize OOXML: {error}"))
                            })?;
                        for child in &element.children {
                            write_node(writer, child)?;
                        }
                        let end = element
                            .end
                            .as_ref()
                            .map(BytesEnd::borrow)
                            .unwrap_or_else(|| element.start.to_end());
                        writer.write_event(Event::End(end)).map_err(|error| {
                            invalid_word(format!("Cannot serialize OOXML: {error}"))
                        })?;
                    } else {
                        writer
                            .write_event(Event::Empty(element.start.borrow()))
                            .map_err(|error| {
                                invalid_word(format!("Cannot serialize OOXML: {error}"))
                            })?;
                    }
                }
            }
            Ok(())
        }

        let mut writer = Writer::new(Vec::new());
        for node in &self.nodes {
            write_node(&mut writer, node)?;
        }
        let output = writer.into_inner();
        if output.len() > MAX_XML_BYTES {
            return Err(limit_error(
                "normalized-xml",
                output.len() as u64,
                MAX_XML_BYTES as u64,
            ));
        }
        Ok(output)
    }
}

#[derive(Clone)]
struct TableBorderSources {
    top: XmlElement,
    left: XmlElement,
    bottom: XmlElement,
    right: XmlElement,
    inside_h: XmlElement,
    inside_v: XmlElement,
}

impl TableBorderSources {
    fn get(&self, name: &str) -> &XmlElement {
        match name {
            "top" => &self.top,
            "left" => &self.left,
            "bottom" => &self.bottom,
            "right" => &self.right,
            "insideH" => &self.inside_h,
            "insideV" => &self.inside_v,
            _ => unreachable!("known table border side"),
        }
    }
}

struct VmlImage<'a> {
    relationship_id: &'a str,
    width_emu: u64,
    height_emu: u64,
    description: &'a str,
}

fn valid_xml_char(character: char) -> bool {
    matches!(character, '\u{9}' | '\u{A}' | '\u{D}')
        || ('\u{20}'..='\u{D7FF}').contains(&character)
        || ('\u{E000}'..='\u{FFFD}').contains(&character)
        || ('\u{10000}'..='\u{10FFFF}').contains(&character)
}

fn invalid_word(message: impl Into<String>) -> AppError {
    AppError::new(crate::error::codes::INVALID_DOCUMENT, message)
}

fn zip_error(error: impl std::fmt::Display) -> AppError {
    invalid_word(format!("Invalid DOCX ZIP package: {error}"))
}

fn limit_error(stage: &str, actual: u64, limit: u64) -> AppError {
    AppError::new(
        crate::error::codes::DOCUMENT_PROCESSING_LIMIT,
        "DOCX processing limit exceeded",
    )
    .with_details(serde_json::json!({
        "stage": stage,
        "actual": actual,
        "limit": limit,
    }))
}

#[cfg(test)]
mod tests;
