/**
 * Drives the shipped office-shortcuts catalog + match helpers.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const modPath = path.join(root, 'src/lib/office-shortcuts/index.ts')

const mod = await import(pathToFileURL(modPath).href)
const {
  OFFICE_SHORTCUT_CATALOG,
  OFFICE_SHORTCUT_CATALOG_COUNT,
  getOfficeShortcutCatalog,
  getDefaultActionChordMap,
  matchKeyEvent,
  resolveActionFromEvent,
  parseChord,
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

test('catalog exports full Office-common set', () => {
  const catalog = getOfficeShortcutCatalog()
  assert.ok(catalog.length >= 40, `expected ≥40 bindings, got ${catalog.length}`)
  assert.equal(catalog.length, OFFICE_SHORTCUT_CATALOG_COUNT)
  assert.equal(catalog.length, OFFICE_SHORTCUT_CATALOG.length)
  console.log(`  catalog count = ${catalog.length}`)
})

test('required Office default chords map to expected action ids', () => {
  const map = getDefaultActionChordMap()
  const required = {
    save: 'Ctrl+S',
    open: 'Ctrl+O',
    new: 'Ctrl+N',
    print: 'Ctrl+P',
    undo: 'Ctrl+Z',
    redo: 'Ctrl+Y',
    cut: 'Ctrl+X',
    copy: 'Ctrl+C',
    paste: 'Ctrl+V',
    selectAll: 'Ctrl+A',
    bold: 'Ctrl+B',
    italic: 'Ctrl+I',
    underline: 'Ctrl+U',
    hyperlink: 'Ctrl+K',
    find: 'Ctrl+F',
    replace: 'Ctrl+H',
    close: 'Ctrl+W',
  }
  for (const [action, chord] of Object.entries(required)) {
    assert.equal(map[action], chord, `${action} should default to ${chord}, got ${map[action]}`)
  }
  // F12 → saveAs registered as alternate binding
  const f12 = OFFICE_SHORTCUT_CATALOG.find((b) => b.defaultChord === 'F12')
  assert.ok(f12)
  assert.equal(f12.actionId, 'saveAs')
})

test('matchKeyEvent is case-insensitive on letters and uses platform-aware primary modifier', () => {
  assert.equal(
    matchKeyEvent(keyEvent({ key: 'S', ctrlKey: true }), 'Ctrl+S', { isMac: false }),
    true,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: 's', metaKey: true }), 'Ctrl+S', { isMac: false }),
    false,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: 's', metaKey: true }), 'Ctrl+S', { isMac: true }),
    true,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: 's', ctrlKey: true }), 'Ctrl+S', { isMac: true }),
    false,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: 's', ctrlKey: true, shiftKey: true }), 'Ctrl+S', { isMac: false }),
    false,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: 's', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+S', { isMac: false }),
    true,
  )
})

test('resolveActionFromEvent maps chords via shared catalog (context filter only)', () => {
  const save = resolveActionFromEvent(keyEvent({ key: 's', ctrlKey: true }), {
    context: 'word',
  })
  assert.equal(save?.actionId, 'save')

  const saveExcel = resolveActionFromEvent(keyEvent({ key: 's', ctrlKey: true }), {
    context: 'excel',
  })
  assert.equal(saveExcel?.actionId, 'save')

  const saveText = resolveActionFromEvent(keyEvent({ key: 's', ctrlKey: true }), {
    context: 'text',
  })
  assert.equal(saveText?.actionId, 'save')

  // bold is word/text only
  const boldExcel = resolveActionFromEvent(keyEvent({ key: 'b', ctrlKey: true }), {
    context: 'excel',
  })
  assert.equal(boldExcel, null)

  const boldWord = resolveActionFromEvent(keyEvent({ key: 'b', ctrlKey: true }), {
    context: 'word',
  })
  assert.equal(boldWord?.actionId, 'bold')
})

test('Word alignment shortcuts match SuperDoc defaults and do not collide with Ctrl+R reload', () => {
  const map = getDefaultActionChordMap()
  assert.equal(map.alignLeft, 'Ctrl+Shift+L')
  assert.equal(map.alignCenter, 'Ctrl+Shift+E')
  assert.equal(map.alignRight, 'Ctrl+Shift+R')
  assert.equal(map.alignJustify, 'Ctrl+Shift+J')

  const ctrlR = resolveActionFromEvent(keyEvent({ key: 'r', ctrlKey: true }), {
    context: 'word',
  })
  assert.equal(ctrlR, null, 'Ctrl+R must remain free for View -> Reload')

  const ctrlShiftR = resolveActionFromEvent(
    keyEvent({ key: 'r', ctrlKey: true, shiftKey: true }),
    { context: 'word' },
  )
  assert.equal(ctrlShiftR?.actionId, 'alignRight')
})

test('Word context excludes unsupported dialogs (goTo, fontDialog, spellCheck)', () => {
  const ctrlG = resolveActionFromEvent(keyEvent({ key: 'g', ctrlKey: true }), {
    context: 'word',
  })
  assert.equal(ctrlG, null, 'Ctrl+G (goTo) should not be advertised for Word')

  const ctrlGText = resolveActionFromEvent(keyEvent({ key: 'g', ctrlKey: true }), {
    context: 'text',
  })
  assert.equal(ctrlGText?.actionId, 'goTo', 'Ctrl+G (goTo) must still work in text editor')

  const ctrlD = resolveActionFromEvent(keyEvent({ key: 'd', ctrlKey: true }), {
    context: 'word',
  })
  assert.equal(ctrlD, null, 'Ctrl+D (fontDialog) should not be advertised for Word')

  const ctrlDText = resolveActionFromEvent(keyEvent({ key: 'd', ctrlKey: true }), {
    context: 'text',
  })
  assert.equal(ctrlDText?.actionId, 'fontDialog', 'Ctrl+D (fontDialog) must still work in text editor')

  const f7 = resolveActionFromEvent(keyEvent({ key: 'F7' }), { context: 'word' })
  assert.equal(f7, null, 'F7 (spellCheck) should not be advertised when unsupported')
})

test('parseChord understands Office chord strings', () => {
  assert.deepEqual(parseChord('Ctrl+Shift+S'), {
    ctrl: true,
    alt: false,
    shift: true,
    key: 's',
  })
  assert.deepEqual(parseChord('Alt+F4'), {
    ctrl: false,
    alt: true,
    shift: false,
    key: 'f4',
  })
  assert.equal(parseChord('Ctrl+Space').key, ' ')
})

test('parseChord handles Ctrl++ (trailing Plus) and Ctrl+=', () => {
  // Naive split('+') would yield key:'' — must peel modifiers
  assert.deepEqual(parseChord('Ctrl++'), {
    ctrl: true,
    alt: false,
    shift: false,
    key: '+',
  })
  assert.deepEqual(parseChord('Ctrl+='), {
    ctrl: true,
    alt: false,
    shift: false,
    key: '=',
  })
  assert.equal(
    matchKeyEvent(keyEvent({ key: '+', ctrlKey: true, code: 'NumpadAdd' }), 'Ctrl++'),
    true,
  )
  assert.equal(
    matchKeyEvent(
      keyEvent({ key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }),
      'Ctrl++',
    ),
    true,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: '=', ctrlKey: true, code: 'Equal' }), 'Ctrl+='),
    true,
  )
  // Catalog zoomIn.plus must resolve
  const zoomPlus = resolveActionFromEvent(
    keyEvent({ key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }),
    { context: 'word' },
  )
  assert.equal(zoomPlus?.actionId, 'zoomIn')
  assert.equal(zoomPlus?.binding.id, 'view.zoomIn.plus')
})

test('zoom match boundaries separate Ctrl+= from Ctrl++ and exclude Ctrl+Shift+-', () => {
  // Ctrl+= must not match Ctrl++ (view.zoomIn.plus)
  assert.equal(
    matchKeyEvent(keyEvent({ key: '=', ctrlKey: true, code: 'Equal' }), 'Ctrl++'),
    false,
  )
  // Ctrl+Shift+= (US keyboard '+') and NumpadAdd / dedicated '+' still match Ctrl++
  assert.equal(
    matchKeyEvent(keyEvent({ key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }), 'Ctrl++'),
    true,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: '+', ctrlKey: true, code: 'NumpadAdd' }), 'Ctrl++'),
    true,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: '+', ctrlKey: true, code: 'BracketRight' }), 'Ctrl++'),
    true,
  )
  assert.equal(
    matchKeyEvent(keyEvent({ key: '+', ctrlKey: true, code: 'NumpadAdd' }), 'Ctrl+='),
    false,
  )

  // Rebinding view.zoomIn releases Ctrl+= instead of falling through to view.zoomIn.plus
  const overrides = { 'view.zoomIn': 'Ctrl+Alt+I' }
  assert.equal(
    resolveActionFromEvent(keyEvent({ key: '=', ctrlKey: true, code: 'Equal' }), {
      context: 'word',
      chordOverrides: overrides,
    }),
    null,
  )
  const reboundZoomIn = resolveActionFromEvent(
    keyEvent({ key: 'i', ctrlKey: true, altKey: true }),
    { context: 'word', chordOverrides: overrides },
  )
  assert.equal(reboundZoomIn?.binding.id, 'view.zoomIn')
  assert.equal(reboundZoomIn?.actionId, 'zoomIn')

  // view.zoomIn.plus still resolves for US Ctrl+Shift+= and NumpadAdd
  const usPlus = resolveActionFromEvent(
    keyEvent({ key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }),
    { context: 'word', chordOverrides: overrides },
  )
  assert.equal(usPlus?.binding.id, 'view.zoomIn.plus')
  assert.equal(usPlus?.actionId, 'zoomIn')

  // Ctrl+Shift+- must not match Ctrl+- / view.zoomOut
  assert.equal(
    matchKeyEvent(keyEvent({ key: '_', ctrlKey: true, shiftKey: true, code: 'Minus' }), 'Ctrl+-'),
    false,
  )
  assert.equal(
    resolveActionFromEvent(keyEvent({ key: '_', ctrlKey: true, shiftKey: true, code: 'Minus' }), {
      context: 'word',
    }),
    null,
  )
  assert.equal(
    resolveActionFromEvent(keyEvent({ key: '-', ctrlKey: true, code: 'Minus' }), {
      context: 'word',
    })?.actionId,
    'zoomOut',
  )
})

test('every catalog binding has unique id and valid defaultChord', () => {
  const ids = new Set()
  for (const b of OFFICE_SHORTCUT_CATALOG) {
    assert.ok(b.id, 'id required')
    assert.ok(!ids.has(b.id), `duplicate id ${b.id}`)
    ids.add(b.id)
    assert.ok(b.defaultChord.length > 0)
    assert.ok(b.actionId)
    assert.ok(b.label)
    assert.ok(b.contexts.length > 0)
  }
})

test('indexed resolver preserves zoom, numpad, Ctrl+Shift+Z, and platform-aware primary modifier', () => {
  assert.equal(resolveActionFromEvent(keyEvent({ key: 's', ctrlKey: true }), { context: 'word', isMac: false })?.actionId, 'save')
  assert.equal(resolveActionFromEvent(keyEvent({ key: 'S', metaKey: true }), { context: 'word', isMac: false }), null)
  assert.equal(resolveActionFromEvent(keyEvent({ key: 'S', metaKey: true }), { context: 'word', isMac: true })?.actionId, 'save')
  assert.equal(resolveActionFromEvent(keyEvent({ key: 's', ctrlKey: true }), { context: 'word', isMac: true }), null)

  const redoShiftZ = resolveActionFromEvent(keyEvent({ key: 'Z', ctrlKey: true, shiftKey: true }), { context: 'word' })
  assert.equal(redoShiftZ?.actionId, 'redo')
  assert.equal(redoShiftZ?.binding.id, 'edit.redo.shiftZ')

  assert.equal(resolveActionFromEvent(keyEvent({ key: '=', ctrlKey: true, code: 'Equal' }), { context: 'word' })?.actionId, 'zoomIn')
  assert.equal(resolveActionFromEvent(keyEvent({ key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }), { context: 'word' })?.binding.id, 'view.zoomIn.plus')
  assert.equal(resolveActionFromEvent(keyEvent({ key: '+', ctrlKey: true, code: 'NumpadAdd' }), { context: 'word' })?.actionId, 'zoomIn')
  assert.equal(resolveActionFromEvent(keyEvent({ key: '=', ctrlKey: true, shiftKey: true, code: 'KeyQ' }), { context: 'word' }), null)

  assert.equal(resolveActionFromEvent(keyEvent({ key: '-', ctrlKey: true, code: 'Minus' }), { context: 'word' })?.actionId, 'zoomOut')
  assert.equal(resolveActionFromEvent(keyEvent({ key: '-', ctrlKey: true, code: 'NumpadSubtract' }), { context: 'word' })?.actionId, 'zoomOut')
  assert.equal(resolveActionFromEvent(keyEvent({ key: '0', ctrlKey: true, code: 'Digit0' }), { context: 'word' })?.actionId, 'zoomReset')
  assert.equal(resolveActionFromEvent(keyEvent({ key: '0', ctrlKey: true, code: 'Numpad0' }), { context: 'word' })?.actionId, 'zoomReset')

  const first = parseChord('Ctrl+Shift+Z')
  const second = parseChord('Ctrl+Shift+Z')
  assert.equal(first, second)
  assert.ok(Object.isFrozen(first))

  const mutableOverrides = { 'file.save': 'Ctrl+Alt+K' }
  assert.equal(resolveActionFromEvent(keyEvent({ key: 'k', ctrlKey: true, altKey: true }), { context: 'word', chordOverrides: mutableOverrides })?.actionId, 'save')
  mutableOverrides['file.save'] = 'Ctrl+Alt+L'
  assert.equal(resolveActionFromEvent(keyEvent({ key: 'k', ctrlKey: true, altKey: true }), { context: 'word', chordOverrides: mutableOverrides }), null)
  assert.equal(resolveActionFromEvent(keyEvent({ key: 'l', ctrlKey: true, altKey: true }), { context: 'word', chordOverrides: mutableOverrides })?.actionId, 'save')
})

console.log(`\n${passed} catalog tests passed (catalog size ${OFFICE_SHORTCUT_CATALOG_COUNT})`)
if (process.exitCode) process.exit(1)
