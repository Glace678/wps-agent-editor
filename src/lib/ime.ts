/**
 * Shared IME composition detection for global and local keyboard handlers.
 *
 * Covers:
 * - Standard `event.isComposing` and `event.nativeEvent.isComposing`
 * - Legacy WebKit / Chromium / Electron `keyCode === 229`
 * - W3C UI Events `key === 'Process'`
 * - Document-level capture-phase `compositionstart` / `compositionend` state
 * - Safari / macOS WKWebView post-`compositionend` grace window for trailing
 *   `Enter` / `Escape` keydown events that fire immediately after composition
 *   commits.
 */

export const IME_COMPOSITION_END_GRACE_MS = 50

export interface ImeKeyboardEventLike {
  isComposing?: boolean
  keyCode?: number
  key?: string
  target?: unknown
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
    key?: string
    target?: unknown
  } | null
}

interface CompositionTracker {
  composing: boolean
  lastCompositionEndAt: number
}

const trackers = new WeakMap<Document, CompositionTracker>()

function getDefaultDocument(): Document | null {
  if (typeof document === 'undefined' || !document) return null
  return document
}

function resolveDocument(event?: ImeKeyboardEventLike | null): Document | null {
  const target = event?.nativeEvent?.target ?? event?.target
  if (target && typeof target === 'object') {
    const ownerDocument = (target as { ownerDocument?: unknown }).ownerDocument
    if (
      ownerDocument
      && typeof ownerDocument === 'object'
      && typeof (ownerDocument as Document).addEventListener === 'function'
    ) {
      return ownerDocument as Document
    }
    if (typeof (target as Document).addEventListener === 'function' && 'documentElement' in target) {
      return target as Document
    }
  }
  return getDefaultDocument()
}

/**
 * Ensures capture-phase `compositionstart` and `compositionend` listeners are
 * attached to `doc` (or the global `document` when omitted). Safe to call in
 * SSR / Node environments where `document` is absent.
 */
export function ensureImeCompositionTracking(doc: Document | null | undefined = getDefaultDocument()): CompositionTracker | null {
  if (!doc || typeof doc.addEventListener !== 'function') return null

  const existing = trackers.get(doc)
  if (existing) return existing

  const state: CompositionTracker = {
    composing: false,
    lastCompositionEndAt: Number.NEGATIVE_INFINITY,
  }
  trackers.set(doc, state)

  // Capture phase ensures tracking still runs even when inner controls stop
  // bubbling propagation on compositionstart / compositionend.
  doc.addEventListener(
    'compositionstart',
    () => {
      state.composing = true
    },
    true,
  )
  doc.addEventListener(
    'compositionend',
    () => {
      state.composing = false
      state.lastCompositionEndAt = Date.now()
    },
    true,
  )

  return state
}

// Eagerly attach on browser/WebView module load; safe no-op in SSR/Node.
ensureImeCompositionTracking()

/**
 * Returns `true` when `event` is part of an active IME composition session or
 * is a trailing `Enter`/`Escape` keydown emitted inside the Safari / macOS
 * WKWebView post-`compositionend` grace window.
 */
export function isImeComposing(
  event: ImeKeyboardEventLike | null | undefined,
  nowMs?: number,
): boolean {
  if (!event) return false

  const native = event.nativeEvent
  if (
    event.isComposing === true
    || native?.isComposing === true
    || event.keyCode === 229
    || native?.keyCode === 229
    || event.key === 'Process'
    || native?.key === 'Process'
  ) {
    return true
  }

  const tracker = ensureImeCompositionTracking(resolveDocument(event))
  if (!tracker) return false

  if (tracker.composing) {
    return true
  }

  const key = event.key ?? native?.key
  if (key === 'Enter' || key === 'Escape') {
    const now = typeof nowMs === 'number' ? nowMs : Date.now()
    const elapsed = now - tracker.lastCompositionEndAt
    if (elapsed >= 0 && elapsed <= IME_COMPOSITION_END_GRACE_MS) {
      return true
    }
  }

  return false
}

/**
 * Returns `true` when `doc` (defaulting to global `document`) currently has an
 * active IME composition session (between `compositionstart` and
 * `compositionend`). Used by event sources without a DOM `KeyboardEvent`, such
 * as Tauri native `menu:*` events.
 */
export function isDocumentImeComposing(
  doc: Document | null | undefined = getDefaultDocument(),
): boolean {
  const tracker = ensureImeCompositionTracking(doc)
  return Boolean(tracker?.composing)
}

/**
 * Test-only helper to reset composition tracking state for a document.
 */
export function __resetImeCompositionStateForTests(doc: Document | null | undefined = getDefaultDocument()): void {
  if (!doc) return
  const tracker = trackers.get(doc)
  if (tracker) {
    tracker.composing = false
    tracker.lastCompositionEndAt = Number.NEGATIVE_INFINITY
  }
}
