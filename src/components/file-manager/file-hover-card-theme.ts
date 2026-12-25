import { APP_THEME_EVENT } from '@/lib/theme'

function readDocumentIsDark(): boolean {
  return typeof document !== 'undefined'
    && document.documentElement.classList.contains('dark')
}

// Single module-level theme store shared by all FileHoverCard instances so a
// 2,000-row FileTree attaches at most 1 MutationObserver and 1 window listener.
const themeListeners = new Set<() => void>()
let sharedIsDark = readDocumentIsDark()
let sharedThemeObserver: MutationObserver | null = null
let sharedThemeListening = false

function syncSharedTheme(): void {
  const next = readDocumentIsDark()
  if (next === sharedIsDark) return
  sharedIsDark = next
  for (const listener of themeListeners) {
    listener()
  }
}

function attachSharedThemeSources(): void {
  if (sharedThemeListening || typeof window === 'undefined' || typeof document === 'undefined') {
    return
  }
  sharedIsDark = readDocumentIsDark()
  sharedThemeListening = true
  window.addEventListener(APP_THEME_EVENT, syncSharedTheme)
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    sharedThemeObserver = new MutationObserver(syncSharedTheme)
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
  }
}

function detachSharedThemeSources(): void {
  if (!sharedThemeListening) return
  sharedThemeListening = false
  if (typeof window !== 'undefined') {
    window.removeEventListener(APP_THEME_EVENT, syncSharedTheme)
  }
  sharedThemeObserver?.disconnect()
  sharedThemeObserver = null
}

export function subscribeSharedHoverCardTheme(listener: () => void): () => void {
  if (themeListeners.size === 0) {
    attachSharedThemeSources()
  }
  themeListeners.add(listener)
  return () => {
    themeListeners.delete(listener)
    if (themeListeners.size === 0) {
      detachSharedThemeSources()
    }
  }
}

export function getSharedHoverCardThemeSnapshot(): boolean {
  if (!sharedThemeListening) {
    sharedIsDark = readDocumentIsDark()
  }
  return sharedIsDark
}

export function getSharedHoverCardThemeSubscriberCount(): number {
  return themeListeners.size
}
