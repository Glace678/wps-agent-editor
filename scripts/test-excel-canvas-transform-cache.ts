/**
 * Regression suite for cached 2D canvas transform and one-time context wrappers
 * in `src/lightweight-office/utils/fortune-rendering.ts`:
 *  1. 2000 unrotated `fillText` calls invoke `getTransform()` only once per frame.
 *  2. `rotate()`, `translate()`, `scale()`, `transform()`, `setTransform()`,
 *     `resetTransform()`, `save()`, and `restore()` invalidate the cached matrix;
 *     rotated text skips snapping and restored unrotated text resumes snapping.
 *  3. Inline text runs skip x-snapping while keeping y-snapping without `delete`.
 *  4. Dark-mode cell and header colors match existing preservation behavior.
 *  5. Nested draw calls save and restore outer `WorksheetContextState` flags.
 *  6. Context mocks without `getTransform` skip snapping without throwing.
 *  7. Zero own-property `delete` operations run per draw pass and wrappers are
 *     installed only once per `CanvasRenderingContext2D` instance.
 */
import assert from 'node:assert/strict'
import { Canvas, defaultStyle } from '@fortune-sheet/core'
import { configureFortuneRendering } from '../src/lightweight-office/utils/fortune-rendering'

type Matrix2D = { a: number; b: number; c: number; d: number; e: number; f: number }

interface RecordedFillText {
  text: string
  x: number
  y: number
  maxWidth: number | undefined
  fillStyle: string
}

interface RecordedFillRect {
  x: number
  y: number
  width: number
  height: number
  fillStyle: string
}

interface RecordedStroke {
  strokeStyle: string
}

const METHOD_NAMES = new Set([
  'clearRect',
  'fillRect',
  'fillText',
  'stroke',
  'save',
  'restore',
  'scale',
  'rotate',
  'translate',
  'transform',
  'setTransform',
  'resetTransform',
])

function createMockContext(options: { omitGetTransform?: boolean; initialMatrix?: Matrix2D } = {}) {
  let matrix: Matrix2D = options.initialMatrix
    ? { ...options.initialMatrix }
    : { a: 2, b: 0, c: 0, d: 2, e: 0.3, f: 0.7 }
  const matrixStack: Matrix2D[] = []

  const metrics = {
    getTransformCalls: 0,
    deleteCalls: [] as Array<string | symbol>,
    methodAssignments: [] as Array<string | symbol>,
    fillTexts: [] as RecordedFillText[],
    fillRects: [] as RecordedFillRect[],
    clearRects: [] as Array<{ x: number; y: number; width: number; height: number }>,
    strokes: [] as RecordedStroke[],
  }

  const raw: Record<string | symbol, unknown> = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    clearRect(x: number, y: number, width: number, height: number) {
      metrics.clearRects.push({ x, y, width, height })
    },
    fillRect(x: number, y: number, width: number, height: number) {
      metrics.fillRects.push({
        x,
        y,
        width,
        height,
        fillStyle: String(raw.fillStyle),
      })
    },
    fillText(text: string, x: number, y: number, maxWidth?: number) {
      metrics.fillTexts.push({
        text,
        x,
        y,
        maxWidth,
        fillStyle: String(raw.fillStyle),
      })
    },
    stroke() {
      metrics.strokes.push({ strokeStyle: String(raw.strokeStyle) })
    },
    save() {
      matrixStack.push({ ...matrix })
    },
    restore() {
      const popped = matrixStack.pop()
      if (popped) matrix = popped
    },
    scale(sx: number, sy: number) {
      matrix = {
        a: matrix.a * sx,
        b: matrix.b * sx,
        c: matrix.c * sy,
        d: matrix.d * sy,
        e: matrix.e,
        f: matrix.f,
      }
    },
    rotate(angle: number) {
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const { a, b, c, d, e, f } = matrix
      matrix = {
        a: a * cos + c * sin,
        b: b * cos + d * sin,
        c: c * cos - a * sin,
        d: d * cos - b * sin,
        e,
        f,
      }
    },
    translate(tx: number, ty: number) {
      matrix = {
        ...matrix,
        e: matrix.e + matrix.a * tx + matrix.c * ty,
        f: matrix.f + matrix.b * tx + matrix.d * ty,
      }
    },
    transform(a: number, b: number, c: number, d: number, e: number, f: number) {
      const m = matrix
      matrix = {
        a: m.a * a + m.c * b,
        b: m.b * a + m.d * b,
        c: m.a * c + m.c * d,
        d: m.b * c + m.d * d,
        e: m.a * e + m.c * f + m.e,
        f: m.b * e + m.d * f + m.f,
      }
    },
    setTransform(aOrMatrix: number | Matrix2D, b = 0, c = 0, d = 1, e = 0, f = 0) {
      if (typeof aOrMatrix === 'object' && aOrMatrix !== null) {
        matrix = { ...aOrMatrix }
      } else {
        matrix = { a: aOrMatrix, b, c, d, e, f }
      }
    },
    resetTransform() {
      matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }
    },
  }

  if (!options.omitGetTransform) {
    raw.getTransform = () => {
      metrics.getTransformCalls += 1
      return { ...matrix }
    }
  }

  const proxy = new Proxy(raw, {
    set(target, prop, value, receiver) {
      if (typeof prop === 'string' && METHOD_NAMES.has(prop)) {
        metrics.methodAssignments.push(prop)
      }
      return Reflect.set(target, prop, value, receiver)
    },
    deleteProperty(target, prop) {
      metrics.deleteCalls.push(prop)
      return Reflect.deleteProperty(target, prop)
    },
  }) as unknown as CanvasRenderingContext2D

  return { ctx: proxy, metrics }
}

function createWorksheetCanvasElement(ctx: CanvasRenderingContext2D) {
  return {
    isConnected: false,
    width: 0,
    height: 0,
    style: { width: '', height: '', left: '', top: '', imageRendering: '' },
    parentElement: null,
    offsetParent: null,
    classList: {
      contains(cls: string) {
        return cls === 'fortune-sheet-canvas'
      },
    },
    closest(selector: string) {
      return selector === '.excel-editor-shell' ? { dataset: {}, querySelector: () => null } : null
    },
    getContext(kind: string) {
      return kind === '2d' ? ctx : null
    },
  }
}

// Install minimal DOM globals so `fortune-rendering.ts` can run in Node.
let darkModeEnabled = false
const prevWindow = (globalThis as Record<string, unknown>).window
const prevDocument = (globalThis as Record<string, unknown>).document

;(globalThis as Record<string, unknown>).window = {
  devicePixelRatio: 2,
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
}
;(globalThis as Record<string, unknown>).document = {
  documentElement: {
    classList: {
      contains(cls: string) {
        return cls === 'dark' ? darkModeEnabled : false
      },
    },
  },
}

// Replace Canvas.prototype draw bodies BEFORE `configureFortuneRendering()` wraps them,
// so the real wrappers in `fortune-rendering.ts` wrap our test hooks directly.
type HookFn = (this: MockCanvasInstance, ...args: unknown[]) => unknown
let drawMainHook: HookFn = () => undefined
let drawRowHeaderHook: HookFn = () => undefined
let drawColumnHeaderHook: HookFn = () => undefined
let cellRenderHook: HookFn = () => undefined
let cellTextRenderHook: HookFn = () => undefined

const proto = Canvas.prototype as unknown as Record<string, HookFn>
const savedDrawMain = proto.drawMain
const savedDrawRowHeader = proto.drawRowHeader
const savedDrawColumnHeader = proto.drawColumnHeader
const savedCellRender = proto.cellRender
const savedCellTextRender = proto.cellTextRender

proto.drawMain = function testDrawMain(...args: unknown[]) {
  return drawMainHook.apply(this, args)
}
proto.drawRowHeader = function testDrawRowHeader(...args: unknown[]) {
  return drawRowHeaderHook.apply(this, args)
}
proto.drawColumnHeader = function testDrawColumnHeader(...args: unknown[]) {
  return drawColumnHeaderHook.apply(this, args)
}
proto.cellRender = function testCellRender(...args: unknown[]) {
  return cellRenderHook.apply(this, args)
}
proto.cellTextRender = function testCellTextRender(...args: unknown[]) {
  return cellTextRenderHook.apply(this, args)
}

configureFortuneRendering()

interface MockCanvasInstance {
  canvasElement: unknown
  sheetCtx: unknown
  drawMain: (...args: unknown[]) => unknown
  drawRowHeader: (...args: unknown[]) => unknown
  drawColumnHeader: (...args: unknown[]) => unknown
  cellRender: (...args: unknown[]) => unknown
  cellTextRender: (...args: unknown[]) => unknown
}

function makeCanvasInstance(
  ctx: CanvasRenderingContext2D,
  cells: Array<Array<{ bg?: string; fc?: string } | null>> = [],
): MockCanvasInstance {
  const instance = Object.create(Canvas.prototype) as MockCanvasInstance
  instance.canvasElement = createWorksheetCanvasElement(ctx)
  instance.sheetCtx = {
    currentSheetId: 'sheet-1',
    devicePixelRatio: 2,
    luckysheetfile: [
      {
        id: 'sheet-1',
        name: 'Sheet1',
        data: cells,
      },
    ],
  }
  return instance
}

try {
  // -------------------------------------------------------------------------
  // 1. 2000 unrotated fillText calls invoke getTransform() only once per frame
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0.3, f: 0.7 },
    })
    const canvas = makeCanvasInstance(ctx)

    drawMainHook = () => {
      ctx.clearRect(0, 0, 800, 600)
      for (let i = 0; i < 2000; i += 1) {
        ctx.fillText(`C${i}`, 10.12 + i * 0.25, 20.18 + (i % 40) * 0.33)
      }
    }

    canvas.drawMain()
    assert.equal(
      metrics.getTransformCalls,
      1,
      '2000 unrotated fillText calls in one draw pass should call getTransform() exactly once',
    )
    assert.equal(metrics.fillTexts.length, 2000)
    assert.equal(metrics.deleteCalls.length, 0, 'light drawMain must not delete any context property')

    // Verify exact pixel snapping: drawY = (round(y*d + f) - f) / d, drawX = (round(x*a + e) - e) / a
    const first = metrics.fillTexts[0]
    const expectedX = (Math.round(10.12 * 2 + 0.3) - 0.3) / 2
    const expectedY = (Math.round(20.18 * 2 + 0.7) - 0.7) / 2
    assert.ok(Math.abs(first.x - expectedX) < 1e-12, `expected snapped x=${expectedX}, got ${first.x}`)
    assert.ok(Math.abs(first.y - expectedY) < 1e-12, `expected snapped y=${expectedY}, got ${first.y}`)

    // Verify opaque clearRect painted white via originalFillRect in light mode
    assert.equal(metrics.clearRects.length, 0)
    assert.equal(metrics.fillRects.length, 1)
    assert.equal(metrics.fillRects[0].fillStyle, '#ffffff')

    // Second draw pass on same context: zero new method assignments & zero deletes
    const assignmentsAfterFirstPass = metrics.methodAssignments.length
    assert.ok(assignmentsAfterFirstPass > 0, 'one-time wrappers should be installed on first pass')
    canvas.drawMain()
    assert.equal(
      metrics.methodAssignments.length,
      assignmentsAfterFirstPass,
      'subsequent draw passes must not reassign context methods',
    )
    assert.equal(metrics.getTransformCalls, 2, 'second frame should refresh getTransform() once on entry')
    assert.equal(metrics.deleteCalls.length, 0, 'second frame must not delete any context property')
  }

  // -------------------------------------------------------------------------
  // 2. Transform mutations invalidate cache; rotated text skips snapping
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const canvas = makeCanvasInstance(ctx)

    drawMainHook = () => {
      // Unrotated baseline (call 1)
      ctx.fillText('unrotated-1', 10.13, 20.17)
      ctx.fillText('unrotated-2', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 1)

      // save() + rotate() -> invalidates cache; rotated text must NOT snap
      ctx.save()
      ctx.rotate(Math.PI / 4)
      ctx.fillText('rotated', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 2)

      // restore() -> pops valid matrix from JS stack without calling getTransform(); unrotated snapping resumes
      ctx.restore()
      ctx.fillText('restored', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 2)

      // translate() -> updates e/f in-place without calling getTransform()
      ctx.translate(0.15, 0.2)
      ctx.fillText('translated', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 2)

      // scale() -> updates a/b/c/d in-place without calling getTransform()
      ctx.scale(1.5, 1.5)
      ctx.fillText('scaled', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 2)

      // transform(), setTransform(), resetTransform() each invalidate cache
      ctx.transform(1, 0, 0, 1, 0.25, 0.25)
      ctx.fillText('transformed', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 3)

      ctx.setTransform(2, 0, 0, 2, 0, 0)
      ctx.fillText('set-transformed', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 4)

      ctx.resetTransform()
      ctx.fillText('reset', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 5)
    }

    canvas.drawMain()

    const byText = new Map(metrics.fillTexts.map((entry) => [entry.text, entry]))
    // Rotated text skips snapping completely
    assert.equal(byText.get('rotated')!.x, 10.13)
    assert.equal(byText.get('rotated')!.y, 20.17)
    // Restored text snaps at a=2, d=2, e=0, f=0 -> round(20.26)/2 = 10, round(40.34)/2 = 20
    assert.equal(byText.get('restored')!.x, 10)
    assert.equal(byText.get('restored')!.y, 20)
    // Translated by (0.15, 0.2) at scale 2 -> e=0.3, f=0.4
    const expTransX = (Math.round(10.13 * 2 + 0.3) - 0.3) / 2
    const expTransY = (Math.round(20.17 * 2 + 0.4) - 0.4) / 2
    assert.ok(Math.abs(byText.get('translated')!.x - expTransX) < 1e-12)
    assert.ok(Math.abs(byText.get('translated')!.y - expTransY) < 1e-12)
    // resetTransform -> identity (1, 0, 0, 1, 0, 0) -> rounds to integers
    assert.equal(byText.get('reset')!.x, 10)
    assert.equal(byText.get('reset')!.y, 20)
    assert.equal(metrics.deleteCalls.length, 0)
  }

  // -------------------------------------------------------------------------
  // 3. Inline text runs skip x-snapping while preserving y-snapping & no delete
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const canvas = makeCanvasInstance(ctx)

    cellTextRenderHook = () => {
      ctx.fillText('inline-run', 10.13, 20.17)
    }
    drawMainHook = function () {
      this.cellTextRender({ values: [{ inline: true }] } as never, ctx)
      ctx.fillText('after-inline', 10.13, 20.17)
    }

    canvas.drawMain()
    assert.equal(metrics.fillTexts[0].x, 10.13, 'inline text must skip x snapping')
    assert.equal(metrics.fillTexts[0].y, 20, 'inline text must still snap y baseline')
    assert.equal(metrics.fillTexts[1].x, 10, 'normal text after inline run must resume x snapping')
    assert.equal(metrics.fillTexts[1].y, 20)
    assert.equal(metrics.deleteCalls.length, 0, 'cellTextRender must not delete ACTIVE_INLINE_TEXT')
  }

  // -------------------------------------------------------------------------
  // 4. Dark-mode cell and header color preservation + nested draw state restore
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = true
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const cells = [
      [
        null, // (0,0) default unstyled cell
        { bg: '#ffeb3b', fc: '#1565c0' }, // (0,1) authored bg + authored fc
        { fc: '#000000' }, // (0,2) implicit dark bg + explicit pure black fc (must lift)
      ],
    ]
    const canvas = makeCanvasInstance(ctx, cells)

    cellRenderHook = function (row: unknown, col: unknown) {
      const r = Number(row)
      const c = Number(col)
      if (r === 0 && c === 0) {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, 100, 20)
        ctx.fillStyle = '#333333'
        ctx.fillText('default-cell', 10.13, 20.17)
      } else if (r === 0 && c === 1) {
        ctx.fillStyle = '#ffeb3b'
        ctx.fillRect(100, 0, 100, 20)
        ctx.fillStyle = '#1565c0'
        ctx.fillText('authored-cell', 110.13, 20.17)
      } else if (r === 0 && c === 2) {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(200, 0, 100, 20)
        ctx.fillStyle = '#000000'
        ctx.fillText('black-text-cell', 210.13, 20.17)
      }
    }

    drawRowHeaderHook = () => {
      // White header fill -> dark background; non-white fill preserved
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, 46, 20)
      ctx.fillStyle = '#1e88e5'
      ctx.fillRect(0, 20, 46, 20)
      // Default header text -> light text; colored text preserved
      ctx.fillStyle = '#333333'
      ctx.fillText('header-default', 5.13, 15.17)
      ctx.fillStyle = '#e53935'
      ctx.fillText('header-red', 5.13, 35.17)
    }

    drawMainHook = function () {
      // clearRect in dark mode -> #000000 without consuming paintsWorksheetBase
      ctx.clearRect(0, 0, 800, 600)
      // First worksheet base fillRect -> #000000
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, 800, 600)
      // Second non-cell fillRect (e.g. selection highlight) -> preserved
      ctx.fillStyle = '#abcdef'
      ctx.fillRect(10, 10, 50, 50)

      // Nested header draw inside drawMain must NOT clobber outer darkBaseActive!
      this.drawRowHeader()

      // Cells after nested header draw must still use dark base rules
      this.cellRender(0, 0, 0, 0, 100, 20, 0, ctx, null, null)
      this.cellRender(0, 1, 100, 0, 200, 20, 0, ctx, null, null)
      this.cellRender(0, 2, 200, 0, 300, 20, 0, ctx, null, null)

      // Border strokes: pure black lifted to #767676, colored preserved
      ctx.strokeStyle = '#000000'
      ctx.stroke()
      ctx.strokeStyle = '#ff0000'
      ctx.stroke()
    }

    const prevDefaultStroke = defaultStyle.strokeStyle
    canvas.drawMain()
    assert.equal(defaultStyle.strokeStyle, prevDefaultStroke, 'defaultStyle.strokeStyle must be restored')
    assert.equal(metrics.deleteCalls.length, 0, 'dark mode draw passes must not delete any context property')

    // Verify fillRect colors in order:
    // 0: clearRect -> #000000
    // 1: worksheet base -> #000000
    // 2: non-cell overlay -> #abcdef
    // 3: nested header white -> #000000
    // 4: nested header colored -> #1e88e5
    // 5: cell(0,0) default -> #000000
    // 6: cell(0,1) authored -> #ffeb3b
    // 7: cell(0,2) default -> #000000
    assert.deepEqual(
      metrics.fillRects.map((r) => r.fillStyle),
      ['#000000', '#000000', '#abcdef', '#000000', '#1e88e5', '#000000', '#ffeb3b', '#000000'],
    )

    // Verify fillText colors and snapping
    const textByLabel = new Map(metrics.fillTexts.map((t) => [t.text, t]))
    assert.equal(textByLabel.get('header-default')!.fillStyle, '#f5f5f5')
    assert.equal(textByLabel.get('header-red')!.fillStyle, '#e53935')
    assert.equal(textByLabel.get('default-cell')!.fillStyle, '#f5f5f5')
    assert.equal(textByLabel.get('authored-cell')!.fillStyle, '#1565c0')
    assert.equal(textByLabel.get('black-text-cell')!.fillStyle, '#f5f5f5')
    assert.equal(textByLabel.get('default-cell')!.x, 10)
    assert.equal(textByLabel.get('default-cell')!.y, 20)

    // Verify border strokes
    assert.deepEqual(
      metrics.strokes.map((s) => s.strokeStyle),
      ['#767676', '#ff0000'],
    )
  }

  // -------------------------------------------------------------------------
  // 5. Context mocks without getTransform skip snapping without throwing
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx, metrics } = createMockContext({ omitGetTransform: true })
    const canvas = makeCanvasInstance(ctx)

    drawMainHook = () => {
      ctx.fillText('no-get-transform', 12.34, 56.78)
    }

    canvas.drawMain()
    assert.equal(metrics.fillTexts.length, 1)
    assert.equal(metrics.fillTexts[0].x, 12.34)
    assert.equal(metrics.fillTexts[0].y, 56.78)
    assert.equal(metrics.deleteCalls.length, 0)
  }

  // -------------------------------------------------------------------------
  // 6. External Object.defineProperty redefinition of fillRect/fillText after
  //    initial draw re-attaches wrappers on the next draw pass (dark mode intact)
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = true
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const canvas = makeCanvasInstance(ctx)

    drawMainHook = () => {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, 800, 600)
      ctx.fillStyle = '#333333'
      ctx.fillText('hello', 10.13, 20.17)
    }

    // Initial draw installs wrappers once.
    canvas.drawMain()
    assert.equal(metrics.fillRects[0].fillStyle, '#000000')

    // Simulate external instrumentation (such as e2e scroll probe) redefining
    // fillRect/fillText with accessors that default to the unpatched prototype.
    const protoFillRect = Object.getPrototypeOf(ctx).fillRect as CanvasRenderingContext2D['fillRect']
    const protoFillText = Object.getPrototypeOf(ctx).fillText as CanvasRenderingContext2D['fillText']
    let currentFillRect: CanvasRenderingContext2D['fillRect'] | undefined
    let currentFillText: CanvasRenderingContext2D['fillText'] | undefined
    let fillRectCalls = 0
    let fillRectAssignments = 0
    let fillTextAssignments = 0

    Object.defineProperty(ctx, 'fillRect', {
      configurable: true,
      get() {
        const fn = currentFillRect ?? protoFillRect
        return function (this: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
          fillRectCalls += 1
          return fn.call(this, x, y, w, h)
        }
      },
      set(val: CanvasRenderingContext2D['fillRect']) {
        fillRectAssignments += 1
        currentFillRect = val
      },
    })
    Object.defineProperty(ctx, 'fillText', {
      configurable: true,
      get() {
        return currentFillText ?? protoFillText
      },
      set(val: CanvasRenderingContext2D['fillText']) {
        fillTextAssignments += 1
        currentFillText = val
      },
    })

    metrics.fillRects.length = 0
    metrics.fillTexts.length = 0
    canvas.drawMain()

    assert.equal(metrics.fillRects.length, 1)
    assert.equal(metrics.fillRects[0].fillStyle, '#000000', 'dark surface must stay black after external fillRect redefinition')
    assert.equal(metrics.fillTexts[0].x, 10, 'fillText pixel snapping must stay active after external fillText redefinition')
    assert.equal(metrics.fillTexts[0].y, 20)
    assert.equal(fillRectCalls, 1)
    assert.equal(fillRectAssignments, 1, 'fillRect wrapper re-attached once at outer frame entry')
    assert.equal(fillTextAssignments, 1, 'fillText wrapper re-attached once at outer frame entry')
    assert.equal(metrics.deleteCalls.length, 0)
  }

  // -------------------------------------------------------------------------
  // 7. 480x save() -> scale(z, z) -> fillText() -> restore() loop invokes
  //    getTransform() only once per frame; rotate/setTransform/unbalanced
  //    restore fall back cleanly and resume exact pixel snapping
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    })
    const canvas = makeCanvasInstance(ctx)
    const dpr = 1.5
    const zoom = 1.25

    drawMainHook = () => {
      ctx.save()
      ctx.scale(dpr, dpr)
      for (let i = 0; i < 480; i += 1) {
        ctx.save()
        ctx.scale(zoom, zoom)
        ctx.fillText(`cell-${i}`, 12.13 + (i % 12) * 0.17, 18.29 + Math.floor(i / 12) * 0.11)
        ctx.restore()
      }
      ctx.restore()
    }

    canvas.drawMain()
    assert.equal(
      metrics.getTransformCalls,
      1,
      '480 per-cell save()/scale()/fillText()/restore() cycles must call getTransform() exactly once',
    )
    assert.equal(metrics.fillTexts.length, 480)
    const effScale = dpr * zoom
    const first = metrics.fillTexts[0]
    const expectedX = Math.round(12.13 * effScale) / effScale
    const expectedY = Math.round(18.29 * effScale) / effScale
    assert.ok(Math.abs(first.x - expectedX) < 1e-12, `expected scaled snapped x=${expectedX}, got ${first.x}`)
    assert.ok(Math.abs(first.y - expectedY) < 1e-12, `expected scaled snapped y=${expectedY}, got ${first.y}`)

    // Frame with rotate() and setTransform() in the middle falls back cleanly
    metrics.fillTexts.length = 0
    const callsBeforeMixed = metrics.getTransformCalls
    drawMainHook = () => {
      ctx.save()
      ctx.scale(2, 2)
      ctx.save()
      ctx.rotate(Math.PI / 6)
      ctx.fillText('mid-rotated', 10.13, 20.17)
      ctx.restore()
      ctx.fillText('post-rotated', 10.13, 20.17)
      ctx.setTransform(1, 0, 0, 1, 0.25, 0.25)
      ctx.fillText('post-setTransform', 10.13, 20.17)
      ctx.restore()
    }
    canvas.drawMain()
    const mixedByText = new Map(metrics.fillTexts.map((entry) => [entry.text, entry]))
    assert.equal(mixedByText.get('mid-rotated')!.x, 10.13, 'rotated text must skip x snapping')
    assert.equal(mixedByText.get('mid-rotated')!.y, 20.17, 'rotated text must skip y snapping')
    assert.equal(mixedByText.get('post-rotated')!.x, 10, 'post-restore unrotated text must resume snapping')
    assert.equal(mixedByText.get('post-rotated')!.y, 20)
    const expSetX = Math.round(10.13 + 0.25) - 0.25
    const expSetY = Math.round(20.17 + 0.25) - 0.25
    assert.ok(Math.abs(mixedByText.get('post-setTransform')!.x - expSetX) < 1e-12)
    assert.ok(Math.abs(mixedByText.get('post-setTransform')!.y - expSetY) < 1e-12)
    assert.equal(
      metrics.getTransformCalls - callsBeforeMixed,
      3,
      'mixed frame should call getTransform() once on entry, once after rotate, and once after setTransform',
    )
  }

  // -------------------------------------------------------------------------
  // 8. WeakMap shell cache calls canvas.closest() once across non-drag frames
  //    and accurately syncs resize guide line when col/row resize is active
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    let closestCalls = 0
    const guideLine = { style: { left: '', top: '' } }
    const colHandle = { style: { left: '' } }
    const rowHandle = { style: { top: '' } }
    const connectedShell = {
      isConnected: true,
      dataset: {} as Record<string, string>,
      querySelector(selector: string) {
        if (selector === '.fortune-change-size-line') {
          return guideLine
        }
        if (selector === '.fortune-cols-change-size') {
          return colHandle
        }
        if (selector === '.fortune-rows-change-size') {
          return rowHandle
        }
        return null
      },
    }
    const instance = Object.create(Canvas.prototype) as MockCanvasInstance
    instance.canvasElement = {
      isConnected: true,
      width: 0,
      height: 0,
      style: { width: '', height: '', left: '', top: '', imageRendering: '' },
      parentElement: null,
      offsetParent: null,
      classList: {
        contains(cls: string) {
          return cls === 'fortune-sheet-canvas'
        },
      },
      closest(selector: string) {
        closestCalls += 1
        return selector === '.excel-editor-shell' ? connectedShell : null
      },
      getContext(kind: string) {
        return kind === '2d' ? ctx : null
      },
    }
    const sheetCtx: Record<string, unknown> = {
      currentSheetId: 'sheet-1',
      devicePixelRatio: 2,
      scrollLeft: 0,
      scrollTop: 0,
      visibledatacolumn: [80, 180, 260],
      visibledatarow: [20, 40, 75],
      luckysheet_cols_change_size: false,
      luckysheet_rows_change_size: false,
      luckysheetfile: [
        {
          id: 'sheet-1',
          name: 'Sheet1',
          data: [],
        },
      ],
    }
    instance.sheetCtx = sheetCtx
    drawMainHook = () => undefined

    // 10 consecutive non-drag draw frames must invoke canvas.closest() only once
    for (let frame = 0; frame < 10; frame += 1) {
      instance.drawMain()
    }
    assert.equal(
      closestCalls,
      1,
      'connected worksheet canvas must cache .excel-editor-shell and call canvas.closest() only once across frames',
    )
    assert.equal(guideLine.style.left, '')
    assert.equal(guideLine.style.top, '')

    // Entering column resize mode updates guide line & handle without extra closest() calls
    sheetCtx.luckysheet_cols_change_size = true
    sheetCtx.luckysheet_cols_change_size_start = [100, 1]
    instance.drawMain()
    assert.equal(closestCalls, 1)
    assert.equal(guideLine.style.left, '177px')
    assert.equal(colHandle.style.left, '176px')

    // Entering row resize mode updates vertical guide line & handle without extra closest() calls
    sheetCtx.luckysheet_cols_change_size = false
    sheetCtx.luckysheet_rows_change_size = true
    sheetCtx.luckysheet_rows_change_size_start = [40, 2]
    instance.drawMain()
    assert.equal(closestCalls, 1)
    assert.equal(guideLine.style.top, '72px')
    assert.equal(rowHandle.style.top, '71px')
  }

  // -------------------------------------------------------------------------
  // 9. Dark-mode cell with skipped default-bg fillRect preserves dataBar color
  //    while merged unstyled cell white fillRect still repaints #000000
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = true
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const cells = [
      [
        { fc: '#000000' }, // (0,0) unstyled bg + dataBar fillRect (no default #ffffff fillRect)
        null, // (0,1) merged unstyled cell that still paints default #ffffff background
      ],
    ]
    const canvas = makeCanvasInstance(ctx, cells)

    cellRenderHook = function (row: unknown, col: unknown) {
      const r = Number(row)
      const c = Number(col)
      if (r === 0 && c === 0) {
        // Default background fillRect was skipped; first fillRect is a conditional dataBar.
        ctx.fillStyle = '#63c384'
        ctx.fillRect(2, 2, 60, 16)
        ctx.fillStyle = '#000000'
        ctx.fillText('databar-cell', 10.13, 14.17)
      } else if (r === 0 && c === 1) {
        // Merged unstyled cell paints #ffffff background to cover interior gridlines.
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(100, 0, 200, 40)
      }
    }

    drawMainHook = function () {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, 800, 600)
      this.cellRender(0, 0, 0, 0, 100, 20, 0, ctx, null, null)
      this.cellRender(0, 1, 100, 0, 300, 40, 0, ctx, null, null)
    }

    canvas.drawMain()
    assert.deepEqual(
      metrics.fillRects.map((rect) => rect.fillStyle),
      ['#000000', '#63c384', '#000000'],
      'skipped default-bg must not clobber dataBar fillRect, while merged #ffffff still paints #000000',
    )
    assert.equal(metrics.fillTexts[0].fillStyle, '#f5f5f5', 'pure black text on dark cell still lifts to #f5f5f5')
  }

  // -------------------------------------------------------------------------
  // 10. Flat transform stack preserves deep save/restore/scale/translate nesting
  //     beyond initial capacity (24 levels) and handles restore underflow safely
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = false
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const canvas = makeCanvasInstance(ctx)

    drawMainHook = () => {
      ctx.fillText('base', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 1)

      const depth = 24
      for (let i = 0; i < depth; i += 1) {
        ctx.save()
        ctx.translate(0.5, 0.25)
        ctx.scale(1, 1)
      }
      ctx.fillText('deep', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 1, 'deep save/translate/scale must not call getTransform()')

      for (let i = 0; i < depth; i += 1) {
        ctx.restore()
      }
      ctx.fillText('unwound', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 1, 'unwinding 24 flat stack frames must not call getTransform()')

      // Underflow restore invalidates cleanly and falls back to getTransform()
      ctx.restore()
      ctx.fillText('after-underflow', 10.13, 20.17)
      assert.equal(metrics.getTransformCalls, 2)
    }

    canvas.drawMain()
    const byText = new Map(metrics.fillTexts.map((entry) => [entry.text, entry]))
    assert.equal(byText.get('base')!.x, 10)
    assert.equal(byText.get('base')!.y, 20)
    assert.equal(byText.get('unwound')!.x, 10)
    assert.equal(byText.get('unwound')!.y, 20)
    assert.equal(byText.get('after-underflow')!.x, 10)
    assert.equal(byText.get('after-underflow')!.y, 20)
  }

  // -------------------------------------------------------------------------
  // 11. Dark-mode wrappedStroke color cache lifts repeated pure black strokes
  //     and preserves custom colored strokes without leaking strokeStyle
  // -------------------------------------------------------------------------
  {
    darkModeEnabled = true
    const { ctx, metrics } = createMockContext({
      initialMatrix: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
    })
    const canvas = makeCanvasInstance(ctx)

    drawMainHook = () => {
      ctx.strokeStyle = '#000000'
      ctx.stroke()
      ctx.stroke()
      assert.equal(ctx.strokeStyle, '#000000', 'strokeStyle must be restored after lifted black stroke')

      ctx.strokeStyle = '#ff0000'
      ctx.stroke()
      ctx.stroke()
      assert.equal(ctx.strokeStyle, '#ff0000')

      ctx.strokeStyle = 'rgb(0, 0, 0)'
      ctx.stroke()
      assert.equal(ctx.strokeStyle, 'rgb(0, 0, 0)')

      ctx.strokeStyle = '#0066cc'
      ctx.stroke()
      assert.equal(ctx.strokeStyle, '#0066cc')
    }

    canvas.drawMain()
    assert.deepEqual(
      metrics.strokes.map((entry) => entry.strokeStyle),
      ['#767676', '#767676', '#ff0000', '#ff0000', '#767676', '#0066cc'],
      'dark-mode wrappedStroke cache must lift pure black and preserve custom colors',
    )
  }

  console.log('PASS  Excel canvas transform cache and zero-delete context wrappers verified')
} finally {
  proto.drawMain = savedDrawMain
  proto.drawRowHeader = savedDrawRowHeader
  proto.drawColumnHeader = savedDrawColumnHeader
  proto.cellRender = savedCellRender
  proto.cellTextRender = savedCellTextRender
  if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
  else (globalThis as Record<string, unknown>).window = prevWindow
  if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
  else (globalThis as Record<string, unknown>).document = prevDocument
}
