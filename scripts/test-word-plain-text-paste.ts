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
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  insertWordPlainText,
  normalizePlainTextLineEndings,
  type WordPlainTextPasteEditor,
  type WordPlainTextTransactionLike,
} from '../src/lightweight-office/editors/word-plain-text-paste'
import {
  executeWordMenuPasteFallback,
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

        const dom = {
          dispatchEvent(event: { preventDefault(): void }) {
            event.preventDefault()
            setTimeout(() => {
              docEntries.push('RICH_HTML_PASTE')
              richDoc = { id: 2, entries: [...docEntries] }
            }, 40)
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

        // Wait for the 40ms async rich paste to land and verify single insertion only.
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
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
        assert.equal(plainTextReadCalls, 1)
        assert.deepEqual(hints, [])
        assert.equal(mock.dispatched.length, 1)
        assert.equal(mock.dispatched[0].kind, 'replaceSelection')
        assert.deepEqual(mock.schemaTextCalls, ['Line 1', 'Line 2'])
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
