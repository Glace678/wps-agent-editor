import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

interface PdfViewerModule {
  alignPdfTextLines: (root: ParentNode) => void
}

const pdfViewerModulePath = '../src/lightweight-office/editors/PdfViewer'

async function main() {
  const { alignPdfTextLines } = (await import(pdfViewerModulePath)) as PdfViewerModule

  type OpEvent = {
    kind: 'read' | 'write'
    lineId: string
    prop: 'offsetWidth' | 'clientWidth' | 'transform'
    value?: string | number
  }

  interface MockLineSpec {
    id: string
    naturalWidth: number
    targetWidth: number
    initialTransform?: string
    missingContent?: boolean
  }

  function createMockRoot(specs: MockLineSpec[]) {
    const events: OpEvent[] = []
    const writeCounts = new Map<string, number>()
    const transforms = new Map<string, string>()

    const lineElements = specs.map((spec) => {
      let currentTransform = spec.initialTransform ?? ''
      transforms.set(spec.id, currentTransform)
      writeCounts.set(spec.id, 0)

      const content = spec.missingContent
        ? null
        : {
            get offsetWidth() {
              events.push({ kind: 'read', lineId: spec.id, prop: 'offsetWidth', value: spec.naturalWidth })
              return spec.naturalWidth
            },
            style: {
              get transform() {
                return currentTransform
              },
              set transform(value: string) {
                events.push({ kind: 'write', lineId: spec.id, prop: 'transform', value })
                currentTransform = value
                transforms.set(spec.id, value)
                writeCounts.set(spec.id, (writeCounts.get(spec.id) ?? 0) + 1)
              },
            },
          }

      return {
        querySelector(selector: string) {
          assert.equal(selector, '[data-pdf-text-line-content]')
          return content
        },
        get clientWidth() {
          events.push({ kind: 'read', lineId: spec.id, prop: 'clientWidth', value: spec.targetWidth })
          return spec.targetWidth
        },
      }
    })

    const root = {
      querySelectorAll(selector: string) {
        assert.equal(selector, '[data-pdf-text-line]')
        return lineElements
      },
    } as unknown as ParentNode

    return { root, events, writeCounts, transforms }
  }

  // 1. All offsetWidth/clientWidth reads must finish before the first style.transform write.
  {
    const mock = createMockRoot([
      { id: 'line-1', naturalWidth: 100, targetWidth: 125 },
      { id: 'line-2', naturalWidth: 200, targetWidth: 180 },
      { id: 'line-3', naturalWidth: 150, targetWidth: 150.3, initialTransform: 'scaleX(1.2)' },
      { id: 'line-4', naturalWidth: 80, targetWidth: 96 },
    ])

    alignPdfTextLines(mock.root)

    const firstWriteIdx = mock.events.findIndex((event) => event.kind === 'write')
    const lastReadIdx = mock.events.reduce(
      (last, event, idx) => (event.kind === 'read' ? idx : last),
      -1,
    )

    assert.ok(lastReadIdx >= 0, 'expected layout reads to be recorded')
    assert.ok(firstWriteIdx >= 0, 'expected style.transform writes to be recorded')
    assert.ok(
      lastReadIdx < firstWriteIdx,
      `all layout reads (last at ${lastReadIdx}) must precede first style.transform write (at ${firstWriteIdx})`,
    )

    assert.equal(mock.transforms.get('line-1'), 'scaleX(1.25)')
    assert.equal(mock.transforms.get('line-2'), 'scaleX(0.9)')
    assert.equal(mock.transforms.get('line-3'), '')
    assert.equal(mock.transforms.get('line-4'), 'scaleX(1.2)')
    assert.equal(mock.writeCounts.get('line-1'), 1)
    assert.equal(mock.writeCounts.get('line-2'), 1)
    assert.equal(mock.writeCounts.get('line-3'), 1)
    assert.equal(mock.writeCounts.get('line-4'), 1)
  }

  // 2. Identical transform values (including already-empty within 0.005 tolerance) must not be rewritten.
  {
    const mock = createMockRoot([
      { id: 'already-scaled', naturalWidth: 100, targetWidth: 120, initialTransform: 'scaleX(1.2)' },
      { id: 'already-empty-near-one', naturalWidth: 1000, targetWidth: 1004, initialTransform: '' },
      { id: 'needs-clear', naturalWidth: 1000, targetWidth: 996, initialTransform: 'scaleX(0.95)' },
      { id: 'above-tolerance', naturalWidth: 1000, targetWidth: 1006, initialTransform: '' },
    ])

    alignPdfTextLines(mock.root)

    assert.equal(mock.writeCounts.get('already-scaled'), 0, 'identical scaleX must not be rewritten')
    assert.equal(mock.writeCounts.get('already-empty-near-one'), 0, 'already-empty transform within tolerance must not be rewritten')
    assert.equal(mock.writeCounts.get('needs-clear'), 1, 'prior transform within tolerance must be cleared once')
    assert.equal(mock.transforms.get('needs-clear'), '')
    assert.equal(mock.writeCounts.get('above-tolerance'), 1, 'ratio diff above 0.005 must apply scaleX')
    assert.equal(mock.transforms.get('above-tolerance'), 'scaleX(1.006)')

    // Re-running with unchanged geometry must perform zero writes.
    mock.events.length = 0
    alignPdfTextLines(mock.root)
    const secondPassWrites = mock.events.filter((event) => event.kind === 'write')
    assert.equal(secondPassWrites.length, 0, 'second alignment pass with identical geometry must perform zero writes')
  }

  // 3. Zero-width / negative-width / missing-content nodes must be skipped without mutating style.transform.
  {
    const mock = createMockRoot([
      { id: 'zero-natural', naturalWidth: 0, targetWidth: 120, initialTransform: 'scaleX(1.1)' },
      { id: 'zero-target', naturalWidth: 120, targetWidth: 0, initialTransform: 'scaleX(0.9)' },
      { id: 'negative-natural', naturalWidth: -10, targetWidth: 100, initialTransform: '' },
      { id: 'missing-content', naturalWidth: 100, targetWidth: 120, missingContent: true },
      { id: 'valid-line', naturalWidth: 50, targetWidth: 75 },
    ])

    alignPdfTextLines(mock.root)

    assert.equal(mock.writeCounts.get('zero-natural'), 0)
    assert.equal(mock.transforms.get('zero-natural'), 'scaleX(1.1)')
    assert.equal(mock.writeCounts.get('zero-target'), 0)
    assert.equal(mock.transforms.get('zero-target'), 'scaleX(0.9)')
    assert.equal(mock.writeCounts.get('negative-natural'), 0)
    assert.equal(mock.writeCounts.get('missing-content'), 0)
    assert.equal(mock.writeCounts.get('valid-line'), 1)
    assert.equal(mock.transforms.get('valid-line'), 'scaleX(1.5)')
  }

  // 4. Structural check: PdfViewer.tsx wires alignPdfTextLines inside the useLayoutEffect with preserved deps.
  {
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const source = fs.readFileSync(
      path.join(rootDir, 'src/lightweight-office/editors/PdfViewer.tsx'),
      'utf8',
    )
    assert.match(
      source,
      /useLayoutEffect\(\(\) => \{\s*const root = rootRef\.current\s*if \(!root\) return\s*alignPdfTextLines\(root\)\s*\}, \[displayWidth, rotation, textLayerVersion, pages\.length, textViewport\]\)/,
      'PdfViewer.tsx must call alignPdfTextLines(root) in useLayoutEffect with unchanged dependencies',
    )
  }

  console.log('test-pdf-text-alignment-batching: all assertions passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
