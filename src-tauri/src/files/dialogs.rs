use std::path::PathBuf;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::error::{codes, AppResult};

use super::{app_error, models::FileDialogKind};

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

const DEFAULT_SAVE_FILTERS: &[(&str, &[&str])] = &[
    ("Text", &["txt"]),
    ("Markdown", &["md", "markdown"]),
    ("JSON", &["json"]),
    ("Log", &["log"]),
    ("All files", &["*"]),
];

fn save_file_filters(default_name: Option<&str>) -> Vec<(&'static str, &'static [&'static str])> {
    let ext = default_name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| std::path::Path::new(value).extension())
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());

    let primary: Option<(&'static str, &'static [&'static str])> = match ext.as_deref() {
        Some("docx") => Some(("Word Document", &["docx"])),
        Some("xlsx") => Some(("Excel Workbook", &["xlsx"])),
        Some("csv") => Some(("CSV", &["csv"])),
        Some("pptx") => Some(("PowerPoint Presentation", &["pptx"])),
        Some("pdf") => Some(("PDF Document", &["pdf"])),
        Some("txt") => Some(("Text", &["txt"])),
        Some("md" | "markdown") => Some(("Markdown", &["md", "markdown"])),
        Some("json") => Some(("JSON", &["json"])),
        Some("log") => Some(("Log", &["log"])),
        _ => None,
    };

    if let Some(matched) = primary {
        vec![matched, ("All files", &["*"])]
    } else {
        DEFAULT_SAVE_FILTERS.to_vec()
    }
}

pub fn select_save_file(app: &AppHandle, default_name: Option<&str>) -> AppResult<Option<PathBuf>> {
    let mut dialog = app.dialog().file().set_title("Save file");
    for (name, extensions) in save_file_filters(default_name) {
        dialog = dialog.add_filter(name, extensions);
    }
    if let Some(default_name) = default_name.filter(|value| !value.trim().is_empty()) {
        if let Some(file_name) = std::path::Path::new(default_name)
            .file_name()
            .and_then(|value| value.to_str())
        {
            dialog = dialog.set_file_name(file_name);
        }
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
    fn save_file_filters_prioritize_matching_extension_followed_by_all_files() {
        let cases: &[(&str, &str, &[&str])] = &[
            ("report.docx", "Word Document", &["docx"]),
            ("budget.xlsx", "Excel Workbook", &["xlsx"]),
            ("data.csv", "CSV", &["csv"]),
            ("deck.pptx", "PowerPoint Presentation", &["pptx"]),
            ("manual.pdf", "PDF Document", &["pdf"]),
            ("notes.txt", "Text", &["txt"]),
            ("README.MD", "Markdown", &["md", "markdown"]),
            ("config.json", "JSON", &["json"]),
            ("app.log", "Log", &["log"]),
        ];

        for (default_name, expected_label, expected_exts) in cases {
            let filters = save_file_filters(Some(default_name));
            assert_eq!(
                filters.len(),
                2,
                "expected 2 filters for {default_name}, got {filters:?}"
            );
            assert_eq!(filters[0], (*expected_label, *expected_exts));
            assert_eq!(filters[1], ("All files", &["*"][..]));
        }

        let fallback = save_file_filters(None);
        assert_eq!(fallback, DEFAULT_SAVE_FILTERS);
        assert_eq!(save_file_filters(Some("untitled")), DEFAULT_SAVE_FILTERS);
        assert_eq!(save_file_filters(Some("   ")), DEFAULT_SAVE_FILTERS);
    }
}
