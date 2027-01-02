use std::path::PathBuf;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::error::{codes, AppResult};

use super::{
    app_error,
    models::{FileDialogKind, SaveFileFilter},
};

pub fn select_folder(app: &AppHandle) -> AppResult<Option<PathBuf>> {
    app.dialog()
        .file()
        .set_title("Select folder")
        .blocking_pick_folder()
        .map(file_path_to_path)
        .transpose()
}

const PRESENTATION_EXTENSIONS: &[&str] = &["pptx", "ppt", "odp"];
const SUPPORTED_FILE_EXTENSIONS: &[&str] = &[
    "docx", "doc", "xlsx", "xls", "csv", "pptx", "ppt", "odp", "pdf", "odt", "ods", "txt", "md",
    "markdown", "json", "log", "png", "jpg", "jpeg", "gif", "bmp", "webp", "heic", "ico", "tif",
    "tiff", "c", "cpp", "h", "rs", "go", "java", "kt", "py", "js", "jsx", "ts", "tsx", "html",
    "css", "xml", "yaml", "yml", "toml", "sh", "ps1", "bat",
];

pub fn select_file(app: &AppHandle, kind: FileDialogKind) -> AppResult<Option<PathBuf>> {
    let dialog = app.dialog().file().set_title("Open file");
    let dialog = match kind {
        FileDialogKind::Text => {
            dialog.add_filter("Text", &["txt", "md", "markdown", "json", "log"])
        }
        FileDialogKind::Presentation => dialog.add_filter("Presentations", PRESENTATION_EXTENSIONS),
        FileDialogKind::All => dialog
            .add_filter("Supported files", SUPPORTED_FILE_EXTENSIONS)
            .add_filter("All files", &["*"]),
    };
    dialog
        .blocking_pick_file()
        .map(file_path_to_path)
        .transpose()
}

pub fn select_attachments(app: &AppHandle) -> AppResult<Vec<PathBuf>> {
    app.dialog()
        .file()
        .set_title("Select attachments")
        .add_filter("All files", &["*"])
        .blocking_pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(file_path_to_path)
        .collect()
}

fn make_filter(name: &str, extensions: &[&str]) -> SaveFileFilter {
    SaveFileFilter {
        name: name.to_owned(),
        extensions: extensions.iter().map(|ext| (*ext).to_owned()).collect(),
    }
}

fn all_files_filter() -> SaveFileFilter {
    make_filter("All files", &["*"])
}

#[cfg(test)]
fn default_text_save_filters() -> Vec<SaveFileFilter> {
    default_text_save_filters_with_strict(false)
}

fn default_text_save_filters_with_strict(strict_filters: bool) -> Vec<SaveFileFilter> {
    let mut filters = vec![
        make_filter("Text", &["txt"]),
        make_filter("Markdown", &["md", "markdown"]),
        make_filter("JSON", &["json"]),
        make_filter("Log", &["log"]),
    ];
    if !strict_filters {
        filters.push(all_files_filter());
    }
    filters
}

fn extract_file_name(default_name: &str) -> Option<&str> {
    let trimmed = default_name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let file_name = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
    if file_name.is_empty() || file_name == "." || file_name == ".." {
        return None;
    }
    Some(file_name)
}

fn extract_extension(default_name: &str) -> Option<String> {
    let file_name = extract_file_name(default_name)?;
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())?
        .trim();
    if ext.is_empty() || !ext.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return None;
    }
    Some(ext.to_ascii_lowercase())
}

fn sanitize_explicit_filters(
    explicit_filters: &[SaveFileFilter],
    allow_all_files_fallback: bool,
) -> Vec<SaveFileFilter> {
    let mut sanitized = Vec::new();
    let mut has_all_files = false;

    for filter in explicit_filters {
        let name = filter.name.trim();
        if name.is_empty() {
            continue;
        }
        let mut extensions = Vec::new();
        for raw_ext in &filter.extensions {
            let trimmed = raw_ext.trim();
            if trimmed == "*" {
                if !extensions.iter().any(|existing| existing == "*") {
                    extensions.push("*".to_owned());
                }
                continue;
            }
            let cleaned = trimmed.trim_start_matches('.').trim();
            if cleaned.is_empty() || !cleaned.chars().all(|ch| ch.is_ascii_alphanumeric()) {
                continue;
            }
            let normalized = cleaned.to_ascii_lowercase();
            if !extensions.contains(&normalized) {
                extensions.push(normalized);
            }
        }
        if extensions.is_empty() {
            continue;
        }
        let is_wildcard = extensions.iter().any(|ext| ext == "*");
        if is_wildcard && extensions.len() == 1 {
            if has_all_files {
                continue;
            }
            has_all_files = true;
        } else if is_wildcard {
            has_all_files = true;
        }
        sanitized.push(SaveFileFilter {
            name: name.to_owned(),
            extensions,
        });
    }

    if allow_all_files_fallback && !sanitized.is_empty() && !has_all_files {
        sanitized.push(all_files_filter());
    }
    sanitized
}

pub fn resolve_save_file_filters(
    default_name: Option<&str>,
    explicit_filters: Option<&[SaveFileFilter]>,
) -> Vec<SaveFileFilter> {
    resolve_save_file_filters_with_strict(default_name, explicit_filters, false)
}

pub fn resolve_save_file_filters_with_strict(
    default_name: Option<&str>,
    explicit_filters: Option<&[SaveFileFilter]>,
    strict_filters: bool,
) -> Vec<SaveFileFilter> {
    if let Some(explicit) = explicit_filters {
        let sanitized = sanitize_explicit_filters(explicit, !strict_filters);
        if !sanitized.is_empty() {
            return sanitized;
        }
    }

    let Some(ext) = default_name.and_then(extract_extension) else {
        return default_text_save_filters_with_strict(strict_filters);
    };

    let mut filters = match ext.as_str() {
        "docx" => vec![make_filter("Word Document", &["docx"])],
        "xlsx" => vec![
            make_filter("Excel Workbook", &["xlsx"]),
            make_filter("CSV", &["csv"]),
        ],
        "csv" => vec![
            make_filter("CSV", &["csv"]),
            make_filter("Excel Workbook", &["xlsx"]),
        ],
        "pptx" => vec![make_filter("PowerPoint Presentation", &["pptx"])],
        "pdf" => vec![make_filter("PDF Document", &["pdf"])],
        "png" => vec![make_filter("PNG Image", &["png"])],
        "zip" => vec![make_filter("ZIP Archive", &["zip"])],
        "md" => vec![
            make_filter("Markdown", &["md", "markdown"]),
            make_filter("Text", &["txt"]),
        ],
        "markdown" => vec![
            make_filter("Markdown", &["markdown", "md"]),
            make_filter("Text", &["txt"]),
        ],
        "json" => vec![
            make_filter("JSON", &["json"]),
            make_filter("Text", &["txt"]),
        ],
        "log" => vec![make_filter("Log", &["log"]), make_filter("Text", &["txt"])],
        "txt" => return default_text_save_filters_with_strict(strict_filters),
        "ts" => vec![make_filter("TypeScript", &["ts", "tsx"])],
        "tsx" => vec![make_filter("TypeScript", &["tsx", "ts"])],
        "js" => vec![make_filter("JavaScript", &["js", "jsx"])],
        "jsx" => vec![make_filter("JavaScript", &["jsx", "js"])],
        "py" => vec![make_filter("Python", &["py"])],
        "rs" => vec![make_filter("Rust", &["rs"])],
        "go" => vec![make_filter("Go", &["go"])],
        "java" => vec![make_filter("Java", &["java"])],
        "kt" => vec![make_filter("Kotlin", &["kt"])],
        "c" => vec![make_filter("C", &["c", "h"])],
        "h" => vec![make_filter("C", &["h", "c"])],
        "cpp" => vec![make_filter("C++", &["cpp", "cc", "cxx", "hpp"])],
        "hpp" => vec![make_filter("C++", &["hpp", "cpp", "cc", "cxx"])],
        "html" => vec![make_filter("HTML", &["html", "htm"])],
        "htm" => vec![make_filter("HTML", &["htm", "html"])],
        "css" => vec![make_filter("CSS", &["css"])],
        "xml" => vec![make_filter("XML", &["xml"])],
        "yaml" => vec![make_filter("YAML", &["yaml", "yml"])],
        "yml" => vec![make_filter("YAML", &["yml", "yaml"])],
        "toml" => vec![make_filter("TOML", &["toml"])],
        "sh" => vec![make_filter("Shell Script", &["sh"])],
        "ps1" => vec![make_filter("PowerShell", &["ps1"])],
        "bat" => vec![make_filter("Batch Script", &["bat", "cmd"])],
        "cmd" => vec![make_filter("Batch Script", &["cmd", "bat"])],
        "sql" => vec![make_filter("SQL", &["sql"])],
        other => vec![make_filter(
            &format!("{} File", other.to_ascii_uppercase()),
            &[other],
        )],
    };

    if !strict_filters {
        filters.push(all_files_filter());
    }
    filters
}

pub fn select_save_file(
    app: &AppHandle,
    default_name: Option<&str>,
    filters: Option<&[SaveFileFilter]>,
    strict_filters: bool,
) -> AppResult<Option<PathBuf>> {
    let resolved_filters =
        resolve_save_file_filters_with_strict(default_name, filters, strict_filters);
    let mut dialog = app.dialog().file().set_title("Save file");
    for filter in &resolved_filters {
        let extensions: Vec<&str> = filter.extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter(&filter.name, &extensions);
    }
    if let Some(file_name) = default_name.and_then(extract_file_name) {
        dialog = dialog.set_file_name(file_name);
    }
    dialog
        .blocking_save_file()
        .map(file_path_to_path)
        .transpose()
}

fn file_path_to_path(path: FilePath) -> AppResult<PathBuf> {
    path.into_path().map_err(|error| {
        app_error(
            codes::INVALID_PATH,
            format!("The selected path is not local: {error}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_file_filters_include_odp() {
        assert!(PRESENTATION_EXTENSIONS.contains(&"odp"));
        assert!(SUPPORTED_FILE_EXTENSIONS.contains(&"odp"));
    }

    #[test]
    fn resolve_save_file_filters_office_documents() {
        assert_eq!(
            resolve_save_file_filters(Some("report.docx"), None),
            vec![
                make_filter("Word Document", &["docx"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("budget.xlsx"), None),
            vec![
                make_filter("Excel Workbook", &["xlsx"]),
                make_filter("CSV", &["csv"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("export.csv"), None),
            vec![
                make_filter("CSV", &["csv"]),
                make_filter("Excel Workbook", &["xlsx"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("deck.pptx"), None),
            vec![
                make_filter("PowerPoint Presentation", &["pptx"]),
                make_filter("All files", &["*"]),
            ]
        );
    }

    #[test]
    fn resolve_save_file_filters_pdf_png_zip() {
        assert_eq!(
            resolve_save_file_filters(Some("signed.pdf"), None),
            vec![
                make_filter("PDF Document", &["pdf"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("page-1.png"), None),
            vec![
                make_filter("PNG Image", &["png"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("pages.zip"), None),
            vec![
                make_filter("ZIP Archive", &["zip"]),
                make_filter("All files", &["*"]),
            ]
        );
    }

    #[test]
    fn resolve_save_file_filters_text_and_code() {
        assert_eq!(
            resolve_save_file_filters(Some("notes.md"), None),
            vec![
                make_filter("Markdown", &["md", "markdown"]),
                make_filter("Text", &["txt"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("config.json"), None),
            vec![
                make_filter("JSON", &["json"]),
                make_filter("Text", &["txt"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("server.log"), None),
            vec![
                make_filter("Log", &["log"]),
                make_filter("Text", &["txt"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("App.tsx"), None),
            vec![
                make_filter("TypeScript", &["tsx", "ts"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("main.rs"), None),
            vec![
                make_filter("Rust", &["rs"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("vector.svg"), None),
            vec![
                make_filter("SVG File", &["svg"]),
                make_filter("All files", &["*"]),
            ]
        );
    }

    #[test]
    fn resolve_save_file_filters_handles_uppercase_paths_dotfiles_and_missing_ext() {
        assert_eq!(
            resolve_save_file_filters(Some("C:\\Users\\demo\\REPORT.DOCX"), None),
            vec![
                make_filter("Word Document", &["docx"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some("/tmp/exports/SLIDES.PPTX"), None),
            vec![
                make_filter("PowerPoint Presentation", &["pptx"]),
                make_filter("All files", &["*"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters(Some(".gitignore"), None),
            default_text_save_filters()
        );
        assert_eq!(
            resolve_save_file_filters(Some("C:\\repo\\.gitignore"), None),
            default_text_save_filters()
        );
        assert_eq!(
            resolve_save_file_filters(Some("README"), None),
            default_text_save_filters()
        );
        assert_eq!(
            resolve_save_file_filters(Some("   "), None),
            default_text_save_filters()
        );
        assert_eq!(
            resolve_save_file_filters(None, None),
            default_text_save_filters()
        );
    }

    #[test]
    fn resolve_save_file_filters_explicit_override_and_all_files_dedup() {
        let explicit = vec![
            SaveFileFilter {
                name: "  PDF Document  ".to_owned(),
                extensions: vec![
                    " .PDF ".to_owned(),
                    "pdf".to_owned(),
                    " ".to_owned(),
                    "../evil".to_owned(),
                    "*.txt".to_owned(),
                ],
            },
            SaveFileFilter {
                name: "Empty".to_owned(),
                extensions: vec!["".to_owned(), "...".to_owned()],
            },
        ];
        assert_eq!(
            resolve_save_file_filters(Some("ignored.docx"), Some(&explicit)),
            vec![
                make_filter("PDF Document", &["pdf"]),
                make_filter("All files", &["*"]),
            ]
        );

        let explicit_with_all = vec![
            make_filter("CSV", &[".csv"]),
            make_filter("All files", &["*"]),
            make_filter("Any", &["*"]),
        ];
        assert_eq!(
            resolve_save_file_filters(Some("sheet.xlsx"), Some(&explicit_with_all)),
            vec![
                make_filter("CSV", &["csv"]),
                make_filter("All files", &["*"]),
            ]
        );

        let all_invalid = vec![SaveFileFilter {
            name: "Invalid".to_owned(),
            extensions: vec!["*.docx".to_owned(), "bad/ext".to_owned()],
        }];
        assert_eq!(
            resolve_save_file_filters(Some("fallback.docx"), Some(&all_invalid)),
            vec![
                make_filter("Word Document", &["docx"]),
                make_filter("All files", &["*"]),
            ]
        );
    }

    #[test]
    fn resolve_save_file_filters_strict_mode_omits_all_files_filter() {
        assert_eq!(
            resolve_save_file_filters_with_strict(Some("report.docx"), None, true),
            vec![make_filter("Word Document", &["docx"])]
        );
        assert_eq!(
            resolve_save_file_filters_with_strict(Some("budget.xlsx"), None, true),
            vec![
                make_filter("Excel Workbook", &["xlsx"]),
                make_filter("CSV", &["csv"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters_with_strict(Some("export.csv"), None, true),
            vec![
                make_filter("CSV", &["csv"]),
                make_filter("Excel Workbook", &["xlsx"]),
            ]
        );
        assert_eq!(
            resolve_save_file_filters_with_strict(Some("deck.pptx"), None, true),
            vec![make_filter("PowerPoint Presentation", &["pptx"])]
        );

        let explicit = vec![make_filter("Excel Workbook", &[".xlsx"])];
        assert_eq!(
            resolve_save_file_filters_with_strict(Some("budget.xlsx"), Some(&explicit), true),
            vec![make_filter("Excel Workbook", &["xlsx"])]
        );
    }
}
