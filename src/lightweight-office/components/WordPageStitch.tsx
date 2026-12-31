import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import type { SuperDocInstance } from '@superdoc-dev/react'
import { useTranslation } from '@/lib/i18n/runtime'

export interface VirtualizationOptionsLike {
  enabled?: boolean
  gap?: number
  [key: string]: unknown
}

export interface SetLayoutModeOptions {
  restoreVirtualization?: boolean
  clearSuspendedVirtualization?: boolean
}

export interface PresentationEditorLike {
  setLayoutMode?: (mode: 'vertical' | 'horizontal' | 'book', options?: SetLayoutModeOptions) => void
  setZoom?: (zoom: number) => void
  zoom?: number
  setMaxDetachedPageCacheSize?: (limit: number) => void
  clearDetachedPageCache?: () => number
  getLayoutOptions?: () => {
    layoutMode?: 'vertical' | 'horizontal' | 'book'
    zoom?: number
    virtualization?: VirtualizationOptionsLike
  } | null | undefined
  scrollToPosition?: (
    pos: number,
    options?: {
      behavior?: ScrollBehavior
      block?: ScrollLogicalPosition
      ifNeeded?: boolean
      suppressSelectionSyncScroll?: boolean
    },
  ) => boolean
  scrollToPositionAsync?: (
    pos: number,
    options?: {
      behavior?: ScrollBehavior
      block?: ScrollLogicalPosition
      ifNeeded?: boolean
      suppressSelectionSyncScroll?: boolean
    },
  ) => Promise<boolean>
  isProgressiveLayoutPending?: () => boolean
  ensureLayoutComplete?: (options?: { targetPos?: number; timeoutMs?: number }) => Promise<boolean>
  coordsAtPos?: (pos: number) => { left: number; top: number; bottom: number; right?: number } | null
  getRangeRects?: (
    from: number,
    to: number,
    relativeTo?: HTMLElement,
  ) => Array<{ left: number; top: number; width: number; height: number }>
  getBodyRangeRects?: (
    from: number,
    to: number,
    relativeTo?: HTMLElement,
  ) => Array<{ left: number; top: number; width: number; height: number }>
  on?: (event: string, handler: () => void) => unknown
  off?: (event: string, handler: () => void) => unknown
}

/** activeEditor.presentationEditor 在 superdoc 1.44 的 d.ts 中已公开，但
 * @superdoc-dev/react 暴露的实例类型未必携带完整签名，这里做结构化收窄 */
export function resolvePresentationEditor(superdoc: SuperDocInstance): PresentationEditorLike | null {
  const editor = (
    superdoc as { activeEditor?: { presentationEditor?: PresentationEditorLike | null } | null }
  ).activeEditor
  return editor?.presentationEditor ?? null
}

interface WordPageStitchProps {
  superdoc: SuperDocInstance | null
  /** 仅 vertical 布局启用；进入对开（book）时拼接自动还原 */
  active: boolean
  /** 复用 WordDocumentLayout 左下角的瞬时提示气泡 */
  showHint: (text: string) => void
  /** 可选同步重置句柄：供 WordDocumentLayout 在离开 vertical 前立即恢复原始页距 */
  resetRef?: MutableRefObject<(() => void) | null>
}

export interface SavedStitchVirtualization {
  gap: number | undefined
  enabled: boolean | undefined
  hasGap?: boolean
}

/** 离开 vertical 布局时恢复原始 virtualization.gap 并清空快照，避免切回单页后泄漏 0px 页距 */
export function restoreStitchGapOnExit(
  superdoc: SuperDocInstance | null,
  originalRef: MutableRefObject<SavedStitchVirtualization | null>,
): boolean {
  const original = originalRef.current
  originalRef.current = null
  if (!original || !superdoc) return false
  const presentation = resolvePresentationEditor(superdoc)
  const live = presentation?.getLayoutOptions?.()?.virtualization
  if (!live || typeof live !== 'object') return false
  if (original.gap === undefined && original.hasGap === false) {
    delete live.gap
  } else {
    live.gap = original.gap
  }
  return true
}

interface Band {
  key: string
  /** 间隙/接缝上方页面的 data-page-index */
  upperIndex: number
  top: number
  left: number
  width: number
  height: number
}

/** 页间距小于此值视为已拼接（不再渲染间隙命中带，只渲染接缝命中带） */
const MIN_GAP_PX = 6
/** 拼接后接缝命中带高度（以接缝为中心） */
const SEAM_BAND_PX = 8
/** 拼接切换后等待引擎异步重排的最大帧数（rAF 轮询滚动锚定） */
export const SETTLE_FRAMES = 60
/** 滚动位置实际位移小于此阈值时视为触顶/触底夹紧（兼容高分屏子像素取整） */
const SCROLL_CLAMP_EPSILON_PX = 0.5
/** 滚动停止后重建页缝命中带的防抖延迟（毫秒） */
const SCROLL_DEBOUNCE_MS = 140

export interface ScrollAnchorSettleOptions {
  host: HTMLElement
  scrollEl: HTMLElement
  upperIndex: number
  anchorDelta: number
  scheduleRefresh: () => void
  rafHandleRef: { current: number | null }
  maxFrames?: number
}

/**
 * 拼接/拆分切换后通过 rAF 轮询校正锚定页相对滚动容器的垂直偏移。
 * 每帧推进 attempts 以确保始终受 maxFrames 上限约束；若 scrollTop 写入后
 * 实际位移小于 0.5px（已触顶/触底夹紧），则立即结束轮询避免空转。
 */
export function startScrollAnchorSettle({
  host,
  scrollEl,
  upperIndex,
  anchorDelta,
  scheduleRefresh,
  rafHandleRef,
  maxFrames = SETTLE_FRAMES,
}: ScrollAnchorSettleOptions): void {
  let attempts = 0
  const settle = () => {
    if (!host.isConnected) {
      rafHandleRef.current = null
      return
    }
    attempts += 1
    const el = host.querySelector<HTMLElement>(`.superdoc-page[data-page-index="${upperIndex}"]`)
    if (el) {
      const delta = el.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top
      const drift = delta - anchorDelta
      if (Math.abs(drift) > 1) {
        const prevTop = scrollEl.scrollTop
        scrollEl.scrollTop += drift
        scheduleRefresh()
        if (Math.abs(scrollEl.scrollTop - prevTop) < SCROLL_CLAMP_EPSILON_PX) {
          rafHandleRef.current = null
          return
        }
      }
    }
    if (attempts < maxFrames) {
      rafHandleRef.current = requestAnimationFrame(settle)
    } else {
      rafHandleRef.current = null
    }
  }
  rafHandleRef.current = requestAnimationFrame(settle)
}
const PAGE_OR_HOST_SELECTOR = '.superdoc-page, .presentation-editor__pages'

function nodeContainsPageOrHost(node: Node): boolean {
  if (!(node instanceof Element)) return false
  if (node.matches(PAGE_OR_HOST_SELECTOR)) return true
  return node.childElementCount > 0 && node.querySelector(PAGE_OR_HOST_SELECTOR) !== null
}

function mutationAffectsPages(mutations: MutationRecord[], overlay: HTMLElement): boolean {
  for (const m of mutations) {
    if (m.type !== 'childList') continue
    if (m.target instanceof Node && overlay.contains(m.target)) continue
    for (const node of m.addedNodes) {
      if (nodeContainsPageOrHost(node)) return true
    }
    for (const node of m.removedNodes) {
      if (nodeContainsPageOrHost(node)) return true
    }
  }
  return false
}

/** 仿 Word「隐藏空白」光标：两枚箭头指向中线（拼接）/背离中线（拆分），白描边保证深浅背景均可见 */
function makeCursor(paths: string): string {
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24'>` +
    `<g fill='none' stroke-linecap='round' stroke-linejoin='round'>` +
    `<path d='${paths}' stroke='#ffffff' stroke-width='3.5'/>` +
    `<path d='${paths}' stroke='#1f2937' stroke-width='1.6'/>` +
    `</g></svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 12, row-resize`
}
const CURSOR_STITCH = makeCursor('M12 2v6M9 5.5 12 8.5 15 5.5M12 22v-6M9 18.5 12 15.5 15 18.5M4 12h16')
const CURSOR_SPLIT = makeCursor('M12 8V2M9 5 12 2 15 5M12 16v6M9 19 12 22 15 19M4 12h16')

/**
 * 从页面宿主向上解析真实的滚动容器与裁剪盒。superdoc 的多层包装大多
 * shrink-to-fit（sub-document 等层 scrollHeight == clientHeight，滚不动），
 * 实际滚动者是内层的 .super-editor-container——与引擎 #findScrollableAncestor
 * 一致地按能力探测，不硬编码类名。
 */
function resolveHostBoxes(host: HTMLElement, stopAt: HTMLElement | null) {
  let scrollEl: HTMLElement | null = null
  let clipEl: HTMLElement | null = null
  let el: HTMLElement | null = host.parentElement
  while (el) {
    const overflowY = getComputedStyle(el).overflowY
    if (overflowY !== 'visible') {
      if (!clipEl) clipEl = el
      if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) {
        scrollEl = el
        break
      }
    }
    if (el === stopAt) break
    el = el.parentElement
  }
  return { scrollEl, clipEl }
}

function bandsEqual(a: Band[], b: Band[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.key !== y.key ||
      Math.abs(x.top - y.top) > 0.5 ||
      Math.abs(x.left - y.left) > 0.5 ||
      Math.abs(x.width - y.width) > 0.5 ||
      Math.abs(x.height - y.height) > 0.5
    ) {
      return false
    }
  }
  return true
}

/**
 * Word 风格「隐藏空白」：双击相邻两页之间的黑边，所有页面无缝拼接；
 * 再次双击接缝处，恢复原始页间距。
 *
 * 页间距必须改在引擎内部而不能用外部 CSS 压缩：SuperDoc 的选区/光标 overlay
 * 与滚动定位按 layout.pageGap 公式计算，外部改排版会让高亮与点击逐页漂移。
 * 引擎每轮排版把 #getEffectivePageGap()（虚拟化开启时取
 * layoutOptions.virtualization.gap）写进 layout.pageGap，painter 与全部坐标
 * 公式都从这一个值派生；而 getLayoutOptions() 返回浅拷贝，其 virtualization
 * 是活引用——改它 + 重建 painter 即可让视觉与几何整体一致地换挡。
 */
export function WordPageStitch({ superdoc, active, showHint, resetRef }: WordPageStitchProps) {
  const { t } = useTranslation()
  const overlayRef = useRef<HTMLDivElement>(null)
  const [bands, setBands] = useState<Band[]>([])
  const [stitched, setStitched] = useState(false)
  const [ready, setReady] = useState(false)
  const stitchedRef = useRef(stitched)
  stitchedRef.current = stitched
  /** 首次拼接前记录原始配置，拆分时按原值恢复 */
  const originalRef = useRef<SavedStitchVirtualization | null>(null)
  const rafRef = useRef<number | null>(null)
  /** Handle for the post-toggle scroll-anchoring settle loop. */
  const settleRafRef = useRef<number | null>(null)
  const isScrollingRef = useRef(false)
  const pendingSyncRef = useRef(false)
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cachedBoxesRef = useRef<{
    host: HTMLElement
    scrollEl: HTMLElement | null
    clipEl: HTMLElement | null
  } | null>(null)

  const refresh = useCallback(() => {
    const overlay = overlayRef.current
    if (!overlay) {
      return
    }
    overlay.style.visibility = ''
    const container = overlay.parentElement
    const host = container?.querySelector<HTMLElement>('.presentation-editor__pages')
    if (!host) {
      cachedBoxesRef.current = null
      setBands((prev) => (prev.length ? [] : prev))
      return
    }
    // 引擎自身也用该选择器枚举页面；虚拟化只挂载视口附近的页
    const pages = Array.from(host.querySelectorAll<HTMLElement>('.superdoc-page[data-page-index]'))
      .map((el) => ({ el, index: Number.parseInt(el.getAttribute('data-page-index') ?? '', 10) }))
      .filter((p) => Number.isFinite(p.index))
      .sort((a, b) => a.index - b.index)
    if (pages.length < 2) {
      setBands((prev) => (prev.length ? [] : prev))
      return
    }
    const overlayRect = overlay.getBoundingClientRect()
    // 页面矩形不受滚动裁剪影响，需按滚动视口裁剪，避免命中带盖到工具栏
    let cachedBoxes = cachedBoxesRef.current
    if (
      !cachedBoxes ||
      cachedBoxes.host !== host ||
      (cachedBoxes.scrollEl && !cachedBoxes.scrollEl.isConnected) ||
      (cachedBoxes.clipEl && !cachedBoxes.clipEl.isConnected)
    ) {
      const resolved = resolveHostBoxes(host, container)
      cachedBoxes = {
        host,
        scrollEl: resolved.scrollEl,
        clipEl: resolved.clipEl,
      }
      cachedBoxesRef.current = cachedBoxes
    }
    const viewRect = (cachedBoxes.clipEl ?? host).getBoundingClientRect()
    const next: Band[] = []
    const pageRects = new Map<HTMLElement, DOMRect>()
    const getPageRect = (el: HTMLElement): DOMRect => {
      let rect = pageRects.get(el)
      if (!rect) {
        rect = el.getBoundingClientRect()
        pageRects.set(el, rect)
      }
      return rect
    }
    // 二分查找首个可能与视口相交的页，跳过明显在视口上方的已挂载页
    let lo = 0
    let hi = pages.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const midRect = getPageRect(pages[mid].el)
      if (midRect.bottom < viewRect.top - SEAM_BAND_PX) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    const startIdx = Math.max(0, lo - 1)
    for (let i = startIdx; i + 1 < pages.length; i++) {
      const a = pages[i]
      const b = pages[i + 1]
      // 虚拟化 pinned 页与窗口页之间隔着占位 spacer，不是真实相邻间隙
      if (b.index !== a.index + 1) {
        continue
      }
      const ra = getPageRect(a.el)
      if (ra.top > viewRect.bottom + SEAM_BAND_PX) {
        break
      }
      const rb = getPageRect(b.el)
      if (rb.bottom < viewRect.top - SEAM_BAND_PX) {
        continue
      }
      const gap = rb.top - ra.bottom
      let bandTop: number
      let bandHeight: number
      if (stitchedRef.current) {
        const seamY = (ra.bottom + rb.top) / 2
        bandTop = seamY - SEAM_BAND_PX / 2
        bandHeight = SEAM_BAND_PX
      } else {
        if (gap < MIN_GAP_PX) {
          continue
        }
        bandTop = ra.bottom
        bandHeight = gap
      }
      const clipTop = Math.max(bandTop, viewRect.top)
      const clipBottom = Math.min(bandTop + bandHeight, viewRect.bottom)
      if (clipBottom - clipTop < 2) {
        continue
      }
      const left = Math.min(ra.left, rb.left)
      const width = Math.max(ra.right, rb.right) - left
      if (width <= 0) {
        continue
      }
      next.push({
        key: `${stitchedRef.current ? 's' : 'g'}${a.index}`,
        upperIndex: a.index,
        top: clipTop - overlayRect.top,
        left: left - overlayRect.left,
        width,
        height: clipBottom - clipTop,
      })
    }
    setBands((prev) => (bandsEqual(prev, next) ? prev : next))
  }, [])

  const scheduleRefresh = useCallback(() => {
    // Computing page hit bands requires several forced layout reads. Their
    // invisible geometry can be refreshed once after the sidebar drag ends.
    if (overlayRef.current?.closest('[data-panel-resizing="true"]')) return
    if (rafRef.current != null) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      if (overlayRef.current?.closest('[data-panel-resizing="true"]')) return
      refresh()
    })
  }, [refresh])

  // 换文件（新实例）或卸载时回到未拼接状态并恢复残留的 virtualization.gap
  useEffect(() => {
    setStitched(false)
    originalRef.current = null
    return () => {
      if (!superdoc || !originalRef.current) return
      const presentation = resolvePresentationEditor(superdoc)
      const live = presentation?.getLayoutOptions?.()?.virtualization
      if (live && typeof live === 'object' && (live.gap === 0 || stitchedRef.current)) {
        restoreStitchGapOnExit(superdoc, originalRef)
      } else {
        originalRef.current = null
      }
    }
  }, [superdoc])

  // Cancel a pending scroll-anchoring settle loop on unmount.
  useEffect(() => () => {
    if (settleRafRef.current != null) cancelAnimationFrame(settleRafRef.current)
  }, [])

  const resetStitchState = useCallback(() => {
    if (settleRafRef.current != null) {
      cancelAnimationFrame(settleRafRef.current)
      settleRafRef.current = null
    }
    restoreStitchGapOnExit(superdoc, originalRef)
    stitchedRef.current = false
    const container = overlayRef.current?.parentElement
    if (container?.hasAttribute('data-word-stitched')) {
      container.removeAttribute('data-word-stitched')
    }
    setStitched(false)
  }, [superdoc])

  useLayoutEffect(() => {
    if (!resetRef) return
    resetRef.current = resetStitchState
    return () => {
      if (resetRef.current === resetStitchState) resetRef.current = null
    }
  }, [resetRef, resetStitchState])

  // 进入对开时恢复原始 virtualization.gap 并归零拼接状态，避免切回 vertical 后泄漏 0px 页距
  useEffect(() => {
    if (!active) resetStitchState()
  }, [active, resetStitchState])

  // 刚从 book 切回 vertical 时引擎正在重建单列 DOM，延迟激活命中带计算，
  // 避免在过渡关键帧抢布局资源造成卡顿。
  useEffect(() => {
    if (!active) {
      setReady(false)
      return
    }
    const timer = setTimeout(() => setReady(true), 180)
    return () => clearTimeout(timer)
  }, [active])

  // 拼接态标记挂在布局容器上，供 word-editor.css 去掉页面投影
  useEffect(() => {
    const container = overlayRef.current?.parentElement
    if (!container) return
    if (stitched) container.setAttribute('data-word-stitched', 'true')
    else container.removeAttribute('data-word-stitched')
    return () => container.removeAttribute('data-word-stitched')
  }, [stitched])

  useEffect(() => {
    // `ready` controls whether the overlay ref exists. Re-run this effect when
    // the delayed overlay mounts so its initial bands and listeners are installed.
    if (!active || !ready || !superdoc) {
      setBands((prev) => (prev.length ? [] : prev))
      return
    }
    const overlay = overlayRef.current
    const container = overlay?.parentElement
    if (!overlay || !container) return
    scheduleRefresh()
    const panelLayout = container.closest('[data-panel="document-editor"]')?.parentElement ?? null
    const panelResizeObserver = panelLayout
      ? new MutationObserver(() => {
          if (panelLayout.getAttribute('data-panel-resizing') !== 'true') scheduleRefresh()
        })
      : null
    if (panelLayout) {
      panelResizeObserver?.observe(panelLayout, {
        attributes: true,
        attributeFilter: ['data-panel-resizing'],
      })
    }
    const observedPages = new Set<HTMLElement>()
    let observedHost: HTMLElement | null = null
    const handleResizeObserved = () => {
      if (isScrollingRef.current) {
        pendingSyncRef.current = true
        return
      }
      cachedBoxesRef.current = null
      scheduleRefresh()
    }
    const ro = new ResizeObserver(handleResizeObserved)
    ro.observe(container)

    const syncObservedPages = () => {
      const host = container.querySelector<HTMLElement>('.presentation-editor__pages')
      if (host !== observedHost) {
        if (observedHost) {
          ro.unobserve(observedHost)
        }
        observedHost = host
        cachedBoxesRef.current = null
        if (observedHost) {
          ro.observe(observedHost)
        }
      }
      const currentPages = host
        ? Array.from(host.querySelectorAll<HTMLElement>('.superdoc-page'))
        : []
      const nextSet = new Set(currentPages)
      for (const page of observedPages) {
        if (!nextSet.has(page)) {
          ro.unobserve(page)
          observedPages.delete(page)
        }
      }
      for (const page of currentPages) {
        if (!observedPages.has(page)) {
          ro.observe(page)
          observedPages.add(page)
        }
      }
    }
    syncObservedPages()

    const handleScroll = () => {
      isScrollingRef.current = true
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (overlay.style.visibility !== 'hidden') {
        overlay.style.visibility = 'hidden'
      }
      if (scrollTimerRef.current != null) {
        clearTimeout(scrollTimerRef.current)
      }
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null
        isScrollingRef.current = false
        if (pendingSyncRef.current) {
          pendingSyncRef.current = false
          syncObservedPages()
        }
        scheduleRefresh()
      }, SCROLL_DEBOUNCE_MS)
    }

    const handleWindowResize = () => {
      cachedBoxesRef.current = null
      scheduleRefresh()
    }

    // scroll 不冒泡但可捕获：在容器上捕获内部 .superdoc__sub-document 的滚动
    container.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    window.addEventListener('resize', handleWindowResize)
    // 仅观察页面或页面宿主节点的增删，避免光标/选区样式变化与输入文本编辑触发全页几何重算；
    // 页面高度变化交由 ResizeObserver 捕获并在单次 rAF 内合并读取。
    const mo = new MutationObserver((mutations) => {
      if (!mutationAffectsPages(mutations, overlay)) {
        return
      }
      if (isScrollingRef.current) {
        pendingSyncRef.current = true
        return
      }
      syncObservedPages()
      scheduleRefresh()
    })
    mo.observe(container, { childList: true, subtree: true })
    const handleLayoutUpdate = () => {
      cachedBoxesRef.current = null
      syncObservedPages()
      scheduleRefresh()
    }
    const presentation = superdoc ? resolvePresentationEditor(superdoc) : null
    presentation?.on?.('zoomChange', handleLayoutUpdate)
    presentation?.on?.('paginationUpdate', handleLayoutUpdate)
    return () => {
      ro.disconnect()
      observedPages.clear()
      observedHost = null
      cachedBoxesRef.current = null
      mo.disconnect()
      panelResizeObserver?.disconnect()
      container.removeEventListener('scroll', handleScroll, { capture: true })
      window.removeEventListener('resize', handleWindowResize)
      presentation?.off?.('zoomChange', handleLayoutUpdate)
      presentation?.off?.('paginationUpdate', handleLayoutUpdate)
      if (scrollTimerRef.current != null) {
        clearTimeout(scrollTimerRef.current)
        scrollTimerRef.current = null
      }
      isScrollingRef.current = false
      pendingSyncRef.current = false
      overlay.style.visibility = ''
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [active, ready, superdoc, scheduleRefresh])

  const toggle = useCallback(
    (upperIndex: number) => {
      if (!superdoc) return
      const presentation = resolvePresentationEditor(superdoc)
      if (!presentation?.setLayoutMode || !presentation.getLayoutOptions) return
      const virtualization = presentation.getLayoutOptions()?.virtualization
      if (!virtualization || typeof virtualization !== 'object') {
        // 没有 virtualization 配置就没有可安全改写的间距开关（间距会退回引擎常量）
        console.warn('[WordPageStitch] 实例缺少 virtualization 配置，无法调整页间距')
        return
      }
      const goStitch = !stitchedRef.current
      if (!originalRef.current) {
        // Preserve enabled exactly (including undefined) so the default semantics
        // are restored on split rather than being coerced to false.
        originalRef.current = {
          gap: typeof virtualization.gap === 'number' ? virtualization.gap : undefined,
          enabled: virtualization.enabled,
          hasGap: Object.prototype.hasOwnProperty.call(virtualization, 'gap'),
        }
      }

      // Cancel any in-flight scroll-anchoring settle from a previous toggle.
      if (settleRafRef.current != null) {
        cancelAnimationFrame(settleRafRef.current)
        settleRafRef.current = null
      }

      // 滚动锚定：记录被双击间隙上方页面相对滚动容器的位置，重排后校正
      const container = overlayRef.current?.parentElement
      const host = container?.querySelector<HTMLElement>('.presentation-editor__pages')
      const scrollEl = host ? resolveHostBoxes(host, container ?? null).scrollEl : null
      const anchorEl =
        host?.querySelector<HTMLElement>(`.superdoc-page[data-page-index="${upperIndex}"]`) ?? null
      const anchorDelta =
        anchorEl && scrollEl
          ? anchorEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top
          : null

      try {
        // 同模式调用会早退，往返 horizontal 是唯一公开的 painter 重建通道；
        // 重排由 rAF 合并成一次，中间的 horizontal 状态不会被绘制
        presentation.setLayoutMode('horizontal')
        // 离开 vertical 时引擎会以 {enabled:false} 重建 virtualization 对象，重取活引用
        const current = presentation.getLayoutOptions()?.virtualization ?? virtualization
        current.enabled = goStitch ? true : originalRef.current?.enabled
        current.gap = goStitch ? 0 : originalRef.current?.gap
        presentation.setLayoutMode('vertical', {
          restoreVirtualization: false,
          clearSuspendedVirtualization: true,
        })
      } catch (err) {
        // The virtualization object may already have been mutated; roll it back to
        // the pre-stitch values so the engine and UI state do not drift apart.
        try {
          const live = presentation.getLayoutOptions()?.virtualization
          if (live) {
            live.enabled = originalRef.current?.enabled
            live.gap = originalRef.current?.gap
          }
          presentation.setLayoutMode('vertical', {
            restoreVirtualization: false,
            clearSuspendedVirtualization: true,
          })
        } catch {
          // best-effort rollback
        }
        console.warn('[WordPageStitch] 切换页间距失败:', err)
        return
      }

      setStitched(goStitch)
      scheduleRefresh()
      showHint(t(goStitch ? 'wordLayout.whiteSpaceHidden' : 'wordLayout.whiteSpaceShown'))

      if (anchorDelta != null && scrollEl && host) {
        startScrollAnchorSettle({
          host,
          scrollEl,
          upperIndex,
          anchorDelta,
          scheduleRefresh,
          rafHandleRef: settleRafRef,
        })
      }
    },
    [superdoc, showHint, t, scheduleRefresh],
  )

  if (!active || !ready) return null

  const hint = t(stitched ? 'wordLayout.seamHint' : 'wordLayout.gapHint')
  return (
    <div
      ref={overlayRef}
      className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
      data-testid="word-page-stitch-overlay"
    >
      {bands.map((band) => (
        <div
          key={band.key}
          data-testid={stitched ? 'word-page-seam' : 'word-page-gap'}
          data-upper-page-index={band.upperIndex}
          role="separator"
          aria-label={hint}
          title={hint}
          className="group absolute"
          style={{
            top: band.top,
            left: band.left,
            width: band.width,
            height: band.height,
            pointerEvents: 'auto',
            cursor: stitched ? CURSOR_SPLIT : CURSOR_STITCH,
          }}
          // 单击吞掉，避免焦点/光标交给编辑器；双击触发拼接或拆分
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onDoubleClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            toggle(band.upperIndex)
          }}
        >
          {stitched && (
            <div className="absolute left-0 right-0 top-1/2 h-px -translate-y-1/2 bg-foreground/25 opacity-0 transition-opacity duration-150 group-hover:opacity-100" />
          )}
        </div>
      ))}
    </div>
  )
}
