/**
 * Coalesces document-wide `MutationObserver` callbacks across all subscribers
 * into a single shared observer and at most one animation frame per burst.
 *
 * Word installs several of these (font picker search, alignment state, table
 * picker). ProseMirror mutates the document on every keystroke, so an
 * unthrottled or duplicated observer runs its document-wide query several times
 * inside a single display frame and shows up as dropped frames while typing.
 * This is the same coalescing the Excel frame-scroll path already uses.
 *
 * The first scan still runs synchronously so a freshly mounted popup is
 * decorated before the browser paints.
 */
type Subscriber = {
  scan: () => void
}

const subscribers = new Set<Subscriber>()
let observer: MutationObserver | null = null
let frame: number | null = null
let frameUsesRaf = false
let pending = false
let waitingForDomReady = false

// Not every WebView exposes requestAnimationFrame; feature-detect and degrade
// to setTimeout instead of throwing in the mutation callback.
function hasRaf(): boolean {
  return typeof window !== 'undefined'
    && typeof window.requestAnimationFrame === 'function'
    && typeof window.cancelAnimationFrame === 'function'
}

function cancelFrame(): void {
  if (frame === null) return
  const id = frame
  frame = null
  if (frameUsesRaf && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(id)
  } else if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
    window.clearTimeout(id)
  } else {
    clearTimeout(id)
  }
}

function runSubscribers(): void {
  for (const entry of [...subscribers]) {
    if (!subscribers.has(entry)) continue
    try {
      entry.scan()
    } catch {
      // Isolate subscriber failures so one error cannot block other subscribers.
    }
  }
}

function flush(): void {
  frame = null
  if (!pending || subscribers.size === 0) {
    pending = false
    return
  }
  pending = false
  runSubscribers()
}

function schedule(): void {
  if (subscribers.size === 0) return
  pending = true
  if (frame !== null) return
  if (hasRaf()) {
    frameUsesRaf = true
    frame = window.requestAnimationFrame(flush)
  } else {
    frameUsesRaf = false
    frame = window.setTimeout(flush, 0)
  }
}

function ensureObserver(): void {
  if (observer !== null || typeof document === 'undefined') return
  observer = new MutationObserver(schedule)
  // Observe the whole document (not just the body subtree) so body replacement
  // and mutations outside <body> are also observed, matching the documented
  // "document-wide" behavior.
  observer.observe(document, { childList: true, subtree: true })
}

function onDomContentLoaded(): void {
  waitingForDomReady = false
  if (subscribers.size === 0) return
  ensureObserver()
  runSubscribers()
}

function teardown(): void {
  observer?.disconnect()
  observer = null
  pending = false
  cancelFrame()
  if (waitingForDomReady && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('DOMContentLoaded', onDomContentLoaded)
  }
  waitingForDomReady = false
}

export function observeDocumentMutations(scan: () => void): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => {}
  }

  if (!document.body && typeof document.addEventListener !== 'function') {
    return () => {}
  }

  const entry: Subscriber = { scan }
  subscribers.add(entry)

  // document.body may not exist yet during early init; wait for it instead of
  // throwing on observe().
  if (document.body) {
    if (waitingForDomReady) {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('DOMContentLoaded', onDomContentLoaded)
      }
      waitingForDomReady = false
      ensureObserver()
      runSubscribers()
    } else {
      ensureObserver()
      entry.scan()
    }
  } else if (!waitingForDomReady) {
    waitingForDomReady = true
    document.addEventListener('DOMContentLoaded', onDomContentLoaded, { once: true })
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    subscribers.delete(entry)
    if (subscribers.size === 0) {
      teardown()
    }
  }
}
