/**
 * 回归测试：验证 `src/lightweight-office/utils/fortune-rendering.ts` 中
 * `snapCanvasCssSizeToBacking` 将 `canvas.offsetParent === container` 判定结果
 * 纳入 `containerOriginCache` 缓存与失效流程：
 *  1. 容器未缩放时连续 60 次 `patchedFortuneDraw`（`drawMain`）仅触发 1 次 `offsetParent`
 *     读取与 1 次 `getBoundingClientRect()`，并保持 150% 分数 DPR 的整数设备像素原点对齐。
 *  2. 容器通过 `ResizeObserver` 触发失效（含切换为 `display: none` 导致 `offsetParent` 变为 `null`
 *     及恢复可见）时准确重算，`isOffsetParent === false` 命中缓存且跳过 `getBoundingClientRect()`。
 *  3. `window` `resize` 事件、DPR 切换（1.5x -> 1.25x）及 `overlay.isConnected === false`
 *     均正确使缓存失效并重新对齐。
 */
import assert from 'node:assert/strict'
import { Canvas } from '@fortune-sheet/core'
import {
  configureFortuneRendering,
  registerExcelRenderingShell,
} from '../src/lightweight-office/utils/fortune-rendering'

type ResizeObserverCallbackLike = (entries: Array<{ target: unknown }>) => void

interface FakeOverlay {
  isConnected: boolean
  style: { left: string; top: string }
}

interface MockCanvasInstance {
  canvasElement: unknown
  sheetCtx: unknown
  drawMain: (...args: unknown[]) => unknown
}

const resizeListeners = new Set<() => void>()
let currentDpr = 1.5
const resizeObserverState: { callback: ResizeObserverCallbackLike | null } = {
  callback: null,
}
const observedTargets = new Set<unknown>()

class FakeResizeObserver {
  constructor(callback: ResizeObserverCallbackLike) {
    resizeObserverState.callback = callback
  }

  observe(target: unknown) {
    observedTargets.add(target)
  }

  unobserve(target: unknown) {
    observedTargets.delete(target)
  }

  disconnect() {
    observedTargets.clear()
  }
}

const globals = globalThis as Record<string, unknown>
const prevWindow = globals.window
const prevDocument = globals.document
const prevResizeObserver = globals.ResizeObserver

globals.window = {
  get devicePixelRatio() {
    return currentDpr
  },
  addEventListener(type: string, listener: () => void) {
    if (type === 'resize') {
      resizeListeners.add(listener)
    }
  },
  removeEventListener(type: string, listener: () => void) {
    if (type === 'resize') {
      resizeListeners.delete(listener)
    }
  },
  dispatchEvent() {
    return true
  },
}

globals.document = {
  documentElement: {
    classList: {
      contains() {
        return false
      },
    },
  },
}

globals.ResizeObserver = FakeResizeObserver

type HookFn = (this: MockCanvasInstance, ...args: unknown[]) => unknown
const proto = Canvas.prototype as unknown as Record<string, HookFn>
const savedDrawMain = proto.drawMain

proto.drawMain = function testDrawMain() {
  return undefined
}

configureFortuneRendering()

const mockShell = {
  isConnected: true,
  dataset: {} as Record<string, string>,
  contains() {
    return true
  },
  querySelector() {
    return null
  },
}

const disposeShell = registerExcelRenderingShell(mockShell as unknown as HTMLElement)

try {
  let rectLeft = 10.2
  let rectTop = 20.3
  let boundingRectCalls = 0
  let offsetParentReads = 0

  let activeOverlay: FakeOverlay = {
    isConnected: true,
    style: { left: '', top: '' },
  }

  const container = {
    isConnected: true,
    clientLeft: 0,
    clientTop: 0,
    closest(selector: string) {
      if (selector === '.excel-editor-shell') {
        return mockShell
      }
      return null
    },
    getBoundingClientRect() {
      boundingRectCalls += 1
      return { left: rectLeft, top: rectTop }
    },
    querySelector(selector: string) {
      if (selector === ':scope > .fortune-sheet-overlay') {
        return activeOverlay
      }
      return null
    },
  }

  let currentOffsetParent: unknown = container

  const mockContext = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    clearRect() {},
    fillRect() {},
    fillText() {},
    stroke() {},
    save() {},
    restore() {},
    scale() {},
    rotate() {},
    translate() {},
    transform() {},
    setTransform() {},
    resetTransform() {},
    getTransform() {
      return { a: 1.5, b: 0, c: 0, d: 1.5, e: 0, f: 0 }
    },
  }

  const canvasElement: Record<string, unknown> = {
    isConnected: true,
    width: 1200,
    height: 900,
    style: { width: '', height: '', left: '', top: '', imageRendering: '' },
    parentElement: container,
    classList: {
      contains(cls: string) {
        return cls === 'fortune-sheet-canvas'
      },
    },
    closest(selector: string) {
      if (selector === '.excel-editor-shell') {
        return mockShell
      }
      return null
    },
    getContext(kind: string) {
      if (kind === '2d') {
        return mockContext
      }
      return null
    },
  }

  Object.defineProperty(canvasElement, 'offsetParent', {
    configurable: true,
    get() {
      offsetParentReads += 1
      return currentOffsetParent
    },
  })

  const instance = Object.create(Canvas.prototype) as MockCanvasInstance
  instance.canvasElement = canvasElement
  const sheetCtx = {
    currentSheetId: 'sheet-1',
    devicePixelRatio: 1.5,
    luckysheet_cols_change_size: false,
    luckysheet_rows_change_size: false,
    luckysheetfile: [{ id: 'sheet-1', name: 'Sheet1', data: [] }],
  }
  instance.sheetCtx = sheetCtx

  const canvasStyle = canvasElement.style as {
    width: string
    height: string
    left: string
    top: string
    imageRendering: string
  }

  // 1. 连续 60 次 patchedFortuneDraw 在容器未缩放时仅触发 1 次 offsetParent 读取
  for (let i = 0; i < 60; i += 1) {
    instance.drawMain()
  }

  assert.equal(
    offsetParentReads,
    1,
    '连续 60 次绘制命中缓存时应仅触发 1 次 canvas.offsetParent 读取',
  )
  assert.equal(
    boundingRectCalls,
    1,
    '连续 60 次绘制命中缓存时应仅触发 1 次 getBoundingClientRect()',
  )
  assert.equal(canvasStyle.width, '800px')
  assert.equal(canvasStyle.height, '600px')
  assert.equal(canvasStyle.left, '-0.2px', '1.5x DPR 下 10.2px 原点应对齐至 -0.2px')
  assert.equal(canvasStyle.top, '-0.3px', '1.5x DPR 下 20.3px 原点应对齐至 -0.3px')
  assert.equal(activeOverlay.style.left, '-0.2px')
  assert.equal(activeOverlay.style.top, '-0.3px')
  assert.equal(canvasStyle.imageRendering, 'auto')
  assert.ok(observedTargets.has(container), 'container 应注册到 ResizeObserver')

  // 2. 模拟容器切换为 display: none（offsetParent 变为 null）并由 ResizeObserver 通知失效
  assert.ok(resizeObserverState.callback !== null, 'ResizeObserver 回调应已安装')
  const notifyResize = resizeObserverState.callback
  currentOffsetParent = null
  canvasStyle.left = '12.6px'
  canvasStyle.top = '8.4px'
  notifyResize([{ target: container }])

  for (let i = 0; i < 10; i += 1) {
    instance.drawMain()
  }

  assert.equal(
    offsetParentReads,
    2,
    'ResizeObserver 失效后应重算 1 次 offsetParent，后续 9 次绘制复用 isOffsetParent=false 缓存',
  )
  assert.equal(
    boundingRectCalls,
    1,
    'isOffsetParent=false 时不应调用 getBoundingClientRect()',
  )
  assert.equal(canvasStyle.left, '13px', '非定位容器回退分支应保留整数像素取整')
  assert.equal(canvasStyle.top, '8px', '非定位容器回退分支应保留整数像素取整')

  // 3. 容器恢复可见并产生新位置，ResizeObserver 失效后重新对齐
  currentOffsetParent = container
  rectLeft = 10.4
  rectTop = 20.1
  notifyResize([{ target: container }])

  for (let i = 0; i < 10; i += 1) {
    instance.drawMain()
  }

  assert.equal(offsetParentReads, 3, '恢复可见后应仅重算 1 次 offsetParent')
  assert.equal(boundingRectCalls, 2)
  assert.equal(canvasStyle.left, '0.2667px')
  assert.equal(canvasStyle.top, '-0.1px')
  assert.equal(activeOverlay.style.left, '0.2667px')
  assert.equal(activeOverlay.style.top, '-0.1px')

  // 4. window resize 事件递增 containerViewportEpoch 后触发重算
  rectLeft = 10
  rectTop = 20
  for (const listener of resizeListeners) {
    listener()
  }
  instance.drawMain()
  instance.drawMain()

  assert.equal(offsetParentReads, 4, 'window resize 后应触发 1 次重算')
  assert.equal(boundingRectCalls, 3)
  assert.equal(canvasStyle.left, '0px')
  assert.equal(canvasStyle.top, '0px')

  // 5. devicePixelRatio 变化（1.5 -> 1.25）触发重算并按 1.25x 对齐
  currentDpr = 1.25
  sheetCtx.devicePixelRatio = 1.25
  rectLeft = 10.2
  rectTop = 20.2
  instance.drawMain()
  instance.drawMain()

  assert.equal(offsetParentReads, 5, 'DPR 变化后应触发 1 次重算')
  assert.equal(boundingRectCalls, 4)
  // 10.2 * 1.25 = 12.75 -> round = 13 -> dx = 0.25 / 1.25 = 0.2px
  // 20.2 * 1.25 = 25.25 -> round = 25 -> dy = -0.25 / 1.25 = -0.2px
  assert.equal(canvasStyle.left, '0.2px')
  assert.equal(canvasStyle.top, '-0.2px')

  // 6. overlay 断开 DOM 连接后触发重算并同步到新的 overlay
  activeOverlay.isConnected = false
  const nextOverlay: FakeOverlay = {
    isConnected: true,
    style: { left: '', top: '' },
  }
  activeOverlay = nextOverlay
  instance.drawMain()
  instance.drawMain()

  assert.equal(offsetParentReads, 6, 'overlay.isConnected 变为 false 后应触发 1 次重算')
  assert.equal(boundingRectCalls, 5)
  assert.equal(nextOverlay.style.left, '0.2px')
  assert.equal(nextOverlay.style.top, '-0.2px')

  console.log('PASS  Excel canvas offsetParent cache eliminates per-draw forced synchronous layout')
} finally {
  disposeShell()
  proto.drawMain = savedDrawMain
  if (prevWindow === undefined) {
    delete globals.window
  } else {
    globals.window = prevWindow
  }
  if (prevDocument === undefined) {
    delete globals.document
  } else {
    globals.document = prevDocument
  }
  if (prevResizeObserver === undefined) {
    delete globals.ResizeObserver
  } else {
    globals.ResizeObserver = prevResizeObserver
  }
}
