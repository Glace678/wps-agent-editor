use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::{
    documents::index::{
        DocVersionKey, DocumentFormat, DocumentIndex, IndexAccessContext, IndexError,
        IndexLocateResult, IndexSearchHit, IndexSearchQuery, IndexSliceRequest, IndexedNode,
        NodeLocator, StableNodeRef, WordBlockKind, HARD_MAX_SLICE_BYTES,
    },
    error::{codes, AppError, AppResult},
    files::{models::GrantedPath, FileServices},
    state::AppState,
};

use super::{
    attachments::{
        await_attachment_extraction, extract_docx_all_blocks_for_index,
        extract_xlsx_all_sheets_for_index,
    },
    pdf_worker::{self, MAX_PDF_PAGES_PER_WORKER_CALL},
    provider,
    reference_tools::{
        ReferenceDirtyState, ReferenceReadRequest, DEFAULT_BLOCK_WINDOW, DEFAULT_PAGE_WINDOW,
        DEFAULT_SEARCH_CONTEXT_BLOCKS,
    },
    truncate_chars,
};

const MAX_INDEX_TEXT_BYTES: usize = 8 * 1024 * 1024;
const EXCEL_ROWS_PER_INDEX_NODE: usize = 50;

pub(super) fn format_for_extension(extension: &str) -> Option<DocumentFormat> {
    match extension {
        "docx" => Some(DocumentFormat::Word),
        "pdf" => Some(DocumentFormat::Pdf),
        "xlsx" => Some(DocumentFormat::Excel),
        _ => None,
    }
}

pub(super) struct DocumentIndexReadOnlyAdapter<'a> {
    state: &'a AppState,
    files: &'a FileServices,
}

impl<'a> DocumentIndexReadOnlyAdapter<'a> {
    pub(super) fn new(state: &'a AppState, files: &'a FileServices) -> Self {
        Self { state, files }
    }

    pub(super) async fn ensure_index(
        &self,
        owner: &str,
        granted: &GrantedPath,
        format: DocumentFormat,
        cancellation: &CancellationToken,
    ) -> Result<(Arc<DocumentIndex>, bool), IndexAdapterError> {
        if cancellation.is_cancelled() {
            return Err(IndexAdapterError::App(provider::cancelled_error()));
        }
        let built_fresh = Arc::new(AtomicBool::new(false));
        let built_fresh_flag = Arc::clone(&built_fresh);
        let cancel_token = cancellation.clone();

        let index = self
            .state
            .document_index
            .build_or_load(
                &self.files.access,
                owner,
                &granted.path,
                &granted.grant_id,
                format,
                move |canonical_path, doc_version| async move {
                    built_fresh_flag.store(true, Ordering::Release);
                    build_index_for_format(canonical_path, doc_version, format, &cancel_token).await
                },
            )
            .await
            .map_err(IndexAdapterError::Index)?;

        let cache_hit = !built_fresh.load(Ordering::Acquire);
        Ok((index, cache_hit))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn read_slice(
        &self,
        owner: &str,
        granted: &GrantedPath,
        format: DocumentFormat,
        file_name: &str,
        extension: &str,
        dirty: ReferenceDirtyState,
        request: &ReferenceReadRequest,
        max_chars: usize,
        cancellation: &CancellationToken,
    ) -> AppResult<Value> {
        let (index, cache_hit) = match self
            .ensure_index(owner, granted, format, cancellation)
            .await
        {
            Ok(pair) => pair,
            Err(IndexAdapterError::App(err)) => return Err(err),
            Err(IndexAdapterError::Index(err)) => return Ok(map_index_error_to_json(&err)),
        };

        let ctx = IndexAccessContext {
            owner,
            path: &granted.path,
            grant_id: &granted.grant_id,
            expected_version: Some(&index.doc_version),
        };
        let doc_version_json = doc_version_to_json(&index.doc_version, dirty);

        let rendered = match format {
            DocumentFormat::Pdf => self.slice_pdf(
                &index,
                &ctx,
                file_name,
                extension,
                dirty,
                cache_hit,
                &doc_version_json,
                request,
                max_chars,
            ),
            DocumentFormat::Word => self.slice_word(
                &index,
                &ctx,
                file_name,
                extension,
                dirty,
                cache_hit,
                &doc_version_json,
                request,
                max_chars,
            ),
            DocumentFormat::Excel => self.slice_excel(
                &index,
                &ctx,
                file_name,
                extension,
                dirty,
                cache_hit,
                &doc_version_json,
                request,
                max_chars,
            ),
        };

        match rendered {
            Ok(val) => Ok(val),
            Err(err) => Ok(map_index_error_to_json(&err)),
        }
    }

    pub(super) async fn search_document(
        &self,
        owner: &str,
        granted: &GrantedPath,
        format: DocumentFormat,
        query: &str,
        limit: usize,
        cancellation: &CancellationToken,
    ) -> AppResult<(Vec<IndexSearchHit>, DocVersionKey)> {
        let (index, _cache_hit) = match self
            .ensure_index(owner, granted, format, cancellation)
            .await
        {
            Ok(pair) => pair,
            Err(IndexAdapterError::App(err)) => return Err(err),
            Err(IndexAdapterError::Index(err)) => return Err(map_index_error_to_app_error(&err)),
        };

        let ctx = IndexAccessContext {
            owner,
            path: &granted.path,
            grant_id: &granted.grant_id,
            expected_version: Some(&index.doc_version),
        };
        let hits = self
            .state
            .document_index
            .search(
                &self.files.access,
                &ctx,
                &IndexSearchQuery {
                    query: query.to_owned(),
                    limit,
                },
            )
            .map_err(|err| map_index_error_to_app_error(&err))?;
        Ok((hits, index.doc_version.clone()))
    }

    #[allow(dead_code)]
    pub(super) fn locate_node(
        &self,
        owner: &str,
        granted: &GrantedPath,
        target: &StableNodeRef,
    ) -> Result<IndexLocateResult, IndexError> {
        let ctx = IndexAccessContext {
            owner,
            path: &granted.path,
            grant_id: &granted.grant_id,
            expected_version: Some(&target.doc_version),
        };
        self.state
            .document_index
            .locate_node(&self.files.access, &ctx, target)
    }

    fn slice_node_text(
        &self,
        ctx: &IndexAccessContext<'_>,
        node_key: &str,
        max_bytes: usize,
    ) -> Result<(String, bool), IndexError> {
        let budget = max_bytes.clamp(1, HARD_MAX_SLICE_BYTES);
        let req = IndexSliceRequest {
            node_key: node_key.to_owned(),
            byte_offset: 0,
            requested_bytes: Some(budget),
            max_slice_bytes: HARD_MAX_SLICE_BYTES,
        };
        let result = self
            .state
            .document_index
            .slice_node(&self.files.access, ctx, &req)?;
        Ok((result.content, result.has_more))
    }

    #[allow(clippy::too_many_arguments)]
    fn slice_pdf(
        &self,
        index: &DocumentIndex,
        ctx: &IndexAccessContext<'_>,
        file_name: &str,
        extension: &str,
        dirty: ReferenceDirtyState,
        cache_hit: bool,
        doc_version_json: &Value,
        request: &ReferenceReadRequest,
        max_chars: usize,
    ) -> Result<Value, IndexError> {
        let total_pages = index.nodes.len();
        let needle = request
            .search
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());

        let selected_keys: Vec<(u32, String)> = if let Some(query) = needle {
            let hits = self.state.document_index.search(
                &self.files.access,
                ctx,
                &IndexSearchQuery {
                    query: query.to_owned(),
                    limit: total_pages.max(1),
                },
            )?;
            hits.into_iter()
                .filter_map(|hit| match hit.stable_ref.locator {
                    NodeLocator::Pdf { page, .. } => {
                        let in_range = request.start_page.map_or(true, |sp| page >= sp)
                            && request.end_page.map_or(true, |ep| page <= ep);
                        in_range.then_some((page, hit.node_key))
                    }
                    _ => None,
                })
                .collect()
        } else {
            let start = request.start_page.unwrap_or(1).max(1);
            let end = request
                .end_page
                .unwrap_or_else(|| start.saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1));
            index
                .nodes
                .iter()
                .filter_map(|node| match node.locator {
                    NodeLocator::Pdf { page, .. } if page >= start && page <= end => {
                        Some((page, node.node_key.clone()))
                    }
                    _ => None,
                })
                .collect()
        };

        let mut content = String::new();
        let mut used_chars = 0usize;
        let mut truncated = false;
        let mut first_page = None;
        let mut last_page = None;

        for (page_num, node_key) in &selected_keys {
            let sep = if content.is_empty() { 0 } else { 2 };
            let remaining_chars = max_chars.saturating_sub(used_chars.saturating_add(sep));
            if remaining_chars == 0 {
                truncated = true;
                break;
            }
            let (node_text, node_has_more) =
                self.slice_node_text(ctx, node_key, remaining_chars.saturating_mul(4))?;
            if node_has_more {
                truncated = true;
            }
            let block = format!("[Page {page_num}]\n{node_text}");
            if first_page.is_none() {
                first_page = Some(*page_num);
            }
            last_page = Some(*page_num);
            if sep > 0 {
                content.push_str("\n\n");
                used_chars = used_chars.saturating_add(sep);
            }
            let block_chars = block.chars().count();
            if block_chars > remaining_chars {
                content.push_str(&truncate_chars(&block, remaining_chars));
                truncated = true;
                break;
            }
            content.push_str(&block);
            used_chars = used_chars.saturating_add(block_chars);
        }

        if needle.is_none() && request.end_page.is_none() {
            let max_requested_end = request
                .start_page
                .unwrap_or(1)
                .saturating_add(DEFAULT_PAGE_WINDOW as u32 - 1)
                as usize;
            if total_pages > max_requested_end {
                truncated = true;
            }
        }

        Ok(json!({
            "success": true,
            "name": file_name,
            "extension": extension,
            "source": "disk",
            "dirty": dirty.to_json_value(),
            "dirtyWarning": dirty.is_dirty(),
            "cacheHit": cache_hit,
            "indexBacked": true,
            "docVersion": doc_version_json,
            "truncated": truncated,
            "totalPages": total_pages,
            "startPage": first_page,
            "endPage": last_page,
            "content": content,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn slice_word(
        &self,
        index: &DocumentIndex,
        ctx: &IndexAccessContext<'_>,
        file_name: &str,
        extension: &str,
        dirty: ReferenceDirtyState,
        cache_hit: bool,
        doc_version_json: &Value,
        request: &ReferenceReadRequest,
        max_chars: usize,
    ) -> Result<Value, IndexError> {
        let total_blocks = index.nodes.len();
        let needle = request
            .search
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());

        let selected_indices: Vec<usize> = if let Some(query) = needle {
            let hits = self.state.document_index.search(
                &self.files.access,
                ctx,
                &IndexSearchQuery {
                    query: query.to_owned(),
                    limit: total_blocks.max(1),
                },
            )?;
            let mut matched = Vec::new();
            for hit in hits {
                if let NodeLocator::Word {
                    fallback_block_index,
                    ..
                } = hit.stable_ref.locator
                {
                    let idx = (fallback_block_index as usize).saturating_sub(1);
                    if idx < total_blocks {
                        let start = idx.saturating_sub(DEFAULT_SEARCH_CONTEXT_BLOCKS);
                        let end = (idx + DEFAULT_SEARCH_CONTEXT_BLOCKS)
                            .min(total_blocks.saturating_sub(1));
                        for pos in start..=end {
                            if !matched.contains(&pos) {
                                matched.push(pos);
                            }
                        }
                    }
                }
            }
            matched
        } else if total_blocks == 0 {
            Vec::new()
        } else {
            let start = request.start_block.unwrap_or(1).max(1);
            let end = request
                .end_block
                .unwrap_or_else(|| start.saturating_add(DEFAULT_BLOCK_WINDOW - 1))
                .min(total_blocks);
            if start > total_blocks || start > end {
                Vec::new()
            } else {
                ((start - 1)..end).collect()
            }
        };

        let mut content = String::new();
        let mut used_chars = 0usize;
        let mut truncated = false;
        let mut first_block = None;
        let mut last_block = None;

        for idx in &selected_indices {
            let node = &index.nodes[*idx];
            let block_num = idx + 1;
            let sep = if content.is_empty() { 0 } else { 1 };
            let remaining_chars = max_chars.saturating_sub(used_chars.saturating_add(sep));
            if remaining_chars == 0 {
                truncated = true;
                break;
            }
            let (node_text, node_has_more) =
                self.slice_node_text(ctx, &node.node_key, remaining_chars.saturating_mul(4))?;
            if node_has_more {
                truncated = true;
            }
            let line = format!("[{block_num}] {node_text}");
            if first_block.is_none() {
                first_block = Some(block_num);
            }
            last_block = Some(block_num);
            if sep > 0 {
                content.push('\n');
                used_chars = used_chars.saturating_add(sep);
            }
            let line_chars = line.chars().count();
            if line_chars > remaining_chars {
                content.push_str(&truncate_chars(&line, remaining_chars));
                truncated = true;
                break;
            }
            content.push_str(&line);
            used_chars = used_chars.saturating_add(line_chars);
        }

        if needle.is_none() && request.end_block.is_none() {
            if let Some(last) = last_block {
                if last < total_blocks {
                    truncated = true;
                }
            }
        }

        Ok(json!({
            "success": true,
            "name": file_name,
            "extension": extension,
            "source": "disk",
            "dirty": dirty.to_json_value(),
            "dirtyWarning": dirty.is_dirty(),
            "cacheHit": cache_hit,
            "indexBacked": true,
            "docVersion": doc_version_json,
            "truncated": truncated,
            "totalBlocks": total_blocks,
            "startBlock": first_block,
            "endBlock": last_block,
            "content": content,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn slice_excel(
        &self,
        index: &DocumentIndex,
        ctx: &IndexAccessContext<'_>,
        file_name: &str,
        extension: &str,
        dirty: ReferenceDirtyState,
        cache_hit: bool,
        doc_version_json: &Value,
        request: &ReferenceReadRequest,
        max_chars: usize,
    ) -> Result<Value, IndexError> {
        // Group nodes by sheet preserving sheet order.
        let mut sheet_order: Vec<String> = Vec::new();
        let mut sheet_row_totals: std::collections::HashMap<String, usize> =
            std::collections::HashMap::new();
        let mut sheet_nodes: std::collections::HashMap<String, Vec<&IndexedNode>> =
            std::collections::HashMap::new();

        for node in &index.nodes {
            if let NodeLocator::Excel { ref sheet, .. } = node.locator {
                if !sheet_nodes.contains_key(sheet) {
                    sheet_order.push(sheet.clone());
                }
                let row_count = parse_excel_total_rows_from_title(&node.title);
                sheet_row_totals
                    .entry(sheet.clone())
                    .and_modify(|existing| *existing = (*existing).max(row_count))
                    .or_insert(row_count);
                sheet_nodes.entry(sheet.clone()).or_default().push(node);
            }
        }

        let total_sheets = sheet_order.len();
        let sheet_directory: Vec<Value> = sheet_order
            .iter()
            .enumerate()
            .map(|(idx, name)| {
                json!({
                    "index": idx + 1,
                    "name": name,
                    "rowCount": sheet_row_totals.get(name).copied().unwrap_or(0),
                })
            })
            .collect();

        let requested_sheet = request
            .sheet
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let needle = request
            .search
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_lowercase);
        let start_row = request.start_row.unwrap_or(1).max(1);
        let max_rows = request.max_rows.unwrap_or(100).clamp(1, 500);

        let resolved_sheet = requested_sheet.and_then(|selector| {
            sheet_order
                .iter()
                .find(|name| name.as_str() == selector)
                .or_else(|| {
                    sheet_order
                        .iter()
                        .find(|name| name.eq_ignore_ascii_case(selector))
                })
                .or_else(|| {
                    selector
                        .parse::<usize>()
                        .ok()
                        .and_then(|idx| idx.checked_sub(1))
                        .and_then(|idx| sheet_order.get(idx))
                })
                .cloned()
        });

        if let Some(sheet_name) = resolved_sheet {
            let nodes = sheet_nodes
                .get(&sheet_name)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut matched_lines: Vec<(usize, String)> = Vec::new();
            let mut truncated = false;
            for node in nodes {
                let (chunk_start, chunk_end) = parse_excel_row_range(&node.locator);
                if chunk_end > 0 && chunk_end < start_row {
                    continue;
                }
                if matched_lines.len() >= max_rows {
                    truncated = true;
                    break;
                }
                let (chunk_text, chunk_has_more) =
                    self.slice_node_text(ctx, &node.node_key, HARD_MAX_SLICE_BYTES)?;
                if chunk_has_more {
                    truncated = true;
                }
                for line in chunk_text.lines() {
                    let row_num = parse_rendered_row_num(line).unwrap_or(chunk_start);
                    if row_num < start_row {
                        continue;
                    }
                    if let Some(ref query) = needle {
                        if !line.to_lowercase().contains(query) {
                            continue;
                        }
                    }
                    if matched_lines.len() >= max_rows {
                        truncated = true;
                        break;
                    }
                    matched_lines.push((row_num, line.to_owned()));
                }
            }

            let mut content = format!("### Sheet: {sheet_name}\n");
            let mut used_chars = content.chars().count();
            let mut first_row = None;
            let mut last_row = None;
            for (row_num, line) in &matched_lines {
                let needed = line.chars().count() + 1;
                if used_chars + needed > max_chars {
                    truncated = true;
                    break;
                }
                if first_row.is_none() {
                    first_row = Some(*row_num);
                }
                last_row = Some(*row_num);
                content.push_str(line);
                content.push('\n');
                used_chars += needed;
            }
            let total_rows = sheet_row_totals.get(&sheet_name).copied().unwrap_or(0);
            return Ok(json!({
                "success": true,
                "name": file_name,
                "extension": extension,
                "source": "disk",
                "dirty": dirty.to_json_value(),
                "dirtyWarning": dirty.is_dirty(),
                "cacheHit": cache_hit,
                "indexBacked": true,
                "docVersion": doc_version_json,
                "truncated": truncated,
                "totalSheets": total_sheets,
                "sheets": sheet_directory,
                "sheet": sheet_name,
                "startRow": first_row,
                "endRow": last_row,
                "totalRows": total_rows,
                "content": content.trim_end(),
            }));
        }

        if let Some(ref query) = needle {
            let hits = self.state.document_index.search(
                &self.files.access,
                ctx,
                &IndexSearchQuery {
                    query: query.clone(),
                    limit: index.nodes.len().max(1),
                },
            )?;
            let mut content = String::new();
            let mut used_chars = 0usize;
            let mut truncated = false;
            let mut remaining_rows = max_rows;
            for hit in hits {
                if remaining_rows == 0 || used_chars >= max_chars {
                    truncated = true;
                    break;
                }
                let sheet_name = match hit.stable_ref.locator {
                    NodeLocator::Excel { ref sheet, .. } => sheet.as_str(),
                    _ => continue,
                };
                let (chunk_text, _) =
                    self.slice_node_text(ctx, &hit.node_key, HARD_MAX_SLICE_BYTES)?;
                let mut section = String::new();
                for line in chunk_text.lines() {
                    if remaining_rows == 0 {
                        truncated = true;
                        break;
                    }
                    let row_num = parse_rendered_row_num(line).unwrap_or(1);
                    if row_num < start_row || !line.to_lowercase().contains(query) {
                        continue;
                    }
                    if section.is_empty() {
                        section.push_str(&format!("### Sheet: {sheet_name}\n"));
                    }
                    section.push_str(line);
                    section.push('\n');
                    remaining_rows -= 1;
                }
                if !section.is_empty() {
                    let rem = max_chars.saturating_sub(used_chars);
                    let sec_chars = section.chars().count();
                    if sec_chars > rem {
                        content.push_str(&truncate_chars(&section, rem));
                        truncated = true;
                        break;
                    }
                    content.push_str(&section);
                    used_chars += sec_chars;
                }
            }
            if content.is_empty() {
                content = "No matching rows found in workbook.".to_owned();
            }
            return Ok(json!({
                "success": true,
                "name": file_name,
                "extension": extension,
                "source": "disk",
                "dirty": dirty.to_json_value(),
                "dirtyWarning": dirty.is_dirty(),
                "cacheHit": cache_hit,
                "indexBacked": true,
                "docVersion": doc_version_json,
                "truncated": truncated,
                "totalSheets": total_sheets,
                "sheets": sheet_directory,
                "sheet": Value::Null,
                "startRow": Value::Null,
                "endRow": Value::Null,
                "totalRows": Value::Null,
                "content": content.trim_end(),
            }));
        }

        // Default workbook directory + first non-empty sheet preview
        let mut summary = String::new();
        if let Some(missing) = requested_sheet {
            summary.push_str(&format!("Requested sheet \"{missing}\" was not found.\n"));
        }
        summary.push_str("Available sheets:\n");
        for (idx, name) in sheet_order.iter().enumerate() {
            let count = sheet_row_totals.get(name).copied().unwrap_or(0);
            summary.push_str(&format!("- {}: {} ({} rows)\n", idx + 1, name, count));
        }

        let preview_sheet = sheet_order
            .iter()
            .find(|name| sheet_row_totals.get(*name).copied().unwrap_or(0) > 0)
            .cloned();
        let mut truncated = false;
        let mut first_row = None;
        let mut last_row = None;
        let mut total_rows = None;
        if let Some(ref sheet_name) = preview_sheet {
            let total = sheet_row_totals.get(sheet_name).copied().unwrap_or(0);
            total_rows = Some(total);
            let preview_limit = request.max_rows.unwrap_or(30).clamp(1, 500);
            let nodes = sheet_nodes
                .get(sheet_name)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            summary.push_str(&format!("\n### Sheet: {sheet_name}\n"));
            let mut rendered_rows = 0usize;
            for node in nodes {
                if rendered_rows >= preview_limit {
                    truncated = true;
                    break;
                }
                let (chunk_text, _) =
                    self.slice_node_text(ctx, &node.node_key, HARD_MAX_SLICE_BYTES)?;
                for line in chunk_text.lines() {
                    if rendered_rows >= preview_limit {
                        truncated = true;
                        break;
                    }
                    let row_num = parse_rendered_row_num(line).unwrap_or(1);
                    if row_num < start_row {
                        continue;
                    }
                    if summary.chars().count() + line.chars().count() + 1 > max_chars {
                        truncated = true;
                        break;
                    }
                    if first_row.is_none() {
                        first_row = Some(row_num);
                    }
                    last_row = Some(row_num);
                    summary.push_str(line);
                    summary.push('\n');
                    rendered_rows += 1;
                }
            }
            if total > rendered_rows {
                truncated = true;
            }
        }

        Ok(json!({
            "success": true,
            "name": file_name,
            "extension": extension,
            "source": "disk",
            "dirty": dirty.to_json_value(),
            "dirtyWarning": dirty.is_dirty(),
            "cacheHit": cache_hit,
            "indexBacked": true,
            "docVersion": doc_version_json,
            "truncated": truncated,
            "totalSheets": total_sheets,
            "sheets": sheet_directory,
            "sheet": preview_sheet,
            "startRow": first_row,
            "endRow": last_row,
            "totalRows": total_rows,
            "content": truncate_chars(summary.trim_end(), max_chars),
        }))
    }
}

pub(super) enum IndexAdapterError {
    App(AppError),
    Index(IndexError),
}

async fn build_index_for_format(
    canonical_path: PathBuf,
    doc_version: DocVersionKey,
    format: DocumentFormat,
    cancellation: &CancellationToken,
) -> Result<DocumentIndex, IndexError> {
    if cancellation.is_cancelled() {
        return Err(IndexError::not_found("Index build cancelled"));
    }
    let nodes = match format {
        DocumentFormat::Word => build_word_nodes(&canonical_path, cancellation).await?,
        DocumentFormat::Pdf => build_pdf_nodes(&canonical_path, cancellation).await?,
        DocumentFormat::Excel => build_excel_nodes(&canonical_path, cancellation).await?,
    };
    Ok(DocumentIndex::new(doc_version, format, nodes))
}

async fn build_word_nodes(
    path: &Path,
    cancellation: &CancellationToken,
) -> Result<Vec<IndexedNode>, IndexError> {
    let path_buf = path.to_path_buf();
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_for_task = Arc::clone(&cancel);
    let task = tokio::task::spawn_blocking(move || {
        extract_docx_all_blocks_for_index(&path_buf, MAX_INDEX_TEXT_BYTES, &cancel_for_task)
    });
    let blocks = await_attachment_extraction(task, Some(cancel), cancellation)
        .await
        .map_err(|err| IndexError::not_found(err.message))?;

    let mut nodes = Vec::with_capacity(blocks.len());
    for (idx, block) in blocks.into_iter().enumerate() {
        let block_num = idx + 1;
        nodes.push(IndexedNode {
            node_key: format!("block:{block_num}"),
            title: format!("Block {block_num}"),
            locator: NodeLocator::Word {
                node_id: None,
                heading_path: Vec::new(),
                block_kind: WordBlockKind::Paragraph,
                occurrence: 1,
                context_hash: short_context_hash(&block),
                fallback_block_index: block_num as u32,
            },
            text: block,
        });
    }
    Ok(nodes)
}

async fn build_pdf_nodes(
    path: &Path,
    cancellation: &CancellationToken,
) -> Result<Vec<IndexedNode>, IndexError> {
    let mut nodes = Vec::new();
    let mut next_page = 1u32;
    let mut total_pages: Option<u32> = None;

    loop {
        if cancellation.is_cancelled() {
            return Err(IndexError::not_found("PDF index build cancelled"));
        }
        let batch_end = match total_pages {
            Some(total) => next_page
                .saturating_add(MAX_PDF_PAGES_PER_WORKER_CALL - 1)
                .min(total),
            None => next_page.saturating_add(MAX_PDF_PAGES_PER_WORKER_CALL - 1),
        };
        let batch = pdf_worker::extract_pdf_pages_via_worker(
            path,
            Some(next_page),
            Some(batch_end),
            None,
            cancellation,
        )
        .await
        .map_err(|err| IndexError::not_found(err.message))?;

        let known_total = batch.total_pages as u32;
        total_pages = Some(known_total);
        for page in batch.pages {
            let mut text = page.text;
            for annot in page.annotations {
                if !text.is_empty() {
                    text.push_str("\n\n");
                }
                text.push_str(&annot);
            }
            nodes.push(IndexedNode {
                node_key: format!("page:{}", page.page_number),
                title: format!("Page {}", page.page_number),
                text,
                locator: NodeLocator::Pdf {
                    page: page.page_number,
                    outline_path: Vec::new(),
                    match_index: None,
                    bbox: None,
                },
            });
        }

        if known_total == 0 || batch_end >= known_total {
            break;
        }
        next_page = batch_end.saturating_add(1);
    }

    Ok(nodes)
}

async fn build_excel_nodes(
    path: &Path,
    cancellation: &CancellationToken,
) -> Result<Vec<IndexedNode>, IndexError> {
    let path_buf = path.to_path_buf();
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_for_task = Arc::clone(&cancel);
    let task = tokio::task::spawn_blocking(move || {
        extract_xlsx_all_sheets_for_index(&path_buf, MAX_INDEX_TEXT_BYTES, &cancel_for_task)
    });
    let workbook = await_attachment_extraction(task, Some(cancel), cancellation)
        .await
        .map_err(|err| IndexError::not_found(err.message))?;

    let mut nodes = Vec::new();
    for (sheet_idx, sheet) in workbook.sheets.into_iter().enumerate() {
        let total_rows = sheet.rows.len();
        if total_rows == 0 {
            nodes.push(IndexedNode {
                node_key: format!("sheet:{}:chunk:1", sheet_idx + 1),
                title: format!("{} (rows 0-0, totalRows=0)", sheet.name),
                text: String::new(),
                locator: NodeLocator::Excel {
                    sheet: sheet.name,
                    range_a1: "R0:R0".to_owned(),
                    header_hash: None,
                },
            });
            continue;
        }
        let entries: Vec<(usize, std::collections::BTreeMap<usize, String>)> =
            sheet.rows.into_iter().collect();
        for (chunk_idx, chunk) in entries.chunks(EXCEL_ROWS_PER_INDEX_NODE).enumerate() {
            let start_r = chunk.first().map(|(r, _)| *r).unwrap_or(1);
            let end_r = chunk.last().map(|(r, _)| *r).unwrap_or(start_r);
            let mut text = String::new();
            for (row_num, cells) in chunk {
                let mut line = format!("R{row_num}: ");
                let mut first = true;
                for (col_idx, value) in cells {
                    if !first {
                        line.push_str(" | ");
                    }
                    first = false;
                    line.push_str(&format!("{}{row_num}={value}", column_letters(*col_idx)));
                }
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&line);
            }
            nodes.push(IndexedNode {
                node_key: format!("sheet:{}:chunk:{}", sheet_idx + 1, chunk_idx + 1),
                title: format!(
                    "{} (rows {start_r}-{end_r}, totalRows={total_rows})",
                    sheet.name
                ),
                text,
                locator: NodeLocator::Excel {
                    sheet: sheet.name.clone(),
                    range_a1: format!("R{start_r}:R{end_r}"),
                    header_hash: None,
                },
            });
        }
    }
    Ok(nodes)
}

fn short_context_hash(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    format!(
        "{:016x}",
        u64::from_be_bytes(digest[..8].try_into().unwrap_or([0; 8]))
    )
}

fn column_letters(mut index: usize) -> String {
    let mut chars = Vec::new();
    loop {
        chars.push((b'A' + (index % 26) as u8) as char);
        if index < 26 {
            break;
        }
        index = index / 26 - 1;
    }
    chars.into_iter().rev().collect()
}

fn parse_excel_total_rows_from_title(title: &str) -> usize {
    title
        .rsplit_once("totalRows=")
        .and_then(|(_, rest)| rest.trim_end_matches(')').parse::<usize>().ok())
        .unwrap_or(0)
}

fn parse_excel_row_range(locator: &NodeLocator) -> (usize, usize) {
    let NodeLocator::Excel { range_a1, .. } = locator else {
        return (0, 0);
    };
    let Some((start_raw, end_raw)) = range_a1.split_once(':') else {
        return (0, 0);
    };
    let start = start_raw
        .trim_start_matches('R')
        .parse::<usize>()
        .unwrap_or(0);
    let end = end_raw
        .trim_start_matches('R')
        .parse::<usize>()
        .unwrap_or(start);
    (start, end)
}

fn parse_rendered_row_num(line: &str) -> Option<usize> {
    let rest = line.strip_prefix('R')?;
    let (num_str, _) = rest.split_once(':')?;
    num_str.parse::<usize>().ok()
}

pub(super) fn doc_version_to_json(version: &DocVersionKey, dirty: ReferenceDirtyState) -> Value {
    json!({
        "pathKey": version.path_key,
        "fileLen": version.file_len,
        "modifiedNanos": version.modified_nanos.to_string(),
        "editorGeneration": version.editor_generation,
        "editorRevision": version.editor_revision,
        "dirty": dirty.to_json_value(),
    })
}

pub(super) fn map_index_error_to_json(error: &IndexError) -> Value {
    match error {
        IndexError::Unauthorized { message } => json!({
            "success": false,
            "code": codes::ACCESS_DENIED,
            "errorCode": "UNAUTHORIZED",
            "error": message,
        }),
        IndexError::StaleVersion {
            message,
            expected_version,
            current_version,
        } => json!({
            "success": false,
            "code": "STALE_VERSION",
            "errorCode": "STALE_VERSION",
            "error": message,
            "expectedVersion": expected_version,
            "currentVersion": current_version,
        }),
        IndexError::NotFound { message } => json!({
            "success": false,
            "code": codes::NOT_FOUND,
            "errorCode": "NOT_FOUND",
            "error": message,
        }),
        IndexError::LimitExceeded {
            message,
            requested_bytes,
            max_bytes,
            suggested_range,
        } => json!({
            "success": false,
            "code": "LIMIT_EXCEEDED",
            "errorCode": "LIMIT_EXCEEDED",
            "error": message,
            "requestedBytes": requested_bytes,
            "maxBytes": max_bytes,
            "suggestedRange": suggested_range,
        }),
    }
}

fn map_index_error_to_app_error(error: &IndexError) -> AppError {
    match error {
        IndexError::Unauthorized { message } => {
            AppError::new(codes::ACCESS_DENIED, message.clone())
        }
        IndexError::NotFound { message } => AppError::not_found(message.clone()),
        IndexError::StaleVersion { message, .. } => {
            AppError::new(codes::FILE_CONFLICT, message.clone())
        }
        IndexError::LimitExceeded { message, .. } => {
            AppError::new(codes::DOCUMENT_PROCESSING_LIMIT, message.clone())
        }
    }
}
