export interface WordPlainTextTransactionLike {
  insertText?(text: string, from?: number, to?: number): WordPlainTextTransactionLike
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  replaceSelection?(slice: any): WordPlainTextTransactionLike
  scrollIntoView?(): WordPlainTextTransactionLike
}

export interface WordPlainTextNodeTypeLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  create?(attrs?: null, content?: any): unknown
}

export interface WordPlainTextStateLike {
  doc?: {
    content?: unknown
  }
  schema?: {
    nodes?: Readonly<Record<string, WordPlainTextNodeTypeLike | undefined>>
    text?(text: string): unknown
  }
  selection?: {
    from: number
    to: number
    content?(): unknown
  }
  tr?: WordPlainTextTransactionLike
}

interface FragmentConstructorLike {
  fromArray?: (nodes: unknown[]) => unknown
}

type SliceConstructorLike = new (content: unknown, openStart: number, openEnd: number) => unknown

export interface WordPlainTextPasteEditor {
  commands?: Record<string, (...args: unknown[]) => unknown>
  state?: WordPlainTextStateLike
  view?: {
    state?: WordPlainTextStateLike
    dispatch?: (tr: unknown) => void
  }
}

export function normalizePlainTextLineEndings(rawText: string): string {
  return rawText.replace(/\r\n?/g, '\n')
}

function dispatchSingleInsertText(
  editor: WordPlainTextPasteEditor,
  text: string,
): boolean {
  const view = editor.view
  const state = view?.state ?? editor.state
  if (!state?.tr || typeof state.tr.insertText !== 'function' || typeof view?.dispatch !== 'function') {
    return false
  }
  try {
    const sel = state.selection
    const tr = sel
      ? state.tr.insertText(text, sel.from, sel.to)
      : state.tr.insertText(text)
    view.dispatch(typeof tr.scrollIntoView === 'function' ? tr.scrollIntoView() : tr)
    return true
  } catch {
    return false
  }
}

function tryAtomicParagraphSlicePaste(
  editor: WordPlainTextPasteEditor,
  lines: string[],
): boolean {
  const view = editor.view
  const state = view?.state ?? editor.state
  if (!state || typeof view?.dispatch !== 'function') return false

  const paragraphType = state.schema?.nodes?.paragraph
  const schema = state.schema
  const docContent = state.doc?.content as { constructor?: FragmentConstructorLike } | null | undefined
  const FragmentCtor = docContent?.constructor
  const selectionContent = (
    typeof state.selection?.content === 'function'
      ? state.selection.content()
      : undefined
  ) as { constructor?: SliceConstructorLike } | null | undefined
  const SliceCtor = selectionContent?.constructor

  if (
    !paragraphType
    || typeof paragraphType.create !== 'function'
    || !schema
    || typeof schema.text !== 'function'
    || typeof FragmentCtor?.fromArray !== 'function'
    || typeof SliceCtor !== 'function'
    || typeof state.tr?.replaceSelection !== 'function'
  ) {
    return false
  }

  try {
    const paragraphs = lines.map((line) => {
      const content = line.length > 0 ? schema.text!(line) : null
      return paragraphType.create!(null, content)
    })
    const fragment = FragmentCtor.fromArray(paragraphs)
    const slice = new SliceCtor(fragment, 1, 1)
    const tr = state.tr.replaceSelection(slice)
    view.dispatch(typeof tr.scrollIntoView === 'function' ? tr.scrollIntoView() : tr)
    return true
  } catch {
    return false
  }
}

/**
 * Inserts plain text into a Word/SuperDoc ProseMirror editor atomically.
 *
 * - Single-line text replaces the active selection via a single `insertText` transaction.
 * - Multi-line text builds a single open paragraph `Slice(fragment, 1, 1)` using the
 *   editor runtime's own `Fragment`/`Slice` constructors and dispatches one
 *   `tr.replaceSelection(slice)` transaction so all lines persist and undo/redo in one step.
 * - Falls back to `editor.commands.insertContent(normalizedText, { contentType: 'text' })`,
 *   then to a single `insertText` transaction so text is never silently dropped.
 */
export function insertWordPlainText(
  editor: WordPlainTextPasteEditor,
  rawText: string,
): boolean {
  const normalizedText = normalizePlainTextLineEndings(rawText)
  if (!normalizedText) return false

  const lines = normalizedText.split('\n')
  if (lines.length === 1) {
    if (dispatchSingleInsertText(editor, lines[0])) {
      return true
    }
  } else if (tryAtomicParagraphSlicePaste(editor, lines)) {
    return true
  }

  if (typeof editor.commands?.insertContent === 'function') {
    try {
      const docBefore = (editor.view?.state ?? editor.state)?.doc
      const result = editor.commands.insertContent(normalizedText, { contentType: 'text' })
      const docAfter = (editor.view?.state ?? editor.state)?.doc
      if (result !== false && (docBefore === undefined || docAfter !== docBefore)) {
        return true
      }
    } catch {
      // Fall through to single insertText fallback below.
    }
  }

  return dispatchSingleInsertText(editor, normalizedText)
}
