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
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  target?: unknown
  composedPath?: () => EventTarget[]
  nativeEvent?: {
    isComposing?: boolean
    keyCode?: number
    key?: string
    ctrlKey?: boolean
    metaKey?: boolean
    altKey?: boolean
    target?: unknown
    composedPath?: () => EventTarget[]
  } | null
}

export interface IsImeComposingOptions {
  nowMs?: number
  /**
   * When `true`, also guard trailing `Tab` keydowns inside the post-`compositionend`
   * grace window (for inputs/pickers where `Tab` commits or submits a value rather
   * than merely moving focus).
   */
  includeTab?: boolean
}

interface CompositionTracker {
  composing: boolean
  activeTarget: EventTarget | null
  lastCompositionEndAt: number
  lastCompositionEndTarget: EventTarget | null
}

const trackers = new WeakMap<Document, CompositionTracker>()

function getDefaultDocument(): Document | null {
  if (typeof document === 'undefined' || !document) return null
  return document
}

function getEventPrimaryTarget(event?: ImeKeyboardEventLike | Event | null): EventTarget | null {
  if (!event) return null
  const native = 'nativeEvent' in event ? event.nativeEvent : undefined
  const pathFn = native?.composedPath ?? event.composedPath
  if (typeof pathFn === 'function') {
    try {
      const path = pathFn.call(native?.composedPath ? native : event)
      if (Array.isArray(path) && path.length > 0 && path[0] != null) {
        return path[0]
      }
    } catch {
      // Ignore synthetic/detached event implementations whose composedPath throws.
    }
  }
  const target = native?.target ?? event.target ?? null
  return (target && typeof target === 'object') ? (target as EventTarget) : null
}

function isDisconnectedNode(target: EventTarget | null): boolean {
  return Boolean(
    target
    && typeof target === 'object'
    && 'isConnected' in target
    && (target as { isConnected?: unknown }).isConnected === false,
  )
}

function isDocumentOrWindowTarget(target: EventTarget, doc: Document | null): boolean {
  if (doc) {
    if (
      target === doc
      || target === doc.defaultView
      || target === doc.body
      || target === doc.documentElement
    ) {
      return true
    }
  }
  if (typeof target === 'object' && target !== null) {
    if ('window' in target && (target as { window?: unknown }).window === target) {
      return true
    }
    if ('documentElement' in target && typeof (target as Document).addEventListener === 'function') {
      return true
    }
  }
  return false
}

function isSameOrRelatedTarget(activeTarget: EventTarget, eventTarget: EventTarget): boolean {
  if (activeTarget === eventTarget) return true
  const aNode = activeTarget as {
    contains?: (other: unknown) => boolean
    getRootNode?: () => unknown
  }
  const bNode = eventTarget as {
    contains?: (other: unknown) => boolean
    getRootNode?: () => unknown
  }
  try {
    if (typeof aNode.contains === 'function' && aNode.contains(eventTarget)) return true
    if (typeof bNode.contains === 'function' && bNode.contains(activeTarget)) return true
  } catch {
    // Ignore cross-realm or non-Node targets.
  }
  try {
    const aRoot = typeof aNode.getRootNode === 'function' ? aNode.getRootNode() : null
    if (aRoot && typeof aRoot === 'object' && 'host' in aRoot && (aRoot as { host?: unknown }).host === eventTarget) {
      return true
    }
    const bRoot = typeof bNode.getRootNode === 'function' ? bNode.getRootNode() : null
    if (bRoot && typeof bRoot === 'object' && 'host' in bRoot && (bRoot as { host?: unknown }).host === activeTarget) {
      return true
    }
  } catch {
    // Ignore cross-realm or non-Node targets.
  }
  return false
}

function resolveDocument(event?: ImeKeyboardEventLike | null): Document | null {
  const target = getEventPrimaryTarget(event) ?? event?.nativeEvent?.target ?? event?.target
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
    const winDoc = (target as { document?: unknown }).document
    if (
      winDoc
      && typeof winDoc === 'object'
      && typeof (winDoc as Document).addEventListener === 'function'
      && 'documentElement' in winDoc
    ) {
      return winDoc as Document
    }
  }
  return getDefaultDocument()
}

/**
 * Ensures capture-phase `compositionstart`, `compositionend`, `blur`, and
 * `focusout` listeners (plus `window` `blur`) are attached to `doc` (or the
 * global `document` when omitted). Safe to call in SSR / Node environments
 * where `document` is absent.
 */
export function ensureImeCompositionTracking(doc: Document | null | undefined = getDefaultDocument()): CompositionTracker | null {
  if (!doc || typeof doc.addEventListener !== 'function') return null

  const existing = trackers.get(doc)
  if (existing) return existing

  const state: CompositionTracker = {
    composing: false,
    activeTarget: null,
    lastCompositionEndAt: Number.NEGATIVE_INFINITY,
    lastCompositionEndTarget: null,
  }
  trackers.set(doc, state)

  const resetActiveComposition = () => {
    state.composing = false
    state.activeTarget = null
  }

  const handleVisibilityChange = () => {
    if (doc.hidden || doc.visibilityState === 'hidden') {
      resetActiveComposition()
    }
  }

  // Capture phase ensures tracking still runs even when inner controls stop
  // bubbling propagation on compositionstart / compositionend.
  doc.addEventListener(
    'compositionstart',
    (event) => {
      state.composing = true
      state.activeTarget = getEventPrimaryTarget(event)
    },
    true,
  )
  doc.addEventListener(
    'compositionend',
    (event) => {
      const endTarget = getEventPrimaryTarget(event) ?? state.activeTarget
      state.composing = false
      state.activeTarget = null
      state.lastCompositionEndAt = Date.now()
      state.lastCompositionEndTarget = endTarget
    },
    true,
  )
  // Self-heal when a composing element loses focus, the window blurs, or the
  // document becomes hidden without delivering a matching `compositionend`.
  doc.addEventListener('blur', resetActiveComposition, true)
  doc.addEventListener('focusout', resetActiveComposition, true)
  doc.addEventListener('visibilitychange', handleVisibilityChange)
  const win = doc.defaultView
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('blur', resetActiveComposition, true)
  }

  return state
}

// Eagerly attach on browser/WebView module load; safe no-op in SSR/Node.
ensureImeCompositionTracking()

/**
 * Returns `true` when `doc` currently has an active IME composition session,
 * auto-healing stale state if the composing target has disconnected from the DOM.
 */
export function isImeCompositionActive(doc: Document | null | undefined = getDefaultDocument()): boolean {
  const tracker = ensureImeCompositionTracking(doc)
  if (!tracker || !tracker.composing) return false

  if (isDisconnectedNode(tracker.activeTarget)) {
    tracker.composing = false
    tracker.activeTarget = null
    return false
  }

  return true
}

/**
 * Returns `true` when `event` is part of an active IME composition session or
 * is a trailing `Enter`/`Escape` (or `Tab` when `includeTab: true`) keydown
 * emitted inside the Safari / macOS WKWebView post-`compositionend` grace window.
 */
export function isImeComposing(
  event: ImeKeyboardEventLike | null | undefined,
  nowMsOrOptions?: number | IsImeComposingOptions,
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

  const doc = resolveDocument(event)
  const tracker = ensureImeCompositionTracking(doc)
  if (!tracker) return false

  if (tracker.composing) {
    if (isDisconnectedNode(tracker.activeTarget)) {
      tracker.composing = false
      tracker.activeTarget = null
    } else {
      const eventTarget = getEventPrimaryTarget(event)
      const explicitNotComposing = event.isComposing === false || native?.isComposing === false
      if (
        tracker.activeTarget
        && eventTarget
        && explicitNotComposing
        && !isDocumentOrWindowTarget(eventTarget, doc)
        && !isSameOrRelatedTarget(tracker.activeTarget, eventTarget)
      ) {
        tracker.composing = false
        tracker.activeTarget = null
      }
    }
  }

  if (tracker.composing) {
    return true
  }

  const nowMs = typeof nowMsOrOptions === 'number' ? nowMsOrOptions : nowMsOrOptions?.nowMs
  const includeTab = typeof nowMsOrOptions === 'object' && nowMsOrOptions !== null
    ? Boolean(nowMsOrOptions.includeTab)
    : false

  const hasCommandModifier = Boolean(
    event.ctrlKey
    || event.metaKey
    || event.altKey
    || native?.ctrlKey
    || native?.metaKey
    || native?.altKey,
  )

  const key = event.key ?? native?.key
  if (!hasCommandModifier && (key === 'Enter' || key === 'Escape' || (includeTab && key === 'Tab'))) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now()
    const elapsed = now - tracker.lastCompositionEndAt
    if (elapsed >= 0 && elapsed <= IME_COMPOSITION_END_GRACE_MS) {
      const eventTarget = getEventPrimaryTarget(event)
      if (
        !eventTarget
        || !tracker.lastCompositionEndTarget
        || isSameOrRelatedTarget(tracker.lastCompositionEndTarget, eventTarget)
      ) {
        return true
      }
    }
  }

  return false
}

/**
 * Returns `true` when `doc` (defaulting to global `document`) currently has an
 * active IME composition session (between `compositionstart` and
 * `compositionend`), with disconnected-target auto-healing. Used by event
 * sources without a DOM `KeyboardEvent`, such as Tauri native `menu:*` events.
 */
export function isDocumentImeComposing(
  doc: Document | null | undefined = getDefaultDocument(),
): boolean {
  return isImeCompositionActive(doc)
}

/**
 * Test-only helper to reset composition tracking state for a document.
 */
export function __resetImeCompositionStateForTests(doc: Document | null | undefined = getDefaultDocument()): void {
  if (!doc) return
  const tracker = trackers.get(doc)
  if (tracker) {
    tracker.composing = false
    tracker.activeTarget = null
    tracker.lastCompositionEndAt = Number.NEGATIVE_INFINITY
    tracker.lastCompositionEndTarget = null
  }
}
