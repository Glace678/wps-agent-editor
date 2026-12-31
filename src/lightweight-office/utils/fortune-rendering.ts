import {
  Canvas,
  defaultStyle,
  getFlowdata,
  locale,
} from '@fortune-sheet/core'
import type { Cell, Context } from '@fortune-sheet/core'
import {
  DEFAULT_OFFICE_FONT_FAMILY,
  getOrderedFontFamilyEntries,
  normalizeSystemFontFamilyName,
  type SystemFontFace,
} from './system-fonts'
import { getCappedExcelDevicePixelRatio } from './excel-viewport-lifecycle'
import {
  isAuthoredExcelCellColor,
  isImplicitFortuneFontColor,
  isPureBlackExcelColor,
} from './excel-color'

const PATCH_FLAG = Symbol.for('officeagentic.fortune.worksheet-dark-defaults-v2')
const GET_CONTEXT_PATCH_FLAG = Symbol.for('officeagentic.fortune.opaque-worksheet-canvas-v1')
const ACTIVE_CELL_PAINT = Symbol('officeagentic.fortune.active-cell-paint')
const ACTIVE_DARK_BASE_CONTEXT = Symbol('officeagentic.fortune.active-dark-base-context')
const TRANSFORM_MUTATION_METHODS = [
  'save',
  'restore',
  'scale',
  'rotate',
  'translate',
  'transform',
  'setTransform',
  'resetTransform',
] as const
const DRAW_METHODS = [
  'drawMain',
  'drawRowHeader',
  'drawColumnHeader',
  'drawFreezeLine',
] as const
const CELL_DRAW_METHODS = [
  { name: 'cellRender', contextIndex: 7, conditionalFormatIndex: 9 },
  { name: 'nullCellRender', contextIndex: 6, conditionalFormatIndex: 8 },
  { name: 'cellOverflowRender', contextIndex: 4, conditionalFormatIndex: 10 },
] as const
const FORTUNE_LANGUAGES = ['en', 'zh', 'es', 'ru', 'zh-TW', 'hi'] as const
const LIGHT_WORKSHEET_BACKGROUND = '#ffffff'
const DARK_WORKSHEET_BACKGROUND = '#000000'
const DARK_WORKSHEET_TEXT = '#f5f5f5'
const DARK_WORKSHEET_GRID = '#2a2a2a'
// WCAG AA contrast against both #000000 dark canvas and #ffffff light-filled cells.
const DARK_WORKSHEET_BLACK_BORDER = '#767676'
export const FORTUNE_FALLBACK_FONT_STACK = '"Helvetica Neue", Helvetica, Arial, "PingFang SC", "Hiragino Sans GB", "Heiti SC", "Microsoft YaHei", "WenQuanYi Micro Hei", sans-serif'

type CanvasDrawMethod = (this: Canvas, ...args: unknown[]) => unknown
type ConditionalFormatStyle = {
  cellColor?: unknown
  textColor?: unknown
}
type ConditionalFormatMap = Record<string, ConditionalFormatStyle | undefined>
type CellPaintState = {
  useDarkDefaultBackground: boolean
  useDarkDefaultText: boolean
  liftInvisibleBlackText: boolean
  paintsCellBackground: boolean
}
type PatchedCanvas = Canvas & {
  [ACTIVE_CELL_PAINT]?: CellPaintState[]
  [ACTIVE_DARK_BASE_CONTEXT]?: CanvasRenderingContext2D | null
}
const INITIAL_TRANSFORM_STACK_CAPACITY = 16
interface WorksheetContextState {
  opaqueActive: boolean
  baseFill: string
  darkBaseActive: boolean
  darkBaseCanvas: PatchedCanvas | null
  paintsWorksheetBase: boolean
  darkHeaderActive: boolean
  inlineText: boolean
  transformDirty: boolean
  transformStackValues: number[]
  transformStackValidity: number[]
  transformStackTop: number
  transformStackValid: boolean
  lastCheckedStrokeStyle: CanvasRenderingContext2D['strokeStyle'] | undefined
  lastCheckedStrokeIsPureBlack: boolean
  a: number
  b: number
  c: number
  d: number
  e: number
  f: number
  originalClearRect: CanvasRenderingContext2D['clearRect']
  originalFillRect: CanvasRenderingContext2D['fillRect']
  originalFillText: CanvasRenderingContext2D['fillText']
  originalStroke: CanvasRenderingContext2D['stroke']
  wrappedClearRect: CanvasRenderingContext2D['clearRect']
  wrappedFillRect: CanvasRenderingContext2D['fillRect']
  wrappedFillText: CanvasRenderingContext2D['fillText']
  wrappedStroke: CanvasRenderingContext2D['stroke']
}
type SpreadsheetFontMenuItem = {
  familyName: string
  menuName: string
}

export interface FortuneLiveContextLike {
  currentSheetId?: string
  devicePixelRatio?: number
  lang?: string
  defaultFontSize?: number
  zoomRatio?: number
  scrollLeft?: number
  scrollTop?: number
  defaultcollen?: number
  defaultrowlen?: number
  ch_width?: number
  rh_height?: number
  visibledatacolumn?: number[]
  visibledatarow?: number[]
  luckysheet_cols_change_size?: boolean
  luckysheet_cols_change_size_start?: [number, number]
  luckysheet_rows_change_size?: boolean
  luckysheet_rows_change_size_start?: [number, number]
  config?: {
    columnlen?: Record<string, number>
    rowlen?: Record<string, number>
    colhidden?: Record<string, number>
    rowhidden?: Record<string, number>
  }
  luckysheetfile?: Array<{
    id?: string
    zoomRatio?: number
    frozen?: {
      type?: string
      range?: {
        row_focus?: number
        column_focus?: number
      }
    }
    config?: {
      columnlen?: Record<string, number>
      rowlen?: Record<string, number>
      colhidden?: Record<string, number>
      rowhidden?: Record<string, number>
    }
  }>
}

const liveContextByElement = new WeakMap<Element, FortuneLiveContextLike>()
const shellByCanvas = new WeakMap<HTMLCanvasElement, HTMLElement>()

export function getFortuneLiveContext(element: Element | null | undefined): FortuneLiveContextLike | null {
  if (!element) return null
  const direct = liveContextByElement.get(element)
  if (direct) return direct
  const canvas = element.querySelector?.('canvas.fortune-sheet-canvas')
  return canvas ? (liveContextByElement.get(canvas) ?? null) : null
}

function syncResizeGuideLineWithCanvas(
  canvas: HTMLCanvasElement,
  sheetCtx: FortuneLiveContextLike | null | undefined,
) {
  if (!sheetCtx) {
    return
  }
  let shell = shellByCanvas.get(canvas)
  if (!shell || !shell.isConnected) {
    const resolvedShell = canvas.closest<HTMLElement>('.excel-editor-shell')
    if (!resolvedShell) {
      return
    }
    shell = resolvedShell
    shellByCanvas.set(canvas, shell)
  }
  if (liveContextByElement.get(canvas) !== sheetCtx) {
    liveContextByElement.set(canvas, sheetCtx)
    liveContextByElement.set(shell, sheetCtx)
  }

  const isResizingCols = Boolean(
    sheetCtx.luckysheet_cols_change_size && Array.isArray(sheetCtx.luckysheet_cols_change_size_start),
  )
  const isResizingRows = Boolean(
    sheetCtx.luckysheet_rows_change_size && Array.isArray(sheetCtx.luckysheet_rows_change_size_start),
  )
  if (!isResizingCols && !isResizingRows) {
    return
  }

  const activeSheet = sheetCtx.luckysheetfile?.find((s) => s.id === sheetCtx.currentSheetId)
    ?? sheetCtx.luckysheetfile?.[0]
  const frozen = activeSheet?.frozen
  const liveTag = shell.dataset.excelLiveResize ?? ''

  if (isResizingCols) {
    const colStart = sheetCtx.luckysheet_cols_change_size_start!
    const parsedFromTag = liveTag.startsWith('col:') ? Number.parseInt(liveTag.slice(4), 10) : Number.NaN
    const colIndex = Number.isInteger(parsedFromTag) && parsedFromTag >= 0
      ? parsedFromTag
      : Number(colStart[1])
    const edge = sheetCtx.visibledatacolumn?.[colIndex]
    if (typeof edge === 'number' && Number.isFinite(edge)) {
      const hasColFreeze = frozen?.type === 'column'
        || frozen?.type === 'rangeColumn'
        || frozen?.type === 'both'
        || frozen?.type === 'rangeBoth'
      const inVerticalFreeze = Boolean(
        hasColFreeze && colIndex <= (frozen?.range?.column_focus ?? 0),
      )
      const domEdge = edge + (inVerticalFreeze ? (sheetCtx.scrollLeft ?? 0) : 0)
      const line = shell.querySelector<HTMLElement>('.fortune-change-size-line')
      const handle = shell.querySelector<HTMLElement>('.fortune-cols-change-size')
      if (line) {
        line.style.left = `${domEdge - 3}px`
      }
      if (handle) {
        handle.style.left = `${domEdge - 4}px`
      }
    }
  }

  if (isResizingRows) {
    const rowStart = sheetCtx.luckysheet_rows_change_size_start!
    const parsedFromTag = liveTag.startsWith('row:') ? Number.parseInt(liveTag.slice(4), 10) : Number.NaN
    const rowIndex = Number.isInteger(parsedFromTag) && parsedFromTag >= 0
      ? parsedFromTag
      : Number(rowStart[1])
    const edge = sheetCtx.visibledatarow?.[rowIndex]
    if (typeof edge === 'number' && Number.isFinite(edge)) {
      const hasRowFreeze = frozen?.type === 'row'
        || frozen?.type === 'rangeRow'
        || frozen?.type === 'both'
        || frozen?.type === 'rangeBoth'
      const inHorizontalFreeze = Boolean(
        hasRowFreeze && rowIndex <= (frozen?.range?.row_focus ?? 0),
      )
      const domEdge = edge + (inHorizontalFreeze ? (sheetCtx.scrollTop ?? 0) : 0)
      const line = shell.querySelector<HTMLElement>('.fortune-change-size-line')
      const handle = shell.querySelector<HTMLElement>('.fortune-rows-change-size')
      if (line) {
        line.style.top = `${domEdge - 3}px`
      }
      if (handle) {
        handle.style.top = `${domEdge - 4}px`
      }
    }
  }
}

const worksheetCanvasCache = new WeakMap<HTMLCanvasElement, boolean>()
const frameDarkModeByCanvas = new WeakMap<Canvas, boolean>()

function isWorksheetCanvas(canvas: HTMLCanvasElement) {
  if (canvas.isConnected) {
    const cached = worksheetCanvasCache.get(canvas)
    if (cached !== undefined) {
      return cached
    }
  }
  if (!canvas.classList.contains('fortune-sheet-canvas')) {
    if (canvas.isConnected) {
      worksheetCanvasCache.set(canvas, false)
    }
    return false
  }
  const shell = canvas.closest<HTMLElement>('.excel-editor-shell')
  const result = shell !== null
  if (canvas.isConnected) {
    worksheetCanvasCache.set(canvas, result)
    if (shell) {
      shellByCanvas.set(canvas, shell)
    }
  }
  return result
}

function isDarkMode() {
  return document.documentElement.classList.contains('dark')
}

function normalizedCanvasColor(value: CanvasRenderingContext2D['fillStyle']) {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/\s+/g, '')
    : ''
}

function isWhiteCanvasColor(value: CanvasRenderingContext2D['fillStyle']) {
  const color = normalizedCanvasColor(value)
  return color === '#fff'
    || color === '#ffffff'
    || color === 'rgb(255,255,255)'
    || color === 'rgba(255,255,255,1)'
}

function isDefaultCanvasTextColor(value: CanvasRenderingContext2D['fillStyle']) {
  const color = normalizedCanvasColor(value)
  return color === '#000'
    || color === '#000000'
    || color === '#333'
    || color === '#333333'
    || color === 'black'
    || color === 'rgb(0,0,0)'
    || color === 'rgba(0,0,0,1)'
    || color === 'rgb(51,51,51)'
    || color === 'rgba(51,51,51,1)'
}

function getCellPaintState(
  canvas: Canvas,
  row: number,
  column: number,
  conditionalFormats: unknown,
): CellPaintState {
  const cell = getFlowdata(canvas.sheetCtx)?.[row]?.[column] as Cell | null | undefined
  const conditional = (
    conditionalFormats && typeof conditionalFormats === 'object'
      ? (conditionalFormats as ConditionalFormatMap)[`${row}_${column}`]
      : undefined
  )
  const hasAuthoredBackground = isAuthoredExcelCellColor(cell?.bg)
  const hasConditionalBackground = isAuthoredExcelCellColor(conditional?.cellColor)
  const useDarkDefaultBackground = !hasAuthoredBackground && !hasConditionalBackground
  const hasAuthoredText = !isImplicitFortuneFontColor(cell?.fc)
  const hasConditionalText = isAuthoredExcelCellColor(conditional?.textColor)

  return {
    useDarkDefaultBackground,
    useDarkDefaultText:
      useDarkDefaultBackground && !hasAuthoredText && !hasConditionalText,
    liftInvisibleBlackText:
      useDarkDefaultBackground && !hasConditionalText && isPureBlackExcelColor(cell?.fc),
    paintsCellBackground: true,
  }
}

function withDarkCellPaint(
  canvas: PatchedCanvas,
  context: CanvasRenderingContext2D,
  state: CellPaintState,
  draw: () => unknown,
) {
  let stack = canvas[ACTIVE_CELL_PAINT]
  if (!stack) {
    stack = []
    canvas[ACTIVE_CELL_PAINT] = stack
  }
  stack.push(state)

  // Fast path: when invoked inside drawMain, withDarkWorksheetBase has already
  // installed frame-level fillRect/fillText wrappers that read the top of the
  // LIFO stack without mutating own properties on CanvasRenderingContext2D.
  if (canvas[ACTIVE_DARK_BASE_CONTEXT] === context) {
    try {
      return draw()
    } finally {
      stack.pop()
    }
  }

  const hadOwnFillRect = Object.prototype.hasOwnProperty.call(context, 'fillRect')
  const hadOwnFillText = Object.prototype.hasOwnProperty.call(context, 'fillText')
  const originalFillRect = context.fillRect
  const originalFillText = context.fillText

  context.fillRect = function darkDefaultCellFillRect(x, y, width, height) {
    if (!state.paintsCellBackground) {
      originalFillRect.call(context, x, y, width, height)
      return
    }

    state.paintsCellBackground = false
    if (!state.useDarkDefaultBackground) {
      originalFillRect.call(context, x, y, width, height)
      return
    }

    const previousFillStyle = context.fillStyle
    if (!isWhiteCanvasColor(previousFillStyle)) {
      originalFillRect.call(context, x, y, width, height)
      return
    }
    context.fillStyle = DARK_WORKSHEET_BACKGROUND
    try {
      originalFillRect.call(context, x, y, width, height)
    } finally {
      context.fillStyle = previousFillStyle
    }
  }

  // Some Fortune paths (dynamic arrays and checkbox validation) bypass
  // cellTextRender. Keep their implicit text readable too.
  context.fillText = function darkDefaultCellFillText(text, x, y, maxWidth) {
    const previousFillStyle = context.fillStyle
    const replaceDefault = (state.useDarkDefaultText
      && isDefaultCanvasTextColor(previousFillStyle))
      || (state.liftInvisibleBlackText && isPureBlackExcelColor(previousFillStyle))
    if (replaceDefault) context.fillStyle = DARK_WORKSHEET_TEXT
    try {
      if (maxWidth === undefined) originalFillText.call(context, text, x, y)
      else originalFillText.call(context, text, x, y, maxWidth)
    } finally {
      if (replaceDefault) context.fillStyle = previousFillStyle
    }
  }

  try {
    return draw()
  } finally {
    stack.pop()
    if (hadOwnFillRect) context.fillRect = originalFillRect
    else delete (context as unknown as { fillRect?: CanvasRenderingContext2D['fillRect'] }).fillRect
    if (hadOwnFillText) context.fillText = originalFillText
    else delete (context as unknown as { fillText?: CanvasRenderingContext2D['fillText'] }).fillText
  }
}

const worksheetContextStates = new WeakMap<CanvasRenderingContext2D, WorksheetContextState>()

function syncTransformFromContext(
  context: CanvasRenderingContext2D,
  state: WorksheetContextState,
): void {
  if (typeof context.getTransform === 'function') {
    const m = context.getTransform()
    state.a = m.a
    state.b = m.b
    state.c = m.c
    state.d = m.d
    state.e = m.e
    state.f = m.f
    state.transformStackValid = true
  } else {
    state.a = 0
    state.b = 0
    state.c = 0
    state.d = 0
    state.e = 0
    state.f = 0
    state.transformStackValid = false
  }
  state.transformDirty = false
}

function ensureWorksheetContextState(
  context: CanvasRenderingContext2D,
  reattachWrappers = false,
): WorksheetContextState {
  const existing = worksheetContextStates.get(context)
  if (existing) {
    if (reattachWrappers) {
      // Re-attach delegating wrappers at outer-frame entry only if external code
      // (for example test instrumentation or a third-party hook) overwrote or redefined them.
      if (context.clearRect !== existing.wrappedClearRect) context.clearRect = existing.wrappedClearRect
      if (context.fillRect !== existing.wrappedFillRect) context.fillRect = existing.wrappedFillRect
      if (context.fillText !== existing.wrappedFillText) context.fillText = existing.wrappedFillText
      if (context.stroke !== existing.wrappedStroke) context.stroke = existing.wrappedStroke
    }
    return existing
  }

  const state: WorksheetContextState = {
    opaqueActive: false,
    baseFill: LIGHT_WORKSHEET_BACKGROUND,
    darkBaseActive: false,
    darkBaseCanvas: null,
    paintsWorksheetBase: false,
    darkHeaderActive: false,
    inlineText: false,
    transformDirty: true,
    transformStackValues: new Array<number>(INITIAL_TRANSFORM_STACK_CAPACITY * 6).fill(0),
    transformStackValidity: new Array<number>(INITIAL_TRANSFORM_STACK_CAPACITY).fill(0),
    transformStackTop: 0,
    transformStackValid: false,
    lastCheckedStrokeStyle: undefined,
    lastCheckedStrokeIsPureBlack: false,
    a: 0,
    b: 0,
    c: 0,
    d: 0,
    e: 0,
    f: 0,
    originalClearRect: context.clearRect,
    originalFillRect: context.fillRect,
    originalFillText: context.fillText,
    originalStroke: context.stroke,
    wrappedClearRect: context.clearRect,
    wrappedFillRect: context.fillRect,
    wrappedFillText: context.fillText,
    wrappedStroke: context.stroke,
  }
  worksheetContextStates.set(context, state)

  // Install delegating wrappers once per CanvasRenderingContext2D instance so
  // draw passes never add/delete own properties or trigger V8 hidden-class churn.
  state.wrappedClearRect = function opaqueWorksheetClearRect(
    this: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
  ) {
    if (!state.opaqueActive) {
      state.originalClearRect.call(this, x, y, width, height)
      return
    }
    // On an opaque ({ alpha: false }) canvas, clearRect paints opaque black.
    // Fill with the active worksheet surface so light-mode gutters stay white.
    const previousFillStyle = this.fillStyle
    this.fillStyle = state.baseFill
    try {
      state.originalFillRect.call(this, x, y, width, height)
    } finally {
      this.fillStyle = previousFillStyle
    }
  }
  context.clearRect = state.wrappedClearRect

  state.wrappedFillRect = function worksheetFillRect(
    this: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
  ) {
    if (state.darkHeaderActive) {
      const previousFillStyle = this.fillStyle
      const replaceWhite = isWhiteCanvasColor(previousFillStyle)
      if (replaceWhite) this.fillStyle = DARK_WORKSHEET_BACKGROUND
      try {
        state.originalFillRect.call(this, x, y, width, height)
      } finally {
        if (replaceWhite) this.fillStyle = previousFillStyle
      }
      return
    }

    if (state.darkBaseActive) {
      const stack = state.darkBaseCanvas?.[ACTIVE_CELL_PAINT]
      const cellState = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
      if (cellState) {
        if (!cellState.paintsCellBackground) {
          state.originalFillRect.call(this, x, y, width, height)
          return
        }
        cellState.paintsCellBackground = false
        if (!cellState.useDarkDefaultBackground) {
          state.originalFillRect.call(this, x, y, width, height)
          return
        }
        const previousFillStyle = this.fillStyle
        if (!isWhiteCanvasColor(previousFillStyle)) {
          state.originalFillRect.call(this, x, y, width, height)
          return
        }
        this.fillStyle = DARK_WORKSHEET_BACKGROUND
        try {
          state.originalFillRect.call(this, x, y, width, height)
        } finally {
          this.fillStyle = previousFillStyle
        }
        return
      }

      if (!state.paintsWorksheetBase) {
        state.originalFillRect.call(this, x, y, width, height)
        return
      }

      state.paintsWorksheetBase = false
      const previousFillStyle = this.fillStyle
      this.fillStyle = DARK_WORKSHEET_BACKGROUND
      try {
        state.originalFillRect.call(this, x, y, width, height)
      } finally {
        this.fillStyle = previousFillStyle
      }
      return
    }

    state.originalFillRect.call(this, x, y, width, height)
  }
  context.fillRect = state.wrappedFillRect

  // Unified fillText wrapper: applies dark header / dark cell text color
  // preservation and snaps unrotated text baselines to exact physical device
  // pixels using cached transform scalars (invalidated on transform mutations).
  state.wrappedFillText = function snappedWorksheetFillText(
    this: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    maxWidth?: number,
  ) {
    let replaceDefault = false
    let previousFillStyle: CanvasRenderingContext2D['fillStyle'] = ''
    if (state.darkHeaderActive) {
      previousFillStyle = this.fillStyle
      replaceDefault = isDefaultCanvasTextColor(previousFillStyle)
    } else if (state.darkBaseActive) {
      const stack = state.darkBaseCanvas?.[ACTIVE_CELL_PAINT]
      const cellState = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
      if (cellState) {
        previousFillStyle = this.fillStyle
        replaceDefault = (cellState.useDarkDefaultText
          && isDefaultCanvasTextColor(previousFillStyle))
          || (cellState.liftInvisibleBlackText && isPureBlackExcelColor(previousFillStyle))
      }
    }

    if (replaceDefault) this.fillStyle = DARK_WORKSHEET_TEXT
    try {
      let drawX = x
      let drawY = y
      if (state.opaqueActive) {
        if (state.transformDirty) {
          syncTransformFromContext(this, state)
        }
        if (state.b === 0 && state.c === 0 && state.d > 0 && state.a > 0) {
          drawY = (Math.round(y * state.d + state.f) - state.f) / state.d
          if (!state.inlineText) {
            drawX = (Math.round(x * state.a + state.e) - state.e) / state.a
          }
        }
      }
      if (maxWidth === undefined) state.originalFillText.call(this, text, drawX, drawY)
      else state.originalFillText.call(this, text, drawX, drawY, maxWidth)
    } finally {
      if (replaceDefault) this.fillStyle = previousFillStyle
    }
  }
  context.fillText = state.wrappedFillText

  state.wrappedStroke = function worksheetStroke(
    this: CanvasRenderingContext2D,
    path?: Path2D,
  ) {
    if (!state.darkBaseActive) {
      if (path === undefined) {
        (state.originalStroke as (this: CanvasRenderingContext2D) => void).call(this)
      } else {
        (state.originalStroke as (this: CanvasRenderingContext2D, path: Path2D) => void).call(this, path)
      }
      return
    }
    const previousStrokeStyle = this.strokeStyle
    let liftBlackBorder: boolean
    if (typeof previousStrokeStyle === 'string' && previousStrokeStyle === state.lastCheckedStrokeStyle) {
      liftBlackBorder = state.lastCheckedStrokeIsPureBlack
    } else {
      liftBlackBorder = isPureBlackExcelColor(previousStrokeStyle)
      if (typeof previousStrokeStyle === 'string') {
        state.lastCheckedStrokeStyle = previousStrokeStyle
        state.lastCheckedStrokeIsPureBlack = liftBlackBorder
      }
    }
    if (liftBlackBorder) {
      this.strokeStyle = DARK_WORKSHEET_BLACK_BORDER
    }
    try {
      if (path === undefined) {
        (state.originalStroke as (this: CanvasRenderingContext2D) => void).call(this)
      } else {
        (state.originalStroke as (this: CanvasRenderingContext2D, path: Path2D) => void).call(this, path)
      }
    } finally {
      if (liftBlackBorder) {
        this.strokeStyle = previousStrokeStyle
      }
    }
  } as CanvasRenderingContext2D['stroke']
  context.stroke = state.wrappedStroke

  for (const methodName of TRANSFORM_MUTATION_METHODS) {
    const original = context[methodName] as ((...args: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') {
      continue
    }
    if (methodName === 'save') {
      ;(context as unknown as Record<string, unknown>).save = function trackedSave(
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        if (state.opaqueActive) {
          if (state.transformDirty && typeof this.getTransform === 'function') {
            syncTransformFromContext(this, state)
          }
          const top = state.transformStackTop
          state.transformStackTop = top + 1
          if (!state.transformDirty && state.transformStackValid) {
            const base = top * 6
            const values = state.transformStackValues
            values[base] = state.a
            values[base + 1] = state.b
            values[base + 2] = state.c
            values[base + 3] = state.d
            values[base + 4] = state.e
            values[base + 5] = state.f
            state.transformStackValidity[top] = 1
          } else {
            state.transformStackValidity[top] = 0
            state.transformDirty = true
          }
        } else {
          state.transformDirty = true
        }
        return original.apply(this, args)
      }
    } else if (methodName === 'restore') {
      ;(context as unknown as Record<string, unknown>).restore = function trackedRestore(
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        if (state.opaqueActive) {
          if (state.transformStackTop > 0) {
            const top = state.transformStackTop - 1
            state.transformStackTop = top
            if (state.transformStackValidity[top] === 1) {
              const base = top * 6
              const values = state.transformStackValues
              state.a = values[base]
              state.b = values[base + 1]
              state.c = values[base + 2]
              state.d = values[base + 3]
              state.e = values[base + 4]
              state.f = values[base + 5]
              state.transformDirty = false
            } else {
              state.transformDirty = true
              state.transformStackValid = false
            }
          } else {
            state.transformDirty = true
            state.transformStackValid = false
          }
        } else {
          state.transformDirty = true
        }
        return original.apply(this, args)
      }
    } else if (methodName === 'scale') {
      ;(context as unknown as Record<string, unknown>).scale = function trackedScale(
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        const sx = args[0]
        const sy = args[1]
        if (
          state.opaqueActive
          && !state.transformDirty
          && typeof sx === 'number'
          && typeof sy === 'number'
          && Number.isFinite(sx)
          && Number.isFinite(sy)
        ) {
          state.a *= sx
          state.b *= sx
          state.c *= sy
          state.d *= sy
        } else {
          state.transformDirty = true
        }
        return original.apply(this, args)
      }
    } else if (methodName === 'translate') {
      ;(context as unknown as Record<string, unknown>).translate = function trackedTranslate(
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        const tx = args[0]
        const ty = args[1]
        if (
          state.opaqueActive
          && !state.transformDirty
          && typeof tx === 'number'
          && typeof ty === 'number'
          && Number.isFinite(tx)
          && Number.isFinite(ty)
        ) {
          state.e += state.a * tx + state.c * ty
          state.f += state.b * tx + state.d * ty
        } else {
          state.transformDirty = true
        }
        return original.apply(this, args)
      }
    } else {
      ;(context as unknown as Record<string, unknown>)[methodName] = function trackedTransformMethod(
        this: CanvasRenderingContext2D,
        ...args: unknown[]
      ) {
        state.transformDirty = true
        return original.apply(this, args)
      }
    }
  }

  return state
}

function withDarkWorksheetBase(
  canvas: PatchedCanvas,
  context: CanvasRenderingContext2D,
  draw: () => unknown,
) {
  const state = ensureWorksheetContextState(context)
  const prevDarkBaseActive = state.darkBaseActive
  const prevDarkBaseCanvas = state.darkBaseCanvas
  const prevPaintsWorksheetBase = state.paintsWorksheetBase
  const prevDarkHeaderActive = state.darkHeaderActive
  const previousGridColor = defaultStyle.strokeStyle
  const previousDarkBaseContext = canvas[ACTIVE_DARK_BASE_CONTEXT]

  state.darkBaseActive = true
  state.darkBaseCanvas = canvas
  state.paintsWorksheetBase = true
  state.darkHeaderActive = false
  defaultStyle.strokeStyle = DARK_WORKSHEET_GRID
  canvas[ACTIVE_DARK_BASE_CONTEXT] = context

  try {
    return draw()
  } finally {
    state.darkBaseActive = prevDarkBaseActive
    state.darkBaseCanvas = prevDarkBaseCanvas
    state.paintsWorksheetBase = prevPaintsWorksheetBase
    state.darkHeaderActive = prevDarkHeaderActive
    canvas[ACTIVE_DARK_BASE_CONTEXT] = previousDarkBaseContext
    defaultStyle.strokeStyle = previousGridColor
  }
}

function withDarkWorksheetHeader(
  context: CanvasRenderingContext2D,
  draw: () => unknown,
) {
  const state = ensureWorksheetContextState(context)
  const prevDarkHeaderActive = state.darkHeaderActive
  const prevDarkBaseActive = state.darkBaseActive
  const previousGridColor = defaultStyle.strokeStyle

  state.darkHeaderActive = true
  state.darkBaseActive = false
  defaultStyle.strokeStyle = DARK_WORKSHEET_GRID

  try {
    return draw()
  } finally {
    state.darkHeaderActive = prevDarkHeaderActive
    state.darkBaseActive = prevDarkBaseActive
    defaultStyle.strokeStyle = previousGridColor
  }
}

const MAX_CANVAS_DPR_RESYNC_RETRIES = 2

type CanvasDprResyncCallback = (liveDpr: number) => void

interface CanvasDprResyncRetryState {
  targetDpr: number
  attempts: number
}

const dprResyncFrames = new Map<HTMLCanvasElement, number>()
const dprResyncCallbacksByShell = new Map<HTMLElement, CanvasDprResyncCallback>()
const dprResyncRetryState = new WeakMap<HTMLCanvasElement, CanvasDprResyncRetryState>()

function cancelCanvasDprResyncForShell(shell: HTMLElement) {
  for (const [canvas, frameId] of Array.from(dprResyncFrames)) {
    if (shell.contains(canvas) || !canvas.isConnected) {
      cancelAnimationFrame(frameId)
      dprResyncFrames.delete(canvas)
      dprResyncRetryState.delete(canvas)
    }
  }
}

export function scheduleCanvasDprResync(canvas: HTMLCanvasElement, sheetDpr: number | undefined) {
  const liveDpr = getCappedExcelDevicePixelRatio()
  if (!sheetDpr || Math.abs(sheetDpr - liveDpr) <= 0.001) {
    dprResyncRetryState.delete(canvas)
    return
  }
  if (dprResyncFrames.has(canvas)) {
    return
  }
  const prevState = dprResyncRetryState.get(canvas)
  const sameTarget = prevState !== undefined && Math.abs(prevState.targetDpr - liveDpr) <= 0.001
  if (sameTarget && prevState.attempts >= MAX_CANVAS_DPR_RESYNC_RETRIES) {
    return
  }
  const shell = canvas.closest<HTMLElement>('.excel-editor-shell')
  const onDprResync = shell ? dprResyncCallbacksByShell.get(shell) : undefined
  if (!onDprResync) {
    return
  }
  dprResyncRetryState.set(canvas, {
    targetDpr: liveDpr,
    attempts: sameTarget ? prevState.attempts + 1 : 1,
  })
  const frameId = requestAnimationFrame(() => {
    dprResyncFrames.delete(canvas)
    if (!canvas.isConnected) {
      return
    }
    const activeShell = canvas.closest<HTMLElement>('.excel-editor-shell')
    const activeCallback = activeShell ? dprResyncCallbacksByShell.get(activeShell) : undefined
    if (!activeCallback) {
      return
    }
    activeCallback(getCappedExcelDevicePixelRatio())
  })
  dprResyncFrames.set(canvas, frameId)
}

/**
 * Chromium/Edge WebView2 on Windows disables DirectWrite ClearType LCD subpixel
 * antialiasing for transparent (alpha: true) 2D canvases. Forcing { alpha: false }
 * on the very first getContext('2d') call unlocks full 3x horizontal subpixel
 * resolution and proper light-on-dark gamma tuning — critical on 1K displays in
 * dark mode where grayscale AA looks soft and low-resolution.
 */
function installOpaqueWorksheetCanvasContext() {
  if (typeof HTMLCanvasElement === 'undefined') return
  const proto = HTMLCanvasElement.prototype as unknown as Record<PropertyKey, unknown>
  if (proto[GET_CONTEXT_PATCH_FLAG]) return
  const originalGetContext = HTMLCanvasElement.prototype.getContext
  if (typeof originalGetContext !== 'function') return

  HTMLCanvasElement.prototype.getContext = function patchedWorksheetGetContext(
    this: HTMLCanvasElement,
    contextId: string,
    options?: unknown,
  ) {
    if (contextId === '2d' && isWorksheetCanvas(this)) {
      const nextOptions = options && typeof options === 'object'
        ? { ...(options as CanvasRenderingContext2DSettings), alpha: false }
        : { alpha: false }
      return originalGetContext.call(this, contextId, nextOptions)
    }
    return originalGetContext.call(this, contextId, options)
  } as typeof HTMLCanvasElement.prototype.getContext

  proto[GET_CONTEXT_PATCH_FLAG] = true
}

function withOpaqueWorksheetDraw(
  context: CanvasRenderingContext2D,
  darkMode: boolean,
  draw: () => unknown,
  reattachWrappers = false,
) {
  const state = ensureWorksheetContextState(context, reattachWrappers)
  const prevOpaqueActive = state.opaqueActive
  const prevBaseFill = state.baseFill

  state.opaqueActive = true
  state.baseFill = darkMode ? DARK_WORKSHEET_BACKGROUND : LIGHT_WORKSHEET_BACKGROUND
  if (!prevOpaqueActive) {
    state.transformDirty = true
    state.transformStackTop = 0
    state.transformStackValid = false
  }

  try {
    return draw()
  } finally {
    state.opaqueActive = prevOpaqueActive
    state.baseFill = prevBaseFill
    if (!prevOpaqueActive) {
      state.transformDirty = true
      state.transformStackTop = 0
      state.transformStackValid = false
    }
  }
}

interface CachedCanvasContainerOrigin {
  dpr: number
  epoch: number
  left: string
  top: string
  overlay: HTMLElement | null
  dirty: boolean
}

const containerOriginCache = new WeakMap<HTMLElement, CachedCanvasContainerOrigin>()
const observedContainers = new WeakSet<HTMLElement>()
const activeRenderingShells = new Set<HTMLElement>()
const observedContainersByShell = new Map<HTMLElement, Set<HTMLElement>>()
let containerResizeObserver: ResizeObserver | null = null
let containerViewportEpoch = 0
let containerResizeListenerInstalled = false

const handleContainerViewportResize = () => {
  containerViewportEpoch += 1
}

function installContainerViewportResizeListener(): void {
  if (containerResizeListenerInstalled || typeof window === 'undefined') return
  containerResizeListenerInstalled = true
  window.addEventListener('resize', handleContainerViewportResize, { passive: true })
}

function removeContainerViewportResizeListener(): void {
  if (!containerResizeListenerInstalled || typeof window === 'undefined') return
  containerResizeListenerInstalled = false
  window.removeEventListener('resize', handleContainerViewportResize)
}

function trackObservedNodeForShell(shell: HTMLElement, target: HTMLElement): void {
  let nodes = observedContainersByShell.get(shell)
  if (!nodes) {
    nodes = new Set<HTMLElement>()
    observedContainersByShell.set(shell, nodes)
  }
  nodes.add(target)
}

function ensureContainerOriginInvalidation(container: HTMLElement): void {
  const shell = container.closest<HTMLElement>('.excel-editor-shell')
  if (!shell) return
  installContainerViewportResizeListener()
  if (typeof ResizeObserver === 'undefined') return
  if (!containerResizeObserver) {
    containerResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const cached = containerOriginCache.get(entry.target as HTMLElement)
        if (cached) cached.dirty = true
      }
      // Also bump epoch so child canvas containers inside an observed shell re-measure.
      containerViewportEpoch += 1
    })
  }
  if (!observedContainers.has(container)) {
    observedContainers.add(container)
    containerResizeObserver.observe(container)
    trackObservedNodeForShell(shell, container)
  }
  if (!observedContainers.has(shell)) {
    observedContainers.add(shell)
    containerResizeObserver.observe(shell)
    trackObservedNodeForShell(shell, shell)
  }
}

/**
 * Register a mounted `.excel-editor-shell` so shared resize listeners,
 * `ResizeObserver` registrations, and pending DPR resync animation frames
 * are cleanly released when the tab unmounts (ref-counted across open tabs).
 */
export function registerExcelRenderingShell(
  shell: HTMLElement,
  onDprResync?: CanvasDprResyncCallback,
): () => void {
  activeRenderingShells.add(shell)
  if (onDprResync) {
    dprResyncCallbacksByShell.set(shell, onDprResync)
  }
  installContainerViewportResizeListener()

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true

    dprResyncCallbacksByShell.delete(shell)
    cancelCanvasDprResyncForShell(shell)

    const trackedNodes = observedContainersByShell.get(shell)
    if (trackedNodes) {
      for (const node of trackedNodes) {
        containerResizeObserver?.unobserve(node)
        observedContainers.delete(node)
      }
      observedContainersByShell.delete(shell)
    } else if (observedContainers.has(shell)) {
      containerResizeObserver?.unobserve(shell)
      observedContainers.delete(shell)
    }

    activeRenderingShells.delete(shell)

    // Prune any stale disconnected shells that were observed before mount.
    for (const [trackedShell, nodes] of Array.from(observedContainersByShell)) {
      if (!activeRenderingShells.has(trackedShell) && !trackedShell.isConnected) {
        for (const node of nodes) {
          containerResizeObserver?.unobserve(node)
          observedContainers.delete(node)
        }
        observedContainersByShell.delete(trackedShell)
      }
    }

    if (activeRenderingShells.size === 0) {
      removeContainerViewportResizeListener()
      if (observedContainersByShell.size === 0 && containerResizeObserver) {
        containerResizeObserver.disconnect()
        containerResizeObserver = null
      }
    }
  }
}

function snapCanvasCssSizeToBacking(canvas: HTMLCanvasElement, sheetDpr?: number) {
  if (canvas.width === 0 || canvas.height === 0) return
  const dpr = window.devicePixelRatio || 1
  const backingDpr = sheetDpr && sheetDpr > 0 ? sheetDpr : getCappedExcelDevicePixelRatio()
  const cssW = canvas.width / backingDpr
  const cssH = canvas.height / backingDpr
  const width = `${Math.round(cssW * 10000) / 10000}px`
  const height = `${Math.round(cssH * 10000) / 10000}px`
  if (canvas.style.width !== width) canvas.style.width = width
  if (canvas.style.height !== height) canvas.style.height = height

  // Snap canvas screen origin to exact integer device pixels so fractional DPR
  // (125% / 150%) never forces compositor bilinear resampling over ClearType glyphs.
  const container = canvas.parentElement
  if (container && canvas.offsetParent === container) {
    ensureContainerOriginInvalidation(container)
    let cached = containerOriginCache.get(container)
    if (
      !cached
      || cached.dirty
      || cached.dpr !== dpr
      || cached.epoch !== containerViewportEpoch
      || (cached.overlay && !cached.overlay.isConnected)
    ) {
      const rect = container.getBoundingClientRect()
      const originX = rect.left + container.clientLeft
      const originY = rect.top + container.clientTop
      const dx = (Math.round(originX * dpr) - originX * dpr) / dpr
      const dy = (Math.round(originY * dpr) - originY * dpr) / dpr
      const left = Math.abs(dx) < 0.0005 ? '0px' : `${Math.round(dx * 10000) / 10000}px`
      const top = Math.abs(dy) < 0.0005 ? '0px' : `${Math.round(dy * 10000) / 10000}px`
      const overlay = container.querySelector<HTMLElement>(':scope > .fortune-sheet-overlay')
      cached = { dpr, epoch: containerViewportEpoch, left, top, overlay, dirty: false }
      containerOriginCache.set(container, cached)
    }
    if (canvas.style.left !== cached.left) canvas.style.left = cached.left
    if (canvas.style.top !== cached.top) canvas.style.top = cached.top
    if (cached.overlay) {
      if (cached.overlay.style.left !== cached.left) cached.overlay.style.left = cached.left
      if (cached.overlay.style.top !== cached.top) cached.overlay.style.top = cached.top
    }
  } else {
    if (canvas.style.left && !Number.isNaN(Number.parseFloat(canvas.style.left))) {
      canvas.style.left = `${Math.round(Number.parseFloat(canvas.style.left))}px`
    }
    if (canvas.style.top && !Number.isNaN(Number.parseFloat(canvas.style.top))) {
      canvas.style.top = `${Math.round(Number.parseFloat(canvas.style.top))}px`
    }
  }
  if (canvas.style.imageRendering !== 'auto') {
    canvas.style.imageRendering = 'auto'
  }
}

function installNativeDarkCanvasRendering() {
  installOpaqueWorksheetCanvasContext()
  const prototype = Canvas.prototype as unknown as Record<PropertyKey, unknown>
  if (prototype[PATCH_FLAG]) return

  for (const methodName of DRAW_METHODS) {
    const original = prototype[methodName] as CanvasDrawMethod | undefined
    if (typeof original !== 'function') continue

    prototype[methodName] = function patchedFortuneDraw(
      this: Canvas,
      ...args: unknown[]
    ) {
      const canvas = this.canvasElement
      const worksheetCanvas = isWorksheetCanvas(canvas)
      const sheetCtx = this.sheetCtx as unknown as FortuneLiveContextLike | undefined
      if (worksheetCanvas) {
        scheduleCanvasDprResync(canvas, sheetCtx?.devicePixelRatio)
        snapCanvasCssSizeToBacking(canvas, sheetCtx?.devicePixelRatio)
      }

      try {
        if (!worksheetCanvas) {
          return original.apply(this, args)
        }

        const context = canvas.getContext('2d') as CanvasRenderingContext2D | null
        if (!context) return original.apply(this, args)
        const hasOuterFrame = frameDarkModeByCanvas.has(this)
        const darkMode = hasOuterFrame ? frameDarkModeByCanvas.get(this)! : isDarkMode()
        if (!hasOuterFrame) {
          frameDarkModeByCanvas.set(this, darkMode)
        }

        try {
          return withOpaqueWorksheetDraw(context, darkMode, () => {
            if (!darkMode) return original.apply(this, args)
            if (methodName === 'drawMain') {
              return withDarkWorksheetBase(this as PatchedCanvas, context, () => original.apply(this, args))
            }
            if (methodName === 'drawRowHeader' || methodName === 'drawColumnHeader') {
              return withDarkWorksheetHeader(context, () => original.apply(this, args))
            }
            return original.apply(this, args)
          }, !hasOuterFrame)
        } finally {
          if (!hasOuterFrame) {
            frameDarkModeByCanvas.delete(this)
          }
        }
      } finally {
        if (worksheetCanvas) {
          syncResizeGuideLineWithCanvas(
            canvas,
            this.sheetCtx as unknown as FortuneLiveContextLike,
          )
        }
      }
    }
  }

  for (const { name, contextIndex, conditionalFormatIndex } of CELL_DRAW_METHODS) {
    const original = prototype[name] as CanvasDrawMethod | undefined
    if (typeof original !== 'function') continue

    prototype[name] = function patchedFortuneCellDraw(
      this: Canvas,
      ...args: unknown[]
    ) {
      if (!isWorksheetCanvas(this.canvasElement)) {
        return original.apply(this, args)
      }
      const frameDarkMode = frameDarkModeByCanvas.get(this)
      if (!(frameDarkMode !== undefined ? frameDarkMode : isDarkMode())) {
        return original.apply(this, args)
      }

      const context = args[contextIndex] as CanvasRenderingContext2D | undefined
      const row = Number(args[0])
      const column = Number(args[1])
      if (!context || !Number.isInteger(row) || !Number.isInteger(column)) {
        return original.apply(this, args)
      }

      const state = getCellPaintState(
        this,
        row,
        column,
        args[conditionalFormatIndex],
      )
      return withDarkCellPaint(
        this as PatchedCanvas,
        context,
        state,
        () => original.apply(this, args),
      )
    }
  }

  const originalCellTextRender = prototype.cellTextRender as CanvasDrawMethod | undefined
  if (typeof originalCellTextRender === 'function') {
    prototype.cellTextRender = function patchedFortuneCellTextRender(
      this: Canvas,
      ...args: unknown[]
    ) {
      const textInfo = args[0] as { values?: Array<{ inline?: boolean }> } | undefined
      const context = args[1] as CanvasRenderingContext2D | undefined
      const stack = (this as PatchedCanvas)[ACTIVE_CELL_PAINT]
      const state = stack?.[stack.length - 1]
      const hasInlineRuns = Array.isArray(textInfo?.values)
        && textInfo.values.some((word) => word?.inline === true)

      const ctxState = context && hasInlineRuns ? ensureWorksheetContextState(context) : undefined
      const previousInline = ctxState?.inlineText ?? false
      if (ctxState) ctxState.inlineText = true

      const shouldOverrideColor = Boolean(
        context && (state?.useDarkDefaultText || state?.liftInvisibleBlackText),
      )
      const previousFillStyle = shouldOverrideColor ? context!.fillStyle : undefined
      const replaceFill = shouldOverrideColor && (
        (state!.useDarkDefaultText && isDefaultCanvasTextColor(previousFillStyle!))
        || (state!.liftInvisibleBlackText && isPureBlackExcelColor(previousFillStyle!))
      )
      if (replaceFill) {
        context!.fillStyle = DARK_WORKSHEET_TEXT
      }
      try {
        return originalCellTextRender.apply(this, args)
      } finally {
        if (replaceFill) context!.fillStyle = previousFillStyle!
        if (ctxState) ctxState.inlineText = previousInline
      }
    }
  }

  prototype[PATCH_FLAG] = true
}

function getSharedSpreadsheetFontFamilies(
  fontFaces: readonly SystemFontFace[],
): SpreadsheetFontMenuItem[] {
  // Shared menu order (Chinese first by pinyin, then Western A→Z), except that
  // the spreadsheet default stays pinned at index zero: Fortune Sheet renders
  // cells without an explicit font in fontarray[0].
  const entries = getOrderedFontFamilyEntries(fontFaces, {
    pinFirst: DEFAULT_OFFICE_FONT_FAMILY,
  })
  const usedMenuNames = new Set<string>()

  return entries.map(({ familyName, displayName }) => {
    const menuDisplayName = displayName.trim() || familyName
    const displayKey = normalizeSystemFontFamilyName(menuDisplayName)
    const menuName = displayKey && !usedMenuNames.has(displayKey)
      ? menuDisplayName
      : familyName

    usedMenuNames.add(normalizeSystemFontFamilyName(menuName))
    // The catalog remains one physical-font list. menuName only restores the
    // Windows-localized name Fortune shows (for example 宋体 / 仿宋).
    return { familyName, menuName }
  })
}

let lastInstalledFontFacesRef: readonly SystemFontFace[] | null = null
let lastInstalledFontSignature = ''

function computeFontFacesSignature(fontFaces: readonly SystemFontFace[]): string {
  const parts: string[] = new Array(fontFaces.length)
  for (let i = 0; i < fontFaces.length; i += 1) {
    const face = fontFaces[i]
    parts[i] = `${face.familyName}\x01${face.displayName}`
  }
  return parts.join('\x02')
}

/**
 * Fortune Sheet only exposes a short locale-specific font list by default.
 * Replace it with the same system-family inventory consumed by Word and
 * Notepad, while retaining the stable spreadsheet default at index zero.
 */
function installSharedSpreadsheetFontLibrary(fontFaces: readonly SystemFontFace[]) {
  if (fontFaces === lastInstalledFontFacesRef) return
  const signature = computeFontFacesSignature(fontFaces)
  if (signature === lastInstalledFontSignature) {
    lastInstalledFontFacesRef = fontFaces
    return
  }

  const fontFamilies = getSharedSpreadsheetFontFamilies(fontFaces)

  // Precompute family/menu lookup maps once outside the 6-locale loop.
  const desiredByFamilyKey = new Map<string, SpreadsheetFontMenuItem>()
  const desiredByMenuKey = new Map<string, SpreadsheetFontMenuItem>()
  const menuNameByFamilyName = new Map<string, string>()
  const normalizedFontFamilies = fontFamilies.map((entry) => {
    const familyKey = normalizeSystemFontFamilyName(entry.familyName)
    const menuKey = normalizeSystemFontFamilyName(entry.menuName)
    desiredByFamilyKey.set(familyKey, entry)
    desiredByMenuKey.set(menuKey, entry)
    menuNameByFamilyName.set(entry.familyName, entry.menuName)
    return { entry, familyKey, menuKey }
  })

  // Deduplicate display-name aliases once in O(F) instead of an O(F*M) scan per locale.
  const displayAliases: Array<{ displayNameKey: string; menuName: string }> = []
  const seenDisplayAliasKeys = new Set<string>()
  for (const face of fontFaces) {
    const menuName = menuNameByFamilyName.get(face.familyName)
    if (!menuName) continue
    const displayNameKey = normalizeSystemFontFamilyName(face.displayName)
    if (!displayNameKey || seenDisplayAliasKeys.has(displayNameKey)) continue
    seenDisplayAliasKeys.add(displayNameKey)
    displayAliases.push({ displayNameKey, menuName })
  }

  for (const lang of FORTUNE_LANGUAGES) {
    const localeData = locale({ lang } as unknown as Context)
    const previousFamilies = [...localeData.fontarray]
    const fontMap = localeData.fontjson as unknown as Record<string, number>

    // Cells store a *numeric* font index (format.ff) that resolves directly to
    // `fontarray[ff]`. A plain splice-replacement reorders the array, so a cell
    // written against the previous (fallback) catalog would silently start
    // rendering in a different font. Preserve the previous positional mapping:
    // every index that already existed keeps pointing at the SAME family, and
    // genuinely new families are appended afterwards. This makes index drift
    // impossible for pre-existing workbooks instead of silently corrupting them.
    const nextFamilies: string[] = new Array(previousFamilies.length)
    const placedKeys = new Set<string>()
    for (let index = 0; index < previousFamilies.length; index += 1) {
      const oldName = previousFamilies[index]
      const oldKey = normalizeSystemFontFamilyName(oldName)
      const match = oldKey
        ? (desiredByFamilyKey.get(oldKey) ?? desiredByMenuKey.get(oldKey))
        : undefined
      if (match) {
        nextFamilies[index] = match.menuName
        placedKeys.add(normalizeSystemFontFamilyName(match.menuName))
        placedKeys.add(normalizeSystemFontFamilyName(match.familyName))
      } else {
        // The previous font is no longer in the catalog. Keep the original name
        // at this index so stored numeric indices still resolve to the same (now
        // possibly missing) family rather than shifting onto an unrelated one.
        nextFamilies[index] = oldName
        placedKeys.add(oldKey)
      }
    }
    for (const { entry, menuKey, familyKey } of normalizedFontFamilies) {
      if (!placedKeys.has(menuKey) && !placedKeys.has(familyKey)) {
        nextFamilies.push(entry.menuName)
        placedKeys.add(menuKey)
        placedKeys.add(familyKey)
      }
    }

    // Rebuild the alias table against the final (position-preserved) array so
    // name lookups resolve to the correct stable index.
    const aliases = new Map<string, number>()
    const familyIndex = new Map<string, number>()
    nextFamilies.forEach((menuName, index) => {
      familyIndex.set(menuName, index)
      const key = normalizeSystemFontFamilyName(menuName)
      if (key) aliases.set(key, index)
    })
    for (const { entry, familyKey } of normalizedFontFamilies) {
      const index = familyIndex.get(entry.menuName)
      if (familyKey && index !== undefined && !aliases.has(familyKey)) {
        aliases.set(familyKey, index)
      }
    }
    // Accept both canonical and localized family names from imported HTML,
    // existing workbooks, and the localized menu labels.
    for (const { displayNameKey, menuName } of displayAliases) {
      const index = familyIndex.get(menuName)
      if (index !== undefined && !aliases.has(displayNameKey)) {
        aliases.set(displayNameKey, index)
      }
    }

    localeData.fontarray.splice(
      0,
      localeData.fontarray.length,
      ...nextFamilies,
    )
    for (const key of Object.keys(fontMap)) delete fontMap[key]
    for (const [alias, index] of aliases) {
      fontMap[alias] = index
    }
  }

  lastInstalledFontFacesRef = fontFaces
  lastInstalledFontSignature = signature
}

function fillMissingLocaleKeys(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): number {
  let filled = 0
  for (const [key, value] of Object.entries(source)) {
    const current = target[key]
    if (current === undefined || current === null) {
      target[key] = value
      filled += 1
    } else if (
      typeof value === 'object' && value !== null && !Array.isArray(value)
      && typeof current === 'object' && !Array.isArray(current)
    ) {
      filled += fillMissingLocaleKeys(current as Record<string, unknown>, value as Record<string, unknown>)
    }
  }
  return filled
}

let localeGapsFilled = false

/**
 * @fortune-sheet/core ships incomplete locales: 'es' lacks insertLink,
 * linkTypeList, currencyDetail and splitText.splitSymbols, and locale() has no
 * per-key fallback. Components dereference those keys unguarded, so with the
 * Spanish UI a hyperlink card / split-text / currency dialog throws and React
 * unmounts the whole tree (blank window). Backfill every gap from 'en' once.
 */
function polyfillFortuneLocaleGaps() {
  if (localeGapsFilled) return
  localeGapsFilled = true
  const english = locale({ lang: 'en' } as unknown as Context) as unknown as Record<string, unknown>
  for (const lang of FORTUNE_LANGUAGES) {
    if (lang === 'en') continue
    const localeData = locale({ lang } as unknown as Context) as unknown as Record<string, unknown>
    fillMissingLocaleKeys(localeData, english)
  }
}

export function resolveFortuneCellFontStack(
  fontFamily: string | number | null | undefined,
  lang?: string,
): string {
  const localeData = locale({ lang: lang || 'zh' } as unknown as Context)
  const fontarray = localeData?.fontarray ?? []
  let resolved: string | undefined

  if (fontFamily === null || fontFamily === undefined || fontFamily === '') {
    resolved = fontarray[0] || DEFAULT_OFFICE_FONT_FAMILY
  } else if (typeof fontFamily === 'number' || /^\d+$/.test(String(fontFamily).trim())) {
    const index = Number.parseInt(String(fontFamily), 10)
    resolved = fontarray[index] || fontarray[0] || DEFAULT_OFFICE_FONT_FAMILY
  } else {
    resolved = String(fontFamily).replace(/["']/g, '').trim()
      || fontarray[0]
      || DEFAULT_OFFICE_FONT_FAMILY
  }

  const quoted = /\s/.test(resolved) ? `"${resolved}"` : resolved
  return `${quoted}, ${FORTUNE_FALLBACK_FONT_STACK}`
}

export function configureFortuneRendering(fontFaces?: readonly SystemFontFace[]) {
  // The import-time call installs the canvas patches only. Wait for Excel to
  // supply its fallback/full shared catalog before replacing Fortune's locale
  // data, so the original localized aliases can be migrated as well.
  polyfillFortuneLocaleGaps()
  // An empty catalog must never wipe Fortune's default/already-installed font
  // array (that would blank the font menu and break every cell's font). Keep the
  // existing directory and only install a non-empty, resolved catalog.
  if (fontFaces && fontFaces.length > 0) installSharedSpreadsheetFontLibrary(fontFaces)
  installNativeDarkCanvasRendering()
}
