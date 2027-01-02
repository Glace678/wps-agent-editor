const EXCEL_TOOLBAR_POPUP_SELECTOR = [
  '.fortune-toolbar-combo-popup',
  '.fortune-toolbar-more-container',
  '.toolbar-item-sub-menu',
  '.condition-format-sub-menu',
  '.fortune-border-select-menu',
  '.fortune-tooltip',
].join(',')

const EXCEL_TOOLBAR_MUTATION_SELECTOR = [
  EXCEL_TOOLBAR_POPUP_SELECTOR,
  '.fortune-toolbar',
  '.fortune-toobar-combo-container',
].join(',')

const EXCEL_TOOLBAR_NESTED_POPUP_SELECTOR = [
  '.toolbar-item-sub-menu',
  '.condition-format-sub-menu',
  '.fortune-border-select-menu',
].join(',')

const EXCEL_TOOLBAR_INTERACTIVE_SELECTOR = [
  EXCEL_TOOLBAR_POPUP_SELECTOR,
  '.fortune-toolbar',
  '.fortune-toolbar-button',
  '.fortune-toolbar-combo',
  '.fortune-toobar-combo-container',
].join(',')

const EXCEL_BORDER_OPTION_SELECTOR = '.fortune-border-select-option'
const EXCEL_BORDER_SUBMENU_SELECTOR = '.fortune-border-select-menu'
const EXCEL_BORDER_SCOPE_SELECTOR = '.fortune-toolbar-combo-popup, .fortune-border-select-menu'
const EXCEL_TOOLBAR_OPTION_SELECTOR = '.fortune-toolbar-select-option'
const EXCEL_BORDER_SUBMENU_CLOSE_DELAY_MS = 500

export const EXCEL_TOOLBAR_POPUP_EDGE_INSET = 8

type TrackedStyleProperty =
  | 'maxWidth'
  | 'minWidth'
  | 'width'
  | 'translate'
  | 'position'
  | 'right'
  | 'bottom'
  | 'left'
  | 'top'
  | 'zIndex'

function setStyleValue(
  style: CSSStyleDeclaration,
  property: TrackedStyleProperty,
  value: string,
) {
  if (style[property] !== value) style[property] = value
}

function readFiniteNumber(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isVisiblePopup(popup: HTMLElement): boolean {
  if (popup.style.display === 'none' || popup.style.visibility === 'hidden') {
    return false
  }
  if (popup.getClientRects().length === 0) {
    return false
  }
  const style = getComputedStyle(popup)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function getBorderOptionFromEventTarget(target: EventTarget | null): HTMLElement | null {
  if (
    !(target instanceof Element)
    || target.closest(EXCEL_BORDER_SUBMENU_SELECTOR)
  ) return null
  return target.closest<HTMLElement>(EXCEL_BORDER_OPTION_SELECTOR)
}

function getBorderCommandFromEventTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element) || target.closest(EXCEL_BORDER_SUBMENU_SELECTOR)) return null
  const command = target.closest<HTMLElement>(EXCEL_TOOLBAR_OPTION_SELECTOR)
  const popup = command?.closest<HTMLElement>('.fortune-toolbar-combo-popup')
  return popup?.querySelector(EXCEL_BORDER_OPTION_SELECTOR) ? command : null
}

function getDirectBorderSubmenu(option: HTMLElement): HTMLElement | null {
  return Array.from(option.children).find(
    (child): child is HTMLElement => (
      child instanceof HTMLElement && child.matches(EXCEL_BORDER_SUBMENU_SELECTOR)
    ),
  ) ?? null
}

function openBorderSubmenu(option: HTMLElement): HTMLElement | null {
  const submenu = getDirectBorderSubmenu(option)
  if (!submenu) return null

  option.parentElement
    ?.querySelectorAll<HTMLElement>(EXCEL_BORDER_SUBMENU_SELECTOR)
    .forEach((candidate) => {
      if (candidate !== submenu && candidate.style.display !== 'none') {
        candidate.style.display = 'none'
      }
    })

  if (submenu.style.display !== 'block') submenu.style.display = 'block'
  return submenu
}

/** Move flyout menus out of their scrollable parent list's clipping context. */
function placeNestedPopup(
  _shell: HTMLElement,
  popup: HTMLElement,
  shellRect: DOMRect,
  availableWidth: number,
): boolean {
  if (!popup.matches(EXCEL_TOOLBAR_NESTED_POPUP_SELECTOR)) return false

  const isBorderSubmenu = popup.matches(EXCEL_BORDER_SUBMENU_SELECTOR)
  const trigger = isBorderSubmenu
    ? popup.parentElement
    : popup.parentElement?.closest<HTMLElement>(
      '.fortune-toolbar-select-option, .condition-format-item',
    ) ?? popup.parentElement
  if (!(trigger instanceof HTMLElement)) return false

  // Read Phase: gather all layout metrics before mutating any inline style.
  const popupRect = popup.getBoundingClientRect()
  const triggerRect = trigger.getBoundingClientRect()
  const scrollWidth = popup.scrollWidth
  const alreadyEscaped = popup.dataset.excelPopupEscapedClip === 'true'
  const currentLeft = alreadyEscaped ? (readFiniteNumber(popup.style.left) ?? 0) : 0
  const currentTop = alreadyEscaped ? (readFiniteNumber(popup.style.top) ?? 0) : 0

  const anchorSide = isBorderSubmenu
    ? 'left'
    : popup.dataset.excelPopupAnchorSide
      || (popupRect.left < triggerRect.left ? 'left' : 'right')
  const anchorTopOffset = isBorderSubmenu
    ? '0'
    : popup.dataset.excelPopupAnchorTopOffset
      || String(popupRect.top - triggerRect.top)

  // Cap the (possibly wide) flyout to the available shell width so nested menus
  // cannot overflow the editor viewport; allow internal scrolling beyond that.
  const maxPopupWidth = availableWidth
  const popupWidth = Math.min(Math.max(popupRect.width, scrollWidth), maxPopupWidth)
  const leftBoundary = shellRect.left + EXCEL_TOOLBAR_POPUP_EDGE_INSET
  const rightBoundary = shellRect.right - EXCEL_TOOLBAR_POPUP_EDGE_INSET
  const topBoundary = shellRect.top + EXCEL_TOOLBAR_POPUP_EDGE_INSET
  const bottomBoundary = shellRect.bottom - EXCEL_TOOLBAR_POPUP_EDGE_INSET
  const naturalLeft = anchorSide === 'left'
    ? triggerRect.left - popupWidth
    : triggerRect.right
  const rightmostLeft = Math.max(leftBoundary, rightBoundary - popupWidth)
  const targetLeft = Math.min(Math.max(naturalLeft, leftBoundary), rightmostLeft)
  const topOffset = readFiniteNumber(anchorTopOffset) ?? 0
  const naturalTop = triggerRect.top + topOffset
  const bottommostTop = Math.max(topBoundary, bottomBoundary - popupRect.height)
  const targetTop = Math.min(Math.max(naturalTop, topBoundary), bottommostTop)
  const nextLeft = alreadyEscaped
    ? Math.round((currentLeft + targetLeft - popupRect.left) * 100) / 100
    : Math.round(targetLeft * 100) / 100
  const nextTop = alreadyEscaped
    ? Math.round((currentTop + targetTop - popupRect.top) * 100) / 100
    : Math.round(targetTop * 100) / 100

  // Write Phase: apply all dataset and inline style updates together.
  if (popup.dataset.excelPopupBoundary !== 'true') popup.dataset.excelPopupBoundary = 'true'
  const availableWidthCss = `${availableWidth}px`
  if (popup.style.getPropertyValue('--excel-popup-available-width') !== availableWidthCss) {
    popup.style.setProperty('--excel-popup-available-width', availableWidthCss)
  }
  if (popup.dataset.excelPopupAnchorSide !== anchorSide) {
    popup.dataset.excelPopupAnchorSide = anchorSide
  }
  if (popup.dataset.excelPopupAnchorTopOffset !== anchorTopOffset) {
    popup.dataset.excelPopupAnchorTopOffset = anchorTopOffset
  }
  setStyleValue(popup.style, 'maxWidth', `${maxPopupWidth}px`)
  setStyleValue(popup.style, 'translate', '')
  setStyleValue(popup.style, 'position', 'fixed')
  setStyleValue(popup.style, 'right', 'auto')
  setStyleValue(popup.style, 'bottom', 'auto')
  setStyleValue(popup.style, 'width', `${popupWidth}px`)
  setStyleValue(popup.style, 'left', `${nextLeft}px`)
  setStyleValue(popup.style, 'top', `${nextTop}px`)
  if (popup.dataset.excelPopupShiftX !== '0') popup.dataset.excelPopupShiftX = '0'
  if (popup.dataset.excelPopupEscapedClip !== 'true') popup.dataset.excelPopupEscapedClip = 'true'
  if (isBorderSubmenu) setStyleValue(popup.style, 'zIndex', '10001')
  return true
}

function fitVisiblePopupToShell(
  shell: HTMLElement,
  popup: HTMLElement,
  shellRect: DOMRect,
): void {
  const availableWidth = Math.max(
    1,
    Math.floor(shellRect.width - EXCEL_TOOLBAR_POPUP_EDGE_INSET * 2),
  )

  if (placeNestedPopup(shell, popup, shellRect, availableWidth)) return

  // Read Phase: measure popup geometry and natural maxWidth before any style writes.
  const preferredWidth = readFiniteNumber(popup.dataset.excelPopupPreferredWidth)
  let naturalMaxWidthStr = popup.dataset.excelPopupNaturalMaxWidth
  if (preferredWidth === null && !naturalMaxWidthStr) {
    const computedMaxWidth = getComputedStyle(popup).maxWidth
    const parsedNaturalMaxWidth = computedMaxWidth === 'none'
      ? null
      : readFiniteNumber(computedMaxWidth)
    naturalMaxWidthStr = parsedNaturalMaxWidth === null ? 'none' : String(parsedNaturalMaxWidth)
  }

  const previousShift = readFiniteNumber(popup.dataset.excelPopupShiftX) ?? 0
  const popupRect = popup.getBoundingClientRect()

  const width = preferredWidth !== null
    ? Math.min(preferredWidth, availableWidth)
    : null
  const naturalMaxWidth = preferredWidth === null
    ? readFiniteNumber(naturalMaxWidthStr)
    : null
  const maxWidth = preferredWidth === null
    ? (naturalMaxWidth === null ? availableWidth : Math.min(naturalMaxWidth, availableWidth))
    : null
  const effectiveWidth = width !== null
    ? width
    : Math.min(popupRect.width, maxWidth!)

  const naturalLeft = popupRect.left - previousShift
  const leftBoundary = shellRect.left + EXCEL_TOOLBAR_POPUP_EDGE_INSET
  const rightBoundary = shellRect.right - EXCEL_TOOLBAR_POPUP_EDGE_INSET
  const rightmostLeft = Math.max(leftBoundary, rightBoundary - effectiveWidth)
  const desiredLeft = Math.min(Math.max(naturalLeft, leftBoundary), rightmostLeft)
  const nextShift = Math.round((desiredLeft - naturalLeft) * 100) / 100
  const translate = Math.abs(nextShift) < 0.01 ? '' : `${nextShift}px 0px`

  // Write Phase: commit all dataset and style mutations without triggering reflow reads.
  if (popup.dataset.excelPopupBoundary !== 'true') popup.dataset.excelPopupBoundary = 'true'
  const availableWidthCss = `${availableWidth}px`
  if (popup.style.getPropertyValue('--excel-popup-available-width') !== availableWidthCss) {
    popup.style.setProperty('--excel-popup-available-width', availableWidthCss)
  }

  if (width !== null) {
    const widthCss = `${width}px`
    setStyleValue(popup.style, 'minWidth', widthCss)
    setStyleValue(popup.style, 'width', widthCss)
    setStyleValue(popup.style, 'maxWidth', widthCss)
    const widthStr = String(width)
    if (popup.dataset.excelPickerContentWidth !== widthStr) {
      popup.dataset.excelPickerContentWidth = widthStr
    }
  } else {
    if (popup.dataset.excelPopupNaturalMaxWidth !== naturalMaxWidthStr) {
      popup.dataset.excelPopupNaturalMaxWidth = naturalMaxWidthStr!
    }
    setStyleValue(popup.style, 'maxWidth', `${maxWidth!}px`)
  }

  setStyleValue(popup.style, 'translate', translate)
  const nextShiftStr = String(nextShift)
  if (popup.dataset.excelPopupShiftX !== nextShiftStr) {
    popup.dataset.excelPopupShiftX = nextShiftStr
  }
}

/**
 * Keep a Fortune toolbar surface inside the current Excel editor viewport.
 * Fortune normally compares combo popups with window.innerWidth, which ignores
 * the space occupied by the resizable Agent sidebar.
 */
export function fitExcelToolbarPopupToShell(
  shell: HTMLElement,
  popup: HTMLElement,
  premeasuredShellRect?: DOMRect,
): void {
  if (!shell.contains(popup) || !isVisiblePopup(popup)) return
  const shellRect = premeasuredShellRect ?? shell.getBoundingClientRect()
  fitVisiblePopupToShell(shell, popup, shellRect)
}

/**
 * Refit open toolbar popups when they mount, reveal a submenu, or when the
 * document viewport changes because either sidebar is resized.
 */
export function attachExcelToolbarPopupBoundary(shell: HTMLElement): () => void {
  let frame: number | null = null
  let pendingFullScan = false
  const pendingTargets = new Set<HTMLElement>()
  const borderSubmenuCloseTimers = new Map<HTMLElement, number>()
  let pointerX = Number.NaN
  let pointerY = Number.NaN
  let previousPointerX = Number.NaN
  let activeBorderOption: HTMLElement | null = null
  let pointerMoveAttached = false

  // Fortune reuses popup DOM nodes. We mutate inline styles / datasets to escape
  // clipping; snapshot them on first touch so cleanup can restore the original
  // state (otherwise the next menu opens with stale fixed positioning).
  const POPUP_DATASET_KEYS = [
    'excelPopupBoundary',
    'excelPopupShiftX',
    'excelPopupEscapedClip',
    'excelPopupAnchorSide',
    'excelPopupAnchorTopOffset',
    'excelPopupNaturalMaxWidth',
    'excelPickerContentWidth',
  ] as const
  interface PopupSnapshot {
    cssText: string
    datasets: Partial<Record<(typeof POPUP_DATASET_KEYS)[number], string | undefined>>
  }
  const touchedPopups = new Map<HTMLElement, PopupSnapshot>()

  const trackPopup = (popup: HTMLElement) => {
    if (touchedPopups.has(popup)) return
    const datasets: PopupSnapshot['datasets'] = {}
    for (const key of POPUP_DATASET_KEYS) datasets[key] = popup.dataset[key]
    touchedPopups.set(popup, { cssText: popup.style.cssText, datasets })
  }

  const restoreTouchedPopups = () => {
    for (const [popup, snapshot] of touchedPopups) {
      popup.style.cssText = snapshot.cssText
      for (const key of POPUP_DATASET_KEYS) {
        const original = snapshot.datasets[key]
        if (original === undefined) delete popup.dataset[key]
        else popup.dataset[key] = original
      }
    }
    touchedPopups.clear()
  }

  const fitOpenPopups = () => {
    frame = null
    const fullScan = pendingFullScan
    const targets = fullScan
      ? Array.from(shell.querySelectorAll<HTMLElement>(EXCEL_TOOLBAR_POPUP_SELECTOR))
      : Array.from(pendingTargets)
    pendingFullScan = false
    pendingTargets.clear()

    for (const popup of touchedPopups.keys()) {
      if (!popup.isConnected) touchedPopups.delete(popup)
    }

    let shellRect: DOMRect | null = null
    let didMutate = false
    for (const popup of targets) {
      if (!shell.contains(popup) || !isVisiblePopup(popup)) continue
      if (shellRect === null) {
        shellRect = shell.getBoundingClientRect()
      }
      trackPopup(popup)
      fitVisiblePopupToShell(shell, popup, shellRect)
      didMutate = true
    }

    if (didMutate) {
      // Discard MutationObserver records produced by our own style/dataset writes.
      popupObserver.takeRecords()
    }
  }

  const scheduleFit = (hint?: HTMLElement | null) => {
    if (hint instanceof HTMLElement) {
      if (!pendingFullScan) pendingTargets.add(hint)
    } else {
      pendingFullScan = true
      pendingTargets.clear()
    }
    if (frame !== null) return
    frame = requestAnimationFrame(fitOpenPopups)
  }

  const syncBorderPointerTracking = () => {
    const shouldTrack = activeBorderOption !== null || borderSubmenuCloseTimers.size > 0
    if (shouldTrack && !pointerMoveAttached) {
      pointerMoveAttached = true
      window.addEventListener('pointermove', handlePointerMove, true)
    } else if (!shouldTrack && pointerMoveAttached) {
      pointerMoveAttached = false
      window.removeEventListener('pointermove', handlePointerMove, true)
      pointerX = Number.NaN
      pointerY = Number.NaN
      previousPointerX = Number.NaN
    }
  }

  const cancelBorderSubmenuClose = (option?: HTMLElement) => {
    if (option) {
      const timer = borderSubmenuCloseTimers.get(option)
      if (timer !== undefined) window.clearTimeout(timer)
      borderSubmenuCloseTimers.delete(option)
      syncBorderPointerTracking()
      return
    }
    borderSubmenuCloseTimers.forEach((timer) => window.clearTimeout(timer))
    borderSubmenuCloseTimers.clear()
    syncBorderPointerTracking()
  }

  const closeBorderSubmenu = (option: HTMLElement) => {
    const submenu = getDirectBorderSubmenu(option)
    if (submenu && submenu.style.display !== 'none') submenu.style.display = 'none'
    if (activeBorderOption === option) {
      activeBorderOption = null
      syncBorderPointerTracking()
    }
  }

  const closeBorderSubmenus = (except?: HTMLElement) => {
    shell.querySelectorAll<HTMLElement>(EXCEL_BORDER_OPTION_SELECTOR).forEach((option) => {
      if (option === except) return
      cancelBorderSubmenuClose(option)
      closeBorderSubmenu(option)
    })
  }

  const isPointerInsideBorderRegion = (option: HTMLElement): boolean => {
    const submenu = getDirectBorderSubmenu(option)
    if (!submenu || !isVisiblePopup(submenu)) return false

    const hit = Number.isFinite(pointerX) && Number.isFinite(pointerY)
      ? document.elementFromPoint(pointerX, pointerY)
      : null
    if (hit && (option.contains(hit) || submenu.contains(hit))) return true

    return [option.getBoundingClientRect(), submenu.getBoundingClientRect()].some((rect) => (
      pointerX >= rect.left
      && pointerX <= rect.right
      && pointerY >= rect.top
      && pointerY <= rect.bottom
    ))
  }

  const scheduleBorderSubmenuClose = (option: HTMLElement) => {
    cancelBorderSubmenuClose(option)
    const timer = window.setTimeout(() => {
      borderSubmenuCloseTimers.delete(option)
      if (!isPointerInsideBorderRegion(option)) closeBorderSubmenu(option)
      syncBorderPointerTracking()
    }, EXCEL_BORDER_SUBMENU_CLOSE_DELAY_MS)
    borderSubmenuCloseTimers.set(option, timer)
    syncBorderPointerTracking()
  }

  const isMovingTowardActiveSubmenu = (event: MouseEvent): boolean => {
    const option = activeBorderOption
    const submenu = option ? getDirectBorderSubmenu(option) : null
    if (!option || !submenu || !isVisiblePopup(submenu)) return false
    if (!Number.isFinite(pointerX) || !Number.isFinite(pointerY)) return false

    const optionRect = option.getBoundingClientRect()
    const submenuRect = submenu.getBoundingClientRect()
    const directionOriginX = (
      Math.abs(event.clientX - pointerX) < 0.01
      && Number.isFinite(previousPointerX)
    ) ? previousPointerX : pointerX
    const movingHorizontallyToward = submenuRect.right <= optionRect.left
      ? event.clientX < directionOriginX
      : event.clientX > directionOriginX
    return movingHorizontallyToward
      && event.clientY >= submenuRect.top - EXCEL_TOOLBAR_POPUP_EDGE_INSET
      && event.clientY <= submenuRect.bottom + EXCEL_TOOLBAR_POPUP_EDGE_INSET
  }

  // Fortune queries below event.target, which is commonly the inner label,
  // preview, or chevron. Delegate from the shell so the entire row works.
  const handleBorderSubmenuOpen = (event: MouseEvent) => {
    if (
      !(event.target instanceof Element)
      || !event.target.closest(EXCEL_BORDER_SCOPE_SELECTOR)
    ) {
      return
    }
    if (event.target.closest(EXCEL_BORDER_SUBMENU_SELECTOR)) {
      const submenu = event.target.closest<HTMLElement>(EXCEL_BORDER_SUBMENU_SELECTOR)
      const option = submenu?.parentElement?.closest<HTMLElement>(EXCEL_BORDER_OPTION_SELECTOR)
      if (option) {
        cancelBorderSubmenuClose(option)
      }
      return
    }
    const option = getBorderOptionFromEventTarget(event.target)
    if (
      event.type !== 'click'
      && option
      && activeBorderOption
      && option !== activeBorderOption
      && isMovingTowardActiveSubmenu(event)
    ) {
      event.stopImmediatePropagation()
      cancelBorderSubmenuClose(activeBorderOption)
      return
    }
    if (option && shell.contains(option)) {
      const openedSubmenu = openBorderSubmenu(option)
      if (openedSubmenu) {
        activeBorderOption = option
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
          previousPointerX = Number.isFinite(pointerX) ? pointerX : event.clientX
          pointerX = event.clientX
          pointerY = event.clientY
        }
        cancelBorderSubmenuClose(option)
        closeBorderSubmenus(option)
        syncBorderPointerTracking()
        scheduleFit(openedSubmenu)
        return
      }
    }

    // A regular border command (for example, diagonal border) is an explicit
    // destination, so an open color/style flyout should not linger there.
    const command = getBorderCommandFromEventTarget(event.target)
    if (!command || !shell.contains(command)) return
    if (
      event.type !== 'click'
      && activeBorderOption
      && isMovingTowardActiveSubmenu(event)
    ) {
      event.stopImmediatePropagation()
      cancelBorderSubmenuClose(activeBorderOption)
      return
    }
    cancelBorderSubmenuClose()
    closeBorderSubmenus()
  }

  // Fortune treats the fixed-position flyout as outside its trigger row and
  // hides both border submenus while the pointer crosses the gap to the flyout.
  const handleBorderSubmenuMouseOut = (event: MouseEvent) => {
    if (!activeBorderOption || !(event.target instanceof Element)) return
    const option = event.target.closest<HTMLElement>(EXCEL_BORDER_OPTION_SELECTOR)
    if (!option || !shell.contains(option)) return
    const activeOption = activeBorderOption
    const activeSubmenu = activeOption ? getDirectBorderSubmenu(activeOption) : null
    if (!activeOption || !activeSubmenu || !isVisiblePopup(activeSubmenu)) return

    // Fortune's mouseleave handler hides both flyouts, including when the
    // pointer only crosses the inactive sibling row on its way to the active
    // fixed-position submenu. Own every border-row leave while a flyout is
    // active, then close only that flyout through its per-option timer.
    event.stopImmediatePropagation()
    if (
      event.relatedTarget instanceof Node
      && (activeOption.contains(event.relatedTarget) || activeSubmenu.contains(event.relatedTarget))
    ) {
      cancelBorderSubmenuClose(activeOption)
      return
    }
    if (isMovingTowardActiveSubmenu(event)) {
      cancelBorderSubmenuClose(activeOption)
      return
    }
    scheduleBorderSubmenuClose(activeOption)
  }

  const handlePointerMove = (event: PointerEvent) => {
    if (activeBorderOption) {
      const activeSubmenu = getDirectBorderSubmenu(activeBorderOption)
      if (!activeBorderOption.isConnected || !activeSubmenu || !isVisiblePopup(activeSubmenu)) {
        const staleOption = activeBorderOption
        activeBorderOption = null
        cancelBorderSubmenuClose(staleOption)
        return
      }
    }
    if (event.clientX !== pointerX || event.clientY !== pointerY) {
      previousPointerX = pointerX
    }
    pointerX = event.clientX
    pointerY = event.clientY
    if (!(event.target instanceof Element)) return
    const submenu = event.target.closest<HTMLElement>(EXCEL_BORDER_SUBMENU_SELECTOR)
    const option = submenu?.parentElement?.closest<HTMLElement>(EXCEL_BORDER_OPTION_SELECTOR)
      ?? event.target.closest<HTMLElement>(EXCEL_BORDER_OPTION_SELECTOR)
    if (option && shell.contains(option)) {
      cancelBorderSubmenuClose(option)
    }
  }

  const handleScopedClick = (event: MouseEvent) => {
    if (event.target instanceof Element && event.target.closest(EXCEL_TOOLBAR_INTERACTIVE_SELECTOR)) {
      scheduleFit(null)
    }
  }

  const handleScopedPointerOver = (event: PointerEvent) => {
    if (!(event.target instanceof Element)) return
    const control = event.target.closest<HTMLElement>(EXCEL_TOOLBAR_INTERACTIVE_SELECTOR)
    if (!control) return

    const tooltip = control.querySelector<HTMLElement>(':scope > .fortune-tooltip')
    if (tooltip) {
      scheduleFit(tooltip)
    }
    if (control.matches(EXCEL_TOOLBAR_POPUP_SELECTOR)) {
      scheduleFit(control)
      control
        .querySelectorAll<HTMLElement>(EXCEL_TOOLBAR_NESTED_POPUP_SELECTOR)
        .forEach((nested) => scheduleFit(nested))
    }
  }

  const handleWindowResize = () => {
    scheduleFit(null)
  }

  const collectMutatedPopups = (records: MutationRecord[]): Set<HTMLElement> | null => {
    const popups = new Set<HTMLElement>()
    for (const record of records) {
      if (record.type === 'childList') {
        for (const added of record.addedNodes) {
          if (
            added instanceof Element
            && (
              added.matches(EXCEL_TOOLBAR_POPUP_SELECTOR)
              || Boolean(added.querySelector(EXCEL_TOOLBAR_POPUP_SELECTOR))
            )
          ) {
            return null
          }
        }
      }
      if (record.target instanceof Element) {
        const popup = record.target.closest<HTMLElement>(EXCEL_TOOLBAR_POPUP_SELECTOR)
        if (popup) {
          popups.add(popup)
          continue
        }
        if (record.target.matches(EXCEL_TOOLBAR_MUTATION_SELECTOR)) {
          return null
        }
      }
    }
    return popups
  }

  const popupObserver = new MutationObserver((records) => {
    if (activeBorderOption) {
      const activeSubmenu = getDirectBorderSubmenu(activeBorderOption)
      if (!activeBorderOption.isConnected || !activeSubmenu || !isVisiblePopup(activeSubmenu)) {
        const staleOption = activeBorderOption
        activeBorderOption = null
        cancelBorderSubmenuClose(staleOption)
      }
    }
    const affected = collectMutatedPopups(records)
    if (affected === null) {
      scheduleFit(null)
    } else if (affected.size > 0) {
      affected.forEach((popup) => scheduleFit(popup))
    }
  })
  popupObserver.observe(shell, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style'],
  })

  const shellResizeObserver = new ResizeObserver(handleWindowResize)
  shellResizeObserver.observe(shell)
  shell.addEventListener('click', handleScopedClick, true)
  shell.addEventListener('click', handleBorderSubmenuOpen, true)
  shell.addEventListener('mouseover', handleBorderSubmenuOpen, true)
  shell.addEventListener('mouseout', handleBorderSubmenuMouseOut, true)
  shell.addEventListener('pointerover', handleScopedPointerOver, true)
  window.addEventListener('resize', handleWindowResize)
  scheduleFit(null)

  return () => {
    popupObserver.disconnect()
    shellResizeObserver.disconnect()
    shell.removeEventListener('click', handleScopedClick, true)
    shell.removeEventListener('click', handleBorderSubmenuOpen, true)
    shell.removeEventListener('mouseover', handleBorderSubmenuOpen, true)
    shell.removeEventListener('mouseout', handleBorderSubmenuMouseOut, true)
    shell.removeEventListener('pointerover', handleScopedPointerOver, true)
    window.removeEventListener('resize', handleWindowResize)
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    pendingFullScan = false
    pendingTargets.clear()
    activeBorderOption = null
    cancelBorderSubmenuClose()
    syncBorderPointerTracking()
    restoreTouchedPopups()
  }
}
