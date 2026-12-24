import { standaloneBuffer } from './pdf-viewer-utils'

type ReadFont = (fontId: string) => Promise<Uint8Array>
type FontState = { installed: Set<string>; reading: Map<string, Promise<Uint8Array>> }

// Worker installation belongs to a document's actual worker, not to its pane.
// Keep source bytes only until the in-flight operations using them have settled.
export function createWorkerFontTransfer(readFont: ReadFont) {
  const workers = new WeakMap<object, FontState>()
  return async function withWorkerFont<T>(
    owner: object,
    fontId: string,
    apply: (bytes?: ArrayBuffer) => Promise<T>,
  ): Promise<T> {
    if (fontId.startsWith('builtin:')) return apply()
    let state = workers.get(owner)
    if (!state) {
      state = { installed: new Set(), reading: new Map() }
      workers.set(owner, state)
    }
    if (state.installed.has(fontId)) return apply()
    let request = state.reading.get(fontId)
    if (!request) {
      request = readFont(fontId)
      state.reading.set(fontId, request)
    }
    try {
      // Each postMessage owns a separate transferable. Never detach the shared read.
      const result = await apply(standaloneBuffer(await request))
      state.installed.add(fontId)
      return result
    } finally {
      if (state.reading.get(fontId) === request) state.reading.delete(fontId)
    }
  }
}
