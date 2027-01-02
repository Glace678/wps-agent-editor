/**
 * Excel 画布容器定位状态缓存（isOffsetParent）回归测试：
 *  1. 定位容器下连续 60 次 patchedFortuneDraw 仅读取 1 次 offsetParent 与 1 次 getBoundingClientRect，
 *     同时保持 125% / 150% 分数 DPR 下的整数设备像素原点对齐与 overlay 同步。
 *  2. ResizeObserver 回调、window resize 事件、DPR 变化以及 overlay 断开连接均能正确触发失效重算，
 *     重算后连续 60 次绘制再次保持零额外 offsetParent 读取。
 *  3. 容器从隐藏（offsetParent === null）切换为可见（offsetParent === container）后可自动恢复对齐；
 *     非定位容器（offsetParent !== container）也会缓存 isOffsetParent=false 并保留整数像素回退逻辑。
 *  4. registerExcelRenderingShell 卸载清理后会清除缓存，重新绘制时重新读取定位状态。
 */
import assert from 'node:assert/strict'
import { Canvas } from '@fortune-sheet/core'
import {
  configureFortuneRendering,
  registerExcelRenderingShell,
} from '../src/lightweight-office/utils/fortune-rendering'

type ResizeObserverCallbackFn = (entries: Array<{ target: unknown }>) => void

interface FakeOverlay {
  isConnected: boolean
  style: { left: string; top: string }
}

interface FakeContainer {
  isConnected: boolean
  clientLeft: number
  clientTop: number
  getBoundingClientRect: () => { left: number; top: number }
  querySelector: (selector: string) => FakeOverlay | null
  closest: (selector: string) => unknown
}

interface MockCanvasInstance {
  canvasElement: unknown
  sheetCtx: unknown
  drawMain: (...args: unknown[]) => unknown
}

// ---------------------------------------------------------------------------
// 构造最小 DOM / ResizeObserver / window 全局环境
// ---------------------------------------------------------------------------
let currentDpr = 1.25
const windowResizeListeners = new Set<() => void>()
const observedResizeTargets = new Set<unknown>()
let activeResizeCallback: ResizeObserverCallbackFn | null = null

function invokeResizeObserver(entries: Array<{ target: unknown }>) {
  assert.ok(activeResizeCallback !== null, '应已注册 ResizeObserver 回调')
  activeResizeCallback(entries)
}

class FakeResizeObserver {
  constructor(callback: ResizeObserverCallbackFn) {
    activeResizeCallback = callback
  }

  observe(target: unknown) {
    observedResizeTargets.add(target)
  }

  unobserve(target: unknown) {
    observedResizeTargets.delete(target)
  }

  disconnect() {
    observedResizeTargets.clear()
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
      windowResizeListeners.add(listener)
    }
  },
  removeEventListener(type: string, listener: () => void) {
    if (type === 'resize') {
      windowResizeListeners.delete(listener)
    }
  },
  dispatchEvent(event: { type: string }) {
    if (event.type === 'resize') {
      for (const listener of Array.from(windowResizeListeners)) {
        listener()
      }
    }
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

// 在 configureFortuneRendering() 包装前替换 drawMain 原型，以便直接测试 patchedFortuneDraw
const proto = Canvas.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
const savedDrawMain = proto.drawMain
let drawMainInvocations = 0
proto.drawMain = function testDrawMain() {
  drawMainInvocations += 1
  return undefined
}

configureFortuneRendering()

function createMinimal2DContext(): CanvasRenderingContext2D {
  return {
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
      return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }
    },
  } as unknown as CanvasRenderingContext2D
}

function createCanvasHarness(options: {
  rectLeft: number
  rectTop: number
  clientLeft?: number
  clientTop?: number
  initialOffsetParentIsContainer?: boolean
  initialStyleLeft?: string
  initialStyleTop?: string
}) {
  let rectLeft = options.rectLeft
  let rectTop = options.rectTop
  let offsetParentReads = 0
  let rectReads = 0
  let overlayQueryReads = 0
  let styleLeftWrites = 0
  let styleTopWrites = 0

  let styleLeft = options.initialStyleLeft ?? ''
  let styleTop = options.initialStyleTop ?? ''

  const shell = {
    isConnected: true,
    dataset: {} as Record<string, string>,
    contains() {
      return true
    },
    querySelector() {
      return null
    },
  }

  let currentOverlay: FakeOverlay = {
    isConnected: true,
    style: { left: '', top: '' },
  }

  const container: FakeContainer = {
    isConnected: true,
    clientLeft: options.clientLeft ?? 0,
    clientTop: options.clientTop ?? 0,
    getBoundingClientRect() {
      rectReads += 1
      return { left: rectLeft, top: rectTop }
    },
    querySelector(selector: string) {
      if (selector === ':scope > .fortune-sheet-overlay') {
        overlayQueryReads += 1
        return currentOverlay
      }
      return null
    },
    closest(selector: string) {
      return selector === '.excel-editor-shell' ? shell : null
    },
  }

  let offsetParentValue: unknown = options.initialOffsetParentIsContainer === false
    ? null
    : container

  const style: Record<string, string> = {
    width: '',
    height: '',
    imageRendering: '',
  }
  Object.defineProperty(style, 'left', {
    configurable: true,
    enumerable: true,
    get() {
      return styleLeft
    },
    set(value: string) {
      styleLeftWrites += 1
      styleLeft = value
    },
  })
  Object.defineProperty(style, 'top', {
    configurable: true,
    enumerable: true,
    get() {
      return styleTop
    },
    set(value: string) {
      styleTopWrites += 1
      styleTop = value
    },
  })

  const ctx = createMinimal2DContext()
  const canvasElement: Record<string, unknown> = {
    isConnected: true,
    width: 1000,
    height: 600,
    style,
    parentElement: container,
    classList: {
      contains(cls: string) {
        return cls === 'fortune-sheet-canvas'
      },
    },
    closest(selector: string) {
      return selector === '.excel-editor-shell' ? shell : null
    },
    getContext(kind: string) {
      return kind === '2d' ? ctx : null
    },
  }

  Object.defineProperty(canvasElement, 'offsetParent', {
    configurable: true,
    get() {
      offsetParentReads += 1
      return offsetParentValue
    },
  })

  const instance = Object.create(Canvas.prototype) as MockCanvasInstance
  instance.canvasElement = canvasElement
  instance.sheetCtx = {
    currentSheetId: 'sheet-1',
    devicePixelRatio: currentDpr,
    luckysheetfile: [{ id: 'sheet-1', name: 'Sheet1', data: [] }],
  }

  return {
    shell: shell as unknown as HTMLElement,
    container,
    canvasElement,
    instance,
    getOverlay: () => currentOverlay,
    setOverlay: (next: FakeOverlay) => {
      currentOverlay = next
    },
    setRect: (left: number, top: number) => {
      rectLeft = left
      rectTop = top
    },
    setOffsetParent: (next: unknown) => {
      offsetParentValue = next
    },
    getMetrics: () => ({
      offsetParentReads,
      rectReads,
      overlayQueryReads,
      styleLeftWrites,
      styleTopWrites,
    }),
  }
}

try {
  // -------------------------------------------------------------------------
  // 1. 定位容器下连续 60 次 drawMain 仅读取 1 次 offsetParent 与 1 次 rect
  //    并保持 125% 分数 DPR 整数设备像素原点对齐
  // -------------------------------------------------------------------------
  {
    currentDpr = 1.25
    // originX = 10.2 -> 10.2 * 1.25 = 12.75 -> round = 13 -> dx = (13 - 12.75) / 1.25 = 0.2px
    // originY = 20.6 -> 20.6 * 1.25 = 25.75 -> round = 26 -> dy = (26 - 25.75) / 1.25 = 0.2px
    const harness = createCanvasHarness({ rectLeft: 10.2, rectTop: 20.6 })
    const disposeShell = registerExcelRenderingShell(harness.shell)

    for (let i = 0; i < 60; i += 1) {
      harness.instance.drawMain()
    }

    const metrics = harness.getMetrics()
    assert.equal(
      metrics.offsetParentReads,
      1,
      '容器未缩放时连续 60 次 patchedFortuneDraw 应仅读取 1 次 offsetParent',
    )
    assert.equal(
      metrics.rectReads,
      1,
      '容器未缩放时连续 60 次 patchedFortuneDraw 应仅调用 1 次 getBoundingClientRect',
    )
    assert.equal(metrics.overlayQueryReads, 1)
    assert.equal((harness.canvasElement.style as { left: string }).left, '0.2px')
    assert.equal((harness.canvasElement.style as { top: string }).top, '0.2px')
    assert.equal(harness.getOverlay().style.left, '0.2px')
    assert.equal(harness.getOverlay().style.top, '0.2px')
    assert.equal(metrics.styleLeftWrites, 1, '命中缓存且值未变时不应重复写入 style.left')
    assert.equal(metrics.styleTopWrites, 1, '命中缓存且值未变时不应重复写入 style.top')

    // -----------------------------------------------------------------------
    // 2. 各类失效条件（ResizeObserver / window resize / DPR / overlay 断开）
    // -----------------------------------------------------------------------
    // 2a. ResizeObserver 触发容器 dirty
    harness.setRect(10.5, 20.2)
    // 10.5 * 1.25 = 13.125 -> round = 13 -> dx = -0.125 / 1.25 = -0.1px
    // 20.2 * 1.25 = 25.25  -> round = 25 -> dy = -0.25 / 1.25 = -0.2px
    invokeResizeObserver([{ target: harness.container }])

    for (let i = 0; i < 60; i += 1) {
      harness.instance.drawMain()
    }
    assert.equal(harness.getMetrics().offsetParentReads, 2, 'ResizeObserver 失效后应重算 1 次')
    assert.equal(harness.getMetrics().rectReads, 2)
    assert.equal((harness.canvasElement.style as { left: string }).left, '-0.1px')
    assert.equal((harness.canvasElement.style as { top: string }).top, '-0.2px')

    // 2b. window resize 递增 containerViewportEpoch
    // 12.0 * 1.25 = 15, 20.0 * 1.25 = 25 -> 均为整数设备像素，偏移为 0px
    harness.setRect(12.0, 20.0)
    ;(globals.window as { dispatchEvent: (e: { type: string }) => boolean }).dispatchEvent({
      type: 'resize',
    })
    harness.instance.drawMain()
    harness.instance.drawMain()
    assert.equal(harness.getMetrics().offsetParentReads, 3, 'window resize 失效后应重算 1 次')
    assert.equal((harness.canvasElement.style as { left: string }).left, '0px')
    assert.equal((harness.canvasElement.style as { top: string }).top, '0px')

    // 2c. DPR 切换（125% -> 150%）
    currentDpr = 1.5
    ;(harness.instance.sheetCtx as { devicePixelRatio: number }).devicePixelRatio = 1.5
    // 10.2 * 1.5 = 15.3 -> round = 15 -> dx = -0.3 / 1.5 = -0.2px
    harness.setRect(10.2, 20.0)
    harness.instance.drawMain()
    harness.instance.drawMain()
    assert.equal(harness.getMetrics().offsetParentReads, 4, 'DPR 变化后应重算 1 次')
    assert.equal((harness.canvasElement.style as { left: string }).left, '-0.2px')

    // 2d. overlay 断开 DOM 连接触发失效
    harness.getOverlay().isConnected = false
    const nextOverlay: FakeOverlay = { isConnected: true, style: { left: '', top: '' } }
    harness.setOverlay(nextOverlay)
    harness.instance.drawMain()
    harness.instance.drawMain()
    assert.equal(harness.getMetrics().offsetParentReads, 5, 'overlay 断开连接后应重算 1 次')
    assert.equal(nextOverlay.style.left, '-0.2px')

    // 2e. 卸载 shell 清理缓存后，再次绘制应重新读取 offsetParent
    disposeShell()
    harness.instance.drawMain()
    assert.equal(harness.getMetrics().offsetParentReads, 6, 'shell 卸载清理缓存后应重新读取')
  }

  // -------------------------------------------------------------------------
  // 3. 容器从隐藏（display: none -> offsetParent === null）恢复可见
  //    以及非定位容器缓存 isOffsetParent=false
  // -------------------------------------------------------------------------
  {
    currentDpr = 1.5
    const harness = createCanvasHarness({
      rectLeft: 10.2,
      rectTop: 20.2,
      initialOffsetParentIsContainer: false,
      initialStyleLeft: '12.6px',
      initialStyleTop: '8.4px',
    })
    const disposeShell = registerExcelRenderingShell(harness.shell)

    // 连续 60 次绘制处于隐藏/非定位状态：仅读取 1 次 offsetParent，零 rect 读取，执行整数像素回退
    for (let i = 0; i < 60; i += 1) {
      harness.instance.drawMain()
    }
    const hiddenMetrics = harness.getMetrics()
    assert.equal(
      hiddenMetrics.offsetParentReads,
      1,
      '非定位或隐藏容器连续 60 次绘制也应缓存 isOffsetParent=false，仅读取 1 次 offsetParent',
    )
    assert.equal(hiddenMetrics.rectReads, 0, 'isOffsetParent=false 时不应调用 getBoundingClientRect')
    assert.equal((harness.canvasElement.style as { left: string }).left, '13px')
    assert.equal((harness.canvasElement.style as { top: string }).top, '8px')
    assert.equal(hiddenMetrics.styleLeftWrites, 1, '回退分支在值已为整数像素时不应重复写入 style.left')
    assert.equal(hiddenMetrics.styleTopWrites, 1, '回退分支在值已为整数像素时不应重复写入 style.top')

    // 容器变为可见：offsetParent 恢复为 container，并触发 ResizeObserver
    harness.setOffsetParent(harness.container)
    invokeResizeObserver([{ target: harness.container }])

    for (let i = 0; i < 60; i += 1) {
      harness.instance.drawMain()
    }
    const visibleMetrics = harness.getMetrics()
    assert.equal(visibleMetrics.offsetParentReads, 2, '恢复可见并触发 ResizeObserver 后应重算 1 次')
    assert.equal(visibleMetrics.rectReads, 1)
    assert.equal((harness.canvasElement.style as { left: string }).left, '-0.2px')
    assert.equal((harness.canvasElement.style as { top: string }).top, '-0.2px')
    assert.equal(harness.getOverlay().style.left, '-0.2px')
    assert.equal(harness.getOverlay().style.top, '-0.2px')

    disposeShell()
  }

  assert.ok(drawMainInvocations >= 240, '所有 drawMain 调用均应正常执行原始绘制函数')
  console.log('PASS test-excel-canvas-offset-parent-cache')
} finally {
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
