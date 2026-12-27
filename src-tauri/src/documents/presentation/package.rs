use super::*;

const MAX_INITIAL_INFLATE_CAPACITY: u64 = 64 * 1024;

thread_local! {
    static PACKAGE_ACTIVE_BYTES: RefCell<HashMap<usize, u64>> = RefCell::new(HashMap::new());
}

impl Drop for OriginalEntry {
    fn drop(&mut self) {
        if self.name.capacity() > 0 {
            let cache_key = self.name.as_ptr() as usize;
            let _ = PACKAGE_ACTIVE_BYTES.try_with(|cache| {
                let mut cache = cache.borrow_mut();
                if !cache.is_empty() {
                    cache.remove(&cache_key);
                }
            });
        }
    }
}

impl<'a> Package<'a> {
    /// Opens a PPTX ZIP package using lazy per-entry inflation.
    ///
    /// Security tradeoff: `Package::open` validates ZIP directory headers,
    /// encryption flags, forward-slash naming, path traversal, case-insensitive
    /// entry uniqueness, per-part `MAX_PART_BYTES`, and cumulative declared
    /// `MAX_EXPANDED_BYTES` upfront via `by_index_raw`. CRC and full inflate
    /// verification occur lazily when a part is accessed via `part()` /
    /// `optional_part()`, while untouched entries are raw-copied verbatim by
    /// `Package::finish`.
    pub(super) fn open(source: &'a [u8]) -> AppResult<Self> {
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
        let mut declared_total = 0_u64;
        let mut original = BTreeMap::new();
        for index in 0..archive.len() {
            let file = archive.by_index_raw(index).map_err(zip_error)?;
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
            let folded = name.to_ascii_lowercase();
            if original.contains_key(&folded) {
                return Err(invalid_presentation(format!("Duplicate ZIP part: {name}")));
            }
            let declared_size = file.size();
            if declared_size > MAX_PART_BYTES {
                return Err(invalid_presentation(format!(
                    "ZIP part exceeds the 64 MiB limit: {name}"
                )));
            }
            declared_total = declared_total
                .checked_add(declared_size)
                .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
            if declared_total > MAX_EXPANDED_BYTES {
                return Err(invalid_presentation(
                    "Expanded presentation exceeds the 256 MiB limit",
                ));
            }
            original.insert(
                folded,
                OriginalEntry {
                    name,
                    index,
                    declared_size,
                    bytes: OnceCell::new(),
                },
            );
        }
        let mut package = Self {
            source,
            archive: RefCell::new(Some(archive)),
            inflated_bytes: Cell::new(0),
            presentation_part: PRESENTATION_PART.to_owned(),
            presentation_rels_part: PRESENTATION_RELS_PART.to_owned(),
            original,
            replacements: BTreeMap::new(),
            additions: BTreeMap::new(),
            removals: HashSet::new(),
        };
        let (presentation_part, presentation_rels_part) =
            resolve_root_presentation_parts(&package)?;
        package.presentation_part = presentation_part;
        package.presentation_rels_part = presentation_rels_part;
        for required in [
            CONTENT_TYPES_PART,
            package.presentation_part.as_str(),
            package.presentation_rels_part.as_str(),
        ] {
            if !package
                .original
                .contains_key(&required.to_ascii_lowercase())
            {
                return Err(invalid_presentation(format!(
                    "Required OOXML part is missing: {required}"
                )));
            }
        }
        Ok(package)
    }

    pub(super) fn presentation_part(&self) -> &str {
        &self.presentation_part
    }

    pub(super) fn presentation_rels_part(&self) -> &str {
        &self.presentation_rels_part
    }

    fn load_original<'s>(&'s self, entry: &'s OriginalEntry) -> AppResult<&'s [u8]> {
        if let Some(bytes) = entry.bytes.get() {
            return Ok(bytes.as_slice());
        }
        let mut archive_guard = self.archive.borrow_mut();
        let archive = archive_guard.as_mut().ok_or_else(|| {
            invalid_presentation(format!("OOXML part archive is unavailable: {}", entry.name))
        })?;
        let mut file = archive.by_index(entry.index).map_err(zip_error)?;
        let initial_capacity =
            usize::try_from(entry.declared_size.min(MAX_INITIAL_INFLATE_CAPACITY))
                .unwrap_or(MAX_INITIAL_INFLATE_CAPACITY as usize);
        let mut bytes = Vec::with_capacity(initial_capacity);
        (&mut file)
            .take(MAX_PART_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| {
                invalid_presentation(format!("Cannot read ZIP part {}: {error}", entry.name))
            })?;
        if bytes.len() as u64 > MAX_PART_BYTES {
            return Err(invalid_presentation(format!(
                "ZIP part exceeds the 64 MiB limit while expanding: {}",
                entry.name
            )));
        }
        if bytes.len() as u64 != entry.declared_size {
            return Err(invalid_presentation(format!(
                "Expanded size does not match ZIP metadata for part: {}",
                entry.name
            )));
        }
        let new_total = self
            .inflated_bytes
            .get()
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
        if new_total > MAX_EXPANDED_BYTES {
            return Err(invalid_presentation(
                "Expanded presentation exceeds the 256 MiB limit",
            ));
        }
        self.inflated_bytes.set(new_total);
        Ok(entry.bytes.get_or_init(|| bytes).as_slice())
    }

    pub(super) fn part(&self, name: &str) -> AppResult<&[u8]> {
        let key = name.to_ascii_lowercase();
        if self.removals.contains(&key) {
            return Err(invalid_presentation(format!(
                "OOXML part was removed: {name}"
            )));
        }
        if let Some(bytes) = self.replacements.get(&key) {
            return Ok(bytes.as_slice());
        }
        if let Some((_, bytes)) = self.additions.get(&key) {
            return Ok(bytes.as_slice());
        }
        if let Some(entry) = self.original.get(&key) {
            return self.load_original(entry);
        }
        Err(invalid_presentation(format!(
            "OOXML part is missing: {name}"
        )))
    }

    pub(super) fn optional_part(&self, name: &str) -> AppResult<Option<&[u8]>> {
        let key = name.to_ascii_lowercase();
        if self.removals.contains(&key) {
            return Ok(None);
        }
        if let Some(bytes) = self.replacements.get(&key) {
            return Ok(Some(bytes.as_slice()));
        }
        if let Some((_, bytes)) = self.additions.get(&key) {
            return Ok(Some(bytes.as_slice()));
        }
        if let Some(entry) = self.original.get(&key) {
            return self.load_original(entry).map(Some);
        }
        Ok(None)
    }

    pub(super) fn contains(&self, name: &str) -> bool {
        let key = name.to_ascii_lowercase();
        !self.removals.contains(&key)
            && (self.replacements.contains_key(&key)
                || self.additions.contains_key(&key)
                || self.original.contains_key(&key))
    }

    pub(super) fn contains_ignore_ascii_case(&self, name: &str) -> bool {
        self.contains(name)
    }

    pub(super) fn active_names(&self) -> impl Iterator<Item = &str> {
        let removals = &self.removals;
        self.original
            .iter()
            .filter(move |(key, _)| !removals.contains(key.as_str()))
            .map(|(_, entry)| entry.name.as_str())
            .chain(
                self.additions
                    .iter()
                    .filter(move |(key, _)| !removals.contains(key.as_str()))
                    .map(|(_, (name, _))| name.as_str()),
            )
    }

    fn budget_cache_key(&self) -> Option<usize> {
        self.original
            .values()
            .next()
            .and_then(|entry| (entry.name.capacity() > 0).then_some(entry.name.as_ptr() as usize))
    }

    fn active_part_len_by_key(&self, key: &str) -> Option<u64> {
        if self.removals.contains(key) {
            return None;
        }
        if let Some(bytes) = self.replacements.get(key) {
            return Some(bytes.len() as u64);
        }
        if let Some((_, bytes)) = self.additions.get(key) {
            return Some(bytes.len() as u64);
        }
        self.original.get(key).map(|entry| {
            entry
                .bytes
                .get()
                .map_or(entry.declared_size, |bytes| bytes.len() as u64)
        })
    }

    fn compute_active_bytes(&self) -> AppResult<u64> {
        let mut total = 0_u64;
        for (key, entry) in &self.original {
            if self.removals.contains(key) {
                continue;
            }
            let size = if let Some(bytes) = self.replacements.get(key) {
                bytes.len() as u64
            } else {
                entry
                    .bytes
                    .get()
                    .map_or(entry.declared_size, |bytes| bytes.len() as u64)
            };
            total = total
                .checked_add(size)
                .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
        }
        for (key, (_, bytes)) in &self.additions {
            if self.removals.contains(key) {
                continue;
            }
            total = total
                .checked_add(bytes.len() as u64)
                .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
        }
        Ok(total)
    }

    fn active_bytes_cached(&self) -> AppResult<u64> {
        let Some(cache_key) = self.budget_cache_key() else {
            return self.compute_active_bytes();
        };
        if let Some(total) =
            PACKAGE_ACTIVE_BYTES.with(|cache| cache.borrow().get(&cache_key).copied())
        {
            return Ok(total);
        }
        let total = self.compute_active_bytes()?;
        PACKAGE_ACTIVE_BYTES.with(|cache| {
            cache.borrow_mut().insert(cache_key, total);
        });
        Ok(total)
    }

    fn update_cached_active_bytes(&self, old_len: Option<u64>, new_len: Option<u64>) {
        let Some(cache_key) = self.budget_cache_key() else {
            return;
        };
        PACKAGE_ACTIVE_BYTES.with(|cache| {
            let mut cache = cache.borrow_mut();
            let Some(total) = cache.get_mut(&cache_key) else {
                return;
            };
            let updated = total
                .checked_sub(old_len.unwrap_or(0))
                .and_then(|value| value.checked_add(new_len.unwrap_or(0)));
            match updated {
                Some(value) => *total = value,
                None => {
                    cache.remove(&cache_key);
                }
            }
        });
    }

    pub(super) fn set_part(&mut self, name: String, data: Vec<u8>) {
        let key = name.to_ascii_lowercase();
        let old_len = self.active_part_len_by_key(&key);
        let new_len = data.len() as u64;
        self.removals.remove(&key);
        if self.original.contains_key(&key) {
            self.additions.remove(&key);
            self.replacements.insert(key, data);
        } else {
            self.additions.insert(key, (name, data));
        }
        self.update_cached_active_bytes(old_len, Some(new_len));
    }

    pub(super) fn check_part_budget(&self, name: &str, data_len: u64) -> AppResult<()> {
        self.check_part_budget_with_limits(
            name,
            data_len,
            MAX_ENTRIES,
            MAX_PART_BYTES,
            MAX_EXPANDED_BYTES,
        )
    }

    fn check_part_budget_with_limits(
        &self,
        name: &str,
        data_len: u64,
        max_entries: usize,
        max_part_bytes: u64,
        max_expanded_bytes: u64,
    ) -> AppResult<()> {
        validate_part_name(name)?;
        if data_len > max_part_bytes {
            return Err(invalid_presentation(format!(
                "Edited ZIP part exceeds the {max_part_bytes}-byte limit: {name}"
            )));
        }
        let active_count = self
            .original
            .len()
            .checked_sub(self.removals.len())
            .and_then(|count| count.checked_add(self.additions.len()))
            .ok_or_else(|| invalid_presentation("ZIP entry count overflow"))?;
        let key = name.to_ascii_lowercase();
        let total_active_bytes = self.active_bytes_cached()?;
        let (replacing_existing, base_bytes) = match self.active_part_len_by_key(&key) {
            Some(existing_len) => (
                true,
                total_active_bytes
                    .checked_sub(existing_len)
                    .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?,
            ),
            None => (false, total_active_bytes),
        };
        let projected_count = if replacing_existing {
            active_count
        } else {
            active_count
                .checked_add(1)
                .ok_or_else(|| invalid_presentation("ZIP entry count overflow"))?
        };
        if projected_count > max_entries {
            return Err(invalid_presentation(format!(
                "Edited presentation contains more than {max_entries} ZIP entries"
            )));
        }
        let projected_bytes = base_bytes
            .checked_add(data_len)
            .ok_or_else(|| invalid_presentation("Expanded ZIP size overflow"))?;
        if projected_bytes > max_expanded_bytes {
            return Err(invalid_presentation(format!(
                "Edited presentation exceeds the {max_expanded_bytes}-byte expanded limit"
            )));
        }
        Ok(())
    }

    pub(super) fn try_set_part(&mut self, name: String, data: Vec<u8>) -> AppResult<()> {
        self.check_part_budget(&name, data.len() as u64)?;
        self.set_part(name, data);
        Ok(())
    }

    pub(super) fn remove_part(&mut self, name: &str) {
        let key = name.to_ascii_lowercase();
        let old_len = self.active_part_len_by_key(&key);
        self.replacements.remove(&key);
        self.additions.remove(&key);
        if self.original.contains_key(&key) {
            self.removals.insert(key);
        }
        self.update_cached_active_bytes(old_len, None);
    }

    pub(super) fn part_len(&self, name: &str) -> AppResult<u64> {
        let key = name.to_ascii_lowercase();
        if self.removals.contains(&key) {
            return Err(invalid_presentation(format!(
                "OOXML part was removed: {name}"
            )));
        }
        if let Some(bytes) = self.replacements.get(&key) {
            return Ok(bytes.len() as u64);
        }
        if let Some((_, bytes)) = self.additions.get(&key) {
            return Ok(bytes.len() as u64);
        }
        if let Some(entry) = self.original.get(&key) {
            return Ok(entry
                .bytes
                .get()
                .map_or(entry.declared_size, |bytes| bytes.len() as u64));
        }
        Err(invalid_presentation(format!(
            "OOXML part is missing: {name}"
        )))
    }

    pub(super) fn finish(mut self) -> AppResult<Vec<u8>> {
        self.validate_active_limits(MAX_ENTRIES, MAX_PART_BYTES, MAX_EXPANDED_BYTES)?;

        let mut source = match self.archive.into_inner() {
            Some(archive) => archive,
            None => ZipArchive::new(Cursor::new(self.source)).map_err(zip_error)?,
        };
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer.set_raw_comment(source.comment().to_vec().into_boxed_slice());
        for index in 0..source.len() {
            let file = source.by_index_raw(index).map_err(zip_error)?;
            let name = file.name().to_owned();
            let key = name.to_ascii_lowercase();
            if self.removals.contains(&key) {
                continue;
            }
            if let Some(data) = self.replacements.remove(&key) {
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
        for (_, (name, data)) in self.additions {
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

    pub(super) fn validate_active_limits(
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
            let size = self.part_len(name)?;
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

    #[cfg(test)]
    pub(super) fn from_test_parts(parts: impl IntoIterator<Item = (String, Vec<u8>)>) -> Self {
        let mut original = BTreeMap::new();
        let mut inflated = 0_u64;
        for (index, (name, data)) in parts.into_iter().enumerate() {
            let declared_size = data.len() as u64;
            inflated += declared_size;
            let cell = OnceCell::new();
            let _ = cell.set(data);
            original.insert(
                name.to_ascii_lowercase(),
                OriginalEntry {
                    name,
                    index,
                    declared_size,
                    bytes: cell,
                },
            );
        }
        Self {
            source: &[],
            archive: RefCell::new(None),
            inflated_bytes: Cell::new(inflated),
            presentation_part: PRESENTATION_PART.to_owned(),
            presentation_rels_part: PRESENTATION_RELS_PART.to_owned(),
            original,
            replacements: BTreeMap::new(),
            additions: BTreeMap::new(),
            removals: HashSet::new(),
        }
    }

    #[cfg(test)]
    pub(super) fn is_inflated(&self, name: &str) -> bool {
        self.original
            .get(&name.to_ascii_lowercase())
            .is_some_and(|entry| entry.bytes.get().is_some())
    }
}

fn resolve_root_presentation_parts(package: &Package<'_>) -> AppResult<(String, String)> {
    let Some(rels_xml) = package.optional_part(PACKAGE_RELS_PART)? else {
        return Ok((
            PRESENTATION_PART.to_owned(),
            PRESENTATION_RELS_PART.to_owned(),
        ));
    };
    let relationships = parse_relationships(rels_xml)?;
    let mut office_document = None;
    for relationship in relationships {
        if !is_office_document_relationship(&relationship.relationship_type) {
            continue;
        }
        if office_document.is_some() {
            return Err(invalid_presentation(
                "Duplicate officeDocument relationship in package relationships",
            ));
        }
        if !is_internal_target_mode(relationship.target_mode.as_deref())? {
            return Err(invalid_presentation(format!(
                "Invalid officeDocument relationship: {}",
                relationship.id
            )));
        }
        office_document = Some(resolve_relationship_target("", &relationship.target)?);
    }
    let presentation_part = office_document.ok_or_else(|| {
        invalid_presentation("Package relationships is missing an officeDocument relationship")
    })?;
    let presentation_rels_part = relationships_part_name(&presentation_part);
    Ok((presentation_part, presentation_rels_part))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, bytes) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn minimal_slide_xml(title: &str) -> Vec<u8> {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="{DRAWING_NS}" xmlns:r="{OFFICE_RELATIONSHIPS_NS}" xmlns:p="{PRESENTATION_NS}">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>"#
        )
        .into_bytes()
    }

    fn valid_test_png() -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, 1, 1);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[255, 0, 0, 255]).unwrap();
        }
        out
    }

    fn base_presentation_xml() -> &'static [u8] {
        br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>"#
    }

    fn base_presentation_rels_xml() -> &'static [u8] {
        br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>"#
    }

    #[test]
    fn case_varied_package_and_content_types_lookups_succeed() {
        let content_types = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>"#;
        let slide_xml = minimal_slide_xml("Hello");
        let zip_bytes = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("ppt/presentation.xml", base_presentation_xml()),
            (
                "ppt/_rels/presentation.xml.rels",
                base_presentation_rels_xml(),
            ),
            ("ppt/slides/slide1.xml", &slide_xml),
        ]);

        let mut package = Package::open(&zip_bytes).unwrap();
        assert_eq!(package.part("PPT/Slides/Slide1.XML").unwrap(), slide_xml);
        assert_eq!(
            package.optional_part("PPT/SLIDES/SLIDE1.XML").unwrap(),
            Some(slide_xml.as_slice())
        );

        let parsed_types =
            parse_content_types(package.part("[content_types].xml").unwrap()).unwrap();
        assert_eq!(
            parsed_types.for_part("/PPT/SLIDES/SLIDE1.XML"),
            Some(SLIDE_CONTENT_TYPE)
        );
        assert_eq!(
            parsed_types.for_part("PPT/SLIDES/SLIDE1.XML"),
            Some(SLIDE_CONTENT_TYPE)
        );

        let updated_slide = minimal_slide_xml("Updated");
        package.set_part("PPT/Slides/Slide1.XML".to_owned(), updated_slide.clone());
        let saved = package.finish().unwrap();

        let mut archive = ZipArchive::new(Cursor::new(&saved)).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_owned())
            .collect();
        // Canonical entry name is preserved without creating a duplicate.
        assert_eq!(
            names
                .iter()
                .filter(|n| n.eq_ignore_ascii_case("ppt/slides/slide1.xml"))
                .count(),
            1
        );
        assert!(names.contains(&"ppt/slides/slide1.xml".to_owned()));
        let mut read_back = Vec::new();
        archive
            .by_name("ppt/slides/slide1.xml")
            .unwrap()
            .read_to_end(&mut read_back)
            .unwrap();
        assert_eq!(read_back, updated_slide);
    }

    #[test]
    fn case_mismatch_metafile_replacement_rewrites_rel_and_preserves_image() {
        let content_types = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/media/image2.EMF" ContentType="image/x-emf"/>
</Types>"#;
        let slide_rels = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.emf"/>
</Relationships>"#;
        let slide_xml = minimal_slide_xml("Metafile Slide");
        let zip_bytes = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("ppt/presentation.xml", base_presentation_xml()),
            (
                "ppt/_rels/presentation.xml.rels",
                base_presentation_rels_xml(),
            ),
            ("ppt/slides/slide1.xml", &slide_xml),
            ("ppt/slides/_rels/slide1.xml.rels", slide_rels),
            ("ppt/media/image2.EMF", b"fake-emf-payload"),
        ]);

        let extracted = extract_legacy_presentation_metafiles(&zip_bytes).unwrap();
        assert_eq!(extracted.len(), 1);
        assert_eq!(extracted[0].package_path, "ppt/media/image2.EMF");

        let png_bytes = valid_test_png();
        let converted = BTreeMap::from([("ppt/media/image2.EMF".to_owned(), png_bytes.clone())]);
        let (output, count) =
            replace_legacy_presentation_metafiles(&zip_bytes, &converted).unwrap();
        assert_eq!(count, 1);

        let reopened = Package::open(&output).unwrap();
        assert!(!reopened.contains("ppt/media/image2.EMF"));
        assert!(!reopened.contains("ppt/media/image2.emf"));
        assert_eq!(reopened.part("ppt/media/image2.png").unwrap(), png_bytes);

        let rewritten_rels =
            parse_relationships(reopened.part("ppt/slides/_rels/slide1.xml.rels").unwrap())
                .unwrap();
        assert_eq!(rewritten_rels.len(), 1);
        assert_eq!(rewritten_rels[0].id, "rIdImage");
        assert_eq!(rewritten_rels[0].target, "../media/image2.png");

        let rewritten_types =
            parse_content_types(reopened.part("[Content_Types].xml").unwrap()).unwrap();
        assert_eq!(rewritten_types.for_part("ppt/media/image2.EMF"), None);
        assert_eq!(
            rewritten_types.for_part("/PPT/MEDIA/IMAGE2.PNG"),
            Some("image/png")
        );
    }

    #[test]
    fn lazy_inflation_never_inflates_untouched_media_during_slide_edit() {
        let content_types = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="bin" ContentType="application/octet-stream"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>"#;
        let slide_xml = minimal_slide_xml("Before");
        let large_media = vec![0xA5_u8; 2 * 1024 * 1024];
        let zip_bytes = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("ppt/presentation.xml", base_presentation_xml()),
            (
                "ppt/_rels/presentation.xml.rels",
                base_presentation_rels_xml(),
            ),
            ("ppt/slides/slide1.xml", &slide_xml),
            ("ppt/media/large_video.bin", &large_media),
        ]);

        let mut package = Package::open(&zip_bytes).unwrap();
        assert!(!package.is_inflated("ppt/media/large_video.bin"));
        assert!(!package.is_inflated("ppt/slides/slide1.xml"));

        let order = slide_order(&package).unwrap();
        assert_eq!(order, vec!["ppt/slides/slide1.xml"]);
        assert!(!package.is_inflated("ppt/slides/slide1.xml"));
        assert!(!package.is_inflated("ppt/media/large_video.bin"));

        let edited = update_slide_text(package.part(&order[0]).unwrap(), "After", "").unwrap();
        assert!(package.is_inflated("ppt/slides/slide1.xml"));
        package.set_part(order[0].clone(), edited);
        package
            .validate_active_limits(MAX_ENTRIES, MAX_PART_BYTES, MAX_EXPANDED_BYTES)
            .unwrap();
        assert!(
            !package.is_inflated("ppt/media/large_video.bin"),
            "untouched media entry must remain un-inflated through edit and validation"
        );

        let saved = package.finish().unwrap();
        let reopened = Package::open(&saved).unwrap();
        assert_eq!(
            reopened.part("ppt/media/large_video.bin").unwrap(),
            large_media
        );
        assert_eq!(
            inspect_slide(&reopened, "ppt/slides/slide1.xml")
                .unwrap()
                .title,
            "After"
        );
    }

    #[test]
    fn forged_declared_size_fails_cleanly_without_oversized_allocation() {
        let content_types = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="bin" ContentType="application/octet-stream"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
</Types>"#;
        let payload = b"0123456789";
        let mut zip_bytes = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("ppt/presentation.xml", base_presentation_xml()),
            (
                "ppt/_rels/presentation.xml.rels",
                base_presentation_rels_xml(),
            ),
            ("ppt/media/forged.bin", payload),
        ]);

        // Forge uncompressed_size to 60 MiB (under MAX_PART_BYTES = 64 MiB) in both
        // the Local File Header (offset +22) and Central Directory File Header (offset +24).
        let target_name = b"ppt/media/forged.bin";
        let forged_size: u32 = 60 * 1024 * 1024;
        let forged_le = forged_size.to_le_bytes();
        let mut patched_lfh = 0_usize;
        let mut patched_cdfh = 0_usize;
        for i in 0..zip_bytes.len().saturating_sub(46 + target_name.len()) {
            if &zip_bytes[i..i + 4] == b"PK\x03\x04"
                && zip_bytes.get(i + 30..i + 30 + target_name.len()) == Some(target_name)
            {
                zip_bytes[i + 22..i + 26].copy_from_slice(&forged_le);
                patched_lfh += 1;
            } else if &zip_bytes[i..i + 4] == b"PK\x01\x02"
                && zip_bytes.get(i + 46..i + 46 + target_name.len()) == Some(target_name)
            {
                zip_bytes[i + 24..i + 28].copy_from_slice(&forged_le);
                patched_cdfh += 1;
            }
        }
        assert_eq!(patched_lfh, 1);
        assert_eq!(patched_cdfh, 1);

        let package = Package::open(&zip_bytes).unwrap();
        let entry = package.original.get("ppt/media/forged.bin").unwrap();
        assert_eq!(entry.declared_size, u64::from(forged_size));
        assert!(entry.bytes.get().is_none());

        let err = package.part("ppt/media/forged.bin").unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert!(entry.bytes.get().is_none());

        let opt_err = package.optional_part("ppt/media/forged.bin").unwrap_err();
        assert_eq!(opt_err.code, "invalid-presentation");
        assert_eq!(
            package.optional_part("ppt/media/missing.bin").unwrap(),
            None
        );
    }

    fn package_with_declared_sizes(entries: Vec<(&str, u64)>) -> Package<'static> {
        let mut original = BTreeMap::new();
        for (index, (name, declared_size)) in entries.into_iter().enumerate() {
            original.insert(
                name.to_ascii_lowercase(),
                OriginalEntry {
                    name: name.to_owned(),
                    index,
                    declared_size,
                    bytes: OnceCell::new(),
                },
            );
        }
        Package {
            source: &[],
            archive: RefCell::new(None),
            inflated_bytes: Cell::new(0),
            presentation_part: PRESENTATION_PART.to_owned(),
            presentation_rels_part: PRESENTATION_RELS_PART.to_owned(),
            original,
            replacements: BTreeMap::new(),
            additions: BTreeMap::new(),
            removals: HashSet::new(),
        }
    }

    #[test]
    fn check_part_budget_and_try_set_part_enforce_part_and_expanded_limits() {
        let mut package = package_with_declared_sizes(vec![
            ("ppt/media/chunk1.bin", MAX_PART_BYTES),
            ("ppt/media/chunk2.bin", MAX_PART_BYTES),
            ("ppt/media/chunk3.bin", MAX_PART_BYTES),
            ("ppt/media/chunk4.bin", MAX_PART_BYTES - 16),
        ]);

        // Rejects a single part larger than MAX_PART_BYTES.
        let part_err = package
            .check_part_budget("ppt/media/oversized.bin", MAX_PART_BYTES + 1)
            .unwrap_err();
        assert_eq!(part_err.code, "invalid-presentation");

        // Rejects a new part that pushes active expanded bytes past MAX_EXPANDED_BYTES.
        let expanded_err = package
            .try_set_part("ppt/media/overflow.bin".to_owned(), vec![0_u8; 17])
            .unwrap_err();
        assert_eq!(expanded_err.code, "invalid-presentation");
        assert!(!package.contains("ppt/media/overflow.bin"));
        assert!(package.additions.is_empty());

        // Replacing an existing part subtracts its active byte length before adding the new size,
        // so in-place edits near 256 MiB succeed without false positives.
        package
            .check_part_budget("ppt/media/chunk4.bin", MAX_PART_BYTES)
            .unwrap();
        package
            .try_set_part("ppt/media/chunk4.bin".to_owned(), vec![1_u8; 32])
            .unwrap();
        assert_eq!(package.part_len("ppt/media/chunk4.bin").unwrap(), 32);

        // Untouched original entries must remain un-inflated.
        assert!(!package.is_inflated("ppt/media/chunk1.bin"));
        assert!(!package.is_inflated("ppt/media/chunk2.bin"));
        assert!(!package.is_inflated("ppt/media/chunk3.bin"));
    }

    #[test]
    fn check_part_budget_and_try_set_part_enforce_max_entries() {
        let parts = (0..MAX_ENTRIES).map(|i| (format!("ppt/media/item{i}.bin"), Vec::new()));
        let mut package = Package::from_test_parts(parts);

        // Adding one more entry past MAX_ENTRIES is rejected immediately.
        let err = package
            .try_set_part("ppt/media/extra.bin".to_owned(), b"x".to_vec())
            .unwrap_err();
        assert_eq!(err.code, "invalid-presentation");
        assert!(!package.contains("ppt/media/extra.bin"));
        assert!(package.additions.is_empty());

        // Replacing an existing entry at MAX_ENTRIES does not increase entry count and succeeds.
        package
            .try_set_part("ppt/media/item0.bin".to_owned(), b"updated".to_vec())
            .unwrap();
        assert_eq!(package.part("ppt/media/item0.bin").unwrap(), b"updated");
    }

    #[test]
    fn resolves_custom_office_document_root_for_transitional_and_strict_packages() {
        for (
            office_doc_rel,
            target,
            expected_root,
            expected_rels,
            slide_rel_target,
            expected_slide,
        ) in [
            (
                OFFICE_DOCUMENT_RELATIONSHIP_TYPE,
                "custom/deck.xml",
                "custom/deck.xml",
                "custom/_rels/deck.xml.rels",
                "slides/slide1.xml",
                "custom/slides/slide1.xml",
            ),
            (
                STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE,
                "/custom/nested/deck.xml",
                "custom/nested/deck.xml",
                "custom/nested/_rels/deck.xml.rels",
                "../slides/slide1.xml",
                "custom/slides/slide1.xml",
            ),
            (
                STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE,
                "deck.xml",
                "deck.xml",
                "_rels/deck.xml.rels",
                "slides/slide1.xml",
                "slides/slide1.xml",
            ),
        ] {
            let content_types = format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="{PACKAGE_CONTENT_TYPES_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/{expected_root}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/{expected_slide}" ContentType="{SLIDE_CONTENT_TYPE}"/>
</Types>"#
            );
            let pkg_rels = format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}">
  <Relationship Id="rId1" Type="{office_doc_rel}" Target="{target}"/>
</Relationships>"#
            );
            let pres_rels = format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}">
  <Relationship Id="rId1" Type="{STRICT_SLIDE_RELATIONSHIP_TYPE}" Target="{slide_rel_target}"/>
</Relationships>"#
            );
            let slide_xml = minimal_slide_xml("Custom Root");
            let zip_bytes = build_zip(&[
                ("[Content_Types].xml", content_types.as_bytes()),
                ("_rels/.rels", pkg_rels.as_bytes()),
                (expected_root, base_presentation_xml()),
                (expected_rels, pres_rels.as_bytes()),
                (expected_slide, &slide_xml),
            ]);

            let package = Package::open(&zip_bytes).unwrap();
            assert_eq!(package.presentation_part(), expected_root);
            assert_eq!(package.presentation_rels_part(), expected_rels);
            let slides = slide_order(&package).unwrap();
            assert_eq!(slides, vec![expected_slide.to_owned()]);
        }
    }

    #[test]
    fn rejects_external_traversal_missing_and_duplicate_office_document_targets() {
        let content_types = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
</Types>"#;

        let cases = [
            format!(
                r#"<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="{OFFICE_DOCUMENT_RELATIONSHIP_TYPE}" Target="https://example.com/presentation.xml" TargetMode="External"/></Relationships>"#
            ),
            format!(
                r#"<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}" Target="../outside.xml"/></Relationships>"#
            ),
            format!(
                r#"<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>"#
            ),
            format!(
                r#"<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="{OFFICE_DOCUMENT_RELATIONSHIP_TYPE}" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}" Target="ppt/presentation.xml"/></Relationships>"#
            ),
        ];

        for pkg_rels in cases {
            let zip_bytes = build_zip(&[
                ("[Content_Types].xml", content_types),
                ("_rels/.rels", pkg_rels.as_bytes()),
                ("ppt/presentation.xml", base_presentation_xml()),
                (
                    "ppt/_rels/presentation.xml.rels",
                    base_presentation_rels_xml(),
                ),
            ]);
            let err = Package::open(&zip_bytes)
                .err()
                .expect("expected invalid-presentation error");
            assert_eq!(err.code, "invalid-presentation");
        }
    }

    #[test]
    fn mixed_case_archive_entries_open_extract_wmf_and_preserve_duplicate_detection() {
        let content_types = br#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="wmf" ContentType="image/x-wmf"/>
</Types>"#;
        let pkg_rels = format!(
            r#"<Relationships xmlns="{PACKAGE_RELATIONSHIPS_NS}"><Relationship Id="rId1" Type="{STRICT_OFFICE_DOCUMENT_RELATIONSHIP_TYPE}" Target="PPT/Presentation.xml"/></Relationships>"#
        );
        let slide_xml = minimal_slide_xml("Mixed Case");
        let zip_bytes = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("_RELS/.RELS", pkg_rels.as_bytes()),
            ("PPT/Presentation.xml", base_presentation_xml()),
            (
                "PPT/_rels/Presentation.xml.rels",
                base_presentation_rels_xml(),
            ),
            ("PPT/Slides/Slide1.xml", &slide_xml),
            ("PPT/Media/Diagram.WMF", b"fake-wmf-payload"),
        ]);

        let package = Package::open(&zip_bytes).unwrap();
        assert_eq!(package.presentation_part(), "PPT/Presentation.xml");
        assert_eq!(
            package.presentation_rels_part(),
            "PPT/_rels/Presentation.xml.rels"
        );
        assert_eq!(
            slide_order(&package).unwrap(),
            vec!["PPT/slides/slide1.xml"]
        );

        let extracted = extract_legacy_presentation_metafiles(&zip_bytes).unwrap();
        assert_eq!(extracted.len(), 1);
        assert_eq!(extracted[0].package_path, "PPT/Media/Diagram.WMF");

        let duplicate_zip = build_zip(&[
            ("[Content_Types].xml", content_types),
            ("ppt/presentation.xml", base_presentation_xml()),
            (
                "ppt/_rels/presentation.xml.rels",
                base_presentation_rels_xml(),
            ),
            ("ppt/slides/slide1.xml", &slide_xml),
            ("PPT/Slides/Slide1.xml", &slide_xml),
        ]);
        let err = Package::open(&duplicate_zip)
            .err()
            .expect("expected duplicate entry error");
        assert_eq!(err.code, "invalid-presentation");
        assert!(err.message.contains("Duplicate ZIP part"));
    }

    #[test]
    fn incremental_budget_tracks_set_replace_remove_move_and_limit_enforcement() {
        let mut package = package_with_declared_sizes(vec![
            ("ppt/media/orig1.bin", 100),
            ("ppt/media/orig2.bin", 200),
        ]);

        // Initial total = 300; budget limit 350 allows +50, rejects +51.
        package
            .check_part_budget_with_limits("ppt/media/new1.bin", 50, 10, 1_000, 350)
            .unwrap();
        let err = package
            .check_part_budget_with_limits("ppt/media/new1.bin", 51, 10, 1_000, 350)
            .unwrap_err();
        assert_eq!(err.code, "invalid-presentation");

        // Add new1 (40 bytes) -> total 340, count 3.
        package
            .try_set_part("ppt/media/new1.bin".to_owned(), vec![1_u8; 40])
            .unwrap();
        package
            .check_part_budget_with_limits("ppt/media/new2.bin", 10, 10, 1_000, 350)
            .unwrap();
        assert!(package
            .check_part_budget_with_limits("ppt/media/new2.bin", 11, 10, 1_000, 350)
            .is_err());

        // Move Package by value and verify budget tracking remains exact.
        let mut moved = package;

        // Replace original part case-insensitively (100 -> 60) -> total 300, count 3.
        moved
            .try_set_part("PPT/MEDIA/ORIG1.BIN".to_owned(), vec![2_u8; 60])
            .unwrap();
        moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 50, 10, 1_000, 350)
            .unwrap();
        assert!(moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 51, 10, 1_000, 350)
            .is_err());

        // Replace addition (40 -> 90) -> total 350, count 3.
        moved
            .try_set_part("ppt/media/new1.bin".to_owned(), vec![3_u8; 90])
            .unwrap();
        assert!(moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 1, 10, 1_000, 350)
            .is_err());

        // Remove original part (200) -> total 150, count 2.
        moved.remove_part("PPT/Media/Orig2.bin");
        moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 200, 3, 1_000, 350)
            .unwrap();
        assert!(moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 201, 3, 1_000, 350)
            .is_err());

        // Re-add previously removed original part (30 bytes) -> total 180, count 3.
        moved
            .try_set_part("ppt/media/orig2.bin".to_owned(), vec![4_u8; 30])
            .unwrap();
        moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 170, 4, 1_000, 350)
            .unwrap();
        assert!(moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 171, 4, 1_000, 350)
            .is_err());
        assert!(moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 1, 3, 1_000, 350)
            .is_err());

        // Remove addition (90 bytes) -> total 90, count 2.
        moved.remove_part("ppt/media/new1.bin");
        moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 260, 3, 1_000, 350)
            .unwrap();
        assert!(moved
            .check_part_budget_with_limits("ppt/media/new2.bin", 261, 3, 1_000, 350)
            .is_err());

        // Verify thread-local cache holds the entry while alive and removes it on Drop.
        let cache_key = moved
            .budget_cache_key()
            .expect("package should have cache key");
        assert_eq!(
            PACKAGE_ACTIVE_BYTES.with(|cache| cache.borrow().get(&cache_key).copied()),
            Some(90)
        );
        drop(moved);
        assert!(PACKAGE_ACTIVE_BYTES.with(|cache| !cache.borrow().contains_key(&cache_key)));
    }
}
