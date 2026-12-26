import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

const converterChunks = readdirSync(chunksDir)
  .filter((name) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(converterChunks.length, 2, `Expected one ESM and one CJS SuperConverter chunk, found ${converterChunks.length}`)

const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(layoutChunks.length, 2, `Expected one ESM and one CJS layout chunk, found ${layoutChunks.length}`)

function extractFunction(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: start marker not found`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: end marker not found`)
  return source.slice(start, end).trim()
}

// 1. Verify normalizeAlignment in both ESM and CJS SuperConverter chunks.
for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const fnSource = extractFunction(
    source,
    'const normalizeAlignment = (value, isRtl = false) => {',
    '\nconst normalizeParagraphSpacing =',
    `${chunkName} normalizeAlignment`,
  )
  const normalizeAlignment = new Function(`${fnSource}; return normalizeAlignment;`)()

  // Visual left/right must NOT flip for RTL.
  assert.equal(normalizeAlignment('right', true), 'right', `${chunkName}: RTL visual right must stay right`)
  assert.equal(normalizeAlignment('left', true), 'left', `${chunkName}: RTL visual left must stay left`)
  assert.equal(normalizeAlignment('right', false), 'right', `${chunkName}: LTR visual right must stay right`)
  assert.equal(normalizeAlignment('left', false), 'left', `${chunkName}: LTR visual left must stay left`)

  // Logical start/end must map according to direction.
  assert.equal(normalizeAlignment('start', true), 'right', `${chunkName}: RTL logical start must map to right`)
  assert.equal(normalizeAlignment('end', true), 'left', `${chunkName}: RTL logical end must map to left`)
  assert.equal(normalizeAlignment('start', false), 'left', `${chunkName}: LTR logical start must map to left`)
  assert.equal(normalizeAlignment('end', false), 'right', `${chunkName}: LTR logical end must map to right`)

  // Other alignments and unset alignment.
  assert.equal(normalizeAlignment('center', true), 'center')
  assert.equal(normalizeAlignment('justify', true), 'justify')
  assert.equal(normalizeAlignment('both', true), 'justify')
  assert.equal(normalizeAlignment(undefined, true), undefined)
}

function createFakeElement(tag) {
  return {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    attrs: {},
    children: [],
    classList: {
      items: [],
      add(cls) { this.items.push(cls) },
    },
    setAttribute(k, v) { this.attrs[k] = String(v) },
    removeAttribute(k) { delete this.attrs[k] },
    appendChild(child) { this.children.push(child); return child },
    querySelectorAll() { return [] },
  }
}

function createFakeDoc() {
  return {
    createElement(tag) { return createFakeElement(tag) },
  }
}

// 2. Verify resolveTextAlign, shouldUseSegmentPositioning, and mirrored RTL tab positioning in both layout chunks.
for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')

  const resolveTextAlignSource = extractFunction(
    source,
    'const resolveTextAlign = (alignment$1, isRtl) => {',
    '\nconst applyRtlStyles =',
    `${chunkName} resolveTextAlign`,
  )
  const resolveTextAlign = new Function(`${resolveTextAlignSource}; return resolveTextAlign;`)()
  assert.equal(resolveTextAlign(undefined, true), 'right', `${chunkName}: unset RTL alignment must default to right`)
  assert.equal(resolveTextAlign('right', true), 'right')
  assert.equal(resolveTextAlign('left', true), 'left')
  assert.equal(resolveTextAlign(undefined, false), 'left')

  const shouldUseSource = extractFunction(
    source,
    'const shouldUseSegmentPositioning =',
    '\nconst RTL_DATE_LIKE_TOKEN_RE =',
    `${chunkName} shouldUseSegmentPositioning`,
  )
  const shouldUseSegmentPositioning = new Function(`${shouldUseSource}; return shouldUseSegmentPositioning;`)()
  assert.equal(shouldUseSegmentPositioning(true, true, true), true, `${chunkName}: RTL with explicit positioned segments must enable segment positioning`)
  assert.equal(shouldUseSegmentPositioning(true, true, false), true)
  assert.equal(shouldUseSegmentPositioning(false, true, true), false)
  assert.equal(shouldUseSegmentPositioning(true, false, true), false)

  // Confirm underline overlay stays guarded for RTL.
  assert.match(
    source,
    /const useLineUnderlineOverlay = Boolean\(line\.segments\) && !isRtl &&/,
    `${chunkName}: useLineUnderlineOverlay must remain guarded by !isRtl`,
  )

  // Execute renderPositionedTabRun + renderExplicitlyPositionedRuns in a lightweight DOM harness.
  const tabRunSource = extractFunction(
    source,
    'const renderPositionedTabRun =',
    '\nconst underlineOffsetFromLineTop =',
    `${chunkName} renderPositionedTabRun`,
  )
  const positionedRunsSource = extractFunction(
    source,
    'var renderExplicitlyPositionedRuns =',
    '\nvar renderInlineRuns =',
    `${chunkName} renderExplicitlyPositionedRuns`,
  ).replaceAll('require_SuperConverter.', '')

  const renderExplicitlyPositionedRuns = new Function(
    'renderRun',
    'alignNormalTextBesideInlineImage',
    'canPaintUnderlineOverlay',
    'canPaintUnderlineAsBorder',
    'underlineOffsetFromLineTop',
    'applyTabUnderlineBorder',
    'underlineBorderForRun',
    'appendUnderlineOverlaySpan',
    'isEmptyInlineSdtPlaceholderRun',
    'isEmptySdtPlaceholderRun',
    'isImageRun$1',
    'isLineBreakRun$2',
    'isBreakRun',
    'isFieldAnnotationRun$1',
    'isMathRun',
    'countSpaces$1',
    `${tabRunSource}\n${positionedRunsSource}\nreturn renderExplicitlyPositionedRuns;`,
  )(
    (run) => {
      const span = createFakeElement('span')
      span.textContent = run.text ?? ''
      return span
    },
    () => {},
    () => false,
    () => false,
    () => 14,
    () => {},
    () => null,
    () => {},
    () => false,
    () => false,
    () => false,
    () => false,
    () => false,
    () => false,
    () => false,
    (text) => (text.match(/ /g) ?? []).length,
  )

  const doc = createFakeDoc()
  const runContext = {
    doc,
    layoutEpoch: 1,
    resolveRunSdtId: () => null,
  }

  // Case A: RTL tab positioning with right indent (start indent = 40px) + tab stop at 220px + mixed LTR numbers near left margin.
  {
    const el = createFakeElement('div')
    const block = {
      attrs: { indent: { right: 40, left: 0 } },
      runs: [
        { kind: 'text', text: 'البند' },
        { kind: 'tab', width: 120 },
        { kind: 'text', text: '123.45' },
      ],
    }
    const line = {
      fromRun: 0,
      toRun: 2,
      lineHeight: 20,
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 5, width: 60 },
        { runIndex: 2, fromChar: 0, toChar: 6, width: 50, x: 220 },
      ],
    }
    renderExplicitlyPositionedRuns({
      block,
      line,
      context: {},
      el,
      lineTextStartOffsetPx: 0,
      isRtl: true,
      rtlLineTextStartOffsetPx: 40,
      maxRtlRightExtent: 500,
      spacingPerSpace: 0,
      styleId: undefined,
      runContext,
      trackedConfig: {},
      lineContainsInlineImage: false,
      useLineUnderlineOverlay: false,
    })

    assert.equal(el.children.length, 3, `${chunkName}: expected 2 text spans + 1 tab span`)
    const [seg0, tabEl, seg1] = el.children
    assert.equal(seg0.style.right, '40px', `${chunkName}: first RTL segment must start at rtlLineTextStartOffsetPx`)
    assert.equal(seg0.style.left, undefined, `${chunkName}: RTL segment must not set style.left`)
    assert.equal(tabEl.style.right, '100px', `${chunkName}: RTL tab must start immediately after first segment`)
    assert.equal(tabEl.style.width, '120px', `${chunkName}: RTL tab width must bridge to next segment`)
    assert.equal(seg1.style.right, '220px', `${chunkName}: second RTL segment must align to mirrored tab stop`)
    assert.equal(seg1.style.left, undefined)
  }

  // Case B: RTL segment overflowing left margin must clamp so rightPos + width <= maxRtlRightExtent.
  {
    const el = createFakeElement('div')
    const block = {
      attrs: { indent: { right: 0, left: 48 } },
      runs: [
        { kind: 'text', text: 'A' },
        { kind: 'tab', width: 400 },
        { kind: 'text', text: '987654321' },
      ],
    }
    const line = {
      fromRun: 0,
      toRun: 2,
      lineHeight: 20,
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 1, width: 20 },
        { runIndex: 2, fromChar: 0, toChar: 9, width: 90, x: 460 },
      ],
    }
    renderExplicitlyPositionedRuns({
      block,
      line,
      context: {},
      el,
      lineTextStartOffsetPx: 48,
      isRtl: true,
      rtlLineTextStartOffsetPx: 0,
      maxRtlRightExtent: 500,
      spacingPerSpace: 0,
      styleId: undefined,
      runContext,
      trackedConfig: {},
      lineContainsInlineImage: false,
      useLineUnderlineOverlay: false,
    })

    const seg1 = el.children[2]
    assert.equal(seg1.style.right, '410px', `${chunkName}: RTL segment near left margin must clamp to maxRtlRightExtent - width (500 - 90 = 410)`)
  }

  // Case C: LTR positioned segments must remain unchanged (style.left only).
  {
    const el = createFakeElement('div')
    const block = {
      attrs: { indent: { left: 24 } },
      runs: [
        { kind: 'text', text: 'Item' },
        { kind: 'tab', width: 100 },
        { kind: 'text', text: '100' },
      ],
    }
    const line = {
      fromRun: 0,
      toRun: 2,
      lineHeight: 20,
      segments: [
        { runIndex: 0, fromChar: 0, toChar: 4, width: 40 },
        { runIndex: 2, fromChar: 0, toChar: 3, width: 30, x: 176 },
      ],
    }
    renderExplicitlyPositionedRuns({
      block,
      line,
      context: {},
      el,
      lineTextStartOffsetPx: 24,
      isRtl: false,
      rtlLineTextStartOffsetPx: 0,
      maxRtlRightExtent: 500,
      spacingPerSpace: 0,
      styleId: undefined,
      runContext,
      trackedConfig: {},
      lineContainsInlineImage: false,
      useLineUnderlineOverlay: false,
    })

    const [seg0, tabEl, seg1] = el.children
    assert.equal(seg0.style.left, '24px')
    assert.equal(seg0.style.right, undefined)
    assert.equal(tabEl.style.left, '64px')
    assert.equal(seg1.style.left, '200px')
    assert.equal(seg1.style.right, undefined)
  }
}

console.log('SuperDoc RTL alignment and mirrored tab positioning regression checks passed')
