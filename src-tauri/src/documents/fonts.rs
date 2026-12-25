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

    fn insert(&mut self, font_id: String, data: Arc<[u8]>) {
        let size = data.len();
        if size > self.budget.max_total_bytes {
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
}

fn font_bytes_cache() -> &'static parking_lot::Mutex<FontBytesCache> {
    static CACHE: OnceLock<parking_lot::Mutex<FontBytesCache>> = OnceLock::new();
    CACHE.get_or_init(|| parking_lot::Mutex::new(FontBytesCache::default()))
}

const ENGLISH_FONT_LANGUAGES: &[Language] = &[Language::English_UnitedStates];
const CHINESE_FONT_LANGUAGES: &[Language] = &[
    Language::Chinese_PeoplesRepublicOfChina,
    Language::Chinese_Singapore,
    Language::Chinese_Taiwan,
    Language::Chinese_HongKongSAR,
    Language::Chinese_MacaoSAR,
];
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
        "zh-cn" | "zh" => CHINESE_FONT_LANGUAGES,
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

fn localized_family_name<'a>(
    families: &'a [(String, Language)],
    language: Option<&str>,
) -> Option<&'a str> {
    for preferred in preferred_font_languages(language) {
        if let Some((name, _)) = families.iter().find(|(_, lang)| lang == preferred) {
            return Some(name.as_str());
        }
    }

    families
        .iter()
        .find(|(_, lang)| *lang == Language::English_UnitedStates)
        .or_else(|| families.first())
        .map(|(name, _)| name.as_str())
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
        let Some((family_name, _)) = face.families.first() else {
            continue;
        };
        if family_name.trim().is_empty() {
            continue;
        }
        let style = match face.style {
            fontdb::Style::Normal => "normal",
            fontdb::Style::Italic => "italic",
            fontdb::Style::Oblique => "oblique",
        };
        let face_name = match (face.weight.0 >= 700, face.style) {
            (true, fontdb::Style::Italic | fontdb::Style::Oblique) => "Bold Italic",
            (true, _) => "Bold",
            (false, fontdb::Style::Italic | fontdb::Style::Oblique) => "Italic",
            _ => "Regular",
        };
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
            family_name: family_name.clone(),
            face_name: face_name.to_owned(),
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
    if os2_length < 10 {
        return Some(("unknown", false, false));
    }
    reader.seek(SeekFrom::Start(os2_offset)).ok()?;
    let mut os2_head = [0u8; 10];
    reader.read_exact(&mut os2_head).ok()?;
    let fs_type = u16::from_be_bytes([os2_head[8], os2_head[9]]);
    Some(permissions_from_fs_type(fs_type))
}

fn permissions_from_fs_type(fs_type: u16) -> (&'static str, bool, bool) {
    // Matches `ttf_parser::os2::Table::permissions()`, `is_subsetting_allowed()`,
    // and `is_outline_embedding_allowed()` bit-for-bit.
    let embedding = match fs_type & 0x000F {
        0x0000 => "installable",
        0x0002 => "restricted",
        0x0004 => "preview-print",
        0x0008 => "editable",
        _ => "unknown",
    };
    let editable = matches!(embedding, "installable" | "editable");
    let subset_allowed = (fs_type & 0x0100) == 0;
    let outline_embedding_allowed = (fs_type & 0x0200) == 0;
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
    font_bytes_cache()
        .lock()
        .insert(font_id.to_owned(), Arc::from(data.as_slice()));
    Ok(data)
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
}
