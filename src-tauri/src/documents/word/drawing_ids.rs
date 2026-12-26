use super::*;
use crate::documents::ids::NumericIds;

/// wp:docPr IDs belong to the Word document, while rIds belong to individual .rels parts.
/// Only allocate new drawing IDs. Existing IDs and relationship targets never change.
pub(super) struct DrawingIds(NumericIds);

impl DrawingIds {
    pub(super) fn for_package(package: &Package<'_>) -> AppResult<Option<Self>> {
        let has_vml = package.cached_parts.iter().any(|(name, bytes)| {
            package.is_word_content_part(name)
                && std::str::from_utf8(bytes).is_ok_and(contains_vml_markup)
        });
        if !has_vml {
            return Ok(None);
        }
        let mut ids = Self(NumericIds::new(1, u32::MAX));
        let mut archive = ZipArchive::new(Cursor::new(package.source)).map_err(zip_error)?;
        let mut scratch = Vec::new();
        // Only legacy files pay this inventory cost. Reuse already-expanded parts and
        // a single scratch buffer for the other XML parts (e.g. comments and headers).
        for index in 0..archive.len() {
            let mut part = archive.by_index(index).map_err(zip_error)?;
            if part.is_dir() {
                continue;
            }
            let name = part.name().to_owned();
            let lower = name.to_ascii_lowercase();
            let is_word_xml = (lower.starts_with("word/") && lower.ends_with(".xml"))
                || package.is_word_content_part(&name);
            if !is_word_xml {
                continue;
            }
            let canonical_name = package.resolve_part_name(&name).unwrap_or(name.as_str());
            let bytes = if let Some(cached) = package.cached_parts.get(canonical_name) {
                cached.as_slice()
            } else {
                if part.size() > MAX_XML_BYTES as u64 {
                    return Ok(None);
                }
                scratch.clear();
                part.by_ref()
                    .take((MAX_XML_BYTES as u64).saturating_add(1))
                    .read_to_end(&mut scratch)?;
                if scratch.len() > MAX_XML_BYTES {
                    return Ok(None);
                }
                scratch.as_slice()
            };
            if !is_utf8_xml(bytes) {
                log::debug!("Retaining legacy Word drawings: unsupported XML encoding in {name}");
                return Ok(None);
            }
            if let Err(error) = ids.reserve_from_xml(bytes) {
                // This optional rewrite never rejects a file just because a chart or
                // extension part cannot be inventoried. Leave its original VML intact.
                log::debug!("Retaining legacy Word drawings: {name}: {error}");
                return Ok(None);
            }
        }
        Ok(Some(ids))
    }

    fn reserve_from_xml(&mut self, bytes: &[u8]) -> AppResult<()> {
        if !bytes.windows(5).any(|part| part == b"docPr") {
            return Ok(());
        }
        let mut reader = Reader::from_reader(bytes);
        let mut events = 0_usize;
        loop {
            let event = reader.read_event();
            events = events
                .checked_add(1)
                .ok_or_else(|| invalid_word("Drawing ID XML event count overflow"))?;
            if events > MAX_XML_EVENTS {
                return Err(limit_error(
                    "xml-events",
                    events as u64,
                    MAX_XML_EVENTS as u64,
                ));
            }
            match event {
                Ok(Event::Start(element) | Event::Empty(element))
                    if element.local_name().as_ref() == b"docPr" =>
                {
                    let attributes = parse_attributes(&element)?;
                    if let Some((_, raw)) = attributes.iter().find(|(key, _)| key == "id") {
                        if let Ok(id) = raw.parse::<u32>() {
                            self.0.reserve(id);
                        }
                    }
                }
                Ok(Event::Eof) => return Ok(()),
                Err(error) => {
                    return Err(invalid_word(format!("Cannot read drawing IDs: {error}")))
                }
                _ => {}
            }
        }
    }

    pub(super) fn allocate(&mut self) -> AppResult<u32> {
        self.0
            .allocate()
            .ok_or_else(|| invalid_word("Drawing document property ID space is exhausted"))
    }
}

fn contains_vml_markup(source: &str) -> bool {
    source.contains("<v:") || source.contains("<w:pict") || source.contains("<o:")
}
