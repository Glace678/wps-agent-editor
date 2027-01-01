import { desktopApi } from '@/platform'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useTranslation } from '@/lib/i18n/runtime'
import type { TranslationKey } from '@/lib/i18n/types'
import { cn } from '@/lib/utils'
import { AGENT_COLLABORATION_ENABLED } from '@/lib/agent-collaboration'
import { isEditable } from '@/lib/clipboard-paste'
import { invokeOfficeAction } from '@/lib/office-shortcuts'
import { documentBridge } from '@/lightweight-office/agent/document-bridge'
import { usePanelStore } from '@/stores/panel.store'
import type { AppMenuAction } from '@/types/app-menu'
import { shortcutLabel } from '@/lib/menu-shortcut-label'

type AppMenuTop = 'file' | 'edit' | 'view' | 'agent' | 'help'
type AppMenuEntryAction = AppMenuAction | 'save-as'
type AppMenuEntry = 'separator' | readonly [AppMenuEntryAction, TranslationKey, string?]

// Shortcut hints go through shortcutLabel (platform-aware; wps_10 C1). The
// zoom-in hint is '=' because that is the physical key on standard layouts.
const menus: ReadonlyArray<{ top: AppMenuTop; label: TranslationKey; items: readonly AppMenuEntry[] }> = [
  { top: 'file', label: 'menu.file', items: [
    ['open-file', 'menu.openFile', shortcutLabel('Ctrl', 'O')],
    ['open-folder', 'menu.openFolder', shortcutLabel('Ctrl', 'Shift', 'O')],
    'separator',
    ['save', 'menu.save', shortcutLabel('Ctrl', 'S')],
    ['save-as', 'notepad.saveAs', shortcutLabel('Ctrl', 'Shift', 'S')],
    ['print', 'menu.print', shortcutLabel('Ctrl', 'P')],
    'separator',
    ['quit', 'menu.quit', shortcutLabel('Alt', 'F4')],
  ] },
  { top: 'edit', label: 'menu.edit', items: [
    ['undo', 'menu.undo', shortcutLabel('Ctrl', 'Z')],
    ['redo', 'menu.redo', shortcutLabel('Ctrl', 'Y')],
    'separator',
    ['cut', 'menu.cut', shortcutLabel('Ctrl', 'X')],
    ['copy', 'menu.copy', shortcutLabel('Ctrl', 'C')],
    ['paste', 'menu.paste', shortcutLabel('Ctrl', 'V')],
    'separator',
    ['select-all', 'menu.selectAll', shortcutLabel('Ctrl', 'A')],
  ] },
  { top: 'view', label: 'menu.view', items: [
    ['reload', 'menu.reload', shortcutLabel('Ctrl', 'R')],
    ['force-reload', 'menu.forceReload', shortcutLabel('Ctrl', 'Alt', 'R')],
    ...(import.meta.env?.DEV
      ? [[
        'toggle-dev-tools',
        'menu.toggleDevTools',
        shortcutLabel('Ctrl', 'Shift', 'I'),
      ] as const, 'separator' as const]
      : []),
    ['reset-zoom', 'menu.resetZoom', shortcutLabel('Ctrl', '0')],
    ['zoom-in', 'menu.zoomIn', shortcutLabel('Ctrl', '=')],
    ['zoom-out', 'menu.zoomOut', shortcutLabel('Ctrl', '-')],
    'separator', ['open-terminal', 'bottomPanel.terminal'],
    'separator', ['toggle-fullscreen', 'menu.toggleFullscreen', shortcutLabel('F11')],
  ] },
  { top: 'agent', label: 'menu.agent', items: [
    ['new-agent', 'menu.newAgent'],
    ...(AGENT_COLLABORATION_ENABLED
      ? [[
        'run-multi-agent',
        'menu.runMultiAgent',
        shortcutLabel('Ctrl', 'Shift', 'A'),
      ] as const]
      : []),
  ] },
  { top: 'help', label: 'menu.help', items: [['show-about', 'menu.aboutTitle']] },
]

const WORD_VIEWING_DISABLED_EDIT_ACTIONS = new Set<AppMenuEntryAction>([
  'undo',
  'redo',
  'cut',
  'paste',
])

function isMenuElement(target: EventTarget | null): boolean {
  return target instanceof Element
    && Boolean(
      target.closest('[role="menubar"], [role="menu"], [role="menuitem"], [data-radix-popper-content-wrapper]'),
    )
}

function isExternalEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || !target.isConnected) return false
  if (isMenuElement(target)) return false
  if (!isEditable(target)) return false
  if (target.closest('.word-document-layout') && !target.closest('input, textarea, select, [data-shortcut-recorder]')) {
    return false
  }
  return true
}

function preservesInlineFocus(top: AppMenuTop): boolean {
  return top === 'edit'
}

function getInlineFocusReturnTarget(
  active: Element | null,
  lastNonMenuFocus: Element | null,
): HTMLElement | null {
  const candidate = active && !isMenuElement(active) ? active : lastNonMenuFocus
  if (!(candidate instanceof HTMLElement) || !candidate.isConnected) {
    return null
  }
  if (isMenuElement(candidate)) {
    return null
  }
  if (!candidate.closest('[data-presentation-inline-edit]') || !isEditable(candidate)) {
    return null
  }
  return candidate
}

const contentClass = 'z-[10000] min-w-[210px] rounded-xl border border-border bg-popover p-1.5 text-[13px] text-popover-foreground shadow-lg'
const itemClass = 'flex h-7 cursor-default select-none items-center gap-3 rounded-md px-2.5 outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50'
const triggerClass = 'flex h-7 min-w-10 shrink-0 items-center justify-center rounded-md px-2.5 text-[13px] leading-none outline-none hover:bg-accent focus-visible:bg-accent data-[state=open]:bg-accent text-foreground'

export function AppMenuBar({ className }: { className?: string }) {
  const { language, t } = useTranslation()
  const direction = language === 'ar' ? 'rtl' : 'ltr'
  const [openMenu, setOpenMenu] = useState<AppMenuTop | null>(null)
  const isWordViewingMode = useSyncExternalStore(
    documentBridge.subscribeWordDocumentMode,
    documentBridge.isWordViewingMode,
    () => false,
  )
  const openMenuRef = useRef<AppMenuTop | null>(null)
  const hoverOpenedMenuRef = useRef<AppMenuTop | null>(null)
  const triggerPointerDownRef = useRef<{ top: AppMenuTop; wasOpen: boolean } | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const triggerRefs = useRef<Partial<Record<AppMenuTop, HTMLButtonElement | null>>>({})
  const restoreFocusTopRef = useRef<AppMenuTop | null>(null)
  const lastNonMenuFocusRef = useRef<Element | null>(null)
  const preservedInlineFocusRef = useRef<HTMLElement | null>(null)

  const clearCloseTimer = () => {
    if (closeTimerRef.current === null) return
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }
  const setMenu = (top: AppMenuTop | null) => {
    clearCloseTimer()
    if (top === null) {
      hoverOpenedMenuRef.current = null
    } else {
      restoreFocusTopRef.current = null
      if (openMenuRef.current === null && preservesInlineFocus(top)) {
        const active = typeof document !== 'undefined' ? document.activeElement : null
        preservedInlineFocusRef.current = getInlineFocusReturnTarget(active, lastNonMenuFocusRef.current)
      } else if (openMenuRef.current !== top) {
        preservedInlineFocusRef.current = null
      }
    }
    openMenuRef.current = top
    setOpenMenu(top)
  }
  useEffect(() => () => clearCloseTimer(), [])
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element)) return
      if (isMenuElement(event.target)) return
      lastNonMenuFocusRef.current = event.target
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return
      if (isMenuElement(event.target)) return
      lastNonMenuFocusRef.current = event.target
    }
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [])

  const isMenuActionDisabled = (top: AppMenuTop, action: AppMenuEntryAction): boolean => {
    if (top !== 'edit' || !isWordViewingMode || !WORD_VIEWING_DISABLED_EDIT_ACTIONS.has(action)) {
      return false
    }
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const focusTarget = activeEl && !isMenuElement(activeEl) ? activeEl : lastNonMenuFocusRef.current
    return !isExternalEditableElement(focusTarget)
  }

  if (desktopApi.app.platform === 'darwin') return null

  const handleOpenChange = (top: AppMenuTop, open: boolean) => {
    if (open) return setMenu(top)
    clearCloseTimer()
    // A prior root closes as the pointer enters its sibling. Let the sibling win.
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      if (openMenuRef.current === top) setMenu(null)
    }, 0)
  }
  const handlePointerEnter = (top: AppMenuTop) => {
    if (openMenuRef.current !== null && openMenuRef.current !== top) {
      hoverOpenedMenuRef.current = top
      setMenu(top)
    }
  }
  const handleTriggerPointerDown = (
    top: AppMenuTop,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (event.button === 0 && !event.ctrlKey) {
      triggerPointerDownRef.current = {
        top,
        // Moving across an open menubar opens the sibling on hover. The first
        // click on that sibling must keep it open instead of toggling it shut.
        wasOpen: event.currentTarget.dataset.state === 'open'
          && hoverOpenedMenuRef.current !== top,
      }
      // Radix toggles on pointerdown. WebView2 can drop that internal toggle while
      // still delivering click, so keep click as the single cross-runtime path.
      event.preventDefault()
    }
  }
  const handleTriggerClick = (
    top: AppMenuTop,
    event: ReactMouseEvent<HTMLButtonElement>,
  ) => {
    if (event.button !== 0 || event.ctrlKey) return
    const pointerDown = triggerPointerDownRef.current
    triggerPointerDownRef.current = null
    const wasOpen = pointerDown?.top === top
      ? pointerDown.wasOpen
      : openMenuRef.current === top
    hoverOpenedMenuRef.current = null
    setMenu(wasOpen ? null : top)
  }
  const handleAction = (action: AppMenuEntryAction) => {
    preservedInlineFocusRef.current = null
    setMenu(null)
    if (action === 'save-as') {
      invokeOfficeAction('saveAs', { source: 'menu' })
      return
    }
    if (action === 'open-terminal') {
      usePanelStore.getState().openTab('terminal')
      return
    }
    // 消费桌面处理的 rejection：权限/IO/后端失败时不再产生未处理 rejection。
    void desktopApi.app.performMenuAction(action).catch((error) => {
      console.error('[app-menu] performMenuAction failed:', action, error)
    })
  }

  const moveAdjacentTop = (currentTop: AppMenuTop, delta: -1 | 1, openAdjacent: boolean) => {
    const currentIndex = menus.findIndex((item) => item.top === currentTop)
    if (currentIndex === -1) return
    const directionalDelta = direction === 'rtl' ? -delta : delta
    const nextIndex = (currentIndex + directionalDelta + menus.length) % menus.length
    const nextTop = menus[nextIndex].top
    if (openAdjacent) {
      restoreFocusTopRef.current = null
      preservedInlineFocusRef.current = null
      setMenu(nextTop)
    } else {
      triggerRefs.current[nextTop]?.focus()
    }
  }
  const handleTriggerKeyDown = (
    top: AppMenuTop,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      moveAdjacentTop(top, 1, openMenuRef.current !== null)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      moveAdjacentTop(top, -1, openMenuRef.current !== null)
    } else if (event.key === 'Home') {
      event.preventDefault()
      const firstTop = menus[0]?.top
      if (firstTop) {
        if (openMenuRef.current !== null) setMenu(firstTop)
        else triggerRefs.current[firstTop]?.focus()
      }
    } else if (event.key === 'End') {
      event.preventDefault()
      const lastTop = menus[menus.length - 1]?.top
      if (lastTop) {
        if (openMenuRef.current !== null) setMenu(lastTop)
        else triggerRefs.current[lastTop]?.focus()
      }
    }
  }
  const handleContentKeyDown = (
    top: AppMenuTop,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (event.key === 'ArrowRight' && target?.getAttribute('aria-haspopup') === 'menu') return
    const closestMenu = target?.closest('[role="menu"]')
    if (event.key === 'ArrowLeft' && closestMenu && closestMenu !== event.currentTarget) return
    event.preventDefault()
    moveAdjacentTop(top, event.key === 'ArrowRight' ? 1 : -1, true)
  }

  return (
    <div className={cn('flex h-8 shrink-0 items-center gap-0.5', className)} role='menubar' aria-label={t('notepad.menuBar')}>
      {menus.map((menu) => (
        <DropdownMenu.Root
          key={menu.top}
          modal={false}
          dir={direction}
          open={openMenu === menu.top}
          onOpenChange={(open) => handleOpenChange(menu.top, open)}
        >
          <DropdownMenu.Trigger asChild>
            <button
              ref={(node) => { triggerRefs.current[menu.top] = node }}
              type='button'
              className={triggerClass}
              data-testid={'app-menu-' + menu.top}
              data-preserve-inline-focus={preservesInlineFocus(menu.top) ? 'true' : undefined}
              onPointerDown={(event) => handleTriggerPointerDown(menu.top, event)}
              onClick={(event) => handleTriggerClick(menu.top, event)}
              onPointerEnter={() => handlePointerEnter(menu.top)}
              onKeyDown={(event) => handleTriggerKeyDown(menu.top, event)}
            >
              {t(menu.label)}
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              sideOffset={0}
              align='start'
              className={contentClass}
              data-testid={'app-menu-content-' + menu.top}
              data-preserve-inline-focus={preservesInlineFocus(menu.top) ? 'true' : undefined}
              onKeyDown={(event) => handleContentKeyDown(menu.top, event)}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                if (openMenuRef.current === null && preservesInlineFocus(menu.top)) {
                  const preservedTarget = preservedInlineFocusRef.current
                  preservedInlineFocusRef.current = null
                  const active = typeof document !== 'undefined' ? document.activeElement : null
                  const canRestoreInlineFocus = !active
                    || active === document.body
                    || active === document.documentElement
                    || isMenuElement(active)
                  if (preservedTarget?.isConnected && canRestoreInlineFocus) {
                    restoreFocusTopRef.current = null
                    preservedTarget.focus()
                    return
                  }
                }
                if (openMenuRef.current === null && restoreFocusTopRef.current === menu.top) {
                  restoreFocusTopRef.current = null
                  triggerRefs.current[menu.top]?.focus()
                }
              }}
              onEscapeKeyDown={() => {
                restoreFocusTopRef.current = menu.top
                setMenu(null)
              }}
            >
              {menu.items.map((item, index) => {
                if (item === 'separator') {
                  return (
                    <DropdownMenu.Separator
                      key={menu.top + '-' + index}
                      className='my-1 h-px bg-border'
                    />
                  )
                }
                const disabled = isMenuActionDisabled(menu.top, item[0])
                return (
                  <DropdownMenu.Item
                    key={item[0]}
                    disabled={disabled}
                    className={itemClass}
                    data-testid={'app-menu-action-' + item[0]}
                    onSelect={() => {
                      if (disabled) return
                      handleAction(item[0])
                    }}
                  >
                    <span className='min-w-0 flex-1 truncate'>{t(item[1])}</span>
                    {item[2] && <span className='ml-auto pl-6 text-[12px] text-muted-foreground'>{item[2]}</span>}
                  </DropdownMenu.Item>
                )
              })}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      ))}
    </div>
  )
}
