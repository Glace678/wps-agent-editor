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

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
