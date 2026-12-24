import { memo, useEffect, useRef, type MutableRefObject } from 'react'
import { applyLineEnding, type LineEnding } from '../text-editor-utils'

/** The print stylesheet gets a current snapshot for menu, system, and keyboard printing.
 * The hidden print node does not retain a second full document while the user types.
 */
export function bindNotepadPrintSnapshot(host: Window, node: HTMLPreElement, read: () => string): () => void {
  const prepare = () => { node.textContent = read() }
  const release = () => { node.textContent = '' }
  host.addEventListener('beforeprint', prepare)
  host.addEventListener('afterprint', release)
  return () => {
    host.removeEventListener('beforeprint', prepare)
    host.removeEventListener('afterprint', release)
    release()
  }
}

export const NotepadPrintSnapshot = memo(function NotepadPrintSnapshot({
  textRef, lineEndingRef,
}: { textRef: MutableRefObject<string>; lineEndingRef: MutableRefObject<LineEnding> }) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (ref.current) return bindNotepadPrintSnapshot(window, ref.current, () => applyLineEnding(textRef.current, lineEndingRef.current))
  }, [textRef, lineEndingRef])
  return <pre ref={ref} className="notepad-print-document" aria-hidden="true" />
})
