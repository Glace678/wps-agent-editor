/**
 * Shared dispatch: same registry for Word/Excel/text; unsupported → no-handler.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const modPath = path.join(root, 'src/lib/office-shortcuts/index.ts')

const mod = await import(pathToFileURL(modPath).href)
const {
  dispatchOfficeShortcut,
  resolveOfficeShortcut,
  invokeOfficeAction,
  __setActiveForTests,
  getOfficeShortcutCatalog,
  getDefaultActionChordMap,
  getShortcutSettingsRows,
  captureShortcutChord,
  findShortcutConflicts,
  shortcutChordsConflict,
  shortcutContextsOverlap,
} = mod

let passed = 0
function test(name, fn) {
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

function keyEvent(partial) {
  return {
    key: 'a',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...partial,
  }
}

test('resolve does not branch default map by editor kind', () => {
  for (const ctx of ['word', 'excel', 'text']) {
    const r = resolveOfficeShortcut(keyEvent({ key: 's', ctrlKey: true }), ctx)
    assert.equal(r?.actionId, 'save', `context ${ctx}`)
  }
  const map = getDefaultActionChordMap()
  assert.equal(map.save, 'Ctrl+S')
})

test('dispatch with handler: handled=true for Word and Excel same chord', () => {
  const calls = []
  __setActiveForTests('word', {
    save: () => {
      calls.push('word-save')
    },
  })
  let r = dispatchOfficeShortcut(keyEvent({ key: 's', ctrlKey: true }))
  assert.equal(r.matched, true)
  assert.equal(r.handled, true)
  assert.equal(r.actionId, 'save')
  assert.equal(r.reason, 'ok')

  __setActiveForTests('excel', {
    save: () => {
      calls.push('excel-save')
    },
  })
  r = dispatchOfficeShortcut(keyEvent({ key: 's', ctrlKey: true }))
  assert.equal(r.handled, true)
  assert.deepEqual(calls, ['word-save', 'excel-save'])
})

test('dispatch without handler returns clear no-handler (not alternate chord)', () => {
  __setActiveForTests('excel', {
    // no bold handler — and bold not in excel context filter either
  })
  // open is in all contexts
  const r = dispatchOfficeShortcut(keyEvent({ key: 'o', ctrlKey: true }))
  assert.equal(r.matched, true)
  assert.equal(r.actionId, 'open')
  assert.equal(r.handled, false)
  assert.equal(r.reason, 'no-handler')
})

test('dispatch no-match when chord unknown', () => {
  __setActiveForTests('text', { save: () => {} })
  const r = dispatchOfficeShortcut(keyEvent({ key: 'F13' }))
  assert.equal(r.matched, false)
  assert.equal(r.reason, 'no-match')
})

test('text context can handle find/replace via same resolve path', () => {
  const seen = []
  __setActiveForTests('text', {
    find: () => {
      seen.push('find')
    },
    replace: () => {
      seen.push('replace')
    },
  })
  assert.equal(dispatchOfficeShortcut(keyEvent({ key: 'f', ctrlKey: true })).handled, true)
  assert.equal(dispatchOfficeShortcut(keyEvent({ key: 'h', ctrlKey: true })).handled, true)
  assert.deepEqual(seen, ['find', 'replace'])
})

test('settings rows driven by same catalog (action ids + default chords)', () => {
  const rows = getShortcutSettingsRows()
  const catalog = getOfficeShortcutCatalog()
  assert.equal(rows.length, catalog.length)
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const b of catalog) {
    const row = byId.get(b.id)
    assert.ok(row, `missing settings row for ${b.id}`)
    assert.equal(row.actionId, b.actionId)
    assert.equal(row.defaultChord, b.defaultChord)
  }
})

test('shortcut recorder shows a modifier before completing the chord', () => {
  const modifier = captureShortcutChord(keyEvent({ key: 'Control', ctrlKey: true }))
  assert.deepEqual(modifier, {
    chord: 'Ctrl',
    complete: false,
    modifiers: ['Ctrl'],
  })

  // A released modifier stays latched for the next key in the recorder.
  const complete = captureShortcutChord(keyEvent({ key: 'n' }), modifier.modifiers)
  assert.deepEqual(complete, {
    chord: 'Ctrl+N',
    complete: true,
    modifiers: ['Ctrl'],
  })
})

test('captureShortcutChord rejects bare Tab and Shift+Tab while keeping modified Tab chords', () => {
  assert.equal(captureShortcutChord(keyEvent({ key: 'Tab' })), null)
  assert.equal(captureShortcutChord(keyEvent({ key: 'Tab', shiftKey: true })), null)
  assert.equal(captureShortcutChord(keyEvent({ key: 'Tab' }), ['Shift']), null)

  assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Tab', ctrlKey: true })), {
    chord: 'Ctrl+Tab',
    complete: true,
    modifiers: ['Ctrl'],
  })
  assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Tab', ctrlKey: true, shiftKey: true })), {
    chord: 'Ctrl+Shift+Tab',
    complete: true,
    modifiers: ['Ctrl', 'Shift'],
  })
  assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Tab', metaKey: true }), [], { isMac: true }), {
    chord: 'Ctrl+Tab',
    complete: true,
    modifiers: ['Ctrl'],
  })
  assert.equal(captureShortcutChord(keyEvent({ key: 'Tab', metaKey: true }), [], { isMac: false }), null)
  assert.equal(captureShortcutChord(keyEvent({ key: 'Tab', ctrlKey: true }), [], { isMac: true }), null)
  assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Tab', altKey: true })), {
    chord: 'Alt+Tab',
    complete: true,
    modifiers: ['Alt'],
  })
  assert.deepEqual(captureShortcutChord(keyEvent({ key: 'Tab' }), ['Ctrl']), {
    chord: 'Ctrl+Tab',
    complete: true,
    modifiers: ['Ctrl'],
  })
})

test('custom chord resolves through the same runtime path', () => {
  const overrides = { 'file.new': 'Ctrl+M' }
  const custom = resolveOfficeShortcut(keyEvent({ key: 'm', ctrlKey: true }), 'text', overrides)
  assert.equal(custom?.bindingId, 'file.new')
  assert.equal(custom?.actionId, 'new')
  assert.equal(resolveOfficeShortcut(keyEvent({ key: 'n', ctrlKey: true }), 'text', overrides), null)
})

test('conflict detection uses effective chords and overlapping scopes', () => {
  const conflicts = findShortcutConflicts('file.new', 'Ctrl+S')
  assert.ok(conflicts.some((binding) => binding.id === 'file.save'))

  const movedSave = findShortcutConflicts('file.new', 'Ctrl+S', {
    'file.save': 'Ctrl+Q',
  })
  assert.ok(!movedSave.some((binding) => binding.id === 'file.save'))
  assert.equal(shortcutContextsOverlap(['word'], ['excel']), false)
  assert.equal(shortcutContextsOverlap(['word', 'text'], ['text']), true)
  assert.equal(shortcutContextsOverlap(['all'], ['excel']), true)
})

test('conflict detection keeps Ctrl++ and Ctrl+= independent while detecting exact conflicts', () => {
  assert.equal(shortcutChordsConflict('Ctrl++', 'Ctrl+='), false)
  assert.equal(shortcutChordsConflict('Ctrl+=', 'Ctrl+Shift++'), false)
  const plusConflicts = findShortcutConflicts('file.new', 'Ctrl++')
  assert.ok(plusConflicts.some((binding) => binding.id === 'view.zoomIn.plus'))
  const equalConflicts = findShortcutConflicts('file.new', 'Ctrl+=')
  assert.ok(equalConflicts.some((binding) => binding.id === 'view.zoomIn'))
})

test('rebinding view.zoomIn releases Ctrl+= while keeping Ctrl+Shift+= on view.zoomIn.plus and ignoring Ctrl+Shift+-', () => {
  const overrides = { 'view.zoomIn': 'Ctrl+Alt+I' }
  assert.equal(
    resolveOfficeShortcut(keyEvent({ key: '=', ctrlKey: true, code: 'Equal' }), 'word', overrides),
    null,
  )
  const custom = resolveOfficeShortcut(
    keyEvent({ key: 'i', ctrlKey: true, altKey: true }),
    'word',
    overrides,
  )
  assert.equal(custom?.bindingId, 'view.zoomIn')
  assert.equal(custom?.actionId, 'zoomIn')

  const plus = resolveOfficeShortcut(
    keyEvent({ key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }),
    'word',
    overrides,
  )
  assert.equal(plus?.bindingId, 'view.zoomIn.plus')
  assert.equal(plus?.actionId, 'zoomIn')

  assert.equal(
    resolveOfficeShortcut(
      keyEvent({ key: '_', ctrlKey: true, shiftKey: true, code: 'Minus' }),
      'word',
    ),
    null,
  )
})

test('alternate bindings for the same action are not functional conflicts', () => {
  const conflicts = findShortcutConflicts('view.zoomIn.plus', 'Ctrl+=')
  assert.ok(!conflicts.some((binding) => binding.actionId === 'zoomIn'))
})

test('handler returning false yields handled=false (native clipboard path)', () => {
  __setActiveForTests('word', {
    copy: () => false,
  })
  const r = dispatchOfficeShortcut(keyEvent({ key: 'c', ctrlKey: true }))
  assert.equal(r.matched, true)
  assert.equal(r.actionId, 'copy')
  assert.equal(r.handled, false)
})

test('invokeOfficeAction runs same registered handlers as keyboard (menu bridge)', () => {
  const seen = []
  __setActiveForTests('excel', {
    save: () => {
      seen.push('save')
    },
    print: () => {
      seen.push('print')
    },
  })
  assert.equal(invokeOfficeAction('save'), true)
  assert.equal(invokeOfficeAction('print'), true)
  assert.equal(invokeOfficeAction('bold'), false, 'no handler → false')
  assert.deepEqual(seen, ['save', 'print'])
})

test('distinguishes keyboard dispatch from menu invocation source', () => {
  const seen = []
  __setActiveForTests('word', {
    undo: (invocation) => {
      seen.push(invocation?.source ?? 'none')
      return invocation?.source === 'menu'
    },
    paste: (invocation) => {
      seen.push(`${invocation?.source ?? 'none'}:${invocation?.pasteHint ?? ''}`)
      return invocation?.source === 'menu'
    },
  })
  const keyUndo = dispatchOfficeShortcut(keyEvent({ key: 'z', ctrlKey: true }))
  assert.equal(keyUndo.matched, true)
  assert.equal(keyUndo.handled, false)
  assert.equal(invokeOfficeAction('undo', { source: 'menu' }), true)
  assert.equal(invokeOfficeAction('paste', { source: 'menu', pasteHint: 'Use Ctrl+V' }), true)
  assert.deepEqual(seen, ['keyboard', 'menu', 'menu:Use Ctrl+V'])
})

test('zoom chord without handler is matched but not handled (DocumentZoom owns zoom)', () => {
  __setActiveForTests('word', {
    save: () => {},
    // intentionally no zoomIn — Word/Excel zoom is DocumentZoom-only
  })
  const r = dispatchOfficeShortcut(keyEvent({ key: '=', ctrlKey: true, code: 'Equal' }))
  assert.equal(r.matched, true)
  assert.equal(r.actionId, 'zoomIn')
  assert.equal(r.handled, false)
  assert.equal(r.reason, 'no-handler')
})

test('text context clipboard handlers return handled=false for keyboard and run for menu invocations', () => {
  const executed = []
  const menuOnly = (action) => (invocation) => {
    if (invocation?.source !== 'menu') return false
    executed.push(action)
  }
  __setActiveForTests('text', {
    copy: menuOnly('copy'),
    cut: menuOnly('cut'),
    paste: menuOnly('paste'),
    pasteTextOnly: menuOnly('pasteTextOnly'),
  })

  for (const [chord, expectedAction] of [
    [{ key: 'c', ctrlKey: true }, 'copy'],
    [{ key: 'x', ctrlKey: true }, 'cut'],
    [{ key: 'v', ctrlKey: true }, 'paste'],
    [{ key: 'V', ctrlKey: true, shiftKey: true }, 'pasteTextOnly'],
  ]) {
    const res = dispatchOfficeShortcut(keyEvent(chord))
    assert.equal(res.matched, true, `expected match for ${expectedAction}`)
    assert.equal(res.actionId, expectedAction)
    assert.equal(res.handled, false, `keyboard ${expectedAction} must defer to native browser`)
  }
  assert.deepEqual(executed, [], 'keyboard shortcuts must not invoke Notepad clipboard handlers')

  for (const action of ['copy', 'cut', 'paste', 'pasteTextOnly']) {
    assert.equal(invokeOfficeAction(action, { source: 'menu' }), true, `menu ${action} should be handled`)
  }
  assert.deepEqual(executed, ['copy', 'cut', 'paste', 'pasteTextOnly'])
})

const wordClipboardPath = path.join(root, 'src/lightweight-office/editors/word-clipboard.ts')
const wordClipboard = await import(pathToFileURL(wordClipboardPath).href)
const {
  executeWordMenuCutFallback,
  pastePlainTextIntoWordEditor,
  dispatchWordRichPasteEvent,
} = wordClipboard

async function testAsync(name, fn) {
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

await testAsync('Word menu cut fallback preserves selection and shows error hint when writeText rejects', async () => {
  let deleteCalls = 0
  let dirtyCalls = 0
  const errors = []
  const editor = {
    commands: {
      deleteSelection: () => {
        deleteCalls += 1
      },
    },
  }

  const ok = await executeWordMenuCutFallback({
    selectedText: 'important text',
    writeText: async () => {
      throw new Error('clipboard denied')
    },
    isCurrent: () => true,
    getEditor: () => editor,
    armDirtyTracking: () => { dirtyCalls += 1 },
    focusEditor: () => {},
    onError: (msg) => errors.push(msg),
    errorMessage: 'Could not write to the clipboard.',
  })

  assert.equal(ok, false)
  assert.equal(deleteCalls, 0, 'selection must remain intact when clipboard write fails')
  assert.equal(dirtyCalls, 0)
  assert.deepEqual(errors, ['Could not write to the clipboard.'])
})

await testAsync('Word menu cut fallback awaits writeText before deleting selection', async () => {
  const order = []
  let resolveWrite
  const writePromise = new Promise((resolve) => { resolveWrite = resolve })
  const editor = {
    commands: {
      deleteSelection: () => {
        order.push('deleteSelection')
      },
    },
  }

  const cutPromise = executeWordMenuCutFallback({
    selectedText: 'cut me',
    writeText: async () => {
      order.push('writeStart')
      await writePromise
      order.push('writeDone')
    },
    isCurrent: () => true,
    getEditor: () => editor,
    armDirtyTracking: () => { order.push('armDirty') },
    focusEditor: () => { order.push('focus') },
    onError: () => { order.push('error') },
    errorMessage: 'Could not write to the clipboard.',
  })

  await Promise.resolve()
  assert.deepEqual(order, ['writeStart'], 'deleteSelection must not run before writeText resolves')
  resolveWrite()
  const ok = await cutPromise
  assert.equal(ok, true)
  assert.deepEqual(order, ['writeStart', 'writeDone', 'armDirty', 'deleteSelection', 'focus'])
})

await testAsync('Word pastePlainText dispatches a single atomic transaction for multi-line text and shows hint on failure', async () => {
  const ops = []
  const dispatched = []
  const makeTr = () => {
    const tr = {
      delete: (from, to) => {
        ops.push(['delete', from, to])
        return tr
      },
      insertText: (text, from, to) => {
        ops.push(['insertText', text, from, to])
        return tr
      },
      split: (pos) => {
        ops.push(['split', pos])
        return tr
      },
      scrollIntoView: () => {
        ops.push(['scrollIntoView'])
        return tr
      },
    }
    return tr
  }

  const editor = {
    view: {
      state: {
        selection: { from: 4, to: 9 },
        tr: makeTr(),
      },
      dispatch: (tr) => dispatched.push(tr),
      focus: () => {},
    },
  }

  const pasted = await pastePlainTextIntoWordEditor({
    hint: 'Press Ctrl+V to paste',
    readText: async () => 'First\r\nSecond\nThird',
    isCurrent: () => true,
    getEditor: () => editor,
    armDirtyTracking: () => {},
    onHint: () => { throw new Error('should not show hint on success') },
  })

  assert.equal(pasted, true)
  assert.equal(dispatched.length, 1, 'multi-line plain text paste must dispatch exactly one transaction')
  assert.deepEqual(ops, [
    ['delete', 4, 9],
    ['insertText', 'First', 4, undefined],
    ['split', 9],
    ['insertText', 'Second', 11, undefined],
    ['split', 17],
    ['insertText', 'Third', 19, undefined],
    ['scrollIntoView'],
  ])

  const hints = []
  const failedRead = await pastePlainTextIntoWordEditor({
    hint: 'Press Ctrl+V to paste',
    readText: async () => { throw new Error('NotAllowedError') },
    isCurrent: () => true,
    getEditor: () => editor,
    armDirtyTracking: () => {},
    onHint: (msg) => hints.push(msg),
  })
  assert.equal(failedRead, false)
  assert.deepEqual(hints, ['Press Ctrl+V to paste'])
})

await testAsync('Word image-only synthetic paste settles async insertion or reports async-unconfirmed', async () => {
  const prevDT = globalThis.DataTransfer
  const prevCE = globalThis.ClipboardEvent
  const prevFile = globalThis.File

  class FakeDataTransfer {
    constructor() {
      this.data = new Map()
      this.files = []
      this.items = { add: (file) => this.files.push(file) }
    }
    setData(type, value) { this.data.set(type, value) }
    getData(type) { return this.data.get(type) ?? '' }
  }
  class FakeClipboardEvent {
    constructor(type, init = {}) {
      this.type = type
      this.clipboardData = init.clipboardData
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }

  globalThis.DataTransfer = FakeDataTransfer
  globalThis.ClipboardEvent = FakeClipboardEvent
  if (typeof globalThis.File === 'undefined') {
    globalThis.File = class FakeFile { constructor(parts, name, opts) { this.name = name; this.type = opts?.type } }
  }

  try {
    const initialDoc = { version: 1 }
    const asyncEditor = { state: { doc: initialDoc } }
    const asyncDom = {
      dispatchEvent(event) {
        event.preventDefault()
        setTimeout(() => {
          asyncEditor.state.doc = { version: 2 }
        }, 5)
        return false
      },
    }
    const imageFile = new globalThis.File(['png'], 'pasted.png', { type: 'image/png' })
    const insertedOutcome = await dispatchWordRichPasteEvent({
      editor: asyncEditor,
      dom: asyncDom,
      html: null,
      text: null,
      images: [imageFile],
      isCurrent: () => true,
      asyncSettleMs: 80,
      asyncPollMs: 5,
    })
    assert.equal(insertedOutcome, 'inserted', 'async image paste should resolve as inserted')

    const stalledEditor = { state: { doc: initialDoc } }
    const stalledDom = {
      dispatchEvent(event) {
        event.preventDefault()
        return false
      },
    }
    const unconfirmedOutcome = await dispatchWordRichPasteEvent({
      editor: stalledEditor,
      dom: stalledDom,
      html: null,
      text: null,
      images: [imageFile],
      isCurrent: () => true,
      asyncSettleMs: 15,
      asyncPollMs: 5,
    })
    assert.equal(unconfirmedOutcome, 'async-unconfirmed', 'stalled image paste must not silently succeed')
  } finally {
    if (prevDT === undefined) delete globalThis.DataTransfer
    else globalThis.DataTransfer = prevDT
    if (prevCE === undefined) delete globalThis.ClipboardEvent
    else globalThis.ClipboardEvent = prevCE
    if (prevFile === undefined) delete globalThis.File
    else globalThis.File = prevFile
  }
})

__setActiveForTests(null)

console.log(`\n${passed} dispatch tests passed`)
if (process.exitCode) process.exit(1)
