/**
 * Unit and structural regression tests for WordEditor atomic plain-text paste.
 *
 * Covers:
 * - Single-line plain-text paste replaces selection in 1 insertText transaction
 * - Multi-line (\r\n and \n) paste builds a single open paragraph Slice(fragment, 1, 1)
 *   and dispatches exactly 1 transaction
 * - Empty lines (leading, consecutive, trailing) create empty paragraphs (null content)
 *   without calling schema.text('')
 * - Fallback to editor.commands.insertContent(normalizedText, { contentType: 'text' })
 *   when paragraph node or replaceSelection is unavailable or throws
 * - Final fallback to single insertText when both replaceSelection and insertContent fail
 * - Structural wiring in WordEditor.tsx (readClipboardText, showPasteHint, activeLoadKeyRef,
 *   insertWordPlainText, dependency array includes t, no splitBlock loop)
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  insertWordPlainText,
  normalizePlainTextLineEndings,
  type WordPlainTextPasteEditor,
  type WordPlainTextTransactionLike,
} from '../src/lightweight-office/editors/word-plain-text-paste'
import {
  MAX_WORD_CLIPBOARD_IMAGE_BYTES,
  WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT,
  WORD_CLIPBOARD_IMAGE_REJECTED_EVENT,
  WORD_CLIPBOARD_IMAGE_TOO_LARGE_HINT,
  WORD_CLIPBOARD_UNSUPPORTED_IMAGE_HINT,
  executeWordMenuPasteFallback,
  getNativeClipboardBlockedHtmlImageHint,
  hasBlockedFileProtocolImageInHtml,
  type WordClipboardEditorLike,
  type WordClipboardItemLike,
} from '../src/lightweight-office/editors/word-clipboard'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wordEditorSrc = readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'WordEditor.tsx'),
  'utf8',
)

let passed = 0
function test(name: string, fn: () => void) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

class FakeFragment {
  constructor(public readonly nodes: unknown[]) {}
  static fromArray(nodes: unknown[]): FakeFragment {
    return new FakeFragment(nodes)
  }
}

class FakeSlice {
  constructor(
    public readonly content: unknown,
    public readonly openStart: number,
    public readonly openEnd: number,
  ) {}
}

interface FakeParagraphNode {
  type: 'paragraph'
  attrs: unknown
  content: unknown
}

interface FakeTextNode {
  type: 'text'
  text: string
}

function createMockEditor(options?: {
  hasParagraph?: boolean
  throwOnReplaceSelection?: boolean
  insertContentImpl?: (text: string, opts: unknown) => unknown
  selection?: { from: number; to: number }
}) {
  const dispatched: Array<{ kind: string; args: unknown[]; scrolled: boolean }> = []
  const schemaTextCalls: string[] = []
  const insertContentCalls: Array<{ text: string; opts: unknown }> = []
  let docVersion = { id: 1 }

  const makeTr = (): WordPlainTextTransactionLike => ({
    insertText(text: string, from?: number, to?: number) {
      const record = { kind: 'insertText', args: [text, from, to], scrolled: false }
      return {
        scrollIntoView() {
          record.scrolled = true
          return record as unknown as WordPlainTextTransactionLike
        },
      }
    },
    replaceSelection(slice: unknown) {
      if (options?.throwOnReplaceSelection) {
        throw new Error('replaceSelection failed')
      }
      const record = { kind: 'replaceSelection', args: [slice], scrolled: false }
      return {
        scrollIntoView() {
          record.scrolled = true
          return record as unknown as WordPlainTextTransactionLike
        },
      }
    },
  })

  const state = {
    get doc() {
      return {
        ...docVersion,
        content: new FakeFragment([]),
      }
    },
    schema: {
      nodes: options?.hasParagraph === false
        ? {}
        : {
            paragraph: {
              create(attrs: unknown, content: unknown): FakeParagraphNode {
                return { type: 'paragraph', attrs, content }
              },
            },
          },
      text(text: string): FakeTextNode {
        if (text === '') {
          throw new RangeError('Empty text nodes are not allowed')
        }
        schemaTextCalls.push(text)
        return { type: 'text', text }
      },
    },
    selection: {
      from: options?.selection?.from ?? 3,
      to: options?.selection?.to ?? 9,
      content: () => new FakeSlice(new FakeFragment([]), 0, 0),
    },
    get tr() {
      return makeTr()
    },
  }

  const editor: WordPlainTextPasteEditor = {
    state,
    view: {
      state,
      dispatch(tr: unknown) {
        dispatched.push(tr as { kind: string; args: unknown[]; scrolled: boolean })
        docVersion = { id: docVersion.id + 1 }
      },
    },
    commands: options?.insertContentImpl
      ? {
          insertContent(text: unknown, opts: unknown) {
            insertContentCalls.push({ text: String(text), opts })
            const res = options.insertContentImpl!(String(text), opts)
            if (res !== false) {
              docVersion = { id: docVersion.id + 1 }
            }
            return res
          },
        }
      : undefined,
  }

  return { editor, dispatched, schemaTextCalls, insertContentCalls }
}

test('normalizePlainTextLineEndings normalizes CRLF and CR to LF', () => {
  assert.equal(normalizePlainTextLineEndings('a\r\nb\rc\nd'), 'a\nb\nc\nd')
  assert.equal(normalizePlainTextLineEndings('single line'), 'single line')
})

test('single-line plain text replaces selection in 1 insertText transaction', () => {
  const { editor, dispatched } = createMockEditor({ selection: { from: 4, to: 10 } })
  const ok = insertWordPlainText(editor, 'PLAIN_SINGLE_LINE')
  assert.equal(ok, true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].kind, 'insertText')
  assert.deepEqual(dispatched[0].args, ['PLAIN_SINGLE_LINE', 4, 10])
  assert.equal(dispatched[0].scrolled, true)
})

test('empty clipboard text returns false without dispatching', () => {
  const { editor, dispatched } = createMockEditor()
  assert.equal(insertWordPlainText(editor, ''), false)
  assert.equal(dispatched.length, 0)
})

test('multi-line text with CRLF and LF dispatches 1 atomic open paragraph Slice', () => {
  const { editor, dispatched, schemaTextCalls } = createMockEditor()
  const ok = insertWordPlainText(editor, 'Line 1\r\nLine 2\nLine 3\r\nLine 4')
  assert.equal(ok, true)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].kind, 'replaceSelection')
  assert.equal(dispatched[0].scrolled, true)

  const slice = dispatched[0].args[0] as FakeSlice
  assert.ok(slice instanceof FakeSlice)
  assert.equal(slice.openStart, 1)
  assert.equal(slice.openEnd, 1)

  const fragment = slice.content as FakeFragment
  assert.ok(fragment instanceof FakeFragment)
  assert.equal(fragment.nodes.length, 4)
  assert.deepEqual(
    fragment.nodes.map((node) => ((node as FakeParagraphNode).content as FakeTextNode).text),
    ['Line 1', 'Line 2', 'Line 3', 'Line 4'],
  )
  assert.deepEqual(schemaTextCalls, ['Line 1', 'Line 2', 'Line 3', 'Line 4'])
})

test('consecutive, leading, and trailing empty lines create null-content paragraphs without schema.text("")', () => {
  const { editor, dispatched, schemaTextCalls } = createMockEditor()
  const ok = insertWordPlainText(editor, '\nLineA\n\nLineC\r\n')
  assert.equal(ok, true)
  assert.equal(dispatched.length, 1)

  const slice = dispatched[0].args[0] as FakeSlice
  const fragment = slice.content as FakeFragment
  const paragraphs = fragment.nodes as FakeParagraphNode[]
  assert.equal(paragraphs.length, 5)
  assert.equal(paragraphs[0].content, null)
  assert.equal((paragraphs[1].content as FakeTextNode).text, 'LineA')
  assert.equal(paragraphs[2].content, null)
  assert.equal((paragraphs[3].content as FakeTextNode).text, 'LineC')
  assert.equal(paragraphs[4].content, null)
  assert.deepEqual(schemaTextCalls, ['LineA', 'LineC'])
})

test('falls back to commands.insertContent when replaceSelection throws', () => {
  const { editor, dispatched, insertContentCalls } = createMockEditor({
    throwOnReplaceSelection: true,
    insertContentImpl: () => true,
  })
  const ok = insertWordPlainText(editor, 'First\r\nSecond')
  assert.equal(ok, true)
  assert.equal(dispatched.length, 0)
  assert.equal(insertContentCalls.length, 1)
  assert.equal(insertContentCalls[0].text, 'First\nSecond')
  assert.deepEqual(insertContentCalls[0].opts, { contentType: 'text' })
})

test('falls back to single insertText when paragraph schema is missing and insertContent returns false', () => {
  const { editor, dispatched, insertContentCalls } = createMockEditor({
    hasParagraph: false,
    insertContentImpl: () => false,
    selection: { from: 2, to: 5 },
  })
  const ok = insertWordPlainText(editor, 'Alpha\r\nBeta')
  assert.equal(ok, true)
  assert.equal(insertContentCalls.length, 1)
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].kind, 'insertText')
  assert.deepEqual(dispatched[0].args, ['Alpha\nBeta', 2, 5])
  assert.equal(dispatched[0].scrolled, true)
})

test('WordEditor.tsx wires pastePlainText through word-clipboard.ts to readClipboardText, pasteHint, loadKey guard, and insertWordPlainText', () => {
  const wordClipboardSrc = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'word-clipboard.ts'),
    'utf8',
  )
  assert.match(wordClipboardSrc, /import \{ insertWordPlainText.* \} from '\.\/word-plain-text-paste'/)
  assert.match(wordClipboardSrc, /insertWordPlainText\(/)
  assert.match(wordEditorSrc, /pastePlainTextIntoWordEditor/)
  const pasteFnMatch = wordEditorSrc.match(/const pastePlainText = async \([^)]*\): Promise<void> => \{[\s\S]*?\n    \}/)
  assert.ok(pasteFnMatch, 'Expected pastePlainText definition in WordEditor.tsx')
  const pasteFnBody = pasteFnMatch[0]
  assert.match(pasteFnBody, /capturedLoadKey = activeLoadKeyRef\.current/)
  assert.match(pasteFnBody, /readClipboardText\(\)/)
  assert.match(pasteFnBody, /activeLoadKeyRef\.current !== capturedLoadKey|activeLoadKeyRef\.current === capturedLoadKey/)
  assert.match(pasteFnBody, /t\('menu\.pasteHint'\)/)
  assert.doesNotMatch(pasteFnBody, /splitBlock/)
  assert.doesNotMatch(pasteFnBody, /navigator\.clipboard\.readText/)
})

test('WordEditor.tsx wires menu paste fallback through executeWordMenuPasteFallback with async-unconfirmed guard and no duplicate insertContent loop', () => {
  const wordClipboardSrc = readFileSync(
    path.join(root, 'src', 'lightweight-office', 'editors', 'word-clipboard.ts'),
    'utf8',
  )
  assert.match(wordClipboardSrc, /if \(outcome === 'async-unconfirmed' \|\| !text\)/)
  assert.match(wordEditorSrc, /executeWordMenuPasteFallback\(/)
  const pasteActionMatch = wordEditorSrc.match(/if \(action === 'paste'\) \{[\s\S]*?return true\r?\n      \}/)
  assert.ok(pasteActionMatch, 'Expected action === "paste" branch in WordEditor.tsx')
  const pasteActionBody = pasteActionMatch[0]
  assert.match(pasteActionBody, /executeWordMenuPasteFallback\(/)
  assert.doesNotMatch(pasteActionBody, /commands\?\.insertContent/)
  assert.doesNotMatch(pasteActionBody, /state\.tr\.insertText/)
})

async function testAsync(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

function withFakeClipboardGlobals<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>
  const prevDT = g.DataTransfer
  const prevCE = g.ClipboardEvent
  const prevFile = g.File

  class FakeDataTransfer {
    readonly data = new Map<string, string>()
    readonly files: unknown[] = []
    readonly items = { add: (file: unknown) => this.files.push(file) }
    setData(type: string, value: string) {
      this.data.set(type, value)
    }
    getData(type: string) {
      return this.data.get(type) ?? ''
    }
  }

  class FakeClipboardEvent {
    readonly type: string
    readonly clipboardData: unknown
    defaultPrevented = false
    constructor(type: string, init: { clipboardData?: unknown } = {}) {
      this.type = type
      this.clipboardData = init.clipboardData
    }
    preventDefault() {
      this.defaultPrevented = true
    }
  }

  g.DataTransfer = FakeDataTransfer
  g.ClipboardEvent = FakeClipboardEvent
  if (typeof g.File === 'undefined') {
    g.File = class FakeFile {
      readonly name: string
      readonly type: string | undefined
      constructor(_parts: unknown[], name: string, opts?: { type?: string }) {
        this.name = name
        this.type = opts?.type
      }
    }
  }

  return fn().finally(() => {
    if (prevDT === undefined) delete g.DataTransfer
    else g.DataTransfer = prevDT
    if (prevCE === undefined) delete g.ClipboardEvent
    else g.ClipboardEvent = prevCE
    if (prevFile === undefined) delete g.File
    else g.File = prevFile
  })
}

function makeClipboardItem(entries: Record<string, string>): WordClipboardItemLike {
  return {
    types: Object.keys(entries),
    async getType(type: string): Promise<Blob> {
      const value = entries[type] ?? ''
      return { text: async () => value } as unknown as Blob
    },
  }
}

async function runAsyncTests() {
  await testAsync(
    'menu paste blocks plain-text double-write when async rich paste calls preventDefault() and mutates doc after 40ms with non-empty text/plain',
    async () => {
      await withFakeClipboardGlobals(async () => {
        const mock = createMockEditor()
        const docEntries: string[] = []
        let richDoc = { id: 1, entries: docEntries }
        let triggerAsyncRichPaste!: () => void
        const richPasteGate = new Promise<void>((resolve) => {
          triggerAsyncRichPaste = resolve
        })

        const dom = {
          dispatchEvent(event: { preventDefault(): void }) {
            event.preventDefault()
            void richPasteGate.then(() => {
              docEntries.push('RICH_HTML_PASTE')
              richDoc = { id: 2, entries: [...docEntries] }
            })
            return false
          },
        }

        const editor: WordClipboardEditorLike = {
          ...(mock.editor as unknown as WordClipboardEditorLike),
          state: {
            ...(mock.editor.state as unknown as NonNullable<WordClipboardEditorLike['state']>),
            get doc() {
              return richDoc
            },
          },
          view: {
            ...(mock.editor.view as unknown as NonNullable<WordClipboardEditorLike['view']>),
            dom: dom as unknown as HTMLElement,
            state: {
              ...(mock.editor.state as unknown as NonNullable<WordClipboardEditorLike['state']>),
              get doc() {
                return richDoc
              },
            },
            dispatch(tr: unknown) {
              docEntries.push('PLAIN_TEXT_FALLBACK')
              mock.editor.view?.dispatch?.(tr)
            },
          },
        }

        let plainTextReadCalls = 0
        const hints: string[] = []
        const result = await executeWordMenuPasteFallback({
          hint: 'Press Ctrl+V to paste',
          isCurrent: () => true,
          getEditor: () => editor,
          armDirtyTracking: () => {},
          focusEditor: () => {},
          onHint: (msg) => hints.push(msg),
          readClipboardItems: async () => [
            makeClipboardItem({
              'text/html': '<p><b>Rich</b></p>',
              'text/plain': 'Rich fallback text',
            }),
          ],
          readPlainText: async () => {
            plainTextReadCalls += 1
            return { ok: true, text: 'Rich fallback text' }
          },
          asyncSettleMs: 15,
          asyncPollMs: 5,
        })

        assert.equal(result, false)
        assert.equal(plainTextReadCalls, 0, 'must not call readPlainText when rich paste is async-unconfirmed')
        assert.equal(mock.dispatched.length, 0, 'must not dispatch plain-text transaction')
        assert.deepEqual(hints, ['Press Ctrl+V to paste'])

        // Release the async rich paste after the settle window and verify single insertion only.
        triggerAsyncRichPaste()
        await richPasteGate
        await Promise.resolve()
        assert.deepEqual(docEntries, ['RICH_HTML_PASTE'])
        assert.equal(richDoc.id, 2)
      })
    },
  )

  await testAsync(
    'menu paste shows hint without plain-text double-write when preventDefault() rich listener fails asynchronously with no doc change',
    async () => {
      await withFakeClipboardGlobals(async () => {
        const mock = createMockEditor()
        const initialDoc = { id: 1 }
        const dom = {
          dispatchEvent(event: { preventDefault(): void }) {
            event.preventDefault()
            return false
          },
        }
        const editor: WordClipboardEditorLike = {
          ...(mock.editor as unknown as WordClipboardEditorLike),
          state: {
            ...(mock.editor.state as unknown as NonNullable<WordClipboardEditorLike['state']>),
            doc: initialDoc,
          },
          view: {
            ...(mock.editor.view as unknown as NonNullable<WordClipboardEditorLike['view']>),
            dom: dom as unknown as HTMLElement,
            state: {
              ...(mock.editor.state as unknown as NonNullable<WordClipboardEditorLike['state']>),
              doc: initialDoc,
            },
          },
        }

        let plainTextReadCalls = 0
        const hints: string[] = []
        const result = await executeWordMenuPasteFallback({
          hint: 'Press Ctrl+V to paste',
          isCurrent: () => true,
          getEditor: () => editor,
          armDirtyTracking: () => {},
          focusEditor: () => {},
          onHint: (msg) => hints.push(msg),
          readClipboardItems: async () => [
            makeClipboardItem({
              'text/html': '<p>Broken rich</p>',
              'text/plain': 'Should not double-insert',
            }),
          ],
          readPlainText: async () => {
            plainTextReadCalls += 1
            return { ok: true, text: 'Should not double-insert' }
          },
          asyncSettleMs: 15,
          asyncPollMs: 5,
        })

        assert.equal(result, false)
        assert.equal(plainTextReadCalls, 0)
        assert.equal(mock.dispatched.length, 0)
        assert.deepEqual(hints, ['Press Ctrl+V to paste'])
      })
    },
  )

  await testAsync(
    'menu paste falls back to single-transaction insertWordPlainText when rich paste is unhandled and text/plain is multi-line',
    async () => {
      await withFakeClipboardGlobals(async () => {
        const mock = createMockEditor()
        const dom = {
          dispatchEvent() {
            return true
          },
        }
        const editor: WordClipboardEditorLike = {
          ...(mock.editor as unknown as WordClipboardEditorLike),
          view: {
            ...(mock.editor.view as unknown as NonNullable<WordClipboardEditorLike['view']>),
            dom: dom as unknown as HTMLElement,
          },
        }

        let plainTextReadCalls = 0
        const hints: string[] = []
        const result = await executeWordMenuPasteFallback({
          hint: 'Press Ctrl+V to paste',
          isCurrent: () => true,
          getEditor: () => editor,
          armDirtyTracking: () => {},
          focusEditor: () => {},
          onHint: (msg) => hints.push(msg),
          readClipboardItems: async () => [
            makeClipboardItem({
              'text/html': '<p>Line 1</p><p>Line 2</p>',
              'text/plain': 'Line 1\r\nLine 2',
            }),
          ],
          readPlainText: async () => {
            plainTextReadCalls += 1
            return { ok: true, text: 'Line 1\r\nLine 2' }
          },
        })

        assert.equal(result, true)
        assert.equal(plainTextReadCalls, 0, 'must reuse already-read text/plain without calling readPlainText again')
        assert.deepEqual(hints, [])
        assert.equal(mock.dispatched.length, 1)
        assert.equal(mock.dispatched[0].kind, 'replaceSelection')
        assert.deepEqual(mock.schemaTextCalls, ['Line 1', 'Line 2'])
      })
    },
  )

  await testAsync(
    'SuperConverter handleDocxPaste handles MsoNormal HTML without <style> and inserts paragraph text without throwing',
    async () => {
      const jsdomSpec = 'jsdom'
      const jsdomModule = await import(jsdomSpec) as {
        JSDOM: new (html: string) => { window: { document: Document; Node: unknown } }
      }
      const dom = new jsdomModule.JSDOM('<!doctype html><html><body></body></html>')
      const g = globalThis as Record<string, unknown>
      const prevDocument = g.document
      const prevNode = g.Node
      g.document = dom.window.document
      g.Node = dom.window.Node
      try {
        const superConverterUrl = pathToFileURL(
          path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'SuperConverter-SsIUcBUk.es.js'),
        ).href
        const mod = await import(superConverterUrl) as {
          aa: (
            ctx: { editor: unknown; view: unknown },
            html: string,
            plainText: string,
          ) => boolean
          Tl: new (spec: Record<string, unknown>) => unknown
        }
        const handleClipboardPaste = mod.aa
        const dispatched: Array<{ doc: { textContent: string }; inheritMarks: boolean }> = []
        const testSchema = new mod.Tl({
          nodes: {
            doc: { content: 'block+' },
            paragraph: {
              group: 'block',
              content: 'inline*',
              parseDOM: [{ tag: 'p' }],
              toDOM: () => ['p', 0],
            },
            text: { group: 'inline' },
          },
          marks: {},
        })

        const view = {
          state: {
            tr: {
              doc: { descendants: () => {} },
              replaceSelectionWith(docNode: { textContent: string }, inheritMarks: boolean) {
                return {
                  doc: {
                    descendants: () => {},
                    textContent: docNode.textContent,
                  },
                  __insertedDoc: docNode,
                  __inheritMarks: inheritMarks,
                }
              },
            },
          },
          dispatch(tr: { __insertedDoc: { textContent: string }; __inheritMarks: boolean }) {
            dispatched.push({ doc: tr.__insertedDoc, inheritMarks: tr.__inheritMarks })
          },
        }
        const editor = {
          options: { mode: 'docx' },
          converter: { convertedXml: true },
          schema: testSchema,
          view,
        }

        const htmlWithoutStyle = '<p class="MsoNormal">Outlook paste without style tag</p>'
        const handled = handleClipboardPaste({ editor, view }, htmlWithoutStyle, '')
        assert.equal(handled, true)
        assert.equal(dispatched.length, 1)
        assert.match(dispatched[0].doc.textContent, /Outlook paste without style tag/)
      } finally {
        if (prevDocument === undefined) {
          delete g.document
        } else {
          g.document = prevDocument
        }
        if (prevNode === undefined) {
          delete g.Node
        } else {
          g.Node = prevNode
        }
      }
    },
  )

  await testAsync(
    'SuperConverter handlePaste consumes image/png via FileReader.readAsDataURL in 1 transaction and rejects image/svg+xml and >25 MiB images with feedback',
    async () => {
      const superConverterUrl = pathToFileURL(
        path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'SuperConverter-SsIUcBUk.es.js'),
      ).href
      const mod = await import(superConverterUrl) as {
        sa: (opts: { editor: unknown; rules: unknown[] }) => {
          props: {
            handlePaste: (view: unknown, event: unknown, slice: unknown) => boolean
          }
        }
      }
      const inputRulesPlugin = mod.sa

      // Minimal valid 1x1 PNG (67 bytes).
      const pngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII='
      const pngBytes = Uint8Array.from(Buffer.from(pngBase64, 'base64'))

      const g = globalThis as Record<string, unknown>
      const prevFileReader = g.FileReader
      class FakeFileReader {
        result: string | null = null
        error: Error | null = null
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        readAsDataURL(file: { type: string; arrayBuffer?: () => Promise<ArrayBuffer> }) {
          queueMicrotask(() => {
            this.result = `data:${file.type};base64,${pngBase64}`
            if (this.onload) {
              this.onload()
            }
          })
        }
      }
      g.FileReader = FakeFileReader

      try {
        const dispatchedImages: Array<{ attrs: Record<string, unknown>; scrolled: boolean }> = []
        const rejectedEvents: Array<{ reason?: string; mimeType?: string; size?: number }> = []
        const dom = {
          dispatchEvent(event: Event) {
            if (event.type === WORD_CLIPBOARD_IMAGE_REJECTED_EVENT) {
              const detail = (event as CustomEvent<{ reason?: string; mimeType?: string; size?: number }>).detail
              rejectedEvents.push(detail)
            }
            return true
          },
        }
        const view = {
          dom,
          isDestroyed: false,
          state: {
            schema: {
              nodes: {
                image: {
                  create(attrs: Record<string, unknown>) {
                    return { type: { name: 'image' }, attrs }
                  },
                },
              },
            },
            get tr() {
              return {
                replaceSelectionWith(node: { attrs: Record<string, unknown> }) {
                  const record = { attrs: node.attrs, scrolled: false }
                  return {
                    scrollIntoView() {
                      record.scrolled = true
                      return record
                    },
                  }
                },
              }
            },
          },
          dispatch(tr: { attrs: Record<string, unknown>; scrolled: boolean }) {
            dispatchedImages.push(tr)
          },
        }
        const editor = {
          isDestroyed: false,
          options: { mode: 'docx' },
          view,
        }
        const plugin = inputRulesPlugin({ editor, rules: [] })
        const emptySlice = { content: { content: [] } }

        // 1. Valid image/png file -> returns true and inserts 1 image node with data: URI and 1x1 dimensions.
        const pngFile = { name: 'screenshot.png', type: 'image/png', size: pngBytes.byteLength }
        const pngHandled = plugin.props.handlePaste(
          view,
          {
            clipboardData: {
              getData: () => '',
              files: [pngFile],
            },
          },
          emptySlice,
        )
        assert.equal(pngHandled, true)
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
        assert.equal(dispatchedImages.length, 1)
        assert.equal(dispatchedImages[0].scrolled, true)
        assert.equal(dispatchedImages[0].attrs.src, `data:image/png;base64,${pngBase64}`)
        assert.deepEqual(dispatchedImages[0].attrs.size, { width: 1, height: 1 })
        assert.equal(rejectedEvents.length, 0)

        // 2. image/svg+xml -> rejected with unsupported-type feedback and 0 new image nodes.
        const svgFile = { name: 'xss.svg', type: 'image/svg+xml', size: 128 }
        plugin.props.handlePaste(
          view,
          {
            clipboardData: {
              getData: () => '',
              files: [svgFile],
            },
          },
          emptySlice,
        )
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
        assert.equal(dispatchedImages.length, 1, 'SVG must not insert an image node')
        assert.equal(rejectedEvents.length, 1)
        assert.equal(rejectedEvents[0].reason, 'unsupported-type')
        assert.equal(rejectedEvents[0].mimeType, 'image/svg+xml')

        // 3. > 25 MiB image/png -> rejected with too-large feedback and 0 new image nodes.
        const oversizedPng = {
          name: 'huge.png',
          type: 'image/png',
          size: MAX_WORD_CLIPBOARD_IMAGE_BYTES + 1,
        }
        plugin.props.handlePaste(
          view,
          {
            clipboardData: {
              getData: () => '',
              files: [oversizedPng],
            },
          },
          emptySlice,
        )
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
        assert.equal(dispatchedImages.length, 1, 'Oversized image must not insert an image node')
        assert.equal(rejectedEvents.length, 2)
        assert.equal(rejectedEvents[1].reason, 'too-large')
      } finally {
        if (prevFileReader === undefined) {
          delete g.FileReader
        } else {
          g.FileReader = prevFileReader
        }
      }
    },
  )

  await testAsync(
    'word-clipboard menu paste rejects image/svg+xml and >25 MiB images and reports CSP-blocked file:/// CF_HTML images in Simplified Chinese',
    async () => {
      await withFakeClipboardGlobals(async () => {
        const makeBinaryClipboardItem = (mime: string, size: number): WordClipboardItemLike => ({
          types: [mime],
          async getType(): Promise<Blob> {
            return {
              size,
              type: mime,
              text: async () => '',
            } as unknown as Blob
          },
        })

        // Fake File preserving explicit size when Blob is mocked in Node.
        const g = globalThis as Record<string, unknown>
        const prevFile = g.File
        g.File = class SizedFakeFile {
          readonly name: string
          readonly type: string
          readonly size: number
          constructor(parts: Array<{ size?: number }>, name: string, opts?: { type?: string }) {
            this.name = name
            this.type = opts?.type ?? ''
            this.size = parts.reduce((sum, part) => sum + (part?.size ?? 0), 0)
          }
        }

        try {
          const mock = createMockEditor()
          let dispatchCalls = 0
          let docState = { id: 1 }
          const dom = {
            dispatchEvent(event: { preventDefault(): void }) {
              dispatchCalls += 1
              event.preventDefault()
              docState = { id: docState.id + 1 }
              return false
            },
          }
          const editor: WordClipboardEditorLike = {
            ...(mock.editor as unknown as WordClipboardEditorLike),
            state: {
              ...(mock.editor.state as unknown as NonNullable<WordClipboardEditorLike['state']>),
              get doc() {
                return docState
              },
            },
            view: {
              ...(mock.editor.view as unknown as NonNullable<WordClipboardEditorLike['view']>),
              dom: dom as unknown as HTMLElement,
              state: {
                ...(mock.editor.state as unknown as NonNullable<WordClipboardEditorLike['state']>),
                get doc() {
                  return docState
                },
              },
            },
          }

          // 1. SVG rejected with Simplified Chinese hint and no paste dispatched.
          const svgHints: string[] = []
          const svgRes = await executeWordMenuPasteFallback({
            hint: '请按 Ctrl+V 粘贴',
            isCurrent: () => true,
            getEditor: () => editor,
            armDirtyTracking: () => {},
            focusEditor: () => {},
            onHint: (msg) => svgHints.push(msg),
            readClipboardItems: async () => [makeBinaryClipboardItem('image/svg+xml', 256)],
            readPlainText: async () => ({ ok: true, text: '' }),
          })
          assert.equal(svgRes, false)
          assert.equal(dispatchCalls, 0)
          assert.deepEqual(svgHints, [WORD_CLIPBOARD_UNSUPPORTED_IMAGE_HINT])

          // 2. > 25 MiB PNG rejected with Simplified Chinese hint and no paste dispatched.
          const bigHints: string[] = []
          const bigRes = await executeWordMenuPasteFallback({
            hint: '请按 Ctrl+V 粘贴',
            isCurrent: () => true,
            getEditor: () => editor,
            armDirtyTracking: () => {},
            focusEditor: () => {},
            onHint: (msg) => bigHints.push(msg),
            readClipboardItems: async () => [
              makeBinaryClipboardItem('image/png', MAX_WORD_CLIPBOARD_IMAGE_BYTES + 1024),
            ],
            readPlainText: async () => ({ ok: true, text: '' }),
          })
          assert.equal(bigRes, false)
          assert.equal(dispatchCalls, 0)
          assert.deepEqual(bigHints, [WORD_CLIPBOARD_IMAGE_TOO_LARGE_HINT])

          // 3. Valid PNG dispatches synthetic paste event and returns true.
          const pngHints: string[] = []
          const pngRes = await executeWordMenuPasteFallback({
            hint: '请按 Ctrl+V 粘贴',
            isCurrent: () => true,
            getEditor: () => editor,
            armDirtyTracking: () => {},
            focusEditor: () => {},
            onHint: (msg) => pngHints.push(msg),
            readClipboardItems: async () => [makeBinaryClipboardItem('image/png', 1024)],
            readPlainText: async () => ({ ok: true, text: '' }),
          })
          assert.equal(pngRes, true)
          assert.equal(dispatchCalls, 1)
          assert.deepEqual(pngHints, [])

          // 4. External CF_HTML with file:/// image emits CSP notice in Simplified Chinese.
          const cfHtml = '<p class="MsoNormal"><img src="file:///C:/Temp/msohtmlclip1/clip_image001.png"></p>'
          assert.equal(hasBlockedFileProtocolImageInHtml(cfHtml), true)
          assert.equal(
            getNativeClipboardBlockedHtmlImageHint({
              getData: (type: string) => (type === 'text/html' ? cfHtml : ''),
              files: [] as unknown as FileList,
            } as unknown as DataTransfer),
            WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT,
          )
          const cfHints: string[] = []
          const cfRes = await executeWordMenuPasteFallback({
            hint: '请按 Ctrl+V 粘贴',
            isCurrent: () => true,
            getEditor: () => editor,
            armDirtyTracking: () => {},
            focusEditor: () => {},
            onHint: (msg) => cfHints.push(msg),
            readClipboardItems: async () => [makeClipboardItem({ 'text/html': cfHtml })],
            readPlainText: async () => ({ ok: true, text: '' }),
          })
          assert.equal(cfRes, true)
          assert.deepEqual(cfHints, [WORD_CLIPBOARD_FILE_URI_BLOCKED_HINT])

          // 5. Production CSP in src-tauri/tauri.conf.json remains strict.
          const tauriConf = readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')
          assert.match(tauriConf, /img-src 'self' data: blob:;/)
        } finally {
          g.File = prevFile
        }
      })
    },
  )

  await testAsync(
    'SuperConverter ESM & CJS chunks do not hijack mixed HTML table + plainText + clipboard.files PNG and still embed pure-image and img-only HTML pastes',
    async () => {
      const jsdomSpec = 'jsdom'
      const jsdomModule = await import(jsdomSpec) as {
        JSDOM: new (html: string) => { window: { document: Document; Node: unknown } }
      }
      const jsdomInstance = new jsdomModule.JSDOM('<!doctype html><html><body></body></html>')
      const superConverterEsmUrl = pathToFileURL(
        path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'SuperConverter-SsIUcBUk.es.js'),
      ).href
      const esmMod = await import(superConverterEsmUrl) as {
        sa: (opts: { editor: unknown; rules: unknown[] }) => {
          props: {
            handlePaste: (view: unknown, event: unknown, slice: unknown) => boolean
          }
        }
        Tl: new (spec: Record<string, unknown>) => unknown
      }
      const cjsRequire = createRequire(import.meta.url)
      const cjsMod = cjsRequire(
        path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks', 'SuperConverter-BvRRLlhT.cjs'),
      ) as {
        inputRulesPlugin: (opts: { editor: unknown; rules: unknown[] }) => {
          props: {
            handlePaste: (view: unknown, event: unknown, slice: unknown) => boolean
          }
        }
        Schema: new (spec: Record<string, unknown>) => unknown
      }

      const pngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII='
      const pngBytes = Uint8Array.from(Buffer.from(pngBase64, 'base64'))

      const g = globalThis as Record<string, unknown>
      const prevFileReader = g.FileReader
      const prevDocument = g.document
      const prevNode = g.Node
      let fileReaderCalls = 0
      class CountingFakeFileReader {
        result: string | null = null
        error: Error | null = null
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        readAsDataURL(file: { type: string }) {
          fileReaderCalls += 1
          queueMicrotask(() => {
            this.result = `data:${file.type};base64,${pngBase64}`
            if (this.onload) {
              this.onload()
            }
          })
        }
      }
      g.FileReader = CountingFakeFileReader
      g.document = jsdomInstance.window.document
      g.Node = jsdomInstance.window.Node

      try {
        const chunks: Array<{
          label: string
          SchemaCtor: new (spec: Record<string, unknown>) => unknown
          createPlugin: (opts: { editor: unknown; rules: unknown[] }) => {
            props: {
              handlePaste: (view: unknown, event: unknown, slice: unknown) => boolean
            }
          }
        }> = [
          { label: 'ESM', SchemaCtor: esmMod.Tl, createPlugin: esmMod.sa },
          { label: 'CJS', SchemaCtor: cjsMod.Schema, createPlugin: cjsMod.inputRulesPlugin },
        ]

        for (const { label, SchemaCtor, createPlugin } of chunks) {
          fileReaderCalls = 0
          const testSchema = new SchemaCtor({
            nodes: {
              doc: { content: 'block+' },
              paragraph: {
                group: 'block',
                content: 'inline*',
                parseDOM: [{ tag: 'p' }, { tag: 'td' }, { tag: 'th' }],
                toDOM: () => ['p', 0],
              },
              text: { group: 'inline' },
            },
            marks: {},
          })
          const dispatchedImages: Array<{ attrs: Record<string, unknown>; scrolled: boolean }> = []
          const dispatchedRich: Array<{ textContent: string }> = []
          const rejectedEvents: Array<{ reason?: string; mimeType?: string }> = []
          const dom = {
            dispatchEvent(event: Event) {
              if (event.type === WORD_CLIPBOARD_IMAGE_REJECTED_EVENT) {
                const detail = (event as CustomEvent<{ reason?: string; mimeType?: string }>).detail
                rejectedEvents.push(detail)
              }
              return true
            },
          }
          const view = {
            dom,
            isDestroyed: false,
            state: {
              selection: {
                $from: {
                  depth: 0,
                  node: () => ({ type: { name: 'doc' } }),
                },
              },
              schema: {
                nodes: {
                  image: {
                    create(attrs: Record<string, unknown>) {
                      return { type: { name: 'image' }, attrs }
                    },
                  },
                },
              },
              get tr() {
                return {
                  doc: { descendants: () => {} },
                  replaceSelectionWith(node: { type?: { name?: string }; attrs?: Record<string, unknown>; textContent?: string }) {
                    if (node?.type?.name === 'image' && node.attrs) {
                      const record = { kind: 'image', attrs: node.attrs, scrolled: false }
                      return {
                        scrollIntoView() {
                          record.scrolled = true
                          return record
                        },
                      }
                    }
                    const textContent = typeof node?.textContent === 'string' ? node.textContent : ''
                    return {
                      kind: 'rich',
                      doc: { descendants: () => {}, textContent },
                      textContent,
                    }
                  },
                }
              },
            },
            dispatch(tr: { kind?: string; attrs?: Record<string, unknown>; scrolled?: boolean; textContent?: string }) {
              if (tr.kind === 'image' && tr.attrs) {
                dispatchedImages.push({ attrs: tr.attrs, scrolled: Boolean(tr.scrolled) })
              } else if (tr.kind === 'rich') {
                dispatchedRich.push({ textContent: tr.textContent ?? '' })
              }
            },
          }
          const editor = {
            isDestroyed: false,
            options: { mode: 'docx' },
            schema: testSchema,
            view,
          }
          const plugin = createPlugin({ editor, rules: [] })
          const emptySlice = { content: { content: [] } }
          const pngFile = { name: 'excel-snapshot.png', type: 'image/png', size: pngBytes.byteLength }

          // Case 1: Excel/Office mixed HTML table + plainText + clipboard.files PNG must NOT be hijacked as static image.
          const mixedResult = plugin.props.handlePaste(
            view,
            {
              clipboardData: {
                getData(type: string) {
                  if (type === 'text/html') {
                    return '<table><tr><td>Q1</td><td>100</td></tr></table>'
                  }
                  if (type === 'text/plain') {
                    return 'Q1\t100'
                  }
                  return ''
                },
                files: [pngFile],
              },
            },
            emptySlice,
          )
          await new Promise<void>((resolve) => setTimeout(resolve, 10))
          assert.equal(mixedResult, true, `${label}: downstream handleClipboardPaste should handle mixed HTML table paste`)
          assert.equal(fileReaderCalls, 0, `${label}: FileReader must not run for mixed HTML table paste`)
          assert.equal(dispatchedImages.length, 0, `${label}: mixed HTML table paste must not insert static image node`)
          assert.equal(dispatchedRich.length, 1, `${label}: downstream handleClipboardPaste should dispatch parsed HTML content`)
          assert.match(dispatchedRich[0].textContent, /Q1.*100/, `${label}: parsed HTML table text should be preserved`)
          assert.equal(rejectedEvents.length, 0, `${label}: mixed HTML table paste must not emit image rejection`)

          // Case 2: Pure image paste (empty html & plainText) embeds 1 image node in 1 transaction.
          const pureHandled = plugin.props.handlePaste(
            view,
            {
              clipboardData: {
                getData: () => '',
                files: [pngFile],
              },
            },
            emptySlice,
          )
          assert.equal(pureHandled, true, `${label}: pure PNG paste should return true`)
          await new Promise<void>((resolve) => setTimeout(resolve, 10))
          assert.equal(dispatchedImages.length, 1, `${label}: pure PNG paste should dispatch 1 image transaction`)
          assert.equal(dispatchedImages[0].attrs.src, `data:image/png;base64,${pngBase64}`)
          assert.deepEqual(dispatchedImages[0].attrs.size, { width: 1, height: 1 })

          // Case 3: Browser "Copy Image" HTML containing only <img> + empty plainText + clipboard.files PNG embeds bitmap.
          const imgOnlyHtmlHandled = plugin.props.handlePaste(
            view,
            {
              clipboardData: {
                getData(type: string) {
                  if (type === 'text/html') {
                    return '<meta charset="utf-8"><!--StartFragment--><img src="https://example.com/pic.png" alt="pic"><!--EndFragment-->'
                  }
                  return ''
                },
                files: [pngFile],
              },
            },
            emptySlice,
          )
          assert.equal(imgOnlyHtmlHandled, true, `${label}: img-only HTML + PNG should return true`)
          await new Promise<void>((resolve) => setTimeout(resolve, 10))
          assert.equal(dispatchedImages.length, 2, `${label}: img-only HTML + PNG should dispatch bitmap image node`)
          assert.equal(dispatchedImages[1].attrs.src, `data:image/png;base64,${pngBase64}`)

          // Rejections still work on both chunks.
          const svgHandled = plugin.props.handlePaste(
            view,
            {
              clipboardData: {
                getData: () => '',
                files: [{ name: 'bad.svg', type: 'image/svg+xml', size: 64 }],
              },
            },
            emptySlice,
          )
          assert.equal(svgHandled, true, `${label}: pure SVG rejection should intercept paste`)
          assert.equal(rejectedEvents.length, 1)
          assert.equal(rejectedEvents[0].reason, 'unsupported-type')
        }
      } finally {
        if (prevFileReader === undefined) {
          delete g.FileReader
        } else {
          g.FileReader = prevFileReader
        }
        if (prevDocument === undefined) {
          delete g.document
        } else {
          g.document = prevDocument
        }
        if (prevNode === undefined) {
          delete g.Node
        } else {
          g.Node = prevNode
        }
      }
    },
  )

  await testAsync(
    'word-clipboard menu paste reuses already-read multi-item text when rich paste is unhandled even if readPlainText fails, and skips redundant readPlainText on empty clipboard',
    async () => {
      await withFakeClipboardGlobals(async () => {
        const mock = createMockEditor()
        let capturedHtml = ''
        let capturedPlain = ''
        const dom = {
          dispatchEvent(event: { clipboardData?: { getData(type: string): string } }) {
            capturedHtml = event.clipboardData?.getData('text/html') ?? ''
            capturedPlain = event.clipboardData?.getData('text/plain') ?? ''
            return true
          },
        }
        const editor: WordClipboardEditorLike = {
          ...(mock.editor as unknown as WordClipboardEditorLike),
          view: {
            ...(mock.editor.view as unknown as NonNullable<WordClipboardEditorLike['view']>),
            dom: dom as unknown as HTMLElement,
          },
        }

        let plainTextReadCalls = 0
        const hints: string[] = []
        const result = await executeWordMenuPasteFallback({
          hint: '请按 Ctrl+V 粘贴',
          isCurrent: () => true,
          getEditor: () => editor,
          armDirtyTracking: () => {},
          focusEditor: () => {},
          onHint: (msg) => hints.push(msg),
          readClipboardItems: async () => [
            makeClipboardItem({ 'text/html': '<p>Part 1</p>', 'text/plain': 'Part 1\n' }),
            makeClipboardItem({ 'text/html': '<p>Part 2</p>', 'text/plain': 'Part 2' }),
          ],
          readPlainText: async () => {
            plainTextReadCalls += 1
            return { ok: false }
          },
        })

        assert.equal(result, true)
        assert.equal(plainTextReadCalls, 0, 'must not call readPlainText when readClipboardItems already yielded text')
        assert.equal(capturedHtml, '<p>Part 1</p><p>Part 2</p>')
        assert.equal(capturedPlain, 'Part 1\nPart 2')
        assert.deepEqual(hints, [])
        assert.equal(mock.dispatched.length, 1)
        assert.equal(mock.dispatched[0].kind, 'replaceSelection')
        assert.deepEqual(mock.schemaTextCalls, ['Part 1', 'Part 2'])

        // Empty readClipboardItems must not trigger a redundant readPlainText call.
        const emptyHints: string[] = []
        const emptyResult = await executeWordMenuPasteFallback({
          hint: '请按 Ctrl+V 粘贴',
          isCurrent: () => true,
          getEditor: () => editor,
          armDirtyTracking: () => {},
          focusEditor: () => {},
          onHint: (msg) => emptyHints.push(msg),
          readClipboardItems: async () => [],
          readPlainText: async () => {
            plainTextReadCalls += 1
            return { ok: false }
          },
        })
        assert.equal(emptyResult, false)
        assert.equal(plainTextReadCalls, 0, 'empty readClipboardItems result must not re-read via readPlainText')
        assert.deepEqual(emptyHints, [])
      })
    },
  )

  if (process.exitCode) {
    console.error(`\n${passed} passed before failure`)
    process.exit(1)
  }
  console.log(`\n${passed} passed`)
}

void runAsyncTests()
