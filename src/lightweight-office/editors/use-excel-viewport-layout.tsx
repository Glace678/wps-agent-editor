import { desktopApi } from '@/platform'
import { useEffect } from 'react'
import { flushSync } from 'react-dom'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Sheet } from '@fortune-sheet/core'
import { useTranslation } from '@/lib/i18n/runtime'
import { isImeComposing } from '@/lib/ime'
import { decorateExcelToolbarShortcuts } from '../utils/excel-toolbar-shortcuts'
import {
  createExcelLayoutSyncScheduler,
  createExcelZoomWheelCoalescer,
} from '../utils/excel-viewport-lifecycle'
import { registerDocumentZoomOverride, type DocumentZoomCommand } from '@/components/layout/modules/DocumentZoom'
import {
  WHEEL_ZOOM_GESTURE_IDLE_MS,
  accumulateWheelZoomDelta,
  consumeWheelZoomSteps,
  createWheelZoomGestureState,
  normalizeWheelZoomDelta,
} from '@/components/layout/modules/document-zoom-wheel'

interface ExcelViewportLayoutOptions {
  shellRef: React.RefObject<HTMLDivElement>
  sheets: Sheet[]|null
  workbookRef: React.MutableRefObject<(WorkbookInstance & {
    setToolbarWidth?: (width: number | null) => void
    syncViewportSize?: (forceRedraw?: boolean) => void
  }) | null>
  translationRef: React.MutableRefObject<ReturnType<typeof useTranslation>['t']>
  fontLibraryReady: boolean
  t: ReturnType<typeof useTranslation>['t']
}

export const EXCEL_TOOLBAR_POPUP_SELECTOR = '[data-excel-toolbar-popup="true"]'

function isActiveExcelToolbarPopup(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) {
    return false
  }
  return !element.hidden && element.style.display !== 'none'
}

export function shouldDeferExcelShellEscape(
  shell: ParentNode,
  event: Pick<KeyboardEvent, 'target'>,
): boolean {
  // Real modal dialogs (`.fortune-modal-container`) always take priority over
  // any toolbar popup marker so Escape closes the modal first.
  if (shell.querySelector('.fortune-modal-container .fortune-modal-dialog-icon-close')) {
    return false
  }
  const target = event.target
  if (target instanceof Element && isActiveExcelToolbarPopup(target.closest(EXCEL_TOOLBAR_POPUP_SELECTOR))) {
    return true
  }
  for (const popup of shell.querySelectorAll(EXCEL_TOOLBAR_POPUP_SELECTOR)) {
    if (isActiveExcelToolbarPopup(popup)) {
      return true
    }
  }
  return false
}

export function triggerFortuneZoom(shell: HTMLElement, command: DocumentZoomCommand): void {
  if (command === 'zoomIn' || command === 'zoomOut') {
    const buttons = shell.querySelectorAll<HTMLElement>(
      '.fortune-zoom-container > .fortune-zoom-button[role="button"]',
    )
    const button = command === 'zoomIn'
      ? buttons.item(buttons.length - 1)
      : buttons.item(0)
    button?.click()
    return
  }

  const findResetItem = () => Array.from(
    shell.querySelectorAll<HTMLElement>('.fortune-zoom-ratio-item'),
  ).find((item) => item.textContent?.trim() === '100%')

  let resetItem = findResetItem()
  if (!resetItem) {
    const ratioCurrent = shell.querySelector<HTMLElement>('.fortune-zoom-ratio-current')
    if (!ratioCurrent) return
    flushSync(() => {
      ratioCurrent.click()
    })
    resetItem = findResetItem()
  }
  if (resetItem) {
    flushSync(() => {
      resetItem!.click()
    })
  }
  if (shell.querySelector('.fortune-zoom-ratio-menu')) {
    flushSync(() => {
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
  }
}

export function useExcelViewportLayout({
    shellRef, sheets, workbookRef, translationRef, fontLibraryReady, t
}: ExcelViewportLayoutOptions) {
  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets) return

    // Fortune Sheet only observes window.resize. Coalesce container and toolbar
    // resizes (sidebar drag and collapse/expand animations) into one rAF batch
    // so React commits toolbar width and `syncViewportSize` together once per
    // frame without synchronous `flushSync` stalls on resize ticks.
    let pendingForceRedraw = false
    let toolbar: HTMLElement | null = null
    let lastToolbarWidth: number | null = null

    const syncViewportNow = (forceRedraw = false) => {
      const shouldForce = forceRedraw || pendingForceRedraw
      pendingForceRedraw = false
      const api = workbookRef.current
      if (api?.syncViewportSize) {
        api.syncViewportSize(shouldForce)
      } else {
        window.dispatchEvent(new Event('resize'))
      }
    }

    const resizeToolbar = () => {
      // Workbook's first render has no sheet/toolbar yet. Discover and observe
      // it once after its data-initialization effect rather than re-observing
      // every frame (which queues recursive ResizeObserver loop errors).
      if (!toolbar || !toolbar.isConnected) {
        const found = shell.querySelector<HTMLElement>('.fortune-toolbar')
        if (!found) return
        toolbar = found
        toolbarMountObserver.disconnect()
        toolbarResizeObserver.disconnect()
        toolbarResizeObserver.observe(toolbar)
      }
      const api = workbookRef.current
      if (!api?.setToolbarWidth) return
      const width = toolbar.clientWidth
      if (width <= 0 || width === lastToolbarWidth) return
      lastToolbarWidth = width
      api.setToolbarWidth(width)
    }

    const layoutSyncScheduler = createExcelLayoutSyncScheduler({
      resizeToolbar,
      syncViewport: () => syncViewportNow(false),
    })
    const scheduleToolbarResize = () => {
      layoutSyncScheduler.schedule({ toolbar: true })
    }
    const scheduleViewportSync = () => {
      layoutSyncScheduler.schedule({ viewport: true })
    }
    const toolbarResizeObserver = new ResizeObserver(() => {
      scheduleToolbarResize()
    })
    const toolbarMountObserver = new MutationObserver(scheduleToolbarResize)
    toolbarMountObserver.observe(shell, { childList: true, subtree: true })
    const handlePanelActivity = () => {
      layoutSyncScheduler.schedule({ toolbar: true, viewport: true })
    }
    const panelActivityObserver = new MutationObserver(handlePanelActivity)
    const panelLayout = shell.closest('[data-panel="document-editor"]')?.parentElement
      ?? shell.parentElement
    if (panelLayout) {
      panelActivityObserver.observe(panelLayout, {
        attributes: true,
        attributeFilter: ['data-panel-resizing', 'data-animating'],
        subtree: true,
      })
    }
    scheduleToolbarResize()

    const handleContainerResize = () => {
      layoutSyncScheduler.schedule({ toolbar: true, viewport: true })
    }
    const handleThemeChange = () => {
      pendingForceRedraw = true
      layoutSyncScheduler.schedule({ toolbar: true, viewport: true })
    }

    const resizeObserver = new ResizeObserver(handleContainerResize)
    resizeObserver.observe(shell)
    const themeObserver = new MutationObserver(handleThemeChange)
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    scheduleViewportSync()

    const getZoomStepButtons = () => shell.querySelectorAll<HTMLElement>(
      '.fortune-zoom-container > .fortune-zoom-button[role="button"]',
    )

    const zoomWheelCoalescer = createExcelZoomWheelCoalescer({
      getZoomButtons: getZoomStepButtons,
      leading: true,
    })

    let wheelZoomGesture = createWheelZoomGestureState()
    let wheelZoomIdleTimer: ReturnType<typeof setTimeout> | null = null

    const handleNativeZoomWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return

      const delta = normalizeWheelZoomDelta(event.deltaY, event.deltaMode)
      if (delta === 0) return

      const buttons = getZoomStepButtons()
      const button = delta < 0
        ? buttons.item(buttons.length - 1)
        : buttons.item(0)
      if (!button) return

      event.preventDefault()
      event.stopPropagation()

      wheelZoomGesture = accumulateWheelZoomDelta(wheelZoomGesture, delta)
      if (wheelZoomIdleTimer !== null) clearTimeout(wheelZoomIdleTimer)
      wheelZoomIdleTimer = setTimeout(() => {
        wheelZoomGesture = createWheelZoomGestureState()
        wheelZoomIdleTimer = null
      }, WHEEL_ZOOM_GESTURE_IDLE_MS)

      const { steps, remainder } = consumeWheelZoomSteps(wheelZoomGesture.accumulatedDelta)
      wheelZoomGesture = {
        accumulatedDelta: remainder,
        direction: remainder === 0 ? 0 : wheelZoomGesture.direction,
      }
      if (steps !== 0) {
        zoomWheelCoalescer.handleWheel({
          ctrlKey: true,
          metaKey: false,
          deltaY: steps,
          preventDefault: () => {},
          stopPropagation: () => {},
        })
      }
    }

    // 菜单缩放桥：in/out 点原生步进按钮；reset 直接应用 100% 并关闭下拉菜单（无论菜单是否已展开）。
    const disposeZoomBridge = registerDocumentZoomOverride({
      zoomIn: () => triggerFortuneZoom(shell, 'zoomIn'),
      zoomOut: () => triggerFortuneZoom(shell, 'zoomOut'),
      zoomReset: () => triggerFortuneZoom(shell, 'zoomReset'),
    })

    const focusWorksheet = () => {
      requestAnimationFrame(() => {
        shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
      })
    }

    let screenshotReturnFocus: HTMLElement | null = null

    const restoreScreenshotFocus = () => {
      requestAnimationFrame(() => {
        if (screenshotReturnFocus?.isConnected) {
          screenshotReturnFocus.focus({ preventScroll: true })
          screenshotReturnFocus = null
          return
        }
        shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
      })
    }

    const decorateCloseControl = (control: HTMLElement, label: string) => {
      control.dataset.fortuneCloseControl = 'true'
      control.setAttribute('role', 'button')
      control.setAttribute('aria-label', label)
      control.setAttribute('title', `${label} (Esc)`)
      control.tabIndex = 0
    }

    const updateScreenshotClipboardStatus = (
      dialog: HTMLElement,
      status: 'copying' | 'copied' | 'error',
      message: string,
    ) => {
      let statusNode = dialog.querySelector<HTMLElement>('.excel-screenshot-clipboard-status')
      if (!statusNode) {
        statusNode = document.createElement('div')
        statusNode.className = 'excel-screenshot-clipboard-status'
        statusNode.setAttribute('role', 'status')
        statusNode.setAttribute('aria-live', 'polite')
        statusNode.setAttribute('aria-atomic', 'true')
        dialog.querySelector('.fortune-modal-dialog-header')
          ?.insertAdjacentElement('afterend', statusNode)
      }
      if (statusNode.dataset.status !== status) statusNode.dataset.status = status
      if (statusNode.textContent !== message) statusNode.textContent = message
    }
    const copyScreenshotToClipboard = async (
      dialog: HTMLElement,
      previewImage: HTMLImageElement,
    ) => {
      if (previewImage.dataset.fortuneClipboardState) return
      previewImage.dataset.fortuneClipboardState = 'copying'
      dialog.dataset.fortuneClipboardStatus = 'copying'
      updateScreenshotClipboardStatus(
        dialog,
        'copying',
        translationRef.current('excelEditor.copyingScreenshot'),
      )

      try {
        const result = await desktopApi.documents.copyImageToClipboard(previewImage.src)
        if (!dialog.isConnected) return
        previewImage.dataset.fortuneClipboardState = 'copied'
        dialog.dataset.fortuneClipboardStatus = 'copied'
        dialog.dataset.clipboardImageWidth = String(result.width)
        dialog.dataset.clipboardImageHeight = String(result.height)
        updateScreenshotClipboardStatus(
          dialog,
          'copied',
          translationRef.current('excelEditor.screenshotCopied'),
        )
      } catch (error) {
        console.error('[ExcelEditor] 复制截图到剪贴板失败:', error)
        if (!dialog.isConnected) return
        previewImage.dataset.fortuneClipboardState = 'error'
        dialog.dataset.fortuneClipboardStatus = 'error'
        updateScreenshotClipboardStatus(
          dialog,
          'error',
          translationRef.current('excelEditor.screenshotCopyFailed'),
        )
      }
    }

    const decorateFortuneDialogs = () => {
      const translate = translationRef.current
      const searchDialog = shell.querySelector<HTMLElement>('#fortune-search-replace')
      if (searchDialog) {
        searchDialog.setAttribute('role', 'dialog')
        searchDialog.setAttribute('aria-label', translate('excelEditor.findReplace'))
        searchDialog.setAttribute('aria-modal', 'false')

        const searchClose = searchDialog.querySelector<HTMLElement>(
          '.icon-close.fortune-modal-dialog-icon-close',
        )
        if (searchClose) {
          decorateCloseControl(searchClose, translate('excelEditor.closeFindReplace'))
        }

        const searchCloseButton = searchDialog.querySelector<HTMLElement>('.close-button')
        if (searchCloseButton) {
          decorateCloseControl(searchCloseButton, translate('excelEditor.closeFindReplace'))
        }
      }

      shell.querySelectorAll<HTMLElement>('.fortune-modal-container .fortune-dialog').forEach((dialog) => {
        const previewImage = dialog.querySelector<HTMLImageElement>(
          '.fortune-dialog-box-content img',
        )
        const isScreenshotPreview = previewImage?.src.startsWith('data:image/png;base64,') ?? false
        const searchFormula = dialog.querySelector<HTMLElement>('#luckysheet-search-formula')
        const isSearchFormula = !isScreenshotPreview && !!searchFormula
        const header = dialog.querySelector<HTMLElement>('.fortune-modal-dialog-header')

        if (isScreenshotPreview) {
          dialog.dataset.fortuneDialogKind = 'screenshot-preview'
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'true')
          dialog.setAttribute('aria-label', translate('excelEditor.screenshotPreview'))
          if (header) {
            header.dataset.excelDialogTitle = translate('excelEditor.screenshotPreview')
          }

          if (previewImage) {
            const clipboardState = previewImage.dataset.fortuneClipboardState
            if (!clipboardState) {
              void copyScreenshotToClipboard(dialog, previewImage)
            } else if (clipboardState === 'copying') {
              updateScreenshotClipboardStatus(
                dialog,
                'copying',
                translate('excelEditor.copyingScreenshot'),
              )
            } else if (clipboardState === 'copied') {
              updateScreenshotClipboardStatus(
                dialog,
                'copied',
                translate('excelEditor.screenshotCopied'),
              )
            } else if (clipboardState === 'error') {
              updateScreenshotClipboardStatus(
                dialog,
                'error',
                translate('excelEditor.screenshotCopyFailed'),
              )
            }
          }
        } else if (isSearchFormula) {
          dialog.dataset.fortuneDialogKind = 'search-formula'
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'false')
          dialog.setAttribute('aria-label', translate('excelEditor.insertFunction'))
          if (header) {
            header.dataset.excelDialogTitle = translate('excelEditor.insertFunction')
          }
        } else {
          dialog.dataset.fortuneDialogKind = 'modal'
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'false')
          dialog.setAttribute('aria-label', translate('excelEditor.excelDialog'))
        }

        const closeControl = dialog.querySelector<HTMLElement>('.fortune-modal-dialog-icon-close')
        if (closeControl) {
          const isNewScreenshotPreview = isScreenshotPreview
            && closeControl.dataset.fortuneCloseControl !== 'true'
          decorateCloseControl(
            closeControl,
            isScreenshotPreview
              ? translate('excelEditor.closeScreenshotPreview')
              : translate('excelEditor.closeDialog'),
          )
          if (isNewScreenshotPreview) {
            screenshotReturnFocus = document.activeElement instanceof HTMLElement
              && shell.contains(document.activeElement)
              ? document.activeElement
              : null
            closeControl.focus({ preventScroll: true })
          }
        }
      })
    }

    const findTopmostCloseControl = () => {
      const modalClose = shell.querySelector<HTMLElement>(
        '.fortune-modal-container .fortune-modal-dialog-icon-close',
      )
      if (modalClose) return modalClose
      const searchClose = shell.querySelector<HTMLElement>(
        '#fortune-search-replace .icon-close, #fortune-search-replace .close-button',
      )
      if (searchClose) return searchClose
      const rangeClose = shell.querySelector<HTMLElement>('#range-dialog .button-close')
      if (rangeClose) return rangeClose
      return shell.querySelector<HTMLElement>('.fortune-link-modify-modal .button-default')
    }

    const handleDialogKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const screenshotClose = shell.querySelector<HTMLElement>(
        '[data-fortune-dialog-kind=screenshot-preview] .fortune-modal-dialog-icon-close',
      )
      if (event.key === 'Tab' && screenshotClose) {
        event.preventDefault()
        event.stopPropagation()
        screenshotClose.focus({ preventScroll: true })
        return
      }

      if (
        target instanceof HTMLElement
        && target.dataset.fortuneCloseControl === 'true'
        && (event.key === 'Enter' || event.key === ' ')
      ) {
        event.preventDefault()
        event.stopPropagation()
        target.click()
        return
      }

      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) {
        return
      }
      if (shouldDeferExcelShellEscape(shell, event)) {
        return
      }
      const closeControl = findTopmostCloseControl()
      if (!closeControl) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      closeControl.click()
    }

    const handleDialogClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return

      const clickedClose = target.closest<HTMLElement>('[data-fortune-close-control=true]')
      if (clickedClose && shell.contains(clickedClose)) {
        const isScreenshotPreview = clickedClose.closest<HTMLElement>('.fortune-dialog')
          ?.dataset.fortuneDialogKind === 'screenshot-preview'
        if (isScreenshotPreview) restoreScreenshotFocus()
        else focusWorksheet()
        return
      }

      if (!(target instanceof HTMLElement) || !target.matches('.fortune-modal-container')) return

      const dialog = target.querySelector<HTMLElement>('.fortune-dialog')
      if (dialog?.dataset.fortuneDialogKind !== 'screenshot-preview') return

      const closeControl = dialog.querySelector<HTMLElement>('.fortune-modal-dialog-icon-close')
      if (!closeControl) return
      closeControl.click()
    }

    // Dialogs are rare, but this observer also sees every sheet mutation. Filter
    // records so routine cell-edit / selection mutations never schedule a scan.
    let dialogFrame: number | null = null
    const scheduleDialogDecoration = () => {
      if (dialogFrame !== null) return
      dialogFrame = requestAnimationFrame(() => {
        dialogFrame = null
        decorateFortuneDialogs()
      })
    }
    const isDialogRelevantNode = (node: Node): boolean => {
      if (!(node instanceof Element)) return false
      return node.matches('.fortune-modal-container, .fortune-dialog, #fortune-search-replace, img')
        || Boolean(node.closest('.fortune-modal-container, .fortune-dialog, #fortune-search-replace'))
        || Boolean(node.querySelector('.fortune-modal-container, .fortune-dialog, #fortune-search-replace'))
    }
    const dialogObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.target instanceof Element && record.target.closest('.fortune-dialog, #fortune-search-replace')) {
            scheduleDialogDecoration()
            return
          }
          continue
        }
        if (
          record.target instanceof Element
          && record.target.closest('.fortune-modal-container, .fortune-dialog, #fortune-search-replace')
        ) {
          scheduleDialogDecoration()
          return
        }
        for (const added of record.addedNodes) {
          if (isDialogRelevantNode(added)) {
            scheduleDialogDecoration()
            return
          }
        }
      }
    })
    dialogObserver.observe(shell, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    })
    decorateFortuneDialogs()

    // Hover box under toolbar icons: 「撤销 (Ctrl+Z)�?�?name + shortcut in parentheses.
    // Re-run after Fortune/React remounts toolbar items (undo enable/disable, overflow, etc.).
    let toolbarShortcutTimer: number | null = null
    const scheduleToolbarShortcutDecoration = () => {
      if (toolbarShortcutTimer !== null) return
      toolbarShortcutTimer = window.setTimeout(() => {
        toolbarShortcutTimer = null
        decorateExcelToolbarShortcuts(shell)
      }, 0)
    }
    const isToolbarRelevantElement = (node: Node): boolean => {
      if (!(node instanceof Element)) return false
      return node.matches('.fortune-toolbar, .fortune-toolbar-more-container')
        || Boolean(node.closest('.fortune-toolbar, .fortune-toolbar-more-container'))
        || Boolean(node.querySelector('.fortune-toolbar, .fortune-toolbar-more-container'))
    }
    const toolbarShortcutObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (isToolbarRelevantElement(record.target)) {
          scheduleToolbarShortcutDecoration()
          return
        }
        for (const added of record.addedNodes) {
          if (isToolbarRelevantElement(added)) {
            scheduleToolbarShortcutDecoration()
            return
          }
        }
      }
    })
    toolbarShortcutObserver.observe(shell, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-tips', 'aria-label', 'class'],
    })
    decorateExcelToolbarShortcuts(shell)
    // Fortune paints the toolbar one frame later after Workbook mount.
    let toolbarShortcutRaf: number | null = null
    let toolbarShortcutLateA: number | null = null
    let toolbarShortcutLateB: number | null = null
    toolbarShortcutRaf = requestAnimationFrame(() => {
      toolbarShortcutRaf = null
      decorateExcelToolbarShortcuts(shell)
      toolbarShortcutLateA = window.setTimeout(() => {
        toolbarShortcutLateA = null
        decorateExcelToolbarShortcuts(shell)
      }, 50)
      toolbarShortcutLateB = window.setTimeout(() => {
        toolbarShortcutLateB = null
        decorateExcelToolbarShortcuts(shell)
      }, 200)
    })

    shell.addEventListener('wheel', handleNativeZoomWheel, {
      capture: true,
      passive: false,
    })
    shell.addEventListener('keydown', handleDialogKeyDown, true)
    shell.addEventListener('click', handleDialogClick, true)

    return () => {
      resizeObserver.disconnect()
      themeObserver.disconnect()
      toolbarResizeObserver.disconnect()
      toolbarMountObserver.disconnect()
      panelActivityObserver.disconnect()
      layoutSyncScheduler.cancel()
      zoomWheelCoalescer.cancel()
      dialogObserver.disconnect()
      if (dialogFrame !== null) cancelAnimationFrame(dialogFrame)
      toolbarShortcutObserver.disconnect()
      if (toolbarShortcutTimer !== null) window.clearTimeout(toolbarShortcutTimer)
      if (toolbarShortcutRaf !== null) cancelAnimationFrame(toolbarShortcutRaf)
      if (toolbarShortcutLateA !== null) window.clearTimeout(toolbarShortcutLateA)
      if (toolbarShortcutLateB !== null) window.clearTimeout(toolbarShortcutLateB)
      if (wheelZoomIdleTimer !== null) clearTimeout(wheelZoomIdleTimer)
      shell.removeEventListener('wheel', handleNativeZoomWheel, true)
      shell.removeEventListener('keydown', handleDialogKeyDown, true)
      shell.removeEventListener('click', handleDialogClick, true)
      disposeZoomBridge()
    }
    // fontLibraryReady gates the shell render (see live-resize effect above).
  }, [sheets, fontLibraryReady, t])
}
