import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WordExportWorkerClient,
  type WordExportRawSnapshotPayload,
} from '../src/lightweight-office/word/word-export-worker-client'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function buildMinimalSnapshot(): Record<string, unknown> {
  const emptyParagraphJson = {
    type: 'paragraph',
    attrs: { paragraphProperties: {} },
    content: [],
  }

  return {
    documentJson: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { paragraphProperties: {} },
          content: [
            {
              type: 'text',
              text: 'Worker Offload Snapshot Verification',
            },
          ],
        },
      ],
    },
    documentDeclaration: { attributes: { version: '1.0', encoding: 'UTF-8', standalone: 'yes' } },
    commentsWithParaIds: [],
    commentDefinitions: [],
    commentsExportType: 'external',
    isFinalDoc: false,
    fieldsHighlightColor: null,
    preserveSdtWrappers: false,
    statFieldCacheMap: {},
    convertedXmlMetadata: {
      '[Content_Types].xml': {
        elements: [
          {
            type: 'element',
            name: 'Types',
            attributes: { xmlns: 'http://schemas.openxmlformats.org/package/2006/content-types' },
            elements: [
              {
                type: 'element',
                name: 'Default',
                attributes: { Extension: 'rels', ContentType: 'application/vnd.openxmlformats-package.relationships+xml' },
              },
              {
                type: 'element',
                name: 'Default',
                attributes: { Extension: 'xml', ContentType: 'application/xml' },
              },
            ],
          },
        ],
      },
      'word/_rels/document.xml.rels': {
        elements: [
          {
            type: 'element',
            name: 'Relationships',
            attributes: { xmlns: 'http://schemas.openxmlformats.org/package/2006/relationships' },
            elements: [],
          },
        ],
      },
      'word/styles.xml': {
        elements: [
          {
            type: 'element',
            name: 'w:styles',
            attributes: { 'xmlns:w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' },
            elements: [],
          },
        ],
      },
      'docProps/custom.xml': {
        elements: [
          {
            type: 'element',
            name: 'Properties',
            attributes: {
              xmlns: 'http://schemas.openxmlformats.org/officeDocument/2006/custom-properties',
              'xmlns:vt': 'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes',
            },
            elements: [],
          },
        ],
      },
    },
    savedBodySectPr: null,
    headers: {},
    footers: {},
    activeHeaderIds: [],
    activeFooterIds: [],
    headerReservedWordIds: [],
    headerFooterModified: false,
    footnotes: [],
    endnotes: [],
    emptyParagraphJson,
    wordStats: {
      words: 4,
      characters: 36,
      charactersNoSpaces: 33,
      paragraphs: 1,
    },
    hasTotalPageNumber: false,
    documentOrigin: 'superdoc',
    documentModified: true,
    trackedChangeSourceIdMapByPart: {},
    hasTrackedChangeSourceIdMapProperty: false,
    customUpdatedFiles: {},
    filteredMetadataParts: {},
    deletedPartPaths: [],
    transientMedia: {},
  }
}

async function main() {
  // 1. Pure-JS Worker snapshot conversion in Node (zero DOM required).
  {
    const { SuperConverter } = await import('superdoc/converter')
    const converterApi = SuperConverter as unknown as {
      exportSnapshotToXmlParts?: (snapshot: Record<string, unknown>) => Promise<{
        xmlParts: Record<string, unknown>
        rawUpdatedDocs: Record<string, string | null>
        stripSdSpacePaths: string[]
        extraMedia: Record<string, unknown>
      }>
    }
    assert.equal(
      typeof converterApi.exportSnapshotToXmlParts,
      'function',
      'SuperConverter.exportSnapshotToXmlParts must be exported from superdoc/converter',
    )

    const snapshot = buildMinimalSnapshot()
    const result = await converterApi.exportSnapshotToXmlParts!(snapshot)
    assert.ok(result && typeof result === 'object', 'exportSnapshotToXmlParts must return a result object')
    const docXmlJson = result.xmlParts['word/document.xml']
    assert.ok(docXmlJson && typeof docXmlJson === 'object', 'exportSnapshotToXmlParts must produce word/document.xml XML-JSON')
    const serialized = JSON.stringify(docXmlJson)
    assert.match(
      serialized,
      /Worker Offload Snapshot Verification/,
      'exported word/document.xml JSON must contain paragraph text from snapshot',
    )
    assert.match(
      serialized,
      /"name":"w:document"/,
      'exported word/document.xml JSON must contain valid w:document root element',
    )
    assert.ok(result.xmlParts['word/styles.xml'], 'exportSnapshotToXmlParts must include word/styles.xml')
    assert.ok(result.xmlParts['word/_rels/document.xml.rels'], 'exportSnapshotToXmlParts must include document.xml.rels')
    assert.ok(result.extraMedia && typeof result.extraMedia === 'object', 'extraMedia must be a record object')
    assert.ok(Array.isArray(result.stripSdSpacePaths), 'stripSdSpacePaths must be an array')
  }

  // 2. Rollback switch: useWorkerXmlJsonExport=false omits exportFromSnapshot on packager.
  {
    const defaultClient = new WordExportWorkerClient()
    const defaultPackager = defaultClient.createOffloadPackager()
    assert.equal(typeof defaultPackager, 'function', 'default packager must be callable for legacy xmlParts packaging')
    assert.equal(
      typeof defaultPackager.exportFromSnapshot,
      'function',
      'default packager must expose exportFromSnapshot when useWorkerXmlJsonExport is enabled',
    )
    defaultClient.dispose()

    const rollbackClient = new WordExportWorkerClient({ useWorkerXmlJsonExport: false })
    const rollbackPackager = rollbackClient.createOffloadPackager()
    assert.equal(typeof rollbackPackager, 'function', 'rollback packager must remain callable for legacy xmlParts packaging')
    assert.equal(
      rollbackPackager.exportFromSnapshot,
      undefined,
      'rollback packager must omit exportFromSnapshot when useWorkerXmlJsonExport is false',
    )
    rollbackClient.dispose()
  }

  // 3. Cancellation / disposal: dispose() during an in-flight exportFromSnapshot resolves cleanly to null.
  {
    const fakeWorker = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
      posted: [] as unknown[],
      terminated: false,
      postMessage(message: unknown) {
        this.posted.push(message)
      },
      terminate() {
        this.terminated = true
      },
    }

    const originalWorker = globalThis.Worker
    class FakeWorker {
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: ErrorEvent) => void) | null = null
      onmessageerror: (() => void) | null = null
      addEventListener() {
        // no-op for Node unit test
      }
      removeEventListener() {
        // no-op for Node unit test
      }
      postMessage(message: unknown) {
        fakeWorker.posted.push(message)
      }
      terminate() {
        fakeWorker.terminated = true
      }
    }
    ;(globalThis as unknown as { Worker: unknown }).Worker = FakeWorker

    try {
      const client = new WordExportWorkerClient()
      const packager = client.createOffloadPackager()
      const payload = {
        ...buildMinimalSnapshot(),
        originalDocxFile: new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
        media: {},
        fonts: {},
      } as unknown as WordExportRawSnapshotPayload

      const pending = packager.exportFromSnapshot!(payload)
      // Allow prepareTransferPayloads microtask to settle before asserting dispatch
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(fakeWorker.posted.length, 1, 'exportFromSnapshot must dispatch one Worker message')
      const postedMsg = fakeWorker.posted[0] as { mode?: string; id?: number }
      assert.equal(postedMsg.mode, 'snapshot', 'dispatched message must use mode="snapshot"')
      assert.equal(typeof postedMsg.id, 'number', 'dispatched message must include numeric request id')

      client.dispose()
      const cancelledResult = await pending
      assert.equal(cancelledResult, null, 'dispose() must resolve in-flight exportFromSnapshot to null')
      assert.equal(fakeWorker.terminated, true, 'dispose() must terminate the underlying Worker')
    } finally {
      ;(globalThis as unknown as { Worker: unknown }).Worker = originalWorker
    }
  }

  // 4. Source-level contract checks on patched SuperDoc Editor.exportDocx fallback & cancellation.
  {
    const esmSrc = readFileSync(
      path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'src-CcBJnYZd.es.js'),
      'utf8',
    )
    assert.match(
      esmSrc,
      /resolvedPackager\?\.exportFromSnapshot[\s\S]*?prepareWorkerExportSnapshot[\s\S]*?console\.warn\([\s\S]*?falling back to main-thread export/,
      'Editor.exportDocx must log an explicit warning before falling back to main-thread export on Worker failure',
    )
    assert.match(
      esmSrc,
      /return await resolvedPackager\.exportFromSnapshot\(/,
      'Editor.exportDocx must return the Worker exportFromSnapshot result directly (returning null cleanly on cancellation)',
    )
  }

  console.log('word export worker snapshot tests passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
