import * as monaco from './monaco-core'
import { CODE_SCROLLBAR_THUMB_HEIGHT } from './code-editor-constants'

const IMMEDIATE_SCROLL_TYPE = 1 as monaco.editor.ScrollType

export function installFixedVerticalScrollbar(
  editor: monaco.editor.IStandaloneCodeEditor,
  host: HTMLElement,
): monaco.IDisposable {
  const editorRoot = editor.getDomNode()
  if (!editorRoot) return { dispose() {} }

  const track = document.createElement('div')
  const thumb = document.createElement('div')
  track.className = 'officeagentic-code-fixed-scrollbar'
  track.dataset.testid = 'code-fixed-scrollbar'
  track.setAttribute('role', 'presentation')
  track.setAttribute('aria-hidden', 'true')
  thumb.className = 'officeagentic-code-fixed-scrollbar-thumb'
  thumb.dataset.testid = 'code-fixed-scrollbar-thumb'
  track.appendChild(thumb)
  editorRoot.appendChild(track)

  let disposed = false
  let frame = 0
  let needsGeometryRefresh = true
  let cachedTrackHeight = 0
  let cachedHidden: boolean | null = null
  let cachedThumbHeight = -1
  let cachedThumbTop = -1
  let cachedNativeThumb: HTMLElement | null = null
  const hiddenNativeThumbs = new Set<HTMLElement>()

  const getMetrics = () => {
    const trackHeight = cachedTrackHeight
    const thumbHeight = Math.min(trackHeight, CODE_SCROLLBAR_THUMB_HEIGHT)
    const maxScrollTop = Math.max(0, editor.getScrollHeight() - editor.getLayoutInfo().height)
    return {
      maxScrollTop,
      thumbHeight,
      travel: Math.max(0, trackHeight - thumbHeight),
    }
  }

  const refreshGeometry = () => {
    if (cachedNativeThumb && !cachedNativeThumb.isConnected) {
      hiddenNativeThumbs.delete(cachedNativeThumb)
    }

    const verticalScrollbars = Array.from(
      editorRoot.querySelectorAll<HTMLElement>('.monaco-scrollable-element > .scrollbar.vertical'),
    )
    const nativeScrollbar = verticalScrollbars.reduce<HTMLElement | null>(
      (largest, candidate) => (!largest || candidate.clientHeight > largest.clientHeight ? candidate : largest),
      null,
    )
    const nativeThumb = nativeScrollbar?.querySelector<HTMLElement>(':scope > .slider') ?? null
    if (nativeThumb && !hiddenNativeThumbs.has(nativeThumb)) {
      nativeThumb.classList.add('officeagentic-code-native-scrollbar-thumb')
      hiddenNativeThumbs.add(nativeThumb)
    }
    cachedNativeThumb = nativeThumb

    const measuredTrackHeight = track.hidden ? editorRoot.clientHeight : track.clientHeight
    cachedTrackHeight = measuredTrackHeight > 0 ? measuredTrackHeight : track.clientHeight
    needsGeometryRefresh = false
  }

  const syncScrollPosition = () => {
    const { maxScrollTop, thumbHeight, travel } = getMetrics()
    const shouldHide = maxScrollTop <= 0 || cachedTrackHeight <= 0
    if (shouldHide !== cachedHidden) {
      track.hidden = shouldHide
      cachedHidden = shouldHide
    }
    if (thumbHeight !== cachedThumbHeight) {
      thumb.style.height = `${thumbHeight}px`
      cachedThumbHeight = thumbHeight
    }
    const ratio = maxScrollTop > 0 ? Math.min(1, Math.max(0, editor.getScrollTop() / maxScrollTop)) : 0
    const nextTop = ratio * travel
    if (nextTop !== cachedThumbTop) {
      thumb.style.transform = `translate3d(0, ${nextTop}px, 0)`
      cachedThumbTop = nextTop
    }
  }

  const sync = () => {
    frame = 0
    if (disposed) {
      return
    }
    if (needsGeometryRefresh || (cachedNativeThumb !== null && !cachedNativeThumb.isConnected)) {
      refreshGeometry()
    }
    syncScrollPosition()
  }

  const scheduleSync = () => {
    if (disposed || frame) {
      return
    }
    frame = requestAnimationFrame(sync)
  }

  const scheduleGeometryRefresh = () => {
    needsGeometryRefresh = true
    scheduleSync()
  }

  const setScrollRatio = (ratio: number) => {
    const { maxScrollTop } = getMetrics()
    editor.setScrollTop(Math.min(1, Math.max(0, ratio)) * maxScrollTop, IMMEDIATE_SCROLL_TYPE)
    scheduleSync()
  }

  const onTrackPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || event.target === thumb) return
    event.preventDefault()
    const rect = track.getBoundingClientRect()
    const physicalThumbHeight = thumb.getBoundingClientRect().height
    const travel = Math.max(0, rect.height - physicalThumbHeight)
    setScrollRatio(travel > 0 ? (event.clientY - rect.top - physicalThumbHeight / 2) / travel : 0)
  }

  const onThumbPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const startY = event.clientY
    const { maxScrollTop } = getMetrics()
    const startScrollTop = editor.getScrollTop()
    const physicalTravel = Math.max(
      0,
      track.getBoundingClientRect().height - thumb.getBoundingClientRect().height,
    )
    thumb.classList.add('active')
    thumb.setPointerCapture(event.pointerId)

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (physicalTravel <= 0) return
      editor.setScrollTop(
        startScrollTop + (moveEvent.clientY - startY) / physicalTravel * maxScrollTop,
        IMMEDIATE_SCROLL_TYPE,
      )
      scheduleSync()
    }
    const finishDrag = () => {
      thumb.classList.remove('active')
      thumb.removeEventListener('pointermove', onPointerMove)
      thumb.removeEventListener('pointerup', finishDrag)
      thumb.removeEventListener('pointercancel', finishDrag)
    }
    thumb.addEventListener('pointermove', onPointerMove)
    thumb.addEventListener('pointerup', finishDrag)
    thumb.addEventListener('pointercancel', finishDrag)
  }

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) return
    event.preventDefault()
    const lineHeight = editor.getOption(monaco.editor.EditorOption.lineHeight)
    const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? event.deltaY * lineHeight
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? event.deltaY * editor.getLayoutInfo().height
        : event.deltaY
    editor.setScrollTop(editor.getScrollTop() + delta, IMMEDIATE_SCROLL_TYPE)
    scheduleSync()
  }

  track.addEventListener('pointerdown', onTrackPointerDown)
  thumb.addEventListener('pointerdown', onThumbPointerDown)
  track.addEventListener('wheel', onWheel, { passive: false })
  const scrollDisposable = editor.onDidScrollChange(scheduleSync)
  const layoutDisposable = editor.onDidLayoutChange(scheduleGeometryRefresh)
  const contentDisposable = editor.onDidChangeModelContent(scheduleSync)
  const resizeObserver = new ResizeObserver(scheduleGeometryRefresh)
  resizeObserver.observe(editorRoot)
  const zoomObserver = typeof MutationObserver === 'function' ? new MutationObserver(scheduleGeometryRefresh) : null
  zoomObserver?.observe(host, { attributes: true, attributeFilter: ['data-code-zoom', 'style'] })
  scheduleGeometryRefresh()

  return {
    dispose() {
      disposed = true
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      scrollDisposable.dispose()
      layoutDisposable.dispose()
      contentDisposable.dispose()
      resizeObserver.disconnect()
      zoomObserver?.disconnect()
      track.removeEventListener('pointerdown', onTrackPointerDown)
      thumb.removeEventListener('pointerdown', onThumbPointerDown)
      track.removeEventListener('wheel', onWheel)
      hiddenNativeThumbs.forEach((element) => element.classList.remove('officeagentic-code-native-scrollbar-thumb'))
      hiddenNativeThumbs.clear()
      cachedNativeThumb = null
      cachedTrackHeight = 0
      cachedHidden = null
      cachedThumbHeight = -1
      cachedThumbTop = -1
      track.remove()
    },
  }
}
