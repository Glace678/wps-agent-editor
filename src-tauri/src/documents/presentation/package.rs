use super::*;

impl<'a> Package<'a> {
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

    pub(super) fn part(&self, name: &str) -> AppResult<&[u8]> {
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

    pub(super) fn optional_part(&self, name: &str) -> Option<&[u8]> {
        if self.removals.contains(name) {
            return None;
        }
        self.replacements
            .get(name)
            .or_else(|| self.additions.get(name))
            .or_else(|| self.original.get(name))
            .map(Vec::as_slice)
    }

    pub(super) fn contains(&self, name: &str) -> bool {
        self.optional_part(name).is_some()
    }

    pub(super) fn contains_ignore_ascii_case(&self, name: &str) -> bool {
        self.active_names()
            .any(|existing| existing.eq_ignore_ascii_case(name))
    }

    pub(super) fn active_names(&self) -> impl Iterator<Item = &str> {
        self.original
            .keys()
            .chain(self.additions.keys())
            .filter(|name| !self.removals.contains(name.as_str()))
            .map(String::as_str)
    }

    pub(super) fn set_part(&mut self, name: String, data: Vec<u8>) {
        self.removals.remove(&name);
        if self.original.contains_key(&name) {
            self.replacements.insert(name, data);
        } else {
            self.additions.insert(name, data);
        }
    }

    pub(super) fn remove_part(&mut self, name: &str) {
        self.replacements.remove(name);
        self.additions.remove(name);
        if self.original.contains_key(name) {
            self.removals.insert(name.to_owned());
        }
    }

    pub(super) fn finish(mut self) -> AppResult<Vec<u8>> {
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
