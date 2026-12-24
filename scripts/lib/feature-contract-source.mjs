import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Structural contracts follow only the feature modules actually imported by the entry.
// Orphan files, tests and unrelated implementations cannot satisfy its assertions.
const members = {
  'LightweightDocumentEditor.tsx': /^(document-shortcuts)$/,
  'PresentationViewer.tsx': /^(presentation-controls|use-presentation-)/,
  'ExcelEditor.tsx': /^use-excel-/,
  'PdfViewer.tsx': /^(use-pdf-|pdf-view-layout)/,
  'TextEditor.tsx': /^use-notepad-/,
  'CodeEditor.tsx': /^(use-code-|use-monaco-document)/,
  'mupdf.worker.ts': /^mupdf-/,
  'xlsx-convert.ts': /^xlsx-/,
}

export function readFeatureSource(input, encoding = 'utf8') {
  const file = input instanceof URL ? fileURLToPath(input) : input
  const include = members[path.basename(file)]
  if (!include) return fs.readFileSync(file, encoding)
  const visited = new Set()
  function readModule(current) {
    if (visited.has(current)) return ''
    visited.add(current)
    const source = fs.readFileSync(current, 'utf8')
    const sources = [source]
    for (const match of source.matchAll(/^\s*(?:import|export)\s+[^'";]*?from\s*['"]\.\/([^/'"]+)['"]/gm)) {
      if (!include.test(match[1])) continue
      const target = ['.ts', '.tsx'].map(ext => path.join(path.dirname(current), match[1] + ext)).find(fs.existsSync)
      if (!target) throw new Error('Missing feature module ' + match[1] + ' from ' + current)
      sources.push(readModule(target))
    }
    return sources.join('\n')
  }
  return readModule(path.resolve(file))
}
