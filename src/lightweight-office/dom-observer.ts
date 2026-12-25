/**
 * Multiplexes document-wide `MutationObserver` subscriptions onto a single
 * shared observer per `Document` and coalesces all subscriber flushes into at
 * most one animation frame.
 *
 * Word installs several toolbar watchers (font picker search, alignment state,
 * table picker, color picker, tooltip localization). Sharing one observer and
 * one rAF flush eliminates overlapping observers and avoids redundant
 * document-wide queries during ProseMirror typing.
 *
 * Each `observeDocumentMutations` subscriber still runs an initial synchronous
 * scan on registration so a freshly mounted popup is decorated before paint.
 */

export interface DocumentMutationRecordSubscriberOptions {
  characterData?: boolean
}

interface RecordSubscriber {
  onRecords: (records: MutationRecord[]) => boolean
  onFlush: () => void
  characterData: boolean
  dirty: boolean
}

interface SharedDocumentObserver {
  doc: Document
  observer: MutationObserver | null
  scanSubscribers: Set<() => void>
  pendingInitialScans: Set<() => void>
  recordSubscribers: Set<RecordSubscriber>
  characterDataCount: number
  scanPending: boolean
  frame: number | null
  frameKind: 'raf' | 'timeout' | 'microtask' | null
  microtaskToken: number
  domReadyListener: (() => void) | null
}

const SHARED_OBSERVERS_SYMBOL = Symbol.for('wae.sharedDocumentObservers')

const observersByDocument: WeakMap<Document, SharedDocumentObserver> = (() => {
  const scope = globalThis as Record<symbol, WeakMap<Document, SharedDocumentObserver> | undefined>
  let map = scope[SHARED_OBSERVERS_SYMBOL]
  if (!map) {
    map = new WeakMap<Document, SharedDocumentObserver>()
    scope[SHARED_OBSERVERS_SYMBOL] = map
  }
  return map
})()

function hasRafSupport(): boolean {
  return (
    typeof globalThis.requestAnimationFrame === 'function'
    && typeof globalThis.cancelAnimationFrame === 'function'
  )
}

function cancelScheduledFrame(state: SharedDocumentObserver): void {
  if (state.frameKind === 'raf' && state.frame !== null) {
    globalThis.cancelAnimationFrame(state.frame)
  } else if (state.frameKind === 'timeout' && state.frame !== null) {
    globalThis.clearTimeout(state.frame)
  } else if (state.frameKind === 'microtask') {
    state.microtaskToken += 1
  }
  state.frame = null
  state.frameKind = null
}

function flushState(state: SharedDocumentObserver): void {
  state.frame = null
  state.frameKind = null

  if (state.scanPending) {
    state.scanPending = false
    for (const scan of [...state.scanSubscribers]) {
      if (!state.scanSubscribers.has(scan)) continue
      try {
        scan()
      } catch {
        // Isolate subscriber errors so one failing scan cannot block others.
      }
    }
  }

  for (const subscriber of [...state.recordSubscribers]) {
    if (!subscriber.dirty || !state.recordSubscribers.has(subscriber)) continue
    subscriber.dirty = false
    try {
      subscriber.onFlush()
    } catch {
      // Isolate subscriber errors so one failing flush cannot block others.
    }
  }
}

function scheduleFlush(state: SharedDocumentObserver): void {
  if (state.frameKind !== null) return
  if (hasRafSupport()) {
    state.frameKind = 'raf'
    state.frame = globalThis.requestAnimationFrame(() => flushState(state))
  } else if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    state.frameKind = 'timeout'
    state.frame = window.setTimeout(() => flushState(state), 0)
  } else {
    state.frameKind = 'microtask'
    const token = ++state.microtaskToken
    queueMicrotask(() => {
      if (state.microtaskToken !== token) return
      flushState(state)
    })
  }
}

function handleRecords(state: SharedDocumentObserver, records: MutationRecord[]): void {
  let shouldSchedule = false

  if (state.scanSubscribers.size > 0) {
    for (let i = 0; i < records.length; i += 1) {
      if (records[i].type === 'childList') {
        state.scanPending = true
        shouldSchedule = true
        break
      }
    }
  }

  if (state.recordSubscribers.size > 0) {
    for (const subscriber of [...state.recordSubscribers]) {
      if (!state.recordSubscribers.has(subscriber)) continue
      try {
        if (subscriber.onRecords(records)) {
          subscriber.dirty = true
          shouldSchedule = true
        }
      } catch {
        // Isolate subscriber errors so one failing handler cannot block others.
      }
    }
  }

  if (shouldSchedule) {
    scheduleFlush(state)
  }
}

function getObserverInit(state: SharedDocumentObserver): MutationObserverInit {
  return state.characterDataCount > 0
    ? { childList: true, subtree: true, characterData: true }
    : { childList: true, subtree: true }
}

function startObserver(state: SharedDocumentObserver): void {
  if (state.observer) return
  if (state.scanSubscribers.size === 0 && state.recordSubscribers.size === 0) return

  const observer = new MutationObserver((records) => handleRecords(state, records))
  // Observe the whole document (not just the body subtree) so body replacement
  // and mutations outside <body> are also observed, matching the documented
  // "document-wide" behavior.
  observer.observe(state.doc, getObserverInit(state))
  state.observer = observer

  if (state.pendingInitialScans.size > 0) {
    const initialScans = [...state.pendingInitialScans]
    state.pendingInitialScans.clear()
    for (const scan of initialScans) {
      if (!state.scanSubscribers.has(scan)) continue
      try {
        scan()
      } catch {
        // Isolate initial scan errors.
      }
    }
  }
}

function ensureObserverStarted(state: SharedDocumentObserver): boolean {
  if (state.observer) return true
  if (state.doc.body) {
    startObserver(state)
    return true
  }
  if (typeof state.doc.addEventListener === 'function') {
    if (!state.domReadyListener) {
      const onReady = () => {
        state.domReadyListener = null
        startObserver(state)
      }
      state.domReadyListener = onReady
      state.doc.addEventListener('DOMContentLoaded', onReady, { once: true })
    }
    return true
  }
  return false
}

function getOrCreateState(doc: Document): SharedDocumentObserver {
  let state = observersByDocument.get(doc)
  if (!state) {
    state = {
      doc,
      observer: null,
      scanSubscribers: new Set(),
      pendingInitialScans: new Set(),
      recordSubscribers: new Set(),
      characterDataCount: 0,
      scanPending: false,
      frame: null,
      frameKind: null,
      microtaskToken: 0,
      domReadyListener: null,
    }
    observersByDocument.set(doc, state)
  }
  return state
}

function maybeTeardownState(state: SharedDocumentObserver): void {
  if (state.scanSubscribers.size > 0 || state.recordSubscribers.size > 0) return
  if (state.domReadyListener && typeof state.doc.removeEventListener === 'function') {
    state.doc.removeEventListener('DOMContentLoaded', state.domReadyListener)
    state.domReadyListener = null
  }
  state.observer?.disconnect()
  state.observer = null
  state.scanPending = false
  state.pendingInitialScans.clear()
  cancelScheduledFrame(state)
  observersByDocument.delete(state.doc)
}

export function observeDocumentMutations(scan: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }

  const doc = document
  const state = getOrCreateState(doc)
  state.scanSubscribers.add(scan)

  if (!doc.body) {
    state.pendingInitialScans.add(scan)
  }

  if (!ensureObserverStarted(state)) {
    state.scanSubscribers.delete(scan)
    state.pendingInitialScans.delete(scan)
    maybeTeardownState(state)
    return () => {}
  }

  if (doc.body) {
    try {
      scan()
    } catch {
      // Isolate initial scan errors.
    }
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    state.scanSubscribers.delete(scan)
    state.pendingInitialScans.delete(scan)
    maybeTeardownState(state)
  }
}

export function observeDocumentMutationRecords(
  onRecords: (records: MutationRecord[]) => boolean,
  onFlush: () => void,
  options: DocumentMutationRecordSubscriberOptions = {},
): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }

  const doc = document
  const state = getOrCreateState(doc)
  const wantsCharacterData = Boolean(options.characterData)
  const subscriber: RecordSubscriber = {
    onRecords,
    onFlush,
    characterData: wantsCharacterData,
    dirty: false,
  }

  state.recordSubscribers.add(subscriber)
  if (wantsCharacterData) {
    state.characterDataCount += 1
    if (state.characterDataCount === 1 && state.observer) {
      state.observer.observe(doc, getObserverInit(state))
    }
  }

  if (!ensureObserverStarted(state)) {
    state.recordSubscribers.delete(subscriber)
    if (wantsCharacterData) state.characterDataCount -= 1
    maybeTeardownState(state)
    return () => {}
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    subscriber.dirty = false
    state.recordSubscribers.delete(subscriber)
    if (wantsCharacterData) {
      state.characterDataCount = Math.max(0, state.characterDataCount - 1)
      if (
        state.characterDataCount === 0
        && state.observer
        && (state.scanSubscribers.size > 0 || state.recordSubscribers.size > 0)
      ) {
        const trailing = state.observer.takeRecords()
        if (trailing.length > 0) handleRecords(state, trailing)
        state.observer.disconnect()
        state.observer.observe(doc, getObserverInit(state))
      }
    }
    maybeTeardownState(state)
  }
}
