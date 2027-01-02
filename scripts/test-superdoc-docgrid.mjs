import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chunksDir = path.join(root, 'node_modules', 'superdoc', 'dist', 'chunks')

const converterChunks = readdirSync(chunksDir)
  .filter((name) => /^SuperConverter-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(converterChunks.length, 2, `期望找到 1 个 ESM 和 1 个 CJS SuperConverter chunk，实际为 ${converterChunks.length}`)

const layoutChunks = readdirSync(chunksDir)
  .filter((name) => /^src-.*\.(?:es\.js|cjs)$/.test(name))
  .sort()
assert.equal(layoutChunks.length, 2, `期望找到 1 个 ESM 和 1 个 CJS 排版 chunk，实际为 ${layoutChunks.length}`)

function extractSlice(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  assert.ok(start !== -1, `${label}: 未找到起始标记 ${startMarker}`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end !== -1, `${label}: 未找到结束标记 ${endMarker}`)
  return source.slice(start, end)
}

function createConverterHarness(source, chunkName) {
  const extractGridSrc = extractSlice(
    source,
    'function extractDocumentGrid(elements) {',
    '\nfunction extractSectionData(para) {',
    `${chunkName}:extractDocumentGrid`,
  )
  const normalizeSpacingSrc = extractSlice(
    source,
    'const normalizeParagraphSpacing = (value, isList$2, snapToGrid, documentGrid) => {',
    '\nvar PX_TO_TWIPS = 15;',
    `${chunkName}:normalizeParagraphSpacing`,
  )
  const applyCharSpaceSrc = extractSlice(
    source,
    'function isDocGridCjkCodePoint(cp) {',
    '\nfunction mergeAdjacentRuns(runs) {',
    `${chunkName}:applyDocumentGridCharSpaceToRuns`,
  )

  const sandbox = {
    AUTO_SPACING_LINE_DEFAULT: 240,
    AUTO_SPACING_DEFAULT_MULTIPLIER: 1.15,
    twipsToPixels$1: (twips) => twips / 15,
    twipsToPx: (twips) => twips / 15,
    pickNumber: (val) => {
      if (typeof val === 'number' && Number.isFinite(val)) {
        return val
      }
      if (typeof val === 'string' && val.trim() !== '') {
        const parsed = Number(val)
        if (Number.isFinite(parsed)) {
          return parsed
        }
      }
      return undefined
    },
    isTextRun: (run) => (run.kind === 'text' || run.kind === undefined) && 'text' in run,
    isEmptyInlineSdtPlaceholderRun: (run) => run.visualPlaceholder === 'emptyInlineSdt',
    result: null,
  }
  const script = new vm.Script(
    `${extractGridSrc}\n${normalizeSpacingSrc}\n${applyCharSpaceSrc}\nresult = { extractDocumentGrid, normalizeParagraphSpacing, isDocGridCjkCodePoint, applyDocumentGridCharSpaceToRuns };`,
    { filename: `${chunkName}-docgrid-harness.js` },
  )
  script.runInNewContext(sandbox)
  return sandbox.result
}

function createLayoutHarness(source, chunkName) {
  const snapSrc = extractSlice(
    source,
    'var snapLineHeightToDocumentGrid = (height, spacing) => {',
    '\nvar sanitizePositive = ',
    `${chunkName}:snapLineHeightToDocumentGrid`,
  )
  const spacingEqSrc = extractSlice(
    source,
    'var paragraphSpacingEqual = (a, b$1) => {',
    '\nvar paragraphIndentEqual = ',
    `${chunkName}:paragraphSpacingEqual`,
  )

  const sandbox = {
    ROW_HEIGHT_EPSILON: 0.05,
    WORD_SINGLE_LINE_SPACING_MULTIPLIER: 1.15,
    result: null,
  }
  const script = new vm.Script(
    `${snapSrc}\n${spacingEqSrc}\nresult = { snapLineHeightToDocumentGrid, resolveLineHeight, paragraphSpacingEqual };`,
    { filename: `${chunkName}-docgrid-layout-harness.js` },
  )
  script.runInNewContext(sandbox)
  return sandbox.result
}

const EPS = 1e-6
function assertApprox(actual, expected, message) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= EPS,
    `${message}: expected ${expected}, got ${actual}`,
  )
}

for (const chunkName of converterChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const {
    extractDocumentGrid,
    normalizeParagraphSpacing,
    applyDocumentGridCharSpaceToRuns,
  } = createConverterHarness(source, chunkName)

  // 1. extractDocumentGrid: lines + linesAndChars + 正/零/负 charSpace + snapToChars 无 linePitch
  {
    const linesOnly = extractDocumentGrid([
      { name: 'w:docGrid', attributes: { 'w:type': 'lines', 'w:linePitch': '312' } },
    ])
    assert.equal(linesOnly.type, 'lines', `${chunkName}: lines 类型应保持`)
    assertApprox(linesOnly.linePitchPx, 312 / 15, `${chunkName}: lines linePitchPx`)
    assert.equal(linesOnly.charSpacePx, undefined, `${chunkName}: 未提供 charSpace 时不应设置 charSpacePx`)

    const linesAndChars = extractDocumentGrid([
      { name: 'w:docGrid', attributes: { 'w:type': 'linesAndChars', 'w:linePitch': '560', 'w:charSpace': '4096' } },
    ])
    assert.equal(linesAndChars.type, 'linesAndChars')
    assertApprox(linesAndChars.linePitchPx, 560 / 15, `${chunkName}: linesAndChars linePitchPx`)
    assertApprox(linesAndChars.charSpacePx, (4096 / 4096) * (96 / 72), `${chunkName}: 正 charSpace 换算为 1pt=1.3333px`)

    const negCharSpace = extractDocumentGrid([
      { name: 'w:docGrid', attributes: { 'w:type': 'linesAndChars', 'w:linePitch': '560', 'w:charSpace': '-2048' } },
    ])
    assertApprox(negCharSpace.charSpacePx, (-2048 / 4096) * (96 / 72), `${chunkName}: 负 charSpace 换算`)

    const zeroCharSpace = extractDocumentGrid([
      { name: 'w:docGrid', attributes: { 'w:type': 'linesAndChars', 'w:linePitch': '560', 'w:charSpace': '0' } },
    ])
    assert.equal(zeroCharSpace.charSpacePx, 0, `${chunkName}: 0 charSpace 应解析为 0`)

    const snapToCharsNoPitch = extractDocumentGrid([
      { name: 'w:docGrid', attributes: { 'w:type': 'snapToChars', 'w:charSpace': '8192' } },
    ])
    assert.ok(snapToCharsNoPitch, `${chunkName}: snapToChars 且有有效 charSpace 时不应因缺少 linePitch 早退`)
    assert.equal(snapToCharsNoPitch.type, 'snapToChars')
    assert.equal(snapToCharsNoPitch.linePitchPx, undefined)
    assertApprox(snapToCharsNoPitch.charSpacePx, (8192 / 4096) * (96 / 72), `${chunkName}: snapToChars charSpacePx`)

    const missingBoth = extractDocumentGrid([
      { name: 'w:docGrid', attributes: { 'w:type': 'lines' } },
    ])
    assert.equal(missingBoth, undefined, `${chunkName}: 缺少 linePitch 且非 snapToChars 应早退`)
  }

  // 2. normalizeParagraphSpacing: 显式 w:line="240" w:lineRule="auto"、1.5 倍、snapToGrid="0"、exact/atLeast、default
  {
    const docGrid = { type: 'linesAndChars', linePitchPx: 560 / 15, charSpacePx: 8 / 3 }

    const implicitAuto = normalizeParagraphSpacing({}, false, undefined, docGrid)
    assertApprox(implicitAuto.documentGridLinePitch, 560 / 15, `${chunkName}: 省略 w:line 时应设置 documentGridLinePitch`)
    assertApprox(implicitAuto.documentGridCharSpace, 8 / 3, `${chunkName}: linesAndChars 应透传 documentGridCharSpace`)

    const explicitSingle = normalizeParagraphSpacing({ line: 240, lineRule: 'auto' }, false, undefined, docGrid)
    assertApprox(explicitSingle.line, 560 / 15, `${chunkName}: 显式单倍行距基准行高应为 1 * linePitch`)
    assert.equal(explicitSingle.lineUnit, 'px')
    assertApprox(explicitSingle.documentGridLinePitch, 560 / 15, `${chunkName}: 显式 w:line="240" w:lineRule="auto" 必须设置 documentGridLinePitch`)
    assertApprox(explicitSingle.documentGridCharSpace, 8 / 3)

    const oneHalfSpacing = normalizeParagraphSpacing({ line: 360, lineRule: 'auto' }, false, undefined, docGrid)
    assertApprox(oneHalfSpacing.line, (560 / 15) * 1.5, `${chunkName}: 1.5 倍行距不应被强行覆盖为 1 倍`)
    assertApprox(oneHalfSpacing.documentGridLinePitch, 560 / 15, `${chunkName}: 1.5 倍行距吸附单位仍应为 linePitchPx`)

    const snapDisabled = normalizeParagraphSpacing({ line: 240, lineRule: 'auto' }, false, false, docGrid)
    assert.equal(snapDisabled.documentGridLinePitch, undefined, `${chunkName}: snapToGrid=false 必须禁用行网格吸附`)
    assert.equal(snapDisabled.documentGridCharSpace, undefined, `${chunkName}: snapToGrid=false 必须禁用字符网格字距`)
    assert.equal(snapDisabled.lineUnit, 'multiplier')

    const exactRule = normalizeParagraphSpacing({ line: 400, lineRule: 'exact' }, false, undefined, docGrid)
    assert.equal(exactRule.documentGridLinePitch, undefined, `${chunkName}: lineRule="exact" 不应启用行网格吸附`)
    assertApprox(exactRule.line, 400 / 15, `${chunkName}: lineRule="exact" 应保留精确行高`)

    const atLeastRule = normalizeParagraphSpacing({ line: 400, lineRule: 'atLeast' }, false, undefined, docGrid)
    assert.equal(atLeastRule.documentGridLinePitch, undefined, `${chunkName}: lineRule="atLeast" 不应启用行网格吸附`)

    const defaultGrid = normalizeParagraphSpacing({ line: 240, lineRule: 'auto' }, false, undefined, {
      type: 'default',
      linePitchPx: 560 / 15,
      charSpacePx: 8 / 3,
    })
    assert.equal(defaultGrid.documentGridLinePitch, undefined, `${chunkName}: type="default" 不应启用行网格`)
    assert.equal(defaultGrid.documentGridCharSpace, undefined, `${chunkName}: type="default" 不应启用字符网格`)

    const zeroCharSpaceSpacing = normalizeParagraphSpacing({ line: 240, lineRule: 'auto' }, false, undefined, {
      type: 'linesAndChars',
      linePitchPx: 560 / 15,
      charSpacePx: 0,
    })
    assert.equal(zeroCharSpaceSpacing.documentGridCharSpace, undefined, `${chunkName}: charSpace=0 不应写入 documentGridCharSpace`)
  }

  // 3. applyDocumentGridCharSpaceToRuns: CJK 生效、Latin 不受影响（含负值）、显式 letterSpacing 不重复叠加、代理对完整
  {
    const charSpacePx = 2.5
    const pureCjk = [{ text: '中文排版测试', pmStart: 1, pmEnd: 7 }]
    const pureCjkOut = applyDocumentGridCharSpaceToRuns(pureCjk, charSpacePx)
    assert.equal(pureCjkOut.length, 1)
    assert.equal(pureCjkOut[0].letterSpacing, charSpacePx, `${chunkName}: 纯 CJK run 应设置 charSpacePx`)

    const pureLatin = [{ text: 'Hello World 2026', pmStart: 1, pmEnd: 17 }]
    const pureLatinOut = applyDocumentGridCharSpaceToRuns(pureLatin, -1.5)
    assert.equal(pureLatinOut.length, 1)
    assert.equal(pureLatinOut[0].letterSpacing, undefined, `${chunkName}: 负 charSpace 不得破坏纯拉丁 run 正常字距`)

    const mixed = [{ text: '中文Hello𠀀世界', pmStart: 10, pmEnd: 21 }]
    const mixedOut = applyDocumentGridCharSpaceToRuns(mixed, -1.25)
    assert.deepEqual(
      Array.from(mixedOut, (r) => ({ text: r.text, ls: r.letterSpacing, pmStart: r.pmStart, pmEnd: r.pmEnd })),
      [
        { text: '中文', ls: -1.25, pmStart: 10, pmEnd: 12 },
        { text: 'Hello', ls: undefined, pmStart: 12, pmEnd: 17 },
        { text: '𠀀世界', ls: -1.25, pmStart: 17, pmEnd: 21 },
      ],
      `${chunkName}: 混合 run 应仅对 CJK 子段应用 charSpace 并精确拆分 pmStart/pmEnd 且不拆代理对`,
    )

    const explicitSpacing = [{ text: '已有显式字距', letterSpacing: 4, pmStart: 1, pmEnd: 7 }]
    const explicitOut = applyDocumentGridCharSpaceToRuns(explicitSpacing, charSpacePx)
    assert.equal(explicitOut[0].letterSpacing, 4, `${chunkName}: 已有显式 w:spacing 字距时不得重复叠加 charSpacePx`)
  }
}

for (const chunkName of layoutChunks) {
  const source = readFileSync(path.join(chunksDir, chunkName), 'utf8')
  const {
    snapLineHeightToDocumentGrid,
    resolveLineHeight,
    paragraphSpacingEqual,
  } = createLayoutHarness(source, chunkName)

  const linePitchPx = 560 / 15 // 37.3333px (28pt)
  const fontSize28ptPx = (28 * 96) / 72 // 37.3333px

  // 显式单倍行距 + 28pt 大号字（自然行高 1.15 * 37.333 = 42.933px）应向上吸附至 2 * linePitchPx = 74.6667px
  const snappedExplicit = resolveLineHeight(
    { line: linePitchPx, lineUnit: 'px', lineRule: 'auto', documentGridLinePitch: linePitchPx },
    fontSize28ptPx,
    fontSize28ptPx,
  )
  assertApprox(snappedExplicit, linePitchPx * 2, `${chunkName}: 显式单倍行距 28pt 字符应吸附至 2 * linePitch`)

  // 禁用 snapToGrid 时（无 documentGridLinePitch），应保持自然行高 42.9333px
  const unsnapped = resolveLineHeight(
    { line: 1.15, lineUnit: 'multiplier', lineRule: 'auto' },
    fontSize28ptPx,
    fontSize28ptPx,
  )
  assertApprox(unsnapped, fontSize28ptPx * 1.15, `${chunkName}: 禁用吸附时应保持自然行高`)

  // 1.5 倍行距（line = 1.5 * linePitchPx），吸附单位仍为 linePitchPx -> 2 * linePitchPx
  const snappedOneHalf = resolveLineHeight(
    { line: linePitchPx * 1.5, lineUnit: 'px', lineRule: 'auto', documentGridLinePitch: linePitchPx },
    16,
    18,
  )
  assertApprox(snappedOneHalf, linePitchPx * 2, `${chunkName}: 1.5 倍行距应以 linePitchPx 为单位向上吸附至 2 * linePitch`)

  // ROW_HEIGHT_EPSILON 精度：刚好等于 1 * linePitchPx 时不得误向上取整到 2 * linePitchPx
  const exactPitch = snapLineHeightToDocumentGrid(linePitchPx + 0.01, { documentGridLinePitch: linePitchPx })
  assertApprox(exactPitch, linePitchPx, `${chunkName}: 浮点误差范围内应复用 ROW_HEIGHT_EPSILON 保持 1 * linePitch`)

  // paragraphSpacingEqual 应区分 documentGridLinePitch 与 documentGridCharSpace 变化
  assert.equal(
    paragraphSpacingEqual(
      { line: 37.33, lineRule: 'auto', documentGridLinePitch: 37.33, documentGridCharSpace: 1.33 },
      { line: 37.33, lineRule: 'auto', documentGridLinePitch: 37.33, documentGridCharSpace: 2.66 },
    ),
    false,
    `${chunkName}: paragraphSpacingEqual 应检测到 documentGridCharSpace 变化`,
  )
  assert.equal(
    paragraphSpacingEqual(
      { line: 37.33, lineRule: 'auto', documentGridLinePitch: 37.33 },
      { line: 37.33, lineRule: 'auto' },
    ),
    false,
    `${chunkName}: paragraphSpacingEqual 应检测到 documentGridLinePitch 变化`,
  )
}

console.log('SuperDoc docGrid charSpace extraction and explicit auto line-spacing grid snap checks passed')
