use std::process::Command;

fn build_minimal_pdf(text: &str) -> Vec<u8> {
    let escaped = text
        .replace('\\', "\\\\")
        .replace('(', "\\(")
        .replace(')', "\\)");
    let stream = format!("BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET\n");
    let objects = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_owned(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_owned(),
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n".to_owned(),
        format!(
            "4 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
            stream.len(),
            stream
        ),
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_owned(),
    ];

    let mut pdf = Vec::new();
    pdf.extend_from_slice(b"%PDF-1.4\n");
    let mut offsets = Vec::with_capacity(objects.len());
    for object in &objects {
        offsets.push(pdf.len());
        pdf.extend_from_slice(object.as_bytes());
    }
    let xref_offset = pdf.len();
    pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
    pdf.extend_from_slice(b"0000000000 65535 f \n");
    for offset in offsets {
        pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    pdf
}

#[test]
fn binary_pdf_worker_mode_extracts_valid_pdf_identically_without_booting_tauri() {
    let temp = tempfile::tempdir().expect("tempdir");
    let pdf_path = temp.path().join("integration.pdf");
    std::fs::write(
        &pdf_path,
        build_minimal_pdf("Integration PDF worker & <ok>"),
    )
    .expect("write pdf");

    let direct = pdf_extract::extract_text(&pdf_path).expect("direct pdf_extract");
    let output = Command::new(env!("CARGO_BIN_EXE_office-agentic"))
        .arg("--wae-pdf-extract-worker")
        .arg("--wae-pdf-path")
        .arg(&pdf_path)
        .output()
        .expect("run office-agentic pdf worker");

    assert!(
        output.status.success(),
        "expected exit 0, got {:?}, stderr: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).expect("valid utf-8 stdout");
    assert_eq!(stdout, direct);
}

#[test]
fn binary_pdf_worker_mode_exits_with_code_73_on_corrupt_pdf() {
    let temp = tempfile::tempdir().expect("tempdir");
    let corrupt_path = temp.path().join("corrupt.pdf");
    std::fs::write(&corrupt_path, b"not a valid pdf").expect("write corrupt pdf");

    let output = Command::new(env!("CARGO_BIN_EXE_office-agentic"))
        .arg("--wae-pdf-extract-worker")
        .arg("--wae-pdf-path")
        .arg(&corrupt_path)
        .output()
        .expect("run office-agentic pdf worker on corrupt pdf");

    assert_eq!(output.status.code(), Some(73));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Cannot extract PDF attachment text"),
        "unexpected stderr: {stderr}"
    );
}
