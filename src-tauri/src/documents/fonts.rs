use crate::documents::memory_tier::{current_memory_tier, FontCacheBudget};
use crate::error::{AppError, AppResult};
use crate::files::path_key;
use fontdb::{Language, Source};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

const MAX_FONT_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(export))]
#[serde(rename_all = "camelCase")]
pub struct SystemFont {
    pub font_id: String,
    pub family_name: String,
    pub display_name: String,
    pub face_name: String,
    pub face_index: u32,
    pub weight: u16,
    pub style: &'static str,
    pub stretch: u16,
    pub embedding: &'static str,
    pub subset_allowed: bool,
    pub outline_embedding_allowed: bool,
}

#[derive(Clone)]
struct CachedFontFace {
    font_id: String,
    source: Source,
    families: Vec<(String, Language)>,
    family_name: String,
    face_name: String,
    face_index: u32,
    weight: u16,
    style: &'static str,
    stretch: u16,
    embedding: &'static str,
    subset_allowed: bool,
    outline_embedding_allowed: bool,
}

struct FontCatalog {
    faces: Vec<CachedFontFace>,
    by_id: HashMap<String, CachedFontFace>,
}

struct FontBytesCache {
    entries: VecDeque<(String, Arc<[u8]>)>,
    total_bytes: usize,
    budget: FontCacheBudget,
}

impl Default for FontBytesCache {
    fn default() -> Self {
        Self::with_budget(FontCacheBudget::for_tier(current_memory_tier()))
    }
}

impl FontBytesCache {
    fn with_budget(budget: FontCacheBudget) -> Self {
        Self {
            entries: VecDeque::new(),
            total_bytes: 0,
            budget,
        }
    }

    fn get(&mut self, font_id: &str) -> Option<Arc<[u8]>> {
        let index = self.entries.iter().position(|(id, _)| id == font_id)?;
        let entry = self.entries.remove(index)?;
        let bytes = Arc::clone(&entry.1);
        self.entries.push_back(entry);
        Some(bytes)
    }

    fn can_cache(&self, size: usize) -> bool {
        self.budget.max_entries > 0 && size <= self.budget.max_total_bytes
    }

    fn insert(&mut self, font_id: String, data: Arc<[u8]>) {
        let size = data.len();
        if !self.can_cache(size) {
            return;
        }
        if let Some(index) = self.entries.iter().position(|(id, _)| id == &font_id) {
            if let Some((_, evicted)) = self.entries.remove(index) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
            }
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.budget.max_entries
                || self.total_bytes.saturating_add(size) > self.budget.max_total_bytes)
        {
            if let Some((_, evicted)) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(size);
        self.entries.push_back((font_id, data));
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

fn font_bytes_cache() -> &'static parking_lot::Mutex<FontBytesCache> {
    static CACHE: OnceLock<parking_lot::Mutex<FontBytesCache>> = OnceLock::new();
    CACHE.get_or_init(|| parking_lot::Mutex::new(FontBytesCache::default()))
}

pub fn clear_font_bytes_cache() {
    font_bytes_cache().lock().clear();
}

#[cfg(test)]
pub(crate) fn font_bytes_cache_stats() -> (usize, usize) {
    let guard = font_bytes_cache().lock();
    (guard.entries.len(), guard.total_bytes)
}

#[cfg(test)]
pub(crate) fn insert_font_bytes_for_test(font_id: &str, data: Vec<u8>) {
    font_bytes_cache()
        .lock()
        .insert(font_id.to_owned(), Arc::from(data));
}

const ENGLISH_FONT_LANGUAGES: &[Language] = &[Language::English_UnitedStates];
const CHINESE_FONT_LANGUAGES: &[Language] = &[
    Language::Chinese_PeoplesRepublicOfChina,
    Language::Chinese_Singapore,
    Language::Chinese_Taiwan,
    Language::Chinese_HongKongSAR,
    Language::Chinese_MacaoSAR,
];
const TRADITIONAL_CHINESE_FONT_LANGUAGES: &[Language] = &[
    Language::Chinese_Taiwan,
    Language::Chinese_HongKongSAR,
    Language::Chinese_MacaoSAR,
    Language::Chinese_PeoplesRepublicOfChina,
    Language::Chinese_Singapore,
];
const KOREAN_FONT_LANGUAGES: &[Language] = &[Language::Korean_Korea];
const JAPANESE_FONT_LANGUAGES: &[Language] = &[Language::Japanese_Japan];
const SPANISH_FONT_LANGUAGES: &[Language] = &[
    Language::Spanish_ModernSort_Spain,
    Language::Spanish_TraditionalSort_Spain,
];
const PORTUGUESE_FONT_LANGUAGES: &[Language] = &[Language::Portuguese_Brazil];
const GERMAN_FONT_LANGUAGES: &[Language] = &[Language::German_Germany];
const FRENCH_FONT_LANGUAGES: &[Language] = &[Language::French_France];
const RUSSIAN_FONT_LANGUAGES: &[Language] = &[Language::Russian_Russia];
const ARABIC_FONT_LANGUAGES: &[Language] = &[Language::Arabic_SaudiArabia];

fn preferred_font_languages(language: Option<&str>) -> &'static [Language] {
    match language.unwrap_or("en").to_ascii_lowercase().as_str() {
        "zh-cn" | "zh" | "zh-hans" => CHINESE_FONT_LANGUAGES,
        "zh-tw" | "zh-hk" | "zh-hant" => TRADITIONAL_CHINESE_FONT_LANGUAGES,
        "ko" | "ko-kr" => KOREAN_FONT_LANGUAGES,
        "ja" | "ja-jp" => JAPANESE_FONT_LANGUAGES,
        "es" | "es-es" => SPANISH_FONT_LANGUAGES,
        "pt" | "pt-br" => PORTUGUESE_FONT_LANGUAGES,
        "de" | "de-de" => GERMAN_FONT_LANGUAGES,
        "fr" | "fr-fr" => FRENCH_FONT_LANGUAGES,
        "ru" | "ru-ru" => RUSSIAN_FONT_LANGUAGES,
        "ar" | "ar-sa" => ARABIC_FONT_LANGUAGES,
        _ => ENGLISH_FONT_LANGUAGES,
    }
}

fn canonical_family_name(families: &[(String, Language)]) -> Option<&str> {
    families
        .iter()
        .find(|(name, lang)| *lang == Language::English_UnitedStates && !name.trim().is_empty())
        .or_else(|| {
            families
                .iter()
                .find(|(name, _)| !name.trim().is_empty() && name.is_ascii())
        })
        .or_else(|| families.iter().find(|(name, _)| !name.trim().is_empty()))
        .map(|(name, _)| name.trim())
}

fn format_face_name(weight: u16, style: fontdb::Style) -> String {
    let weight_label = match weight {
        ..=149 => "Thin",
        150..=249 => "ExtraLight",
        250..=349 => "Light",
        350..=449 => "Regular",
        450..=549 => "Medium",
        550..=649 => "SemiBold",
        650..=749 => "Bold",
        750..=849 => "ExtraBold",
        850.. => "Black",
    };

    match (weight_label, style) {
        ("Regular", fontdb::Style::Italic) => "Italic".to_owned(),
        ("Regular", fontdb::Style::Oblique) => "Oblique".to_owned(),
        (label, fontdb::Style::Italic) => format!("{label} Italic"),
        (label, fontdb::Style::Oblique) => format!("{label} Oblique"),
        (label, fontdb::Style::Normal) => label.to_owned(),
    }
}

fn localized_family_name<'a>(
    families: &'a [(String, Language)],
    language: Option<&str>,
) -> Option<&'a str> {
    for preferred in preferred_font_languages(language) {
        if let Some((name, _)) = families
            .iter()
            .find(|(name, lang)| lang == preferred && !name.trim().is_empty())
        {
            return Some(name.trim());
        }
    }

    canonical_family_name(families)
}

fn catalog() -> &'static FontCatalog {
    static CATALOG: OnceLock<FontCatalog> = OnceLock::new();
    CATALOG.get_or_init(build_catalog)
}

/// Pre-warms the system font catalog on a low-overhead background thread right
/// after app setup so the first document open hits a warm `OnceLock` in 0ms.
pub fn prewarm_catalog() {
    static PREWARM_STARTED: OnceLock<()> = OnceLock::new();
    PREWARM_STARTED.get_or_init(|| {
        let _ = std::thread::Builder::new()
            .name("wae-font-prewarm".to_owned())
            .spawn(|| {
                let _ = catalog();
            });
    });
}

fn build_catalog() -> FontCatalog {
    let mut database = fontdb::Database::new();
    database.load_system_fonts();
    let mut faces = BTreeMap::new();
    // Keep a small open-file handle cache for multi-face `.ttc` collections
    // during catalog build so each collection file is opened once and only its
    // ~512-byte SFNT/TTC table directory + 10-byte `OS/2` header is read.
    let mut open_files: HashMap<PathBuf, File> = HashMap::new();

    for face in database.faces() {
        let Some(family_name) = canonical_family_name(&face.families) else {
            continue;
        };
        let style = match face.style {
            fontdb::Style::Normal => "normal",
            fontdb::Style::Italic => "italic",
            fontdb::Style::Oblique => "oblique",
        };
        let face_name = format_face_name(face.weight.0, face.style);
        let (embedding, subset_allowed, outline_embedding_allowed) = match &face.source {
            Source::File(path) | Source::SharedFile(path, _) => {
                read_font_permissions_fast(path, face.index, &mut open_files).unwrap_or_else(|| {
                    database
                        .with_face_data(face.id, font_permissions)
                        .unwrap_or(("unknown", false, false))
                })
            }
            Source::Binary(data) => font_permissions(data.as_ref().as_ref(), face.index),
        };
        let font_id = opaque_font_id(&face.source, face.index, &face.post_script_name);
        let item = CachedFontFace {
            font_id,
            source: face.source.clone(),
            families: face.families.clone(),
            family_name: family_name.to_owned(),
            face_name,
            face_index: face.index,
            weight: face.weight.0,
            style,
            stretch: face.stretch.to_number(),
            embedding,
            subset_allowed,
            outline_embedding_allowed,
        };
        faces.insert(
            format!(
                "{}\0{}\0{}\0{}",
                family_name.to_lowercase(),
                face.weight.0,
                style,
                face.stretch.to_number()
            ),
            item,
        );
    }
    let faces = faces.into_values().collect::<Vec<_>>();
    let by_id = faces
        .iter()
        .cloned()
        .map(|face| (face.font_id.clone(), face))
        .collect();
    FontCatalog { faces, by_id }
}

/// Reads `OS/2.fsType` directly via SFNT/TTC table directory seeks (~512 bytes)
/// instead of reading entire 15-30 MiB CJK `.ttc` font files into RAM.
/// Returns `None` if the file cannot be read as SFNT/TTC so callers fall back
/// to full `ttf_parser::Face::parse`.
fn read_font_permissions_fast(
    path: &Path,
    face_index: u32,
    open_files: &mut HashMap<PathBuf, File>,
) -> Option<(&'static str, bool, bool)> {
    // Keep handle count bounded on systems with thousands of font files.
    if open_files.len() >= 32 && !open_files.contains_key(path) {
        open_files.clear();
    }
    let file = match open_files.entry(path.to_path_buf()) {
        std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
        std::collections::hash_map::Entry::Vacant(entry) => entry.insert(File::open(path).ok()?),
    };
    read_sfnt_os2_permissions(file, face_index)
}

fn read_sfnt_os2_permissions<R: Read + Seek>(
    reader: &mut R,
    face_index: u32,
) -> Option<(&'static str, bool, bool)> {
    reader.seek(SeekFrom::Start(0)).ok()?;
    let mut magic = [0u8; 4];
    reader.read_exact(&mut magic).ok()?;

    let sfnt_offset: u64 = if &magic == b"ttcf" {
        let mut ttc_head = [0u8; 8];
        reader.read_exact(&mut ttc_head).ok()?;
        let num_fonts = u32::from_be_bytes(ttc_head[4..8].try_into().ok()?);
        if face_index >= num_fonts {
            return None;
        }
        let table_pos = 12_u64.checked_add(u64::from(face_index).checked_mul(4)?)?;
        reader.seek(SeekFrom::Start(table_pos)).ok()?;
        let mut offset_bytes = [0u8; 4];
        reader.read_exact(&mut offset_bytes).ok()?;
        u64::from(u32::from_be_bytes(offset_bytes))
    } else if face_index == 0 {
        0
    } else {
        return None;
    };

    reader.seek(SeekFrom::Start(sfnt_offset)).ok()?;
    let mut sfnt_header = [0u8; 12];
    reader.read_exact(&mut sfnt_header).ok()?;
    let sfnt_tag = &sfnt_header[0..4];
    if !matches!(sfnt_tag, b"\x00\x01\x00\x00" | b"OTTO" | b"true" | b"typ1") {
        return None;
    }
    let num_tables = u16::from_be_bytes(sfnt_header[4..6].try_into().ok()?) as usize;
    if num_tables == 0 || num_tables > 512 {
        return None;
    }

    let mut directory = vec![0u8; num_tables * 16];
    reader.read_exact(&mut directory).ok()?;
    let mut os2_record: Option<(u64, u32)> = None;
    for chunk in directory.chunks_exact(16) {
        if &chunk[0..4] == b"OS/2" {
            let offset = u32::from_be_bytes(chunk[8..12].try_into().ok()?);
            let length = u32::from_be_bytes(chunk[12..16].try_into().ok()?);
            os2_record = Some((u64::from(offset), length));
            break;
        }
    }

    let Some((os2_offset, os2_length)) = os2_record else {
        return Some(("unknown", false, false));
    };
    if os2_length < 78 {
        return Some(("unknown", false, false));
    }
    let file_len = reader.seek(SeekFrom::End(0)).ok()?;
    let Some(os2_end) = os2_offset.checked_add(u64::from(os2_length)) else {
        return Some(("unknown", false, false));
    };
    if os2_end > file_len {
        return Some(("unknown", false, false));
    }
    reader.seek(SeekFrom::Start(os2_offset)).ok()?;
    let mut os2_head = [0u8; 10];
    reader.read_exact(&mut os2_head).ok()?;
    let version = u16::from_be_bytes([os2_head[0], os2_head[1]]);
    let min_len = match version {
        0 => 78,
        1 => 86,
        2..=4 => 96,
        5 => 100,
        _ => return Some(("unknown", false, false)),
    };
    if os2_length < min_len {
        return Some(("unknown", false, false));
    }
    let fs_type = u16::from_be_bytes([os2_head[8], os2_head[9]]);
    Some(permissions_from_fs_type(version, fs_type))
}

fn permissions_from_fs_type(version: u16, fs_type: u16) -> (&'static str, bool, bool) {
    // Matches `ttf_parser::os2::Table::permissions()`, `is_subsetting_allowed()`,
    // and `is_outline_embedding_allowed()`, while also rejecting reserved bit 0
    // (`0x0001`) as `"unknown"`.
    let embedding_bits = fs_type & 0x000F;
    let embedding = if version <= 2 {
        if embedding_bits == 0x0000 {
            "installable"
        } else if (embedding_bits & 0x0008) != 0 {
            "editable"
        } else if (embedding_bits & 0x0004) != 0 {
            "preview-print"
        } else if (embedding_bits & 0x0002) != 0 {
            "restricted"
        } else {
            "unknown"
        }
    } else {
        match embedding_bits {
            0x0000 => "installable",
            0x0002 => "restricted",
            0x0004 => "preview-print",
            0x0008 => "editable",
            _ => "unknown",
        }
    };
    let editable = matches!(embedding, "installable" | "editable");
    let (subset_allowed, outline_embedding_allowed) = if version >= 2 {
        ((fs_type & 0x0100) == 0, (fs_type & 0x0200) == 0)
    } else {
        (true, true)
    };
    (
        embedding,
        editable && subset_allowed,
        editable && outline_embedding_allowed,
    )
}

fn font_permissions(data: &[u8], face_index: u32) -> (&'static str, bool, bool) {
    let Ok(face) = ttf_parser::Face::parse(data, face_index) else {
        return ("unknown", false, false);
    };
    let embedding = match face.permissions() {
        Some(ttf_parser::Permissions::Installable) => "installable",
        Some(ttf_parser::Permissions::Editable) => "editable",
        Some(ttf_parser::Permissions::PreviewAndPrint) => "preview-print",
        Some(ttf_parser::Permissions::Restricted) => "restricted",
        None => "unknown",
    };
    let editable = matches!(embedding, "installable" | "editable");
    (
        embedding,
        editable && face.is_subsetting_allowed(),
        editable && face.is_outline_embedding_allowed(),
    )
}

fn opaque_font_id(source: &Source, face_index: u32, post_script_name: &str) -> String {
    let mut hash = Sha256::new();
    match source {
        Source::Binary(_) => hash.update(b"binary"),
        Source::File(path) => hash.update(path_key(path).as_bytes()),
        Source::SharedFile(path, _) => hash.update(path_key(path).as_bytes()),
    }
    hash.update(face_index.to_le_bytes());
    hash.update(post_script_name.as_bytes());
    hex::encode(hash.finalize())
}

pub fn list_system_fonts(language: Option<String>) -> Vec<SystemFont> {
    catalog()
        .faces
        .iter()
        .map(|face| SystemFont {
            font_id: face.font_id.clone(),
            family_name: face.family_name.clone(),
            display_name: localized_family_name(&face.families, language.as_deref())
                .unwrap_or(&face.family_name)
                .to_owned(),
            face_name: face.face_name.clone(),
            face_index: face.face_index,
            weight: face.weight,
            style: face.style,
            stretch: face.stretch,
            embedding: face.embedding,
            subset_allowed: face.subset_allowed,
            outline_embedding_allowed: face.outline_embedding_allowed,
        })
        .collect()
}

pub fn read_font(font_id: &str) -> AppResult<Vec<u8>> {
    let font_id = font_id.trim();
    if font_id.len() != 64 || !font_id.bytes().all(|value| value.is_ascii_hexdigit()) {
        return Err(AppError::invalid("Invalid font id"));
    }
    let face = catalog()
        .by_id
        .get(font_id)
        .ok_or_else(|| AppError::not_found("Font was not found"))?;
    if !matches!(face.embedding, "installable" | "editable")
        || !face.subset_allowed
        || !face.outline_embedding_allowed
    {
        return Err(AppError::denied(
            "This font does not permit editable outline subset embedding",
        ));
    }
    if let Some(cached) = font_bytes_cache().lock().get(font_id) {
        return Ok(cached.to_vec());
    }
    let data = match &face.source {
        Source::Binary(data) => {
            // Check the underlying slice length before copying so an over-large
            // embedded font is rejected before a full allocation.
            let slice: &[u8] = data.as_ref().as_ref();
            if slice.len() as u64 > MAX_FONT_BYTES {
                return Err(AppError::new(
                    crate::error::codes::FONT_TOO_LARGE,
                    "Font exceeds the 32 MiB read limit",
                ));
            }
            slice.to_vec()
        }
        Source::File(path) | Source::SharedFile(path, _) => {
            // Open once, pre-size from the open handle's metadata, and read at
            // most MAX_FONT_BYTES + 1 bytes so a file that grows mid-read is
            // still rejected cleanly.
            let mut file = File::open(path)?;
            let capacity = file
                .metadata()
                .ok()
                .map(|meta| meta.len().min(MAX_FONT_BYTES) as usize)
                .unwrap_or(0);
            let mut reader = (&mut file).take(MAX_FONT_BYTES.saturating_add(1));
            let mut data = Vec::with_capacity(capacity);
            reader.read_to_end(&mut data)?;
            if data.len() as u64 > MAX_FONT_BYTES {
                return Err(AppError::new(
                    crate::error::codes::FONT_TOO_LARGE,
                    "Font exceeds the 32 MiB read limit",
                ));
            }
            data
        }
    };
    Ok(cache_font_bytes_if_within_budget(
        font_bytes_cache(),
        font_id,
        data,
    ))
}

fn cache_font_bytes_if_within_budget(
    cache: &parking_lot::Mutex<FontBytesCache>,
    font_id: &str,
    data: Vec<u8>,
) -> Vec<u8> {
    if cache.lock().can_cache(data.len()) {
        let shared = Arc::from(data.as_slice());
        cache.lock().insert(font_id.to_owned(), shared);
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_families() -> Vec<(String, Language)> {
        vec![
            (
                "Microsoft JhengHei".to_owned(),
                Language::English_UnitedStates,
            ),
            ("微軟正黑體".to_owned(), Language::Chinese_Taiwan),
        ]
    }

    #[test]
    fn chinese_ui_prefers_any_available_chinese_family_name() {
        let families = sample_families();
        assert_eq!(
            localized_family_name(&families, Some("zh-CN")),
            Some("微軟正黑體")
        );
    }

    #[test]
    fn other_ui_languages_fall_back_to_the_canonical_english_name() {
        let families = sample_families();
        assert_eq!(
            localized_family_name(&families, Some("fr")),
            Some("Microsoft JhengHei")
        );
    }

    #[test]
    fn exact_requested_language_wins_over_fallbacks() {
        let families = vec![
            ("SimSun".to_owned(), Language::English_UnitedStates),
            ("宋体".to_owned(), Language::Chinese_PeoplesRepublicOfChina),
            ("宋體".to_owned(), Language::Chinese_Taiwan),
        ];
        assert_eq!(
            localized_family_name(&families, Some("zh-CN")),
            Some("宋体")
        );
    }

    #[test]
    fn canonical_family_name_prefers_english_us_then_ascii_then_first_non_empty() {
        let localized_first = vec![
            ("宋体".to_owned(), Language::Chinese_PeoplesRepublicOfChina),
            ("SimSun".to_owned(), Language::English_UnitedStates),
        ];
        assert_eq!(canonical_family_name(&localized_first), Some("SimSun"));

        let ascii_without_en_us = vec![
            ("微軟正黑體".to_owned(), Language::Chinese_Taiwan),
            (
                "Microsoft JhengHei".to_owned(),
                Language::English_UnitedKingdom,
            ),
        ];
        assert_eq!(
            canonical_family_name(&ascii_without_en_us),
            Some("Microsoft JhengHei")
        );

        let non_ascii_only = vec![
            ("   ".to_owned(), Language::English_UnitedStates),
            (
                "方正书宋".to_owned(),
                Language::Chinese_PeoplesRepublicOfChina,
            ),
        ];
        assert_eq!(canonical_family_name(&non_ascii_only), Some("方正书宋"));

        let empty_only = vec![("   ".to_owned(), Language::English_UnitedStates)];
        assert_eq!(canonical_family_name(&empty_only), None);
        assert_eq!(canonical_family_name(&[]), None);
    }

    #[test]
    fn preferred_font_languages_supports_zh_hans_traditional_chinese_and_korean() {
        assert_eq!(
            preferred_font_languages(Some("zh-Hans")),
            CHINESE_FONT_LANGUAGES
        );

        for tag in ["zh-tw", "zh-TW", "zh-hk", "zh-HK", "zh-hant", "zh-Hant"] {
            assert_eq!(
                preferred_font_languages(Some(tag)),
                &[
                    Language::Chinese_Taiwan,
                    Language::Chinese_HongKongSAR,
                    Language::Chinese_MacaoSAR,
                    Language::Chinese_PeoplesRepublicOfChina,
                    Language::Chinese_Singapore,
                ],
                "unexpected preference order for {tag}"
            );
        }

        for tag in ["ko", "ko-kr", "ko-KR"] {
            assert_eq!(
                preferred_font_languages(Some(tag)),
                &[Language::Korean_Korea],
                "unexpected preference order for {tag}"
            );
        }

        let zh_families = vec![
            ("SimSun".to_owned(), Language::English_UnitedStates),
            ("宋体".to_owned(), Language::Chinese_PeoplesRepublicOfChina),
            ("宋體".to_owned(), Language::Chinese_Taiwan),
        ];
        assert_eq!(
            localized_family_name(&zh_families, Some("zh-Hans")),
            Some("宋体")
        );
        assert_eq!(
            localized_family_name(&zh_families, Some("zh-TW")),
            Some("宋體")
        );
        assert_eq!(
            localized_family_name(&zh_families, Some("zh-Hant")),
            Some("宋體")
        );

        let hk_fallback_families = vec![
            ("MingLiU".to_owned(), Language::English_UnitedStates),
            ("細明體_HKSCS".to_owned(), Language::Chinese_HongKongSAR),
            (
                "细明体".to_owned(),
                Language::Chinese_PeoplesRepublicOfChina,
            ),
        ];
        assert_eq!(
            localized_family_name(&hk_fallback_families, Some("zh-HK")),
            Some("細明體_HKSCS")
        );

        let ko_families = vec![
            ("Malgun Gothic".to_owned(), Language::English_UnitedStates),
            ("맑은 고딕".to_owned(), Language::Korean_Korea),
        ];
        assert_eq!(
            localized_family_name(&ko_families, Some("ko")),
            Some("맑은 고딕")
        );
        assert_eq!(
            localized_family_name(&ko_families, Some("ko-KR")),
            Some("맑은 고딕")
        );
    }

    #[test]
    fn format_face_name_preserves_opentype_weights_and_styles() {
        let cases = [
            (100, fontdb::Style::Normal, "Thin"),
            (149, fontdb::Style::Normal, "Thin"),
            (150, fontdb::Style::Normal, "ExtraLight"),
            (200, fontdb::Style::Normal, "ExtraLight"),
            (300, fontdb::Style::Normal, "Light"),
            (300, fontdb::Style::Italic, "Light Italic"),
            (300, fontdb::Style::Oblique, "Light Oblique"),
            (400, fontdb::Style::Normal, "Regular"),
            (400, fontdb::Style::Italic, "Italic"),
            (400, fontdb::Style::Oblique, "Oblique"),
            (500, fontdb::Style::Normal, "Medium"),
            (500, fontdb::Style::Italic, "Medium Italic"),
            (600, fontdb::Style::Normal, "SemiBold"),
            (600, fontdb::Style::Italic, "SemiBold Italic"),
            (700, fontdb::Style::Normal, "Bold"),
            (700, fontdb::Style::Italic, "Bold Italic"),
            (700, fontdb::Style::Oblique, "Bold Oblique"),
            (800, fontdb::Style::Normal, "ExtraBold"),
            (800, fontdb::Style::Italic, "ExtraBold Italic"),
            (900, fontdb::Style::Normal, "Black"),
            (900, fontdb::Style::Oblique, "Black Oblique"),
        ];

        for (weight, style, expected) in cases {
            assert_eq!(
                format_face_name(weight, style),
                expected,
                "weight={weight}, style={style:?}"
            );
        }
    }

    #[test]
    fn opaque_ids_do_not_expose_font_paths() {
        let id = opaque_font_id(
            &Source::File(std::path::PathBuf::from("/private/fonts/example.ttf")),
            0,
            "Example-Regular",
        );
        assert_eq!(id.len(), 64);
        assert!(!id.contains("private"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn installed_windows_fonts_keep_their_localized_chinese_family_name() {
        let faces = list_system_fonts(Some("zh-CN".to_owned()));
        let Some(sim_sun) = faces.iter().find(|face| face.family_name == "SimSun") else {
            return;
        };
        assert_eq!(sim_sun.display_name, "宋体");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn fast_sfnt_os2_permissions_match_ttf_parser_on_system_fonts() {
        let mut checked = 0usize;
        let mut open_files = HashMap::new();
        for face in catalog().faces.iter().take(25) {
            let (Source::File(path) | Source::SharedFile(path, _)) = &face.source else {
                continue;
            };
            let Ok(bytes) = std::fs::read(path) else {
                continue;
            };
            let expected = font_permissions(&bytes, face.face_index);
            let actual = read_font_permissions_fast(path, face.face_index, &mut open_files);
            assert_eq!(
                actual,
                Some(expected),
                "fast SFNT/TTC OS/2 permissions diverged for {} face {}",
                path.display(),
                face.face_index
            );
            checked += 1;
        }
        assert!(
            checked > 0,
            "expected at least one system font face to verify"
        );
    }

    #[test]
    fn font_bytes_cache_enforces_tier_scaled_budgets() {
        use crate::documents::memory_tier::MemoryTier;

        let low_budget = FontCacheBudget::for_tier(MemoryTier::Low);
        let mut low_cache = FontBytesCache::with_budget(low_budget);
        let chunk = Arc::<[u8]>::from(vec![0u8; 3 * 1024 * 1024]);
        low_cache.insert("font-a".to_owned(), Arc::clone(&chunk));
        low_cache.insert("font-b".to_owned(), Arc::clone(&chunk));
        assert!(low_cache.total_bytes <= low_budget.max_total_bytes);
        assert!(low_cache.entries.len() <= low_budget.max_entries);
        assert!(low_cache.get("font-a").is_none());
        assert!(low_cache.get("font-b").is_some());

        let oversized = Arc::<[u8]>::from(vec![0u8; low_budget.max_total_bytes + 1]);
        low_cache.insert("font-huge".to_owned(), oversized);
        assert!(low_cache.get("font-huge").is_none());
        assert!(low_cache.get("font-b").is_some());

        let high_budget = FontCacheBudget::for_tier(MemoryTier::High);
        let mut high_cache = FontBytesCache::with_budget(high_budget);
        high_cache.insert("font-a".to_owned(), Arc::clone(&chunk));
        high_cache.insert("font-b".to_owned(), Arc::clone(&chunk));
        assert_eq!(high_cache.entries.len(), 2);
        assert_eq!(high_cache.total_bytes, 6 * 1024 * 1024);
    }

    fn build_minimal_sfnt_with_os2(os2_version: u16, fs_type: u16, os2_len: usize) -> Vec<u8> {
        let mut os2 = vec![0u8; os2_len];
        if os2.len() >= 2 {
            os2[0..2].copy_from_slice(&os2_version.to_be_bytes());
        }
        if os2.len() >= 10 {
            os2[8..10].copy_from_slice(&fs_type.to_be_bytes());
        }

        let mut head = vec![0u8; 54];
        head[18..20].copy_from_slice(&1000u16.to_be_bytes()); // unitsPerEm

        let mut hhea = vec![0u8; 36];
        hhea[34..36].copy_from_slice(&1u16.to_be_bytes()); // numberOfHMetrics

        let mut maxp = vec![0u8; 6];
        maxp[0..4].copy_from_slice(&0x0000_5000u32.to_be_bytes()); // version 0.5
        maxp[4..6].copy_from_slice(&1u16.to_be_bytes()); // numGlyphs

        // Table directory must be sorted by tag for ttf-parser binary search.
        let tables: [(&[u8; 4], &[u8]); 4] = [
            (b"OS/2", &os2),
            (b"head", &head),
            (b"hhea", &hhea),
            (b"maxp", &maxp),
        ];

        let mut out = Vec::new();
        out.extend_from_slice(b"\x00\x01\x00\x00");
        out.extend_from_slice(&(tables.len() as u16).to_be_bytes());
        out.extend_from_slice(&64u16.to_be_bytes()); // searchRange
        out.extend_from_slice(&2u16.to_be_bytes()); // entrySelector
        out.extend_from_slice(&0u16.to_be_bytes()); // rangeShift

        let mut offset = 12 + tables.len() * 16;
        for (tag, data) in &tables {
            out.extend_from_slice(*tag);
            out.extend_from_slice(&0u32.to_be_bytes()); // checksum
            out.extend_from_slice(&(offset as u32).to_be_bytes());
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            offset += (data.len() + 3) & !3;
        }
        for (_, data) in &tables {
            out.extend_from_slice(data);
            let pad = (4 - (data.len() % 4)) % 4;
            out.extend(std::iter::repeat_n(0u8, pad));
        }
        out
    }

    fn build_minimal_ttc(faces: &[(u16, u16, usize)]) -> Vec<u8> {
        let header_len = 12 + faces.len() * 4;
        let mut face_blobs = Vec::with_capacity(faces.len());
        let mut face_offsets = Vec::with_capacity(faces.len());
        let mut cursor = header_len;

        for &(os2_version, fs_type, os2_len) in faces {
            let mut blob = build_minimal_sfnt_with_os2(os2_version, fs_type, os2_len);
            // Adjust table record offsets inside this face from face-relative to TTC-file-relative.
            let num_tables = u16::from_be_bytes([blob[4], blob[5]]) as usize;
            for i in 0..num_tables {
                let off_pos = 12 + i * 16 + 8;
                let rel_offset = u32::from_be_bytes(blob[off_pos..off_pos + 4].try_into().unwrap());
                let abs_offset = rel_offset + cursor as u32;
                blob[off_pos..off_pos + 4].copy_from_slice(&abs_offset.to_be_bytes());
            }
            face_offsets.push(cursor as u32);
            cursor += blob.len();
            face_blobs.push(blob);
        }

        let mut out = Vec::with_capacity(cursor);
        out.extend_from_slice(b"ttcf");
        out.extend_from_slice(&0x0001_0000u32.to_be_bytes()); // version 1.0
        out.extend_from_slice(&(faces.len() as u32).to_be_bytes());
        for offset in face_offsets {
            out.extend_from_slice(&offset.to_be_bytes());
        }
        for blob in face_blobs {
            out.extend_from_slice(&blob);
        }
        out
    }

    #[test]
    fn os2_version_fstype_and_length_parity_with_ttf_parser() {
        type ExpectedPermissions = (&'static str, bool, bool);
        let cases: &[(u16, u16, usize, ExpectedPermissions)] = &[
            // Multi-bit fsType (0x000C = preview-print | editable):
            // v0-v2 take least-restrictive ("editable"), v3+ require mutual exclusion ("unknown").
            (0, 0x000C, 78, ("editable", true, true)),
            (1, 0x000C, 86, ("editable", true, true)),
            (2, 0x000C, 96, ("editable", true, true)),
            (3, 0x000C, 96, ("unknown", false, false)),
            (5, 0x000C, 100, ("unknown", false, false)),
            // Multi-bit 0x0006 (restricted | preview-print):
            (2, 0x0006, 96, ("preview-print", false, false)),
            (3, 0x0006, 96, ("unknown", false, false)),
            // Bits 8 (no subsetting) and 9 (bitmap embedding only) introduced in OS/2 v2:
            // ignored in v0-v1, enforced in v2+.
            (0, 0x0100, 78, ("installable", true, true)),
            (1, 0x0100, 86, ("installable", true, true)),
            (1, 0x0200, 86, ("installable", true, true)),
            (1, 0x0300, 86, ("installable", true, true)),
            (2, 0x0100, 96, ("installable", false, true)),
            (2, 0x0200, 96, ("installable", true, false)),
            (2, 0x0300, 96, ("installable", false, false)),
            (3, 0x0100, 96, ("installable", false, true)),
            (5, 0x0200, 100, ("installable", true, false)),
            // Valid single-bit flags on v3 and v5:
            (3, 0x0000, 96, ("installable", true, true)),
            (3, 0x0002, 96, ("restricted", false, false)),
            (3, 0x0004, 96, ("preview-print", false, false)),
            (3, 0x0008, 96, ("editable", true, true)),
            (5, 0x0008, 100, ("editable", true, true)),
            // Truncated 10-byte OS/2 tables and min_len - 1 boundaries:
            (0, 0x0000, 10, ("unknown", false, false)),
            (1, 0x0000, 10, ("unknown", false, false)),
            (2, 0x0000, 10, ("unknown", false, false)),
            (3, 0x0000, 10, ("unknown", false, false)),
            (5, 0x0000, 10, ("unknown", false, false)),
            (0, 0x0000, 77, ("unknown", false, false)),
            (1, 0x0000, 85, ("unknown", false, false)),
            (2, 0x0000, 95, ("unknown", false, false)),
            (3, 0x0000, 95, ("unknown", false, false)),
            (5, 0x0000, 99, ("unknown", false, false)),
            // Unsupported OS/2 version:
            (6, 0x0000, 100, ("unknown", false, false)),
        ];

        for &(version, fs_type, os2_len, expected) in cases {
            let bytes = build_minimal_sfnt_with_os2(version, fs_type, os2_len);
            assert!(
                ttf_parser::Face::parse(&bytes, 0).is_ok(),
                "synthetic SFNT failed ttf-parser::Face::parse for v{version} len={os2_len}"
            );
            let parsed = font_permissions(&bytes, 0);
            let fast = read_sfnt_os2_permissions(&mut std::io::Cursor::new(&bytes), 0);
            assert_eq!(
                parsed, expected,
                "unexpected ttf-parser result for v{version} fsType=0x{fs_type:04X} len={os2_len}"
            );
            assert_eq!(
                fast,
                Some(parsed),
                "fast SFNT OS/2 path diverged for v{version} fsType=0x{fs_type:04X} len={os2_len}"
            );
        }
    }

    #[test]
    fn os2_reserved_bit0_maps_to_unknown() {
        assert_eq!(
            permissions_from_fs_type(2, 0x0001),
            ("unknown", false, false)
        );
        assert_eq!(
            permissions_from_fs_type(3, 0x0001),
            ("unknown", false, false)
        );
        let bytes = build_minimal_sfnt_with_os2(3, 0x0001, 96);
        assert_eq!(
            read_sfnt_os2_permissions(&mut std::io::Cursor::new(&bytes), 0),
            Some(font_permissions(&bytes, 0))
        );
    }

    #[test]
    fn os2_table_truncated_past_eof_returns_unknown() {
        let mut bytes = build_minimal_sfnt_with_os2(3, 0x0000, 96);
        // Truncate the file before the end of the declared 96-byte OS/2 table.
        // Header (12) + 4 records (64) = 76; OS/2 starts at 76, so length 90 leaves
        // only 14 bytes of OS/2 in the file despite the directory declaring 96.
        bytes.truncate(90);
        assert_eq!(
            read_sfnt_os2_permissions(&mut std::io::Cursor::new(&bytes), 0),
            Some(("unknown", false, false))
        );
    }

    #[test]
    fn ttc_collection_reads_version_aware_os2_per_face() {
        let ttc = build_minimal_ttc(&[
            (1, 0x0100, 86),  // face 0: v1 ignores bit 8 -> ("installable", true, true)
            (2, 0x000C, 96),  // face 1: v2 multi-bit -> ("editable", true, true)
            (3, 0x000C, 96),  // face 2: v3 multi-bit -> ("unknown", false, false)
            (5, 0x0200, 100), // face 3: v5 bitmap-only -> ("installable", true, false)
        ]);
        for face_index in 0..4u32 {
            let expected = font_permissions(&ttc, face_index);
            let actual = read_sfnt_os2_permissions(&mut std::io::Cursor::new(&ttc), face_index);
            assert_eq!(
                actual,
                Some(expected),
                "TTC face {face_index} fast OS/2 permissions diverged from ttf-parser"
            );
        }
    }

    #[test]
    fn clear_font_bytes_cache_drops_payloads_and_resets_total_bytes() {
        let _cache_guard = crate::documents::converter::global_cache_test_lock().blocking_lock();

        let mut local = FontBytesCache::default();
        let payload = Arc::<[u8]>::from(vec![7u8; 64 * 1024]);
        let weak = Arc::downgrade(&payload);
        local.insert("font-local".to_owned(), payload);
        assert_eq!(local.entries.len(), 1);
        assert_eq!(local.total_bytes, 64 * 1024);

        local.clear();
        assert!(local.entries.is_empty());
        assert_eq!(local.total_bytes, 0);
        assert!(weak.upgrade().is_none());

        clear_font_bytes_cache();
        insert_font_bytes_for_test("font-global", vec![9u8; 32 * 1024]);
        assert_eq!(font_bytes_cache_stats(), (1, 32 * 1024));

        clear_font_bytes_cache();
        assert_eq!(font_bytes_cache_stats(), (0, 0));
    }

    #[test]
    fn oversized_font_skips_cache_without_duplicating_buffer() {
        let budget = FontCacheBudget {
            max_entries: 2,
            max_total_bytes: 1024,
        };
        let cache = parking_lot::Mutex::new(FontBytesCache::with_budget(budget));

        let oversized = vec![0xAB_u8; 2048];
        let original_ptr = oversized.as_ptr();
        let returned = cache_font_bytes_if_within_budget(&cache, "oversized-font", oversized);
        assert_eq!(
            returned.as_ptr(),
            original_ptr,
            "oversized font Vec must be returned directly without copying"
        );
        assert_eq!(returned.len(), 2048);
        assert!(cache.lock().get("oversized-font").is_none());
        assert_eq!(cache.lock().entries.len(), 0);
        assert_eq!(cache.lock().total_bytes, 0);

        let small = vec![0xCD_u8; 512];
        let returned_small = cache_font_bytes_if_within_budget(&cache, "small-font", small);
        assert_eq!(returned_small.len(), 512);
        let cached = cache
            .lock()
            .get("small-font")
            .expect("in-budget font should be cached");
        assert_eq!(cached.as_ref(), returned_small.as_slice());
        assert_eq!(cache.lock().entries.len(), 1);
        assert_eq!(cache.lock().total_bytes, 512);
    }
}
